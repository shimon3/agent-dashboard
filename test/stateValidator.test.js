// test/stateValidator.test.js — SEC-P0.6A : validation structurelle de
// l'etat restaure. Tests PURS de orchestrator/stateValidator.js (aucun
// serveur, aucun CLI, aucun reseau) ; voir stateValidatorIntegration.test.js
// pour la verification bout-en-bout via teamService.init().

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const crypto = require("node:crypto");

const stateValidator = require("../orchestrator/stateValidator");
const persistence = require("../orchestrator/persistence");
const agentModel = require("../orchestrator/agentModel");
const { captureProjectContext } = require("../orchestrator/projectContext");

function realProjectContext() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "state-validator-"));
  const captured = captureProjectContext(root);
  assert.equal(captured.ok, true);
  return captured.context; // { root, projectId }
}

function makeAgent(overrides = {}) {
  return {
    id: crypto.randomUUID(),
    name: "Backend",
    role: "backend",
    provider: "claude",
    objective: "",
    permissions: ["Read", "Write", "Edit", "Bash"],
    status: "idle",
    currentTaskId: null,
    parentAgentId: null,
    projectId: "p1",
    runId: "r1",
    sessionKey: "p1::r1::claude::x",
    sessionId: null,
    sessionStarted: false,
    createdAt: new Date().toISOString(),
    disabledAt: null,
    history: [],
    ...overrides,
  };
}

function makeTask(overrides = {}) {
  return {
    id: crypto.randomUUID(),
    title: "Tache",
    description: "",
    assignedAgentId: null,
    provider: "claude",
    initialProvider: "claude",
    status: "pending",
    taskType: "modify",
    dependencies: [],
    files: [],
    acceptanceCriteria: [],
    result: null,
    usage: null,
    usageByProvider: { claude: null, codex: null },
    failoverCount: 0,
    reviewCount: 0,
    maxReviewRounds: 2,
    runId: "r1",
    createdAt: new Date().toISOString(),
    startedAt: null,
    completedAt: null,
    worktreePath: null,
    branchName: null,
    baseCommit: null,
    worktreeStatus: "none",
    integrationStatus: "none",
    integratedCommit: null,
    integrationStartedAt: null,
    integratedAt: null,
    integrationError: null,
    integrationOwnerTaskId: null,
    ...overrides,
  };
}

function makeRun(overrides = {}) {
  const projectContext = overrides.projectContext || realProjectContext();
  return {
    id: "r1",
    projectId: projectContext.projectId,
    goal: "objectif",
    status: "executing",
    createdAt: new Date().toISOString(),
    startedAt: new Date().toISOString(),
    completedAt: null,
    remediationCycles: 0,
    projectContext,
    ...overrides,
    projectContext,
  };
}

// HIST-V1B2B : le defaut represente desormais l'etat COURANT (schemaVersion
// 2, voir orchestrator/persistence.js) — jamais un litteral independant :
// derive directement de stateValidator.CURRENT_SCHEMA_VERSION (elle-meme
// derivee de persistence.js) pour que ce fichier ne puisse plus jamais
// diverger silencieusement d'un futur bump de schema, exactement le defaut
// que HIST-V1B2 FINAL DESIGN section 1 corrige.
function state({ schemaVersion = stateValidator.CURRENT_SCHEMA_VERSION, runs = [], tasks = [], agents = [] } = {}) {
  const s = { runs, tasks, agents };
  if (schemaVersion !== undefined) s.schemaVersion = schemaVersion;
  return s;
}

// --- 1. Etat valide ----------------------------------------------------------

test("etat courant valide : aucune quarantaine, schemaVersion non legacy", () => {
  const run = makeRun();
  const task = makeTask({ runId: run.id, assignedAgentId: "a1" });
  const agent = makeAgent({ id: "a1", runId: run.id, projectId: run.projectId });
  const result = stateValidator.validateState(state({ runs: [run], tasks: [task], agents: [agent] }));
  assert.equal(result.legacy, false);
  assert.deepEqual(result.invalidRuns, []);
  assert.deepEqual(result.invalidTasks, []);
  assert.deepEqual(result.invalidAgents, []);
});

