// test/stopAllShutdown.test.js — SEC-P0.7C : "Verified Stop-All + Electron
// shutdown". Exerce les VRAIES implementations de production directement —
// orchestrator/executionOwnership.js, orchestrator/teamService.js
// (createTeamService().stopAll), orchestrator/processTree.js (vrai harnais
// Windows Job Object, vrais cmd.exe/ping.exe) et
// orchestrator/shutdownCoordinator.js (coordinateur d'arret Electron,
// extrait dans un module production independamment testable) — JAMAIS un
// second miroir manuscrit de cette logique de securite (voir la revue
// independante SEC-P0.7B-FIX1, qui a prouve qu'un miroir peut faire passer
// une suite entiere alors que le vrai code contient un defaut reel).
//
// Les scenarios de securite critiques (Stop-All sur de vrais arbres,
// HARNESS_LOST, STOP_TIMEOUT, isolation provider/bystander) utilisent de
// vrais processus Windows — jamais uniquement des doubles. Les scenarios
// specifiques a Electron (K-N) utilisent le VRAI shutdownCoordinator avec
// des callbacks stopAllChildren/closeServer/quit injectes (jamais le module
// "electron" lui-meme, indisponible hors de l'application empaquetee) —
// mais quand meme relies, pour K/L, a un VRAI teamService.stopAll sur de
// vrais processus, pour ne pas se contenter de doubles bout en bout.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const { spawn: rawSpawn } = require("node:child_process");

const { createTeamService } = require("../orchestrator/teamService");
const { createExecutionOwnershipController } = require("../orchestrator/executionOwnership");
const { createShutdownCoordinator } = require("../orchestrator/shutdownCoordinator");
const processTree = require("../orchestrator/processTree");
const decisions = require("../orchestrator/decisions");
const fileLocks = require("../orchestrator/fileLocks");

const IS_WINDOWS = process.platform === "win32";
const CMD_EXE = "C:\\Windows\\System32\\cmd.exe";
const skipReason = "SEC-P0.7C cible le mecanisme Windows Job Object (via processTree.js) ; suite sautee ailleurs.";

function isAlive(pid) {
  if (typeof pid !== "number" || !Number.isFinite(pid)) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}
function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
async function waitFor(fn, timeoutMs, intervalMs = 10) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (fn()) return true;
    // eslint-disable-next-line no-await-in-loop
    await sleep(intervalMs);
  }
  return fn();
}

function withTimeout(promise, timeoutMs, label) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`${label}: delai borne de ${timeoutMs}ms depasse`)), timeoutMs);
    Promise.resolve(promise).then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (err) => {
        clearTimeout(timer);
        reject(err);
      }
    );
  });
}

async function cleanupOwnedExecution(ctrl, provider, executionPromise, label) {
  const execution = ctrl.getExecution(provider);
  if (execution) {
    // Toujours la meme autorite scopee a l'ownership. Aucun kill PID/nom et
    // aucun elargissement si l'ownership est perdue : stopExecution reste
    // fail-closed et son resultat est attendu explicitement.
    await withTimeout(ctrl.stopExecution(provider), 25000, `${label}: stopExecution cleanup`);
  }
  await withTimeout(executionPromise, 35000, `${label}: promesse racine cleanup`);
  const cleared = await waitFor(() => ctrl.getExecution(provider) === null, 10000);
  assert.equal(cleared, true, `${label}: l'ownership doit etre convergee avant la fin du test`);
}

const DIRECT_LONG_RUNNING_ARGS = ["-e", "setInterval(() => {}, 1000)"];
let exactFixturesThisTest = [];

function trackExactFixture(pid, { ownershipId = null, label }) {
  assert.ok(Number.isInteger(pid) && pid > 0, `${label}: PID exact invalide`);
  exactFixturesThisTest.push({ pid, ownershipId, label });
  return pid;
}

async function terminateExactFixture({ pid, ownershipId = null, label }) {
  if (ownershipId) {
    const state = processTree.getOwnershipState(ownershipId);
    assert.ok(state, `${label}: ownership disparue avant le cleanup de fixture`);
    assert.equal(state.rootPid, pid, `${label}: le PID capture n'est plus la racine de cette ownership`);
  }
  if (isAlive(pid)) process.kill(pid, "SIGKILL");
  const terminated = await waitFor(() => !isAlive(pid), 3000);
  assert.equal(terminated, true, `${label}: le PID exact ${pid} doit etre reellement termine par le cleanup de test`);
}

test.beforeEach(() => {
  exactFixturesThisTest = [];
});

// CORRECTIF (diagnostic P2-3) : chaque tentative de nettoyage est desormais
// encadree INDIVIDUELLEMENT -- l'echec de terminateExactFixture pour une
// fixture (assertion d'ownership qui echoue AVANT tout process.kill, comme
// observe reellement en CI) ne doit jamais empecher la TENTATIVE de
// nettoyage des fixtures suivantes de la meme liste. Les erreurs sont
// accumulees puis rapportees ensemble a la fin -- jamais masquees, jamais
// transformees en succes : s'il y a eu au moins un echec, cette fonction
// rejette toujours, listant precisement quelle(s) fixture(s) peuvent etre
// restees actives. Cette boucle ne garantit PAS l'absence de processus
// residuel (voir le message d'erreur) -- elle garantit seulement qu'un
// echec sur une fixture ne prive plus les autres de leur propre tentative.
async function cleanupTrackedFixtures(fixtures) {
  const failures = [];
  for (const fixture of fixtures) {
    // eslint-disable-next-line no-await-in-loop
    try {
      await terminateExactFixture(fixture);
    } catch (err) {
      failures.push({ label: fixture.label, pid: fixture.pid, error: err });
    }
  }
  if (failures.length > 0) {
    const details = failures.map((f) => `${f.label} (PID ${f.pid}) : ${f.error && f.error.message}`).join("\n");
    throw new Error(
      `${failures.length} fixture(s) non confirmee(s) terminee(s) par le nettoyage -- PEUT/PEUVENT rester active(s) :\n${details}`
    );
  }
}

test.afterEach(async () => {
  const fixtures = exactFixturesThisTest;
  exactFixturesThisTest = [];
  await cleanupTrackedFixtures(fixtures);
});

// Meme remarque que test/processTreeServerIntegration.test.js : "start /b"
// seul rend la main quasi instantanement (fenetre "running" trop courte
// pour un polling fiable) — on fait rester la racine vivante ~1s tout en
// laissant un vrai descendant detache survivre a sa sortie.
const DETACHED_DESCENDANT_CMD = "start /b ping -t 127.0.0.1 >NUL & ping -n 2 127.0.0.1 >NUL";

function tempProjectDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "sec-p07c-project-"));
}
function tempStateFile() {
  return path.join(os.tmpdir(), `sec-p07c-state-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.json`);
}
function makeFakeWorktreeService() {
  return {
    checkSupport: async () => ({ supported: true }),
    createWorktree: async ({ projectDir }) => ({ ok: true, worktreePath: projectDir, branchName: "agent-dashboard/00000000/00000000", baseCommit: "0".repeat(40) }),
    inspectWorktree: async () => ({ ok: true, registered: true }),
    validateWorktreeTrust: async () => ({ ok: true }),
  };
}

test.beforeEach(() => {
  decisions.clearAll();
  fileLocks.clearAll();
});

// Construit un teamService minimal (aucun run/tache actif) branche sur un
// VRAI executionOwnershipController — stopAll n'a besoin de rien d'autre
// pour exercer sa portion "executions trackees" ; la portion "runs/taches
// Equipe" reste simplement un no-op sans run actif (comportement deja
// exhaustivement teste ailleurs, voir test/teamService.test.js).
function makeStopAllHarness(overrides = {}) {
  const busy = overrides.busy || { claude: false, codex: false };
  const stopRequested = overrides.stopRequested || { claude: false, codex: false };
  const ctrl = createExecutionOwnershipController({
    processTree,
    busy,
    retryDelaysMs: overrides.retryDelaysMs || [40, 60, 80],
    broadcast: overrides.broadcast,
    logDebug: overrides.logDebug,
  });
  const service = createTeamService({
    getProjectDir: () => tempProjectDir(),
    runOnce: async () => ({ code: 0, output: "" }),
    detectAuthError: () => null,
    checkClaudeAuth: async () => ({ connected: true }),
    checkCodexAuth: async () => ({ connected: true }),
    busy,
    stopRequested,
    activeExecutions: ctrl.activeExecutions,
    getExecution: ctrl.getExecution,
    stopExecution: ctrl.stopExecution,
    processTree,
    broadcast: overrides.broadcast || (() => {}),
    logDebug: overrides.logDebug || (() => {}),
    stateFile: tempStateFile(),
    dispatcherRetryIntervalMs: 10,
    worktreeService: makeFakeWorktreeService(),
  });
  return { service, ctrl, busy, stopRequested };
}

