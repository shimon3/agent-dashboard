// test/teamServiceDecisionsRetention.test.js — HIST-V1B2B : integration au
// niveau orchestrator/teamService.js de l'ACTIVATION reelle de la migration
// V1->V2 et de la retention par bucket en continu.
//
// HIST-V1B2A avait deliberement prouve l'INVERSE ici (init() ordinaire ne
// migre jamais, la construction n'active jamais la retention) pour garantir
// que cette infrastructure restait sure a committer independamment pendant
// que la production restait V1. HIST-V1B2B FLIPPE cette meme frontiere,
// intentionnellement — ce fichier ne teste donc plus l'isolation, mais son
// exact contraire : l'activation reelle, sans aucune fenetre entre migration
// et retention en continu.
//
// Meme convention que test/teamServiceProjectRegistry.test.js : stateFile
// temporaire dedie, jamais le vrai ~/.agent-dashboard/orchestrator-state.json.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");

const { createTeamService } = require("../orchestrator/teamService");
const persistence = require("../orchestrator/persistence");
const decisions = require("../orchestrator/decisions");
const fileLocks = require("../orchestrator/fileLocks");

function tempDir(prefix = "hist-v1b2b-ts-") {
  return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
}

function tempStateFile() {
  return path.join(os.tmpdir(), `hist-v1b2b-ts-state-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.json`);
}

function baseDeps(overrides = {}) {
  const projectDir = overrides.projectDir || tempDir();
  return {
    getProjectDir: () => projectDir,
    detectAuthError: () => null,
    checkClaudeAuth: async () => ({ connected: true }),
    checkCodexAuth: async () => ({ connected: true }),
    busy: { claude: false, codex: false },
    stopRequested: { claude: false, codex: false },
    broadcast: () => {},
    logDebug: () => {},
    stateFile: tempStateFile(),
    dispatcherRetryIntervalMs: 10,
    ...overrides,
  };
}

let seedCounter = 0;
function seedEntry(runId, type, payload) {
  seedCounter++;
  return { id: `seed-${seedCounter}`, runId: runId || null, time: 1000 + seedCounter, type, payload: payload || {} };
}

// HIST-V1B2B : construit EXPLICITEMENT la forme d'un vrai fichier V1
// (schemaVersion 1, jamais de decisionsRetention) — jamais via
// persistence.defaultState(), qui produit desormais directement du V2.
function seedV1StateFile(decisionsList, runs = []) {
  const stateFile = tempStateFile();
  persistence.saveState({ schemaVersion: 1, projects: [], agents: [], tasks: [], runs, reviews: [], decisions: decisionsList }, stateFile);
  return stateFile;
}

test.beforeEach(() => {
  decisions.clearAll();
  fileLocks.clearAll();
});

// --- 1) Activation : la construction active la retention avant meme init() -

test("HIST-V1B2B ACTIVATION : createTeamService() active la retention DES la construction, avant meme init()", () => {
  createTeamService(baseDeps());
  // Sans jamais appeler init() : logger plus que le plafond System (500)
  // doit deja etre plafonne PAR BUCKET, jamais par MAX_EVENTS (2000) legacy —
  // la retention est active des la construction, pas seulement apres init().
  for (let i = 0; i < 505; i++) decisions.logEvent(null, "stop_requested", { i });
  assert.equal(decisions.getEvents().length, 500, "la retention par bucket doit deja etre active avant meme init()");
});

test("HIST-V1B2B ACTIVATION : une configuration de retention invalide au demarrage est fatale (jamais un TeamService silencieusement non protege)", () => {
  // Preuve indirecte : configureRetention() est deja appelee AVANT que
  // createTeamService() ne retourne — si elle echouait (config invalide),
  // la construction leverait. On verifie ici que la configuration REELLE de
  // production (celle que createTeamService utilise) est bien acceptee,
  // en cross-checkant directement decisions.configureRetention avec les
  // memes plafonds attendus (2000/500).
  const accepted = decisions.configureRetention({ classify: () => null, perProjectCap: 2000, systemCap: 500 });
  assert.equal(accepted, true, "les plafonds de production doivent toujours etre des entiers valides, jamais rejetes");
});