// --- 2. Etat legacy valide (sans schemaVersion) -------------------------------

test("etat legacy (sans schemaVersion) mais structurellement prouve sur : autorise, marque legacy", () => {
  const run = makeRun();
  const task = makeTask({ runId: run.id });
  const s = state({ schemaVersion: undefined, runs: [run], tasks: [task] });
  delete s.schemaVersion;
  const result = stateValidator.validateState(s);
  assert.equal(result.legacy, true);
  assert.equal(result.schemaVersion, 0);
  assert.deepEqual(result.invalidRuns, []);
  assert.deepEqual(result.invalidTasks, []);
});

test("etat legacy ET structurellement invalide (run sans projectContext) : fail closed, jamais devine", () => {
  const s = state({
    schemaVersion: undefined,
    runs: [{ id: "r1", projectId: "p1", status: "executing" }], // aucun projectContext : format pre-SEC-P0.3
    tasks: [],
  });
  delete s.schemaVersion;
  const result = stateValidator.validateState(s);
  assert.equal(result.legacy, true);
  assert.equal(result.invalidRuns.length, 1);
  assert.equal(result.invalidRuns[0].code, stateValidator.REASON_CODES.PROJECT_CONTEXT_INVALID);
});

// --- 3. Types de champs incorrects -------------------------------------------

test("type de champ incorrect (dependencies n'est pas un tableau) : STATE_SCHEMA_INVALID", () => {
  const run = makeRun();
  const task = makeTask({ runId: run.id, dependencies: "oups" });
  const result = stateValidator.validateState(state({ runs: [run], tasks: [task] }));
  assert.equal(result.invalidTasks.length, 1);
  assert.equal(result.invalidTasks[0].code, stateValidator.REASON_CODES.SCHEMA_INVALID);
});

test("worktreePath d'un type inattendu (objet) : STATE_SCHEMA_INVALID", () => {
  const run = makeRun();
  const task = makeTask({ runId: run.id, worktreePath: { hack: true } });
  const result = stateValidator.validateState(state({ runs: [run], tasks: [task] }));
  assert.equal(result.invalidTasks.length, 1);
  assert.equal(result.invalidTasks[0].code, stateValidator.REASON_CODES.SCHEMA_INVALID);
});

// --- SEC-P0.6B-FIX1 : defense en profondeur — worktreePath sans branchName --
//
// Rappel : validateState() ne valide en profondeur que les taches d'un run
// "schedulable" — voir le fichier d'entete et les tests §16 plus bas. Ces
// taches utilisent donc un run actif normal (makeRun() par defaut).

test("worktreePath present + branchName null : STATE_SCHEMA_INVALID (defense en profondeur, jamais un substitut a validateWorktreeTrust)", () => {
  const run = makeRun();
  const task = makeTask({ runId: run.id, worktreePath: "/some/worktree/path", branchName: null });
  const result = stateValidator.validateState(state({ runs: [run], tasks: [task] }));
  assert.equal(result.invalidTasks.length, 1);
  assert.equal(result.invalidTasks[0].code, stateValidator.REASON_CODES.SCHEMA_INVALID);
});

test("worktreePath present + branchName chaine vide : STATE_SCHEMA_INVALID", () => {
  const run = makeRun();
  const task = makeTask({ runId: run.id, worktreePath: "/some/worktree/path", branchName: "" });
  const result = stateValidator.validateState(state({ runs: [run], tasks: [task] }));
  assert.equal(result.invalidTasks.length, 1);
  assert.equal(result.invalidTasks[0].code, stateValidator.REASON_CODES.SCHEMA_INVALID);
});

test("worktreePath present + branchName uniquement des espaces : STATE_SCHEMA_INVALID", () => {
  const run = makeRun();
  const task = makeTask({ runId: run.id, worktreePath: "/some/worktree/path", branchName: "   " });
  const result = stateValidator.validateState(state({ runs: [run], tasks: [task] }));
  assert.equal(result.invalidTasks.length, 1);
  assert.equal(result.invalidTasks[0].code, stateValidator.REASON_CODES.SCHEMA_INVALID);
});

