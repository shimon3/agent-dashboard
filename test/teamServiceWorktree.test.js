// P1.5B — integration REELLE tache mutative <-> worktree Git. Contrairement
// a test/teamService.test.js (qui injecte un FAUX worktreeService rapide
// pour rester concentre sur la logique P0-P1.4), ce fichier utilise le VRAI
// orchestrator/worktreeService.js contre de vrais depots Git temporaires —
// c'est la seule facon de prouver honnetement l'isolation reelle. Aucun
// appel Claude/Codex : runOnce reste toujours mocke.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const { spawnSync } = require("node:child_process");

const { createTeamService } = require("../orchestrator/teamService");
const worktreeService = require("../orchestrator/worktreeService");
const decisions = require("../orchestrator/decisions");
const fileLocks = require("../orchestrator/fileLocks");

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
  fs.writeFileSync(path.join(dir, ".gitkeep"), "", "utf8");
  git(["add", "."], dir);
  git(["commit", "-q", "-m", "initial"], dir);
  return dir;
}

function tempGitProjectDir() {
  return initGitRepo(tempDir("wt-team-git-"));
}
function tempNonGitProjectDir() {
  return tempDir("wt-team-nongit-");
}
function tempStateFile() {
  return path.join(os.tmpdir(), `wt-team-state-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.json`);
}
// Racine des worktrees DEDIEE a chaque test (jamais ~/.agent-dashboard reel)
// — meme principe que test/worktreeService.test.js.
function tempWorktreesRoot() {
  return tempDir("wt-team-root-");
}

function deferred() {
  let resolve;
  const promise = new Promise((res) => (resolve = res));
  return { promise, resolve };
}

function throwsWithCode(fn, code) {
  assert.throws(fn, (err) => {
    assert.equal(err.apiCode, code, `attendu code=${code}, recu code=${err.apiCode} (message: ${err.message})`);
    return true;
  });
}

async function waitForCondition(predicate, { description = "condition", timeoutMs = 30000, intervalMs = 20 } = {}) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await predicate()) return;
    if (Date.now() >= deadline) throw new Error(`Condition non atteinte: ${description}`);
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
}

// P1.5C2 : une integration reelle (commit worktree + revalidation main +
// cherry-pick) enchaine plusieurs vrais sous-processus Git — une attente a
// budget fixe serait systematiquement plus lente que necessaire.
// waitForCondition() sort des que la condition est vraie, avec un plafond
// genereux en filet de securite —
// jamais un echec silencieux : au-dela du timeout, l'assertion appelante
// echoue normalement sur l'etat alors observe.
function makeQueuedRunOnce(handlers) {
  let i = 0;
  const calls = [];
  const fn = async (provider, prompt, tools, continueSession, options) => {
    calls.push({ provider, prompt, tools, continueSession, options });
    if (i >= handlers.length) throw new Error(`runOnce appele plus de fois que prevu (appel n°${calls.length})`);
    return handlers[i++](provider, prompt, tools, continueSession, options);
  };
  fn.calls = calls;
  return fn;
}

// Comme makeQueuedRunOnce, mais route CHAQUE appel par provider — une
// identite stable et reellement observee par le mock depuis ce que runOnce
// recoit (son 1er argument, agent.provider), plutot que par ordre global
// d'appel. Necessaire des qu'un test fait courir deux taches independantes
// EN CONCURRENCE REELLE sans ordre garanti entre elles (meme defaut deja
// identifie et corrige dans test/teamServiceIntegration.test.js pour
// SEC-P0.7C : un index global etait incorrect pour ce cas precis et
// provoquait des echecs intermittents ~50% du temps sur un test par
// ailleurs correct). Ne cree aucune identite artificielle : le provider est
// deja ce que teamService.js transmet reellement a runOnce.
function makeProviderRoutedRunOnce(handlersByProvider) {
  const calls = [];
  const nextIndex = {};
  const fn = async (provider, prompt, tools, continueSession, options) => {
    calls.push({ provider, prompt, tools, continueSession, options });
    const list = handlersByProvider[provider];
    const idx = nextIndex[provider] || 0;
    if (!list || idx >= list.length) {
      throw new Error(`runOnce appele plus de fois que prevu pour le provider ${provider} (appel n°${idx + 1})`);
    }
    nextIndex[provider] = idx + 1;
    return list[idx](provider, prompt, tools, continueSession, options);
  };
  fn.calls = calls;
  return fn;
}

function makeTaskRoutedRunOnce({ initial, handlersByTitle }) {
  const calls = [];
  let initialDone = false;
  const nextIndex = {};
  const titles = Object.keys(handlersByTitle);
  const fn = async (provider, prompt, tools, continueSession, options) => {
    calls.push({ provider, prompt, tools, continueSession, options });
    if (!initialDone) {
      initialDone = true;
      return initial(provider, prompt, tools, continueSession, options);
    }
    const title = titles.find((candidate) => prompt.includes(`) : ${candidate}.`));
    if (!title) throw new Error(`runOnce : tache non identifiable (${titles.join(", ")})`);
    const index = nextIndex[title] || 0;
    const handlers = handlersByTitle[title] || [];
    if (index >= handlers.length) throw new Error(`runOnce appele trop de fois pour ${title}`);
    nextIndex[title] = index + 1;
    return handlers[index](provider, prompt, tools, continueSession, options);
  };
  fn.calls = calls;
  return fn;
}

function baseDeps(overrides = {}) {
  const projectDir = overrides.projectDir || tempGitProjectDir();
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
    worktreeService, // le VRAI, contre de vrais depots Git
    // Racine ISOLEE dans un dossier temporaire : jamais le vrai
    // ~/.agent-dashboard/worktrees de la machine qui execute les tests.
    worktreesRoot: tempWorktreesRoot(),
    ...overrides,
  };
}

test.beforeEach((t) => {
  decisions.clearAll();
  fileLocks.clearAll();
  t.worktreesRoot = tempWorktreesRoot();
});

function proposalOneMutativeTask({ provider = "codex", files = ["out.txt"], taskType = "create" } = {}) {
  return JSON.stringify({
    complexity: "simple",
    agents: [{ id: "a1", role: "backend", provider }],
    tasks: [{ id: "t1", title: "Ecrire out.txt", assignedAgentId: "a1", dependencies: [], files, taskType }],
  });
}

function proposalOneVerifyTask({ provider = "codex" } = {}) {
  return JSON.stringify({
    complexity: "simple",
    agents: [{ id: "a1", role: "qa", provider }],
    tasks: [{ id: "t1", title: "Verifier", assignedAgentId: "a1", dependencies: [], files: [], taskType: "verify" }],
  });
}

// --- 1-2 : creation avant execution, cwd exact -------------------------------

