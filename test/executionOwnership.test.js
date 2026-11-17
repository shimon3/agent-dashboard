const test = require("node:test");
const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");

const { createExecutionOwnershipController } = require("../orchestrator/executionOwnership");
const { createTeamExecutionContext } = require("../orchestrator/executionContext");

function makeController(sequence) {
  const busy = { claude: false };
  let reconcileCalls = 0;
  const processTree = {
    spawnTracked: async () => ({ ownershipId: "ownership-1", rootPid: null, spawnState: "spawn_reconciling" }),
    reconcileSpawn: async () => sequence[Math.min(reconcileCalls++, sequence.length - 1)],
    stopTracked: async () => ({ ok: true, ownershipId: "ownership-1", pidsBefore: [123], pidsAfter: [] }),
    getOwnershipState: () => ({ state: "spawn_reconciling" }),
  };
  return { controller: createExecutionOwnershipController({ processTree, busy }), busy };
}

test("SEC-P0.7 blocker #2 ownership ambiguë conserve le verrou et refuse une seconde execution", async () => {
  const { controller, busy } = makeController([{ state: "owned_running", ok: true }]);
  const first = await controller.startExecution("claude", "C:\\agent.exe", [], {});
  assert.equal(first.spawnState, "spawn_reconciling");
  assert.equal(busy.claude, true);
  assert.ok(controller.getExecution("claude"));
  await assert.rejects(controller.startExecution("claude", "C:\\agent.exe", []), /deja active/);
  const stopped = await controller.stopExecution("claude");
  assert.equal(stopped.outcome, "stopped");
  assert.equal(busy.claude, false);
});

test("SEC-P0.7 blocker #2 not_started explicite libere le provider", async () => {
  const busy = { claude: false };
  const controller = createExecutionOwnershipController({
    processTree: {
      spawnTracked: async () => ({ ownershipId: "never-created", rootPid: null, spawnState: "not_started" }),
      getOwnershipState: () => null,
    },
    busy,
  });
  const result = await controller.startExecution("claude", "C:\\agent.exe", []);
  assert.equal(result.spawnState, "not_started");
  assert.equal(busy.claude, false);
  assert.equal(controller.getExecution("claude"), null);
});

test("SEC-P0.7 blocker #2 ownership_lost reste fail-closed et verrouille le provider", async () => {
  const { controller, busy } = makeController([{ state: "ownership_lost", ok: false }]);
  await controller.startExecution("claude", "C:\\agent.exe", []);
  const stopped = await controller.stopExecution("claude");
  assert.equal(stopped.outcome, "ownership_lost");
  assert.equal(busy.claude, true);
  assert.ok(controller.getExecution("claude"));
});

test("SEC-P1A : le record copie et fige l'identite Team creee par la fabrique interne", async () => {
  const { controller } = makeController([{ state: "owned_running", ok: true }]);
  const context = createTeamExecutionContext({
    projectId: "project-1",
    runId: "run-1",
    taskId: "task-1",
    agentId: "agent-1",
  });

  await controller.startExecution("claude", "C:\\agent.exe", [], { executionContext: context });
  await new Promise((resolve) => setImmediate(resolve));
  const record = controller.getExecution("claude");
  assert.ok(record);
  assert.notEqual(record.executionContext, context, "le record doit posseder sa propre copie");
  assert.equal(Object.isFrozen(record.executionContext), true);
  assert.deepEqual(record.executionContext, context);
  assert.equal(Object.getOwnPropertyDescriptor(record, "executionContext").writable, false);
  const ownedContext = record.executionContext;
  record.executionContext = null;
  assert.equal(record.executionContext, ownedContext, "l'identite du record ne doit pas pouvoir etre remplacee");

  const stopped = await controller.stopExecution("claude", { expectedExecutionId: record.executionId });
  assert.equal(stopped.outcome, "stopped");
});

test("SEC-P1A : un contexte JSON ressemblant mais non marque est refuse avant tout spawn", async () => {
  let spawnCalls = 0;
  const controller = createExecutionOwnershipController({
    processTree: {
      spawnTracked: async () => {
        spawnCalls++;
        return { ownershipId: "ownership-never", rootPid: null, spawnState: "not_started" };
      },
      getOwnershipState: () => null,
    },
    busy: { claude: false },
  });

  await assert.rejects(
    controller.startExecution("claude", "C:\\agent.exe", [], {
      executionContext: {
        kind: "team-task",
        projectId: "project-1",
        runId: "run-1",
        taskId: "task-1",
        agentId: "agent-1",
      },
    }),
    (err) => err && err.code === "UNTRUSTED_EXECUTION_CONTEXT"
  );
  assert.equal(spawnCalls, 0);
  assert.equal(controller.getExecution("claude"), null);
});

test("SEC-P1A : expectedExecutionId correspondant conserve le comportement d'arret verifie", async () => {
  const { controller, busy } = makeController([{ state: "owned_running", ok: true }]);
  await controller.startExecution("claude", "C:\\agent.exe", [], {});
  await new Promise((resolve) => setImmediate(resolve));
  const executionId = controller.getExecution("claude").executionId;

  const stopped = await controller.stopExecution("claude", { expectedExecutionId: executionId });
  assert.equal(stopped.outcome, "stopped");
  assert.equal(stopped.executionId, executionId);
  assert.equal(busy.claude, false);
});

