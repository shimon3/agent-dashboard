"use strict";

// Integration GitHub, premiere brique (lecture seule). Git et gh sont
// injectes : aucun acces reseau, aucun vrai compte GitHub.
const test = require("node:test");
const assert = require("node:assert/strict");

const { createGithubStatusService, parseGithubRemote, summarizeChecks } = require("../orchestrator/githubStatus");

function fakeGit(map) {
  const calls = [];
  const fn = async (args) => {
    calls.push(args.join(" "));
    const key = args.join(" ");
    return key in map ? map[key] : { code: 1, stdout: "", stderr: "" };
  };
  fn.calls = calls;
  return fn;
}

const GIT_OK = {
  "rev-parse --is-inside-work-tree": { code: 0, stdout: "true" },
  "rev-parse --abbrev-ref HEAD": { code: 0, stdout: "feature/x" },
  "remote -v": {
    code: 0,
    stdout: "origin\thttps://github.com/acme/app.git (fetch)\norigin\thttps://github.com/acme/app.git (push)\nmirror\thttps://gitlab.com/acme/app.git (fetch)",
  },
  "rev-parse --abbrev-ref --symbolic-full-name @{upstream}": { code: 0, stdout: "origin/feature/x" },
  "rev-list --left-right --count @{upstream}...HEAD": { code: 0, stdout: "2\t3" },
};

test("parseGithubRemote : https, ssh, scp ; refuse les autres hotes et les slugs invalides", () => {
  assert.equal(parseGithubRemote("https://github.com/acme/app.git").slug, "acme/app");
  assert.equal(parseGithubRemote("https://token@github.com/acme/app").slug, "acme/app");
  assert.equal(parseGithubRemote("git@github.com:acme/app.git").slug, "acme/app");
  assert.equal(parseGithubRemote("ssh://git@github.com/acme/app.git").slug, "acme/app");
  assert.equal(parseGithubRemote("https://gitlab.com/acme/app.git"), null);
  assert.equal(parseGithubRemote("https://github.com/acme/app;rm -rf"), null);
  assert.equal(parseGithubRemote("https://github.com/-bad/app"), null);
  assert.equal(parseGithubRemote(null), null);
});

test("summarizeChecks : echec > en cours > succes ; vide -> none", () => {
  assert.equal(summarizeChecks([]), "none");
  assert.equal(summarizeChecks([{ conclusion: "SUCCESS" }, { conclusion: "SUCCESS" }]), "success");
  assert.equal(summarizeChecks([{ conclusion: "SUCCESS" }, { status: "IN_PROGRESS", conclusion: "" }]), "pending");
  assert.equal(summarizeChecks([{ conclusion: "FAILURE" }, { status: "IN_PROGRESS" }]), "failure");
  assert.equal(summarizeChecks([{ state: "PENDING" }]), "pending");
});