test("worktreePath present + branchName valide : jamais signale (non-regression)", () => {
  const run = makeRun();
  const task = makeTask({ runId: run.id, worktreePath: "/some/worktree/path", branchName: "agent-dashboard/aaaaaaaa/bbbbbbbb" });
  const result = stateValidator.validateState(state({ runs: [run], tasks: [task] }));
  assert.deepEqual(result.invalidTasks, []);
});

test("worktreePath absent (null) + branchName null : jamais signale (aucune claim de worktree, rien a valider)", () => {
  const run = makeRun();
  const task = makeTask({ runId: run.id, worktreePath: null, branchName: null });
  const result = stateValidator.validateState(state({ runs: [run], tasks: [task] }));
  assert.deepEqual(result.invalidTasks, []);
});

// --- 4/5. Statuts invalides ---------------------------------------------------

test("task.status inconnu : STATE_STATUS_INVALID, jamais silencieusement accepte", () => {
  const run = makeRun();
  const task = makeTask({ runId: run.id, status: "totally-bogus" });
  const result = stateValidator.validateState(state({ runs: [run], tasks: [task] }));
  assert.equal(result.invalidTasks.length, 1);
  assert.equal(result.invalidTasks[0].code, stateValidator.REASON_CODES.STATUS_INVALID);
});

test("task.integrationStatus inconnu : STATE_STATUS_INVALID", () => {
  const run = makeRun();
  const task = makeTask({ runId: run.id, integrationStatus: "bogus" });
  const result = stateValidator.validateState(state({ runs: [run], tasks: [task] }));
  assert.equal(result.invalidTasks.length, 1);
  assert.equal(result.invalidTasks[0].code, stateValidator.REASON_CODES.STATUS_INVALID);
});

test("run.status inconnu : STATE_STATUS_INVALID, traite comme potentiellement actif", () => {
  const run = makeRun({ status: "bogus" });
  const result = stateValidator.validateState(state({ runs: [run] }));
  assert.equal(result.invalidRuns.length, 1);
  assert.equal(result.invalidRuns[0].code, stateValidator.REASON_CODES.STATUS_INVALID);
});

// --- 6. Provider invalide ------------------------------------------------------

test("agent.provider invalide : STATE_STATUS_INVALID", () => {
  const run = makeRun();
  const agent = makeAgent({ runId: run.id, projectId: run.projectId, provider: "chatgpt" });
  const result = stateValidator.validateState(state({ runs: [run], agents: [agent] }));
  assert.equal(result.invalidAgents.length, 1);
  assert.equal(result.invalidAgents[0].code, stateValidator.REASON_CODES.STATUS_INVALID);
});

test("task.provider invalide : STATE_STATUS_INVALID", () => {
  const run = makeRun();
  const task = makeTask({ runId: run.id, provider: "chatgpt" });
  const result = stateValidator.validateState(state({ runs: [run], tasks: [task] }));
  assert.equal(result.invalidTasks.length, 1);
  assert.equal(result.invalidTasks[0].code, stateValidator.REASON_CODES.STATUS_INVALID);
});

// --- 7/8/9. IDs dupliques ------------------------------------------------------

test("ID de tache duplique : les runs concernes sont escalades, jamais un choix arbitraire entre les deux copies", () => {
  const run = makeRun();
  const t1 = makeTask({ id: "dup", runId: run.id });
  const t2 = makeTask({ id: "dup", runId: run.id });
  const result = stateValidator.validateState(state({ runs: [run], tasks: [t1, t2] }));
  assert.equal(result.invalidRuns.length, 1);
  assert.equal(result.invalidRuns[0].code, stateValidator.REASON_CODES.GRAPH_INVALID);
  assert.equal(result.invalidRuns[0].reason, "duplicate_task_id");
});

test("ID de run duplique : TOUTES les copies partageant cet id sont marquees, jamais une seule au hasard", () => {
  const runA = makeRun({ id: "dup" });
  const runB = makeRun({ id: "dup" });
  const result = stateValidator.validateState(state({ runs: [runA, runB] }));
  assert.equal(result.invalidRuns.length, 2);
  assert.ok(result.invalidRuns.every((r) => r.code === stateValidator.REASON_CODES.GRAPH_INVALID));
  assert.ok(result.invalidRuns.some((r) => r.run === runA));
  assert.ok(result.invalidRuns.some((r) => r.run === runB));
});