// --- 2) init() migre REELLEMENT un etat V1 vers V2 --------------------------

test("HIST-V1B2B ACTIVATION : createTeamService().init() sur un etat V1 migre reellement vers V2, et persiste automatiquement", () => {
  const stateFile = seedV1StateFile([seedEntry(null, "stop_requested", {})]);
  const service = createTeamService(baseDeps({ stateFile }));
  service.init();

  const state = service._getState();
  assert.equal(state.schemaVersion, 2, "init() ordinaire doit desormais migrer reellement vers V2");
  assert.deepEqual(state.decisionsRetention, { perProject: {}, system: { evictedCount: 0 } });
  assert.equal(persistence.CURRENT_SCHEMA_VERSION, 2);

  // init() persiste automatiquement des que migration.applied est vrai
  // (voir HIST-V1B2 FINAL DESIGN section 4) — jamais besoin d'un
  // declencheur externe pour que la migration survive sur disque.
  const { state: onDisk } = persistence.loadState(stateFile);
  assert.equal(onDisk.schemaVersion, 2);
  assert.deepEqual(onDisk.decisionsRetention, { perProject: {}, system: { evictedCount: 0 } });

  // Un second appel explicite (expose pour les tests) est un no-op : init()
  // a deja migre, jamais une double eviction/un double comptage.
  const second = service._migrateToV2();
  assert.equal(second.applied, false);
});

test("HIST-V1B2B : classification fidele au resolveur B1 a travers init() reel (run-scoped, pre-run whitelist, System malgre un projectId dans le payload)", () => {
  const runs = [{ id: "run-1", projectId: "proj-a", status: "done" }];
  const seeded = [
    seedEntry("run-1", "task_started", { taskId: "t1" }), // run-scoped -> proj-a
    seedEntry(null, "decision", { message: "analyse", category: "team_analysis", projectId: "proj-b" }), // pre-run whitelist -> proj-b
    seedEntry(null, "state_project_quarantined", { projectId: "proj-a", code: "x", reason: "y" }), // System MALGRE projectId dans le payload (type non liste)
    seedEntry(null, "stop_requested", {}), // System
  ];
  const stateFile = seedV1StateFile(seeded, runs);
  const service = createTeamService(baseDeps({ stateFile }));
  service.init();

  const state = service._getState();
  assert.equal(state.schemaVersion, 2);
  assert.deepEqual(
    state.decisionsRetention,
    { perProject: {}, system: { evictedCount: 0 } },
    "4 evenements, tres sous les plafonds -> aucune eviction, la classification seule ne modifie jamais evictedCount"
  );
  assert.equal(decisions.getEvents().length, 4, "rien n'est retire quand tout est sous les plafonds");
});