test("etat complet : branche, avance/retard SANS fetch, PR ouvertes et derniere CI", async () => {
  const git = fakeGit(GIT_OK);
  const ghCalls = [];
  const runGh = async (args) => {
    ghCalls.push(args);
    if (args[0] === "pr") {
      return {
        code: 0,
        stdout: JSON.stringify([
          { number: 7, title: "Ajoute X", headRefName: "feature/x", isDraft: false, url: "https://github.com/acme/app/pull/7", statusCheckRollup: [{ conclusion: "SUCCESS" }] },
          { number: 8, title: "<img src=x onerror=alert(1)>", headRefName: "y", isDraft: true, url: "javascript:alert(1)", statusCheckRollup: [] },
        ]),
      };
    }
    return { code: 0, stdout: JSON.stringify([{ status: "completed", conclusion: "failure", displayTitle: "CI", url: "https://github.com/acme/app/actions/runs/1", headSha: "a".repeat(40) }]) };
  };
  const svc = createGithubStatusService({ runGit: git, runGh });
  const s = await svc.getStatus("C:/proj");

  assert.equal(s.ok, true);
  assert.equal(s.branch, "feature/x");
  assert.equal(s.upstream, "origin/feature/x");
  assert.equal(s.behind, 2);
  assert.equal(s.ahead, 3);
  assert.equal(s.github.slug, "acme/app");
  assert.ok(!git.calls.some((c) => /\b(fetch|pull|push)\b/.test(c)), "aucune commande reseau Git");

  assert.equal(s.githubSide.available, true);
  assert.equal(s.githubSide.pullRequests.length, 2);
  assert.equal(s.githubSide.pullRequests[0].checks, "success");
  assert.equal(s.githubSide.pullRequests[1].url, null, "URL non-GitHub neutralisee");
  assert.equal(s.githubSide.pullRequests[1].title, "<img src=x onerror=alert(1)>", "texte conserve tel quel (rendu en textContent cote UI)");
  assert.equal(s.githubSide.latestRun.conclusion, "failure");

  // gh uniquement en LECTURE, slug valide passe en argument separe.
  for (const args of ghCalls) {
    assert.ok(["pr list", "run list"].includes(`${args[0]} ${args[1]}`), `commande gh en lecture seule : ${args.join(" ")}`);
    assert.equal(args[args.indexOf("--repo") + 1], "acme/app");
  }
});

test("pas de remote GitHub : etat Git local affiche, gh jamais appele", async () => {
  const git = fakeGit({ ...GIT_OK, "remote -v": { code: 0, stdout: "origin\thttps://gitlab.com/a/b.git (fetch)" } });
  let ghCalled = false;
  const svc = createGithubStatusService({ runGit: git, runGh: async () => { ghCalled = true; return { code: 0, stdout: "[]" }; } });
  const s = await svc.getStatus("C:/proj");
  assert.equal(s.ok, true);
  assert.equal(s.githubSide.code, "NO_GITHUB_REMOTE");
  assert.equal(ghCalled, false);
});

test("gh absent / non connecte / timeout : code explicite, jamais d'exception", async () => {
  const cases = [
    [{ code: -1, stdout: "", stderr: "", missing: true }, "GH_NOT_INSTALLED"],
    [{ code: 4, stdout: "", stderr: "To get started with GitHub CLI, please run:  gh auth login" }, "GH_NOT_AUTHENTICATED"],
    [{ code: -1, stdout: "", stderr: "", timeout: true }, "GH_TIMEOUT"],
    [{ code: 0, stdout: "pas du json" }, "GH_BAD_OUTPUT"],
  ];
  for (const [ghResult, code] of cases) {
    const svc = createGithubStatusService({ runGit: fakeGit(GIT_OK), runGh: async () => ghResult });
    const s = await svc.getStatus("C:/proj");
    assert.equal(s.ok, true);
    assert.equal(s.githubSide.available, false);
    assert.equal(s.githubSide.code, code);
  }
});

test("pas un depot Git : NOT_GIT_REPOSITORY", async () => {
  const svc = createGithubStatusService({ runGit: fakeGit({}), runGh: async () => ({ code: 0, stdout: "[]" }) });
  const s = await svc.getStatus("C:/pas-git");
  assert.equal(s.ok, false);
  assert.equal(s.code, "NOT_GIT_REPOSITORY");
});

test("cache 30 s par projet ; refresh=1 force une nouvelle lecture", async () => {
  let t = 1000;
  let ghCount = 0;
  const svc = createGithubStatusService({
    runGit: fakeGit(GIT_OK),
    runGh: async (args) => { if (args[0] === "pr") ghCount += 1; return { code: 0, stdout: "[]" }; },
    now: () => t,
  });
  await svc.getStatus("C:/proj");
  await svc.getStatus("C:/proj");
  assert.equal(ghCount, 1, "servi depuis le cache");
  await svc.getStatus("C:/proj", { refresh: true });
  assert.equal(ghCount, 2);
  t += 31000;
  await svc.getStatus("C:/proj");
  assert.equal(ghCount, 3, "cache expire");
});
