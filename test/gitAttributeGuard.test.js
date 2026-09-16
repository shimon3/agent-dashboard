const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const crypto = require("node:crypto");
const { spawnSync } = require("node:child_process");
const { inspectGitExecutionAttributes } = require("../orchestrator/gitAttributeGuard");
const worktrees = require("../orchestrator/worktreeService");
const { runSecureGit } = require("../orchestrator/secureGit");
const { createTeamService } = require("../orchestrator/teamService");
const decisions = require("../orchestrator/decisions");
const fileLocks = require("../orchestrator/fileLocks");

function git(dir, ...args) {
  const result = spawnSync("git", args, { cwd: dir, encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout.trim();
}

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "attribute-guard-"));
  t.after(() => {
    if (path.resolve(root).startsWith(path.resolve(os.tmpdir()) + path.sep)) fs.rmSync(root, { recursive: true, force: true });
  });
  git(root, "init", "-q");
  git(root, "config", "user.email", "guard@example.invalid");
  git(root, "config", "user.name", "Guard Test");
  git(root, "config", "core.autocrlf", "false");
  fs.writeFileSync(path.join(root, "payload.txt"), "payload\n");
  git(root, "add", "payload.txt");
  git(root, "commit", "-qm", "base");
  const marker = path.join(root, ".git", "marker");
  const helper = path.join(root, ".git", "marker-helper.js");
  fs.writeFileSync(helper, 'require("fs").writeFileSync(process.argv[2], "executed"); process.stdin.pipe(process.stdout);\n');
  const command = `node "${helper.replace(/\\/g, "/")}" "${marker.replace(/\\/g, "/")}"`;
  return { root, marker, command };
}

function attributes(repo, content, { commit = true } = {}) {
  fs.writeFileSync(path.join(repo.root, ".gitattributes"), content);
  if (commit) {
    git(repo.root, "add", ".gitattributes");
    git(repo.root, "commit", "-qm", "attributes");
  }
}

async function traceGit(repo, action) {
  const tracePath = path.join(repo.root, ".git", `trace-${crypto.randomUUID()}.json`);
  const previous = process.env.GIT_TRACE2_EVENT;
  process.env.GIT_TRACE2_EVENT = tracePath;
  try {
    const result = await action();
    const starts = fs.readFileSync(tracePath, "utf8").split(/\r?\n/).filter(Boolean)
      .map((line) => JSON.parse(line)).filter((event) => event.event === "start");
    return { result, commands: starts.map((event) => event.argv) };
  } finally {
    if (previous === undefined) delete process.env.GIT_TRACE2_EVENT;
    else process.env.GIT_TRACE2_EVENT = previous;
  }
}

async function waitForTeam(predicate, timeoutMs = 30000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  return predicate();
}

function teamDeps(projectDir, worktreesRoot, stateFile, runOnce, worktreeService = worktrees) {
  return {
    getProjectDir: () => projectDir,
    runOnce,
    detectAuthError: () => null,
    checkClaudeAuth: async () => ({ connected: true }),
    checkCodexAuth: async () => ({ connected: true }),
    busy: { claude: false, codex: false },
    currentChild: { claude: null, codex: null },
    stopRequested: { claude: false, codex: false },
    broadcast: () => {},
    logDebug: () => {},
    dispatcherRetryIntervalMs: 10,
    projectDir, worktreesRoot, stateFile, worktreeService,
  };
}

for (const operation of ["clean", "smudge", "process"]) {
  test(`hostile ${operation} filter is refused before status and worktree population`, async (t) => {
    const repo = fixture(t);
    attributes(repo, "payload.txt filter=evil\n");
    git(repo.root, "config", `filter.evil.${operation}`, repo.command);
    const guard = await inspectGitExecutionAttributes({ projectDir: repo.root });
    assert.equal(guard.reason, "UNSUPPORTED_EXECUTABLE_ATTRIBUTE");
    const info = await worktrees.inspectRepository(repo.root);
    assert.equal(info.attributeGuard.code, "UNSUPPORTED_EXECUTABLE_ATTRIBUTE");
    const root = path.join(repo.root, "worktrees");
    const created = await worktrees.createWorktree({ projectDir: repo.root, projectId: "a".repeat(16),
      runId: crypto.randomUUID(), taskId: crypto.randomUUID(), worktreesRoot: root });
    assert.equal(created.code, "UNSUPPORTED_EXECUTABLE_ATTRIBUTE");
    assert.equal(fs.existsSync(root), false);
    assert.equal(git(repo.root, "worktree", "list", "--porcelain").includes("agent-dashboard/"), false);
    assert.equal(git(repo.root, "branch", "--list", "agent-dashboard/*"), "");
    assert.equal(fs.existsSync(repo.marker), false);
  });
}