// --- Race deterministe : confirmation terminated AVANT exited ---------------

test(
  "RACE. terminated confirme avant exited tardif : la promesse racine est resolue une seule fois sans toucher un bystander",
  { skip: IS_WINDOWS ? false : skipReason },
  async () => {
    const bystander = rawSpawn("ping", ["-t", "127.0.0.1"], { stdio: "ignore", windowsHide: true });
    await new Promise((resolve) => bystander.once("spawn", resolve));
    trackExactFixture(bystander.pid, { label: "test RACE bystander" });

    let relayExited;
    let exitDelivered = false;
    let stopCalls = 0;
    let stopped = false;
    const ownershipId = "race-terminated-before-exited";
    const fakeProcessTree = {
      spawnTracked: async (_command, _args, options) => {
        relayExited = (code) => {
          exitDelivered = true;
          options.onExit(code);
        };
        return { ownershipId, rootPid: 424242, startedAt: Date.now() };
      },
      stopTracked: async (id) => {
        assert.equal(id, ownershipId);
        stopCalls++;
        stopped = true;
        // Confirmation deterministe AVANT tout appel a relayExited.
        return { ok: true, ownershipId: id, pidsBefore: [424242], pidsAfter: [] };
      },
      getOwnershipState: (id) => (id === ownershipId
        ? { ownershipId, state: stopped ? "stopped" : "running", rootPid: 424242 }
        : null),
    };
    const busy = { claude: false, codex: false };
    const broadcasts = [];
    const ctrl = createExecutionOwnershipController({ processTree: fakeProcessTree, busy, broadcast: (message) => broadcasts.push(message), retryDelaysMs: [] });

    try {
      const rootPromise = ctrl.startExecution("claude", CMD_EXE, []);
      const started = await waitFor(() => ctrl.getExecution("claude")?.state === "running", 1000);
      assert.equal(started, true, "la fixture controlee doit atteindre running");

      const stopResult = await ctrl.stopExecution("claude");
      assert.equal(exitDelivered, false, "l'ordre dangereux doit etre explicite : terminated precede exited");
      assert.equal(stopResult.outcome, "stopped");

      const final = await withTimeout(rootPromise, 1000, "RACE: promesse racine apres terminated confirme");
      assert.equal(final.code, 1);
      assert.equal(final.stoppedByUser, true);
      assert.equal(ctrl.getExecution("claude"), null);
      assert.equal(busy.claude, false);

      relayExited(0);
      relayExited(0);
      await new Promise((resolve) => setImmediate(resolve));
      assert.equal(stopCalls, 1, "un exited tardif/duplique ne doit jamais relancer Stop");
      assert.equal(ctrl.getExecution("claude"), null, "l'etat terminal ne doit jamais etre recree");
      assert.equal(broadcasts.filter((m) => m.outcome === "terminated").length, 1, "une seule transition terminale doit etre diffusee");
      assert.equal(isAlive(bystander.pid), true, "la correction ne doit toucher aucun processus non possede");
    } finally {
      await terminateExactFixture({ pid: bystander.pid, label: "test RACE bystander" });
    }
  }
);

// --- A. Stop All avec Claude + Codex reels : les deux terminent, un
// bystander C non lie survit. -----------------------------------------------

test(
  "A. Stop All avec Claude + Codex reels : les deux terminent (vraie verification), un bystander C non lie survit",
  { skip: IS_WINDOWS ? false : skipReason },
  async () => {
    const bystander = rawSpawn("ping", ["-t", "127.0.0.1"], { stdio: "ignore", windowsHide: true });
    await new Promise((resolve) => bystander.once("spawn", resolve));
    trackExactFixture(bystander.pid, { label: "test A bystander" });
    try {
      const { service, ctrl } = makeStopAllHarness();
      const pA = ctrl.startExecution("claude", CMD_EXE, ["/c", "cmd /c ping -t 127.0.0.1 >NUL"]);
      const pB = ctrl.startExecution("codex", CMD_EXE, ["/c", "cmd /c ping -t 127.0.0.1 >NUL"]);
      await waitFor(() => ctrl.getExecution("claude")?.state === "running" && ctrl.getExecution("codex")?.state === "running", 5000);
      await sleep(300);
      const rootA = ctrl.getExecution("claude").rootPid;
      const rootB = ctrl.getExecution("codex").rootPid;

      const result = await service.stopAll({ requestId: "A" });
      assert.deepEqual([...result.terminated].sort(), ["claude", "codex"]);
      assert.deepEqual([...result.killedProcesses].sort(), ["claude", "codex"]); // alias retro-compatible
      assert.equal(isAlive(rootA), false, "l'arbre claude doit etre reellement termine, verifie par l'OS");
      assert.equal(isAlive(rootB), false, "l'arbre codex doit etre reellement termine, verifie par l'OS");
      assert.equal(isAlive(bystander.pid), true, "un processus non lie ne doit jamais etre touche par Stop All");

      await Promise.all([pA, pB]);
    } finally {
      await terminateExactFixture({ pid: bystander.pid, label: "test A bystander" });
    }
  }
);

// --- B. Stop All avec un normal + un deja ownership_lost -------------------

test(
  "B. Stop All avec un provider normal et un provider ownership_lost : le normal termine, l'autre est rapporte separement, jamais un faux succes global",
  { skip: IS_WINDOWS ? false : skipReason },
  async () => {
    const { service, ctrl } = makeStopAllHarness();
    const pClaude = ctrl.startExecution("claude", CMD_EXE, ["/c", "ping -t 127.0.0.1 >NUL"]);
    const pCodex = ctrl.startExecution("codex", process.execPath, DIRECT_LONG_RUNNING_ARGS);
    await waitFor(() => ctrl.getExecution("claude")?.state === "running" && ctrl.getExecution("codex")?.state === "running", 5000);
    const rootClaude = ctrl.getExecution("claude").rootPid;
    const rootCodex = ctrl.getExecution("codex").rootPid;
    const claudeOwnershipId = ctrl.getExecution("claude").ownershipId;
    const codexOwnershipId = ctrl.getExecution("codex").ownershipId;
    // CORRECTIF (diagnostic run CI #22, "processus de test actifs au
    // nettoyage") : les DEUX racines sont desormais enregistrees ICI, AVANT
    // la moindre assertion — afterEach (trackExactFixture/terminateExactFixture,
    // meme mecanisme que test A/L/M/M2/P2-3, jamais une deuxieme
    // implementation) garantit leur nettoyage meme si une assertion plus
    // bas echoue et interrompt le test avant les `await pClaude`/
    // `await Promise.race([pCodex, ...])` d'origine. Avant ce correctif,
    // seule la racine codex etait suivie : un echec d'assertion AVANT ces
    // lignes laissait la racine claude totalement non suivie. Chaque
    // terminaison de secours reste gardee par la propriete reelle
    // (ownershipId verifie dans terminateExactFixture) — jamais un kill par
    // PID nu ni par nom.
    trackExactFixture(rootClaude, { ownershipId: claudeOwnershipId, label: "test B racine claude" });
    trackExactFixture(rootCodex, { ownershipId: codexOwnershipId, label: "test B racine codex ownership_lost" });
    const codexHarnessPid = processTree.getOwnershipState(codexOwnershipId).harnessPid;

    // Harnais de codex tue reellement PENDANT que sa racine est encore
    // vivante et SANS qu'aucun Stop n'ait encore ete demande (revue
    // independante SEC-P0.7B-FIX1, defaut "stale ownership_lost state") :
    // stopAll doit reconcilier PAR LUI-MEME (via getExecution) avant de
    // decider, jamais tenter un Stop dessus, jamais le presenter comme tue.
    process.kill(codexHarnessPid, "SIGKILL");
    await waitFor(() => !isAlive(codexHarnessPid), 3000);

    const result = await service.stopAll({ requestId: "B" });
    assert.deepEqual(result.terminated, ["claude"]);
    assert.deepEqual(result.ownershipLost, ["codex"]);
    assert.ok(!result.terminated.includes("codex"), "ownership_lost ne doit JAMAIS apparaitre dans terminated/killedProcesses");
    assert.ok(!result.killedProcesses.includes("codex"));

    assert.equal(isAlive(rootClaude), false, "claude doit etre reellement termine");
    // codex : le harnais est mort, donc plus aucune capacite de terminaison
    // verifiee — le processus peut rester vivant (fuite documentee,
    // jamais compensee par un repli PID/nom).
    await pClaude;
    await Promise.race([pCodex, sleep(500)]); // pCodex ne se resoudra jamais seul (racine jamais relayee, voir le rapport) ; borne le test
  }
);