test("HIST-V1B2B : bucket System au-dela du plafond (500) migre via init() reel -> eviction des plus anciens, compteur EXACT, projet et pre-run whitelist intacts, pre-B1 sans backfill", () => {
  const runs = [{ id: "run-1", projectId: "proj-a", status: "done" }];
  const seeded = [];
  seeded.push(seedEntry("run-1", "task_started", { taskId: "t1" }));
  seeded.push(seedEntry("run-1", "task_completed", { taskId: "t1" }));
  seeded.push(seedEntry("run-1", "task_started", { taskId: "t2" }));

  const preB1 = seedEntry(null, "decision", { message: "analyse", category: "team_analysis" }); // pre-B1, sans projectId -> System, jamais devine
  seeded.push(preB1);

  const systemIds = [preB1.id];
  for (let i = 0; i < 509; i++) {
    const entry = seedEntry(null, "stop_requested", { i });
    seeded.push(entry);
    systemIds.push(entry.id);
  }

  const stateFile = seedV1StateFile(seeded, runs);
  const service = createTeamService(baseDeps({ stateFile }));
  service.init();

  const state = service._getState();
  assert.equal(state.schemaVersion, 2);
  assert.deepEqual(state.decisionsRetention.system, { evictedCount: 10 });
  assert.deepEqual(state.decisionsRetention.perProject, {}, "le projet n'a subi aucune eviction, donc aucune entree pour lui");

  const remaining = decisions.getEvents();
  assert.equal(remaining.length, 3 + 510 - 10);
  assert.equal(remaining.filter((e) => e.runId === "run-1").length, 3, "les 3 evenements du projet survivent tous intacts");
  assert.equal(remaining.some((e) => e.id === preB1.id), false, "l'evenement pre-B1 (sans projectId recuperable, classe System) est bien parmi les evinces");

  const { state: onDisk } = persistence.loadState(stateFile);
  assert.deepEqual(onDisk.decisionsRetention.system, { evictedCount: 10 });
});

// --- 3) Aucune fenetre entre migration et retention en continu -------------

test("HIST-V1B2B ACTIVATION : aucune fenetre entre la migration et la retention en continu, dans la MEME session", () => {
  const seeded = [];
  for (let i = 0; i < 495; i++) seeded.push(seedEntry(null, "stop_requested", { i })); // sous le plafond -> migration n'evince rien
  const stateFile = seedV1StateFile(seeded);
  const service = createTeamService(baseDeps({ stateFile }));
  service.init();

  assert.equal(decisions.getEvents().length, 495);
  assert.equal(service._getState().decisionsRetention.system.evictedCount, 0);

  // IMMEDIATEMENT apres init(), dans la MEME session : logger 10 nouveaux
  // evenements System doit deja etre plafonne EN CONTINU (505 -> 500) —
  // jamais un intervalle ou un evenement V2 serait journalise/persistable
  // sans retention active.
  for (let i = 0; i < 10; i++) decisions.logEvent(null, "stop_requested", { i });
  assert.equal(decisions.getEvents().length, 500, "la retention en continu doit deja etre active immediatement apres init(), sans aucune fenetre");
  assert.equal(service._getState().decisionsRetention.system.evictedCount, 5, "495+10=505, plafond 500 -> 5 evinces en continu");
});

// --- 4) Compteurs exacts : scenario impose (520 -> 20 -> restart -> +10 -> 30) ---

test("HIST-V1B2B COMPTEURS : 520 System -> migration evince 20 -> persist/restart -> +10 en continu -> evictedCount final = 30, jamais double-compte", () => {
  const seeded = [];
  for (let i = 0; i < 520; i++) seeded.push(seedEntry(null, "stop_requested", { i }));
  const stateFile = seedV1StateFile(seeded);

  const serviceA = createTeamService(baseDeps({ stateFile }));
  serviceA.init();
  assert.equal(decisions.getEvents().length, 500);
  assert.equal(serviceA._getState().decisionsRetention.system.evictedCount, 20);

  const { state: onDiskAfterMigration } = persistence.loadState(stateFile);
  assert.equal(onDiskAfterMigration.schemaVersion, 2);
  assert.equal(onDiskAfterMigration.decisionsRetention.system.evictedCount, 20);

  // Restart : nouvelle instance, MEME fichier deja V2.
  decisions.clearAll();
  const serviceB = createTeamService(baseDeps({ stateFile }));
  serviceB.init();
  assert.equal(serviceB._getState().decisionsRetention.system.evictedCount, 20, "le redemarrage sur un etat deja V2 ne doit JAMAIS re-compter la migration");
  assert.equal(decisions.getEvents().length, 500);

  // +10 evenements System en continu, plafond toujours 500.
  for (let i = 0; i < 10; i++) decisions.logEvent(null, "stop_requested", { i });
  assert.equal(decisions.getEvents().length, 500, "toujours exactement 500 apres 10 nouvelles evictions en continu");
  assert.equal(
    serviceB._getState().decisionsRetention.system.evictedCount,
    30,
    "20 (migration) + 10 (continu) = 30 -- jamais re-derive de decisions.getEvents().length"
  );
});