test("required filter and a hostile lfs-named filter are refused", async (t) => {
  const repo = fixture(t);
  attributes(repo, "payload.txt filter=evil\n");
  git(repo.root, "config", "filter.evil.required", "true");
  assert.equal((await inspectGitExecutionAttributes({ projectDir: repo.root })).reason, "UNSUPPORTED_EXECUTABLE_ATTRIBUTE");
  fs.writeFileSync(path.join(repo.root, ".gitattributes"), "payload.txt filter=lfs\n");
  git(repo.root, "config", "filter.lfs.process", repo.command);
  assert.equal((await inspectGitExecutionAttributes({ projectDir: repo.root })).reason, "UNSUPPORTED_GIT_LFS_REQUIRED");
  assert.equal(fs.existsSync(repo.marker), false);
});

test("case-sensitive driver subsections keep distinct required values", async (t) => {
  const repo = fixture(t);
  attributes(repo, "payload.txt filter=FOO\n");
  git(repo.root, "config", "filter.FOO.required", "true");
  git(repo.root, "config", "filter.foo.required", "false");
  assert.equal(git(repo.root, "config", "--get", "filter.FOO.required"), "true");
  assert.equal(git(repo.root, "config", "--get", "filter.foo.required"), "false");
  assert.equal((await inspectGitExecutionAttributes({ projectDir: repo.root })).reason,
    "UNSUPPORTED_EXECUTABLE_ATTRIBUTE");
});

test("duplicate and empty executable config entries remain conservative", async (t) => {
  const repo = fixture(t);
  attributes(repo, "payload.txt filter=evil\n");
  git(repo.root, "config", "--add", "filter.evil.clean", repo.command);
  git(repo.root, "config", "--add", "filter.evil.clean", "");
  assert.equal((await inspectGitExecutionAttributes({ projectDir: repo.root })).reason,
    "UNSUPPORTED_EXECUTABLE_ATTRIBUTE");
  assert.equal(fs.existsSync(repo.marker), false);
});

test("safe representation attributes, no attributes, and inert named drivers remain supported", async (t) => {
  const repo = fixture(t);
  assert.deepEqual(await inspectGitExecutionAttributes({ projectDir: repo.root }), { ok: true, safe: true });
  attributes(repo, "payload.txt text eol=lf ident working-tree-encoding=UTF-8\n*.bin binary\n*.crlf text=auto eol=crlf\n");
  assert.deepEqual(await inspectGitExecutionAttributes({ projectDir: repo.root }), { ok: true, safe: true });
  fs.writeFileSync(path.join(repo.root, ".gitattributes"), "payload.txt filter=inert\n");
  assert.deepEqual(await inspectGitExecutionAttributes({ projectDir: repo.root }), { ok: true, safe: true });
});

test("--source reads the commit tree instead of changed worktree attributes", async (t) => {
  const repo = fixture(t);
  attributes(repo, "payload.txt filter=evil\n");
  const commitSha = git(repo.root, "rev-parse", "HEAD");
  git(repo.root, "config", "filter.evil.smudge", repo.command);
  fs.writeFileSync(path.join(repo.root, ".gitattributes"), "payload.txt text eol=lf\n");
  assert.deepEqual(await inspectGitExecutionAttributes({ projectDir: repo.root }), { ok: true, safe: true });
  assert.equal((await inspectGitExecutionAttributes({ projectDir: repo.root, commitSha })).reason,
    "UNSUPPORTED_EXECUTABLE_ATTRIBUTE");
  assert.equal(fs.existsSync(repo.marker), false);
});

test("NUL input protects leading dash, spaces, Unicode, and synthetic newline paths", async (t) => {
  const repo = fixture(t);
  for (const name of ["-leading.txt", "space name.txt", "café-文件.txt"]) {
    fs.writeFileSync(path.join(repo.root, name), "data\n");
    git(repo.root, "add", "--", name);
  }
  attributes(repo, "*.txt filter=evil\n");
  const commitSha = git(repo.root, "rev-parse", "HEAD");
  git(repo.root, "config", "filter.evil.process", repo.command);
  const current = await inspectGitExecutionAttributes({ projectDir: repo.root });
  assert.equal(current.reason, "UNSUPPORTED_EXECUTABLE_ATTRIBUTE");
  for (const name of ["-leading.txt", "space name.txt", "café-文件.txt"]) {
    assert.ok(current.details.some((detail) => detail.path === name));
  }
  const synthetic = await inspectGitExecutionAttributes({ projectDir: repo.root, commitSha,
    paths: ["-leading.txt", "space name.txt", "café-文件.txt", "line\nbreak.txt"] });
  assert.equal(synthetic.reason, "UNSUPPORTED_EXECUTABLE_ATTRIBUTE");
  assert.ok(synthetic.details.some((detail) => detail.path === "line\nbreak.txt"));
  assert.equal(fs.existsSync(repo.marker), false);
});

