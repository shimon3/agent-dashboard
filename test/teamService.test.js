// Aucun test ici n'invoque reellement claude/codex : runOnce/checkClaudeAuth/
// checkCodexAuth sont toujours des mocks. Le dossier de projet est un VRAI
// depot Git temporaire avec un commit initial (jamais le dossier reel de
// l'utilisateur) — necessaire depuis P1.5B : une tache mutative (create/
// modify) declenche desormais une vraie isolation par worktree
// (orchestrator/worktreeService.js), qui exige un repo Git valide. Les
// quelques tests qui verifient SPECIFIQUEMENT le comportement non-Git/dirty
// utilisent un dossier dedie, jamais tempProjectDir().
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const { spawnSync } = require("node:child_process");

const { createTeamService, projectIdFor, ACTIVE_RUN_STATUSES } = require("../orchestrator/teamService");
const decisions = require("../orchestrator/decisions");
const fileLocks = require("../orchestrator/fileLocks");
const workspaceService = require("../orchestrator/workspaceService");
const worktreeService = require("../orchestrator/worktreeService");

const tick = () => new Promise((r) => setImmediate(r));
async function settle(times = 3) {
  for (let i = 0; i < times; i++) await tick();
}

function git(args, cwd) {
  const res = spawnSync("git", args, { cwd, encoding: "utf8" });
  return { code: res.status, stdout: (res.stdout || "").trim(), stderr: (res.stderr || "").trim() };
}

// Depot Git reel minimal + un commit initial (necessaire pour qu'un worktree
// puisse etre cree) — identite Git locale au depot, jamais globale, pour ne
// jamais dependre/modifier la configuration Git de la machine qui execute
// les tests (meme principe que test/worktreeService.test.js).
function initGitRepo(dir) {
  git(["init", "-q"], dir);
  git(["config", "user.email", "test@example.com"], dir);
  git(["config", "user.name", "Test"], dir);
  fs.writeFileSync(path.join(dir, ".gitkeep"), "", "utf8");
  git(["add", "."], dir);
  git(["commit", "-q", "-m", "initial"], dir);
  return dir;
}

// apiError() met le code dans err.apiCode, pas dans le texte du message
// (server.js s'en sert separement pour construire {ok:false, code, message})
// : ces helpers verifient le CODE, pas une correspondance de texte fragile.
function throwsWithCode(fn, code) {
  assert.throws(fn, (err) => {
    assert.equal(err.apiCode, code, `attendu code=${code}, recu code=${err.apiCode} (message: ${err.message})`);
    return true;
  });
}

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

// Dossier temporaire simple (PAS un depot Git) : suffisant pour la quasi
// totalite des tests, qui utilisent desormais le FAUX worktreeService par
// defaut (voir fakeWorktreeService plus bas) — celui-ci ne touche jamais au
// disque ni a un vrai `git`, exactement comme runOnce/scanUsage sont deja
// mockes ailleurs dans ce fichier. Seuls les tests P1.5B dedies a
// l'integration Git REELLE (voir la section "P1.5B : worktrees" en bas de
// fichier) utilisent tempGitProjectDir()/tempNonGitProjectDir() ci-dessous.
function tempProjectDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "team-svc-project-"));
}

// Vrai depot Git avec un commit initial — reserve aux tests P1.5B qui
// exercent reellement orchestrator/worktreeService.js (pas le faux).
function tempGitProjectDir() {
  return initGitRepo(fs.mkdtempSync(path.join(os.tmpdir(), "team-svc-git-project-")));
}

// Dossier temporaire SANS depot Git — reserve aux tests P1.5B qui verifient
// specifiquement ce comportement (une tache mutative dans un dossier non-Git
// est bloquee, jamais executee en repli silencieux) avec le VRAI worktreeService.
function tempNonGitProjectDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "team-svc-nongit-"));
}

// Faux worktreeService (voir orchestrator/worktreeService.js pour l'API
// reelle) : utilise par DEFAUT dans baseDeps() pour que les ~90 tests
// P0-P1.4 deja existants, qui creent des taches mutatives comme simple
// scaffolding pour tester autre chose, continuent de s'executer de facon
// PUREMENT synchrone/microtache — jamais un vrai `git` spawn qui rendrait le
// nombre fixe de settle(N) ticks existant non fiable. Le "worktree" cree est
// litteralement `projectDir` lui-meme : tout ce que les anciens tests
// verifient deja sur le disque (fichiers crees/modifies dans projectDir)
// continue de fonctionner sans aucune adaptation. Les tests P1.5B dedies a
// l'integration Git REELLE injectent explicitement le vrai worktreeService a
// la place (voir baseDeps({ worktreeService: require(...) })).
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
    // SEC-P0.6B : meme principe que inspectWorktree ci-dessus (voir l'entete
    // de cette fonction) — ce faux service ne teste jamais l'autorite Git
    // reelle d'un worktree (containment/branche/distinction avec le project
    // root), reservee aux tests dedies avec le VRAI worktreeService (voir
    // test/worktreeTrust*.test.js et la section P1.5B de ce fichier) : fait
    // confiance sans condition, exactement comme avant l'ajout de ce
    // garde-fou.
    validateWorktreeTrust: async () => ({ ok: true }),
  };
}
function tempStateFile() {
  return path.join(os.tmpdir(), `team-svc-state-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.json`);
}

function makeQueuedRunOnce(handlers) {
  let i = 0;
  const calls = [];
  const fn = async (provider, prompt, tools, continueSession) => {
    calls.push({ provider, prompt, tools, continueSession });
    if (i >= handlers.length) throw new Error(`runOnce appele plus de fois que prevu (appel n°${calls.length})`);
    return handlers[i++](provider, prompt, tools, continueSession);
  };
  fn.calls = calls;
  return fn;
}

// Fake usage-tracker minimal pour tester le tracking cout/tokens de
// teamService.executeTask SANS toucher au vrai disque (~/.claude,
// ~/.codex) : chaque appel a scanUsage() applique le prochain delta de la
// liste au compteur cumule interne, comme le ferait un vrai scan de logs.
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

function buildSingleTaskProposal({ role = "backend", provider = "codex", files = ["out.txt"], taskType, acceptanceCriteria, permissions } = {}) {
  const task = { id: "t1", title: "Ecrire out.txt", assignedAgentId: "a1", dependencies: [], files };
  if (taskType !== undefined) task.taskType = taskType; // omis => teste le repli sans taskType (retro-compat)
  if (acceptanceCriteria !== undefined) task.acceptanceCriteria = acceptanceCriteria; // omis => [] (QA Guard 2 inactif, retro-compat)
  return JSON.stringify({
    complexity: "simple",
    agents: [{ id: "a1", role, provider, ...(permissions === undefined ? {} : { permissions }) }],
    tasks: [task],
  });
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

test.beforeEach(() => {
  decisions.clearAll();
  fileLocks.clearAll();
});

// --- analyze ----------------------------------------------------------------

test("analyze rejette un objectif vide", async () => {
  const service = createTeamService(baseDeps({ runOnce: makeQueuedRunOnce([]) }));
  await rejectsWithCode(service.analyze({ goal: "   " }), "INVALID_GOAL");
});

test("analyze rejette un plannerProvider invalide", async () => {
  const service = createTeamService(baseDeps({ runOnce: makeQueuedRunOnce([]) }));
  await rejectsWithCode(service.analyze({ goal: "construis un site", plannerProvider: "gpt4" }), "INVALID_PROVIDER");
});

test("analyze rejette un projectDir invalide", async () => {
  const service = createTeamService(
    baseDeps({ projectDir: "C:\\ce\\dossier\\n-existe\\pas\\du\\tout", runOnce: makeQueuedRunOnce([]) })
  );
  await rejectsWithCode(service.analyze({ goal: "construis un site" }), "PROJECT_DIR_INVALID");
});

test("analyze rejette si le provider planificateur n'est pas connecte", async () => {
  const service = createTeamService(
    baseDeps({ checkCodexAuth: async () => ({ connected: false }), runOnce: makeQueuedRunOnce([]) })
  );
  await rejectsWithCode(service.analyze({ goal: "construis un site", plannerProvider: "codex" }), "PROVIDER_UNAVAILABLE");
});

test("analyze rejette une reponse LLM sans JSON exploitable", async () => {
  const runOnce = makeQueuedRunOnce([async () => ({ code: 0, output: "je n'ai pas compris la consigne" })]);
  const service = createTeamService(baseDeps({ runOnce }));
  await rejectsWithCode(service.analyze({ goal: "construis un site" }), "INVALID_PLAN");
});

test("analyze rejette un plan avec provider/role invalide cote LLM", async () => {
  const bad = JSON.stringify({
    complexity: "simple",
    agents: [{ id: "a1", role: "backend", provider: "gpt4" }],
    tasks: [{ id: "t1", title: "T1", assignedAgentId: "a1" }],
  });
  const runOnce = makeQueuedRunOnce([async () => ({ code: 0, output: bad })]);
  const service = createTeamService(baseDeps({ runOnce }));
  await rejectsWithCode(service.analyze({ goal: "construis un site" }), "INVALID_PLAN");
});

// --- Correctif Stop-All (2e volet) : analyze() interrompu par un arret
// volontaire (Stop-All/Stop) ne doit JAMAIS etre presente comme un plan
// invalide -- voir orchestrator/teamService.js:analyze(), juste apres
// dispatcher.schedule(). Meme principe fail-closed que runOrchestration()
// (server.js) : seul res.stoppedByUser === true (strict) declenche la
// nouvelle branche ; tout le reste retombe, INCHANGE, sur la classification
// existante (authError puis validateTeamProposal/INVALID_PLAN).

test("analyze : un arret volontaire (stoppedByUser=true) produit ANALYSIS_STOPPED, journalise analysis_stopped (jamais plan_rejected), et ne laisse AUCUN verrou -- une 2e analyze() reussit tout de suite apres", async () => {
  const runOnce = makeQueuedRunOnce([
    async () => ({ code: -1, output: "", stoppedByUser: true }),
    async () => ({ code: 0, output: SIMPLE_PROPOSAL }),
  ]);
  const service = createTeamService(baseDeps({ runOnce }));
  await rejectsWithCode(service.analyze({ goal: "construis un site" }), "ANALYSIS_STOPPED");

  const events = decisions.getEvents();
  assert.ok(events.find((e) => e.type === "analysis_stopped"), "analysis_stopped doit etre journalise");
  assert.equal(events.some((e) => e.type === "plan_rejected"), false, "un arret volontaire ne doit jamais journaliser plan_rejected");

  // Verrous (condition explicitement demandee) : dispatcher.schedule a
  // deja libere son slot provider AVANT de resoudre la promesse consommee
  // par analyze() (voir dispatcher.js:pump, .then(...) decremente
  // active[provider] quelle que soit la VALEUR resolue) -- rien a nettoyer
  // cote teamService. Une 2e analyze() sur le MEME service, immediatement
  // apres, doit donc reussir normalement, exactement comme si la premiere
  // n'avait jamais eu lieu.
  const result = await service.analyze({ goal: "construis un site, deuxieme tentative" });
  assert.ok(result.proposalId);
  assert.equal(result.proposal.complexity, "simple");
});

test("analyze : une vraie sortie invalide SANS arret volontaire (stoppedByUser:false explicite) reste INVALID_PLAN, jamais ANALYSIS_STOPPED", async () => {
  const runOnce = makeQueuedRunOnce([async () => ({ code: 0, output: "je n'ai pas compris la consigne", stoppedByUser: false })]);
  const service = createTeamService(baseDeps({ runOnce }));
  await rejectsWithCode(service.analyze({ goal: "construis un site" }), "INVALID_PLAN");

  const events = decisions.getEvents();
  assert.ok(events.find((e) => e.type === "plan_rejected"));
  assert.equal(events.some((e) => e.type === "analysis_stopped"), false);
});

test("analyze : fail-closed -- stoppedByUser absent (ni true ni false) retombe sur INVALID_PLAN, jamais ANALYSIS_STOPPED", async () => {
  const runOnce = makeQueuedRunOnce([async () => ({ code: 0, output: "texte non-JSON" })]); // aucun champ stoppedByUser du tout
  const service = createTeamService(baseDeps({ runOnce }));
  await rejectsWithCode(service.analyze({ goal: "construis un site" }), "INVALID_PLAN");
});

test("analyze : un succes reste totalement inchange (stoppedByUser:false explicite, non-regression)", async () => {
  const runOnce = makeQueuedRunOnce([async () => ({ code: 0, output: SIMPLE_PROPOSAL, stoppedByUser: false })]);
  const service = createTeamService(baseDeps({ runOnce }));
  const result = await service.analyze({ goal: "ecris un fichier" });
  assert.ok(result.proposalId);
  assert.equal(result.proposal.complexity, "simple");
  assert.equal(result.proposal.agents.length, 1);
});

// --- i18n HE : ordre logique (jamais inverse) -------------------------------
// Verifie le PREMIER CODEPOINT reel des deux nouvelles chaines hebraiques
// (events.analysis_stopped / team.analyzeStopped) plutot qu'une simple
// comparaison visuelle (qui peut etre trompee par le rendu bidi RTL d'un
// terminal) -- U+05E0 (נ) / U+05D4 (ה) attendus en PREMIERE position pour
// prouver que la chaine est stockee en ordre logique, jamais inversee.
test("i18n HE : events.analysis_stopped et team.analyzeStopped sont stockees en ORDRE LOGIQUE (premier codepoint reel, jamais inverse par un artefact RTL)", () => {
  const i18nSource = fs.readFileSync(path.join(__dirname, "..", "public", "i18n.js"), "utf8");
  const heBlockStart = i18nSource.indexOf("he: {");
  assert.ok(heBlockStart >= 0, "le bloc de traductions he: { doit exister");
  const heBlock = i18nSource.slice(heBlockStart);

  const analysisStoppedMatch = heBlock.match(/"events\.analysis_stopped":\s*"([^"]+)"/);
  assert.ok(analysisStoppedMatch, '"events.analysis_stopped" doit exister dans le bloc he');
  const analysisStopped = analysisStoppedMatch[1];
  assert.equal(analysisStopped, "ניתוח הופסק");
  assert.equal(
    analysisStopped.codePointAt(0),
    0x05e0,
    `premier codepoint attendu U+05E0 (נ), trouve U+${analysisStopped.codePointAt(0).toString(16).toUpperCase().padStart(4, "0")}`
  );

  const analyzeStoppedMatch = heBlock.match(/"team\.analyzeStopped":\s*"([^"]+)"/);
  assert.ok(analyzeStoppedMatch, '"team.analyzeStopped" doit exister dans le bloc he');
  const analyzeStopped = analyzeStoppedMatch[1];
  assert.equal(analyzeStopped, "הניתוח הופסק: התבקשה עצירה.");
  assert.equal(
    analyzeStopped.codePointAt(0),
    0x05d4,
    `premier codepoint attendu U+05D4 (ה), trouve U+${analyzeStopped.codePointAt(0).toString(16).toUpperCase().padStart(4, "0")}`
  );
});

test("analyze accepte un objectif simple et renvoie une proposition validee", async () => {
  const runOnce = makeQueuedRunOnce([async () => ({ code: 0, output: SIMPLE_PROPOSAL })]);
  const service = createTeamService(baseDeps({ runOnce }));
  const result = await service.analyze({ goal: "ecris un fichier", requestId: "r1" });
  assert.ok(result.proposalId);
  assert.equal(result.requestId, "r1");
  assert.equal(result.proposal.complexity, "simple");
  assert.equal(result.proposal.agents.length, 1);
});

test("analyze accepte un objectif complexe avec plusieurs agents/providers", async () => {
  const runOnce = makeQueuedRunOnce([async () => ({ code: 0, output: COMPLEX_PROPOSAL })]);
  const service = createTeamService(baseDeps({ runOnce }));
  const result = await service.analyze({ goal: "construis une appli complete" });
  assert.equal(result.proposal.complexity, "complex");
  assert.equal(result.proposal.agents.length, 2);
  assert.deepEqual(result.proposal.agents.map((a) => a.provider).sort(), ["claude", "codex"]);
});

test("SEC-P0.2 : intersection vide bloque avant tout dispatch provider", async () => {
  for (const [role, permissions] of [["developer", ["Invalid"]], ["security-reviewer", ["Write"]], ["qa", ["Write"]]]) {
    const runOnce = makeQueuedRunOnce([async () => ({
      code: 0,
      output: buildSingleTaskProposal({ role, provider: "claude", files: [], taskType: "verify", permissions }),
    })]);
    const service = createTeamService(baseDeps({ runOnce }));
    const proposal = await service.analyze({ goal: "verifie" });
    service.start({ proposalId: proposal.proposalId });
    await settle(8);
    const state = service.getState();
    assert.deepEqual(state.agents[0].permissions, []);
    assert.equal(runOnce.calls.length, 1);
    assert.equal(state.tasks[0].status, "blocked");
    assert.equal(state.tasks[0].result.blockedReason, "permissions_empty_intersection");
  }
});

// --- start --------------------------------------------------------------

test("start rejette un proposalId inconnu", () => {
  const service = createTeamService(baseDeps({ runOnce: makeQueuedRunOnce([]) }));
  throwsWithCode(() => service.start({ proposalId: "fantome" }), "PROPOSAL_NOT_FOUND");
});

test("start rejette une proposition perimee (remplacee par un nouvel analyze)", async () => {
  const runOnce = makeQueuedRunOnce([
    async () => ({ code: 0, output: SIMPLE_PROPOSAL }),
    async () => ({ code: 0, output: SIMPLE_PROPOSAL }),
  ]);
  const service = createTeamService(baseDeps({ runOnce }));
  const first = await service.analyze({ goal: "premier objectif" });
  await service.analyze({ goal: "deuxieme objectif" }); // remplace la proposition stockee pour ce projet
  throwsWithCode(() => service.start({ proposalId: first.proposalId }), "PROPOSAL_NOT_FOUND");
});

test("start rejette une proposition faite pour un AUTRE dossier de projet", async () => {
  const dirA = tempProjectDir();
  const dirB = tempProjectDir();
  let currentDir = dirA;
  const runOnce = makeQueuedRunOnce([async () => ({ code: 0, output: SIMPLE_PROPOSAL })]);
  const service = createTeamService(baseDeps({ getProjectDir: () => currentDir, runOnce }));

  const proposal = await service.analyze({ goal: "objectif pour le projet A" });
  currentDir = dirB; // l'utilisateur change de dossier de projet apres l'analyse
  throwsWithCode(() => service.start({ proposalId: proposal.proposalId }), "PROPOSAL_NOT_FOUND");
});

test("SEC-P0.3 AD-09 : retry apres changement de workspace conserve le cwd du projet d'origine", async () => {
  const dirA = tempProjectDir();
  const dirB = tempProjectDir();
  let currentDir = dirA;
  const calls = [];
  const proposal = JSON.stringify({
    complexity: "simple",
    agents: [{ id: "a1", role: "QA", provider: "claude" }],
    tasks: [{ id: "t1", title: "Verifier", assignedAgentId: "a1", taskType: "command", dependencies: [], files: [] }],
  });
  let attempt = 0;
  const runOnce = async (provider, prompt, tools, cont, options) => {
    calls.push({ provider, cwd: options && options.cwd });
    if (attempt++ === 0) return { code: 0, output: proposal };
    if (attempt === 2) return { code: 1, output: "" };
    return { code: 0, output: '{"taskResult":{"verdict":"passed","summary":"ok","checks":[]}}' };
  };
  const service = createTeamService(baseDeps({ getProjectDir: () => currentDir, runOnce }));
  const analyzed = await service.analyze({ goal: "verifier A" });
  const started = service.start({ proposalId: analyzed.proposalId });
  await settle(8);
  currentDir = dirB;
  service.retryTask({ taskId: started.tasks[0].id });
  await settle(8);
  const taskCalls = calls.slice(1);
  assert.ok(taskCalls.length >= 2);
  assert.equal(taskCalls[0].cwd, fs.realpathSync(dirA));
  assert.equal(taskCalls[1].cwd, fs.realpathSync(dirA));
  assert.notEqual(taskCalls[1].cwd, fs.realpathSync(dirB));
});

test("SEC-P0.3 : failover apres changement de workspace conserve le cwd et les permissions du run", async () => {
  const dirA = tempProjectDir();
  const dirB = tempProjectDir();
  let currentDir = dirA;
  const calls = [];
  const proposal = buildSingleTaskProposal({ role: "security-reviewer", provider: "claude", files: [], taskType: "verify" });
  const runOnce = makeQueuedRunOnce([
    async () => ({ code: 0, output: proposal }),
    async () => ({ code: -1, output: "", error: "spawn ENOENT" }),
    async () => ({ code: 0, output: '{"taskResult":{"verdict":"passed","summary":"ok","checks":[]}}' }),
  ]);
  const wrappedRunOnce = async (provider, ...args) => {
    calls.push({ provider, tools: args[1], cwd: args[3] && args[3].cwd });
    return runOnce(provider, ...args);
  };
  let service;
  const checkCodexAuth = async () => {
    currentDir = dirB;
    return { connected: true };
  };
  service = createTeamService(baseDeps({ getProjectDir: () => currentDir, runOnce: wrappedRunOnce, checkCodexAuth }));
  const analyzed = await service.analyze({ goal: "read only" });
  service.start({ proposalId: analyzed.proposalId });
  await settle(12);
  const taskCalls = calls.slice(1);
  assert.equal(taskCalls.length, 2);
  assert.equal(taskCalls[0].provider, "claude");
  assert.equal(taskCalls[1].provider, "codex");
  assert.equal(taskCalls[0].cwd, fs.realpathSync(dirA));
  assert.equal(taskCalls[1].cwd, fs.realpathSync(dirA));
  assert.equal(taskCalls[0].tools, "Read");
  assert.equal(taskCalls[1].tools, "Read");
});

test("start cree agents/taches et refuse un second lancement pendant qu'un run est actif", async () => {
  const blocker = deferred();
  // File PAR PROVIDER (pas une file globale unique) : depuis P1.5B, la
  // preparation du worktree ajoute un aller-retour asynchrone AVANT le
  // dispatch reel de la tache, ce qui peut faire arriver l'appel runOnce du
  // planificateur (claude, 2e analyze() plus bas) AVANT celui de la tache
  // (codex, delibs. bloquant) selon l'ordonnancement reel du microtask queue
  // — les deux providers sont deja independants en pratique (dispatchers
  // separes), une seule file partagee suppose a tort un ordre global.
  const claudeCalls = [
    async () => ({ code: 0, output: SIMPLE_PROPOSAL }), // analyze() #1
    async () => ({ code: 0, output: SIMPLE_PROPOSAL }), // analyze() #2
  ];
  const codexCalls = [
    async () => blocker.promise, // la tache reste "working" indefiniment pour ce test
  ];
  const runOnce = async (provider, ...rest) => {
    const queue = provider === "claude" ? claudeCalls : codexCalls;
    if (!queue.length) throw new Error(`runOnce(${provider}) appele plus de fois que prevu`);
    return queue.shift()(provider, ...rest);
  };
  const service = createTeamService(baseDeps({ runOnce }));

  const proposal = await service.analyze({ goal: "ecris un fichier" });
  const started = service.start({ proposalId: proposal.proposalId, requestId: "start-1" });
  assert.equal(started.agents.length, 1);
  assert.equal(started.tasks.length, 1);

  throwsWithCode(() => service.start({ proposalId: proposal.proposalId }), "PROPOSAL_NOT_FOUND"); // deja consommee
  const secondProposal = await service.analyze({ goal: "un autre objectif" });
  throwsWithCode(() => service.start({ proposalId: secondProposal.proposalId }), "TEAM_ALREADY_RUNNING");

  blocker.resolve({ code: 0, output: "fini" });
  await settle();
});

// --- execution : dependances, parallelisme inter-providers ----------------

test("une tache attend que sa dependance soit completed avant de demarrer", async () => {
  const order = [];
  const projectDir = tempProjectDir();
  const proposalWithDep = JSON.stringify({
    complexity: "simple",
    agents: [{ id: "a1", role: "backend", provider: "codex" }],
    tasks: [
      { id: "t1", title: "Etape 1", assignedAgentId: "a1", dependencies: [], files: ["a.txt"] },
      { id: "t2", title: "Etape 2", assignedAgentId: "a1", dependencies: ["t1"], files: ["b.txt"] },
    ],
  });
  const runOnce = makeQueuedRunOnce([
    async () => ({ code: 0, output: proposalWithDep }),
    async () => {
      order.push("t1");
      fs.writeFileSync(path.join(projectDir, "a.txt"), "contenu a", "utf8"); // simule un vrai agent qui ecrit reellement
      return { code: 0, output: "ok" };
    },
    async () => {
      order.push("t2");
      fs.writeFileSync(path.join(projectDir, "b.txt"), "contenu b", "utf8");
      return { code: 0, output: "ok" };
    },
  ]);
  const service = createTeamService(baseDeps({ projectDir, runOnce }));
  const proposal = await service.analyze({ goal: "deux etapes" });
  service.start({ proposalId: proposal.proposalId });
  await settle(6);
  assert.deepEqual(order, ["t1", "t2"]);
  assert.equal(service.getState().run.status, "done");
});

test("deux agents de providers differents executent leurs taches en parallele (aucun ne bloque l'autre)", async () => {
  const dCodex = deferred();
  const dClaude = deferred();
  const order = [];
  const projectDir = tempProjectDir();
  const runOnce = makeQueuedRunOnce([
    async () => ({ code: 0, output: COMPLEX_PROPOSAL }),
    async (provider) => {
      order.push(`${provider}-start`);
      const res = provider === "codex" ? await dCodex.promise : await dClaude.promise;
      fs.writeFileSync(path.join(projectDir, provider === "codex" ? "api.js" : "ui.js"), "// genere", "utf8");
      order.push(`${provider}-end`);
      return res;
    },
    async (provider) => {
      order.push(`${provider}-start`);
      const res = provider === "codex" ? await dCodex.promise : await dClaude.promise;
      fs.writeFileSync(path.join(projectDir, provider === "codex" ? "api.js" : "ui.js"), "// genere", "utf8");
      order.push(`${provider}-end`);
      return res;
    },
  ]);
  const service = createTeamService(baseDeps({ projectDir, runOnce }));
  const proposal = await service.analyze({ goal: "deux fronts" });
  service.start({ proposalId: proposal.proposalId });
  await settle();
  assert.deepEqual(order.sort(), ["claude-start", "codex-start"]); // les deux ont demarre sans s'attendre

  dCodex.resolve({ code: 0, output: "ok" });
  dClaude.resolve({ code: 0, output: "ok" });
  await settle(6);
  assert.equal(service.getState().run.status, "done");
});

test("un agent Equipe ne demarre pas tant que busy[provider] indique un chat en cours (meme provider)", async () => {
  const busy = { claude: false, codex: true }; // un chat codex est deja en cours
  const started = [];
  const runOnce = makeQueuedRunOnce([
    async () => ({ code: 0, output: SIMPLE_PROPOSAL }),
    async () => {
      started.push("task");
      return { code: 0, output: "ok" };
    },
  ]);
  const service = createTeamService(baseDeps({ runOnce, busy, dispatcherRetryIntervalMs: 10 }));
  const proposal = await service.analyze({ goal: "ecris un fichier" });
  service.start({ proposalId: proposal.proposalId });
  await settle();
  assert.deepEqual(started, []); // bloque par busy.codex

  busy.codex = false; // le chat se termine
  await new Promise((r) => setTimeout(r, 40)); // laisse le retry du dispatcher (10ms) se declencher
  await settle();
  assert.deepEqual(started, ["task"]);
});

test("un fichier est verrouille pendant l'execution de sa tache puis libere apres", async () => {
  const gate = deferred();
  let lockedDuring = null;
  const projectDir = tempProjectDir();
  const runOnce = makeQueuedRunOnce([
    async () => ({ code: 0, output: SIMPLE_PROPOSAL }),
    async () => {
      await gate.promise;
      fs.writeFileSync(path.join(projectDir, "out.txt"), "contenu", "utf8");
      return { code: 0, output: "ok" };
    },
  ]);
  const service = createTeamService(baseDeps({ projectDir, runOnce }));
  const proposal = await service.analyze({ goal: "ecris un fichier" });
  service.start({ proposalId: proposal.proposalId });
  await settle();
  lockedDuring = fileLocks.isLocked(projectDir, "out.txt");
  gate.resolve();
  await settle(6);
  assert.equal(lockedDuring, true);
  assert.equal(fileLocks.isLocked(projectDir, "out.txt"), false);
  assert.equal(service.getState().tasks[0].status, "completed");
});

// --- Verification reelle du livrable (jamais la parole du LLM seule) ------

test("exitCode 0 sans AUCUN changement reel => jamais completed (failed si l'agent a la permission d'ecrire)", async () => {
  const projectDir = tempProjectDir();
  const runOnce = makeQueuedRunOnce([
    async () => ({ code: 0, output: buildSingleTaskProposal({ role: "backend" }) }),
    async () => ({ code: 0, output: "Fait !" }), // pretend avoir termine sans rien ecrire
    async () => ({ code: 0, output: "Toujours fait, promis." }), // 2e tentative : toujours rien
  ]);
  const service = createTeamService(baseDeps({ projectDir, runOnce }));
  const proposal = await service.analyze({ goal: "ecris un fichier" });
  service.start({ proposalId: proposal.proposalId });
  await settle(6);

  const snap = service.getState();
  assert.equal(snap.tasks[0].status, "failed"); // "backend" a Write : c'est l'agent qui n'a pas fait le travail
  assert.match(snap.tasks[0].result.agentNotes, /Aucun changement reel/);
  assert.equal(runOnce.calls.length, 3); // 1 planification + 2 VRAIES tentatives d'execution
});

test("exitCode 0 sans changement + agent SANS permission d'ecrire => blocked, et un developer est demande automatiquement", async () => {
  const projectDir = tempProjectDir();
  const runOnce = makeQueuedRunOnce([
    async () => ({ code: 0, output: buildSingleTaskProposal({ role: "architect", files: ["out.txt"] }) }),
    async () => ({ code: 0, output: "Voici mon plan." }),
    async () => ({ code: 0, output: "Toujours pas de fichier, mais voici encore le plan." }),
  ]);
  const service = createTeamService(baseDeps({ projectDir, runOnce }));
  const proposal = await service.analyze({ goal: "cree un plan puis le fichier" });
  service.start({ proposalId: proposal.proposalId });
  await settle(6);

  const snap = service.getState();
  assert.equal(snap.tasks[0].status, "blocked"); // erreur d'affectation, pas un echec de l'agent
  assert.match(snap.tasks[0].result.agentNotes, /permission/i);
  const developerAgent = snap.agents.find((a) => a.role === "developer");
  assert.ok(developerAgent, "un agent developer aurait du etre demande automatiquement");
  assert.equal(developerAgent.parentAgentId, snap.agents[0].id);
  assert.ok(developerAgent.permissions.includes("Write"));
});

test("un fichier reellement CREE => la tache est completed", async () => {
  const projectDir = tempProjectDir();
  const runOnce = makeQueuedRunOnce([
    async () => ({ code: 0, output: buildSingleTaskProposal({ role: "backend" }) }),
    async () => {
      fs.writeFileSync(path.join(projectDir, "out.txt"), "contenu", "utf8");
      return { code: 0, output: "Fait." };
    },
  ]);
  const service = createTeamService(baseDeps({ projectDir, runOnce }));
  const proposal = await service.analyze({ goal: "cree out.txt" });
  service.start({ proposalId: proposal.proposalId });
  await settle(6);
  assert.equal(service.getState().tasks[0].status, "completed");
});

test("un fichier EXISTANT dont le contenu change reellement => la tache est completed", async () => {
  const projectDir = tempProjectDir();
  fs.writeFileSync(path.join(projectDir, "out.txt"), "ancien contenu", "utf8");
  const runOnce = makeQueuedRunOnce([
    async () => ({ code: 0, output: buildSingleTaskProposal({ role: "backend" }) }),
    async () => {
      fs.writeFileSync(path.join(projectDir, "out.txt"), "nouveau contenu", "utf8");
      return { code: 0, output: "Mis a jour." };
    },
  ]);
  const service = createTeamService(baseDeps({ projectDir, runOnce }));
  const proposal = await service.analyze({ goal: "met a jour out.txt" });
  service.start({ proposalId: proposal.proposalId });
  await settle(6);
  assert.equal(service.getState().tasks[0].status, "completed");
});

test("premier essai sans changement puis rappel reussi => completed (une seule retentative)", async () => {
  const projectDir = tempProjectDir();
  const runOnce = makeQueuedRunOnce([
    async () => ({ code: 0, output: buildSingleTaskProposal({ role: "backend" }) }),
    async () => ({ code: 0, output: "Fait (mais rien ecrit)." }),
    async (provider, prompt) => {
      assert.match(prompt, /RAPPEL/); // confirme qu'un rappel explicite a bien ete envoye
      fs.writeFileSync(path.join(projectDir, "out.txt"), "contenu", "utf8");
      return { code: 0, output: "Fait, pour de vrai cette fois." };
    },
  ]);
  const service = createTeamService(baseDeps({ projectDir, runOnce }));
  const proposal = await service.analyze({ goal: "cree out.txt" });
  service.start({ proposalId: proposal.proposalId });
  await settle(6);
  assert.equal(service.getState().tasks[0].status, "completed");
  assert.equal(runOnce.calls.length, 3); // 1 planification + 2 tentatives d'execution
});

test("requestAgent normalise TOUJOURS un role alias demande par un sous-agent (jamais un clone du role bloque)", async () => {
  const blocker = deferred();
  const runOnce = makeQueuedRunOnce([async () => ({ code: 0, output: SIMPLE_PROPOSAL }), async () => blocker.promise]);
  const { service, runId, requesterId } = await startedSimpleRun(runOnce);

  const result = service.requestAgent({
    runId,
    requestingAgentId: requesterId,
    role: "generalist", // le demandeur essaie de cloner un nom de role ambigu
    reason: "besoin d'un autre generaliste",
  });
  assert.equal(result.approved, true);
  assert.equal(result.agent.role, "developer"); // normalise, jamais "generalist" tel quel
  assert.ok(result.agent.permissions.includes("Write"));

  blocker.resolve({ code: 0, output: "ok" });
  await settle();
});

test("requestAgent laisse un role vraiment specialise inchange (pas un alias connu, reste Read par defaut)", async () => {
  const blocker = deferred();
  const runOnce = makeQueuedRunOnce([async () => ({ code: 0, output: SIMPLE_PROPOSAL }), async () => blocker.promise]);
  const { service, runId, requesterId } = await startedSimpleRun(runOnce);

  const result = service.requestAgent({
    runId,
    requestingAgentId: requesterId,
    role: "postgresql-specialist",
    reason: "RLS complexe",
  });
  assert.equal(result.approved, true);
  assert.equal(result.agent.role, "postgresql-specialist");
  assert.deepEqual(result.agent.permissions, ["Read"]);

  blocker.resolve({ code: 0, output: "ok" });
  await settle();
});

// --- taskType : distingue taches mutatives et taches de verification ------
// (bug reel observe : une derniere tache de VERIFICATION d'une app par
// ailleurs correctement construite finissait "failed" juste parce qu'elle
// n'avait rien eu a modifier — files melangeait "fichiers concernes" et
// "fichier obligatoirement modifie". taskType separe les deux.)

test("taskType create + exitCode 0 + aucun fichier cree => failed (protection conservee)", async () => {
  const projectDir = tempProjectDir();
  const runOnce = makeQueuedRunOnce([
    async () => ({ code: 0, output: buildSingleTaskProposal({ role: "backend", taskType: "create" }) }),
    async () => ({ code: 0, output: "Fait !" }),
    async () => ({ code: 0, output: "Toujours fait, promis." }),
  ]);
  const service = createTeamService(baseDeps({ projectDir, runOnce }));
  const proposal = await service.analyze({ goal: "cree out.txt" });
  service.start({ proposalId: proposal.proposalId });
  await settle(6);
  const task = service.getState().tasks[0];
  assert.equal(task.taskType, "create");
  assert.equal(task.status, "failed");
});

test("taskType modify + exitCode 0 + aucun changement => failed (protection conservee)", async () => {
  const projectDir = tempProjectDir();
  fs.writeFileSync(path.join(projectDir, "out.txt"), "ancien", "utf8");
  const runOnce = makeQueuedRunOnce([
    async () => ({ code: 0, output: buildSingleTaskProposal({ role: "backend", taskType: "modify" }) }),
    async () => ({ code: 0, output: "Mis a jour (soi-disant)." }),
    async () => ({ code: 0, output: "Toujours mis a jour (soi-disant)." }),
  ]);
  const service = createTeamService(baseDeps({ projectDir, runOnce }));
  const proposal = await service.analyze({ goal: "met a jour out.txt" });
  service.start({ proposalId: proposal.proposalId });
  await settle(6);
  const task = service.getState().tasks[0];
  assert.equal(task.taskType, "modify");
  assert.equal(task.status, "failed");
});

test("taskType verify + exitCode 0 + aucun changement de fichier => completed (le vrai bug corrige)", async () => {
  const projectDir = tempProjectDir();
  const runOnce = makeQueuedRunOnce([
    async () => ({ code: 0, output: buildSingleTaskProposal({ role: "qa", taskType: "verify", files: ["out.txt"] }) }),
    async () => ({
      code: 0,
      output: 'Verification faite : tout est correct, rien a changer. {"taskResult":{"verdict":"passed","summary":"Tout est conforme.","checks":[]}}',
    }),
  ]);
  const service = createTeamService(baseDeps({ projectDir, runOnce }));
  const proposal = await service.analyze({ goal: "verifie out.txt" });
  service.start({ proposalId: proposal.proposalId });
  await settle(6);
  const task = service.getState().tasks[0];
  assert.equal(task.taskType, "verify");
  assert.equal(task.status, "completed"); // aucune modification requise pour une verification
  assert.equal(runOnce.calls.length, 2); // 1 planification + 1 SEULE execution : pas de retry inutile
});

