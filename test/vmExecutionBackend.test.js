const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");

const vmExecutionBackend = require("../orchestrator/vmExecutionBackend");

function createExchange() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-dashboard-vm-exec-"));
  fs.mkdirSync(path.join(dir, "inbox"));
  fs.mkdirSync(path.join(dir, "outbox"));
  return dir;
}

function cleanup(dir) {
  fs.rmSync(dir, { recursive: true, force: true });
}

test("buildClaudeJobInput construit le wire protocol cote serveur", () => {
  assert.deepEqual(vmExecutionBackend.buildClaudeJobInput("Reply exactly: OK"), {
    ok: true,
    input: "MODE=claude\nReply exactly: OK",
  });
});

test("buildClaudeJobInput refuse un prompt vide", () => {
  assert.deepEqual(vmExecutionBackend.buildClaudeJobInput("   "), {
    ok: false,
    code: "INVALID_VM_PROMPT",
  });
});

test("submitClaudeJob ecrit MODE=claude sans que l'appelant fournisse le protocole", () => {
  const exchangeDir = createExchange();
  try {
    const result = vmExecutionBackend.submitClaudeJob({
      exchangeDir,
      jobId: "backend-001",
      prompt: "Reply exactly: BACKEND_OK",
    });

    assert.equal(result.ok, true);
    assert.equal(
      fs.readFileSync(path.join(exchangeDir, "inbox", "job-backend-001.txt"), "utf8"),
      "MODE=claude\nReply exactly: BACKEND_OK"
    );
  } finally {
    cleanup(exchangeDir);
  }
});

test("parseClaudeResult accepte un resultat Claude valide", () => {
  const parsed = vmExecutionBackend.parseClaudeResult(
    [
      "STATUS=OK",
      "JOB_ID=backend-002",
      "MODE=claude",
      "RC=0",
      "OUTPUT<<EOF_OUTPUT",
      "BACKEND_OK",
      "",
      "EOF_OUTPUT",
      "",
    ].join("\n"),
    "backend-002"
  );

  assert.deepEqual(parsed, {
    ok: true,
    status: "OK",
    jobId: "backend-002",
    mode: "claude",
    rc: 0,
    output: "BACKEND_OK\n",
  });
});

test("parseClaudeResult tolere CRLF", () => {
  const content = [
    "STATUS=OK",
    "JOB_ID=backend-003",
    "MODE=claude",
    "RC=0",
    "OUTPUT<<EOF_OUTPUT",
    "CRLF_OK",
    "",
    "EOF_OUTPUT",
    "",
  ].join("\r\n");

  const parsed = vmExecutionBackend.parseClaudeResult(content, "backend-003");
  assert.equal(parsed.ok, true);
  assert.equal(parsed.output, "CRLF_OK\n");
});

test("parseClaudeResult refuse un jobId different", () => {
  const parsed = vmExecutionBackend.parseClaudeResult(
    [
      "STATUS=OK",
      "JOB_ID=other-job",
      "MODE=claude",
      "RC=0",
      "OUTPUT<<EOF_OUTPUT",
      "NO",
      "",
      "EOF_OUTPUT",
    ].join("\n"),
    "backend-004"
  );

  assert.equal(parsed.ok, false);
  assert.equal(parsed.code, "VM_RESULT_JOB_ID_MISMATCH");
});

test("parseClaudeResult refuse un resultat incomplet ou d'un autre mode", () => {
  assert.equal(
    vmExecutionBackend.parseClaudeResult("STATUS=OK\nJOB_ID=x\nMODE=claude\nRC=0", "x").code,
    "VM_RESULT_MALFORMED"
  );

  assert.equal(
    vmExecutionBackend.parseClaudeResult(
      "STATUS=OK\nJOB_ID=x\nMODE=legacy\nRC=0\nOUTPUT<<EOF_OUTPUT\nX\nEOF_OUTPUT",
      "x"
    ).code,
    "VM_RESULT_MALFORMED"
  );
});

test("readClaudeJobResult lit et parse le resultat correspondant", () => {
  const exchangeDir = createExchange();
  try {
    fs.writeFileSync(
      path.join(exchangeDir, "outbox", "result-backend-005.txt"),
      [
        "STATUS=OK",
        "JOB_ID=backend-005",
        "MODE=claude",
        "RC=0",
        "OUTPUT<<EOF_OUTPUT",
        "READ_OK",
        "",
        "EOF_OUTPUT",
        "",
      ].join("\n")
    );

    const result = vmExecutionBackend.readClaudeJobResult({
      exchangeDir,
      jobId: "backend-005",
    });

    assert.equal(result.ok, true);
    assert.equal(result.status, "OK");
    assert.equal(result.output, "READ_OK\n");
  } finally {
    cleanup(exchangeDir);
  }
});
