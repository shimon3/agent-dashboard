// Aucun appel Claude/Codex ici : uniquement de vrais depots Git temporaires
// locaux (le binaire `git` lui-meme, pas un mock) — memes garanties que le
// reste de la suite (voir test/teamService.test.js), etendues a un outil
// externe reel mais inoffensif et deja une dependance de fait de ce projet.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const { spawnSync } = require("node:child_process");
const crypto = require("node:crypto");

const worktreeService = require("../orchestrator/worktreeService");

function git(args, cwd) {
  const res = spawnSync("git", args, { cwd, encoding: "utf8" });
  return { code: res.status, stdout: (res.stdout || "").trim(), stderr: (res.stderr || "").trim() };
}

function tempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

// Depot Git reel minimal, avec un commit initial (necessaire pour que HEAD
// soit resoluble) — identite Git locale au depot (pas globale) pour ne
// jamais dependre/modifier la config Git de la machine qui execute les tests.
function initRepoWithCommit(dir) {
  git(["init", "-q"], dir);
  git(["config", "user.email", "test@example.com"], dir);
  git(["config", "user.name", "Test"], dir);
  fs.writeFileSync(path.join(dir, "README.md"), "hello\n", "utf8");
  git(["add", "."], dir);
  git(["commit", "-q", "-m", "initial"], dir);
  return dir;
}

function randomProjectId() {
  return crypto.createHash("sha256").update(crypto.randomUUID()).digest("hex").slice(0, 16);
}

// Provoque un VRAI conflit (meme fichier modifie des deux cotes) pour que le
// merge s'arrete effectivement EN COURS plutot que de se terminer seul.
// N'affecte pas HEAD (reste attache a "master").
function makeConflictedMerge(dir) {
  git(["checkout", "-qb", "branche-a"], dir);
  fs.writeFileSync(path.join(dir, "README.md"), "version branche-a\n", "utf8");
  git(["commit", "-qam", "conflit branche-a"], dir);
  git(["checkout", "-q", "master"], dir);
  fs.writeFileSync(path.join(dir, "README.md"), "version master\n", "utf8");
  git(["commit", "-qam", "conflit master"], dir);
  git(["merge", "branche-a"], dir); // echoue avec un conflit, merge reste en cours
}

// Meme principe pour un rebase EN COURS — note : `git rebase` detache
// toujours HEAD pendant l'operation (contrairement a `git merge`), c'est
// voulu et fait partie de ce qui est teste (REBASE_IN_PROGRESS doit rester
// signale prioritairement, pas simplement DETACHED_HEAD — voir
// evaluateCreateSupport dans worktreeService.js).
function makeConflictedRebase(dir) {
  git(["checkout", "-qb", "branche-a"], dir);
  fs.writeFileSync(path.join(dir, "README.md"), "version branche-a\n", "utf8");
  git(["commit", "-qam", "conflit branche-a"], dir);
  git(["checkout", "-q", "master"], dir);
  fs.writeFileSync(path.join(dir, "README.md"), "version master\n", "utf8");
  git(["commit", "-qam", "conflit master"], dir);
  git(["checkout", "-q", "branche-a"], dir);
  git(["rebase", "master"], dir); // echoue avec un conflit, rebase reste en cours
}

test.beforeEach((t) => {
  t.worktreesRoot = tempDir("wt-root-");
});

// --- Identifiants / naming ---------------------------------------------------

test("isValidRunOrTaskId / isValidProjectId : formats stricts uniquement", () => {
  assert.equal(worktreeService.isValidRunOrTaskId(crypto.randomUUID()), true);
  assert.equal(worktreeService.isValidRunOrTaskId("pas-un-uuid"), false);
  assert.equal(worktreeService.isValidRunOrTaskId("../../etc/passwd"), false);
  assert.equal(worktreeService.isValidRunOrTaskId(""), false);
  assert.equal(worktreeService.isValidRunOrTaskId(undefined), false);

  assert.equal(worktreeService.isValidProjectId(randomProjectId()), true);
  assert.equal(worktreeService.isValidProjectId("trop-court"), false);
});