test("taskType verify qui detecte puis corrige un fichier => completed (correction non obligatoire mais permise)", async () => {
  const projectDir = tempProjectDir();
  fs.writeFileSync(path.join(projectDir, "out.txt"), "bug", "utf8");
  const runOnce = makeQueuedRunOnce([
    async () => ({ code: 0, output: buildSingleTaskProposal({ role: "developer", taskType: "verify", files: ["out.txt"] }) }),
    async () => {
      fs.writeFileSync(path.join(projectDir, "out.txt"), "corrige", "utf8"); // corrige un probleme trouve en verifiant
      return {
        code: 0,
        output: 'Bug trouve et corrige. {"taskResult":{"verdict":"passed","summary":"Bug corrige et revalide.","checks":[]}}',
      };
    },
  ]);
  const service = createTeamService(baseDeps({ projectDir, runOnce }));
  const proposal = await service.analyze({ goal: "verifie et corrige si besoin" });
  service.start({ proposalId: proposal.proposalId });
  await settle(6);
  const task = service.getState().tasks[0];
  assert.equal(task.status, "completed"); // avoir corrige ne penalise pas, mais ne l'exigeait pas non plus
});

test("taskType verify dont la verification echoue reellement (exitCode != 0) => failed", async () => {
  const projectDir = tempProjectDir();
  const runOnce = makeQueuedRunOnce([
    async () => ({ code: 0, output: buildSingleTaskProposal({ role: "qa", taskType: "verify", files: [] }) }),
    async () => ({ code: 1, output: "Les tests echouent." }),
  ]);
  const service = createTeamService(baseDeps({ projectDir, runOnce }));
  const proposal = await service.analyze({ goal: "lance les tests" });
  service.start({ proposalId: proposal.proposalId });
  await settle(6);
  const task = service.getState().tasks[0];
  assert.equal(task.status, "failed"); // un exitCode reel non nul reste toujours un echec, quel que soit le type
});

test("un plan SANS taskType qui annonce des fichiers reste protege (retro-compatibilite sure)", async () => {
  const projectDir = tempProjectDir();
  const legacyProposal = JSON.stringify({
    complexity: "simple",
    agents: [{ id: "a1", role: "backend", provider: "codex" }],
    tasks: [{ id: "t1", title: "Ecrire out.txt", assignedAgentId: "a1", dependencies: [], files: ["out.txt"] }], // pas de taskType
  });
  const runOnce = makeQueuedRunOnce([
    async () => ({ code: 0, output: legacyProposal }),
    async () => ({ code: 0, output: "Fait (mais rien ecrit)." }),
    async () => ({ code: 0, output: "Toujours rien ecrit." }),
  ]);
  const service = createTeamService(baseDeps({ projectDir, runOnce }));
  const proposal = await service.analyze({ goal: "ecris out.txt" });
  service.start({ proposalId: proposal.proposalId });
  await settle(6);
  const task = service.getState().tasks[0];
  assert.equal(task.taskType, "modify"); // repli deduit de files.length > 0
  assert.equal(task.status, "failed"); // toujours protege malgre l'absence de taskType explicite
});

test("un plan SANS taskType et SANS fichier attendu se comporte comme verify (pas de blocage inutile)", async () => {
  const projectDir = tempProjectDir();
  const legacyProposal = JSON.stringify({
    complexity: "simple",
    agents: [{ id: "a1", role: "qa", provider: "codex" }],
    tasks: [{ id: "t1", title: "Analyser le code", assignedAgentId: "a1", dependencies: [], files: [] }],
  });
  const runOnce = makeQueuedRunOnce([
    async () => ({ code: 0, output: legacyProposal }),
    async () => ({
      code: 0,
      output: 'Analyse terminee. {"taskResult":{"verdict":"passed","summary":"Code analyse, rien a signaler.","checks":[]}}',
    }),
  ]);
  const service = createTeamService(baseDeps({ projectDir, runOnce }));
  const proposal = await service.analyze({ goal: "analyse le code" });
  service.start({ proposalId: proposal.proposalId });
  await settle(6);
  const task = service.getState().tasks[0];
  assert.equal(task.taskType, "verify"); // repli deduit de l'absence de fichier
  assert.equal(task.status, "completed");
});

// --- Verdict FONCTIONNEL structure vs succes TECHNIQUE (exitCode) --------
// (bug reel observe : un agent QA Codex concluait explicitement "echec" en
// prose tout en repondant normalement — exitCode 0 — et la tache finissait
// quand meme "completed". Le verdict structure {"taskResult":{"verdict":
// ...}} prime desormais toujours sur le seul exitCode.)

async function runVerifyTask(output, { code = 0 } = {}) {
  const projectDir = tempProjectDir();
  const runOnce = makeQueuedRunOnce([
    async () => ({ code: 0, output: buildSingleTaskProposal({ role: "qa", taskType: "verify", files: [] }) }),
    async () => ({ code, output }),
  ]);
  const service = createTeamService(baseDeps({ projectDir, runOnce }));
  const proposal = await service.analyze({ goal: "verifie quelque chose" });
  service.start({ proposalId: proposal.proposalId });
  await settle(6);
  return service.getState().tasks[0];
}

test("verdict structure exitCode 0 + verdict=passed => completed", async () => {
  const task = await runVerifyTask('{"taskResult":{"verdict":"passed","summary":"Tout est bon.","checks":[]}}');
  assert.equal(task.status, "completed");
  assert.equal(task.result.passed, true);
});

test("verdict structure exitCode 0 + verdict=failed => failed", async () => {
  const task = await runVerifyTask('{"taskResult":{"verdict":"failed","summary":"Verdict QA : echec en l\'etat.","checks":[]}}');
  assert.equal(task.status, "failed");
  assert.match(task.result.agentNotes, /echec/);
});

test("verdict structure exitCode 0 + verdict=blocked => blocked", async () => {
  const task = await runVerifyTask('{"taskResult":{"verdict":"blocked","summary":"Impossible de conclure : dependance manquante.","checks":[]}}');
  assert.equal(task.status, "blocked");
});

// --- QA Guard 1 : coherence verdict/checks --------------------------------
// Bug reel observe : un agent QA renvoie verdict:"passed" alors qu'un de ses
// propres checks structures dit passed:false (ex: "Frontend accessible
// through application server" jamais vraiment verifie/servi). Purement
// structurel des le depart : aucune analyse de texte libre, aucun mot-cle.

async function runVerifyTaskFullState(output, { code = 0, acceptanceCriteria, extraRunOnce = [] } = {}) {
  const projectDir = tempProjectDir();
  const runOnce = makeQueuedRunOnce([
    async () => ({
      code: 0,
      output: buildSingleTaskProposal({ role: "qa", taskType: "verify", files: [], acceptanceCriteria }),
    }),
    async () => ({ code, output }),
    ...extraRunOnce,
  ]);
  const service = createTeamService(baseDeps({ projectDir, runOnce }));
  const proposal = await service.analyze({ goal: "verifie quelque chose" });
  service.start({ proposalId: proposal.proposalId });
  await settle(10);
  return service.getState();
}

test("QA Guard 1 : passed + un check passed:false => failed, jamais completed", async () => {
  const state = await runVerifyTaskFullState(
    '{"taskResult":{"verdict":"passed","summary":"Tout marche.","checks":[{"label":"API /api/tasks","passed":true},{"label":"Frontend accessible through application server","passed":false}]}}'
  );
  const task = state.tasks[0];
  assert.equal(task.status, "failed");
  assert.equal(task.result.passed, false);
  assert.match(task.result.agentNotes, /rejete/);
  assert.match(task.result.agentNotes, /Frontend accessible through application server/);
});

test("QA Guard 1 : passed + tous les checks a true => completed (non-regression)", async () => {
  const state = await runVerifyTaskFullState(
    '{"taskResult":{"verdict":"passed","summary":"Tout marche.","checks":[{"label":"API /api/tasks","passed":true},{"label":"Frontend accessible","passed":true}]}}'
  );
  const task = state.tasks[0];
  assert.equal(task.status, "completed");
  assert.equal(task.result.passed, true);
});

test("QA Guard 1 : passed + checks:[] => completed (non-regression, compat explicite)", async () => {
  const state = await runVerifyTaskFullState('{"taskResult":{"verdict":"passed","summary":"Rien a signaler.","checks":[]}}');
  const task = state.tasks[0];
  assert.equal(task.status, "completed");
  assert.equal(task.result.passed, true);
});

test("QA Guard 1 : checks malformes + un vrai passed:false => failed sans exception", async () => {
  const output = JSON.stringify({
    taskResult: {
      verdict: "passed",
      summary: "Tout marche.",
      checks: [
        { label: "sans champ passed" },
        "pas-un-objet",
        null,
        { label: "passed en chaine, pas booleen", passed: "false" },
        { label: "Frontend accessible", passed: false },
      ],
    },
  });
  const state = await runVerifyTaskFullState(output);
  const task = state.tasks[0];
  assert.equal(task.status, "failed");
  assert.match(task.result.agentNotes, /Frontend accessible/);
});

test("QA Guard 1 : le rejet ne declenche aucun failover ni remediation artificiels", async () => {
  const state = await runVerifyTaskFullState(
    '{"taskResult":{"verdict":"passed","summary":"Tout marche.","checks":[{"label":"Frontend accessible","passed":false}]}}'
  );
  assert.equal(state.tasks[0].status, "failed");
  assert.equal(state.agents[0].provider, "codex"); // jamais mute par ce chemin
  assert.equal(state.decisions.filter((e) => e.type === "provider_failover").length, 0);
  assert.equal(state.decisions.filter((e) => e.type === "remediation_cycle_started").length, 0);
  assert.equal(state.decisions.filter((e) => e.type === "remediation_task_created").length, 0);
});

test("QA Guard 1 : evenement d'audit qa_verdict_rejected distinct de task_failed", async () => {
  const rejectedState = await runVerifyTaskFullState(
    '{"taskResult":{"verdict":"passed","summary":"Tout marche.","checks":[{"label":"Frontend accessible","passed":false}]}}'
  );
  const rejectedEvent = rejectedState.decisions.find((e) => e.type === "qa_verdict_rejected");
  assert.ok(rejectedEvent, "l'evenement qa_verdict_rejected doit etre journalise");
  assert.equal(rejectedEvent.payload.taskId, rejectedState.tasks[0].id);
  assert.equal(rejectedEvent.payload.checkLabel, "Frontend accessible");
  // Un rejet serveur (passed incoherent) ne doit PAS aussi apparaitre comme
  // un task_failed "normal" (l'agent n'a jamais dit failed) : un seul
  // evenement de classification pour cette tache, et c'est le bon type.
  assert.equal(rejectedState.decisions.filter((e) => e.type === "task_failed" && e.payload.taskId === rejectedState.tasks[0].id).length, 0);

  // A l'inverse, un vrai verdict "failed" de l'agent reste "task_failed",
  // jamais requalifie en qa_verdict_rejected (les deux causes doivent rester
  // distinguables dans le journal).
  const genuineFailedState = await runVerifyTaskFullState(
    '{"taskResult":{"verdict":"failed","summary":"Echec reel.","checks":[{"label":"Frontend accessible","passed":false}]}}'
  );
  assert.equal(genuineFailedState.decisions.filter((e) => e.type === "qa_verdict_rejected").length, 0);
  assert.ok(genuineFailedState.decisions.some((e) => e.type === "task_failed"));
});

// --- QA Guard 2 : couverture des acceptance criteria -----------------------
// Bug reel vise : le planner exige AC-1..AC-6 sur la tache QA finale, l'agent
// QA ne verifie (honnetement) que AC-1..AC-4 et renvoie quand meme
// verdict:"passed" — comparaison PAR IDENTIFIANTS uniquement, jamais de
// texte libre/mot-cle.

const AC_TASKMANAGER_CRITERIA = [
  { id: "ac-1", description: "Backend REST /api/tasks works" },
  { id: "ac-2", description: "Task creation works" },
  { id: "ac-5", description: "Frontend is accessible through the application server" },
  { id: "ac-6", description: "Frontend actually communicates with the backend" },
];

function passedWith(criterionResults) {
  return JSON.stringify({
    taskResult: { verdict: "passed", summary: "Tout marche.", checks: [], criterionResults },
  });
}

test("QA Guard 2 : tous les criteres obligatoires passed => completed", async () => {
  const state = await runVerifyTaskFullState(
    passedWith(AC_TASKMANAGER_CRITERIA.map((c) => ({ criterionId: c.id, status: "passed" }))),
    { acceptanceCriteria: AC_TASKMANAGER_CRITERIA }
  );
  assert.equal(state.tasks[0].status, "completed");
});

test("QA Guard 2 : cas reel — AC-1/AC-2 couverts mais AC-5/AC-6 jamais mentionnes => passed rejete", async () => {
  const state = await runVerifyTaskFullState(
    passedWith([
      { criterionId: "ac-1", status: "passed" },
      { criterionId: "ac-2", status: "passed" },
    ]),
    { acceptanceCriteria: AC_TASKMANAGER_CRITERIA }
  );
  const task = state.tasks[0];
  assert.equal(task.status, "failed");
  const event = state.decisions.find((e) => e.type === "qa_coverage_rejected");
  assert.ok(event, "qa_coverage_rejected doit etre journalise");
  assert.deepEqual(event.payload.missingCriteria.sort(), ["ac-5", "ac-6"]);
  assert.deepEqual(event.payload.failedCriteria, []);
  assert.deepEqual(event.payload.blockedCriteria, []);
});

test("QA Guard 2 : un critere status=failed => passed rejete", async () => {
  const state = await runVerifyTaskFullState(
    passedWith(AC_TASKMANAGER_CRITERIA.map((c) => ({ criterionId: c.id, status: c.id === "ac-5" ? "failed" : "passed" }))),
    { acceptanceCriteria: AC_TASKMANAGER_CRITERIA }
  );
  const task = state.tasks[0];
  assert.equal(task.status, "failed");
  const event = state.decisions.find((e) => e.type === "qa_coverage_rejected");
  assert.deepEqual(event.payload.failedCriteria, ["ac-5"]);
  assert.deepEqual(event.payload.missingCriteria, []);
});

test("QA Guard 2 : un critere status=blocked => passed rejete", async () => {
  const state = await runVerifyTaskFullState(
    passedWith(AC_TASKMANAGER_CRITERIA.map((c) => ({ criterionId: c.id, status: c.id === "ac-6" ? "blocked" : "passed" }))),
    { acceptanceCriteria: AC_TASKMANAGER_CRITERIA }
  );
  const task = state.tasks[0];
  assert.equal(task.status, "failed");
  const event = state.decisions.find((e) => e.type === "qa_coverage_rejected");
  assert.deepEqual(event.payload.blockedCriteria, ["ac-6"]);
});

test("QA Guard 2 : un criterionId invente/inconnu ne comble jamais un critere obligatoire manquant", async () => {
  const state = await runVerifyTaskFullState(
    passedWith([
      { criterionId: "ac-1", status: "passed" },
      { criterionId: "ac-2", status: "passed" },
      { criterionId: "ac-invente-par-le-qa", status: "passed" }, // n'existe pas dans acceptanceCriteria
    ]),
    { acceptanceCriteria: AC_TASKMANAGER_CRITERIA }
  );
  const task = state.tasks[0];
  assert.equal(task.status, "failed");
  const event = state.decisions.find((e) => e.type === "qa_coverage_rejected");
  assert.deepEqual(event.payload.missingCriteria.sort(), ["ac-5", "ac-6"]); // toujours manquants malgre l'id invente
  assert.deepEqual(event.payload.unknownCriteria, ["ac-invente-par-le-qa"]);
});

test("QA Guard 2 : TOUS les criteres obligatoires couverts MAIS un id inconnu en plus (ac-999) => passed quand meme rejete", async () => {
  const criteria = [
    { id: "ac-1", description: "Premier critere" },
    { id: "ac-2", description: "Deuxieme critere" },
  ];
  const state = await runVerifyTaskFullState(
    passedWith([
      { criterionId: "ac-1", status: "passed" },
      { criterionId: "ac-2", status: "passed" },
      { criterionId: "ac-999", status: "passed" }, // id inconnu, aucun rapport avec acceptanceCriteria
    ]),
    { acceptanceCriteria: criteria }
  );
  const task = state.tasks[0];
  // Couverture des criteres REQUIS complete (ac-1/ac-2 tous deux passed),
  // mais le resultat est quand meme rejete : un id inconnu rend le
  // criterionResults structurellement invalide, jamais silencieusement
  // tolere meme quand il ne "manque" par ailleurs rien.
  assert.equal(task.status, "failed");
  assert.notEqual(task.status, "completed");
  const event = state.decisions.find((e) => e.type === "qa_coverage_rejected");
  assert.ok(event, "qa_coverage_rejected doit etre journalise meme avec une couverture requise complete");
  assert.deepEqual(event.payload.missingCriteria, []);
  assert.deepEqual(event.payload.failedCriteria, []);
  assert.deepEqual(event.payload.blockedCriteria, []);
  assert.deepEqual(event.payload.unknownCriteria, ["ac-999"]);
});

test("QA Guard 2 : tache SANS acceptanceCriteria => comportement inchange (non-regression explicite)", async () => {
  const state = await runVerifyTaskFullState(
    '{"taskResult":{"verdict":"passed","summary":"Rien a signaler.","checks":[]}}'
    // acceptanceCriteria omis => runVerifyTaskFullState -> buildSingleTaskProposal ne pose aucun critere ([])
  );
  assert.equal(state.tasks[0].status, "completed");
  assert.equal(state.decisions.filter((e) => e.type === "qa_coverage_rejected").length, 0);
});

test("QA Guard 2 : quand QA Guard 1 ET QA Guard 2 seraient tous deux violes, seul qa_verdict_rejected est journalise (pas de double rejet)", async () => {
  const state = await runVerifyTaskFullState(
    passedWith([{ criterionId: "ac-1", status: "passed" }]) // AC-2/5/6 manquants EN PLUS d'un check en echec
      .replace('"checks":[]', '"checks":[{"label":"un check echoue","passed":false}]'),
    { acceptanceCriteria: AC_TASKMANAGER_CRITERIA }
  );
  const task = state.tasks[0];
  assert.equal(task.status, "failed");
  assert.equal(state.decisions.filter((e) => e.type === "qa_verdict_rejected").length, 1);
  assert.equal(state.decisions.filter((e) => e.type === "qa_coverage_rejected").length, 0); // pas de double rejet pour la meme tache
});

test("QA Guard 2 : le rejet de couverture ne declenche aucun failover ni remediation artificiels", async () => {
  const state = await runVerifyTaskFullState(
    passedWith([{ criterionId: "ac-1", status: "passed" }]),
    { acceptanceCriteria: AC_TASKMANAGER_CRITERIA }
  );
  assert.equal(state.tasks[0].status, "failed");
  assert.equal(state.decisions.filter((e) => e.type === "provider_failover").length, 0);
  assert.equal(state.decisions.filter((e) => e.type === "remediation_cycle_started").length, 0);
});

test("QA Guard 2 : retryTask() manuel preserve acceptanceCriteria et la couverture reste exigee", async () => {
  const projectDir = tempProjectDir();
  const runOnce = makeQueuedRunOnce([
    async () => ({
      code: 0,
      output: buildSingleTaskProposal({ role: "qa", taskType: "verify", files: [], acceptanceCriteria: AC_TASKMANAGER_CRITERIA }),
    }),
    async () => ({ code: 0, output: passedWith([{ criterionId: "ac-1", status: "passed" }]) }), // AC-2/5/6 manquants
    async () => ({ code: 0, output: passedWith(AC_TASKMANAGER_CRITERIA.map((c) => ({ criterionId: c.id, status: "passed" }))) }), // retry : couverture complete
  ]);
  const service = createTeamService(baseDeps({ projectDir, runOnce }));
  const proposal = await service.analyze({ goal: "verifie quelque chose" });
  service.start({ proposalId: proposal.proposalId });
  await settle(8);

  let state = service.getState();
  const taskId = state.tasks[0].id;
  assert.equal(state.tasks[0].status, "failed");
  assert.deepEqual(
    state.tasks[0].acceptanceCriteria.map((c) => c.id),
    ["ac-1", "ac-2", "ac-5", "ac-6"]
  );

  service.retryTask({ taskId });
  await settle(8);

  state = service.getState();
  const task = state.tasks.find((t) => t.id === taskId);
  assert.equal(task.status, "completed"); // couverture complete cette fois
  assert.deepEqual(
    task.acceptanceCriteria.map((c) => c.id),
    ["ac-1", "ac-2", "ac-5", "ac-6"]
  ); // jamais efface par retryTask()
});

// --- QA Guard 2 x P1.1 : propagation aux taches de re-verification ---------

test("QA Guard 2 : la tache de re-verification creee par P1.1 herite des acceptanceCriteria d'origine, une couverture encore incomplete reste rejetee", async () => {
  const projectDir = tempProjectDir();
  const retryOutputMissingAc2 = passedWith([
    { criterionId: "ac-1", status: "passed" },
    { criterionId: "ac-5", status: "passed" },
    { criterionId: "ac-6", status: "passed" },
    // ac-2 volontairement absent
  ]);
  const criteria = [
    { id: "ac-1", description: "Backend REST works" },
    { id: "ac-2", description: "Task creation works" },
    { id: "ac-5", description: "Frontend accessible" },
    { id: "ac-6", description: "Frontend talks to backend" },
  ];
  const runOnce = buildRemediationRunOnce({
    projectDir,
    qaAcceptanceCriteria: criteria,
    retryVerdictOutput: retryOutputMissingAc2,
  });
  const service = createTeamService(baseDeps({ projectDir, runOnce }));
  const proposal = await service.analyze({ goal: "backend + frontend + integration" });
  service.start({ proposalId: proposal.proposalId });
  await settle(14);

  const state = service.getState();
  // La tache de re-verification (pas la tache QA d'origine) est celle qui
  // porte le rejet de couverture : elle doit avoir herite des 4 criteres.
  const reverifTask = state.tasks.find((t) => t.title.startsWith("Re-verification QA"));
  assert.ok(reverifTask, "la tache de re-verification doit exister");
  assert.deepEqual(
    reverifTask.acceptanceCriteria.map((c) => c.id).sort(),
    ["ac-1", "ac-2", "ac-5", "ac-6"]
  );
  assert.equal(reverifTask.status, "failed");
  const event = state.decisions.find((e) => e.type === "qa_coverage_rejected" && e.payload.taskId === reverifTask.id);
  assert.ok(event, "qa_coverage_rejected doit viser la tache de re-verification");
  assert.deepEqual(event.payload.missingCriteria, ["ac-2"]);
  // Le run entier ne peut pas etre "done" tant que la couverture manque,
  // meme apres un cycle de correction technique reussi.
  assert.equal(state.run.status, "failed");
});

test("QA Guard 2 : la tache de re-verification P1.1 peut completer normalement si la couverture devient complete", async () => {
  const projectDir = tempProjectDir();
  const criteria = [
    { id: "ac-1", description: "Backend REST works" },
    { id: "ac-2", description: "Task creation works" },
  ];
  const retryOutputFullCoverage = passedWith([
    { criterionId: "ac-1", status: "passed" },
    { criterionId: "ac-2", status: "passed" },
  ]);
  const runOnce = buildRemediationRunOnce({
    projectDir,
    qaAcceptanceCriteria: criteria,
    retryVerdictOutput: retryOutputFullCoverage,
  });
  const service = createTeamService(baseDeps({ projectDir, runOnce }));
  const proposal = await service.analyze({ goal: "backend + frontend + integration" });
  service.start({ proposalId: proposal.proposalId });
  await settle(14);

  const state = service.getState();
  assert.equal(state.run.status, "done");
  const reverifTask = state.tasks.find((t) => t.title.startsWith("Re-verification QA"));
  assert.equal(reverifTask.status, "completed");
});

test("exitCode non-zero sur une tache de verification => failed (jamais completed)", async () => {
  const task = await runVerifyTask("Le processus a plante.", { code: 1 });
  assert.equal(task.status, "failed");
  assert.equal(task.result.exitCode, 1);
});

test("exitCode 0 sans aucun resultat structure => jamais completed", async () => {
  const task = await runVerifyTask("Tout s'est bien passe, succes total, aucun probleme trouve.");
  assert.notEqual(task.status, "completed");
  assert.equal(task.status, "failed"); // statut sur par defaut, jamais un succes suppose
  assert.match(task.result.agentNotes, /verdict structure/);
});

test("le mot 'failed' dans une explication libre n'affecte pas un verdict structure 'passed' (pas de recherche naive de mots)", async () => {
  const task = await runVerifyTask(
    'J\'ai corrige un bug qui provoquait un failed sur l\'ancienne version. {"taskResult":{"verdict":"passed","summary":"Corrige et revalide.","checks":[]}}'
  );
  assert.equal(task.status, "completed"); // le verdict STRUCTURE l'emporte, jamais un mot repere dans le texte
});

test("un bloc taskResult malforme (JSON invalide ou verdict hors enum) => jamais completed", async () => {
  const malformedJson = await runVerifyTask('Voici le resultat : {"taskResult": { verdict PAS DU JSON VALIDE');
  assert.notEqual(malformedJson.status, "completed");

  const badVerdict = await runVerifyTask('{"taskResult":{"verdict":"peut-etre","summary":"..."}}');
  assert.notEqual(badVerdict.status, "completed");
});

// --- getState -------------------------------------------------------------

test("getState renvoie null run pour un projet sans historique", () => {
  const service = createTeamService(baseDeps({ runOnce: makeQueuedRunOnce([]) }));
  const snap = service.getState();
  assert.equal(snap.run, null);
  assert.deepEqual(snap.agents, []);
  assert.deepEqual(snap.tasks, []);
});

// --- stopRun / stopAll ------------------------------------------------------

test("SEC-P1A : une tache Team propage la meme identite immuable au dispatcher et a runOnce", async () => {
  const calls = [];
  const runOnce = async (provider, prompt, tools, continueSession, options = {}) => {
    calls.push({ provider, prompt, tools, continueSession, options });
    if (calls.length === 1) return { code: 0, output: SIMPLE_PROPOSAL };
    fs.writeFileSync(path.join(options.cwd, "out.txt"), "ok", "utf8");
    return { code: 0, output: "ok" };
  };
  const service = createTeamService(baseDeps({ runOnce }));
  const proposal = await service.analyze({ goal: "ecris un fichier" });
  const started = service.start({ proposalId: proposal.proposalId });
  await settle(8);

  assert.equal(calls.length, 2);
  assert.equal(calls[0].options.executionContext, undefined, "le planner n'est pas une execution de tache Team rattachee a un run");

  const context = calls[1].options.executionContext;
  const state = service.getState();
  assert.equal(Object.isFrozen(context), true);
  assert.deepEqual(context, {
    kind: "team-task",
    projectId: state.run.projectId,
    runId: state.run.id,
    taskId: state.tasks[0].id,
    agentId: started.agents[0].id,
  });

  const running = service._dispatcher.stats().running;
  assert.equal(running.length, 0, "precondition finale : la tache simulee est terminee");
});

test("stopRun sans run actif est un no-op idempotent", async () => {
  const service = createTeamService(baseDeps({ runOnce: makeQueuedRunOnce([]) }));
  const result = await service.stopRun({ requestId: "r1" });
  assert.equal(result.stopped, false);
  assert.equal(result.alreadyStopped, true);
});

test("stopRun pendant une tache en cours la marque failed+interrupted, jamais working", async () => {
  const blocker = deferred();
  const runOnce = makeQueuedRunOnce([
    async () => ({ code: 0, output: SIMPLE_PROPOSAL }),
    async () => blocker.promise,
  ]);
  const service = createTeamService(baseDeps({ runOnce }));
  const proposal = await service.analyze({ goal: "ecris un fichier" });
  service.start({ proposalId: proposal.proposalId });
  await settle();

  assert.equal(service.getState().tasks[0].status, "working");
  const result = await service.stopRun({ requestId: "stop-1" });
  assert.equal(result.stopped, true);
  assert.equal(result.tasksInterrupted, 1);

  const snap = service.getState();
  assert.equal(snap.tasks[0].status, "failed");
  assert.equal(snap.tasks[0].result.interrupted, true);
  assert.equal(snap.run.status, "stopped");

  // Un second stopRun est idempotent : plus rien n'est actif.
  const again = await service.stopRun({ requestId: "stop-2" });
  assert.equal(again.alreadyStopped, true);

  blocker.resolve({ code: 0, output: "trop tard" }); // laisse la promesse en cours se terminer proprement
  await settle();
});

test("STOP ALL pendant une tache Equipe reellement en cours la marque failed+interrupted (jamais working)", async () => {
  const activeExecutions = { claude: null, codex: null };
  const stopRequested = { claude: false, codex: false };
  const busy = { claude: false, codex: false };
  const taskDeferred = deferred();

  const runOnce = makeQueuedRunOnce([
    async () => ({ code: 0, output: SIMPLE_PROPOSAL }),
    async (provider) => {
      // Reproduit le comportement REEL de runOnce/executionOwnership
      // (SEC-P0.7B-FIX1 + SEC-P0.7C) : une execution TRACKEE, jamais un
      // ChildProcess brut avec .kill() (ce chemin a ete retire de
      // teamService.stopAll en SEC-P0.7C — aucun appelant de production ne
      // le peuplait plus).
      busy[provider] = true;
      activeExecutions[provider] = { executionId: "t1", provider, ownershipId: "own-t1", state: "running", stopRequested: false };
      const res = await taskDeferred.promise;
      busy[provider] = false;
      activeExecutions[provider] = null;
      return res;
    },
  ]);

  const getExecution = (provider) => activeExecutions[provider];
  const stopExecution = async (provider) => {
    const execution = activeExecutions[provider];
    if (!execution) return { outcome: "not_running" };
    stopRequested[provider] = true;
    taskDeferred.resolve({ code: 1, output: "", stoppedByUser: true });
    return { outcome: "stopped" };
  };

  const service = createTeamService(baseDeps({ runOnce, activeExecutions, getExecution, stopExecution, stopRequested, busy }));
  const proposal = await service.analyze({ goal: "ecris un fichier" });
  service.start({ proposalId: proposal.proposalId });
  await settle();

  assert.equal(service.getState().tasks[0].status, "working");

  const stopResult = await service.stopAll({ requestId: "stop-all-1" });
  assert.deepEqual(stopResult.killedProcesses, ["codex"]);
  assert.deepEqual(stopResult.terminated, ["codex"]);
  assert.equal(stopRequested.codex, true);

  await settle(6); // laisse le stop se propager a travers executeTask()

  const snap = service.getState();
  assert.equal(snap.tasks[0].status, "failed");
  assert.equal(snap.tasks[0].result.interrupted, true);
  assert.notEqual(snap.tasks[0].status, "working");
  assert.equal(snap.run.status, "stopped");

  // Idempotence : un second STOP ALL ne trouve plus rien a arreter.
  const secondStop = await service.stopAll({ requestId: "stop-all-2" });
  assert.deepEqual(secondStop.killedProcesses, []);
  assert.equal(secondStop.runsInterrupted, 0);
  assert.equal(secondStop.tasksInterrupted, 0);
});

test("STOP ALL sans rien en cours ne fait rien et ne plante pas (idempotent des le depart)", async () => {
  const service = createTeamService(baseDeps({ runOnce: makeQueuedRunOnce([]) }));
  const result = await service.stopAll({ requestId: "r1" });
  assert.deepEqual(result.killedProcesses, []);
  assert.equal(result.runsInterrupted, 0);
  assert.equal(result.tasksInterrupted, 0);
  await assert.doesNotReject(() => service.stopAll({ requestId: "r2" }));
});

// --- requestAgent -----------------------------------------------------------

test("requestAgent rejette un runId inconnu", () => {
  const service = createTeamService(baseDeps({ runOnce: makeQueuedRunOnce([]) }));
  throwsWithCode(
    () => service.requestAgent({ runId: "fantome", requestingAgentId: "x", role: "qa", reason: "besoin de tests" }),
    "RUN_NOT_FOUND"
  );
});

async function startedSimpleRun(runOnce) {
  const service = createTeamService(baseDeps({ runOnce }));
  const proposal = await service.analyze({ goal: "ecris un fichier" });
  const started = service.start({ proposalId: proposal.proposalId });
  return { service, runId: started.agents[0].runId, requesterId: started.agents[0].id };
}

test("requestAgent rejette un agent demandeur inconnu pour ce run", async () => {
  const blocker = deferred();
  const runOnce = makeQueuedRunOnce([async () => ({ code: 0, output: SIMPLE_PROPOSAL }), async () => blocker.promise]);
  const { service, runId } = await startedSimpleRun(runOnce);
  throwsWithCode(
    () => service.requestAgent({ runId, requestingAgentId: "fantome", role: "qa", reason: "raison" }),
    "AGENT_NOT_FOUND"
  );
  blocker.resolve({ code: 0, output: "ok" });
  await settle();
});

test("requestAgent rejette un role ou une raison manquants, et un provider invalide", async () => {
  const blocker = deferred();
  const runOnce = makeQueuedRunOnce([async () => ({ code: 0, output: SIMPLE_PROPOSAL }), async () => blocker.promise]);
  const { service, runId, requesterId } = await startedSimpleRun(runOnce);

  throwsWithCode(
    () => service.requestAgent({ runId, requestingAgentId: requesterId, role: "  ", reason: "raison" }),
    "INVALID_ROLE"
  );
  throwsWithCode(
    () => service.requestAgent({ runId, requestingAgentId: requesterId, role: "qa", reason: "" }),
    "MISSING_REASON"
  );
  throwsWithCode(
    () =>
      service.requestAgent({
        runId,
        requestingAgentId: requesterId,
        role: "qa",
        reason: "raison",
        preferredProvider: "gpt4",
      }),
    "INVALID_PROVIDER"
  );

  blocker.resolve({ code: 0, output: "ok" });
  await settle();
});

test("requestAgent approuve une demande valide et calcule les permissions cote serveur (jamais depuis l'appelant)", async () => {
  const blocker = deferred();
  const runOnce = makeQueuedRunOnce([async () => ({ code: 0, output: SIMPLE_PROPOSAL }), async () => blocker.promise]);
  const { service, runId, requesterId } = await startedSimpleRun(runOnce);

  const result = service.requestAgent({
    runId,
    requestingAgentId: requesterId,
    role: "qa",
    reason: "besoin de verifier les tests",
    preferredProvider: "claude",
  });
  assert.equal(result.approved, true);
  assert.equal(result.agent.provider, "claude");
  assert.equal(result.agent.parentAgentId, requesterId);
  assert.deepEqual(result.agent.permissions, ["Read", "Bash"]); // defauts du role "qa", pas fournies par l'appelant

  blocker.resolve({ code: 0, output: "ok" });
  await settle();
});

test("requestAgent refuse au-dela de la profondeur maximale", async () => {
  const blocker = deferred();
  const runOnce = makeQueuedRunOnce([async () => ({ code: 0, output: SIMPLE_PROPOSAL }), async () => blocker.promise]);
  const service = createTeamService(baseDeps({ runOnce, maxAgentDepth: 1 }));
  const proposal = await service.analyze({ goal: "ecris un fichier" });
  const started = service.start({ proposalId: proposal.proposalId });
  const runId = started.agents[0].runId;
  const rootId = started.agents[0].id;

  const first = service.requestAgent({ runId, requestingAgentId: rootId, role: "qa", reason: "premiere demande" });
  assert.equal(first.approved, true); // profondeur 1, autorisee

  const second = service.requestAgent({ runId, requestingAgentId: first.agent.id, role: "qa2", reason: "deuxieme niveau" });
  assert.equal(second.approved, false);
  assert.match(second.reason, /profondeur/);

  blocker.resolve({ code: 0, output: "ok" });
  await settle();
});

test("requestAgent refuse au-dela du plafond d'agents actifs", async () => {
  const blocker = deferred();
  const runOnce = makeQueuedRunOnce([async () => ({ code: 0, output: SIMPLE_PROPOSAL }), async () => blocker.promise]);
  const service = createTeamService(baseDeps({ runOnce, maxAgents: 2 })); // 1 agent initial + 1 seul de marge
  const proposal = await service.analyze({ goal: "ecris un fichier" });
  const started = service.start({ proposalId: proposal.proposalId });
  const runId = started.agents[0].runId;
  const rootId = started.agents[0].id;

  const first = service.requestAgent({ runId, requestingAgentId: rootId, role: "qa", reason: "ok" });
  assert.equal(first.approved, true); // 2eme agent, atteint le plafond

  const second = service.requestAgent({ runId, requestingAgentId: rootId, role: "qa2", reason: "encore un" });
  assert.equal(second.approved, false);
  assert.match(second.reason, /limite/);

  blocker.resolve({ code: 0, output: "ok" });
  await settle();
});

test("un agent qui signale un besoin de specialiste dans sa sortie declenche une demande automatique", async () => {
  const proposalWithSignal = JSON.stringify({
    complexity: "simple",
    agents: [{ id: "a1", role: "backend", provider: "codex" }],
    tasks: [{ id: "t1", title: "Analyser les RLS policies", assignedAgentId: "a1", dependencies: [], files: [] }],
  });
  const taskOutput = [
    "Voici mon analyse...",
    JSON.stringify({ type: "agent_request", role: "postgresql-specialist", reason: "RLS complexe", preferredProvider: "codex" }),
    JSON.stringify({ taskResult: { verdict: "passed", summary: "Analyse terminee, specialiste requis pour la suite.", checks: [] } }),
  ].join("\n");
  const runOnce = makeQueuedRunOnce([
    async () => ({ code: 0, output: proposalWithSignal }),
    async () => ({ code: 0, output: taskOutput }),
  ]);
  const service = createTeamService(baseDeps({ runOnce }));
  const proposal = await service.analyze({ goal: "verifie la securite" });
  service.start({ proposalId: proposal.proposalId });
  await settle(6);

  const snap = service.getState();
  assert.equal(snap.agents.length, 2);
  const newAgent = snap.agents.find((a) => a.role === "postgresql-specialist");
  assert.ok(newAgent);
  assert.equal(newAgent.parentAgentId, snap.agents.find((a) => a.role === "backend").id);
});

