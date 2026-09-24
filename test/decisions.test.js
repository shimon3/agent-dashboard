const test = require("node:test");
const assert = require("node:assert/strict");
const {
  logEvent,
  logDecision,
  getEvents,
  loadEvents,
  onEvent,
  clearAll,
  MAX_EVENTS,
  removeEvents,
  configureRetention,
  RetentionInvariantError,
} = require("../orchestrator/decisions");
const { SYSTEM_BUCKET } = require("../orchestrator/decisionsRetention");

test.beforeEach(() => clearAll());

test("logEvent cree une entree horodatee avec un id unique", () => {
  const entry = logEvent("run-1", "task_started", { taskId: "t1" });
  assert.ok(entry.id);
  assert.equal(entry.runId, "run-1");
  assert.equal(entry.type, "task_started");
  assert.deepEqual(entry.payload, { taskId: "t1" });
  assert.ok(entry.time > 0);
});

test("logDecision pose type: decision avec message et categorie", () => {
  const entry = logDecision("run-1", "Security Reviewer cree car authentification detectee.", "team_creation");
  assert.equal(entry.type, "decision");
  assert.equal(entry.payload.message, "Security Reviewer cree car authentification detectee.");
  assert.equal(entry.payload.category, "team_creation");
});

test("logDecision retombe sur la categorie 'info' par defaut", () => {
  const entry = logDecision("run-1", "Message sans categorie.");
  assert.equal(entry.payload.category, "info");
});

// --- HIST-V1B1-FIX1 : extra ne peut JAMAIS ecraser message/category --------

test("logDecision(extra) : projectId (champ reellement supplementaire) est preserve", () => {
  const entry = logDecision("run-1", "Analyse terminee.", "team_analysis", { projectId: "proj-abc" });
  assert.equal(entry.payload.projectId, "proj-abc");
  assert.equal(entry.payload.message, "Analyse terminee.");
  assert.equal(entry.payload.category, "team_analysis");
});

test("logDecision(extra) : extra.message ne peut jamais ecraser le message authentique", () => {
  const entry = logDecision("run-1", "MESSAGE AUTHENTIQUE", "team_analysis", { message: "message forge" });
  assert.equal(entry.payload.message, "MESSAGE AUTHENTIQUE", "le message transmis par l'appelant doit TOUJOURS gagner sur extra.message");
});

test("logDecision(extra) : extra.category ne peut jamais ecraser la categorie authentique", () => {
  const entry = logDecision("run-1", "Message.", "categorie_authentique", { category: "categorie_forgee" });
  assert.equal(entry.payload.category, "categorie_authentique", "la categorie transmise par l'appelant doit TOUJOURS gagner sur extra.category");
});

test("logDecision(extra) : meme un extra combinant projectId ET message/category forges ne laisse gagner que les champs authentiques", () => {
  const entry = logDecision("run-1", "MESSAGE AUTHENTIQUE", "categorie_authentique", {
    projectId: "proj-abc",
    message: "message forge",
    category: "categorie_forgee",
  });
  assert.deepEqual(entry.payload, {
    projectId: "proj-abc",
    message: "MESSAGE AUTHENTIQUE",
    category: "categorie_authentique",
  });
});

test("logDecision a 3 arguments (sans extra) : comportement strictement inchange", () => {
  const entry = logDecision("run-1", "Message normal.", "categorie_normale");
  assert.deepEqual(entry.payload, { message: "Message normal.", category: "categorie_normale" });
});

test("logDecision(extra) : un champ supplementaire arbitraire et inoffensif (contrat volontairement ouvert au-dela de projectId) est preserve", () => {
  const entry = logDecision("run-1", "Message.", "categorie", { requestId: "req-123", note: "diagnostic" });
  assert.equal(entry.payload.requestId, "req-123");
  assert.equal(entry.payload.note, "diagnostic");
  assert.equal(entry.payload.message, "Message.");
  assert.equal(entry.payload.category, "categorie");
});

test("getEvents filtre par runId, ou renvoie tout si non precise", () => {
  logEvent("run-1", "task_started", {});
  logEvent("run-2", "task_started", {});
  logEvent("run-1", "task_completed", {});
  assert.equal(getEvents("run-1").length, 2);
  assert.equal(getEvents("run-2").length, 1);
  assert.equal(getEvents().length, 3);
});

