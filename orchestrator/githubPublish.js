// orchestrator/githubPublish.js — Integration GitHub, brique 2 : publier le
// resultat d'un run Equipe REUSSI sous forme de Pull Request, UNIQUEMENT sur
// action explicite de l'utilisateur (apercu, puis confirmation).
//
// Garanties :
//  - preview() ne fait AUCUNE ecriture ni aucun acces reseau en ecriture ;
//  - publish() pousse le SHA EXACT montre dans l'apercu (expectedHead) vers
//    une branche NEUVE `agent-dashboard/run-<id8>` : jamais de --force,
//    jamais la branche de base, refus si HEAD a bouge entre-temps ;
//  - authentification : le CLI `gh` de l'utilisateur sert de credential
//    helper pour CETTE commande seulement ; le dashboard ne lit ni ne stocke
//    aucun jeton. Hooks toujours neutralises (runSecureGit) ;
//  - titre/corps de PR construits a partir de donnees structurelles ;
//    le texte libre (objectif, titres de taches produits par un LLM) est
//    passe via --body-file (jamais interprete), les mentions @ et les
//    backticks sont neutralises pour ne notifier personne.

const fs = require("fs");
const os = require("os");
const path = require("path");
const { runSecureGit } = require("./secureGit");
const { resolveTrustedExecutable } = require("./execResolver");
const { readLocalGitState, runGhDefault, BRANCH_RE } = require("./githubStatus");

const MAX_COMMITS = 50;
const SHA_RE = /^[0-9a-f]{40}$/;
const PR_URL_RE = /^https:\/\/github\.com\/[A-Za-z0-9-]+\/[A-Za-z0-9._-]+\/pull\/\d+$/;

function neutralizeText(text, max) {
  const clean = String(text || "")
    .replace(/[\u0000-\u001f\u007f]+/g, " ")
    .replace(/@/g, "@​")
    .replace(/`/g, "'")
    .trim();
  return clean.length > max ? `${clean.slice(0, max - 1)}…` : clean;
}

function buildPrText(run, tasks, commits) {
  const goal = neutralizeText(run.goal || "", 2000);
  const title = neutralizeText(`Agent Dashboard: ${run.goal || "run " + String(run.id).slice(0, 8)}`, 120);
  const lines = [
    "## Agent Dashboard run",
    "",
    `**Goal:** ${goal || "(none)"}`,
    "",
    "### Tasks",
    ...tasks.map((t) => `- \`${neutralizeText(t.title, 200)}\` (${t.status}${t.integrationStatus && t.integrationStatus !== "none" ? `, ${t.integrationStatus}` : ""})`),
    "",
    "### Commits",
    ...commits.map((c) => `- ${c.sha.slice(0, 7)} \`${neutralizeText(c.subject, 200)}\``),
    "",
    `_Published from Agent Dashboard (run \`${String(run.id).slice(0, 8)}\`) after explicit user confirmation._`,
  ];
  return { title, body: lines.join("\n") };
}

