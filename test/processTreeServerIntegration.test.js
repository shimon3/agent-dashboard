// test/processTreeServerIntegration.test.js — SEC-P0.7B-FIX1 : verifie
// orchestrator/executionOwnership.js — LA MEME IMPLEMENTATION que server.js
// utilise reellement pour runOnce/activeExecutions/stopExecution (voir
// server.js: executionOwnership = createExecutionOwnershipController(...)) —
// contre de vrais processus Windows, via orchestrator/processTree.js.
//
// SEC-P0.7B (revue independante) avait releve qu'un MIROIR manuscrit de
// cette machine a etats dans ce fichier pouvait faire passer toute la suite
// alors que le vrai code de server.js contenait un defaut reel (activeExecutions
// efface trop tot a la sortie naturelle de la racine). Ce fichier n'importe
// et n'exerce donc plus qu'UNE SEULE implementation, partagee avec server.js
// (voir orchestrator/executionOwnership.js) : aucune logique de cycle de vie
// n'est reecrite ici, uniquement de la preparation de test (processus reels,
// attente de conditions, monkey-patch temporaire et cible de
// processTree.stopTracked pour simuler un timeout/une perte de harnais SANS
// jamais toucher a un vrai processus).

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawn: rawSpawn } = require("node:child_process");

const processTree = require("../orchestrator/processTree");
const { createExecutionOwnershipController } = require("../orchestrator/executionOwnership");

const IS_WINDOWS = process.platform === "win32";
const CMD_EXE = "C:\\Windows\\System32\\cmd.exe";
const skipReason = "SEC-P0.7B-FIX1 cible le mecanisme Windows Job Object (via processTree.js) ; suite sautee ailleurs.";
const STARTUP_TIMEOUT_MS = 15000;
const CLEANUP_TIMEOUT_MS = 30000;

function isAlive(pid) {
  if (typeof pid !== "number" || !Number.isFinite(pid)) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitUntil(fn, { timeoutMs = 5000, intervalMs = 50 } = {}) {
  const deadline = Date.now() + timeoutMs;
  // eslint-disable-next-line no-constant-condition
  while (true) {
    if (await fn()) return true;
    if (Date.now() >= deadline) return false;
    // eslint-disable-next-line no-await-in-loop
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
}

async function terminateExactFixture({ pid, ownershipId = null, label }) {
  assert.ok(Number.isInteger(pid) && pid > 0, `${label}: PID exact invalide`);
  if (ownershipId) {
    const state = processTree.getOwnershipState(ownershipId);
    assert.ok(state, `${label}: ownership disparue avant le cleanup de fixture`);
    assert.equal(state.rootPid, pid, `${label}: le PID capture n'est plus la racine de cette ownership`);
  }
  if (isAlive(pid)) process.kill(pid, "SIGKILL");
  const terminated = await waitUntil(() => !isAlive(pid), { timeoutMs: 3000 });
  assert.equal(terminated, true, `${label}: le PID exact ${pid} doit etre reellement termine par le cleanup de test`);
}

function createDetachedNodeFixture(prefix) {
  const marker = path.join(os.tmpdir(), `${prefix}-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}.pid`);
  const childScript = "setInterval(() => {}, 1000)";
  const rootScript = [
    'const fs = require("node:fs");',
    'const { spawn } = require("node:child_process");',
    `const child = spawn(process.execPath, ["-e", ${JSON.stringify(childScript)}], { detached: true, stdio: "ignore", windowsHide: true });`,
    `fs.writeFileSync(${JSON.stringify(marker)}, String(child.pid), "utf8");`,
    "child.unref();",
    "setTimeout(() => process.exit(0), 1000);",
  ].join("");
  return { marker, command: process.execPath, args: ["-e", rootScript] };
}

async function readFixturePid(marker, label) {
  const written = await waitUntil(() => fs.existsSync(marker) && fs.readFileSync(marker, "utf8").trim().length > 0, { timeoutMs: 3000 });
  assert.equal(written, true, `${label}: le PID du descendant doit etre publie par la fixture`);
  const pid = Number(fs.readFileSync(marker, "utf8").trim());
  assert.ok(Number.isInteger(pid) && pid > 0, `${label}: PID descendant invalide`);
  return pid;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function withTimeout(promise, timeoutMs, label) {
  let timer;
  return Promise.race([
    Promise.resolve(promise),
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(`${label}: delai de ${timeoutMs} ms depasse`)), timeoutMs);
    }),
  ]).finally(() => clearTimeout(timer));
}

let controllersThisTest = [];

function cleanupDiagnostic(ctrl, provider, ownershipId) {
  const execution = ctrl.getExecution(provider);
  const effectiveOwnershipId = ownershipId || (execution && execution.ownershipId) || null;
  return {
    provider,
    execution: execution
      ? {
          executionId: execution.executionId,
          ownershipId: execution.ownershipId,
          rootPid: execution.rootPid,
          state: execution.state,
          spawnPhase: execution.spawnPhase,
          stopRequested: execution.stopRequested,
          lastResult: execution.lastResult,
        }
      : null,
    ownership: effectiveOwnershipId ? processTree.getOwnershipState(effectiveOwnershipId) : null,
    resources: effectiveOwnershipId ? processTree.__getRecordDebugForTests(effectiveOwnershipId) : null,
  };
}