test("ID d'agent duplique : les deux copies sont marquees individuellement", () => {
  const run = makeRun();
  const a1 = makeAgent({ id: "dup", runId: run.id, projectId: run.projectId });
  const a2 = makeAgent({ id: "dup", runId: run.id, projectId: run.projectId });
  const result = stateValidator.validateState(state({ runs: [run], agents: [a1, a2] }));
  assert.equal(result.invalidAgents.length, 2);
  assert.ok(result.invalidAgents.every((a) => a.code === stateValidator.REASON_CODES.GRAPH_INVALID));
});

// --- 10/11. Graphe de dependances ----------------------------------------------

test("dependance inexistante (dangling) : la tache fautive est identifiee precisement", () => {
  const run = makeRun();
  const task = makeTask({ runId: run.id, dependencies: ["nexiste-pas"] });
  const result = stateValidator.validateState(state({ runs: [run], tasks: [task] }));
  assert.equal(result.invalidTasks.length, 1);
  assert.equal(result.invalidTasks[0].code, stateValidator.REASON_CODES.GRAPH_INVALID);
  assert.equal(result.invalidTasks[0].reason, "dangling_dependency");
});

test("cycle de dependances : le run est escalade dans son ensemble (jamais une tache choisie arbitrairement)", () => {
  const run = makeRun();
  const t1 = makeTask({ id: "t1", runId: run.id, dependencies: ["t2"] });
  const t2 = makeTask({ id: "t2", runId: run.id, dependencies: ["t1"] });
  const result = stateValidator.validateState(state({ runs: [run], tasks: [t1, t2] }));
  assert.equal(result.invalidRuns.length, 1);
  assert.equal(result.invalidRuns[0].reason, "dependency_cycle");
});

// --- 12. Reference vers un run inexistant -------------------------------------

test("task.runId ne correspond a aucun run connu (orpheline) : jamais suppose inoffensif", () => {
  const task = makeTask({ runId: "run-fantome" });
  const result = stateValidator.validateState(state({ runs: [], tasks: [task] }));
  assert.equal(result.invalidTasks.length, 1);
  assert.equal(result.invalidTasks[0].reason, "orphan_run_reference");
});

// --- 13. integrationOwnerTaskId inter-run -------------------------------------

test("integrationOwnerTaskId pointant vers une tache d'un AUTRE run : invalide", () => {
  const runA = makeRun({ id: "runA" });
  const runB = makeRun({ id: "runB", projectContext: runA.projectContext, projectId: runA.projectId });
  const owner = makeTask({ id: "owner", runId: "runA" });
  const follower = makeTask({ id: "follower", runId: "runB", integrationOwnerTaskId: "owner" });
  const result = stateValidator.validateState(state({ runs: [runA, runB], tasks: [owner, follower] }));
  assert.equal(result.invalidTasks.length, 1);
  assert.equal(result.invalidTasks[0].task.id, "follower");
  assert.equal(result.invalidTasks[0].reason, "invalid_integration_owner");
});

test("integrationOwnerTaskId auto-reference : invalide", () => {
  const run = makeRun();
  const task = makeTask({ id: "self", runId: run.id, integrationOwnerTaskId: "self" });
  const result = stateValidator.validateState(state({ runs: [run], tasks: [task] }));
  assert.equal(result.invalidTasks.length, 1);
  assert.equal(result.invalidTasks[0].reason, "invalid_integration_owner");
});

test("cycle de propriete d'integration (A possede B qui possede A) : invalide", () => {
  const run = makeRun();
  const a = makeTask({ id: "a", runId: run.id, integrationOwnerTaskId: "b" });
  const b = makeTask({ id: "b", runId: run.id, integrationOwnerTaskId: "a" });
  const result = stateValidator.validateState(state({ runs: [run], tasks: [a, b] }));
  assert.equal(result.invalidTasks.length, 2);
});

// --- 14. Contexte projet -------------------------------------------------------

