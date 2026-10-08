// Selection explicite du lieu d'execution. Le backend local reste le defaut
// et recoit la requete intacte. Le backend VM est volontairement limite au
// probe Claude sans contexte projet tant qu'aucun contrat de partage de
// worktree n'existe.

const vmExecutionBackend = require("./vmExecutionBackend");

const LOCAL_BACKEND = "local";
const VM_BACKEND = "vm";

function requestedProjectContext(request) {
  if (request.requiresProjectContext === true) return true;
  if (Object.prototype.hasOwnProperty.call(request, "cwd")) return true;
  if (Object.prototype.hasOwnProperty.call(request, "projectDir")) return true;
  return Boolean(
    request.options &&
    typeof request.options === "object" &&
    Object.prototype.hasOwnProperty.call(request.options, "cwd")
  );
}

function createExecutionBackend({
  executeLocal,
  executeVmClaude = vmExecutionBackend.executeClaudeJob,
  getVmExchangeDir = () => "",
} = {}) {
  async function execute(request = {}) {
    if (!request || typeof request !== "object" || Array.isArray(request)) {
      return { ok: false, code: "INVALID_EXECUTION_REQUEST" };
    }

    const backend = request.backend === undefined || request.backend === ""
      ? LOCAL_BACKEND
      : request.backend;

    if (backend === LOCAL_BACKEND) {
      if (typeof executeLocal !== "function") {
        return { ok: false, code: "LOCAL_BACKEND_NOT_CONFIGURED" };
      }
      return executeLocal(request);
    }

    if (backend !== VM_BACKEND) {
      return { ok: false, code: "EXECUTION_BACKEND_NOT_SUPPORTED", backend };
    }

    if (request.provider === "codex") {
      return { ok: false, code: "VM_CODEX_NOT_SUPPORTED", provider: "codex" };
    }
    if (request.provider !== "claude") {
      return { ok: false, code: "INVALID_VM_PROVIDER" };
    }
    if (requestedProjectContext(request)) {
      return { ok: false, code: "VM_PROJECT_CONTEXT_UNAVAILABLE" };
    }

    const exchangeDir = typeof getVmExchangeDir === "function" ? getVmExchangeDir() : "";
    if (typeof exchangeDir !== "string" || !exchangeDir.trim()) {
      return { ok: false, code: "VM_RUNNER_NOT_CONFIGURED" };
    }

    return executeVmClaude({
      exchangeDir: exchangeDir.trim(),
      jobId: request.jobId,
      prompt: request.prompt,
      timeoutMs: request.timeoutMs,
      pollIntervalMs: request.pollIntervalMs,
    });
  }

  return { execute };
}

module.exports = {
  LOCAL_BACKEND,
  VM_BACKEND,
  createExecutionBackend,
};
