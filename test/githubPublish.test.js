"use strict";

// Integration GitHub, brique 2 : publication d'un run "done" en Pull Request.
// Aucun acces reseau : Git est soit simule, soit REEL avec un remote dont
// l'URL de fetch est GitHub (pour la detection) mais dont le pushurl pointe
// vers un depot nu LOCAL. gh est toujours simule.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");

const { createGithubPublishService, neutralizeText, buildPrText } = require("../orchestrator/githubPublish");

const RUN = { id: "3f2a9c1e-1111-4222-8333-444455556666", status: "done", goal: "Ajouter hello.txt @alice" };
const TASKS = [{ title: "Creer `hello.txt` pour @bob", status: "completed", integrationStatus: "integrated" }];
const HEAD = "a".repeat(40);
const C1 = "b".repeat(40);

function fakeGit(overrides = {}) {
  const map = {
    "rev-parse --is-inside-work-tree": { code: 0, stdout: "true" },
    "rev-parse --abbrev-ref HEAD": { code: 0, stdout: "master" },
    "remote -v": { code: 0, stdout: "origin\thttps://github.com/acme/app.git (fetch)\norigin\thttps://github.com/acme/app.git (push)" },
    "rev-parse --abbrev-ref --symbolic-full-name @{upstream}": { code: 0, stdout: "origin/master" },
    "rev-list --left-right --count @{upstream}...HEAD": { code: 0, stdout: "0\t2" },
    "rev-parse HEAD": { code: 0, stdout: HEAD },
    "log --max-count=51 --format=%H%x1f%s @{upstream}..HEAD": { code: 0, stdout: `${HEAD}\x1fAgent Dashboard task 1\n${C1}\x1fAgent Dashboard task 2` },
    ...overrides,
  };
  const calls = [];
  const fn = async (args) => {
    calls.push(args);
    if (args.includes("push")) return overrides.__push || { code: 0, stdout: "ok" };
    const key = args.join(" ");
    return key in map ? map[key] : { code: 1, stdout: "", stderr: "" };
  };
  fn.calls = calls;
  return fn;
}

function fakeGh(result) {
  const calls = [];
  const fn = async (args) => {
    const i = args.indexOf("--body-file");
    calls.push({ args, body: i >= 0 && fs.existsSync(args[i + 1]) ? fs.readFileSync(args[i + 1], "utf8") : null, bodyPath: i >= 0 ? args[i + 1] : null });
    return result;
  };
  fn.calls = calls;
  return fn;
}

const GH_PATH = process.platform === "win32" ? "C:\\Program Files\\GitHub CLI\\gh.exe" : "/usr/bin/gh";

test("neutralizeText / buildPrText : mentions et backticks neutralises, longueur bornee", () => {
  assert.equal(neutralizeText("hi @bob `x`", 100), "hi @\u200bbob 'x'");
  assert.equal(neutralizeText("a\nb", 100), "a b");
  assert.ok(neutralizeText("x".repeat(500), 120).length <= 120);
  const { title, body } = buildPrText(RUN, TASKS, [{ sha: HEAD, subject: "s @eve" }]);
  assert.ok(!/@[a-z]/i.test(title + body), "aucune mention @ active");
  assert.match(body, /`Creer 'hello\.txt' pour @\u200bbob`/);
});

test("preview : apercu complet SANS aucun push ni appel gh", async () => {
  const git = fakeGit();
  const gh = fakeGh({ code: 0, stdout: "" });
  const svc = createGithubPublishService({ runGit: git, runGh: gh, resolveGh: () => GH_PATH });
  const p = await svc.preview({ projectDir: "C:/p", run: RUN, tasks: TASKS });
  assert.equal(p.ok, true);
  assert.equal(p.slug, "acme/app");
  assert.equal(p.base, "master");
  assert.equal(p.headBranch, "agent-dashboard/run-3f2a9c1e");
  assert.equal(p.head, HEAD);
  assert.equal(p.commits.length, 2);
  assert.ok(!git.calls.some((a) => a.includes("push")), "aucun push pendant l'apercu");
  assert.equal(gh.calls.length, 0, "aucun appel gh pendant l'apercu");
});

