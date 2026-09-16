const fs = require("fs");
const os = require("os");
const path = require("path");
const spawn = require("cross-spawn");
const { resolveTrustedExecutable } = require("./execResolver");

const DEFAULT_TIMEOUT_MS = 120000;
const BLOCKED_ENV_NAMES = new Set([
  "GIT_CONFIG_GLOBAL", "GIT_CONFIG_SYSTEM", "GIT_CONFIG_COUNT",
  "GIT_EXTERNAL_DIFF", "GIT_DIFF_OPTS", "GIT_SSH", "GIT_SSH_COMMAND",
  "GIT_ASKPASS", "SSH_ASKPASS", "GIT_EDITOR", "GIT_SEQUENCE_EDITOR",
  "GIT_PAGER", "PAGER", "GIT_TERMINAL_PROMPT",
]);
let emptyGlobalConfigPath;

function getEmptyGlobalConfigPath() {
  if (emptyGlobalConfigPath) return emptyGlobalConfigPath;
  const dir = path.join(os.tmpdir(), "agent-dashboard-git");
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, "empty-global-config");
  if (!fs.existsSync(file)) fs.writeFileSync(file, "", { flag: "wx" });
  emptyGlobalConfigPath = file;
  return file;
}

function buildSecureGitEnv(parentEnv = process.env) {
  if (!parentEnv || typeof parentEnv !== "object") {
    const error = new Error("Git environment unavailable");
    error.category = "secure_git_environment_failed";
    throw error;
  }
  const env = { ...parentEnv };
  for (const key of Object.keys(env)) {
    if (BLOCKED_ENV_NAMES.has(key) || /^GIT_CONFIG_(KEY|VALUE)_/i.test(key)) delete env[key];
  }
  env.GIT_CONFIG_NOSYSTEM = "1";
  env.GIT_CONFIG_GLOBAL = getEmptyGlobalConfigPath();
  env.GIT_TERMINAL_PROMPT = "0";
  // Git for Windows executes these through its shell; these values are
  // noninteractive and do not invoke a repository-controlled program.
  env.GIT_EDITOR = ":";
  env.GIT_SEQUENCE_EDITOR = ":";
  env.GIT_PAGER = "cat";
  env.PAGER = "cat";
  return env;
}

function runSecureGit(args, {
  cwd,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  parentEnv = process.env,
  spawnImpl = spawn,
  resolveExecutable = resolveTrustedExecutable,
} = {}) {
  return new Promise((resolve) => {
    let env;
    try {
      env = buildSecureGitEnv(parentEnv);
    } catch (error) {
      resolve({ code: -1, stdout: "", stderr: error.message, category: "secure_git_environment_failed" });
      return;
    }
    const gitPath = resolveExecutable("git", { env, pathEnv: env.PATH });
    if (!gitPath || !path.isAbsolute(gitPath)) {
      resolve({ code: -1, stdout: "", stderr: "Trusted git executable unavailable.", category: "git_spawn_failed" });
      return;
    }
    if (!Array.isArray(args) || args.some((arg) => typeof arg !== "string")) {
      resolve({ code: -1, stdout: "", stderr: "Git arguments must be an array of strings.", category: "git_spawn_failed" });
      return;
    }
    let child;
    try {
      child = spawnImpl(gitPath, args, { cwd, env, stdio: ["ignore", "pipe", "pipe"], shell: false });
    } catch (error) {
      resolve({ code: -1, stdout: "", stderr: error.message, category: "git_spawn_failed" });
      return;
    }
    let stdout = "";
    let stderr = "";
    let settled = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };
    const timer = setTimeout(() => {
      try { child.kill(); } catch {}
      finish({ code: -1, stdout, stderr, category: "git_timeout" });
    }, timeoutMs);
    child.stdout?.on("data", (data) => { stdout += data.toString(); });
    child.stderr?.on("data", (data) => { stderr += data.toString(); });
    child.on("close", (code) => finish({ code, stdout: stdout.trim(), stderr: stderr.trim(), category: code === 0 ? null : "git_operation_failed" }));
    child.on("error", (error) => finish({ code: -1, stdout, stderr: error.message, category: "git_spawn_failed" }));
  });
}

module.exports = { DEFAULT_TIMEOUT_MS, BLOCKED_ENV_NAMES, buildSecureGitEnv, runSecureGit };