test("SEC-P1A : expectedExecutionId perime ne termine jamais l'execution qui l'a remplace", async () => {
  const busy = { claude: false };
  let stopCalls = 0;
  const processTree = {
    spawnTracked: async () => ({ ownershipId: "ownership-new", rootPid: 456, spawnState: "spawn_reconciling" }),
    reconcileSpawn: async () => ({ state: "owned_running", ok: true }),
    stopTracked: async () => {
      stopCalls++;
      return { ok: true, ownershipId: "ownership-new", pidsBefore: [456], pidsAfter: [] };
    },
    getOwnershipState: () => ({ state: "spawn_reconciling" }),
  };
  const controller = createExecutionOwnershipController({ processTree, busy });
  await controller.startExecution("claude", "C:\\agent.exe", [], {});
  const replacement = controller.getExecution("claude");

  const mismatch = await controller.stopExecution("claude", { expectedExecutionId: "execution-before-replacement" });
  assert.equal(mismatch.outcome, "execution_mismatch");
  assert.equal(mismatch.expectedExecutionId, "execution-before-replacement");
  assert.equal(mismatch.executionId, replacement.executionId);
  assert.equal(replacement.stopRequested, false);
  assert.equal(stopCalls, 0, "aucune commande ne doit atteindre l'ownership de remplacement");
  assert.equal(busy.claude, true);

  const cleanup = await controller.stopExecution("claude");
  assert.equal(cleanup.outcome, "stopped", "l'appel global historique sans identifiant reste operationnel");
  assert.equal(stopCalls, 1);
});

// --- SEC-P1F / F2 : lancement Windows tardif ------------------------------

const processTree = require("../orchestrator/processTree");

const IS_WINDOWS = process.platform === "win32";
const CMD_EXE = "C:\\Windows\\System32\\cmd.exe";

async function waitUntil(fn, { timeoutMs = 5000, intervalMs = 10 } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await fn()) return true;
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  return !!(await fn());
}

function isAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code === "EPERM";
  }
}

// processTree simule, pilote par le test : `state.pt` est ce que renvoie
// getOwnershipState (contrat F1), `state.stopImpl` ce que renvoie stopTracked.
function makeLateTree({ launchState = "spawn_late" } = {}) {
  const state = {
    pt: { state: launchState, spawnPhase: launchState, rootPid: null, harnessAvailable: true },
    stopCalls: 0,
    reconcileCalls: 0,
    onExit: null,
    stopImpl: null,
    spawnGate: null,
  };
  const tree = {
    spawnTracked: async (command, args, options) => {
      state.onExit = options.onExit;
      if (state.spawnGate) await state.spawnGate;
      return { ownershipId: "own-late", rootPid: null, spawnState: "spawn_reconciling", launchState, reasonCode: "PROCESS_TREE_SPAWN_RECONCILING" };
    },
    reconcileSpawn: async () => {
      state.reconcileCalls++;
      return { ok: false, state: state.pt.state, reasonCode: "PROCESS_TREE_SPAWN_RECONCILING" };
    },
    stopTracked: async () => {
      state.stopCalls++;
      if (state.stopImpl) return state.stopImpl();
      return { ok: true, ownershipId: "own-late", pidsBefore: [4242], pidsAfter: [] };
    },
    getOwnershipState: () => (state.pt ? { ownershipId: "own-late", ...state.pt } : null),
  };
  return { tree, state };
}

function makeLateController(options = {}) {
  const { tree, state } = makeLateTree(options);
  const busy = { claude: false, codex: false };
  const broadcasts = [];
  const controller = createExecutionOwnershipController({
    processTree: tree,
    busy,
    retryDelaysMs: [1, 1],
    broadcast: (msg) => broadcasts.push(msg),
    launchSettleTimeoutMs: options.launchSettleTimeoutMs || 5000,
    launchPollMs: 5,
  });
  return { controller, busy, state, broadcasts };
}

function trackSettled(promise) {
  const box = { settled: false, value: undefined };
  box.promise = promise.then((value) => {
    box.settled = true;
    box.value = value;
    return value;
  });
  return box;
}

function runWatcherExitChild() {
  const modulePath = require.resolve("../orchestrator/executionOwnership");
  const script = `
    const { createExecutionOwnershipController } = require(${JSON.stringify(modulePath)});
    const watchdog = setTimeout(() => process.exit(97), 2000);
    watchdog.unref();
    const controller = createExecutionOwnershipController({
      processTree: {
        spawnTracked: async () => ({
          ownershipId: "ownership-unref-child",
          rootPid: null,
          spawnState: "spawn_reconciling",
          launchState: "spawn_late",
        }),
        getOwnershipState: () => null,
        stopTracked: async () => ({ ok: false, reasonCode: "PROCESS_TREE_STOP_DEFERRED", pending: true }),
        reconcileSpawn: async () => ({ ok: false, state: "spawn_late" }),
      },
      busy: { codex: false },
      broadcast: (message) => {
        if (message && message.outcome === "launch_pending") process.stdout.write("WATCHER_ARMED\\n");
      },
    });
    void controller.startExecution("codex", "C:\\\\agent.exe", []);
  `;
  const startedAt = Date.now();
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["-e", script], {
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => { stdout += chunk.toString(); });
    child.stderr.on("data", (chunk) => { stderr += chunk.toString(); });
    child.once("error", reject);
    child.once("exit", (code, signal) => resolve({ code, signal, stdout, stderr, elapsedMs: Date.now() - startedAt }));
  });
}