async function cleanupControllerProvider(ctrl, provider) {
  let execution = ctrl.getExecution(provider);
  if (!execution) return;

  let ownershipId = execution.ownershipId || null;
  let stopResult = await withTimeout(ctrl.stopExecution(provider), CLEANUP_TIMEOUT_MS, `afterEach ${provider}: stopExecution initial`);

  if (stopResult.outcome === "pending") {
    const ownershipPublishedOrGone = await waitUntil(() => {
      const current = ctrl.getExecution(provider);
      if (current && current.ownershipId) ownershipId = current.ownershipId;
      return current === null || !!(current && current.ownershipId);
    }, { timeoutMs: STARTUP_TIMEOUT_MS });
    assert.equal(
      ownershipPublishedOrGone,
      true,
      `afterEach ${provider}: ownership non publiee apres un Stop pending: ${JSON.stringify(cleanupDiagnostic(ctrl, provider, ownershipId))}`
    );

    execution = ctrl.getExecution(provider);
    if (execution && execution.state !== "ownership_lost") {
      stopResult = await withTimeout(ctrl.stopExecution(provider), CLEANUP_TIMEOUT_MS, `afterEach ${provider}: stopExecution apres publication`);
    }
  }

  execution = ctrl.getExecution(provider);
  if (execution && execution.ownershipId) ownershipId = execution.ownershipId;

  if (execution && execution.state === "ownership_lost") {
    assert.ok(ownershipId, `afterEach ${provider}: ownership_lost sans ownershipId`);
    const verified = await processTree.verifyTerminated(ownershipId, { timeoutMs: 5000 });
    assert.equal(
      verified.ok,
      true,
      `afterEach ${provider}: ownership_lost avec ressources encore actives: ${JSON.stringify({ verified, diagnostic: cleanupDiagnostic(ctrl, provider, ownershipId) })}`
    );
    return;
  }

  const converged = await waitUntil(() => ctrl.getExecution(provider) === null, { timeoutMs: CLEANUP_TIMEOUT_MS });
  assert.equal(
    converged,
    true,
    `afterEach ${provider}: terminaison non confirmee (${stopResult.outcome}): ${JSON.stringify(cleanupDiagnostic(ctrl, provider, ownershipId))}`
  );

  if (ownershipId) {
    const verified = await processTree.verifyTerminated(ownershipId, { timeoutMs: 5000 });
    assert.equal(
      verified.ok,
      true,
      `afterEach ${provider}: processus encore actif apres convergence: ${JSON.stringify({ verified, diagnostic: cleanupDiagnostic(ctrl, provider, ownershipId) })}`
    );
  }
}

function createController(providers, opts = {}) {
  const busy = {};
  for (const p of providers) busy[p] = false;
  const events = [];
  const ctrl = createExecutionOwnershipController({
    processTree,
    busy,
    retryDelaysMs: opts.retryDelaysMs || [50, 100, 150],
    logDebug: opts.logDebug || (() => {}),
    broadcast: opts.broadcast || ((msg) => events.push(msg)),
  });
  controllersThisTest.push({ ctrl, providers: [...providers] });
  return { ctrl, busy, events };
}

async function runningState(ctrl, provider, { timeoutMs = STARTUP_TIMEOUT_MS } = {}) {
  const reachedRunning = await waitUntil(
    () => ctrl.getExecution(provider) && ctrl.getExecution(provider).state === "running",
    { timeoutMs }
  );
  assert.equal(
    reachedRunning,
    true,
    `${provider}: l'execution doit atteindre running dans le delai borne: ${JSON.stringify(cleanupDiagnostic(ctrl, provider, null))}`
  );
  return ctrl.getExecution(provider);
}

test.beforeEach(() => {
  controllersThisTest = [];
});

test.afterEach(async () => {
  const cleanupFailures = [];
  for (const { ctrl, providers } of controllersThisTest) {
    for (const provider of providers) {
      try {
        // eslint-disable-next-line no-await-in-loop
        await cleanupControllerProvider(ctrl, provider);
      } catch (err) {
        cleanupFailures.push(`${provider}: ${err.message}`);
      }
    }
  }
  controllersThisTest = [];
  assert.deepEqual(cleanupFailures, [], `afterEach: cleanup incomplet: ${cleanupFailures.join(" | ")}`);
});

// "start /b" seul rend la main quasi instantanement (cmd.exe root sort en
// quelques ms) : trop rapide pour etre observe de facon fiable par un
// polling a 50ms (fenetre "running" parfois plus courte que l'intervalle de
// poll). On fait donc rester la racine vivante ~1s (second ping bloquant
// APRES le start /b) tout en laissant quand meme un vrai descendant detache
// (le premier ping -t, sans -n) survivre a la sortie de la racine — meme
// scenario "racine sort, descendant detache reste" que start /b seul, mais
// avec une fenetre "running" fiable pour les tests.
const DETACHED_DESCENDANT_CMD = "start /b ping -t 127.0.0.1 >NUL & ping -n 2 127.0.0.1 >NUL";

// --- 1/2/3. lancement tracke, Stop enfant direct, Stop enfant->petit-enfant

test(
  "1/2. startExecution tracke : stopExecution confirme la terminaison reelle et libere busy/activeExecutions",
  { skip: IS_WINDOWS ? false : skipReason },
  async () => {
    const { ctrl, busy } = createController(["claude"]);
    const p = ctrl.startExecution("claude", CMD_EXE, ["/c", "ping -t 127.0.0.1 >NUL"]);
    const running = await runningState(ctrl, "claude");
    assert.equal(busy.claude, true);
    assert.equal(isAlive(running.rootPid), true);

    const stopRes = await ctrl.stopExecution("claude");
    assert.equal(stopRes.outcome, "stopped", JSON.stringify(stopRes));

    const final = await p;
    assert.equal(final.stoppedByUser, true);
    assert.equal(busy.claude, false);
    assert.equal(ctrl.getExecution("claude"), null);
  }
);

