// Aucun test ici n'invoque reellement claude/codex : runOnce/checkClaudeAuth/
// checkCodexAuth sont toujours des mocks (meme convention que
// test/teamService.test.js, dont ce fichier reutilise les helpers de
// construction de proposition/etat).
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");

const { createTeamService, projectIdFor } = require("../orchestrator/teamService");
const { createReportService } = require("../orchestrator/reportService");
const decisions = require("../orchestrator/decisions");
const fileLocks = require("../orchestrator/fileLocks");
const persistence = require("../orchestrator/persistence");

const tick = () => new Promise((r) => setImmediate(r));
async function settle(times = 12) {
  for (let i = 0; i < times; i++) await tick();
}

function throwsWithCode(fn, code) {
  assert.throws(fn, (err) => {
    assert.equal(err.apiCode, code, `attendu code=${code}, recu code=${err.apiCode} (message: ${err.message})`);
    return true;
  });
}

function tempProjectDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "report-svc-project-"));
}
function tempStateFile() {
  return path.join(os.tmpdir(), `report-svc-state-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.json`);
}

function makeQueuedRunOnce(handlers) {
  let i = 0;
  const fn = async (provider, prompt, tools, continueSession) => {
    if (i >= handlers.length) throw new Error(`runOnce appele plus de fois que prevu (appel n°${i + 1})`);
    return handlers[i++](provider, prompt, tools, continueSession);
  };
  return fn;
}

function buildSingleTaskProposal({ role = "backend", provider = "codex", files = ["out.txt"], taskType, acceptanceCriteria } = {}) {
  const task = { id: "t1", title: "Ecrire out.txt", assignedAgentId: "a1", dependencies: [], files };
  if (taskType !== undefined) task.taskType = taskType;
  if (acceptanceCriteria !== undefined) task.acceptanceCriteria = acceptanceCriteria;
  return JSON.stringify({ complexity: "simple", agents: [{ id: "a1", role, provider }], tasks: [task] });
}

// P1.5B : une tache mutative (create/modify) declenche desormais une vraie
// isolation par worktree (orchestrator/worktreeService.js), qui exige un
// repo Git valide. Ce fichier teste reportService (donnees agregees), pas
// l'integration Git elle-meme (voir test/worktreeService.test.js et la
// section P1.5B dediee de test/teamService.test.js) : un faux worktreeService
// qui ne touche jamais au disque/a un vrai `git` restaure exactement le
// comportement synchrone d'avant P1.5B pour tous ces runs de test.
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
    // SEC-P0.6B : meme principe que inspectWorktree ci-dessus — ce faux
    // service ne teste jamais l'isolation Git reelle (voir l'entete), donc
    // fait confiance sans condition, exactement comme avant l'ajout de ce
    // garde-fou.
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
    ...overrides,
  };
}

// Fake usage-tracker minimal, meme forme que teamService.test.js : applique
// un delta par appel a scanUsage() sans jamais toucher au vrai disque.
function makeFakeUsageTracker(deltasPerCall) {
  const fakeState = {
    claude: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    codex: { input: 0, output: 0, cached: 0, reasoning: 0 },
  };
  let call = 0;
  return {
    scanUsage: () => {
      const d = deltasPerCall[call++] || {};
      for (const provider of ["claude", "codex"]) {
        if (!d[provider]) continue;
        for (const k of Object.keys(fakeState[provider])) fakeState[provider][k] += d[provider][k] || 0;
      }
    },
    getUsageSnapshot: (provider) => ({ ...fakeState[provider] }),
  };
}

test.beforeEach(() => {
  decisions.clearAll();
  fileLocks.clearAll();
});

// --- Report = run terminal uniquement ---------------------------------------