test("le journal est borne a MAX_EVENTS (les plus anciens sont perdus en premier)", () => {
  for (let i = 0; i < MAX_EVENTS + 5; i++) logEvent(null, "tick", { i });
  const all = getEvents();
  assert.equal(all.length, MAX_EVENTS);
  assert.equal(all[0].payload.i, 5); // les 5 plus vieux (i=0..4) ont ete evinces
  assert.equal(all[all.length - 1].payload.i, MAX_EVENTS + 4);
});

test("onEvent notifie les abonnes a chaque nouvel evenement, et le desabonnement fonctionne", () => {
  const received = [];
  const unsubscribe = onEvent((entry) => received.push(entry.type));
  logEvent(null, "task_queued", {});
  unsubscribe();
  logEvent(null, "task_started", {});
  assert.deepEqual(received, ["task_queued"]);
});

test("un abonne qui leve une exception ne casse pas la journalisation", () => {
  onEvent(() => {
    throw new Error("abonne casse");
  });
  assert.doesNotThrow(() => logEvent(null, "task_queued", {}));
  assert.equal(getEvents().length, 1);
});

test("loadEvents reprend un journal persiste sans le rediffuser aux abonnes", () => {
  const received = [];
  onEvent((entry) => received.push(entry));
  loadEvents([{ id: "old-1", runId: "run-1", time: 1, type: "decision", payload: {} }]);
  assert.equal(getEvents().length, 1);
  assert.equal(received.length, 0);
});

test("loadEvents ignore une valeur non-tableau et repart d'un journal vide", () => {
  loadEvents("pas un tableau");
  assert.deepEqual(getEvents(), []);
});

// --- HIST-V1B2A : removeEvents ----------------------------------------------

test("removeEvents retire exactement les id demandes et preserve l'ordre relatif des survivants", () => {
  const e1 = logEvent(null, "tick", { i: 1 });
  const e2 = logEvent(null, "tick", { i: 2 });
  const e3 = logEvent(null, "tick", { i: 3 });
  removeEvents([e2.id]);
  assert.deepEqual(
    getEvents().map((e) => e.id),
    [e1.id, e3.id]
  );
});

test("removeEvents : un id inconnu est un no-op silencieux", () => {
  const e1 = logEvent(null, "tick", {});
  removeEvents(["id-qui-n-existe-pas"]);
  assert.deepEqual(getEvents(), [e1]);
});

test("removeEvents : entree vide/non-tableau ne fait rien", () => {
  const e1 = logEvent(null, "tick", {});
  removeEvents([]);
  removeEvents(undefined);
  removeEvents("pas un tableau");
  assert.deepEqual(getEvents(), [e1]);
});

test("removeEvents ne notifie JAMAIS les abonnes onEvent (ce n'est pas un nouvel evenement)", () => {
  const e1 = logEvent(null, "tick", {});
  const received = [];
  onEvent((entry) => received.push(entry));
  removeEvents([e1.id]);
  assert.deepEqual(received, []);
});

// --- HIST-V1B2A : configureRetention / enforcement synchrone ---------------

function byPayloadProject(event) {
  return event && event.payload && typeof event.payload.project === "string" ? event.payload.project : null;
}

test("configureRetention non appelee (ou config invalide) : comportement legacy MAX_EVENTS strictement inchange", () => {
  for (let i = 0; i < MAX_EVENTS + 5; i++) logEvent(null, "tick", { i });
  assert.equal(getEvents().length, MAX_EVENTS);

  // Une configuration incomplete/mal formee est REFUSEE (retentionConfig
  // retombe a null) plutot que d'activer une application partielle.
  clearAll();
  configureRetention({ classify: byPayloadProject }); // perProjectCap/systemCap manquants
  configureRetention(null);
  configureRetention({ classify: "pas une fonction", perProjectCap: 2, systemCap: 2 });
  for (let i = 0; i < MAX_EVENTS + 5; i++) logEvent(null, "tick", { i });
  assert.equal(getEvents().length, MAX_EVENTS, "une configuration invalide ne doit jamais activer la retention par bucket");
});

test("configureRetention valide : eviction synchrone par bucket, la plus ancienne d'abord, DES le retour de logEvent", () => {
  configureRetention({ classify: byPayloadProject, perProjectCap: 2, systemCap: 5 });
  const p1 = logEvent(null, "decision", { project: "p1", n: 1 });
  const p2 = logEvent(null, "decision", { project: "p1", n: 2 });
  // Des le retour de CET appel, p1 doit deja avoir ete evince — aucun etat
  // intermediaire observable ou p1 serait encore present alors que le
  // bucket "p1" est au-dessus de son plafond.
  const p3 = logEvent(null, "decision", { project: "p1", n: 3 });
  const remaining = getEvents().map((e) => e.id);
  assert.deepEqual(remaining, [p2.id, p3.id]);
});

