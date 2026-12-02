const fs = require("fs");
const os = require("os");
const path = require("path");
const spawn = require("cross-spawn");
const { StringDecoder } = require("string_decoder");
const { resolveTrustedExecutable } = require("./execResolver");

const DEFAULT_TIMEOUT_MS = 120000;
const BLOCKED_ENV_NAMES = new Set([
  "GIT_CONFIG_GLOBAL", "GIT_CONFIG_SYSTEM", "GIT_CONFIG_COUNT",
  "GIT_EXTERNAL_DIFF", "GIT_DIFF_OPTS", "GIT_SSH", "GIT_SSH_COMMAND",
  "GIT_ASKPASS", "SSH_ASKPASS", "GIT_EDITOR", "GIT_SEQUENCE_EDITOR",
  "GIT_PAGER", "PAGER", "GIT_TERMINAL_PROMPT",
]);
let emptyGlobalConfigPath;
let trustedHooksPath;

function getEmptyGlobalConfigPath() {
  if (emptyGlobalConfigPath) return emptyGlobalConfigPath;
  const dir = path.join(os.tmpdir(), "agent-dashboard-git");
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, "empty-global-config");
  if (!fs.existsSync(file)) fs.writeFileSync(file, "", { flag: "wx" });
  emptyGlobalConfigPath = file;
  return file;
}

