// orchestrator/vmExecutionBackend.js
const vmRunnerBridge = require("./vmRunnerBridge");

const CLAUDE_MODE = "claude";

function buildClaudeJobInput(prompt) {
  if (typeof prompt !== "string" || !prompt.trim()) {
    return { ok: false, code: "INVALID_VM_PROMPT" };
  }

  const input = `MODE=${CLAUDE_MODE}\n${prompt}`;
  if (Buffer.byteLength(input, "utf8") > vmRunnerBridge.MAX_JOB_BYTES) {
    return { ok: false, code: "JOB_INPUT_TOO_LARGE" };
  }

  return { ok: true, input };
}

function parseKeyValueHeaders(text) {
  const headers = {};
  for (const line of text.split("\n")) {
    if (!line) continue;
    const index = line.indexOf("=");
    if (index <= 0) return { ok: false, code: "VM_RESULT_MALFORMED" };

    const key = line.slice(0, index);
    const value = line.slice(index + 1);
    if (Object.prototype.hasOwnProperty.call(headers, key)) {
      return { ok: false, code: "VM_RESULT_MALFORMED" };
    }
    headers[key] = value;
  }
  return { ok: true, headers };
}

function parseClaudeResult(content, expectedJobId) {
  if (typeof content !== "string") {
    return { ok: false, code: "VM_RESULT_MALFORMED" };
  }

  const normalized = content.replace(/\r\n/g, "\n");
  const outputMarker = "\nOUTPUT<<EOF_OUTPUT\n";
  const markerIndex = normalized.indexOf(outputMarker);

  if (markerIndex < 0) {
    return { ok: false, code: "VM_RESULT_MALFORMED" };
  }

  const headerText = normalized.slice(0, markerIndex);
  let outputBlock = normalized.slice(markerIndex + outputMarker.length);

  const finalMarker = "\nEOF_OUTPUT";
  const finalIndex = outputBlock.lastIndexOf(finalMarker);
  if (finalIndex < 0 || outputBlock.slice(finalIndex + finalMarker.length).trim() !== "") {
    return { ok: false, code: "VM_RESULT_MALFORMED" };
  }

  const parsedHeaders = parseKeyValueHeaders(headerText);
  if (!parsedHeaders.ok) return parsedHeaders;

  const headers = parsedHeaders.headers;
  if (!headers.STATUS || !headers.JOB_ID || headers.MODE !== CLAUDE_MODE) {
    return { ok: false, code: "VM_RESULT_MALFORMED" };
  }

  if (expectedJobId && headers.JOB_ID !== expectedJobId) {
    return {
      ok: false,
      code: "VM_RESULT_JOB_ID_MISMATCH",
      expectedJobId,
      actualJobId: headers.JOB_ID,
    };
  }

  let rc = null;
  if (headers.RC !== undefined) {
    if (!/^-?\d+$/.test(headers.RC)) {
      return { ok: false, code: "VM_RESULT_MALFORMED" };
    }
    rc = Number(headers.RC);
  }

  outputBlock = outputBlock.slice(0, finalIndex);

  return {
    ok: true,
    status: headers.STATUS,
    jobId: headers.JOB_ID,
    mode: headers.MODE,
    rc,
    output: outputBlock,
  };
}

function submitClaudeJob({ exchangeDir, jobId, prompt }) {
  const built = buildClaudeJobInput(prompt);
  if (!built.ok) return built;

  return vmRunnerBridge.submitTextJob({
    exchangeDir,
    jobId,
    input: built.input,
  });
}

function readClaudeJobResult({ exchangeDir, jobId }) {
  const result = vmRunnerBridge.readTextResult({ exchangeDir, jobId });
  if (!result.ok) return result;
  return parseClaudeResult(result.content, jobId);
}

module.exports = {
  CLAUDE_MODE,
  buildClaudeJobInput,
  parseClaudeResult,
  submitClaudeJob,
  readClaudeJobResult,
};