test("SEC-P1F F2 : bornes de veille strictement positives, finies et jamais superieures aux valeurs de production", () => {
  const { tree } = makeLateTree();
  const invalid = [
    { launchSettleTimeoutMs: 0 },
    { launchSettleTimeoutMs: -1 },
    { launchSettleTimeoutMs: NaN },
    { launchSettleTimeoutMs: Infinity },
    { launchSettleTimeoutMs: "50" },
    { launchSettleTimeoutMs: 70001 },
    { launchPollMs: 0 },
    { launchPollMs: -1 },
    { launchPollMs: NaN },
    { launchPollMs: Infinity },
    { launchPollMs: "5" },
    { launchPollMs: 101 },
  ];
  for (const timing of invalid) {
    assert.throws(
      () => createExecutionOwnershipController({ processTree: tree, busy: { codex: false }, ...timing }),
      (err) => err instanceof RangeError && /nombre fini strictement positif/.test(err.message),
      JSON.stringify(timing)
    );
  }
  assert.doesNotThrow(() =>
    createExecutionOwnershipController({
      processTree: tree,
      busy: { codex: false },
      launchSettleTimeoutMs: 70000,
      launchPollMs: 100,
    })
  );
});

test("SEC-P1F F2 : un watcher indécis ne retient jamais seul l'event loop Node", async () => {
  const child = await runWatcherExitChild();
  assert.equal(child.stdout.includes("WATCHER_ARMED"), true, `le watcher doit avoir ete arme : ${child.stderr}`);
  assert.equal(child.signal, null);
  assert.equal(child.code, 0, `sortie naturelle attendue, watchdog=${child.code}: ${child.stderr}`);
  assert.ok(child.elapsedMs < 1900, `le watcher a retenu Node ${child.elapsedMs}ms`);
});

test("SEC-P1F F2 : getOwnershipState null reste borne, incertain et ne libere jamais sans preuve", async () => {
  const { controller, busy, state } = makeLateController({ launchSettleTimeoutMs: 40 });
  state.pt = null;
  const result = await controller.startExecution("codex", "C:\\agent.exe", []);
  assert.equal(result.launchUncertain, true);
  assert.equal(result.reasonCode, "EXECUTION_LAUNCH_UNCERTAIN");
  assert.equal(controller.getExecution("codex").state, "launch_uncertain");
  assert.equal(busy.codex, true, "null n'est jamais une preuve de terminaison");
  assert.equal(state.stopCalls, 0, "le watcher en lecture seule ne declenche aucun Stop");

  state.pt = { state: "stopped", spawnPhase: "terminated_verified", rootPid: null, harnessAvailable: false };
  assert.equal(controller.getExecution("codex"), null, "une preuve terminale tardive reste utilisable");
  assert.equal(busy.codex, false);
});

test("SEC-P1F F2 : lancement normal inchange (owned_running -> sortie racine -> arret verifie -> liberation)", async () => {
  const busy = { claude: false };
  let onExit = null;
  let stopCalls = 0;
  const controller = createExecutionOwnershipController({
    processTree: {
      spawnTracked: async (command, args, options) => {
        onExit = options.onExit;
        return { ownershipId: "own-normal", rootPid: 777, spawnState: "owned_running" };
      },
      stopTracked: async () => {
        stopCalls++;
        return { ok: true, ownershipId: "own-normal", pidsBefore: [777], pidsAfter: [] };
      },
      getOwnershipState: () => ({ state: "running" }),
    },
    busy,
    launchPollMs: 5,
  });
  const run = trackSettled(controller.startExecution("claude", "C:\\agent.exe", []));
  await waitUntil(() => controller.getExecution("claude") && controller.getExecution("claude").state === "running");
  assert.equal(busy.claude, true);
  onExit(0);
  const result = await run.promise;
  assert.equal(result.code, 0);
  assert.equal(result.launchUncertain, undefined, "aucun champ de lancement sur le chemin normal");
  assert.equal(await waitUntil(() => busy.claude === false), true);
  assert.equal(stopCalls, 1);
  assert.equal(controller.getExecution("claude"), null);
});