test("a leading-space filename keeps its exact bytes through NUL plumbing", async (t) => {
  const repo = fixture(t);
  const name = " leading.txt";
  fs.writeFileSync(path.join(repo.root, name), "data\n");
  git(repo.root, "add", "--", name);
  attributes(repo, '" leading.txt" filter=evil\n');
  const commitSha = git(repo.root, "rev-parse", "HEAD");
  git(repo.root, "config", "filter.evil.clean", repo.command);
  for (const options of [{ projectDir: repo.root }, { projectDir: repo.root, commitSha }]) {
    const result = await inspectGitExecutionAttributes(options);
    assert.equal(result.reason, "UNSUPPORTED_EXECUTABLE_ATTRIBUTE");
    assert.ok(result.details.some((detail) => detail.path === name));
  }
  assert.equal(fs.existsSync(repo.marker), false);
});

test("historical source honors nested attributes and local info/attributes precedence", async (t) => {
  const repo = fixture(t);
  fs.mkdirSync(path.join(repo.root, "nested"));
  fs.writeFileSync(path.join(repo.root, "nested", "child.txt"), "child\n");
  fs.writeFileSync(path.join(repo.root, ".gitattributes"), "*.txt text eol=lf\n");
  fs.writeFileSync(path.join(repo.root, "nested", ".gitattributes"), "child.txt filter=evil\n");
  git(repo.root, "add", ".gitattributes", "nested/.gitattributes", "nested/child.txt");
  git(repo.root, "commit", "-qm", "nested attributes");
  const commitSha = git(repo.root, "rev-parse", "HEAD");
  git(repo.root, "config", "filter.evil.smudge", repo.command);
  assert.equal((await inspectGitExecutionAttributes({ projectDir: repo.root, commitSha })).reason,
    "UNSUPPORTED_EXECUTABLE_ATTRIBUTE");
  fs.writeFileSync(path.join(repo.root, ".git", "info", "attributes"), "nested/child.txt -filter\n");
  assert.deepEqual(await inspectGitExecutionAttributes({ projectDir: repo.root, commitSha }), { ok: true, safe: true });
  fs.writeFileSync(path.join(repo.root, ".git", "info", "attributes"), "payload.txt filter=evil\n");
  assert.equal((await inspectGitExecutionAttributes({ projectDir: repo.root, commitSha })).reason,
    "UNSUPPORTED_EXECUTABLE_ATTRIBUTE");
  assert.equal(fs.existsSync(repo.marker), false);
});

test("diff textconv/command and merge drivers are refused when referenced", async (t) => {
  const repo = fixture(t);
  attributes(repo, "payload.txt diff=evil merge=evil\n");
  git(repo.root, "config", "diff.evil.textconv", repo.command);
  git(repo.root, "config", "merge.evil.driver", repo.command);
  const result = await inspectGitExecutionAttributes({ projectDir: repo.root });
  assert.equal(result.reason, "UNSUPPORTED_EXECUTABLE_ATTRIBUTE");
  assert.equal(result.details.length, 2);
  assert.equal(fs.existsSync(repo.marker), false);
});

test("repository config includes contribute effective executable driver definitions", async (t) => {
  const repo = fixture(t);
  attributes(repo, "payload.txt filter=evil\n");
  fs.writeFileSync(path.join(repo.root, ".git", "extra.conf"), `[filter "evil"]\n\tclean = ${repo.command}\n`);
  git(repo.root, "config", "include.path", "extra.conf");
  assert.equal((await inspectGitExecutionAttributes({ projectDir: repo.root })).reason,
    "UNSUPPORTED_EXECUTABLE_ATTRIBUTE");
  assert.equal(fs.existsSync(repo.marker), false);
});

