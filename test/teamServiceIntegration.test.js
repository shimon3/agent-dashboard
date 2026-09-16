// P1.5C2 — integration Git controlee (worktree -> main), connectee au mode
// Equipe. Meme discipline que test/teamServiceWorktree.test.js (P1.5B) :
// VRAIS depots Git temporaires, VRAI orchestrator/worktreeService.js, aucun
// appel Claude/Codex reel (runOnce reste toujours mocke). Ce fichier ne
// re-teste PAS l'isolation worktree elle-meme (deja couverte par
// test/teamServiceWorktree.test.js), seulement ce que P1.5C2 ajoute :
// canIntegrateTask, attemptIntegrations, le verrou par projet, le
// deblocage des dependances, la remediation qui reutilise le worktree
// source, et la persistance/reprise de la machine d'integration.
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
  return initGitRepo(tempDir("wt-integ-git-"));
}

// Depot avec un fichier deja suivi/commite (necessaire pour un taskType
// "modify" et pour provoquer un VRAI conflit de cherry-pick).
function tempGitProjectDirWithFile(filename, content) {
  const dir = tempGitProjectDir();
  fs.writeFileSync(path.join(dir, filename), content, "utf8");
  git(["add", "."], dir);
  git(["commit", "-q", "-m", "seed"], dir);
  return dir;
}

function tempStateFile() {
  return path.join(os.tmpdir(), `wt-integ-state-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.json`);
}
function tempWorktreesRoot() {
  return tempDir("wt-integ-root-");
}

const tick = () => new Promise((r) => setTimeout(r, 20));
// Sort des que le predicat est vrai, plafonne a timeoutMs en filet de
// securite (jamais un echec SILENCIEUX : au-dela, l'assertion appelante
// echoue normalement sur l'etat observe) — une integration reelle enchaine
// plusieurs vrais sous-processus Git, un budget fixe serait systematiquement
// plus lent que necessaire.
async function waitUntil(predicate, { timeoutMs = 30000 } = {}) {
  const start = Date.now();
  for (;;) {
    if (predicate()) return true;
    if (Date.now() - start >= timeoutMs) return predicate();
    await tick();
  }
}

function deferred() {
  let resolve;
  const promise = new Promise((res) => (resolve = res));
  return { promise, resolve };
}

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
    worktreeService,
    worktreesRoot: tempWorktreesRoot(),
    ...overrides,
  };
}

test.beforeEach(() => {
  decisions.clearAll();
  fileLocks.clearAll();
});

function findTaskByTitle(state, title) {
  return state.tasks.find((t) => t.title === title);
}

// --- 1 : integration simple --------------------------------------------------

test("tache mutative isolee sans QA : integree automatiquement, le depot principal contient reellement le changement, integrationStatus persiste", async () => {
  const projectDir = tempGitProjectDir();
  const proposal = JSON.stringify({
    complexity: "simple",
    agents: [{ id: "a1", role: "backend", provider: "codex" }],
    tasks: [{ id: "t1", title: "Ecrire", assignedAgentId: "a1", dependencies: [], files: ["out.txt"], taskType: "create" }],
  });
  const runOnce = makeQueuedRunOnce([
    async () => ({ code: 0, output: proposal }),
    async (provider, prompt, tools, continueSession, options) => {
      fs.writeFileSync(path.join(options.cwd, "out.txt"), "contenu reel", "utf8");
      return { code: 0, output: "ok" };
    },
  ]);
  const stateFile = tempStateFile();
  const service = createTeamService(baseDeps({ projectDir, runOnce, stateFile }));
  const p = await service.analyze({ goal: "objectif" });
  service.start({ proposalId: p.proposalId });
  await waitUntil(() => findTaskByTitle(service.getState(), "Ecrire").integrationStatus === "integrated");

  const state = service.getState();
  const task = findTaskByTitle(state, "Ecrire");
  assert.equal(task.status, "completed");
  assert.equal(task.integrationStatus, "integrated");
  assert.ok(task.integratedCommit);
  assert.ok(task.integrationStartedAt);
  assert.ok(task.integratedAt);
  assert.equal(task.integrationError, null);
  assert.equal(fs.readFileSync(path.join(projectDir, "out.txt"), "utf8"), "contenu reel");
  assert.equal(state.run.status, "done");

  const onDisk = JSON.parse(fs.readFileSync(stateFile, "utf8"));
  const persisted = onDisk.tasks.find((t) => t.title === "Ecrire");
  assert.equal(persisted.integrationStatus, "integrated");
  assert.equal(persisted.integratedCommit, task.integratedCommit);

  const events = decisions.getEvents(state.run.id);
  assert.ok(events.find((e) => e.type === "integration_started" && e.payload.taskId === task.id));
  assert.ok(events.find((e) => e.type === "integration_completed" && e.payload.taskId === task.id));
});

// --- 2 : QA pending/working/failed/completed -> gating -----------------------

test("QA pas encore terminee (working) : la tache mutative reste completed mais N'EST PAS integree", async () => {
  const projectDir = tempGitProjectDir();
  const proposal = JSON.stringify({
    complexity: "complex",
    agents: [
      { id: "a1", role: "backend", provider: "codex" },
      { id: "a2", role: "qa", provider: "claude" },
    ],
    tasks: [
      { id: "t1", title: "Dev", assignedAgentId: "a1", dependencies: [], files: ["feature.txt"], taskType: "create" },
      { id: "t2", title: "QA", assignedAgentId: "a2", dependencies: ["t1"], files: [], taskType: "verify" },
    ],
  });
  const qaBlocker = deferred();
  const runOnce = makeQueuedRunOnce([
    async () => ({ code: 0, output: proposal }),
    async (provider, prompt, tools, continueSession, options) => {
      fs.writeFileSync(path.join(options.cwd, "feature.txt"), "implemente", "utf8");
      return { code: 0, output: "ok" };
    },
    async () => qaBlocker.promise, // QA reste "working" indefiniment
  ]);
  const service = createTeamService(baseDeps({ projectDir, runOnce }));
  const p = await service.analyze({ goal: "objectif" });
  service.start({ proposalId: p.proposalId });

  await waitUntil(() => findTaskByTitle(service.getState(), "QA").status === "working");
  // Laisse une vraie fenetre a une eventuelle (mauvaise) integration
  // automatique de se produire si le gating QA etait absent.
  await new Promise((r) => setTimeout(r, 500));

  const state = service.getState();
  const devTask = findTaskByTitle(state, "Dev");
  assert.equal(devTask.status, "completed");
  assert.notEqual(devTask.integrationStatus, "integrated");
  assert.ok(!fs.existsSync(path.join(projectDir, "feature.txt")), "aucune integration tant que la QA directe n'est pas completed");

  qaBlocker.resolve({ code: 0, output: '{"taskResult":{"verdict":"passed","summary":"ok","checks":[]}}' });
});

