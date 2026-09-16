// test/integrationTrustIntegration.test.js — SEC-P0.6B-FIX2 : reproduction
// BOUT-EN-BOUT de l'exploit exact trouve par la SECOND INDEPENDENT REVIEW
// (canIntegrateTask -> integrateOneTask -> commitWorktreeChanges ->
// cherryPickIntoMain, jamais protege par SEC-P0.6B/FIX1 qui ne couvrait que
// prepareAndDispatchTask/executeTask/runOnce), plus la revalidation TOCTOU
// specifique a ce chemin d'integration.
//
// Utilise le VRAI worktreeService et de vrais depots Git temporaires.
// Declenche le chemin de production reel via service._attemptIntegrations
// (export expose "pour l'inspection dans les tests uniquement" — appelle
// EXACTEMENT les memes fonctions internes runIntegrationBatch/
// canIntegrateTask/integrateOneTask que celles invoquees automatiquement et
// sans condition par executeTask a la fin de CHAQUE tache qui se termine
// dans un run reel, voir teamService.js ~ligne 1851). Aucun vrai claude/
// codex : runOnce est un mock qui fait echouer le test s'il est appele.
// Aucune authentification provider, aucun reseau.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const crypto = require("node:crypto");

const { createTeamService } = require("../orchestrator/teamService");
const worktreeService = require("../orchestrator/worktreeService");
const persistence = require("../orchestrator/persistence");
const decisions = require("../orchestrator/decisions");
const fileLocks = require("../orchestrator/fileLocks");
const { captureProjectContext } = require("../orchestrator/projectContext");

function git(args, cwd) {
  const res = spawnSync("git", args, { cwd, encoding: "utf8" });
  return { code: res.status, stdout: (res.stdout || "").trim(), stderr: (res.stderr || "").trim() };
}
function tempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}
function initGitRepo(dir) {
  git(["init", "-q"], dir);
  git(["config", "user.email", "test@example.com"], dir);
  git(["config", "user.name", "Test"], dir);
  git(["config", "core.autocrlf", "false"], dir);
  fs.writeFileSync(path.join(dir, "README.md"), "hello\n", "utf8");
  git(["add", "."], dir);
  git(["commit", "-q", "-m", "initial"], dir);
  return dir;
}
function tempStateFile() {
  return path.join(os.tmpdir(), `integ-trust-state-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.json`);
}

const NEVER_CALL_RUN_ONCE = async () => {
  throw new Error("runOnce ne doit JAMAIS etre appele dans ces tests (chemin d'integration, aucun dispatch reel).");
};

function baseDeps(overrides = {}) {
  const projectDir = overrides.projectDir || initGitRepo(tempDir("integ-trust-project-"));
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
    dispatcherRetryIntervalMs: 20,
    worktreeService,
    worktreesRoot: tempDir("integ-trust-root-"),
    runOnce: NEVER_CALL_RUN_ONCE,
    ...overrides,
  };
}

test.beforeEach(() => {
  decisions.clearAll();
  fileLocks.clearAll();
});

// Construit l'ATTAQUE exacte de l'audit independant : une tache A legitime
// avec un VRAI worktree enregistre, du contenu non commite dedans, et une
// tache B FABRIQUEE (status "completed" DES LE DEPART, jamais reellement
// dispatchee) qui vole le worktree de A.
async function seedIntegrationAttack({ branchNameForB }) {
  const projectDir = initGitRepo(tempDir("integ-trust-project-"));
  const worktreesRoot = tempDir("integ-trust-root-");
  const ctx = captureProjectContext(projectDir);

  const createdA = await worktreeService.createWorktree({
    projectDir,
    projectId: ctx.context.projectId,
    runId: "00000000-0000-4000-8000-0000000000a1",
    taskId: "00000000-0000-4000-8000-0000000000a2",
    worktreesRoot,
  });
  assert.equal(createdA.ok, true);
  fs.writeFileSync(path.join(createdA.worktreePath, "A_UNCOMMITTED_WORK.txt"), "contenu appartenant uniquement a la tache A\n");

  const stateFile = tempStateFile();
  const seeded = persistence.defaultState();
  seeded.runs.push({
    id: "r1", projectId: ctx.context.projectId, goal: "objectif", status: "executing",
    createdAt: "x", startedAt: "x", completedAt: null, remediationCycles: 0, projectContext: ctx.context,
  });
  seeded.agents.push({
    id: "aB", name: "AgentB", role: "backend", provider: "claude",
    permissions: ["Read", "Write", "Edit", "Bash"], status: "idle",
    projectId: ctx.context.projectId, runId: "r1", history: [],
  });
  // Tache B : FABRIQUEE via l'etat persiste — jamais reellement dispatchee,
  // "completed" des le depart, vole le worktree REEL de A.
  seeded.tasks.push({
    id: "00000000-0000-4000-8000-0000000000b3",
    title: "Tache B (fabriquee, jamais reellement executee)",
    assignedAgentId: "aB", provider: "claude", initialProvider: "claude", runId: "r1",
    status: "completed", taskType: "modify", dependencies: [], files: ["A_UNCOMMITTED_WORK.txt"],
    result: { exitCode: 0, checks: [], agentNotes: "pretend success", passed: true, interrupted: false },
    reviewCount: 0, maxReviewRounds: 2, createdAt: "x", startedAt: "x", completedAt: "x",
    worktreePath: createdA.worktreePath, // <-- vole le worktree REEL de A
    branchName: branchNameForB,           // <-- l'attaque
    baseCommit: createdA.baseCommit,
    worktreeStatus: "ready", integrationStatus: "none", integrationOwnerTaskId: null,
  });
  persistence.saveState(seeded, stateFile);

  return { projectDir, worktreesRoot, stateFile, createdA, taskBId: "00000000-0000-4000-8000-0000000000b3" };
}