test("external local includes and conditional includes are inspected as untrusted data", async (t) => {
  for (const condition of ["include", "gitdir", "gitdir/i", "onbranch", "hasconfig"]) {
    const repo = fixture(t);
    attributes(repo, "payload.txt filter=evil\n");
    const outside = path.join(os.tmpdir(), `attribute-include-${crypto.randomUUID()}.conf`);
    t.after(() => { if (fs.existsSync(outside)) fs.unlinkSync(outside); });
    fs.writeFileSync(outside, `[filter "evil"]\n\tclean = ${repo.command}\n`);
    const gitDir = path.join(repo.root, ".git").replace(/\\/g, "/");
    const key = condition === "include" ? "include.path"
      : condition === "gitdir" ? `includeIf.gitdir:${gitDir}.path`
      : condition === "gitdir/i" ? `includeIf.gitdir/i:${gitDir.toLowerCase()}.path`
      : condition === "onbranch" ? "includeIf.onbranch:master.path"
      : "includeIf.hasconfig:remote.*.url:https://example.invalid/*.path";
    if (condition === "hasconfig") git(repo.root, "config", "remote.origin.url", "https://example.invalid/repo.git");
    git(repo.root, "config", key, outside.replace(/\\/g, "/"));
    const origins = await runSecureGit(["config", "--show-origin", "--show-scope", "--list"], { cwd: repo.root });
    assert.equal(origins.code, 0);
    assert.ok(origins.stdout.includes(path.basename(outside)), `${condition}: external include was not read`);
    const result = await inspectGitExecutionAttributes({ projectDir: repo.root });
    assert.equal(result.reason, condition === "include" ? "UNSUPPORTED_EXECUTABLE_ATTRIBUTE" : "ATTRIBUTE_CHECK_FAILED", condition);
    assert.equal(fs.existsSync(repo.marker), false);
  }
});

test("worktree creation refuses conditional config that can activate on the new branch", async (t) => {
  const repo = fixture(t);
  attributes(repo, "payload.txt filter=evil\n");
  fs.writeFileSync(path.join(repo.root, ".git", "branch-filter.conf"), `[filter "evil"]\n\tsmudge = ${repo.command}\n`);
  git(repo.root, "config", "includeIf.onbranch:agent-dashboard/**.path", "branch-filter.conf");
  const worktreesRoot = path.join(repo.root, "worktrees");
  const created = await worktrees.createWorktree({ projectDir: repo.root, projectId: "d".repeat(16),
    runId: crypto.randomUUID(), taskId: crypto.randomUUID(), worktreesRoot });
  assert.equal(created.code, "ATTRIBUTE_CHECK_FAILED", JSON.stringify({ created, marker: fs.existsSync(repo.marker) }));
  assert.equal(fs.existsSync(worktreesRoot), false);
  assert.equal(git(repo.root, "branch", "--list", "agent-dashboard/*"), "");
  assert.equal(fs.existsSync(repo.marker), false);
});

test("inspection failure and unsupported source fail closed without fallback", async (t) => {
  const repo = fixture(t);
  assert.equal((await inspectGitExecutionAttributes({ projectDir: repo.root, commitSha: "bad" })).reason,
    "ATTRIBUTE_CHECK_FAILED");
  assert.equal((await inspectGitExecutionAttributes({ projectDir: repo.root, runGit: async () => ({ code: 1 }) })).reason,
    "ATTRIBUTE_CHECK_FAILED");
  assert.equal(fs.existsSync(repo.marker), false);
});

test("guard stays bound to project A when project B is safe", async (t) => {
  const a = fixture(t);
  const b = fixture(t);
  attributes(a, "payload.txt filter=evil\n");
  git(a.root, "config", "filter.evil.clean", a.command);
  assert.equal((await worktrees.checkSupport(a.root)).reason, "UNSUPPORTED_EXECUTABLE_ATTRIBUTE");
  assert.equal((await worktrees.checkSupport(b.root)).supported, true);
  assert.equal(fs.existsSync(a.marker), false);
  assert.equal(fs.existsSync(b.marker), false);
});

test("cherry-pick checks incoming tree before mutation", async (t) => {
  const repo = fixture(t);
  git(repo.root, "checkout", "-qb", "feature");
  attributes(repo, "payload.txt filter=evil\n");
  const incoming = git(repo.root, "rev-parse", "HEAD");
  git(repo.root, "checkout", "-q", "master");
  git(repo.root, "config", "filter.evil.smudge", repo.command);
  const before = git(repo.root, "rev-parse", "HEAD");
  const result = await worktrees.cherryPickIntoMain({ projectDir: repo.root, commitSha: incoming });
  assert.equal(result.code, "UNSUPPORTED_EXECUTABLE_ATTRIBUTE");
  assert.equal(git(repo.root, "rev-parse", "HEAD"), before);
  assert.equal(fs.existsSync(path.join(repo.root, ".git", "CHERRY_PICK_HEAD")), false);
  assert.equal(fs.existsSync(repo.marker), false);
});