test("preview : refus explicites (run non termine, deja publie, rien a publier, pas d'upstream, upstream hors GitHub)", async () => {
  const svc = (git) => createGithubPublishService({ runGit: git, runGh: fakeGh({}), resolveGh: () => GH_PATH });
  assert.equal((await svc(fakeGit()).preview({ projectDir: "p", run: { ...RUN, status: "failed" }, tasks: [] })).code, "RUN_NOT_DONE");
  const already = await svc(fakeGit()).preview({ projectDir: "p", run: { ...RUN, githubPublication: { url: "https://github.com/acme/app/pull/3", branch: "b" } }, tasks: [] });
  assert.equal(already.alreadyPublished, true);
  assert.equal((await svc(fakeGit({ "log --max-count=51 --format=%H%x1f%s @{upstream}..HEAD": { code: 0, stdout: "" } })).preview({ projectDir: "p", run: RUN, tasks: [] })).code, "NOTHING_TO_PUBLISH");
  assert.equal((await svc(fakeGit({ "rev-parse --abbrev-ref --symbolic-full-name @{upstream}": { code: 1, stdout: "" } })).preview({ projectDir: "p", run: RUN, tasks: [] })).code, "NO_UPSTREAM");
  const gitlabUpstream = fakeGit({
    "remote -v": { code: 0, stdout: "origin\thttps://github.com/acme/app.git (fetch)\nlab\thttps://gitlab.com/x/y.git (fetch)" },
    "rev-parse --abbrev-ref --symbolic-full-name @{upstream}": { code: 0, stdout: "lab/master" },
  });
  assert.equal((await svc(gitlabUpstream).preview({ projectDir: "p", run: RUN, tasks: [] })).code, "UPSTREAM_NOT_GITHUB");
});

test("publish : HEAD a change depuis l'apercu -> HEAD_CHANGED, aucun push", async () => {
  const git = fakeGit();
  const svc = createGithubPublishService({ runGit: git, runGh: fakeGh({}), resolveGh: () => GH_PATH });
  const r = await svc.publish({ projectDir: "p", run: RUN, tasks: TASKS, expectedHead: C1 });
  assert.equal(r.code, "HEAD_CHANGED");
  assert.ok(!git.calls.some((a) => a.includes("push")));
});

test("publish : push du SHA EXACT vers une branche neuve, jamais --force, puis gh pr create via --body-file", async () => {
  const git = fakeGit();
  const gh = fakeGh({ code: 0, stdout: "https://github.com/acme/app/pull/12\n" });
  const svc = createGithubPublishService({ runGit: git, runGh: gh, resolveGh: () => GH_PATH });
  const r = await svc.publish({ projectDir: "p", run: RUN, tasks: TASKS, expectedHead: HEAD });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.url, "https://github.com/acme/app/pull/12");

  const push = git.calls.find((a) => a.includes("push"));
  assert.ok(push, "un push");
  assert.ok(!push.some((a) => /^--force|^-f$|^\+/.test(a)), "jamais de force push");
  assert.equal(push[push.length - 1], `${HEAD}:refs/heads/agent-dashboard/run-3f2a9c1e`, "SHA exact -> branche neuve");
  assert.equal(push[push.length - 2], "origin");
  assert.deepEqual(push.slice(0, 2), ["-c", "credential.helper="], "helpers existants neutralises d'abord");
  assert.match(push[3], /^credential\.helper=!'.*gh(\.exe)?' auth git-credential$/);

  assert.equal(gh.calls.length, 1);
  const args = gh.calls[0].args;
  assert.deepEqual(args.slice(0, 2), ["pr", "create"]);
  assert.equal(args[args.indexOf("--repo") + 1], "acme/app");
  assert.equal(args[args.indexOf("--base") + 1], "master");
  assert.equal(args[args.indexOf("--head") + 1], "agent-dashboard/run-3f2a9c1e");
  assert.ok(!args.includes("--body"), "corps jamais passe en argument direct");
  assert.match(gh.calls[0].body, /## Agent Dashboard run/);
  assert.equal(fs.existsSync(gh.calls[0].bodyPath), false, "fichier temporaire supprime");
});

test("publish : echec du push -> PUSH_FAILED et aucune PR ; echec PR -> branche poussee signalee", async () => {
  const gh1 = fakeGh({ code: 0, stdout: "https://github.com/acme/app/pull/1" });
  const failPush = createGithubPublishService({ runGit: fakeGit({ __push: { code: 1, stderr: "rejected" } }), runGh: gh1, resolveGh: () => GH_PATH });
  const r1 = await failPush.publish({ projectDir: "p", run: RUN, tasks: TASKS, expectedHead: HEAD });
  assert.equal(r1.code, "PUSH_FAILED");
  assert.equal(gh1.calls.length, 0);

  const failPr = createGithubPublishService({ runGit: fakeGit(), runGh: fakeGh({ code: 1, stdout: "", stderr: "boom" }), resolveGh: () => GH_PATH });
  const r2 = await failPr.publish({ projectDir: "p", run: RUN, tasks: TASKS, expectedHead: HEAD });
  assert.equal(r2.code, "PR_CREATE_FAILED");
  assert.equal(r2.pushedBranch, "agent-dashboard/run-3f2a9c1e");
});