test("QA verdict failed : la tache mutative n'est JAMAIS integree", async () => {
  const projectDir = tempGitProjectDir();
  const proposal = JSON.stringify({
    complexity: "complex",
    agents: [
      { id: "a1", role: "backend", provider: "codex" },
      { id: "a2", role: "qa", provider: "claude" },
    ],
    tasks: [
      { id: "t1", title: "Dev", assignedAgentId: "a1", dependencies: [], files: ["feature.txt"], taskType: "create" },
      { id: "t2", title: "QA", assignedAgentId: "a2", dependencies: ["t1"], files: [], taskType: "verify" },
    ],
  });
  const runOnce = makeQueuedRunOnce([
    async () => ({ code: 0, output: proposal }),
    async (provider, prompt, tools, continueSession, options) => {
      fs.writeFileSync(path.join(options.cwd, "feature.txt"), "implemente", "utf8");
      return { code: 0, output: "ok" };
    },
    async () => ({ code: 0, output: '{"taskResult":{"verdict":"failed","summary":"ne fonctionne pas","checks":[]}}' }),
  ]);
  const service = createTeamService(baseDeps({ projectDir, runOnce, maxRemediationCycles: 0 }));
  const p = await service.analyze({ goal: "objectif" });
  service.start({ proposalId: p.proposalId });
  await waitUntil(() => service.getState().run.status !== "executing" && service.getState().run.status !== "planning");
  // Laisse une marge : si une integration devait (a tort) se produire, elle
  // aurait largement le temps de le faire ici.
  await new Promise((r) => setTimeout(r, 500));

  const state = service.getState();
  const devTask = findTaskByTitle(state, "Dev");
  assert.notEqual(devTask.integrationStatus, "integrated");
  assert.ok(!fs.existsSync(path.join(projectDir, "feature.txt")));
  // Aucune issue structuree dans ce verdict "failed" : pas de remediation
  // possible (voir attemptRemediation), le run conclut normalement en echec.
  assert.equal(state.run.status, "failed");
});

// --- 3 : A + B -> C, attend les DEUX integrations -----------------------------

test("C depend de A et B (toutes deux mutatives isolees) : C reste bloquee tant que les DEUX ne sont pas integrees, puis demarre en voyant les deux resultats", async () => {
  const projectDir = tempGitProjectDir();
  const proposal = JSON.stringify({
    complexity: "complex",
    agents: [{ id: "a1", role: "backend", provider: "codex" }],
    tasks: [
      { id: "tA", title: "A", assignedAgentId: "a1", dependencies: [], files: ["a.txt"], taskType: "create" },
      { id: "tB", title: "B", assignedAgentId: "a1", dependencies: [], files: ["b.txt"], taskType: "create" },
      { id: "tC", title: "C", assignedAgentId: "a1", dependencies: ["tA", "tB"], files: ["c.txt"], taskType: "create" },
    ],
  });
  const runOnce = makeQueuedRunOnce([
    async () => ({ code: 0, output: proposal }),
    async (provider, prompt, tools, continueSession, options) => {
      fs.writeFileSync(path.join(options.cwd, "a.txt"), "resultat A", "utf8");
      return { code: 0, output: "ok" };
    },
    async (provider, prompt, tools, continueSession, options) => {
      fs.writeFileSync(path.join(options.cwd, "b.txt"), "resultat B", "utf8");
      return { code: 0, output: "ok" };
    },
    async (provider, prompt, tools, continueSession, options) => {
      const seesA = fs.existsSync(path.join(options.cwd, "a.txt"));
      const seesB = fs.existsSync(path.join(options.cwd, "b.txt"));
      assert.ok(seesA && seesB, "C doit voir A ET B des sa creation");
      fs.writeFileSync(path.join(options.cwd, "c.txt"), "resultat C", "utf8");
      return { code: 0, output: "ok" };
    },
  ]);
  const service = createTeamService(baseDeps({ projectDir, runOnce }));
  const p = await service.analyze({ goal: "objectif" });
  service.start({ proposalId: p.proposalId });

  // A termine et s'integre en premier (ordre du plan) : C doit rester
  // bloquee tant que B (la seconde dependance) n'est pas ELLE AUSSI integree.
  await waitUntil(() => findTaskByTitle(service.getState(), "A").integrationStatus === "integrated");
  let state = service.getState();
  const cTask = state.tasks.find((t) => t.title === "C");
  assert.equal(cTask.status, "blocked", "C doit encore attendre B, meme si A est deja integree");

  await waitUntil(() => findTaskByTitle(service.getState(), "C").status === "completed");
  state = service.getState();
  const a = findTaskByTitle(state, "A");
  const b = findTaskByTitle(state, "B");
  const c = findTaskByTitle(state, "C");
  assert.equal(a.integrationStatus, "integrated");
  assert.equal(b.integrationStatus, "integrated");
  assert.equal(c.status, "completed");
  assert.equal(runOnce.calls.length, 4);
});

// --- 4 : deux taches independantes -> integrations serialisees ---------------

test("deux taches independantes (agents/providers differents) : jamais deux cherry-pick concurrents, main contient les deux resultats", async () => {
  const projectDir = tempGitProjectDir();
  const proposal = JSON.stringify({
    complexity: "complex",
    agents: [
      { id: "a1", role: "backend", provider: "codex" },
      { id: "a2", role: "frontend", provider: "claude" },
    ],
    tasks: [
      { id: "t1", title: "Backend", assignedAgentId: "a1", dependencies: [], files: ["backend.txt"], taskType: "create" },
      { id: "t2", title: "Frontend", assignedAgentId: "a2", dependencies: [], files: ["frontend.txt"], taskType: "create" },
    ],
  });
  let concurrentCherryPicks = 0;
  let maxConcurrentCherryPicks = 0;
  const instrumentedWorktreeService = {
    ...worktreeService,
    cherryPickIntoMain: async (...args) => {
      concurrentCherryPicks++;
      maxConcurrentCherryPicks = Math.max(maxConcurrentCherryPicks, concurrentCherryPicks);
      try {
        return await worktreeService.cherryPickIntoMain(...args);
      } finally {
        concurrentCherryPicks--;
      }
    },
  };
  // Les deux agents demarrent leur runOnce EN MEME TEMPS (providers
  // differents, files independants) pour que leurs deux completions —
  // et donc leurs deux attemptIntegrations — arrivent le plus possible au
  // meme instant reel.
  const runOnce = makeQueuedRunOnce([
    async () => ({ code: 0, output: proposal }),
    async (provider, prompt, tools, continueSession, options) => {
      fs.writeFileSync(path.join(options.cwd, "backend.txt"), "backend ok", "utf8");
      return { code: 0, output: "ok" };
    },
    async (provider, prompt, tools, continueSession, options) => {
      fs.writeFileSync(path.join(options.cwd, "frontend.txt"), "frontend ok", "utf8");
      return { code: 0, output: "ok" };
    },
  ]);
  const service = createTeamService(baseDeps({ projectDir, runOnce, worktreeService: instrumentedWorktreeService }));
  const p = await service.analyze({ goal: "objectif" });
  service.start({ proposalId: p.proposalId });

  await waitUntil(
    () => {
      const s = service.getState();
      return findTaskByTitle(s, "Backend").integrationStatus === "integrated" && findTaskByTitle(s, "Frontend").integrationStatus === "integrated";
    },
    // Deux providers reellement concurrents + verrou serialise : budget
    // plus large qu'ailleurs, pour rester fiable meme sous forte charge
    // (suite complete avec des centaines de vrais sous-processus Git deja
    // executes avant ce test).
    { timeoutMs: 60000 }
  );

  assert.equal(maxConcurrentCherryPicks, 1, "jamais deux cherry-pick en vol simultanement vers le meme depot principal");
  assert.equal(fs.readFileSync(path.join(projectDir, "backend.txt"), "utf8"), "backend ok");
  assert.equal(fs.readFileSync(path.join(projectDir, "frontend.txt"), "utf8"), "frontend ok");
  assert.equal(service.getState().run.status, "done");
});