test("buildBranchName : jamais construit a partir d'un texte libre, uniquement des ids valides", () => {
  const runId = crypto.randomUUID();
  const taskId = crypto.randomUUID();
  const name = worktreeService.buildBranchName(runId, taskId);
  assert.match(name, /^agent-dashboard\/[0-9a-f]{8}\/[0-9a-f]{8}$/);
  assert.equal(worktreeService.isValidBranchName(name), true);

  assert.equal(worktreeService.buildBranchName("fix login bug", taskId), null);
  assert.equal(worktreeService.buildBranchName(runId, "../../evil"), null);
});

test("isValidBranchName : refuse tout ce qui ne suit pas exactement le format genere", () => {
  assert.equal(worktreeService.isValidBranchName("agent-dashboard/abcdef12/abcdef34"), true);
  assert.equal(worktreeService.isValidBranchName("feature/fix login bug"), false);
  assert.equal(worktreeService.isValidBranchName("agent-dashboard/ABCDEF12/abcdef34"), false); // majuscules refusees (shortId est toujours minuscule)
  assert.equal(worktreeService.isValidBranchName("agent-dashboard/../../etc"), false);
  assert.equal(worktreeService.isValidBranchName("agent-dashboard/abcdef12"), false); // 2 segments seulement
  assert.equal(worktreeService.isValidBranchName(""), false);
  assert.equal(worktreeService.isValidBranchName(null), false);
});

// --- inspectRepository --------------------------------------------------------

test("inspectRepository : depot Git valide, branche nommee, propre", async () => {
  const dir = initRepoWithCommit(tempDir("wt-repo-"));
  const info = await worktreeService.inspectRepository(dir);
  assert.equal(info.isGitRepo, true);
  assert.equal(info.detached, false);
  assert.ok(info.branch, "une branche nommee doit etre detectee");
  assert.match(info.head, /^[0-9a-f]{40}$/);
  assert.equal(info.dirty, false);
  assert.equal(info.hasUntracked, false);
  assert.equal(info.mergeInProgress, false);
  assert.equal(info.rebaseInProgress, false);
});

test("inspectRepository : dossier non-Git", async () => {
  const dir = tempDir("wt-nongit-");
  const info = await worktreeService.inspectRepository(dir);
  assert.equal(info.isGitRepo, false);

  const support = await worktreeService.checkSupport(dir);
  assert.deepEqual(support, { supported: false, reason: "NOT_GIT_REPOSITORY" });
});

test("inspectRepository : working tree dirty (modification non commitee)", async () => {
  const dir = initRepoWithCommit(tempDir("wt-repo-"));
  fs.writeFileSync(path.join(dir, "README.md"), "modifie\n", "utf8");
  const info = await worktreeService.inspectRepository(dir);
  assert.equal(info.dirty, true);
  assert.equal(info.hasUntracked, false);
});

test("inspectRepository : fichiers non suivis (untracked)", async () => {
  const dir = initRepoWithCommit(tempDir("wt-repo-"));
  fs.writeFileSync(path.join(dir, "nouveau.txt"), "x", "utf8");
  const info = await worktreeService.inspectRepository(dir);
  assert.equal(info.hasUntracked, true);
  assert.equal(info.dirty, false); // untracked seul, aucune modification d'un fichier suivi
});

test("inspectRepository : HEAD detache", async () => {
  const dir = initRepoWithCommit(tempDir("wt-repo-"));
  const head = git(["rev-parse", "HEAD"], dir).stdout;
  git(["checkout", "-q", head], dir); // detache volontairement
  const info = await worktreeService.inspectRepository(dir);
  assert.equal(info.isGitRepo, true);
  assert.equal(info.detached, true);
  assert.equal(info.branch, null);
  assert.equal(info.head, head); // HEAD reste resoluble malgre le detachement
});

