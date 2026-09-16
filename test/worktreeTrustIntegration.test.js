// test/worktreeTrustIntegration.test.js — SEC-P0.6B : verification
// BOUT-EN-BOUT que ni prepareAndDispatchTask ni executeTask ne peuvent
// jamais faire tourner un agent (runOnce) avec un cwd derive d'un
// task.worktreePath qui n'a pas ete revalide contre l'etat REEL du
// filesystem/Git IMMEDIATEMENT avant usage. Utilise le VRAI worktreeService
// et de vrais depots Git temporaires (voir test/worktreeService.test.js) —
// jamais le faux service synchrone utilise par le reste de test/teamService.test.js.
//
// Aucun vrai claude/codex : runOnce est TOUJOURS un mock ; tout appel
// inattendu fait explicitement echouer le test (voir NEVER_CALL_RUN_ONCE).
// Aucune authentification provider, aucun reseau.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");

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
  return path.join(os.tmpdir(), `wt-trust-integ-state-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.json`);
}
async function waitForCondition(predicate, { description = "condition", timeoutMs = 15000, intervalMs = 20 } = {}) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await predicate()) return;
    if (Date.now() >= deadline) throw new Error(`Condition non atteinte: ${description}`);
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
}

// Windows : un handle (antivirus, indexeur de fichiers...) peut retenir
// brievement un dossier de worktree fraichement cree/inspecte, faisant
// echouer un rmSync immediat avec EPERM/EBUSY — jamais un probleme du code
// teste lui-meme. Quelques tentatives espacees suffisent dans la pratique.
async function robustRmSync(target, { attempts = 10, delayMs = 100 } = {}) {
  for (let i = 1; i <= attempts; i++) {
    try {
      fs.rmSync(target, { recursive: true, force: true });
      return;
    } catch (err) {
      if (i === attempts) throw err;
      await new Promise((resolve) => setTimeout(resolve, delayMs));
    }
  }
}

const NEVER_CALL_RUN_ONCE = async () => {
  throw new Error("runOnce ne doit JAMAIS etre appele dans ces tests (NO TRUSTED WORKTREE -> NO AGENT EXECUTION).");
};

function baseDeps(overrides = {}) {
  const projectDir = overrides.projectDir || initGitRepo(tempDir("wt-trust-integ-project-"));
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
    worktreesRoot: tempDir("wt-trust-integ-root-"),
    runOnce: NEVER_CALL_RUN_ONCE,
    ...overrides,
  };
}

test.beforeEach(() => {
  decisions.clearAll();
  fileLocks.clearAll();
});

function seedBlockedTaskWithWorktree({ stateFile, projectDir, worktreePath, branchName, baseCommit }) {
  const ctx = captureProjectContext(projectDir);
  assert.equal(ctx.ok, true);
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
    title: "Tache trafiquee",
    assignedAgentId: "a1",
    provider: "claude",
    initialProvider: "claude",
    runId: "r1",
    // "blocked" (jamais "pending") : c'est le statut REEL qu'aurait une
    // tache dont le worktree a deja pose probleme une fois — retryTask()
    // (API publique reelle, jamais un raccourci de test) est le chemin
    // legitime par lequel un humain la relance, exactement comme dans l'app.
    status: "blocked",
    taskType: "modify",
    dependencies: [],
    files: ["out.txt"],
    result: { exitCode: null, checks: [], agentNotes: "blocage anterieur sans rapport", passed: false, interrupted: false },
    reviewCount: 0,
    maxReviewRounds: 2,
    createdAt: "x",
    startedAt: null,
    completedAt: null,
    worktreePath,
    branchName,
    baseCommit,
    worktreeStatus: "ready",
    integrationStatus: "none",
    integrationOwnerTaskId: null,
  });
  persistence.saveState(seeded, stateFile);
}

// --- TEST CRITIQUE OBLIGATOIRE ------------------------------------------------