// --- B-regression. non-regression du nettoyage (diagnostic run CI #22) ---
// Reproduit la sequence exacte qui laissait la racine claude non suivie
// dans test B : un processus reellement trackee via trackExactFixture, puis
// le corps du test interrompu AVANT toute ligne de nettoyage explicite
// (`await pClaude`, etc.) — ici simule par une assertion qui echoue
// reellement, capturee pour que CE test reste PASS tout en prouvant que
// seul afterEach (jamais une ligne de nettoyage du corps du test) termine
// le processus. Si ce test echouait, cela signifierait que le correctif de
// test B ne protege plus rien.
test(
  "B-regression. un processus trackee reste nettoye par afterEach meme si le corps du test est interrompu avant tout nettoyage explicite",
  { skip: IS_WINDOWS ? false : skipReason },
  async () => {
    const { ctrl } = makeStopAllHarness();
    const pClaude = ctrl.startExecution("claude", CMD_EXE, ["/c", "ping -t 127.0.0.1 >NUL"]);
    await waitFor(() => ctrl.getExecution("claude")?.state === "running", 5000);
    const rootClaude = ctrl.getExecution("claude").rootPid;
    const claudeOwnershipId = ctrl.getExecution("claude").ownershipId;
    trackExactFixture(rootClaude, { ownershipId: claudeOwnershipId, label: "test B-regression racine claude" });

    // Echec REEL (pas simule par un simple booleen) capture immediatement :
    // reproduit fidelement "une assertion echoue avant les lignes de
    // nettoyage d'origine", sans faire echouer CE test (qui doit rester
    // PASS pour verifier honnetement le mecanisme, jamais masquer un echec
    // attendu comme un succes artificiel).
    let threw = false;
    try {
      assert.fail("echec simule : reproduit exactement le point d'interruption corrige dans test B");
    } catch {
      threw = true;
    }
    assert.equal(threw, true, "precondition : l'echec simule doit reellement se produire, sinon ce test ne prouve rien");

    // Aucune ligne de nettoyage explicite ici (pas de `await pClaude`,
    // pas de kill manuel) -- le processus doit etre encore vivant a cet
    // instant precis : seul afterEach (deja declenche pour CHAQUE test,
    // succes ou echec) peut encore le recuperer.
    assert.equal(isAlive(rootClaude), true, "precondition : encore vivant ici, pour prouver que c'est bien afterEach qui le termine, jamais une ligne de ce corps de test");
    void pClaude; // jamais attendue ici, volontairement -- c'est le point teste
  }
);

// --- afterEach-regression. isolation du nettoyage par fixture (diagnostic
// P2-3) --------------------------------------------------------------------
// Reproduit le point d'echec reel observe en CI : une PREMIERE fixture dont
// le nettoyage echoue (assertion d'ownership de terminateExactFixture, pas
// un booleen simule) ne doit JAMAIS empecher la TENTATIVE de nettoyage de
// la fixture SUIVANTE. Appelle cleanupTrackedFixtures directement (jamais
// via le tableau partage exactFixturesThisTest) pour isoler ce test de
// l'afterEach automatique et verifier precisement son comportement.
test(
  "afterEach-regression. l'echec de nettoyage d'une PREMIERE fixture n'empeche jamais la tentative de nettoyage de la fixture SUIVANTE",
  { skip: IS_WINDOWS ? false : skipReason },
  async () => {
    const { ctrl } = makeStopAllHarness();

    // Fixture 1 : echec REEL et deterministe de terminateExactFixture --
    // ownershipId volontairement absent de tout suivi processTree, donc
    // assert.ok(state, ...) echoue AVANT tout process.kill (voir le
    // mecanisme exact qui a laisse une racine orpheline en CI). Le PID nu
    // (999999) n'est jamais interroge ni tue : l'assertion jette avant
    // d'atteindre isAlive/process.kill dans terminateExactFixture.
    const brokenFixture = {
      pid: 999999,
      ownershipId: `afterEach-regression-bogus-ownership-${Date.now()}`,
      label: "fixture 1 (echec volontaire et reel)",
    };

    // Fixture 2 : un VRAI processus trackee par un VRAI ownershipId --
    // doit malgre tout etre reellement termine par le nettoyage, meme si
    // la fixture 1 (traitee avant elle dans la meme liste) a echoue.
    const pReal = ctrl.startExecution("claude", CMD_EXE, ["/c", "ping -t 127.0.0.1 >NUL"]);
    await waitFor(() => ctrl.getExecution("claude")?.state === "running", 5000);
    const rootReal = ctrl.getExecution("claude").rootPid;
    const realOwnershipId = ctrl.getExecution("claude").ownershipId;
    const realFixture = {
      pid: rootReal,
      ownershipId: realOwnershipId,
      label: "fixture 2 (reelle, doit survivre a l'echec de la fixture 1)",
    };
    assert.equal(isAlive(rootReal), true, "precondition : la fixture 2 doit etre reellement vivante avant le nettoyage");

    let thrown = null;
    try {
      await cleanupTrackedFixtures([brokenFixture, realFixture]);
    } catch (err) {
      thrown = err;
    }

    assert.ok(thrown, "l'echec de la fixture 1 doit etre rapporte, jamais masque en succes");
    assert.match(thrown.message, /fixture 1/, "le rapport d'echec doit identifier precisement la fixture fautive");
    assert.equal(
      isAlive(rootReal),
      false,
      "la fixture 2 (reelle) doit malgre tout avoir ete terminee, meme si la fixture 1 (traitee avant elle) a echoue"
    );

    await Promise.race([pReal, sleep(500)]);
  }
);

// --- C. Stop All avec epuisement STOP_TIMEOUT -------------------------------

test(
  "C. Stop All avec epuisement STOP_TIMEOUT : record retenu, rapporte non confirme, retry ulterieur possible",
  { skip: IS_WINDOWS ? false : skipReason },
  async () => {
    const { service, ctrl } = makeStopAllHarness({ retryDelaysMs: [30, 30, 30] });
    const p = ctrl.startExecution("claude", CMD_EXE, ["/c", "ping -t 127.0.0.1 >NUL"]);
    await waitFor(() => ctrl.getExecution("claude")?.state === "running", 5000);
    const rootPid = ctrl.getExecution("claude").rootPid;
    const ownershipId = ctrl.getExecution("claude").ownershipId;

    const original = processTree.stopTracked;
    processTree.stopTracked = async (id) => ({ ok: false, reasonCode: "PROCESS_TREE_STOP_TIMEOUT", ownershipId: id, message: "reviewer-forced" });
    let result;
    try {
      result = await service.stopAll({ requestId: "C" });
    } finally {
      processTree.stopTracked = original;
    }

    assert.deepEqual(result.unconfirmed, ["claude"]);
    assert.ok(!result.terminated.includes("claude"));
    assert.equal(isAlive(rootPid), true, "le processus force en timeout ne doit jamais avoir ete tue par un mecanisme de repli");
    const exec = ctrl.getExecution("claude");
    assert.ok(exec, "le record doit etre retenu apres un epuisement de retry");
    assert.equal(exec.ownershipId, ownershipId);
    assert.equal(exec.state, "stop_unconfirmed");

    // Retry ulterieur reel (sans monkey-patch) : doit reussir sur la MEME ownership.
    const retry = await ctrl.stopExecution("claude");
    assert.equal(retry.outcome, "stopped");
    assert.equal(retry.result.ownershipId, ownershipId);
    await p;
  }
);

// --- D. root exit avant descendant + Stop All pendant la reconciliation ----

