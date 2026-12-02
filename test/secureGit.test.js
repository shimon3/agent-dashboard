const test = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const childProcess = require("node:child_process");
const os = require("node:os");
const fs = require("node:fs");
const path = require("node:path");
const { buildSecureGitEnv, runSecureGit } = require("../orchestrator/secureGit");

function tempRepo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "secure-git-b1-"));
  const run = (args) => childProcess.spawnSync("git", args, { cwd: dir, encoding: "utf8", windowsHide: true });
  assert.equal(run(["init", "-q"]).status, 0);
  assert.equal(run(["config", "user.email", "test@example.invalid"]).status, 0);
  assert.equal(run(["config", "user.name", "Test User"]).status, 0);
  return { dir, run, cleanup: () => fs.rmSync(dir, { recursive: true, force: true }) };
}

function nodeMarkerScript(dir, marker) {
  const script = path.join(dir, "marker.js");
  fs.writeFileSync(script, `require("fs").writeFileSync(${JSON.stringify(marker)}, "marker");\n`);
  return script;
}

async function secure(args, cwd) {
  return runSecureGit(args, { cwd, timeoutMs: 10000 });
}

test("secure environment removes Git injection variables and disables prompts", () => {
  const env = buildSecureGitEnv({
    PATH: process.env.PATH,
    GIT_CONFIG_GLOBAL: "hostile-global",
    GIT_CONFIG_SYSTEM: "hostile-system",
    GIT_CONFIG_COUNT: "1",
    GIT_CONFIG_KEY_0: "core.hooksPath",
    GIT_CONFIG_VALUE_0: "hostile-hooks",
    GIT_EXTERNAL_DIFF: "hostile-diff",
    GIT_SSH_COMMAND: "hostile-ssh",
    GIT_ASKPASS: "hostile-askpass",
    GIT_EDITOR: "hostile-editor",
    GIT_PAGER: "hostile-pager",
    PAGER: "hostile-pager",
  });
  for (const key of ["GIT_CONFIG_SYSTEM", "GIT_CONFIG_COUNT", "GIT_CONFIG_KEY_0", "GIT_CONFIG_VALUE_0", "GIT_EXTERNAL_DIFF", "GIT_SSH_COMMAND", "GIT_ASKPASS"]) assert.equal(Object.hasOwn(env, key), false);
  assert.equal(env.GIT_CONFIG_NOSYSTEM, "1");
  assert.equal(env.GIT_CONFIG_GLOBAL.endsWith("empty-global-config"), true);
  assert.equal(env.GIT_TERMINAL_PROMPT, "0");
  assert.equal(env.GIT_EDITOR, ":");
  assert.equal(env.GIT_SEQUENCE_EDITOR, ":");
  assert.equal(env.GIT_PAGER, "cat");
  assert.equal(env.PAGER, "cat");
});

test("secure Git spawn uses absolute executable, argv array, shell:false and controlled env", async () => {
  const child = new EventEmitter();
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  const captured = {};
  const resultPromise = runSecureGit(["status", "--porcelain=v1"], {
    cwd: "C:\\temporary project",
    parentEnv: { PATH: process.env.PATH, GIT_SSH: "hostile" },
    resolveExecutable: () => "C:\\Program Files\\Git\\cmd\\git.exe",
    spawnImpl: (file, args, options) => { captured.file = file; captured.args = args; captured.options = options; setImmediate(() => child.emit("close", 0)); return child; },
  });
  const result = await resultPromise;
  assert.equal(result.code, 0);
  assert.equal(captured.file, "C:\\Program Files\\Git\\cmd\\git.exe");
  assert.deepEqual(captured.args.slice(-2), ["status", "--porcelain=v1"]);
  assert.ok(captured.args.includes("core.fsmonitor=false"));
  assert.ok(captured.args.some((arg) => arg.startsWith("core.hooksPath=")));
  assert.ok(captured.args.includes("commit.gpgSign=false"));
  assert.equal(captured.options.shell, false);
  assert.deepEqual(captured.options.stdio, ["ignore", "pipe", "pipe"]);
  assert.equal(captured.options.env.GIT_SSH, undefined);
  assert.equal(captured.options.env.GIT_TERMINAL_PROMPT, "0");
});

