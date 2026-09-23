const test = require("node:test");
const assert = require("node:assert/strict");

const { createExecutionOwnershipController } = require("../orchestrator/executionOwnership");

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
