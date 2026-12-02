// test/teamServiceAnalyzeConcurrency.test.js — Correctif 2 : verrou
// autoritaire par projectId dans orchestrator/teamService.js:analyze()
// (voir analysisInProgressByProject). Aucun test ici n'invoque reellement
// claude/codex : runOnce/checkClaudeAuth/checkCodexAuth sont toujours des
// mocks, et getProjectDir pointe sur un dossier temporaire jamais le
// dossier reel de l'utilisateur -- meme discipline que test/teamService.test.js
// et test/teamServiceEventAttribution.test.js (fichier autonome, memes
// helpers locaux dupliques par convention etablie dans ce depot, voir leurs
// entetes respectives).
//
// Fichier AUTONOME par choix explicite du perimetre du correctif (seuls
// orchestrator/teamService.js, server.js, public/app.js et ce fichier sont
// autorises) : aucun test existant n'est modifie ni partage.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");

const { createTeamService } = require("../orchestrator/teamService");
const decisions = require("../orchestrator/decisions");
const fileLocks = require("../orchestrator/fileLocks");

function tempProjectDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "team-svc-concurrency-project-"));
}
function tempStateFile() {
  return path.join(os.tmpdir(), `team-svc-concurrency-state-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.json`);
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

// apiError() met le code dans err.apiCode (voir orchestrator/teamService.js) —
// verifie le CODE, jamais une correspondance de texte fragile, meme principe
// que test/teamService.test.js.
async function rejectsWithCode(promise, code) {
  await assert.rejects(promise, (err) => {
    assert.equal(err.apiCode, code, `attendu code=${code}, recu code=${err.apiCode} (message: ${err.message})`);
    return true;
  });
}

function deferred() {
  let resolve;
  const promise = new Promise((res) => (resolve = res));
  return { promise, resolve };
}

const SIMPLE_PROPOSAL = JSON.stringify({
  complexity: "simple",
  reason: "Une seule tache suffit pour cet objectif.",
  agents: [{ id: "a1", role: "backend", provider: "codex", objective: "Ecrire le fichier" }],
  tasks: [{ id: "t1", title: "Ecrire out.txt", assignedAgentId: "a1", dependencies: [], files: ["out.txt"] }],
});

const COMPLEX_PROPOSAL = JSON.stringify({
  complexity: "complex",
  reason: "Plusieurs competences necessaires.",
  agents: [
    { id: "a1", role: "backend", provider: "codex", objective: "API" },
    { id: "a2", role: "frontend", provider: "claude", objective: "UI" },
  ],
  tasks: [
    { id: "t1", title: "API", assignedAgentId: "a1", dependencies: [], files: ["api.js"] },
    { id: "t2", title: "UI", assignedAgentId: "a2", dependencies: [], files: ["ui.js"] },
  ],
});

test.beforeEach(() => {
  decisions.clearAll();
  fileLocks.clearAll();
});

// --- Test A : concurrence reelle sur le MEME projet -------------------------
// Chevauchement garanti par synchronisation explicite (deferred), jamais par
// un delai arbitraire : le 2e analyze() n'est lance qu'apres confirmation que
// le 1er a reellement atteint runOnce (donc deja franchi l'acquisition du
// verrou), et le verrou doit rejeter le 2e AVANT tout second appel runOnce.

test("analyze : un 2e appel sur le MEME projet, lance pendant que le 1er est encore en vol, est rejete TEAM_ANALYSIS_IN_PROGRESS -- jamais un 2e appel runOnce, le 1er aboutit normalement", async () => {
  const { promise: runOnceEntered, resolve: signalRunOnceEntered } = deferred();
  const { promise: releaseFirst, resolve: releaseFirstRunOnce } = deferred();
  let runOnceCallCount = 0;

  const runOnce = async () => {
    runOnceCallCount += 1;
    if (runOnceCallCount === 1) {
      signalRunOnceEntered();
      await releaseFirst;
      return { code: 0, output: SIMPLE_PROPOSAL };
    }
    throw new Error(`runOnce appele ${runOnceCallCount} fois : un 2e appel ne doit JAMAIS survenir pour une analyse rejetee par le verrou`);
  };

  const service = createTeamService(baseDeps({ runOnce }));

  const p1 = service.analyze({ goal: "premier objectif" });
  await runOnceEntered; // preuve que p1 a deja acquis le verrou ET appele runOnce (bloque dedans)

  const p2 = service.analyze({ goal: "deuxieme objectif, concurrent" });
  await rejectsWithCode(p2, "TEAM_ANALYSIS_IN_PROGRESS");

  releaseFirstRunOnce();
  const result1 = await p1;

  assert.ok(result1.proposalId, "la 1ere analyse doit aboutir normalement malgre la tentative concurrente");
  assert.equal(result1.proposal.complexity, "simple");
  assert.equal(runOnceCallCount, 1, "runOnce ne doit avoir ete appele qu'une seule fois -- la 2e analyse n'a jamais declenche le moindre appel LLM");
});

// --- Test B : liberation du verrou apres chaque issue -----------------------
// Dans chaque cas : la 1ere analyse se termine (succes ou rejet), puis une 2e
// analyse IMMEDIATE sur le MEME projet ne doit jamais etre bloquee par
// TEAM_ANALYSIS_IN_PROGRESS -- le verrou doit avoir ete leve dans le finally,
// quelle que soit l'issue de la 1ere.

test("analyze : le verrou est libere apres un SUCCES -- une 2e analyse immediate sur le meme projet reussit", async () => {
  let call = 0;
  const runOnce = async () => {
    call += 1;
    return { code: 0, output: SIMPLE_PROPOSAL };
  };
  const service = createTeamService(baseDeps({ runOnce }));

  const first = await service.analyze({ goal: "premier objectif" });
  assert.ok(first.proposalId);

  const second = await service.analyze({ goal: "deuxieme objectif" });
  assert.ok(second.proposalId, "le verrou ne doit plus etre tenu apres un succes");
  assert.equal(call, 2);
});

test("analyze : le verrou est libere apres INVALID_PLAN -- une 2e analyse immediate sur le meme projet reussit", async () => {
  let call = 0;
  const runOnce = async () => {
    call += 1;
    return call === 1 ? { code: 0, output: "je n'ai pas compris la consigne" } : { code: 0, output: SIMPLE_PROPOSAL };
  };
  const service = createTeamService(baseDeps({ runOnce }));

  await rejectsWithCode(service.analyze({ goal: "premier objectif" }), "INVALID_PLAN");

  const second = await service.analyze({ goal: "deuxieme objectif" });
  assert.ok(second.proposalId, "le verrou ne doit plus etre tenu apres un INVALID_PLAN");
});

test("analyze : le verrou est libere apres PROVIDER_UNAVAILABLE -- une 2e analyse immediate sur le meme projet reussit", async () => {
  let authCallCount = 0;
  const checkClaudeAuth = async () => {
    authCallCount += 1;
    return { connected: authCallCount > 1 }; // 1er appel : non connecte. 2e+ : connecte.
  };
  const runOnce = async () => ({ code: 0, output: SIMPLE_PROPOSAL });
  const service = createTeamService(baseDeps({ runOnce, checkClaudeAuth }));

  await rejectsWithCode(service.analyze({ goal: "premier objectif" }), "PROVIDER_UNAVAILABLE");

  const second = await service.analyze({ goal: "deuxieme objectif" });
  assert.ok(second.proposalId, "le verrou ne doit plus etre tenu apres un PROVIDER_UNAVAILABLE");
});

test("analyze : le verrou est libere apres ANALYSIS_STOPPED -- une 2e analyse immediate sur le meme projet reussit (non-regression du comportement Stop-All deja protege ailleurs)", async () => {
  let call = 0;
  const runOnce = async () => {
    call += 1;
    return call === 1 ? { code: -1, output: "", stoppedByUser: true } : { code: 0, output: SIMPLE_PROPOSAL };
  };
  const service = createTeamService(baseDeps({ runOnce }));

  await rejectsWithCode(service.analyze({ goal: "premier objectif" }), "ANALYSIS_STOPPED");

  const second = await service.analyze({ goal: "deuxieme objectif" });
  assert.ok(second.proposalId, "le verrou ne doit plus etre tenu apres un ANALYSIS_STOPPED");
});

// --- Test C : projets independants ------------------------------------------
// Deux projectId DISTINCTS sur le MEME service ne doivent jamais se bloquer
// l'un l'autre, meme si les 2 analyses sont lancees avant que la 1ere ne soit
// resolue, et meme si elles partagent le meme provider (le dispatcher serialise
// alors les appels runOnce -- comportement PRE-EXISTANT, independant du
// verrou -- mais les deux analyses doivent neanmoins aboutir).

test("analyze : deux projets DIFFERENTS en vol simultanement n'interferent jamais (aucun TEAM_ANALYSIS_IN_PROGRESS croise), meme serialises sur le meme provider", async () => {
  const dirA = tempProjectDir();
  const dirB = tempProjectDir();
  const projectDirsInCallOrder = [dirA, dirB];
  let getProjectDirCallCount = 0;
  const getProjectDir = () => projectDirsInCallOrder[getProjectDirCallCount++];

  let runOnceCallCount = 0;
  const runOnce = async () => {
    runOnceCallCount += 1;
    return runOnceCallCount === 1 ? { code: 0, output: SIMPLE_PROPOSAL } : { code: 0, output: COMPLEX_PROPOSAL };
  };

  const service = createTeamService(baseDeps({ getProjectDir, runOnce }));

  // Les deux premieres lignes synchrones de analyze() (jusqu'a l'await
  // checkClaudeAuth()) s'executent avant tout retour a l'appelant : p1
  // consomme donc le 1er getProjectDir() (dirA), p2 le 2e (dirB).
  const p1 = service.analyze({ goal: "objectif projet A", plannerProvider: "claude" });
  const p2 = service.analyze({ goal: "objectif projet B", plannerProvider: "claude" });

  const [r1, r2] = await Promise.all([p1, p2]);

  assert.ok(r1.proposalId);
  assert.ok(r2.proposalId);
  assert.notEqual(r1.projectId, r2.projectId, "sanity check du mock : les 2 analyses doivent bien porter sur 2 projectId distincts");
});

// --- Test E : interface utilisateur (verification STRUCTURELLE, meme
// discipline que test/teamProposalScroll.test.js -- ce depot n'a aucun
// harnais DOM/navigateur pour public/app.js, voir test/timelineModeUi.test.js
// entete) ------------------------------------------------------------------

const appJsSource = fs.readFileSync(path.join(__dirname, "..", "public", "app.js"), "utf8");

function extractFunctionBody(source, signature) {
  const start = source.indexOf(signature);
  assert.ok(start >= 0, `signature introuvable dans app.js: ${signature}`);
  const braceStart = source.indexOf("{", start);
  assert.ok(braceStart >= 0, `accolade ouvrante introuvable pour: ${signature}`);
  const closeMatch = source.slice(braceStart).match(/\n\}/);
  assert.ok(closeMatch, `fermeture de fonction introuvable pour: ${signature}`);
  const end = braceStart + closeMatch.index + closeMatch[0].length;
  return source.slice(start, end);
}