test("SEC-P1F F2 : lancement tardif -> provider occupe, appelant en attente, puis adoption prouvee et execution normale", async () => {
  const { controller, busy, state, broadcasts } = makeLateController();
  const run = trackSettled(controller.startExecution("claude", "C:\\agent.exe", []));
  assert.equal(await waitUntil(() => controller.getExecution("claude").state === "launch_pending"), true);
  const executionId = controller.getExecution("claude").executionId;
  assert.equal(busy.claude, true);
  assert.equal(run.settled, false, "jamais resolu avant le verdict du lancement");
  assert.equal(state.reconcileCalls, 0, "aucune commande envoyee au harnais : simple lecture d'etat");
  await assert.rejects(controller.startExecution("claude", "C:\\agent.exe", []), (err) => err.code === "PROVIDER_BUSY" && err.launchUncertain === true && err.activeExecutionId === executionId);
  assert.ok(broadcasts.some((m) => m.outcome === "launch_pending" && m.executionId === executionId));

  state.pt = { state: "running", spawnPhase: "owned_running", rootPid: 4242, harnessAvailable: true };
  assert.equal(await waitUntil(() => controller.getExecution("claude").state === "running"), true);
  assert.equal(controller.getExecution("claude").rootPid, 4242);
  assert.equal(controller.getExecution("claude").executionId, executionId, "identite d'execution conservee");
  assert.equal(run.settled, false);

  state.onExit(0);
  const result = await run.promise;
  assert.equal(result.code, 0);
  assert.equal(result.executionId, executionId);
  assert.equal(await waitUntil(() => busy.claude === false), true, "liberation uniquement apres arret verifie de l'arbre adopte");
  assert.equal(state.stopCalls, 1);
});

test("SEC-P1F F2 : sortie racine relayee AVANT la preuve d'ownership -> jamais resolue avant adoption", async () => {
  const { controller, busy, state } = makeLateController();
  const run = trackSettled(controller.startExecution("claude", "C:\\agent.exe", []));
  assert.equal(await waitUntil(() => controller.getExecution("claude").state === "launch_pending"), true);
  state.onExit(0);
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(run.settled, false, "une sortie relayee sans preuve d'ownership n'est jamais un succes");
  assert.equal(state.stopCalls, 0, "aucun arret engage hors du chemin de lancement");
  assert.equal(busy.claude, true);

  state.pt = { state: "running", spawnPhase: "owned_running", rootPid: 4242, harnessAvailable: true };
  const result = await run.promise;
  assert.equal(result.code, 0);
  assert.equal(await waitUntil(() => busy.claude === false), true);
  assert.equal(state.stopCalls, 1);
});

test("SEC-P1F F2 : sortie racine pendant starting -> conservee jusqu'a la classification tardive, identite et resolution uniques", async () => {
  const { controller, busy, state } = makeLateController();
  let publishSpawn;
  state.spawnGate = new Promise((resolve) => {
    publishSpawn = resolve;
  });
  const run = trackSettled(controller.startExecution("claude", "C:\\agent.exe", []));
  assert.equal(await waitUntil(() => typeof state.onExit === "function"), true);
  const starting = controller.getExecution("claude");
  const executionId = starting.executionId;
  assert.equal(starting.state, "starting");
  assert.equal(Object.getOwnPropertyDescriptor(starting, "executionId").writable, false);
  starting.executionId = "execution-remplacee";
  assert.equal(Reflect.deleteProperty(starting, "executionId"), false);
  assert.equal(starting.executionId, executionId, "l'identite exposee du record reste immuable");

  state.onExit(7);
  state.onExit(99);
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(run.settled, false, "onExit pendant starting ne tranche jamais avant spawnTracked");
  assert.equal(controller.getExecution("claude").executionId, executionId);

  publishSpawn();
  assert.equal(await waitUntil(() => controller.getExecution("claude").state === "launch_pending"), true);
  assert.equal(run.settled, false, "la classification tardive seule ne transforme pas la sortie en succes");
  assert.equal(controller.getExecution("claude").executionId, executionId);

  state.pt = { state: "running", spawnPhase: "owned_running", rootPid: 4242, harnessAvailable: true };
  const result = await run.promise;
  assert.equal(result.code, 7, "la premiere notification de sortie est conservee exactement");
  assert.equal(result.executionId, executionId, "l'identite de l'execution est conservee jusqu'au resultat");
  assert.equal(await waitUntil(() => busy.claude === false), true);
  assert.equal(state.stopCalls, 1, "une seule reconciliation malgre plusieurs notifications de sortie");
});

test("SEC-P1F F2 : non-demarrage prouve par processTree -> liberation explicite not_started", async () => {
  const { controller, busy, state, broadcasts } = makeLateController();
  const run = trackSettled(controller.startExecution("claude", "C:\\agent.exe", []));
  assert.equal(await waitUntil(() => controller.getExecution("claude").state === "launch_pending"), true);
  state.pt = { state: "stopped", spawnPhase: "not_started", rootPid: null, harnessAvailable: true };
  const result = await run.promise;
  assert.equal(result.spawnState, "not_started");
  assert.equal(result.code, -1);
  assert.equal(result.launchUncertain, undefined);
  assert.equal(busy.claude, false);
  assert.equal(controller.getExecution("claude"), null);
  assert.equal(state.stopCalls, 0);
  assert.ok(broadcasts.some((m) => m.outcome === "terminated"));
});