test("projectContext.projectId ne correspond pas au root (SEC-P0.3) : STATE_PROJECT_CONTEXT_INVALID", () => {
  const ctx = realProjectContext();
  const run = makeRun({ projectContext: { root: ctx.root, projectId: "faux-hash" } });
  const result = stateValidator.validateState(state({ runs: [run] }));
  assert.equal(result.invalidRuns.length, 1);
  assert.equal(result.invalidRuns[0].code, stateValidator.REASON_CODES.PROJECT_CONTEXT_INVALID);
});

test("projectContext.root n'existe plus sur disque : STATE_PROJECT_CONTEXT_INVALID", () => {
  const run = makeRun({ projectContext: { root: "/chemin/qui/n/existe/pas/vraiment", projectId: "x" } });
  const result = stateValidator.validateState(state({ runs: [run] }));
  assert.equal(result.invalidRuns.length, 1);
  assert.equal(result.invalidRuns[0].code, stateValidator.REASON_CODES.PROJECT_CONTEXT_INVALID);
});

// --- 15. Permissions : jamais une autorite (SEC-P0.2 inchange) ----------------

test("forme des permissions verifiee ici, jamais leur PLAFOND : SEC-P0.2 reste seul juge de l'ensemble effectif", () => {
  const run = makeRun();
  // role "reviewer" -> plafond ["Read"] (agentModel.ROLE_PERMISSIONS) mais
  // permissions persistees bien AU-DELA : une liste de chaines valides,
  // donc structurellement correcte du point de vue de stateValidator (ce
  // n'est PAS son role de rejeter ca), mais SEC-P0.2 doit encore la
  // ramener a ["Read"] au moment de l'executer, inchange par ce module.
  const agent = makeAgent({ runId: run.id, projectId: run.projectId, role: "reviewer", permissions: ["Read", "Write", "Edit", "Bash"] });
  const result = stateValidator.validateState(state({ runs: [run], agents: [agent] }));
  assert.deepEqual(result.invalidAgents, []); // jamais un rejet de forme ici
  assert.deepEqual(agentModel.sanitizePermissions(agent.permissions, agent.role), ["Read"]); // SEC-P0.2 clampe toujours
});

test("permissions d'une forme invalide (pas un tableau de chaines) : STATE_PERMISSION_INVALID", () => {
  const run = makeRun();
  const agent = makeAgent({ runId: run.id, projectId: run.projectId, permissions: "Bash,Write" });
  const result = stateValidator.validateState(state({ runs: [run], agents: [agent] }));
  assert.equal(result.invalidAgents.length, 1);
  assert.equal(result.invalidAgents[0].code, stateValidator.REASON_CODES.PERMISSION_INVALID);
});

// --- 16. Runs/taches deja termines : jamais revalides en profondeur ----------

test("un run deja termine (done) n'est jamais revalide en profondeur, meme sans projectContext", () => {
  const run = { id: "r1", projectId: "p1", status: "done" }; // aucun projectContext : accepte car inerte
  const result = stateValidator.validateState(state({ runs: [run] }));
  assert.deepEqual(result.invalidRuns, []);
});

test("les taches d'un run deja termine ne sont jamais revalidees en profondeur", () => {
  const run = { id: "r1", projectId: "p1", status: "done" };
  const task = { id: "t1", runId: "r1", status: "completed", dependencies: "oups" }; // forme invalide, jamais signalee
  const result = stateValidator.validateState(state({ runs: [run], tasks: [task] }));
  assert.deepEqual(result.invalidTasks, []);
});

// --- 17. HIST-V1A : validateProjectShape / registre de projets --------------

function makeProject(overrides = {}) {
  const ctx = realProjectContext();
  return {
    projectId: ctx.projectId,
    path: ctx.root,
    displayName: "demo",
    firstOpenedAt: "2026-01-01T00:00:00.000Z",
    lastOpenedAt: "2026-01-01T00:00:00.000Z",
    ...overrides,
  };
}

test("un enregistrement projects[] bien forme et coherent (projectId == hash de son propre path) est accepte", () => {
  const project = makeProject();
  const result = stateValidator.validateState({ schemaVersion: 1, runs: [], tasks: [], agents: [], projects: [project] });
  assert.deepEqual(result.invalidProjects, []);
});

