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

// Comme makeQueuedRunOnce, mais route CHAQUE appel par provider — une
// identite stable et reellement observee par le mock depuis ce que runOnce
// recoit (son 1er argument, agent.provider), plutot que par ordre global
// d'appel. Necessaire des qu'un test fait courir deux taches independantes
// EN CONCURRENCE REELLE sans ordre garanti entre elles (SEC-P0.7C : un
// index global etait incorrect pour ce cas precis et provoquait des echecs
// intermittents ~50% du temps sur un test par ailleurs correct — voir
// l'audit "STUCK RUN"). Ne cree aucune identite artificielle : le provider
// est deja ce que teamService.js transmet reellement a runOnce.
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

// CORRECTIF (diagnostic CI #28/#26) : makeQueuedRunOnce suppose que le
// planificateur dispatche les taches SANS DEPENDANCE MUTUELLE dans un
// ordre precis (ex: A avant B) -- rien dans teamService.js/dispatcher.js
// ne garantit cet ordre (chaque prepareAndDispatchTask est lance en
// parallele pour toutes les taches "ready" d'un meme passage, et la
// REELLE course Git/IO determine laquelle atteint dispatcher.schedule en
// premier). Sous certaines conditions, le handler destine a A peut donc
// etre invoque par B (et reciproquement), voire par une tache totalement
// differente une fois ready -- exactement le defaut deja corrige une fois
// pour le provider (voir makeProviderRoutedRunOnce ci-dessus, meme classe
// de bug, "~50% du temps"). Route desormais par l'IDENTITE REELLE de la
// tache, jamais par ordre d'appel : buildTaskPrompt (orchestrator/
// teamService.js) ecrit TOUJOURS litteralement
// `Ta tache (type: ...) : <task.title>.` dans le prompt — un signal
// reellement recu par runOnce (son 2e argument), jamais une supposition.
// Le TOUT PREMIER appel (planification/analyze, AVANT le moindre dispatch
// de tache) reste route par ordre : cette portion-la EST sequentielle par
// construction du test (`await service.analyze(...)` termine avant
// `service.start(...)`), aucune course possible a cet instant precis.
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
    const title = titles.find((t) => prompt.includes(`) : ${t}.`));
    if (!title) {
      throw new Error(`runOnce : impossible d'identifier la tache a partir du prompt recu (titres attendus : ${titles.join(", ")})`);
    }
    const list = handlersByTitle[title];
    const idx = nextIndex[title] || 0;
    if (idx >= list.length) {
      throw new Error(`runOnce appele plus de fois que prevu pour la tache "${title}" (appel n°${idx + 1})`);
    }
    nextIndex[title] = idx + 1;
    return list[idx](provider, prompt, tools, continueSession, options);
  };
  fn.calls = calls;
  return fn;
}

// --- Regression : inversion de l'ordre de dispatch, attribution correcte --
test("makeTaskRoutedRunOnce : route par l'identite REELLE de la tache (lue dans le prompt), jamais par l'ordre d'appel -- un dispatch B avant A n'attribue plus jamais a tort le handler d'une autre tache", async () => {
  const seen = [];
  const runOnce = makeTaskRoutedRunOnce({
    initial: async () => ({ code: 0, output: "proposal" }),
    handlersByTitle: {
      A: [
        async () => {
          seen.push("A");
          return { code: 0, output: "resultat A" };
        },
      ],
      B: [
        async () => {
          seen.push("B");
          return { code: 0, output: "resultat B" };
        },
      ],
    },
  });
  // 1er appel : toujours la planification -- ordre garanti par CE test
  // (sequentiel), jamais par le planificateur reel.
  await runOnce("codex", "prompt de planification quelconque", "Read", false, { cwd: "/x" });
  // Inversion DELIBEREE : B dispatchee et executee AVANT A -- reproduit
  // exactement la course reelle observee (voir diagnostic CI #26/#28).
  // Le prompt est EXACTEMENT la forme que buildTaskPrompt produit
  // reellement pour une tache de titre "B".
  await runOnce("codex", "Ta tache (type: create) : B.", "Read", false, { cwd: "/b" });
  await runOnce("codex", "Ta tache (type: create) : A.", "Read", false, { cwd: "/a" });

  assert.deepEqual(
    seen,
    ["B", "A"],
    "chaque tache doit executer SON PROPRE handler selon l'ordre REEL de dispatch (B avant A ici) -- jamais invertis par une supposition sur l'ordre d'appel"
  );
});

// CORRECTIF (diagnostic CI #28/#29, attente circulaire) : pour deux taches
// SANS dependance mutuelle dont un test a besoin que L'UNE finisse vite
// (pour pouvoir s'integrer) et que L'AUTRE reste "working" (verrou
// explicite) -- SANS jamais supposer laquelle des deux sera reellement
// dispatchee en premier (rien ne le garantit, voir diagnostic CI #28) --
// la PREMIERE a etre REELLEMENT dispatchee (quelle qu'elle soit) recoit
// toujours le comportement instantane ; la SECONDE recoit toujours le
// comportement gate. Avec un seul agent (concurrence 1, voir
// dispatcher.js), la seconde ne peut de toute facon JAMAIS etre dispatchee
// avant que la premiere n'ait deja libere l'agent -- elimine donc TOUTE
// possibilite d'attente circulaire, par construction, sans imposer le
// moindre ordre au planificateur de production (lecture seule de ce que
// le mock observe reellement, jamais une contrainte ajoutee dessus).
function makeFirstDispatchedFastSecondGated(titles, { gate, onFast, onBeforeGate, onGated }) {
  let firstTitle = null;
  function handlerFor(title) {
    return async (provider, prompt, tools, continueSession, options) => {
      if (firstTitle === null) {
        firstTitle = title;
        await onFast(title, options);
        return { code: 0, output: "ok" };
      }
      if (onBeforeGate) await onBeforeGate(title);
      await gate.promise;
      await onGated(title, options);
      return { code: 0, output: "ok" };
    };
  }
  const handlersByTitle = {};
  for (const title of titles) handlersByTitle[title] = [handlerFor(title)];
  return {
    handlersByTitle,
    getFirstTitle: () => firstTitle,
    getSecondTitle: () => (firstTitle === null ? null : titles.find((t) => t !== firstTitle)),
  };
}