test(
  "D. la racine sort avant un descendant detache, Stop All pendant la reconciliation : meme ownership, descendant reellement termine",
  { skip: IS_WINDOWS ? false : skipReason },
  async () => {
    const { service, ctrl } = makeStopAllHarness();
    const p = ctrl.startExecution("claude", CMD_EXE, ["/c", DETACHED_DESCENDANT_CMD]);
    await waitFor(() => ctrl.getExecution("claude")?.state === "running", 5000);
    const rootPid = ctrl.getExecution("claude").rootPid;
    const ownershipId = ctrl.getExecution("claude").ownershipId;

    // Retarde deliberement la PREMIERE tentative reelle de stopTracked
    // (celle declenchee automatiquement par la sortie de la racine) pour
    // garantir une fenetre de reconciliation observable de facon
    // deterministe (meme technique que la revue independante SEC-P0.7B-FIX1).
    // Verrou explicite (pas un delai fixe) : la premiere tentative reste
    // suspendue jusqu'a ce que Stop All ait REELLEMENT ete appele. Un
    // sleep(400) laissait l'arret automatique conclure avant Stop All sur un
    // runner CI lent (terminated: [] au lieu de ["claude"]).
    const original = processTree.stopTracked;
    let intercepted = false;
    let releaseGate;
    const gate = new Promise((resolve) => {
      releaseGate = resolve;
    });
    processTree.stopTracked = async (id, opts) => {
      if (!intercepted && id === ownershipId) {
        intercepted = true;
        await gate;
      }
      return original(id, opts);
    };

    let result;
    try {
      await waitFor(() => !isAlive(rootPid), 3000);
      assert.notEqual(ctrl.getExecution("claude"), null, "l'ownership doit rester adressable pendant la reconciliation");
      const stopAllPromise = service.stopAll({ requestId: "D" });
      releaseGate();
      result = await stopAllPromise;
    } finally {
      releaseGate();
      processTree.stopTracked = original;
    }

    assert.deepEqual(result.terminated, ["claude"]);
    const verify = await processTree.verifyTerminated(ownershipId, { timeoutMs: 3000 });
    assert.equal(verify.ok, true, "le descendant detache doit finir reellement termine");
    await p;
  }
);

// --- E. harnais mort AVANT tout Stop, pendant que la racine est vivante ----

test(
  "E. le harnais meurt reellement pendant que la racine est encore vivante ET AVANT tout Stop : executionOwnership reconcilie vers ownership_lost, Stop All ne rapporte jamais 'termine'",
  { skip: IS_WINDOWS ? false : skipReason },
  async () => {
    const { service, ctrl, busy } = makeStopAllHarness();
    const p = ctrl.startExecution("claude", process.execPath, DIRECT_LONG_RUNNING_ARGS);
    await waitFor(() => ctrl.getExecution("claude")?.state === "running", 5000);
    const rootPid = ctrl.getExecution("claude").rootPid;
    const ownershipId = ctrl.getExecution("claude").ownershipId;
    const harnessPid = processTree.getOwnershipState(ownershipId).harnessPid;
    trackExactFixture(rootPid, { ownershipId, label: "test E racine ownership_lost" });

    // Harnais tue reellement, racine ENCORE VIVANTE, AUCUN Stop encore
    // demande : le point exact du defaut releve par la revue independante
    // SEC-P0.7B-FIX1.
    process.kill(harnessPid, "SIGKILL");
    await waitFor(() => !isAlive(harnessPid), 3000);
    assert.equal(isAlive(rootPid), true, "la racine reste vivante — c'est le coeur du scenario");

    // Avant meme d'appeler stopAll : processTree le sait deja, executionOwnership pas encore.
    // (processTree.js differe sa propre transition d'un setImmediate apres
    // l'evenement OS "exit" du harnais — voir son gestionnaire `exit` — donc
    // un court sondage, jamais une simple lecture immediate, est necessaire ici.)
    await waitFor(() => processTree.getOwnershipState(ownershipId)?.state === "ownership_lost", 2000);
    const rawState = processTree.getOwnershipState(ownershipId);
    assert.equal(rawState.state, "ownership_lost", "processTree doit deja savoir");

    const result = await service.stopAll({ requestId: "E" });
    assert.deepEqual(result.ownershipLost, ["claude"]);
    assert.ok(!result.terminated.includes("claude"), "jamais rapporte comme termine");
    assert.ok(!result.killedProcesses.includes("claude"), "jamais rapporte comme tue");
    assert.equal(ctrl.getExecution("claude").state, "ownership_lost", "executionOwnership a converge vers ownership_lost");
    assert.equal(busy.claude, true, "le provider reste marque occupe (fail-safe)");

    await Promise.race([p, sleep(500)]);
  }
);

// --- F. Stop All pendant "starting" -----------------------------------------

test(
  "F. Stop All pendant que l'execution est encore 'starting' (ownershipId inconnu) : intention marquee, arret verifie une fois l'ownership etablie",
  { skip: IS_WINDOWS ? false : skipReason },
  async () => {
    const { service, ctrl, busy } = makeStopAllHarness();
    const p = ctrl.startExecution("claude", CMD_EXE, ["/c", "ping -t 127.0.0.1 >NUL"]);
    // Aucun await entre startExecution et cette assertion : le spawn reel
    // (harnais PowerShell) ne peut structurellement pas avoir deja resolu.
    assert.equal(ctrl.getExecution("claude").state, "starting");

    const result = await service.stopAll({ requestId: "F" });
    assert.deepEqual(result.pending, ["claude"]);
    assert.ok(!result.terminated.includes("claude"), "jamais une confirmation de terminaison avant meme que l'ownership ne soit connue");

    const final = await p;
    assert.equal(final.stoppedByUser, true, "l'intention de Stop marquee pendant Stop All doit etre appliquee des que l'ownership est connue");
    const cleared = await waitFor(() => ctrl.getExecution("claude") === null, 3000);
    assert.equal(cleared, true);
    assert.equal(busy.claude, false);
  }
);

// --- G. Stop All pendant "starting" + echec de spawn ------------------------

test(
  "G. Stop All pendant 'starting' + echec de spawn : resultat differe surface, provider immediatement reutilisable ensuite",
  { skip: IS_WINDOWS ? false : skipReason },
  async () => {
    const broadcasts = [];
    const { service, ctrl, busy } = makeStopAllHarness({ broadcast: (m) => broadcasts.push(m) });
    const badPath = `C:\\Windows\\System32\\sec-p07c-nonexistent-${Date.now()}.exe`;
    const p = ctrl.startExecution("claude", badPath, []);
    assert.equal(ctrl.getExecution("claude").state, "starting");

    const result = await service.stopAll({ requestId: "G" });
    assert.deepEqual(result.pending, ["claude"]);

    const final = await p;
    assert.ok(final.error, "le spawn doit avoir reellement echoue");
    assert.equal(final.stoppedByUser, true);
    assert.equal(busy.claude, false);
    assert.equal(ctrl.getExecution("claude"), null);

    // §4 : le resultat differe doit atteindre le canal de notification
    // partage — jamais "terminated" (rien n'a jamais tourne), jamais silencieux.
    const spawnFailedEvent = broadcasts.find((b) => b.outcome === "spawn_failed_after_stop_pending" && b.agent === "claude");
    assert.ok(spawnFailedEvent, "un evenement agent-control 'spawn_failed_after_stop_pending' doit etre diffuse");
    assert.ok(!broadcasts.some((b) => b.agent === "claude" && b.outcome === "terminated"), "jamais 'terminated' pour une execution qui n'a jamais tourne");

    // Le provider suivant n'est jamais affecte par l'intention de Stop de la precedente execution.
    const pNext = ctrl.startExecution("claude", CMD_EXE, ["/c", "ver >NUL"]);
    try {
      const nextResult = await withTimeout(pNext, 15000, "G: seconde execution");
      assert.equal(nextResult.stoppedByUser, false, "aucune fuite d'intention de Stop vers l'execution suivante");
      const cleared = await waitFor(() => ctrl.getExecution("claude") === null, 10000);
      assert.equal(cleared, true, "G ne doit pas finir pendant que sa seconde execution est encore en reconciliation");
    } finally {
      await cleanupOwnedExecution(ctrl, "claude", pNext, "G");
    }
  }
);

// --- H. /api/agent/stop equivalent (stopExecution direct) simultane a Stop All

