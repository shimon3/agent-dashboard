// orchestrator/vmRunnerBridge.js
// Pont fichier minimal entre Agent Dashboard (Windows) et Agent-POC.
// Aucun shell, aucun Git, aucun token, aucun acces reseau ici.

const fs = require("fs");
const path = require("path");

const JOB_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const MAX_JOB_BYTES = 64 * 1024;
const MAX_RESULT_BYTES = 256 * 1024;

function validateExchangeDir(exchangeDir) {
  if (typeof exchangeDir !== "string" || !exchangeDir.trim()) {
    return { ok: false, code: "INVALID_EXCHANGE_DIR" };
  }

  if (!path.isAbsolute(exchangeDir)) {
    return { ok: false, code: "EXCHANGE_DIR_NOT_ABSOLUTE" };
  }

  let stat;
  try {
    stat = fs.statSync(exchangeDir);
  } catch {
    return { ok: false, code: "EXCHANGE_DIR_NOT_FOUND" };
  }

  if (!stat.isDirectory()) {
    return { ok: false, code: "EXCHANGE_DIR_NOT_DIRECTORY" };
  }

  return { ok: true, path: path.resolve(exchangeDir) };
}

function validateJobId(jobId) {
  if (typeof jobId !== "string" || !JOB_ID_RE.test(jobId)) {
    return { ok: false, code: "INVALID_JOB_ID" };
  }

  return { ok: true, jobId };
}

function getJobPaths(exchangeDir, jobId) {
  const exchange = validateExchangeDir(exchangeDir);
  if (!exchange.ok) return exchange;

  const validatedJobId = validateJobId(jobId);
  if (!validatedJobId.ok) return validatedJobId;

  return {
    ok: true,
    inboxDir: path.join(exchange.path, "inbox"),
    outboxDir: path.join(exchange.path, "outbox"),
    jobPath: path.join(exchange.path, "inbox", `job-${jobId}.txt`),
    resultPath: path.join(exchange.path, "outbox", `result-${jobId}.txt`),
  };
}

function submitTextJob({ exchangeDir, jobId, input }) {
  const paths = getJobPaths(exchangeDir, jobId);
  if (!paths.ok) return paths;

  if (typeof input !== "string") {
    return { ok: false, code: "INVALID_JOB_INPUT" };
  }

  if (Buffer.byteLength(input, "utf8") > MAX_JOB_BYTES) {
    return { ok: false, code: "JOB_INPUT_TOO_LARGE" };
  }

  if (!fs.existsSync(paths.inboxDir) || !fs.statSync(paths.inboxDir).isDirectory()) {
    return { ok: false, code: "INBOX_NOT_FOUND" };
  }

  if (!fs.existsSync(paths.outboxDir) || !fs.statSync(paths.outboxDir).isDirectory()) {
    return { ok: false, code: "OUTBOX_NOT_FOUND" };
  }

  if (fs.existsSync(paths.jobPath) || fs.existsSync(paths.resultPath)) {
    return { ok: false, code: "JOB_ALREADY_EXISTS" };
  }

  const tmpPath = `${paths.jobPath}.tmp-${process.pid}`;

  try {
    fs.writeFileSync(tmpPath, input, { encoding: "utf8", flag: "wx" });
    fs.renameSync(tmpPath, paths.jobPath);
  } catch (err) {
    try {
      fs.unlinkSync(tmpPath);
    } catch {
      // Nothing to clean up.
    }

    return {
      ok: false,
      code: "JOB_WRITE_FAILED",
      message: err && err.message ? err.message : String(err),
    };
  }

  return {
    ok: true,
    jobId,
    jobPath: paths.jobPath,
  };
}

function readTextResult({ exchangeDir, jobId }) {
  const paths = getJobPaths(exchangeDir, jobId);
  if (!paths.ok) return paths;

  if (!fs.existsSync(paths.resultPath)) {
    return { ok: false, code: "RESULT_NOT_FOUND" };
  }

  try {
    const stat = fs.statSync(paths.resultPath);
    if (!stat.isFile()) {
      return { ok: false, code: "RESULT_NOT_FILE" };
    }
    if (stat.size > MAX_RESULT_BYTES) {
      return { ok: false, code: "RESULT_TOO_LARGE" };
    }

    const content = fs.readFileSync(paths.resultPath, "utf8");
    // Revalide apres lecture pour couvrir un remplacement/agrandissement
    // concurrent entre statSync et readFileSync.
    if (Buffer.byteLength(content, "utf8") > MAX_RESULT_BYTES) {
      return { ok: false, code: "RESULT_TOO_LARGE" };
    }

    return {
      ok: true,
      jobId,
      resultPath: paths.resultPath,
      content,
    };
  } catch (err) {
    return {
      ok: false,
      code: "RESULT_READ_FAILED",
      message: err && err.message ? err.message : String(err),
    };
  }
}

module.exports = {
  JOB_ID_RE,
  MAX_JOB_BYTES,
  MAX_RESULT_BYTES,
  validateExchangeDir,
  validateJobId,
  getJobPaths,
  submitTextJob,
  readTextResult,
};
