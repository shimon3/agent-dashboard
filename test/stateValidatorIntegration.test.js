// test/stateValidatorIntegration.test.js — SEC-P0.6A : verification
// BOUT-EN-BOUT que teamService.init() applique reellement les verdicts de
// orchestrator/stateValidator.js AVANT toute reconciliation/planification.
// Voir test/stateValidator.test.js pour les tests purs du module lui-meme.
//
// Aucun vrai claude/codex (runOnce toujours mocke), aucune authentification
// provider, aucun reseau.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const { createTeamService } = require("../orchestrator/teamService");
const persistence = require("../orchestrator/persistence");
const decisions = require("../orchestrator/decisions");
const fileLocks = require("../orchestrator/fileLocks");
const { captureProjectContext } = require("../orchestrator/projectContext");

function tempStateFile() {
  return path.join(os.tmpdir(), `state-validator-integ-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.json`);
}
function tempProjectDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "state-validator-integ-project-"));
}

function makeFakeWorktreeService() {
  return {
    checkSupport: async () => ({ supported: true }),
    createWorktree: async ({ projectDir }) => ({
      ok: true,
      worktreePath: projectDir,
      branchName: "agent-dashboard/00000000/00000000",
      baseCommit: "0".repeat(40),
    }),
    inspectWorktree: async () => ({ ok: true, registered: true }),
    // SEC-P0.6B : meme principe que inspectWorktree — ces tests exercent la
    // validation d'ETAT (P0.6A), pas l'autorite Git du worktree lui-meme
    // (voir test/worktreeTrust*.test.js pour celle-ci), donc fait confiance
    // sans condition ici.
    validateWorktreeTrust: async () => ({ ok: true }),
  };
}

function baseDeps(overrides = {}) {
  const projectDir = overrides.projectDir || tempProjectDir();
  return {
    getProjectDir: () => projectDir,
    detectAuthError: () => null,
    checkClaudeAuth: async () => ({ connected: true }),
    checkCodexAuth: async () => ({ connected: true }),
    busy: { claude: false, codex: false },
    currentChild: { claude: null, codex: null },
    stopRequested: { claude: false, codex: false },
    broadcast: () => {},
    logDebug: () => {},
    stateFile: tempStateFile(),
    dispatcherRetryIntervalMs: 10,
    worktreeService: makeFakeWorktreeService(),
    runOnce: async () => { throw new Error("runOnce ne doit jamais etre appele dans ces tests (aucun agent reel)."); },
    ...overrides,
  };
}

test.beforeEach(() => {
  decisions.clearAll();
  fileLocks.clearAll();
});

function eventsOfType(type) {
  return decisions.getEvents().filter((e) => e.type === type);
}

// --- Tache structurellement invalide ----------------------------------------

test("init() met en quarantaine une tache de statut inconnu AVANT toute reconciliation/planification", () => {
  const ctx = captureProjectContext(tempProjectDir());
  assert.equal(ctx.ok, true);
  const stateFile = tempStateFile();

  const seeded = persistence.defaultState();
  seeded.runs.push({
    id: "r1",
    projectId: ctx.context.projectId,
    goal: "objectif",
    status: "executing",
    createdAt: "x",
    startedAt: "x",
    completedAt: null,
    remediationCycles: 0,
    projectContext: ctx.context,
  });
  seeded.tasks.push({
    id: "t1",
    title: "Tache trafiquee",
    runId: "r1",
    status: "totalement-invalide", // jamais une valeur reconnue de taskManager.STATUSES
    dependencies: [],
    files: [],
    result: null,
    reviewCount: 0,
    maxReviewRounds: 2,
    createdAt: "x",
    startedAt: null,
    completedAt: null,
    worktreePath: null,
    branchName: null,
    baseCommit: null,
    worktreeStatus: "none",
    integrationStatus: "none",
    integrationOwnerTaskId: null,
  });
  persistence.saveState(seeded, stateFile);

  const service = createTeamService(baseDeps({ stateFile }));
  service.init();

  const reloaded = persistence.loadState(stateFile).state;
  const task = reloaded.tasks.find((t) => t.id === "t1");
  assert.equal(task.status, "failed"); // jamais laisse tel quel, jamais devine "pending"
  assert.equal(task.result.interrupted, true);
  assert.equal(task.result.recoveryRequired, true);

  const events = eventsOfType("state_task_quarantined");
  assert.equal(events.length, 1);
  assert.equal(events[0].payload.taskId, "t1");
  assert.equal(events[0].payload.code, "STATE_STATUS_INVALID");
  assert.equal(events[0].payload.applied, true);
});

// --- Run sans contexte projet valide -----------------------------------------