// --- Controle (diagnostic CI #28/#29) : correction demontree dans LES DEUX
// ordres de dispatch possibles, jamais une attente circulaire ------------
test("makeFirstDispatchedFastSecondGated : la PREMIERE tache reellement dispatchee (quelle qu'elle soit, dans les DEUX ordres possibles) recoit toujours le comportement instantane, jamais d'attente circulaire", async () => {
  for (const [first, second] of [
    ["A2", "B2"],
    ["B2", "A2"],
  ]) {
    const seenFast = [];
    const seenGated = [];
    const gate = deferred();
    const pair = makeFirstDispatchedFastSecondGated(["A2", "B2"], {
      gate,
      onFast: async (title) => {
        seenFast.push(title);
      },
      onGated: async (title) => {
        seenGated.push(title);
      },
    });
    // Invoque dans l'ordre teste -- simule un dispatch REEL dans CET ordre
    // precis. Le "second" n'est invoque qu'une fois le "premier" termine,
    // exactement comme l'impose un seul agent reel (concurrence 1) : il
    // ne peut donc jamais y avoir d'attente circulaire, par construction.
    await pair.handlersByTitle[first][0]("codex", "", "", false, { cwd: "/x" });
    assert.equal(pair.getFirstTitle(), first, `la premiere tache reellement invoquee (${first}) doit etre identifiee comme telle`);
    assert.deepEqual(seenFast, [first], "seule la PREMIERE doit recevoir le comportement instantane");
    assert.deepEqual(seenGated, [], "la SECONDE ne doit pas encore avoir termine : elle attend le gate");

    const secondPromise = pair.handlersByTitle[second][0]("codex", "", "", false, { cwd: "/y" });
    assert.equal(pair.getSecondTitle(), second, `la seconde tache (${second}) doit etre identifiee comme telle avant meme sa fin`);
    gate.resolve();
    await secondPromise;
    assert.deepEqual(seenGated, [second], "la SECONDE doit finalement recevoir le comportement gate, une fois le gate libere");
  }
});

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
  // --- Instrumentation TEMPORAIRE (diagnostic chronometre CI #26) ---------
  // performance.now() horodate chaque transition REELLEMENT observee (via
  // broadcast, deja injectable sans toucher au code de production) ainsi
  // que le debut/fin de chaque execution simulee (runOnce). Jamais de
  // chemin ni de secret journalise -- uniquement titre de tache + champs
  // d'etat + decalage de temps relatif. Sert a produire un diagnostic
  // riche en cas de timeout ; n'affecte jamais les assertions existantes
  // du chemin normal (succes).
  const t0 = performance.now();
  const timeline = [];
  function mark(label) {
    timeline.push({ t: Math.round(performance.now() - t0), label });
  }
  function formatTimeline() {
    return timeline.map((e) => `  [+${e.t}ms] ${e.label}`).join("\n");
  }
  const lastSeenSignature = new Map(); // titre -> signature deja journalisee (dedoublonnage)
  function onBroadcast(msg) {
    if (!msg || msg.type !== "task-update" || !msg.task) return;
    const { title, status, worktreeStatus, integrationStatus, result } = msg.task;
    if (title !== "A" && title !== "B" && title !== "C") return;
    const sig = `${status}|${worktreeStatus}|${integrationStatus}`;
    if (lastSeenSignature.get(title) === sig) return;
    lastSeenSignature.set(title, sig);
    const blockedReason = result && result.blockedReason ? ` blockedReason=${result.blockedReason}` : "";
    mark(`${title}: status=${status} worktreeStatus=${worktreeStatus} integrationStatus=${integrationStatus}${blockedReason}`);
  }
  function snapshotLine(state, title) {
    const t = findTaskByTitle(state, title);
    return t
      ? `${title}: status=${t.status} worktreeStatus=${t.worktreeStatus} integrationStatus=${t.integrationStatus}`
      : `${title}: introuvable`;
  }
  function timeoutDiagnostic(label) {
    const finalState = service.getState();
    const last = timeline[timeline.length - 1];
    return (
      `DIAGNOSTIC TIMEOUT (30000ms, inchange) -- ${label}\n` +
      `Etats exacts au moment du timeout :\n` +
      `  ${snapshotLine(finalState, "A")}\n` +
      `  ${snapshotLine(finalState, "B")}\n` +
      `  ${snapshotLine(finalState, "C")}\n` +
      `Derniere operation connue : ${last ? `[+${last.t}ms] ${last.label}` : "aucune (timeline vide)"}\n` +
      `Chronologie complete depuis le debut du scenario :\n${formatTimeline()}`
    );
  }
  // --- fin instrumentation (declaration) -----------------------------------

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
  // CORRECTIF (diagnostic CI #26/#28) : route par l'identite REELLE de
  // chaque tache (lue dans le prompt), jamais par l'ordre d'appel -- voir
  // makeTaskRoutedRunOnce en tete de fichier. A/B n'ont aucune dependance
  // mutuelle : rien ne garantit que A soit dispatchee avant B.
  const runOnce = makeTaskRoutedRunOnce({
    initial: async () => ({ code: 0, output: proposal }),
    handlersByTitle: {
      A: [
        async (provider, prompt, tools, continueSession, options) => {
          mark("exec_A_start (runOnce simule)");
          fs.writeFileSync(path.join(options.cwd, "a.txt"), "resultat A", "utf8");
          mark("exec_A_end (runOnce simule)");
          return { code: 0, output: "ok" };
        },
      ],
      B: [
        async (provider, prompt, tools, continueSession, options) => {
          mark("exec_B_start (runOnce simule)");
          fs.writeFileSync(path.join(options.cwd, "b.txt"), "resultat B", "utf8");
          mark("exec_B_end (runOnce simule)");
          return { code: 0, output: "ok" };
        },
      ],
      C: [
        async (provider, prompt, tools, continueSession, options) => {
          mark("exec_C_start (runOnce simule)");
          const seesA = fs.existsSync(path.join(options.cwd, "a.txt"));
          const seesB = fs.existsSync(path.join(options.cwd, "b.txt"));
          assert.ok(seesA && seesB, "C doit voir A ET B des sa creation");
          fs.writeFileSync(path.join(options.cwd, "c.txt"), "resultat C", "utf8");
          mark("exec_C_end (runOnce simule)");
          return { code: 0, output: "ok" };
        },
      ],
    },
  });
  const service = createTeamService(baseDeps({ projectDir, runOnce, broadcast: onBroadcast }));
  mark("scenario_start (avant analyze)");
  const p = await service.analyze({ goal: "objectif" });
  mark("analyze_done (avant start)");
  service.start({ proposalId: p.proposalId });

  // CORRECTIF (diagnostic run CI #24) : C ne devient "ready" que lorsque
  // SES DEUX dependances ont `status === "completed"` (voir
  // taskManager.dependenciesSatisfied, qui ne regarde jamais
  // integrationStatus) — l'integration de A (operation Git reelle) et
  // l'execution de B (dispatchee dès que l'agent se libere apres A) sont
  // DEUX processus asynchrones concurrents, sans ordre garanti entre eux.
  // Attendre UNIQUEMENT integrationStatus==="integrated" de A (comme avant
  // ce correctif) pouvait observer C encore "pending" si B n'avait pas
  // fini — jamais une regression de teamService.js, seulement un signal
  // d'attente sans rapport causal direct.
  //
  // Second correctif empirique (le premier essai de ce correctif,
  // attendre explicitement "A integree ET B completed" puis RELIRE l'etat
  // separement, s'est revele LUI AUSSI intermittent : B peut s'integrer
  // ET C peut etre debloquee entre la resolution de cette attente et la
  // lecture suivante — "blocked" est par nature un etat qui peut etre
  // BREF, voir taskManager.js:236-244, "blocked" n'est jamais reconsidere
  // automatiquement MAIS unblockIntegrationDependents peut le faire sortir
  // de cet etat des que la derniere dependance s'integre). On observe donc
  // DIRECTEMENT la transition de C elle-meme comme condition d'attente —
  // jamais un signal indirect — ce qui elimine toute fenetre de lecture
  // intercalee ou la course pourrait se glisser.
  const becameBlocked = await waitUntil(() => findTaskByTitle(service.getState(), "C").status === "blocked");
  if (!becameBlocked) {
    throw new Error(timeoutDiagnostic('C n\'a jamais atteint "blocked" dans le delai attendu.'));
  }
  let state = service.getState();
  const cTask = state.tasks.find((t) => t.title === "C");
  assert.equal(cTask.status, "blocked", "C doit encore attendre l'integration de B, meme si A est deja integree et B deja terminee");
  assert.equal(
    cTask.result && cTask.result.blockedReason,
    "dependency_awaiting_integration",
    "C doit etre bloquee PRECISEMENT pour l'integration manquante d'une dependance, jamais une autre raison"
  );
  assert.equal(findTaskByTitle(state, "B").status, "completed", "C ne peut etre consideree par le planificateur que si B a REELLEMENT termine");
  assert.notEqual(findTaskByTitle(state, "B").integrationStatus, "integrated", "au moment precis ou C est bloquee, B ne doit pas encore etre integree — sinon ce n'est plus la cause reelle du blocage observe");

  const becameCompleted = await waitUntil(() => findTaskByTitle(service.getState(), "C").status === "completed");
  if (!becameCompleted) {
    throw new Error(timeoutDiagnostic('C n\'a jamais atteint "completed" apres son blocage.'));
  }
  state = service.getState();
  const a = findTaskByTitle(state, "A");
  const b = findTaskByTitle(state, "B");
  const c = findTaskByTitle(state, "C");
  assert.equal(a.integrationStatus, "integrated");
  assert.equal(b.integrationStatus, "integrated");
  assert.equal(c.status, "completed");
  assert.equal(runOnce.calls.length, 4);

  // Chemin normal (succes) : jamais d'echec ici -- visibilite uniquement,
  // pour comparer les durees reelles d'un scenario sain a un diagnostic de
  // timeout eventuel. Aucun chemin, aucun secret.
  console.log(`[diagnostic chronometre A/B/C -- succes]\n${formatTimeline()}`);
});