test("SEC-P0.3 : integration apres changement de workspace utilise le depot lie au run", async () => {
  const dirA = tempGitProjectDir();
  const dirB = tempGitProjectDir();
  let currentDir = dirA;
  const seen = { inspectWorktree: [], commit: [], main: [], cherryPick: [] };
  const proposal = JSON.stringify({
    complexity: "simple",
    agents: [{ id: "a1", role: "backend", provider: "claude" }],
    tasks: [{ id: "t1", title: "A", assignedAgentId: "a1", dependencies: [], files: ["a.txt"], taskType: "create" }],
  });
  const runOnce = makeQueuedRunOnce([
    async () => ({ code: 0, output: proposal }),
    async (provider, prompt, tools, cont, options) => {
      fs.writeFileSync(path.join(options.cwd, "a.txt"), "A", "utf8");
      return { code: 0, output: "ok" };
    },
  ]);
  const instrumented = {
    ...worktreeService,
    inspectWorktree: async (args) => { seen.inspectWorktree.push(args.projectDir); return worktreeService.inspectWorktree(args); },
    commitWorktreeChanges: async (args) => { seen.commit.push(args.projectDir); currentDir = dirB; return worktreeService.commitWorktreeChanges(args); },
    inspectMainIntegrationState: async (args) => { seen.main.push(args.projectDir); return worktreeService.inspectMainIntegrationState(args); },
    cherryPickIntoMain: async (args) => { seen.cherryPick.push(args.projectDir); return worktreeService.cherryPickIntoMain(args); },
  };
  const service = createTeamService(baseDeps({ getProjectDir: () => currentDir, runOnce, worktreeService: instrumented }));
  const analyzed = await service.analyze({ goal: "integrer A" });
  service.start({ proposalId: analyzed.proposalId });
  assert.equal(await waitUntil(() => seen.cherryPick.length > 0, { timeoutMs: 30000 }), true);
  assert.ok(seen.commit.length > 0);
  assert.ok(seen.main.length > 0);
  assert.ok(seen.cherryPick.length > 0);
  for (const values of Object.values(seen)) assert.ok(values.every((value) => value === fs.realpathSync(dirA)));
  assert.notEqual(seen.commit[0], fs.realpathSync(dirB));
});

// --- 5 : depot principal dirty au moment de l'integration ---------------------

test("depot principal dirty au moment de l'integration : aucune integration, needs_human_review, worktree source intact", async () => {
  const projectDir = tempGitProjectDir();
  const proposal = JSON.stringify({
    complexity: "simple",
    agents: [{ id: "a1", role: "backend", provider: "codex" }],
    tasks: [{ id: "t1", title: "Dev", assignedAgentId: "a1", dependencies: [], files: ["out.txt"], taskType: "create" }],
  });
  const runOnce = makeQueuedRunOnce([
    async () => ({ code: 0, output: proposal }),
    async (provider, prompt, tools, continueSession, options) => {
      fs.writeFileSync(path.join(options.cwd, "out.txt"), "contenu", "utf8");
      // Simule une modification utilisateur EN PARALLELE dans le depot
      // principal (jamais dans le worktree isole) pendant que l'agent
      // travaille — le depot principal est dirty des que cette tache
      // termine, avant meme que l'integration n'ait une chance de tourner.
      fs.writeFileSync(path.join(projectDir, "unrelated.txt"), "modification utilisateur non commitee", "utf8");
      return { code: 0, output: "ok" };
    },
  ]);
  const service = createTeamService(baseDeps({ projectDir, runOnce }));
  const p = await service.analyze({ goal: "objectif" });
  service.start({ proposalId: p.proposalId });
  await waitUntil(() => service.getState().run.status === "needs_human_review");

  const state = service.getState();
  const task = findTaskByTitle(state, "Dev");
  assert.equal(task.status, "completed");
  assert.equal(task.integrationStatus, "failed");
  assert.ok(task.integrationError && task.integrationError.code);
  assert.ok(!fs.existsSync(path.join(projectDir, "out.txt")), "le depot principal ne recoit jamais le changement tant qu'il est dirty");
  assert.ok(fs.existsSync(task.worktreePath), "le worktree source n'est jamais touche");
  assert.equal(git(["status", "--porcelain"], task.worktreePath).stdout, "", "le worktree a bien recu son commit interne, rien de non commite ne reste");
  const events = decisions.getEvents(state.run.id);
  assert.ok(events.find((e) => e.type === "integration_failed" && e.payload.taskId === task.id));
});

// --- 6 : commit cree par l'agent lui-meme dans le worktree -------------------