function createGithubPublishService({
  runGit = runSecureGit,
  runGh = runGhDefault,
  resolveGh = () => resolveTrustedExecutable("gh", { env: process.env, pathEnv: process.env.PATH }),
  tmpDir = os.tmpdir(),
} = {}) {
  async function preview({ projectDir, run, tasks }) {
    if (!run || run.status !== "done") return { ok: false, code: "RUN_NOT_DONE" };
    if (run.githubPublication && run.githubPublication.url) {
      return { ok: true, alreadyPublished: true, url: run.githubPublication.url, branch: run.githubPublication.branch };
    }
    const local = await readLocalGitState(projectDir, runGit);
    if (!local.ok) return local;
    if (!local.branch) return { ok: false, code: "DETACHED_HEAD" };
    if (!local.github) return { ok: false, code: "NO_GITHUB_REMOTE" };
    if (!local.upstream) return { ok: false, code: "NO_UPSTREAM" };
    const slash = local.upstream.indexOf("/");
    const upstreamRemote = local.upstream.slice(0, slash);
    const base = local.upstream.slice(slash + 1);
    if (upstreamRemote !== local.github.name || !BRANCH_RE.test(base)) return { ok: false, code: "UPSTREAM_NOT_GITHUB" };

    const headRes = await runGit(["rev-parse", "HEAD"], { cwd: projectDir });
    const head = headRes.code === 0 ? headRes.stdout : "";
    if (!SHA_RE.test(head)) return { ok: false, code: "HEAD_UNREADABLE" };

    const logRes = await runGit(["log", `--max-count=${MAX_COMMITS + 1}`, "--format=%H%x1f%s", "@{upstream}..HEAD"], { cwd: projectDir });
    if (logRes.code !== 0) return { ok: false, code: "LOG_FAILED" };
    const commits = logRes.stdout
      .split(/\r?\n/)
      .filter(Boolean)
      .map((line) => {
        const [sha, subject] = line.split("\x1f");
        return { sha, subject: subject || "" };
      })
      .filter((c) => SHA_RE.test(c.sha));
    if (!commits.length) return { ok: false, code: "NOTHING_TO_PUBLISH" };
    if (commits.length > MAX_COMMITS) return { ok: false, code: "TOO_MANY_COMMITS", max: MAX_COMMITS };

    const headBranch = `agent-dashboard/run-${String(run.id).replace(/[^0-9a-f]/gi, "").slice(0, 8).toLowerCase()}`;
    if (!BRANCH_RE.test(headBranch) || headBranch.length < 22) return { ok: false, code: "INVALID_RUN_ID" };
    const { title, body } = buildPrText(run, tasks, commits);
    return {
      ok: true,
      remote: local.github.name,
      slug: local.github.slug,
      base,
      headBranch,
      head,
      behind: local.behind,
      commits,
      title,
      body,
    };
  }

  async function publish({ projectDir, run, tasks, expectedHead }) {
    if (!SHA_RE.test(String(expectedHead || ""))) return { ok: false, code: "INVALID_EXPECTED_HEAD" };
    const p = await preview({ projectDir, run, tasks });
    if (!p.ok || p.alreadyPublished) return p;
    if (p.head !== expectedHead) return { ok: false, code: "HEAD_CHANGED" };

    const ghPath = resolveGh();
    if (!ghPath || !path.isAbsolute(ghPath) || /['\r\n]/.test(ghPath)) return { ok: false, code: "GH_NOT_INSTALLED" };
    const helper = `credential.helper=!'${ghPath.replace(/\\/g, "/")}' auth git-credential`;
    const push = await runGit(
      ["-c", "credential.helper=", "-c", helper, "push", "--porcelain", p.remote, `${expectedHead}:refs/heads/${p.headBranch}`],
      { cwd: projectDir }
    );
    if (push.code !== 0) {
      return { ok: false, code: "PUSH_FAILED", message: String(push.stderr || push.stdout || "").slice(0, 500) };
    }

    const dir = fs.mkdtempSync(path.join(tmpDir, "ad-pr-"));
    const bodyFile = path.join(dir, "body.md");
    try {
      fs.writeFileSync(bodyFile, p.body, "utf8");
      const pr = await runGh([
        "pr", "create", "--repo", p.slug, "--base", p.base, "--head", p.headBranch, "--title", p.title, "--body-file", bodyFile,
      ]);
      const url = String(pr.stdout || "").trim().split(/\r?\n/).pop();
      if (pr.code !== 0 || !PR_URL_RE.test(url)) {
        return {
          ok: false,
          code: "PR_CREATE_FAILED",
          pushedBranch: p.headBranch,
          message: String(pr.stderr || "").slice(0, 500),
        };
      }
      return { ok: true, url, branch: p.headBranch, head: expectedHead, commitCount: p.commits.length };
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }

  return { preview, publish };
}

module.exports = { createGithubPublishService, buildPrText, neutralizeText };