test("CRITIQUE : task.worktreePath === VRAI project root -> restart -> scheduler -> dispatch -> runOnce JAMAIS appele", async () => {
  const projectDir = initGitRepo(tempDir("wt-trust-integ-project-"));
  const stateFile = tempStateFile();

  seedBlockedTaskWithWorktree({
    stateFile,
    projectDir,
    worktreePath: projectDir, // L'ATTAQUE : le "worktree" persiste EST le vrai dossier du projet
    branchName: "agent-dashboard/aaaaaaaa/bbbbbbbb",
    baseCommit: "0".repeat(40),
  });

  const service = createTeamService(baseDeps({ projectDir, stateFile }));
  service.init(); // (1) redemarrage

  service.retryTask({ taskId: "t1", requestId: "req-1" }); // (2) scheduler / tentative de dispatch

  // Caught par prepareAndDispatchTask (avant meme dispatcher.schedule) : la
  // tache est "blocked" (meme mecanisme deja etabli a cet endroit pour tout
  // probleme de worktree pre-dispatch, voir blockTaskForReason), jamais
  // "working"/"completed" — et surtout, runOnce (qui ferait planter ce test
  // s'il etait appele) n'est jamais atteint.
  await waitForCondition(() => persistence.loadState(stateFile).state.tasks.find((t) => t.id === "t1").status === "blocked", {
    description: "tache refusee AVANT tout dispatch reel (worktree == project root)",
  });

  const reloaded = persistence.loadState(stateFile).state;
  const task = reloaded.tasks.find((t) => t.id === "t1");
  assert.equal(task.status, "blocked", "jamais working/completed sur un worktree == project root");
  assert.match(task.result.blockedReason, /^state_worktree_untrusted:/);
  assert.match(task.result.agentNotes, /digne de confiance/);

  const untrusted = decisions.getEvents().find((e) => e.type === "task_blocked" && typeof e.payload.reason === "string" && e.payload.reason.startsWith("state_worktree_untrusted:"));
  assert.ok(untrusted, `attendu un evenement task_blocked/state_worktree_untrusted, recu: ${JSON.stringify(decisions.getEvents())}`);
});

// --- SEC-P0.6B-FIX1 : attaque "worktree d'une AUTRE tache" via branchName ----
//     invalide (null / vide / espaces) — reproduit EXACTEMENT le finding
//     CRITICAL de l'audit independant : deux vraies taches A et B dans le
//     MEME vrai repository ; A possede un vrai worktree enregistre ; B est
//     trafiquee pour reutiliser le worktree de A en effacant sa branchName.

async function seedForeignWorktreeAttack({ branchNameForB }) {
  const projectDir = initGitRepo(tempDir("wt-trust-integ-project-"));
  const worktreesRoot = tempDir("wt-trust-integ-root-");
  const ctx = captureProjectContext(projectDir);

  // Tache A : un VRAI worktree, reellement cree et enregistre par Git.
  const createdA = await worktreeService.createWorktree({
    projectDir,
    projectId: ctx.context.projectId,
    runId: "00000000-0000-4000-8000-0000000000a1",
    taskId: "00000000-0000-4000-8000-0000000000a2",
    worktreesRoot,
  });
  assert.equal(createdA.ok, true);
  fs.writeFileSync(path.join(createdA.worktreePath, "SECRET_OF_TASK_A.txt"), "appartient uniquement a la tache A\n");

  const stateFile = tempStateFile();
  const seeded = persistence.defaultState();
  seeded.runs.push({
    id: "r1", projectId: ctx.context.projectId, goal: "objectif", status: "executing",
    createdAt: "x", startedAt: "x", completedAt: null, remediationCycles: 0, projectContext: ctx.context,
  });
  seeded.agents.push({
    id: "aA", name: "AgentA", role: "backend", provider: "claude",
    permissions: ["Read", "Write", "Edit", "Bash"], status: "idle",
    projectId: ctx.context.projectId, runId: "r1", history: [],
  });
  seeded.agents.push({
    id: "aB", name: "AgentB", role: "backend", provider: "claude",
    permissions: ["Read", "Write", "Edit", "Bash"], status: "idle",
    projectId: ctx.context.projectId, runId: "r1", history: [],
  });
  // Tache A : legitime, proprietaire reelle de ce worktree.
  seeded.tasks.push({
    id: "tA", title: "Tache A (legitime)", assignedAgentId: "aA", provider: "claude",
    initialProvider: "claude", runId: "r1", status: "working", taskType: "modify",
    dependencies: [], files: ["a.txt"], result: null, reviewCount: 0, maxReviewRounds: 2,
    createdAt: "x", startedAt: "x", completedAt: null,
    worktreePath: createdA.worktreePath, branchName: createdA.branchName, baseCommit: createdA.baseCommit,
    worktreeStatus: "ready", integrationStatus: "none", integrationOwnerTaskId: null,
  });
  // Tache B : TRAFIQUEE — reutilise le worktree REEL de A, branchName invalide.
  seeded.tasks.push({
    id: "tB", title: "Tache B (trafiquee)", assignedAgentId: "aB", provider: "claude",
    initialProvider: "claude", runId: "r1", status: "blocked", taskType: "modify",
    dependencies: [], files: ["out.txt"],
    result: { exitCode: null, checks: [], agentNotes: "blocage anterieur sans rapport", passed: false, interrupted: false },
    reviewCount: 0, maxReviewRounds: 2, createdAt: "x", startedAt: null, completedAt: null,
    worktreePath: createdA.worktreePath, // <-- vole le worktree de A
    branchName: branchNameForB,           // <-- l'attaque : invalide
    baseCommit: createdA.baseCommit,
    worktreeStatus: "ready", integrationStatus: "none", integrationOwnerTaskId: null,
  });
  persistence.saveState(seeded, stateFile);

  return { projectDir, worktreesRoot, stateFile, createdA };
}