test("commit cree par l'agent dans le worktree (AGENT_CREATED_COMMITS) : aucune integration, needs_human_review, worktree intact", async () => {
  const projectDir = tempGitProjectDir();
  const proposal = JSON.stringify({
    complexity: "simple",
    agents: [{ id: "a1", role: "backend", provider: "codex" }],
    tasks: [{ id: "t1", title: "Dev", assignedAgentId: "a1", dependencies: [], files: ["out.txt"], taskType: "create" }],
  });
  const runOnce = makeQueuedRunOnce([
    async () => ({ code: 0, output: proposal }),
    async (provider, prompt, tools, continueSession, options) => {
      fs.writeFileSync(path.join(options.cwd, "out.txt"), "contenu", "utf8");
      // Comportement inattendu/interdit d'un agent avec Bash : il commite
      // lui-meme dans son worktree au lieu de laisser Agent Dashboard le
      // faire au moment de l'integration.
      git(["add", "-A"], options.cwd);
      git(["commit", "-q", "-m", "commit fait par l'agent"], options.cwd);
      return { code: 0, output: "ok" };
    },
  ]);
  const service = createTeamService(baseDeps({ projectDir, runOnce }));
  const p = await service.analyze({ goal: "objectif" });
  service.start({ proposalId: p.proposalId });
  await waitUntil(() => service.getState().run.status === "needs_human_review");

  const state = service.getState();
  const task = findTaskByTitle(state, "Dev");
  assert.equal(task.integrationStatus, "failed");
  assert.equal(task.integrationError.code, "AGENT_CREATED_COMMITS");
  assert.ok(!fs.existsSync(path.join(projectDir, "out.txt")));
  assert.ok(fs.existsSync(task.worktreePath));
  // Le commit fait par l'agent est toujours la, rien n'a ete reecrit/reset.
  const log = git(["log", "--oneline", "-1"], task.worktreePath);
  assert.match(log.stdout, /commit fait par l'agent/);
  const events = decisions.getEvents(state.run.id);
  assert.ok(events.find((e) => e.type === "integration_human_review" && e.payload.taskId === task.id));
});

// --- 7 : conflit reel de cherry-pick ------------------------------------------

test("conflit reel de cherry-pick : abort restaure main EXACTEMENT, HEAD identique, aucun CHERRY_PICK_HEAD, worktree source intact", async () => {
  const projectDir = tempGitProjectDirWithFile("shared.txt", "ligne originale\n");
  const headBefore = git(["rev-parse", "HEAD"], projectDir).stdout;
  const proposal = JSON.stringify({
    complexity: "complex",
    agents: [{ id: "a1", role: "backend", provider: "codex" }],
    tasks: [
      { id: "t1", title: "Premiere", assignedAgentId: "a1", dependencies: [], files: ["shared.txt"], taskType: "modify" },
      { id: "t2", title: "Seconde", assignedAgentId: "a1", dependencies: [], files: ["shared.txt"], taskType: "modify" },
    ],
  });
  const runOnce = makeQueuedRunOnce([
    async () => ({ code: 0, output: proposal }),
    async (provider, prompt, tools, continueSession, options) => {
      fs.writeFileSync(path.join(options.cwd, "shared.txt"), "version de la premiere tache\n", "utf8");
      return { code: 0, output: "ok" };
    },
    async (provider, prompt, tools, continueSession, options) => {
      // Ecrit dans SON PROPRE worktree (isole depuis la MEME base initiale) :
      // une modification differente et incompatible du meme fichier.
      fs.writeFileSync(path.join(options.cwd, "shared.txt"), "version incompatible de la seconde tache\n", "utf8");
      return { code: 0, output: "ok" };
    },
  ]);
  const service = createTeamService(baseDeps({ projectDir, runOnce }));
  const p = await service.analyze({ goal: "objectif" });
  service.start({ proposalId: p.proposalId });
  await waitUntil(() => service.getState().run.status === "needs_human_review");

  const state = service.getState();
  const first = findTaskByTitle(state, "Premiere");
  const second = findTaskByTitle(state, "Seconde");
  // La premiere s'integre normalement ; la seconde entre en conflit.
  assert.equal(first.integrationStatus, "integrated");
  assert.equal(second.integrationStatus, "conflict");
  assert.equal(second.integrationError.code, "CHERRY_PICK_CONFLICT");

  const headAfter = git(["rev-parse", "HEAD"], projectDir).stdout;
  assert.equal(headAfter, first.integratedCommit, "main reste exactement au commit de la premiere integration reussie");
  assert.equal(git(["status", "--porcelain"], projectDir).stdout, "", "depot principal propre apres l'abort");
  assert.ok(!fs.existsSync(path.join(projectDir, ".git", "CHERRY_PICK_HEAD")));
  assert.ok(fs.existsSync(second.worktreePath), "le worktree source de la seconde tache n'est jamais touche");
  assert.equal(
    fs.readFileSync(path.join(second.worktreePath, "shared.txt"), "utf8"),
    "version incompatible de la seconde tache\n",
    "le contenu du worktree en conflit reste exactement celui produit par l'agent"
  );

  const events = decisions.getEvents(state.run.id);
  assert.ok(events.find((e) => e.type === "integration_conflict" && e.payload.taskId === second.id));
});

// --- 8 : retry manuel avant integration -> meme worktree, integre ensuite ---

test("retry manuel AVANT integration : reutilise le meme worktree, finit quand meme par etre integree", async () => {
  const projectDir = tempGitProjectDir();
  const proposal = JSON.stringify({
    complexity: "simple",
    agents: [{ id: "a1", role: "backend", provider: "codex" }],
    tasks: [{ id: "t1", title: "Dev", assignedAgentId: "a1", dependencies: [], files: ["out.txt"], taskType: "create" }],
  });
  const runOnce = makeQueuedRunOnce([
    async () => ({ code: 0, output: proposal }),
    async () => ({ code: 1, output: "echec reel" }),
    async (provider, prompt, tools, continueSession, options) => {
      fs.writeFileSync(path.join(options.cwd, "out.txt"), "reussi au retry", "utf8");
      return { code: 0, output: "ok" };
    },
  ]);
  const service = createTeamService(baseDeps({ projectDir, runOnce }));
  const p = await service.analyze({ goal: "objectif" });
  service.start({ proposalId: p.proposalId });
  await waitUntil(() => findTaskByTitle(service.getState(), "Dev").status === "failed");

  const firstWorktreePath = findTaskByTitle(service.getState(), "Dev").worktreePath;
  const taskId = findTaskByTitle(service.getState(), "Dev").id;
  service.retryTask({ taskId, requestId: "retry-1" });
  await waitUntil(() => findTaskByTitle(service.getState(), "Dev").integrationStatus === "integrated");

  const task = findTaskByTitle(service.getState(), "Dev");
  assert.equal(task.worktreePath, firstWorktreePath, "le retry manuel doit reutiliser le worktree existant");
  assert.equal(fs.readFileSync(path.join(projectDir, "out.txt"), "utf8"), "reussi au retry");
});

// --- 9 : remediation reutilise le worktree source -----------------------------

test("remediation : QA echoue sur le worktree de A, la correction travaille dans CE MEME worktree, puis s'integre avec l'etat FINAL corrige", async () => {
  const projectDir = tempGitProjectDir();
  const proposal = JSON.stringify({
    complexity: "complex",
    agents: [
      { id: "a1", role: "backend", provider: "codex" },
      { id: "a2", role: "qa", provider: "claude" },
    ],
    tasks: [
      { id: "t1", title: "Dev", assignedAgentId: "a1", dependencies: [], files: ["feature.txt"], taskType: "create" },
      { id: "t2", title: "QA", assignedAgentId: "a2", dependencies: ["t1"], files: [], taskType: "verify" },
    ],
  });
  const runOnce = makeQueuedRunOnce([
    async () => ({ code: 0, output: proposal }),
    async (provider, prompt, tools, continueSession, options) => {
      fs.writeFileSync(path.join(options.cwd, "feature.txt"), "version buguee", "utf8");
      return { code: 0, output: "ok" };
    },
    async () =>
      // QA echoue avec une issue precise sur feature.txt : declenche
      // attemptRemediation.
      ({
        code: 0,
        output: JSON.stringify({
          taskResult: {
            verdict: "failed",
            summary: "bug trouve",
            checks: [],
            issues: [{ id: "issue-1", severity: "high", category: "bug", description: "feature.txt est buggue", files: ["feature.txt"] }],
          },
        }),
      }),
    // Correction : DOIT s'executer dans le MEME worktree que Dev (voir la
    // preuve ci-dessous), jamais un worktree neuf base sur main.
    async (provider, prompt, tools, continueSession, options) => {
      assert.equal(
        fs.readFileSync(path.join(options.cwd, "feature.txt"), "utf8"),
        "version buguee",
        "la correction doit voir le contenu EXACT laisse par la tache Dev dans ce worktree"
      );
      fs.writeFileSync(path.join(options.cwd, "feature.txt"), "version corrigee", "utf8");
      return { code: 0, output: "ok" };
    },
    async (provider, prompt, tools, continueSession, options) => {
      const content = fs.readFileSync(path.join(options.cwd, "feature.txt"), "utf8");
      return {
        code: 0,
        output: JSON.stringify({ taskResult: { verdict: content === "version corrigee" ? "passed" : "failed", summary: "re-verifie", checks: [] } }),
      };
    },
  ]);
  const service = createTeamService(baseDeps({ projectDir, runOnce }));
  const p = await service.analyze({ goal: "objectif" });
  service.start({ proposalId: p.proposalId });
  await waitUntil(() => service.getState().run.status === "done");

  const state = service.getState();
  const devTask = findTaskByTitle(state, "Dev");
  const correctionTask = state.tasks.find((t) => t.title.startsWith("Corriger"));
  const qaTask = findTaskByTitle(state, "QA");
  const retryTask = state.tasks.find((t) => t.title.startsWith("Re-verification"));
  assert.ok(correctionTask);
  assert.equal(correctionTask.worktreePath, devTask.worktreePath, "la correction reutilise EXACTEMENT le worktree de Dev");

  // P1.5C2-R : une seule verite d'integration pour ce worktree — c'est la
  // RACINE (Dev) qui porte le statut, jamais la correction (qui reste une
  // simple tache d'execution/QA, jamais une deuxieme unite d'integration
  // independante pour le MEME worktree).
  assert.equal(correctionTask.integrationOwnerTaskId, devTask.id);
  assert.equal(correctionTask.integrationStatus, "none", "la correction elle-meme n'est jamais consideree integree independamment");
  assert.equal(correctionTask.integratedCommit, null);
  assert.equal(devTask.integrationStatus, "integrated", "c'est la racine (Dev) qui reflete l'integration reelle du worktree corrige");
  assert.ok(devTask.integratedCommit, "SHA reel dans main apres cherry-pick");
  assert.equal(devTask.integrationError, null);

  // L'historique QA reste honnete : la QA originale (verdict "failed" sur la
  // version buguee) n'est JAMAIS transformee en "completed" a posteriori —
  // seule la re-verification (sur la version corrigee) l'est reellement.
  assert.equal(qaTask.status, "failed");
  assert.equal(retryTask.status, "completed");

  assert.equal(
    fs.readFileSync(path.join(projectDir, "feature.txt"), "utf8"),
    "version corrigee",
    "le depot principal recoit l'etat FINAL corrige, jamais la version buguee intermediaire"
  );
});

// --- 10 : remediation ambigue (fichiers dans deux worktrees distincts) ------

test("remediation ambigue : issue couvrant des fichiers de DEUX worktrees distincts -> needs_human_review, aucune tache de correction creee", async () => {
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
      // La QA ne depend QUE de Backend (sinon elle serait elle-meme bloquee
      // "verification_ambiguous_worktree", hors-sujet ici) mais rapporte
      // malgre tout un probleme touchant les DEUX fichiers.
      { id: "t3", title: "QA", assignedAgentId: "a3", dependencies: ["t1"], files: [], taskType: "verify" },
    ],
  });
  const runOnce = makeQueuedRunOnce([
    async () => ({ code: 0, output: proposal }),
    async (provider, prompt, tools, continueSession, options) => {
      fs.writeFileSync(path.join(options.cwd, "backend.txt"), "x", "utf8");
      return { code: 0, output: "ok" };
    },
    async (provider, prompt, tools, continueSession, options) => {
      fs.writeFileSync(path.join(options.cwd, "frontend.txt"), "x", "utf8");
      return { code: 0, output: "ok" };
    },
    async () =>
      ({
        code: 0,
        output: JSON.stringify({
          taskResult: {
            verdict: "failed",
            summary: "incoherence entre backend et frontend",
            checks: [],
            issues: [
              {
                id: "issue-1",
                severity: "high",
                category: "bug",
                description: "backend et frontend incoherents",
                files: ["backend.txt", "frontend.txt"],
              },
            ],
          },
        }),
      }),
    // AUCUN 5e handler : si une tache de correction etait (a tort) creee et
    // dispatchee, cet appel echouerait explicitement.
  ]);
  const service = createTeamService(baseDeps({ projectDir, runOnce }));
  const p = await service.analyze({ goal: "objectif" });
  service.start({ proposalId: p.proposalId });
  await waitUntil(() => service.getState().run.status === "needs_human_review");

  const state = service.getState();
  assert.equal(runOnce.calls.length, 4, "aucune tache de correction n'est jamais dispatchee");
  assert.ok(!state.tasks.some((t) => t.title.startsWith("Corriger")), "aucune tache de correction creee");
  const events = decisions.getEvents(state.run.id);
  assert.ok(events.find((e) => e.type === "remediation_worktree_ambiguous"));
});

