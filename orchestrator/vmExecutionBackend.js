// orchestrator/vmExecutionBackend.js
const vmRunnerBridge = require("./vmRunnerBridge");

const CLAUDE_MODE = "claude";
const DEFAULT_TIMEOUT_MS = 135000;
const DEFAULT_POLL_INTERVAL_MS = 500;
const MAX_TIMEOUT_MS = 5 * 60 * 1000;
const ALLOWED_RESULT_HEADERS = new Set(["STATUS", "JOB_ID", "MODE", "RC"]);
const ALLOWED_STATUSES = new Set(["OK", "ERROR", "TIMEOUT"]);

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
    if (!ALLOWED_RESULT_HEADERS.has(key) || Object.prototype.hasOwnProperty.call(headers, key)) {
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
  if (Buffer.byteLength(content, "utf8") > vmRunnerBridge.MAX_RESULT_BYTES) {
    return { ok: false, code: "RESULT_TOO_LARGE" };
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
  if (
    !ALLOWED_STATUSES.has(headers.STATUS) ||
    !headers.JOB_ID ||
    headers.MODE !== CLAUDE_MODE ||
    headers.RC === undefined
  ) {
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

  if (!/^-?\d+$/.test(headers.RC)) {
    return { ok: false, code: "VM_RESULT_MALFORMED" };
  }
  const rc = Number(headers.RC);
  if (!Number.isSafeInteger(rc)) return { ok: false, code: "VM_RESULT_MALFORMED" };

  outputBlock = outputBlock.slice(0, finalIndex);

  const parsed = {
    ok: true,
    status: headers.STATUS,
    jobId: headers.JOB_ID,
    mode: headers.MODE,
    rc,
    output: outputBlock,
  };

  if (parsed.status === "OK" && parsed.rc !== 0) {
    return { ...parsed, ok: false, code: "VM_RESULT_INCONSISTENT" };
  }
  if (parsed.status === "ERROR") {
    return { ...parsed, ok: false, code: "VM_EXECUTION_ERROR" };
  }
  if (parsed.status === "TIMEOUT") {
    return { ...parsed, ok: false, code: "VM_EXECUTION_TIMEOUT" };
  }

  return parsed;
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

function validateWaitOptions(timeoutMs, pollIntervalMs) {
  if (!Number.isInteger(timeoutMs) || timeoutMs <= 0 || timeoutMs > MAX_TIMEOUT_MS) {
    return { ok: false, code: "INVALID_VM_TIMEOUT" };
  }
  if (!Number.isInteger(pollIntervalMs) || pollIntervalMs <= 0 || pollIntervalMs > timeoutMs) {
    return { ok: false, code: "INVALID_VM_POLL_INTERVAL" };
  }
  return { ok: true };
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitForClaudeJobResult({
  exchangeDir,
  jobId,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  pollIntervalMs = DEFAULT_POLL_INTERVAL_MS,
  readResult = readClaudeJobResult,
  sleep = delay,
  now = Date.now,
}) {
  const waitOptions = validateWaitOptions(timeoutMs, pollIntervalMs);
  if (!waitOptions.ok) return waitOptions;

  const startedAt = now();
  const maxPolls = Math.ceil(timeoutMs / pollIntervalMs) + 1;

  for (let poll = 0; poll < maxPolls; poll += 1) {
    const result = readResult({ exchangeDir, jobId });
    if (result.ok || result.code !== "RESULT_NOT_FOUND") return result;

    const elapsedMs = Math.max(0, now() - startedAt);
    const remainingMs = timeoutMs - elapsedMs;
    if (remainingMs <= 0) break;
    await sleep(Math.min(pollIntervalMs, remainingMs));
  }

  return {
    ok: false,
    code: "VM_RESULT_TIMEOUT",
    jobId,
    timeoutMs,
  };
}

async function executeClaudeJob(options = {}) {
  const timeoutMs = options.timeoutMs === undefined ? DEFAULT_TIMEOUT_MS : options.timeoutMs;
  const pollIntervalMs = options.pollIntervalMs === undefined
    ? DEFAULT_POLL_INTERVAL_MS
    : options.pollIntervalMs;
  const waitOptions = validateWaitOptions(timeoutMs, pollIntervalMs);
  if (!waitOptions.ok) return waitOptions;

  const submitted = submitClaudeJob(options);
  if (!submitted.ok) return submitted;

  return waitForClaudeJobResult({ ...options, timeoutMs, pollIntervalMs });
}

module.exports = {
  CLAUDE_MODE,
  DEFAULT_TIMEOUT_MS,
  DEFAULT_POLL_INTERVAL_MS,
  MAX_TIMEOUT_MS,
  buildClaudeJobInput,
  parseClaudeResult,
  submitClaudeJob,
  readClaudeJobResult,
  validateWaitOptions,
  waitForClaudeJobResult,
  executeClaudeJob,
};