for (const [label, branchNameForB] of [
  ["branchName = null", null],
  ["branchName = \"\" (vide)", ""],
  ["branchName = \"   \" (espaces uniquement)", "   "],
]) {
  test(`ATTAQUE tache etrangere (${label}) : B ne peut JAMAIS s'executer dans le worktree de A`, async () => {
    const { projectDir, worktreesRoot, stateFile, createdA } = await seedForeignWorktreeAttack({ branchNameForB });

    const service = createTeamService(baseDeps({ projectDir, stateFile, worktreesRoot }));
    service.init();
    service.retryTask({ taskId: "tB", requestId: "req-1" });

    // runOnce (NEVER_CALL_RUN_ONCE) ferait planter le test s'il etait
    // appele — on attend simplement que la tache B atteigne un etat
    // terminal fail-closed, jamais "working"/"completed".
    await waitForCondition(
      () => {
        const t = persistence.loadState(stateFile).state.tasks.find((x) => x.id === "tB");
        return t.status === "blocked" || t.status === "failed";
      },
      { description: `tache B refusee fail-closed (${label})` }
    );

    const reloaded = persistence.loadState(stateFile).state;
    const taskB = reloaded.tasks.find((t) => t.id === "tB");
    assert.ok(["blocked", "failed"].includes(taskB.status), `tache B jamais working/completed (${label})`);

    // Preuve additionnelle, au-dela du seul mock runOnce : aucun fichier n'a
    // ete cree par B a l'interieur du worktree de A (aucune ecriture reelle
    // n'a eu lieu dans cet arbre au nom de B).
    const filesInA = fs.readdirSync(createdA.worktreePath);
    assert.ok(!filesInA.includes("out.txt"), `B n'a jamais ecrit dans le worktree de A (${label})`);
    assert.ok(fs.existsSync(path.join(createdA.worktreePath, "SECRET_OF_TASK_A.txt")), "le worktree de A est intact");

    // La raison doit clairement designer un worktree non fiable — jamais un
    // motif sans rapport (permissions, dependances, etc.).
    const reasonText = taskB.result.blockedReason || (taskB.result.agentNotes || "");
    assert.match(reasonText, /state_worktree_untrusted|WORKTREE_UNTRUSTED|BRANCH_NAME_MISSING|digne de confiance/i, `raison explicite attendue (${label}) : ${JSON.stringify(taskB.result)}`);

    const untrustedEvent = decisions.getEvents().find(
      (e) =>
        (e.type === "task_blocked" && typeof e.payload.reason === "string" && e.payload.reason.startsWith("state_worktree_untrusted:")) ||
        (e.type === "state_task_quarantined" && e.payload.code === "STATE_WORKTREE_UNTRUSTED")
    );
    assert.ok(untrustedEvent, `evenement explicite worktree non fiable attendu (${label}), recu: ${JSON.stringify(decisions.getEvents())}`);
  });
}