test("cherry-pick checks incoming attributes against paths present only on main", async (t) => {
  const repo = fixture(t);
  git(repo.root, "checkout", "-qb", "feature");
  attributes(repo, "main-only.txt filter=evil\n");
  const incoming = git(repo.root, "rev-parse", "HEAD");
  git(repo.root, "checkout", "-q", "master");
  fs.writeFileSync(path.join(repo.root, "main-only.txt"), "main\n");
  git(repo.root, "add", "main-only.txt");
  git(repo.root, "commit", "-qm", "main only");
  git(repo.root, "config", "filter.evil.smudge", repo.command);
  const before = git(repo.root, "rev-parse", "HEAD");
  const result = await worktrees.cherryPickIntoMain({ projectDir: repo.root, commitSha: incoming });
  assert.equal(result.code, "UNSUPPORTED_EXECUTABLE_ATTRIBUTE");
  assert.equal(git(repo.root, "rev-parse", "HEAD"), before);
  assert.equal(fs.existsSync(path.join(repo.root, ".git", "CHERRY_PICK_HEAD")), false);
  assert.equal(fs.existsSync(repo.marker), false);
});

test("main becoming hostile after a safe task commit blocks cherry-pick before any mutation", async (t) => {
  const repo = fixture(t);
  git(repo.root, "checkout", "-qb", "feature");
  fs.writeFileSync(path.join(repo.root, "task.txt"), "task\n");
  git(repo.root, "add", "task.txt");
  git(repo.root, "commit", "-qm", "safe task");
  const incoming = git(repo.root, "rev-parse", "HEAD");
  git(repo.root, "checkout", "-q", "master");
  const beforeHead = git(repo.root, "rev-parse", "HEAD");
  const beforeIndex = git(repo.root, "ls-files", "--stage");
  const beforePayload = fs.readFileSync(path.join(repo.root, "payload.txt"), "utf8");
  fs.writeFileSync(path.join(repo.root, ".gitattributes"), "payload.txt filter=evil\n");
  git(repo.root, "config", "filter.evil.clean", repo.command);
  const { result, commands } = await traceGit(repo, () => worktrees.cherryPickIntoMain({ projectDir: repo.root,
    commitSha: incoming }));
  assert.equal(result.code, "UNSUPPORTED_EXECUTABLE_ATTRIBUTE");
  assert.equal(commands.some((argv) => argv.includes("cherry-pick")), false);
  assert.equal(git(repo.root, "rev-parse", "HEAD"), beforeHead);
  assert.equal(git(repo.root, "ls-files", "--stage"), beforeIndex);
  assert.equal(fs.readFileSync(path.join(repo.root, "payload.txt"), "utf8"), beforePayload);
  assert.equal(fs.existsSync(path.join(repo.root, ".git", "CHERRY_PICK_HEAD")), false);
  assert.equal(fs.existsSync(repo.marker), false);
});

for (const operation of ["clean", "process"]) test(`status and add remain blocked by hostile ${operation} after worktree creation`, async (t) => {
  const repo = fixture(t);
  const created = await worktrees.createWorktree({ projectDir: repo.root, projectId: "b".repeat(16),
    runId: crypto.randomUUID(), taskId: crypto.randomUUID(), worktreesRoot: path.join(repo.root, "worktrees") });
  assert.equal(created.ok, true, created.code);
  fs.writeFileSync(path.join(created.worktreePath, ".gitattributes"), "payload.txt filter=evil\n");
  fs.writeFileSync(path.join(created.worktreePath, "payload.txt"), "changed\n");
  git(repo.root, "config", `filter.evil.${operation}`, repo.command);
  const beforeIndex = git(created.worktreePath, "ls-files", "--stage", "payload.txt");
  const beforeHead = git(created.worktreePath, "rev-parse", "HEAD");
  const statusTrace = await traceGit(repo, () => worktrees.inspectTaskWorktreeGitState({ projectDir: repo.root,
    worktreePath: created.worktreePath, branchName: created.branchName, baseCommit: created.baseCommit,
    worktreesRoot: path.join(repo.root, "worktrees") }));
  assert.equal(statusTrace.result.code, "UNSUPPORTED_EXECUTABLE_ATTRIBUTE");
  assert.equal(statusTrace.commands.some((argv) => argv.includes("status")), false);
  const addTrace = await traceGit(repo, () => worktrees.commitWorktreeChanges({ projectDir: repo.root,
    worktreePath: created.worktreePath, branchName: created.branchName, baseCommit: created.baseCommit,
    taskId: crypto.randomUUID(), worktreesRoot: path.join(repo.root, "worktrees") }));
  assert.equal(addTrace.result.code, "UNSUPPORTED_EXECUTABLE_ATTRIBUTE");
  assert.equal(addTrace.commands.some((argv) => argv.includes("status") || argv.includes("add")), false);
  assert.equal(git(created.worktreePath, "ls-files", "--stage", "payload.txt"), beforeIndex);
  assert.equal(git(created.worktreePath, "rev-parse", "HEAD"), beforeHead);
  assert.equal(fs.existsSync(repo.marker), false);
});