test("inspectRepository : merge en cours detecte via MERGE_HEAD", async () => {
  const dir = initRepoWithCommit(tempDir("wt-repo-"));
  makeConflictedMerge(dir);

  const info = await worktreeService.inspectRepository(dir);
  assert.equal(info.mergeInProgress, true);
  assert.equal(info.detached, false, "un merge en cours ne detache pas HEAD (contrairement a un rebase)");
});

test("inspectRepository : rebase en cours detecte via rebase-merge/rebase-apply", async () => {
  const dir = initRepoWithCommit(tempDir("wt-repo-"));
  makeConflictedRebase(dir);

  const info = await worktreeService.inspectRepository(dir);
  assert.equal(info.rebaseInProgress, true);
});

// --- Racine / confinement des chemins ----------------------------------------

test("buildWorktreePath : chemin court, confine sous la racine, jamais l'UUID complet", (t) => {
  const projectId = randomProjectId();
  const runId = crypto.randomUUID();
  const taskId = crypto.randomUUID();
  const result = worktreeService.buildWorktreePath({ worktreesRoot: t.worktreesRoot, projectId, runId, taskId });
  assert.equal(result.ok, true);
  assert.ok(result.path.startsWith(path.resolve(t.worktreesRoot) + path.sep));
  assert.ok(!result.path.includes(runId), "l'UUID complet ne doit jamais apparaitre dans le chemin (risque MAX_PATH Windows)");
  assert.ok(result.path.includes(worktreeService.shortId(runId)));
});

test("buildWorktreePath : refuse des identifiants invalides avant toute construction de chemin", (t) => {
  const bad = worktreeService.buildWorktreePath({
    worktreesRoot: t.worktreesRoot,
    projectId: "../../etc",
    runId: crypto.randomUUID(),
    taskId: crypto.randomUUID(),
  });
  assert.equal(bad.ok, false);
  assert.equal(bad.code, "INVALID_PROJECT_ID");
});

// --- Creation / suppression reelles -------------------------------------------

test("createWorktree : cree un worktree reel, une branche reelle, sans toucher au depot principal", async (t) => {
  const projectDir = initRepoWithCommit(tempDir("wt-repo-"));
  const projectId = randomProjectId();
  const runId = crypto.randomUUID();
  const taskId = crypto.randomUUID();

  const before = await worktreeService.inspectRepository(projectDir);

  const result = await worktreeService.createWorktree({ projectDir, projectId, runId, taskId, worktreesRoot: t.worktreesRoot });
  assert.equal(result.ok, true);
  assert.ok(fs.existsSync(result.worktreePath));
  assert.ok(fs.existsSync(path.join(result.worktreePath, "README.md")), "le worktree doit contenir le contenu du commit de base");
  assert.equal(result.baseCommit, before.head);

  const branchCheck = git(["show-ref", "--verify", "--quiet", `refs/heads/${result.branchName}`], projectDir);
  assert.equal(branchCheck.code, 0, "la branche doit reellement exister dans le depot");

  // Le worktree principal (branche/HEAD/contenu) est strictement inchange.
  const after = await worktreeService.inspectRepository(projectDir);
  assert.equal(after.branch, before.branch);
  assert.equal(after.head, before.head);
  assert.equal(fs.readFileSync(path.join(projectDir, "README.md"), "utf8"), "hello\n");
});

test("createWorktree : isolation reelle entre deux worktrees de taches differentes", async (t) => {
  const projectDir = initRepoWithCommit(tempDir("wt-repo-"));
  const projectId = randomProjectId();
  const runId = crypto.randomUUID();

  const taskA = await worktreeService.createWorktree({ projectDir, projectId, runId, taskId: crypto.randomUUID(), worktreesRoot: t.worktreesRoot });
  const taskB = await worktreeService.createWorktree({ projectDir, projectId, runId, taskId: crypto.randomUUID(), worktreesRoot: t.worktreesRoot });
  assert.equal(taskA.ok, true);
  assert.equal(taskB.ok, true);
  assert.notEqual(taskA.worktreePath, taskB.worktreePath);
  assert.notEqual(taskA.branchName, taskB.branchName);

  fs.writeFileSync(path.join(taskA.worktreePath, "only-in-a.txt"), "a", "utf8");

  assert.ok(!fs.existsSync(path.join(taskB.worktreePath, "only-in-a.txt")), "un changement dans A ne doit jamais apparaitre dans B");
  assert.ok(!fs.existsSync(path.join(projectDir, "only-in-a.txt")), "un changement dans A ne doit jamais apparaitre dans le depot principal");
});

