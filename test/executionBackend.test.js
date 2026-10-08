const test = require("node:test");
const assert = require("node:assert/strict");

const { createExecutionBackend } = require("../orchestrator/executionBackend");

test("le backend local reste le defaut et recoit la requete inchangee", async () => {
  const request = { provider: "codex", prompt: "local", options: { cwd: "/project" } };
  let received;
  const backend = createExecutionBackend({
    executeLocal: async (value) => {
      received = value;
      return { code: 0, output: "LOCAL_OK" };
    },
  });

  const result = await backend.execute(request);

  assert.strictEqual(received, request);
  assert.deepEqual(result, { code: 0, output: "LOCAL_OK" });
});

test("le backend local explicite conserve le meme comportement", async () => {
  let calls = 0;
  const backend = createExecutionBackend({
    executeLocal: async () => {
      calls += 1;
      return { code: 7, output: "same" };
    },
  });

  assert.deepEqual(await backend.execute({ backend: "local", provider: "claude" }), {
    code: 7,
    output: "same",
  });
  assert.equal(calls, 1);
});

test("le backend VM execute uniquement Claude avec la configuration serveur", async () => {
  let received;
  const backend = createExecutionBackend({
    executeLocal: async () => assert.fail("fallback local interdit"),
    getVmExchangeDir: () => " /trusted/Exchange ",
    executeVmClaude: async (value) => {
      received = value;
      return { ok: true, status: "OK", output: "VM_OK" };
    },
  });

  const result = await backend.execute({
    backend: "vm",
    provider: "claude",
    jobId: "vm-claude-1",
    prompt: "probe",
    timeoutMs: 1000,
    pollIntervalMs: 100,
  });

  assert.equal(result.ok, true);
  assert.deepEqual(received, {
    exchangeDir: "/trusted/Exchange",
    jobId: "vm-claude-1",
    prompt: "probe",
    timeoutMs: 1000,
    pollIntervalMs: 100,
  });
});

test("Codex VM est refuse explicitement sans fallback local", async () => {
  let localCalls = 0;
  let vmCalls = 0;
  const backend = createExecutionBackend({
    executeLocal: async () => { localCalls += 1; },
    executeVmClaude: async () => { vmCalls += 1; },
    getVmExchangeDir: () => "/trusted/Exchange",
  });

  const result = await backend.execute({ backend: "vm", provider: "codex" });

  assert.deepEqual(result, {
    ok: false,
    code: "VM_CODEX_NOT_SUPPORTED",
    provider: "codex",
  });
  assert.equal(localCalls, 0);
  assert.equal(vmCalls, 0);
});

test("une execution VM avec cwd est refusee sans copie ni fallback", async () => {
  let calls = 0;
  const backend = createExecutionBackend({
    executeLocal: async () => { calls += 1; },
    executeVmClaude: async () => { calls += 1; },
    getVmExchangeDir: () => "/trusted/Exchange",
  });

  const result = await backend.execute({
    backend: "vm",
    provider: "claude",
    cwd: "/host/project",
  });

  assert.deepEqual(result, { ok: false, code: "VM_PROJECT_CONTEXT_UNAVAILABLE" });
  assert.equal(calls, 0);
});

test("un runner VM non configure echoue sans fallback local", async () => {
  let localCalls = 0;
  const backend = createExecutionBackend({
    executeLocal: async () => { localCalls += 1; },
    getVmExchangeDir: () => "",
  });

  const result = await backend.execute({ backend: "vm", provider: "claude" });

  assert.deepEqual(result, { ok: false, code: "VM_RUNNER_NOT_CONFIGURED" });
  assert.equal(localCalls, 0);
});