test("listReports/getReport : un run encore actif n'est jamais expose comme Report", async () => {
  const projectDir = tempProjectDir();
  const proposal = buildSingleTaskProposal();
  // runOnce ne repond jamais a l'analyse tant qu'on ne le laisse pas faire :
  // on s'arrete juste apres start(), le run reste "executing".
  const runOnce = makeQueuedRunOnce([async () => ({ code: 0, output: proposal }), async () => new Promise(() => {})]);
  const teamService = createTeamService(baseDeps({ projectDir, runOnce }));
  const reportService = createReportService({ teamService });
  const p = await teamService.analyze({ goal: "objectif actif" });
  const { runId } = teamService.start({ proposalId: p.proposalId });
  await settle();

  assert.equal(teamService.getState().run.status, "executing");
  assert.deepEqual(reportService.listReports(), []);
  throwsWithCode(() => reportService.getReport(runId), "RUN_NOT_FOUND");
});

test("getReport : refuse un runId inconnu (RUN_NOT_FOUND)", async () => {
  const teamService = createTeamService(baseDeps({ runOnce: makeQueuedRunOnce([]) }));
  const reportService = createReportService({ teamService });
  throwsWithCode(() => reportService.getReport("id-inconnu"), "RUN_NOT_FOUND");
});

// --- Project scoping ---------------------------------------------------------

test("listReports/getReport : un projet ne voit jamais les Reports d'un autre projet", async () => {
  const dirA = tempProjectDir();
  const dirB = tempProjectDir();
  let currentDir = dirA;
  const stateFile = tempStateFile();
  const proposal = buildSingleTaskProposal({ files: ["out.txt"] });
  const runOnce = makeQueuedRunOnce([
    async () => ({ code: 0, output: proposal }), // analyze A
    async (provider, prompt) => {
      fs.writeFileSync(path.join(dirA, "out.txt"), "a", "utf8");
      return { code: 0, output: "fait" };
    },
    async () => ({ code: 0, output: proposal }), // analyze B
    async () => {
      fs.writeFileSync(path.join(dirB, "out.txt"), "b", "utf8");
      return { code: 0, output: "fait" };
    },
  ]);
  const teamService = createTeamService(baseDeps({ getProjectDir: () => currentDir, stateFile, runOnce }));
  const reportService = createReportService({ teamService });

  const pA = await teamService.analyze({ goal: "objectif A" });
  const { runId: runIdA } = teamService.start({ proposalId: pA.proposalId });
  await settle();

  currentDir = dirB;
  const pB = await teamService.analyze({ goal: "objectif B" });
  const { runId: runIdB } = teamService.start({ proposalId: pB.proposalId });
  await settle();

  currentDir = dirA;
  const reportsA = reportService.listReports();
  assert.equal(reportsA.length, 1);
  assert.equal(reportsA[0].runId, runIdA);
  assert.equal(reportsA[0].projectId, projectIdFor(dirA));
  assert.ok(reportService.getReport(runIdA));
  throwsWithCode(() => reportService.getReport(runIdB), "RUN_NOT_FOUND");

  currentDir = dirB;
  const reportsB = reportService.listReports();
  assert.equal(reportsB.length, 1);
  assert.equal(reportsB[0].runId, runIdB);
  throwsWithCode(() => reportService.getReport(runIdA), "RUN_NOT_FOUND");
});

// --- Agregation tasks / duration / agents -----------------------------------