test("configureRetention valide : onEvicted recoit le bucket et le compte EXACTS", () => {
  const evictions = [];
  configureRetention({
    classify: byPayloadProject,
    perProjectCap: 1,
    systemCap: 1,
    onEvicted: (bucketKey, count) => evictions.push({ bucketKey, count }),
  });
  logEvent(null, "decision", { project: "p1" });
  logEvent(null, "decision", { project: "p1" }); // evince le 1er p1 -> +1 pour "p1"
  logEvent(null, "decision", {}); // System
  logEvent(null, "decision", {}); // evince le 1er System -> +1 pour System
  assert.deepEqual(evictions, [
    { bucketKey: "p1", count: 1 },
    { bucketKey: SYSTEM_BUCKET, count: 1 },
  ]);
});

test("configureRetention valide : l'evenement qui vient d'etre journalise atteint quand meme les abonnes onEvent apres l'application de la retention", () => {
  configureRetention({ classify: byPayloadProject, perProjectCap: 1, systemCap: 5 });
  const received = [];
  onEvent((entry) => received.push(entry.payload.n));
  logEvent(null, "decision", { project: "p1", n: 1 });
  logEvent(null, "decision", { project: "p1", n: 2 }); // evince n:1, mais n:2 doit quand meme etre diffuse
  assert.deepEqual(received, [1, 2]);
  // L'evenement qui vient d'etre evince (n:1) n'apparait plus dans le
  // journal — la retention a converge de facon SYNCHRONE avant meme que le
  // deuxieme appel a logEvent ne rende la main.
  assert.deepEqual(
    getEvents().map((e) => e.payload.n),
    [2]
  );
});

test("RetentionInvariantError est une erreur nommee distincte (jamais une Error generique)", () => {
  const err = new RetentionInvariantError("message de test");
  assert.ok(err instanceof Error);
  assert.equal(err.name, "RetentionInvariantError");
  assert.equal(err.message, "message de test");
});

test("configureRetention : une classification incoherente entre l'eviction et la re-verification declenche RetentionInvariantError (filet de securite)", () => {
  // Scenario delibermeent pathologique : `classify` renvoie une reponse
  // DIFFERENTE selon le nombre total d'appels deja recus, pour simuler ce
  // qui ne devrait structurellement jamais arriver avec un resolveur
  // deterministe comme resolveEventProjectId (voir HIST-V1B1) — a savoir
  // qu'un meme evenement soit classe differemment entre le regroupement
  // initial (computeEviction, appele sur la totalite du tableau courant a
  // CHAQUE logEvent) et la re-verification post-eviction. La sequence exacte
  // ci-dessous est deduite de l'implementation de enforceRetentionSync :
  //  - push e1 : computeEviction([e1])                    -> 1 appel
  //  - push e2 : computeEviction([e1,e2])                 -> 2 appels
  //  - push e3 : computeEviction([e1,e2,e3])               -> 3 appels
  //    (e1,e3 -> "A" ; e2 -> "B" ; plafond "A"=1 -> e1 evince)
  //    -> re-verification du bucket "A" sur les survivants [e2,e3]  -> 2 appels
  // En forcant la re-verification a classer AUSSI e2 dans "A" (alors que le
  // regroupement l'avait mis dans "B"), le compte re-verifie (2) depasse le
  // plafond (1) -> RetentionInvariantError.
  const script = ["ignore1", "ignore2", "ignore3", "A", "B", "A", "A", "A"];
  let call = 0;
  const classify = () => script[call++];
  configureRetention({ classify, perProjectCap: 1, systemCap: 5 });

  logEvent(null, "tick", { tag: "e1" });
  logEvent(null, "tick", { tag: "e2" });
  assert.throws(() => logEvent(null, "tick", { tag: "e3" }), RetentionInvariantError);
});

test("clearAll reinitialise retentionConfig : une configuration ne fuite jamais vers le test/journal suivant", () => {
  configureRetention({ classify: byPayloadProject, perProjectCap: 1, systemCap: 1 });
  clearAll();
  for (let i = 0; i < MAX_EVENTS + 5; i++) logEvent(null, "tick", { project: "p1", i });
  // Sans le reset de clearAll, la retention par bucket (plafond 1) serait
  // restee active et n'aurait laisse qu'un seul evenement — le comportement
  // legacy MAX_EVENTS (2000) doit s'appliquer a la place.
  assert.equal(getEvents().length, MAX_EVENTS);
});