test("un objet {type:agent_request} incomplet (role/reason manquants) n'est PAS reconnu comme une demande", async () => {
  const proposalSimple = JSON.stringify({
    complexity: "simple",
    agents: [{ id: "a1", role: "backend", provider: "codex" }],
    tasks: [{ id: "t1", title: "Ecrire un exemple de config", assignedAgentId: "a1", dependencies: [], files: [] }],
  });
  // Cas realiste d'accident : l'agent produit un JSON d'exemple dans le
  // cadre normal de sa tache, qui contient incidemment "type":"agent_request"
  // mais sans role/reason valides — ca ne doit JAMAIS creer d'agent.
  const taskOutput = [
    "Voici un exemple de payload que le webhook pourrait recevoir :",
    JSON.stringify({ type: "agent_request", note: "ceci n'est qu'un exemple de donnees, pas une vraie demande" }),
    JSON.stringify({ taskResult: { verdict: "passed", summary: "Exemple ecrit dans la reponse.", checks: [] } }),
  ].join("\n");
  const runOnce = makeQueuedRunOnce([
    async () => ({ code: 0, output: proposalSimple }),
    async () => ({ code: 0, output: taskOutput }),
  ]);
  const service = createTeamService(baseDeps({ runOnce }));
  const proposal = await service.analyze({ goal: "ecris une config" });
  service.start({ proposalId: proposal.proposalId });
  await settle(6);

  const snap = service.getState();
  assert.equal(snap.tasks[0].status, "completed"); // le verdict passed est bien pris en compte
  assert.equal(snap.agents.length, 1); // mais l'objet agent_request incomplet n'a jamais cree d'agent
});

// --- init() : persistance + reconciliation apres redemarrage ---------------

test("init() recharge l'etat persiste et reconcilie les taches restees working", () => {
  const stateFile = tempStateFile();
  const persistence = require("../orchestrator/persistence");
  const oldState = persistence.defaultState();
  oldState.runs.push({ id: "run-1", projectId: "p1", status: "executing", createdAt: "x", startedAt: "x", completedAt: null });
  oldState.tasks.push({
    id: "task-1",
    title: "Ancienne tache",
    runId: "run-1",
    status: "working",
    dependencies: [],
    files: [],
    result: null,
    reviewCount: 0,
    maxReviewRounds: 2,
    createdAt: "x",
    startedAt: "x",
    completedAt: null,
  });
  persistence.saveState(oldState, stateFile);

  const service = createTeamService(baseDeps({ runOnce: makeQueuedRunOnce([]), stateFile }));
  service.init();

  const reloaded = persistence.loadState(stateFile);
  const task = reloaded.state.tasks.find((t) => t.id === "task-1");
  assert.equal(task.status, "failed");
  assert.equal(task.result.interrupted, true);
  assert.equal(task.result.recoveryRequired, true);
});

test("init() recupere un fichier d'etat corrompu sans planter et journalise l'incident", () => {
  const stateFile = tempStateFile();
  fs.writeFileSync(stateFile, "{ pas du json valide", "utf8");

  const service = createTeamService(baseDeps({ runOnce: makeQueuedRunOnce([]), stateFile }));
  assert.doesNotThrow(() => service.init());

  const events = decisions.getEvents();
  assert.ok(events.some((e) => e.type === "state_corrupted"));
});

// --- P1.1 : remediation automatique apres un verdict QA "failed" -----------
// Scenario reel reproduit (voir le plan) : un agent backend (Claude) et un
// agent frontend (Codex) terminent chacun leur tache de creation, puis un
// agent QA (Claude) detecte un probleme d'integration entre les deux
// fichiers produits et le rapporte via issues[] structurees.

function buildRemediationProposal({ qaAcceptanceCriteria } = {}) {
  const qaTask = { id: "t3", title: "QA integration", assignedAgentId: "a3", taskType: "verify", dependencies: ["t1", "t2"], files: [] };
  if (qaAcceptanceCriteria !== undefined) qaTask.acceptanceCriteria = qaAcceptanceCriteria; // QA Guard 2, omis => []
  return JSON.stringify({
    complexity: "complex",
    reason: "Backend + frontend + verification d'integration.",
    agents: [
      { id: "a1", role: "backend", provider: "claude", objective: "API" },
      { id: "a2", role: "frontend", provider: "codex", objective: "UI" },
      { id: "a3", role: "qa", provider: "claude", objective: "Verification d'integration" },
    ],
    tasks: [
      { id: "t1", title: "Backend API", assignedAgentId: "a1", taskType: "create", dependencies: [], files: ["backend.js"] },
      { id: "t2", title: "Frontend UI", assignedAgentId: "a2", taskType: "create", dependencies: [], files: ["frontend.js"] },
      qaTask,
    ],
  });
}

const PASSED_VERDICT = JSON.stringify({
  taskResult: { verdict: "passed", summary: "Integration correcte.", checks: [] },
});

const FAILED_VERDICT_WITH_ISSUES = JSON.stringify({
  taskResult: {
    verdict: "failed",
    summary: "Le frontend envoie 'description' mais le backend attend 'label'.",
    checks: [],
    issues: [
      {
        id: "issue-1",
        severity: "high",
        category: "integration",
        description: "Le frontend envoie description mais le backend attend label",
        files: ["backend.js", "frontend.js"],
      },
    ],
  },
});

const FAILED_VERDICT_NO_FILES = JSON.stringify({
  taskResult: {
    verdict: "failed",
    summary: "Quelque chose ne va pas, mais impossible de designer un fichier precis.",
    checks: [],
    issues: [{ id: "issue-1", severity: "medium", category: "general", description: "Comportement suspect general", files: [] }],
  },
});

const FAILED_VERDICT_UNKNOWN_FILE = JSON.stringify({
  taskResult: {
    verdict: "failed",
    summary: "Probleme detecte dans un fichier hors perimetre connu.",
    checks: [],
    issues: [
      {
        id: "issue-1",
        severity: "medium",
        category: "general",
        description: "Probleme dans un fichier que personne n'a produit dans ce run",
        files: ["fichier-inconnu.js"],
      },
    ],
  },
});

// Mock runOnce base sur le CONTENU du prompt (jamais l'ordre d'invocation ni
// le provider seul) : backend et QA partagent le meme provider ("claude"),
// donc seul le titre/les fichiers de la tache (presents dans buildTaskPrompt)
// permettent de distinguer de facon fiable quelle tache est en train de
// s'executer, quel que soit l'ordre reel choisi par le dispatcher.
function buildRemediationRunOnce({
  projectDir,
  initialQaOutput = FAILED_VERDICT_WITH_ISSUES,
  retryVerdictOutput = PASSED_VERDICT,
  breakBackendCorrection = false,
  qaAcceptanceCriteria,
}) {
  return async (provider, prompt) => {
    if (prompt.includes("Analyse la complexite")) return { code: 0, output: buildRemediationProposal({ qaAcceptanceCriteria }) };
    // Ancre precise sur "Ta tache (type: ...) : <titre>." -- jamais une simple
    // recherche du titre, qui apparaitrait AUSSI dans le resume des
    // dependances d une tache avale (ex: le prompt de QA mentionne "Backend
    // API" dans ce qui a deja ete fait par ses dependances).
    if (prompt.includes("Ta tache (type: create) : Backend API")) {
      fs.writeFileSync(path.join(projectDir, "backend.js"), "// backend v1", "utf8");
      return { code: 0, output: "ok" };
    }
    if (prompt.includes("Ta tache (type: create) : Frontend UI")) {
      fs.writeFileSync(path.join(projectDir, "frontend.js"), "// frontend v1", "utf8");
      return { code: 0, output: "ok" };
    }
    if (prompt.includes("Ta tache (type: verify) : QA integration")) {
      return { code: 0, output: initialQaOutput };
    }
    if (prompt.includes("Ta tache (type: modify) : Corriger") && prompt.includes("Fichiers concernes : backend.js")) {
      if (!breakBackendCorrection) fs.writeFileSync(path.join(projectDir, "backend.js"), "// backend corrige", "utf8");
      return { code: 0, output: "ok" }; // breakBackendCorrection : pretend reussir sans rien ecrire
    }
    if (prompt.includes("Ta tache (type: modify) : Corriger") && prompt.includes("Fichiers concernes : frontend.js")) {
      fs.writeFileSync(path.join(projectDir, "frontend.js"), "// frontend corrige", "utf8");
      return { code: 0, output: "ok" };
    }
    if (prompt.includes("Ta tache (type: verify) : Re-verification QA")) {
      return { code: 0, output: retryVerdictOutput };
    }
    throw new Error(`runOnce: prompt non reconnu dans ce test : ${prompt.slice(0, 200)}`);
  };
}

test("QA passed => run done, aucune correction, remediationCycles reste 0", async () => {
  const projectDir = tempProjectDir();
  const runOnce = buildRemediationRunOnce({ projectDir, initialQaOutput: PASSED_VERDICT });
  const service = createTeamService(baseDeps({ projectDir, runOnce }));
  const proposal = await service.analyze({ goal: "backend + frontend + qa" });
  service.start({ proposalId: proposal.proposalId });
  await settle(10);

  const snap = service.getState();
  assert.equal(snap.run.status, "done");
  assert.equal(snap.run.remediationCycles, 0);
  assert.equal(snap.tasks.length, 3); // aucune tache de correction/retry ajoutee
});

test("QA failed + 1 issue (fichiers possedes par des agents existants) => une tache de correction par agent proprietaire", async () => {
  const projectDir = tempProjectDir();
  const runOnce = buildRemediationRunOnce({ projectDir });
  const service = createTeamService(baseDeps({ projectDir, runOnce }));
  const proposal = await service.analyze({ goal: "backend + frontend + qa" });
  service.start({ proposalId: proposal.proposalId });
  await settle(12);

  const snap = service.getState();
  const backendAgent = snap.agents.find((a) => a.role === "backend");
  const frontendAgent = snap.agents.find((a) => a.role === "frontend");
  const corrections = snap.tasks.filter((t) => t.title.startsWith("Corriger"));
  assert.equal(corrections.length, 2); // 2 fichiers, 2 proprietaires distincts => 2 taches distinctes

  const backendCorrection = corrections.find((t) => t.files.includes("backend.js"));
  const frontendCorrection = corrections.find((t) => t.files.includes("frontend.js"));
  assert.ok(backendCorrection && frontendCorrection);
  assert.equal(backendCorrection.assignedAgentId, backendAgent.id);
  assert.equal(frontendCorrection.assignedAgentId, frontendAgent.id);
  assert.deepEqual(backendCorrection.files, ["backend.js"]); // jamais le fichier de l'autre agent
  assert.deepEqual(frontendCorrection.files, ["frontend.js"]);
});

test("correction completee => une tache de re-verification QA est creee, dependante des corrections", async () => {
  const projectDir = tempProjectDir();
  const runOnce = buildRemediationRunOnce({ projectDir });
  const service = createTeamService(baseDeps({ projectDir, runOnce }));
  const proposal = await service.analyze({ goal: "backend + frontend + qa" });
  service.start({ proposalId: proposal.proposalId });
  await settle(12);

  const snap = service.getState();
  const corrections = snap.tasks.filter((t) => t.title.startsWith("Corriger"));
  const retryTask = snap.tasks.find((t) => t.title.startsWith("Re-verification QA"));
  assert.ok(retryTask, "une tache de re-verification aurait du etre creee");
  assert.equal(retryTask.taskType, "verify"); // preserve le type de la tache QA d'origine
  assert.deepEqual(retryTask.dependencies.slice().sort(), corrections.map((t) => t.id).sort());
  for (const c of corrections) assert.equal(c.status, "completed");
});

test("retry QA passed => run termine done", async () => {
  const projectDir = tempProjectDir();
  const runOnce = buildRemediationRunOnce({ projectDir, retryVerdictOutput: PASSED_VERDICT });
  const service = createTeamService(baseDeps({ projectDir, runOnce }));
  const proposal = await service.analyze({ goal: "backend + frontend + qa" });
  service.start({ proposalId: proposal.proposalId });
  await settle(14);

  const snap = service.getState();
  assert.equal(snap.run.status, "done");
  assert.equal(snap.run.remediationCycles, 1);
  const retryTask = snap.tasks.find((t) => t.title.startsWith("Re-verification QA"));
  assert.equal(retryTask.status, "completed");
});

test('QA failed deux fois de suite (maxRemediationCycles: 1) => needs_human_review, jamais de 3e cycle', async () => {
  const projectDir = tempProjectDir();
  const runOnce = buildRemediationRunOnce({ projectDir, retryVerdictOutput: FAILED_VERDICT_WITH_ISSUES });
  const service = createTeamService(baseDeps({ projectDir, runOnce, maxRemediationCycles: 1 }));
  const proposal = await service.analyze({ goal: "backend + frontend + qa" });
  service.start({ proposalId: proposal.proposalId });
  await settle(16);

  const snap = service.getState();
  assert.equal(snap.run.status, "needs_human_review");
  assert.equal(snap.run.remediationCycles, 1); // le plafond est atteint, jamais depasse
  const retries = snap.tasks.filter((t) => t.title.startsWith("Re-verification QA"));
  assert.equal(retries.length, 1); // un seul cycle tente, pas de 2e correction+retry
  const event = decisions.getEvents(snap.run.id).find((e) => e.type === "run_needs_human_review");
  assert.ok(event && /plafond/i.test(event.payload.reason));
});

test("issue sans fichier (files: []) => needs_human_review immediatement, aucune correction, aucun nouvel agent", async () => {
  const projectDir = tempProjectDir();
  const runOnce = buildRemediationRunOnce({ projectDir, initialQaOutput: FAILED_VERDICT_NO_FILES });
  const service = createTeamService(baseDeps({ projectDir, runOnce }));
  const proposal = await service.analyze({ goal: "backend + frontend + qa" });
  service.start({ proposalId: proposal.proposalId });
  await settle(10);

  const snap = service.getState();
  assert.equal(snap.run.status, "needs_human_review");
  assert.equal(snap.run.remediationCycles, 0); // rien n'a ete tente : le compteur ne bouge pas
  assert.equal(snap.tasks.length, 3); // aucune tache de correction/retry ajoutee
  assert.equal(snap.agents.length, 3); // aucun nouvel agent "developer" invente
  const event = decisions.getEvents(snap.run.id).find((e) => e.type === "run_needs_human_review");
  assert.ok(event && /aucun fichier/i.test(event.payload.reason));
});

test("issue avec un fichier hors perimetre connu => needs_human_review, aucune correction, aucun nouvel agent", async () => {
  const projectDir = tempProjectDir();
  const runOnce = buildRemediationRunOnce({ projectDir, initialQaOutput: FAILED_VERDICT_UNKNOWN_FILE });
  const service = createTeamService(baseDeps({ projectDir, runOnce }));
  const proposal = await service.analyze({ goal: "backend + frontend + qa" });
  service.start({ proposalId: proposal.proposalId });
  await settle(10);

  const snap = service.getState();
  assert.equal(snap.run.status, "needs_human_review");
  assert.equal(snap.run.remediationCycles, 0);
  assert.equal(snap.tasks.length, 3);
  assert.equal(snap.agents.length, 3);
  const event = decisions.getEvents(snap.run.id).find((e) => e.type === "run_needs_human_review");
  assert.ok(event && /proprietaire/i.test(event.payload.reason));
});

test("une tache de correction qui echoue => needs_human_review, jamais de run coince ni de nouvelle boucle", async () => {
  const projectDir = tempProjectDir();
  const runOnce = buildRemediationRunOnce({ projectDir, breakBackendCorrection: true });
  const service = createTeamService(baseDeps({ projectDir, runOnce }));
  const proposal = await service.analyze({ goal: "backend + frontend + qa" });
  service.start({ proposalId: proposal.proposalId });
  await settle(16);

  const snap = service.getState();
  const backendCorrection = snap.tasks.find((t) => t.title.startsWith("Corriger") && t.files.includes("backend.js"));
  const frontendCorrection = snap.tasks.find((t) => t.title.startsWith("Corriger") && t.files.includes("frontend.js"));
  const retryTask = snap.tasks.find((t) => t.title.startsWith("Re-verification QA"));
  assert.equal(backendCorrection.status, "failed"); // agent avec permission d'ecrire, n'a rien ecrit
  // P1.2 : l'issue partagee fait de backend l'owner (premier fichier de
  // issue.files) et de frontend son follower — puisque l'owner echoue,
  // frontend ne demarre JAMAIS (reste "pending"), il ne "complete" plus
  // independamment comme avant P1.2.
  assert.equal(frontendCorrection.status, "pending");
  assert.deepEqual(frontendCorrection.dependencies, [backendCorrection.id]);
  // Jamais dispatche => jamais modifie : le fichier garde exactement son
  // contenu d'avant la tentative de correction (ecrit par la tache de
  // creation initiale du frontend).
  assert.equal(fs.readFileSync(path.join(projectDir, "frontend.js"), "utf8"), "// frontend v1");
  assert.equal(retryTask.status, "pending"); // ne deviendra jamais ready (dependance definitivement failed)
  assert.equal(snap.run.status, "needs_human_review");
});

test("STOP ALL pendant une remediation en cours => arret propre, aucune tache ready/working/pending restante", async () => {
  const projectDir = tempProjectDir();
  const activeExecutions = { claude: null, codex: null };
  const stopRequested = { claude: false, codex: false };
  const busy = { claude: false, codex: false };
  const backendCorrectionDeferred = deferred();
  const getExecution = (provider) => activeExecutions[provider];
  const stopExecution = async (provider) => {
    const execution = activeExecutions[provider];
    if (!execution) return { outcome: "not_running" };
    stopRequested[provider] = true;
    backendCorrectionDeferred.resolve({ code: 1, output: "", stoppedByUser: true });
    return { outcome: "stopped" };
  };

  const runOnce = async (provider, prompt) => {
    if (prompt.includes("Analyse la complexite")) return { code: 0, output: buildRemediationProposal() };
    // Ancre precise sur "Ta tache (type: ...) : <titre>." -- jamais une simple
    // recherche du titre, qui apparaitrait AUSSI dans le resume des
    // dependances d une tache avale (ex: le prompt de QA mentionne "Backend
    // API" dans ce qui a deja ete fait par ses dependances).
    if (prompt.includes("Ta tache (type: create) : Backend API")) {
      fs.writeFileSync(path.join(projectDir, "backend.js"), "// v1", "utf8");
      return { code: 0, output: "ok" };
    }
    if (prompt.includes("Ta tache (type: create) : Frontend UI")) {
      fs.writeFileSync(path.join(projectDir, "frontend.js"), "// v1", "utf8");
      return { code: 0, output: "ok" };
    }
    if (prompt.includes("Ta tache (type: verify) : QA integration")) {
      return { code: 0, output: FAILED_VERDICT_WITH_ISSUES };
    }
    if (prompt.includes("Ta tache (type: modify) : Corriger") && prompt.includes("Fichiers concernes : frontend.js")) {
      fs.writeFileSync(path.join(projectDir, "frontend.js"), "// corrige", "utf8");
      return { code: 0, output: "ok" };
    }
    if (prompt.includes("Ta tache (type: modify) : Corriger") && prompt.includes("Fichiers concernes : backend.js")) {
      // Reproduit le comportement REEL de runOnce/executionOwnership
      // (SEC-P0.7B-FIX1 + SEC-P0.7C) : une execution TRACKEE, jamais un
      // ChildProcess brut avec .kill() (retire de teamService.stopAll).
      busy.claude = true;
      activeExecutions.claude = { executionId: "backend-correction", provider: "claude", ownershipId: "own-backend-correction", state: "running", stopRequested: false };
      const res = await backendCorrectionDeferred.promise;
      busy.claude = false;
      activeExecutions.claude = null;
      return res;
    }
    throw new Error(`prompt inattendu pendant STOP ALL : ${prompt.slice(0, 200)}`);
  };

  const service = createTeamService(baseDeps({ projectDir, runOnce, activeExecutions, getExecution, stopExecution, stopRequested, busy }));
  const proposal = await service.analyze({ goal: "backend + frontend + qa" });
  service.start({ proposalId: proposal.proposalId });
  // P1.2 : backend (owner du premier fichier de l'issue) se bloque sur le
  // deferred ; frontend (follower) ne peut PAS demarrer tant que backend
  // n'est pas "completed" — il reste "pending", c'est justement le cas
  // qu'on veut couvrir ici (STOP ALL alors qu'un follower n'a jamais ete
  // dispatche).
  await settle(14);

  const midState = service.getState();
  const backendCorrection = midState.tasks.find((t) => t.title.startsWith("Corriger") && t.files.includes("backend.js"));
  const frontendCorrection = midState.tasks.find((t) => t.title.startsWith("Corriger") && t.files.includes("frontend.js"));
  assert.ok(backendCorrection, "la tache de correction backend aurait du etre creee");
  assert.equal(backendCorrection.status, "working");
  assert.equal(frontendCorrection.status, "pending"); // follower jamais demarre, en attente de l'owner

  await service.stopAll({ requestId: "stop-during-remediation" });
  await settle(6);

  const finalState = service.getState();
  assert.equal(finalState.run.status, "stopped");
  for (const t of finalState.tasks) {
    assert.ok(!["ready", "working", "pending"].includes(t.status), `tache "${t.title}" est restee en etat ${t.status}`);
  }
  // Le follower, jamais dispatche, est bien force "failed"+interrupted
  // depuis "pending" (transition explicitement autorisee, voir TRANSITIONS).
  const finalFrontendCorrection = finalState.tasks.find((t) => t.id === frontendCorrection.id);
  assert.equal(finalFrontendCorrection.status, "failed");
  assert.equal(finalFrontendCorrection.result.interrupted, true);
});

test("redemarrage pendant une remediation (correction working au moment du 'crash') => reconciliee, run regle a needs_human_review", async () => {
  const projectDir = tempProjectDir();
  const stateFile = tempStateFile();
  const stuckForever = deferred(); // jamais resolue : simule un redemarrage serveur avant la reponse du CLI

  const runOnceA = async (provider, prompt) => {
    if (prompt.includes("Analyse la complexite")) return { code: 0, output: buildRemediationProposal() };
    // Ancre precise sur "Ta tache (type: ...) : <titre>." -- jamais une simple
    // recherche du titre, qui apparaitrait AUSSI dans le resume des
    // dependances d une tache avale (ex: le prompt de QA mentionne "Backend
    // API" dans ce qui a deja ete fait par ses dependances).
    if (prompt.includes("Ta tache (type: create) : Backend API")) {
      fs.writeFileSync(path.join(projectDir, "backend.js"), "// v1", "utf8");
      return { code: 0, output: "ok" };
    }
    if (prompt.includes("Ta tache (type: create) : Frontend UI")) {
      fs.writeFileSync(path.join(projectDir, "frontend.js"), "// v1", "utf8");
      return { code: 0, output: "ok" };
    }
    if (prompt.includes("Ta tache (type: verify) : QA integration")) {
      return { code: 0, output: FAILED_VERDICT_WITH_ISSUES };
    }
    if (prompt.includes("Ta tache (type: modify) : Corriger") && prompt.includes("Fichiers concernes : frontend.js")) {
      fs.writeFileSync(path.join(projectDir, "frontend.js"), "// corrige", "utf8");
      return { code: 0, output: "ok" };
    }
    if (prompt.includes("Ta tache (type: modify) : Corriger") && prompt.includes("Fichiers concernes : backend.js")) {
      return stuckForever.promise;
    }
    throw new Error(`prompt inattendu (serviceA) : ${prompt.slice(0, 200)}`);
  };

  const serviceA = createTeamService(baseDeps({ projectDir, runOnce: runOnceA, stateFile }));
  const proposal = await serviceA.analyze({ goal: "backend + frontend + qa" });
  serviceA.start({ proposalId: proposal.proposalId });
  await settle(14);

  const midState = serviceA.getState();
  const backendCorrection = midState.tasks.find((t) => t.title.startsWith("Corriger") && t.files.includes("backend.js"));
  assert.ok(backendCorrection);
  assert.equal(backendCorrection.status, "working"); // "crash" simule ici, jamais termine

  // Nouveau service = nouveau "processus serveur" qui recharge le meme
  // fichier d'etat : aucun appel CLI ne doit avoir lieu (choix conservateur
  // au redemarrage, voir le plan section 5) — ce mock plante si on l'appelle.
  const runOnceB = async () => {
    throw new Error("aucun appel CLI ne doit avoir lieu au redemarrage (redemarrage conservateur)");
  };
  const serviceB = createTeamService(baseDeps({ projectDir, runOnce: runOnceB, stateFile }));
  serviceB.init();

  const finalState = serviceB.getState();
  const reconciledTask = finalState.tasks.find((t) => t.id === backendCorrection.id);
  assert.equal(reconciledTask.status, "failed");
  assert.equal(reconciledTask.result.interrupted, true);
  assert.equal(finalState.run.status, "needs_human_review");
});

// --- P1.2 : ordonnancement owner -> follower(s) pour les corrections -------
// multi-agents d'une meme issue (voir le plan). "Owner" = agent proprietaire
// du PREMIER fichier liste dans issue.files : un pur mecanisme
// d'ordonnancement deterministe, jamais une autorite architecturale.

test("P1.2 : reproduction du cas reel label/description => la correction frontend depend de la correction backend (owner = premier fichier)", async () => {
  const projectDir = tempProjectDir();
  const runOnce = buildRemediationRunOnce({ projectDir });
  const service = createTeamService(baseDeps({ projectDir, runOnce }));
  const proposal = await service.analyze({ goal: "backend + frontend + qa" });
  service.start({ proposalId: proposal.proposalId });
  await settle(12);

  const snap = service.getState();
  const backendCorrection = snap.tasks.find((t) => t.title.startsWith("Corriger") && t.files.includes("backend.js"));
  const frontendCorrection = snap.tasks.find((t) => t.title.startsWith("Corriger") && t.files.includes("frontend.js"));
  assert.ok(backendCorrection && frontendCorrection);
  // FAILED_VERDICT_WITH_ISSUES liste files:["backend.js","frontend.js"] --
  // backend.js est le PREMIER fichier => backend est l'owner.
  assert.deepEqual(backendCorrection.dependencies, []);
  assert.deepEqual(frontendCorrection.dependencies, [backendCorrection.id]);
});

test("P1.2 : la correction frontend ne demarre reellement qu'apres que la correction backend soit completee, et voit son resultat reel", async () => {
  const projectDir = tempProjectDir();
  const order = [];
  const backendDeferred = deferred();
  let frontendPrompt = null;

  const runOnce = async (provider, prompt) => {
    if (prompt.includes("Analyse la complexite")) return { code: 0, output: buildRemediationProposal() };
    if (prompt.includes("Ta tache (type: create) : Backend API")) {
      fs.writeFileSync(path.join(projectDir, "backend.js"), "// backend v1", "utf8");
      return { code: 0, output: "ok" };
    }
    if (prompt.includes("Ta tache (type: create) : Frontend UI")) {
      fs.writeFileSync(path.join(projectDir, "frontend.js"), "// frontend v1", "utf8");
      return { code: 0, output: "ok" };
    }
    if (prompt.includes("Ta tache (type: verify) : QA integration")) {
      return { code: 0, output: FAILED_VERDICT_WITH_ISSUES };
    }
    if (prompt.includes("Ta tache (type: modify) : Corriger") && prompt.includes("Fichiers concernes : backend.js")) {
      order.push("backend-correction-start");
      await backendDeferred.promise;
      fs.writeFileSync(path.join(projectDir, "backend.js"), "// backend corrige", "utf8");
      order.push("backend-correction-end");
      return { code: 0, output: "Le backend accepte desormais le champ description au lieu de label." };
    }
    if (prompt.includes("Ta tache (type: modify) : Corriger") && prompt.includes("Fichiers concernes : frontend.js")) {
      order.push("frontend-correction-start");
      frontendPrompt = prompt;
      fs.writeFileSync(path.join(projectDir, "frontend.js"), "// frontend corrige", "utf8");
      return { code: 0, output: "ok" };
    }
    if (prompt.includes("Ta tache (type: verify) : Re-verification QA")) {
      return { code: 0, output: PASSED_VERDICT };
    }
    throw new Error(`prompt inattendu : ${prompt.slice(0, 200)}`);
  };

  const service = createTeamService(baseDeps({ projectDir, runOnce }));
  const proposal = await service.analyze({ goal: "backend + frontend + qa" });
  service.start({ proposalId: proposal.proposalId });
  // Laisse backend/frontend se creer, QA echouer, les 2 corrections se
  // creer, et la correction backend (owner) demarrer et se bloquer.
  await settle(10);

  assert.deepEqual(order, ["backend-correction-start"]); // frontend n'a PAS encore demarre
  const midCorrection = service
    .getState()
    .tasks.find((t) => t.title.startsWith("Corriger") && t.files.includes("frontend.js"));
  assert.equal(midCorrection.status, "pending");

  backendDeferred.resolve();
  await settle(8);

  assert.deepEqual(order, ["backend-correction-start", "backend-correction-end", "frontend-correction-start"]);
  assert.ok(
    frontendPrompt && frontendPrompt.includes("Le backend accepte desormais le champ description au lieu de label."),
    "le prompt de la correction frontend devrait contenir le resultat REEL de la correction backend (depSummaries)"
  );
});

test("P1.2 : 3 agents sur la meme issue => les 2 followers dependent SEULEMENT de l'owner et peuvent s'executer en parallele entre eux", async () => {
  const projectDir = tempProjectDir();
  const order = [];
  const yDeferred = deferred();
  const zDeferred = deferred();

  const proposal3 = JSON.stringify({
    complexity: "complex",
    agents: [
      { id: "a1", role: "backend", provider: "claude" },
      { id: "a2", role: "frontend", provider: "codex" },
      { id: "a3", role: "devops", provider: "claude" },
      { id: "a4", role: "qa", provider: "claude" },
    ],
    tasks: [
      { id: "t1", title: "Module X", assignedAgentId: "a1", taskType: "create", dependencies: [], files: ["x.js"] },
      { id: "t2", title: "Module Y", assignedAgentId: "a2", taskType: "create", dependencies: [], files: ["y.js"] },
      { id: "t3", title: "Module Z", assignedAgentId: "a3", taskType: "create", dependencies: [], files: ["z.js"] },
      { id: "t4", title: "QA globale", assignedAgentId: "a4", taskType: "verify", dependencies: ["t1", "t2", "t3"], files: [] },
    ],
  });

  const issueXYZ = JSON.stringify({
    taskResult: {
      verdict: "failed",
      summary: "Contrat partage incoherent entre X, Y et Z.",
      checks: [],
      issues: [
        {
          id: "issue-1",
          severity: "high",
          category: "integration",
          description: "X, Y et Z doivent partager la meme convention",
          files: ["x.js", "y.js", "z.js"],
        },
      ],
    },
  });

  const runOnce = async (provider, prompt) => {
    if (prompt.includes("Analyse la complexite")) return { code: 0, output: proposal3 };
    if (prompt.includes("Ta tache (type: create) : Module X")) {
      fs.writeFileSync(path.join(projectDir, "x.js"), "// x v1", "utf8");
      return { code: 0, output: "ok" };
    }
    if (prompt.includes("Ta tache (type: create) : Module Y")) {
      fs.writeFileSync(path.join(projectDir, "y.js"), "// y v1", "utf8");
      return { code: 0, output: "ok" };
    }
    if (prompt.includes("Ta tache (type: create) : Module Z")) {
      fs.writeFileSync(path.join(projectDir, "z.js"), "// z v1", "utf8");
      return { code: 0, output: "ok" };
    }
    if (prompt.includes("Ta tache (type: verify) : QA globale")) {
      return { code: 0, output: issueXYZ };
    }
    if (prompt.includes("Ta tache (type: modify) : Corriger") && prompt.includes("Fichiers concernes : x.js")) {
      fs.writeFileSync(path.join(projectDir, "x.js"), "// x corrige", "utf8");
      return { code: 0, output: "ok" };
    }
    if (prompt.includes("Ta tache (type: modify) : Corriger") && prompt.includes("Fichiers concernes : y.js")) {
      order.push("y-start");
      await yDeferred.promise;
      fs.writeFileSync(path.join(projectDir, "y.js"), "// y corrige", "utf8");
      order.push("y-end");
      return { code: 0, output: "ok" };
    }
    if (prompt.includes("Ta tache (type: modify) : Corriger") && prompt.includes("Fichiers concernes : z.js")) {
      order.push("z-start");
      await zDeferred.promise;
      fs.writeFileSync(path.join(projectDir, "z.js"), "// z corrige", "utf8");
      order.push("z-end");
      return { code: 0, output: "ok" };
    }
    if (prompt.includes("Ta tache (type: verify) : Re-verification QA")) {
      return { code: 0, output: PASSED_VERDICT };
    }
    throw new Error(`prompt inattendu : ${prompt.slice(0, 200)}`);
  };

  const service = createTeamService(baseDeps({ projectDir, runOnce }));
  const proposalRes = await service.analyze({ goal: "x + y + z + qa" });
  service.start({ proposalId: proposalRes.proposalId });
  // Laisse X/Y/Z se creer, QA echouer, les 3 corrections se creer, X (owner)
  // se corriger, puis Y et Z (followers) demarrer et se bloquer chacun sur
  // leur propre deferred.
  await settle(20);

  const midState = service.getState();
  const xCorrection = midState.tasks.find((t) => t.title.startsWith("Corriger") && t.files.includes("x.js"));
  const yCorrection = midState.tasks.find((t) => t.title.startsWith("Corriger") && t.files.includes("y.js"));
  const zCorrection = midState.tasks.find((t) => t.title.startsWith("Corriger") && t.files.includes("z.js"));
  assert.deepEqual(xCorrection.dependencies, []); // owner : premier fichier de issue.files
  assert.deepEqual(yCorrection.dependencies, [xCorrection.id]);
  assert.deepEqual(zCorrection.dependencies, [xCorrection.id]); // PAS de dependance sur y
  assert.deepEqual(order.slice().sort(), ["y-start", "z-start"]); // les 2 followers ont demarre sans s'attendre l'un l'autre

  yDeferred.resolve();
  zDeferred.resolve();
  await settle(10);
  assert.equal(service.getState().run.status, "done");
});

test("P1.2 : deux issues independantes (aucun agent commun) dans le meme cycle => ordonnees separement, parallelisme croise preserve", async () => {
  const projectDir = tempProjectDir();

  const proposal4 = JSON.stringify({
    complexity: "complex",
    agents: [
      { id: "a1", role: "backend", provider: "claude" },
      { id: "a2", role: "frontend", provider: "codex" },
      { id: "a3", role: "devops", provider: "codex" },
      { id: "a4", role: "developer", provider: "claude" },
      { id: "a5", role: "qa", provider: "claude" },
    ],
    tasks: [
      { id: "t1", title: "Module A", assignedAgentId: "a1", taskType: "create", dependencies: [], files: ["a.js"] },
      { id: "t2", title: "Module B", assignedAgentId: "a2", taskType: "create", dependencies: [], files: ["b.js"] },
      { id: "t3", title: "Module C", assignedAgentId: "a3", taskType: "create", dependencies: [], files: ["c.js"] },
      { id: "t4", title: "Module D", assignedAgentId: "a4", taskType: "create", dependencies: [], files: ["d.js"] },
      {
        id: "t5",
        title: "QA globale",
        assignedAgentId: "a5",
        taskType: "verify",
        dependencies: ["t1", "t2", "t3", "t4"],
        files: [],
      },
    ],
  });

  const issueABCD = JSON.stringify({
    taskResult: {
      verdict: "failed",
      summary: "Deux problemes d'integration independants.",
      checks: [],
      issues: [
        { id: "issue-1", severity: "high", category: "integration", description: "A et B doivent s'accorder", files: ["a.js", "b.js"] },
        { id: "issue-2", severity: "high", category: "integration", description: "C et D doivent s'accorder", files: ["c.js", "d.js"] },
      ],
    },
  });

  const runOnce = async (provider, prompt) => {
    if (prompt.includes("Analyse la complexite")) return { code: 0, output: proposal4 };
    for (const [title, file] of [
      ["Module A", "a.js"],
      ["Module B", "b.js"],
      ["Module C", "c.js"],
      ["Module D", "d.js"],
    ]) {
      if (prompt.includes(`Ta tache (type: create) : ${title}`)) {
        fs.writeFileSync(path.join(projectDir, file), `// ${file} v1`, "utf8");
        return { code: 0, output: "ok" };
      }
    }
    if (prompt.includes("Ta tache (type: verify) : QA globale")) {
      return { code: 0, output: issueABCD };
    }
    for (const file of ["a.js", "b.js", "c.js", "d.js"]) {
      if (prompt.includes("Ta tache (type: modify) : Corriger") && prompt.includes(`Fichiers concernes : ${file}`)) {
        fs.writeFileSync(path.join(projectDir, file), `// ${file} corrige`, "utf8");
        return { code: 0, output: "ok" };
      }
    }
    if (prompt.includes("Ta tache (type: verify) : Re-verification QA")) {
      return { code: 0, output: PASSED_VERDICT };
    }
    throw new Error(`prompt inattendu : ${prompt.slice(0, 200)}`);
  };

  const service = createTeamService(baseDeps({ projectDir, runOnce }));
  const proposalRes = await service.analyze({ goal: "a + b + c + d + qa" });
  service.start({ proposalId: proposalRes.proposalId });
  await settle(24);

  const snap = service.getState();
  const byFile = (f) => snap.tasks.find((t) => t.title.startsWith("Corriger") && t.files.includes(f));
  const aCorrection = byFile("a.js");
  const bCorrection = byFile("b.js");
  const cCorrection = byFile("c.js");
  const dCorrection = byFile("d.js");
  assert.deepEqual(aCorrection.dependencies, []); // owner de issue-1
  assert.deepEqual(bCorrection.dependencies, [aCorrection.id]); // follower de issue-1
  assert.deepEqual(cCorrection.dependencies, []); // owner de issue-2, aucun lien avec issue-1
  assert.deepEqual(dCorrection.dependencies, [cCorrection.id]); // follower de issue-2
  assert.equal(snap.run.status, "done");
});

