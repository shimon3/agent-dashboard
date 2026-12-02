// test/teamServiceEventAttribution.test.js — HIST-V1B1 : verifie, au niveau
// orchestrator/teamService.js (pas seulement le resolveur pur), que les
// evenements reellement journalises par le VRAI code de production portent
// desormais une attribution correcte : les 3 evenements pre-run explicites
// (plan_rejected, team_analysis, team_proposal_edit), le decoupage par run
// de "run_interrupted" au redemarrage, et la suppression de l'evenement
// generique redondant "integration_human_review" au redemarrage.
//
// Utilise TOUJOURS un stateFile temporaire (jamais le fichier reel de
// l'utilisateur) — meme discipline que test/teamServiceProjectRegistry.test.js
// et test/teamServiceIntegration.test.js deja dans ce depot.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const { spawnSync } = require("node:child_process");

const { createTeamService } = require("../orchestrator/teamService");
const { resolveEventProjectId } = require("../orchestrator/eventAttribution");
const worktreeService = require("../orchestrator/worktreeService");
const decisions = require("../orchestrator/decisions");
const fileLocks = require("../orchestrator/fileLocks");

function tempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}
function tempProjectDir() {
  return tempDir("hist-v1b1-project-");
}
function tempStateFile() {
  return path.join(os.tmpdir(), `hist-v1b1-state-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.json`);
}
function git(args, cwd) {
  const res = spawnSync("git", args, { cwd, encoding: "utf8" });
  return { code: res.status, stdout: (res.stdout || "").trim(), stderr: (res.stderr || "").trim() };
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
  return initGitRepo(tempDir("hist-v1b1-git-project-"));
}

const tick = () => new Promise((r) => setTimeout(r, 20));
// Echoue EXPLICITEMENT a l'expiration (jamais un `false` silencieux) : sous
// forte charge (npm test complet), un `return false` laissait le test
// continuer sur un etat non atteint et echouer plus loin sur une assertion
// trompeuse ("0 run_needs_human_review", observe 2 fois le 2026-12-02 apres
// ~15 s d'attente). Budget 30 s, comme les autres harnais d'integration.
async function waitUntil(predicate, { timeoutMs = 30000, description = "condition" } = {}) {
  const start = Date.now();
  for (;;) {
    if (predicate()) return true;
    if (Date.now() - start >= timeoutMs) {
      if (predicate()) return true;
      throw new Error(`waitUntil : ${description} non atteinte apres ${timeoutMs} ms`);
    }
    await tick();
  }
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
    validateWorktreeTrust: async () => ({ ok: true }),
  };
}

function makeQueuedRunOnce(handlers) {
  let i = 0;
  const fn = async (...args) => {
    if (i >= handlers.length) return new Promise(() => {}); // pend indefiniment au-dela des reponses prevues
    return handlers[i++](...args);
  };
  return fn;
}

function baseDeps(overrides = {}) {
  const projectDir = overrides.projectDir || tempProjectDir();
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
    // Isole createWorktree/removeWorktree/... du VRAI ~/.agent-dashboard :
    // sans ca, worktreeService.js retombe sur defaultWorktreesRoot()
    // (os.homedir()/.agent-dashboard/worktrees) des que le vrai module est
    // injecte (voir hangingWorktreeService ci-dessous, qui spread le vrai
    // worktreeService) — meme convention que les autres fichiers de test.
    worktreesRoot: tempDir("hist-v1b1-worktrees-"),
    worktreeService: makeFakeWorktreeService(),
    ...overrides,
  };
}

function findTaskByTitle(state, title) {
  return state.tasks.find((t) => t.title === title);
}

test.beforeEach(() => {
  decisions.clearAll();
  fileLocks.clearAll();
});

const SIMPLE_PROPOSAL = JSON.stringify({
  complexity: "simple",
  agents: [{ id: "a1", role: "backend", provider: "codex" }],
  tasks: [{ id: "t1", title: "Dev", assignedAgentId: "a1", dependencies: [], files: [], taskType: "verify" }],
});

// --- Evenements pre-run : projectId reellement porte par le VRAI code -----

