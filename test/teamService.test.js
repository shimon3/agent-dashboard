// Aucun test ici n'invoque reellement claude/codex : runOnce/checkClaudeAuth/
// checkCodexAuth sont toujours des mocks. Le dossier de projet est un vrai
// dossier temporaire (pour que les verifications projectDir passent), pas le
// dossier reel de l'utilisateur.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");

const { createTeamService } = require("../orchestrator/teamService");
const decisions = require("../orchestrator/decisions");
const fileLocks = require("../orchestrator/fileLocks");

const tick = () => new Promise((r) => setImmediate(r));
async function settle(times = 3) {
  for (let i = 0; i < times; i++) await tick();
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

function tempProjectDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "team-svc-project-"));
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

function buildSingleTaskProposal({ role = "backend", provider = "codex", files = ["out.txt"], taskType } = {}) {
  const task = { id: "t1", title: "Ecrire out.txt", assignedAgentId: "a1", dependencies: [], files };
  if (taskType !== undefined) task.taskType = taskType; // omis => teste le repli sans taskType (retro-compat)
  return JSON.stringify({
    complexity: "simple",
    agents: [{ id: "a1", role, provider }],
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

test("start cree agents/taches et refuse un second lancement pendant qu'un run est actif", async () => {
  const blocker = deferred();
  const runOnce = makeQueuedRunOnce([
    async () => ({ code: 0, output: SIMPLE_PROPOSAL }),
    async () => blocker.promise, // la tache reste "working" indefiniment pour ce test
    async () => ({ code: 0, output: SIMPLE_PROPOSAL }), // planificateur du 2e analyze() plus bas
  ]);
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

test("stopRun sans run actif est un no-op idempotent", () => {
  const service = createTeamService(baseDeps({ runOnce: makeQueuedRunOnce([]) }));
  const result = service.stopRun({ requestId: "r1" });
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
  const result = service.stopRun({ requestId: "stop-1" });
  assert.equal(result.stopped, true);
  assert.equal(result.tasksInterrupted, 1);

  const snap = service.getState();
  assert.equal(snap.tasks[0].status, "failed");
  assert.equal(snap.tasks[0].result.interrupted, true);
  assert.equal(snap.run.status, "stopped");

  // Un second stopRun est idempotent : plus rien n'est actif.
  const again = service.stopRun({ requestId: "stop-2" });
  assert.equal(again.alreadyStopped, true);

  blocker.resolve({ code: 0, output: "trop tard" }); // laisse la promesse en cours se terminer proprement
  await settle();
});

test("STOP ALL pendant une tache Equipe reellement en cours la marque failed+interrupted (jamais working)", async () => {
  const currentChild = { claude: null, codex: null };
  const stopRequested = { claude: false, codex: false };
  const busy = { claude: false, codex: false };
  const taskDeferred = deferred();

  const runOnce = makeQueuedRunOnce([
    async () => ({ code: 0, output: SIMPLE_PROPOSAL }),
    async (provider) => {
      // Reproduit le comportement du vrai runOnce : pose currentChild, et
      // kill() resout avec stoppedByUser: true (voir server.js).
      busy[provider] = true;
      currentChild[provider] = {
        kill: () => taskDeferred.resolve({ code: 1, output: "", stoppedByUser: true }),
      };
      const res = await taskDeferred.promise;
      busy[provider] = false;
      currentChild[provider] = null;
      return res;
    },
  ]);

  const service = createTeamService(baseDeps({ runOnce, currentChild, stopRequested, busy }));
  const proposal = await service.analyze({ goal: "ecris un fichier" });
  service.start({ proposalId: proposal.proposalId });
  await settle();

  assert.equal(service.getState().tasks[0].status, "working");

  const stopResult = service.stopAll({ requestId: "stop-all-1" });
  assert.deepEqual(stopResult.killedProcesses, ["codex"]);
  assert.equal(stopRequested.codex, true);

  await settle(6); // laisse le kill() se propager a travers executeTask()

  const snap = service.getState();
  assert.equal(snap.tasks[0].status, "failed");
  assert.equal(snap.tasks[0].result.interrupted, true);
  assert.notEqual(snap.tasks[0].status, "working");
  assert.equal(snap.run.status, "stopped");

  // Idempotence : un second STOP ALL ne trouve plus rien a arreter.
  const secondStop = service.stopAll({ requestId: "stop-all-2" });
  assert.deepEqual(secondStop.killedProcesses, []);
  assert.equal(secondStop.runsInterrupted, 0);
  assert.equal(secondStop.tasksInterrupted, 0);
});

test("STOP ALL sans rien en cours ne fait rien et ne plante pas (idempotent des le depart)", () => {
  const service = createTeamService(baseDeps({ runOnce: makeQueuedRunOnce([]) }));
  const result = service.stopAll({ requestId: "r1" });
  assert.deepEqual(result.killedProcesses, []);
  assert.equal(result.runsInterrupted, 0);
  assert.equal(result.tasksInterrupted, 0);
  assert.doesNotThrow(() => service.stopAll({ requestId: "r2" }));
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

function buildRemediationProposal() {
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
      { id: "t3", title: "QA integration", assignedAgentId: "a3", taskType: "verify", dependencies: ["t1", "t2"], files: [] },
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
}) {
  return async (provider, prompt) => {
    if (prompt.includes("Analyse la complexite")) return { code: 0, output: buildRemediationProposal() };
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
  assert.equal(frontendCorrection.status, "completed");
  assert.equal(retryTask.status, "pending"); // ne deviendra jamais ready (dependance definitivement failed)
  assert.equal(snap.run.status, "needs_human_review");
});

test("STOP ALL pendant une remediation en cours => arret propre, aucune tache ready/working/pending restante", async () => {
  const projectDir = tempProjectDir();
  const currentChild = { claude: null, codex: null };
  const stopRequested = { claude: false, codex: false };
  const busy = { claude: false, codex: false };
  const backendCorrectionDeferred = deferred();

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
      currentChild.claude = { kill: () => backendCorrectionDeferred.resolve({ code: 1, output: "", stoppedByUser: true }) };
      return backendCorrectionDeferred.promise;
    }
    throw new Error(`prompt inattendu pendant STOP ALL : ${prompt.slice(0, 200)}`);
  };

  const service = createTeamService(baseDeps({ projectDir, runOnce, currentChild, stopRequested, busy }));
  const proposal = await service.analyze({ goal: "backend + frontend + qa" });
  service.start({ proposalId: proposal.proposalId });
  await settle(14); // laisse la correction frontend se terminer et la correction backend demarrer/se bloquer

  const midState = service.getState();
  const backendCorrection = midState.tasks.find((t) => t.title.startsWith("Corriger") && t.files.includes("backend.js"));
  assert.ok(backendCorrection, "la tache de correction backend aurait du etre creee");
  assert.equal(backendCorrection.status, "working");

  service.stopAll({ requestId: "stop-during-remediation" });
  await settle(6);

  const finalState = service.getState();
  assert.equal(finalState.run.status, "stopped");
  for (const t of finalState.tasks) {
    assert.ok(!["ready", "working", "pending"].includes(t.status), `tache "${t.title}" est restee en etat ${t.status}`);
  }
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