test("tache mutative : worktree cree AVANT runOnce, cwd recu = worktree (jamais projectDir)", async (t) => {
  const projectDir = tempGitProjectDir();
  const proposal = proposalOneMutativeTask({});
  const runOnce = makeQueuedRunOnce([
    async () => ({ code: 0, output: proposal }),
    async (provider, prompt, tools, continueSession, options) => {
      fs.writeFileSync(path.join(options.cwd, "out.txt"), "contenu reel", "utf8");
      return { code: 0, output: "ok" };
    },
  ]);
  const service = createTeamService(baseDeps({ projectDir, runOnce, worktreesRoot: t.worktreesRoot }));
  const p = await service.analyze({ goal: "objectif" });
  const { runId } = service.start({ proposalId: p.proposalId });
  await waitForCondition(() => runOnce.calls.length === 2, { description: "deux appels runOnce, analyse puis tache mutative" });

  assert.equal(runOnce.calls.length, 2);
  const taskCall = runOnce.calls[1];
  assert.ok(taskCall.options && taskCall.options.cwd, "runOnce doit recevoir options.cwd");
  assert.notEqual(path.resolve(taskCall.options.cwd), path.resolve(projectDir));
  assert.ok(fs.existsSync(taskCall.options.cwd), "le worktree doit deja exister au moment de l'appel runOnce");

  // P1.5C2 : le run ne conclut "done" qu'UNE FOIS l'integration Git
  // automatique de cette tache elle-meme conclue (voir teamService.
  // maybeFinishRun/hasPendingIntegration) — jamais juste parce que la tache
  // est "completed".
  await waitForCondition(() => service.getState().tasks[0].integrationStatus === "integrated", { description: "integration de la tache mutative" });
  const state = service.getState();
  assert.equal(state.run.status, "done");
  assert.equal(state.tasks[0].status, "completed");
  assert.equal(state.tasks[0].worktreeStatus, "ready");
  assert.equal(path.resolve(state.tasks[0].worktreePath), path.resolve(taskCall.options.cwd));
  assert.match(state.tasks[0].branchName, /^agent-dashboard\/[0-9a-f]{8}\/[0-9a-f]{8}$/);
  assert.ok(state.tasks[0].baseCommit);
});

// --- 2bis : P1.5D nettoyage des worktrees integres ---------------------------

