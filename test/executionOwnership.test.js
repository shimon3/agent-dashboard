const test = require("node:test");
const assert = require("node:assert/strict");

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