// --- 3bis (diagnostic run CI #24, point 5) : B encore "working" au moment
// ou A devient "integrated" -> C doit rester "pending" (jamais consideree
// par le planificateur), jamais un demarrage premature -------------------
// Force DETERMINISTIQUEMENT ce scenario via un verrou explicite
// (deferred(), deja utilise ailleurs dans ce fichier) que B attend avant de
// terminer — jamais un sleep fixe : B reste "working" exactement aussi
// longtemps que necessaire pour que l'integration REELLE de A (vraie
// operation Git) ait le temps de se terminer, puis le test libere B
// lui-meme au moment de son choix.
test("C depend de A et B : si A est integree alors que B est encore working, C reste pending (jamais un demarrage premature)", async () => {
  // --- Instrumentation TEMPORAIRE (diagnostic chronometre CI #28) ---------
  // Meme mecanisme que le scenario A/B/C precedent (performance.now() +
  // broadcast injecte, deja utilise/committe pour ce fichier) : jamais de
  // chemin ni de secret journalise -- uniquement titre de tache + champs
  // d'etat + decalage de temps relatif.
  const t0 = performance.now();
  const timeline = [];
  function mark(label) {
    timeline.push({ t: Math.round(performance.now() - t0), label });
  }
  function formatTimeline() {
    return timeline.map((e) => `  [+${e.t}ms] ${e.label}`).join("\n");
  }
  const lastSeenSignature = new Map(); // titre -> signature deja journalisee (dedoublonnage)
  function onBroadcast(msg) {
    if (!msg || msg.type !== "task-update" || !msg.task) return;
    const { title, status, worktreeStatus, integrationStatus, result } = msg.task;
    if (title !== "A2" && title !== "B2" && title !== "C2") return;
    const sig = `${status}|${worktreeStatus}|${integrationStatus}`;
    if (lastSeenSignature.get(title) === sig) return;
    lastSeenSignature.set(title, sig);
    const blockedReason = result && result.blockedReason ? ` blockedReason=${result.blockedReason}` : "";
    mark(`${title}: status=${status} worktreeStatus=${worktreeStatus} integrationStatus=${integrationStatus}${blockedReason}`);
  }
  function snapshotLine(state, title) {
    const t = findTaskByTitle(state, title);
    if (!t) return `${title}: introuvable`;
    const blockedReason = t.result && t.result.blockedReason ? t.result.blockedReason : "aucun";
    return `${title}: status=${t.status} worktreeStatus=${t.worktreeStatus} integrationStatus=${t.integrationStatus} blockedReason=${blockedReason}`;
  }
  function timeoutDiagnostic(label) {
    const finalState = service.getState();
    const last = timeline[timeline.length - 1];
    return (
      `DIAGNOSTIC TIMEOUT (30000ms, inchange) -- ${label}\n` +
      `Etats exacts au moment du timeout :\n` +
      `  ${snapshotLine(finalState, "A2")}\n` +
      `  ${snapshotLine(finalState, "B2")}\n` +
      `  ${snapshotLine(finalState, "C2")}\n` +
      `Derniere transition observee : ${last ? `[+${last.t}ms] ${last.label}` : "aucune (timeline vide)"}\n` +
      `Chronologie complete (durees relatives depuis le debut du scenario) :\n${formatTimeline()}`
    );
  }
  // --- fin instrumentation (declaration) -----------------------------------

  const projectDir = tempGitProjectDir();
  // Identifiants/titres/fichiers DELIBEREMENT distincts du scenario
  // precedent (tA/tB/tC, A/B/C, a.txt/b.txt/c.txt) : une interference
  // intermittente a ete observee empiriquement (echec non reproductible en
  // isolation, uniquement quand ce test suit immediatement l'autre
  // scenario reutilisant les memes identifiants) — jamais diagnostiquee
  // plus avant dans teamService.js, hors perimetre de ce correctif (fichier
  // de production non modifiable ici). Utiliser des identifiants distincts
  // elimine ce facteur de risque sans avoir a modifier teamService.js.
  const proposal = JSON.stringify({
    complexity: "complex",
    agents: [{ id: "a1", role: "backend", provider: "codex" }],
    tasks: [
      { id: "tA2", title: "A2", assignedAgentId: "a1", dependencies: [], files: ["a2.txt"], taskType: "create" },
      { id: "tB2", title: "B2", assignedAgentId: "a1", dependencies: [], files: ["b2.txt"], taskType: "create" },
      { id: "tC2", title: "C2", assignedAgentId: "a1", dependencies: ["tA2", "tB2"], files: ["c2.txt"], taskType: "create" },
    ],
  });
  const gate = deferred();
  // CORRECTIF (diagnostic CI #26/#28/#29) : route par l'identite REELLE de
  // chaque tache (lue dans le prompt, voir makeTaskRoutedRunOnce), JAMAIS
  // par l'ordre d'appel -- ET, en plus, ne suppose plus laquelle de A2/B2
  // sera reellement dispatchee en premier (voir makeFirstDispatchedFast
  // SecondGated ci-dessus) : auparavant, si B2 gagnait la course de
  // dispatch, elle occupait indefiniment le seul agent disponible
  // (concurrence 1) en attendant notre verrou, empechant A2 de meme
  // demarrer -- attente circulaire, reproduite dans 4/20 executions. Ici,
  // la PREMIERE des deux a etre reellement dispatchee (quelle qu'elle
  // soit) recoit toujours le comportement instantane et libere l'agent ;
  // la SECONDE (qui ne peut etre dispatchee qu'APRES, par construction du
  // seul agent) recoit le verrou -- plus aucune attente circulaire
  // possible, sans imposer le moindre ordre au planificateur reel.
  const pair = makeFirstDispatchedFastSecondGated(["A2", "B2"], {
    gate,
    onFast: async (title, options) => {
      mark(`${title}_start (PREMIERE tache reellement dispatchee -- instantane)`);
      fs.writeFileSync(path.join(options.cwd, `${title.toLowerCase()}.txt`), `resultat ${title}`, "utf8");
      mark(`${title}_end`);
    },
    onBeforeGate: async (title) => {
      mark(`${title}_start (SECONDE tache reellement dispatchee -- attend le verrou)`);
    },
    onGated: async (title, options) => {
      mark(`${title}_gate_released`);
      fs.writeFileSync(path.join(options.cwd, `${title.toLowerCase()}.txt`), `resultat ${title}`, "utf8");
      mark(`${title}_end`);
    },
  });
  const runOnce = makeTaskRoutedRunOnce({
    initial: async () => ({ code: 0, output: proposal }),
    handlersByTitle: {
      ...pair.handlersByTitle,
      C2: [
        async (provider, prompt, tools, continueSession, options) => {
          mark("exec_C2_start (runOnce simule)");
          const seesA = fs.existsSync(path.join(options.cwd, "a2.txt"));
          const seesB = fs.existsSync(path.join(options.cwd, "b2.txt"));
          assert.ok(seesA && seesB, "C2 doit voir A2 ET B2 des sa creation");
          fs.writeFileSync(path.join(options.cwd, "c2.txt"), "resultat C2", "utf8");
          mark("exec_C2_end (runOnce simule)");
          return { code: 0, output: "ok" };
        },
      ],
    },
  });
  const service = createTeamService(baseDeps({ projectDir, runOnce, broadcast: onBroadcast }));
  mark("scenario_start (avant analyze)");
  const p = await service.analyze({ goal: "objectif" });
  mark("analyze_done (avant start)");
  service.start({ proposalId: p.proposalId });

  // Synchronisation explicite (jamais une attente temporelle aveugle) :
  // observe laquelle des deux taches a REELLEMENT ete dispatchee en
  // premier -- firstTitle est affecte de facon synchrone, a l'interieur
  // meme du handler, des le premier appel reel. Ne peut jamais rester
  // bloque indefiniment : le planificateur dispatche TOUJOURS l'une des
  // deux rapidement (aucune des deux ne depend de l'autre).
  const firstPicked = await waitUntil(() => pair.getFirstTitle() !== null);
  if (!firstPicked) {
    throw new Error(timeoutDiagnostic("Aucune des deux taches A2/B2 n'a jamais ete dispatchee."));
  }
  const firstTitle = pair.getFirstTitle();
  const secondTitle = pair.getSecondTitle();
  mark(`ordre reel observe : ${firstTitle} puis ${secondTitle}`);

  // CORRECTIF (diagnostic CI #28) : les deux waitUntil ci-dessous exploitent
  // desormais explicitement leur valeur de retour -- waitUntil (voir sa
  // definition plus haut dans ce fichier) ne jette JAMAIS sur timeout, il
  // renvoie silencieusement false apres 30000ms (timeout INCHANGE) ; sans
  // cette verification, l'execution continuait silencieusement vers une
  // assertion plus bas, produisant un message d'echec trompeur qui ne
  // revelait jamais le vrai timeout. Le bloc try/finally garantit que le
  // verrou est TOUJOURS libere (et donc la tache en attente jamais laissee
  // bloquee pour de bon) meme si une attente echoue ici -- resolve() est
  // idempotent, et le finally ne masque jamais l'erreur initiale levee
  // dans le try.
  try {
    const firstIntegrated = await waitUntil(() => findTaskByTitle(service.getState(), firstTitle).integrationStatus === "integrated");
    if (!firstIntegrated) {
      throw new Error(timeoutDiagnostic(`${firstTitle} (premiere dispatchee) n'a jamais atteint integrationStatus "integrated" dans le delai attendu.`));
    }
    // Precondition du scenario, verifiee reellement (jamais supposee) : la
    // tache dispatchee en SECOND doit encore etre en cours a cet instant
    // precis, puisqu'elle attend notre verrou — si ce n'etait pas le cas,
    // ce test ne verifierait rien. Ni A2 ni B2 n'est privilegiee : c'est
    // l'ordre REEL, observe, qui determine laquelle des deux on attend ici.
    assert.equal(
      findTaskByTitle(service.getState(), secondTitle).status,
      "working",
      `precondition : ${secondTitle} (seconde dispatchee) doit encore etre en cours ici (bloquee sur le verrou), sinon ce test ne verifie plus le bon scenario`
    );
    const cTask = findTaskByTitle(service.getState(), "C2");
    assert.equal(
      cTask.status,
      "pending",
      `C2 ne doit pas encore etre consideree par le planificateur tant que ${secondTitle} n'a pas atteint completed — jamais un demarrage premature`
    );

    gate.resolve();
    const cCompleted = await waitUntil(() => findTaskByTitle(service.getState(), "C2").status === "completed");
    if (!cCompleted) {
      throw new Error(timeoutDiagnostic('C2 n\'a jamais atteint "completed" apres son blocage.'));
    }
    const state = service.getState();
    assert.equal(findTaskByTitle(state, "A2").integrationStatus, "integrated");
    assert.equal(findTaskByTitle(state, "B2").integrationStatus, "integrated");
    assert.equal(findTaskByTitle(state, "C2").status, "completed");
    assert.equal(runOnce.calls.length, 4);

    // Chemin normal (succes) : jamais d'echec ici -- visibilite uniquement.
    // Aucun chemin, aucun secret.
    console.log(`[diagnostic chronometre A2/B2/C2 -- succes, ordre reel : ${firstTitle} puis ${secondTitle}]\n${formatTimeline()}`);
  } finally {
    gate.resolve();
  }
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
  const runOnce = makeProviderRoutedRunOnce({
    claude: [
      async () => ({ code: 0, output: proposal }),
      async (provider, prompt, tools, continueSession, options) => {
        fs.writeFileSync(path.join(options.cwd, "frontend.txt"), "frontend ok", "utf8");
        return { code: 0, output: "ok" };
      },
    ],
    codex: [
      async (provider, prompt, tools, continueSession, options) => {
        fs.writeFileSync(path.join(options.cwd, "backend.txt"), "backend ok", "utf8");
        return { code: 0, output: "ok" };
      },
    ],
  });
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

// --- SEC-P0.7C : exception brute echappee d'executeTask ---------------------
//
// Reproduit le vrai boundary qui etait defectueux (audit "STUCK RUN") :
// dispatcher.schedule(...).catch(...) recevant une exception BRUTE (pas un
// {ok:false} structure) echappee d'executeTask. Avant le correctif, ce
// boundary se contentait de journaliser silencieusement — la tache restait
// "working" et le run restait "executing" pour toujours, sans echec ni
// escalade visible. N'appelle jamais un helper de recovery en isolation :
// c'est le vrai runOnce (via le mock) qui leve, exactement comme en
// production un spawn CLI/une erreur disque inattendue le ferait.
test("SEC-P0.7C : une exception brute echappee d'executeTask fait echouer la tache et converger le run, jamais un blocage silencieux en executing", async () => {
  const projectDir = tempGitProjectDir();
  const proposal = JSON.stringify({
    complexity: "simple",
    agents: [
      { id: "a1", role: "backend", provider: "codex" },
      { id: "a2", role: "frontend", provider: "claude" },
    ],
    tasks: [
      { id: "t1", title: "Backend", assignedAgentId: "a1", dependencies: [], files: ["backend.txt"], taskType: "create" },
      { id: "t2", title: "Frontend", assignedAgentId: "a2", dependencies: [], files: ["frontend.txt"], taskType: "create" },
    ],
  });
  // Route par provider (pas par ordre d'appel) : l'exception est liee de
  // facon deterministe a Backend/codex, independamment de l'ordre reel
  // d'arrivee des deux appels concurrents.
  const runOnce = makeProviderRoutedRunOnce({
    claude: [
      async () => ({ code: 0, output: proposal }),
      async (provider, prompt, tools, continueSession, options) => {
        fs.writeFileSync(path.join(options.cwd, "frontend.txt"), "frontend ok", "utf8");
        return { code: 0, output: "ok" };
      },
    ],
    codex: [
      async () => {
        throw new Error("panne simulee : exception brute inattendue");
      },
    ],
  });
  const service = createTeamService(baseDeps({ projectDir, runOnce }));
  const p = await service.analyze({ goal: "objectif" });
  service.start({ proposalId: p.proposalId });

  // La convergence est synchrone une fois l'exception recue (voir le
  // correctif) : budget deliberement court, pour que ce test echoue vite
  // si la regression (blocage en "executing") reapparait un jour.
  // Budget 30 s : la convergence attend aussi la creation de worktree et
  // l'integration Git REELLE de Frontend (~7 s mesures sous Windows), pas
  // seulement le chemin d'exception. Un vrai blocage reste detecte.
  await waitUntil(() => service.getState().run.status !== "executing", { timeoutMs: 30000 });

  const state = service.getState();
  assert.equal(state.run.status, "failed", "le run doit converger vers failed (une tache a reellement echoue), jamais rester bloque executing");

  const backend = findTaskByTitle(state, "Backend");
  assert.equal(backend.status, "failed", "la tache dont l'execution a leve une exception brute doit finir failed, jamais rester working");
  assert.ok(
    backend.result && /panne simulee/.test(backend.result.agentNotes || ""),
    "l'exception d'origine doit rester tracee dans le resultat de la tache"
  );
  assert.equal(backend.integrationStatus, "none", "aucune integration fantome pour une tache qui n'a jamais reellement complete");

  const agentA = state.agents.find((a) => a.id === backend.assignedAgentId);
  assert.ok(agentA, "l'agent assigne a Backend doit exister dans l'etat");
  assert.equal(agentA.currentTaskId, null, "l'agent ne doit jamais rester attribue a une tache dont l'execution a plante");

  // L'AUTRE tache, independante, ne doit pas etre corrompue par l'echec de
  // Backend : elle complete et s'integre normalement.
  await waitUntil(() => findTaskByTitle(service.getState(), "Frontend").integrationStatus === "integrated", { timeoutMs: 10000 });
  const frontend = findTaskByTitle(service.getState(), "Frontend");
  assert.equal(frontend.status, "completed");
  assert.equal(frontend.integrationStatus, "integrated");
  assert.equal(fs.readFileSync(path.join(projectDir, "frontend.txt"), "utf8"), "frontend ok");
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

const CHERRY_PICK_CONFLICT_CONTENTS = Object.freeze({
  Premiere: "version de la premiere tache\n",
  Seconde: "version incompatible de la seconde tache\n",
});

function removeOwnedConflictFixturePath(targetPath, expectedPrefix) {
  const resolved = path.resolve(targetPath);
  const tempRoot = path.resolve(os.tmpdir());
  assert.equal(path.dirname(resolved), tempRoot, `cleanup refuse hors de la racine temporaire : ${resolved}`);
  assert.ok(path.basename(resolved).startsWith(expectedPrefix), `cleanup refuse un chemin inattendu : ${resolved}`);
  fs.rmSync(resolved, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  assert.equal(fs.existsSync(resolved), false, `cleanup incomplet : ${resolved}`);
}

function registerConflictFixtureCleanup(t, { projectDir, worktreesRoot, stateFile }) {
  t.after(() => {
    const failures = [];
    for (const [targetPath, prefix] of [
      [worktreesRoot, "wt-integ-root-"],
      [stateFile, "wt-integ-state-"],
      [projectDir, "wt-integ-git-"],
    ]) {
      try {
        removeOwnedConflictFixturePath(targetPath, prefix);
      } catch (err) {
        failures.push(err);
      }
    }
    if (failures.length) throw new AggregateError(failures, "Echec du cleanup de la fixture cherry-pick");
  });
}

async function runRealCherryPickConflictScenario(t, { preparationFirst = null } = {}) {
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
  const taskIdByWorktree = new Map();
  const writtenContentByTaskId = new Map();
  const preparationOrder = [];
  const preparationGate = preparationFirst ? deferred() : null;
  let planningPending = true;
  let service;

  async function waitForPreparationGate() {
    let timer;
    try {
      await Promise.race([
        preparationGate.promise,
        new Promise((resolve, reject) => {
          timer = setTimeout(() => reject(new Error(`Preparation ${preparationFirst} non observee dans le delai borne`)), 10000);
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  }

  const instrumentedWorktreeService = {
    ...worktreeService,
    createWorktree: async (args) => {
      const task = service.getState().tasks.find((candidate) => candidate.id === args.taskId);
      assert.ok(task, `identite de tache introuvable pour ${args.taskId}`);
      if (preparationGate && task.title !== preparationFirst) await waitForPreparationGate();

      let created;
      try {
        created = await worktreeService.createWorktree(args);
      } finally {
        if (preparationGate && task.title === preparationFirst) preparationGate.resolve();
      }
      if (created.ok) {
        const worktreePath = path.resolve(created.worktreePath);
        taskIdByWorktree.set(worktreePath, args.taskId);
        preparationOrder.push(task.title);
      }
      return created;
    },
  };

  const runOnce = async (provider, prompt, tools, continueSession, options) => {
    if (planningPending) {
      planningPending = false;
      return { code: 0, output: proposal };
    }

    const taskId = taskIdByWorktree.get(path.resolve(options.cwd));
    assert.ok(taskId, `aucune tache associee au worktree reel ${options.cwd}`);
    const task = service.getState().tasks.find((candidate) => candidate.id === taskId);
    assert.ok(task, `tache ${taskId} absente de l'etat`);
    const content = CHERRY_PICK_CONFLICT_CONTENTS[task.title];
    assert.ok(content, `contenu de scenario absent pour ${task.title}`);
    writtenContentByTaskId.set(taskId, content);
    fs.writeFileSync(path.join(options.cwd, "shared.txt"), content, "utf8");
    return { code: 0, output: "ok" };
  };

  const deps = baseDeps({ projectDir, runOnce, worktreeService: instrumentedWorktreeService });
  registerConflictFixtureCleanup(t, {
    projectDir,
    worktreesRoot: deps.worktreesRoot,
    stateFile: deps.stateFile,
  });
  service = createTeamService(deps);
  const p = await service.analyze({ goal: "objectif" });
  service.start({ proposalId: p.proposalId });
  assert.equal(
    await waitUntil(() => service.getState().run.status === "needs_human_review"),
    true,
    "le scenario doit converger vers needs_human_review"
  );

  const state = service.getState();
  const scenarioTasks = [findTaskByTitle(state, "Premiere"), findTaskByTitle(state, "Seconde")];
  const integratedTasks = scenarioTasks.filter((task) => task.integrationStatus === "integrated");
  const conflictedTasks = scenarioTasks.filter((task) => task.integrationStatus === "conflict");
  assert.equal(integratedTasks.length, 1, "exactement une tache doit etre integree");
  assert.equal(conflictedTasks.length, 1, "exactement une tache doit etre en conflit");
  const integrated = integratedTasks[0];
  const conflicted = conflictedTasks[0];
  assert.notEqual(integrated.id, conflicted.id, "les taches integree et conflictuelle doivent etre distinctes");
  assert.ok(integrated.integratedCommit, "la tache integree doit exposer son commit main");
  assert.equal(integrated.integrationError, null);
  assert.equal(conflicted.integratedCommit, null);
  assert.equal(conflicted.integrationError.code, "CHERRY_PICK_CONFLICT");
  assert.equal(state.run.status, "needs_human_review");

  const headAfter = git(["rev-parse", "HEAD"], projectDir).stdout;
  assert.equal(headAfter, integrated.integratedCommit, "main reste exactement au commit effectivement integre");
  assert.equal(git(["rev-parse", "HEAD^"], projectDir).stdout, headBefore, "le commit integre reste directement base sur le HEAD initial");
  assert.equal(git(["status", "--porcelain"], projectDir).stdout, "", "depot principal propre apres l'abort");
  assert.equal(git(["ls-files", "--unmerged"], projectDir).stdout, "", "aucun etat de conflit ne reste dans l'index");
  const gitDir = git(["rev-parse", "--git-dir"], projectDir).stdout;
  assert.ok(!fs.existsSync(path.resolve(projectDir, gitDir, "CHERRY_PICK_HEAD")));

  const integratedContent = writtenContentByTaskId.get(integrated.id);
  const conflictedContent = writtenContentByTaskId.get(conflicted.id);
  assert.ok(integratedContent && conflictedContent, "les deux contenus doivent etre associes a leur identite de tache");
  assert.notEqual(integratedContent, conflictedContent);
  assert.equal(fs.readFileSync(path.join(projectDir, "shared.txt"), "utf8"), integratedContent);
  assert.notEqual(
    fs.readFileSync(path.join(projectDir, "shared.txt"), "utf8"),
    conflictedContent,
    "aucune modification de la tache conflictuelle ne doit fuir dans main"
  );

  assert.ok(fs.existsSync(conflicted.worktreePath), "le worktree source de la tache conflictuelle n'est jamais touche");
  assert.equal(
    fs.readFileSync(path.join(conflicted.worktreePath, "shared.txt"), "utf8"),
    conflictedContent,
    "le contenu du worktree en conflit reste exactement celui produit par l'agent"
  );
  assert.equal(git(["status", "--porcelain"], conflicted.worktreePath).stdout, "", "le worktree conflictuel reste propre apres son commit source");
  const conflictedSourceCommit = git(["rev-parse", "HEAD"], conflicted.worktreePath).stdout;
  assert.notEqual(conflictedSourceCommit, conflicted.baseCommit, "le commit source conflictuel doit toujours exister");
  assert.equal(git(["rev-parse", "HEAD^"], conflicted.worktreePath).stdout, conflicted.baseCommit);
  assert.equal(git(["cat-file", "-e", `${conflictedSourceCommit}^{commit}`], projectDir).code, 0);
  assert.equal(
    git(["merge-base", "--is-ancestor", conflictedSourceCommit, headAfter], projectDir).code,
    1,
    "le commit conflictuel ne doit pas avoir ete integre dans main"
  );

  const events = decisions.getEvents(state.run.id);
  assert.ok(events.find((e) => e.type === "integration_conflict" && e.payload.taskId === conflicted.id));
  return { integrated, conflicted, preparationOrder };
}

test("conflit reel de cherry-pick : abort restaure main EXACTEMENT, HEAD identique, aucun CHERRY_PICK_HEAD, worktree source intact", async (t) => {
  await runRealCherryPickConflictScenario(t);
});

test("fixture conflit cherry-pick : les deux ordres de preparation produisent le meme rollback correct", async (t) => {
  await t.test("Premiere termine sa preparation en premier", async (scenario) => {
    const result = await runRealCherryPickConflictScenario(scenario, { preparationFirst: "Premiere" });
    assert.equal(result.preparationOrder[0], "Premiere");
  });
  await t.test("Seconde termine sa preparation en premier", async (scenario) => {
    const result = await runRealCherryPickConflictScenario(scenario, { preparationFirst: "Seconde" });
    assert.equal(result.preparationOrder[0], "Seconde");
  });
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
  // Backend (codex, t1) et Frontend (claude, t2) n'ont AUCUNE dependance
  // entre eux : ils demarrent et appellent runOnce EN CONCURRENCE REELLE,
  // sans ordre garanti. makeQueuedRunOnce (un seul index global, consomme
  // dans l'ORDRE D'ARRIVEE REEL des appels plutot que dans l'ordre du plan)
  // est donc incorrect ici — exactement le defaut deja identifie et corrige
  // pour SEC-P0.7C plus haut dans ce fichier (voir makeProviderRoutedRunOnce :
  // "intermittent ~50% du temps sur un test par ailleurs correct"). Router
  // par provider (Backend+QA=codex, Frontend=claude) retrouve un ordre
  // deterministe sans dependre du timing reel des deux worktrees.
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
      // AUCUN 3e handler codex : si une tache de correction etait (a tort)
      // creee et dispatchee, cet appel echouerait explicitement.
    ],
  });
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

// --- 12bis : P1.5D sous-etape 1 -- une tache "interrupted" n'est JAMAIS ------
// reprise par un attemptIntegrations ulterieur declenche par une AUTRE tache
// du meme run (pas seulement verifiee juste apres le redemarrage, comme le
// test 12 ci-dessus -- ici une VRAIE deuxieme tache termine normalement
// ENSUITE et redeclenche attemptIntegrations, comme en production). Reproduit
// le worktree de la tache interrompue avec son propre commit REEL deja
// present (le crash simule a lieu juste APRES ce commit, avant le
// cherry-pick) -- la piste initialement envisagee pendant l'audit
// (commitWorktreeChanges constaterait noChanges:true et marquerait
// directement "integrated" sans jamais revalider le cherry-pick) s'est
// revelee structurellement IMPOSSIBLE une fois verifiee par le test lui-meme
// (desactivation temporaire du correctif) : inspectTaskWorktreeGitState
// classe TOUT commit present entre baseCommit et HEAD comme
// "AGENT_CREATED_COMMITS" (il ne distingue pas "l'agent a commit lui-meme"
// de "une tentative d'integration precedente, interrompue, avait deja
// commit") AVANT meme d'atteindre le controle noChanges -- donc
// commitWorktreeChanges refuse toujours avec ce code en premier.
// Consequence REELLE, verifiee empiriquement (voir le rapport) : sans le
// correctif, la tache interrompue est malgre tout reprise a l'aveugle et
// finit integrationStatus:"failed" avec un diagnostic trompeur
// ("AGENT_CREATED_COMMITS", alors qu'aucun agent n'a rien commit lui-meme --
// c'est la propre tentative d'integration interrompue d'Agent Dashboard) --
// violation de l'invariant "jamais de reprise aveugle"
// (reconcileIntegrationAfterRestart) tout autant que l'hypothese initiale,
// juste via un chemin different. Avec le correctif : la tache reste
// "interrupted", aucun second appel Git ne la concerne plus jamais.

test("P1.5D sous-etape 1 : une tache integrationStatus 'interrupted' n'est jamais reprise quand une autre tache du meme run termine ensuite (reprise aveugle reproduite : worktree deja commit)", async () => {
  const projectDir = tempGitProjectDir();
  const proposal = JSON.stringify({
    complexity: "simple",
    agents: [
      { id: "a1", role: "backend", provider: "claude" },
      { id: "a2", role: "backend", provider: "codex" },
    ],
    tasks: [
      { id: "t1", title: "Dev1", assignedAgentId: "a1", dependencies: [], files: ["out1.txt"], taskType: "create" },
      { id: "t2", title: "Dev2", assignedAgentId: "a2", dependencies: [], files: ["out2.txt"], taskType: "create" },
    ],
  });

  const realCommitWorktreeChanges = worktreeService.commitWorktreeChanges;
  const integrationHang = deferred();
  const agentHang = deferred();
  // Dev1 : le commit worktree REEL a lieu (condition necessaire pour que la
  // tache reprise a l'aveugle ait deja un commit entre baseCommit et HEAD --
  // voir le commentaire au-dessus du test), puis ne resout jamais -- simule
  // un crash juste apres ce commit, avant tout cherry-pick.
  let dev1RealCommitDone = false;
  const hangingWorktreeService = {
    ...worktreeService,
    commitWorktreeChanges: async (args) => {
      await realCommitWorktreeChanges(args);
      dev1RealCommitDone = true; // le commit reel a bien eu lieu avant le "crash" simule ci-dessous
      return integrationHang.promise;
    },
  };
  const runOnce = makeProviderRoutedRunOnce({
    claude: [
      async () => ({ code: 0, output: proposal }),
      async (provider, prompt, tools, continueSession, options) => {
        fs.writeFileSync(path.join(options.cwd, "out1.txt"), "contenu 1", "utf8");
        return { code: 0, output: "ok" };
      },
    ],
    // Dev2 ne doit PAS se terminer dans cette premiere instance (service1) --
    // il doit encore etre "working" au moment du "redemarrage", pour etre
    // relance ensuite via retryTask apres coup, comme en production.
    codex: [() => agentHang.promise],
  });

  const stateFile = tempStateFile();
  const worktreesRoot = tempWorktreesRoot(); // explicitement partage avec service2 (le "redemarrage"), comme stateFile/projectDir
  const service = createTeamService(baseDeps({ projectDir, runOnce, stateFile, worktreesRoot, worktreeService: hangingWorktreeService }));
  const p = await service.analyze({ goal: "objectif" });
  service.start({ proposalId: p.proposalId });

  await waitUntil(() => findTaskByTitle(service.getState(), "Dev1").integrationStatus === "integrating");
  await waitUntil(() => dev1RealCommitDone);
  await waitUntil(() => findTaskByTitle(service.getState(), "Dev2").status === "working");

  const dev1Before = findTaskByTitle(service.getState(), "Dev1");
  const dev1WorktreePath = dev1Before.worktreePath;
  assert.ok(fs.existsSync(dev1WorktreePath));
  // Preuve directe que le commit reel a bien eu lieu sur disque avant le
  // "crash" simule (condition du scenario dangereux) : 2 commits (initial +
  // celui de l'integration), rien de non commite.
  assert.equal(git(["log", "--oneline"], dev1WorktreePath).stdout.split("\n").length, 2);
  assert.equal(git(["status", "--porcelain"], dev1WorktreePath).stdout, "");
  const dev1CommitSha = git(["rev-parse", "HEAD"], dev1WorktreePath).stdout;

  // "Redemarrage" : nouvelle instance sur le MEME stateFile, VRAI
  // worktreeService mais instrumente pour observer chaque appel reel de
  // commitWorktreeChanges/cherryPickIntoMain (jamais mocke pour Dev2, dont
  // l'integration doit progresser normalement -- seulement observe).
  const commitCalls = [];
  const cherryPickCalls = [];
  const trackingWorktreeService = {
    ...worktreeService,
    commitWorktreeChanges: async (args) => {
      commitCalls.push(args);
      return worktreeService.commitWorktreeChanges(args);
    },
    cherryPickIntoMain: async (args) => {
      cherryPickCalls.push(args);
      return worktreeService.cherryPickIntoMain(args);
    },
  };
  const retryRunOnce = makeQueuedRunOnce([
    async (provider, prompt, tools, continueSession, options) => {
      fs.writeFileSync(path.join(options.cwd, "out2.txt"), "contenu 2", "utf8");
      return { code: 0, output: "ok" };
    },
  ]);
  const service2 = createTeamService(
    baseDeps({ projectDir, runOnce: retryRunOnce, stateFile, worktreesRoot, worktreeService: trackingWorktreeService })
  );
  service2.init();

  const afterInit = service2.getState();
  const dev1AfterInit = findTaskByTitle(afterInit, "Dev1");
  const dev2AfterInit = findTaskByTitle(afterInit, "Dev2");
  assert.equal(dev1AfterInit.integrationStatus, "interrupted", "Dev1 doit etre marquee interrompue par la reconciliation au redemarrage");
  assert.ok(dev1AfterInit.integrationError && dev1AfterInit.integrationError.code === "INTERRUPTED_BY_RESTART");
  assert.equal(dev2AfterInit.status, "failed", "Dev2 etait 'working' au redemarrage : force-failed par reconcileAfterRestart");

  // Etape 2 du scenario demande : une AUTRE tache du meme run (Dev2) termine
  // ensuite normalement, via le chemin de reprise reel (retryTask), et
  // redeclenche attemptIntegrations comme le ferait executeTask en
  // production -- jamais un appel direct/artificiel a attemptIntegrations.
  const retried = service2.retryTask({ taskId: dev2AfterInit.id });
  assert.ok(retried);
  await waitUntil(() => findTaskByTitle(service2.getState(), "Dev2").integrationStatus === "integrated");

  const finalState = service2.getState();
  const dev1Final = findTaskByTitle(finalState, "Dev1");
  const dev2Final = findTaskByTitle(finalState, "Dev2");

  // 3 + 6 : la tache interrompue n'est jamais reprise, jamais transformee en
  // "integrated" -- reste exactement dans l'etat laisse par la reconciliation
  // au redemarrage, y compris cote persistance disque.
  assert.equal(dev1Final.integrationStatus, "interrupted", "Dev1 ne doit jamais redevenir candidate a l'integration");
  assert.notEqual(dev1Final.integrationStatus, "integrated");
  assert.equal(dev1Final.integratedCommit, null);
  assert.ok(!dev1Final.integratedAt, "Dev1 ne doit jamais avoir de date d'integration");
  const onDiskFinal = JSON.parse(fs.readFileSync(stateFile, "utf8"));
  const dev1Persisted = onDiskFinal.tasks.find((t) => t.title === "Dev1");
  assert.equal(dev1Persisted.integrationStatus, "interrupted", "la persistance disque ne doit jamais non plus montrer Dev1 integree");

  // 4 : commitWorktreeChanges n'est jamais rappelee pour le worktree de Dev1
  // depuis le redemarrage (seul l'appel legitime pour Dev2 doit exister).
  assert.ok(
    !commitCalls.some((c) => c.worktreePath === dev1WorktreePath),
    "commitWorktreeChanges ne doit jamais etre rappelee pour le worktree de la tache interrompue"
  );
  assert.ok(commitCalls.some((c) => c.worktreePath === dev2Final.worktreePath), "l'appel legitime pour Dev2 doit, lui, avoir eu lieu");

  // 5 : aucun cherryPickIntoMain n'est jamais lance pour le commit de Dev1.
  assert.ok(
    !cherryPickCalls.some((c) => c.commitSha === dev1CommitSha),
    "cherryPickIntoMain ne doit jamais etre lance pour le commit de la tache interrompue"
  );
  assert.equal(cherryPickCalls.length, 1, "un seul cherry-pick doit avoir eu lieu depuis le redemarrage (celui de Dev2)");
  assert.ok(dev2Final.integratedCommit, "Dev2 doit, lui, avoir ete reellement integre (nouveau HEAD sur main)");

  // Preuve finale independante du depot principal lui-meme : seul le
  // contenu de Dev2 y est present, jamais celui de Dev1.
  assert.ok(!fs.existsSync(path.join(projectDir, "out1.txt")), "le contenu de la tache interrompue ne doit jamais atteindre le depot principal");
  assert.ok(fs.existsSync(path.join(projectDir, "out2.txt")), "le contenu de Dev2 doit, lui, avoir ete integre normalement");
});

// --- 12ter : P1.5D sous-etape 2 -- expectedBranch -----------------------------
// Capture de la branche REELLE du depot principal au moment de la creation du
// worktree (teamService.prepareTaskWorktree <- worktreeService.createWorktree
// <- inspectRepository), persistee sur la tache (task.expectedBranch), puis
// transmise a inspectMainIntegrationState/cherryPickIntoMain au moment de
// l'integration (teamService.integrateOneTask). Les primitives elles-memes
// (deja testees dans test/worktreeService.test.js) ne sont pas re-testees
// ici -- seulement que teamService les appelle reellement avec cette valeur.

test("P1.5D sous-etape 2 (positif) : expectedBranch capturee a la creation, persistee sur la tache, integration normale quand la branche principale n'a pas change", async () => {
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
      return { code: 0, output: "ok" };
    },
  ]);
  const stateFile = tempStateFile();
  const service = createTeamService(baseDeps({ projectDir, runOnce, stateFile }));
  const p = await service.analyze({ goal: "objectif" });
  service.start({ proposalId: p.proposalId });

  await waitUntil(() => findTaskByTitle(service.getState(), "Dev").worktreeStatus === "ready");
  const afterCreate = findTaskByTitle(service.getState(), "Dev");
  assert.equal(afterCreate.expectedBranch, "master", "la branche reelle du depot principal doit etre capturee a la creation du worktree");

  await waitUntil(() => findTaskByTitle(service.getState(), "Dev").integrationStatus === "integrated");
  const final = findTaskByTitle(service.getState(), "Dev");
  assert.equal(final.expectedBranch, "master", "expectedBranch n'est jamais rededuite/modifiee apres coup");
  assert.equal(final.integrationStatus, "integrated");
  assert.ok(final.integratedCommit);
  assert.ok(fs.existsSync(path.join(projectDir, "out.txt")), "le changement doit reellement atteindre le depot principal");
});

test("P1.5D sous-etape 2 (persistance) : expectedBranch survit a un redemarrage, avant toute tentative d'integration", async () => {
  const projectDir = tempGitProjectDir();
  const proposal = JSON.stringify({
    complexity: "simple",
    agents: [{ id: "a1", role: "backend", provider: "codex" }],
    tasks: [{ id: "t1", title: "Dev", assignedAgentId: "a1", dependencies: [], files: ["out.txt"], taskType: "create" }],
  });
  // L'agent ne termine jamais dans cette premiere instance -- seule la
  // creation du worktree (donc la capture d'expectedBranch) doit avoir eu
  // lieu avant le "redemarrage" simule ci-dessous.
  const agentHang = deferred();
  const runOnce = makeQueuedRunOnce([async () => ({ code: 0, output: proposal }), () => agentHang.promise]);
  const stateFile = tempStateFile();
  const worktreesRoot = tempWorktreesRoot();
  const service = createTeamService(baseDeps({ projectDir, runOnce, stateFile, worktreesRoot }));
  const p = await service.analyze({ goal: "objectif" });
  service.start({ proposalId: p.proposalId });

  await waitUntil(() => findTaskByTitle(service.getState(), "Dev").worktreeStatus === "ready");
  const beforeRestart = findTaskByTitle(service.getState(), "Dev");
  assert.equal(beforeRestart.expectedBranch, "master");

  const onDiskBeforeRestart = JSON.parse(fs.readFileSync(stateFile, "utf8"));
  assert.equal(onDiskBeforeRestart.tasks.find((t) => t.title === "Dev").expectedBranch, "master", "expectedBranch doit deja etre sur le disque, pas seulement en memoire");

  // "Redemarrage" : nouvelle instance sur le MEME stateFile.
  const service2 = createTeamService(baseDeps({ projectDir, runOnce: makeQueuedRunOnce([]), stateFile, worktreesRoot }));
  service2.init();
  const afterRestart = findTaskByTitle(service2.getState(), "Dev");
  assert.equal(afterRestart.expectedBranch, "master", "expectedBranch doit survivre intacte au redemarrage (round-trip JSON fidele)");
});

test("P1.5D sous-etape 2 (negatif) : branche principale changee entre le commit worktree et le cherry-pick -> UNEXPECTED_BRANCH, aucun cherry-pick, aucune fuite sur la mauvaise branche", async () => {
  const projectDir = tempGitProjectDir();
  const proposal = JSON.stringify({
    complexity: "simple",
    agents: [{ id: "a1", role: "backend", provider: "codex" }],
    tasks: [{ id: "t1", title: "Dev", assignedAgentId: "a1", dependencies: [], files: ["out.txt"], taskType: "create" }],
  });

  const realCommitWorktreeChanges = worktreeService.commitWorktreeChanges;
  const commitHang = deferred();
  let dev1RealCommitDone = false;
  // Le commit worktree REEL a lieu normalement (expectedBranch a deja ete
  // capturee avant meme ce point, a la creation du worktree) -- seule la
  // suite d'integrateOneTask (inspectMainIntegrationState puis
  // cherryPickIntoMain) est retardee, le temps de changer reellement de
  // branche sur le depot principal. Jamais de "crash"/redemarrage simule ici
  // -- un changement de branche concurrent n'a pas besoin d'un crash pour se
  // produire.
  const hangingWorktreeService = {
    ...worktreeService,
    commitWorktreeChanges: async (args) => {
      const result = await realCommitWorktreeChanges(args);
      dev1RealCommitDone = true;
      await commitHang.promise;
      return result;
    },
  };
  const cherryPickCalls = [];
  const trackedHangingWorktreeService = {
    ...hangingWorktreeService,
    cherryPickIntoMain: async (args) => {
      cherryPickCalls.push(args);
      return worktreeService.cherryPickIntoMain(args);
    },
  };
  const runOnce = makeQueuedRunOnce([
    async () => ({ code: 0, output: proposal }),
    async (provider, prompt, tools, continueSession, options) => {
      fs.writeFileSync(path.join(options.cwd, "out.txt"), "contenu", "utf8");
      return { code: 0, output: "ok" };
    },
  ]);
  const stateFile = tempStateFile();
  const service = createTeamService(baseDeps({ projectDir, runOnce, stateFile, worktreeService: trackedHangingWorktreeService }));
  const p = await service.analyze({ goal: "objectif" });
  service.start({ proposalId: p.proposalId });

  await waitUntil(() => findTaskByTitle(service.getState(), "Dev").worktreeStatus === "ready");
  assert.equal(findTaskByTitle(service.getState(), "Dev").expectedBranch, "master");
  await waitUntil(() => dev1RealCommitDone);

  const taskCommitSha = findTaskByTitle(service.getState(), "Dev");
  const devWorktreePath = taskCommitSha.worktreePath;
  const devCommitSha = git(["rev-parse", "HEAD"], devWorktreePath).stdout;

  // Changement REEL de branche sur le depot principal, pendant que
  // l'integration de "Dev" est en vol (commit worktree deja fait, cherry-pick
  // pas encore tente).
  git(["checkout", "-qb", "autre-branche"], projectDir);
  assert.equal(git(["symbolic-ref", "--short", "HEAD"], projectDir).stdout, "autre-branche");

  commitHang.resolve();
  await waitUntil(() => findTaskByTitle(service.getState(), "Dev").integrationStatus === "failed");

  const final = findTaskByTitle(service.getState(), "Dev");
  assert.equal(final.integrationStatus, "failed");
  assert.equal(final.integrationError && final.integrationError.code, "UNEXPECTED_BRANCH");
  assert.ok(final.integrationError.expectedBranch, "branche attendue exposee pour le diagnostic");
  assert.notEqual(final.integrationError.actualBranch, final.integrationError.expectedBranch);
  assert.match(final.integrationError.message, /au lieu de/, "message lisible, pas un code opaque");
  assert.equal(final.integratedCommit, null, "jamais marquee integree");
  assert.equal(cherryPickCalls.length, 0, "cherryPickIntoMain ne doit jamais etre appelee : le refus a lieu avant, dans inspectMainIntegrationState");

  // Preuve independante du depot principal lui-meme : le changement de la
  // tache n'a atteint NI la branche attendue (jamais rebasculee dessus) NI
  // "autre-branche" (aucun cherry-pick n'a jamais ete tente).
  assert.ok(!fs.existsSync(path.join(projectDir, "out.txt")), "le contenu de la tache ne doit jamais atteindre le depot principal, sur aucune branche");
  assert.equal(git(["log", "--oneline", "autre-branche"], projectDir).stdout.split("\n").length, 1, "autre-branche ne contient que son commit initial, rien de plus");
  assert.equal(git(["status", "--porcelain"], projectDir).stdout, "", "le depot principal reste propre, aucune operation Git destructive/partielle");

  // Le commit de la tache, lui, reste intact dans son propre worktree --
  // jamais perdu, pret a etre integre plus tard une fois le depot principal
  // remis sur la bonne branche par un humain.
  assert.equal(git(["rev-parse", "HEAD"], devWorktreePath).stdout, devCommitSha);
});

// --- 12quater : P1.5D sous-etape 3 -- recovery intelligent au redemarrage ----
// Toutes ces tests pilotent un VRAI redemarrage (nouvelle instance
// createTeamService sur le MEME stateFile) puis appellent
// recoverStartupState() (jamais init() seul, qui ne tente aucun recovery
// Git par defaut -- voir orchestrator/teamService.js). Aucun mock de
// worktreeService n'est utilise cote service2 : le recovery tourne contre
// de VRAIES commandes Git.

test("P1.5D sous-etape 3 : crash avant tout cherry-pick (metadonnees deja persistees) -> RECOVERY_NOT_PRESENT au redemarrage, aucun cherry-pick tente", async () => {
  const projectDir = tempGitProjectDir();
  const proposal = JSON.stringify({
    complexity: "simple",
    agents: [{ id: "a1", role: "backend", provider: "codex" }],
    tasks: [{ id: "t1", title: "Dev", assignedAgentId: "a1", dependencies: [], files: ["out.txt"], taskType: "create" }],
  });
  const cherryPickHang = deferred();
  const hangingWorktreeService = {
    ...worktreeService,
    cherryPickIntoMain: () => cherryPickHang.promise, // jamais appelee reellement
  };
  const runOnce = makeQueuedRunOnce([
    async () => ({ code: 0, output: proposal }),
    async (provider, prompt, tools, continueSession, options) => {
      fs.writeFileSync(path.join(options.cwd, "out.txt"), "contenu", "utf8");
      return { code: 0, output: "ok" };
    },
  ]);
  const stateFile = tempStateFile();
  const worktreesRoot = tempWorktreesRoot();
  const service = createTeamService(baseDeps({ projectDir, runOnce, stateFile, worktreesRoot, worktreeService: hangingWorktreeService }));
  const p = await service.analyze({ goal: "objectif" });
  service.start({ proposalId: p.proposalId });
  await waitUntil(() => !!findTaskByTitle(service.getState(), "Dev")?.integrationPreHead);

  const before = findTaskByTitle(service.getState(), "Dev");
  assert.ok(before.integrationSourceCommit, "integrationSourceCommit doit deja etre persiste");
  assert.ok(before.integrationPreHead, "integrationPreHead doit deja etre persiste");

  const cherryPickCalls = [];
  const trackingWorktreeService = {
    ...worktreeService,
    cherryPickIntoMain: async (args) => {
      cherryPickCalls.push(args);
      return worktreeService.cherryPickIntoMain(args);
    },
  };
  const service2 = createTeamService(baseDeps({ projectDir, runOnce: makeQueuedRunOnce([]), stateFile, worktreesRoot, worktreeService: trackingWorktreeService }));
  await service2.recoverStartupState();

  const after = findTaskByTitle(service2.getState(), "Dev");
  assert.equal(after.integrationStatus, "interrupted");
  assert.equal(after.integrationError.code, "RECOVERY_NOT_PRESENT");
  assert.equal(cherryPickCalls.length, 0, "aucun cherry-pick ne doit jamais etre tente pendant le recovery lui-meme");
  assert.ok(!fs.existsSync(path.join(projectDir, "out.txt")));
  assert.equal(service2.getState().run.status, "needs_human_review");
});

test("P1.5D sous-etape 3 : crash juste apres un cherry-pick -x reellement reussi, avant la persistance de integrationStatus:integrated -> reconnu et restaure, aucun second cherry-pick, le run se conclut normalement", async () => {
  const projectDir = tempGitProjectDir();
  const proposal = JSON.stringify({
    complexity: "simple",
    agents: [{ id: "a1", role: "backend", provider: "codex" }],
    tasks: [{ id: "t1", title: "Dev", assignedAgentId: "a1", dependencies: [], files: ["out.txt"], taskType: "create" }],
  });
  const afterSuccessHang = deferred();
  let realCherryPickDone = false;
  let realNewHead = null;
  const hangingWorktreeService = {
    ...worktreeService,
    cherryPickIntoMain: async (args) => {
      const result = await worktreeService.cherryPickIntoMain(args); // VRAI cherry-pick, reussit reellement sur disque
      realCherryPickDone = true;
      realNewHead = result.ok ? result.newHead : null;
      await afterSuccessHang.promise; // puis ne resout jamais : simule le crash juste apres le succes
      return result;
    },
  };
  const runOnce = makeQueuedRunOnce([
    async () => ({ code: 0, output: proposal }),
    async (provider, prompt, tools, continueSession, options) => {
      fs.writeFileSync(path.join(options.cwd, "out.txt"), "contenu", "utf8");
      return { code: 0, output: "ok" };
    },
  ]);
  const stateFile = tempStateFile();
  const worktreesRoot = tempWorktreesRoot();
  const service = createTeamService(baseDeps({ projectDir, runOnce, stateFile, worktreesRoot, worktreeService: hangingWorktreeService }));
  const p = await service.analyze({ goal: "objectif" });
  service.start({ proposalId: p.proposalId });
  await waitUntil(() => realCherryPickDone);
  assert.ok(realNewHead);
  assert.ok(fs.existsSync(path.join(projectDir, "out.txt")), "le cherry-pick reel a bien deja eu lieu sur disque avant le 'crash'");
  // L'etat en memoire du PREMIER service n'a jamais pu passer "integrated"
  // (le wrapper hang avant le retour a integrateOneTask) -- verifie sur
  // disque, pas seulement en memoire.
  const onDiskBeforeRestart = JSON.parse(fs.readFileSync(stateFile, "utf8"));
  assert.equal(onDiskBeforeRestart.tasks.find((t) => t.title === "Dev").integrationStatus, "integrating");

  const cherryPickCalls = [];
  const trackingWorktreeService = {
    ...worktreeService,
    cherryPickIntoMain: async (args) => {
      cherryPickCalls.push(args);
      return worktreeService.cherryPickIntoMain(args);
    },
  };
  const service2 = createTeamService(baseDeps({ projectDir, runOnce: makeQueuedRunOnce([]), stateFile, worktreesRoot, worktreeService: trackingWorktreeService }));
  await service2.recoverStartupState();

  const after = findTaskByTitle(service2.getState(), "Dev");
  assert.equal(after.integrationStatus, "integrated");
  assert.equal(after.integratedCommit, realNewHead);
  assert.ok(after.integratedAt);
  assert.equal(after.integrationError, null);
  assert.equal(cherryPickCalls.length, 0, "aucun second cherry-pick ne doit jamais etre tente pendant le recovery");
  // Un seul commit de cherry-pick sur main : initial + celui deja reellement
  // cree AVANT le crash (jamais un doublon).
  assert.equal(git(["log", "--oneline", "master"], projectDir).stdout.split("\n").length, 2);
  // Le run n'a plus rien d'autre en vol : doit pouvoir conclure normalement
  // (pas rester "executing" pour toujours faute d'un maybeFinishRun jamais
  // rappele apres un recovery reussi).
  assert.equal(service2.getState().run.status, "done");
});

test("P1.5D sous-etape 3 : conflit reel laisse CHERRY_PICK_HEAD par le crash (avant meme l'abort automatique) -> ambigu au redemarrage, aucune recuperation ni abort automatique", async () => {
  const projectDir = tempGitProjectDirWithFile("shared.txt", "original\n");
  const proposal = JSON.stringify({
    complexity: "simple",
    agents: [{ id: "a1", role: "backend", provider: "codex" }],
    tasks: [{ id: "t1", title: "Dev", assignedAgentId: "a1", dependencies: [], files: ["shared.txt"], taskType: "modify" }],
  });
  const realCommitWorktreeChanges = worktreeService.commitWorktreeChanges;
  const commitHang = deferred();
  let committed = false;
  const cherryPickHang = deferred();
  let conflictSeen = false;
  const hangingWorktreeService = {
    ...worktreeService,
    commitWorktreeChanges: async (args) => {
      const result = await realCommitWorktreeChanges(args);
      committed = true;
      await commitHang.promise;
      return result;
    },
    cherryPickIntoMain: async (args) => {
      const result = await worktreeService.cherryPickIntoMain(args); // VRAI cherry-pick, resulte en conflit reel
      if (!result.ok && result.code === "CHERRY_PICK_CONFLICT") {
        conflictSeen = true;
        await cherryPickHang.promise; // ne resout jamais : handleCherryPickFailure (son abort automatique) jamais atteint
      }
      return result;
    },
  };
  const runOnce = makeQueuedRunOnce([
    async () => ({ code: 0, output: proposal }),
    async (provider, prompt, tools, continueSession, options) => {
      fs.writeFileSync(path.join(options.cwd, "shared.txt"), "version worktree\n", "utf8");
      return { code: 0, output: "ok" };
    },
  ]);
  const stateFile = tempStateFile();
  const worktreesRoot = tempWorktreesRoot();
  const service = createTeamService(baseDeps({ projectDir, runOnce, stateFile, worktreesRoot, worktreeService: hangingWorktreeService }));
  const p = await service.analyze({ goal: "objectif" });
  service.start({ proposalId: p.proposalId });
  await waitUntil(() => committed);

  // Modification reellement conflictuelle du MEME fichier sur main, pendant
  // que l'integration de "Dev" est en vol.
  fs.writeFileSync(path.join(projectDir, "shared.txt"), "version main conflictuelle\n", "utf8");
  git(["commit", "-qam", "modification conflictuelle sur main"], projectDir);
  commitHang.resolve();

  await waitUntil(() => conflictSeen);
  const gitDirRes = git(["rev-parse", "--git-dir"], projectDir);
  const gitDir = path.resolve(projectDir, gitDirRes.stdout);
  assert.ok(fs.existsSync(path.join(gitDir, "CHERRY_PICK_HEAD")), "le conflit reel doit vraiment laisser CHERRY_PICK_HEAD avant le 'crash'");

  const service2 = createTeamService(baseDeps({ projectDir, runOnce: makeQueuedRunOnce([]), stateFile, worktreesRoot }));
  await service2.recoverStartupState();

  const after = findTaskByTitle(service2.getState(), "Dev");
  assert.equal(after.integrationStatus, "interrupted");
  assert.equal(after.integrationError.code, "CHERRY_PICK_IN_PROGRESS");
  assert.ok(fs.existsSync(path.join(gitDir, "CHERRY_PICK_HEAD")), "le recovery ne doit JAMAIS tenter d'abort automatique lui-meme");
  assert.equal(service2.getState().run.status, "needs_human_review");
});

test("P1.5D sous-etape 3 : mauvaise branche au redemarrage -> ambigu, aucune recuperation automatique", async () => {
  const projectDir = tempGitProjectDir();
  const proposal = JSON.stringify({
    complexity: "simple",
    agents: [{ id: "a1", role: "backend", provider: "codex" }],
    tasks: [{ id: "t1", title: "Dev", assignedAgentId: "a1", dependencies: [], files: ["out.txt"], taskType: "create" }],
  });
  const cherryPickHang = deferred();
  const hangingWorktreeService = { ...worktreeService, cherryPickIntoMain: () => cherryPickHang.promise };
  const runOnce = makeQueuedRunOnce([
    async () => ({ code: 0, output: proposal }),
    async (provider, prompt, tools, continueSession, options) => {
      fs.writeFileSync(path.join(options.cwd, "out.txt"), "contenu", "utf8");
      return { code: 0, output: "ok" };
    },
  ]);
  const stateFile = tempStateFile();
  const worktreesRoot = tempWorktreesRoot();
  const service = createTeamService(baseDeps({ projectDir, runOnce, stateFile, worktreesRoot, worktreeService: hangingWorktreeService }));
  const p = await service.analyze({ goal: "objectif" });
  service.start({ proposalId: p.proposalId });
  await waitUntil(() => !!findTaskByTitle(service.getState(), "Dev")?.integrationPreHead);

  git(["checkout", "-qb", "autre-branche"], projectDir);

  const service2 = createTeamService(baseDeps({ projectDir, runOnce: makeQueuedRunOnce([]), stateFile, worktreesRoot }));
  await service2.recoverStartupState();

  const after = findTaskByTitle(service2.getState(), "Dev");
  assert.equal(after.integrationStatus, "interrupted");
  assert.equal(after.integrationError.code, "UNEXPECTED_BRANCH");
  assert.equal(service2.getState().run.status, "needs_human_review");
});

test("P1.5D sous-etape 3 : integrationPreHead n'est plus ancetre de HEAD apres reset/reecriture -> RECOVERY_AMBIGUOUS_HISTORY, aucune recuperation automatique", async () => {
  const projectDir = tempGitProjectDirWithFile("seed.txt", "seed\n");
  const proposal = JSON.stringify({
    complexity: "simple",
    agents: [{ id: "a1", role: "backend", provider: "codex" }],
    tasks: [{ id: "t1", title: "Dev", assignedAgentId: "a1", dependencies: [], files: ["out.txt"], taskType: "create" }],
  });
  const cherryPickHang = deferred();
  const hangingWorktreeService = { ...worktreeService, cherryPickIntoMain: () => cherryPickHang.promise };
  const runOnce = makeQueuedRunOnce([
    async () => ({ code: 0, output: proposal }),
    async (provider, prompt, tools, continueSession, options) => {
      fs.writeFileSync(path.join(options.cwd, "out.txt"), "contenu", "utf8");
      return { code: 0, output: "ok" };
    },
  ]);
  const stateFile = tempStateFile();
  const worktreesRoot = tempWorktreesRoot();
  const service = createTeamService(baseDeps({ projectDir, runOnce, stateFile, worktreesRoot, worktreeService: hangingWorktreeService }));
  const p = await service.analyze({ goal: "objectif" });
  service.start({ proposalId: p.proposalId });
  await waitUntil(() => !!findTaskByTitle(service.getState(), "Dev")?.integrationPreHead);
  const preHead = findTaskByTitle(service.getState(), "Dev").integrationPreHead;
  assert.equal(preHead, git(["rev-parse", "HEAD"], projectDir).stdout);

  // Reecriture reelle de l'historique : integrationPreHead n'est plus un
  // ancetre du HEAD courant (jamais simplement "HEAD a avance").
  git(["reset", "--hard", "HEAD~1"], projectDir);
  assert.equal(
    git(["merge-base", "--is-ancestor", preHead, "HEAD"], projectDir).code,
    1,
    "verifie directement que l'ancetrage est reellement rompu avant de tester le recovery"
  );

  const service2 = createTeamService(baseDeps({ projectDir, runOnce: makeQueuedRunOnce([]), stateFile, worktreesRoot }));
  await service2.recoverStartupState();

  const after = findTaskByTitle(service2.getState(), "Dev");
  assert.equal(after.integrationStatus, "interrupted");
  assert.equal(after.integrationError.code, "RECOVERY_AMBIGUOUS_HISTORY");
});

test("P1.5D sous-etape 3 : commit etranger sur main apres le crash, sans notre provenance -> RECOVERY_NOT_PRESENT, jamais integrated", async () => {
  const projectDir = tempGitProjectDir();
  const proposal = JSON.stringify({
    complexity: "simple",
    agents: [{ id: "a1", role: "backend", provider: "codex" }],
    tasks: [{ id: "t1", title: "Dev", assignedAgentId: "a1", dependencies: [], files: ["out.txt"], taskType: "create" }],
  });
  const cherryPickHang = deferred();
  const hangingWorktreeService = { ...worktreeService, cherryPickIntoMain: () => cherryPickHang.promise };
  const runOnce = makeQueuedRunOnce([
    async () => ({ code: 0, output: proposal }),
    async (provider, prompt, tools, continueSession, options) => {
      fs.writeFileSync(path.join(options.cwd, "out.txt"), "contenu", "utf8");
      return { code: 0, output: "ok" };
    },
  ]);
  const stateFile = tempStateFile();
  const worktreesRoot = tempWorktreesRoot();
  const service = createTeamService(baseDeps({ projectDir, runOnce, stateFile, worktreesRoot, worktreeService: hangingWorktreeService }));
  const p = await service.analyze({ goal: "objectif" });
  service.start({ proposalId: p.proposalId });
  await waitUntil(() => !!findTaskByTitle(service.getState(), "Dev")?.integrationPreHead);

  fs.writeFileSync(path.join(projectDir, "sans-rapport.txt"), "autre chose", "utf8");
  git(["add", "."], projectDir);
  git(["commit", "-qm", "commit humain sans rapport, survenu pendant le crash"], projectDir);

  const service2 = createTeamService(baseDeps({ projectDir, runOnce: makeQueuedRunOnce([]), stateFile, worktreesRoot }));
  await service2.recoverStartupState();

  const after = findTaskByTitle(service2.getState(), "Dev");
  assert.equal(after.integrationStatus, "interrupted");
  assert.equal(after.integrationError.code, "RECOVERY_NOT_PRESENT");
  assert.ok(!fs.existsSync(path.join(projectDir, "out.txt")));
});

test("P1.5D sous-etape 3 : etat legacy sans metadonnees de recovery (crash avant meme leur ecriture) -> conservateur, RECOVERY_METADATA_MISSING, interrupted + escalade", async () => {
  const projectDir = tempGitProjectDir();
  const proposal = JSON.stringify({
    complexity: "simple",
    agents: [{ id: "a1", role: "backend", provider: "codex" }],
    tasks: [{ id: "t1", title: "Dev", assignedAgentId: "a1", dependencies: [], files: ["out.txt"], taskType: "create" }],
  });
  const hang = deferred();
  const hangingWorktreeService = {
    ...worktreeService,
    commitWorktreeChanges: () => hang.promise, // ne resout jamais, meme pas un vrai commit : integrationSourceCommit n'est donc jamais fixe
  };
  const runOnce = makeQueuedRunOnce([
    async () => ({ code: 0, output: proposal }),
    async (provider, prompt, tools, continueSession, options) => {
      fs.writeFileSync(path.join(options.cwd, "out.txt"), "contenu", "utf8");
      return { code: 0, output: "ok" };
    },
  ]);
  const stateFile = tempStateFile();
  const worktreesRoot = tempWorktreesRoot();
  const service = createTeamService(baseDeps({ projectDir, runOnce, stateFile, worktreesRoot, worktreeService: hangingWorktreeService }));
  const p = await service.analyze({ goal: "objectif" });
  service.start({ proposalId: p.proposalId });
  await waitUntil(() => findTaskByTitle(service.getState(), "Dev")?.integrationStatus === "integrating");
  assert.equal(findTaskByTitle(service.getState(), "Dev").integrationSourceCommit, null);
  assert.equal(findTaskByTitle(service.getState(), "Dev").integrationPreHead, null);

  const service2 = createTeamService(baseDeps({ projectDir, runOnce: makeQueuedRunOnce([]), stateFile, worktreesRoot }));
  await service2.recoverStartupState();

  const after = findTaskByTitle(service2.getState(), "Dev");
  assert.equal(after.integrationStatus, "interrupted");
  assert.equal(after.integrationError.code, "RECOVERY_METADATA_MISSING");
  assert.equal(service2.getState().run.status, "needs_human_review");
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

  service.stopAll({ requestId: "stop-1" }).catch(() => {});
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
  service.stopAll({ requestId: "stop-mid-integration" }).catch(() => {});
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
