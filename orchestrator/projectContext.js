const crypto = require("crypto");
const fs = require("fs");
const path = require("path");

function captureProjectContext(dir) {
  if (typeof dir !== "string" || !path.isAbsolute(dir)) return { ok: false, code: "PROJECT_CONTEXT_UNAVAILABLE" };
  let root;
  try {
    root = fs.realpathSync(dir);
    if (!fs.statSync(root).isDirectory()) throw new Error("not a directory");
  } catch {
    return { ok: false, code: "PROJECT_CONTEXT_UNAVAILABLE" };
  }
  const projectId = crypto.createHash("sha256").update(root).digest("hex").slice(0, 16);
  return { ok: true, context: { projectId, root } };
}

function resolveRunProjectContext(run) {
  if (!run || !run.projectContext || typeof run.projectContext.root !== "string" || typeof run.projectContext.projectId !== "string") {
    return { ok: false, code: "PROJECT_CONTEXT_UNAVAILABLE" };
  }
  const captured = captureProjectContext(run.projectContext.root);
  if (!captured.ok || captured.context.projectId !== run.projectContext.projectId) {
    return { ok: false, code: "PROJECT_CONTEXT_MISMATCH" };
  }
  return captured;
}

function resolveTaskProjectContext(task, run) {
  if (!task || !run || task.runId !== run.id) return { ok: false, code: "PROJECT_CONTEXT_MISMATCH" };
  return resolveRunProjectContext(run);
}

module.exports = { captureProjectContext, resolveRunProjectContext, resolveTaskProjectContext };