test("P1.2 : un agent follower dans une issue et owner dans une autre => dependances chainees Y -> X -> Z", async () => {
  const projectDir = tempProjectDir();

  const proposal5 = JSON.stringify({
    complexity: "complex",
    agents: [
      { id: "a1", role: "backend", provider: "claude" }, // Y
      { id: "a2", role: "frontend", provider: "codex" }, // X
      { id: "a3", role: "devops", provider: "claude" }, // Z
      { id: "a4", role: "qa", provider: "claude" },
    ],
    tasks: [
      { id: "t1", title: "Module Y", assignedAgentId: "a1", taskType: "create", dependencies: [], files: ["y.js"] },
      { id: "t2", title: "Module X", assignedAgentId: "a2", taskType: "create", dependencies: [], files: ["x.js"] },
      { id: "t3", title: "Module Z", assignedAgentId: "a3", taskType: "create", dependencies: [], files: ["z.js"] },
      { id: "t4", title: "QA globale", assignedAgentId: "a4", taskType: "verify", dependencies: ["t1", "t2", "t3"], files: [] },
    ],
  });

  const issueChain = JSON.stringify({
    taskResult: {
      verdict: "failed",
      summary: "Chaine de contrats partages.",
      checks: [],
      issues: [
        { id: "issue-1", severity: "high", category: "integration", description: "Y et X doivent s'accorder", files: ["y.js", "x.js"] },
        { id: "issue-2", severity: "high", category: "integration", description: "X et Z doivent s'accorder", files: ["x.js", "z.js"] },
      ],
    },
  });

  const runOnce = async (provider, prompt) => {
    if (prompt.includes("Analyse la complexite")) return { code: 0, output: proposal5 };
    for (const [title, file] of [
      ["Module Y", "y.js"],
      ["Module X", "x.js"],
      ["Module Z", "z.js"],
    ]) {
      if (prompt.includes(`Ta tache (type: create) : ${title}`)) {
        fs.writeFileSync(path.join(projectDir, file), `// ${file} v1`, "utf8");
        return { code: 0, output: "ok" };
      }
    }
    if (prompt.includes("Ta tache (type: verify) : QA globale")) {
      return { code: 0, output: issueChain };
    }
    for (const file of ["y.js", "x.js", "z.js"]) {
      if (prompt.includes("Ta tache (type: modify) : Corriger") && prompt.includes(`Fichiers concernes : ${file}`)) {
        fs.writeFileSync(path.join(projectDir, file), `// ${file} corrige`, "utf8");
        return { code: 0, output: "ok" };
      }
    }
    if (prompt.includes("Ta tache (type: verify) : Re-verification QA")) {
      return { code: 0, output: PASSED_VERDICT };
    }
    throw new Error(`prompt inattendu : ${prompt.slice(0, 200)}`);
  };

  const service = createTeamService(baseDeps({ projectDir, runOnce }));
  const proposalRes = await service.analyze({ goal: "chaine y-x-z + qa" });
  service.start({ proposalId: proposalRes.proposalId });
  await settle(24);

  const snap = service.getState();
  const byFile = (f) => snap.tasks.find((t) => t.title.startsWith("Corriger") && t.files.includes(f));
  const yCorrection = byFile("y.js");
  const xCorrection = byFile("x.js");
  const zCorrection = byFile("z.js");
  assert.deepEqual(yCorrection.dependencies, []); // jamais follower : owner de issue-1 uniquement
  assert.deepEqual(xCorrection.dependencies, [yCorrection.id]); // follower de Y (issue-1), owner de Z (issue-2)
  assert.deepEqual(zCorrection.dependencies, [xCorrection.id]); // follower de X (issue-2)
  assert.equal(snap.run.status, "done");
});

test("P1.2 : conflit d'ordre entre deux issues (cycle) => needs_human_review, AUCUNE correction creee, fichiers inchanges", async () => {
  const projectDir = tempProjectDir();

  const proposal6 = JSON.stringify({
    complexity: "complex",
    agents: [
      { id: "a1", role: "backend", provider: "claude" }, // A
      { id: "a2", role: "frontend", provider: "codex" }, // B
      { id: "a3", role: "qa", provider: "claude" },
    ],
    tasks: [
      { id: "t1", title: "Module A", assignedAgentId: "a1", taskType: "create", dependencies: [], files: ["a.js"] },
      { id: "t2", title: "Module B", assignedAgentId: "a2", taskType: "create", dependencies: [], files: ["b.js"] },
      { id: "t3", title: "QA globale", assignedAgentId: "a3", taskType: "verify", dependencies: ["t1", "t2"], files: [] },
    ],
  });

  const conflictingIssues = JSON.stringify({
    taskResult: {
      verdict: "failed",
      summary: "Deux issues qui imposent un ordre contradictoire entre A et B.",
      checks: [],
      issues: [
        { id: "issue-1", severity: "high", category: "integration", description: "A doit s'accorder avec B", files: ["a.js", "b.js"] },
        { id: "issue-2", severity: "high", category: "integration", description: "B doit s'accorder avec A (ordre inverse)", files: ["b.js", "a.js"] },
      ],
    },
  });

  const runOnce = async (provider, prompt) => {
    if (prompt.includes("Analyse la complexite")) return { code: 0, output: proposal6 };
    if (prompt.includes("Ta tache (type: create) : Module A")) {
      fs.writeFileSync(path.join(projectDir, "a.js"), "// a v1", "utf8");
      return { code: 0, output: "ok" };
    }
    if (prompt.includes("Ta tache (type: create) : Module B")) {
      fs.writeFileSync(path.join(projectDir, "b.js"), "// b v1", "utf8");
      return { code: 0, output: "ok" };
    }
    if (prompt.includes("Ta tache (type: verify) : QA globale")) {
      return { code: 0, output: conflictingIssues };
    }
    if (prompt.includes("Ta tache (type: modify) : Corriger")) {
      throw new Error("Aucune tache de correction ne devrait jamais etre dispatchee pour un batch en conflit d'ordre.");
    }
    throw new Error(`prompt inattendu : ${prompt.slice(0, 200)}`);
  };

  const service = createTeamService(baseDeps({ projectDir, runOnce }));
  const proposalRes = await service.analyze({ goal: "conflit a-b + qa" });
  service.start({ proposalId: proposalRes.proposalId });
  await settle(16);

  const snap = service.getState();
  const backendAgent = snap.agents.find((a) => a.role === "backend");
  const frontendAgent = snap.agents.find((a) => a.role === "frontend");
  assert.equal(snap.run.status, "needs_human_review");
  assert.equal(snap.run.remediationCycles, 0); // aucune tentative reelle n'a eu lieu
  assert.equal(snap.tasks.filter((t) => t.title.startsWith("Corriger")).length, 0); // le batch ENTIER est abandonne
  assert.equal(fs.readFileSync(path.join(projectDir, "a.js"), "utf8"), "// a v1"); // inchange
  assert.equal(fs.readFileSync(path.join(projectDir, "b.js"), "utf8"), "// b v1"); // inchange

  const event = decisions.getEvents(snap.run.id).find((e) => e.type === "remediation_order_conflict");
  assert.ok(event, "un evenement remediation_order_conflict aurait du etre journalise");
  assert.equal(event.payload.issueId, "issue-2"); // la 2e issue traitee est celle qui revele le conflit
  assert.equal(event.payload.ownerAgentId, frontendAgent.id);
  assert.equal(event.payload.followerAgentId, backendAgent.id);
});

test("P1.2 : l'owner d'une issue est blocked (permissions insuffisantes) => le follower ne demarre jamais, needs_human_review", async () => {
  const projectDir = tempProjectDir();

  const proposal8 = JSON.stringify({
    complexity: "complex",
    agents: [
      { id: "a1", role: "architect", provider: "claude" }, // Read seul : sera l'owner "blocked"
      { id: "a2", role: "frontend", provider: "codex" }, // Write : sera le follower
      { id: "a3", role: "qa", provider: "claude" },
    ],
    tasks: [
      // "architect" n'a jamais les permissions d'ecrire : cette tache
      // bloquera des la creation initiale, mais fileOwnership enregistre
      // quand meme x.js -> architect (voir attemptRemediation : le
      // proprietaire d'un fichier vient de la derniere tache create/modify
      // qui le concerne, quel que soit son statut final).
      { id: "t1", title: "Module X (architect)", assignedAgentId: "a1", taskType: "modify", dependencies: [], files: ["x.js"] },
      { id: "t2", title: "Module Y", assignedAgentId: "a2", taskType: "create", dependencies: [], files: ["y.js"] },
      // QA ne depend QUE de Y (qui reussit reellement) : x.js n'existe pas
      // encore, mais QA peut quand meme signaler qu'il ne correspond pas a
      // ce que Y attend.
      { id: "t3", title: "QA integration", assignedAgentId: "a3", taskType: "verify", dependencies: ["t2"], files: [] },
    ],
  });

  const issueXY = JSON.stringify({
    taskResult: {
      verdict: "failed",
      summary: "x.js et y.js ne sont pas coherents.",
      checks: [],
      issues: [
        { id: "issue-1", severity: "high", category: "integration", description: "x.js doit correspondre a ce qu'attend y.js", files: ["x.js", "y.js"] },
      ],
    },
  });

  const runOnce = async (provider, prompt) => {
    if (prompt.includes("Analyse la complexite")) return { code: 0, output: proposal8 };
    if (prompt.includes("Ta tache (type: modify) : Module X (architect)")) {
      return { code: 0, output: "Je n'ai pas les permissions pour ecrire x.js." }; // ne touche jamais au disque
    }
    if (prompt.includes("Ta tache (type: create) : Module Y")) {
      fs.writeFileSync(path.join(projectDir, "y.js"), "// y v1", "utf8");
      return { code: 0, output: "ok" };
    }
    if (prompt.includes("Ta tache (type: verify) : QA integration")) {
      return { code: 0, output: issueXY };
    }
    if (prompt.includes("Ta tache (type: modify) : Corriger") && prompt.includes("Fichiers concernes : x.js")) {
      return { code: 0, output: "Toujours pas les permissions pour ecrire x.js." }; // meme cause, meme resultat
    }
    if (prompt.includes("Ta tache (type: modify) : Corriger") && prompt.includes("Fichiers concernes : y.js")) {
      throw new Error("Le follower (y.js) ne devrait JAMAIS etre dispatche : son owner (x.js) est blocked.");
    }
    throw new Error(`prompt inattendu : ${prompt.slice(0, 200)}`);
  };

  const service = createTeamService(baseDeps({ projectDir, runOnce }));
  const proposalRes = await service.analyze({ goal: "x (architecte bloque) + y + qa" });
  service.start({ proposalId: proposalRes.proposalId });
  await settle(20);

  const snap = service.getState();
  const xCorrection = snap.tasks.find((t) => t.title.startsWith("Corriger") && t.files.includes("x.js"));
  const yCorrection = snap.tasks.find((t) => t.title.startsWith("Corriger") && t.files.includes("y.js"));
  assert.ok(xCorrection && yCorrection);
  assert.equal(xCorrection.status, "blocked"); // owner : permissions insuffisantes, pas "failed"
  assert.equal(yCorrection.status, "pending"); // follower : jamais dispatche
  assert.equal(fs.readFileSync(path.join(projectDir, "y.js"), "utf8"), "// y v1"); // jamais touche
  assert.equal(snap.run.status, "needs_human_review");
});

test("P1.2 regression : issue a un seul agent => aucune dependance ajoutee (comportement P1.1 inchange)", async () => {
  const projectDir = tempProjectDir();
  const singleAgentIssue = JSON.stringify({
    taskResult: {
      verdict: "failed",
      summary: "Probleme isole cote backend.",
      checks: [],
      issues: [{ id: "issue-1", severity: "medium", category: "bug", description: "Le backend a un bug isole", files: ["backend.js"] }],
    },
  });
  const runOnce = buildRemediationRunOnce({ projectDir, initialQaOutput: singleAgentIssue });
  const service = createTeamService(baseDeps({ projectDir, runOnce }));
  const proposal = await service.analyze({ goal: "backend + frontend + qa" });
  service.start({ proposalId: proposal.proposalId });
  await settle(12);

  const snap = service.getState();
  const corrections = snap.tasks.filter((t) => t.title.startsWith("Corriger"));
  assert.equal(corrections.length, 1); // un seul agent concerne par l'issue
  assert.deepEqual(corrections[0].dependencies, []);
  assert.equal(snap.run.status, "done");
});

// --- Cout/tokens par tache/run (voir teamService.executeTask/getState) -----
// scanUsage/getUsageSnapshot sont des deps optionnelles (voir baseDeps, qui
// ne les fournit pas par defaut) : chaque test ci-dessous les injecte
// explicitement via un fake usage-tracker (makeFakeUsageTracker), jamais le
// vrai disque.

test("usage : deux providers, une tache chacun => task.usage et getState().usage agreges correctement", async () => {
  const projectDir = tempProjectDir();
  const proposal = JSON.stringify({
    complexity: "complex",
    agents: [
      { id: "a1", role: "backend", provider: "claude" },
      { id: "a2", role: "backend", provider: "codex" },
    ],
    tasks: [
      { id: "t1", title: "Claude task", assignedAgentId: "a1", dependencies: [], files: ["a.txt"], taskType: "create" },
      { id: "t2", title: "Codex task", assignedAgentId: "a2", dependencies: [], files: ["b.txt"], taskType: "create" },
    ],
  });
  const { scanUsage, getUsageSnapshot } = makeFakeUsageTracker([
    { claude: { input: 150, output: 30, cacheRead: 5, cacheWrite: 0 } }, // t1
    { codex: { input: 80, output: 20, cached: 10, reasoning: 0 } }, // t2
  ]);
  const runOnce = makeQueuedRunOnce([
    async () => ({ code: 0, output: proposal }), // analyze
    async () => {
      fs.writeFileSync(path.join(projectDir, "a.txt"), "x", "utf8");
      return { code: 0, output: "ok" };
    },
    async () => {
      fs.writeFileSync(path.join(projectDir, "b.txt"), "y", "utf8");
      return { code: 0, output: "ok" };
    },
  ]);
  const service = createTeamService(baseDeps({ projectDir, runOnce, scanUsage, getUsageSnapshot }));
  const p = await service.analyze({ goal: "deux taches" });
  service.start({ proposalId: p.proposalId });
  await settle(8);

  const state = service.getState();
  assert.equal(state.run.status, "done");
  const t1 = state.tasks.find((t) => t.title === "Claude task");
  const t2 = state.tasks.find((t) => t.title === "Codex task");
  assert.deepEqual(t1.usage, { input: 150, output: 30, cacheRead: 5, cacheWrite: 0 });
  assert.deepEqual(t2.usage, { input: 80, output: 20, cached: 10, reasoning: 0 });
  assert.deepEqual(state.usage, {
    claude: { input: 150, output: 30, cacheRead: 5, cacheWrite: 0 },
    codex: { input: 80, output: 20, cached: 10, reasoning: 0 },
  });
});

test("usage : plusieurs tentatives internes de la MEME tache => les deltas sont SOMMES, pas seulement le dernier", async () => {
  const projectDir = tempProjectDir();
  const proposal = JSON.stringify({
    complexity: "simple",
    agents: [{ id: "a1", role: "backend", provider: "claude" }],
    tasks: [{ id: "t1", title: "Deux tentatives", assignedAgentId: "a1", dependencies: [], files: ["out.txt"], taskType: "create" }],
  });
  const { scanUsage, getUsageSnapshot } = makeFakeUsageTracker([
    { claude: { input: 100, output: 10, cacheRead: 0, cacheWrite: 0 } }, // attempt 1 (echoue, pas de fichier)
    { claude: { input: 120, output: 15, cacheRead: 0, cacheWrite: 0 } }, // attempt 2 (reussit)
  ]);
  const runOnce = makeQueuedRunOnce([
    async () => ({ code: 0, output: proposal }), // analyze
    async () => ({ code: 0, output: "je promets" }), // attempt 1 : pas de vrai fichier
    async () => {
      fs.writeFileSync(path.join(projectDir, "out.txt"), "reel", "utf8");
      return { code: 0, output: "fait" };
    }, // attempt 2 (MAX_TASK_ATTEMPTS)
  ]);
  const service = createTeamService(baseDeps({ projectDir, runOnce, scanUsage, getUsageSnapshot }));
  const p = await service.analyze({ goal: "une tache avec retry interne" });
  service.start({ proposalId: p.proposalId });
  await settle(8);

  const state = service.getState();
  assert.equal(state.tasks[0].status, "completed");
  assert.deepEqual(state.tasks[0].usage, { input: 220, output: 25, cacheRead: 0, cacheWrite: 0 });
});

test("usage : sans scanUsage/getUsageSnapshot injectes => task.usage et getState().usage restent a zero, jamais invente", async () => {
  const projectDir = tempProjectDir();
  const proposal = JSON.stringify({
    complexity: "simple",
    agents: [{ id: "a1", role: "backend", provider: "claude" }],
    tasks: [{ id: "t1", title: "Sans tracking", assignedAgentId: "a1", dependencies: [], files: ["out.txt"], taskType: "create" }],
  });
  const runOnce = makeQueuedRunOnce([
    async () => ({ code: 0, output: proposal }),
    async () => {
      fs.writeFileSync(path.join(projectDir, "out.txt"), "x", "utf8");
      return { code: 0, output: "ok" };
    },
  ]);
  // baseDeps() ne fournit NI scanUsage NI getUsageSnapshot : doit degrader
  // proprement (defauts de createTeamService), pas planter.
  const service = createTeamService(baseDeps({ projectDir, runOnce }));
  const p = await service.analyze({ goal: "sans tracking" });
  service.start({ proposalId: p.proposalId });
  await settle(8);

  const state = service.getState();
  assert.equal(state.tasks[0].status, "completed");
  assert.equal(state.tasks[0].usage, null);
  assert.deepEqual(state.usage, {
    claude: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    codex: { input: 0, output: 0, cached: 0, reasoning: 0 },
  });
});

// --- Edition de proposition (editProposal) ----------------------------------

test("editProposal : retire un agent propose, ses taches, et nettoie les dependances devenues orphelines", async () => {
  const proposal = JSON.stringify({
    complexity: "complex",
    agents: [
      { id: "a1", role: "backend", provider: "codex" },
      { id: "a2", role: "frontend", provider: "claude" },
    ],
    tasks: [
      { id: "t1", title: "API", assignedAgentId: "a1", dependencies: [], files: ["api.js"] },
      { id: "t2", title: "UI", assignedAgentId: "a2", dependencies: ["t1"], files: ["ui.js"] },
    ],
  });
  const service = createTeamService(baseDeps({ runOnce: makeQueuedRunOnce([async () => ({ code: 0, output: proposal })]) }));
  const { proposalId } = await service.analyze({ goal: "deux agents" });

  const result = service.editProposal({ proposalId, agentId: "a1", remove: true });
  assert.equal(result.proposal.agents.length, 1);
  assert.equal(result.proposal.agents[0].id, "a2");
  assert.equal(result.proposal.tasks.length, 1);
  assert.equal(result.proposal.tasks[0].id, "t2");
  assert.deepEqual(result.proposal.tasks[0].dependencies, []); // t1 supprimee : la dependance est nettoyee, jamais laissee pendante
});

test("editProposal : change le provider d'un agent (Claude <-> Codex, dans les deux sens)", async () => {
  const service = createTeamService(baseDeps({ runOnce: makeQueuedRunOnce([async () => ({ code: 0, output: COMPLEX_PROPOSAL })]) }));
  const { proposalId } = await service.analyze({ goal: "deux agents" });

  let result = service.editProposal({ proposalId, agentId: "a1", provider: "claude" }); // codex -> claude
  assert.equal(result.proposal.agents.find((a) => a.id === "a1").provider, "claude");

  result = service.editProposal({ proposalId, agentId: "a2", provider: "codex" }); // claude -> codex
  assert.equal(result.proposal.agents.find((a) => a.id === "a2").provider, "codex");
});

test("editProposal : change le role d'un agent et recalcule ses permissions depuis le NOUVEAU role", async () => {
  const service = createTeamService(baseDeps({ runOnce: makeQueuedRunOnce([async () => ({ code: 0, output: COMPLEX_PROPOSAL })]) }));
  const { proposalId } = await service.analyze({ goal: "deux agents" });

  const result = service.editProposal({ proposalId, agentId: "a1", role: "qa" });
  const a1 = result.proposal.agents.find((a) => a.id === "a1");
  assert.equal(a1.role, "qa");
  assert.deepEqual(a1.permissions, ["Read", "Bash"]); // ROLE_PERMISSIONS.qa, jamais les permissions de l'ancien role
});

test("editProposal : rejette un agentId inconnu", async () => {
  const service = createTeamService(baseDeps({ runOnce: makeQueuedRunOnce([async () => ({ code: 0, output: COMPLEX_PROPOSAL })]) }));
  const { proposalId } = await service.analyze({ goal: "deux agents" });
  throwsWithCode(() => service.editProposal({ proposalId, agentId: "n-existe-pas", role: "qa" }), "AGENT_NOT_FOUND");
});

test("editProposal : rejette un provider invalide", async () => {
  const service = createTeamService(baseDeps({ runOnce: makeQueuedRunOnce([async () => ({ code: 0, output: COMPLEX_PROPOSAL })]) }));
  const { proposalId } = await service.analyze({ goal: "deux agents" });
  throwsWithCode(() => service.editProposal({ proposalId, agentId: "a1", provider: "gpt4" }), "INVALID_PROVIDER");
});

test("editProposal : rejette un role trop long (> 60 caracteres)", async () => {
  const service = createTeamService(baseDeps({ runOnce: makeQueuedRunOnce([async () => ({ code: 0, output: COMPLEX_PROPOSAL })]) }));
  const { proposalId } = await service.analyze({ goal: "deux agents" });
  throwsWithCode(() => service.editProposal({ proposalId, agentId: "a1", role: "x".repeat(61) }), "INVALID_ROLE");
});

test("editProposal : refuse de retirer le dernier agent restant", async () => {
  const service = createTeamService(baseDeps({ runOnce: makeQueuedRunOnce([async () => ({ code: 0, output: buildSingleTaskProposal({}) })]) }));
  const { proposalId } = await service.analyze({ goal: "un seul agent" });
  throwsWithCode(() => service.editProposal({ proposalId, agentId: "a1", remove: true }), "LAST_AGENT");
});

test("editProposal : refuse de retirer un agent qui porte TOUTES les taches restantes (change plutot son role/provider)", async () => {
  // a1 porte les 2 taches, a2 n'en porte aucune : retirer a1 laisserait a2 sans rien a faire.
  const proposal = JSON.stringify({
    complexity: "complex",
    agents: [
      { id: "a1", role: "backend", provider: "codex" },
      { id: "a2", role: "reviewer", provider: "claude" },
    ],
    tasks: [
      { id: "t1", title: "A", assignedAgentId: "a1", dependencies: [], files: ["a.js"] },
      { id: "t2", title: "B", assignedAgentId: "a1", dependencies: [], files: ["b.js"] },
    ],
  });
  const service = createTeamService(baseDeps({ runOnce: makeQueuedRunOnce([async () => ({ code: 0, output: proposal })]) }));
  const { proposalId } = await service.analyze({ goal: "deux agents, un seul avec des taches" });
  throwsWithCode(() => service.editProposal({ proposalId, agentId: "a1", remove: true }), "LAST_AGENT_TASKS");
});

test("editProposal : refuse toute modification une fois le run lance (proposition consommee par start())", async () => {
  const projectDir = tempProjectDir();
  const runOnce = makeQueuedRunOnce([
    async () => ({ code: 0, output: COMPLEX_PROPOSAL }),
    async () => {
      fs.writeFileSync(path.join(projectDir, "api.js"), "x", "utf8");
      return { code: 0, output: "ok" };
    },
    async () => {
      fs.writeFileSync(path.join(projectDir, "ui.js"), "x", "utf8");
      return { code: 0, output: "ok" };
    },
  ]);
  const service = createTeamService(baseDeps({ projectDir, runOnce }));
  const { proposalId } = await service.analyze({ goal: "deux agents" });
  service.start({ proposalId });

  throwsWithCode(() => service.editProposal({ proposalId, agentId: "a1", role: "qa" }), "PROPOSAL_NOT_FOUND");

  await settle(); // laisse les taches deja lancees se terminer proprement avant la fin du test
});

// --- Retry manuel d'une tache (retryTask) -----------------------------------

test("retryTask : une tache failed repasse pending puis peut reussir", async () => {
  const projectDir = tempProjectDir();
  const proposal = buildSingleTaskProposal({ role: "backend", provider: "claude", files: ["out.txt"], taskType: "create" });
  const runOnce = makeQueuedRunOnce([
    async () => ({ code: 0, output: proposal }),
    async () => ({ code: 0, output: "je promets" }), // attempt 1 : pas de vrai fichier
    async () => ({ code: 0, output: "toujours rien" }), // attempt 2 (MAX_TASK_ATTEMPTS) => failed
    async () => {
      fs.writeFileSync(path.join(projectDir, "out.txt"), "reel", "utf8");
      return { code: 0, output: "fait" };
    }, // retry : reussit
  ]);
  const service = createTeamService(baseDeps({ projectDir, runOnce }));
  const { proposalId } = await service.analyze({ goal: "cree out.txt" });
  service.start({ proposalId });
  await settle();

  let state = service.getState();
  assert.equal(state.tasks[0].status, "failed");

  const result = service.retryTask({ taskId: state.tasks[0].id });
  assert.equal(result.retried, true);
  state = service.getState();
  assert.notEqual(state.tasks[0].status, "failed"); // deja reparti (pending/ready) avant meme le prochain settle

  await settle();
  state = service.getState();
  assert.equal(state.tasks[0].status, "completed");
});

test("retryTask : une tache blocked peut etre reprise (transition explicitement autorisee par le design)", async () => {
  const projectDir = tempProjectDir();
  const proposal = buildSingleTaskProposal({ role: "qa", provider: "claude", files: [], taskType: "verify" });
  const runOnce = makeQueuedRunOnce([
    async () => ({ code: 0, output: proposal }),
    async () => ({ code: 0, output: '{"taskResult":{"verdict":"blocked","summary":"Manque une info.","checks":[]}}' }),
    async () => ({ code: 0, output: '{"taskResult":{"verdict":"passed","summary":"Tout est clair maintenant.","checks":[]}}' }), // retry : reussit
  ]);
  const service = createTeamService(baseDeps({ projectDir, runOnce }));
  const { proposalId } = await service.analyze({ goal: "verifie quelque chose" });
  service.start({ proposalId });
  await settle();

  let state = service.getState();
  assert.equal(state.tasks[0].status, "blocked");
  assert.equal(state.run.status, "needs_human_review");

  service.retryTask({ taskId: state.tasks[0].id });
  await settle();
  state = service.getState();
  assert.equal(state.tasks[0].status, "completed");
});

test("retryTask : refuse une tache deja completed", async () => {
  const projectDir = tempProjectDir();
  const proposal = buildSingleTaskProposal({ role: "backend", provider: "claude", files: ["out.txt"], taskType: "create" });
  const runOnce = makeQueuedRunOnce([
    async () => ({ code: 0, output: proposal }),
    async () => {
      fs.writeFileSync(path.join(projectDir, "out.txt"), "x", "utf8");
      return { code: 0, output: "ok" };
    },
  ]);
  const service = createTeamService(baseDeps({ projectDir, runOnce }));
  const { proposalId } = await service.analyze({ goal: "cree out.txt" });
  service.start({ proposalId });
  await settle();

  const state = service.getState();
  assert.equal(state.tasks[0].status, "completed");
  throwsWithCode(() => service.retryTask({ taskId: state.tasks[0].id }), "TASK_NOT_RETRYABLE");
});

test("retryTask : un second retry immediat sur la meme tache est refuse (pas de double declenchement)", async () => {
  const projectDir = tempProjectDir();
  const proposal = buildSingleTaskProposal({ role: "backend", provider: "claude", files: ["out.txt"], taskType: "create" });
  const runOnce = makeQueuedRunOnce([
    async () => ({ code: 0, output: proposal }),
    async () => ({ code: 0, output: "rien" }),
    async () => ({ code: 0, output: "rien encore" }),
    async () => {
      fs.writeFileSync(path.join(projectDir, "out.txt"), "x", "utf8");
      return { code: 0, output: "ok" };
    },
  ]);
  const service = createTeamService(baseDeps({ projectDir, runOnce }));
  const { proposalId } = await service.analyze({ goal: "cree out.txt" });
  service.start({ proposalId });
  await settle();
  const taskId = service.getState().tasks[0].id;

  service.retryTask({ taskId }); // 1er retry : la tache repart (pending/ready)
  throwsWithCode(() => service.retryTask({ taskId }), "TASK_NOT_RETRYABLE"); // 2e retry immediat, meme tick : refuse

  await settle();
  assert.equal(service.getState().tasks[0].status, "completed");
});

test("retryTask : si le provider est deja occupe, la tache reprise attend au lieu de s'executer en double", async () => {
  const projectDir = tempProjectDir();
  const busy = { claude: false, codex: false };
  const proposal = buildSingleTaskProposal({ role: "backend", provider: "codex", files: ["out.txt"], taskType: "create" });
  const runOnce = makeQueuedRunOnce([
    async () => ({ code: 0, output: proposal }),
    async () => ({ code: 0, output: "rien" }),
    async () => ({ code: 0, output: "rien encore" }),
    async () => {
      fs.writeFileSync(path.join(projectDir, "out.txt"), "reel", "utf8");
      return { code: 0, output: "fait" };
    },
  ]);
  const service = createTeamService(baseDeps({ projectDir, runOnce, busy, dispatcherRetryIntervalMs: 10 }));
  const { proposalId } = await service.analyze({ goal: "cree out.txt" });
  service.start({ proposalId });
  await settle();
  const taskId = service.getState().tasks[0].id;
  assert.equal(service.getState().tasks[0].status, "failed");

  busy.codex = true; // simule un chat/orchestration classique deja en cours sur Codex
  service.retryTask({ taskId });
  await settle();
  assert.equal(service.getState().tasks[0].status, "ready"); // pret cote Equipe, mais bloque par le verrou externe : pas de double appel CLI

  busy.codex = false; // le chat se termine
  await new Promise((r) => setTimeout(r, 40)); // laisse le retry du dispatcher (10ms) se declencher
  await settle();
  assert.equal(service.getState().tasks[0].status, "completed");
});

test("retryTask : conserve l'historique des decisions et CUMULE l'usage/tokens deja consomme avec celui du retry", async () => {
  const projectDir = tempProjectDir();
  const { scanUsage, getUsageSnapshot } = makeFakeUsageTracker([
    { claude: { input: 100, output: 10, cacheRead: 0, cacheWrite: 0 } }, // attempt 1 (echoue)
    { claude: { input: 120, output: 15, cacheRead: 0, cacheWrite: 0 } }, // attempt 2 (echoue, MAX_TASK_ATTEMPTS)
    { claude: { input: 90, output: 20, cacheRead: 0, cacheWrite: 0 } }, // retry : reussit
  ]);
  const proposal = buildSingleTaskProposal({ role: "backend", provider: "claude", files: ["out.txt"], taskType: "create" });
  const runOnce = makeQueuedRunOnce([
    async () => ({ code: 0, output: proposal }),
    async () => ({ code: 0, output: "rien" }),
    async () => ({ code: 0, output: "rien encore" }),
    async () => {
      fs.writeFileSync(path.join(projectDir, "out.txt"), "reel", "utf8");
      return { code: 0, output: "fait" };
    },
  ]);
  const service = createTeamService(baseDeps({ projectDir, runOnce, scanUsage, getUsageSnapshot }));
  const { proposalId } = await service.analyze({ goal: "cree out.txt" });
  service.start({ proposalId });
  await settle();

  let state = service.getState();
  assert.equal(state.tasks[0].status, "failed");
  assert.deepEqual(state.tasks[0].usage, { input: 220, output: 25, cacheRead: 0, cacheWrite: 0 }); // 2 tentatives echouees deja comptees
  const decisionsBeforeRetry = state.decisions.length;
  assert.ok(decisionsBeforeRetry > 0); // l'echec est deja journalise

  service.retryTask({ taskId: state.tasks[0].id });
  await settle();

  state = service.getState();
  assert.equal(state.tasks[0].status, "completed");
  // Le retry AJOUTE au total, ne l'efface jamais : (220+25) des echecs + (90+20) du retry reussi.
  assert.deepEqual(state.tasks[0].usage, { input: 310, output: 45, cacheRead: 0, cacheWrite: 0 });
  // L'historique des decisions n'est jamais efface : le fil complet (echec puis retry puis reussite) reste consultable.
  assert.ok(state.decisions.length > decisionsBeforeRetry);
  assert.ok(state.decisions.some((d) => d.type === "decision" && d.payload.category === "task_retry"));
});

test("retryTask : respecte les dependances — retenter la tache en amont ne fait JAMAIS demarrer prematurement celle qui en depend", async () => {
  // A echoue REELLEMENT (pas un arret manuel : stopRun/stopAll mettent le run
  // "stopped", un etat volontairement exclu des runs retry-ables — voir
  // retryTask). B depend de A et reste donc "pending" (jamais dispatchee).
  const projectDir = tempProjectDir();
  const proposal = JSON.stringify({
    complexity: "complex",
    agents: [
      { id: "a1", role: "backend", provider: "codex" },
      { id: "a2", role: "frontend", provider: "claude" },
    ],
    tasks: [
      { id: "t1", title: "A", assignedAgentId: "a1", dependencies: [], files: ["a.js"], taskType: "create" },
      { id: "t2", title: "B (depend de A)", assignedAgentId: "a2", dependencies: ["t1"], files: ["b.js"], taskType: "create" },
    ],
  });
  const runOnce = makeQueuedRunOnce([
    async () => ({ code: 0, output: proposal }),
    async () => ({ code: 0, output: "rien" }), // A, attempt 1 : pas de vrai fichier
    async () => ({ code: 0, output: "toujours rien" }), // A, attempt 2 (MAX_TASK_ATTEMPTS) => failed
    async () => {
      fs.writeFileSync(path.join(projectDir, "a.js"), "reel", "utf8");
      return { code: 0, output: "fait" };
    }, // retry de A : reussit cette fois
    async () => {
      fs.writeFileSync(path.join(projectDir, "b.js"), "reel", "utf8");
      return { code: 0, output: "fait" };
    }, // B, dispatchee normalement une fois A "completed"
  ]);
  const service = createTeamService(baseDeps({ projectDir, runOnce }));
  const { proposalId } = await service.analyze({ goal: "A puis B" });
  service.start({ proposalId });
  await settle();

  let state = service.getState();
  const a = state.tasks.find((t) => t.title === "A");
  const b = state.tasks.find((t) => t.title.startsWith("B "));
  assert.equal(a.status, "failed");
  assert.equal(b.status, "pending"); // attend A, jamais dispatchee
  assert.equal(state.run.status, "needs_human_review"); // dependance definitivement en echec => filet de securite existant

  // Retry de A (pas de B, qui n'est ni failed ni blocked et resterait de
  // toute facon refuse par retryTask) :
  service.retryTask({ taskId: a.id });
  state = service.getState();
  const bJustAfterRetry = state.tasks.find((t) => t.id === b.id);
  // A cet instant precis, A vient juste de repartir (pending/ready) et n'a
  // PAS encore reellement termine : B doit rester "pending", jamais "ready"
  // par anticipation — le retry ne contourne jamais le graphe.
  assert.notEqual(bJustAfterRetry.status, "ready");
  assert.equal(bJustAfterRetry.status, "pending");

  await settle(); // A termine (completed) => B devient a son tour eligible et s'execute
  state = service.getState();
  assert.equal(state.tasks.find((t) => t.id === a.id).status, "completed");
  assert.equal(state.tasks.find((t) => t.id === b.id).status, "completed");
  assert.equal(state.run.status, "done");
});

test("retryTask puis STOP ALL : la tache reprise et en cours est bien forcee failed+interrupted, jamais laissee working", async () => {
  const projectDir = tempProjectDir();
  const gate = deferred();
  const proposal = buildSingleTaskProposal({ role: "backend", provider: "codex", files: ["out.txt"], taskType: "create" });
  const runOnce = makeQueuedRunOnce([
    async () => ({ code: 0, output: proposal }),
    async () => ({ code: 0, output: "rien" }), // attempt 1
    async () => ({ code: 0, output: "rien encore" }), // attempt 2 => failed
    async () => {
      await gate.promise; // le retry reste "working" indefiniment
      return { code: 0, output: "jamais atteint" };
    },
  ]);
  const service = createTeamService(baseDeps({ projectDir, runOnce }));
  const { proposalId } = await service.analyze({ goal: "cree out.txt" });
  service.start({ proposalId });
  await settle();

  let state = service.getState();
  assert.equal(state.tasks[0].status, "failed");

  service.retryTask({ taskId: state.tasks[0].id });
  await settle();
  state = service.getState();
  assert.equal(state.tasks[0].status, "working"); // le retry a bien relance une execution reelle

  const result = await service.stopAll({ requestId: "stop-after-retry" });
  assert.equal(result.tasksInterrupted, 1);
  await settle();
  state = service.getState();
  assert.equal(state.tasks[0].status, "failed");
  assert.equal(state.tasks[0].result.interrupted, true);
  assert.equal(state.run.status, "stopped");
});

// --- Reprise manuelle d'un run (resumeRun) ----------------------------------