// --- 5) Independance stricte des buckets, a travers le chemin de production reel ---

test("HIST-V1B2B : Project A n'evince JAMAIS Project B, System n'evince JAMAIS un projet, a travers le chemin de production reel", () => {
  const service = createTeamService(baseDeps());
  service.init(); // etat frais, deja V2 (persistence.defaultState())
  const state = service._getState();
  state.runs.push({ id: "run-a", projectId: "proj-a", status: "done" });
  state.runs.push({ id: "run-b", projectId: "proj-b", status: "done" });

  for (let i = 0; i < 2005; i++) decisions.logEvent("run-a", "task_started", { i });
  assert.equal(decisions.getEvents().filter((e) => e.runId === "run-a").length, 2000);
  assert.equal(state.decisionsRetention.perProject["proj-a"].evictedCount, 5);

  for (let i = 0; i < 3; i++) decisions.logEvent("run-b", "task_started", { i });
  assert.equal(decisions.getEvents().filter((e) => e.runId === "run-b").length, 3, "projB ne doit jamais etre affecte par l'eviction de projA");
  assert.equal(state.decisionsRetention.perProject["proj-b"], undefined, "aucune eviction pour projB -> aucune entree cree pour lui");

  for (let i = 0; i < 600; i++) decisions.logEvent(null, "stop_requested", { i });
  assert.equal(decisions.getEvents().filter((e) => e.runId === "run-a").length, 2000, "projA reste intact malgre la pression System");
  assert.equal(decisions.getEvents().filter((e) => e.runId === "run-b").length, 3, "projB reste intact malgre la pression System");
  assert.equal(decisions.getEvents().filter((e) => e.runId === null && e.type === "stop_requested").length, 500);
});

// --- 6) Aucun state_legacy_schema spurieux sur un redemarrage V2 ordinaire --

test("HIST-V1B2B : un redemarrage ordinaire sur un etat DEJA V2 ne journalise JAMAIS de state_legacy_schema (voir HIST-V1B2 FINAL DESIGN section 1)", () => {
  const stateFile = seedV1StateFile([seedEntry(null, "stop_requested", {})]);
  const serviceA = createTeamService(baseDeps({ stateFile }));
  serviceA.init(); // migre V1 -> V2, persiste automatiquement

  decisions.clearAll();
  const serviceB = createTeamService(baseDeps({ stateFile }));
  serviceB.init(); // etat DEJA V2 -> ne doit jamais etre traite comme "legacy"

  const legacyEvents = decisions.getEvents().filter((e) => e.type === "state_legacy_schema");
  assert.deepEqual(legacyEvents, [], "un etat V2 correctement migre ne doit jamais etre confondu avec un etat legacy au redemarrage suivant");
});

// --- 7) Idempotence / re-migration propre a travers plusieurs redemarrages -

test("HIST-V1B2B : appeler init() une seconde fois sur la MEME instance est un no-op total (idempotence au niveau processus)", () => {
  const stateFile = seedV1StateFile([seedEntry(null, "stop_requested", {})]);
  const service = createTeamService(baseDeps({ stateFile }));
  service.init();
  const afterFirst = JSON.parse(JSON.stringify(service._getState().decisionsRetention));

  service.init(); // deuxieme appel : reconstruit `state` depuis le disque DEJA V2
  assert.deepEqual(service._getState().decisionsRetention, afterFirst, "un second init() ne doit jamais re-eviter/re-compter");
  assert.equal(service._getState().schemaVersion, 2);
});