test("plan_rejected (via analyze() reel, plan invalide) porte le projectId reel dans son payload", async () => {
  const projectDir = tempProjectDir();
  const runOnce = makeQueuedRunOnce([async () => ({ code: 0, output: "ceci n'est pas du JSON exploitable" })]);
  const service = createTeamService(baseDeps({ projectDir, runOnce }));
  await assert.rejects(service.analyze({ goal: "objectif" }));

  const events = decisions.getEvents();
  const rejected = events.find((e) => e.type === "plan_rejected");
  assert.ok(rejected, "plan_rejected doit avoir ete journalise");
  assert.equal(typeof rejected.payload.projectId, "string", "projectId doit etre une chaine non vide");
  assert.ok(rejected.payload.projectId.length > 0);
  // Aucun run n'existe encore : le resolveur ne peut resoudre que via ce
  // payload explicite, jamais via runId.
  assert.equal(rejected.runId, null);
  assert.equal(resolveEventProjectId(rejected, []), rejected.payload.projectId);
});

test("analysis_stopped (via analyze() reel, arret volontaire stoppedByUser=true) porte le projectId reel dans son payload", async () => {
  const projectDir = tempProjectDir();
  const runOnce = makeQueuedRunOnce([async () => ({ code: -1, output: "", stoppedByUser: true })]);
  const service = createTeamService(baseDeps({ projectDir, runOnce }));
  await assert.rejects(service.analyze({ goal: "objectif" }), (err) => err.apiCode === "ANALYSIS_STOPPED");

  const events = decisions.getEvents();
  const stopped = events.find((e) => e.type === "analysis_stopped");
  assert.ok(stopped, "analysis_stopped doit avoir ete journalise");
  assert.equal(typeof stopped.payload.projectId, "string", "projectId doit etre une chaine non vide");
  assert.ok(stopped.payload.projectId.length > 0);
  // Aucun run n'existe encore : le resolveur ne peut resoudre que via ce
  // payload explicite (voir PROJECT_SCOPED_WITHOUT_RUN), jamais via runId --
  // EXACTEMENT la meme preuve que plan_rejected ci-dessus, pour le nouveau
  // type ajoute a la whitelist.
  assert.equal(stopped.runId, null);
  assert.equal(resolveEventProjectId(stopped, []), stopped.payload.projectId);
  assert.equal(events.some((e) => e.type === "plan_rejected"), false, "un arret volontaire ne doit jamais journaliser plan_rejected");
});

test("team_analysis (via analyze() reel, plan valide) porte le projectId reel dans son payload", async () => {
  const projectDir = tempProjectDir();
  const runOnce = makeQueuedRunOnce([async () => ({ code: 0, output: SIMPLE_PROPOSAL })]);
  const service = createTeamService(baseDeps({ projectDir, runOnce }));
  await service.analyze({ goal: "objectif" });

  const events = decisions.getEvents();
  const analysis = events.find((e) => e.type === "decision" && e.payload.category === "team_analysis");
  assert.ok(analysis, "team_analysis doit avoir ete journalise");
  assert.equal(typeof analysis.payload.projectId, "string");
  assert.ok(analysis.payload.projectId.length > 0);
  assert.equal(resolveEventProjectId(analysis, []), analysis.payload.projectId);
});

test("team_proposal_edit (via editProposal() reel) porte le projectId reel dans son payload", async () => {
  const projectDir = tempProjectDir();
  const twoAgentProposal = JSON.stringify({
    complexity: "complex",
    agents: [
      { id: "a1", role: "backend", provider: "codex" },
      { id: "a2", role: "frontend", provider: "claude" },
    ],
    tasks: [
      { id: "t1", title: "Back", assignedAgentId: "a1", dependencies: [], files: [], taskType: "verify" },
      { id: "t2", title: "Front", assignedAgentId: "a2", dependencies: [], files: [], taskType: "verify" },
    ],
  });
  const runOnce = makeQueuedRunOnce([async () => ({ code: 0, output: twoAgentProposal })]);
  const service = createTeamService(baseDeps({ projectDir, runOnce }));
  const p = await service.analyze({ goal: "objectif" });
  service.editProposal({ proposalId: p.proposalId, agentId: "a1", remove: true });

  const events = decisions.getEvents();
  const edit = events.find((e) => e.type === "decision" && e.payload.category === "team_proposal_edit");
  assert.ok(edit, "team_proposal_edit doit avoir ete journalise");
  assert.equal(typeof edit.payload.projectId, "string");
  assert.ok(edit.payload.projectId.length > 0);
  assert.equal(resolveEventProjectId(edit, []), edit.payload.projectId);
});