test("P1.5D nettoyage : run 'done' -> worktree integre supprime, branche CONSERVEE", async (t) => {
  const projectDir = tempGitProjectDir();
  const proposal = proposalOneMutativeTask({});
  const runOnce = makeQueuedRunOnce([
    async () => ({ code: 0, output: proposal }),
    async (provider, prompt, tools, continueSession, options) => {
      fs.writeFileSync(path.join(options.cwd, "out.txt"), "contenu reel", "utf8");
      return { code: 0, output: "ok" };
    },
  ]);
  const service = createTeamService(baseDeps({ projectDir, runOnce, worktreesRoot: t.worktreesRoot, autoCleanupWorktrees: true }));
  const p = await service.analyze({ goal: "objectif" });
  service.start({ proposalId: p.proposalId });
  await waitForCondition(() => Boolean(service.getState().tasks[0].worktreeRemovedAt), { description: "worktree nettoye apres run done" });

  const task = service.getState().tasks[0];
  assert.equal(service.getState().run.status, "done");
  assert.equal(task.integrationStatus, "integrated");
  assert.equal(fs.existsSync(task.worktreePath), false, "le dossier du worktree est supprime");
  const branches = spawnSync("git", ["branch", "--list", task.branchName], { cwd: projectDir, encoding: "utf8" }).stdout;
  assert.match(branches, new RegExp(task.branchName.replace(/\//g, "\\/")), "la branche est conservee");
  assert.equal(fs.readFileSync(path.join(projectDir, "out.txt"), "utf8"), "contenu reel", "le travail est bien dans le depot principal");
});

test("P1.5D nettoyage : un worktree SALE n'est jamais supprime (git refuse sans --force), echec journalise", async (t) => {
  const projectDir = tempGitProjectDir();
  const proposal = proposalOneMutativeTask({});
  const runOnce = makeQueuedRunOnce([
    async () => ({ code: 0, output: proposal }),
    async (provider, prompt, tools, continueSession, options) => {
      fs.writeFileSync(path.join(options.cwd, "out.txt"), "contenu", "utf8");
      return { code: 0, output: "ok" };
    },
  ]);
  let removeAttempted = false;
  const dirtyingWorktreeService = {
    ...worktreeService,
    removeWorktree: async (args) => {
      fs.writeFileSync(path.join(args.worktreePath, "travail-non-commite.txt"), "x", "utf8");
      const res = await worktreeService.removeWorktree(args);
      removeAttempted = true;
      return res;
    },
  };
  const service = createTeamService(
    baseDeps({ projectDir, runOnce, worktreesRoot: t.worktreesRoot, autoCleanupWorktrees: true, worktreeService: dirtyingWorktreeService })
  );
  const p = await service.analyze({ goal: "objectif" });
  service.start({ proposalId: p.proposalId });
  await waitForCondition(() => removeAttempted, { description: "tentative de nettoyage" });

  const task = service.getState().tasks[0];
  assert.equal(task.worktreeRemovedAt, undefined);
  assert.ok(fs.existsSync(path.join(task.worktreePath, "travail-non-commite.txt")), "le travail non commite est intact");
});

test("P1.5D nettoyage : desactive par defaut (autoCleanupWorktrees absent) -> worktree conserve", async (t) => {
  const projectDir = tempGitProjectDir();
  const proposal = proposalOneMutativeTask({});
  const runOnce = makeQueuedRunOnce([
    async () => ({ code: 0, output: proposal }),
    async (provider, prompt, tools, continueSession, options) => {
      fs.writeFileSync(path.join(options.cwd, "out.txt"), "contenu", "utf8");
      return { code: 0, output: "ok" };
    },
  ]);
  const service = createTeamService(baseDeps({ projectDir, runOnce, worktreesRoot: t.worktreesRoot }));
  const p = await service.analyze({ goal: "objectif" });
  service.start({ proposalId: p.proposalId });
  await waitForCondition(() => service.getState().run.status === "done", { description: "run done" });
  await new Promise((r) => setTimeout(r, 200));
  const task = service.getState().tasks[0];
  assert.equal(task.worktreeRemovedAt, undefined);
  assert.ok(fs.existsSync(task.worktreePath));
});

test("P1.5D nettoyage MANUEL : cleanupRunWorktrees supprime le worktree integre d'un run done (auto desactive)", async (t) => {
  const projectDir = tempGitProjectDir();
  const proposal = proposalOneMutativeTask({});
  const runOnce = makeQueuedRunOnce([
    async () => ({ code: 0, output: proposal }),
    async (provider, prompt, tools, continueSession, options) => {
      fs.writeFileSync(path.join(options.cwd, "out.txt"), "contenu", "utf8");
      return { code: 0, output: "ok" };
    },
  ]);
  const service = createTeamService(baseDeps({ projectDir, runOnce, worktreesRoot: t.worktreesRoot }));
  const p = await service.analyze({ goal: "objectif" });
  const { runId } = service.start({ proposalId: p.proposalId });
  await waitForCondition(() => service.getState().run.status === "done", { description: "run done" });

  const result = await service.cleanupRunWorktrees(runId);
  assert.equal(result.removed.length, 1);
  const task = service.getState().tasks[0];
  assert.ok(task.worktreeRemovedAt);
  assert.equal(fs.existsSync(task.worktreePath), false);

  const again = await service.cleanupRunWorktrees(runId);
  assert.equal(again.removed.length, 0, "idempotent : rien a refaire");
  await assert.rejects(() => service.cleanupRunWorktrees("run-inexistant"), (err) => err.apiCode === "RUN_NOT_FOUND");
});

// Run "stopped" (non reprenable) : nettoyage manuel autorise meme sans
// integration ; un worktree SALE reste refuse par Git (rien n'est perdu).
async function startThenStopAll(t, { dirty = false } = {}) {
  const projectDir = tempGitProjectDir();
  const proposal = proposalOneMutativeTask({});
  const blocker = deferred();
  const runOnce = makeQueuedRunOnce([
    async () => ({ code: 0, output: proposal }),
    async (provider, prompt, tools, continueSession, options) => {
      if (dirty) fs.writeFileSync(path.join(options.cwd, "travail-en-cours.txt"), "non commite", "utf8");
      return blocker.promise;
    },
  ]);
  const service = createTeamService(baseDeps({ projectDir, runOnce, worktreesRoot: t.worktreesRoot }));
  const p = await service.analyze({ goal: "objectif" });
  const { runId } = service.start({ proposalId: p.proposalId });
  await waitForCondition(() => service.getState().tasks[0].status === "working", { description: "tache demarree" });
  if (dirty) await waitForCondition(() => fs.existsSync(path.join(service.getState().tasks[0].worktreePath, "travail-en-cours.txt")), { description: "fichier non commite ecrit" });
  await service.stopAll({ requestId: "stop-cleanup" }).catch(() => {});
  await waitForCondition(() => service.getState().run.status === "stopped", { description: "run stopped" });
  return { service, runId, worktreePath: service.getState().tasks[0].worktreePath };
}

test("nettoyage MANUEL d'un run 'stopped' : worktree propre supprime, branche conservee", async (t) => {
  const { service, runId, worktreePath } = await startThenStopAll(t);
  assert.ok(fs.existsSync(worktreePath));
  const result = await service.cleanupRunWorktrees(runId);
  assert.equal(result.removed.length, 1);
  assert.equal(fs.existsSync(worktreePath), false);
  assert.ok(service.getState().tasks[0].worktreeRemovedAt);
});

test("nettoyage MANUEL d'un run 'stopped' : worktree SALE conserve (Git refuse), travail intact", async (t) => {
  const { service, runId, worktreePath } = await startThenStopAll(t, { dirty: true });
  const result = await service.cleanupRunWorktrees(runId);
  assert.equal(result.removed.length, 0);
  assert.equal(result.skipped.length, 1);
  assert.ok(fs.existsSync(path.join(worktreePath, "travail-en-cours.txt")), "le travail non commite est intact");
  assert.equal(service.getState().tasks[0].worktreeRemovedAt, undefined);
});

test("nettoyage MANUEL refuse pour un run reprenable (failed / needs_human_review) : RUN_NOT_DONE", async (t) => {
  const projectDir = tempGitProjectDir();
  const proposal = proposalOneMutativeTask({});
  const runOnce = makeQueuedRunOnce([
    async () => ({ code: 0, output: proposal }),
    async () => ({ code: 1, output: "echec simule" }),
  ]);
  const service = createTeamService(baseDeps({ projectDir, runOnce, worktreesRoot: t.worktreesRoot }));
  const p = await service.analyze({ goal: "objectif" });
  const { runId } = service.start({ proposalId: p.proposalId });
  await waitForCondition(() => ["failed", "needs_human_review"].includes(service.getState().run.status), { description: "run reprenable" });
  const worktreePath = service.getState().tasks[0].worktreePath;
  await assert.rejects(() => service.cleanupRunWorktrees(runId), (err) => err.apiCode === "RUN_NOT_DONE");
  assert.ok(fs.existsSync(worktreePath), "le worktree d'un run reprenable n'est jamais touche");
});

test("GitHub brique 2 : recordGithubPublication persiste la PR d'un run done (URL validee), visible apres redemarrage", async (t) => {
  const projectDir = tempGitProjectDir();
  const proposal = proposalOneMutativeTask({});
  const runOnce = makeQueuedRunOnce([
    async () => ({ code: 0, output: proposal }),
    async (provider, prompt, tools, continueSession, options) => {
      fs.writeFileSync(path.join(options.cwd, "out.txt"), "contenu", "utf8");
      return { code: 0, output: "ok" };
    },
  ]);
  const stateFile = tempStateFile();
  const service = createTeamService(baseDeps({ projectDir, runOnce, stateFile, worktreesRoot: t.worktreesRoot }));
  const p = await service.analyze({ goal: "objectif" });
  const { runId } = service.start({ proposalId: p.proposalId });
  await waitForCondition(() => service.getState().run.status === "done", { description: "run done" });

  assert.throws(() => service.recordGithubPublication(runId, { url: "javascript:alert(1)" }), (err) => err.apiCode === "INVALID_PUBLICATION");
  const pub = service.recordGithubPublication(runId, { url: "https://github.com/acme/app/pull/7", branch: "agent-dashboard/run-abcdef12", head: "a".repeat(40) });
  assert.equal(pub.url, "https://github.com/acme/app/pull/7");

  const service2 = createTeamService(baseDeps({ projectDir, runOnce: makeQueuedRunOnce([]), stateFile, worktreesRoot: t.worktreesRoot }));
  service2.init();
  assert.equal(service2.getRunDetail(runId).run.githubPublication.url, "https://github.com/acme/app/pull/7");
});

// --- 3 : main worktree non modifie -------------------------------------------

test("main worktree jamais modifie par une tache executee dans son propre worktree", async () => {
  const projectDir = tempGitProjectDir();
  const proposal = proposalOneMutativeTask({});
  const runOnce = makeQueuedRunOnce([
    async () => ({ code: 0, output: proposal }),
    async (provider, prompt, tools, continueSession, options) => {
      fs.writeFileSync(path.join(options.cwd, "out.txt"), "contenu", "utf8");
      return { code: 0, output: "ok" };
    },
  ]);
  const service = createTeamService(baseDeps({ projectDir, runOnce }));
  const p = await service.analyze({ goal: "objectif" });
  service.start({ proposalId: p.proposalId });
  await waitForCondition(() => service.getState().tasks[0].status === "completed", { description: "tache mutative terminee" });

  assert.ok(!fs.existsSync(path.join(projectDir, "out.txt")), "le fichier ne doit exister QUE dans le worktree, jamais dans le depot principal");
  const status = git(["status", "--porcelain"], projectDir);
  assert.equal(status.stdout, "", "le depot principal doit rester propre");
});

// --- 4 : snapshot/detect operent sur le worktree, pas sur projectDir --------

test("detectUntouchedFiles verifie le WORKTREE : ecrire dans projectDir par erreur ne compte jamais comme un changement reel", async () => {
  const projectDir = tempGitProjectDir();
  const proposal = proposalOneMutativeTask({});
  // L'agent (bogue simule) ecrit dans projectDir au lieu du worktree fourni —
  // doit etre traite EXACTEMENT comme "aucun changement reel", jamais
  // accepte parce que le fichier existe quelque part sur le disque.
  const runOnce = makeQueuedRunOnce([
    async () => ({ code: 0, output: proposal }),
    async () => {
      fs.writeFileSync(path.join(projectDir, "out.txt"), "mauvais endroit", "utf8");
      return { code: 0, output: "pretend ok" };
    },
    async () => {
      fs.writeFileSync(path.join(projectDir, "out.txt"), "toujours mauvais endroit", "utf8");
      return { code: 0, output: "pretend ok encore" };
    },
  ]);
  const service = createTeamService(baseDeps({ projectDir, runOnce }));
  const p = await service.analyze({ goal: "objectif" });
  service.start({ proposalId: p.proposalId });
  await waitForCondition(() => service.getState().tasks[0].status === "failed", { description: "echec apres absence de changement reel" });

  const state = service.getState();
  assert.equal(state.tasks[0].status, "failed");
  assert.match(state.tasks[0].result.agentNotes, /Aucun changement reel/);
});

// --- 5 : tache non mutative sans dependance mutative -> pas de worktree -----

test("tache non mutative sans dependance mutative : aucun worktree cree, cwd = projectDir", async (t) => {
  const projectDir = tempGitProjectDir();
  const proposal = proposalOneVerifyTask({});
  const runOnce = makeQueuedRunOnce([
    async () => ({ code: 0, output: proposal }),
    async () => ({ code: 0, output: '{"taskResult":{"verdict":"passed","summary":"ok.","checks":[]}}' }),
  ]);
  const service = createTeamService(baseDeps({ projectDir, runOnce }));
  const p = await service.analyze({ goal: "objectif" });
  service.start({ proposalId: p.proposalId });
  await waitForCondition(() => service.getState().tasks[0].status === "completed", { description: "tache verify terminee" });

  const state = service.getState();
  assert.equal(state.tasks[0].status, "completed");
  assert.equal(state.tasks[0].worktreePath, null);
  assert.equal(state.tasks[0].worktreeStatus, "none");
  assert.equal(path.resolve(runOnce.calls[1].options.cwd), path.resolve(projectDir));

  const list = await worktreeService.listWorktrees(projectDir);
  assert.equal(list.entries.length, 1, "seul le worktree principal doit exister, aucun cree en plus");
});

// --- 6 : echec de creation -> aucun runOnce pour la tache -------------------

test("echec de creation du worktree : aucun runOnce lance pour la tache, jamais de fallback", async () => {
  const projectDir = tempGitProjectDir();
  const proposal = proposalOneMutativeTask({});
  const runOnce = makeQueuedRunOnce([async () => ({ code: 0, output: proposal })]); // AUCUN second handler : un appel de plus = exception
  const failingWorktreeService = {
    checkSupport: async () => ({ supported: true }),
    createWorktree: async () => ({ ok: false, code: "GIT_WORKTREE_ADD_FAILED", message: "simule" }),
    inspectWorktree: async () => ({ ok: true, registered: false }),
  };
  const service = createTeamService(baseDeps({ projectDir, runOnce, worktreeService: failingWorktreeService }));
  const p = await service.analyze({ goal: "objectif" });
  service.start({ proposalId: p.proposalId });
  await waitForCondition(() => service.getState().tasks[0].status === "blocked", { description: "tache bloquee apres echec de creation du worktree" });

  assert.equal(runOnce.calls.length, 1, "seul l'appel d'analyse a eu lieu, jamais d'appel pour la tache");
  const state = service.getState();
  assert.equal(state.tasks[0].status, "blocked");
  assert.equal(state.tasks[0].worktreeStatus, "error");
  assert.match(state.tasks[0].result.agentNotes, /Isolation Git impossible/);
});

// --- 7 : main dirty -> aucun runOnce, jamais execute dans projectDir --------

test("depot principal dirty : tache bloquee, aucun runOnce pour la tache, aucune execution dans projectDir", async () => {
  const projectDir = tempGitProjectDir();
  fs.writeFileSync(path.join(projectDir, ".gitkeep"), "modifie sans commit", "utf8"); // dirty deliberement
  const proposal = proposalOneMutativeTask({});
  const runOnce = makeQueuedRunOnce([async () => ({ code: 0, output: proposal })]);
  const service = createTeamService(baseDeps({ projectDir, runOnce }));
  const p = await service.analyze({ goal: "objectif" });
  service.start({ proposalId: p.proposalId });
  await waitForCondition(() => service.getState().tasks[0].status === "blocked", { description: "tache bloquee sur depot principal dirty" });

  assert.equal(runOnce.calls.length, 1);
  const state = service.getState();
  assert.equal(state.tasks[0].status, "blocked");
  assert.match(state.tasks[0].result.agentNotes, /WORKTREE_DIRTY/);
  assert.ok(!fs.existsSync(path.join(projectDir, "out.txt")));
});

// --- 8 : non-Git -> aucun fallback vers projectDir --------------------------

test("dossier non-Git : tache bloquee, aucun fallback silencieux vers projectDir", async () => {
  const projectDir = tempNonGitProjectDir();
  const proposal = proposalOneMutativeTask({});
  const runOnce = makeQueuedRunOnce([async () => ({ code: 0, output: proposal })]);
  const service = createTeamService(baseDeps({ projectDir, runOnce }));
  const p = await service.analyze({ goal: "objectif" });
  service.start({ proposalId: p.proposalId });
  await waitForCondition(() => service.getState().tasks[0].status === "blocked", { description: "tache bloquee sur dossier non-Git" });

  assert.equal(runOnce.calls.length, 1);
  const state = service.getState();
  assert.equal(state.tasks[0].status, "blocked");
  assert.match(state.tasks[0].result.agentNotes, /NOT_GIT_REPOSITORY/);
  assert.ok(!fs.existsSync(path.join(projectDir, "out.txt")));
});

// --- 9 : HEAD detache -> aucun runOnce --------------------------------------

test("HEAD detache dans le depot principal : tache bloquee, aucun runOnce pour la tache", async () => {
  const projectDir = tempGitProjectDir();
  const head = git(["rev-parse", "HEAD"], projectDir).stdout;
  git(["checkout", "-q", head], projectDir);
  const proposal = proposalOneMutativeTask({});
  const runOnce = makeQueuedRunOnce([async () => ({ code: 0, output: proposal })]);
  const service = createTeamService(baseDeps({ projectDir, runOnce }));
  const p = await service.analyze({ goal: "objectif" });
  service.start({ proposalId: p.proposalId });
  await waitForCondition(() => service.getState().tasks[0].status === "blocked", { description: "tache bloquee sur HEAD detache" });

  assert.equal(runOnce.calls.length, 1);
  const state = service.getState();
  assert.equal(state.tasks[0].status, "blocked");
  assert.match(state.tasks[0].result.agentNotes, /DETACHED_HEAD/);
});

// --- 10 : failover Claude -> Codex reutilise le MEME worktree ---------------

test("failover P1.4 (claude -> codex) : meme task.id, meme branchName, meme worktreePath, aucun second worktree", async () => {
  const projectDir = tempGitProjectDir();
  const proposal = proposalOneMutativeTask({ provider: "claude" });
  const runOnce = makeQueuedRunOnce([
    async () => ({ code: 0, output: proposal }),
    async () => ({ code: -1, output: "", error: "spawn ENOENT" }), // incident structurel sur claude
    async (provider, prompt, tools, continueSession, options) => {
      fs.writeFileSync(path.join(options.cwd, "out.txt"), "reussi apres bascule", "utf8");
      return { code: 0, output: "ok" };
    },
  ]);
  const service = createTeamService(baseDeps({ projectDir, runOnce }));
  const p = await service.analyze({ goal: "objectif" });
  service.start({ proposalId: p.proposalId });
  await waitForCondition(() => runOnce.calls.length === 3, { description: "analyse, tentative Claude et tentative Codex du failover" });

  assert.equal(runOnce.calls.length, 3);
  const firstAttemptCwd = path.resolve(runOnce.calls[1].options.cwd);
  const secondAttemptCwd = path.resolve(runOnce.calls[2].options.cwd);
  assert.equal(firstAttemptCwd, secondAttemptCwd, "le failover doit reutiliser EXACTEMENT le meme worktree");

  const state = service.getState();
  assert.equal(state.tasks[0].status, "completed");
  assert.equal(state.tasks[0].provider, "codex");
  assert.equal(state.tasks[0].initialProvider, "claude");
  assert.equal(state.tasks[0].failoverCount, 1);
  assert.equal(path.resolve(state.tasks[0].worktreePath), firstAttemptCwd);

  const list = await worktreeService.listWorktrees(projectDir);
  assert.equal(list.entries.length, 2, "worktree principal + UN SEUL worktree de tache, jamais deux");
});

// --- 11 : retry manuel reutilise le meme worktree ---------------------------

test("retryTask() : reprend la MEME tache dans le MEME worktree, jamais un second", async () => {
  const projectDir = tempGitProjectDir();
  const proposal = proposalOneMutativeTask({});
  const runOnce = makeQueuedRunOnce([
    async () => ({ code: 0, output: proposal }),
    async () => ({ code: 1, output: "echec reel" }), // premiere tentative : echec technique franc
    async (provider, prompt, tools, continueSession, options) => {
      fs.writeFileSync(path.join(options.cwd, "out.txt"), "reussi au retry", "utf8");
      return { code: 0, output: "ok" };
    },
  ]);
  const service = createTeamService(baseDeps({ projectDir, runOnce }));
  const p = await service.analyze({ goal: "objectif" });
  const { runId, agents } = service.start({ proposalId: p.proposalId });
  await waitForCondition(() => service.getState().tasks[0].status === "failed", { description: "premiere tentative de tache en echec" });

  let state = service.getState();
  assert.equal(state.tasks[0].status, "failed");
  const firstWorktreePath = state.tasks[0].worktreePath;
  assert.ok(firstWorktreePath);

  const taskId = state.tasks[0].id;
  service.retryTask({ taskId, requestId: "retry-1" });
  await waitForCondition(() => service.getState().tasks[0].status === "completed", { description: "tache terminee apres retry" });

  state = service.getState();
  assert.equal(state.tasks[0].status, "completed");
  assert.equal(state.tasks[0].worktreePath, firstWorktreePath, "le retry manuel doit reutiliser le worktree existant");

  const list = await worktreeService.listWorktrees(projectDir);
  assert.equal(list.entries.length, 2);
});

// --- 13 : metadata persistee -------------------------------------------------

test("metadata worktree (path/branch/baseCommit/status) reellement persistee sur disque", async () => {
  const projectDir = tempGitProjectDir();
  const proposal = proposalOneMutativeTask({});
  const runOnce = makeQueuedRunOnce([
    async () => ({ code: 0, output: proposal }),
    async (provider, prompt, tools, continueSession, options) => {
      fs.writeFileSync(path.join(options.cwd, "out.txt"), "x", "utf8");
      return { code: 0, output: "ok" };
    },
  ]);
  const stateFile = tempStateFile();
  const service = createTeamService(baseDeps({ projectDir, runOnce, stateFile }));
  const p = await service.analyze({ goal: "objectif" });
  service.start({ proposalId: p.proposalId });
  await waitForCondition(() => {
    try {
      return JSON.parse(fs.readFileSync(stateFile, "utf8")).tasks?.[0]?.worktreeStatus === "ready";
    } catch {
      return false;
    }
  }, { description: "metadata persistee avec worktree ready" });

  const onDisk = JSON.parse(fs.readFileSync(stateFile, "utf8"));
  const persistedTask = onDisk.tasks[0];
  assert.equal(persistedTask.worktreeStatus, "ready");
  assert.ok(persistedTask.worktreePath);
  assert.ok(persistedTask.branchName);
  assert.ok(persistedTask.baseCommit);
});

// --- 14 : restart conserve la metadata, ne supprime rien --------------------

test("redemarrage : une tache 'working' avec worktree est reconciliee (failed+interrupted), le worktree et sa metadata survivent", async () => {
  const projectDir = tempGitProjectDir();
  const proposal = proposalOneMutativeTask({});
  const blocker = deferred();
  const runOnce = makeQueuedRunOnce([
    async () => ({ code: 0, output: proposal }),
    async () => blocker.promise, // reste "working" indefiniment : simule un crash pendant l'execution
  ]);
  const stateFile = tempStateFile();
  const service = createTeamService(baseDeps({ projectDir, runOnce, stateFile }));
  const p = await service.analyze({ goal: "objectif" });
  service.start({ proposalId: p.proposalId });
  await waitForCondition(() => service.getState().tasks[0].status === "working", { description: "tache demarree dans le worktree avant redemarrage" });

  let state = service.getState();
  assert.equal(state.tasks[0].status, "working");
  const worktreePath = state.tasks[0].worktreePath;
  assert.ok(fs.existsSync(worktreePath), "le worktree existe reellement avant le 'redemarrage'");

  // "Redemarrage" : nouvelle instance de service sur le MEME stateFile,
  // jamais de reprise automatique de l'appel CLI (voir teamService.init()).
  const service2 = createTeamService(baseDeps({ projectDir, runOnce: makeQueuedRunOnce([]), stateFile }));
  service2.init();

  const state2 = service2.getState();
  assert.equal(state2.tasks[0].status, "failed");
  assert.equal(state2.tasks[0].result.recoveryRequired, true);
  assert.equal(state2.tasks[0].worktreeStatus, "interrupted");
  assert.equal(state2.tasks[0].worktreePath, worktreePath, "le chemin du worktree n'est jamais efface");
  assert.equal(state2.tasks[0].branchName, state.tasks[0].branchName);
  assert.ok(fs.existsSync(worktreePath), "le worktree n'est JAMAIS supprime automatiquement au redemarrage");
});

// --- 14bis : P1.5D sous-etape 4 -- agent fantome apres redemarrage ----------
// reconcileAfterRestart (taskManager.js) est pur : il ne recoit jamais les
// agents et force la TACHE en "failed" sans jamais pouvoir toucher l'agent
// qui l'executait. Scenario : deux taches codex independantes, un seul slot
// codex. Celle que le dispatcher lance EN PREMIER (X, ordre non garanti --
// voir cb16f07) reste "working" puis "crash" ; l'autre (Y) reste "ready",
// jamais dispatchee. Apres redemarrage, Y garde le run "executing" : la
// correction de l'agent de X ne doit donc JAMAIS dependre d'une escalade.

function proposalTwoIndependentCodexTasks() {
  return JSON.stringify({
    complexity: "complex",
    reason: "Deux taches codex independantes pour le scenario P1.5D-4.",
    agents: [
      { id: "a1", role: "backend", provider: "codex" },
      { id: "a2", role: "backend", provider: "codex" },
    ],
    tasks: [
      { id: "tA", title: "A", assignedAgentId: "a1", dependencies: [], files: ["a.txt"], taskType: "create" },
      { id: "tC", title: "C", assignedAgentId: "a2", dependencies: [], files: ["c.txt"], taskType: "create" },
    ],
  });
}

// Lance le run, attend qu'UNE des deux taches soit "working" (jamais une
// hypothese sur laquelle), et renvoie { X, Y } par titre.
async function startAndCrashFirstDispatched({ projectDir, stateFile, worktreesRoot }) {
  const proposal = proposalTwoIndependentCodexTasks();
  const hang = deferred();
  let initialDone = false;
  const runOnce = async () => {
    if (!initialDone) {
      initialDone = true;
      return { code: 0, output: proposal };
    }
    return hang.promise; // ne se termine jamais : simule le crash
  };
  const service = createTeamService(baseDeps({ projectDir, runOnce, stateFile, worktreesRoot }));
  const p = await service.analyze({ goal: "objectif" });
  service.start({ proposalId: p.proposalId });
  const byTitle = (title) => service.getState().tasks.find((t) => t.title === title);
  await waitForCondition(() => ["A", "C"].some((title) => byTitle(title)?.status === "working"), { description: "une tache codex demarree avant redemarrage" });
  const X = byTitle("A").status === "working" ? "A" : "C";
  const Y = X === "A" ? "C" : "A";
  assert.equal(byTitle(Y).status, "ready", "l'autre tache est promue 'ready' mais jamais dispatchee (un seul slot codex)");
  const agentX = service.getState().agents.find((a) => a.id === byTitle(X).assignedAgentId);
  assert.equal(agentX.status, "working");
  assert.equal(agentX.currentTaskId, byTitle(X).id);
  return { X, Y };
}

test("P1.5D sous-etape 4 (test 1 -- reproduction) : agent fantome nettoye par la reconciliation ELLE-MEME, sans attendre une escalade", async () => {
  const projectDir = tempGitProjectDir();
  const stateFile = tempStateFile();
  const worktreesRoot = tempWorktreesRoot();
  const { X, Y } = await startAndCrashFirstDispatched({ projectDir, stateFile, worktreesRoot });

  // "Redemarrage" : nouvelle instance sur le MEME stateFile.
  const service2 = createTeamService(baseDeps({ projectDir, runOnce: makeQueuedRunOnce([]), stateFile, worktreesRoot }));
  service2.init();
  const byTitle2 = (title) => service2.getState().tasks.find((t) => t.title === title);
  const agentForTitle2 = (title) => service2.getState().agents.find((a) => a.id === byTitle2(title).assignedAgentId);

  assert.equal(byTitle2(X).status, "failed");
  assert.equal(byTitle2(Y).status, "ready");
  assert.equal(service2.getState().run.status, "executing", "Y encore 'ready' : le run ne conclut ni n'escalade");

  const agentX = agentForTitle2(X);
  assert.equal(agentX.status, "error", "nettoye par la reconciliation elle-meme, pas par une escalade qui n'a pas lieu ici");
  assert.equal(agentX.currentTaskId, null);
  // Agent NON concerne : jamais touche par le correctif.
  assert.equal(agentForTitle2(Y).status, "idle");
  assert.equal(agentForTitle2(Y).currentTaskId, null);
});

test("P1.5D sous-etape 4 (test 2 -- retry) : apres la reconciliation, retryTask(X) reutilise l'agent normalement, aucune regression du cycle normal", async () => {
  const projectDir = tempGitProjectDir();
  const stateFile = tempStateFile();
  const worktreesRoot = tempWorktreesRoot();
  const { X } = await startAndCrashFirstDispatched({ projectDir, stateFile, worktreesRoot });

  // runOnce route PAR TITRE : retryTask peut aussi laisser le dispatcher
  // lancer Y, dans un ordre non garanti -- chaque tache ecrit son fichier.
  const retryRunOnce = async (provider, prompt, tools, continueSession, options) => {
    const title = ["A", "C"].find((candidate) => prompt.includes(`) : ${candidate}.`));
    if (!title) throw new Error("runOnce : tache non identifiable");
    fs.writeFileSync(path.join(options.cwd, title === "A" ? "a.txt" : "c.txt"), `contenu ${title}`, "utf8");
    return { code: 0, output: "ok" };
  };
  const service2 = createTeamService(baseDeps({ projectDir, runOnce: retryRunOnce, stateFile, worktreesRoot }));
  service2.init();
  const byTitle2 = (title) => service2.getState().tasks.find((t) => t.title === title);
  const agentForTitle2 = (title) => service2.getState().agents.find((a) => a.id === byTitle2(title).assignedAgentId);
  assert.equal(byTitle2(X).status, "failed");
  assert.equal(agentForTitle2(X).status, "error");
  assert.equal(agentForTitle2(X).currentTaskId, null);

  const retried = service2.retryTask({ taskId: byTitle2(X).id });
  assert.equal(retried.retried, true);
  await waitForCondition(() => byTitle2(X)?.status === "completed", { description: "X completee apres retry" });

  const finalAgentX = agentForTitle2(X);
  assert.equal(finalAgentX.status, "idle", "le cycle normal fonctionne sans regression apres ce correctif");
  assert.equal(finalAgentX.currentTaskId, null);
  assert.ok(fs.existsSync(path.join(byTitle2(X).worktreePath, X === "A" ? "a.txt" : "c.txt")));
});

// --- 15 : STOP ALL conserve le worktree -------------------------------------

test("STOP ALL : tache marquee failed+interrupted, worktree CONSERVE (jamais supprime)", async () => {
  const projectDir = tempGitProjectDir();
  const proposal = proposalOneMutativeTask({});
  const blocker = deferred();
  const runOnce = makeQueuedRunOnce([
    async () => ({ code: 0, output: proposal }),
    async () => blocker.promise,
  ]);
  const service = createTeamService(baseDeps({ projectDir, runOnce }));
  const p = await service.analyze({ goal: "objectif" });
  service.start({ proposalId: p.proposalId });
  await waitForCondition(() => service.getState().tasks[0].status === "working", { description: "tache demarree avant STOP ALL" });

  let state = service.getState();
  const worktreePath = state.tasks[0].worktreePath;
  assert.equal(state.tasks[0].status, "working");
  assert.ok(fs.existsSync(worktreePath));

  service.stopAll({ requestId: "stop-1" }).catch(() => {});

  state = service.getState();
  assert.equal(state.tasks[0].status, "failed");
  assert.ok(state.tasks[0].result.interrupted);
  assert.equal(state.tasks[0].worktreeStatus, "interrupted");
  assert.equal(state.tasks[0].worktreePath, worktreePath);
  assert.ok(fs.existsSync(worktreePath), "STOP ALL ne doit jamais supprimer le worktree");

  const list = await worktreeService.listWorktrees(projectDir);
  assert.ok(
    list.entries.some((e) => path.resolve(e.path) === path.resolve(worktreePath)),
    "Git doit toujours reconnaitre ce worktree apres STOP ALL"
  );
});

// --- 16 : dependance mutative non integree bloque la tache suivante,      --
//         PUIS l'integration automatique (P1.5C2) la debloque reellement --

test("B depend d'une tache mutative isolee A : B reste bloquee tant que A n'est pas integree, jamais executee sur un HEAD qui ne contient pas encore son resultat", async () => {
  const projectDir = tempGitProjectDir();
  const proposal = JSON.stringify({
    complexity: "complex",
    agents: [{ id: "a1", role: "backend", provider: "codex" }],
    tasks: [
      { id: "tA", title: "Tache A", assignedAgentId: "a1", dependencies: [], files: ["a.txt"], taskType: "create" },
      { id: "tB", title: "Tache B", assignedAgentId: "a1", dependencies: ["tA"], files: ["b.txt"], taskType: "modify" },
    ],
  });
  const runOnce = makeQueuedRunOnce([
    async () => ({ code: 0, output: proposal }),
    async (provider, prompt, tools, continueSession, options) => {
      fs.writeFileSync(path.join(options.cwd, "a.txt"), "resultat de A", "utf8");
      return { code: 0, output: "ok" };
    },
    async (provider, prompt, tools, continueSession, options) => {
      // Preuve que B voit REELLEMENT le resultat de A : son worktree n'a
      // ete cree qu'APRES l'integration de A dans le depot principal.
      const seesA = fs.existsSync(path.join(options.cwd, "a.txt")) && fs.readFileSync(path.join(options.cwd, "a.txt"), "utf8");
      fs.writeFileSync(path.join(options.cwd, "b.txt"), `resultat de B (voit A: ${seesA})`, "utf8");
      return { code: 0, output: "ok" };
    },
  ]);
  const service = createTeamService(baseDeps({ projectDir, runOnce }));
  const p = await service.analyze({ goal: "objectif avec dependance" });
  service.start({ proposalId: p.proposalId });

  // Observation intermediaire : le blocage de B (decision purement JS,
  // synchrone des que A termine — voir prepareAndDispatchTask) survient
  // TOUJOURS bien avant la fin de l'integration reelle de A (plusieurs
  // vrais sous-processus Git) — attendre cette transition precise plutot
  // qu'un budget de temps fixe evite toute course avec la vitesse reelle
  // de la machine qui execute le test.
  await waitForCondition(() => {
    const t = service.getState().tasks.find((x) => x.title === "Tache B");
    return t.status !== "pending" && t.status !== "ready";
  }, { description: "blocage de B en attente de l integration de A" });
  let state = service.getState();
  let taskA = state.tasks.find((t) => t.title === "Tache A");
  let taskB = state.tasks.find((t) => t.title === "Tache B");
  assert.equal(taskA.status, "completed");
  assert.equal(taskB.status, "blocked");
  assert.equal(taskB.worktreePath, null, "B n'a pas encore obtenu de worktree tant que A n'est pas integree");
  const blockedEvent = decisions.getEvents(state.run.id).find((e) => e.type === "task_blocked" && e.payload.taskId === taskB.id);
  assert.equal(blockedEvent.payload.reason, "dependency_awaiting_integration");

  // Laisse l'integration automatique de A (commit worktree + cherry-pick
  // reel vers le depot principal) et le redemarrage de B aller a leur terme
  // — y compris la propre integration de B (voir hasPendingIntegration :
  // le run ne conclut "done" qu'une fois les DEUX taches reellement
  // integrees, jamais juste "completed").
  await waitForCondition(() => service.getState().tasks.find((t) => t.title === "Tache B").integrationStatus === "integrated", { description: "integration de Tache B" });

  assert.equal(runOnce.calls.length, 3, "B finit par etre reellement executee, une fois A integree");
  state = service.getState();
  taskA = state.tasks.find((t) => t.title === "Tache A");
  taskB = state.tasks.find((t) => t.title === "Tache B");
  assert.equal(taskA.status, "completed");
  assert.equal(taskA.integrationStatus, "integrated");
  assert.ok(taskA.integratedCommit);
  assert.equal(taskB.status, "completed");
  assert.ok(taskB.worktreePath, "B a bien fini par obtenir son propre worktree");
  // B.baseCommit = le NOUVEAU HEAD du depot principal (apres integration de
  // A), jamais l'ancien commit initial — preuve que B est reellement partie
  // d'un etat qui contient le resultat de A.
  assert.equal(taskB.baseCommit, taskA.integratedCommit);
  assert.equal(state.run.status, "done");

  const retryEvent = decisions.getEvents(state.run.id).find((e) => e.type === "task_retry" && e.payload.taskId === taskB.id);
  assert.equal(retryEvent.payload.reason, "dependency_integrated");
});

// --- 17 : QA verifie le bon arbre, jamais silencieusement le mauvais -------

test("QA avec UNE dependance mutative : verifie le worktree de CETTE tache, puis (P1.5C2) l'integration n'a lieu qu'APRES le verdict QA passed", async () => {
  const projectDir = tempGitProjectDir();
  const proposal = JSON.stringify({
    complexity: "complex",
    agents: [
      { id: "a1", role: "backend", provider: "codex" },
      { id: "a2", role: "qa", provider: "codex" },
    ],
    tasks: [
      { id: "t1", title: "Implementer", assignedAgentId: "a1", dependencies: [], files: ["feature.txt"], taskType: "create" },
      { id: "t2", title: "Verifier", assignedAgentId: "a2", dependencies: ["t1"], files: [], taskType: "verify" },
    ],
  });
  let devWorktree = null;
  let qaCwd = null;
  const runOnce = makeQueuedRunOnce([
    async () => ({ code: 0, output: proposal }),
    async (provider, prompt, tools, continueSession, options) => {
      devWorktree = options.cwd;
      fs.writeFileSync(path.join(options.cwd, "feature.txt"), "implemente", "utf8");
      return { code: 0, output: "ok" };
    },
    async (provider, prompt, tools, continueSession, options) => {
      qaCwd = options.cwd;
      // Preuve que la QA voit REELLEMENT le fichier isole de la tache dependante.
      const seesFeature = fs.existsSync(path.join(options.cwd, "feature.txt"));
      return { code: 0, output: JSON.stringify({ taskResult: { verdict: seesFeature ? "passed" : "failed", summary: "ok", checks: [] } }) };
    },
  ]);
  const service = createTeamService(baseDeps({ projectDir, runOnce }));
  const p = await service.analyze({ goal: "objectif avec QA" });
  service.start({ proposalId: p.proposalId });
  // Attend une transition PRECISE (jamais un budget de temps fixe, qui
  // course contre la vitesse reelle de la machine qui execute le test) :
  // la QA doit d'abord conclure avant que quoi que ce soit d'autre ne
  // s'observe de facon fiable ici.
  await waitForCondition(() => service.getState().tasks.find((t) => t.title === "Verifier").status === "completed", { description: "QA Verifier terminee" });

  assert.ok(devWorktree);
  assert.equal(path.resolve(qaCwd), path.resolve(devWorktree), "la QA doit s'executer dans le MEME worktree que la tache qu'elle verifie");
  let state = service.getState();
  const qaTask = state.tasks.find((t) => t.title === "Verifier");
  assert.equal(qaTask.status, "completed"); // a bien vu feature.txt (verdict passed)

  // Laisse l'integration reelle (commit worktree + cherry-pick) aller a son
  // terme — canIntegrateTask garantit deja, structurellement (voir
  // test/teamServiceIntegration.test.js : "QA pas encore terminee"), que
  // cette integration n'a jamais pu commencer avant que la QA ne conclue
  // "passed" : inutile de re-prouver ici un ordre qui depend de la vitesse
  // relative de deux operations Git reelles.
  await waitForCondition(() => service.getState().tasks.find((t) => t.title === "Implementer").integrationStatus === "integrated", { description: "integration de Implementer" });
  state = service.getState();
  const devTaskAfter = state.tasks.find((t) => t.title === "Implementer");
  assert.equal(devTaskAfter.integrationStatus, "integrated");
  assert.ok(devTaskAfter.integratedCommit);
  assert.ok(
    fs.existsSync(path.join(projectDir, "feature.txt")),
    "une fois la QA passed et l'integration conclue, le depot principal contient reellement le resultat"
  );
  assert.equal(fs.readFileSync(path.join(projectDir, "feature.txt"), "utf8"), "implemente");
});

test("QA globale avec DEUX dependances mutatives isolees DISTINCTES : attend leurs integrations puis verifie le depot principal", async () => {
  const projectDir = tempGitProjectDir();
  const proposal = JSON.stringify({
    complexity: "complex",
    agents: [
      { id: "a1", role: "backend", provider: "codex" },
      { id: "a2", role: "frontend", provider: "claude" },
      { id: "a3", role: "qa", provider: "codex" },
    ],
    tasks: [
      { id: "t1", title: "Backend", assignedAgentId: "a1", dependencies: [], files: ["backend.txt"], taskType: "create" },
      { id: "t2", title: "Frontend", assignedAgentId: "a2", dependencies: [], files: ["frontend.txt"], taskType: "create" },
      { id: "t3", title: "Verifier", assignedAgentId: "a3", dependencies: ["t1", "t2"], files: [], taskType: "verify" },
    ],
  });
  // Backend (codex, t1) et Frontend (claude, t2) n'ont AUCUNE dependance
  // entre eux : ils demarrent et appellent runOnce EN CONCURRENCE REELLE,
  // sans ordre garanti. makeQueuedRunOnce (un seul index global, consomme
  // dans l'ORDRE D'ARRIVEE REEL des appels plutot que dans l'ordre du plan)
  // est donc incorrect ici — meme defaut que celui deja identifie et
  // corrige par makeProviderRoutedRunOnce dans
  // test/teamServiceIntegration.test.js (SEC-P0.7C). Router par provider
  // (Backend=codex, Frontend=claude) retrouve un ordre deterministe sans
  // dependre du timing reel des deux worktrees.
  let qaCwd = null;
  const runOnce = makeProviderRoutedRunOnce({
    claude: [
      async () => ({ code: 0, output: proposal }),
      async (provider, prompt, tools, continueSession, options) => {
        fs.writeFileSync(path.join(options.cwd, "frontend.txt"), "x", "utf8");
        return { code: 0, output: "ok" };
      },
    ],
    codex: [
      async (provider, prompt, tools, continueSession, options) => {
        fs.writeFileSync(path.join(options.cwd, "backend.txt"), "x", "utf8");
        return { code: 0, output: "ok" };
      },
      async (provider, prompt, tools, continueSession, options) => {
        qaCwd = options.cwd;
        const seesCombinedResult = fs.existsSync(path.join(options.cwd, "backend.txt")) && fs.existsSync(path.join(options.cwd, "frontend.txt"));
        return {
          code: 0,
          output: JSON.stringify({ taskResult: { verdict: seesCombinedResult ? "passed" : "failed", summary: "verification globale", checks: [] } }),
        };
      },
    ],
  });
  const service = createTeamService(baseDeps({ projectDir, runOnce }));
  const p = await service.analyze({ goal: "objectif avec 2 deps mutatives" });
  service.start({ proposalId: p.proposalId });
  await waitForCondition(() => service.getState().run.status === "done", { description: "integrations et QA globale terminees" });

  assert.equal(runOnce.calls.length, 4, "analyse + backend + frontend + QA globale");
  const state = service.getState();
  const qaTask = state.tasks.find((t) => t.title === "Verifier");
  assert.equal(qaTask.status, "completed");
  assert.equal(path.resolve(qaCwd), path.resolve(projectDir), "la QA globale doit verifier l'etat combine dans le depot principal");
  assert.equal(fs.readFileSync(path.join(projectDir, "backend.txt"), "utf8"), "x");
  assert.equal(fs.readFileSync(path.join(projectDir, "frontend.txt"), "utf8"), "x");
});

test("regression objectif sum : trois worktrees mutatifs puis npm test global se terminent sans blocage circulaire", async () => {
  const projectDir = tempGitProjectDir();
  const proposal = JSON.stringify({
    complexity: "simple",
    agents: [{ id: "a1", role: "backend", provider: "claude" }],
    tasks: [
      { id: "t1", title: "Creer src/sum.js", assignedAgentId: "a1", dependencies: [], files: ["src/sum.js"], taskType: "create" },
      { id: "t2", title: "Creer package.json", assignedAgentId: "a1", dependencies: [], files: ["package.json"], taskType: "create" },
      { id: "t3", title: "Creer test/sum.test.js", assignedAgentId: "a1", dependencies: ["t1"], files: ["test/sum.test.js"], taskType: "create" },
      { id: "t4", title: "Executer npm test", assignedAgentId: "a1", dependencies: ["t1", "t2", "t3"], files: [], taskType: "verify" },
    ],
  });
  let qaCwd = null;
  const runOnce = makeTaskRoutedRunOnce({
    initial: async () => ({ code: 0, output: proposal }),
    handlersByTitle: {
      "Creer src/sum.js": [async (provider, prompt, tools, continueSession, options) => {
        fs.mkdirSync(path.join(options.cwd, "src"), { recursive: true });
        fs.writeFileSync(path.join(options.cwd, "src", "sum.js"), "function sum(a, b) { return a + b; }\nmodule.exports = { sum };\n", "utf8");
        return { code: 0, output: "ok" };
      }],
      "Creer package.json": [async (provider, prompt, tools, continueSession, options) => {
        fs.writeFileSync(path.join(options.cwd, "package.json"), JSON.stringify({ scripts: { test: "node --test test/" } }, null, 2), "utf8");
        return { code: 0, output: "ok" };
      }],
      "Creer test/sum.test.js": [async (provider, prompt, tools, continueSession, options) => {
        fs.mkdirSync(path.join(options.cwd, "test"), { recursive: true });
        fs.writeFileSync(
          path.join(options.cwd, "test", "sum.test.js"),
          "const test = require('node:test');\nconst assert = require('node:assert/strict');\nconst { sum } = require('../src/sum');\ntest('sum', () => assert.equal(sum(2, 3), 5));\n",
          "utf8"
        );
        return { code: 0, output: "ok" };
      }],
      "Executer npm test": [async (provider, prompt, tools, continueSession, options) => {
        qaCwd = options.cwd;
        const result = spawnSync(process.execPath, ["--test", "test/"], { cwd: options.cwd, encoding: "utf8" });
        return {
          code: 0,
          output: JSON.stringify({
            taskResult: { verdict: result.status === 0 ? "passed" : "failed", summary: result.stdout || result.stderr, checks: [] },
          }),
        };
      }],
    },
  });
  const service = createTeamService(baseDeps({ projectDir, runOnce }));
  const p = await service.analyze({ goal: "objectif sum" });
  service.start({ proposalId: p.proposalId });
  try {
    await waitForCondition(
      () => !["planning", "executing"].includes(service.getState().run.status),
      { description: "objectif sum arrive dans un etat terminal" }
    );
  } catch (err) {
    const snapshot = service.getState();
    throw new Error(`${err.message}\n${JSON.stringify(snapshot.tasks.map((task) => ({ title: task.title, status: task.status, integrationStatus: task.integrationStatus, result: task.result })), null, 2)}`);
  }

  const state = service.getState();
  assert.equal(state.run.status, "done", JSON.stringify(state.tasks.map((task) => ({ title: task.title, status: task.status, result: task.result }))));
  assert.deepEqual(state.tasks.map((task) => task.status), ["completed", "completed", "completed", "completed"]);
  assert.equal(path.resolve(qaCwd), path.resolve(projectDir), "npm test global doit s'executer sur le depot principal combine");
  assert.ok(fs.existsSync(path.join(projectDir, "src", "sum.js")));
  assert.ok(fs.existsSync(path.join(projectDir, "test", "sum.test.js")));
  assert.ok(fs.existsSync(path.join(projectDir, "package.json")));
});