test(
  "3. Stop enfant -> petit-enfant : toute la chaine meurt, jamais seulement la racine",
  { skip: IS_WINDOWS ? false : skipReason },
  async () => {
    const { ctrl } = createController(["claude"]);
    ctrl.startExecution("claude", CMD_EXE, ["/c", "cmd /c ping -t 127.0.0.1 >NUL"]);
    const running = await runningState(ctrl, "claude");
    await sleep(400);

    const stopRes = await ctrl.stopExecution("claude");
    assert.equal(stopRes.outcome, "stopped", JSON.stringify(stopRes));
    assert.equal(isAlive(running.rootPid), false);
  }
);

// --- 4. Permanent test #1 : root exit + descendant remains -> ownership
// reste ADRESSABLE via l'API pendant toute la reconciliation, jamais
// simplement efface parce que la racine a quitte (SEC-P0.7B, defaut HIGH).

test(
  "4. la racine sort naturellement avant un descendant detache : l'ownership reste API-adressable pendant la reconciliation, puis se termine",
  { skip: IS_WINDOWS ? false : skipReason },
  async () => {
    const { ctrl, busy } = createController(["claude"]);
    const p = ctrl.startExecution("claude", CMD_EXE, ["/c", DETACHED_DESCENDANT_CMD]);
    const running = await runningState(ctrl, "claude");
    const rootPid = running.rootPid;
    const ownershipId = running.ownershipId;

    // Une fois le descendant reellement detache, la terminaison via Job
    // Object peut etre confirmee tres vite (souvent quelques ms) : sans
    // aide, la fenetre de reconciliation ("racine morte, arbre pas encore
    // confirme termine") peut etre plus courte que l'intervalle de poll de
    // ce test et donc invisible. On retarde deliberement la PREMIERE tentative
    // reelle de stopTracked (celle declenchee automatiquement par la sortie
    // de la racine) pour rendre cette fenetre observable de facon
    // deterministe — le comportement REEL de reconciliation (retry borne,
    // meme ownershipId, etc.) n'est pas modifie, seulement retarde une fois.
    const original = processTree.stopTracked;
    let intercepted = false;
    processTree.stopTracked = async (id, opts) => {
      if (!intercepted && id === ownershipId) {
        intercepted = true;
        await sleep(500);
      }
      return original(id, opts);
    };

    try {
      const rootExited = await waitUntil(() => !isAlive(rootPid), { timeoutMs: 3000 });
      assert.equal(rootExited, true);

      // Invariant central FIX1 : la racine a quitte, mais le descendant
      // detache (start /b) est tres probablement encore vivant -> l'execution
      // DOIT rester visible/adressable via ownershipId, jamais NOT_RUNNING.
      const duringReconcile = ctrl.getExecution("claude");
      assert.notEqual(duringReconcile, null, "activeExecutions ne doit JAMAIS etre efface uniquement parce que la racine a quitte");
      assert.equal(duringReconcile.ownershipId, ownershipId, "meme ownershipId pendant toute la reconciliation");
    } finally {
      processTree.stopTracked = original;
    }

    // runOnce (ici startExecution) se resout des la sortie de la racine —
    // comportement cote appelant preserve — mais busy/activeExecutions ne se
    // liberent que quand l'arbre POSSEDE entier est confirme termine.
    const final = await p;
    assert.equal(typeof final.code, "number");

    const reconciled = await waitUntil(() => ctrl.getExecution("claude") === null, { timeoutMs: 3000 });
    assert.equal(reconciled, true, "l'execution doit finir par etre effacee une fois l'arbre entier confirme termine");
    assert.equal(busy.claude, false);

    const verify = await processTree.verifyTerminated(ownershipId, { timeoutMs: 3000 });
    assert.equal(verify.ok, true, `descendant doit finir termine par la reconciliation: ${JSON.stringify(verify)}`);
  }
);

// --- 5. Stop ne rapporte succes qu'apres verification -----------------------

test(
  "5. Stop ne rapporte jamais succes sans terminaison verifiee (jamais sur la seule emission d'un signal)",
  { skip: IS_WINDOWS ? false : skipReason },
  async () => {
    const { ctrl } = createController(["claude"]);
    ctrl.startExecution("claude", CMD_EXE, ["/c", "ping -t 127.0.0.1 >NUL"]);
    const running = await runningState(ctrl, "claude");
    const rootPid = running.rootPid;
    const ownershipId = running.ownershipId;

    const stopRes = await ctrl.stopExecution("claude");
    assert.equal(stopRes.outcome, "stopped");
    assert.equal(isAlive(rootPid), false);
    const verify = await processTree.verifyTerminated(ownershipId);
    assert.equal(verify.ok, true, JSON.stringify(verify));
  }
);

// --- 6/7/8. STOP_TIMEOUT retry / exhaustion / retry manuel ulterieur -------

test(
  "6. STOP_TIMEOUT recuperable : le retry borne (module reel) reussit sur la MEME ownership",
  { skip: IS_WINDOWS ? false : skipReason },
  async () => {
    const { ctrl } = createController(["claude"]);
    ctrl.startExecution("claude", CMD_EXE, ["/c", "ping -t 127.0.0.1 >NUL"]);
    const running = await runningState(ctrl, "claude");
    const ownershipId = running.ownershipId;

    const originalStopTracked = processTree.stopTracked;
    let callCount = 0;
    processTree.stopTracked = (id, opts) => {
      callCount++;
      return callCount === 1 ? originalStopTracked(id, { timeoutMs: 1 }) : originalStopTracked(id, opts);
    };
    try {
      const outcome = await ctrl.stopTrackedWithBoundedRetry(ownershipId);
      assert.equal(outcome.outcome, "stopped", JSON.stringify(outcome));
      assert.ok(callCount >= 2, "le retry doit reellement avoir ete tente");
    } finally {
      processTree.stopTracked = originalStopTracked;
    }
  }
);

