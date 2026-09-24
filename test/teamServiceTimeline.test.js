// test/teamServiceTimeline.test.js — HIST-V1C : orchestrator/teamService.js
// getProjectTimeline(projectId, options) — Timeline persistee d'UN projet
// EXPLICITE (jamais currentProjectId(), a la difference de getHistory()/
// getRunDetail() deja testes ailleurs). Meme convention que
// test/teamServiceDecisionsRetention.test.js : stateFile temporaire dedie,
// seedV1StateFile()/seedEntry() pour construire directement des runs/
// decisions sans jamais passer par un vrai appel CLI (runOnce n'est jamais
// invoque dans ce fichier).

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");

const { createTeamService } = require("../orchestrator/teamService");
const persistence = require("../orchestrator/persistence");
const decisions = require("../orchestrator/decisions");
const fileLocks = require("../orchestrator/fileLocks");
const timelineCursor = require("../orchestrator/timelineCursor");
const projectContext = require("../orchestrator/projectContext");
const projectMilestones = require("../orchestrator/projectMilestones");

const PROJECT_A = "a".repeat(16);
const PROJECT_B = "b".repeat(16);
const PROJECT_C = "c".repeat(16);

function tempDir(prefix = "hist-v1c-ts-") {
  return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
}

function tempStateFile() {
  return path.join(os.tmpdir(), `hist-v1c-ts-state-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.json`);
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
function seedEntry(runId, type, payload, time) {
  seedCounter++;
  return { id: `seed-${seedCounter}`, runId: runId || null, time: time !== undefined ? time : 1000 + seedCounter, type, payload: payload || {} };
}

function seedV1StateFile(decisionsList, runs = []) {
  const stateFile = tempStateFile();
  persistence.saveState({ schemaVersion: 1, projects: [], agents: [], tasks: [], runs, reviews: [], decisions: decisionsList }, stateFile);
  return stateFile;
}

test.beforeEach(() => {
  decisions.clearAll();
  fileLocks.clearAll();
});

// --- 1/2 : isolation stricte A/B ---------------------------------------

test("HIST-V1C : A ne voit jamais les evenements de B", () => {
  const runs = [
    { id: "run-a", projectId: PROJECT_A, status: "done" },
    { id: "run-b", projectId: PROJECT_B, status: "done" },
  ];
  const eA = seedEntry("run-a", "task_completed", { taskId: "ta" });
  const eB = seedEntry("run-b", "task_completed", { taskId: "tb" });
  const stateFile = seedV1StateFile([eA, eB], runs);
  const service = createTeamService(baseDeps({ stateFile }));
  service.init();

  const timelineA = service.getProjectTimeline(PROJECT_A);
  assert.equal(timelineA.events.length, 1);
  assert.equal(timelineA.events[0].id, eA.id);
  assert.ok(!timelineA.events.some((e) => e.id === eB.id), "A ne doit jamais contenir un evenement de B");
});

test("HIST-V1C : B ne voit jamais les evenements de A", () => {
  const runs = [
    { id: "run-a", projectId: PROJECT_A, status: "done" },
    { id: "run-b", projectId: PROJECT_B, status: "done" },
  ];
  const eA = seedEntry("run-a", "task_completed", { taskId: "ta" });
  const eB = seedEntry("run-b", "task_completed", { taskId: "tb" });
  const stateFile = seedV1StateFile([eA, eB], runs);
  const service = createTeamService(baseDeps({ stateFile }));
  service.init();

  const timelineB = service.getProjectTimeline(PROJECT_B);
  assert.equal(timelineB.events.length, 1);
  assert.equal(timelineB.events[0].id, eB.id);
  assert.ok(!timelineB.events.some((e) => e.id === eA.id), "B ne doit jamais contenir un evenement de A");
});

// --- 3/4 : System et non-attribue exclus --------------------------------

test("HIST-V1C : un evenement System (runId null, type non pre-run) n'apparait dans AUCUN projet", () => {
  const runs = [{ id: "run-a", projectId: PROJECT_A, status: "done" }];
  const eSystem = seedEntry(null, "stop_requested", {});
  const eA = seedEntry("run-a", "task_completed", {});
  const stateFile = seedV1StateFile([eSystem, eA], runs);
  const service = createTeamService(baseDeps({ stateFile }));
  service.init();

  const timelineA = service.getProjectTimeline(PROJECT_A);
  assert.ok(!timelineA.events.some((e) => e.id === eSystem.id), "System ne doit jamais apparaitre dans la Timeline d'un projet reel");

  // Interroger un second projet CONNU (registre absent ici -> seede via un
  // run dedie) confirme que System n'apparait nulle part, pas seulement pas
  // dans A.
  const runs2 = [...runs, { id: "run-b", projectId: PROJECT_B, status: "done" }];
  const stateFile2 = seedV1StateFile([eSystem, eA], runs2);
  const service2 = createTeamService(baseDeps({ stateFile: stateFile2 }));
  service2.init();
  const timelineB = service2.getProjectTimeline(PROJECT_B);
  assert.equal(timelineB.events.length, 0);
});

test("HIST-V1C : un evenement non-attribuable (runId pointant vers un run inconnu) est exclu de tout projet", () => {
  const runs = [{ id: "run-a", projectId: PROJECT_A, status: "done" }];
  const eGhost = seedEntry("run-ghost-does-not-exist", "task_completed", {});
  const eA = seedEntry("run-a", "task_completed", {});
  const stateFile = seedV1StateFile([eGhost, eA], runs);
  const service = createTeamService(baseDeps({ stateFile }));
  service.init();

  const timelineA = service.getProjectTimeline(PROJECT_A);
  assert.ok(!timelineA.events.some((e) => e.id === eGhost.id), "un evenement non-attribuable ne doit jamais apparaitre, meme dans le projet le plus proche/actif");
});

// --- 5/6/7 : projet connu vide, projectId inconnu, projectId mal forme --

test("HIST-V1C : projet connu (via un run) mais sans evenement -> 200, events vide", () => {
  const runs = [{ id: "run-a", projectId: PROJECT_A, status: "done" }];
  const stateFile = seedV1StateFile([], runs);
  const service = createTeamService(baseDeps({ stateFile }));
  service.init();

  const timeline = service.getProjectTimeline(PROJECT_A);
  assert.deepEqual(timeline.events, []);
  assert.deepEqual(timeline.pageInfo, { nextCursor: null, hasMore: false, limit: 50 });
  assert.deepEqual(timeline.retention, { evictedCount: 0 });
});

test("HIST-V1C : projectId bien forme mais jamais vu -> PROJECT_NOT_FOUND", () => {
  const stateFile = seedV1StateFile([], []);
  const service = createTeamService(baseDeps({ stateFile }));
  service.init();

  assert.throws(
    () => service.getProjectTimeline("f".repeat(16)),
    (err) => err.apiCode === "PROJECT_NOT_FOUND"
  );
});

test("HIST-V1C : projectId mal forme -> INVALID_PROJECT_ID", () => {
  const stateFile = seedV1StateFile([], []);
  const service = createTeamService(baseDeps({ stateFile }));
  service.init();

  for (const bad of ["not-hex", "", "a".repeat(15), "a".repeat(17), "A".repeat(16).slice(0, 15) + "!"]) {
    assert.throws(
      () => service.getProjectTimeline(bad),
      (err) => err.apiCode === "INVALID_PROJECT_ID",
      `attendu INVALID_PROJECT_ID pour ${JSON.stringify(bad)}`
    );
  }
});

// --- 8/9 : pagination et ordre stable ------------------------------------

test("HIST-V1C : pagination page 1 / page 2 sans doublon ni trou", () => {
  const runs = [{ id: "run-a", projectId: PROJECT_A, status: "done" }];
  const seeded = [];
  for (let i = 0; i < 5; i++) seeded.push(seedEntry("run-a", "task_queued", { i }));
  const stateFile = seedV1StateFile(seeded, runs);
  const service = createTeamService(baseDeps({ stateFile }));
  service.init();

  const page1 = service.getProjectTimeline(PROJECT_A, { limit: 2 });
  assert.equal(page1.events.length, 2);
  assert.equal(page1.pageInfo.hasMore, true);
  assert.ok(page1.pageInfo.nextCursor);

  const page2 = service.getProjectTimeline(PROJECT_A, { limit: 2, cursor: page1.pageInfo.nextCursor });
  assert.equal(page2.events.length, 2);
  assert.equal(page2.pageInfo.hasMore, true);

  const page3 = service.getProjectTimeline(PROJECT_A, { limit: 2, cursor: page2.pageInfo.nextCursor });
  assert.equal(page3.events.length, 1);
  assert.equal(page3.pageInfo.hasMore, false);
  assert.equal(page3.pageInfo.nextCursor, null);

  const collected = [...page1.events, ...page2.events, ...page3.events].map((e) => e.id);
  const expected = seeded
    .slice()
    .reverse()
    .map((e) => e.id);
  assert.deepEqual(collected, expected, "les 3 pages concatenees doivent reproduire EXACTEMENT l'ordre complet, sans doublon ni trou");
});

test("HIST-V1C : ordre stable, plus recent d'abord, base sur l'ordre physique du tableau (jamais un tri sur time)", () => {
  const runs = [{ id: "run-a", projectId: PROJECT_A, status: "done" }];
  // Deux evenements au MEME horodatage (collision Date.now() simulee) :
  // si l'ordre etait recalcule via un tri sur `time`, leur ordre relatif
  // deviendrait indetermine/instable. En preservant l'ordre PHYSIQUE
  // (insertion), e2 doit TOUJOURS rester juste apres e1 dans la vue
  // "plus recent d'abord" (reverse), quel que soit leur `time` identique.
  const e1 = seedEntry("run-a", "task_queued", { i: 1 }, 5000);
  const e2 = seedEntry("run-a", "task_started", { i: 2 }, 5000);
  const e3 = seedEntry("run-a", "task_completed", { i: 3 }, 5000);
  const stateFile = seedV1StateFile([e1, e2, e3], runs);
  const service = createTeamService(baseDeps({ stateFile }));
  service.init();

  const first = service.getProjectTimeline(PROJECT_A).events.map((e) => e.id);
  const second = service.getProjectTimeline(PROJECT_A).events.map((e) => e.id);
  assert.deepEqual(first, second, "deux appels identiques doivent produire EXACTEMENT le meme ordre");
  assert.deepEqual(first, [e3.id, e2.id, e1.id], "plus recent d'abord = reverse() de l'ordre d'insertion, jamais un tri sur time identique");
});

// --- 10/11/12/13 : contrat cursor ----------------------------------------

test("HIST-V1C : cursor syntaxiquement invalide -> INVALID_CURSOR", () => {
  const runs = [{ id: "run-a", projectId: PROJECT_A, status: "done" }];
  const stateFile = seedV1StateFile([seedEntry("run-a", "task_queued", {})], runs);
  const service = createTeamService(baseDeps({ stateFile }));
  service.init();

  for (const bad of ["!!!not-base64-json!!!", "", "   "]) {
    assert.throws(
      () => service.getProjectTimeline(PROJECT_A, { cursor: bad }),
      (err) => err.apiCode === "INVALID_CURSOR"
    );
  }
});

test("HIST-V1C : cursor valide referencant un evenement REELLEMENT evince par la retention -> CURSOR_EXPIRED", () => {
  const runs = [{ id: "run-a", projectId: PROJECT_A, status: "done" }];
  const seeded = [];
  const OVER = 5; // HIST_V1B2_PER_PROJECT_CAP (2000) + OVER, evictedCount attendu = OVER
  for (let i = 0; i < 2000 + OVER; i++) seeded.push(seedEntry("run-a", "task_queued", { i }));
  const stateFile = seedV1StateFile(seeded, runs);
  const service = createTeamService(baseDeps({ stateFile }));
  service.init();

  // Les OVER premiers seedes (les plus anciens, index physique le plus
  // faible) sont exactement ceux evinces (voir decisionsRetention.js :
  // "l'entree du plus faible index physique est evincee en premier").
  const evictedCursor = timelineCursor.encodeCursor(seeded[0].id);
  assert.throws(
    () => service.getProjectTimeline(PROJECT_A, { cursor: evictedCursor }),
    (err) => err.apiCode === "CURSOR_EXPIRED"
  );
});

test("HIST-V1C : cursor valide avec un ID INVENTE (jamais existe) -> EXACTEMENT le meme CURSOR_EXPIRED", () => {
  const runs = [{ id: "run-a", projectId: PROJECT_A, status: "done" }];
  const stateFile = seedV1StateFile([seedEntry("run-a", "task_queued", {})], runs);
  const service = createTeamService(baseDeps({ stateFile }));
  service.init();

  const fabricated = timelineCursor.encodeCursor("totally-invented-id-never-logged");
  assert.throws(
    () => service.getProjectTimeline(PROJECT_A, { cursor: fabricated }),
    (err) => err.apiCode === "CURSOR_EXPIRED"
  );
});

test("HIST-V1C : cursor d'un evenement REEL de A envoye contre B -> le meme CURSOR_EXPIRED, jamais une fuite d'existence cross-projet", () => {
  const runs = [
    { id: "run-a", projectId: PROJECT_A, status: "done" },
    { id: "run-b", projectId: PROJECT_B, status: "done" },
  ];
  const eA = seedEntry("run-a", "task_completed", {});
  const eB = seedEntry("run-b", "task_completed", {});
  const stateFile = seedV1StateFile([eA, eB], runs);
  const service = createTeamService(baseDeps({ stateFile }));
  service.init();

  const cursorFromA = timelineCursor.encodeCursor(eA.id);
  assert.throws(
    () => service.getProjectTimeline(PROJECT_B, { cursor: cursorFromA }),
    (err) => err.apiCode === "CURSOR_EXPIRED",
    "un id valide mais appartenant a un AUTRE projet ne doit jamais produire un code different (ni reveler qu'il existe ailleurs)"
  );
});

// --- 14 : retention.evictedCount exact ------------------------------------

test("HIST-V1C : retention.evictedCount reflete EXACTEMENT le compteur reel de ce projet", () => {
  const runs = [{ id: "run-a", projectId: PROJECT_A, status: "done" }];
  const OVER = 17;
  const seeded = [];
  for (let i = 0; i < 2000 + OVER; i++) seeded.push(seedEntry("run-a", "task_queued", { i }));
  const stateFile = seedV1StateFile(seeded, runs);
  const service = createTeamService(baseDeps({ stateFile }));
  service.init();

  const timeline = service.getProjectTimeline(PROJECT_A);
  assert.equal(timeline.retention.evictedCount, OVER);
  assert.equal(timeline.retention.evictedCount, service._getState().decisionsRetention.perProject[PROJECT_A].evictedCount);
});

// --- 15 : restart ----------------------------------------------------------

test("HIST-V1C : un redemarrage (nouvelle instance sur le meme fichier) reproduit EXACTEMENT la meme Timeline", () => {
  const runs = [{ id: "run-a", projectId: PROJECT_A, status: "done" }];
  const seeded = [seedEntry("run-a", "task_completed", { i: 1 }), seedEntry("run-a", "task_failed", { i: 2 })];
  const stateFile = seedV1StateFile(seeded, runs);

  const service1 = createTeamService(baseDeps({ stateFile }));
  service1.init();
  const before = service1.getProjectTimeline(PROJECT_A);

  const service2 = createTeamService(baseDeps({ stateFile }));
  service2.init();
  const after = service2.getProjectTimeline(PROJECT_A);

  assert.deepEqual(
    after.events.map((e) => e.id),
    before.events.map((e) => e.id)
  );
  assert.deepEqual(after.retention, before.retention);
});

// --- 16 : plusieurs projets -------------------------------------------

test("HIST-V1C : plusieurs projets sur le meme fichier restent chacun isoles", () => {
  const runs = [
    { id: "run-a", projectId: PROJECT_A, status: "done" },
    { id: "run-b", projectId: PROJECT_B, status: "done" },
    { id: "run-c", projectId: PROJECT_C, status: "done" },
  ];
  const eA = [seedEntry("run-a", "task_completed", {}), seedEntry("run-a", "task_failed", {})];
  const eB = [seedEntry("run-b", "task_completed", {})];
  const eC = [];
  const stateFile = seedV1StateFile([...eA, ...eB, ...eC], runs);
  const service = createTeamService(baseDeps({ stateFile }));
  service.init();

  assert.equal(service.getProjectTimeline(PROJECT_A).events.length, 2);
  assert.equal(service.getProjectTimeline(PROJECT_B).events.length, 1);
  assert.equal(service.getProjectTimeline(PROJECT_C).events.length, 0);
});

// --- 17 : filtres kind/runId/since/until ---------------------------------

test("HIST-V1C : filtres kind, runId, since, until", () => {
  const runs = [
    { id: "run-a1", projectId: PROJECT_A, status: "done" },
    { id: "run-a2", projectId: PROJECT_A, status: "done" },
  ];
  const e1 = seedEntry("run-a1", "task_completed", { taskId: "t1" }, 1000);
  const e2 = seedEntry("run-a1", "task_failed", { taskId: "t1" }, 2000);
  const e3 = seedEntry("run-a2", "task_completed", { taskId: "t2" }, 3000);
  const e4 = { id: "decision-1", runId: "run-a1", time: 4000, type: "decision", payload: { message: "x", category: "team_start" } };
  const stateFile = seedV1StateFile([e1, e2, e3, e4], runs);
  const service = createTeamService(baseDeps({ stateFile }));
  service.init();

  // kind = event.type direct
  const byKindType = service.getProjectTimeline(PROJECT_A, { kind: "task_completed" });
  assert.deepEqual(
    byKindType.events.map((e) => e.id).sort(),
    [e1.id, e3.id].sort()
  );

  // kind = payload.category pour un evenement "decision"
  const byKindCategory = service.getProjectTimeline(PROJECT_A, { kind: "team_start" });
  assert.deepEqual(byKindCategory.events.map((e) => e.id), [e4.id]);
  assert.equal(byKindCategory.events[0].kind, "decision");
  assert.equal(byKindCategory.events[0].category, "team_start");

  // runId
  const byRun = service.getProjectTimeline(PROJECT_A, { runId: "run-a2" });
  assert.deepEqual(byRun.events.map((e) => e.id), [e3.id]);

  // since/until (bornes inclusives)
  const byRange = service.getProjectTimeline(PROJECT_A, {
    since: new Date(2000).toISOString(),
    until: new Date(3000).toISOString(),
  });
  assert.deepEqual(
    byRange.events.map((e) => e.id).sort(),
    [e2.id, e3.id].sort()
  );

  // since/until mal forme
  assert.throws(
    () => service.getProjectTimeline(PROJECT_A, { since: "pas-une-date" }),
    (err) => err.apiCode === "INVALID_DATE_RANGE"
  );
  assert.throws(
    () => service.getProjectTimeline(PROJECT_A, { since: new Date(5000).toISOString(), until: new Date(1000).toISOString() }),
    (err) => err.apiCode === "INVALID_DATE_RANGE"
  );
});

// --- 18/19 : limit defaut et invalide -------------------------------------

test("HIST-V1C : limit par defaut = 50", () => {
  const runs = [{ id: "run-a", projectId: PROJECT_A, status: "done" }];
  const seeded = [];
  for (let i = 0; i < 60; i++) seeded.push(seedEntry("run-a", "task_queued", { i }));
  const stateFile = seedV1StateFile(seeded, runs);
  const service = createTeamService(baseDeps({ stateFile }));
  service.init();

  const timeline = service.getProjectTimeline(PROJECT_A);
  assert.equal(timeline.events.length, 50);
  assert.equal(timeline.pageInfo.limit, 50);
  assert.equal(timeline.pageInfo.hasMore, true);
});

test("HIST-V1C : limit > 200 ou invalide -> INVALID_LIMIT, jamais un clamp silencieux", () => {
  const runs = [{ id: "run-a", projectId: PROJECT_A, status: "done" }];
  const stateFile = seedV1StateFile([seedEntry("run-a", "task_queued", {})], runs);
  const service = createTeamService(baseDeps({ stateFile }));
  service.init();

  for (const bad of [0, -1, 201, 1.5, "abc", ""]) {
    assert.throws(
      () => service.getProjectTimeline(PROJECT_A, { limit: bad }),
      (err) => err.apiCode === "INVALID_LIMIT",
      `attendu INVALID_LIMIT pour ${JSON.stringify(bad)}`
    );
  }
  // Bornes acceptees
  assert.doesNotThrow(() => service.getProjectTimeline(PROJECT_A, { limit: 1 }));
  assert.doesNotThrow(() => service.getProjectTimeline(PROJECT_A, { limit: 200 }));
});

// --- 20 : instance perimee (HIST-V1B2B-FIX1) ------------------------------

test("HIST-V1C : un TeamService perime (remplace par une instance plus recente) leve StaleTeamServiceInstanceError sur getProjectTimeline", () => {
  const runs = [{ id: "run-a", projectId: PROJECT_A, status: "done" }];
  const stateFileA = seedV1StateFile([seedEntry("run-a", "task_queued", {})], runs);
  const serviceA = createTeamService(baseDeps({ stateFile: stateFileA }));
  serviceA.init();

  const stateFileB = seedV1StateFile([], []);
  const serviceB = createTeamService(baseDeps({ stateFile: stateFileB }));
  serviceB.init();

  assert.throws(
    () => serviceA.getProjectTimeline(PROJECT_A),
    (err) => err.name === "StaleTeamServiceInstanceError",
    "getProjectTimeline doit heriter de la protection FIX1 (voir decisions.js:createHandle) sans garde supplementaire"
  );
});

// --- HIST-V1C : getProjects() etendu (reachable + tri) --------------------
// Utilise par la route GET /api/projects (voir server.js et test/timelineRoute.test.js
// pour les tests HTTP correspondants, y compris l'omission de `path`).

// projectId doit reellement correspondre a computeProjectId(path) — sinon
// stateValidator (SEC-P0.6A) met l'enregistrement en quarantaine des
// init() (voir orchestrator/stateValidator.js:validateProjectShape,
// "project_projectId_mismatch"), exactement le meme garde-fou que pour un
// vrai fichier trafique. computeProjectId est une fonction PURE (simple
// hash du chemin, aucun acces disque) : elle reste calculable meme pour
// `goneDir` ci-dessous, deja supprime au moment de l'appel.
function projectRecord(dir, displayName, lastOpenedAt) {
  return { projectId: projectContext.computeProjectId(dir), path: dir, displayName, firstOpenedAt: "2026-01-01T00:00:00.000Z", lastOpenedAt };
}

test("HIST-V1C : getProjects() ajoute reachable (true pour un dossier reel, false pour un dossier disparu)", () => {
  const realDir = tempDir();
  const goneDir = tempDir();
  const goneProjectId = projectContext.computeProjectId(goneDir);
  fs.rmSync(goneDir, { recursive: true, force: true });
  const stateFile = tempStateFile();
  persistence.saveState(
    {
      schemaVersion: 2,
      decisionsRetention: { perProject: {}, system: { evictedCount: 0 } },
      projects: [
        projectRecord(realDir, "real", "2026-01-01T00:00:00.000Z"),
        projectRecord(goneDir, "gone", "2026-01-01T00:00:00.000Z"),
      ],
      agents: [],
      tasks: [],
      runs: [],
      reviews: [],
      decisions: [],
    },
    stateFile
  );
  const service = createTeamService(baseDeps({ stateFile }));
  service.init();

  const projects = service.getProjects();
  assert.equal(projects.find((p) => p.projectId === projectContext.computeProjectId(realDir)).reachable, true);
  assert.equal(projects.find((p) => p.projectId === goneProjectId).reachable, false);
});

test("HIST-V1C : getProjects() trie par lastOpenedAt decroissant (le plus recent d'abord)", () => {
  const dirOldest = tempDir();
  const dirMiddle = tempDir();
  const dirNewest = tempDir();
  const stateFile = tempStateFile();
  persistence.saveState(
    {
      schemaVersion: 2,
      decisionsRetention: { perProject: {}, system: { evictedCount: 0 } },
      projects: [
        projectRecord(dirOldest, "oldest", "2026-01-01T00:00:00.000Z"),
        projectRecord(dirNewest, "newest", "2026-03-01T00:00:00.000Z"),
        projectRecord(dirMiddle, "middle", "2026-02-01T00:00:00.000Z"),
      ],
      agents: [],
      tasks: [],
      runs: [],
      reviews: [],
      decisions: [],
    },
    stateFile
  );
  const service = createTeamService(baseDeps({ stateFile }));
  service.init();

  const order = service.getProjects().map((p) => p.displayName);
  assert.deepEqual(order, ["newest", "middle", "oldest"]);
});

// --- HIST-V2A : preuve de non-regression -- V1C ne voit JAMAIS
// projectMilestones[] (voir HIST-V2 FINAL DESIGN FIX2 section 7 : contenu
// display/history uniquement, jamais une autorite d'execution ni une
// donnee que getProjectTimeline pourrait consulter) ------------------------

test("HIST-V2A : getProjectTimeline() est BYTE-IDENTIQUE avec ou sans projectMilestones peuple dans le meme etat", () => {
  const runs = [{ id: "run-a", projectId: PROJECT_A, status: "done" }];
  const e1 = seedEntry("run-a", "task_completed", { taskId: "t1" });
  const e2 = seedEntry("run-a", "decision", { message: "ok", category: "info" });
  const stateFile = seedV1StateFile([e1, e2], runs);
  const service = createTeamService(baseDeps({ stateFile }));
  service.init();

  const before = service.getProjectTimeline(PROJECT_A);

  // Peuple projectMilestones[] directement dans l'etat interne (introspection
  // de test uniquement, voir _getState) avec des entrees plausibles pour LE
  // MEME projet -- si V1C les consultait de quelque facon que ce soit, le
  // resultat changerait forcement ici.
  const imported = projectMilestones.importMilestones(
    service._getState().projectMilestones,
    PROJECT_A,
    [
      {
        id: "hist-v1c",
        date: "2026-09-24",
        time: "16:38:45+03:00",
        category: "HISTORY",
        title: "HIST-V1C",
        commit: "8088c32",
        description: "Ajout de l'API de lecture Timeline paginee par projet.",
        status: "CONFIRMÉ PAR GIT",
      },
    ],
    "2026-09-25T00:00:00.000Z"
  );
  assert.equal(imported.ok, true);
  service._getState().projectMilestones = imported.milestones;
  assert.equal(service._getState().projectMilestones.length, 1, "le peuplement a bien eu lieu, sinon ce test ne prouve rien");

  const after = service.getProjectTimeline(PROJECT_A);
  assert.deepEqual(after, before, "getProjectTimeline() doit etre totalement insensible a projectMilestones[]");
});

test("HIST-V2A : isKnownProject() reste inchange -- un projectId connu UNIQUEMENT via projectMilestones (jamais via projects[]/runs[]) reste PROJECT_NOT_FOUND pour V1C", () => {
  const stateFile = seedV1StateFile([], []);
  const service = createTeamService(baseDeps({ stateFile }));
  service.init();

  const onlyInMilestones = "d".repeat(16);
  const imported = projectMilestones.importMilestones(
    [],
    onlyInMilestones,
    [
      {
        id: "hist-v1a",
        date: "2026-09-23",
        time: "23:30:15+03:00",
        category: "HISTORY",
        title: "HIST-V1A",
        commit: "0587c34",
        description: "Ajout du registre persistant des projets.",
        status: "CONFIRMÉ PAR GIT",
      },
    ],
    "2026-09-25T00:00:00.000Z"
  );
  service._getState().projectMilestones = imported.milestones;

  assert.throws(() => service.getProjectTimeline(onlyInMilestones), (err) => err.apiCode === "PROJECT_NOT_FOUND");
});