function assertNoIntegrationHappened({ mainHeadBefore, projectDir, stateFile, taskBId, createdA }) {
  const mainHeadAfter = git(["rev-parse", "HEAD"], projectDir).stdout;
  assert.equal(mainHeadAfter, mainHeadBefore, "main HEAD avant === main HEAD apres l'attaque");

  const reloaded = persistence.loadState(stateFile).state;
  const taskB = reloaded.tasks.find((t) => t.id === taskBId);
  assert.notEqual(taskB.integrationStatus, "integrated", "integrationStatus ne devient JAMAIS 'integrated'");
  assert.ok(!taskB.integratedCommit, "aucun integratedCommit SHA n'est produit");

  // Le contenu de A n'a jamais ete commite sous le nom de B : le worktree de
  // A reste sur son baseCommit (aucun commit cree dedans).
  const worktreeHead = git(["rev-parse", "HEAD"], createdA.worktreePath).stdout;
  assert.equal(worktreeHead, createdA.baseCommit, "aucun commit cree dans le worktree vole de A");

  // Et donc, a fortiori, rien issu de A n'a pu etre cherry-picke dans main.
  const mainLog = git(["log", "--all", "--oneline"], projectDir).stdout;
  assert.ok(!mainLog.includes("task 00000000-0000-4000-8000-0000000000b"), "aucune trace d'un commit attribue a B dans l'historique");
}

// --- Exploit exact : branchName null / "" / espaces ---------------------------

for (const [label, branchNameForB] of [
  ["branchName = null", null],
  ["branchName = \"\" (vide)", ""],
  ["branchName = \"   \" (espaces uniquement)", "   "],
]) {
  test(`EXPLOIT chemin d'integration (${label}) : B jamais integree, main jamais mute, runOnce jamais appele`, async () => {
    const { projectDir, worktreesRoot, stateFile, createdA, taskBId } = await seedIntegrationAttack({ branchNameForB });
    const mainHeadBefore = git(["rev-parse", "HEAD"], projectDir).stdout;

    const service = createTeamService(baseDeps({ projectDir, stateFile, worktreesRoot }));
    service.init();

    const outcome = await service._attemptIntegrations("r1");
    // Soit canIntegrateTask a deja exclu B (outcomes vide), soit
    // integrateOneTask a ete tente et a echoue proprement — jamais
    // "integrated: true".
    assert.ok(
      outcome.outcomes.every((o) => o.integrated !== true),
      `aucun outcome ne doit rapporter integrated:true (${label}) : ${JSON.stringify(outcome)}`
    );

    assertNoIntegrationHappened({ mainHeadBefore, projectDir, stateFile, taskBId, createdA });
  });
}

// --- Branche differente de la branche REELLE du worktree (non vide) ----------

test("EXPLOIT chemin d'integration (branchName non vide mais differente de la branche reelle du worktree) : B jamais integree", async () => {
  const { projectDir, worktreesRoot, stateFile, createdA, taskBId } = await seedIntegrationAttack({
    branchNameForB: "agent-dashboard/ffffffff/00000000", // jamais la vraie branche de createdA
  });
  const mainHeadBefore = git(["rev-parse", "HEAD"], projectDir).stdout;

  const service = createTeamService(baseDeps({ projectDir, stateFile, worktreesRoot }));
  service.init();
  const outcome = await service._attemptIntegrations("r1");
  assert.ok(outcome.outcomes.every((o) => o.integrated !== true));

  assertNoIntegrationHappened({ mainHeadBefore, projectDir, stateFile, taskBId, createdA });
});