test("init() escalade needs_human_review un run sans projectContext valide, sans jamais planifier sa tache pending", () => {
  const stateFile = tempStateFile();

  const seeded = persistence.defaultState();
  seeded.runs.push({
    id: "r1",
    projectId: "p1",
    goal: "objectif",
    status: "executing",
    createdAt: "x",
    startedAt: "x",
    completedAt: null,
    remediationCycles: 0,
    // AUCUN projectContext : format pre-SEC-P0.3, ou JSON trafique.
  });
  seeded.tasks.push({
    id: "t1",
    title: "Tache pending, prete a demarrer",
    runId: "r1",
    status: "pending", // aucune dependance : serait "ready" au premier scheduleReadyTasks
    dependencies: [],
    files: [],
    result: null,
    reviewCount: 0,
    maxReviewRounds: 2,
    createdAt: "x",
    startedAt: null,
    completedAt: null,
    worktreePath: null,
    branchName: null,
    baseCommit: null,
    worktreeStatus: "none",
    integrationStatus: "none",
    integrationOwnerTaskId: null,
  });
  persistence.saveState(seeded, stateFile);

  const service = createTeamService(baseDeps({ stateFile }));
  service.init();

  const reloaded = persistence.loadState(stateFile).state;
  const run = reloaded.runs.find((r) => r.id === "r1");
  const task = reloaded.tasks.find((t) => t.id === "t1");

  // scheduleReadyTasks() (teamService.js) refuse tout run dont
  // status !== "executing" : needs_human_review le rend structurellement
  // inatteignable par la planification normale, jamais besoin d'un flag
  // separe pour le prouver.
  assert.equal(run.status, "needs_human_review");
  // La tache elle-meme n'est individuellement quarantinee que si SA PROPRE
  // forme est invalide (elle ne l'est pas ici) — elle reste "pending",
  // simplement rendue inatteignable par l'escalade de son run.
  assert.equal(task.status, "pending");

  const events = eventsOfType("state_run_quarantined");
  assert.equal(events.length, 1);
  assert.equal(events[0].payload.code, "STATE_PROJECT_CONTEXT_INVALID");
});

// --- Agent structurellement invalide -----------------------------------------

test("init() desactive un agent de provider inconnu, jamais laisse actif", () => {
  const ctx = captureProjectContext(tempProjectDir());
  const stateFile = tempStateFile();

  const seeded = persistence.defaultState();
  seeded.runs.push({
    id: "r1",
    projectId: ctx.context.projectId,
    status: "executing",
    createdAt: "x",
    startedAt: "x",
    completedAt: null,
    remediationCycles: 0,
    projectContext: ctx.context,
  });
  seeded.agents.push({
    id: "a1",
    name: "Agent trafique",
    role: "backend",
    provider: "chatgpt", // jamais une valeur de agentModel.PROVIDERS
    permissions: ["Read", "Write", "Edit", "Bash"],
    status: "idle",
    projectId: ctx.context.projectId,
    runId: "r1",
    history: [],
  });
  persistence.saveState(seeded, stateFile);

  const service = createTeamService(baseDeps({ stateFile }));
  service.init();

  const reloaded = persistence.loadState(stateFile).state;
  const agent = reloaded.agents.find((a) => a.id === "a1");
  assert.equal(agent.status, "stopped");
  assert.ok(agent.disabledAt);

  const events = eventsOfType("state_agent_quarantined");
  assert.equal(events.length, 1);
  assert.equal(events[0].payload.code, "STATE_STATUS_INVALID");
});

// --- Aucun faux positif sur un etat bien forme (courant, meme structure ----
//     que ce que createTask/createAgent/analyze() produisent reellement) ---

test("un etat bien forme et a jour ne declenche AUCUNE quarantaine ni evenement legacy au redemarrage", () => {
  const ctx = captureProjectContext(tempProjectDir());
  const stateFile = tempStateFile();

  const seeded = persistence.defaultState(); // schemaVersion courant, pose par persistence.js
  seeded.runs.push({
    id: "r1",
    projectId: ctx.context.projectId,
    goal: "objectif reel",
    status: "executing",
    createdAt: "x",
    startedAt: "x",
    completedAt: null,
    remediationCycles: 0,
    projectContext: ctx.context,
  });
  seeded.agents.push({
    id: "a1",
    name: "Backend",
    role: "backend",
    provider: "claude",
    permissions: ["Read", "Write", "Edit", "Bash"],
    status: "idle",
    projectId: ctx.context.projectId,
    runId: "r1",
    history: [],
  });
  seeded.tasks.push({
    id: "t1",
    title: "Tache legitime",
    runId: "r1",
    status: "pending",
    taskType: "verify",
    dependencies: [],
    files: [],
    result: null,
    reviewCount: 0,
    maxReviewRounds: 2,
    createdAt: "x",
    startedAt: null,
    completedAt: null,
    worktreePath: null,
    branchName: null,
    baseCommit: null,
    worktreeStatus: "none",
    integrationStatus: "none",
    integrationOwnerTaskId: null,
    provider: "claude",
  });
  persistence.saveState(seeded, stateFile);

  const service = createTeamService(baseDeps({ stateFile }));
  service.init();

  assert.equal(eventsOfType("state_task_quarantined").length, 0);
  assert.equal(eventsOfType("state_run_quarantined").length, 0);
  assert.equal(eventsOfType("state_agent_quarantined").length, 0);
  assert.equal(eventsOfType("state_legacy_schema").length, 0);

  const reloaded = persistence.loadState(stateFile).state;
  // Rien touche : la tache "pending" reste exactement telle quelle, jamais
  // "corrigee"/relancee/planifiee par init() lui-meme (voir l'entete de
  // teamService.init() : jamais de reprise automatique d'appel CLI).
  assert.equal(reloaded.tasks.find((t) => t.id === "t1").status, "pending");
  assert.equal(reloaded.runs.find((r) => r.id === "r1").status, "executing");
});