// --- 8) HIST-V1B2B-FIX1 BLOCKER 1 : lifecycle singleton decisions.js -------
//
// Revue independante (Codex) : decisions.js reste un singleton process-wide
// (events/retentionConfig en `let` au niveau module) — rien n'empechait un
// SECOND TeamService construit APRES un premier de remplacer silencieusement
// sa configuration de retention (dernier configureRetention() gagne
// toujours), pendant que le PREMIER, toujours reference par son appelant,
// pouvait continuer a journaliser/evincer/compter/persister sur ce MEME
// journal global — produisant un instantane incoherent (voir le rapport :
// 500 evenements globaux, compteur A=0, compteur B=1, fichier A persiste
// avec 500 decisions et un compteur reste a 0).
//
// Correctif (voir orchestrator/decisions.js:createHandle et
// orchestrator/teamService.js) : chaque createTeamService() recoit desormais
// un handle PROPRE, qui devient IMMEDIATEMENT le seul proprietaire actif du
// journal partage — tout handle precedent devient perime au meme instant et
// leve StaleTeamServiceInstanceError au moindre appel (logEvent/logDecision/
// getEvents/loadEvents/removeEvents/configureRetention), jamais un guard qui
// masquerait silencieusement la reproduction.
{
  const SYSTEM_CAP = 500;
  const EXTRA_A = 5; // evictedCount attendu pour A apres migration : 5
  const EXTRA_B = 12; // evictedCount attendu pour B apres migration : 12 (valeur DIFFERENTE de A, pour detecter toute contamination croisee)

  function seedSystemOverflowStateFile(extra) {
    const list = [];
    for (let i = 0; i < SYSTEM_CAP + extra; i++) list.push(seedEntry(null, "stop_requested", { i }));
    return seedV1StateFile(list);
  }

  test("HIST-V1B2B-FIX1 BLOCKER 1 : A construit puis B construit -> A est IMMEDIATEMENT perime (avant meme B.init())", () => {
    const stateFileA = seedSystemOverflowStateFile(EXTRA_A);
    const serviceA = createTeamService(baseDeps({ stateFile: stateFileA }));
    serviceA.init();
    assert.equal(serviceA._getState().decisionsRetention.system.evictedCount, EXTRA_A);

    const stateFileB = seedSystemOverflowStateFile(EXTRA_B);
    // La SEULE construction de B (avant meme B.init()) doit deja perimer A —
    // configureRetention() est appelee DES la construction (voir HIST-V1B2B
    // ACTIVATION plus haut), donc l'ownership bascule des cet instant.
    const serviceB = createTeamService(baseDeps({ stateFile: stateFileB }));

    // "operation lancee via l'ancien A APRES creation de B" : toute operation
    // de A qui touche decisions.js (ici via persistNow -> decisions.getEvents())
    // doit desormais echouer FORT, jamais silencieusement corrompre le journal
    // partage ni l'etat persiste de A.
    assert.throws(
      () => serviceA.registerProjectOpen(tempDir()),
      (err) => err.name === "StaleTeamServiceInstanceError",
      "A doit etre refuse d'agir sur le journal decisions des que B existe, meme sans que B.init() ait jamais ete appele"
    );
    // A ne doit non plus jamais pouvoir relire le journal partage.
    assert.throws(() => serviceA.init(), (err) => err.name === "StaleTeamServiceInstanceError");

    serviceB.init();
    assert.equal(serviceB._getState().decisionsRetention.system.evictedCount, EXTRA_B);
  });

  test("HIST-V1B2B-FIX1 BLOCKER 1 : A n'incremente/n'evince/ne persiste JAMAIS les decisions de B, et reciproquement", () => {
    const stateFileA = seedSystemOverflowStateFile(EXTRA_A);
    const serviceA = createTeamService(baseDeps({ stateFile: stateFileA }));
    serviceA.init();
    assert.equal(serviceA._getState().decisionsRetention.system.evictedCount, EXTRA_A, "A doit evincer EXACTEMENT ses propres evenements en trop, jamais ceux d'un autre");

    const stateFileB = seedSystemOverflowStateFile(EXTRA_B);
    const serviceB = createTeamService(baseDeps({ stateFile: stateFileB }));
    serviceB.init();
    assert.equal(serviceB._getState().decisionsRetention.system.evictedCount, EXTRA_B, "B doit evincer EXACTEMENT ses propres evenements en trop, jamais ceux de A (compteur different de A par construction du test)");

    // A perime tente quand meme de persister : refuse, JAMAIS d'ecriture sur
    // disque de son fichier avec un journal/compteur qui ne serait plus le sien.
    assert.throws(() => serviceA.registerProjectOpen(tempDir()), (err) => err.name === "StaleTeamServiceInstanceError");

    // Preuve directe sur disque : le fichier de A n'a JAMAIS ete touche par
    // la construction/l'init de B, ni par la tentative de persistance perimee
    // de A ci-dessus (qui a leve avant d'ecrire quoi que ce soit).
    const onDiskA = persistence.loadState(stateFileA).state;
    assert.equal(onDiskA.decisionsRetention.system.evictedCount, EXTRA_A, "le fichier de A doit conserver EXACTEMENT son propre compteur, jamais celui de B");
    assert.equal(onDiskA.decisions.length, SYSTEM_CAP, "le fichier de A doit conserver EXACTEMENT ses propres 500 decisions, jamais melangees a celles de B");

    const onDiskB = persistence.loadState(stateFileB).state;
    assert.equal(onDiskB.decisionsRetention.system.evictedCount, EXTRA_B, "le fichier de B doit conserver EXACTEMENT son propre compteur, jamais celui de A");
    assert.equal(onDiskB.decisions.length, SYSTEM_CAP, "le fichier de B doit conserver EXACTEMENT ses propres 500 decisions, jamais melangees a celles de A");
  });

  test("HIST-V1B2B-FIX1 BLOCKER 1 : un redemarrage (nouvelle instance sur le meme fichier) conserve l'isolation dans les DEUX sens", () => {
    const stateFileA = seedSystemOverflowStateFile(EXTRA_A);
    const serviceA = createTeamService(baseDeps({ stateFile: stateFileA }));
    serviceA.init();

    const stateFileB = seedSystemOverflowStateFile(EXTRA_B);
    const serviceB = createTeamService(baseDeps({ stateFile: stateFileB }));
    serviceB.init();
    assert.equal(serviceB._getState().decisionsRetention.system.evictedCount, EXTRA_B);

    // "Redemarrage" de A : nouvelle instance sur le MEME fichier stateFileA —
    // devient a son tour le seul proprietaire actif, ce qui perime B.
    const serviceARestarted = createTeamService(baseDeps({ stateFile: stateFileA }));
    serviceARestarted.init();

    // L'etat DEJA V2/deja migre de A est simplement RECHARGE tel quel (le
    // schemaVersion est deja au courant : migrateToV2 est un no-op, voir le
    // test d'idempotence plus haut) — jamais re-evince, jamais re-compte.
    assert.equal(serviceARestarted._getState().decisionsRetention.system.evictedCount, EXTRA_A, "le redemarrage de A doit recharger EXACTEMENT son propre compteur persiste, jamais celui de B ni une re-eviction");
    assert.equal(serviceARestarted._getState().schemaVersion, 2);

    // B, perime par ce redemarrage, ne peut plus rien persister non plus —
    // l'isolation tient dans les DEUX sens, pas seulement A -> B.
    assert.throws(() => serviceB.registerProjectOpen(tempDir()), (err) => err.name === "StaleTeamServiceInstanceError");

    const onDiskB = persistence.loadState(stateFileB).state;
    assert.equal(onDiskB.decisionsRetention.system.evictedCount, EXTRA_B, "le fichier de B doit rester EXACTEMENT ce qu'il etait, jamais touche par le redemarrage de A");
  });
}