test("resumeRun : reprend un run needs_human_review — la tache blocked repart, cumule son usage, et l'evenement de reprise est journalise", async () => {
  const projectDir = tempProjectDir();
  const proposal = buildSingleTaskProposal({ role: "qa", provider: "claude", files: [], taskType: "verify" });
  const { scanUsage, getUsageSnapshot } = makeFakeUsageTracker([
    { claude: { input: 50, output: 5, cacheRead: 0, cacheWrite: 0 } }, // 1ere tentative : blocked
    { claude: { input: 80, output: 12, cacheRead: 0, cacheWrite: 0 } }, // reprise : reussit
  ]);
  const runOnce = makeQueuedRunOnce([
    async () => ({ code: 0, output: proposal }),
    async () => ({ code: 0, output: '{"taskResult":{"verdict":"blocked","summary":"Manque une info.","checks":[]}}' }),
    async () => ({ code: 0, output: '{"taskResult":{"verdict":"passed","summary":"Tout est clair maintenant.","checks":[]}}' }),
  ]);
  const service = createTeamService(baseDeps({ projectDir, runOnce, scanUsage, getUsageSnapshot }));
  const { proposalId } = await service.analyze({ goal: "verifie quelque chose" });
  service.start({ proposalId });
  await settle();

  let state = service.getState();
  assert.equal(state.tasks[0].status, "blocked");
  assert.equal(state.run.status, "needs_human_review");
  assert.deepEqual(state.tasks[0].usage, { input: 50, output: 5, cacheRead: 0, cacheWrite: 0 });
  const tasksBefore = state.tasks.length;
  const agentsBefore = state.agents.length;

  const result = service.resumeRun({ requestId: "resume-1" });
  assert.equal(result.resumed, true);
  assert.equal(result.runId, state.run.id);

  state = service.getState();
  // L'evenement brut ET la decision lisible sont journalises (voir teamService.resumeRun).
  assert.ok(state.decisions.some((d) => d.type === "run_resumed"));
  assert.ok(state.decisions.some((d) => d.type === "decision" && d.payload.category === "run_resumed"));

  await settle();
  state = service.getState();
  assert.equal(state.tasks[0].status, "completed");
  assert.equal(state.run.status, "done");
  assert.equal(state.tasks.length, tasksBefore);
  assert.equal(state.agents.length, agentsBefore);
  // Cumule avec l'usage de la 1ere tentative, ne l'efface jamais (meme logique que retryTask).
  assert.deepEqual(state.tasks[0].usage, { input: 130, output: 17, cacheRead: 0, cacheWrite: 0 });
});

test("resumeRun : refuse s'il n'existe aucun run pour ce projet", async () => {
  const service = createTeamService(baseDeps({ runOnce: makeQueuedRunOnce([]) }));
  const result = service.resumeRun({});
  assert.equal(result.resumed, false);
  assert.match(result.reason, /aucun run en attente/i);
});

test("resumeRun : refuse si le run est actif (executing) — jamais confondu avec needs_human_review", async () => {
  const gate = deferred();
  const proposal = buildSingleTaskProposal({ role: "backend", provider: "claude", files: ["out.txt"], taskType: "create" });
  const runOnce = makeQueuedRunOnce([
    async () => ({ code: 0, output: proposal }),
    async () => {
      await gate.promise; // reste "working" indefiniment
      return { code: 0, output: "jamais atteint" };
    },
  ]);
  const service = createTeamService(baseDeps({ runOnce }));
  const { proposalId } = await service.analyze({ goal: "cree out.txt" });
  service.start({ proposalId });
  await settle();
  assert.equal(service.getState().run.status, "executing");

  const result = service.resumeRun({});
  assert.equal(result.resumed, false);
  assert.equal(service.getState().run.status, "executing"); // inchange
});

test("resumeRun : un second appel apres une reprise deja aboutie ne trouve plus rien a reprendre", async () => {
  const projectDir = tempProjectDir();
  const proposal = buildSingleTaskProposal({ role: "qa", provider: "claude", files: [], taskType: "verify" });
  const runOnce = makeQueuedRunOnce([
    async () => ({ code: 0, output: proposal }),
    async () => ({ code: 0, output: '{"taskResult":{"verdict":"blocked","summary":"x.","checks":[]}}' }),
    async () => ({ code: 0, output: '{"taskResult":{"verdict":"passed","summary":"ok.","checks":[]}}' }),
  ]);
  const service = createTeamService(baseDeps({ projectDir, runOnce }));
  const { proposalId } = await service.analyze({ goal: "verifie" });
  service.start({ proposalId });
  await settle();
  assert.equal(service.getState().run.status, "needs_human_review");

  const first = service.resumeRun({});
  assert.equal(first.resumed, true);
  await settle();
  assert.equal(service.getState().run.status, "done");

  const second = service.resumeRun({});
  assert.equal(second.resumed, false);
});

test("resumeRun : conserve les taches et l'historique des decisions anterieures, et ne touche jamais remediationCycles", async () => {
  const projectDir = tempProjectDir();
  const runOnce = buildRemediationRunOnce({ projectDir, retryVerdictOutput: FAILED_VERDICT_WITH_ISSUES });
  const service = createTeamService(baseDeps({ projectDir, runOnce, maxRemediationCycles: 1 }));
  const proposal = await service.analyze({ goal: "backend + frontend + qa" });
  service.start({ proposalId: proposal.proposalId });
  await settle(16);

  let state = service.getState();
  assert.equal(state.run.status, "needs_human_review");
  assert.equal(state.run.remediationCycles, 1);
  const tasksBefore = state.tasks.map((t) => t.id).sort();
  const decisionsBefore = state.decisions.length;
  assert.ok(decisionsBefore > 0);
  // Plafond de remediation atteint : tout est deja terminal, rien n'est "blocked" ici.
  assert.ok(state.tasks.every((t) => ["completed", "failed"].includes(t.status)));

  const result = service.resumeRun({ requestId: "resume-exhausted" });
  assert.equal(result.resumed, true); // le run EST bien en needs_human_review : la reprise est tentee

  state = service.getState();
  // Rien n'etait "blocked" : la liste des taches ne change pas (aucune recreee/supprimee).
  assert.deepEqual(state.tasks.map((t) => t.id).sort(), tasksBefore);
  // remediationCycles n'est JAMAIS touche par resumeRun (seule attemptRemediation l'incremente).
  assert.equal(state.run.remediationCycles, 1);
  // L'historique des decisions anterieures (plafond atteint) reste present, jamais efface.
  assert.ok(state.decisions.length > decisionsBefore);
  const capReachedStillThere = state.decisions.some(
    (d) => d.type === "run_needs_human_review" && /plafond/i.test(d.payload.reason || "")
  );
  assert.ok(capReachedStillThere);
  // Rien ne pouvait reellement redemarrer (aucune tache blocked) : le filet
  // de securite existant conclut correctement le run au lieu de le laisser
  // en boucle ou de pretendre a tort qu'il est repare.
  assert.equal(state.run.status, "failed");
});

test("resumeRun : ne touche jamais une tache deja failed (seules les taches blocked repartent)", async () => {
  const projectDir = tempProjectDir();
  const proposal = JSON.stringify({
    complexity: "complex",
    agents: [
      { id: "a1", role: "backend", provider: "codex" },
      { id: "a2", role: "qa", provider: "claude" },
    ],
    tasks: [
      { id: "t1", title: "Echoue pour de vrai", assignedAgentId: "a1", dependencies: [], files: ["out.txt"], taskType: "create" },
      { id: "t2", title: "Verification bloquee", assignedAgentId: "a2", dependencies: [], files: [], taskType: "verify" },
    ],
  });
  // t1 (codex) et t2 (claude) tournent sur des providers DIFFERENTS, donc en
  // parallele : une file sequentielle unique ne garantirait pas que les
  // appels de t1 se terminent avant ceux de t2. On repond donc selon le
  // CONTENU du prompt (comme buildRemediationRunOnce), robuste a l'ordre
  // reel de dispatch — jamais d'hypothese sur l'entrelacement.
  let t2Calls = 0;
  const runOnce = async (provider, prompt) => {
    if (prompt.includes("Analyse la complexite")) return { code: 0, output: proposal };
    if (prompt.includes("Ta tache (type: create) : Echoue pour de vrai")) {
      return { code: 0, output: "rien" }; // jamais de vrai fichier ecrit : echoue apres MAX_TASK_ATTEMPTS
    }
    if (prompt.includes("Ta tache (type: verify) : Verification bloquee")) {
      t2Calls++;
      return t2Calls === 1
        ? { code: 0, output: '{"taskResult":{"verdict":"blocked","summary":"x.","checks":[]}}' } // 1er appel : blocked
        : { code: 0, output: '{"taskResult":{"verdict":"passed","summary":"ok.","checks":[]}}' }; // reprise : reussit
    }
    throw new Error(`prompt inattendu : ${prompt.slice(0, 200)}`);
  };
  const service = createTeamService(baseDeps({ projectDir, runOnce }));
  const { proposalId } = await service.analyze({ goal: "une echoue, une bloquee" });
  service.start({ proposalId });
  await settle();

  let state = service.getState();
  const t1 = state.tasks.find((t) => t.title === "Echoue pour de vrai");
  const t2 = state.tasks.find((t) => t.title === "Verification bloquee");
  assert.equal(t1.status, "failed");
  assert.equal(t2.status, "blocked");
  assert.equal(state.run.status, "needs_human_review");
  const t1ResultBefore = t1.result;

  service.resumeRun({});
  state = service.getState();
  const t1After = state.tasks.find((t) => t.id === t1.id);
  const t2After = state.tasks.find((t) => t.id === t2.id);
  assert.equal(t1After.status, "failed"); // jamais touchee
  assert.deepEqual(t1After.result, t1ResultBefore); // meme contenu, jamais reinitialise
  assert.notEqual(t2After.status, "blocked"); // celle-la est bien repartie

  await settle();
  state = service.getState();
  assert.equal(state.tasks.find((t) => t.id === t1.id).status, "failed"); // toujours intacte
  assert.equal(state.tasks.find((t) => t.id === t2.id).status, "completed"); // celle-la a bien ete reparee
  // t1 reste failed => le run conclut "failed" globalement, jamais "done" a tort.
  assert.equal(state.run.status, "failed");
});

test("resumeRun : respecte les dependances — debloquer une tache ne fait jamais demarrer prematurement celle qui en depend", async () => {
  const projectDir = tempProjectDir();
  const proposal = JSON.stringify({
    complexity: "complex",
    agents: [
      { id: "a1", role: "qa", provider: "claude" },
      { id: "a2", role: "backend", provider: "codex" },
    ],
    tasks: [
      { id: "t1", title: "A (verification)", assignedAgentId: "a1", dependencies: [], files: [], taskType: "verify" },
      { id: "t2", title: "B (depend de A)", assignedAgentId: "a2", dependencies: ["t1"], files: ["b.js"], taskType: "create" },
    ],
  });
  const runOnce = makeQueuedRunOnce([
    async () => ({ code: 0, output: proposal }),
    async () => ({ code: 0, output: '{"taskResult":{"verdict":"blocked","summary":"x.","checks":[]}}' }), // A : blocked
    async () => ({ code: 0, output: '{"taskResult":{"verdict":"passed","summary":"ok.","checks":[]}}' }), // A, via resume : reussit
    async () => {
      fs.writeFileSync(path.join(projectDir, "b.js"), "reel", "utf8");
      return { code: 0, output: "fait" };
    }, // B, dispatchee normalement une fois A completed
  ]);
  const service = createTeamService(baseDeps({ projectDir, runOnce }));
  const { proposalId } = await service.analyze({ goal: "A puis B" });
  service.start({ proposalId });
  await settle();

  let state = service.getState();
  const a = state.tasks.find((t) => t.title === "A (verification)");
  const b = state.tasks.find((t) => t.title.startsWith("B "));
  assert.equal(a.status, "blocked");
  assert.equal(b.status, "pending"); // attend A, jamais dispatchee
  assert.equal(state.run.status, "needs_human_review");

  service.resumeRun({});
  state = service.getState();
  const bJustAfter = state.tasks.find((t) => t.id === b.id);
  // A vient tout juste de repartir (pending/ready), pas encore "completed" :
  // B doit rester "pending", jamais "ready" par anticipation.
  assert.equal(bJustAfter.status, "pending");
  assert.notEqual(bJustAfter.status, "ready");

  await settle(); // A termine (completed) => B devient a son tour eligible et s'execute
  state = service.getState();
  assert.equal(state.tasks.find((t) => t.id === a.id).status, "completed");
  assert.equal(state.tasks.find((t) => t.id === b.id).status, "completed");
  assert.equal(state.run.status, "done");
});

test("resumeRun + STOP ALL : STOP ALL est un no-op sur un run deja needs_human_review, la reprise reste ensuite possible", async () => {
  const projectDir = tempProjectDir();
  const proposal = buildSingleTaskProposal({ role: "qa", provider: "claude", files: [], taskType: "verify" });
  const runOnce = makeQueuedRunOnce([
    async () => ({ code: 0, output: proposal }),
    async () => ({ code: 0, output: '{"taskResult":{"verdict":"blocked","summary":"x.","checks":[]}}' }),
    async () => ({ code: 0, output: '{"taskResult":{"verdict":"passed","summary":"ok.","checks":[]}}' }),
  ]);
  const service = createTeamService(baseDeps({ projectDir, runOnce }));
  const { proposalId } = await service.analyze({ goal: "verifie" });
  service.start({ proposalId });
  await settle();
  assert.equal(service.getState().run.status, "needs_human_review");

  const stopResult = await service.stopAll({ requestId: "stop-while-nhr" });
  // "needs_human_review" n'est pas dans ACTIVE_RUN_STATUSES (["planning","executing"]) :
  // STOP ALL ne considere pas ce run comme actif, donc ne le touche pas.
  assert.equal(stopResult.runsInterrupted, 0);
  assert.equal(stopResult.tasksInterrupted, 0);
  assert.equal(service.getState().run.status, "needs_human_review"); // inchange
  assert.equal(service.getState().tasks[0].status, "blocked"); // inchangee

  const result = service.resumeRun({});
  assert.equal(result.resumed, true);
  await settle();
  assert.equal(service.getState().tasks[0].status, "completed");
  assert.equal(service.getState().run.status, "done");
});

test("resumeRun puis STOP ALL : la tache reprise et en cours est bien forcee failed+interrupted, jamais laissee working", async () => {
  const projectDir = tempProjectDir();
  const gate = deferred();
  const proposal = buildSingleTaskProposal({ role: "qa", provider: "claude", files: [], taskType: "verify" });
  const runOnce = makeQueuedRunOnce([
    async () => ({ code: 0, output: proposal }),
    async () => ({ code: 0, output: '{"taskResult":{"verdict":"blocked","summary":"x.","checks":[]}}' }),
    async () => {
      await gate.promise; // la reprise reste "working" indefiniment
      return { code: 0, output: "jamais atteint" };
    },
  ]);
  const service = createTeamService(baseDeps({ projectDir, runOnce }));
  const { proposalId } = await service.analyze({ goal: "verifie" });
  service.start({ proposalId });
  await settle();
  assert.equal(service.getState().tasks[0].status, "blocked");

  service.resumeRun({});
  await settle();
  assert.equal(service.getState().tasks[0].status, "working"); // la reprise a bien relance une execution reelle

  const result = await service.stopAll({ requestId: "stop-after-resume" });
  assert.equal(result.tasksInterrupted, 1);
  await settle();
  const state = service.getState();
  assert.equal(state.tasks[0].status, "failed");
  assert.equal(state.tasks[0].result.interrupted, true);
  assert.equal(state.run.status, "stopped");
});

// --- Garde-fou process (buildTaskPrompt) ------------------------------------
// Regression directe d'un incident reel (live test P1.2) : un agent QA a
// libere un port occupe par son propre serveur de test via
// `taskkill /F /IM node.exe`, tuant AUSSI le process orchestrateur (lui-meme
// un node.exe) qui l'avait lance — run reste bloque indefiniment malgre un
// verdict QA "passed" jamais recupere. Ces tests verifient le CONTENU reel du
// prompt envoye a runOnce, jamais une phrase figee et fragile : plusieurs
// assertions/regex simples sur les concepts (interdiction par nom generique,
// obligation de cibler un PID exact, protection explicite du parent).

test("buildTaskPrompt : un agent avec Bash recoit l'interdiction de tuer un processus par nom generique, l'obligation de cibler un PID exact, et la protection du parent/orchestrateur", async () => {
  const projectDir = tempProjectDir();
  const runOnce = makeQueuedRunOnce([
    async () => ({ code: 0, output: buildSingleTaskProposal({ role: "backend", provider: "codex", files: ["out.txt"], taskType: "create" }) }),
    async () => {
      fs.writeFileSync(path.join(projectDir, "out.txt"), "x", "utf8");
      return { code: 0, output: "ok" };
    },
  ]);
  const service = createTeamService(baseDeps({ projectDir, runOnce }));
  const proposal = await service.analyze({ goal: "cree un fichier" });
  service.start({ proposalId: proposal.proposalId });
  await settle();

  const taskPrompt = runOnce.calls[1].prompt;

  // Interdiction par nom/image generique : plusieurs formes interdites citees.
  assert.match(taskPrompt, /taskkill/i);
  assert.match(taskPrompt, /\/IM node\.exe/i);
  assert.match(taskPrompt, /pkill node/i);
  assert.match(taskPrompt, /killall node/i);
  assert.match(taskPrompt, /Stop-Process -Name node/i);

  // Obligation de cibler un PID exact plutot qu'un nom.
  assert.match(taskPrompt, /PID/);
  assert.match(taskPrompt, /pid exact|pid precis/i);

  // Protection explicite du process parent/orchestrateur.
  assert.match(taskPrompt, /processus parent|parent\/orchestrateur|orchestrateur/i);
  assert.match(taskPrompt, /ne tue jamais/i);
});

test("buildTaskPrompt : un agent SANS Bash (Read seul) ne recoit pas la consigne process (rien a en faire)", async () => {
  const projectDir = tempProjectDir();
  const runOnce = makeQueuedRunOnce([
    async () => ({ code: 0, output: buildSingleTaskProposal({ role: "architect", provider: "claude", files: [], taskType: "verify" }) }),
    async () => ({ code: 0, output: '{"taskResult":{"verdict":"passed","summary":"ok.","checks":[]}}' }),
  ]);
  const service = createTeamService(baseDeps({ projectDir, runOnce }));
  const proposal = await service.analyze({ goal: "verifie quelque chose" });
  service.start({ proposalId: proposal.proposalId });
  await settle();

  const taskPrompt = runOnce.calls[1].prompt;
  assert.doesNotMatch(taskPrompt, /taskkill/i);
  assert.doesNotMatch(taskPrompt, /pkill/i);
});

test("buildTaskPrompt : la consigne process s'applique a TOUTE tache avec Bash, pas seulement verify/command (ex: une tache create)", async () => {
  const projectDir = tempProjectDir();
  const runOnce = makeQueuedRunOnce([
    async () => ({ code: 0, output: buildSingleTaskProposal({ role: "qa", provider: "claude", files: [], taskType: "verify" }) }),
    async () => ({ code: 0, output: '{"taskResult":{"verdict":"passed","summary":"ok.","checks":[]}}' }),
  ]);
  const service = createTeamService(baseDeps({ projectDir, runOnce }));
  const proposal = await service.analyze({ goal: "verifie quelque chose" });
  service.start({ proposalId: proposal.proposalId });
  await settle();

  // "qa" (Bash) sur une tache verify : deja couvert par le 1er test avec
  // "backend"/create ci-dessus. Confirme ici que ce n'est pas specifique a
  // un seul taskType : les deux recoivent la consigne des lors que Bash est
  // present, quel que soit task.taskType.
  const taskPrompt = runOnce.calls[1].prompt;
  assert.match(taskPrompt, /taskkill/i);
  assert.match(taskPrompt, /pid exact|pid precis/i);
});

// --- P1.3 : historique read-only des runs (getHistory/getRunDetail) --------
// Toutes ces fonctions sont des lectures pures sur state.* deja existant :
// aucun test ici ne doit avoir besoin de scheduleReadyTasks/maybeFinishRun
// au-dela de ce que le run normal declenche deja.

test("getHistory : conserve plusieurs runs termines et les trie du plus recent au plus ancien", async () => {
  const projectDir = tempProjectDir();
  const stateFile = tempStateFile();
  const runOnce = makeQueuedRunOnce([
    async () => ({ code: 0, output: buildSingleTaskProposal({ role: "backend", provider: "claude", files: ["a.txt"], taskType: "create" }) }),
    async () => { fs.writeFileSync(path.join(projectDir, "a.txt"), "x", "utf8"); return { code: 0, output: "ok" }; },
    async () => ({ code: 0, output: buildSingleTaskProposal({ role: "backend", provider: "claude", files: ["b.txt"], taskType: "create" }) }),
    async () => { fs.writeFileSync(path.join(projectDir, "b.txt"), "x", "utf8"); return { code: 0, output: "ok" }; },
    async () => ({ code: 0, output: buildSingleTaskProposal({ role: "backend", provider: "claude", files: ["c.txt"], taskType: "create" }) }),
    async () => { fs.writeFileSync(path.join(projectDir, "c.txt"), "x", "utf8"); return { code: 0, output: "ok" }; },
  ]);
  const service = createTeamService(baseDeps({ projectDir, stateFile, runOnce }));

  const p1 = await service.analyze({ goal: "run A" });
  const r1 = service.start({ proposalId: p1.proposalId });
  await settle();
  await new Promise((r) => setTimeout(r, 15)); // garantit des completedAt strictement croissants

  const p2 = await service.analyze({ goal: "run B" });
  const r2 = service.start({ proposalId: p2.proposalId });
  await settle();
  await new Promise((r) => setTimeout(r, 15));

  const p3 = await service.analyze({ goal: "run C" });
  const r3 = service.start({ proposalId: p3.proposalId });
  await settle();

  const history = service.getHistory();
  assert.equal(history.length, 3);
  // Plus recent au plus ancien : C, B, A.
  assert.deepEqual(history.map((h) => h.runId), [r3.runId, r2.runId, r1.runId]);
  assert.deepEqual(history.map((h) => h.goal), ["run C", "run B", "run A"]);
  for (const h of history) assert.equal(h.status, "done");
});

test("getHistory : un run non terminal (planning/executing) n'apparait jamais dans l'historique", async () => {
  const projectDir = tempProjectDir();
  const gate = deferred();
  const proposal = buildSingleTaskProposal({ role: "backend", provider: "claude", files: ["out.txt"], taskType: "create" });
  const runOnce = makeQueuedRunOnce([
    async () => ({ code: 0, output: proposal }),
    async () => {
      await gate.promise; // reste "working"/"executing" indefiniment
      return { code: 0, output: "jamais atteint" };
    },
  ]);
  const service = createTeamService(baseDeps({ projectDir, runOnce }));
  const p = await service.analyze({ goal: "run jamais termine" });
  service.start({ proposalId: p.proposalId });
  await settle();

  assert.equal(service.getState().run.status, "executing");
  assert.deepEqual(service.getHistory(), []);
});

test("getHistory/getRunDetail : isolation stricte par projet — un run d'un autre projet est invisible et RUN_NOT_FOUND", async () => {
  const projectDirA = tempProjectDir();
  const projectDirB = tempProjectDir();
  let currentDir = projectDirA;
  const runOnce = makeQueuedRunOnce([
    async () => ({ code: 0, output: buildSingleTaskProposal({ role: "backend", provider: "claude", files: ["a.txt"], taskType: "create" }) }),
    async () => { fs.writeFileSync(path.join(projectDirA, "a.txt"), "x", "utf8"); return { code: 0, output: "ok" }; },
  ]);
  const service = createTeamService(baseDeps({ getProjectDir: () => currentDir, runOnce }));

  const p = await service.analyze({ goal: "run dans A" });
  const { runId } = service.start({ proposalId: p.proposalId });
  await settle();
  assert.equal(service.getHistory().length, 1);

  // Bascule vers le projet B (comme /api/config changerait le dossier courant) :
  currentDir = projectDirB;
  assert.deepEqual(service.getHistory(), []); // le run de A n'apparait pas pour B
  throwsWithCode(() => service.getRunDetail(runId), "RUN_NOT_FOUND"); // jamais de fuite cross-projet

  currentDir = projectDirA;
  assert.equal(service.getHistory().length, 1); // toujours la pour A
  const detail = service.getRunDetail(runId);
  assert.equal(detail.run.id, runId);
});

test("getHistory/getRunDetail : survivent a un redemarrage (runs/tasks/agents ET decisions/events)", async () => {
  const projectDir = tempProjectDir();
  const stateFile = tempStateFile();
  const runOnce = makeQueuedRunOnce([
    async () => ({ code: 0, output: buildSingleTaskProposal({ role: "backend", provider: "claude", files: ["out.txt"], taskType: "create" }) }),
    async () => { fs.writeFileSync(path.join(projectDir, "out.txt"), "x", "utf8"); return { code: 0, output: "ok" }; },
  ]);
  const serviceBefore = createTeamService(baseDeps({ projectDir, stateFile, runOnce }));
  const p = await serviceBefore.analyze({ goal: "run avant redemarrage" });
  const { runId } = serviceBefore.start({ proposalId: p.proposalId });
  await settle();
  assert.equal(serviceBefore.getState().run.status, "done");

  // "Redemarrage" : nouvelle instance de service, MEME stateFile, init() reel.
  const serviceAfter = createTeamService(baseDeps({ projectDir, stateFile, runOnce: makeQueuedRunOnce([]) }));
  serviceAfter.init();

  const history = serviceAfter.getHistory();
  assert.equal(history.length, 1);
  assert.equal(history[0].runId, runId);
  assert.equal(history[0].status, "done");

  const detail = serviceAfter.getRunDetail(runId);
  assert.equal(detail.run.id, runId);
  assert.equal(detail.tasks.length, 1);
  assert.equal(detail.agents.length, 1);
  // Le coeur du correctif P1.3 : les decisions journalisees AVANT le
  // redemarrage (team_start, task_completed, ...) doivent etre relisibles
  // APRES, alors qu'avant ce correctif state.decisions restait fige a [].
  assert.ok(detail.decisions.length > 0, "les decisions doivent survivre au redemarrage");
  assert.ok(detail.decisions.some((d) => d.type === "decision" && d.payload.category === "team_start"));
});

test("getRunDetail : retourne la forme complete attendue (agents, taches avec dependances, resultats QA, usage, remediationCycles)", async () => {
  const projectDir = tempProjectDir();
  const proposal = JSON.stringify({
    complexity: "complex",
    agents: [
      { id: "a1", role: "backend", provider: "claude" },
      { id: "a2", role: "qa", provider: "claude" },
    ],
    tasks: [
      { id: "t1", title: "A", assignedAgentId: "a1", dependencies: [], files: ["a.txt"], taskType: "create" },
      { id: "t2", title: "B verify", assignedAgentId: "a2", dependencies: ["t1"], files: [], taskType: "verify" },
    ],
  });
  const runOnce = makeQueuedRunOnce([
    async () => ({ code: 0, output: proposal }),
    async () => { fs.writeFileSync(path.join(projectDir, "a.txt"), "x", "utf8"); return { code: 0, output: "ok" }; },
    async () => ({ code: 0, output: '{"taskResult":{"verdict":"passed","summary":"ok.","checks":[]}}' }),
  ]);
  const service = createTeamService(baseDeps({ projectDir, runOnce }));
  const p = await service.analyze({ goal: "detail complet" });
  const { runId } = service.start({ proposalId: p.proposalId });
  await settle();

  const detail = service.getRunDetail(runId);
  assert.equal(detail.run.status, "done");
  assert.equal(detail.agents.length, 2);
  assert.ok(detail.agents.every((a) => a.role && a.provider));
  const b = detail.tasks.find((t) => t.title === "B verify");
  assert.deepEqual(b.dependencies, [detail.tasks.find((t) => t.title === "A").id]);
  assert.equal(b.result.passed, true);
  assert.deepEqual(Object.keys(detail.usage).sort(), ["claude", "codex"]);
  assert.equal(detail.remediationCycles, 0);
});

test("getRunDetail : refuse un runId inconnu (RUN_NOT_FOUND)", async () => {
  const service = createTeamService(baseDeps({ runOnce: makeQueuedRunOnce([]) }));
  throwsWithCode(() => service.getRunDetail("id-qui-n-existe-pas"), "RUN_NOT_FOUND");
});

// Regression directe du live test P1.3 : GET /api/team/history excluait deja
// les runs non terminaux, mais GET /api/team/history/:runId, lui, renvoyait
// encore les donnees live d'un run "executing" — incoherence corrigee ici.
// Traite un run non terminal EXACTEMENT comme un run absent, meme code.

test("getRunDetail : refuse un run encore executing (RUN_NOT_FOUND, jamais les donnees live)", async () => {
  const projectDir = tempProjectDir();
  const gate = deferred();
  const proposal = buildSingleTaskProposal({ role: "backend", provider: "claude", files: ["out.txt"], taskType: "create" });
  const runOnce = makeQueuedRunOnce([
    async () => ({ code: 0, output: proposal }),
    async () => {
      await gate.promise; // reste "working"/"executing" indefiniment
      return { code: 0, output: "jamais atteint" };
    },
  ]);
  const service = createTeamService(baseDeps({ projectDir, runOnce }));
  const p = await service.analyze({ goal: "encore en cours" });
  const { runId } = service.start({ proposalId: p.proposalId });
  await settle();

  assert.equal(service.getState().run.status, "executing");
  throwsWithCode(() => service.getRunDetail(runId), "RUN_NOT_FOUND");
});

test("getRunDetail : refuse un run en planning (RUN_NOT_FOUND) — meme si aucun code de production n'assigne ce statut aujourd'hui", async () => {
  // "planning" fait partie de ACTIVE_RUN_STATUSES mais n'est jamais assigne
  // par start() (qui passe direct a "executing") : on le simule via un etat
  // persiste construit a la main, pour couvrir le statut lui-meme et pas
  // seulement le chemin d'execution qui y menerait aujourd'hui.
  const projectDir = tempProjectDir();
  const stateFile = tempStateFile();
  const projectId = projectIdFor(projectDir);
  const persistence = require("../orchestrator/persistence");
  // SEC-P0.6A : projectContext valide REQUIS ici — sinon
  // stateValidator.validateState() (appele par init(), AVANT ce test)
  // escaladerait ce run "planning" (actif, sans contexte projet verifiable)
  // vers needs_human_review, qui EST un TERMINAL_RUN_STATUSES et rendrait ce
  // test sans objet (getRunDetail le trouverait alors normalement). Ce test
  // veut specifiquement couvrir le garde-fou TERMINAL_RUN_STATUSES de
  // getRunDetail lui-meme, pas la validation d'etat restaure.
  const { captureProjectContext } = require("../orchestrator/projectContext");
  const oldState = persistence.defaultState();
  oldState.runs.push({
    id: "run-planning",
    projectId,
    goal: "run en planification",
    status: "planning",
    createdAt: "2026-01-01T00:00:00.000Z",
    startedAt: "2026-01-01T00:00:00.000Z",
    completedAt: null,
    remediationCycles: 0,
    projectContext: captureProjectContext(projectDir).context,
  });
  persistence.saveState(oldState, stateFile);

  const service = createTeamService(baseDeps({ projectDir, stateFile, runOnce: makeQueuedRunOnce([]) }));
  service.init();

  throwsWithCode(() => service.getRunDetail("run-planning"), "RUN_NOT_FOUND");
});

test("getRunDetail : un run done reste normalement accessible (comportement inchange par ce correctif)", async () => {
  const projectDir = tempProjectDir();
  const runOnce = makeQueuedRunOnce([
    async () => ({ code: 0, output: buildSingleTaskProposal({ role: "backend", provider: "claude", files: ["out.txt"], taskType: "create" }) }),
    async () => { fs.writeFileSync(path.join(projectDir, "out.txt"), "x", "utf8"); return { code: 0, output: "ok" }; },
  ]);
  const service = createTeamService(baseDeps({ projectDir, runOnce }));
  const p = await service.analyze({ goal: "run termine" });
  const { runId } = service.start({ proposalId: p.proposalId });
  await settle();

  assert.equal(service.getState().run.status, "done");
  const detail = service.getRunDetail(runId);
  assert.equal(detail.run.id, runId);
  assert.equal(detail.run.status, "done");
});

test("getHistory/getRunDetail : sans tracking usage injecte, les tokens restent a zero, jamais invente", async () => {
  const projectDir = tempProjectDir();
  const runOnce = makeQueuedRunOnce([
    async () => ({ code: 0, output: buildSingleTaskProposal({ role: "backend", provider: "claude", files: ["out.txt"], taskType: "create" }) }),
    async () => { fs.writeFileSync(path.join(projectDir, "out.txt"), "x", "utf8"); return { code: 0, output: "ok" }; },
  ]);
  const service = createTeamService(baseDeps({ projectDir, runOnce })); // pas de scanUsage/getUsageSnapshot
  const p = await service.analyze({ goal: "sans tracking" });
  const { runId } = service.start({ proposalId: p.proposalId });
  await settle();

  const zeroUsage = { claude: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, codex: { input: 0, output: 0, cached: 0, reasoning: 0 } };
  assert.deepEqual(service.getHistory()[0].usage, zeroUsage);
  assert.deepEqual(service.getRunDetail(runId).usage, zeroUsage);
});

test("getHistory : duration null quand startedAt/completedAt sont absents (vieux run), jamais une valeur calculee a tort", async () => {
  const projectDir = tempProjectDir();
  const stateFile = tempStateFile();
  const projectId = projectIdFor(projectDir);
  const persistence = require("../orchestrator/persistence");
  const oldState = persistence.defaultState();
  oldState.runs.push({
    id: "run-legacy",
    projectId,
    goal: "vieux run sans timestamps",
    status: "done",
    createdAt: "2020-01-01T00:00:00.000Z",
    startedAt: null,
    completedAt: null,
    // remediationCycles absent volontairement : format d'avant P1.2.
  });
  persistence.saveState(oldState, stateFile);

  const service = createTeamService(baseDeps({ projectDir, stateFile, runOnce: makeQueuedRunOnce([]) }));
  service.init();

  const history = service.getHistory();
  assert.equal(history.length, 1);
  assert.equal(history[0].duration, null);
  assert.equal(history[0].remediationCycles, null); // absent => null, jamais 0 invente

  const detail = service.getRunDetail("run-legacy");
  assert.equal(detail.remediationCycles, null);
});

test("getHistory : remediationCycles reel est conserve tel quel (run reellement passe par une remediation)", async () => {
  const projectDir = tempProjectDir();
  const runOnce = buildRemediationRunOnce({ projectDir, retryVerdictOutput: PASSED_VERDICT });
  const service = createTeamService(baseDeps({ projectDir, runOnce, maxRemediationCycles: 2 }));
  const proposal = await service.analyze({ goal: "backend + frontend + qa" });
  const { runId } = service.start({ proposalId: proposal.proposalId });
  await settle(20);

  assert.equal(service.getState().run.status, "done");
  const history = service.getHistory();
  assert.equal(history[0].runId, runId);
  assert.equal(history[0].remediationCycles, 1);
  assert.equal(service.getRunDetail(runId).remediationCycles, 1);
});

test("getHistory/getRunDetail : aucune mutation du run — relire l'historique plusieurs fois laisse tout inchange", async () => {
  const projectDir = tempProjectDir();
  const runOnce = makeQueuedRunOnce([
    async () => ({ code: 0, output: buildSingleTaskProposal({ role: "backend", provider: "claude", files: ["out.txt"], taskType: "create" }) }),
    async () => { fs.writeFileSync(path.join(projectDir, "out.txt"), "x", "utf8"); return { code: 0, output: "ok" }; },
  ]);
  const service = createTeamService(baseDeps({ projectDir, runOnce }));
  const p = await service.analyze({ goal: "immuable" });
  const { runId } = service.start({ proposalId: p.proposalId });
  await settle();

  const before = JSON.stringify(service.getRunDetail(runId));
  service.getHistory();
  service.getRunDetail(runId);
  service.getHistory();
  const after = JSON.stringify(service.getRunDetail(runId));
  assert.equal(before, after); // strictement identique : ni statut, ni resultat, ni decisions n'ont bouge
});

// --- P1.4 : Provider Failover ------------------------------------------
// Aucun mot-cle fragile ici : les incidents sont simules via res.code===-1
// (echec structurel, cote runOnce) ou via checkClaudeAuth/checkCodexAuth
// (sondes reelles mockees), jamais via une recherche de texte.

test("P1.4 : un incident structurel (code -1) declenche une bascule vers l'autre provider, jamais un task_failed artificiel", async () => {
  const projectDir = tempProjectDir();
  const proposal = buildSingleTaskProposal({ role: "backend", provider: "claude", files: ["out.txt"], taskType: "create" });
  const runOnce = makeQueuedRunOnce([
    async () => ({ code: 0, output: proposal }), // analyze
    async () => ({ code: -1, output: "", error: "spawn ENOENT" }), // tentative sur claude : incident structurel
    async () => {
      fs.writeFileSync(path.join(projectDir, "out.txt"), "ok", "utf8");
      return { code: 0, output: "fait" };
    }, // tentative sur codex, apres bascule
  ]);
  const service = createTeamService(baseDeps({ projectDir, runOnce }));
  const p = await service.analyze({ goal: "un objectif" });
  service.start({ proposalId: p.proposalId });
  await settle(12);

  const state = service.getState();
  assert.equal(state.run.status, "done");
  const task = state.tasks[0];
  assert.equal(task.status, "completed");
  assert.equal(task.initialProvider, "claude"); // jamais modifie
  assert.equal(task.provider, "codex"); // provider courant = celui de la tentative reussie
  assert.equal(task.failoverCount, 1);
  const agent = state.agents[0];
  assert.equal(agent.provider, "codex");

  const failoverEvent = state.decisions.find((e) => e.type === "provider_failover");
  assert.ok(failoverEvent, "un evenement provider_failover doit etre journalise");
  assert.equal(failoverEvent.payload.taskId, task.id);
  assert.equal(failoverEvent.payload.agentId, agent.id);
  assert.equal(failoverEvent.payload.fromProvider, "claude");
  assert.equal(failoverEvent.payload.toProvider, "codex");
  assert.equal(failoverEvent.payload.category, "provider_unavailable");
  assert.equal(failoverEvent.payload.attempt, 1);

  const readableDecision = state.decisions.find((e) => e.type === "decision" && e.payload.category === "provider_failover");
  assert.ok(readableDecision, "une decision lisible provider_failover doit accompagner l'evenement");

  // Un failover reussi ne doit JAMAIS produire de task_failed artificiel.
  assert.equal(state.decisions.filter((e) => e.type === "task_failed").length, 0);
});