// --- 11 : dependency_awaiting_integration ne termine jamais le run trop tot -

test("un run avec une tache blocked pour dependency_awaiting_integration reste 'executing', ne conclut jamais needs_human_review a tort", async () => {
  const projectDir = tempGitProjectDir();
  const proposal = JSON.stringify({
    complexity: "complex",
    agents: [{ id: "a1", role: "backend", provider: "codex" }],
    tasks: [
      { id: "tA", title: "A", assignedAgentId: "a1", dependencies: [], files: ["a.txt"], taskType: "create" },
      { id: "tB", title: "B", assignedAgentId: "a1", dependencies: ["tA"], files: ["b.txt"], taskType: "modify" },
    ],
  });
  // L'integration de A ne peut jamais progresser (commitWorktreeChanges
  // bloque indefiniment) : B reste "blocked" pour dependency_awaiting_integration
  // aussi longtemps qu'on l'observe ici.
  const hang = deferred();
  const hangingWorktreeService = {
    ...worktreeService,
    commitWorktreeChanges: (...args) => hang.promise,
  };
  const runOnce = makeQueuedRunOnce([
    async () => ({ code: 0, output: proposal }),
    async (provider, prompt, tools, continueSession, options) => {
      fs.writeFileSync(path.join(options.cwd, "a.txt"), "resultat de A", "utf8");
      return { code: 0, output: "ok" };
    },
  ]);
  const service = createTeamService(baseDeps({ projectDir, runOnce, worktreeService: hangingWorktreeService }));
  const p = await service.analyze({ goal: "objectif" });
  service.start({ proposalId: p.proposalId });

  await waitUntil(() => findTaskByTitle(service.getState(), "B").status === "blocked");
  // Fenetre d'observation generreuse : le run ne doit JAMAIS conclure
  // needs_human_review/done/failed pendant que l'integration de A est
  // encore potentiellement en cours (ici : bloquee volontairement).
  await new Promise((r) => setTimeout(r, 800));

  const state = service.getState();
  assert.equal(state.run.status, "executing", "le run attend, ne conclut jamais a tort pendant une integration qui peut encore progresser");
  assert.equal(findTaskByTitle(state, "B").status, "blocked");
});

// --- 12 : restart pendant une integration en cours ---------------------------

test("redemarrage pendant 'integrating' : les champs survivent, NE reprend PAS le cherry-pick, marque 'interrupted' et escalade", async () => {
  const projectDir = tempGitProjectDir();
  const proposal = JSON.stringify({
    complexity: "simple",
    agents: [{ id: "a1", role: "backend", provider: "codex" }],
    tasks: [{ id: "t1", title: "Dev", assignedAgentId: "a1", dependencies: [], files: ["out.txt"], taskType: "create" }],
  });
  const hang = deferred();
  const hangingWorktreeService = {
    ...worktreeService,
    commitWorktreeChanges: () => hang.promise, // ne resout jamais : simule un "crash" pendant l'integration
  };
  const runOnce = makeQueuedRunOnce([
    async () => ({ code: 0, output: proposal }),
    async (provider, prompt, tools, continueSession, options) => {
      fs.writeFileSync(path.join(options.cwd, "out.txt"), "contenu", "utf8");
      return { code: 0, output: "ok" };
    },
  ]);
  const stateFile = tempStateFile();
  const service = createTeamService(baseDeps({ projectDir, runOnce, stateFile, worktreeService: hangingWorktreeService }));
  const p = await service.analyze({ goal: "objectif" });
  service.start({ proposalId: p.proposalId });
  await waitUntil(() => findTaskByTitle(service.getState(), "Dev").integrationStatus === "integrating");

  const worktreePath = findTaskByTitle(service.getState(), "Dev").worktreePath;
  assert.ok(fs.existsSync(worktreePath));

  // "Redemarrage" : nouvelle instance sur le MEME stateFile, avec le VRAI
  // worktreeService (plus de blocage) — mais init() ne doit JAMAIS relancer
  // toute seule un cherry-pick.
  const service2 = createTeamService(baseDeps({ projectDir, runOnce: makeQueuedRunOnce([]), stateFile }));
  service2.init();

  const state2 = service2.getState();
  const task2 = findTaskByTitle(state2, "Dev");
  assert.equal(task2.integrationStatus, "interrupted");
  assert.ok(task2.integrationError && task2.integrationError.code === "INTERRUPTED_BY_RESTART");
  assert.equal(task2.worktreePath, worktreePath, "le chemin du worktree survit au redemarrage");
  assert.equal(state2.run.status, "needs_human_review");
  assert.ok(fs.existsSync(worktreePath), "le worktree n'est jamais supprime par la reconciliation au redemarrage");

  const onDisk = JSON.parse(fs.readFileSync(stateFile, "utf8"));
  const persisted = onDisk.tasks.find((t) => t.title === "Dev");
  assert.equal(persisted.integrationStatus, "interrupted");
});