test("un enregistrement projects[] sans projectId est mis en quarantaine (STATE_SCHEMA_INVALID), jamais devine", () => {
  const project = makeProject();
  delete project.projectId;
  const result = stateValidator.validateState({ schemaVersion: 1, runs: [], tasks: [], agents: [], projects: [project] });
  assert.equal(result.invalidProjects.length, 1);
  assert.equal(result.invalidProjects[0].code, stateValidator.REASON_CODES.SCHEMA_INVALID);
});

test("un enregistrement projects[] dont le projectId ne correspond pas a son propre path (trafique) est mis en quarantaine, jamais corrige", () => {
  const project = makeProject({ projectId: "0000000000000000" });
  const result = stateValidator.validateState({ schemaVersion: 1, runs: [], tasks: [], agents: [], projects: [project] });
  assert.equal(result.invalidProjects.length, 1);
  assert.equal(result.invalidProjects[0].code, stateValidator.REASON_CODES.PROJECT_CONTEXT_INVALID);
});

test("un dossier de projet devenu introuvable sur disque n'est PAS, a lui seul, un enregistrement invalide (joignabilite = concept de lecture, jamais de validite structurelle)", () => {
  // Contrairement a validateRunProjectContext (qui refait un vrai realpath),
  // validateProjectShape ne touche jamais le disque : un projet dont le
  // path stocke correspond toujours a SON PROPRE projectId reste valide,
  // meme si ce chemin n'existe plus reellement au moment de la validation.
  const project = { projectId: "abc123", path: "C:\\ce\\chemin\\n-existe-plus", displayName: "demo", firstOpenedAt: "x", lastOpenedAt: "x" };
  // On force ici un projectId coherent avec son propre path pour isoler
  // exactement ce qu'on teste (le cas "chemin absent du disque" n'est
  // structurellement pas different d'un chemin present, pour ce validateur) :
  const { computeProjectId } = require("../orchestrator/projectContext");
  project.projectId = computeProjectId(project.path);
  const result = stateValidator.validateState({ schemaVersion: 1, runs: [], tasks: [], agents: [], projects: [project] });
  assert.deepEqual(result.invalidProjects, []);
});

test("deux enregistrements projects[] partageant le meme projectId sont tous deux mis en quarantaine (GRAPH_INVALID)", () => {
  const project = makeProject();
  const duplicate = { ...project, path: project.path }; // meme projectId, meme path — doublon structurel
  const result = stateValidator.validateState({ schemaVersion: 1, runs: [], tasks: [], agents: [], projects: [project, duplicate] });
  assert.equal(result.invalidProjects.length, 2);
  for (const { code } of result.invalidProjects) {
    assert.equal(code, stateValidator.REASON_CODES.GRAPH_INVALID);
  }
});

// --- HIST-V1B2B : autorite unique du schema (voir HIST-V1B2 FINAL DESIGN section 1) ---

test("HIST-V1B2B : stateValidator.CURRENT_SCHEMA_VERSION === persistence.CURRENT_SCHEMA_VERSION (garde-fou permanent anti-divergence)", () => {
  assert.equal(stateValidator.CURRENT_SCHEMA_VERSION, persistence.CURRENT_SCHEMA_VERSION);
});

test("validateState : options.currentSchemaVersion explicite prend le pas sur le defaut, dans les deux sens", () => {
  const asLegacy = stateValidator.validateState(
    { schemaVersion: 2, runs: [], tasks: [], agents: [] },
    { currentSchemaVersion: 3 }
  );
  assert.equal(asLegacy.legacy, true, "schemaVersion 2 doit etre juge legacy si l'appelant declare que le courant est 3");

  const asCurrent = stateValidator.validateState(
    { schemaVersion: 1, runs: [], tasks: [], agents: [] },
    { currentSchemaVersion: 1 }
  );
  assert.equal(asCurrent.legacy, false, "schemaVersion 1 ne doit PAS etre juge legacy si l'appelant declare que le courant est 1");
});

test("validateState : sans options.currentSchemaVersion, retombe sur le defaut derive de persistence.js (jamais une constante independante)", () => {
  const result = stateValidator.validateState({ schemaVersion: persistence.CURRENT_SCHEMA_VERSION, runs: [], tasks: [], agents: [] });
  assert.equal(result.legacy, false);
});