test("info/attributes precedence is included and worktree removal refuses hostile state", async (t) => {
  const repo = fixture(t);
  const created = await worktrees.createWorktree({ projectDir: repo.root, projectId: "c".repeat(16),
    runId: crypto.randomUUID(), taskId: crypto.randomUUID(), worktreesRoot: path.join(repo.root, "worktrees") });
  assert.equal(created.ok, true, created.code);
  fs.writeFileSync(path.join(repo.root, ".git", "info", "attributes"), "payload.txt filter=evil\n");
  git(repo.root, "config", "filter.evil.smudge", repo.command);
  assert.equal((await inspectGitExecutionAttributes({ projectDir: created.worktreePath })).reason,
    "UNSUPPORTED_EXECUTABLE_ATTRIBUTE");
  const removed = await worktrees.removeWorktree({ projectDir: repo.root, worktreePath: created.worktreePath,
    worktreesRoot: path.join(repo.root, "worktrees") });
  assert.equal(removed.code, "UNSUPPORTED_EXECUTABLE_ATTRIBUTE");
  assert.equal(fs.existsSync(created.worktreePath), true);
  assert.equal(fs.readFileSync(path.join(created.worktreePath, "payload.txt"), "utf8"), "payload\n");
  assert.ok(git(repo.root, "worktree", "list", "--porcelain").replace(/\\/g, "/")
    .includes(created.worktreePath.replace(/\\/g, "/")));
  assert.equal(fs.existsSync(repo.marker), false);
});

test("worktree removal accounts for main-only per-worktree filter config", async (t) => {
  const repo = fixture(t);
  attributes(repo, "payload.txt filter=evil\n");
  git(repo.root, "config", "extensions.worktreeConfig", "true");
  const root = path.join(repo.root, "worktrees");
  const target = path.join(root, "probe");
  fs.mkdirSync(root);
  git(repo.root, "worktree", "add", "-qb", "probe-branch", target);
  git(repo.root, "config", "--worktree", "filter.evil.clean", repo.command);
  fs.writeFileSync(path.join(target, "payload.txt"), "changed\n");
  const removed = await worktrees.removeWorktree({ projectDir: repo.root, worktreePath: target, worktreesRoot: root });
  assert.equal(removed.code, "GIT_WORKTREE_REMOVE_FAILED");
  assert.equal(fs.existsSync(repo.marker), false, JSON.stringify(removed));
  assert.equal(fs.existsSync(target), true);
});

test("cherry-pick abort refuses a newly hostile conflict state without running a filter", async (t) => {
  const repo = fixture(t);
  git(repo.root, "checkout", "-qb", "feature");
  fs.writeFileSync(path.join(repo.root, "payload.txt"), "feature\n");
  git(repo.root, "commit", "-qam", "feature");
  const incoming = git(repo.root, "rev-parse", "HEAD");
  git(repo.root, "checkout", "-q", "master");
  fs.writeFileSync(path.join(repo.root, "payload.txt"), "main\n");
  git(repo.root, "commit", "-qam", "main");
  const conflict = spawnSync("git", ["cherry-pick", incoming], { cwd: repo.root, encoding: "utf8" });
  assert.notEqual(conflict.status, 0);
  assert.equal(fs.existsSync(path.join(repo.root, ".git", "CHERRY_PICK_HEAD")), true);
  fs.writeFileSync(path.join(repo.root, ".gitattributes"), "payload.txt filter=evil\n");
  git(repo.root, "config", "filter.evil.clean", repo.command);
  const aborted = await worktrees.abortCherryPick({ projectDir: repo.root });
  assert.equal(aborted.code, "UNSUPPORTED_EXECUTABLE_ATTRIBUTE");
  assert.equal(fs.existsSync(path.join(repo.root, ".git", "CHERRY_PICK_HEAD")), true);
  assert.equal(fs.existsSync(repo.marker), false);
});