test("SEC-P0.2 : un failover conserve les permissions Read-only", async () => {
  const projectDir = tempProjectDir();
  const proposal = buildSingleTaskProposal({ role: "security-reviewer", provider: "claude", files: [], taskType: "verify" });
  const runOnce = makeQueuedRunOnce([
    async () => ({ code: 0, output: proposal }),
    async () => ({ code: -1, output: "", error: "spawn ENOENT" }),
    async () => ({ code: 0, output: '{"taskResult":{"verdict":"passed","summary":"ok","checks":[]}}' }),
  ]);
  const service = createTeamService(baseDeps({ projectDir, runOnce }));
  const p = await service.analyze({ goal: "verification" });
  service.start({ proposalId: p.proposalId });
  await settle(12);
  const state = service.getState();
  assert.equal(state.tasks[0].status, "completed");
  assert.deepEqual(state.agents[0].permissions, ["Read"]);
  assert.equal(runOnce.calls[1].tools, "Read");
  assert.equal(runOnce.calls[2].tools, "Read");
});

test("P1.4 : un verdict structure 'failed' (echec de contenu) ne declenche jamais de bascule", async () => {
  const task = await runVerifyTask('{"taskResult":{"verdict":"failed","summary":"Verdict QA : echec en l\'etat.","checks":[]}}');
  assert.equal(task.status, "failed");
  assert.equal(task.failoverCount, 0);
  assert.equal(task.provider, task.initialProvider);
});

test("P1.4 : un code non-zero sans incident structurel ni auth confirmee (unknown) ne declenche jamais de bascule", async () => {
  const projectDir = tempProjectDir();
  const proposal = buildSingleTaskProposal({ role: "qa", provider: "claude", files: [], taskType: "verify" });
  const runOnce = makeQueuedRunOnce([
    async () => ({ code: 0, output: proposal }), // analyze
    async () => ({ code: 1, output: "Erreur inattendue, sans rapport avec l'authentification." }),
  ]);
  // Sondes par defaut (baseDeps) : connected:true des deux cotes => "unknown", jamais un incident provider.
  const service = createTeamService(baseDeps({ projectDir, runOnce }));
  const p = await service.analyze({ goal: "verifier quelque chose" });
  service.start({ proposalId: p.proposalId });
  await settle(8);

  const state = service.getState();
  const task = state.tasks[0];
  assert.equal(task.status, "failed"); // comportement P0/P1.1 inchange
  assert.equal(task.result.exitCode, 1);
  assert.equal(task.failoverCount, 0);
  assert.equal(task.provider, "claude");
  assert.equal(state.decisions.filter((e) => e.type === "provider_failover").length, 0);
});

test("P1.4 : une erreur de permissions (!canWrite, code 0, aucun changement reel) ne declenche jamais de bascule", async () => {
  const projectDir = tempProjectDir();
  const proposal = buildSingleTaskProposal({ role: "architect", provider: "claude", files: ["out.txt"], taskType: "create" });
  const runOnce = makeQueuedRunOnce([
    async () => ({ code: 0, output: proposal }), // analyze
    async () => ({ code: 0, output: "je m'en occupe" }), // tentative 1 : role Read seul, rien ecrit
    async () => ({ code: 0, output: "toujours rien" }), // tentative 2 (MAX_TASK_ATTEMPTS)
  ]);
  const service = createTeamService(baseDeps({ projectDir, runOnce }));
  const p = await service.analyze({ goal: "ecrire un fichier avec un agent en lecture seule" });
  service.start({ proposalId: p.proposalId });
  await settle(10);

  const state = service.getState();
  const task = state.tasks[0];
  assert.equal(task.status, "blocked"); // comportement P0 inchange (erreur d'affectation, pas d'incident provider)
  assert.equal(task.failoverCount, 0);
  assert.equal(task.provider, "claude");
  assert.equal(state.decisions.filter((e) => e.type === "provider_failover").length, 0);
});

test("P1.4 : un deuxieme incident apres une bascule deja consommee reste blocked, jamais une deuxieme bascule (pas de boucle A->B->A)", async () => {
  const projectDir = tempProjectDir();
  const proposal = buildSingleTaskProposal({ role: "backend", provider: "claude", files: ["out.txt"], taskType: "create" });
  const runOnce = makeQueuedRunOnce([
    async () => ({ code: 0, output: proposal }), // analyze
    async () => ({ code: -1, output: "", error: "spawn ENOENT" }), // claude : incident
    async () => ({ code: -1, output: "", error: "spawn ENOENT" }), // codex (apres bascule) : incident aussi
  ]);
  const service = createTeamService(baseDeps({ projectDir, runOnce }));
  const p = await service.analyze({ goal: "un objectif" });
  service.start({ proposalId: p.proposalId });
  await settle(12);

  const state = service.getState();
  const task = state.tasks[0];
  assert.equal(task.status, "blocked");
  assert.equal(task.failoverCount, 1); // une seule bascule consommee, jamais une deuxieme
  assert.equal(task.provider, "codex"); // reste sur la cible de l'unique bascule, ne revient jamais vers claude
  assert.equal(task.initialProvider, "claude");
  assert.equal(state.decisions.filter((e) => e.type === "provider_failover").length, 1);
  assert.equal(state.run.status, "needs_human_review"); // seule tache du run, bloquee sans alternative
});

test("P1.4 : provider cible indisponible (sonde fraiche negative) => pas de bascule, blocked directement", async () => {
  const projectDir = tempProjectDir();
  const proposal = buildSingleTaskProposal({ role: "backend", provider: "claude", files: ["out.txt"], taskType: "create" });
  const runOnce = makeQueuedRunOnce([
    async () => ({ code: 0, output: proposal }), // analyze (provider par defaut "claude", non affecte)
    async () => ({ code: -1, output: "", error: "spawn ENOENT" }), // claude : incident
  ]);
  const service = createTeamService(
    baseDeps({ projectDir, runOnce, checkCodexAuth: async () => ({ connected: false }) })
  );
  const p = await service.analyze({ goal: "un objectif" });
  service.start({ proposalId: p.proposalId });
  await settle(10);

  const state = service.getState();
  const task = state.tasks[0];
  assert.equal(task.status, "blocked");
  assert.equal(task.failoverCount, 0);
  assert.equal(task.provider, "claude");
  assert.equal(state.decisions.filter((e) => e.type === "provider_failover").length, 0);
});

test("P1.4 : usage reparti correctement par provider (usageByProvider) apres une bascule, task.usage legacy inchange dans sa forme", async () => {
  const projectDir = tempProjectDir();
  const proposal = buildSingleTaskProposal({ role: "backend", provider: "claude", files: ["out.txt"], taskType: "create" });
  const { scanUsage, getUsageSnapshot } = makeFakeUsageTracker([
    { claude: { input: 50, output: 5, cacheRead: 0, cacheWrite: 0 } }, // tentative claude (echoue structurellement)
    { codex: { input: 70, output: 15, cached: 3, reasoning: 0 } }, // tentative codex (reussit, apres bascule)
  ]);
  const runOnce = makeQueuedRunOnce([
    async () => ({ code: 0, output: proposal }), // analyze
    async () => ({ code: -1, output: "", error: "spawn ENOENT" }), // claude : incident
    async () => {
      fs.writeFileSync(path.join(projectDir, "out.txt"), "ok", "utf8");
      return { code: 0, output: "fait" };
    }, // codex, apres bascule
  ]);
  const service = createTeamService(baseDeps({ projectDir, runOnce, scanUsage, getUsageSnapshot }));
  const p = await service.analyze({ goal: "un objectif" });
  service.start({ proposalId: p.proposalId });
  await settle(12);

  const state = service.getState();
  const task = state.tasks[0];
  assert.equal(task.status, "completed");
  assert.deepEqual(task.usageByProvider.claude, { input: 50, output: 5, cacheRead: 0, cacheWrite: 0 });
  assert.deepEqual(task.usageByProvider.codex, { input: 70, output: 15, cached: 3, reasoning: 0 });
  // runUsage() (getState().usage) attribue correctement chaque tentative a SON provider reel,
  // meme si task.provider (courant) vaut "codex" a la fin.
  assert.deepEqual(state.usage, {
    claude: { input: 50, output: 5, cacheRead: 0, cacheWrite: 0 },
    codex: { input: 70, output: 15, cached: 3, reasoning: 0 },
  });
  // task.usage (forme legacy, jamais changee de forme) reste un objet a une seule tranche :
  // input/output se cumulent par coincidence de cles communes, cacheRead/cacheWrite se figent -
  // documente comme une limite acceptee du champ historique, jamais utilise pour l'agregat reel.
  assert.equal(task.usage.input, 120);
  assert.equal(task.usage.output, 20);
});

test("P1.4 : un ancien task persiste sans usageByProvider/initialProvider/failoverCount reste compatible (repli legacy de runUsage)", async () => {
  const projectDir = tempProjectDir();
  const stateFile = tempStateFile();
  const projectId = projectIdFor(projectDir);
  const persistence = require("../orchestrator/persistence");
  const oldState = persistence.defaultState();
  oldState.runs.push({
    id: "run-legacy-p14",
    projectId,
    goal: "vieux run d'avant P1.4",
    status: "done",
    createdAt: "2025-06-01T00:00:00.000Z",
    startedAt: "2025-06-01T00:00:00.000Z",
    completedAt: "2025-06-01T00:05:00.000Z",
    remediationCycles: 0,
  });
  oldState.agents.push({
    id: "agent-legacy",
    runId: "run-legacy-p14",
    projectId,
    role: "backend",
    provider: "claude",
    permissions: ["Read", "Write", "Edit", "Bash"],
    status: "idle",
    currentTaskId: null,
    history: [],
    createdAt: "2025-06-01T00:00:00.000Z",
    disabledAt: null,
  });
  oldState.tasks.push({
    id: "task-legacy",
    runId: "run-legacy-p14",
    title: "Vieille tache",
    description: "",
    assignedAgentId: "agent-legacy",
    provider: "claude", // pas de initialProvider, pas de failoverCount, pas de usageByProvider (format d'avant P1.4)
    status: "completed",
    taskType: "create",
    dependencies: [],
    files: ["out.txt"],
    result: { exitCode: 0, checks: [], agentNotes: "ok", passed: true, interrupted: false },
    usage: { input: 100, output: 20, cacheRead: 0, cacheWrite: 0 },
    reviewCount: 0,
    maxReviewRounds: 2,
    createdAt: "2025-06-01T00:00:00.000Z",
    startedAt: "2025-06-01T00:00:00.000Z",
    completedAt: "2025-06-01T00:05:00.000Z",
  });
  persistence.saveState(oldState, stateFile);

  const service = createTeamService(baseDeps({ projectDir, stateFile, runOnce: makeQueuedRunOnce([]) }));
  service.init();

  const detail = service.getRunDetail("run-legacy-p14");
  assert.deepEqual(detail.usage, {
    claude: { input: 100, output: 20, cacheRead: 0, cacheWrite: 0 },
    codex: { input: 0, output: 0, cached: 0, reasoning: 0 },
  });
  const legacyTask = detail.tasks[0];
  assert.equal(legacyTask.initialProvider, undefined); // jamais invente/retro-rempli a la lecture
  assert.equal(legacyTask.failoverCount, undefined);
  assert.equal(legacyTask.usageByProvider, undefined);

  const history = service.getHistory();
  assert.deepEqual(history[0].usage, {
    claude: { input: 100, output: 20, cacheRead: 0, cacheWrite: 0 },
    codex: { input: 0, output: 0, cached: 0, reasoning: 0 },
  });
});

test("P1.4 : un STOP ALL survenant PENDANT la sonde async du provider cible abandonne le failover sans rien muter", async () => {
  const projectDir = tempProjectDir();
  const proposal = buildSingleTaskProposal({ role: "backend", provider: "claude", files: ["out.txt"], taskType: "create" });
  const runOnce = makeQueuedRunOnce([
    async () => ({ code: 0, output: proposal }), // analyze
    async () => ({ code: -1, output: "", error: "spawn ENOENT" }), // claude : incident structurel
  ]);
  let service;
  const checkCodexAuth = async () => {
    // Simule un STOP ALL qui arrive PENDANT l'attente de la sonde cible :
    // ses effets SYNCHRONES (etat des runs/taches, file du dispatcher —
    // voir teamService.stopAll) doivent s'appliquer AVANT que le code de
    // failover ne reprenne la main, meme sans attendre la promesse (seul le
    // resultat VERIFIE des executions trackees, hors sujet ici, necessite
    // reellement d'attendre — voir SEC-P0.7C).
    service.stopAll({ requestId: "race-stop-all" }).catch(() => {});
    return { connected: true };
  };
  service = createTeamService(baseDeps({ projectDir, runOnce, checkCodexAuth }));
  const p = await service.analyze({ goal: "un objectif" });
  service.start({ proposalId: p.proposalId });
  await settle(12);

  const state = service.getState();
  const task = state.tasks[0];
  // STOP ALL a deja force-fail la tache pendant l'attente : le failover doit
  // avoir abandonne silencieusement, jamais ressusciter la tache en pending.
  assert.equal(task.status, "failed");
  assert.equal(task.result.interrupted, true);
  assert.equal(task.failoverCount, 0); // jamais incremente
  assert.equal(task.provider, "claude"); // jamais mute
  assert.equal(state.agents[0].provider, "claude");
  assert.equal(state.decisions.filter((e) => e.type === "provider_failover").length, 0);
});

test("P1.4 : retryTask() ne remet jamais failoverCount a zero", async () => {
  const projectDir = tempProjectDir();
  const proposal = buildSingleTaskProposal({ role: "backend", provider: "claude", files: ["out.txt"], taskType: "create" });
  const runOnce = makeQueuedRunOnce([
    async () => ({ code: 0, output: proposal }), // analyze
    async () => ({ code: -1, output: "", error: "spawn ENOENT" }), // claude : incident
    async () => ({ code: -1, output: "", error: "spawn ENOENT" }), // codex (apres bascule) : incident aussi => blocked
    async () => {
      fs.writeFileSync(path.join(projectDir, "out.txt"), "ok", "utf8");
      return { code: 0, output: "fait" };
    }, // apres retryTask manuel : reussit enfin (toujours sur codex, pas de nouvelle bascule)
  ]);
  const service = createTeamService(baseDeps({ projectDir, runOnce }));
  const p = await service.analyze({ goal: "un objectif" });
  const { runId } = service.start({ proposalId: p.proposalId });
  await settle(12);

  let state = service.getState();
  let task = state.tasks[0];
  assert.equal(task.status, "blocked");
  assert.equal(task.failoverCount, 1);

  service.retryTask({ taskId: task.id });
  await settle(10);

  state = service.getState();
  task = state.tasks[0];
  assert.equal(task.status, "completed");
  assert.equal(task.failoverCount, 1); // jamais remis a zero par retryTask()
  assert.equal(task.provider, "codex"); // pas de nouvelle bascule, la limite reste consommee
  assert.equal(state.decisions.filter((e) => e.type === "provider_failover").length, 1);
});

// --- Project Workspace Selector : protection run actif (cote SERVEUR) ------
// Le frontend simule deja cette regle pour l'UX (voir app.js isComposerLocked
// + initWorkspacePicker), mais ce n'est PAS une frontiere de securite : ces
// tests prouvent le comportement de la VRAIE fonction que POST /api/config
// (server.js) appelle reellement — workspaceService.attemptProjectSwitch —
// avec un run REEL produit par teamService (jamais un objet {status:"..."}
// invente a la main), et sans le moindre appel Claude/Codex reel (runOnce
// reste toujours un mock, comme partout ailleurs dans ce fichier).
test("attemptProjectSwitch refuse le changement pendant qu'un run Equipe est reellement executing", async () => {
  const blocker = deferred();
  const runOnce = makeQueuedRunOnce([
    async () => ({ code: 0, output: SIMPLE_PROPOSAL }), // analyze
    async () => blocker.promise, // la tache reste "working" indefiniment => run "executing"
  ]);
  const service = createTeamService(baseDeps({ runOnce }));

  const proposal = await service.analyze({ goal: "ecris un fichier" });
  service.start({ proposalId: proposal.proposalId });

  const state = service.getState();
  assert.equal(state.run.status, "executing"); // le run est REELLEMENT actif, pas simule

  const candidateDir = tempProjectDir(); // dossier candidat valide, distinct du projet en cours
  const attempt = workspaceService.attemptProjectSwitch({
    dir: candidateDir,
    activeRun: state.run,
    activeStatuses: ACTIVE_RUN_STATUSES, // la VRAIE liste exportee, jamais une regle inventee ici
  });
  assert.equal(attempt.ok, false);
  assert.equal(attempt.code, "PROJECT_SWITCH_BLOCKED_ACTIVE_RUN");
  // Aucun chemin "accepte" n'est renvoye dans le refus : rien pour
  // l'appelant (POST /api/config, server.js) a assigner a `projectDir`. La
  // route retourne d'ailleurs explicitement AVANT la ligne
  // "projectDir = attempt.path" des qu'elle voit ok:false (voir server.js) —
  // projectDir reste donc canoniquement inchange, par construction du code,
  // pas seulement par ce test.
  assert.equal(attempt.path, undefined);

  blocker.resolve({ code: 0, output: "fini" });
  await settle();
});

test("attemptProjectSwitch autorise le changement une fois le run termine (plus aucun run actif)", async () => {
  const projectDir = tempProjectDir();
  const runOnce = makeQueuedRunOnce([
    async () => ({ code: 0, output: SIMPLE_PROPOSAL }), // analyze
    async () => {
      // La tache par defaut (create/modify) exige un VRAI changement de
      // fichier pour etre consideree reussie (garde-fou anti-faux-succes,
      // voir taskManager) — sans ca, elle retente indefiniment et le run ne
      // termine jamais. Meme pattern que les autres tests de ce fichier.
      fs.writeFileSync(path.join(projectDir, "out.txt"), "fait", "utf8");
      return { code: 0, output: "fait" };
    },
  ]);
  const service = createTeamService(baseDeps({ projectDir, runOnce }));

  const proposal = await service.analyze({ goal: "ecris un fichier" });
  service.start({ proposalId: proposal.proposalId });
  await settle(15);

  const state = service.getState();
  assert.equal(state.run.status, "done"); // run reellement termine, plus actif

  const candidateDir = tempProjectDir();
  const attempt = workspaceService.attemptProjectSwitch({
    dir: candidateDir,
    activeRun: state.run,
    activeStatuses: ACTIVE_RUN_STATUSES,
  });
  assert.equal(attempt.ok, true);
  assert.equal(attempt.path, workspaceService.normalizeProjectPath(candidateDir));
});

test("attemptProjectSwitch refuse un chemin invalide MEME sans run actif (la validation reste prioritaire)", () => {
  const attempt = workspaceService.attemptProjectSwitch({
    dir: "chemin/relatif",
    activeRun: null,
    activeStatuses: ACTIVE_RUN_STATUSES,
  });
  assert.equal(attempt.ok, false);
  assert.equal(attempt.code, "PATH_NOT_ABSOLUTE");
});

// --- SEC-P0.7 Blocker #4 : recuperation d'une exception BRUTE echappee de la
// preparation (prepareAndDispatchTask), AVANT tout dispatch provider --------
//
// Avant le correctif, la seule reaction a une telle rejection etait un
// logDebug("info", ...) : la tache restait "ready" et le run restait
// "executing" indefiniment (voir l'audit "run reste bloque executing" avant
// meme qu'un agent n'ait ete lance). Ces tests reproduisent le boundary REEL
// (scheduleReadyTasks -> prepareAndDispatchTask -> worktreeService, jamais un
// appel isole a un helper interne) avec un worktreeService injecte qui leve
// une exception BRUTE (jamais un {ok:false} structure) exactement au point
// identifie par l'audit (orchestrator/worktreeService.js:createWorktree, un
// fs.mkdirSync non protege).

// Variante rejetable de deferred() (ci-dessus) : necessaire pour retenir une
// preparation EN VOL (jamais resolue avant qu'on le decide explicitement),
// condition necessaire aux tests de course C/D ci-dessous. Le .catch(() =>
// {}) local evite un avertissement "unhandled rejection" si le rejet est
// emis avant que quoi que ce soit d'autre n'observe cette meme promesse.
function deferredRejectable() {
  let resolve, reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  promise.catch(() => {});
  return { promise, resolve, reject };
}

test("SEC-P0.7 Blocker #4 A : exception brute (checkSupport) avant tout dispatch converge vers un echec, jamais un blocage silencieux", async () => {
  const runOnce = makeQueuedRunOnce([async () => ({ code: 0, output: SIMPLE_PROPOSAL })]);
  const worktreeService = {
    ...makeFakeWorktreeService(),
    checkSupport: async () => {
      throw new Error("panne interne inattendue (checkSupport)");
    },
  };
  const service = createTeamService(baseDeps({ runOnce, worktreeService }));
  const proposal = await service.analyze({ goal: "objectif" });
  const started = service.start({ proposalId: proposal.proposalId });
  await settle(8);

  const state = service.getState();
  assert.equal(state.run.status, "failed", "le run ne doit jamais rester bloque 'executing'");
  const task = state.tasks[0];
  assert.equal(task.status, "failed", "la tache ne doit jamais rester bloquee 'ready'");
  assert.match(task.result.agentNotes, /panne interne inattendue \(checkSupport\)/, "le message d'exception d'origine doit etre preserve");
  assert.equal(task.result.interrupted, false, "ce n'est pas une annulation utilisateur");

  const agent = state.agents.find((a) => a.id === started.agents[0].id);
  assert.equal(agent.currentTaskId, null);
  assert.equal(agent.status, "error");
});

test("SEC-P0.7 Blocker #4 B : exception brute type fs.mkdirSync pendant createWorktree converge (tache/run/agent/worktree)", async () => {
  const runOnce = makeQueuedRunOnce([async () => ({ code: 0, output: SIMPLE_PROPOSAL })]);
  const worktreeService = {
    ...makeFakeWorktreeService(),
    // Reproduit EXACTEMENT la classe de defaut identifiee par l'audit :
    // orchestrator/worktreeService.js ensureRoot()/createWorktree() appellent
    // fs.mkdirSync(..., {recursive:true}) SANS try/catch — une vraie panne
    // disque/permissions y leverait une exception BRUTE, jamais un {ok:false}.
    createWorktree: async () => {
      const err = new Error("EACCES: permission denied, mkdir 'C:\\Users\\x\\.agent-dashboard\\worktrees\\...'");
      err.code = "EACCES";
      throw err;
    },
  };
  const service = createTeamService(baseDeps({ runOnce, worktreeService }));
  const proposal = await service.analyze({ goal: "objectif" });
  const started = service.start({ proposalId: proposal.proposalId });
  await settle(8);

  const state = service.getState();
  const task = state.tasks[0];
  assert.notEqual(task.status, "ready", "la tache ne doit jamais rester 'ready' indefiniment");
  assert.equal(task.status, "failed");
  assert.match(task.result.agentNotes, /EACCES/, "l'exception d'origine (fs.mkdirSync) doit rester tracee");
  assert.equal(task.result.interrupted, false);
  assert.notEqual(task.worktreeStatus, "creating", "la metadonnee worktree ne doit jamais rester 'creating' indefiniment");
  assert.equal(task.worktreeStatus, "error");

  assert.equal(state.run.status, "failed", "seule tache du run en echec => le run doit converger, jamais rester 'executing'");

  const agent = state.agents.find((a) => a.id === started.agents[0].id);
  assert.equal(agent.currentTaskId, null, "l'agent ne doit jamais rester associe a la tache echouee");
  assert.equal(agent.status, "error");

  // Le scheduler reste utilisable ensuite (voir aussi le test G dedie) :
  // un nouveau run sur le meme service/provider doit pouvoir demarrer.
  // (makeQueuedRunOnce ne transmet pas `options`/cwd — un runOnce manuel est
  // necessaire ici, meme convention que le test SEC-P0.3 plus haut.)
  let call2 = 0;
  const runOnce2 = async (provider, prompt, tools, cont, options) => {
    call2++;
    if (call2 === 1) return { code: 0, output: SIMPLE_PROPOSAL };
    fs.writeFileSync(path.join(options.cwd, "out.txt"), "ok", "utf8");
    return { code: 0, output: "ok" };
  };
  const service2 = createTeamService(baseDeps({ runOnce: runOnce2 }));
  const proposal2 = await service2.analyze({ goal: "objectif suivant" });
  service2.start({ proposalId: proposal2.proposalId });
  await settle(10);
  assert.equal(service2.getState().run.status, "done");
});

test("SEC-P0.7 Blocker #4 C : Stop All pendant la preparation en vol ne doit jamais etre ecrase par l'exception qui suit", async () => {
  const gate = deferredRejectable();
  const runOnce = makeQueuedRunOnce([async () => ({ code: 0, output: SIMPLE_PROPOSAL })]);
  const worktreeService = {
    ...makeFakeWorktreeService(),
    createWorktree: async () => gate.promise, // reste EN VOL jusqu'a resolution/rejet explicite ci-dessous
  };
  const service = createTeamService(baseDeps({ runOnce, worktreeService }));
  const proposal = await service.analyze({ goal: "objectif" });
  service.start({ proposalId: proposal.proposalId });
  await settle(6); // laisse la preparation atteindre l'await sur createWorktree (en vol)

  let state = service.getState();
  assert.equal(state.tasks[0].status, "ready", "precondition : la preparation est bien encore en cours au moment du Stop All");

  await service.stopAll({ requestId: "cancel-1" }); // termine REELLEMENT la tache via interruptRun, avant que la preparation ne rejette

  state = service.getState();
  assert.equal(state.tasks[0].status, "failed");
  assert.equal(state.tasks[0].result.interrupted, true, "l'annulation intentionnelle doit etre tracee comme telle");
  const reasonAfterCancel = state.tasks[0].result.agentNotes;

  // La preparation en vol echoue MAINTENANT, APRES l'annulation deja
  // appliquee : ne doit JAMAIS ecraser la raison d'annulation par une fausse
  // "erreur de preparation" (forceFail doit etre un no-op ici).
  gate.reject(Object.assign(new Error("panne simulee, arrivee apres l'annulation"), { code: "EACCES" }));
  await settle(8);

  const finalState = service.getState();
  assert.equal(finalState.tasks[0].status, "failed");
  assert.equal(finalState.tasks[0].result.interrupted, true, "la raison d'annulation ne doit jamais etre ecrasee par l'exception tardive");
  assert.equal(finalState.tasks[0].result.agentNotes, reasonAfterCancel, "le message de resultat ne doit pas changer apres coup");
  assert.doesNotMatch(finalState.tasks[0].result.agentNotes || "", /panne simulee/, "l'exception tardive ne doit jamais devenir la raison rapportee");
  assert.equal(finalState.run.status, "stopped", "le run reste dans l'etat pose par Stop All, jamais reconverge vers 'failed' par la recuperation");
});

test("SEC-P0.7 Blocker #4 D : la recuperation est un no-op si une AUTRE voie (stopRun) a deja terminalise la tache", async () => {
  const gate = deferredRejectable();
  const runOnce = makeQueuedRunOnce([async () => ({ code: 0, output: SIMPLE_PROPOSAL })]);
  const worktreeService = {
    ...makeFakeWorktreeService(),
    createWorktree: async () => gate.promise,
  };
  const service = createTeamService(baseDeps({ runOnce, worktreeService }));
  const proposal = await service.analyze({ goal: "objectif" });
  service.start({ proposalId: proposal.proposalId });
  await settle(6);

  assert.equal(service.getState().tasks[0].status, "ready");

  // Entrypoint DIFFERENT de C (stopRun, arret d'UN SEUL run) —
  // prouve que le garde-fou d'idempotence n'est pas specifique a stopAll.
  const stopResult = await service.stopRun({ requestId: "cancel-2" });
  assert.equal(stopResult.stopped, true);

  const stateAfterStop = service.getState();
  assert.equal(stateAfterStop.tasks[0].status, "failed");
  const reasonAfterStop = stateAfterStop.tasks[0].result.agentNotes;
  const agentStatusAfterStop = stateAfterStop.agents[0].status;

  gate.reject(new Error("panne simulee, tardive"));
  await settle(8);

  const finalState = service.getState();
  assert.equal(finalState.tasks[0].status, "failed");
  assert.equal(finalState.tasks[0].result.agentNotes, reasonAfterStop, "aucun ecrasement : deja terminalisee par une autre voie avant le rejet");
  assert.equal(finalState.agents[0].status, agentStatusAfterStop, "aucune double mutation de l'etat agent");
});

test("SEC-P0.7 Blocker #4 E : l'echec de preparation d'une tache n'affecte jamais une tache soeur independante", async () => {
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
  const claudeCalls = [
    async () => ({ code: 0, output: proposal }), // analyze()
    async (provider, prompt, tools, cont, options) => {
      fs.writeFileSync(path.join(options.cwd, "frontend.txt"), "frontend ok", "utf8");
      return { code: 0, output: "ok" };
    },
  ];
  const codexCalls = [
    async () => {
      throw new Error("codex ne devrait jamais etre appele : la preparation de Backend echoue avant dispatch");
    },
  ];
  const runOnce = async (provider, ...rest) => {
    const queue = provider === "claude" ? claudeCalls : codexCalls;
    if (!queue.length) throw new Error(`runOnce(${provider}) appele plus de fois que prevu`);
    return queue.shift()(provider, ...rest);
  };
  let firstTaskId = null;
  const worktreeService = {
    ...makeFakeWorktreeService(),
    createWorktree: async ({ projectDir, taskId }) => {
      if (firstTaskId === null) firstTaskId = taskId; // fixe la premiere tache VUE, quel que soit l'ordre reel
      if (taskId === firstTaskId) throw new Error("panne simulee (preparation Backend)");
      return makeFakeWorktreeService().createWorktree({ projectDir });
    },
  };
  const service = createTeamService(baseDeps({ runOnce, worktreeService }));
  const analyzed = await service.analyze({ goal: "objectif" });
  service.start({ proposalId: analyzed.proposalId });
  await settle(15);

  const state = service.getState();
  const backend = state.tasks.find((t) => t.title === "Backend");
  const frontend = state.tasks.find((t) => t.title === "Frontend");
  assert.equal(backend.status, "failed");
  assert.match(backend.result.agentNotes, /panne simulee \(preparation Backend\)/);

  // La tache soeur, totalement independante, complete normalement : jamais
  // corrompue/annulee par l'echec de preparation de Backend.
  assert.equal(frontend.status, "completed", "la tache soeur independante ne doit jamais etre affectee par l'echec de preparation d'une autre tache");
  assert.equal(fs.readFileSync(path.join(frontend.worktreePath, "frontend.txt"), "utf8"), "frontend ok");

  const agentFrontend = state.agents.find((a) => a.id === frontend.assignedAgentId);
  assert.notEqual(agentFrontend.status, "error", "l'agent de la tache soeur reussie ne doit jamais heriter d'un statut d'erreur");
});

test("SEC-P0.7 Blocker #4 F : l'echec de preparation de la DERNIERE tache active fait converger le run selon la semantique existante", async () => {
  const proposal = JSON.stringify({
    complexity: "simple",
    agents: [{ id: "a1", role: "backend", provider: "codex" }],
    tasks: [
      { id: "t1", title: "Backend", assignedAgentId: "a1", dependencies: [], files: ["backend.txt"], taskType: "create" },
      { id: "t2", title: "Backend suite", assignedAgentId: "a1", dependencies: ["t1"], files: ["backend2.txt"], taskType: "modify" },
    ],
  });
  // makeQueuedRunOnce ne transmet pas `options`/cwd : runOnce manuel requis
  // ici (le handler ecrit reellement dans options.cwd), meme convention que
  // le test SEC-P0.3 plus haut dans ce fichier.
  let runOnceCall = 0;
  const runOnce = async (provider, prompt, tools, cont, options) => {
    runOnceCall++;
    if (runOnceCall === 1) return { code: 0, output: proposal }; // analyze()
    if (runOnceCall === 2) {
      fs.writeFileSync(path.join(options.cwd, "backend.txt"), "ok", "utf8");
      return { code: 0, output: "ok" }; // t1 : execution normale, reussie
    }
    throw new Error(`runOnce appele plus de fois que prevu (appel n°${runOnceCall}) : t2 ne devrait jamais etre execute`);
  };
  let calls = 0;
  const worktreeService = {
    ...makeFakeWorktreeService(),
    createWorktree: async ({ projectDir }) => {
      calls++;
      if (calls === 1) return makeFakeWorktreeService().createWorktree({ projectDir }); // t1 : succes
      throw new Error("panne simulee (preparation t2, derniere tache active)"); // t2 : echec brut
    },
  };
  const service = createTeamService(baseDeps({ runOnce, worktreeService }));
  const analyzed = await service.analyze({ goal: "objectif sequentiel" });
  service.start({ proposalId: analyzed.proposalId });
  await settle(20);

  const state = service.getState();
  const t1 = state.tasks.find((t) => t.title === "Backend");
  const t2 = state.tasks.find((t) => t.title === "Backend suite");
  assert.equal(t1.status, "completed", "precondition : t1 a bien complete normalement avant que t2 ne devienne la derniere tache active");
  assert.equal(t2.status, "failed");
  assert.match(t2.result.agentNotes, /preparation t2, derniere tache active/);

  // t2 etait la SEULE tache encore active (t1 deja terminee) : sa
  // convergence doit desormais faire converger le run tout entier, jamais le
  // laisser bloque "executing" en attendant une tache qui ne progressera
  // plus jamais.
  assert.equal(state.run.status, "failed");
});

test("SEC-P0.7 Blocker #4 G : le scheduler/service reste utilisable pour un run/tache ulterieur apres une exception de preparation", async () => {
  const worktreeServiceFail = {
    ...makeFakeWorktreeService(),
    createWorktree: async () => {
      throw new Error("panne simulee (premier run)");
    },
  };
  const firstRunOnce = makeQueuedRunOnce([async () => ({ code: 0, output: SIMPLE_PROPOSAL })]);
  const service = createTeamService(baseDeps({ runOnce: firstRunOnce, worktreeService: worktreeServiceFail }));
  const firstProposal = await service.analyze({ goal: "premier objectif" });
  service.start({ proposalId: firstProposal.proposalId });
  await settle(8);
  assert.equal(service.getState().run.status, "failed", "precondition : le premier run a bien converge en echec");

  // MEME service (meme dispatcher interne) : une tache ULTERIEURE, eligible
  // et sans defaut de preparation, doit encore pouvoir etre plannifiee et
  // reellement executee jusqu'au bout — jamais un dispatcher/scheduler
  // laisse dans un etat corrompu par l'exception precedente.
  // makeQueuedRunOnce ne transmet pas `options`/cwd : runOnce manuel requis
  // ici (le handler ecrit reellement dans options.cwd).
  let secondCall = 0;
  const secondRunOnce = async (provider, prompt, tools, cont, options) => {
    secondCall++;
    if (secondCall === 1) return { code: 0, output: SIMPLE_PROPOSAL };
    fs.writeFileSync(path.join(options.cwd, "out.txt"), "ok", "utf8");
    return { code: 0, output: "ok" };
  };
  // Nouveau projet (meme service) : un run precedent "failed" n'est plus actif,
  // un nouveau start() est donc recevable — voir ACTIVE_RUN_STATUSES.
  const secondProjectDir = tempProjectDir();
  const service2 = createTeamService(baseDeps({ projectDir: secondProjectDir, runOnce: secondRunOnce }));
  const secondProposal = await service2.analyze({ goal: "deuxieme objectif" });
  service2.start({ proposalId: secondProposal.proposalId });
  await settle(10);

  const secondState = service2.getState();
  assert.equal(secondState.run.status, "done", "un run/tache ulterieur doit pouvoir se dérouler normalement apres une exception de preparation ailleurs");
  assert.equal(secondState.tasks[0].status, "completed");
});

test("SEC-P0.7 Blocker #4 H : la recuperation elle-meme n'effectue jamais d'integration/cherry-pick/mutation du project root", async () => {
  let commitCalled = false;
  let cherryPickCalled = false;
  const runOnce = makeQueuedRunOnce([async () => ({ code: 0, output: SIMPLE_PROPOSAL })]);
  const worktreeService = {
    ...makeFakeWorktreeService(),
    createWorktree: async () => {
      throw new Error("panne simulee (H)");
    },
    // Presents mais ne doivent JAMAIS etre invoques par la recuperation :
    // une exception de PREPARATION ne doit jamais declencher une mutation
    // Git irreversible (voir SEC-P0.6B).
    commitWorktreeChanges: async () => {
      commitCalled = true;
      return { ok: true };
    },
    cherryPickIntoMain: async () => {
      cherryPickCalled = true;
      return { ok: true };
    },
  };
  const projectDir = tempProjectDir();
  const before = fs.readdirSync(projectDir).sort();
  const service = createTeamService(baseDeps({ projectDir, runOnce, worktreeService }));
  const proposal = await service.analyze({ goal: "objectif" });
  service.start({ proposalId: proposal.proposalId });
  await settle(10);

  assert.equal(service.getState().tasks[0].status, "failed");
  assert.equal(commitCalled, false, "aucun commit worktree ne doit jamais etre declenche par la recuperation d'une exception de preparation");
  assert.equal(cherryPickCalled, false, "aucun cherry-pick ne doit jamais etre declenche par la recuperation d'une exception de preparation");

  // Aucune mutation du "project root" (ici projectDir, utilise comme worktree
  // FICTIF par makeFakeWorktreeService) au-dela de ce que la preparation
  // elle-meme aurait deja fait avant d'echouer — la recuperation ne cree/ne
  // supprime jamais de fichier de son propre chef.
  const after = fs.readdirSync(projectDir).sort();
  assert.deepEqual(after, before, "la recuperation ne doit jamais muter le contenu du repertoire projet");
});

