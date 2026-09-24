const test = require("node:test");
const assert = require("node:assert/strict");
const { logEvent, logDecision, getEvents, loadEvents, onEvent, clearAll, MAX_EVENTS } = require("../orchestrator/decisions");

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