test(
  "H. stopExecution direct + Stop All simultanes sur la meme ownership : convergent vers le meme resultat, aucune corruption",
  { skip: IS_WINDOWS ? false : skipReason },
  async () => {
    const { service, ctrl } = makeStopAllHarness();
    const p = ctrl.startExecution("claude", CMD_EXE, ["/c", "ping -t 127.0.0.1 >NUL"]);
    try {
      const started = await waitFor(() => ctrl.getExecution("claude")?.state === "running", 5000);
      assert.equal(started, true, "H: l'execution doit atteindre running avant la course Stop");
      const ownershipId = ctrl.getExecution("claude").ownershipId;

      const [directResult, stopAllResult] = await Promise.all([ctrl.stopExecution("claude"), service.stopAll({ requestId: "H" })]);
      assert.equal(directResult.outcome, "stopped");
      assert.equal(directResult.result.ownershipId, ownershipId);
      assert.deepEqual(stopAllResult.terminated, ["claude"]);
      assert.equal(ctrl.getExecution("claude"), null, "un seul resultat final coherent, jamais un etat corrompu");
      await withTimeout(p, 10000, "H: promesse racine");
    } finally {
      await cleanupOwnedExecution(ctrl, "claude", p, "H");
    }
  }
);

// --- I. Stop All simultane au nettoyage automatique de sortie naturelle ----

test(
  "I. Stop All simultane au nettoyage automatique de sortie naturelle de la racine : meme resultat final, jamais un etat efface a tort",
  { skip: IS_WINDOWS ? false : skipReason },
  async () => {
    const { service, ctrl } = makeStopAllHarness();
    const p = ctrl.startExecution("claude", CMD_EXE, ["/c", "ping -n 2 127.0.0.1 >NUL"]); // sort naturellement apres ~1s
    try {
      const started = await waitFor(() => ctrl.getExecution("claude")?.state === "running", 5000);
      assert.equal(started, true, "I: l'execution doit atteindre running avant la course Stop/sortie naturelle");

      const [final, stopAllResult] = await Promise.all([withTimeout(p, 10000, "I: promesse racine"), service.stopAll({ requestId: "I" })]);
      assert.equal(typeof final.code, "number");
      assert.ok(["terminated", "notRunning"].some((k) => stopAllResult[k].includes("claude") || (k === "terminated" && stopAllResult.terminated.length === 0)));
      // Peu importe qui "gagne" la course : l'etat final doit etre coherent.
      const cleared = await waitFor(() => ctrl.getExecution("claude") === null, 2000);
      assert.equal(cleared, true);
    } finally {
      await cleanupOwnedExecution(ctrl, "claude", p, "I");
    }
  }
);

// --- J. Stop All repete : idempotent -----------------------------------

test(
  "J. Stop All repete : idempotent, jamais un faux succes sur un second appel",
  { skip: IS_WINDOWS ? false : skipReason },
  async () => {
    const { service, ctrl } = makeStopAllHarness();
    const p = ctrl.startExecution("claude", CMD_EXE, ["/c", "ping -t 127.0.0.1 >NUL"]);
    try {
      const started = await waitFor(() => ctrl.getExecution("claude")?.state === "running", 5000);
      assert.equal(started, true, "J: l'execution doit atteindre running avant Stop All");

      const first = await service.stopAll({ requestId: "J1" });
      assert.deepEqual(first.terminated, ["claude"]);

      const second = await service.stopAll({ requestId: "J2" });
      assert.deepEqual(second.terminated, []);
      assert.deepEqual(second.notRunning, ["claude", "codex"]);
      await withTimeout(p, 10000, "J: promesse racine");
    } finally {
      await cleanupOwnedExecution(ctrl, "claude", p, "J");
    }
  }
);

// --- K/L/M/N. Electron shutdown coordinator (module production reel) ------

function makeFakeQuit() {
  const calls = [];
  return { quit: () => calls.push(Date.now()), calls };
}
function makeFakeCloseServer(delayMs = 0) {
  const calls = [];
  return {
    closeServer: (cb) => {
      calls.push(Date.now());
      if (delayMs > 0) setTimeout(cb, delayMs);
      else cb();
    },
    calls,
  };
}

test(
  "K. Electron before-quit normal : tous les descendants trackes reellement morts avant que la fermeture ne soit consideree terminee",
  { skip: IS_WINDOWS ? false : skipReason },
  async () => {
    const { service, ctrl } = makeStopAllHarness();
    const p = ctrl.startExecution("claude", CMD_EXE, ["/c", "cmd /c ping -t 127.0.0.1 >NUL"]);
    await waitFor(() => ctrl.getExecution("claude")?.state === "running", 5000);
    const rootPid = ctrl.getExecution("claude").rootPid;

    const logs = [];
    const { quit, calls: quitCalls } = makeFakeQuit();
    const { closeServer, calls: closeCalls } = makeFakeCloseServer();
    const shutdownDiagnosticCalls = [];
    let snapshotCalls = 0;
    const coordinator = createShutdownCoordinator({
      stopAllChildren: () => service.stopAll({ requestId: "electron-quit-K" }),
      closeServer,
      quit,
      deadlineMs: 5000,
      logDebug: (level, msg) => logs.push({ level, msg }),
      persistShutdownDiagnostic: (payload) => shutdownDiagnosticCalls.push(payload),
      captureProviderSnapshot: () => { snapshotCalls += 1; return {}; },
    });

    let prevented = false;
    coordinator.handleBeforeQuit({ preventDefault: () => { prevented = true; } });
    assert.equal(prevented, true, "le premier before-quit doit etre intercepte");
    await coordinator.waitForShutdown();

    assert.equal(isAlive(rootPid), false, "le processus tracke doit etre reellement mort avant que le coordinateur ne quitte");
    assert.equal(quitCalls.length, 1, "quit() doit etre appele exactement une fois");
    assert.equal(closeCalls.length, 1, "le serveur doit etre ferme exactement une fois, APRES le Stop-All verifie");
    assert.ok(logs.some((l) => /confirmees arretees/.test(l.msg)), "doit journaliser un succes verifie");
    // SHUTDOWN-P1 : chemin propre -> jamais de marqueur de diagnostic ecrit
    // (non-regression du comportement de fermeture rapide deja valide).
    assert.deepEqual(shutdownDiagnosticCalls, [], "le chemin propre ne doit jamais ecrire de marqueur de fermeture non confirmee");
    // SHUTDOWN-P2 : le chemin propre (delai jamais atteint) ne doit JAMAIS
    // interroger l'instantane des providers -- zero surcout/changement de
    // comportement sur le chemin deja valide.
    assert.equal(snapshotCalls, 0, "captureProviderSnapshot ne doit jamais etre appele quand le delai n'est pas atteint");
    await p;
  }
);

test(
  "L. Electron before-quit avec ownership_lost : le processus non lie survit, aucun repli, la fermeture reste bornee",
  { skip: IS_WINDOWS ? false : skipReason },
  async () => {
    const bystander = rawSpawn("ping", ["-t", "127.0.0.1"], { stdio: "ignore", windowsHide: true });
    await new Promise((resolve) => bystander.once("spawn", resolve));
    trackExactFixture(bystander.pid, { label: "test L bystander" });
    try {
      const { service, ctrl } = makeStopAllHarness();
      const p = ctrl.startExecution("claude", process.execPath, DIRECT_LONG_RUNNING_ARGS);
      await waitFor(() => ctrl.getExecution("claude")?.state === "running", 5000);
      const rootPid = ctrl.getExecution("claude").rootPid;
      const ownershipId = ctrl.getExecution("claude").ownershipId;
      const harnessPid = processTree.getOwnershipState(ownershipId).harnessPid;
      trackExactFixture(rootPid, { ownershipId, label: "test L racine ownership_lost" });
      process.kill(harnessPid, "SIGKILL");
      await waitFor(() => !isAlive(harnessPid), 3000);

      const logs = [];
      const { quit, calls: quitCalls } = makeFakeQuit();
      const { closeServer } = makeFakeCloseServer();
      const coordinator = createShutdownCoordinator({
        stopAllChildren: () => service.stopAll({ requestId: "electron-quit-L" }),
        closeServer,
        quit,
        deadlineMs: 5000,
        logDebug: (level, msg) => logs.push({ level, msg }),
      });
      coordinator.handleBeforeQuit({ preventDefault: () => {} });
      await coordinator.waitForShutdown();

      assert.equal(quitCalls.length, 1, "la fermeture doit rester bornee et aboutir malgre une ownership_lost");
      assert.ok(logs.some((l) => /ownership_lost/.test(l.msg)), "doit journaliser honnetement l'ownership non resolue");
      assert.equal(isAlive(bystander.pid), true, "un processus non lie ne doit jamais etre touche pendant l'arret");
      await Promise.race([p, sleep(300)]);
    } finally {
      await terminateExactFixture({ pid: bystander.pid, label: "test L bystander" });
    }
  }
);