test("getReport : agregation tasks (total/completed/failed/blocked) et duree correctes", async () => {
  const projectDir = tempProjectDir();
  const proposal = JSON.stringify({
    complexity: "complex",
    agents: [
      { id: "a1", role: "backend", provider: "codex" },
      { id: "a2", role: "qa", provider: "claude" },
    ],
    tasks: [
      { id: "t1", title: "Ecrire A", assignedAgentId: "a1", dependencies: [], files: ["a.txt"], taskType: "create" },
      { id: "t2", title: "Ecrire B (echoue)", assignedAgentId: "a1", dependencies: [], files: ["b.txt"], taskType: "create" },
    ],
  });
  const runOnce = makeQueuedRunOnce([
    async () => ({ code: 0, output: proposal }),
    async () => {
      fs.writeFileSync(path.join(projectDir, "a.txt"), "x", "utf8");
      return { code: 0, output: "ok" };
    },
    async () => ({ code: 1, output: "erreur" }), // t2 echoue reellement
  ]);
  const teamService = createTeamService(baseDeps({ projectDir, runOnce }));
  const reportService = createReportService({ teamService });
  const p = await teamService.analyze({ goal: "deux taches" });
  const { runId } = teamService.start({ proposalId: p.proposalId });
  await settle();

  const report = reportService.getReport(runId);
  assert.equal(report.tasks.total, 2);
  assert.equal(report.tasks.completed, 1);
  assert.equal(report.tasks.failed, 1);
  assert.equal(report.tasks.blocked, 0);
  assert.equal(report.tasks.items.length, 2);
  const t1 = report.tasks.items.find((t) => t.title === "Ecrire A");
  assert.equal(t1.status, "completed");
  assert.equal(t1.role, "backend");
  assert.equal(t1.provider, "codex");

  assert.equal(typeof report.durationMs, "number");
  assert.ok(report.durationMs >= 0);

  assert.equal(report.team.length, 2);
  const backendAgent = report.team.find((a) => a.role === "backend");
  assert.equal(backendAgent.provider, "codex");
  assert.deepEqual(backendAgent.failoverEvents, []);
});

test("getReport : duree null (jamais inventee) quand startedAt/completedAt manquent sur un vieux run", async () => {
  const projectDir = tempProjectDir();
  const stateFile = tempStateFile();
  const projectId = projectIdFor(projectDir);
  const oldState = persistence.defaultState();
  oldState.runs.push({
    id: "run-sans-dates",
    projectId,
    goal: "vieux run incomplet",
    status: "stopped",
    createdAt: "2025-01-01T00:00:00.000Z",
    startedAt: null,
    completedAt: null,
    remediationCycles: 0,
  });
  persistence.saveState(oldState, stateFile);

  const teamService = createTeamService(baseDeps({ projectDir, stateFile, runOnce: makeQueuedRunOnce([]) }));
  teamService.init();
  const reportService = createReportService({ teamService });

  const report = reportService.getReport("run-sans-dates");
  assert.equal(report.durationMs, null);
});

// --- QA & Reviews -------------------------------------------------------------

test("getReport : QA distingue checks non disponible (jamais execute) de checks reellement vides", async () => {
  const projectDir = tempProjectDir();
  const proposal = JSON.stringify({
    complexity: "complex",
    agents: [
      { id: "a1", role: "backend", provider: "codex" },
      { id: "a2", role: "qa", provider: "claude" },
    ],
    tasks: [
      { id: "t1", title: "Creer", assignedAgentId: "a1", dependencies: [], files: ["a.txt"], taskType: "create" },
      { id: "t2", title: "Verifier", assignedAgentId: "a2", dependencies: ["t1"], files: [], taskType: "verify" },
    ],
  });
  const runOnce = makeQueuedRunOnce([
    async () => ({ code: 0, output: proposal }),
    async () => {
      fs.writeFileSync(path.join(projectDir, "a.txt"), "x", "utf8");
      return { code: 0, output: "ok" };
    },
    async () => ({ code: 0, output: '{"taskResult":{"verdict":"passed","summary":"ok.","checks":[]}}' }),
  ]);
  const teamService = createTeamService(baseDeps({ projectDir, runOnce }));
  const reportService = createReportService({ teamService });
  const p = await teamService.analyze({ goal: "avec QA" });
  const { runId } = teamService.start({ proposalId: p.proposalId });
  await settle();

  const report = reportService.getReport(runId);
  const createTask = report.qa.tasks.find((t) => t.title === "Creer");
  assert.equal(createTask, undefined, "une tache create/modify sans acceptanceCriteria n'est pas une tache QA");
  const qaTask = report.qa.tasks.find((t) => t.title === "Verifier");
  assert.ok(qaTask, "la tache verify doit apparaitre dans qa.tasks");
  assert.equal(qaTask.resultAvailable, true);
  assert.equal(qaTask.passed, true);
  assert.deepEqual(qaTask.checks, []); // disponible ET reellement vide — jamais confondu avec "non disponible"
});