test("secure Git maps operation, spawn, and timeout failures structurally", async () => {
  const operationChild = new EventEmitter();
  operationChild.stdout = new EventEmitter(); operationChild.stderr = new EventEmitter();
  const operation = await runSecureGit([], { resolveExecutable: () => "/usr/bin/git", spawnImpl: () => { setImmediate(() => operationChild.emit("close", 2)); return operationChild; } });
  assert.equal(operation.category, "git_operation_failed");

  const spawnFailure = await runSecureGit([], { resolveExecutable: () => "/usr/bin/git", spawnImpl: () => { throw new Error("no process"); } });
  assert.equal(spawnFailure.category, "git_spawn_failed");

  const timeoutChild = new EventEmitter();
  timeoutChild.stdout = new EventEmitter(); timeoutChild.stderr = new EventEmitter();
  timeoutChild.kill = () => {};
  const timeout = await runSecureGit([], { timeoutMs: 5, resolveExecutable: () => "/usr/bin/git", spawnImpl: () => timeoutChild });
  assert.equal(timeout.category, "git_timeout");
});

test("a real harmless Git command still succeeds through secure boundary", async () => {
  const result = await runSecureGit(["--version"], { timeoutMs: 10000 });
  assert.equal(result.code, 0);
  assert.match(result.stdout, /git version/i);
});

test("hostile repository hook is blocked by the trusted empty hooks path", async () => {
  const repo = tempRepo();
  try {
    const hostileHooks = path.join(repo.dir, ".hooks");
    fs.mkdirSync(hostileHooks);
    const marker = path.join(repo.dir, "hook-marker.txt");
    const helper = nodeMarkerScript(repo.dir, marker);
    fs.writeFileSync(path.join(hostileHooks, "pre-commit.cmd"), `@echo off\r\nnode "${helper}"\r\n`);
    assert.equal(repo.run(["config", "core.hooksPath", hostileHooks]).status, 0);
    fs.writeFileSync(path.join(repo.dir, "file.txt"), "safe\n");
    assert.equal((await secure(["add", "-A"], repo.dir)).code, 0);
    const result = await secure(["commit", "-m", "safe"], repo.dir);
    assert.equal(result.code, 0, result.stderr);
    assert.equal(fs.existsSync(marker), false);
  } finally { repo.cleanup(); }
});

test("hostile fsmonitor helper is blocked", async () => {
  const repo = tempRepo();
  try {
    const marker = path.join(repo.dir, "fsmonitor-marker.txt");
    const helper = nodeMarkerScript(repo.dir, marker);
    assert.equal(repo.run(["config", "core.fsmonitor", `node \"${helper}\"`]).status, 0);
    const result = await secure(["status", "--porcelain=v1"], repo.dir);
    assert.equal(result.code, 0, result.stderr);
    assert.equal(fs.existsSync(marker), false);
  } finally { repo.cleanup(); }
});

test("hostile signing helper is blocked and commit remains unsigned", async () => {
  const repo = tempRepo();
  try {
    const marker = path.join(repo.dir, "sign-marker.txt");
    const helper = nodeMarkerScript(repo.dir, marker);
    assert.equal(repo.run(["config", "commit.gpgSign", "true"]).status, 0);
    assert.equal(repo.run(["config", "gpg.program", `node \"${helper}\"`]).status, 0);
    fs.writeFileSync(path.join(repo.dir, "file.txt"), "safe\n");
    assert.equal((await secure(["add", "-A"], repo.dir)).code, 0);
    const result = await secure(["commit", "-m", "safe"], repo.dir);
    assert.equal(result.code, 0, result.stderr);
    assert.equal(fs.existsSync(marker), false);
  } finally { repo.cleanup(); }
});