// --- HIST-V1B2B : configureRetention renvoie un booleen, protege une config valide ---

test("configureRetention renvoie true sur acceptation, false sur rejet", () => {
  assert.equal(configureRetention({ classify: byPayloadProject, perProjectCap: 2000, systemCap: 500 }), true);
  clearAll();
  assert.equal(configureRetention({ classify: byPayloadProject, perProjectCap: -1, systemCap: 500 }), false);
});

test("configureRetention : une configuration invalide NE REMPLACE JAMAIS une configuration deja active et valide", () => {
  configureRetention({ classify: byPayloadProject, perProjectCap: 1, systemCap: 1 });
  const rejected = configureRetention({ classify: "pas une fonction", perProjectCap: 2000, systemCap: 500 });
  assert.equal(rejected, false);
  // La configuration valide precedente (plafond 1) doit rester active — la
  // preuve : logger 2 evenements du meme projet evince encore le PREMIER
  // (plafond 1), exactement comme avant la tentative de rejet. Si le rejet
  // avait silencieusement remis retentionConfig a null, le comportement
  // legacy MAX_EVENTS (2000) s'appliquerait a la place et les DEUX
  // survivraient.
  const e1 = logEvent(null, "decision", { project: "p1" });
  const e2 = logEvent(null, "decision", { project: "p1" });
  assert.deepEqual(
    getEvents().map((e) => e.id),
    [e2.id]
  );
});

test("configureRetention : systemKey mal forme (non-chaine ou chaine vide) est rejete", () => {
  assert.equal(configureRetention({ classify: byPayloadProject, perProjectCap: 2000, systemCap: 500, systemKey: 123 }), false);
  assert.equal(configureRetention({ classify: byPayloadProject, perProjectCap: 2000, systemCap: 500, systemKey: "" }), false);
  assert.equal(configureRetention({ classify: byPayloadProject, perProjectCap: 2000, systemCap: 500, systemKey: "sys" }), true);
});

// --- HIST-V1B2B : loadEvents ne tronque plus, aucun plafond global -----------

test("loadEvents preserve la TOTALITE d'un historique V2 legitime au-dela de MAX_EVENTS (aucune troncature globale)", () => {
  const big = [];
  for (let i = 0; i < MAX_EVENTS + 500; i++) big.push({ id: `e${i}`, runId: null, time: i, type: "tick", payload: {} });
  loadEvents(big);
  assert.equal(getEvents().length, MAX_EVENTS + 500, "un etat V2 legitime peut depasser MAX_EVENTS ; loadEvents ne doit plus jamais le tronquer");
  assert.equal(getEvents()[0].id, "e0", "le debut de l'historique ne doit jamais etre coupe par un plafond global au chargement");
});

test("loadEvents ne mute jamais le TABLEAU recu (copie defensive du conteneur, meme garantie qu'avant B2B)", () => {
  const source = [{ id: "e1", runId: null, time: 1, type: "tick", payload: {} }];
  loadEvents(source);
  removeEvents(["e1"]); // mute le journal INTERNE (events), jamais `source` lui-meme
  assert.equal(source.length, 1, "removeEvents/logEvent ne doivent jamais atteindre le tableau source d'origine, seulement la copie interne de loadEvents");
  logEvent(null, "tick", {});
  assert.equal(source.length, 1, "logEvent ne doit jamais pousser dans le tableau source d'origine non plus");
});

test("HIST-V1B2B : aucun plafond global — 10 projets a 2000 chacun plus System a 500 (20 500 au total) coexistent sans eviction croisee", () => {
  const classify = (event) => (event.payload.project === undefined ? null : event.payload.project);
  configureRetention({ classify, perProjectCap: 2000, systemCap: 500 });
  for (let p = 0; p < 10; p++) {
    for (let i = 0; i < 2000; i++) logEvent(null, "tick", { project: `proj-${p}`, i });
  }
  for (let i = 0; i < 500; i++) logEvent(null, "tick", { i });
  assert.equal(getEvents().length, 20500, "10 x 2000 + 500 = 20500 evenements legitimes doivent tous survivre, sans plafond global");
  for (let p = 0; p < 10; p++) {
    assert.equal(getEvents().filter((e) => e.payload.project === `proj-${p}`).length, 2000, `proj-${p} doit conserver exactement ses 2000 evenements`);
  }
  assert.equal(getEvents().filter((e) => e.payload.project === undefined).length, 500);
});