test("createWorktree : chemin deja existant -> WORKTREE_PATH_EXISTS, jamais ecrase", async (t) => {
  const projectDir = initRepoWithCommit(tempDir("wt-repo-"));
  const projectId = randomProjectId();
  const runId = crypto.randomUUID();
  const taskId = crypto.randomUUID();

  const first = await worktreeService.createWorktree({ projectDir, projectId, runId, taskId, worktreesRoot: t.worktreesRoot });
  assert.equal(first.ok, true);

  const second = await worktreeService.createWorktree({ projectDir, projectId, runId, taskId, worktreesRoot: t.worktreesRoot });
  assert.equal(second.ok, false);
  assert.equal(second.code, "WORKTREE_PATH_EXISTS");
});

test("createWorktree : collision de branche (nom deja pris) refusee explicitement", async (t) => {
  const projectDir = initRepoWithCommit(tempDir("wt-repo-"));
  const projectId = randomProjectId();
  const runId = crypto.randomUUID();
  const taskId = crypto.randomUUID();
  const branchName = worktreeService.buildBranchName(runId, taskId);

  // Cree la branche par un autre moyen (sans worktree associe), pour isoler
  // precisement la collision de NOM DE BRANCHE de la collision de chemin.
  git(["branch", branchName], projectDir);

  const result = await worktreeService.createWorktree({ projectDir, projectId, runId, taskId, worktreesRoot: t.worktreesRoot });
  assert.equal(result.ok, false);
  assert.equal(result.code, "BRANCH_EXISTS");
});

test("createWorktree : refuse pendant un merge en cours, sans toucher a rien", async (t) => {
  const projectDir = initRepoWithCommit(tempDir("wt-repo-"));
  makeConflictedMerge(projectDir);

  const result = await worktreeService.createWorktree({
    projectDir,
    projectId: randomProjectId(),
    runId: crypto.randomUUID(),
    taskId: crypto.randomUUID(),
    worktreesRoot: t.worktreesRoot,
  });
  assert.equal(result.ok, false);
  assert.equal(result.code, "MERGE_IN_PROGRESS");
});

test("createWorktree : refuse pendant un rebase en cours (priorite sur DETACHED_HEAD)", async (t) => {
  const projectDir = initRepoWithCommit(tempDir("wt-repo-"));
  makeConflictedRebase(projectDir);

  const result = await worktreeService.createWorktree({
    projectDir,
    projectId: randomProjectId(),
    runId: crypto.randomUUID(),
    taskId: crypto.randomUUID(),
    worktreesRoot: t.worktreesRoot,
  });
  assert.equal(result.ok, false);
  assert.equal(result.code, "REBASE_IN_PROGRESS");
});

test("createWorktree : refuse un HEAD detache (branche principale non identifiable)", async (t) => {
  const projectDir = initRepoWithCommit(tempDir("wt-repo-"));
  const head = git(["rev-parse", "HEAD"], projectDir).stdout;
  git(["checkout", "-q", head], projectDir);

  const result = await worktreeService.createWorktree({
    projectDir,
    projectId: randomProjectId(),
    runId: crypto.randomUUID(),
    taskId: crypto.randomUUID(),
    worktreesRoot: t.worktreesRoot,
  });
  assert.equal(result.ok, false);
  assert.equal(result.code, "DETACHED_HEAD");
});