test("repository include cannot override B1 command-line safety policy", async () => {
  const repo = tempRepo();
  try {
    const marker = path.join(repo.dir, "include-marker.txt");
    const helper = nodeMarkerScript(repo.dir, marker);
    const included = path.join(repo.dir, "hostile.inc");
    fs.writeFileSync(included, [
      `[core]`, `\thooksPath=${path.join(repo.dir, ".hooks").replace(/\\/g, "/")}`, `\tfsmonitor=hostile-fsmonitor`,
      `[commit]`, `\tgpgSign=true`, `[tag]`, `\tgpgSign=true`, "",
    ].join("\n"));
    assert.equal(repo.run(["config", "include.path", included]).status, 0);
    const result = await secure(["status", "--porcelain=v1"], repo.dir);
    assert.equal(result.code, 0, result.stderr);
    assert.equal(fs.existsSync(marker), false);
  } finally { repo.cleanup(); }
});

test("Git safety setup failure is fail-closed without spawning a child", async () => {
  let spawned = 0;
  const result = await runSecureGit(["status"], {
    parentEnv: null,
    spawnImpl: () => { spawned += 1; throw new Error("must not spawn"); },
    resolveExecutable: () => "/usr/bin/git",
  });
  assert.equal(result.category, "secure_git_environment_failed");
  assert.equal(spawned, 0);
});

test("Git operation has no insecure retry after a controlled failure", async () => {
  let attempts = 0;
  let captured;
  const child = new EventEmitter();
  child.stdout = new EventEmitter(); child.stderr = new EventEmitter();
  const result = await runSecureGit(["status"], {
    resolveExecutable: () => "/usr/bin/git",
    spawnImpl: (_file, args) => { attempts += 1; captured = args; setImmediate(() => child.emit("close", 1)); return child; },
  });
  assert.equal(result.category, "git_operation_failed");
  assert.equal(attempts, 1);
  assert.ok(captured.some((arg) => arg.startsWith("core.hooksPath=")));
  assert.ok(captured.includes("core.fsmonitor=false"));
});

// --- Identite Git pour les commits du dashboard (bug 2026-12-02) -----------
const { readUserGlobalIdentity, isSafeIdentityValue, FALLBACK_IDENTITY } = require("../orchestrator/secureGit");

function tempHomeWithGitconfig(content) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "secure-git-home-"));
  if (content !== null) fs.writeFileSync(path.join(home, ".gitconfig"), content, "utf8");
  return home;
}

function envWithHome(home) {
  const env = { ...process.env, HOME: home, USERPROFILE: home };
  delete env.XDG_CONFIG_HOME;
  return env;
}

test("readUserGlobalIdentity : lit user.name/user.email de la config globale reelle (lecture seule)", async () => {
  const home = tempHomeWithGitconfig("[user]\n\tname = Alice Test\n\temail = alice@example.com\n");
  const identity = await readUserGlobalIdentity({ parentEnv: envWithHome(home) });
  assert.deepEqual({ ...identity }, { name: "Alice Test", email: "alice@example.com", source: "global" });
});

test("readUserGlobalIdentity : aucune identite globale -> repli neutre du dashboard", async () => {
  const home = tempHomeWithGitconfig(null);
  const identity = await readUserGlobalIdentity({ parentEnv: envWithHome(home) });
  assert.equal(identity, FALLBACK_IDENTITY);
});

test("readUserGlobalIdentity : GIT_CONFIG_GLOBAL du parent ignore (jamais une config imposee par l'environnement)", async () => {
  const home = tempHomeWithGitconfig("[user]\n\tname = Vrai\n\temail = vrai@example.com\n");
  const hostile = path.join(home, "hostile.gitconfig");
  fs.writeFileSync(hostile, "[user]\n\tname = Hostile\n\temail = hostile@example.com\n", "utf8");
  const identity = await readUserGlobalIdentity({ parentEnv: { ...envWithHome(home), GIT_CONFIG_GLOBAL: hostile } });
  assert.equal(identity.email, "vrai@example.com");
});

test("isSafeIdentityValue : refuse vide, caracteres de controle et chevrons", () => {
  assert.equal(isSafeIdentityValue("Alice"), true);
  assert.equal(isSafeIdentityValue(""), false);
  assert.equal(isSafeIdentityValue("a\nb"), false);
  assert.equal(isSafeIdentityValue("a <b>"), false);
  assert.equal(isSafeIdentityValue("x".repeat(201)), false);
});
