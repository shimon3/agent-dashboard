// orchestrator/githubStatus.js — Integration GitHub, premiere brique :
// LECTURE SEULE de l'etat GitHub du projet actif.
//
// Decisions (voir docs/context/future/github-integration.md, 2026-12-02) :
//  - lecture seule : branche courante, avance/retard sur l'upstream, PR
//    ouvertes, statut CI. Aucun push, aucune creation de PR/branche ;
//  - AUCUN jeton stocke ni lu par le dashboard : on reutilise le CLI `gh`
//    deja authentifie par l'utilisateur (le jeton reste dans `gh`). Sans
//    `gh` ou sans authentification, la partie Git locale reste affichee ;
//  - avance/retard calcules sur les references LOCALES deja connues (aucun
//    `git fetch`, aucun acces reseau via Git) ;
//  - executables resolus en chemin absolu (execResolver), argv uniquement
//    (jamais de shell), owner/repo/branche valides par motif strict avant
//    d'etre passes a `gh`. Toute sortie (titres de PR...) est une DONNEE,
//    rendue en texte par l'UI.

const path = require("path");
const spawn = require("cross-spawn");
const { runSecureGit } = require("./secureGit");
const { resolveTrustedExecutable } = require("./execResolver");

const GH_TIMEOUT_MS = 15000;
const CACHE_TTL_MS = 30000;
const OWNER_REPO_RE = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})\/[A-Za-z0-9._-]{1,100}$/;
const BRANCH_RE = /^(?!-)(?!.*\.\.)[A-Za-z0-9._\/-]{1,200}$/;

// https://github.com/o/r(.git), git@github.com:o/r(.git),
// ssh://git@github.com/o/r(.git). Tout autre hote : null (non-GitHub).
function parseGithubRemote(url) {
  if (typeof url !== "string") return null;
  const trimmed = url.trim();
  const m =
    /^https:\/\/(?:[^@/]+@)?github\.com\/([^/]+)\/([^/]+?)(?:\.git)?\/?$/i.exec(trimmed) ||
    /^git@github\.com:([^/]+)\/([^/]+?)(?:\.git)?$/i.exec(trimmed) ||
    /^ssh:\/\/git@github\.com(?::\d+)?\/([^/]+)\/([^/]+?)(?:\.git)?\/?$/i.exec(trimmed);
  if (!m) return null;
  const slug = `${m[1]}/${m[2]}`;
  return OWNER_REPO_RE.test(slug) ? { owner: m[1], repo: m[2], slug } : null;
}

// Agrege statusCheckRollup (gh pr list --json) en un seul etat lisible.
function summarizeChecks(rollup) {
  if (!Array.isArray(rollup) || !rollup.length) return "none";
  const states = rollup.map((c) => String(c.conclusion || c.state || c.status || "").toUpperCase());
  if (states.some((s) => ["FAILURE", "ERROR", "CANCELLED", "TIMED_OUT", "ACTION_REQUIRED", "STARTUP_FAILURE"].includes(s))) return "failure";
  if (states.some((s) => ["PENDING", "QUEUED", "IN_PROGRESS", "EXPECTED", "WAITING", "REQUESTED", ""].includes(s))) return "pending";
  return "success";
}

function runGhDefault(args, { timeoutMs = GH_TIMEOUT_MS } = {}) {
  return new Promise((resolve) => {
    const ghPath = resolveTrustedExecutable("gh", { env: process.env, pathEnv: process.env.PATH });
    if (!ghPath || !path.isAbsolute(ghPath)) return resolve({ code: -1, stdout: "", stderr: "", missing: true });
    let child;
    try {
      child = spawn(ghPath, args, {
        env: { ...process.env, GH_PROMPT_DISABLED: "1", GH_NO_UPDATE_NOTIFIER: "1", NO_COLOR: "1" },
        stdio: ["ignore", "pipe", "pipe"],
        shell: false,
        windowsHide: true,
      });
    } catch {
      return resolve({ code: -1, stdout: "", stderr: "", missing: true });
    }
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      try { child.kill(); } catch {}
      resolve({ code: -1, stdout, stderr, timeout: true });
    }, timeoutMs);
    child.stdout.on("data", (d) => { stdout += d.toString("utf8"); });
    child.stderr.on("data", (d) => { stderr += d.toString("utf8"); });
    child.on("error", () => { clearTimeout(timer); resolve({ code: -1, stdout, stderr, missing: true }); });
    child.on("close", (code) => { clearTimeout(timer); resolve({ code, stdout, stderr }); });
  });
}

