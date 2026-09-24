// test/teamServiceMilestones.test.js — HIST-V2B : orchestrator/teamService.js
// getProjectMilestones(projectId) — milestones persistes d'UN projet
// EXPLICITE, jamais paginee (a la difference de getProjectTimeline). Meme
// convention que test/teamServiceTimeline.test.js : stateFile temporaire
// dedie, seedStateFile() pour construire directement projects/runs/
// projectMilestones sans jamais passer par un vrai appel CLI.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");

const { createTeamService } = require("../orchestrator/teamService");
const persistence = require("../orchestrator/persistence");
const decisions = require("../orchestrator/decisions");
const fileLocks = require("../orchestrator/fileLocks");
const projectMilestones = require("../orchestrator/projectMilestones");
const projectContext = require("../orchestrator/projectContext");

const PROJECT_A = "a".repeat(16);
const PROJECT_B = "b".repeat(16);
const PROJECT_UNKNOWN = "d".repeat(16);

function tempDir(prefix = "hist-v2b-ts-") {
  return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
}

function tempStateFile() {
  return path.join(os.tmpdir(), `hist-v2b-ts-state-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.json`);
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

// projectId DOIT etre calcule depuis un dossier reel (stateValidator.js
// verifie computeProjectId(path) === projectId et evince silencieusement
// toute entree incoherente au chargement) -- meme precedent que
// test/teamServiceTimeline.test.js:projectRecord. Renvoie {record, projectId}
// pour que l'appelant utilise le VRAI projectId calcule, jamais une
// constante arbitraire pour ce cas precis.
function registryProject(displayName) {
  const dir = tempDir();
  const projectId = projectContext.computeProjectId(dir);
  return {
    projectId,
    record: { projectId, path: dir, displayName, firstOpenedAt: "2026-01-01T00:00:00.000Z", lastOpenedAt: "2026-01-01T00:00:00.000Z" },
  };
}

function rawEntry(id, overrides = {}) {
  return {
    id,
    date: "2026-09-24",
    time: "21:23:02+03:00",
    category: "HISTORY",
    title: `Titre ${id}`,
    commit: null,
    description: "Description.",
    status: "CONFIRMÉ PAR GIT",
    ...overrides,
  };
}

function milestonesFor(projectId, entries, now = "2026-09-25T00:00:00.000Z") {
  const result = projectMilestones.importMilestones([], projectId, entries, now);
  assert.equal(result.ok, true, "fixture batch must be valid");
  return result.milestones;
}

function seedStateFile({ projects = [], runs = [], milestones = [] } = {}) {
  const stateFile = tempStateFile();
  persistence.saveState(
    {
      schemaVersion: 2,
      decisionsRetention: { perProject: {}, system: { evictedCount: 0 } },
      projects,
      agents: [],
      tasks: [],
      runs,
      reviews: [],
      decisions: [],
      projectMilestones: milestones,
    },
    stateFile
  );
  return stateFile;
}

test.beforeEach(() => {
  decisions.clearAll();
  fileLocks.clearAll();
});

// --- 1/2 : autorite projet -------------------------------------------------

test("HIST-V2B : projectId malforme -> INVALID_PROJECT_ID", () => {
  const stateFile = seedStateFile();
  const service = createTeamService(baseDeps({ stateFile }));
  service.init();
  assert.throws(() => service.getProjectMilestones("pas-un-projectId"), (err) => err.apiCode === "INVALID_PROJECT_ID");
});

test("HIST-V2B : projectId bien forme, inconnu partout -> PROJECT_NOT_FOUND", () => {
  const stateFile = seedStateFile();
  const service = createTeamService(baseDeps({ stateFile }));
  service.init();
  assert.throws(() => service.getProjectMilestones(PROJECT_UNKNOWN), (err) => err.apiCode === "PROJECT_NOT_FOUND");
});

// --- 3 : projet registry + zero milestone ----------------------------------

test("HIST-V2B : projet connu via state.projects[], zero milestone -> {projectId, milestones: []}", () => {
  const { record, projectId } = registryProject("A");
  const stateFile = seedStateFile({ projects: [record] });
  const service = createTeamService(baseDeps({ stateFile }));
  service.init();
  const result = service.getProjectMilestones(projectId);
  assert.deepEqual(result, { projectId, milestones: [] });
});

// --- 4 : projet connu UNIQUEMENT via un run --------------------------------

test("HIST-V2B : projet connu UNIQUEMENT via state.runs[] (jamais dans projects[]) -> valide, comme V1C", () => {
  const milestones = milestonesFor(PROJECT_A, [rawEntry("hist-v1a")]);
  const stateFile = seedStateFile({ runs: [{ id: "run-a", projectId: PROJECT_A, status: "done" }], milestones });
  const service = createTeamService(baseDeps({ stateFile }));
  service.init();
  const result = service.getProjectMilestones(PROJECT_A);
  assert.equal(result.milestones.length, 1);
  assert.equal(result.milestones[0].sourceEntryId, "hist-v1a");
});

// --- 5 : projet connu UNIQUEMENT via un milestone -- invariant central -----

test("HIST-V2B : projet connu UNIQUEMENT via state.projectMilestones[] (jamais projects[]/runs[]) -> PROJECT_NOT_FOUND", () => {
  const milestones = milestonesFor(PROJECT_UNKNOWN, [rawEntry("hist-v1a")]);
  const stateFile = seedStateFile({ milestones }); // aucun projects[]/runs[] pour PROJECT_UNKNOWN
  const service = createTeamService(baseDeps({ stateFile }));
  service.init();
  assert.throws(() => service.getProjectMilestones(PROJECT_UNKNOWN), (err) => err.apiCode === "PROJECT_NOT_FOUND");
});

// --- 6 : plusieurs milestones -----------------------------------------------

test("HIST-V2B : plusieurs milestones du meme projet sont tous renvoyes", () => {
  const milestones = milestonesFor(PROJECT_A, [rawEntry("hist-v1a", { date: "2026-09-23" }), rawEntry("hist-v1b2b", { date: "2026-09-24" }), rawEntry("hist-v1c", { date: "2026-09-24", time: "16:38:45+03:00" })]);
  const stateFile = seedStateFile({ runs: [{ id: "run-a", projectId: PROJECT_A, status: "done" }], milestones });
  const service = createTeamService(baseDeps({ stateFile }));
  service.init();
  const result = service.getProjectMilestones(PROJECT_A);
  assert.equal(result.milestones.length, 3);
});

// --- 7 : isolation A/B -------------------------------------------------------

test("HIST-V2B : isolation stricte -- un milestone de B n'apparait JAMAIS dans la reponse de A, et inversement", () => {
  const milestonesA = milestonesFor(PROJECT_A, [rawEntry("hist-v1a")]);
  const milestonesB = milestonesFor(PROJECT_B, [rawEntry("hist-v1a")]); // meme sourceEntryId, projet different
  const stateFile = seedStateFile({
    runs: [
      { id: "run-a", projectId: PROJECT_A, status: "done" },
      { id: "run-b", projectId: PROJECT_B, status: "done" },
    ],
    milestones: [...milestonesA, ...milestonesB],
  });
  const service = createTeamService(baseDeps({ stateFile }));
  service.init();

  const resultA = service.getProjectMilestones(PROJECT_A);
  const resultB = service.getProjectMilestones(PROJECT_B);
  assert.equal(resultA.milestones.length, 1);
  assert.equal(resultB.milestones.length, 1);
  assert.notEqual(resultA.milestones[0].id, resultB.milestones[0].id);
  assert.ok(resultA.milestones.every((m) => m.projectId === PROJECT_A));
  assert.ok(resultB.milestones.every((m) => m.projectId === PROJECT_B));
});

// --- 8 : milestone persiste malforme exclu ----------------------------------

test("HIST-V2B : un enregistrement projectMilestones malforme (state.json corrompu/edite a la main) est exclu, sans planter, sans casser le reste", () => {
  const validOnes = milestonesFor(PROJECT_A, [rawEntry("hist-v1a")]);
  const malformed = { ...validOnes[0], sourceEntryId: "hist-v1c", id: "imp_deadbeefdeadbeef", title: "" }; // title vide -> invalide
  const stateFile = seedStateFile({ runs: [{ id: "run-a", projectId: PROJECT_A, status: "done" }], milestones: [...validOnes, malformed] });
  const service = createTeamService(baseDeps({ stateFile }));
  service.init();
  const result = service.getProjectMilestones(PROJECT_A);
  assert.equal(result.milestones.length, 1);
  assert.equal(result.milestones[0].sourceEntryId, "hist-v1a");
});

// --- 9/10/11 : ordre --------------------------------------------------------

test("HIST-V2B : ordre par date (le plus ancien en premier)", () => {
  const milestones = milestonesFor(PROJECT_A, [
    rawEntry("hist-v1d", { date: "2026-09-24" }),
    rawEntry("hist-fondation", { date: "2026-09-07" }),
    rawEntry("hist-v1a", { date: "2026-09-23" }),
  ]);
  const stateFile = seedStateFile({ runs: [{ id: "run-a", projectId: PROJECT_A, status: "done" }], milestones });
  const service = createTeamService(baseDeps({ stateFile }));
  service.init();
  const result = service.getProjectMilestones(PROJECT_A);
  assert.deepEqual(
    result.milestones.map((m) => m.sourceEntryId),
    ["hist-fondation", "hist-v1a", "hist-v1d"]
  );
});

test("HIST-V2B : ordre par time au sein d'une meme date", () => {
  const milestones = milestonesFor(PROJECT_A, [
    rawEntry("second", { date: "2026-09-24", time: "21:23:02+03:00" }),
    rawEntry("premier", { date: "2026-09-24", time: "16:38:45+03:00" }),
  ]);
  const stateFile = seedStateFile({ runs: [{ id: "run-a", projectId: PROJECT_A, status: "done" }], milestones });
  const service = createTeamService(baseDeps({ stateFile }));
  service.init();
  const result = service.getProjectMilestones(PROJECT_A);
  assert.deepEqual(
    result.milestones.map((m) => m.sourceEntryId),
    ["premier", "second"]
  );
});

test("HIST-V2B : time:null trie AVANT une entree de meme date avec une heure reelle", () => {
  const milestones = milestonesFor(PROJECT_A, [
    rawEntry("avec-heure", { date: "2026-09-22", time: "09:00:00+03:00" }),
    rawEntry("sans-heure", { date: "2026-09-22", time: null }),
  ]);
  const stateFile = seedStateFile({ runs: [{ id: "run-a", projectId: PROJECT_A, status: "done" }], milestones });
  const service = createTeamService(baseDeps({ stateFile }));
  service.init();
  const result = service.getProjectMilestones(PROJECT_A);
  assert.deepEqual(
    result.milestones.map((m) => m.sourceEntryId),
    ["sans-heure", "avec-heure"]
  );
});

// --- 12 : egalite date+time -> tie-break id ASC, independant de l'ordre ----

test("HIST-V2B : date+time identiques -> tie-break par id ASC, resultat identique quel que soit l'ordre d'insertion physique", () => {
  const entries = [rawEntry("mmm"), rawEntry("aaa"), rawEntry("zzz")]; // memes date/time (rawEntry par defaut)
  const orderX = milestonesFor(PROJECT_A, entries);
  const orderY = [orderX[2], orderX[0], orderX[1]]; // meme ensemble, ordre physique different
  const orderZ = [orderX[1], orderX[2], orderX[0]];

  const stateFileX = seedStateFile({ runs: [{ id: "run-a", projectId: PROJECT_A, status: "done" }], milestones: orderX });
  const stateFileY = seedStateFile({ runs: [{ id: "run-a", projectId: PROJECT_A, status: "done" }], milestones: orderY });
  const stateFileZ = seedStateFile({ runs: [{ id: "run-a", projectId: PROJECT_A, status: "done" }], milestones: orderZ });

  const serviceX = createTeamService(baseDeps({ stateFile: stateFileX }));
  serviceX.init();
  const serviceY = createTeamService(baseDeps({ stateFile: stateFileY }));
  serviceY.init();
  const serviceZ = createTeamService(baseDeps({ stateFile: stateFileZ }));
  serviceZ.init();

  const idsX = serviceX.getProjectMilestones(PROJECT_A).milestones.map((m) => m.id);
  const idsY = serviceY.getProjectMilestones(PROJECT_A).milestones.map((m) => m.id);
  const idsZ = serviceZ.getProjectMilestones(PROJECT_A).milestones.map((m) => m.id);

  assert.deepEqual(idsX, idsY);
  assert.deepEqual(idsX, idsZ);
  // Verifie aussi que l'ordre obtenu est bien l'ordre lexicographique des id.
  assert.deepEqual(idsX, [...idsX].sort());
});

// --- 13 : whitelist publique exacte -----------------------------------------

test("HIST-V2B : un milestone renvoye ne porte QUE la whitelist publique exacte, aucun champ interne imprevu", () => {
  const milestones = milestonesFor(PROJECT_A, [rawEntry("hist-v1a")]);
  const stateFile = seedStateFile({ runs: [{ id: "run-a", projectId: PROJECT_A, status: "done" }], milestones });
  const service = createTeamService(baseDeps({ stateFile }));
  service.init();
  const result = service.getProjectMilestones(PROJECT_A);
  const expectedKeys = [
    "category",
    "commit",
    "createdAt",
    "date",
    "description",
    "id",
    "projectId",
    "source",
    "sourceEntryId",
    "status",
    "time",
    "title",
    "updatedAt",
  ].sort();
  assert.deepEqual(Object.keys(result.milestones[0]).sort(), expectedKeys);
});

// HIST-V2B-FIX1 : la revue independante a demontre par mutation testing que
// le test ci-dessus ne detecte PAS une regression de shapeMilestone() vers
// un spread brut ({...m}) -- toutes les fixtures existantes (milestonesFor,
// via importMilestones) ne produisent jamais que des enregistrements DEJA
// canoniques (exactement les 13 champs de la whitelist), donc {...m} et la
// whitelist explicite produisent le MEME resultat sur ces fixtures, et la
// mutation passait inapercue. Ce test construit deliberement un
// enregistrement PERSISTE avec des champs internes injectes en plus des
// champs valides (path, __internalDebugFlag, apiKey) -- un shaping correct
// (whitelist explicite) les elimine ; un spread brut les laisserait fuiter.
test("HIST-V2B-FIX1 : un champ interne injecte artificiellement dans l'enregistrement persiste ne fuite JAMAIS dans la reponse publique", () => {
  const clean = milestonesFor(PROJECT_A, [rawEntry("hist-v1a")])[0];
  // Champs supplementaires : validateMilestone() ne verifie jamais l'ABSENCE
  // de champs inattendus (seulement la presence/le type des champs requis)
  // -- cet enregistrement reste donc valide et atteint bien shapeMilestone(),
  // exactement le point que ce test doit exercer.
  const withInjectedFields = {
    ...clean,
    path: "C:\\Users\\samue\\secret\\path",
    __internalDebugFlag: true,
    apiKey: "sk-fake-secret",
  };
  const stateFile = seedStateFile({ runs: [{ id: "run-a", projectId: PROJECT_A, status: "done" }], milestones: [withInjectedFields] });
  const service = createTeamService(baseDeps({ stateFile }));
  service.init();
  const result = service.getProjectMilestones(PROJECT_A);

  assert.equal(result.milestones.length, 1, "l'enregistrement reste valide malgre les champs injectes -- il doit bien atteindre le shaping, pas etre exclu par validateMilestone");
  const returned = result.milestones[0];

  assert.equal("path" in returned, false, "path ne doit jamais fuiter");
  assert.equal("__internalDebugFlag" in returned, false, "un champ interne injecte ne doit jamais fuiter");
  assert.equal("apiKey" in returned, false, "un champ ressemblant a un secret ne doit jamais fuiter");

  const expectedKeys = [
    "category",
    "commit",
    "createdAt",
    "date",
    "description",
    "id",
    "projectId",
    "source",
    "sourceEntryId",
    "status",
    "time",
    "title",
    "updatedAt",
  ].sort();
  assert.deepEqual(Object.keys(returned).sort(), expectedKeys, "Object.keys() doit correspondre EXACTEMENT a la whitelist publique, jamais plus");
});

// --- 14 : V1C Timeline non regresse -----------------------------------------

test("HIST-V2B : getProjectTimeline() reste byte-identique, meme apres un appel reel a getProjectMilestones() sur le meme projet", () => {
  const runs = [{ id: "run-a", projectId: PROJECT_A, status: "done" }];
  const milestones = milestonesFor(PROJECT_A, [rawEntry("hist-v1a")]);
  const stateFile = seedStateFile({ runs, milestones });
  const service = createTeamService(baseDeps({ stateFile }));
  service.init();

  const before = service.getProjectTimeline(PROJECT_A);
  service.getProjectMilestones(PROJECT_A); // appel reel intercale
  const after = service.getProjectTimeline(PROJECT_A);

  assert.deepEqual(after, before);
});