// --- SEC-P1B : arret cible et verifie d'un run Equipe ------------------------
// Ces tests traversent le VRAI controleur executionOwnership (processTree
// simule) avec un runOnce de meme forme que server.js:runOnce (synchrone
// jusqu'a startExecution) : TeamService -> runOnce -> record d'ownership ->
// stopRun -> stopExecution(provider, { expectedExecutionId }). Aucun
// processus reel n'est lance ni arrete.

const { createExecutionOwnershipController } = require("../orchestrator/executionOwnership");
const { createTeamExecutionContext } = require("../orchestrator/executionContext");

function makeOwnershipHarness({ stopTracked, getOwnershipState, spawnGate } = {}) {
  const busy = { claude: false, codex: false };
  const spawned = [];
  const stopCalls = [];
  let seq = 0;
  const processTree = {
    spawnTracked: async (command, args, opts) => {
      const ownershipId = `ownership-${++seq}`;
      spawned.push({ ownershipId, opts });
      if (spawnGate) await spawnGate(ownershipId);
      return { ownershipId, rootPid: 4000 + seq, spawnState: "owned_running" };
    },
    getOwnershipState: (ownershipId) => (getOwnershipState ? getOwnershipState(ownershipId) : { state: "owned_running" }),
    reconcileSpawn: async () => ({ state: "owned_running" }),
    stopTracked: async (ownershipId) => {
      stopCalls.push(ownershipId);
      return stopTracked ? stopTracked(ownershipId) : { ok: true, ownershipId, pidsBefore: [1], pidsAfter: [] };
    },
  };
  const controller = createExecutionOwnershipController({ processTree, busy, retryDelaysMs: [1, 1, 1] });
  const startForTeam = (provider, options = {}) =>
    controller
      .startExecution(provider, "C:\\fake-agent.exe", [], { executionContext: options.executionContext })
      .then((r) => ({ code: r.code, output: r.output || "", stoppedByUser: r.stoppedByUser, executionId: r.executionId }));
  // Planner (aucun contexte Team) servi directement, taches Team via le
  // controleur d'ownership reel.
  const makeRunOnce = (plan = SIMPLE_PROPOSAL) => {
    const calls = [];
    const fn = async (provider, prompt, tools, continueSession, options = {}) => {
      calls.push({ provider, options });
      if (!options.executionContext) return { code: 0, output: plan };
      return startForTeam(provider, options);
    };
    fn.calls = calls;
    return fn;
  };
  const deps = {
    busy,
    activeExecutions: controller.activeExecutions,
    getExecution: controller.getExecution,
    stopExecution: controller.stopExecution,
  };
  return { busy, controller, spawned, stopCalls, makeRunOnce, deps };
}

function eventsOfType(runId, type) {
  return decisions.getEvents(runId).filter((e) => e.type === type);
}

test("SEC-P1B A : stopRun arrete reellement l'execution Team active par son identite et attend la confirmation", async () => {
  const h = makeOwnershipHarness();
  const runOnce = h.makeRunOnce();
  const service = createTeamService(baseDeps({ runOnce, ...h.deps }));
  const proposal = await service.analyze({ goal: "ecris un fichier" });
  service.start({ proposalId: proposal.proposalId });
  await settle(8);

  const record = h.controller.getExecution("codex");
  assert.ok(record, "precondition : execution Team enregistree");
  assert.equal(record.state, "running");
  const runId = service.getState().run.id;
  assert.equal(record.executionContext.runId, runId);

  const result = await service.stopRun({ requestId: "p1b-a" });
  assert.equal(result.stopped, true);
  assert.equal(result.runId, runId);
  assert.equal(result.verified, true);
  assert.deepEqual(result.executions.confirmed.map((e) => e.executionId), [record.executionId]);
  assert.equal(result.executions.confirmed[0].taskId, service.getState().tasks[0].id);
  for (const k of ["pending", "unconfirmed", "ownershipLost", "executionMismatch", "stopErrors"]) {
    assert.deepEqual(result.executions[k], [], `${k} doit etre vide`);
  }
  assert.deepEqual(h.stopCalls, [record.ownershipId], "exactement une terminaison, sur l'ownership de CE run");
  assert.equal(h.controller.getExecution("codex"), null, "slot provider libere seulement apres confirmation");
  assert.equal(h.busy.codex, false);

  await settle(8);
  const snap = service.getState();
  assert.equal(snap.run.status, "stopped");
  assert.equal(snap.tasks[0].status, "failed");
  assert.equal(snap.tasks[0].result.interrupted, true);
  assert.equal(eventsOfType(runId, "task_completed").length, 0);
  assert.equal(eventsOfType(runId, "run_stop_verified").length, 1);
  assert.equal(runOnce.calls.length, 2, "aucune nouvelle tentative apres l'arret");
});

test("SEC-P1B B : stopRun ne touche jamais une execution hors Team (chat) sur un autre provider ni le drapeau stopRequested partage", async () => {
  const h = makeOwnershipHarness();
  const stopRequested = { claude: false, codex: false };
  const service = createTeamService(baseDeps({ runOnce: h.makeRunOnce(), stopRequested, ...h.deps }));
  const proposal = await service.analyze({ goal: "ecris un fichier" });
  service.start({ proposalId: proposal.proposalId });
  await settle(8);

  // Chat Claude concurrent : execution trackee SANS contexte Team.
  const chat = h.controller.startExecution("claude", "C:\\fake-claude.exe", [], {});
  await settle(3);
  const chatRecord = h.controller.getExecution("claude");
  const teamRecord = h.controller.getExecution("codex");
  assert.ok(chatRecord && teamRecord);

  const result = await service.stopRun({ requestId: "p1b-b" });
  assert.deepEqual(result.executions.confirmed.map((e) => e.provider), ["codex"]);
  assert.equal(h.controller.getExecution("claude"), chatRecord, "le chat reste enregistre");
  assert.equal(chatRecord.state, "running");
  assert.equal(chatRecord.stopRequested, false);
  assert.equal(h.busy.claude, true);
  assert.deepEqual(h.stopCalls, [teamRecord.ownershipId]);
  assert.deepEqual(stopRequested, { claude: false, codex: false }, "le drapeau legacy par provider n'est jamais pose par stopRun");

  await h.controller.stopExecution("claude");
  await chat;
});

test("SEC-P1B C : seuls les jobs en file de CE run sont retires ; une execution d'un AUTRE run sur le meme provider n'est jamais arretee", async () => {
  const h = makeOwnershipHarness();
  const projectDir = tempProjectDir();
  const runOnce = h.makeRunOnce();
  const service = createTeamService(baseDeps({ projectDir, runOnce, ...h.deps }));

  // Execution Team d'un AUTRE run (meme projet) qui occupe deja codex.
  const foreignContext = createTeamExecutionContext({
    projectId: projectIdFor(projectDir),
    runId: "run-etranger",
    taskId: "task-etrangere",
    agentId: "agent-etranger",
  });
  const foreign = h.controller.startExecution("codex", "C:\\fake-codex.exe", [], { executionContext: foreignContext });
  await settle(3);
  const foreignRecord = h.controller.getExecution("codex");

  const proposal = await service.analyze({ goal: "ecris un fichier" });
  service.start({ proposalId: proposal.proposalId });
  await settle(8);
  // Job sans contexte (hors Team) mis en file sur le meme provider.
  let unrelatedRan = false;
  const unrelated = service._dispatcher.schedule("codex", "job-hors-team", async () => {
    unrelatedRan = true;
    return "ok";
  });
  assert.equal(service._dispatcher.stats().queued.codex, 2, "precondition : job Team + job hors Team en attente");

  const result = await service.stopRun({ requestId: "p1b-c" });
  assert.equal(result.clearedFromQueue, 1, "seul le job de CE run est retire");
  assert.deepEqual(result.untargeted.map((e) => [e.runId, e.executionId]), [["run-etranger", foreignRecord.executionId]], "rapportee, jamais ciblee");
  assert.equal(service._dispatcher.stats().queued.codex, 1, "le job hors Team reste en file");
  for (const k of ["confirmed", "pending", "unconfirmed", "ownershipLost", "executionMismatch", "stopErrors"]) {
    assert.deepEqual(result.executions[k], [], `${k} doit etre vide`);
  }
  assert.equal(h.controller.getExecution("codex"), foreignRecord);
  assert.equal(foreignRecord.stopRequested, false);
  assert.deepEqual(h.stopCalls, [], "aucune terminaison envoyee");
  assert.equal(runOnce.calls.length, 1, "la tache Team n'a jamais ete lancee");

  await h.controller.stopExecution("codex");
  await foreign;
  assert.equal(await unrelated, "ok");
  assert.equal(unrelatedRan, true);
  await settle(4);
  assert.equal(runOnce.calls.length, 1, "toujours aucun lancement Team apres liberation du provider");
});

test("SEC-P1B D : arret pendant le demarrage -> pending, puis arret differe applique des que l'ownership est connue", async () => {
  const gate = deferred();
  const h = makeOwnershipHarness({ spawnGate: () => gate.promise });
  const service = createTeamService(baseDeps({ runOnce: h.makeRunOnce(), ...h.deps }));
  const proposal = await service.analyze({ goal: "ecris un fichier" });
  service.start({ proposalId: proposal.proposalId });
  await settle(8);

  const record = h.controller.getExecution("codex");
  assert.equal(record.state, "starting");
  const result = await service.stopRun({ requestId: "p1b-d" });
  assert.equal(result.verified, false, "pending n'est jamais un arret confirme");
  assert.deepEqual(result.executions.pending.map((e) => e.executionId), [record.executionId]);
  assert.deepEqual(result.executions.confirmed, []);
  assert.equal(record.stopRequested, true);
  assert.deepEqual(h.stopCalls, []);

  gate.resolve();
  await settle(10);
  assert.deepEqual(h.stopCalls, [record.ownershipId], "arret differe applique sur l'ownership finalement connue");
  assert.equal(h.controller.getExecution("codex"), null);
  assert.equal(h.busy.codex, false);
  const snap = service.getState();
  assert.equal(snap.tasks[0].status, "failed");
  assert.equal(snap.tasks[0].result.interrupted, true);
  assert.equal(eventsOfType(snap.run.id, "task_completed").length, 0);
});

test("SEC-P1B E : terminaison non confirmee -> unconfirmed, jamais un succes, provider toujours verrouille", async () => {
  let stopOk = false;
  const h = makeOwnershipHarness({
    stopTracked: (ownershipId) => (stopOk ? { ok: true, ownershipId } : { ok: false, reasonCode: "PROCESS_TREE_STOP_TIMEOUT", ownershipId }),
  });
  const service = createTeamService(baseDeps({ runOnce: h.makeRunOnce(), ...h.deps }));
  const proposal = await service.analyze({ goal: "ecris un fichier" });
  service.start({ proposalId: proposal.proposalId });
  await settle(8);
  const record = h.controller.getExecution("codex");

  const result = await service.stopRun({ requestId: "p1b-e" });
  assert.equal(result.verified, false);
  assert.deepEqual(result.executions.confirmed, []);
  assert.equal(result.executions.unconfirmed.length, 1);
  assert.equal(result.executions.unconfirmed[0].executionId, record.executionId);
  assert.equal(result.executions.unconfirmed[0].reasonCode, "timeout_exhausted");
  assert.equal(h.stopCalls.length, 4, "politique de retry bornee existante inchangee (1 + 3)");
  assert.equal(record.state, "stop_unconfirmed");
  assert.equal(h.busy.codex, true, "jamais de liberation sans preuve");

  stopOk = true;
  assert.equal((await h.controller.stopExecution("codex")).outcome, "stopped");
  await settle(6);
});

test("SEC-P1B F : ownership_lost est rapporte tel quel, sans aucune tentative de terminaison", async () => {
  let lost = false;
  const h = makeOwnershipHarness({ getOwnershipState: () => ({ state: lost ? "ownership_lost" : "owned_running" }) });
  const service = createTeamService(baseDeps({ runOnce: h.makeRunOnce(), ...h.deps }));
  const proposal = await service.analyze({ goal: "ecris un fichier" });
  service.start({ proposalId: proposal.proposalId });
  await settle(8);
  const record = h.controller.getExecution("codex");

  lost = true;
  const result = await service.stopRun({ requestId: "p1b-f" });
  assert.equal(result.verified, false);
  assert.deepEqual(result.executions.ownershipLost.map((e) => e.executionId), [record.executionId]);
  assert.deepEqual(result.executions.confirmed, []);
  assert.deepEqual(h.stopCalls, []);
  assert.equal(h.busy.codex, true, "ownership_lost garde le provider verrouille");
});

test("SEC-P1B G : execution_mismatch est rapporte distinctement et l'appel transmet toujours expectedExecutionId", async () => {
  const blocker = deferred();
  const runOnce = makeQueuedRunOnce([async () => ({ code: 0, output: SIMPLE_PROPOSAL }), async () => blocker.promise]);
  let fakeRecord = null;
  const stopCalls = [];
  const service = createTeamService(
    baseDeps({
      runOnce,
      getExecution: (provider) => (provider === "codex" ? fakeRecord : null),
      stopExecution: async (provider, options) => {
        stopCalls.push({ provider, options });
        return { outcome: "execution_mismatch", expectedExecutionId: options.expectedExecutionId, executionId: "exec-remplacante" };
      },
    })
  );
  const proposal = await service.analyze({ goal: "ecris un fichier" });
  service.start({ proposalId: proposal.proposalId });
  await settle(8);
  const snap = service.getState();
  fakeRecord = {
    executionId: "exec-du-run",
    state: "running",
    executionContext: createTeamExecutionContext({
      projectId: snap.run.projectId,
      runId: snap.run.id,
      taskId: snap.tasks[0].id,
      agentId: snap.agents[0].id,
    }),
  };

  const result = await service.stopRun({ requestId: "p1b-g" });
  assert.deepEqual(stopCalls, [{ provider: "codex", options: { expectedExecutionId: "exec-du-run" } }]);
  assert.equal(result.executions.executionMismatch.length, 1);
  assert.equal(result.executions.executionMismatch[0].executionId, "exec-du-run");
  assert.equal(result.executions.executionMismatch[0].currentExecutionId, "exec-remplacante");
  assert.deepEqual(result.executions.confirmed, []);

  blocker.resolve({ code: 0, output: "fin" });
  await settle(6);
});

test("SEC-P1B H : une tache en preparation (worktree) au moment de l'arret n'est jamais mise en file ni lancee", async () => {
  const gate = deferred();
  const fake = makeFakeWorktreeService();
  const runOnce = makeQueuedRunOnce([async () => ({ code: 0, output: SIMPLE_PROPOSAL })]);
  const worktreeService = { ...fake, createWorktree: async (args) => { await gate.promise; return fake.createWorktree(args); } };
  const service = createTeamService(baseDeps({ runOnce, worktreeService }));
  const proposal = await service.analyze({ goal: "ecris un fichier" });
  service.start({ proposalId: proposal.proposalId });
  await settle(6);
  assert.equal(service.getState().tasks[0].status, "ready");

  const result = await service.stopRun({ requestId: "p1b-h" });
  assert.equal(result.stopped, true);
  gate.resolve();
  await settle(10);

  assert.equal(runOnce.calls.length, 1, "aucun lancement apres la barriere");
  const stats = service._dispatcher.stats();
  assert.equal(stats.queued.codex + stats.queued.claude, 0);
  assert.equal(stats.running.length, 0);
  assert.equal(service.getState().tasks[0].status, "failed");
});

test("SEC-P1B I : un resultat de succes tardif n'est jamais applique, ni retente, ni integre", async () => {
  const blocker = deferred();
  const debugLines = [];
  const runOnce = makeQueuedRunOnce([async () => ({ code: 0, output: SIMPLE_PROPOSAL }), async () => blocker.promise]);
  const service = createTeamService(baseDeps({ runOnce, logDebug: (level, msg) => debugLines.push(msg) }));
  const proposal = await service.analyze({ goal: "ecris un fichier" });
  service.start({ proposalId: proposal.proposalId });
  await settle(8);
  const runId = service.getState().run.id;
  assert.equal(service.getState().tasks[0].status, "working");

  await service.stopRun({ requestId: "p1b-i" });
  // Sortie naturelle concurrente : code 0 SANS stoppedByUser et sans fichier
  // ecrit — sans la barriere, executeTask relancerait une 2e tentative.
  blocker.resolve({ code: 0, output: "trop tard" });
  await settle(10);

  assert.equal(runOnce.calls.length, 2, "aucune tentative supplementaire (makeQueuedRunOnce leverait sinon)");
  const snap = service.getState();
  assert.equal(snap.tasks[0].status, "failed");
  assert.equal(snap.tasks[0].result.interrupted, true);
  assert.equal(snap.tasks[0].integrationStatus, "none", "jamais marquee awaiting_integration ni integree");
  assert.equal(eventsOfType(runId, "integration_started").length, 0);
  assert.equal(eventsOfType(runId, "task_completed").length, 0);
  assert.equal(eventsOfType(runId, "task_late_result_discarded").length, 1);
  assert.equal(debugLines.some((l) => /exception inattendue/.test(l)), false, "aucune exception de transition masquee");
});

test("SEC-P1B J : un echec provider tardif ne declenche jamais de failover", async () => {
  const blocker = deferred();
  let authProbes = 0;
  const runOnce = makeQueuedRunOnce([async () => ({ code: 0, output: SIMPLE_PROPOSAL }), async () => blocker.promise]);
  const service = createTeamService(
    baseDeps({
      runOnce,
      checkClaudeAuth: async () => { authProbes++; return { connected: true }; },
      checkCodexAuth: async () => { authProbes++; return { connected: true }; },
    })
  );
  const proposal = await service.analyze({ goal: "ecris un fichier" });
  service.start({ proposalId: proposal.proposalId });
  await settle(8);
  const runId = service.getState().run.id;
  const probesBeforeStop = authProbes;

  await service.stopRun({ requestId: "p1b-j" });
  blocker.resolve({ code: -1, output: "", error: "spawn impossible" });
  await settle(10);

  const snap = service.getState();
  assert.equal(eventsOfType(runId, "provider_failover").length, 0);
  assert.equal(authProbes, probesBeforeStop, "aucune sonde de failover apres l'arret");
  assert.equal(snap.tasks[0].provider, "codex");
  assert.equal(snap.agents[0].provider, "codex");
  assert.equal(snap.tasks[0].status, "failed");
  assert.equal(snap.tasks[0].result.interrupted, true);
});

test("SEC-P1B K : une integration Git deja entree dans sa section critique va jusqu'au bout malgre l'arret", async () => {
  const projectDir = tempProjectDir();
  const worktreeDir = tempProjectDir();
  const commitGate = deferred();
  const commitEntered = deferred();
  const cherryPicks = [];
  const fake = makeFakeWorktreeService();
  const worktreeService = {
    ...fake,
    createWorktree: async () => ({
      ok: true,
      worktreePath: worktreeDir,
      branchName: "agent-dashboard/p1b/k",
      baseCommit: "0".repeat(40),
    }),
    commitWorktreeChanges: async () => {
      commitEntered.resolve();
      await commitGate.promise;
      return { ok: true, commitSha: "c".repeat(40) };
    },
    inspectMainIntegrationState: async () => ({ ok: true, head: "a".repeat(40) }),
    cherryPickIntoMain: async (args) => {
      cherryPicks.push(args.commitSha);
      return { ok: true, newHead: "b".repeat(40) };
    },
  };
  const runOnce = async (provider, prompt, tools, continueSession, options = {}) => {
    if (!options.executionContext) return { code: 0, output: SIMPLE_PROPOSAL };
    fs.writeFileSync(path.join(options.cwd, "out.txt"), "ok", "utf8");
    return { code: 0, output: "ok" };
  };
  const service = createTeamService(baseDeps({ projectDir, runOnce, worktreeService }));
  const proposal = await service.analyze({ goal: "ecris un fichier" });
  service.start({ proposalId: proposal.proposalId });
  // Synchronisation sur l'entree REELLE dans commitWorktreeChanges, jamais
  // sur un nombre de ticks.
  await commitEntered.promise;
  assert.equal(service.getState().tasks[0].integrationStatus, "integrating", "precondition : section critique d'integration entamee");
  assert.deepEqual(cherryPicks, [], "precondition : cherry-pick pas encore engage");

  const result = await service.stopRun({ requestId: "p1b-k" });
  assert.equal(result.stopped, true);
  assert.equal(result.tasksInterrupted, 0, "une tache deja completed n'est jamais reecrite");

  commitGate.resolve();
  await settle(12);
  const snap = service.getState();
  assert.deepEqual(cherryPicks, ["c".repeat(40)], "le cherry-pick deja engage est mene a son terme, une seule fois");
  assert.equal(snap.tasks[0].status, "completed");
  assert.equal(snap.tasks[0].integrationStatus, "integrated");
  assert.equal(snap.run.status, "stopped");
});

test("SEC-P1B L : Stop All global reste inchange et arrete toujours toutes les executions trackees, Team ou non", async () => {
  const h = makeOwnershipHarness();
  const stopRequested = { claude: false, codex: false };
  const service = createTeamService(baseDeps({ runOnce: h.makeRunOnce(), stopRequested, ...h.deps }));
  const proposal = await service.analyze({ goal: "ecris un fichier" });
  service.start({ proposalId: proposal.proposalId });
  await settle(8);
  const chat = h.controller.startExecution("claude", "C:\\fake-claude.exe", [], {});
  await settle(3);

  const result = await service.stopAll({ requestId: "p1b-l" });
  assert.deepEqual([...result.terminated].sort(), ["claude", "codex"]);
  assert.deepEqual(stopRequested, { claude: true, codex: true }, "comportement global historique conserve");
  assert.equal(h.stopCalls.length, 2);
  assert.equal(service.getState().run.status, "stopped");
  await chat;
  await settle(6);
});

// --- SEC-P1B : renforcement (erreurs, concurrence, re-appels, limites) ------

// Run actif avec UNE tache Team bloquee dans un runOnce simule, et un record
// d'execution factice rattache a CE run sur codex (lu via getExecution).
async function startRunWithFakeExecution(makeDeps = () => ({})) {
  const blocker = deferred();
  const runOnce = makeQueuedRunOnce([async () => ({ code: 0, output: SIMPLE_PROPOSAL }), async () => blocker.promise]);
  const holder = { record: null };
  const service = createTeamService(
    baseDeps({ runOnce, getExecution: (provider) => (provider === "codex" ? holder.record : null), ...makeDeps(holder) })
  );
  const proposal = await service.analyze({ goal: "ecris un fichier" });
  service.start({ proposalId: proposal.proposalId });
  await settle(8);
  const snap = service.getState();
  holder.record = {
    executionId: "exec-du-run",
    state: "running",
    executionContext: createTeamExecutionContext({
      projectId: snap.run.projectId,
      runId: snap.run.id,
      taskId: snap.tasks[0].id,
      agentId: snap.agents[0].id,
    }),
  };
  return { service, blocker, holder, runId: snap.run.id };
}

async function finishBlockedTask(ctx) {
  ctx.blocker.resolve({ code: 0, output: "fin" });
  await settle(6);
}

for (const [label, stopExecution] of [
  ["exception synchrone", () => { throw new Error("autorite indisponible"); }],
  ["promesse rejetee", async () => { throw new Error("autorite indisponible"); }],
]) {
  test(`SEC-P1B M : stopExecution leve (${label}) -> stopErrors renseigne, verified=false, jamais confirme`, async () => {
    const ctx = await startRunWithFakeExecution(() => ({ stopExecution }));
    const result = await ctx.service.stopRun({ requestId: "p1b-m" });
    assert.equal(result.stopped, true);
    assert.equal(result.verified, false);
    assert.deepEqual(result.executions.confirmed, []);
    assert.equal(result.executions.stopErrors.length, 1);
    assert.equal(result.executions.stopErrors[0].executionId, "exec-du-run");
    assert.match(result.executions.stopErrors[0].error, /autorite indisponible/);
    const event = eventsOfType(ctx.runId, "run_stop_verified")[0];
    assert.equal(event.payload.verified, false);
    await finishBlockedTask(ctx);
  });
}

test("SEC-P1B N : sans autorite de terminaison injectee, l'execution du run est 'unconfirmed', jamais confirmee", async () => {
  const ctx = await startRunWithFakeExecution();
  const result = await ctx.service.stopRun({ requestId: "p1b-n" });
  assert.equal(result.verified, false);
  assert.deepEqual(result.executions.confirmed, []);
  assert.deepEqual(result.executions.unconfirmed, [
    { provider: "codex", executionId: "exec-du-run", taskId: ctx.holder.record.executionContext.taskId, agentId: ctx.holder.record.executionContext.agentId, reasonCode: "NO_VERIFIED_STOP_AUTHORITY" },
  ]);
  await finishBlockedTask(ctx);
});

test("SEC-P1B O1 : erreur interne AVANT la selection du run -> resultat explicite, aucune rejection, rien d'applique", async () => {
  let failProjectDir = false;
  const projectDir = tempProjectDir();
  const blocker = deferred();
  const runOnce = makeQueuedRunOnce([async () => ({ code: 0, output: SIMPLE_PROPOSAL }), async () => blocker.promise]);
  const service = createTeamService(
    baseDeps({
      projectDir,
      runOnce,
      getProjectDir: () => {
        if (failProjectDir) throw new Error("lecture projet impossible");
        return projectDir;
      },
    })
  );
  const proposal = await service.analyze({ goal: "ecris un fichier" });
  service.start({ proposalId: proposal.proposalId });
  await settle(8);

  failProjectDir = true;
  const promise = service.stopRun({ requestId: "p1b-o1" });
  await assert.doesNotReject(promise);
  const result = await promise;
  assert.equal(result.stopped, false);
  assert.equal(result.verified, undefined, "jamais de champ verified sur un echec");
  assert.equal(result.error.code, "STOP_RUN_FAILED");
  assert.match(result.error.message, /lecture projet impossible/);
  failProjectDir = false;
  assert.equal(service.getState().run.status, "executing", "rien n'a ete applique");
  blocker.resolve({ code: 0, output: "fin" });
  await settle(6);
});

test("SEC-P1B O2 : une erreur de lecture sur claude est rapportee dans stopErrors et n'empeche jamais l'arret de l'execution codex du run", async () => {
  const stopCalls = [];
  const ctx = await startRunWithFakeExecution((holder) => ({
    getExecution: (provider) => {
      if (provider === "claude") throw new Error("lecture ownership impossible");
      return holder.record;
    },
    stopExecution: async (provider, options) => {
      stopCalls.push({ provider, options });
      return { outcome: "stopped", executionId: options.expectedExecutionId };
    },
  }));
  const promise = ctx.service.stopRun({ requestId: "p1b-o2" });
  await assert.doesNotReject(promise);
  const result = await promise;
  assert.equal(result.stopped, true);
  assert.equal(result.runId, ctx.runId);
  assert.deepEqual(stopCalls, [{ provider: "codex", options: { expectedExecutionId: "exec-du-run" } }]);
  assert.deepEqual(result.executions.confirmed.map((e) => e.provider), ["codex"]);
  assert.equal(result.executions.stopErrors.length, 1);
  assert.equal(result.executions.stopErrors[0].provider, "claude");
  assert.equal(result.executions.stopErrors[0].phase, "read");
  assert.match(result.executions.stopErrors[0].error, /lecture ownership impossible/);
  assert.equal(result.verified, false, "une lecture impossible interdit toute verification complete");
  assert.equal(ctx.service.getState().run.status, "stopped");
  await finishBlockedTask(ctx);
});

test("SEC-P1B O3 : erreur de lecture sur codex -> claude toujours examine ; jamais verified", async () => {
  const stopCalls = [];
  const ctx = await startRunWithFakeExecution(() => ({
    getExecution: (provider) => {
      if (provider === "codex") throw new Error("lecture codex impossible");
      return null;
    },
    stopExecution: async (provider) => {
      stopCalls.push(provider);
      return { outcome: "stopped" };
    },
  }));
  const result = await ctx.service.stopRun({ requestId: "p1b-o3" });
  assert.equal(result.stopped, true);
  assert.deepEqual(stopCalls, [], "aucune execution du run lisible : aucune terminaison inventee");
  assert.deepEqual(result.executions.stopErrors.map((e) => [e.provider, e.phase]), [["codex", "read"]]);
  assert.equal(result.verified, false);
  await finishBlockedTask(ctx);
});

test("SEC-P1B O4 : sans run actif, une erreur de lecture interdit de repondre alreadyStopped", async () => {
  let failRead = false;
  const runOnce = async (provider, prompt, tools, continueSession, options = {}) => {
    if (!options.executionContext) return { code: 0, output: SIMPLE_PROPOSAL };
    fs.writeFileSync(path.join(options.cwd, "out.txt"), "ok", "utf8");
    return { code: 0, output: "ok" };
  };
  const service = createTeamService(
    baseDeps({
      runOnce,
      getExecution: () => {
        if (failRead) throw new Error("lecture impossible");
        return null;
      },
    })
  );
  const proposal = await service.analyze({ goal: "ecris un fichier" });
  service.start({ proposalId: proposal.proposalId });
  await settle(10);
  assert.notEqual(service.getState().run.status, "executing", "precondition : plus aucun run actif");

  failRead = true;
  const result = await service.stopRun({ requestId: "p1b-o4" });
  assert.equal(result.stopped, false);
  assert.notEqual(result.alreadyStopped, true);
  assert.equal(result.verified, false);
  assert.equal(result.error.code, "EXECUTION_READ_FAILED");
  assert.equal(result.readErrors.length, 2);
});

test("SEC-P1B P : deux stopRun concurrents -> une seule terminaison ; le second voit alreadyStopped pendant que le premier attend la preuve", async () => {
  const stopGate = deferred();
  const h = makeOwnershipHarness({ stopTracked: async (ownershipId) => { await stopGate.promise; return { ok: true, ownershipId }; } });
  const service = createTeamService(baseDeps({ runOnce: h.makeRunOnce(), ...h.deps }));
  const proposal = await service.analyze({ goal: "ecris un fichier" });
  service.start({ proposalId: proposal.proposalId });
  await settle(8);
  const record = h.controller.getExecution("codex");

  const first = service.stopRun({ requestId: "p1b-p-1" });
  const second = service.stopRun({ requestId: "p1b-p-2" });
  const secondResult = await second;
  assert.equal(secondResult.stopped, false);
  assert.equal(secondResult.alreadyStopped, true, "comportement actuel : le second appel ne rapporte pas la verification en cours");
  assert.equal(h.busy.codex, true, "le premier attend encore la preuve");

  stopGate.resolve();
  const firstResult = await first;
  assert.equal(firstResult.verified, true);
  assert.deepEqual(firstResult.executions.confirmed.map((e) => e.executionId), [record.executionId]);
  assert.deepEqual(h.stopCalls, [record.ownershipId], "une seule terminaison");
  assert.equal(eventsOfType(firstResult.runId, "run_stop_verified").length, 1);
  assert.equal(eventsOfType(firstResult.runId, "run_interrupted").length, 1);
});

test("SEC-P1B Q : stopRun concurrent avec Stop All -> convergence sur la meme tentative, resultats coherents", async () => {
  const stopGate = deferred();
  const h = makeOwnershipHarness({ stopTracked: async (ownershipId) => { await stopGate.promise; return { ok: true, ownershipId }; } });
  const service = createTeamService(baseDeps({ runOnce: h.makeRunOnce(), ...h.deps }));
  const proposal = await service.analyze({ goal: "ecris un fichier" });
  service.start({ proposalId: proposal.proposalId });
  await settle(8);
  const record = h.controller.getExecution("codex");

  const runStop = service.stopRun({ requestId: "p1b-q-run" });
  const globalStop = service.stopAll({ requestId: "p1b-q-all" });
  stopGate.resolve();
  const [runResult, allResult] = await Promise.all([runStop, globalStop]);

  assert.deepEqual(h.stopCalls, [record.ownershipId], "une seule terminaison pour la meme ownership");
  assert.equal(runResult.verified, true);
  assert.deepEqual(runResult.executions.confirmed.map((e) => e.provider), ["codex"]);
  assert.deepEqual(allResult.terminated, ["codex"]);
  assert.equal(allResult.runsInterrupted, 0, "le run etait deja arrete par stopRun");
  assert.equal(h.busy.codex, false);
});

test("SEC-P1B R1 : pending puis nouvel appel -> alreadyStopped, et l'arret differe est quand meme applique", async () => {
  const spawnGate = deferred();
  const h = makeOwnershipHarness({ spawnGate: () => spawnGate.promise });
  const service = createTeamService(baseDeps({ runOnce: h.makeRunOnce(), ...h.deps }));
  const proposal = await service.analyze({ goal: "ecris un fichier" });
  service.start({ proposalId: proposal.proposalId });
  await settle(8);
  const record = h.controller.getExecution("codex");

  const first = await service.stopRun({ requestId: "p1b-r1-1" });
  assert.equal(first.executions.pending.length, 1);
  const again = await service.stopRun({ requestId: "p1b-r1-2" });
  assert.equal(again.alreadyStopped, true);
  assert.deepEqual(h.stopCalls, []);

  spawnGate.resolve();
  await settle(10);
  assert.deepEqual(h.stopCalls, [record.ownershipId]);
  assert.equal(h.busy.codex, false);
});

test("SEC-P1B R2 : unconfirmed puis nouvel appel stopRun -> aucune nouvelle tentative ; seul Stop All retente la MEME ownership", async () => {
  let stopOk = false;
  const h = makeOwnershipHarness({
    stopTracked: (ownershipId) => (stopOk ? { ok: true, ownershipId } : { ok: false, reasonCode: "PROCESS_TREE_STOP_TIMEOUT", ownershipId }),
  });
  const service = createTeamService(baseDeps({ runOnce: h.makeRunOnce(), ...h.deps }));
  const proposal = await service.analyze({ goal: "ecris un fichier" });
  service.start({ proposalId: proposal.proposalId });
  await settle(8);
  const record = h.controller.getExecution("codex");

  const first = await service.stopRun({ requestId: "p1b-r2-1" });
  assert.equal(first.executions.unconfirmed.length, 1);
  const attemptsAfterFirst = h.stopCalls.length;

  const again = await service.stopRun({ requestId: "p1b-r2-2" });
  assert.equal(again.alreadyStopped, true, "comportement actuel : stopRun ne retente pas un arret non confirme");
  assert.equal(h.stopCalls.length, attemptsAfterFirst);
  assert.equal(h.busy.codex, true);

  stopOk = true;
  const all = await service.stopAll({ requestId: "p1b-r2-all" });
  assert.deepEqual(all.terminated, ["codex"]);
  assert.ok(h.stopCalls.slice(attemptsAfterFirst).every((id) => id === record.ownershipId), "jamais une autre ownership");
  assert.equal(h.busy.codex, false);
});

// Run escalade en needs_human_review (echec d'integration de la tache codex)
// pendant que la tache claude du MEME run tourne encore sur le controleur
// d'ownership reel.
async function startEscalatedRunWithActiveExecution(harnessOptions = {}) {
  const h = makeOwnershipHarness(harnessOptions);
  const projectDir = tempProjectDir();
  const worktreeDirs = new Map();
  const fake = makeFakeWorktreeService();
  const worktreeService = {
    ...fake,
    createWorktree: async ({ taskId }) => {
      if (!worktreeDirs.has(taskId)) worktreeDirs.set(taskId, tempProjectDir());
      return { ok: true, worktreePath: worktreeDirs.get(taskId), branchName: `agent-dashboard/p1b/${taskId}`, baseCommit: "0".repeat(40) };
    },
    commitWorktreeChanges: async () => ({ ok: false, code: "AGENT_CREATED_COMMITS", message: "simule" }),
  };
  const runOnce = async (provider, prompt, tools, continueSession, options = {}) => {
    if (!options.executionContext) return { code: 0, output: COMPLEX_PROPOSAL };
    if (provider === "codex") {
      fs.writeFileSync(path.join(options.cwd, "api.js"), "ok", "utf8");
      return { code: 0, output: "ok" };
    }
    return h.controller
      .startExecution(provider, "C:\\fake-claude.exe", [], { executionContext: options.executionContext })
      .then((r) => ({ code: r.code, output: "", stoppedByUser: r.stoppedByUser }));
  };
  const service = createTeamService(baseDeps({ projectDir, runOnce, worktreeService, ...h.deps }));
  const proposal = await service.analyze({ goal: "api et ui" });
  service.start({ proposalId: proposal.proposalId });
  await settle(16);
  const snap = service.getState();
  const claudeRecord = h.controller.getExecution("claude");
  assert.equal(snap.run.status, "needs_human_review", "precondition : run escalade");
  assert.ok(claudeRecord, "precondition : execution Team claude toujours active");
  assert.equal(claudeRecord.executionContext.runId, snap.run.id);
  return { h, service, projectDir, runId: snap.run.id, claudeRecord };
}

test("SEC-P1B S : stopRun retrouve un run needs_human_review qui possede encore une execution et l'arrete de facon verifiee", async () => {
  const { h, service, runId, claudeRecord } = await startEscalatedRunWithActiveExecution();

  const result = await service.stopRun({ requestId: "p1b-s" });
  assert.equal(result.stopped, true);
  assert.notEqual(result.alreadyStopped, true);
  assert.equal(result.runId, runId);
  assert.equal(result.previousStatus, "needs_human_review");
  assert.equal(result.verified, true);
  assert.deepEqual(result.executions.confirmed.map((e) => [e.provider, e.executionId]), [["claude", claudeRecord.executionId]]);
  assert.deepEqual(h.stopCalls, [claudeRecord.ownershipId]);
  assert.equal(h.controller.getExecution("claude"), null);
  assert.equal(h.busy.claude, false);

  await settle(10);
  const snap = service.getState();
  assert.equal(snap.run.status, "stopped", "jamais repris ni relance");
  const uiTask = snap.tasks.find((t) => t.provider === "claude");
  assert.equal(uiTask.status, "failed");
  assert.equal(uiTask.result.interrupted, true);
  assert.equal(eventsOfType(runId, "task_completed").filter((e) => e.payload.taskId === uiTask.id).length, 0, "aucun resultat tardif applique");
  const resumed = service.resumeRun({ requestId: "p1b-s-resume" });
  assert.equal(resumed.resumed, false, "un run arrete ne peut plus etre repris");
  assert.equal(service.getState().run.status, "stopped");
});