test(
  "7. retries repetes epuises (module reel) : jamais un succes, ownership PRESERVEE",
  { skip: IS_WINDOWS ? false : skipReason },
  async () => {
    const { ctrl } = createController(["claude"], { retryDelaysMs: [20, 20, 20] });
    ctrl.startExecution("claude", CMD_EXE, ["/c", "ping -t 127.0.0.1 >NUL"]);
    const running = await runningState(ctrl, "claude");
    const ownershipId = running.ownershipId;
    const rootPid = running.rootPid;

    const originalStopTracked = processTree.stopTracked;
    let callCount = 0;
    processTree.stopTracked = async (id) => {
      callCount++;
      return { ok: false, reasonCode: "PROCESS_TREE_STOP_TIMEOUT", ownershipId: id, message: "simulated" };
    };
    let outcome;
    try {
      outcome = await ctrl.stopTrackedWithBoundedRetry(ownershipId);
    } finally {
      processTree.stopTracked = originalStopTracked;
    }
    assert.equal(outcome.outcome, "timeout_exhausted", JSON.stringify(outcome));
    assert.equal(callCount, 4, "1 tentative initiale + 3 retries, jamais plus, jamais moins");

    const state = processTree.getOwnershipState(ownershipId);
    assert.ok(state, "l'ownership ne doit jamais avoir ete detruite/oubliee apres epuisement des retries");
    assert.notEqual(state.state, "ownership_lost", "un epuisement de timeout n'est jamais une perte de harnais");
    assert.equal(isAlive(rootPid), true, "le processus ne doit jamais avoir ete tue par un mecanisme de repli pendant les retries");

    const cleanup = await originalStopTracked(ownershipId, { timeoutMs: 5000 });
    assert.equal(cleanup.ok, true);
  }
);

test(
  "8. un Stop utilisateur ULTERIEUR peut retenter sur la MEME ownership apres un epuisement precedent",
  { skip: IS_WINDOWS ? false : skipReason },
  async () => {
    const { ctrl } = createController(["claude"], { retryDelaysMs: [20, 20, 20] });
    ctrl.startExecution("claude", CMD_EXE, ["/c", "ping -t 127.0.0.1 >NUL"]);
    const running = await runningState(ctrl, "claude");
    const ownershipId = running.ownershipId;
    const rootPid = running.rootPid;

    const originalStopTracked = processTree.stopTracked;
    processTree.stopTracked = async (id) => ({ ok: false, reasonCode: "PROCESS_TREE_STOP_TIMEOUT", ownershipId: id, message: "simulated" });
    let firstOutcome;
    try {
      firstOutcome = await ctrl.stopTrackedWithBoundedRetry(ownershipId);
    } finally {
      processTree.stopTracked = originalStopTracked;
    }
    assert.equal(firstOutcome.outcome, "timeout_exhausted");
    assert.equal(isAlive(rootPid), true);

    const secondOutcome = await ctrl.stopTrackedWithBoundedRetry(ownershipId);
    assert.equal(secondOutcome.outcome, "stopped", JSON.stringify(secondOutcome));
    assert.equal(isAlive(rootPid), false);
  }
);

// --- 9. HARNESS_LOST jamais de repli -----------------------------------

test(
  "9. HARNESS_LOST : jamais de succes, jamais de repli PID/nom/direct-child, bystander intact",
  { skip: IS_WINDOWS ? false : skipReason },
  async () => {
    // Le bystander reste un processus externe direct. Le processus tracke est
    // aussi une racine directe : ce scenario exerce HARNESS_LOST/fail-closed,
    // pas la terminaison d'un arbre parent/enfant.
    const bystander = rawSpawn("ping", ["-t", "127.0.0.1"], { stdio: "ignore", windowsHide: true });
    await new Promise((resolve) => bystander.once("spawn", resolve));

    try {
      const { ctrl } = createController(["claude"]);
      ctrl.startExecution("claude", process.execPath, ["-e", "setInterval(() => {}, 1000)"]);
      const running = await runningState(ctrl, "claude");
      const ownershipId = running.ownershipId;
      const rootPid = running.rootPid;
      const harnessPid = processTree.getOwnershipState(ownershipId).harnessPid;

      process.kill(harnessPid, "SIGKILL"); // exact PID, propre harnais, jamais un nom
      await waitUntil(() => !isAlive(harnessPid), { timeoutMs: 3000 });

      const stopRes = await ctrl.stopExecution("claude");
      assert.equal(stopRes.outcome, "ownership_lost", JSON.stringify(stopRes));
      assert.equal(isAlive(bystander.pid), true, "un processus non lie ne doit jamais etre touche, meme en cas de perte du harnais");

      await terminateExactFixture({ pid: rootPid, ownershipId, label: "test 9 racine trackee" });
    } finally {
      await terminateExactFixture({ pid: bystander.pid, label: "test 9 bystander" });
    }
  }
);

// --- 10. double Stop ---------------------------------------------------