test("SEC-P1F F2 : borne expiree -> launchUncertain explicite, provider conserve, aucun retry, liberation seulement sur preuve ulterieure", async () => {
  const { controller, busy, state, broadcasts } = makeLateController({ launchSettleTimeoutMs: 60 });
  const startedAt = Date.now();
  const result = await controller.startExecution("codex", "C:\\agent.exe", []);
  assert.ok(Date.now() - startedAt >= 50, "attente reellement bornee par launchSettleTimeoutMs");
  assert.equal(result.launchUncertain, true);
  assert.equal(result.error, "launch_uncertain");
  assert.notEqual(result.error, "spawn_reconciling");
  assert.equal(result.spawnState, "launch_uncertain");
  assert.equal(result.reasonCode, "EXECUTION_LAUNCH_UNCERTAIN");
  assert.equal(result.code, -1);
  assert.equal(busy.codex, true, "jamais libere sans preuve");
  const record = controller.getExecution("codex");
  assert.equal(record.state, "launch_uncertain");
  assert.equal(record.executionId, result.executionId);
  await assert.rejects(controller.startExecution("codex", "C:\\agent.exe", []), (err) => err.code === "PROVIDER_BUSY" && err.launchUncertain === true);
  assert.ok(broadcasts.some((m) => m.outcome === "launch_uncertain"));
  assert.equal(state.stopCalls, 0);

  // Preuve ulterieure (terminaison verifiee par processTree) : convergence
  // paresseuse a la lecture, jamais avant.
  state.pt = { state: "stopped", spawnPhase: "terminated_verified", rootPid: null, harnessAvailable: false };
  assert.equal(controller.getExecution("codex"), null);
  assert.equal(busy.codex, false);
});

test("SEC-P1F F2 : getOwnershipState leve -> fail-closed, reprise seulement sur un snapshot frais et complet", async () => {
  const { tree, state } = makeLateTree();
  const busy = { codex: false };
  let observation = "throw";
  tree.getOwnershipState = () => {
    if (observation === "throw") throw new Error("lecture processTree indisponible");
    if (observation === "partial") {
      return { ownershipId: null, state: "running", spawnPhase: "owned_running", rootPid: 4242, harnessAvailable: true };
    }
    return { ownershipId: "own-late", state: "running", spawnPhase: "owned_running", rootPid: 4242, harnessAvailable: true };
  };
  const controller = createExecutionOwnershipController({
    processTree: tree,
    busy,
    launchSettleTimeoutMs: 100,
    launchPollMs: 5,
  });
  const result = await controller.startExecution("codex", "C:\\agent.exe", []);
  const executionId = result.executionId;
  assert.equal(result.launchUncertain, true);
  assert.equal(result.reasonCode, "EXECUTION_LAUNCH_OBSERVATION_ERROR");
  assert.equal(result.executionId, controller.getExecution("codex").executionId);
  assert.equal(controller.getExecution("codex").state, "launch_uncertain");
  assert.equal(busy.codex, true, "une erreur de lecture ne libere jamais le provider");
  assert.equal(state.stopCalls, 0);

  observation = "partial";
  assert.equal(controller.getExecution("codex").state, "launch_uncertain", "un snapshot partiel ne suffit jamais a restaurer running");
  assert.equal(controller.getExecution("codex").executionId, executionId);
  assert.equal(busy.codex, true, "aucune liberation sur une observation partielle");

  observation = "complete";
  const recovered = controller.getExecution("codex");
  assert.equal(recovered.state, "running", "un nouveau snapshot complet peut restaurer l'ownership");
  assert.equal(recovered.launchUncertain, false);
  assert.equal(recovered.executionId, executionId);
  assert.equal(busy.codex, true, "la reprise running ne libere pas le provider");
  assert.equal(state.stopCalls, 0, "l'observation seule ne declenche aucun retry");

  state.onExit(0);
  assert.equal(await waitUntil(() => busy.codex === false), true, "liberation uniquement apres terminaison verifiee");
  assert.equal(state.stopCalls, 1);
});

test("SEC-P1F F2 : logDebug qui leve reste sans effet sur le verdict, la Promise et la liberation", async () => {
  const { tree, state } = makeLateTree();
  const busy = { claude: false };
  let logCalls = 0;
  const controller = createExecutionOwnershipController({
    processTree: tree,
    busy,
    launchSettleTimeoutMs: 100,
    launchPollMs: 5,
    logDebug: () => {
      logCalls++;
      throw new Error("callback logDebug defectueux");
    },
  });
  const run = trackSettled(controller.startExecution("claude", "C:\\agent.exe", []));
  assert.equal(await waitUntil(() => controller.getExecution("claude").state === "launch_pending"), true);
  const executionId = controller.getExecution("claude").executionId;
  state.pt = { state: "running", spawnPhase: "owned_running", rootPid: 4242, harnessAvailable: true };
  assert.equal(await waitUntil(() => controller.getExecution("claude").state === "running"), true);
  assert.equal(run.settled, false, "un diagnostic en echec ne regle pas prematurement l'appelant");
  assert.equal(busy.claude, true, "un diagnostic en echec ne libere pas le provider");

  state.onExit(0);
  const result = await run.promise;
  assert.equal(result.code, 0);
  assert.equal(result.executionId, executionId);
  assert.ok(logCalls >= 2, "les diagnostics ont bien ete invoques puis isoles");
  assert.equal(await waitUntil(() => busy.claude === false), true);
  assert.equal(state.stopCalls, 1);
});