test("SEC-P1B S-unconfirmed : run needs_human_review, terminaison non prouvee -> unconfirmed, verified=false, provider verrouille", async () => {
  let stopOk = false;
  const { h, service, claudeRecord } = await startEscalatedRunWithActiveExecution({
    stopTracked: (ownershipId) => (stopOk ? { ok: true, ownershipId } : { ok: false, reasonCode: "PROCESS_TREE_STOP_TIMEOUT", ownershipId }),
  });
  const result = await service.stopRun({ requestId: "p1b-s-u" });
  assert.equal(result.stopped, true);
  assert.equal(result.verified, false);
  assert.deepEqual(result.executions.unconfirmed.map((e) => [e.executionId, e.reasonCode]), [[claudeRecord.executionId, "timeout_exhausted"]]);
  assert.deepEqual(result.executions.confirmed, []);
  assert.equal(h.busy.claude, true);
  stopOk = true;
  assert.equal((await h.controller.stopExecution("claude")).outcome, "stopped");
  await settle(6);
});

test("SEC-P1B S-lost : run needs_human_review avec ownership_lost -> rapporte tel quel, aucune terminaison tentee", async () => {
  let lost = false;
  const { h, service, claudeRecord } = await startEscalatedRunWithActiveExecution({
    getOwnershipState: () => ({ state: lost ? "ownership_lost" : "owned_running" }),
  });
  lost = true;
  const result = await service.stopRun({ requestId: "p1b-s-l" });
  assert.equal(result.stopped, true);
  assert.equal(result.verified, false);
  assert.deepEqual(result.executions.ownershipLost.map((e) => e.executionId), [claudeRecord.executionId]);
  assert.deepEqual(h.stopCalls, []);
  assert.equal(h.busy.claude, true);
});

test("SEC-P1B S-ambigu : deux runs needs_human_review avec executions -> aucun choix arbitraire, rien n'est arrete", async () => {
  const projectDir = tempProjectDir();
  const worktreeDirs = new Map();
  const fake = makeFakeWorktreeService();
  const worktreeService = {
    ...fake,
    createWorktree: async ({ taskId }) => {
      if (!worktreeDirs.has(taskId)) worktreeDirs.set(taskId, tempProjectDir());
      return { ok: true, worktreePath: worktreeDirs.get(taskId), branchName: `agent-dashboard/p1b/${taskId}`, baseCommit: "0".repeat(40) };
    },
    commitWorktreeChanges: async () => ({ ok: false, code: "AGENT_CREATED_COMMITS", message: "simule" }),
  };
  const runOnce = async (provider, prompt, tools, continueSession, options = {}) => {
    if (!options.executionContext) return { code: 0, output: SIMPLE_PROPOSAL };
    fs.writeFileSync(path.join(options.cwd, "out.txt"), "ok", "utf8");
    return { code: 0, output: "ok" };
  };
  const fakeRecords = { claude: null, codex: null };
  const stopCalls = [];
  const service = createTeamService(
    baseDeps({
      projectDir,
      runOnce,
      worktreeService,
      getExecution: (provider) => fakeRecords[provider],
      stopExecution: async (provider) => {
        stopCalls.push(provider);
        return { outcome: "stopped" };
      },
    })
  );
  const runIds = [];
  for (const goal of ["premier objectif", "second objectif"]) {
    const proposal = await service.analyze({ goal });
    service.start({ proposalId: proposal.proposalId });
    await settle(14);
    const run = service.getState().run;
    assert.equal(run.status, "needs_human_review", `precondition : ${goal} escalade`);
    runIds.push(run.id);
  }
  const contextFor = (runId, provider) =>
    createTeamExecutionContext({ projectId: projectIdFor(projectDir), runId, taskId: `t-${provider}`, agentId: `a-${provider}` });
  fakeRecords.claude = { executionId: "exec-run-1", state: "running", executionContext: contextFor(runIds[0], "claude") };
  fakeRecords.codex = { executionId: "exec-run-2", state: "running", executionContext: contextFor(runIds[1], "codex") };

  const result = await service.stopRun({ requestId: "p1b-s-ambigu" });
  assert.equal(result.stopped, false);
  assert.notEqual(result.alreadyStopped, true);
  assert.equal(result.verified, false);
  assert.equal(result.error.code, "AMBIGUOUS_RUN_SELECTION");
  assert.deepEqual([...result.candidateRunIds].sort(), [...runIds].sort());
  assert.deepEqual(stopCalls, [], "aucune terminaison sur choix arbitraire");
  for (const runId of runIds) {
    assert.equal(eventsOfType(runId, "run_interrupted").length, 0, "aucun run modifie");
  }
});

test("SEC-P1B V : sans run actif, une execution d'un run inconnu ou termine n'est jamais ciblee", async () => {
  const projectDir = tempProjectDir();
  const runOnce = async (provider, prompt, tools, continueSession, options = {}) => {
    if (!options.executionContext) return { code: 0, output: SIMPLE_PROPOSAL };
    fs.writeFileSync(path.join(options.cwd, "out.txt"), "ok", "utf8");
    return { code: 0, output: "ok" };
  };
  const records = { claude: null, codex: null };
  const stopCalls = [];
  const service = createTeamService(
    baseDeps({
      projectDir,
      runOnce,
      getExecution: (provider) => records[provider],
      stopExecution: async (provider) => {
        stopCalls.push(provider);
        return { outcome: "stopped" };
      },
    })
  );
  const proposal = await service.analyze({ goal: "ecris un fichier" });
  service.start({ proposalId: proposal.proposalId });
  await settle(10);
  const finishedRun = service.getState().run;
  assert.notEqual(finishedRun.status, "executing");
  assert.notEqual(finishedRun.status, "needs_human_review");

  const projectId = projectIdFor(projectDir);
  records.claude = { executionId: "exec-inconnu", state: "running", executionContext: createTeamExecutionContext({ projectId, runId: "run-inexistant", taskId: "t", agentId: "a" }) };
  records.codex = { executionId: "exec-termine", state: "running", executionContext: createTeamExecutionContext({ projectId, runId: finishedRun.id, taskId: "t", agentId: "a" }) };

  const result = await service.stopRun({ requestId: "p1b-v" });
  assert.equal(result.alreadyStopped, true);
  assert.deepEqual(stopCalls, []);
});

test("SEC-P1B T1 : not_running (execution disparue entre lecture et arret) -> confirmed/alreadyEnded, verified=true", async () => {
  const ctx = await startRunWithFakeExecution(() => ({ stopExecution: async () => ({ outcome: "not_running" }) }));
  const result = await ctx.service.stopRun({ requestId: "p1b-t1" });
  assert.equal(result.verified, true);
  assert.equal(result.executions.confirmed.length, 1);
  assert.equal(result.executions.confirmed[0].alreadyEnded, true);
  assert.equal(result.executions.confirmed[0].executionId, "exec-du-run");
  await finishBlockedTask(ctx);
});

test("SEC-P1B T2 : execution_mismatch compte comme verifie (l'execution du run n'occupe plus le slot) mais reste rapporte a part", async () => {
  const ctx = await startRunWithFakeExecution(() => ({
    stopExecution: async (provider, options) => ({ outcome: "execution_mismatch", expectedExecutionId: options.expectedExecutionId, executionId: "exec-remplacante" }),
  }));
  const result = await ctx.service.stopRun({ requestId: "p1b-t2" });
  assert.equal(result.verified, true);
  assert.deepEqual(result.executions.confirmed, []);
  assert.equal(result.executions.executionMismatch[0].currentExecutionId, "exec-remplacante");
  await finishBlockedTask(ctx);
});

test("SEC-P1B T3 : invariant justifiant T1/T2 — le slot provider n'est jamais remplace tant que l'execution precedente n'est pas terminee de facon verifiee", async () => {
  let mode = "timeout";
  const h = makeOwnershipHarness({
    stopTracked: (ownershipId) =>
      mode === "ok" ? { ok: true, ownershipId } : mode === "lost" ? { ok: false, reasonCode: "PROCESS_TREE_HARNESS_LOST", ownershipId } : { ok: false, reasonCode: "PROCESS_TREE_STOP_TIMEOUT", ownershipId },
  });
  const first = h.controller.startExecution("codex", "C:\\a.exe", [], {});
  await settle(3);
  const recordA = h.controller.getExecution("codex");

  assert.equal((await h.controller.stopExecution("codex")).outcome, "timeout_exhausted");
  await assert.rejects(h.controller.startExecution("codex", "C:\\b.exe", [], {}), (err) => err.code === "PROVIDER_BUSY");
  assert.equal(h.controller.getExecution("codex"), recordA, "stop_unconfirmed : jamais remplace");

  mode = "lost";
  assert.equal((await h.controller.stopExecution("codex")).outcome, "ownership_lost");
  await assert.rejects(h.controller.startExecution("codex", "C:\\b.exe", [], {}), (err) => err.code === "PROVIDER_BUSY");
  assert.equal(h.controller.getExecution("codex"), recordA, "ownership_lost : jamais remplace");

  // Seule une terminaison verifiee libere le slot ; un arret cible avec
  // l'ancien identifiant ne vise alors jamais l'execution suivante.
  const h2 = makeOwnershipHarness();
  const a = h2.controller.startExecution("codex", "C:\\a.exe", [], {});
  await settle(3);
  const idA = h2.controller.getExecution("codex").executionId;
  assert.equal((await h2.controller.stopExecution("codex", { expectedExecutionId: idA })).outcome, "stopped");
  await a;
  const b = h2.controller.startExecution("codex", "C:\\b.exe", [], {});
  await settle(3);
  const recordB = h2.controller.getExecution("codex");
  const mismatch = await h2.controller.stopExecution("codex", { expectedExecutionId: idA });
  assert.equal(mismatch.outcome, "execution_mismatch");
  assert.equal(recordB.stopRequested, false);
  assert.equal(h2.stopCalls.length, 1, "aucune commande vers B");
  await h2.controller.stopExecution("codex");
  await b;
  void first;
});

// --- SEC-P1C : stopRun avec runId EXPLICITE ---------------------------------

// Deux runs needs_human_review du meme projet, chacun rattache (records
// factices) a une execution Team distincte : claude -> run 1, codex -> run 2.
async function startTwoEscalatedRunsWithExecutions() {
  const projectDir = tempProjectDir();
  const worktreeDirs = new Map();
  const fake = makeFakeWorktreeService();
  const worktreeService = {
    ...fake,
    createWorktree: async ({ taskId }) => {
      if (!worktreeDirs.has(taskId)) worktreeDirs.set(taskId, tempProjectDir());
      return { ok: true, worktreePath: worktreeDirs.get(taskId), branchName: `agent-dashboard/p1c/${taskId}`, baseCommit: "0".repeat(40) };
    },
    commitWorktreeChanges: async () => ({ ok: false, code: "AGENT_CREATED_COMMITS", message: "simule" }),
  };
  const runOnce = async (provider, prompt, tools, continueSession, options = {}) => {
    if (!options.executionContext) return { code: 0, output: SIMPLE_PROPOSAL };
    fs.writeFileSync(path.join(options.cwd, "out.txt"), "ok", "utf8");
    return { code: 0, output: "ok" };
  };
  const records = { claude: null, codex: null };
  const stopCalls = [];
  const service = createTeamService(
    baseDeps({
      projectDir,
      runOnce,
      worktreeService,
      getExecution: (provider) => records[provider],
      stopExecution: async (provider, options) => {
        stopCalls.push({ provider, options });
        return { outcome: "stopped", executionId: options && options.expectedExecutionId };
      },
    })
  );
  const runIds = [];
  for (const goal of ["premier objectif", "second objectif"]) {
    const proposal = await service.analyze({ goal });
    service.start({ proposalId: proposal.proposalId });
    await settle(14);
    const run = service.getState().run;
    assert.equal(run.status, "needs_human_review", `precondition : ${goal} escalade`);
    runIds.push(run.id);
  }
  const contextFor = (runId, provider) =>
    createTeamExecutionContext({ projectId: projectIdFor(projectDir), runId, taskId: `t-${provider}`, agentId: `a-${provider}` });
  records.claude = { executionId: "exec-run-1", state: "running", executionContext: contextFor(runIds[0], "claude") };
  records.codex = { executionId: "exec-run-2", state: "running", executionContext: contextFor(runIds[1], "codex") };
  return { service, projectDir, records, stopCalls, runIds };
}

function historyStatus(service, runId) {
  const entry = service.getHistory().find((r) => r.runId === runId);
  return entry ? entry.status : null;
}

test("SEC-P1C 1 : runId explicite du run actif -> meme arret verifie que la selection implicite", async () => {
  const stopCalls = [];
  const ctx = await startRunWithFakeExecution(() => ({
    stopExecution: async (provider, options) => {
      stopCalls.push({ provider, options });
      return { outcome: "stopped", executionId: options.expectedExecutionId };
    },
  }));
  const result = await ctx.service.stopRun({ requestId: "p1c-1", runId: ctx.runId });
  assert.equal(result.stopped, true);
  assert.equal(result.runId, ctx.runId);
  assert.equal(result.previousStatus, "executing");
  assert.equal(result.verified, true);
  assert.deepEqual(stopCalls, [{ provider: "codex", options: { expectedExecutionId: "exec-du-run" } }]);
  assert.equal(ctx.service.getState().run.status, "stopped");
  await finishBlockedTask(ctx);
});

for (const [label, badRunId] of [
  ["chaine vide", ""],
  ["espaces", "   "],
  ["non-chaine", 42],
  ["null", null],
]) {
  test(`SEC-P1C 2 : runId invalide (${label}) -> INVALID_RUN_ID, aucun effet`, async () => {
    const stopCalls = [];
    const ctx = await startRunWithFakeExecution(() => ({
      stopExecution: async (provider) => {
        stopCalls.push(provider);
        return { outcome: "stopped" };
      },
    }));
    const result = await ctx.service.stopRun({ requestId: "p1c-2", runId: badRunId });
    assert.equal(result.stopped, false);
    assert.notEqual(result.alreadyStopped, true);
    assert.equal(result.verified, false);
    assert.equal(result.error.code, "INVALID_RUN_ID");
    assert.deepEqual(stopCalls, []);
    assert.equal(ctx.service.getState().run.status, "executing", "aucune mutation");
    assert.equal(eventsOfType(ctx.runId, "run_interrupted").length, 0);
    await finishBlockedTask(ctx);
    assert.notEqual(ctx.service.getState().run.status, "stopped", "aucune barriere posee : la tache s'acheve normalement");
  });
}

test("SEC-P1C 3 : runId inconnu -> RUN_NOT_FOUND, aucun effet sur le run actif", async () => {
  const stopCalls = [];
  const ctx = await startRunWithFakeExecution(() => ({
    stopExecution: async (provider) => {
      stopCalls.push(provider);
      return { outcome: "stopped" };
    },
  }));
  const result = await ctx.service.stopRun({ requestId: "p1c-3", runId: "run-inexistant" });
  assert.equal(result.stopped, false);
  assert.notEqual(result.alreadyStopped, true);
  assert.equal(result.error.code, "RUN_NOT_FOUND");
  assert.deepEqual(stopCalls, []);
  assert.equal(ctx.service.getState().run.status, "executing");
  assert.equal(eventsOfType(ctx.runId, "run_interrupted").length, 0);
  await finishBlockedTask(ctx);
});

test("SEC-P1C 4 : runId d'un AUTRE projet -> RUN_NOT_FOUND (meme reponse qu'inconnu), le run de l'autre projet n'est pas touche", async () => {
  const dirs = { current: tempProjectDir() };
  const stopCalls = [];
  const ctx = await startRunWithFakeExecution(() => ({
    getProjectDir: () => dirs.current,
    stopExecution: async (provider) => {
      stopCalls.push(provider);
      return { outcome: "stopped" };
    },
  }));
  const originalDir = dirs.current;
  dirs.current = tempProjectDir();
  const result = await ctx.service.stopRun({ requestId: "p1c-4", runId: ctx.runId });
  assert.equal(result.stopped, false);
  assert.notEqual(result.alreadyStopped, true);
  assert.equal(result.error.code, "RUN_NOT_FOUND");
  assert.equal(result.runId, undefined, "aucune fuite de l'identite cross-projet");
  assert.deepEqual(stopCalls, []);
  assert.equal(eventsOfType(ctx.runId, "run_interrupted").length, 0);
  dirs.current = originalDir;
  assert.equal(ctx.service.getState().run.status, "executing", "le run de l'autre projet continue");
  await finishBlockedTask(ctx);
});

test("SEC-P1C 5 : deux runs needs_human_review avec executions -> le runId explicite leve l'ambiguite ; SEUL ce run est arrete", async () => {
  const { service, stopCalls, runIds } = await startTwoEscalatedRunsWithExecutions();

  // Sans runId : comportement SEC-P1B inchange (aucun choix arbitraire).
  const implicit = await service.stopRun({ requestId: "p1c-5-implicite" });
  assert.equal(implicit.error.code, "AMBIGUOUS_RUN_SELECTION");
  assert.deepEqual(stopCalls, []);

  const result = await service.stopRun({ requestId: "p1c-5", runId: runIds[0] });
  assert.equal(result.stopped, true);
  assert.equal(result.runId, runIds[0]);
  assert.equal(result.previousStatus, "needs_human_review");
  assert.equal(result.verified, true);
  assert.deepEqual(stopCalls, [{ provider: "claude", options: { expectedExecutionId: "exec-run-1" } }]);
  assert.deepEqual(result.untargeted.map((e) => [e.provider, e.executionId, e.runId]), [["codex", "exec-run-2", runIds[1]]]);
  assert.equal(historyStatus(service, runIds[0]), "stopped");
  assert.equal(historyStatus(service, runIds[1]), "needs_human_review", "l'autre run n'est jamais touche");
  assert.equal(eventsOfType(runIds[1], "run_interrupted").length, 0);
});

test("SEC-P1C 6 : runId explicite d'un run termine dont une execution se reclame encore -> alreadyStopped + stillActive, verified=false, aucune terminaison", async () => {
  const projectDir = tempProjectDir();
  const runOnce = async (provider, prompt, tools, continueSession, options = {}) => {
    if (!options.executionContext) return { code: 0, output: SIMPLE_PROPOSAL };
    fs.writeFileSync(path.join(options.cwd, "out.txt"), "ok", "utf8");
    return { code: 0, output: "ok" };
  };
  const records = { claude: null, codex: null };
  const stopCalls = [];
  const service = createTeamService(
    baseDeps({
      projectDir,
      runOnce,
      getExecution: (provider) => records[provider],
      stopExecution: async (provider) => {
        stopCalls.push(provider);
        return { outcome: "stopped" };
      },
    })
  );
  const proposal = await service.analyze({ goal: "ecris un fichier" });
  service.start({ proposalId: proposal.proposalId });
  await settle(10);
  const finished = service.getState().run;
  assert.ok(!ACTIVE_RUN_STATUSES.includes(finished.status) && finished.status !== "needs_human_review", "precondition : run termine");
  records.codex = {
    executionId: "exec-orpheline",
    state: "running",
    executionContext: createTeamExecutionContext({ projectId: projectIdFor(projectDir), runId: finished.id, taskId: "t", agentId: "a" }),
  };
  const statusBefore = finished.status;
  const result = await service.stopRun({ requestId: "p1c-6", runId: finished.id });
  assert.equal(result.stopped, false);
  assert.equal(result.alreadyStopped, true);
  assert.equal(result.runId, finished.id);
  assert.equal(result.previousStatus, statusBefore);
  assert.equal(result.verified, false, "jamais 'rien a arreter' tant qu'une execution s'en reclame");
  assert.deepEqual(result.stillActive.map((e) => [e.provider, e.executionId, e.state]), [["codex", "exec-orpheline", "running"]]);
  assert.deepEqual(stopCalls, []);
  assert.equal(service.getState().run.status, statusBefore);

  // Execution disparue : chemin legitime "rien a arreter" (sans stillActive).
  records.codex = null;
  const clean = await service.stopRun({ requestId: "p1c-6-clean", runId: finished.id });
  assert.equal(clean.alreadyStopped, true);
  assert.equal(clean.stillActive, undefined);
  assert.deepEqual(stopCalls, []);
});

test("SEC-P1C 7 : runId explicite d'un run needs_human_review SANS execution -> alreadyStopped, reste needs_human_review", async () => {
  const { service, records, stopCalls, runIds } = await startTwoEscalatedRunsWithExecutions();
  records.claude = null;
  const result = await service.stopRun({ requestId: "p1c-7", runId: runIds[0] });
  assert.equal(result.stopped, false);
  assert.equal(result.alreadyStopped, true);
  assert.equal(result.previousStatus, "needs_human_review");
  assert.deepEqual(stopCalls, []);
  assert.equal(historyStatus(service, runIds[0]), "needs_human_review");
  assert.equal(historyStatus(service, runIds[1]), "needs_human_review");
});

test("SEC-P1C 8 : runId explicite needs_human_review, execution illisible -> EXECUTION_READ_FAILED, jamais alreadyStopped, aucun effet", async () => {
  const { service, records, stopCalls, runIds } = await startTwoEscalatedRunsWithExecutions();
  records.claude = null;
  Object.defineProperty(records, "claude", {
    get() {
      throw new Error("lecture impossible");
    },
  });
  const result = await service.stopRun({ requestId: "p1c-8", runId: runIds[0] });
  assert.equal(result.stopped, false);
  assert.notEqual(result.alreadyStopped, true);
  assert.equal(result.verified, false);
  assert.equal(result.error.code, "EXECUTION_READ_FAILED");
  assert.deepEqual(result.readErrors.map((e) => e.provider), ["claude"]);
  assert.deepEqual(stopCalls, []);
  assert.equal(historyStatus(service, runIds[0]), "needs_human_review");
});

test("SEC-P1C 9 : runId explicite needs_human_review, terminaison non prouvee -> unconfirmed, verified=false, provider verrouille", async () => {
  let stopOk = false;
  const { h, service, runId, claudeRecord } = await startEscalatedRunWithActiveExecution({
    stopTracked: (ownershipId) => (stopOk ? { ok: true, ownershipId } : { ok: false, reasonCode: "PROCESS_TREE_STOP_TIMEOUT", ownershipId }),
  });
  const result = await service.stopRun({ requestId: "p1c-9", runId });
  assert.equal(result.stopped, true);
  assert.equal(result.runId, runId);
  assert.equal(result.verified, false);
  assert.deepEqual(result.executions.unconfirmed.map((e) => e.executionId), [claudeRecord.executionId]);
  assert.deepEqual(result.executions.confirmed, []);
  assert.equal(h.busy.claude, true, "aucune liberation du provider sans preuve");
  stopOk = true;
  assert.equal((await h.controller.stopExecution("claude")).outcome, "stopped");
  await settle(6);
});

// --- SEC-P1C (revue) : re-arret d'un run deja arrete dont une execution se
// reclame encore -> stillActive, jamais "aucun arret necessaire" ----------

test("SEC-P1C 10 : re-arret apres PENDING -> alreadyStopped + stillActive (execution du run), aucune nouvelle terminaison", async () => {
  const stopCalls = [];
  const ctx = await startRunWithFakeExecution(() => ({
    stopExecution: async (provider, options) => {
      stopCalls.push({ provider, options });
      return { outcome: "pending", executionId: options.expectedExecutionId };
    },
  }));
  const first = await ctx.service.stopRun({ requestId: "p1c-10-a", runId: ctx.runId });
  assert.equal(first.stopped, true);
  assert.equal(first.verified, false);
  assert.deepEqual(first.executions.pending.map((e) => e.executionId), ["exec-du-run"]);
  assert.equal(ctx.service.getState().run.status, "stopped");

  const again = await ctx.service.stopRun({ requestId: "p1c-10-b", runId: ctx.runId });
  assert.equal(again.stopped, false);
  assert.equal(again.alreadyStopped, true);
  assert.equal(again.verified, false);
  assert.equal(again.previousStatus, "stopped");
  assert.deepEqual(again.stillActive.map((e) => [e.provider, e.executionId]), [["codex", "exec-du-run"]]);
  assert.equal(stopCalls.length, 1, "le re-arret ne relance aucune terminaison (seul STOP ALL reessaie)");

  // Execution terminee : le meme appel redevient un "rien a arreter" legitime.
  ctx.holder.record = null;
  const clean = await ctx.service.stopRun({ requestId: "p1c-10-c", runId: ctx.runId });
  assert.equal(clean.alreadyStopped, true);
  assert.equal(clean.stillActive, undefined);
  await finishBlockedTask(ctx);
});

test("SEC-P1C 11 : re-arret apres UNCONFIRMED (ownership reelle) -> stillActive, provider toujours verrouille ; apres terminaison prouvee -> plus de stillActive", async () => {
  let stopOk = false;
  const { h, service, runId, claudeRecord } = await startEscalatedRunWithActiveExecution({
    stopTracked: (ownershipId) => (stopOk ? { ok: true, ownershipId } : { ok: false, reasonCode: "PROCESS_TREE_STOP_TIMEOUT", ownershipId }),
  });
  const first = await service.stopRun({ requestId: "p1c-11-a", runId });
  assert.equal(first.stopped, true);
  assert.deepEqual(first.executions.unconfirmed.map((e) => e.executionId), [claudeRecord.executionId]);
  const stopCallsAfterFirst = h.stopCalls.length;

  const again = await service.stopRun({ requestId: "p1c-11-b", runId });
  assert.equal(again.alreadyStopped, true);
  assert.equal(again.verified, false);
  assert.deepEqual(again.stillActive.map((e) => [e.provider, e.executionId]), [["claude", claudeRecord.executionId]]);
  assert.equal(h.stopCalls.length, stopCallsAfterFirst, "aucune nouvelle demande de terminaison");
  assert.equal(h.busy.claude, true);

  stopOk = true;
  assert.equal((await h.controller.stopExecution("claude")).outcome, "stopped");
  await settle(6);
  const clean = await service.stopRun({ requestId: "p1c-11-c", runId });
  assert.equal(clean.alreadyStopped, true);
  assert.equal(clean.stillActive, undefined, "terminaison prouvee : plus rien n'appartient au run");
});

test("SEC-P1C 12 : re-arret d'un run arrete, lecture impossible -> EXECUTION_READ_FAILED, jamais alreadyStopped", async () => {
  let failRead = false;
  const ctx = await startRunWithFakeExecution((holder) => ({
    getExecution: (provider) => {
      if (failRead && provider === "claude") throw new Error("lecture impossible");
      return provider === "codex" ? holder.record : null;
    },
    stopExecution: async (provider, options) => ({ outcome: "stopped", executionId: options.expectedExecutionId }),
  }));
  const first = await ctx.service.stopRun({ requestId: "p1c-12-a", runId: ctx.runId });
  assert.equal(first.verified, true);
  failRead = true;
  const again = await ctx.service.stopRun({ requestId: "p1c-12-b", runId: ctx.runId });
  assert.equal(again.stopped, false);
  assert.notEqual(again.alreadyStopped, true);
  assert.equal(again.verified, false);
  assert.equal(again.error.code, "EXECUTION_READ_FAILED");
  assert.deepEqual(again.readErrors.map((e) => e.provider), ["claude"]);
  await finishBlockedTask(ctx);
});

test("SEC-P1C 13 : stillActive ne contient JAMAIS l'execution d'un autre run du projet", async () => {
  const { service, records, stopCalls, runIds } = await startTwoEscalatedRunsWithExecutions();
  const first = await service.stopRun({ requestId: "p1c-13-a", runId: runIds[0] });
  assert.equal(first.verified, true);
  assert.equal(stopCalls.length, 1);
  // Le record factice de run 1 reste lisible (terminaison simulee) ; celui de
  // run 2 (codex) n'appartient pas a run 1.
  const again = await service.stopRun({ requestId: "p1c-13-b", runId: runIds[0] });
  assert.deepEqual(again.stillActive.map((e) => [e.provider, e.executionId]), [["claude", "exec-run-1"]]);
  assert.equal(stopCalls.length, 1, "aucune terminaison supplementaire");

  records.claude = null;
  const clean = await service.stopRun({ requestId: "p1c-13-c", runId: runIds[0] });
  assert.equal(clean.alreadyStopped, true);
  assert.equal(clean.stillActive, undefined, "l'execution codex de run 2 n'est jamais attribuee a run 1");
  assert.equal(historyStatus(service, runIds[1]), "needs_human_review");
});

// --- SEC-P1E : Mode Equipe et audit du sandbox Codex (res.codexSandbox) -------
// Les audits ci-dessous sont produits par le VRAI classifieur a partir de la
// fixture reelle anonymisee (test/fixtures/codex-sandbox/), jamais fabriques
// a la main.

const p1eSandbox = require("../orchestrator/codexSandboxAudit");
const P1E_STDERR = fs.readFileSync(path.join(__dirname, "fixtures", "codex-sandbox", "codex-0.162.1-exec-human-downgraded.stderr.txt"), "utf8");
function p1eAudit(stderr, requested = "workspace-write") {
  return p1eSandbox.classifyCodexSandbox({
    provider: "codex",
    requestedMode: requested,
    header: p1eSandbox.parseCodexExecHeader(stderr),
    rejections: p1eSandbox.parseRouterRejections(stderr),
  });
}
const P1E_DOWNGRADED = p1eAudit(P1E_STDERR);
const P1E_REJECTED = p1eAudit(P1E_STDERR.replace("sandbox: read-only", "sandbox: workspace-write"));
const P1E_UNVERIFIED_NO_HEADER = p1eAudit("");
const P1E_UNVERIFIED_WITH_REJECTION = p1eAudit(P1E_STDERR.replace("sandbox: read-only", "sandbox: workspace-write [x]"));
const P1E_PASSED = '{"taskResult":{"verdict":"passed","summary":"Tout est conforme.","checks":[]}}';

test("SEC-P1E precondition : les audits de test viennent du vrai classifieur", () => {
  assert.equal(P1E_DOWNGRADED.code, "CODEX_SANDBOX_DOWNGRADED");
  assert.equal(P1E_REJECTED.code, "CODEX_COMMAND_REJECTED");
  assert.equal(P1E_UNVERIFIED_NO_HEADER.code, "CODEX_SANDBOX_UNVERIFIED");
  assert.equal(P1E_UNVERIFIED_WITH_REJECTION.code, "CODEX_SANDBOX_UNVERIFIED");
  assert.equal(P1E_UNVERIFIED_WITH_REJECTION.rejections.length, 1);
});

async function p1eTeamRun(proposal, taskHandler) {
  const calls = [];
  const runOnce = async (provider, prompt, tools, continueSession, options = {}) => {
    calls.push({ provider, task: !!options.executionContext });
    if (!options.executionContext) return { code: 0, output: proposal };
    return taskHandler(provider, options);
  };
  const service = createTeamService(baseDeps({ runOnce }));
  const p = await service.analyze({ goal: "objectif SEC-P1E" });
  service.start({ proposalId: p.proposalId });
  await settle(16);
  const state = service.getState();
  return { service, state, taskCalls: calls.filter((c) => c.task), runId: state.run.id };
}

test("SEC-P1E Equipe : tache create, sandbox DOWNGRADED (aucune ecriture) -> bloquee, UN SEUL appel (aucune tentative supplementaire), revue humaine", async () => {
  const { state, taskCalls, runId } = await p1eTeamRun(SIMPLE_PROPOSAL, async () => ({ code: 0, output: "fait", codexSandbox: P1E_DOWNGRADED }));
  const task = state.tasks[0];
  assert.equal(task.status, "blocked");
  assert.equal(task.result.blockedReason, "CODEX_SANDBOX_DOWNGRADED");
  assert.equal(task.result.codexSandbox.requestedMode, "workspace-write");
  assert.equal(task.result.codexSandbox.appliedMode, "read-only");
  assert.equal(task.result.codexSandbox.rejectionCount, 1);
  assert.match(task.result.agentNotes, /read-only applique au lieu de workspace-write/);
  assert.equal(taskCalls.length, 1, "un echec de configuration ne se corrige jamais par une nouvelle tentative identique");
  assert.equal(state.run.status, "needs_human_review");
  assert.ok(eventsOfType(runId, "task_blocked").some((e) => e.payload.reason === "CODEX_SANDBOX_DOWNGRADED"));
});

test("SEC-P1E Equipe : echec CLI (code != 0) + sandbox DOWNGRADED -> bloquee, JAMAIS de failover vers un autre provider", async () => {
  const { state, taskCalls } = await p1eTeamRun(SIMPLE_PROPOSAL, async () => ({ code: 1, output: "", diagnostics: "x", codexSandbox: P1E_DOWNGRADED }));
  assert.equal(state.tasks[0].status, "blocked");
  assert.equal(state.tasks[0].result.blockedReason, "CODEX_SANDBOX_DOWNGRADED");
  assert.deepEqual(taskCalls.map((c) => c.provider), ["codex"], "aucun appel Claude : un refus de politique ne se contourne pas");
  assert.equal(state.tasks[0].failoverCount, 0);
});

test("SEC-P1E Equipe : verification avec verdict 'passed' du modele + sandbox DOWNGRADED -> bloquee, le verdict ne masque rien", async () => {
  const proposal = buildSingleTaskProposal({ role: "qa", taskType: "verify", files: [] });
  const { state } = await p1eTeamRun(proposal, async () => ({ code: 0, output: P1E_PASSED, codexSandbox: P1E_DOWNGRADED }));
  assert.equal(state.tasks[0].status, "blocked");
  assert.notEqual(state.tasks[0].status, "completed");
  assert.equal(state.tasks[0].result.blockedReason, "CODEX_SANDBOX_DOWNGRADED");
});

test("SEC-P1E Equipe : verification 'passed' + sandbox non verifie ET refus structures -> bloquee (UNVERIFIED)", async () => {
  const proposal = buildSingleTaskProposal({ role: "qa", taskType: "verify", files: [] });
  const { state } = await p1eTeamRun(proposal, async () => ({ code: 0, output: P1E_PASSED, codexSandbox: P1E_UNVERIFIED_WITH_REJECTION }));
  assert.equal(state.tasks[0].status, "blocked");
  assert.equal(state.tasks[0].result.blockedReason, "CODEX_SANDBOX_UNVERIFIED");
});

test("SEC-P1E Equipe : refus legitime (applique = demande) -> verdict du modele conserve, evenement d'observation, aucun blocage ni nouvelle tentative", async () => {
  const proposal = buildSingleTaskProposal({ role: "qa", taskType: "verify", files: [] });
  const { state, taskCalls, runId } = await p1eTeamRun(proposal, async () => ({ code: 0, output: P1E_PASSED, codexSandbox: P1E_REJECTED }));
  assert.equal(state.tasks[0].status, "completed");
  assert.equal(taskCalls.length, 1);
  const obs = eventsOfType(runId, "codex_sandbox_observation");
  assert.equal(obs.length, 1);
  assert.equal(obs[0].payload.code, "CODEX_COMMAND_REJECTED");
  assert.equal(obs[0].payload.rejectionCount, 1);
});

test("SEC-P1E Equipe : simple absence de metadonnees (UNVERIFIED sans refus) + vraie ecriture -> jamais un downgrade suppose, la tache reussit (fingerprint)", async () => {
  const { state, runId } = await p1eTeamRun(SIMPLE_PROPOSAL, async (provider, options) => {
    fs.writeFileSync(path.join(options.cwd, "out.txt"), "ok", "utf8");
    return { code: 0, output: "fait", codexSandbox: P1E_UNVERIFIED_NO_HEADER };
  });
  assert.equal(state.tasks[0].status, "completed");
  assert.equal(eventsOfType(runId, "codex_sandbox_observation")[0].payload.code, "CODEX_SANDBOX_UNVERIFIED");
  assert.equal(eventsOfType(runId, "task_blocked").length, 0);
});

test("SEC-P1E Equipe : sans audit (champ absent, Claude ou ancien resultat) -> comportement anterieur strictement inchange", async () => {
  const { state, runId } = await p1eTeamRun(SIMPLE_PROPOSAL, async (provider, options) => {
    fs.writeFileSync(path.join(options.cwd, "out.txt"), "ok", "utf8");
    return { code: 0, output: "fait" };
  });
  assert.equal(state.tasks[0].status, "completed");
  assert.equal(eventsOfType(runId, "codex_sandbox_observation").length, 0);
});

test("SEC-P1E regression Stop Run : execution arretee (stoppedByUser) portant un audit DOWNGRADED -> resultat tardif ecarte, jamais 'blocked' par le sandbox", async () => {
  const release = deferred();
  const runOnce = async (provider, prompt, tools, continueSession, options = {}) => {
    if (!options.executionContext) return { code: 0, output: SIMPLE_PROPOSAL };
    await release.promise;
    return { code: -1, output: "", stoppedByUser: true, codexSandbox: P1E_DOWNGRADED };
  };
  const service = createTeamService(baseDeps({ runOnce }));
  const p = await service.analyze({ goal: "objectif SEC-P1E stop" });
  service.start({ proposalId: p.proposalId });
  await settle(8);
  const runId = service.getState().run.id;
  const stop = await service.stopRun({ requestId: "p1e-stop", runId });
  assert.equal(stop.stopped, true);
  release.resolve();
  await settle(8);
  const task = service.getState().tasks[0];
  assert.equal(task.status, "failed");
  assert.equal(task.result.interrupted, true);
  assert.equal(eventsOfType(runId, "task_blocked").length, 0);
  assert.equal(eventsOfType(runId, "codex_sandbox_observation").length, 0);
});