function parseJson(text) {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

async function readLocalGitState(projectDir, runGit) {
  const inside = await runGit(["rev-parse", "--is-inside-work-tree"], { cwd: projectDir });
  if (inside.code !== 0 || inside.stdout !== "true") return { ok: false, code: "NOT_GIT_REPOSITORY" };

  const branchRes = await runGit(["rev-parse", "--abbrev-ref", "HEAD"], { cwd: projectDir });
  const branch = branchRes.code === 0 && branchRes.stdout !== "HEAD" ? branchRes.stdout : null;

  const remotesRes = await runGit(["remote", "-v"], { cwd: projectDir });
  const remotes = [];
  if (remotesRes.code === 0) {
    for (const line of remotesRes.stdout.split(/\r?\n/)) {
      const m = /^(\S+)\s+(\S+)\s+\(fetch\)$/.exec(line.trim());
      if (!m) continue;
      const gh = parseGithubRemote(m[2]);
      if (gh) remotes.push({ name: m[1], ...gh });
    }
  }
  const github = remotes.find((r) => r.name === "origin") || remotes[0] || null;

  let upstream = null;
  let ahead = null;
  let behind = null;
  if (branch) {
    const up = await runGit(["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{upstream}"], { cwd: projectDir });
    if (up.code === 0 && up.stdout) {
      upstream = up.stdout;
      const counts = await runGit(["rev-list", "--left-right", "--count", "@{upstream}...HEAD"], { cwd: projectDir });
      const m = counts.code === 0 ? /^(\d+)\s+(\d+)$/.exec(counts.stdout) : null;
      if (m) {
        behind = Number(m[1]);
        ahead = Number(m[2]);
      }
    }
  }
  return { ok: true, branch, detached: !branch, upstream, ahead, behind, github };
}

async function readGithubSide(slug, branch, runGh) {
  const prRes = await runGh([
    "pr", "list", "--repo", slug, "--state", "open", "--limit", "10",
    "--json", "number,title,headRefName,isDraft,url,statusCheckRollup",
  ]);
  if (prRes.missing) return { available: false, code: "GH_NOT_INSTALLED" };
  if (prRes.timeout) return { available: false, code: "GH_TIMEOUT" };
  if (prRes.code !== 0) {
    const authProblem = /gh auth login|not logged|authentication/i.test(prRes.stderr || "");
    return { available: false, code: authProblem ? "GH_NOT_AUTHENTICATED" : "GH_FAILED" };
  }
  const prs = parseJson(prRes.stdout);
  if (!Array.isArray(prs)) return { available: false, code: "GH_BAD_OUTPUT" };
  const pullRequests = prs.slice(0, 10).map((p) => ({
    number: Number.isInteger(p.number) ? p.number : null,
    title: typeof p.title === "string" ? p.title.slice(0, 300) : "",
    branch: typeof p.headRefName === "string" ? p.headRefName.slice(0, 200) : "",
    draft: !!p.isDraft,
    url: typeof p.url === "string" && /^https:\/\/github\.com\//.test(p.url) ? p.url : null,
    checks: summarizeChecks(p.statusCheckRollup),
  }));

  let latestRun = null;
  if (branch && BRANCH_RE.test(branch)) {
    const runRes = await runGh([
      "run", "list", "--repo", slug, "--branch", branch, "--limit", "1",
      "--json", "status,conclusion,displayTitle,url,headSha,createdAt",
    ]);
    const runs = runRes.code === 0 ? parseJson(runRes.stdout) : null;
    if (Array.isArray(runs) && runs[0]) {
      const r = runs[0];
      latestRun = {
        status: typeof r.status === "string" ? r.status : null,
        conclusion: typeof r.conclusion === "string" && r.conclusion ? r.conclusion : null,
        title: typeof r.displayTitle === "string" ? r.displayTitle.slice(0, 300) : "",
        url: typeof r.url === "string" && /^https:\/\/github\.com\//.test(r.url) ? r.url : null,
        headSha: typeof r.headSha === "string" ? r.headSha.slice(0, 40) : null,
        createdAt: typeof r.createdAt === "string" ? r.createdAt : null,
      };
    }
  }
  return { available: true, pullRequests, latestRun };
}

function createGithubStatusService({ runGit = runSecureGit, runGh = runGhDefault, now = () => Date.now(), cacheTtlMs = CACHE_TTL_MS } = {}) {
  const cache = new Map();

  async function getStatus(projectDir, { refresh = false } = {}) {
    if (!projectDir) return { ok: false, code: "NO_PROJECT" };
    const hit = cache.get(projectDir);
    if (!refresh && hit && now() - hit.at < cacheTtlMs) return hit.value;

    const local = await readLocalGitState(projectDir, runGit);
    let value;
    if (!local.ok) {
      value = local;
    } else if (!local.github) {
      value = { ...local, githubSide: { available: false, code: "NO_GITHUB_REMOTE" } };
    } else {
      value = { ...local, githubSide: await readGithubSide(local.github.slug, local.branch, runGh) };
    }
    value = { ...value, checkedAt: new Date(now()).toISOString() };
    cache.set(projectDir, { at: now(), value });
    return value;
  }

  return { getStatus };
}

module.exports = {
  createGithubStatusService,
  parseGithubRemote,
  summarizeChecks,
  readLocalGitState,
  runGhDefault,
  OWNER_REPO_RE,
  BRANCH_RE,
};