test("SEC-P1F F2 : broadcast qui leve reste sans effet sur le verdict, la Promise et la liberation", async () => {
  const { tree, state } = makeLateTree();
  const busy = { codex: false };
  let broadcastCalls = 0;
  const controller = createExecutionOwnershipController({
    processTree: tree,
    busy,
    launchSettleTimeoutMs: 100,
    launchPollMs: 5,
    broadcast: () => {
      broadcastCalls++;
      throw new Error("callback broadcast defectueux");
    },
  });
  const run = trackSettled(controller.startExecution("codex", "C:\\agent.exe", []));
  assert.equal(await waitUntil(() => controller.getExecution("codex").state === "launch_pending"), true);
  const executionId = controller.getExecution("codex").executionId;
  assert.equal(broadcastCalls, 1, "le diagnostic launch_pending a bien ete tente");

  state.pt = { state: "running", spawnPhase: "owned_running", rootPid: 4242, harnessAvailable: true };
  assert.equal(await waitUntil(() => controller.getExecution("codex").state === "running"), true);
  assert.equal(run.settled, false);
  assert.equal(busy.codex, true, "aucune liberation causee par l'exception broadcast");

  state.onExit(0);
  const result = await run.promise;
  assert.equal(result.code, 0);
  assert.equal(result.executionId, executionId);
  assert.equal(await waitUntil(() => busy.codex === false), true);
  assert.equal(state.stopCalls, 1);
  assert.ok(broadcastCalls >= 2, "les broadcasts restent best effort sans modifier la transition");
});

test("SEC-P1F F2 : processTree LAUNCH_UNRESOLVED -> launchUncertain, Stop jamais 'stopped', provider conserve", async () => {
  const { controller, busy, state } = makeLateController();
  state.pt = { state: "launch_unresolved", spawnPhase: "launch_unresolved", rootPid: null, harnessAvailable: true };
  const result = await controller.startExecution("codex", "C:\\agent.exe", []);
  assert.equal(result.launchUncertain, true);
  assert.equal(result.reasonCode, "PROCESS_TREE_LAUNCH_UNRESOLVED");
  state.stopImpl = () => ({ ok: false, reasonCode: "PROCESS_TREE_LAUNCH_UNRESOLVED", ownershipId: "own-late" });
  const stop = await controller.stopExecution("codex");
  assert.equal(stop.outcome, "launch_uncertain");
  assert.equal(stop.launchUncertain, true);
  assert.equal(stop.result.reasonCode, "PROCESS_TREE_LAUNCH_UNRESOLVED");
  assert.equal(busy.codex, true);
  assert.equal(controller.getExecution("codex").state, "launch_uncertain");
  const all = await controller.stopExecution("codex");
  assert.notEqual(all.outcome, "stopped");
  assert.notEqual(all.outcome, "not_running");
});

test("SEC-P1F F2 : Stops concurrents pendant launch_uncertain restent dedupliques et lies au meme executionId", async () => {
  const { controller, busy, state } = makeLateController({ launchSettleTimeoutMs: 30 });
  const result = await controller.startExecution("codex", "C:\\agent.exe", []);
  const executionId = result.executionId;
  assert.equal(result.launchUncertain, true);

  const stale = await controller.stopExecution("codex", { expectedExecutionId: "execution-perimee" });
  assert.equal(stale.outcome, "execution_mismatch");
  assert.equal(stale.executionId, executionId);
  assert.equal(state.stopCalls, 0, "un Stop perime ne touche jamais l'ownership courante");

  let releaseStop;
  const stopGate = new Promise((resolve) => {
    releaseStop = resolve;
  });
  state.stopImpl = async () => {
    state.pt = { state: "spawn_abandoning", spawnPhase: "spawn_abandoning", rootPid: null, harnessAvailable: true };
    await stopGate;
    return { ok: false, reasonCode: "PROCESS_TREE_STOP_DEFERRED", ownershipId: "own-late", state: "spawn_abandoning", pending: true };
  };
  const stopRun = controller.stopExecution("codex", { expectedExecutionId: executionId });
  const stopAll = controller.stopExecution("codex", { expectedExecutionId: executionId });
  releaseStop();
  const outcomes = await Promise.all([stopRun, stopAll]);
  assert.equal(state.stopCalls, 1, "une seule demande processTree pour deux Stops concurrents");
  for (const outcome of outcomes) {
    assert.equal(outcome.outcome, "launch_uncertain");
    assert.equal(outcome.executionId, executionId);
    assert.equal(outcome.pending, true);
  }
  assert.equal(controller.getExecution("codex").executionId, executionId);
  assert.equal(busy.codex, true);
});