test("createWorktree : refuse un working tree avec une modification suivie non commitee (jamais de stash/commit/reset automatique)", async (t) => {
  const projectDir = initRepoWithCommit(tempDir("wt-repo-"));
  fs.writeFileSync(path.join(projectDir, "README.md"), "modifie sans commit\n", "utf8");

  const result = await worktreeService.createWorktree({
    projectDir,
    projectId: randomProjectId(),
    runId: crypto.randomUUID(),
    taskId: crypto.randomUUID(),
    worktreesRoot: t.worktreesRoot,
  });
  assert.equal(result.ok, false);
  assert.equal(result.code, "WORKTREE_DIRTY");
  // Rien n'a ete tente pour "nettoyer" l'etat a notre place.
  assert.equal(fs.readFileSync(path.join(projectDir, "README.md"), "utf8"), "modifie sans commit\n");
});

test("createWorktree : refuse un fichier non suivi (untracked compte comme dirty)", async (t) => {
  const projectDir = initRepoWithCommit(tempDir("wt-repo-"));
  fs.writeFileSync(path.join(projectDir, "nouveau.txt"), "x", "utf8");

  const result = await worktreeService.createWorktree({
    projectDir,
    projectId: randomProjectId(),
    runId: crypto.randomUUID(),
    taskId: crypto.randomUUID(),
    worktreesRoot: t.worktreesRoot,
  });
  assert.equal(result.ok, false);
  assert.equal(result.code, "WORKTREE_DIRTY");
  assert.ok(fs.existsSync(path.join(projectDir, "nouveau.txt")), "le fichier non suivi ne doit jamais etre touche");
});

test("createWorktree : refuse sur un dossier non-Git", async (t) => {
  const projectDir = tempDir("wt-nongit-");
  const result = await worktreeService.createWorktree({
    projectDir,
    projectId: randomProjectId(),
    runId: crypto.randomUUID(),
    taskId: crypto.randomUUID(),
    worktreesRoot: t.worktreesRoot,
  });
  assert.equal(result.ok, false);
  assert.equal(result.code, "NOT_GIT_REPOSITORY");
});

// --- checkSupport : matrice complete (memes codes que createWorktree, --------
//     jamais une logique separee — voir evaluateCreateSupport)

test("checkSupport : repo propre -> supported", async () => {
  const dir = initRepoWithCommit(tempDir("wt-repo-"));
  assert.deepEqual(await worktreeService.checkSupport(dir), { supported: true });
});

test("checkSupport : modification suivie non commitee -> unsupported WORKTREE_DIRTY", async () => {
  const dir = initRepoWithCommit(tempDir("wt-repo-"));
  fs.writeFileSync(path.join(dir, "README.md"), "modifie\n", "utf8");
  assert.deepEqual(await worktreeService.checkSupport(dir), { supported: false, reason: "WORKTREE_DIRTY" });
});

test("checkSupport : fichier non suivi -> unsupported WORKTREE_DIRTY", async () => {
  const dir = initRepoWithCommit(tempDir("wt-repo-"));
  fs.writeFileSync(path.join(dir, "nouveau.txt"), "x", "utf8");
  assert.deepEqual(await worktreeService.checkSupport(dir), { supported: false, reason: "WORKTREE_DIRTY" });
});

test("checkSupport : HEAD detache -> unsupported DETACHED_HEAD", async () => {
  const dir = initRepoWithCommit(tempDir("wt-repo-"));
  const head = git(["rev-parse", "HEAD"], dir).stdout;
  git(["checkout", "-q", head], dir);
  assert.deepEqual(await worktreeService.checkSupport(dir), { supported: false, reason: "DETACHED_HEAD" });
});

test("checkSupport : merge en cours -> unsupported MERGE_IN_PROGRESS", async () => {
  const dir = initRepoWithCommit(tempDir("wt-repo-"));
  makeConflictedMerge(dir);
  assert.deepEqual(await worktreeService.checkSupport(dir), { supported: false, reason: "MERGE_IN_PROGRESS" });
});

test("checkSupport : rebase en cours -> unsupported REBASE_IN_PROGRESS", async () => {
  const dir = initRepoWithCommit(tempDir("wt-repo-"));
  makeConflictedRebase(dir);
  assert.deepEqual(await worktreeService.checkSupport(dir), { supported: false, reason: "REBASE_IN_PROGRESS" });
});