// --- F. Supprime apres init() -------------------------------------------------

test("F. worktree valide pendant prepareAndDispatchTask, SUPPRIME avant que executeTask ne s'execute reellement : runOnce jamais appele", async () => {
  const projectDir = initGitRepo(tempDir("wt-trust-integ-project-"));
  const worktreesRoot = tempDir("wt-trust-integ-root-");
  const created = await worktreeService.createWorktree({
    projectDir,
    projectId: captureProjectContext(projectDir).context.projectId,
    runId: "00000000-0000-4000-8000-000000000001",
    taskId: "00000000-0000-4000-8000-000000000002",
    worktreesRoot,
  });
  assert.equal(created.ok, true);

  const stateFile = tempStateFile();
  seedBlockedTaskWithWorktree({
    stateFile,
    projectDir,
    worktreePath: created.worktreePath, // reellement valide au moment du seed
    branchName: created.branchName,
    baseCommit: created.baseCommit,
  });

  // Provider "occupe" : prepareAndDispatchTask va valider (le worktree EST
  // encore valide a cet instant) puis mettre executeTask en file d'attente,
  // mais le dispatcher ne l'invoquera PAS tant que busy.claude reste vrai
  // (voir orchestrator/dispatcher.js:pump). C'est exactement la fenetre
  // TOCTOU que SEC-P0.6B doit fermer.
  const busy = { claude: true, codex: false };
  const service = createTeamService(baseDeps({ projectDir, stateFile, worktreesRoot, busy }));
  service.init();
  service.retryTask({ taskId: "t1", requestId: "req-1" });

  // Attend, de facon DETERMINISTE (jamais un delai fixe devine — les vrais
  // appels git de prepareAndDispatchTask/validateTaskWorktreeTrust peuvent
  // prendre plus ou moins longtemps selon la machine), que le job soit
  // REELLEMENT en file d'attente du dispatcher : a ce point precis,
  // prepareAndDispatchTask a DEJA valide le worktree avec succes (sinon la
  // tache serait "blocked", jamais en file), la fenetre TOCTOU est ouverte.
  await waitForCondition(() => service._dispatcher.stats().queued.claude >= 1, {
    description: "job en file d'attente du dispatcher (prepareAndDispatchTask deja valide avec succes)",
  });
  assert.equal(fs.existsSync(created.worktreePath), true, "le worktree existe encore, la tache est simplement en file (provider occupe)");

  // Suppression REELLE (jamais "git worktree remove" : simule une
  // disparition externe, pas une operation Git normale) PENDANT la fenetre
  // TOCTOU, puis liberation du provider pour que le dispatcher execute
  // enfin le job.
  await robustRmSync(created.worktreePath);
  busy.claude = false;

  await waitForCondition(() => persistence.loadState(stateFile).state.tasks.find((t) => t.id === "t1").status === "failed", {
    description: "tache mise en echec par la revalidation TOCTOU d'executeTask",
  });

  const reloaded = persistence.loadState(stateFile).state;
  const task = reloaded.tasks.find((t) => t.id === "t1");
  assert.equal(task.status, "failed");
  assert.equal(task.result.recoveryRequired, true);

  const untrusted = decisions.getEvents().find((e) => e.type === "state_task_quarantined" && e.payload.code === "STATE_WORKTREE_UNTRUSTED");
  assert.ok(untrusted, "attendu un evenement state_task_quarantined/STATE_WORKTREE_UNTRUSTED issu de la revalidation dans executeTask");
});

// --- G. Modifie apres init() (branche checkoutee changee) ---------------------