// --- 13 : failed/stopped -> jamais integree -----------------------------------

test("tache failed : jamais integree, aucun changement dans le depot principal", async () => {
  const projectDir = tempGitProjectDir();
  const proposal = JSON.stringify({
    complexity: "simple",
    agents: [{ id: "a1", role: "backend", provider: "codex" }],
    tasks: [{ id: "t1", title: "Dev", assignedAgentId: "a1", dependencies: [], files: ["out.txt"], taskType: "create" }],
  });
  const runOnce = makeQueuedRunOnce([
    async () => ({ code: 0, output: proposal }),
    async () => ({ code: 1, output: "echec technique reel" }),
  ]);
  const service = createTeamService(baseDeps({ projectDir, runOnce }));
  const p = await service.analyze({ goal: "objectif" });
  service.start({ proposalId: p.proposalId });
  await waitUntil(() => findTaskByTitle(service.getState(), "Dev").status === "failed");
  await new Promise((r) => setTimeout(r, 400));

  const task = findTaskByTitle(service.getState(), "Dev");
  assert.notEqual(task.integrationStatus, "integrated");
  assert.equal(task.integrationStatus, "none");
  assert.ok(!fs.existsSync(path.join(projectDir, "out.txt")));
});

test("STOP ALL pendant qu'une tache travaille encore : la tache interrompue n'est jamais integree", async () => {
  const projectDir = tempGitProjectDir();
  const proposal = JSON.stringify({
    complexity: "simple",
    agents: [{ id: "a1", role: "backend", provider: "codex" }],
    tasks: [{ id: "t1", title: "Dev", assignedAgentId: "a1", dependencies: [], files: ["out.txt"], taskType: "create" }],
  });
  const blocker = deferred();
  const runOnce = makeQueuedRunOnce([async () => ({ code: 0, output: proposal }), async () => blocker.promise]);
  const service = createTeamService(baseDeps({ projectDir, runOnce }));
  const p = await service.analyze({ goal: "objectif" });
  service.start({ proposalId: p.proposalId });
  await waitUntil(() => findTaskByTitle(service.getState(), "Dev").status === "working");

  service.stopAll({ requestId: "stop-1" });
  await new Promise((r) => setTimeout(r, 400));

  const task = findTaskByTitle(service.getState(), "Dev");
  assert.equal(task.status, "failed");
  assert.ok(task.result.interrupted);
  assert.notEqual(task.integrationStatus, "integrated");
  assert.equal(task.integrationStatus, "none");
  assert.ok(!fs.existsSync(path.join(projectDir, "out.txt")));
});

// --- 14 : STOP ALL n'interrompt jamais une integration deja commencee -------

test("STOP ALL pendant qu'une integration Git est deja en cours : l'operation atteint son resultat naturel, jamais tuee", async () => {
  const projectDir = tempGitProjectDir();
  const proposal = JSON.stringify({
    complexity: "simple",
    agents: [{ id: "a1", role: "backend", provider: "codex" }],
    tasks: [{ id: "t1", title: "Dev", assignedAgentId: "a1", dependencies: [], files: ["out.txt"], taskType: "create" }],
  });
  const releaseCommit = deferred();
  const controlledWorktreeService = {
    ...worktreeService,
    commitWorktreeChanges: async (...args) => {
      await releaseCommit.promise; // retient l'integration EXACTEMENT au debut de sa section critique
      return worktreeService.commitWorktreeChanges(...args);
    },
  };
  const runOnce = makeQueuedRunOnce([
    async () => ({ code: 0, output: proposal }),
    async (provider, prompt, tools, continueSession, options) => {
      fs.writeFileSync(path.join(options.cwd, "out.txt"), "contenu", "utf8");
      return { code: 0, output: "ok" };
    },
  ]);
  const service = createTeamService(baseDeps({ projectDir, runOnce, worktreeService: controlledWorktreeService }));
  const p = await service.analyze({ goal: "objectif" });
  service.start({ proposalId: p.proposalId });
  await waitUntil(() => findTaskByTitle(service.getState(), "Dev").integrationStatus === "integrating");

  // STOP ALL pendant que l'integration est retenue en plein milieu de sa
  // section critique : la tache est deja "completed" (terminale), donc
  // interruptRun/forceFail ne peut structurellement rien lui faire.
  service.stopAll({ requestId: "stop-mid-integration" });
  assert.equal(findTaskByTitle(service.getState(), "Dev").status, "completed", "STOP ALL ne change jamais le statut d'une tache deja completed");

  releaseCommit.resolve();
  await waitUntil(() => findTaskByTitle(service.getState(), "Dev").integrationStatus === "integrated");

  const task = findTaskByTitle(service.getState(), "Dev");
  assert.equal(task.integrationStatus, "integrated");
  assert.ok(task.integratedCommit);
  assert.equal(fs.readFileSync(path.join(projectDir, "out.txt"), "utf8"), "contenu", "l'integration commencee avant STOP ALL est allee a son terme");
});

// --- 15 : provider failover avant integration -> meme worktree, integree ----

test("failover provider AVANT integration : meme worktree tout du long, finit quand meme par etre integree", async () => {
  const projectDir = tempGitProjectDir();
  const proposal = JSON.stringify({
    complexity: "simple",
    agents: [{ id: "a1", role: "backend", provider: "claude" }],
    tasks: [{ id: "t1", title: "Dev", assignedAgentId: "a1", dependencies: [], files: ["out.txt"], taskType: "create" }],
  });
  const runOnce = makeQueuedRunOnce([
    async () => ({ code: 0, output: proposal }),
    async () => ({ code: -1, output: "", error: "spawn ENOENT" }),
    async (provider, prompt, tools, continueSession, options) => {
      fs.writeFileSync(path.join(options.cwd, "out.txt"), "reussi apres bascule", "utf8");
      return { code: 0, output: "ok" };
    },
  ]);
  const service = createTeamService(baseDeps({ projectDir, runOnce }));
  const p = await service.analyze({ goal: "objectif" });
  service.start({ proposalId: p.proposalId });
  await waitUntil(() => findTaskByTitle(service.getState(), "Dev").integrationStatus === "integrated");

  const task = findTaskByTitle(service.getState(), "Dev");
  assert.equal(task.provider, "codex");
  assert.equal(task.failoverCount, 1);
  assert.equal(fs.readFileSync(path.join(projectDir, "out.txt"), "utf8"), "reussi apres bascule");
});

// --- 16 : downstream de A, remediation de A -> deblocage APRES integration -