test("teamAnalysisInFlight existe, initialise a false, declare au niveau module", () => {
  assert.match(appJsSource, /let teamAnalysisInFlight = false;/);
});

test("renderTeamState() desactive teamAnalyzeBtn si runLocksComposer OU teamAnalysisInFlight (jamais runLocksComposer seul)", () => {
  const renderTeamStateBody = extractFunctionBody(appJsSource, "function renderTeamState(state) {");
  assert.match(
    renderTeamStateBody,
    /teamAnalyzeBtn\.disabled\s*=\s*runLocksComposer\s*\|\|\s*teamAnalysisInFlight;/,
    "renderTeamState doit desactiver le bouton des que teamAnalysisInFlight est vrai, meme si runLocksComposer est faux"
  );
});

test("le handler de clic positionne teamAnalysisInFlight=true avant le fetch (donc avant tout await permettant une reentree) et teamAnalysisInFlight=false dans le finally", () => {
  const clickHandlerStart = appJsSource.indexOf('teamAnalyzeBtn.addEventListener("click"');
  assert.ok(clickHandlerStart >= 0, "le handler de clic de teamAnalyzeBtn doit exister");
  const braceStart = appJsSource.indexOf("{", appJsSource.indexOf("=>", clickHandlerStart));
  const closeMatch = appJsSource.slice(braceStart).match(/\n\}\);/);
  assert.ok(closeMatch, "fermeture du handler de clic introuvable");
  const handlerBody = appJsSource.slice(clickHandlerStart, braceStart + closeMatch.index + closeMatch[0].length);

  const trueIndex = handlerBody.indexOf("teamAnalysisInFlight = true;");
  const fetchIndex = handlerBody.indexOf('fetch("/api/team/analyze"');
  const finallyIndex = handlerBody.indexOf("} finally {");
  const falseIndex = handlerBody.indexOf("teamAnalysisInFlight = false;");

  assert.ok(trueIndex >= 0, "teamAnalysisInFlight = true; doit etre pose dans le handler de clic");
  assert.ok(fetchIndex >= 0, "l'appel fetch /api/team/analyze doit exister dans le handler");
  assert.ok(trueIndex < fetchIndex, "teamAnalysisInFlight doit passer a true AVANT le fetch (avant tout await de reentree)");

  assert.ok(falseIndex >= 0, "teamAnalysisInFlight = false; doit etre pose dans le finally");
  assert.ok(finallyIndex >= 0 && falseIndex > finallyIndex, "la remise a false doit se trouver DANS le bloc finally");
});

test("le Correctif 1 (defilement automatique) n'est pas touche : lastRenderedProposalId et le garde scrollIntoView restent presents tels quels", () => {
  assert.match(appJsSource, /let lastRenderedProposalId = null;/);
  const renderTeamProposalBody = extractFunctionBody(appJsSource, "function renderTeamProposal(proposalId, proposal) {");
  assert.match(renderTeamProposalBody, /teamProposalSection\.scrollIntoView\(/);
  assert.match(renderTeamProposalBody, /if\s*\(\s*proposalId\s*!==\s*lastRenderedProposalId\s*&&\s*!modeViews\.team\.hidden\s*\)\s*\{/);
});