// --- Deux runs interrompus de deux projets differents : deux evenements ---
// run-scoped distincts, jamais un seul evenement melange -------------------

test("redemarrage avec des taches 'working' dans DEUX projets differents produit deux evenements run_interrupted, chacun correctement attribue", async () => {
  const stateFile = tempStateFile();
  const projectDirA = tempProjectDir();
  const projectDirB = tempProjectDir();

  // Projet A : une tache reste "working" (runOnce ne resout jamais au-dela
  // de la reponse de planification).
  const runOnceA = makeQueuedRunOnce([async () => ({ code: 0, output: SIMPLE_PROPOSAL })]);
  const serviceA = createTeamService(baseDeps({ projectDir: projectDirA, runOnce: runOnceA, stateFile }));
  serviceA.init(); // charge l'etat persiste (vide au premier appel) AVANT toute mutation
  const pA = await serviceA.analyze({ goal: "objectif A" });
  serviceA.start({ proposalId: pA.proposalId });
  await waitUntil(() => findTaskByTitle(serviceA.getState(), "Dev")?.status === "working");
  const runIdA = serviceA.getState().run.id;

  // Projet B : meme chose, VRAIE seconde instance (getProjectDir different),
  // MEME stateFile — reproduit deux runs actifs de deux projets distincts
  // dans le meme etat persiste, exactement le cas que le resolveur doit
  // distinguer sans jamais les melanger.
  const runOnceB = makeQueuedRunOnce([async () => ({ code: 0, output: SIMPLE_PROPOSAL })]);
  const serviceB = createTeamService(baseDeps({ projectDir: projectDirB, runOnce: runOnceB, stateFile }));
  serviceB.init(); // recharge l'etat DEJA persiste par serviceA (meme stateFile) avant d'y ajouter son propre run
  const pB = await serviceB.analyze({ goal: "objectif B" });
  serviceB.start({ proposalId: pB.proposalId });
  await waitUntil(() => findTaskByTitle(serviceB.getState(), "Dev")?.status === "working");
  const runIdB = serviceB.getState().run.id;

  assert.notEqual(runIdA, runIdB);

  // "Redemarrage" : troisieme instance sur le MEME stateFile, sans jamais
  // attendre les promesses runOnce en vol des deux precedentes (elles
  // pendent indefiniment, exactement comme un vrai crash de process).
  const serviceRestart = createTeamService(baseDeps({ projectDir: projectDirA, runOnce: makeQueuedRunOnce([]), stateFile }));
  serviceRestart.init();

  const events = decisions.getEvents();
  const interrupted = events.filter((e) => e.type === "run_interrupted" && e.payload.reason === "redemarrage du serveur");
  assert.equal(interrupted.length, 2, `il doit y avoir exactement deux evenements run_interrupted (un par run), recus:\n${JSON.stringify(interrupted, null, 2)}`);

  const byRunId = new Map(interrupted.map((e) => [e.runId, e]));
  assert.ok(byRunId.has(runIdA), "un evenement doit porter le VRAI runId du projet A");
  assert.ok(byRunId.has(runIdB), "un evenement doit porter le VRAI runId du projet B");
  assert.notEqual(byRunId.get(runIdA).runId, byRunId.get(runIdB).runId, "jamais un seul evenement melangeant les deux runs");

  // Reconstruit runsById a partir de l'etat post-redemarrage (les runs
  // survivent toujours, voir la revue de conception) pour prouver que le
  // resolveur attribue chacun au BON projet, jamais l'inverse.
  const stateOnDisk = JSON.parse(fs.readFileSync(stateFile, "utf8"));
  const runsById = new Map(stateOnDisk.runs.map((r) => [r.id, r]));
  const runA = runsById.get(runIdA);
  const runB = runsById.get(runIdB);
  assert.notEqual(runA.projectId, runB.projectId, "les deux projets doivent avoir des projectId reellement differents");
  assert.equal(resolveEventProjectId(byRunId.get(runIdA), runsById), runA.projectId);
  assert.equal(resolveEventProjectId(byRunId.get(runIdB), runsById), runB.projectId);
});