test("publish : chemin gh suspect (apostrophe) ou absent -> refus, aucun push", async () => {
  for (const resolveGh of [() => null, () => "C:\\x'y\\gh.exe"]) {
    const git = fakeGit();
    const svc = createGithubPublishService({ runGit: git, runGh: fakeGh({}), resolveGh });
    const r = await svc.publish({ projectDir: "p", run: RUN, tasks: TASKS, expectedHead: HEAD });
    assert.equal(r.code, "GH_NOT_INSTALLED");
    assert.ok(!git.calls.some((a) => a.includes("push")));
  }
});

// --- Bout en bout avec un VRAI Git (push vers un depot nu local) ------------

function git(args, cwd) {
  const res = spawnSync("git", args, { cwd, encoding: "utf8" });
  assert.equal(res.status, 0, `git ${args.join(" ")} : ${res.stderr}`);
  return (res.stdout || "").trim();
}

test("bout en bout (vrai Git) : la branche poussee pointe EXACTEMENT sur le SHA de l'apercu, la base est intacte", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "gh-publish-e2e-"));
  const bare = path.join(tmp, "remote.git");
  const work = path.join(tmp, "work");
  git(["init", "-q", "--bare", bare], tmp);
  fs.mkdirSync(work);
  git(["init", "-q", "-b", "master"], work);
  git(["config", "user.email", "t@example.com"], work);
  git(["config", "user.name", "T"], work);
  fs.writeFileSync(path.join(work, "README.md"), "base\n");
  git(["add", "."], work);
  git(["commit", "-q", "-m", "base"], work);
  const base = git(["rev-parse", "HEAD"], work);
  // Remote "GitHub" pour la detection, push redirige vers le depot nu local.
  git(["remote", "add", "origin", "https://github.com/acme/app.git"], work);
  git(["config", "remote.origin.pushurl", bare], work);
  git(["push", "-q", bare, "master:refs/heads/master"], work);
  git(["update-ref", "refs/remotes/origin/master", base], work);
  git(["config", "branch.master.remote", "origin"], work);
  git(["config", "branch.master.merge", "refs/heads/master"], work);
  fs.writeFileSync(path.join(work, "hello.txt"), "Bonjour\n");
  git(["add", "."], work);
  git(["commit", "-q", "-m", "Agent Dashboard task 1"], work);

  const gh = fakeGh({ code: 0, stdout: "https://github.com/acme/app/pull/99" });
  const svc = createGithubPublishService({ runGh: gh, resolveGh: () => GH_PATH });
  const p = await svc.preview({ projectDir: work, run: RUN, tasks: TASKS });
  assert.equal(p.ok, true, JSON.stringify(p));
  assert.equal(p.commits.length, 1);

  const r = await svc.publish({ projectDir: work, run: RUN, tasks: TASKS, expectedHead: p.head });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(git(["rev-parse", "refs/heads/agent-dashboard/run-3f2a9c1e"], bare), p.head, "branche neuve = SHA de l'apercu");
  assert.equal(git(["rev-parse", "refs/heads/master"], bare), base, "la branche de base distante n'est jamais modifiee");

  // Historique DIVERGENT (HEAD reecrit localement) pour la meme branche
  // distante : sans --force, Git DOIT refuser — la branche distante reste
  // exactement sur le SHA deja publie.
  git(["reset", "-q", "--hard", base], work);
  fs.writeFileSync(path.join(work, "autre.txt"), "divergent\n");
  git(["add", "."], work);
  git(["commit", "-q", "-m", "historique divergent"], work);
  const p2 = await svc.preview({ projectDir: work, run: RUN, tasks: TASKS });
  const r2 = await svc.publish({ projectDir: work, run: RUN, tasks: TASKS, expectedHead: p2.head });
  assert.equal(r2.code, "PUSH_FAILED", "jamais de reecriture forcee de la branche distante");
  assert.equal(git(["rev-parse", "refs/heads/agent-dashboard/run-3f2a9c1e"], bare), p.head);
  assert.equal(gh.calls.length, 1, "aucune seconde PR tentee apres un push refuse");
});