test("SEC-P1F F2 : Stop Run + Stop All pendant le lancement -> pending honnete, une seule annulation, puis non-demarrage prouve", async () => {
  const { controller, busy, state } = makeLateController();
  const run = trackSettled(controller.startExecution("codex", "C:\\agent.exe", []));
  assert.equal(await waitUntil(() => controller.getExecution("codex").state === "launch_pending"), true);
  const executionId = controller.getExecution("codex").executionId;
  let releaseStop;
  const stopGate = new Promise((resolve) => {
    releaseStop = resolve;
  });
  state.stopImpl = async () => {
    state.pt = { state: "spawn_abandoning", spawnPhase: "spawn_abandoning", rootPid: null, harnessAvailable: true };
    await stopGate;
    return { ok: false, reasonCode: "PROCESS_TREE_STOP_DEFERRED", ownershipId: "own-late", state: "spawn_abandoning", pending: true };
  };
  const stopRun = controller.stopExecution("codex", { expectedExecutionId: executionId });
  const stopAll = controller.stopExecution("codex");
  releaseStop();
  const [runOutcome, allOutcome] = await Promise.all([stopRun, stopAll]);
  for (const outcome of [runOutcome, allOutcome]) {
    assert.equal(outcome.outcome, "pending");
    assert.equal(outcome.pending, true);
    assert.equal(outcome.executionId, executionId);
    assert.equal(outcome.result.reasonCode, "PROCESS_TREE_STOP_DEFERRED");
  }
  assert.equal(state.stopCalls, 1, "une seule demande d'annulation pour des Stop concurrents");
  assert.equal(busy.codex, true);
  assert.equal(run.settled, false);

  state.pt = { state: "stopped", spawnPhase: "not_started", rootPid: null, harnessAvailable: true };
  const result = await run.promise;
  assert.equal(result.spawnState, "not_started");
  assert.equal(result.stoppedByUser, true);
  assert.equal(busy.codex, false);
  const after = await controller.stopExecution("codex");
  assert.equal(after.outcome, "not_running");
});

test("SEC-P1F F2 : Stop pendant le lancement avec preuve immediate -> 'stopped' et liberation", async () => {
  const { controller, busy, state } = makeLateController();
  const run = trackSettled(controller.startExecution("codex", "C:\\agent.exe", []));
  assert.equal(await waitUntil(() => controller.getExecution("codex").state === "launch_pending"), true);
  state.stopImpl = () => {
    state.pt = { state: "stopped", spawnPhase: "not_started", rootPid: null, harnessAvailable: true };
    return { ok: true, reasonCode: "PROCESS_TREE_NOT_STARTED", ownershipId: "own-late", pidsBefore: [], pidsAfter: [] };
  };
  const stop = await controller.stopExecution("codex");
  assert.equal(stop.outcome, "stopped");
  assert.equal(busy.codex, false);
  const result = await run.promise;
  assert.equal(result.spawnState, "not_started");
  assert.equal(result.stoppedByUser, true);
});

test("SEC-P1F F2 : Stop pendant 'starting' puis lancement tardif -> annulation appliquee des que l'ownership est connue", async () => {
  const { controller, busy, state } = makeLateController();
  let openSpawn;
  state.spawnGate = new Promise((resolve) => {
    openSpawn = resolve;
  });
  const run = trackSettled(controller.startExecution("codex", "C:\\agent.exe", []));
  assert.equal(await waitUntil(() => controller.getExecution("codex") && controller.getExecution("codex").state === "starting"), true);
  const pending = await controller.stopExecution("codex");
  assert.equal(pending.outcome, "pending");
  assert.equal(state.stopCalls, 0);
  state.stopImpl = () => {
    state.pt = { state: "stopped", spawnPhase: "not_started", rootPid: null, harnessAvailable: true };
    return { ok: true, reasonCode: "PROCESS_TREE_NOT_STARTED", ownershipId: "own-late", pidsBefore: [], pidsAfter: [] };
  };
  openSpawn();
  const result = await run.promise;
  assert.equal(state.stopCalls, 1, "l'intention d'arret n'est jamais perdue");
  assert.equal(result.spawnState, "not_started");
  assert.equal(busy.codex, false);
});

test("SEC-P1F F2 : expectedExecutionId perime pendant le lancement -> execution_mismatch, aucune annulation", async () => {
  const { controller, busy, state } = makeLateController();
  const run = trackSettled(controller.startExecution("codex", "C:\\agent.exe", []));
  assert.equal(await waitUntil(() => controller.getExecution("codex").state === "launch_pending"), true);
  const mismatch = await controller.stopExecution("codex", { expectedExecutionId: "execution-precedente" });
  assert.equal(mismatch.outcome, "execution_mismatch");
  assert.equal(state.stopCalls, 0);
  assert.equal(controller.getExecution("codex").stopRequested, false);
  assert.equal(busy.codex, true);
  state.pt = { state: "stopped", spawnPhase: "not_started", rootPid: null, harnessAvailable: true };
  await run.promise;
  assert.equal(busy.codex, false);
});

test("SEC-P1F F2 : perte reelle du harnais pendant le lancement -> ownership_lost fail-closed, launchUncertain", async () => {
  const { controller, busy, state } = makeLateController();
  const run = trackSettled(controller.startExecution("codex", "C:\\agent.exe", []));
  assert.equal(await waitUntil(() => controller.getExecution("codex").state === "launch_pending"), true);
  state.pt = { state: "ownership_lost", spawnPhase: "ownership_lost", rootPid: null, harnessAvailable: false };
  const result = await run.promise;
  assert.equal(result.launchUncertain, true);
  assert.equal(result.spawnState, "ownership_lost");
  assert.equal(result.reasonCode, "PROCESS_TREE_HARNESS_LOST");
  assert.equal(busy.codex, true);
  const stop = await controller.stopExecution("codex");
  assert.equal(stop.outcome, "ownership_lost");
  assert.equal(state.stopCalls, 0, "jamais de commande vers un harnais perdu");
  assert.equal(busy.codex, true);
});