test("getReport : QA checks = null (non disponible) pour une tache jamais executee", async () => {
  const projectDir = tempProjectDir();
  const stateFile = tempStateFile();
  const projectId = projectIdFor(projectDir);
  const oldState = persistence.defaultState();
  oldState.runs.push({
    id: "run-qa-non-execute",
    projectId,
    goal: "run avec tache QA jamais lancee",
    status: "stopped",
    createdAt: "2025-01-01T00:00:00.000Z",
    startedAt: "2025-01-01T00:00:00.000Z",
    completedAt: "2025-01-01T00:01:00.000Z",
    remediationCycles: 0,
  });
  oldState.agents.push({
    id: "agent-qa",
    runId: "run-qa-non-execute",
    projectId,
    role: "qa",
    provider: "claude",
    permissions: ["Read", "Bash"],
    status: "stopped",
    currentTaskId: null,
    history: [],
    createdAt: "2025-01-01T00:00:00.000Z",
    disabledAt: "2025-01-01T00:01:00.000Z",
  });
  oldState.tasks.push({
    id: "task-qa-jamais-lancee",
    runId: "run-qa-non-execute",
    title: "Verification jamais lancee",
    description: "",
    assignedAgentId: "agent-qa",
    provider: "claude",
    status: "pending",
    taskType: "verify",
    dependencies: [],
    files: [],
    acceptanceCriteria: [],
    result: null,
    usage: null,
    usageByProvider: { claude: null, codex: null },
    failoverCount: 0,
    reviewCount: 0,
    maxReviewRounds: 2,
    createdAt: "2025-01-01T00:00:00.000Z",
    startedAt: null,
    completedAt: null,
  });
  persistence.saveState(oldState, stateFile);

  const teamService = createTeamService(baseDeps({ projectDir, stateFile, runOnce: makeQueuedRunOnce([]) }));
  teamService.init();
  const reportService = createReportService({ teamService });

  const report = reportService.getReport("run-qa-non-execute");
  const qaTask = report.qa.tasks[0];
  assert.equal(qaTask.resultAvailable, false);
  assert.equal(qaTask.passed, null);
  assert.equal(qaTask.checks, null); // jamais [] : "non disponible" != "disponible et vide"
});

// --- Human review -------------------------------------------------------------

test("getReport : humanReview.required=false et reason=null quand aucune revue n'a ete demandee", async () => {
  const projectDir = tempProjectDir();
  const proposal = buildSingleTaskProposal({ files: ["out.txt"] });
  const runOnce = makeQueuedRunOnce([
    async () => ({ code: 0, output: proposal }),
    async () => {
      fs.writeFileSync(path.join(projectDir, "out.txt"), "x", "utf8");
      return { code: 0, output: "ok" };
    },
  ]);
  const teamService = createTeamService(baseDeps({ projectDir, runOnce }));
  const reportService = createReportService({ teamService });
  const p = await teamService.analyze({ goal: "run simple" });
  const { runId } = teamService.start({ proposalId: p.proposalId });
  await settle();

  const report = reportService.getReport(runId);
  assert.equal(report.humanReview.required, false);
  assert.equal(report.humanReview.reason, null);
});

