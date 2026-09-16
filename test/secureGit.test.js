const test = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const { buildSecureGitEnv, runSecureGit } = require("../orchestrator/secureGit");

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
  assert.deepEqual(captured.args, ["status", "--porcelain=v1"]);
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