function getTrustedHooksPath() {
  if (trustedHooksPath) return trustedHooksPath;
  const dir = path.join(os.tmpdir(), "agent-dashboard-git", "hooks");
  fs.mkdirSync(dir, { recursive: true });
  if (fs.readdirSync(dir).length !== 0) {
    const error = new Error("Trusted Git hooks directory is not empty");
    error.category = "secure_git_environment_failed";
    throw error;
  }
  trustedHooksPath = dir;
  return dir;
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

function safetyArguments() {
  return [
    "-c", `core.hooksPath=${getTrustedHooksPath()}`,
    "-c", "core.fsmonitor=false",
    "-c", "commit.gpgSign=false",
    "-c", "tag.gpgSign=false",
    "-c", "core.pager=cat",
    "-c", "pager.status=false",
    "-c", "pager.diff=false",
    "-c", "diff.external=",
    "-c", "credential.helper=",
    "-c", "core.sshCommand=",
  ];
}

function runSecureGit(args, {
  cwd,
  input,
  preserveStdout = false,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  parentEnv = process.env,
  spawnImpl = spawn,
  resolveExecutable = resolveTrustedExecutable,
} = {}) {
  return new Promise((resolve) => {
    if (!Array.isArray(args) || args.some((arg) => typeof arg !== "string")) {
      resolve({ code: -1, stdout: "", stderr: "Git arguments must be an array of strings.", category: "git_spawn_failed" });
      return;
    }
    if (input !== undefined && typeof input !== "string") {
      resolve({ code: -1, stdout: "", stderr: "Invalid Git input.", category: "git_spawn_failed" });
      return;
    }
    let env;
    try {
      env = buildSecureGitEnv(parentEnv);
      // B1 safety overrides are applied to every invocation. Filter and
      // attribute execution remains explicitly deferred to SEC-P0.5B2.
      args = [...safetyArguments(), ...args];
    } catch (error) {
      resolve({ code: -1, stdout: "", stderr: error.message, category: "secure_git_environment_failed" });
      return;
    }
    const gitPath = resolveExecutable("git", { env, pathEnv: env.PATH });
    if (!gitPath || !path.isAbsolute(gitPath)) {
      resolve({ code: -1, stdout: "", stderr: "Trusted git executable unavailable.", category: "git_spawn_failed" });
      return;
    }
    let child;
    try {
      child = spawnImpl(gitPath, args, { cwd, env, stdio: [input === undefined ? "ignore" : "pipe", "pipe", "pipe"], shell: false });
    } catch (error) {
      resolve({ code: -1, stdout: "", stderr: error.message, category: "git_spawn_failed" });
      return;
    }
    let stdout = "";
    let stderr = "";
    const stdoutDecoder = new StringDecoder("utf8");
    const stderrDecoder = new StringDecoder("utf8");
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
    child.stdout?.on("data", (data) => { stdout += stdoutDecoder.write(data); });
    child.stderr?.on("data", (data) => { stderr += stderrDecoder.write(data); });
    if (input !== undefined) {
      child.stdin.on("error", () => {});
      child.stdin.end(input);
    }
    child.on("close", (code) => {
      stdout += stdoutDecoder.end();
      stderr += stderrDecoder.end();
      finish({ code, stdout: preserveStdout ? stdout : stdout.trim(), stderr: stderr.trim(), category: code === 0 ? null : "git_operation_failed" });
    });
    child.on("error", (error) => finish({ code: -1, stdout, stderr: error.message, category: "git_spawn_failed" }));
  });
}

// Identite Git (user.name/user.email) pour les commits faits par le
// dashboard. runSecureGit remplace volontairement la config globale par un
// fichier vide (aucun hook/filtre/alias global ne doit s'appliquer) : un
// depot SANS identite locale ne peut alors plus committer ("Author identity
// unknown"). On relit donc UNIQUEMENT ces deux cles de la config globale
// reelle de l'utilisateur, en lecture seule : `git config --global --get`
// n'execute aucun hook, filtre ni programme externe. Valeur rejetee si elle
// contient un caractere de controle. Repli : identite neutre du dashboard.
const FALLBACK_IDENTITY = Object.freeze({ name: "Agent Dashboard", email: "agent-dashboard@localhost", source: "fallback" });
let cachedGlobalIdentity;

function isSafeIdentityValue(value) {
  return typeof value === "string" && value.trim().length > 0 && value.length <= 200 && !/[\u0000-\u001f\u007f<>]/.test(value);
}

function readGlobalConfigValue(key, { parentEnv, spawnImpl, resolveExecutable, timeoutMs }) {
  return new Promise((resolve) => {
    const env = { ...parentEnv };
    for (const name of Object.keys(env)) {
      if (BLOCKED_ENV_NAMES.has(name) || /^GIT_CONFIG_(KEY|VALUE)_/i.test(name)) delete env[name];
    }
    env.GIT_CONFIG_NOSYSTEM = "1";
    env.GIT_TERMINAL_PROMPT = "0";
    const gitPath = resolveExecutable("git", { env, pathEnv: env.PATH });
    if (!gitPath || !path.isAbsolute(gitPath)) return resolve(null);
    let child;
    try {
      child = spawnImpl(gitPath, ["config", "--global", "--get", key], { env, cwd: os.tmpdir(), stdio: ["ignore", "pipe", "ignore"], shell: false });
    } catch {
      return resolve(null);
    }
    let out = "";
    const timer = setTimeout(() => {
      try { child.kill(); } catch {}
      resolve(null);
    }, timeoutMs);
    child.stdout?.on("data", (data) => { out += data.toString("utf8"); });
    child.on("error", () => { clearTimeout(timer); resolve(null); });
    child.on("close", (code) => {
      clearTimeout(timer);
      const value = out.replace(/\r?\n$/, "");
      resolve(code === 0 && isSafeIdentityValue(value) ? value : null);
    });
  });
}

async function readUserGlobalIdentity({
  parentEnv,
  spawnImpl = spawn,
  resolveExecutable = resolveTrustedExecutable,
  timeoutMs = 10000,
} = {}) {
  const useCache = parentEnv === undefined;
  if (useCache && cachedGlobalIdentity) return cachedGlobalIdentity;
  const opts = { parentEnv: parentEnv || process.env, spawnImpl, resolveExecutable, timeoutMs };
  const [name, email] = await Promise.all([readGlobalConfigValue("user.name", opts), readGlobalConfigValue("user.email", opts)]);
  const identity = name && email ? Object.freeze({ name, email, source: "global" }) : FALLBACK_IDENTITY;
  if (useCache) cachedGlobalIdentity = identity;
  return identity;
}

module.exports = {
  DEFAULT_TIMEOUT_MS,
  BLOCKED_ENV_NAMES,
  FALLBACK_IDENTITY,
  buildSecureGitEnv,
  getTrustedHooksPath,
  safetyArguments,
  runSecureGit,
  readUserGlobalIdentity,
  isSafeIdentityValue,
};