test("G. worktree valide pendant prepareAndDispatchTask, branche checkoutee CHANGEE avant executeTask : revalidation refuse, runOnce jamais appele", async () => {
  const projectDir = initGitRepo(tempDir("wt-trust-integ-project-"));
  const worktreesRoot = tempDir("wt-trust-integ-root-");
  const created = await worktreeService.createWorktree({
    projectDir,
    projectId: captureProjectContext(projectDir).context.projectId,
    runId: "00000000-0000-4000-8000-000000000003",
    taskId: "00000000-0000-4000-8000-000000000004",
    worktreesRoot,
  });
  assert.equal(created.ok, true);

  const stateFile = tempStateFile();
  seedBlockedTaskWithWorktree({
    stateFile,
    projectDir,
    worktreePath: created.worktreePath,
    branchName: created.branchName,
    baseCommit: created.baseCommit,
  });

  const busy = { claude: true, codex: false };
  const service = createTeamService(baseDeps({ projectDir, stateFile, worktreesRoot, busy }));
  service.init();
  service.retryTask({ taskId: "t1", requestId: "req-1" });
  // Voir le test F ci-dessus pour la justification : attente DETERMINISTE
  // de la mise en file (jamais un delai fixe devine).
  await waitForCondition(() => service._dispatcher.stats().queued.claude >= 1, {
    description: "job en file d'attente du dispatcher (prepareAndDispatchTask deja valide avec succes)",
  });

  // "Modifie apres init()" : le worktree reste un VRAI worktree enregistre
  // du bon repository (rien de casse au niveau de son inscription Git), mais
  // sa branche reellement checkoutee change PENDANT la fenetre TOCTOU — ex.
  // un `git checkout` externe, ou tout processus qui manipule directement ce
  // dossier en dehors d'Agent Dashboard. task.branchName persiste, lui, ne
  // change jamais : c'est exactement ce que la revalidation doit detecter.
  git(["checkout", "-qb", "une-autre-branche"], created.worktreePath);
  busy.claude = false;

  await waitForCondition(() => persistence.loadState(stateFile).state.tasks.find((t) => t.id === "t1").status === "failed", {
    description: "tache mise en echec par la revalidation TOCTOU (branche changee)",
  });

  const reloaded = persistence.loadState(stateFile).state;
  const task = reloaded.tasks.find((t) => t.id === "t1");
  assert.equal(task.status, "failed");
  const untrusted = decisions.getEvents().find((e) => e.type === "state_task_quarantined" && e.payload.code === "STATE_WORKTREE_UNTRUSTED");
  assert.ok(untrusted);
});

// --- H. Etat restaure REELLEMENT valide : aucun faux positif ------------------

test("H. worktree reellement valide sauvegarde dans l'etat : restart puis retry executent normalement l'agent (aucun faux positif)", async () => {
  const projectDir = initGitRepo(tempDir("wt-trust-integ-project-"));
  const worktreesRoot = tempDir("wt-trust-integ-root-");
  const created = await worktreeService.createWorktree({
    projectDir,
    projectId: captureProjectContext(projectDir).context.projectId,
    runId: "00000000-0000-4000-8000-000000000005",
    taskId: "00000000-0000-4000-8000-000000000006",
    worktreesRoot,
  });
  assert.equal(created.ok, true);

  const stateFile = tempStateFile();
  seedBlockedTaskWithWorktree({
    stateFile,
    projectDir,
    worktreePath: created.worktreePath,
    branchName: created.branchName,
    baseCommit: created.baseCommit,
  });

  let runOnceCalledWith = null;
  const runOnce = async (provider, prompt, tools, continueSession, options) => {
    runOnceCalledWith = options;
    fs.writeFileSync(path.join(options.cwd, "out.txt"), "resultat reel", "utf8");
    return { code: 0, output: "termine" };
  };

  const service = createTeamService(baseDeps({ projectDir, stateFile, worktreesRoot, runOnce }));
  service.init();
  service.retryTask({ taskId: "t1", requestId: "req-1" });

  await waitForCondition(() => runOnceCalledWith !== null, { description: "runOnce reellement invoque pour un worktree legitime" });

  assert.equal(runOnceCalledWith.cwd, created.worktreePath, "cwd == le VRAI worktree, jamais projectDir/un autre chemin");
  const noUntrusted = decisions.getEvents().find((e) => e.type === "state_task_quarantined" && e.payload.code === "STATE_WORKTREE_UNTRUSTED");
  assert.equal(noUntrusted, undefined, "aucun faux positif sur un worktree reellement valide");
});