test(
  "10. double Stop (sequentiel) : idempotent, jamais d'erreur",
  { skip: IS_WINDOWS ? false : skipReason },
  async () => {
    const { ctrl } = createController(["claude"]);
    ctrl.startExecution("claude", CMD_EXE, ["/c", "ping -t 127.0.0.1 >NUL"]);
    await runningState(ctrl, "claude");

    const first = await ctrl.stopExecution("claude");
    assert.equal(first.outcome, "stopped");
    const second = await ctrl.stopExecution("claude");
    assert.equal(second.outcome, "not_running");
  }
);

// --- 11. sortie naturelle ------------------------------------------------

test(
  "11. sortie naturelle (sans descendant) : startExecution se resout une seule fois, busy/activeExecutions se liberent",
  { skip: IS_WINDOWS ? false : skipReason },
  async () => {
    const { ctrl, busy } = createController(["claude"]);
    const p = ctrl.startExecution("claude", CMD_EXE, ["/c", "ver >NUL"]);
    const final = await p;
    assert.equal(typeof final.code, "number");
    assert.equal(final.stoppedByUser, false);
    const reconciled = await waitUntil(() => ctrl.getExecution("claude") === null, { timeoutMs: 2000 });
    assert.equal(reconciled, true);
    assert.equal(busy.claude, false);
  }
);

// --- 12. course Stop / sortie naturelle -------------------------------------

test(
  "12. course Stop / sortie naturelle : jamais de double resolution, jamais d'etat incoherent",
  { skip: IS_WINDOWS ? false : skipReason },
  async () => {
    const { ctrl, busy } = createController(["claude"]);
    const p = ctrl.startExecution("claude", CMD_EXE, ["/c", "ping -n 2 127.0.0.1 >NUL"]); // sort naturellement apres ~1s
    await runningState(ctrl, "claude");

    const [stopRes, final] = await Promise.all([ctrl.stopExecution("claude"), p]);
    assert.equal(typeof final.code, "number");
    const reconciled = await waitUntil(() => ctrl.getExecution("claude") === null, { timeoutMs: 2000 });
    assert.equal(reconciled, true);
    assert.equal(busy.claude, false);
    assert.ok(["stopped", "not_running"].includes(stopRes.outcome), JSON.stringify(stopRes));
  }
);

// --- 13. Permanent test #12 : nouvelle execution ne peut jamais ecraser une
// ownership anterieure non resolue (SEC-P0.7B-FIX1, section 4 du correctif —
// jamais de retour a un simple slot mutable ecrasable).

test(
  "13. une nouvelle execution ne peut jamais ecraser l'ownership d'une execution anterieure non resolue pour le meme provider",
  { skip: IS_WINDOWS ? false : skipReason },
  async () => {
    const { ctrl } = createController(["claude"]);
    const first = ctrl.startExecution("claude", CMD_EXE, ["/c", DETACHED_DESCENDANT_CMD]);
    const running = await runningState(ctrl, "claude");
    const firstOwnershipId = running.ownershipId;
    const firstRootPid = running.rootPid;

    // Retarde deliberement la reconciliation automatique (meme remarque que
    // le test 4) pour garantir que l'ownership est encore GENUINEMENT non
    // resolue au moment ou l'on tente le second demarrage — sinon une
    // reconciliation deja terminee rendrait ce second demarrage legitime
    // (l'invariant de la section 4 protege une ownership NON RESOLUE,
    // jamais une ownership deja terminee).
    const original = processTree.stopTracked;
    let intercepted = false;
    processTree.stopTracked = async (id, opts) => {
      if (!intercepted && id === firstOwnershipId) {
        intercepted = true;
        await sleep(700);
      }
      return original(id, opts);
    };

    let stillFirst;
    try {
      // Meme pendant la reconciliation post-sortie-racine, une tentative de
      // demarrage concurrent pour le MEME provider doit etre refusee — jamais
      // silencieusement acceptee en ecrasant l'ownership existante.
      await waitUntil(() => !isAlive(firstRootPid), { timeoutMs: 3000 });
      assert.notEqual(ctrl.getExecution("claude"), null);

      await assert.rejects(
        () => ctrl.startExecution("claude", CMD_EXE, ["/c", "ver >NUL"]),
        (err) => err.code === "PROVIDER_BUSY"
      );

      // L'ownership d'origine reste inchangee apres le refus.
      stillFirst = ctrl.getExecution("claude");
      assert.ok(stillFirst, "l'execution d'origine doit rester adressable apres le refus du second demarrage");
      assert.equal(stillFirst.ownershipId, firstOwnershipId);
    } finally {
      processTree.stopTracked = original;
    }

    await ctrl.stopExecution("claude");
    await first;
  }
);

// --- 14. isolation Claude/Codex ---------------------------------------------

test(
  "14. isolation entre deux providers (Claude/Codex) : Stop de l'un laisse l'autre intact, stopRequested ne fuit jamais",
  { skip: IS_WINDOWS ? false : skipReason },
  async () => {
    const { ctrl } = createController(["claude", "codex"]);
    ctrl.startExecution("claude", CMD_EXE, ["/c", "cmd /c ping -t 127.0.0.1 >NUL"]);
    ctrl.startExecution("codex", CMD_EXE, ["/c", "cmd /c ping -t 127.0.0.1 >NUL"]);
    await runningState(ctrl, "claude");
    const codexRunning = await runningState(ctrl, "codex");
    await sleep(400);

    const codexRootPid = codexRunning.rootPid;
    const stopClaude = await ctrl.stopExecution("claude");
    assert.equal(stopClaude.outcome, "stopped", JSON.stringify(stopClaude));
    assert.equal(isAlive(codexRootPid), true, "l'execution Codex ne doit jamais etre affectee par l'arret de Claude");
    assert.equal(ctrl.getExecution("codex").stopRequested, false, "le stop demande sur claude ne doit jamais fuiter sur le record codex");

    const stopCodex = await ctrl.stopExecution("codex");
    assert.equal(stopCodex.outcome, "stopped", JSON.stringify(stopCodex));
    assert.equal(isAlive(codexRootPid), false);
  }
);