// --- TOCTOU sur le chemin d'integration ---------------------------------------
//
// canIntegrateTask() est un PRE-FILTRE PUR (aucun appel Git, voir son
// commentaire dans teamService.js) : il juge sur les CHAMPS persistes de la
// tache, y compris task.branchName. Si la branche REELLEMENT checkoutee dans
// le worktree change APRES que ces champs ont ete enregistres mais AVANT que
// l'integration ne soit reellement tentee, canIntegrateTask continue de voir
// une tache "eligible" (ses champs n'ont pas change) — c'est
// commitWorktreeChanges, la frontiere authoritative, qui doit alors
// constater l'ecart REEL et refuser. Deterministe : aucun sleep, le
// changement d'etat Git est effectue de facon synchrone AVANT le seul appel
// asynchrone qui declenche reellement l'integration.

test("TOCTOU integration : candidat legitime a l'eligibilite, branche REELLEMENT changee avant le commit -> integration refusee, main inchange", async () => {
  const projectDir = initGitRepo(tempDir("integ-trust-project-"));
  const worktreesRoot = tempDir("integ-trust-root-");
  const ctx = captureProjectContext(projectDir);

  // Tache LEGITIME : worktree reel, branchName correcte au moment ou l'etat
  // est ecrit — passerait canIntegrateTask ET commitWorktreeChanges si rien
  // ne changeait entre-temps.
  const created = await worktreeService.createWorktree({
    projectDir, projectId: ctx.context.projectId,
    runId: "00000000-0000-4000-8000-0000000000c1",
    taskId: "00000000-0000-4000-8000-0000000000c2",
    worktreesRoot,
  });
  fs.writeFileSync(path.join(created.worktreePath, "legit_change.txt"), "changement legitime\n");

  const stateFile = tempStateFile();
  const seeded = persistence.defaultState();
  seeded.runs.push({
    id: "r1", projectId: ctx.context.projectId, status: "executing",
    createdAt: "x", startedAt: "x", completedAt: null, remediationCycles: 0, projectContext: ctx.context,
  });
  seeded.agents.push({
    id: "aD", name: "AgentD", role: "backend", provider: "claude",
    permissions: ["Read", "Write", "Edit", "Bash"], status: "idle",
    projectId: ctx.context.projectId, runId: "r1", history: [],
  });
  const taskId = "00000000-0000-4000-8000-0000000000d3";
  seeded.tasks.push({
    id: taskId, title: "Tache legitime", assignedAgentId: "aD", provider: "claude", initialProvider: "claude", runId: "r1",
    status: "completed", taskType: "modify", dependencies: [], files: ["legit_change.txt"],
    result: { exitCode: 0, checks: [], agentNotes: "ok", passed: true, interrupted: false },
    reviewCount: 0, maxReviewRounds: 2, createdAt: "x", startedAt: "x", completedAt: "x",
    worktreePath: created.worktreePath,
    branchName: created.branchName, // CORRECTE au moment de l'ecriture
    baseCommit: created.baseCommit,
    worktreeStatus: "ready", integrationStatus: "none", integrationOwnerTaskId: null,
  });
  persistence.saveState(seeded, stateFile);

  const mainHeadBefore = git(["rev-parse", "HEAD"], projectDir).stdout;

  const service = createTeamService(baseDeps({ projectDir, stateFile, worktreesRoot }));
  service.init();

  // A ce point, canIntegrateTask(run, task) accepterait deja cette tache
  // (verifiable : ses champs sont coherents et le worktree existe encore
  // correctement checkoute sur created.branchName). LE CHANGEMENT REEL A
  // LIEU MAINTENANT, avant le seul appel qui declenche reellement
  // l'integration — jamais un sleep, un simple `git checkout` synchrone.
  git(["checkout", "-qb", "branche-changee-apres-eligibilite"], created.worktreePath);

  const outcome = await service._attemptIntegrations("r1");
  assert.ok(outcome.outcomes.every((o) => o.integrated !== true), `integration doit echouer proprement : ${JSON.stringify(outcome)}`);

  const mainHeadAfter = git(["rev-parse", "HEAD"], projectDir).stdout;
  assert.equal(mainHeadAfter, mainHeadBefore, "main HEAD inchange");

  const reloaded = persistence.loadState(stateFile).state;
  const task = reloaded.tasks.find((t) => t.id === taskId);
  assert.notEqual(task.integrationStatus, "integrated");
  assert.ok(!task.integratedCommit);

  // Le worktree n'a PAS ete commite sur la mauvaise branche : son HEAD reste
  // exactement le commit initial (baseCommit), jamais avance.
  const worktreeHeadAfter = git(["rev-parse", "HEAD"], created.worktreePath).stdout;
  assert.equal(worktreeHeadAfter, created.baseCommit, "aucun commit cree dans le worktree une fois sa branche reelle changee");
});