test("getReport : humanReview.required=true avec la raison structuree quand une revue humaine a ete demandee", async () => {
  const projectDir = tempProjectDir();
  // taskType "modify" sans permission d'ecriture -> escalade directe possible,
  // mais le chemin le plus simple et deja teste ailleurs est : verdict QA
  // "failed" SANS issues[] -> maybeFinishRun conclut le run en "failed", pas
  // "needs_human_review". Le chemin fiable et deja couvert par
  // teamService.test.js est le plafond de remediation atteint : on force
  // remediationCycles au max via un vieux run injecte, puis un verdict
  // "failed" avec issues declenche directement escalateToHumanReview.
  const stateFile = tempStateFile();
  const projectId = projectIdFor(projectDir);
  const proposal = JSON.stringify({
    complexity: "simple",
    agents: [{ id: "a1", role: "backend", provider: "codex" }],
    tasks: [
      {
        id: "t1",
        title: "Verifier",
        assignedAgentId: "a1",
        dependencies: [],
        files: [],
        taskType: "verify",
      },
    ],
  });
  const runOnce = makeQueuedRunOnce([
    async () => ({ code: 0, output: proposal }),
    async () =>
      ({
        code: 0,
        output: JSON.stringify({
          taskResult: {
            verdict: "failed",
            summary: "probleme",
            checks: [],
            issues: [{ id: "i1", description: "fichier casse", files: ["inconnu.txt"] }],
          },
        }),
      }),
  ]);
  const teamService = createTeamService(baseDeps({ projectDir, stateFile, runOnce }));
  const reportService = createReportService({ teamService });
  const p = await teamService.analyze({ goal: "declenche une revue humaine" });
  const { runId } = teamService.start({ proposalId: p.proposalId });
  await settle();

  assert.equal(teamService.getState().run.status, "needs_human_review");
  const report = reportService.getReport(runId);
  assert.equal(report.humanReview.required, true);
  assert.ok(typeof report.humanReview.reason === "string" && report.humanReview.reason.length > 0);
});

// --- Remediation ----------------------------------------------------------

test("getReport : remediation.cyclesUsed=null (jamais 0 invente) quand le champ n'existe pas sur un vieux run", async () => {
  const projectDir = tempProjectDir();
  const stateFile = tempStateFile();
  const projectId = projectIdFor(projectDir);
  const oldState = persistence.defaultState();
  oldState.runs.push({
    id: "run-sans-remediation",
    projectId,
    goal: "vieux run d'avant P1.2",
    status: "done",
    createdAt: "2025-01-01T00:00:00.000Z",
    startedAt: "2025-01-01T00:00:00.000Z",
    completedAt: "2025-01-01T00:01:00.000Z",
    // pas de remediationCycles du tout
  });
  persistence.saveState(oldState, stateFile);

  const teamService = createTeamService(baseDeps({ projectDir, stateFile, runOnce: makeQueuedRunOnce([]) }));
  teamService.init();
  const reportService = createReportService({ teamService });

  const report = reportService.getReport("run-sans-remediation");
  assert.equal(report.remediation.cyclesUsed, null);
  assert.deepEqual(report.remediation.events, []);
});

// --- Provider failover ------------------------------------------------------

test("getReport : failovers[] vide quand aucune bascule n'a eu lieu", async () => {
  const projectDir = tempProjectDir();
  const proposal = buildSingleTaskProposal({ files: ["out.txt"] });
  const runOnce = makeQueuedRunOnce([
    async () => ({ code: 0, output: proposal }),
    async () => {
      fs.writeFileSync(path.join(projectDir, "out.txt"), "x", "utf8");
      return { code: 0, output: "ok" };
    },
  ]);
  const teamService = createTeamService(baseDeps({ projectDir, runOnce }));
  const reportService = createReportService({ teamService });
  const p = await teamService.analyze({ goal: "sans incident" });
  const { runId } = teamService.start({ proposalId: p.proposalId });
  await settle();

  const report = reportService.getReport(runId);
  assert.deepEqual(report.failovers, []);
});