// --- integration_human_review : plus de doublon au redemarrage ------------

test("redemarrage pendant 'integrating' : aucun evenement generique integration_human_review, exactement un run_needs_human_review correctement attribue", async () => {
  const projectDir = tempGitProjectDir();
  const proposal = JSON.stringify({
    complexity: "simple",
    agents: [{ id: "a1", role: "backend", provider: "codex" }],
    tasks: [{ id: "t1", title: "Dev", assignedAgentId: "a1", dependencies: [], files: ["out.txt"], taskType: "create" }],
  });
  let hang = null;
  const hangingWorktreeService = {
    ...worktreeService,
    commitWorktreeChanges: () => new Promise((_r, _j) => { hang = true; }), // ne resout jamais : simule un "crash" pendant l'integration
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
  await waitUntil(() => findTaskByTitle(service.getState(), "Dev")?.integrationStatus === "integrating");
  void hang;
  const runId = service.getState().run.id;
  const realTaskId = findTaskByTitle(service.getState(), "Dev").id;

  // "Redemarrage" : nouvelle instance sur le MEME stateFile, avec le VRAI
  // worktreeService (plus de blocage).
  const service2 = createTeamService(baseDeps({ projectDir, runOnce: makeQueuedRunOnce([]), stateFile, worktreeService }));
  service2.init();

  const events = decisions.getEvents();
  const genericIntegrationHumanReview = events.filter((e) => e.type === "integration_human_review" && e.runId === null);
  assert.equal(genericIntegrationHumanReview.length, 0, `aucun evenement generique (runId=null) integration_human_review ne doit plus etre journalise au redemarrage, recus:\n${JSON.stringify(genericIntegrationHumanReview, null, 2)}`);

  const humanReviewEvents = events.filter((e) => e.type === "run_needs_human_review" && e.runId === runId);
  assert.equal(humanReviewEvents.length, 1, `exactement un run_needs_human_review doit exister pour ce run, recus:\n${JSON.stringify(humanReviewEvents, null, 2)}`);
  assert.match(humanReviewEvents[0].payload.reason, /redemarrage du serveur/);
  assert.ok(
    humanReviewEvents[0].payload.reason.includes(realTaskId),
    `la raison doit encore mentionner la/les tache(s) concernee(s) (id reel ${realTaskId}), jamais une perte d'information par rapport a l'ancien evenement generique — recu: ${humanReviewEvents[0].payload.reason}`
  );

  assert.equal(service2.getState().run.status, "needs_human_review");
});

// --- Non-regression : History/Reports existants restent inchanges ---------

test("l'historique existant (getHistory/getRunDetail) fonctionne normalement apres les changements d'attribution HIST-V1B1", async () => {
  const projectDir = tempProjectDir();
  const runOnce = makeQueuedRunOnce([
    async () => ({ code: 0, output: SIMPLE_PROPOSAL }),
    async () => ({ code: 0, output: "fait" }),
  ]);
  const service = createTeamService(baseDeps({ projectDir, runOnce }));
  const p = await service.analyze({ goal: "objectif" });
  service.start({ proposalId: p.proposalId });
  await waitUntil(() => service.getState().run && ["done", "failed", "needs_human_review"].includes(service.getState().run.status));

  const history = service.getHistory();
  assert.equal(history.length, 1);
  const detail = service.getRunDetail(history[0].runId);
  assert.ok(detail.run);
  assert.ok(Array.isArray(detail.decisions));
});