test("A -> B, remediation de A en cours de route : B reste bloquee toute la remediation, se debloque UNE FOIS A integree (etat corrige), voit A+R", async () => {
  const projectDir = tempGitProjectDir();
  const proposal = JSON.stringify({
    complexity: "complex",
    agents: [
      { id: "a1", role: "backend", provider: "codex" },
      { id: "a2", role: "qa", provider: "claude" },
    ],
    tasks: [
      { id: "t1", title: "A", assignedAgentId: "a1", dependencies: [], files: ["feature.txt"], taskType: "create" },
      { id: "t2", title: "QA", assignedAgentId: "a2", dependencies: ["t1"], files: [], taskType: "verify" },
      { id: "t3", title: "B", assignedAgentId: "a1", dependencies: ["t1"], files: ["b.txt"], taskType: "create" },
    ],
  });
  const runOnce = makeQueuedRunOnce([
    async () => ({ code: 0, output: proposal }),
    async (provider, prompt, tools, continueSession, options) => {
      fs.writeFileSync(path.join(options.cwd, "feature.txt"), "version buguee", "utf8");
      return { code: 0, output: "ok" };
    },
    async () =>
      ({
        code: 0,
        output: JSON.stringify({
          taskResult: {
            verdict: "failed",
            summary: "bug trouve",
            checks: [],
            issues: [{ id: "issue-1", severity: "high", category: "bug", description: "bug", files: ["feature.txt"] }],
          },
        }),
      }),
    async (provider, prompt, tools, continueSession, options) => {
      // A ce stade, B doit encore etre "blocked" (QA1 failed, R pas encore
      // termine) : verifie AU MILIEU de la remediation, pas seulement au
      // debut/a la fin.
      const b = findTaskByTitle(service.getState(), "B");
      assert.equal(b.status, "blocked", "B doit rester bloquee pendant que R travaille encore");
      fs.writeFileSync(path.join(options.cwd, "feature.txt"), "version corrigee", "utf8");
      return { code: 0, output: "ok" };
    },
    async (provider, prompt, tools, continueSession, options) => {
      const b = findTaskByTitle(service.getState(), "B");
      assert.equal(b.status, "blocked", "B doit rester bloquee pendant la re-verification QA2");
      const content = fs.readFileSync(path.join(options.cwd, "feature.txt"), "utf8");
      return { code: 0, output: JSON.stringify({ taskResult: { verdict: content === "version corrigee" ? "passed" : "failed", summary: "ok", checks: [] } }) };
    },
    async (provider, prompt, tools, continueSession, options) => {
      const seesA = fs.existsSync(path.join(options.cwd, "feature.txt")) && fs.readFileSync(path.join(options.cwd, "feature.txt"), "utf8");
      assert.equal(seesA, "version corrigee", "B doit voir l'etat CORRIGE de A (A+R), jamais la version buguee intermediaire");
      fs.writeFileSync(path.join(options.cwd, "b.txt"), "b ok", "utf8");
      return { code: 0, output: "ok" };
    },
  ]);
  const service = createTeamService(baseDeps({ projectDir, runOnce }));
  const p = await service.analyze({ goal: "objectif" });
  service.start({ proposalId: p.proposalId });
  // B n'a elle-meme aucune QA directe : une fois "completed", sa propre
  // integration (sans gating) suit immediatement — attendre CETTE etape
  // (pas seulement task.status) avant de verifier le depot principal.
  await waitUntil(() => findTaskByTitle(service.getState(), "B").integrationStatus === "integrated");

  const state = service.getState();
  const a = findTaskByTitle(state, "A");
  const b = findTaskByTitle(state, "B");
  assert.equal(a.integrationStatus, "integrated");
  assert.equal(b.status, "completed");
  assert.equal(b.baseCommit, a.integratedCommit, "le worktree de B est cree depuis le HEAD contenant A+R, jamais l'ancien commit initial");
  assert.equal(fs.readFileSync(path.join(projectDir, "b.txt"), "utf8"), "b ok");
});

// --- 17 : double remediation ---------------------------------------------

test("double remediation (A -> QA1 fail -> R1 -> QA2 fail -> R2 -> QA3 success) : un seul worktree, un seul owner=A, un seul commit, un seul cherry-pick", async () => {
  const projectDir = tempGitProjectDir();
  const proposal = JSON.stringify({
    complexity: "complex",
    agents: [
      { id: "a1", role: "backend", provider: "codex" },
      { id: "a2", role: "qa", provider: "claude" },
    ],
    tasks: [
      { id: "t1", title: "A", assignedAgentId: "a1", dependencies: [], files: ["feature.txt"], taskType: "create" },
      { id: "t2", title: "QA", assignedAgentId: "a2", dependencies: ["t1"], files: [], taskType: "verify" },
    ],
  });
  let cherryPickCount = 0;
  const instrumented = {
    ...worktreeService,
    cherryPickIntoMain: async (...args) => {
      cherryPickCount++;
      return worktreeService.cherryPickIntoMain(...args);
    },
  };
  const runOnce = makeQueuedRunOnce([
    async () => ({ code: 0, output: proposal }),
    async (provider, prompt, tools, continueSession, options) => {
      fs.writeFileSync(path.join(options.cwd, "feature.txt"), "v0", "utf8");
      return { code: 0, output: "ok" };
    },
    async () =>
      ({
        code: 0,
        output: JSON.stringify({
          taskResult: { verdict: "failed", summary: "v0 invalide", checks: [], issues: [{ id: "i1", severity: "high", category: "bug", description: "v0 invalide", files: ["feature.txt"] }] },
        }),
      }),
    async (provider, prompt, tools, continueSession, options) => {
      fs.writeFileSync(path.join(options.cwd, "feature.txt"), "v1", "utf8"); // toujours invalide, declenche un 2e cycle
      return { code: 0, output: "ok" };
    },
    async (provider, prompt, tools, continueSession, options) => {
      const content = fs.readFileSync(path.join(options.cwd, "feature.txt"), "utf8");
      return {
        code: 0,
        output: JSON.stringify({
          taskResult:
            content === "v1"
              ? { verdict: "failed", summary: "v1 encore invalide", checks: [], issues: [{ id: "i2", severity: "high", category: "bug", description: "v1 invalide", files: ["feature.txt"] }] }
              : { verdict: "passed", summary: "ok", checks: [] },
        }),
      };
    },
    async (provider, prompt, tools, continueSession, options) => {
      fs.writeFileSync(path.join(options.cwd, "feature.txt"), "v2 final", "utf8");
      return { code: 0, output: "ok" };
    },
    async (provider, prompt, tools, continueSession, options) => {
      const content = fs.readFileSync(path.join(options.cwd, "feature.txt"), "utf8");
      return { code: 0, output: JSON.stringify({ taskResult: { verdict: content === "v2 final" ? "passed" : "failed", summary: "ok", checks: [] } }) };
    },
  ]);
  const service = createTeamService(baseDeps({ projectDir, runOnce, worktreeService: instrumented }));
  const p = await service.analyze({ goal: "objectif" });
  service.start({ proposalId: p.proposalId });
  await waitUntil(() => service.getState().run.status === "done");

  const state = service.getState();
  const a = findTaskByTitle(state, "A");
  const corrections = state.tasks.filter((t) => t.title.startsWith("Corriger"));
  assert.equal(corrections.length, 2, "deux cycles de remediation, deux taches de correction");
  assert.equal(state.run.remediationCycles, 2);

  // Un seul owner (A), jamais R1/R2 devenus independants.
  for (const c of corrections) {
    assert.equal(c.integrationOwnerTaskId, a.id);
    assert.equal(c.integrationStatus, "none");
    assert.equal(path.resolve(c.worktreePath), path.resolve(a.worktreePath));
  }
  assert.equal(a.integrationStatus, "integrated");
  assert.ok(a.integratedCommit);

  // Un seul cherry-pick reel dans TOUT le run (aucun avant QA3 success).
  assert.equal(cherryPickCount, 1, "aucun cherry-pick premature avant la validation finale, un seul au total");

  // Un seul worktree pour toute cette tache (racine + 2 corrections + 3 QA).
  const list = await worktreeService.listWorktrees(projectDir);
  assert.equal(list.entries.length, 2, "worktree principal + UN SEUL worktree de tache, jamais un par correction");

  assert.equal(fs.readFileSync(path.join(projectDir, "feature.txt"), "utf8"), "v2 final", "main contient l'etat FINAL apres les deux corrections");
});