test(
  "M. Electron shutdown avec delai atteint (STOP_TIMEOUT) : la fermeture reste bornee, aucune fausse confirmation de terminaison",
  { skip: IS_WINDOWS ? false : skipReason },
  async () => {
    const { service, ctrl } = makeStopAllHarness({ retryDelaysMs: [200, 200, 200] });
    const p = ctrl.startExecution("claude", process.execPath, DIRECT_LONG_RUNNING_ARGS);
    await waitFor(() => ctrl.getExecution("claude")?.state === "running", 5000);
    const rootPid = ctrl.getExecution("claude").rootPid;
    const ownershipId = ctrl.getExecution("claude").ownershipId;
    trackExactFixture(rootPid, { ownershipId, label: "test M racine STOP_TIMEOUT force" });

    const original = processTree.stopTracked;
    processTree.stopTracked = async (id) => ({ ok: false, reasonCode: "PROCESS_TREE_STOP_TIMEOUT", ownershipId: id, message: "reviewer-forced-slow" });

    const logs = [];
    const { quit, calls: quitCalls } = makeFakeQuit();
    const { closeServer } = makeFakeCloseServer();
    const shutdownDiagnosticCalls = [];
    const coordinator = createShutdownCoordinator({
      stopAllChildren: () => service.stopAll({ requestId: "electron-quit-M" }),
      closeServer,
      quit,
      deadlineMs: 300, // volontairement plus court que la sequence de retry forcee
      logDebug: (level, msg) => logs.push({ level, msg }),
      persistShutdownDiagnostic: (payload) => shutdownDiagnosticCalls.push(payload),
    });
    const t0 = Date.now();
    coordinator.handleBeforeQuit({ preventDefault: () => {} });
    await coordinator.waitForShutdown();
    const elapsed = Date.now() - t0;

    processTree.stopTracked = original;
    assert.equal(quitCalls.length, 1, "la fermeture doit quand meme aboutir apres le delai");
    assert.ok(elapsed < 3000, `le delai borne doit empecher un blocage prolonge (elapsed=${elapsed}ms)`);
    assert.ok(logs.some((l) => /delai borne/.test(l.msg)), "doit journaliser que le delai a ete atteint, jamais un faux succes");
    assert.ok(!logs.some((l) => /confirmees arretees/.test(l.msg)), "jamais de confirmation de terminaison alors que le delai a coupe court");
    // SHUTDOWN-P1 : le marqueur doit etre ecrit exactement une fois, avec le
    // reasonCode du delai — jamais de providers inventes (on ne sait pas
    // encore lesquels a cet instant, voir shutdownCoordinator.js).
    assert.equal(shutdownDiagnosticCalls.length, 1, "le marqueur doit etre ecrit exactement une fois sur la branche delai atteint");
    assert.equal(shutdownDiagnosticCalls[0].reasonCode, "deadline_exceeded");
    assert.deepEqual(shutdownDiagnosticCalls[0].unresolvedProviders, []);
    assert.equal(shutdownDiagnosticCalls[0].deadlineMs, 300);

    await Promise.race([p, sleep(500)]);
  }
);

test(
  "M2. Electron shutdown : ownership non resolue mais resolue AVANT le delai global (pas deadlineHit) -> marqueur avec les providers reels",
  { skip: IS_WINDOWS ? false : skipReason },
  async () => {
    const { service, ctrl } = makeStopAllHarness({ retryDelaysMs: [30, 30, 30] });
    const p = ctrl.startExecution("claude", process.execPath, DIRECT_LONG_RUNNING_ARGS);
    await waitFor(() => ctrl.getExecution("claude")?.state === "running", 5000);
    const rootPid = ctrl.getExecution("claude").rootPid;
    const ownershipId = ctrl.getExecution("claude").ownershipId;
    trackExactFixture(rootPid, { ownershipId, label: "test M2 racine STOP_TIMEOUT force (resolu avant le delai)" });

    const original = processTree.stopTracked;
    processTree.stopTracked = async (id) => ({ ok: false, reasonCode: "PROCESS_TREE_STOP_TIMEOUT", ownershipId: id, message: "reviewer-forced-slow" });

    const logs = [];
    const { quit, calls: quitCalls } = makeFakeQuit();
    const { closeServer } = makeFakeCloseServer();
    const shutdownDiagnosticCalls = [];
    const coordinator = createShutdownCoordinator({
      stopAllChildren: () => service.stopAll({ requestId: "electron-quit-M2" }),
      closeServer,
      quit,
      // Delai global LARGE (reel) : la sequence de retry forcee (3 x 30ms +
      // 4 appels stopTracked quasi instantanes car mockes) se termine bien
      // avant lui -> cette branche n'est JAMAIS deadlineHit, c'est bien
      // "unresolved_ownership" qui doit se declencher.
      deadlineMs: 5000,
      logDebug: (level, msg) => logs.push({ level, msg }),
      persistShutdownDiagnostic: (payload) => shutdownDiagnosticCalls.push(payload),
    });
    coordinator.handleBeforeQuit({ preventDefault: () => {} });
    await coordinator.waitForShutdown();

    processTree.stopTracked = original;
    assert.equal(quitCalls.length, 1);
    assert.ok(!logs.some((l) => /delai borne/.test(l.msg)), "ne doit jamais etre confondu avec la branche deadlineHit");
    assert.ok(logs.some((l) => /ownership non resolue/.test(l.msg)));
    assert.equal(shutdownDiagnosticCalls.length, 1);
    assert.equal(shutdownDiagnosticCalls[0].reasonCode, "unresolved_ownership");
    assert.deepEqual(shutdownDiagnosticCalls[0].unresolvedProviders, ["claude"], "les providers reellement connus doivent apparaitre, jamais une liste vide par defaut ici");

    await Promise.race([p, sleep(500)]);
  }
);

test("M3. Electron shutdown : stopAllChildren() rejette -> marqueur reasonCode stopAllChildren_error, jamais de providers inventes", async () => {
  const logs = [];
  const { quit, calls: quitCalls } = makeFakeQuit();
  const { closeServer } = makeFakeCloseServer();
  const shutdownDiagnosticCalls = [];
  const coordinator = createShutdownCoordinator({
    stopAllChildren: () => Promise.reject(new Error("boom-test-only")),
    closeServer,
    quit,
    deadlineMs: 5000,
    logDebug: (level, msg) => logs.push({ level, msg }),
    persistShutdownDiagnostic: (payload) => shutdownDiagnosticCalls.push(payload),
  });
  coordinator.handleBeforeQuit({ preventDefault: () => {} });
  await coordinator.waitForShutdown();

  assert.equal(quitCalls.length, 1, "la fermeture doit quand meme aboutir malgre l'erreur");
  assert.equal(shutdownDiagnosticCalls.length, 1);
  assert.equal(shutdownDiagnosticCalls[0].reasonCode, "stopAllChildren_error");
  assert.deepEqual(shutdownDiagnosticCalls[0].unresolvedProviders, []);
});

// --- SHUTDOWN-P2 : options A (confirmation tardive pendant la fermeture du
// serveur deja en cours) et B (instantane immediat des etats connus) ------

test("P2-1a. confirmation tardive PENDANT une fermeture serveur deja en cours : succes complet -> aucun diagnostic conserve", async () => {
  const logs = [];
  const { quit, calls: quitCalls } = makeFakeQuit();
  // closeServer prend 300ms (deja une attente REELLE et EXISTANTE, jamais
  // ajoutee par ce correctif) : stopAllChildren se resout a 100ms, donc
  // BIEN AVANT que closeServerBounded() ne termine -- la confirmation
  // tardive est observee sans la moindre attente supplementaire.
  const { closeServer } = makeFakeCloseServer(300);
  const shutdownDiagnosticCalls = [];
  const coordinator = createShutdownCoordinator({
    stopAllChildren: () => new Promise((resolve) => setTimeout(() => resolve({ terminated: ["claude", "codex"], ownershipLost: [], unconfirmed: [], pending: [], notRunning: [] }), 100)),
    closeServer,
    quit,
    deadlineMs: 50, // delai global atteint tres vite, AVANT la resolution de stopAllChildren
    logDebug: (level, msg) => logs.push({ level, msg }),
    persistShutdownDiagnostic: (payload) => shutdownDiagnosticCalls.push(payload),
    captureProviderSnapshot: () => ({ claude: "stopping", codex: "stopping" }),
  });
  coordinator.handleBeforeQuit({ preventDefault: () => {} });
  await coordinator.waitForShutdown();

  assert.equal(quitCalls.length, 1);
  assert.ok(logs.some((l) => /confirmation tardive/.test(l.msg) && /finalement confirmees arretees/.test(l.msg)));
  assert.deepEqual(shutdownDiagnosticCalls, [], "une confirmation tardive totalement reussie ne doit laisser AUCUN diagnostic (rien n'est reellement reste non resolu)");
});