test("checkSupport : dossier non-Git -> unsupported NOT_GIT_REPOSITORY", async () => {
  const dir = tempDir("wt-nongit-");
  assert.deepEqual(await worktreeService.checkSupport(dir), { supported: false, reason: "NOT_GIT_REPOSITORY" });
});

// --- inspectRepository reste read-only et neutre : elle continue de tout ----
//     rapporter avec precision, meme dans les etats desormais refuses par
//     checkSupport/createWorktree ci-dessus (elle ne "sait" pas qu'ils sont
//     refuses — seule evaluateCreateSupport en decide).

test("inspectRepository : reste purement descriptive sur un etat que checkSupport refuse (dirty+untracked)", async () => {
  const dir = initRepoWithCommit(tempDir("wt-repo-"));
  fs.writeFileSync(path.join(dir, "README.md"), "modifie\n", "utf8");
  fs.writeFileSync(path.join(dir, "nouveau.txt"), "x", "utf8");
  const info = await worktreeService.inspectRepository(dir);
  assert.equal(info.dirty, true);
  assert.equal(info.hasUntracked, true);
  assert.equal(info.isGitRepo, true); // aucune notion de "supported" ici, seulement des faits
  assert.equal(typeof info.supported, "undefined");
});

test("removeWorktree : suppression propre, git ne le liste plus ensuite", async (t) => {
  const projectDir = initRepoWithCommit(tempDir("wt-repo-"));
  const created = await worktreeService.createWorktree({
    projectDir,
    projectId: randomProjectId(),
    runId: crypto.randomUUID(),
    taskId: crypto.randomUUID(),
    worktreesRoot: t.worktreesRoot,
  });
  assert.equal(created.ok, true);

  const removed = await worktreeService.removeWorktree({ projectDir, worktreePath: created.worktreePath, worktreesRoot: t.worktreesRoot });
  assert.equal(removed.ok, true);
  assert.ok(!fs.existsSync(created.worktreePath));

  const list = await worktreeService.listWorktrees(projectDir);
  assert.ok(!list.entries.some((e) => path.resolve(e.path) === created.worktreePath));
});

test("removeWorktree : refuse un chemin qui n'est pas un worktree enregistre par Git", async (t) => {
  const projectDir = initRepoWithCommit(tempDir("wt-repo-"));
  const fakePath = path.join(t.worktreesRoot, "aaaaaaaaaaaaaaaa", "11111111", "22222222");
  fs.mkdirSync(fakePath, { recursive: true }); // existe sur disque mais JAMAIS enregistre par git

  const result = await worktreeService.removeWorktree({ projectDir, worktreePath: fakePath, worktreesRoot: t.worktreesRoot });
  assert.equal(result.ok, false);
  assert.equal(result.code, "NOT_A_REGISTERED_WORKTREE");
  assert.ok(fs.existsSync(fakePath), "un chemin non reconnu par git ne doit jamais etre supprime");
});

test("removeWorktree : refuse (sans forcer) un worktree avec des modifications non commitees", async (t) => {
  const projectDir = initRepoWithCommit(tempDir("wt-repo-"));
  const created = await worktreeService.createWorktree({
    projectDir,
    projectId: randomProjectId(),
    runId: crypto.randomUUID(),
    taskId: crypto.randomUUID(),
    worktreesRoot: t.worktreesRoot,
  });
  assert.equal(created.ok, true);
  fs.writeFileSync(path.join(created.worktreePath, "README.md"), "modifie sans commit\n", "utf8");

  const result = await worktreeService.removeWorktree({ projectDir, worktreePath: created.worktreePath, worktreesRoot: t.worktreesRoot });
  assert.equal(result.ok, false);
  assert.equal(result.code, "GIT_WORKTREE_REMOVE_FAILED");
  assert.ok(fs.existsSync(created.worktreePath), "un refus de Git ne doit jamais etre contourne par un --force implicite");
});

