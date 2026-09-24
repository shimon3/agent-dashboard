// test/teamServiceDecisionsRetention.test.js — HIST-V1B2A : integration au
// niveau orchestrator/teamService.js pour l'infrastructure preparatoire de
// retention/migration (orchestrator/decisionsRetention.js,
// decisions.configureRetention/removeEvents, teamService._migrateToV2).
//
// Deux familles de tests :
//  1) L'ISOLATION : la migration/retention ne s'active JAMAIS toute seule —
//     un createTeamService().init() ordinaire sur un etat V1 doit se
//     comporter EXACTEMENT comme avant HIST-V1B2A (voir HIST-V1B2A
//     IMPLEMENTATION, section 5 : preuve que ce lot est sur a committer
//     independamment).
//  2) La MIGRATION elle-meme, appelee DIRECTEMENT via service._migrateToV2()
//     (jamais via init() dans ce lot) — classification, eviction, compteurs,
//     idempotence.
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

function tempDir(prefix = "hist-v1b2a-ts-") {
  return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
}

function tempStateFile() {
  return path.join(os.tmpdir(), `hist-v1b2a-ts-state-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.json`);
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

function seedStateFile(decisionsList, runs = []) {
  const stateFile = tempStateFile();
  persistence.saveState({ ...persistence.defaultState(), decisions: decisionsList, runs }, stateFile);
  return stateFile;
}

test.beforeEach(() => {
  decisions.clearAll();
  fileLocks.clearAll();
});

// --- 1) Isolation : B2A n'active jamais V2/la retention en production ------

test("HIST-V1B2A ISOLATION : createTeamService().init() sur un etat V1 ne migre JAMAIS vers V2 et n'active JAMAIS la retention", () => {
  const seeded = [
    seedEntry(null, "state_corrupted", {}),
    seedEntry(null, "decision", { message: "x", category: "team_analysis", projectId: "proj-a" }),
  ];
  const stateFile = seedStateFile(seeded, [{ id: "run-1", projectId: "proj-a", status: "done" }]);

  const service = createTeamService(baseDeps({ stateFile }));
  service.init();

  const state = service._getState();
  assert.equal(state.schemaVersion, 1, "init() ordinaire ne doit JAMAIS bumper schemaVersion vers 2");
  assert.equal("decisionsRetention" in state, false, "aucune retention V2 ne doit apparaitre sans migration explicite");
  assert.equal(persistence.CURRENT_SCHEMA_VERSION, 1, "CURRENT_SCHEMA_VERSION doit rester 1 en B2A");

  // Persistance normale (registerProjectOpen declenche un vrai persistNow(),
  // voir orchestrator/teamService.js) : relue depuis le disque, l'etat doit
  // rester V1, jamais gagner decisionsRetention silencieusement.
  service.registerProjectOpen(tempDir());
  const { state: onDisk } = persistence.loadState(stateFile);
  assert.equal(onDisk.schemaVersion, 1);
  assert.equal("decisionsRetention" in onDisk, false);

  // La retention n'est pas activee merement par la creation/l'init() du
  // service : journaliser un grand nombre d'evenements suit encore le
  // comportement legacy MAX_EVENTS global, jamais un plafond par bucket.
  for (let i = 0; i < decisions.MAX_EVENTS + 5; i++) decisions.logEvent(null, "tick", { i });
  assert.equal(decisions.getEvents().length, decisions.MAX_EVENTS, "retention non activee -> comportement MAX_EVENTS legacy inchange");
});

// --- 2) migrateToV2 : appelable directement, jamais depuis init() ----------

test("_migrateToV2 : etat sans aucune decision -> V2 avec compteurs a zero, idempotent", () => {
  const stateFile = seedStateFile([], []);
  const service = createTeamService(baseDeps({ stateFile }));
  service.init();

  const result = service._migrateToV2();
  assert.equal(result.applied, true);
  assert.deepEqual(result.evictedIds, []);

  const state = service._getState();
  assert.equal(state.schemaVersion, 2);
  assert.deepEqual(state.decisionsRetention, { perProject: {}, system: { evictedCount: 0 } });

  // Idempotence sous la garde de schemaVersion : un second appel est un
  // no-op total, jamais une double eviction/un double comptage.
  const second = service._migrateToV2();
  assert.equal(second.applied, false);
  assert.deepEqual(service._getState().decisionsRetention, { perProject: {}, system: { evictedCount: 0 } });
});

test("_migrateToV2 : classification fidele au resolveur B1 (run-scoped, pre-run whitelist, System malgre un projectId dans le payload)", () => {
  const runs = [{ id: "run-1", projectId: "proj-a", status: "done" }];
  const seeded = [
    seedEntry("run-1", "task_started", { taskId: "t1" }), // run-scoped -> proj-a
    seedEntry(null, "decision", { message: "analyse", category: "team_analysis", projectId: "proj-b" }), // pre-run whitelist -> proj-b
    seedEntry(null, "state_project_quarantined", { projectId: "proj-a", code: "x", reason: "y" }), // System MALGRE projectId dans le payload (type non liste)
    seedEntry(null, "stop_requested", {}), // System
  ];
  const stateFile = seedStateFile(seeded, runs);
  const service = createTeamService(baseDeps({ stateFile }));
  service.init();

  const result = service._migrateToV2();
  assert.equal(result.applied, true);
  assert.deepEqual(result.evictedIds, [], "4 evenements, tres sous les plafonds -> aucune eviction");

  const state = service._getState();
  assert.equal(state.schemaVersion, 2);
  assert.deepEqual(
    state.decisionsRetention,
    { perProject: {}, system: { evictedCount: 0 } },
    "aucune eviction : la classification seule ne modifie jamais evictedCount"
  );
  assert.equal(decisions.getEvents().length, 4, "rien n'est retire quand tout est sous les plafonds");
});

test("_migrateToV2 : bucket System au-dela du plafond (500) -> eviction des plus anciens, compteur EXACT, projet et pre-run whitelist intacts, pre-B1 sans backfill", () => {
  const runs = [{ id: "run-1", projectId: "proj-a", status: "done" }];
  const seeded = [];

  // 3 evenements run-scoped (proj-a), tres sous son plafond (2000) — doivent
  // survivre intacts quelle que soit la pression sur le bucket System.
  seeded.push(seedEntry("run-1", "task_started", { taskId: "t1" }));
  seeded.push(seedEntry("run-1", "task_completed", { taskId: "t1" }));
  seeded.push(seedEntry("run-1", "task_started", { taskId: "t2" }));

  // Un evenement "pre-B1" : type whitelist mais SANS payload.projectId
  // (simule une decision journalisee avant HIST-V1B1) -> DOIT retomber sur
  // System, jamais devine (DEFER BACKFILL) — place en PREMIER parmi les
  // candidats System pour etre le premier evince si la classification est
  // correcte.
  const preB1 = seedEntry(null, "decision", { message: "analyse", category: "team_analysis" });
  seeded.push(preB1);

  // 509 evenements System reels supplementaires -> total System = 510,
  // plafond 500 -> 10 evinces (les 10 plus anciens, dont preB1 en premier).
  const systemIds = [preB1.id];
  for (let i = 0; i < 509; i++) {
    const entry = seedEntry(null, "stop_requested", { i });
    seeded.push(entry);
    systemIds.push(entry.id);
  }

  const stateFile = seedStateFile(seeded, runs);
  const service = createTeamService(baseDeps({ stateFile }));
  service.init();

  const result = service._migrateToV2();
  assert.equal(result.applied, true);
  assert.equal(result.evictedIds.length, 10);
  assert.deepEqual(result.evictedIds, systemIds.slice(0, 10), "les 10 plus anciens evenements System, jamais les plus recents ni un evenement du projet");
  assert.equal(result.evictedIds[0], preB1.id, "l'evenement pre-B1 (sans projectId recuperable) est bien classe System, jamais devine vers un projet");

  const state = service._getState();
  assert.equal(state.schemaVersion, 2);
  assert.deepEqual(state.decisionsRetention.system, { evictedCount: 10 });
  assert.deepEqual(state.decisionsRetention.perProject, {}, "le projet n'a subi aucune eviction, donc aucune entree pour lui");

  const remaining = decisions.getEvents();
  assert.equal(remaining.length, 3 + 510 - 10);
  assert.equal(remaining.filter((e) => e.runId === "run-1").length, 3, "les 3 evenements du projet survivent tous intacts");

  // Idempotence : un second appel apres une VRAIE eviction reste un no-op.
  const second = service._migrateToV2();
  assert.equal(second.applied, false);
  assert.deepEqual(service._getState().decisionsRetention.system, { evictedCount: 10 });
  assert.equal(decisions.getEvents().length, 3 + 510 - 10);
});

test("_migrateToV2 ne persiste jamais elle-meme : appeler persistNow() separement (via registerProjectOpen) refletera V2 sur disque, jamais avant", () => {
  const stateFile = seedStateFile([seedEntry(null, "stop_requested", {})], []);
  const service = createTeamService(baseDeps({ stateFile }));
  service.init();

  // Avant migrateToV2 : toujours V1 sur disque.
  assert.equal(persistence.loadState(stateFile).state.schemaVersion, 1);

  service._migrateToV2();
  // Mutation en memoire deja effective...
  assert.equal(service._getState().schemaVersion, 2);
  // ...mais RIEN n'a ete ecrit sur disque tant qu'aucun persistNow() n'a ete
  // declenche (migrateToV2 ne persiste jamais elle-meme).
  assert.equal(persistence.loadState(stateFile).state.schemaVersion, 1, "migrateToV2 ne doit jamais appeler persistNow() elle-meme");

  service.registerProjectOpen(tempDir());
  assert.equal(persistence.loadState(stateFile).state.schemaVersion, 2, "un persistNow() ulterieur reflete bien la migration deja appliquee en memoire");
});