test("getReport : failovers[] porte fromProvider/toProvider/category/attempt depuis l'evenement structure reel", async () => {
  const projectDir = tempProjectDir();
  const proposal = buildSingleTaskProposal({ role: "backend", provider: "claude", files: ["out.txt"] });
  const runOnce = makeQueuedRunOnce([
    async () => ({ code: 0, output: proposal }),
    async () => ({ code: -1, output: "", error: "spawn ENOENT" }), // incident sur claude
    async () => {
      fs.writeFileSync(path.join(projectDir, "out.txt"), "x", "utf8");
      return { code: 0, output: "ok" };
    }, // reussite sur codex apres bascule
  ]);
  const teamService = createTeamService(baseDeps({ projectDir, runOnce }));
  const reportService = createReportService({ teamService });
  const p = await teamService.analyze({ goal: "avec incident provider" });
  const { runId } = teamService.start({ proposalId: p.proposalId });
  await settle(20);

  const report = reportService.getReport(runId);
  assert.equal(report.failovers.length, 1);
  const fo = report.failovers[0];
  assert.equal(fo.fromProvider, "claude");
  assert.equal(fo.toProvider, "codex");
  assert.equal(fo.category, "provider_unavailable");
  assert.equal(fo.attempt, 1);

  const agent = report.team.find((a) => a.role === "backend");
  assert.equal(agent.provider, "codex"); // valeur courante, factuelle
  assert.equal(agent.failoverEvents.length, 1);
  assert.equal(agent.failoverEvents[0].fromProvider, "claude");
});

// --- Usage --------------------------------------------------------------------

test("getReport : usage par provider — disponible avec le total reel quand le tracking fonctionne", async () => {
  const projectDir = tempProjectDir();
  const proposal = buildSingleTaskProposal({ role: "backend", provider: "codex", files: ["out.txt"] });
  const runOnce = makeQueuedRunOnce([
    async () => ({ code: 0, output: proposal }),
    async () => {
      fs.writeFileSync(path.join(projectDir, "out.txt"), "x", "utf8");
      return { code: 0, output: "ok" };
    },
  ]);
  const usageTracker = makeFakeUsageTracker([{ codex: { input: 70, output: 15, cached: 3, reasoning: 2 } }]);
  const teamService = createTeamService(
    baseDeps({ projectDir, runOnce, scanUsage: usageTracker.scanUsage, getUsageSnapshot: usageTracker.getUsageSnapshot })
  );
  const reportService = createReportService({ teamService });
  const p = await teamService.analyze({ goal: "avec usage" });
  const { runId } = teamService.start({ proposalId: p.proposalId });
  await settle();

  const report = reportService.getReport(runId);
  assert.equal(report.usage.codex.available, true);
  assert.equal(report.usage.codex.tokens, 90); // 70+15+3+2
  // Claude jamais implique dans ce run : 0 reel, prouve par l'absence totale
  // de tache/agent claude — jamais confondu avec "non disponible".
  assert.equal(report.usage.claude.available, true);
  assert.equal(report.usage.claude.tokens, 0);
  assert.equal(report.usage.total.available, true);
  assert.equal(report.usage.total.tokens, 90);
  assert.equal(report.usage.attributionOnly, true);
});

test("getReport : usage non disponible (jamais 0) quand le provider a ete implique sans tracking fiable", async () => {
  const projectDir = tempProjectDir();
  const proposal = buildSingleTaskProposal({ role: "backend", provider: "codex", files: ["out.txt"] });
  const runOnce = makeQueuedRunOnce([
    async () => ({ code: 0, output: proposal }),
    async () => {
      fs.writeFileSync(path.join(projectDir, "out.txt"), "x", "utf8");
      return { code: 0, output: "ok" };
    },
  ]);
  // Ni scanUsage ni getUsageSnapshot injectes : deps par defaut (no-op),
  // meme situation qu'un run reel dont la lecture des logs CLI a echoue.
  const teamService = createTeamService(baseDeps({ projectDir, runOnce }));
  const reportService = createReportService({ teamService });
  const p = await teamService.analyze({ goal: "sans tracking" });
  const { runId } = teamService.start({ proposalId: p.proposalId });
  await settle();

  const report = reportService.getReport(runId);
  assert.equal(report.tasks.completed, 1); // la tache a bien reellement execute
  assert.equal(report.usage.codex.available, false);
  assert.equal(report.usage.codex.tokens, null); // jamais 0
  assert.equal(report.usage.total.available, false);
  assert.equal(report.usage.total.tokens, null);
});