test("P2-1b. confirmation tardive PENDANT une fermeture serveur deja en cours : toujours non resolu -> diagnostic avec les providers REELS, jamais inventes", async () => {
  const logs = [];
  const { quit, calls: quitCalls } = makeFakeQuit();
  const { closeServer } = makeFakeCloseServer(300);
  const shutdownDiagnosticCalls = [];
  const coordinator = createShutdownCoordinator({
    stopAllChildren: () => new Promise((resolve) => setTimeout(() => resolve({ terminated: ["claude"], ownershipLost: [], unconfirmed: ["codex"], pending: [], notRunning: [] }), 100)),
    closeServer,
    quit,
    deadlineMs: 50,
    logDebug: (level, msg) => logs.push({ level, msg }),
    persistShutdownDiagnostic: (payload) => shutdownDiagnosticCalls.push(payload),
    captureProviderSnapshot: () => ({ claude: "stopping", codex: "stopping" }),
  });
  coordinator.handleBeforeQuit({ preventDefault: () => {} });
  await coordinator.waitForShutdown();

  assert.equal(quitCalls.length, 1);
  assert.ok(logs.some((l) => /confirmation tardive/.test(l.msg) && /codex/.test(l.msg)));
  assert.equal(shutdownDiagnosticCalls.length, 1, "doit persister exactement une fois, avec le resultat REEL tardif, pas l'instantane initial");
  assert.equal(shutdownDiagnosticCalls[0].reasonCode, "unresolved_ownership");
  assert.deepEqual(shutdownDiagnosticCalls[0].unresolvedProviders, ["codex"]);
});

test("P2-2. fermeture immediate du serveur (closeServer synchrone) : quit() n'attend JAMAIS la confirmation tardive, aucune attente ajoutee", async () => {
  const { quit, calls: quitCalls } = makeFakeQuit();
  const { closeServer } = makeFakeCloseServer(0); // synchrone, aucun delai
  const shutdownDiagnosticCalls = [];
  let strayResolvedAt = null;
  const coordinator = createShutdownCoordinator({
    stopAllChildren: () =>
      new Promise((resolve) => {
        setTimeout(() => {
          strayResolvedAt = Date.now();
          resolve({ terminated: ["claude"], ownershipLost: [], unconfirmed: [], pending: [], notRunning: [] });
        }, 300); // bien APRES deadlineMs ET apres la fermeture (immediate) du serveur
      }),
    closeServer,
    quit,
    deadlineMs: 50,
    logDebug: () => {},
    persistShutdownDiagnostic: (payload) => shutdownDiagnosticCalls.push(payload),
    captureProviderSnapshot: () => ({ claude: "stopping" }),
  });
  const t0 = Date.now();
  coordinator.handleBeforeQuit({ preventDefault: () => {} });
  await coordinator.waitForShutdown();
  const quitAt = Date.now();

  assert.equal(quitCalls.length, 1);
  assert.ok(quitAt - t0 < 250, `quit() doit survenir bien avant la resolution tardive (300ms), observe=${quitAt - t0}ms`);
  assert.ok(strayResolvedAt === null || quitAt <= strayResolvedAt, "quit() ne doit jamais attendre la promesse orpheline quand la fermeture serveur est deja immediate");
  // Rien de confirme a cet instant (l'instantane initial dit "stopping",
  // jamais "confirme non resolu") -> reasonCode generique, provider absent.
  assert.equal(shutdownDiagnosticCalls.length, 1);
  assert.equal(shutdownDiagnosticCalls[0].reasonCode, "deadline_exceeded");
  assert.deepEqual(shutdownDiagnosticCalls[0].unresolvedProviders, []);
});

test(
  "P2-3. deux providers reels avec des etats DIFFERENTS au moment du delai : un confirme non-resolu (ownership_lost), un toujours en verification (stopping) -- jamais confondus",
  { skip: IS_WINDOWS ? false : skipReason },
  async () => {
    const { service, ctrl } = makeStopAllHarness({ retryDelaysMs: [300, 300, 300] });

    // claude : harnais tue reellement AVANT toute demande de Stop -> au
    // moment ou stopAll() le lira, il sera deja ownership_lost (confirme).
    const pClaude = ctrl.startExecution("claude", process.execPath, DIRECT_LONG_RUNNING_ARGS);
    await waitFor(() => ctrl.getExecution("claude")?.state === "running", 5000);
    const rootClaude = ctrl.getExecution("claude").rootPid;
    const ownershipIdClaude = ctrl.getExecution("claude").ownershipId;
    trackExactFixture(rootClaude, { ownershipId: ownershipIdClaude, label: "test P2-3 racine claude ownership_lost" });
    const harnessPidClaude = processTree.getOwnershipState(ownershipIdClaude).harnessPid;
    process.kill(harnessPidClaude, "SIGKILL");
    await waitFor(() => !isAlive(harnessPidClaude), 3000);

    // codex : genuinement en cours d'arret (stopTracked ralenti), encore
    // "stopping" au moment du delai -- jamais confirme dans un sens ou l'autre.
    const pCodex = ctrl.startExecution("codex", CMD_EXE, ["/c", "ping -t 127.0.0.1 >NUL"]);
    await waitFor(() => ctrl.getExecution("codex")?.state === "running", 5000);
    const rootCodex = ctrl.getExecution("codex").rootPid;
    const ownershipIdCodex = ctrl.getExecution("codex").ownershipId;
    trackExactFixture(rootCodex, { ownershipId: ownershipIdCodex, label: "test P2-3 racine codex" });

    const original = processTree.stopTracked;
    processTree.stopTracked = async (id) => {
      if (id === ownershipIdCodex) {
        await sleep(800); // plus long que le deadlineMs du test ci-dessous
      }
      return original(id);
    };

    const logs = [];
    const { quit, calls: quitCalls } = makeFakeQuit();
    const { closeServer } = makeFakeCloseServer();
    const shutdownDiagnosticCalls = [];
    try {
      const coordinator = createShutdownCoordinator({
        stopAllChildren: () => service.stopAll({ requestId: "electron-quit-P2-3" }),
        closeServer,
        quit,
        deadlineMs: 300, // claude deja ownership_lost depuis longtemps ; codex encore "stopping" a cet instant
        logDebug: (level, msg) => logs.push({ level, msg }),
        persistShutdownDiagnostic: (payload) => shutdownDiagnosticCalls.push(payload),
        captureProviderSnapshot: () => ({
          claude: ctrl.getExecution("claude")?.state ?? null,
          codex: ctrl.getExecution("codex")?.state ?? null,
        }),
      });
      coordinator.handleBeforeQuit({ preventDefault: () => {} });
      await coordinator.waitForShutdown();

      assert.equal(quitCalls.length, 1);
      assert.ok(
        logs.some((l) => /verification toujours en cours/.test(l.msg) && /codex/.test(l.msg)),
        "codex (encore stopping) doit etre journalise comme en verification, jamais comme confirme"
      );
      assert.equal(shutdownDiagnosticCalls.length, 1);
      assert.equal(shutdownDiagnosticCalls[0].reasonCode, "unresolved_ownership", "claude (ownership_lost, confirme) doit faire basculer le reasonCode");
      assert.deepEqual(
        shutdownDiagnosticCalls[0].unresolvedProviders,
        ["claude"],
        "SEUL claude (confirme) doit apparaitre -- jamais codex, dont rien n'est encore confirme a cet instant"
      );
    } finally {
      processTree.stopTracked = original;
      await Promise.race([pCodex, sleep(2000)]);
      await Promise.race([pClaude, sleep(500)]);
    }
  }
);

// --- SHUTDOWN-P2, point 7 : non-regression structurelle des protections
// Windows -- aucune cancellation n'est jamais introduite -----------------

test("P2-4. aucun AbortController/AbortSignal n'est jamais introduit dans processTree.js ou executionOwnership.js (aucune cancellation de l'autorite de terminaison)", () => {
  const fsSync = require("node:fs");
  const processTreeSource = fsSync.readFileSync(require.resolve("../orchestrator/processTree"), "utf8");
  const executionOwnershipSource = fsSync.readFileSync(require.resolve("../orchestrator/executionOwnership"), "utf8");
  assert.doesNotMatch(processTreeSource, /AbortController|AbortSignal/);
  assert.doesNotMatch(executionOwnershipSource, /AbortController|AbortSignal/);
});