// --- 18 : failover provider d'une tache de remediation ------------------

test("failover provider PENDANT une remediation (R claude/codex) : meme worktree, meme owner=A, aucun nouveau worktree", async () => {
  const projectDir = tempGitProjectDir();
  const proposal = JSON.stringify({
    complexity: "complex",
    agents: [
      { id: "a1", role: "backend", provider: "codex" },
      { id: "a2", role: "qa", provider: "claude" },
    ],
    tasks: [
      { id: "t1", title: "A", assignedAgentId: "a1", dependencies: [], files: ["feature.txt"], taskType: "create" },
      { id: "t2", title: "QA", assignedAgentId: "a2", dependencies: ["t1"], files: [], taskType: "verify" },
    ],
  });
  const runOnce = makeQueuedRunOnce([
    async () => ({ code: 0, output: proposal }),
    async (provider, prompt, tools, continueSession, options) => {
      fs.writeFileSync(path.join(options.cwd, "feature.txt"), "buggue", "utf8");
      return { code: 0, output: "ok" };
    },
    async () =>
      ({
        code: 0,
        output: JSON.stringify({
          taskResult: { verdict: "failed", summary: "bug", checks: [], issues: [{ id: "i1", severity: "high", category: "bug", description: "bug", files: ["feature.txt"] }] },
        }),
      }),
    // R, premiere tentative (codex, meme provider que A puisque le meme
    // agent a1 est reutilise comme correcteur) : incident structurel.
    async () => ({ code: -1, output: "", error: "spawn ENOENT" }),
    // R, apres bascule vers claude : reussit reellement.
    async (provider, prompt, tools, continueSession, options) => {
      fs.writeFileSync(path.join(options.cwd, "feature.txt"), "corrigee", "utf8");
      return { code: 0, output: "ok" };
    },
    async (provider, prompt, tools, continueSession, options) => {
      const content = fs.readFileSync(path.join(options.cwd, "feature.txt"), "utf8");
      return { code: 0, output: JSON.stringify({ taskResult: { verdict: content === "corrigee" ? "passed" : "failed", summary: "ok", checks: [] } }) };
    },
  ]);
  const service = createTeamService(baseDeps({ projectDir, runOnce }));
  const p = await service.analyze({ goal: "objectif" });
  service.start({ proposalId: p.proposalId });
  await waitUntil(() => service.getState().run.status === "done");

  const state = service.getState();
  const a = findTaskByTitle(state, "A");
  const correction = state.tasks.find((t) => t.title.startsWith("Corriger"));
  assert.equal(correction.provider, "claude", "la correction a bien bascule de provider");
  assert.equal(correction.failoverCount, 1);
  assert.equal(path.resolve(correction.worktreePath), path.resolve(a.worktreePath), "meme worktree avant/apres bascule");
  assert.equal(correction.integrationOwnerTaskId, a.id);
  assert.equal(a.integrationStatus, "integrated");
  assert.equal(fs.readFileSync(path.join(projectDir, "feature.txt"), "utf8"), "corrigee");

  const list = await worktreeService.listWorktrees(projectDir);
  assert.equal(list.entries.length, 2, "aucun nouveau worktree cree a cause de la bascule");
});

// --- 19 : persistance/redemarrage de integrationOwnerTaskId --------------

test("redemarrage APRES une remediation reussie : integrationOwnerTaskId et integrationStatus survivent, R ne devient jamais une nouvelle unite d'integration", async () => {
  const projectDir = tempGitProjectDir();
  const proposal = JSON.stringify({
    complexity: "complex",
    agents: [
      { id: "a1", role: "backend", provider: "codex" },
      { id: "a2", role: "qa", provider: "claude" },
    ],
    tasks: [
      { id: "t1", title: "A", assignedAgentId: "a1", dependencies: [], files: ["feature.txt"], taskType: "create" },
      { id: "t2", title: "QA", assignedAgentId: "a2", dependencies: ["t1"], files: [], taskType: "verify" },
    ],
  });
  const runOnce = makeQueuedRunOnce([
    async () => ({ code: 0, output: proposal }),
    async (provider, prompt, tools, continueSession, options) => {
      fs.writeFileSync(path.join(options.cwd, "feature.txt"), "buggue", "utf8");
      return { code: 0, output: "ok" };
    },
    async () =>
      ({
        code: 0,
        output: JSON.stringify({
          taskResult: { verdict: "failed", summary: "bug", checks: [], issues: [{ id: "i1", severity: "high", category: "bug", description: "bug", files: ["feature.txt"] }] },
        }),
      }),
    async (provider, prompt, tools, continueSession, options) => {
      fs.writeFileSync(path.join(options.cwd, "feature.txt"), "corrigee", "utf8");
      return { code: 0, output: "ok" };
    },
    async (provider, prompt, tools, continueSession, options) => {
      const content = fs.readFileSync(path.join(options.cwd, "feature.txt"), "utf8");
      return { code: 0, output: JSON.stringify({ taskResult: { verdict: content === "corrigee" ? "passed" : "failed", summary: "ok", checks: [] } }) };
    },
  ]);
  const stateFile = tempStateFile();
  const service = createTeamService(baseDeps({ projectDir, runOnce, stateFile }));
  const p = await service.analyze({ goal: "objectif" });
  service.start({ proposalId: p.proposalId });
  await waitUntil(() => service.getState().run.status === "done");

  const before = service.getState();
  const aBefore = findTaskByTitle(before, "A");
  const correctionBefore = before.tasks.find((t) => t.title.startsWith("Corriger"));
  assert.equal(aBefore.integrationStatus, "integrated");
  assert.equal(correctionBefore.integrationOwnerTaskId, aBefore.id);

  // "Redemarrage" : nouvelle instance sur le MEME stateFile, aucun runOnce
  // ne doit plus jamais etre appele (rien ne doit reprendre tout seul).
  const service2 = createTeamService(baseDeps({ projectDir, runOnce: makeQueuedRunOnce([]), stateFile }));
  service2.init();

  const after = service2.getState();
  const aAfter = findTaskByTitle(after, "A");
  const correctionAfter = after.tasks.find((t) => t.title.startsWith("Corriger"));
  assert.equal(aAfter.integrationStatus, "integrated");
  assert.equal(aAfter.integratedCommit, aBefore.integratedCommit);
  assert.equal(correctionAfter.integrationOwnerTaskId, aAfter.id, "la relation d'ownership survit au redemarrage");
  assert.equal(correctionAfter.integrationStatus, "none", "R ne devient jamais une nouvelle unite d'integration au redemarrage");

  const onDisk = JSON.parse(fs.readFileSync(stateFile, "utf8"));
  const persistedCorrection = onDisk.tasks.find((t) => t.title.startsWith("Corriger"));
  assert.equal(persistedCorrection.integrationOwnerTaskId, aAfter.id);
});