// --- Timeline -----------------------------------------------------------------

test("getReport : timeline triee chronologiquement, avec les messages de decision verbatim", async () => {
  const projectDir = tempProjectDir();
  const proposal = buildSingleTaskProposal({ files: ["out.txt"] });
  const runOnce = makeQueuedRunOnce([
    async () => ({ code: 0, output: proposal }),
    async () => {
      fs.writeFileSync(path.join(projectDir, "out.txt"), "x", "utf8");
      return { code: 0, output: "ok" };
    },
  ]);
  const teamService = createTeamService(baseDeps({ projectDir, runOnce }));
  const reportService = createReportService({ teamService });
  const p = await teamService.analyze({ goal: "pour la timeline" });
  const { runId } = teamService.start({ proposalId: p.proposalId });
  await settle();

  const report = reportService.getReport(runId);
  assert.ok(report.timeline.length > 0);
  for (let i = 1; i < report.timeline.length; i++) {
    assert.ok(report.timeline[i].time >= report.timeline[i - 1].time, "timeline doit etre triee par temps croissant");
  }
  assert.ok(report.timeline.some((e) => e.type === "agent_created"));
  assert.ok(report.timeline.some((e) => e.type === "task_completed"));
  const decisionEntry = report.timeline.find((e) => e.type === "decision");
  assert.ok(decisionEntry && typeof decisionEntry.message === "string" && decisionEntry.message.length > 0);
});

test("getReport : timelineMayBeIncomplete=false pour un run normal (agent_created present)", async () => {
  const projectDir = tempProjectDir();
  const proposal = buildSingleTaskProposal({ files: ["out.txt"] });
  const runOnce = makeQueuedRunOnce([
    async () => ({ code: 0, output: proposal }),
    async () => {
      fs.writeFileSync(path.join(projectDir, "out.txt"), "x", "utf8");
      return { code: 0, output: "ok" };
    },
  ]);
  const teamService = createTeamService(baseDeps({ projectDir, runOnce }));
  const reportService = createReportService({ teamService });
  const p = await teamService.analyze({ goal: "timeline complete" });
  const { runId } = teamService.start({ proposalId: p.proposalId });
  await settle();

  assert.equal(reportService.getReport(runId).timelineMayBeIncomplete, false);
});

test("getReport : timelineMayBeIncomplete=true quand un run a des agents mais aucun evenement agent_created (preuve d'eviction/historique pre-journal)", async () => {
  const projectDir = tempProjectDir();
  const stateFile = tempStateFile();
  const projectId = projectIdFor(projectDir);
  const oldState = persistence.defaultState();
  oldState.runs.push({
    id: "run-timeline-tronquee",
    projectId,
    goal: "vieux run sans journal",
    status: "done",
    createdAt: "2025-01-01T00:00:00.000Z",
    startedAt: "2025-01-01T00:00:00.000Z",
    completedAt: "2025-01-01T00:01:00.000Z",
    remediationCycles: 0,
  });
  oldState.agents.push({
    id: "agent-sans-journal",
    runId: "run-timeline-tronquee",
    projectId,
    role: "backend",
    provider: "claude",
    permissions: ["Read", "Write", "Edit", "Bash"],
    status: "idle",
    currentTaskId: null,
    history: [],
    createdAt: "2025-01-01T00:00:00.000Z",
    disabledAt: null,
  });
  // oldState.decisions reste vide : aucun agent_created pour ce run.
  persistence.saveState(oldState, stateFile);

  const teamService = createTeamService(baseDeps({ projectDir, stateFile, runOnce: makeQueuedRunOnce([]) }));
  teamService.init();
  const reportService = createReportService({ teamService });

  const report = reportService.getReport("run-timeline-tronquee");
  assert.equal(report.timelineMayBeIncomplete, true);
  assert.deepEqual(report.timeline, []);
});