test("P2-5. les valeurs par defaut deadlineMs=5000 et serverCloseFallbackMs=2000 n'ont pas change (aucun changement de timeout)", () => {
  const fsSync = require("node:fs");
  const coordinatorSource = fsSync.readFileSync(require.resolve("../orchestrator/shutdownCoordinator"), "utf8");
  assert.match(coordinatorSource, /deadlineMs\s*=\s*5000/);
  assert.match(coordinatorSource, /serverCloseFallbackMs\s*=\s*2000/);
  const mainJsSource = fsSync.readFileSync(require.resolve("../main"), "utf8");
  const serverJsSource = fsSync.readFileSync(require.resolve("../server"), "utf8");
  assert.ok((mainJsSource.match(/deadlineMs:\s*5000/g) || []).length >= 1);
  assert.ok((serverJsSource.match(/deadlineMs:\s*5000/g) || []).length >= 1);
});

test("N. Electron before-quit reentrant : aucune boucle recursive, une seule sequence d'arret reellement executee", async () => {
  let stopAllCalls = 0;
  const { quit, calls: quitCalls } = makeFakeQuit();
  const { closeServer, calls: closeCalls } = makeFakeCloseServer();
  const coordinator = createShutdownCoordinator({
    stopAllChildren: async () => {
      stopAllCalls++;
      return { terminated: [], ownershipLost: [], unconfirmed: [], pending: [], notRunning: ["claude", "codex"] };
    },
    closeServer,
    quit,
    deadlineMs: 1000,
    logDebug: () => {},
  });

  let preventedCount = 0;
  const event = () => ({ preventDefault: () => { preventedCount++; } });
  const first = coordinator.handleBeforeQuit(event());
  const second = coordinator.handleBeforeQuit(event()); // avant-quit qui se redeclenche immediatement
  const third = coordinator.handleBeforeQuit(event()); // ex: notre propre quit() final qui redeclenche before-quit

  assert.equal(first, true, "le premier appel prend en charge l'arret");
  assert.equal(second, false, "un second appel pendant que l'arret est deja en cours ne doit rien refaire");
  assert.equal(third, false);
  assert.equal(preventedCount, 1, "preventDefault() ne doit etre appele qu'une seule fois");

  await coordinator.waitForShutdown();
  assert.equal(stopAllCalls, 1, "stopAllChildren ne doit jamais etre appele plus d'une fois");
  assert.equal(closeCalls.length, 1);
  assert.equal(quitCalls.length, 1, "quit() ne doit etre appele qu'une seule fois — aucune boucle recursive");
});

// --- O/P. Provider bloque tant que l'ownership est non resolue, reutilisable
// uniquement apres confirmation ---------------------------------------------

test(
  "O/P. le provider reste bloque tant qu'une ownership reste non resolue, et ne redevient reellement utilisable qu'apres une terminaison CONFIRMEE",
  { skip: IS_WINDOWS ? false : skipReason },
  async () => {
    const { ctrl, busy } = makeStopAllHarness();
    const pA = ctrl.startExecution("claude", CMD_EXE, ["/c", DETACHED_DESCENDANT_CMD]);
    await waitFor(() => ctrl.getExecution("claude")?.state === "running", 5000);
    const rootPid = ctrl.getExecution("claude").rootPid;

    await waitFor(() => !isAlive(rootPid), 3000);
    // Reconciliation en cours (descendant peut-etre encore vivant) : tenter
    // une nouvelle execution DOIT etre refuse tant que ce n'est pas confirme.
    let rejected = false;
    try {
      await ctrl.startExecution("claude", CMD_EXE, ["/c", "ver >NUL"]);
    } catch (err) {
      rejected = err.code === "PROVIDER_BUSY";
    }
    assert.equal(rejected, true, "le provider doit rester bloque tant que l'ownership precedente n'est pas confirmee");

    const finalState = await ctrl.stopExecution("claude");
    assert.equal(finalState.outcome, "stopped");
    assert.equal(busy.claude, false);

    // Desormais, et SEULEMENT desormais, une nouvelle execution doit demarrer proprement.
    const pB = ctrl.startExecution("claude", CMD_EXE, ["/c", "ver >NUL"]);
    const resultB = await pB;
    assert.equal(resultB.stoppedByUser, false);
    assert.ok(!resultB.error);
    await pA;
  }
);

// --- Q. les callbacks perimes d'une ancienne execution ne peuvent jamais
// effacer une execution plus recente ----------------------------------------

test(
  "Q. un callback tardif d'une ancienne execution ne peut jamais effacer/corrompre le record d'une execution plus recente pour le meme provider",
  { skip: IS_WINDOWS ? false : skipReason },
  async () => {
    const { ctrl } = makeStopAllHarness();
    const pA = ctrl.startExecution("claude", CMD_EXE, ["/c", "ping -t 127.0.0.1 >NUL"]);
    await waitFor(() => ctrl.getExecution("claude")?.state === "running", 5000);
    const ownershipIdA = ctrl.getExecution("claude").ownershipId;

    await ctrl.stopExecution("claude"); // A confirmee terminee, slot libere
    assert.equal(ctrl.getExecution("claude"), null);

    const pB = ctrl.startExecution("claude", CMD_EXE, ["/c", "ping -t 127.0.0.1 >NUL"]);
    await waitFor(() => ctrl.getExecution("claude")?.state === "running", 5000);
    const recB = ctrl.getExecution("claude");
    const ownershipIdB = recB.ownershipId;
    assert.notEqual(ownershipIdA, ownershipIdB);

    // Un appel tardif "perime" cible explicitement A par SON ownershipId
    // (jamais par provider) : il ne peut structurellement pas toucher B.
    const staleResult = await processTree.stopTracked(ownershipIdA).catch((e) => ({ ok: false, reasonCode: e.reasonCode }));
    assert.ok(staleResult.reasonCode === "PROCESS_TREE_UNTRACKED" || staleResult.ok === true, "A est deja termine/oublie, jamais confondu avec B");

    assert.equal(ctrl.getExecution("claude").ownershipId, ownershipIdB, "B doit rester totalement intact");
    await ctrl.stopExecution("claude");
    await pB;
  }
);

// --- R. un processus non lie survit a chaque scenario -----------------------
// (verifie explicitement DANS A, E, L ci-dessus ; test dedie supplementaire
// combinant Stop All + un scenario degrade dans le MEME run pour une preuve
// bout en bout independante.)

test(
  "R. un processus totalement non lie survit a un Stop All qui traite a la fois un arret normal ET une ownership_lost",
  { skip: IS_WINDOWS ? false : skipReason },
  async () => {
    const bystander = rawSpawn("ping", ["-t", "127.0.0.1"], { stdio: "ignore", windowsHide: true });
    await new Promise((resolve) => bystander.once("spawn", resolve));
    trackExactFixture(bystander.pid, { label: "test R bystander" });
    try {
      const { service, ctrl } = makeStopAllHarness();
      const pClaude = ctrl.startExecution("claude", CMD_EXE, ["/c", "ping -t 127.0.0.1 >NUL"]);
      const pCodex = ctrl.startExecution("codex", process.execPath, DIRECT_LONG_RUNNING_ARGS);
      await waitFor(() => ctrl.getExecution("claude")?.state === "running" && ctrl.getExecution("codex")?.state === "running", 5000);
      const rootClaude = ctrl.getExecution("claude").rootPid;
      const rootCodex = ctrl.getExecution("codex").rootPid;
      const codexOwnershipId = ctrl.getExecution("codex").ownershipId;
      trackExactFixture(rootCodex, { ownershipId: codexOwnershipId, label: "test R racine codex ownership_lost" });
      const codexHarnessPid = processTree.getOwnershipState(codexOwnershipId).harnessPid;
      process.kill(codexHarnessPid, "SIGKILL");
      await waitFor(() => !isAlive(codexHarnessPid), 3000);

      await service.stopAll({ requestId: "R" });

      assert.equal(isAlive(rootClaude), false);
      assert.equal(isAlive(bystander.pid), true, "le bystander doit survivre, meme avec un scenario degrade en parallele");
      await pClaude;
      await Promise.race([pCodex, sleep(300)]);
    } finally {
      await terminateExactFixture({ pid: bystander.pid, label: "test R bystander" });
    }
  }
);