// --- Integration reelle Windows (processTree reel, harnais reel) ----------
// Le delai de lancement est injecte par un ENVELOPPEUR de test autour du
// vrai processTree (executionOwnership ne relaie jamais __testHooks).
function realLateTree(delayBeforeSpawnMs, seen) {
  return {
    spawnTracked: async (command, args, options) => {
      const spawned = await processTree.spawnTracked(command, args, {
        ...options,
        spawnTimeoutMs: 100,
        __testHooks: { delayBeforeSpawnMs },
      });
      const snapshot = processTree.getOwnershipState(spawned.ownershipId);
      seen.push({ ownershipId: spawned.ownershipId, harnessPid: snapshot && snapshot.harnessPid, launchState: spawned.launchState });
      return spawned;
    },
    reconcileSpawn: processTree.reconcileSpawn,
    stopTracked: processTree.stopTracked,
    getOwnershipState: processTree.getOwnershipState,
  };
}

async function assertNoTestResidue(seen, extraPids = []) {
  for (const entry of seen) {
    const state = processTree.getOwnershipState(entry.ownershipId);
    if (state && !["stopped", "ownership_lost", "launch_unresolved"].includes(state.state)) {
      await processTree.stopTracked(entry.ownershipId);
    }
    assert.equal(await waitUntil(() => !isAlive(entry.harnessPid), { timeoutMs: 15000, intervalMs: 50 }), true, `harnais ${entry.harnessPid} termine`);
    processTree.forgetOwnership(entry.ownershipId);
  }
  for (const pid of extraPids) {
    assert.equal(await waitUntil(() => !isAlive(pid), { timeoutMs: 5000, intervalMs: 50 }), true, `processus de test ${pid} termine`);
  }
}

test(
  "SEC-P1F F2 reel : lancement tardif adopte via processTree reel -> resultat normal, liberation apres arret verifie",
  { skip: IS_WINDOWS ? false : "Windows uniquement (Job Object)" },
  async () => {
    const seen = [];
    const busy = { claude: false, codex: false };
    const controller = createExecutionOwnershipController({ processTree: realLateTree(1500, seen), busy, launchPollMs: 25 });
    let rootPid = null;
    try {
      const run = trackSettled(controller.startExecution("codex", CMD_EXE, ["/c", "ping -n 3 127.0.0.1 >NUL"], {}));
      assert.equal(await waitUntil(() => seen.length === 1, { timeoutMs: 30000, intervalMs: 25 }), true);
      assert.equal(seen[0].launchState, "spawn_late");
      assert.equal(controller.getExecution("codex").state, "launch_pending");
      assert.equal(busy.codex, true);
      assert.equal(await waitUntil(() => controller.getExecution("codex") && controller.getExecution("codex").state !== "launch_pending", { timeoutMs: 20000, intervalMs: 25 }), true);
      rootPid = processTree.getOwnershipState(seen[0].ownershipId).rootPid;
      const result = await run.promise;
      assert.equal(result.code, 0, JSON.stringify(result));
      assert.equal(result.launchUncertain, undefined);
      assert.equal(await waitUntil(() => busy.codex === false, { timeoutMs: 15000, intervalMs: 25 }), true, "liberation apres arret verifie");
      assert.equal(processTree.getOwnershipState(seen[0].ownershipId).state, "stopped");
    } finally {
      await assertNoTestResidue(seen, rootPid ? [rootPid] : []);
    }
  }
);

test(
  "SEC-P1F F2 reel : Stop pendant le lancement via processTree reel -> jamais un faux succes, non-demarrage prouve, liberation",
  { skip: IS_WINDOWS ? false : "Windows uniquement (Job Object)" },
  async () => {
    const seen = [];
    const busy = { claude: false, codex: false };
    const controller = createExecutionOwnershipController({ processTree: realLateTree(2500, seen), busy, launchPollMs: 25 });
    const fs = require("node:fs");
    const os = require("node:os");
    const path = require("node:path");
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sec-p1f-f2-"));
    const marker = path.join(dir, "started.txt");
    try {
      const run = trackSettled(controller.startExecution("codex", CMD_EXE, ["/c", `echo started>${marker} & ping -t 127.0.0.1 >NUL`], {}));
      assert.equal(await waitUntil(() => seen.length === 1, { timeoutMs: 30000, intervalMs: 25 }), true);
      assert.equal(controller.getExecution("codex").state, "launch_pending");
      const executionId = controller.getExecution("codex").executionId;
      const stop = await controller.stopExecution("codex", { expectedExecutionId: executionId });
      assert.ok(["pending", "stopped"].includes(stop.outcome), JSON.stringify(stop));
      if (stop.outcome === "pending") assert.equal(busy.codex, true, "jamais libere sur un arret differe");
      const result = await run.promise;
      assert.equal(result.spawnState, "not_started", JSON.stringify(result));
      assert.equal(result.stoppedByUser, true);
      assert.equal(busy.codex, false);
      assert.equal(fs.existsSync(marker), false, "l'agent n'a jamais demarre");
    } finally {
      await assertNoTestResidue(seen);
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
);