test("abort checks the pre-pick HEAD attributes even when conflict attributes look safe", async (t) => {
  const repo = fixture(t);
  attributes(repo, "payload.txt filter=evil\n");
  git(repo.root, "checkout", "-qb", "feature");
  fs.writeFileSync(path.join(repo.root, ".gitattributes"), "payload.txt text\n");
  fs.writeFileSync(path.join(repo.root, "payload.txt"), "feature\n");
  git(repo.root, "add", ".gitattributes", "payload.txt");
  git(repo.root, "commit", "-qm", "feature");
  const incoming = git(repo.root, "rev-parse", "HEAD");
  git(repo.root, "checkout", "-q", "master");
  fs.writeFileSync(path.join(repo.root, "payload.txt"), "main\n");
  git(repo.root, "commit", "-qam", "main");
  const prePickHead = git(repo.root, "rev-parse", "HEAD");
  const conflict = spawnSync("git", ["cherry-pick", incoming], { cwd: repo.root, encoding: "utf8" });
  assert.notEqual(conflict.status, 0);
  assert.equal(fs.readFileSync(path.join(repo.root, ".gitattributes"), "utf8"), "payload.txt text\n");
  git(repo.root, "config", "filter.evil.smudge", repo.command);
  assert.deepEqual(await inspectGitExecutionAttributes({ projectDir: repo.root }), { ok: true, safe: true });
  const aborted = await worktrees.abortCherryPick({ projectDir: repo.root });
  assert.equal(aborted.code, "UNSUPPORTED_EXECUTABLE_ATTRIBUTE");
  assert.equal(git(repo.root, "rev-parse", "HEAD"), prePickHead);
  assert.equal(fs.existsSync(path.join(repo.root, ".git", "CHERRY_PICK_HEAD")), true);
  assert.equal(fs.existsSync(repo.marker), false);
});

test("Team keeps a refused real abort in human review across restart", async (t) => {
  decisions.clearAll();
  fileLocks.clearAll();
  const repo = fixture(t);
  const worktreesRoot = fs.mkdtempSync(path.join(os.tmpdir(), "attribute-team-worktrees-"));
  t.after(() => {
    if (path.resolve(worktreesRoot).startsWith(path.resolve(os.tmpdir()) + path.sep)) {
      fs.rmSync(worktreesRoot, { recursive: true, force: true });
    }
    decisions.clearAll();
    fileLocks.clearAll();
  });
  const stateFile = path.join(repo.root, ".git", "team-state.json");
  const proposal = JSON.stringify({ complexity: "complex",
    agents: [{ id: "a1", role: "backend", provider: "codex" }, { id: "a2", role: "frontend", provider: "claude" }],
    tasks: [
      { id: "t1", title: "First", assignedAgentId: "a1", dependencies: [], files: ["payload.txt"], taskType: "modify" },
      { id: "t2", title: "Second", assignedAgentId: "a1", dependencies: [], files: ["payload.txt"], taskType: "modify" },
      { id: "t3", title: "Downstream", assignedAgentId: "a2", dependencies: ["t2"], files: ["downstream.txt"], taskType: "create" },
    ] });
  const handlers = [
    async () => ({ code: 0, output: proposal }),
    async (_p, _prompt, _tools, _session, options) => {
      fs.writeFileSync(path.join(options.cwd, "payload.txt"), "first\n");
      return { code: 0, output: "ok" };
    },
    async (_p, _prompt, _tools, _session, options) => {
      fs.writeFileSync(path.join(options.cwd, "payload.txt"), "second\n");
      return { code: 0, output: "ok" };
    },
  ];
  let runCalls = 0;
  const runOnce = async (...args) => {
    const handler = handlers[runCalls++];
    if (!handler) throw new Error("Unexpected provider call");
    return handler(...args);
  };
  let commitCalls = 0;
  let cherryPickCalls = 0;
  const instrumented = {
    ...worktrees,
    commitWorktreeChanges: async (args) => { commitCalls++; return worktrees.commitWorktreeChanges(args); },
    cherryPickIntoMain: async (args) => { cherryPickCalls++; return worktrees.cherryPickIntoMain(args); },
    abortCherryPick: async (args) => {
      fs.writeFileSync(path.join(repo.root, ".gitattributes"), "payload.txt filter=evil\n");
      git(repo.root, "config", "filter.evil.clean", repo.command);
      return worktrees.abortCherryPick(args);
    },
  };
  const deps = teamDeps(repo.root, worktreesRoot, stateFile, runOnce, instrumented);
  const service = createTeamService(deps);
  const analyzed = await service.analyze({ goal: "conflict review" });
  service.start({ proposalId: analyzed.proposalId });
  assert.equal(await waitForTeam(() => service.getState().run.status === "needs_human_review"), true);
  const state = service.getState();
  const byTitle = (source, title) => source.tasks.find((task) => task.title === title);
  assert.equal(byTitle(state, "First").integrationStatus, "integrated");
  assert.equal(byTitle(state, "Second").integrationError.code, "UNSUPPORTED_EXECUTABLE_ATTRIBUTE");
  assert.equal(byTitle(state, "Second").integrationError.critical, true);
  assert.ok(["blocked", "pending"].includes(byTitle(state, "Downstream").status));
  assert.equal(runCalls, 3);
  assert.equal(cherryPickCalls, 2);
  assert.equal(fs.existsSync(path.join(repo.root, ".git", "CHERRY_PICK_HEAD")), true);
  assert.equal(fs.existsSync(repo.marker), false);
  const before = { commitCalls, cherryPickCalls };
  await new Promise((resolve) => setTimeout(resolve, 200));
  assert.deepEqual({ commitCalls, cherryPickCalls }, before);
  assert.notEqual(byTitle(service.getState(), "Downstream").status, "completed");
  const restarted = createTeamService({ ...deps, runOnce: async () => { throw new Error("Unexpected provider call"); } });
  restarted.init();
  assert.equal(restarted.getState().run.status, "needs_human_review");
  assert.equal(byTitle(restarted.getState(), "Second").integrationError.code, "UNSUPPORTED_EXECUTABLE_ATTRIBUTE");
  assert.equal(fs.existsSync(path.join(repo.root, ".git", "CHERRY_PICK_HEAD")), true);
  assert.equal(fs.existsSync(repo.marker), false);
});

