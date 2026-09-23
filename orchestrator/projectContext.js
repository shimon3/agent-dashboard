const crypto = require("crypto");
const fs = require("fs");
const path = require("path");

// HIST-V1A : extrait de captureProjectContext (comportement/sortie
// strictement inchanges) pour que orchestrator/stateValidator.js puisse
// verifier la coherence interne d'un enregistrement projects[] (projectId
// recalcule a partir de SON PROPRE path stocke, jamais un second acces
// disque/realpath) sans jamais dupliquer la formule sha256(...).slice(0,16)
// ailleurs — un seul et unique endroit definit ce que "projectId" signifie.
function computeProjectId(root) {
  return crypto.createHash("sha256").update(root).digest("hex").slice(0, 16);
}

function captureProjectContext(dir) {
  if (typeof dir !== "string" || !path.isAbsolute(dir)) return { ok: false, code: "PROJECT_CONTEXT_UNAVAILABLE" };
  let root;
  try {
    root = fs.realpathSync(dir);
    if (!fs.statSync(root).isDirectory()) throw new Error("not a directory");
  } catch {
    return { ok: false, code: "PROJECT_CONTEXT_UNAVAILABLE" };
  }
  const projectId = computeProjectId(root);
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

module.exports = { captureProjectContext, computeProjectId, resolveRunProjectContext, resolveTaskProjectContext };