test("removeWorktree : refuse un chemin hors de la racine autorisee (path traversal)", async (t) => {
  const projectDir = initRepoWithCommit(tempDir("wt-repo-"));
  const outside = tempDir("wt-outside-");
  const traversal = path.join(t.worktreesRoot, "..", "..", path.basename(outside));

  const result = await worktreeService.removeWorktree({ projectDir, worktreePath: traversal, worktreesRoot: t.worktreesRoot });
  assert.equal(result.ok, false);
  assert.equal(result.code, "PATH_OUTSIDE_ROOT");
});

test("removeWorktree : refuse un chemin strictement exterieur a la racine", async (t) => {
  const projectDir = initRepoWithCommit(tempDir("wt-repo-"));
  const outside = tempDir("wt-outside-");

  const result = await worktreeService.removeWorktree({ projectDir, worktreePath: outside, worktreesRoot: t.worktreesRoot });
  assert.equal(result.ok, false);
  assert.equal(result.code, "PATH_OUTSIDE_ROOT");
});

test("isPathContained (via buildWorktreePath) : un segment intermediaire remplace par une jonction Windows est detecte", async (t) => {
  const projectId = randomProjectId();
  const decoy = tempDir("wt-decoy-target-");
  const junctionPath = path.join(t.worktreesRoot, projectId);
  try {
    fs.symlinkSync(decoy, junctionPath, "junction");
  } catch (err) {
    // Jonctions non supportees dans cet environnement (permissions/FS) :
    // on ne fait pas echouer la suite pour une limitation d'environnement,
    // mais on ne pretend pas non plus avoir verifie la protection.
    t.skip(`jonction Windows non creable dans cet environnement: ${err.message}`);
    return;
  }
  const runId = crypto.randomUUID();
  const taskId = crypto.randomUUID();
  const result = worktreeService.buildWorktreePath({ worktreesRoot: t.worktreesRoot, projectId, runId, taskId });
  assert.equal(result.ok, false);
  assert.equal(result.code, "PATH_ESCAPES_VIA_SYMLINK");
});

// --- deleteBranch --------------------------------------------------------------

test("deleteBranch : supprime une branche mergee, refuse un nom invalide", async (t) => {
  const projectDir = initRepoWithCommit(tempDir("wt-repo-"));
  const branchName = "agent-dashboard/aaaaaaaa/bbbbbbbb";
  git(["branch", branchName], projectDir);

  const invalid = await worktreeService.deleteBranch({ projectDir, branchName: "feature/texte libre" });
  assert.equal(invalid.ok, false);
  assert.equal(invalid.code, "INVALID_BRANCH_NAME");

  const result = await worktreeService.deleteBranch({ projectDir, branchName });
  assert.equal(result.ok, true);
  assert.equal(git(["show-ref", "--verify", "--quiet", `refs/heads/${branchName}`], projectDir).code, 1);
});

// --- cwd d'execution (utilise par server.js:runOnce, P1.5A section 8) --------

test("resolveExecutionDir : absent -> fallback (comportement actuel inchange) ; present -> resolu", () => {
  assert.equal(worktreeService.resolveExecutionDir(undefined, "/projet/actuel"), "/projet/actuel");
  assert.equal(worktreeService.resolveExecutionDir("", "/projet/actuel"), "/projet/actuel");
  assert.equal(worktreeService.resolveExecutionDir("   ", "/projet/actuel"), "/projet/actuel");
  assert.equal(worktreeService.resolveExecutionDir("/un/worktree", "/projet/actuel"), path.resolve("/un/worktree"));
});

test("isValidExecutionDir : uniquement un dossier absolu existant", (t) => {
  const dir = tempDir("wt-exec-");
  assert.equal(worktreeService.isValidExecutionDir(dir), true);
  assert.equal(worktreeService.isValidExecutionDir(path.join(dir, "inexistant")), false);
  assert.equal(worktreeService.isValidExecutionDir("relatif/pas/absolu"), false);
  assert.equal(worktreeService.isValidExecutionDir(undefined), false);
  const file = path.join(dir, "fichier.txt");
  fs.writeFileSync(file, "x", "utf8");
  assert.equal(worktreeService.isValidExecutionDir(file), false); // un fichier n'est pas un dossier
});