test("Team preserves all three attribute refusal codes without provider fallback", async (t) => {
  decisions.clearAll();
  fileLocks.clearAll();
  for (const reason of ["UNSUPPORTED_EXECUTABLE_ATTRIBUTE", "UNSUPPORTED_GIT_LFS_REQUIRED", "ATTRIBUTE_CHECK_FAILED"]) {
    const repo = fixture(t);
    const worktreesRoot = fs.mkdtempSync(path.join(os.tmpdir(), "attribute-team-worktrees-"));
    t.after(() => {
      if (path.resolve(worktreesRoot).startsWith(path.resolve(os.tmpdir()) + path.sep)) {
        fs.rmSync(worktreesRoot, { recursive: true, force: true });
      }
    });
    attributes(repo, reason === "UNSUPPORTED_GIT_LFS_REQUIRED" ? "payload.txt filter=lfs\n" : "payload.txt filter=evil\n");
    if (reason === "UNSUPPORTED_EXECUTABLE_ATTRIBUTE") git(repo.root, "config", "filter.evil.clean", repo.command);
    if (reason === "ATTRIBUTE_CHECK_FAILED") {
      fs.writeFileSync(path.join(repo.root, ".git", "future.conf"), `[filter "evil"]\n\tsmudge = ${repo.command}\n`);
      git(repo.root, "config", "includeIf.onbranch:agent-dashboard/**.path", "future.conf");
    }
    const proposal = JSON.stringify({ complexity: "simple",
      agents: [{ id: "a1", role: "backend", provider: "codex" }],
      tasks: [{ id: "t1", title: "Guarded", assignedAgentId: "a1", dependencies: [],
        files: ["out.txt"], taskType: "create" }] });
    let calls = 0;
    const runOnce = async () => {
      if (++calls > 1) throw new Error("Unexpected provider call");
      return { code: 0, output: proposal };
    };
    const service = createTeamService(teamDeps(repo.root, worktreesRoot,
      path.join(repo.root, ".git", "team-state.json"), runOnce));
    const analyzed = await service.analyze({ goal: "guard reason" });
    service.start({ proposalId: analyzed.proposalId });
    assert.equal(await waitForTeam(() => service.getState().tasks[0].status === "blocked"), true);
    const task = service.getState().tasks[0];
    assert.equal(task.result.blockedReason, `worktree_unsupported:${reason}`);
    assert.equal(calls, 1);
    assert.equal(task.worktreePath, null);
    assert.equal(fs.existsSync(repo.marker), false);
  }
  decisions.clearAll();
  fileLocks.clearAll();
});