// --- 15. processus non lie survit -------------------------------------------

test(
  "15. un processus totalement non lie (hors startExecution) survit a un Stop tracke",
  { skip: IS_WINDOWS ? false : skipReason },
  async () => {
    const bystander = rawSpawn("ping", ["-t", "127.0.0.1"], { stdio: "ignore", windowsHide: true });
    await new Promise((resolve) => bystander.once("spawn", resolve));
    try {
      const { ctrl } = createController(["claude"]);
      ctrl.startExecution("claude", CMD_EXE, ["/c", "ping -t 127.0.0.1 >NUL"]);
      await runningState(ctrl, "claude");
      const stopRes = await ctrl.stopExecution("claude");
      assert.equal(stopRes.outcome, "stopped");
      assert.equal(isAlive(bystander.pid), true);
    } finally {
      await terminateExactFixture({ pid: bystander.pid, label: "test 15 bystander" });
    }
  }
);

// --- 16. Permanent test #7/8/9 : Stop pendant le demarrage (ownershipId pas
// encore connu) — succes de spawn et echec de spawn.

test(
  "16. Stop demande PENDANT le demarrage (avant ownershipId) + spawn REUSSIT : appliquee des que possible, jamais perdue",
  { skip: IS_WINDOWS ? false : skipReason },
  async () => {
    const { ctrl, busy } = createController(["claude"]);
    const p = ctrl.startExecution("claude", CMD_EXE, ["/c", "ping -t 127.0.0.1 >NUL"]);
    // Aucun `await` avant cet appel : state est garanti "starting" (voir
    // executionOwnership.js — l'appel a processTree.spawnTracked se fait de
    // facon synchrone dans l'executeur de la Promise, mais ne peut jamais
    // resoudre avant le prochain tick).
    assert.equal(ctrl.getExecution("claude").state, "starting");
    assert.equal(ctrl.getExecution("claude").ownershipId, null);

    const stopRes = await ctrl.stopExecution("claude");
    assert.equal(stopRes.outcome, "pending", JSON.stringify(stopRes));

    const final = await p;
    assert.equal(final.stoppedByUser, true, "le Stop demande pendant le demarrage doit etre reflete des que l'ownership est connue");
    const reconciled = await waitUntil(() => ctrl.getExecution("claude") === null, { timeoutMs: 3000 });
    assert.equal(reconciled, true);
    assert.equal(busy.claude, false);
  }
);

test(
  "16b. publication de spawn retardee : Stop pending converge sur le vrai Job Object sans fuite",
  { skip: IS_WINDOWS ? false : skipReason },
  async () => {
    const originalSpawnTracked = processTree.spawnTracked;
    let releasePublication;
    let publicationReleased = false;
    const publicationGate = new Promise((resolve) => {
      releasePublication = () => {
        if (publicationReleased) return;
        publicationReleased = true;
        resolve();
      };
    });
    let realSpawned = null;

    processTree.spawnTracked = async (...args) => {
      realSpawned = await originalSpawnTracked(...args);
      await publicationGate;
      return realSpawned;
    };

    const { ctrl, busy } = createController(["claude"]);
    let p;
    try {
      p = ctrl.startExecution("claude", CMD_EXE, ["/c", "ping -t 127.0.0.1 >NUL"]);
      const realJobStarted = await waitUntil(() => realSpawned !== null, { timeoutMs: STARTUP_TIMEOUT_MS });
      assert.equal(realJobStarted, true, "le vrai processus doit etre lance dans un Job Object avant de retarder sa publication");
      assert.equal(isAlive(realSpawned.rootPid), true, "la fixture reelle doit etre vivante avant le Stop pending");
      assert.equal(ctrl.getExecution("claude").state, "starting");
      assert.equal(ctrl.getExecution("claude").ownershipId, null);

      const pending = await ctrl.stopExecution("claude");
      assert.equal(pending.outcome, "pending", JSON.stringify(pending));
      assert.equal(busy.claude, true, "pending ne doit jamais liberer le provider avant confirmation");

      releasePublication();
      const final = await withTimeout(p, CLEANUP_TIMEOUT_MS, "16b: resolution de startExecution apres Stop pending");
      assert.equal(final.stoppedByUser, true);

      const converged = await waitUntil(() => ctrl.getExecution("claude") === null, { timeoutMs: CLEANUP_TIMEOUT_MS });
      assert.equal(converged, true, "le Stop pending doit converger apres publication de l'ownership exacte");
      assert.equal(busy.claude, false);

      const verified = await processTree.verifyTerminated(realSpawned.ownershipId, { timeoutMs: 5000 });
      assert.equal(verified.ok, true, `le vrai Job Object doit etre vide: ${JSON.stringify(verified)}`);
      assert.equal(isAlive(realSpawned.rootPid), false, "la racine reelle doit etre terminee");
    } finally {
      releasePublication();
      processTree.spawnTracked = originalSpawnTracked;
    }
  }
);

test(
  "17. Stop demande PENDANT le demarrage + spawn ECHOUE : l'echec de A est rapporte, B demarre proprement ensuite avec stopRequested=false",
  { skip: IS_WINDOWS ? false : skipReason },
  async () => {
    const { ctrl, busy } = createController(["claude"]);
    const badPath = `C:\\Windows\\System32\\this-does-not-exist-${Date.now()}.exe`;
    const pA = ctrl.startExecution("claude", badPath, []);
    assert.equal(ctrl.getExecution("claude").state, "starting");

    const stopA = await ctrl.stopExecution("claude");
    assert.equal(stopA.outcome, "pending", JSON.stringify(stopA));

    const resultA = await pA;
    assert.ok(resultA.error, "le spawn doit avoir echoue proprement (chemin inexistant)");
    assert.equal(busy.claude, false);
    assert.equal(ctrl.getExecution("claude"), null);

    // B demarre ensuite pour le MEME provider : ne doit JAMAIS heriter du
    // stopRequested de A (SEC-P0.7B, defaut MEDIUM "stopRequested leak").
    const pB = ctrl.startExecution("claude", CMD_EXE, ["/c", "ver >NUL"]);
    const resultB = await pB;
    assert.equal(resultB.stoppedByUser, false, "stopRequested de A ne doit jamais fuiter vers B");
  }
);

// --- 18. Permanent test #13 : rejet de spawnTracked laisse le provider
// immediatement reutilisable (aucune fuite de busy/activeExecutions).

test(
  "18. rejet de spawnTracked (chemin invalide) : busy/activeExecutions liberes immediatement, aucune fuite",
  { skip: IS_WINDOWS ? false : skipReason },
  async () => {
    const { ctrl, busy } = createController(["claude"]);
    const badPath = `C:\\Windows\\System32\\this-does-not-exist-${Date.now()}.exe`;
    const result = await ctrl.startExecution("claude", badPath, []);
    assert.ok(result.error);
    assert.equal(busy.claude, false);
    assert.equal(ctrl.getExecution("claude"), null);

    // Reutilisable immediatement, sans etat residuel.
    ctrl.startExecution("claude", CMD_EXE, ["/c", "ver >NUL"]);
    assert.equal(busy.claude, true);
  }
);

// --- 19. Permanent test #2/3/4 : Stop / STOP_TIMEOUT / retry ulterieur
// PENDANT la reconciliation de sortie naturelle de la racine (jamais
// seulement pendant un Stop explicite immediat comme le test 6/7/8
// ci-dessus, qui visait un processus encore "running").

test(
  "19. STOP_TIMEOUT PENDANT la reconciliation de sortie naturelle : ownership retenue, un Stop ulterieur retente et reussit sur la MEME ownership",
  { skip: IS_WINDOWS ? false : skipReason },
  async () => {
    const { ctrl, busy } = createController(["claude"], { retryDelaysMs: [30, 30, 30] });
    const p = ctrl.startExecution("claude", CMD_EXE, ["/c", DETACHED_DESCENDANT_CMD]);
    const running = await runningState(ctrl, "claude");
    const rootPid = running.rootPid;
    const ownershipId = running.ownershipId;

    // Force TOUTE tentative de stopTracked a timeout pendant la fenetre de
    // reconciliation automatique declenchee par la sortie naturelle de la
    // racine (jamais un appel explicite a /api/agent/stop ici).
    const original = processTree.stopTracked;
    processTree.stopTracked = async (id) => ({ ok: false, reasonCode: "PROCESS_TREE_STOP_TIMEOUT", ownershipId: id, message: "simulated" });

    await waitUntil(() => !isAlive(rootPid), { timeoutMs: 3000 });
    await sleep(600); // laisse la reconciliation automatique epuiser ses retries simules
    processTree.stopTracked = original;

    const exec = ctrl.getExecution("claude");
    assert.ok(exec, "l'execution ne doit jamais etre effacee sur un epuisement de retry — ownership recuperable");
    assert.equal(exec.state, "stop_unconfirmed");
    assert.equal(exec.ownershipId, ownershipId, "meme ownershipId conservee");
    assert.equal(busy.claude, true, "le provider reste occupe tant que l'arbre n'est pas confirme termine");
    assert.equal(isAlive(rootPid), false); // la racine, elle, est bien sortie (naturellement)

    // Un Stop utilisateur ULTERIEUR (reel, sans monkey-patch) doit retenter
    // sur la MEME ownership et reussir.
    const retry = await ctrl.stopExecution("claude");
    assert.equal(retry.outcome, "stopped", JSON.stringify(retry));
    assert.equal(retry.result.ownershipId, ownershipId);

    await p;
    assert.equal(busy.claude, false);
    assert.equal(ctrl.getExecution("claude"), null);
  }
);

// --- 20. Permanent test #5 : HARNESS_LOST PENDANT la reconciliation de
// sortie naturelle (distinct du test 9, qui visait un processus "running").

test(
  "20. HARNESS_LOST PENDANT la reconciliation de sortie naturelle : ownership_lost reste visible, jamais NOT_RUNNING, bystander intact",
  { skip: IS_WINDOWS ? false : skipReason },
  async () => {
    const bystander = rawSpawn("ping", ["-t", "127.0.0.1"], { stdio: "ignore", windowsHide: true });
    await new Promise((resolve) => bystander.once("spawn", resolve));

    const fixture = createDetachedNodeFixture("pt-server-harness-lost");
    let descendantPid = null;
    try {
      const { ctrl, busy } = createController(["claude"], { retryDelaysMs: [50, 100, 150] });
      const p = ctrl.startExecution("claude", fixture.command, fixture.args);
      const running = await runningState(ctrl, "claude");
      const ownershipId = running.ownershipId;
      const harnessPid = processTree.getOwnershipState(ownershipId).harnessPid;
      descendantPid = await readFixturePid(fixture.marker, "test 20");

      // Une terminaison Job Object reelle peut se confirmer avant meme que
      // ce test ait fini de detecter la sortie de la racine (meme remarque
      // que le test 4) : sans intervention deterministe, la fenetre entre
      // "racine sortie" et "reconciliation automatique deja en vol" peut
      // etre manquee, et la commande SIGKILL arriverait alors trop tard sur
      // un harnais deja termine avec succes. On intercepte donc la PREMIERE
      // tentative reelle de stopTracked declenchee par la sortie de la
      // racine et on tue le harnais JUSTE AVANT de la laisser proceder —
      // garantissant que cette tentative observe un harnais reellement mort,
      // sans jamais simuler artificiellement le resultat PROCESS_TREE_HARNESS_LOST
      // lui-meme (voir processTree.js, deja valide independamment).
      const original = processTree.stopTracked;
      let intercepted = false;
      processTree.stopTracked = async (id, opts) => {
        if (!intercepted && id === ownershipId) {
          intercepted = true;
          try { process.kill(harnessPid, "SIGKILL"); } catch { /* deja mort */ }
          await waitUntil(() => !isAlive(harnessPid), { timeoutMs: 3000 });
        }
        return original(id, opts);
      };

      await p;
      await sleep(800);
      processTree.stopTracked = original;

      const exec = ctrl.getExecution("claude");
      assert.ok(exec, "l'execution doit rester diagnostiquement visible apres une perte de harnais, jamais effacee silencieusement");
      assert.equal(exec.state, "ownership_lost");
      assert.equal(busy.claude, true, "le provider reste marque occupe — jamais libere sur une perte de harnais non resolue");

      const stopAttempt = await ctrl.stopExecution("claude");
      assert.equal(stopAttempt.outcome, "ownership_lost", "jamais NOT_RUNNING alors que l'ownership existe encore, meme perdue");

      assert.equal(isAlive(bystander.pid), true, "un processus non lie ne doit jamais etre touche");
    } finally {
      if (descendantPid) await terminateExactFixture({ pid: descendantPid, label: "test 20 descendant detache" });
      await terminateExactFixture({ pid: bystander.pid, label: "test 20 bystander" });
      try { fs.unlinkSync(fixture.marker); } catch { /* deja absent */ }
    }
  }
);

// --- 21. Permanent test #6 : stopAll (via la reference partagee
// activeExecutions, la MEME que teamService recoit dans server.js) reste
// capable de VOIR une ownership non resolue apres sortie naturelle.

test(
  "21. la reference partagee activeExecutions (celle que teamService.stopAll recoit) reste peuplee pendant la reconciliation post-sortie-racine",
  { skip: IS_WINDOWS ? false : skipReason },
  async () => {
    const { ctrl } = createController(["claude"]);
    const fixture = createDetachedNodeFixture("pt-server-active-execution");
    const p = ctrl.startExecution("claude", fixture.command, fixture.args);
    const running = await runningState(ctrl, "claude");
    const rootPid = running.rootPid;
    const ownershipId = running.ownershipId;
    const descendantPid = await readFixturePid(fixture.marker, "test 21");

    // Meme remarque que le test 4 : sans aide, la reconciliation automatique
    // peut se confirmer avant que ce test ait pu l'observer. Delai
    // deterministe sur la PREMIERE tentative reelle seulement.
    const original = processTree.stopTracked;
    let intercepted = false;
    processTree.stopTracked = async (id, opts) => {
      if (!intercepted && id === ownershipId) {
        intercepted = true;
        await sleep(500);
      }
      return original(id, opts);
    };

    try {
      try {
        await waitUntil(() => !isAlive(rootPid), { timeoutMs: 3000 });

        // C'est EXACTEMENT `ctrl.activeExecutions` que server.js expose et que
        // teamService.stopAll lit (voir server.js: const { activeExecutions } =
        // executionOwnership) — jamais une copie ni un objet reconstruit.
        assert.notEqual(ctrl.activeExecutions.claude, null, "stopAll ne doit jamais devenir aveugle a une ownership non resolue apres sortie de la racine");
        assert.equal(ctrl.activeExecutions.claude, ctrl.getExecution("claude"));
      } finally {
        processTree.stopTracked = original;
      }

      await ctrl.stopExecution("claude");
      await p;

      // Ajoute (nettoyage residuel constate) : ce test ne verifiait jusqu'ici
      // QUE l'etat intermediaire ci-dessus (activeExecutions peuplee PENDANT
      // la reconciliation), jamais sa convergence finale — a la difference du
      // test 4, qui attend explicitement ce meme signal. Sans cette attente,
      // le descendant Node detache peut encore etre en
      // cours de terminaison (tentative bornee unique, partagee via
      // stopInFlightPromise, declenchee par la sortie naturelle de la racine)
      // au moment ou ce test se termine. Memes assertions que le test 4,
      // ajoutees APRES les assertions existantes ci-dessus — elles ne
      // deplacent ni ne remplacent rien de ce que ce test verifiait deja.
      const reconciled = await waitUntil(() => ctrl.getExecution("claude") === null, { timeoutMs: 3000 });
      assert.equal(reconciled, true, "l'execution doit finir par etre effacee une fois l'arbre entier confirme termine");

      const verify = await processTree.verifyTerminated(ownershipId, { timeoutMs: 3000 });
      assert.equal(verify.ok, true, `descendant doit finir termine par la reconciliation: ${JSON.stringify(verify)}`);
    } finally {
      await terminateExactFixture({ pid: descendantPid, label: "test 21 descendant detache" });
      try { fs.unlinkSync(fixture.marker); } catch { /* deja absent */ }
    }
  }
);
