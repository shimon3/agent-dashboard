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
  // Desactive toute conversion de fin de ligne : sans ca, un contenu ecrit
  // avec \n peut etre relu en \r\n selon la config Git globale de la
  // machine (core.autocrlf), ce qui casserait des comparaisons de contenu
  // EXACT (voir les tests d'integration P1.5C1) sans rapport avec les
  // primitives elles-memes.
  git(["config", "core.autocrlf", "false"], dir);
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

// --- P1.5C1 : helpers pour les primitives d'integration ---------------------

// Cree un vrai worktree de tache (via la primitive reelle deja testee plus
// haut) pour servir de fixture aux tests d'integration — jamais reimplemente
// a la main, reutilise createWorktree tel quel.
async function makeTaskWorktree(projectDir, t) {
  const result = await worktreeService.createWorktree({
    projectDir,
    projectId: randomProjectId(),
    runId: crypto.randomUUID(),
    taskId: crypto.randomUUID(),
    worktreesRoot: t.worktreesRoot,
  });
  assert.equal(result.ok, true, `creation du worktree de fixture a echoue: ${JSON.stringify(result)}`);
  return result;
}

// Provoque un merge/rebase EN COURS a l'interieur d'un worktree DEJA
// checkout sur sa propre branche agent-dashboard/... — jamais "master"
// (deja checkout dans le depot principal, Git refuserait un second
// checkout de la meme branche). Cree deux branches TEMPORAIRES locales au
// worktree, jamais utilisees ailleurs.
function makeConflictedMergeInWorktree(dir, trackedFile) {
  const original = git(["rev-parse", "--abbrev-ref", "HEAD"], dir).stdout;
  git(["checkout", "-qb", "wt-merge-a", "HEAD"], dir);
  fs.writeFileSync(path.join(dir, trackedFile), "version a\n", "utf8");
  git(["commit", "-qam", "conflit a"], dir);
  git(["checkout", "-q", original], dir);
  fs.writeFileSync(path.join(dir, trackedFile), "version b\n", "utf8");
  git(["commit", "-qam", "conflit b"], dir);
  git(["merge", "wt-merge-a"], dir); // echoue avec un conflit, merge reste en cours
}

function makeConflictedRebaseInWorktree(dir, trackedFile) {
  const original = git(["rev-parse", "--abbrev-ref", "HEAD"], dir).stdout;
  git(["checkout", "-qb", "wt-rebase-a", "HEAD"], dir);
  fs.writeFileSync(path.join(dir, trackedFile), "version a\n", "utf8");
  git(["commit", "-qam", "conflit a"], dir);
  git(["checkout", "-q", original], dir);
  fs.writeFileSync(path.join(dir, trackedFile), "version b\n", "utf8");
  git(["commit", "-qam", "conflit b"], dir);
  git(["checkout", "-q", "wt-rebase-a"], dir);
  git(["rebase", original], dir); // echoue avec un conflit, rebase reste en cours
}

// Laisse un VRAI CHERRY_PICK_HEAD dans targetDir : cree une branche
// TEMPORAIRE locale (jamais utilisee ailleurs) a partir de la MEME base que
// la branche actuelle de targetDir, y commite une modification, revient sur
// la branche d'origine, y commite une modification INCOMPATIBLE du meme
// fichier, puis cherry-picke le commit de la branche temporaire — garantit
// une VRAIE divergence (un simple commit lineaire sur le meme historique ne
// produirait aucun conflit, Git le detecterait comme deja applique).
function provokeCherryPickConflict(targetDir, trackedFile) {
  const original = git(["rev-parse", "--abbrev-ref", "HEAD"], targetDir).stdout;
  const base = git(["rev-parse", "HEAD"], targetDir).stdout;

  git(["checkout", "-qb", "cp-conflict-source", base], targetDir);
  fs.writeFileSync(path.join(targetDir, trackedFile), "version source conflictuelle\n", "utf8");
  git(["commit", "-qam", "conflit source"], targetDir);
  const sourceSha = git(["rev-parse", "HEAD"], targetDir).stdout;
  git(["checkout", "-q", original], targetDir);

  fs.writeFileSync(path.join(targetDir, trackedFile), "version cible conflictuelle\n", "utf8");
  git(["commit", "-qam", "conflit cible"], targetDir);

  const res = git(["cherry-pick", sourceSha], targetDir);
  return { sourceSha, res };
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
  const canonicalRoot = fs.realpathSync.native(t.worktreesRoot);
  assert.ok(result.path.startsWith(canonicalRoot + path.sep));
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

test(
  "isPathContained : Linux conserve la casse et refuse un repertoire frere qui differe seulement par la casse",
  { skip: process.platform === "linux" ? false : "test specifique aux systemes Linux sensibles a la casse" },
  async () => {
    const parent = tempDir("wt-linux-case-");
    const root = path.join(parent, "Root");
    const caseSibling = path.join(parent, "root");
    const outside = path.join(caseSibling, "aaaaaaaaaaaaaaaa", "11111111", "22222222");
    fs.mkdirSync(root, { recursive: true });
    fs.mkdirSync(outside, { recursive: true });

    const result = await worktreeService.removeWorktree({
      projectDir: parent,
      worktreePath: outside,
      worktreesRoot: root,
    });
    assert.equal(result.ok, false);
    assert.equal(result.code, "PATH_OUTSIDE_ROOT");
  }
);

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

// =============================================================================
// P1.5C1 — primitives d'integration controlee. AUCUN branchement teamService
// ici (voir l'audit P1.5C Phase 1) : uniquement les primitives Git elles-memes,
// contre de vrais depots temporaires.
// =============================================================================

// --- inspectTaskWorktreeGitState ---------------------------------------------

test("inspectTaskWorktreeGitState : worktree propre, HEAD == baseCommit -> gitState BASE", async (t) => {
  const projectDir = initRepoWithCommit(tempDir("wt-c1-repo-"));
  const wt = await makeTaskWorktree(projectDir, t);
  const info = await worktreeService.inspectTaskWorktreeGitState({
    projectDir,
    worktreePath: wt.worktreePath,
    branchName: wt.branchName,
    baseCommit: wt.baseCommit,
    worktreesRoot: t.worktreesRoot,
  });
  assert.equal(info.ok, true);
  assert.equal(info.gitState, "BASE");
  assert.equal(info.clean, true);
  assert.equal(info.commitsSinceBase, 0);
  assert.equal(info.trackedModifications, 0);
  assert.equal(info.additions, 0);
  assert.equal(info.deletions, 0);
  assert.equal(info.untracked, 0);
  assert.equal(info.branch, wt.branchName);
  assert.equal(info.head, wt.baseCommit);
});

test("inspectTaskWorktreeGitState : modification d'un fichier suivi detectee (trackedModifications)", async (t) => {
  const projectDir = initRepoWithCommit(tempDir("wt-c1-repo-"));
  const wt = await makeTaskWorktree(projectDir, t);
  fs.writeFileSync(path.join(wt.worktreePath, "README.md"), "modifie\n", "utf8");
  const info = await worktreeService.inspectTaskWorktreeGitState({ projectDir, worktreePath: wt.worktreePath, branchName: wt.branchName, baseCommit: wt.baseCommit, worktreesRoot: t.worktreesRoot });
  assert.equal(info.clean, false);
  assert.equal(info.trackedModifications, 1);
  assert.equal(info.additions, 0);
  assert.equal(info.untracked, 0);
});

test("inspectTaskWorktreeGitState : fichier ajoute non suivi detecte (untracked)", async (t) => {
  const projectDir = initRepoWithCommit(tempDir("wt-c1-repo-"));
  const wt = await makeTaskWorktree(projectDir, t);
  fs.writeFileSync(path.join(wt.worktreePath, "nouveau.txt"), "x", "utf8");
  const info = await worktreeService.inspectTaskWorktreeGitState({ projectDir, worktreePath: wt.worktreePath, branchName: wt.branchName, baseCommit: wt.baseCommit, worktreesRoot: t.worktreesRoot });
  assert.equal(info.clean, false);
  assert.equal(info.untracked, 1);
  assert.equal(info.trackedModifications, 0);
});

test("inspectTaskWorktreeGitState : suppression d'un fichier suivi detectee (deletions)", async (t) => {
  const projectDir = initRepoWithCommit(tempDir("wt-c1-repo-"));
  const wt = await makeTaskWorktree(projectDir, t);
  fs.unlinkSync(path.join(wt.worktreePath, "README.md"));
  const info = await worktreeService.inspectTaskWorktreeGitState({ projectDir, worktreePath: wt.worktreePath, branchName: wt.branchName, baseCommit: wt.baseCommit, worktreesRoot: t.worktreesRoot });
  assert.equal(info.clean, false);
  assert.equal(info.deletions, 1);
});

test("inspectTaskWorktreeGitState : plusieurs modifications simultanees, chaque compteur correct", async (t) => {
  const projectDir = initRepoWithCommit(tempDir("wt-c1-repo-"));
  const wt = await makeTaskWorktree(projectDir, t);
  fs.writeFileSync(path.join(wt.worktreePath, "README.md"), "modifie\n", "utf8"); // modification
  fs.writeFileSync(path.join(wt.worktreePath, "nouveau1.txt"), "a", "utf8"); // untracked
  fs.writeFileSync(path.join(wt.worktreePath, "nouveau2.txt"), "b", "utf8"); // untracked
  const info = await worktreeService.inspectTaskWorktreeGitState({ projectDir, worktreePath: wt.worktreePath, branchName: wt.branchName, baseCommit: wt.baseCommit, worktreesRoot: t.worktreesRoot });
  assert.equal(info.trackedModifications, 1);
  assert.equal(info.untracked, 2);
  assert.equal(info.clean, false);
});

test("inspectTaskWorktreeGitState : branche inattendue -> refus explicite (UNEXPECTED_BRANCH)", async (t) => {
  const projectDir = initRepoWithCommit(tempDir("wt-c1-repo-"));
  const wt = await makeTaskWorktree(projectDir, t);
  const result = await worktreeService.inspectTaskWorktreeGitState({
    projectDir,
    worktreePath: wt.worktreePath,
    branchName: "agent-dashboard/aaaaaaaa/bbbbbbbb",
    baseCommit: wt.baseCommit,
    worktreesRoot: t.worktreesRoot,
  });
  assert.equal(result.ok, false);
  assert.equal(result.code, "UNEXPECTED_BRANCH");
  assert.equal(result.actualBranch, wt.branchName);
});

test("inspectTaskWorktreeGitState : merge EN COURS dans le worktree -> refus (priorite sur UNEXPECTED_BRANCH)", async (t) => {
  const projectDir = initRepoWithCommit(tempDir("wt-c1-repo-"));
  const wt = await makeTaskWorktree(projectDir, t);
  makeConflictedMergeInWorktree(wt.worktreePath, "README.md");
  const result = await worktreeService.inspectTaskWorktreeGitState({ projectDir, worktreePath: wt.worktreePath, branchName: wt.branchName, baseCommit: wt.baseCommit, worktreesRoot: t.worktreesRoot });
  assert.equal(result.ok, false);
  assert.equal(result.code, "MERGE_IN_PROGRESS");
});

test("inspectTaskWorktreeGitState : rebase EN COURS dans le worktree -> refus", async (t) => {
  const projectDir = initRepoWithCommit(tempDir("wt-c1-repo-"));
  const wt = await makeTaskWorktree(projectDir, t);
  makeConflictedRebaseInWorktree(wt.worktreePath, "README.md");
  const result = await worktreeService.inspectTaskWorktreeGitState({ projectDir, worktreePath: wt.worktreePath, branchName: wt.branchName, baseCommit: wt.baseCommit, worktreesRoot: t.worktreesRoot });
  assert.equal(result.ok, false);
  assert.equal(result.code, "REBASE_IN_PROGRESS");
});

test("inspectTaskWorktreeGitState : cherry-pick DEJA EN COURS dans le worktree -> refus", async (t) => {
  const projectDir = initRepoWithCommit(tempDir("wt-c1-repo-"));
  const wt = await makeTaskWorktree(projectDir, t);
  const { res } = provokeCherryPickConflict(wt.worktreePath, "README.md");
  assert.notEqual(res.code, 0); // confirme que le conflit a bien eu lieu
  const result = await worktreeService.inspectTaskWorktreeGitState({ projectDir, worktreePath: wt.worktreePath, branchName: wt.branchName, baseCommit: wt.baseCommit, worktreesRoot: t.worktreesRoot });
  assert.equal(result.ok, false);
  assert.equal(result.code, "CHERRY_PICK_IN_PROGRESS");
});

// --- commitWorktreeChanges ----------------------------------------------------

// Bug reel 2026-12-02 : depot utilisateur SANS identite Git locale.
// runSecureGit neutralise la config globale -> "Author identity unknown" au
// commit d'integration. Le commit ET le cherry-pick doivent desormais
// reussir avec une identite injectee (globale de l'utilisateur ou repli).
test("depot SANS identite locale : commitWorktreeChanges puis cherryPickIntoMain reussissent (identite injectee)", async (t) => {
  const projectDir = initRepoWithCommit(tempDir("wt-noident-repo-"));
  git(["config", "--unset", "user.name"], projectDir);
  git(["config", "--unset", "user.email"], projectDir);
  assert.notEqual(git(["config", "--local", "--get", "user.email"], projectDir).code, 0, "pre-condition : aucune identite locale");

  const wt = await makeTaskWorktree(projectDir, t);
  fs.writeFileSync(path.join(wt.worktreePath, "hello.txt"), "Bonjour", "utf8");
  const commit = await worktreeService.commitWorktreeChanges({
    projectDir,
    worktreePath: wt.worktreePath,
    branchName: wt.branchName,
    baseCommit: wt.baseCommit,
    taskId: crypto.randomUUID(),
    worktreesRoot: t.worktreesRoot,
  });
  assert.equal(commit.ok, true, JSON.stringify(commit));
  const author = git(["log", "-1", "--format=%an <%ae>", commit.commitSha], projectDir).stdout;
  assert.match(author, /^.+ <.+@.+>$/, "auteur renseigne");

  const pick = await worktreeService.cherryPickIntoMain({ projectDir, commitSha: commit.commitSha });
  assert.equal(pick.ok, true, JSON.stringify(pick));
  assert.equal(fs.readFileSync(path.join(projectDir, "hello.txt"), "utf8"), "Bonjour");
  assert.notEqual(git(["config", "--local", "--get", "user.email"], projectDir).code, 0, "aucune config du depot n'est modifiee");
});

test("depot AVEC identite locale : elle est conservee (aucune identite injectee)", async (t) => {
  const projectDir = initRepoWithCommit(tempDir("wt-localident-repo-"));
  const wt = await makeTaskWorktree(projectDir, t);
  fs.writeFileSync(path.join(wt.worktreePath, "x.txt"), "x", "utf8");
  const commit = await worktreeService.commitWorktreeChanges({
    projectDir,
    worktreePath: wt.worktreePath,
    branchName: wt.branchName,
    baseCommit: wt.baseCommit,
    taskId: crypto.randomUUID(),
    worktreesRoot: t.worktreesRoot,
  });
  assert.equal(commit.ok, true);
  assert.equal(git(["log", "-1", "--format=%an <%ae>", commit.commitSha], projectDir).stdout, "Test <test@example.com>");
});

test("commitWorktreeChanges : cree un commit reel, SHA verifie par Git, contenu exact, worktree clean ensuite", async (t) => {
  const projectDir = initRepoWithCommit(tempDir("wt-c1-repo-"));
  const wt = await makeTaskWorktree(projectDir, t);
  fs.writeFileSync(path.join(wt.worktreePath, "feature.txt"), "contenu reel", "utf8");
  const taskId = crypto.randomUUID();

  const result = await worktreeService.commitWorktreeChanges({
    projectDir,
    worktreePath: wt.worktreePath,
    branchName: wt.branchName,
    baseCommit: wt.baseCommit,
    taskId,
    worktreesRoot: t.worktreesRoot,
  });
  assert.equal(result.ok, true);
  assert.equal(result.noChanges, false);
  assert.match(result.commitSha, /^[0-9a-f]{40}$/i);

  // SHA reellement verifie par Git (pas seulement renvoye par la primitive).
  assert.equal(git(["cat-file", "-e", `${result.commitSha}^{commit}`], projectDir).code, 0);

  // Le commit contient EXACTEMENT le changement attendu, rien d'autre.
  const changedFiles = git(["show", "--name-only", "--format=", result.commitSha], wt.worktreePath).stdout;
  assert.equal(changedFiles, "feature.txt");
  const blob = git(["show", `${result.commitSha}:feature.txt`], wt.worktreePath).stdout;
  assert.equal(blob, "contenu reel");

  // Worktree clean apres le commit.
  assert.equal(git(["status", "--porcelain"], wt.worktreePath).stdout, "");

  // Message construit uniquement a partir d'identifiants surs.
  const msg = git(["log", "-1", "--format=%s"], wt.worktreePath).stdout;
  assert.equal(msg, `Agent Dashboard task ${worktreeService.shortId(taskId)}`);
});

test("commitWorktreeChanges : capture correctement ajout + modification + suppression dans le MEME commit", async (t) => {
  // Le fichier a SUPPRIMER doit deja exister dans le commit de BASE (avant
  // la creation du worktree) — le committer APRES coup, a l'interieur du
  // worktree, creerait un commit agent (commitsSinceBase > 0) et ferait
  // refuser ce test avec AGENT_CREATED_COMMITS, ce qui n'est pas ce que ce
  // test verifie.
  const projectDir = tempDir("wt-c1-repo-");
  git(["init", "-q"], projectDir);
  git(["config", "user.email", "test@example.com"], projectDir);
  git(["config", "user.name", "Test"], projectDir);
  git(["config", "core.autocrlf", "false"], projectDir);
  fs.writeFileSync(path.join(projectDir, "README.md"), "hello\n", "utf8");
  fs.mkdirSync(path.join(projectDir, "sub"), { recursive: true });
  fs.writeFileSync(path.join(projectDir, "sub", "a.txt"), "x", "utf8");
  git(["add", "."], projectDir);
  git(["commit", "-q", "-m", "initial"], projectDir);

  const wt = await makeTaskWorktree(projectDir, t);
  fs.writeFileSync(path.join(wt.worktreePath, "README.md"), "modifie\n", "utf8"); // modification (tracked)
  fs.writeFileSync(path.join(wt.worktreePath, "nouveau.txt"), "ajoute", "utf8"); // ajout (untracked)
  fs.unlinkSync(path.join(wt.worktreePath, "sub", "a.txt")); // suppression (deja trackee depuis la base)

  const result = await worktreeService.commitWorktreeChanges({
    projectDir,
    worktreePath: wt.worktreePath,
    branchName: wt.branchName,
    baseCommit: wt.baseCommit,
    taskId: crypto.randomUUID(),
    worktreesRoot: t.worktreesRoot,
  });
  assert.equal(result.ok, true);
  assert.equal(result.noChanges, false);
  const changedFiles = git(["show", "--name-status", "--format=", result.commitSha], wt.worktreePath).stdout;
  assert.match(changedFiles, /M\s+README\.md/);
  assert.match(changedFiles, /A\s+nouveau\.txt/);
  assert.match(changedFiles, /D\s+sub\/a\.txt/);
  assert.equal(git(["status", "--porcelain"], wt.worktreePath).stdout, "");
});

test("commitWorktreeChanges : aucun changement -> noChanges:true, aucun commit cree, jamais d'erreur artificielle", async (t) => {
  const projectDir = initRepoWithCommit(tempDir("wt-c1-repo-"));
  const wt = await makeTaskWorktree(projectDir, t);
  const before = git(["rev-parse", "HEAD"], wt.worktreePath).stdout;

  const result = await worktreeService.commitWorktreeChanges({
    projectDir,
    worktreePath: wt.worktreePath,
    branchName: wt.branchName,
    baseCommit: wt.baseCommit,
    taskId: crypto.randomUUID(),
    worktreesRoot: t.worktreesRoot,
  });
  assert.equal(result.ok, true);
  assert.equal(result.noChanges, true);
  assert.equal(result.commitSha, undefined);
  assert.equal(git(["rev-parse", "HEAD"], wt.worktreePath).stdout, before, "aucun nouveau commit ne doit avoir ete cree");
});

test("commitWorktreeChanges : fichier hors du worktree jamais ajoute par 'git add -A' (isolation reelle)", async (t) => {
  const projectDir = initRepoWithCommit(tempDir("wt-c1-repo-"));
  const wt = await makeTaskWorktree(projectDir, t);
  fs.writeFileSync(path.join(wt.worktreePath, "dedans.txt"), "dedans", "utf8");
  // Fichier cree juste A COTE du worktree (meme dossier parent), jamais dans son arbre.
  const outsideFile = path.join(path.dirname(wt.worktreePath), "dehors.txt");
  fs.writeFileSync(outsideFile, "dehors", "utf8");

  const result = await worktreeService.commitWorktreeChanges({
    projectDir,
    worktreePath: wt.worktreePath,
    branchName: wt.branchName,
    baseCommit: wt.baseCommit,
    taskId: crypto.randomUUID(),
    worktreesRoot: t.worktreesRoot,
  });
  assert.equal(result.ok, true);
  const changedFiles = git(["show", "--name-only", "--format=", result.commitSha], wt.worktreePath).stdout;
  assert.equal(changedFiles, "dedans.txt");
  assert.ok(fs.existsSync(outsideFile), "le fichier exterieur doit toujours exister, intact");
});

// --- Agent-created commits : detectes, jamais reecrits -----------------------

test("inspectTaskWorktreeGitState / commitWorktreeChanges : un commit cree par l'agent est detecte (AGENT_CREATED_COMMITS), jamais reecrit/integre automatiquement", async (t) => {
  const projectDir = initRepoWithCommit(tempDir("wt-c1-repo-"));
  const wt = await makeTaskWorktree(projectDir, t);
  fs.writeFileSync(path.join(wt.worktreePath, "agent.txt"), "fait par l'agent", "utf8");
  git(["add", "."], wt.worktreePath);
  git(["commit", "-qm", "commit spontane de l'agent"], wt.worktreePath);
  const agentSha = git(["rev-parse", "HEAD"], wt.worktreePath).stdout;

  const info = await worktreeService.inspectTaskWorktreeGitState({ projectDir, worktreePath: wt.worktreePath, branchName: wt.branchName, baseCommit: wt.baseCommit, worktreesRoot: t.worktreesRoot });
  assert.equal(info.ok, true);
  assert.equal(info.gitState, "AGENT_CREATED_COMMITS");
  assert.equal(info.commitsSinceBase, 1);
  assert.equal(info.head, agentSha);

  const result = await worktreeService.commitWorktreeChanges({
    projectDir,
    worktreePath: wt.worktreePath,
    branchName: wt.branchName,
    baseCommit: wt.baseCommit,
    taskId: crypto.randomUUID(),
    worktreesRoot: t.worktreesRoot,
  });
  assert.equal(result.ok, false);
  assert.equal(result.code, "AGENT_CREATED_COMMITS");
  assert.equal(result.commitsSinceBase, 1);
  // Le commit de l'agent n'a JAMAIS ete touche, reecrit, ou complete par-dessus.
  assert.equal(git(["rev-parse", "HEAD"], wt.worktreePath).stdout, agentSha);
  assert.equal(git(["log", "--oneline"], wt.worktreePath).stdout.split("\n").length, 2); // commit initial + celui de l'agent, rien de plus
});

test("inspectTaskWorktreeGitState : plusieurs commits agent detectes (commitsSinceBase exact)", async (t) => {
  const projectDir = initRepoWithCommit(tempDir("wt-c1-repo-"));
  const wt = await makeTaskWorktree(projectDir, t);
  fs.writeFileSync(path.join(wt.worktreePath, "a.txt"), "1", "utf8");
  git(["add", "."], wt.worktreePath);
  git(["commit", "-qm", "commit agent 1"], wt.worktreePath);
  fs.writeFileSync(path.join(wt.worktreePath, "b.txt"), "2", "utf8");
  git(["add", "."], wt.worktreePath);
  git(["commit", "-qm", "commit agent 2"], wt.worktreePath);

  const info = await worktreeService.inspectTaskWorktreeGitState({ projectDir, worktreePath: wt.worktreePath, branchName: wt.branchName, baseCommit: wt.baseCommit, worktreesRoot: t.worktreesRoot });
  assert.equal(info.gitState, "AGENT_CREATED_COMMITS");
  assert.equal(info.commitsSinceBase, 2);
});

// --- inspectMainIntegrationState ----------------------------------------------

test("inspectMainIntegrationState : depot principal propre, bonne branche -> valide", async () => {
  const projectDir = initRepoWithCommit(tempDir("wt-c1-repo-"));
  const result = await worktreeService.inspectMainIntegrationState({ projectDir, expectedBranch: "master" });
  assert.equal(result.ok, true);
  assert.equal(result.branch, "master");
});

test("inspectMainIntegrationState : depot principal dirty -> refus", async () => {
  const projectDir = initRepoWithCommit(tempDir("wt-c1-repo-"));
  fs.writeFileSync(path.join(projectDir, "README.md"), "modifie sans commit\n", "utf8");
  const result = await worktreeService.inspectMainIntegrationState({ projectDir, expectedBranch: "master" });
  assert.equal(result.ok, false);
  assert.equal(result.code, "WORKTREE_DIRTY");
});

test("inspectMainIntegrationState : mauvaise branche attendue -> refus", async () => {
  const projectDir = initRepoWithCommit(tempDir("wt-c1-repo-"));
  const result = await worktreeService.inspectMainIntegrationState({ projectDir, expectedBranch: "main" }); // le depot reel est sur "master"
  assert.equal(result.ok, false);
  assert.equal(result.code, "UNEXPECTED_BRANCH");
  assert.equal(result.actualBranch, "master");
});

test("inspectMainIntegrationState : HEAD principal avance depuis la creation d'une tache -> AUTORISE si sain par ailleurs (pas une erreur)", async () => {
  const projectDir = initRepoWithCommit(tempDir("wt-c1-repo-"));
  fs.writeFileSync(path.join(projectDir, "avance.txt"), "x", "utf8");
  git(["add", "."], projectDir);
  git(["commit", "-qm", "main avance"], projectDir);
  const result = await worktreeService.inspectMainIntegrationState({ projectDir, expectedBranch: "master" });
  assert.equal(result.ok, true, "un HEAD avance ne doit jamais etre traite comme une erreur ici");
});

test("inspectMainIntegrationState : merge/rebase/cherry-pick en cours sur main -> refus", async () => {
  const projectDirMerge = initRepoWithCommit(tempDir("wt-c1-repo-"));
  makeConflictedMerge(projectDirMerge);
  assert.equal((await worktreeService.inspectMainIntegrationState({ projectDir: projectDirMerge, expectedBranch: "master" })).code, "MERGE_IN_PROGRESS");

  const projectDirRebase = initRepoWithCommit(tempDir("wt-c1-repo-"));
  makeConflictedRebase(projectDirRebase);
  assert.equal((await worktreeService.inspectMainIntegrationState({ projectDir: projectDirRebase })).code, "REBASE_IN_PROGRESS");

  const projectDirPick = initRepoWithCommit(tempDir("wt-c1-repo-"));
  provokeCherryPickConflict(projectDirPick, "README.md");
  assert.equal((await worktreeService.inspectMainIntegrationState({ projectDir: projectDirPick })).code, "CHERRY_PICK_IN_PROGRESS");
});

// --- cherryPickIntoMain --------------------------------------------------------

test("cherryPickIntoMain : SHA invalide refuse AVANT toute mutation Git (jamais de texte libre/branche/revision relative)", async () => {
  const projectDir = initRepoWithCommit(tempDir("wt-c1-repo-"));
  const before = git(["rev-parse", "HEAD"], projectDir).stdout;
  for (const bad of ["HEAD~1", "master", "fix login bug", "abc123", "", "..; rm -rf /"]) {
    const result = await worktreeService.cherryPickIntoMain({ projectDir, commitSha: bad, expectedBranch: "master" });
    assert.equal(result.ok, false);
    assert.equal(result.code, "INVALID_COMMIT_SHA");
  }
  assert.equal(git(["rev-parse", "HEAD"], projectDir).stdout, before, "aucune mutation Git ne doit avoir eu lieu");
});

test("cherryPickIntoMain : cherry-pick simple reussit, nouveau SHA reel retourne, trace '-x' presente", async (t) => {
  const projectDir = initRepoWithCommit(tempDir("wt-c1-repo-"));
  const wt = await makeTaskWorktree(projectDir, t);
  fs.writeFileSync(path.join(wt.worktreePath, "feature.txt"), "contenu", "utf8");
  const commit = await worktreeService.commitWorktreeChanges({ projectDir, worktreePath: wt.worktreePath, branchName: wt.branchName, baseCommit: wt.baseCommit, taskId: crypto.randomUUID(), worktreesRoot: t.worktreesRoot });
  assert.equal(commit.ok, true);

  const result = await worktreeService.cherryPickIntoMain({ projectDir, commitSha: commit.commitSha, expectedBranch: "master" });
  assert.equal(result.ok, true);
  assert.match(result.newHead, /^[0-9a-f]{40}$/i);
  assert.notEqual(result.newHead, commit.commitSha, "cherry-pick cree un NOUVEAU commit dans main, jamais un simple deplacement de pointeur");
  assert.ok(fs.existsSync(path.join(projectDir, "feature.txt")));
  assert.equal(fs.readFileSync(path.join(projectDir, "feature.txt"), "utf8"), "contenu");
  assert.match(git(["log", "-1", "--format=%B"], projectDir).stdout, /cherry picked from commit/);
});

test("cherryPickIntoMain : reussit meme si main a avance depuis (fichiers non lies)", async (t) => {
  const projectDir = initRepoWithCommit(tempDir("wt-c1-repo-"));
  const wt = await makeTaskWorktree(projectDir, t);
  fs.writeFileSync(path.join(wt.worktreePath, "feature.txt"), "contenu", "utf8");
  const commit = await worktreeService.commitWorktreeChanges({ projectDir, worktreePath: wt.worktreePath, branchName: wt.branchName, baseCommit: wt.baseCommit, taskId: crypto.randomUUID(), worktreesRoot: t.worktreesRoot });

  fs.writeFileSync(path.join(projectDir, "autre.txt"), "sans rapport", "utf8");
  git(["add", "."], projectDir);
  git(["commit", "-qm", "main avance entre-temps"], projectDir);

  const result = await worktreeService.cherryPickIntoMain({ projectDir, commitSha: commit.commitSha, expectedBranch: "master" });
  assert.equal(result.ok, true);
  assert.ok(fs.existsSync(path.join(projectDir, "autre.txt")));
  assert.ok(fs.existsSync(path.join(projectDir, "feature.txt")));
});

// --- Conflit + abort ----------------------------------------------------------

test("cherryPickIntoMain + abortCherryPick : conflit reel detecte, abort restaure main EXACTEMENT, worktree source intact", async (t) => {
  const projectDir = initRepoWithCommit(tempDir("wt-c1-repo-"));
  const wt = await makeTaskWorktree(projectDir, t);

  fs.writeFileSync(path.join(wt.worktreePath, "README.md"), "version worktree\n", "utf8");
  const commit = await worktreeService.commitWorktreeChanges({ projectDir, worktreePath: wt.worktreePath, branchName: wt.branchName, baseCommit: wt.baseCommit, taskId: crypto.randomUUID(), worktreesRoot: t.worktreesRoot });
  assert.equal(commit.ok, true);

  fs.writeFileSync(path.join(projectDir, "README.md"), "version main\n", "utf8");
  git(["commit", "-qam", "main avance de facon conflictuelle"], projectDir);
  const mainHeadBeforeCherryPick = git(["rev-parse", "HEAD"], projectDir).stdout;

  const pick = await worktreeService.cherryPickIntoMain({ projectDir, commitSha: commit.commitSha, expectedBranch: "master" });
  assert.equal(pick.ok, false);
  assert.equal(pick.code, "CHERRY_PICK_CONFLICT");

  // Worktree source jamais touche par la tentative cote main.
  assert.equal(git(["status", "--porcelain"], wt.worktreePath).stdout, "");
  assert.equal(git(["rev-parse", "HEAD"], wt.worktreePath).stdout, commit.commitSha);

  const abort = await worktreeService.abortCherryPick({ projectDir });
  assert.equal(abort.ok, true);
  assert.equal(abort.mainClean, true);
  assert.equal(abort.head, mainHeadBeforeCherryPick, "HEAD doit etre restaure EXACTEMENT au SHA pre-cherry-pick");
  assert.equal(git(["status", "--porcelain"], projectDir).stdout, "", "main doit etre clean apres abort");

  const gitDirRes = git(["rev-parse", "--git-dir"], projectDir);
  const gitDir = path.resolve(projectDir, gitDirRes.stdout);
  assert.ok(!fs.existsSync(path.join(gitDir, "CHERRY_PICK_HEAD")), "aucun CHERRY_PICK_HEAD ne doit subsister");
});

test("abortCherryPick : refuse proprement si aucun cherry-pick n'est en cours", async () => {
  const projectDir = initRepoWithCommit(tempDir("wt-c1-repo-"));
  const result = await worktreeService.abortCherryPick({ projectDir });
  assert.equal(result.ok, false);
  assert.equal(result.code, "NO_CHERRY_PICK_IN_PROGRESS");
});

// --- Propriete fondamentale (voir P1.5C1 section 13) --------------------------

test("propriete fondamentale : A et B independants bases sur X -> main contient A+B, meme si B n'est pas rebase", async (t) => {
  const projectDir = initRepoWithCommit(tempDir("wt-c1-repo-"));
  const baseX = git(["rev-parse", "HEAD"], projectDir).stdout;

  const wtA = await makeTaskWorktree(projectDir, t);
  const wtB = await makeTaskWorktree(projectDir, t);
  assert.equal(wtA.baseCommit, baseX);
  assert.equal(wtB.baseCommit, baseX);

  fs.writeFileSync(path.join(wtA.worktreePath, "a.txt"), "contenu A", "utf8");
  fs.writeFileSync(path.join(wtB.worktreePath, "b.txt"), "contenu B", "utf8");

  const commitA = await worktreeService.commitWorktreeChanges({ projectDir, worktreePath: wtA.worktreePath, branchName: wtA.branchName, baseCommit: wtA.baseCommit, taskId: crypto.randomUUID(), worktreesRoot: t.worktreesRoot });
  const commitB = await worktreeService.commitWorktreeChanges({ projectDir, worktreePath: wtB.worktreePath, branchName: wtB.branchName, baseCommit: wtB.baseCommit, taskId: crypto.randomUUID(), worktreesRoot: t.worktreesRoot });
  assert.equal(commitA.ok, true);
  assert.equal(commitB.ok, true);

  const pickA = await worktreeService.cherryPickIntoMain({ projectDir, commitSha: commitA.commitSha, expectedBranch: "master" });
  assert.equal(pickA.ok, true);

  // B est cherry-picke alors que main a DEJA avance (contient A) — jamais
  // rebase, jamais retouche : reussit quand meme puisque fichiers distincts.
  const pickB = await worktreeService.cherryPickIntoMain({ projectDir, commitSha: commitB.commitSha, expectedBranch: "master" });
  assert.equal(pickB.ok, true);

  assert.equal(fs.readFileSync(path.join(projectDir, "a.txt"), "utf8"), "contenu A");
  assert.equal(fs.readFileSync(path.join(projectDir, "b.txt"), "utf8"), "contenu B");
});

test("propriete fondamentale (conflit) : A integre, B conflictuel -> abort -> main reste EXACTEMENT X+A, rien de plus", async (t) => {
  const projectDir = initRepoWithCommit(tempDir("wt-c1-repo-"));
  const wtA = await makeTaskWorktree(projectDir, t);
  const wtB = await makeTaskWorktree(projectDir, t);

  fs.writeFileSync(path.join(wtA.worktreePath, "README.md"), "version A\n", "utf8");
  fs.writeFileSync(path.join(wtB.worktreePath, "README.md"), "version B incompatible\n", "utf8");

  const commitA = await worktreeService.commitWorktreeChanges({ projectDir, worktreePath: wtA.worktreePath, branchName: wtA.branchName, baseCommit: wtA.baseCommit, taskId: crypto.randomUUID(), worktreesRoot: t.worktreesRoot });
  const commitB = await worktreeService.commitWorktreeChanges({ projectDir, worktreePath: wtB.worktreePath, branchName: wtB.branchName, baseCommit: wtB.baseCommit, taskId: crypto.randomUUID(), worktreesRoot: t.worktreesRoot });
  assert.equal(commitA.ok, true);
  assert.equal(commitB.ok, true);

  const pickA = await worktreeService.cherryPickIntoMain({ projectDir, commitSha: commitA.commitSha, expectedBranch: "master" });
  assert.equal(pickA.ok, true);
  const mainAfterA = pickA.newHead;

  const pickB = await worktreeService.cherryPickIntoMain({ projectDir, commitSha: commitB.commitSha, expectedBranch: "master" });
  assert.equal(pickB.ok, false);
  assert.equal(pickB.code, "CHERRY_PICK_CONFLICT");

  const abort = await worktreeService.abortCherryPick({ projectDir });
  assert.equal(abort.ok, true);
  assert.equal(abort.head, mainAfterA, "main doit rester EXACTEMENT X+A, ni plus (B) ni moins");
  assert.equal(fs.readFileSync(path.join(projectDir, "README.md"), "utf8"), "version A\n");
  assert.equal(git(["status", "--porcelain"], projectDir).stdout, "");
});

// --- P1.5D (sous-etape 3) : inspectIntegrationRecovery ------------------------
// Primitive pure, lecture seule. Jamais de cherry-pick/commit lance ici --
// uniquement une inspection Git reelle pour reconnaitre, avec preuve, qu'une
// integration a deja reellement abouti avant un crash.

test("inspectIntegrationRecovery : cherry-pick reel confirme -> found:true, SHA exact de la candidate", async (t) => {
  const projectDir = initRepoWithCommit(tempDir("wt-rec-repo-"));
  const integrationPreHead = git(["rev-parse", "HEAD"], projectDir).stdout;
  const wt = await makeTaskWorktree(projectDir, t);
  fs.writeFileSync(path.join(wt.worktreePath, "feature.txt"), "contenu", "utf8");
  const commit = await worktreeService.commitWorktreeChanges({ projectDir, worktreePath: wt.worktreePath, branchName: wt.branchName, baseCommit: wt.baseCommit, taskId: crypto.randomUUID(), worktreesRoot: t.worktreesRoot });
  assert.equal(commit.ok, true);
  const pick = await worktreeService.cherryPickIntoMain({ projectDir, commitSha: commit.commitSha, expectedBranch: "master" });
  assert.equal(pick.ok, true);

  const recovery = await worktreeService.inspectIntegrationRecovery({
    projectDir,
    expectedBranch: "master",
    integrationSourceCommit: commit.commitSha,
    integrationPreHead,
  });
  assert.equal(recovery.ok, true);
  assert.equal(recovery.found, true);
  assert.equal(recovery.commitSha, pick.newHead);
});

test("inspectIntegrationRecovery : HEAD === integrationPreHead (rien ne s'est passe depuis) -> RECOVERY_NOT_PRESENT", async (t) => {
  const projectDir = initRepoWithCommit(tempDir("wt-rec-repo-"));
  const integrationPreHead = git(["rev-parse", "HEAD"], projectDir).stdout;
  const wt = await makeTaskWorktree(projectDir, t);
  fs.writeFileSync(path.join(wt.worktreePath, "feature.txt"), "contenu", "utf8");
  const commit = await worktreeService.commitWorktreeChanges({ projectDir, worktreePath: wt.worktreePath, branchName: wt.branchName, baseCommit: wt.baseCommit, taskId: crypto.randomUUID(), worktreesRoot: t.worktreesRoot });
  assert.equal(commit.ok, true);
  // Jamais de cherry-pick ici : simule un crash juste avant la tentative.

  const recovery = await worktreeService.inspectIntegrationRecovery({
    projectDir,
    expectedBranch: "master",
    integrationSourceCommit: commit.commitSha,
    integrationPreHead,
  });
  assert.equal(recovery.ok, true);
  assert.equal(recovery.found, false);
  assert.equal(recovery.code, "RECOVERY_NOT_PRESENT");
});

test("inspectIntegrationRecovery : commit etranger apres integrationPreHead, sans notre provenance -> RECOVERY_NOT_PRESENT, jamais integrated", async (t) => {
  const projectDir = initRepoWithCommit(tempDir("wt-rec-repo-"));
  const integrationPreHead = git(["rev-parse", "HEAD"], projectDir).stdout;
  const wt = await makeTaskWorktree(projectDir, t);
  fs.writeFileSync(path.join(wt.worktreePath, "feature.txt"), "contenu", "utf8");
  const commit = await worktreeService.commitWorktreeChanges({ projectDir, worktreePath: wt.worktreePath, branchName: wt.branchName, baseCommit: wt.baseCommit, taskId: crypto.randomUUID(), worktreesRoot: t.worktreesRoot });
  assert.equal(commit.ok, true);

  fs.writeFileSync(path.join(projectDir, "sans-rapport.txt"), "autre chose", "utf8");
  git(["add", "."], projectDir);
  git(["commit", "-qm", "commit humain sans rapport avec cette tache"], projectDir);

  const recovery = await worktreeService.inspectIntegrationRecovery({
    projectDir,
    expectedBranch: "master",
    integrationSourceCommit: commit.commitSha,
    integrationPreHead,
  });
  assert.equal(recovery.ok, true);
  assert.equal(recovery.found, false);
  assert.equal(recovery.code, "RECOVERY_NOT_PRESENT");
});

test("inspectIntegrationRecovery : mauvaise branche -> code UNEXPECTED_BRANCH propage (reutilise inspectMainIntegrationState, jamais une deuxieme logique)", async () => {
  const projectDir = initRepoWithCommit(tempDir("wt-rec-repo-"));
  const integrationPreHead = git(["rev-parse", "HEAD"], projectDir).stdout;
  git(["checkout", "-qb", "autre-branche"], projectDir);

  const recovery = await worktreeService.inspectIntegrationRecovery({
    projectDir,
    expectedBranch: "master",
    integrationSourceCommit: integrationPreHead, // jamais atteint : refuse avant toute lecture du SHA source
    integrationPreHead,
  });
  assert.equal(recovery.ok, false);
  assert.equal(recovery.code, "UNEXPECTED_BRANCH");
});

test("inspectIntegrationRecovery : CHERRY_PICK_HEAD reellement present -> code CHERRY_PICK_IN_PROGRESS propage, jamais de conclusion", async () => {
  const projectDir = initRepoWithCommit(tempDir("wt-rec-repo-"));
  const integrationPreHead = git(["rev-parse", "HEAD"], projectDir).stdout;
  const { sourceSha } = provokeCherryPickConflict(projectDir, "README.md");

  const recovery = await worktreeService.inspectIntegrationRecovery({
    projectDir,
    expectedBranch: "master",
    integrationSourceCommit: sourceSha,
    integrationPreHead,
  });
  assert.equal(recovery.ok, false);
  assert.equal(recovery.code, "CHERRY_PICK_IN_PROGRESS");
});

test("inspectIntegrationRecovery : integrationPreHead n'est plus ancetre du HEAD courant (reset/reecriture) -> RECOVERY_AMBIGUOUS_HISTORY", async (t) => {
  const projectDir = initRepoWithCommit(tempDir("wt-rec-repo-"));
  const wt = await makeTaskWorktree(projectDir, t);
  fs.writeFileSync(path.join(wt.worktreePath, "feature.txt"), "contenu", "utf8");
  const commit = await worktreeService.commitWorktreeChanges({ projectDir, worktreePath: wt.worktreePath, branchName: wt.branchName, baseCommit: wt.baseCommit, taskId: crypto.randomUUID(), worktreesRoot: t.worktreesRoot });
  assert.equal(commit.ok, true);

  // integrationPreHead avance normalement d'abord...
  fs.writeFileSync(path.join(projectDir, "avance.txt"), "contenu", "utf8");
  git(["add", "."], projectDir);
  git(["commit", "-qm", "main avance normalement"], projectDir);
  const integrationPreHead = git(["rev-parse", "HEAD"], projectDir).stdout;

  // ...puis l'historique est reecrit en amont de ce point (reset --hard sur
  // un ancetre anterieur) : integrationPreHead n'est plus un ancetre reel du
  // HEAD courant.
  git(["reset", "--hard", "HEAD~1"], projectDir);

  const recovery = await worktreeService.inspectIntegrationRecovery({
    projectDir,
    expectedBranch: "master",
    integrationSourceCommit: commit.commitSha,
    integrationPreHead,
  });
  assert.equal(recovery.ok, false);
  assert.equal(recovery.code, "RECOVERY_AMBIGUOUS_HISTORY");
});

test("inspectIntegrationRecovery : integrationSourceCommit/integrationPreHead manquants ou mal formes -> RECOVERY_METADATA_MISSING, aucun appel Git exploitable", async () => {
  const projectDir = initRepoWithCommit(tempDir("wt-rec-repo-"));
  const head = git(["rev-parse", "HEAD"], projectDir).stdout;
  for (const bad of [undefined, null, "", "pas-un-sha", "HEAD~1"]) {
    const recovery = await worktreeService.inspectIntegrationRecovery({
      projectDir,
      expectedBranch: "master",
      integrationSourceCommit: bad,
      integrationPreHead: head,
    });
    assert.equal(recovery.ok, false, `cas ${JSON.stringify(bad)} (source)`);
    assert.equal(recovery.code, "RECOVERY_METADATA_MISSING");

    const recovery2 = await worktreeService.inspectIntegrationRecovery({
      projectDir,
      expectedBranch: "master",
      integrationSourceCommit: head,
      integrationPreHead: bad,
    });
    assert.equal(recovery2.ok, false, `cas ${JSON.stringify(bad)} (preHead)`);
    assert.equal(recovery2.code, "RECOVERY_METADATA_MISSING");
  }
});

test("inspectIntegrationRecovery : integrationSourceCommit illisible (n'existe plus comme objet) -> RECOVERY_SOURCE_COMMIT_UNREADABLE", async () => {
  const projectDir = initRepoWithCommit(tempDir("wt-rec-repo-"));
  const integrationPreHead = git(["rev-parse", "HEAD"], projectDir).stdout;
  const fakeSha = "a".repeat(40);

  const recovery = await worktreeService.inspectIntegrationRecovery({
    projectDir,
    expectedBranch: "master",
    integrationSourceCommit: fakeSha,
    integrationPreHead,
  });
  assert.equal(recovery.ok, false);
  assert.equal(recovery.code, "RECOVERY_SOURCE_COMMIT_UNREADABLE");
});

test("inspectIntegrationRecovery : plusieurs candidates satisfaisant artificiellement les criteres -> RECOVERY_AMBIGUOUS_CANDIDATES, jamais integrated", async (t) => {
  const projectDir = initRepoWithCommit(tempDir("wt-rec-repo-"));
  const integrationPreHead = git(["rev-parse", "HEAD"], projectDir).stdout;
  const wt = await makeTaskWorktree(projectDir, t);
  fs.writeFileSync(path.join(wt.worktreePath, "feature.txt"), "contenu", "utf8");
  const commit = await worktreeService.commitWorktreeChanges({ projectDir, worktreePath: wt.worktreePath, branchName: wt.branchName, baseCommit: wt.baseCommit, taskId: crypto.randomUUID(), worktreesRoot: t.worktreesRoot });
  assert.equal(commit.ok, true);

  // Candidate legitime #1 : vrai cherry-pick reel.
  const pick = await worktreeService.cherryPickIntoMain({ projectDir, commitSha: commit.commitSha, expectedBranch: "master" });
  assert.equal(pick.ok, true);

  // Candidate artificielle #2, construite a la main (jamais via
  // cherryPickIntoMain) pour satisfaire EXACTEMENT les memes criteres
  // (meme ligne de provenance, MEME patch-id -- meme chemin de fichier,
  // meme delta de contenu depuis son propre parent) sans etre un second
  // vrai cherry-pick -- prouve que la regle "exactement une candidate"
  // protege bien contre une correspondance artificielle/fortuite, jamais
  // une promotion automatique dans ce cas.
  git(["rm", "-q", "feature.txt"], projectDir);
  git(["commit", "-qm", "retrait temporaire pour fabriquer une seconde candidate"], projectDir);
  fs.writeFileSync(path.join(projectDir, "feature.txt"), "contenu", "utf8");
  git(["add", "feature.txt"], projectDir);
  git(["commit", "-qm", `second commit\n\n(cherry picked from commit ${commit.commitSha})`], projectDir);

  const recovery = await worktreeService.inspectIntegrationRecovery({
    projectDir,
    expectedBranch: "master",
    integrationSourceCommit: commit.commitSha,
    integrationPreHead,
  });
  assert.equal(recovery.ok, false);
  assert.equal(recovery.code, "RECOVERY_AMBIGUOUS_CANDIDATES");
});

test("inspectIntegrationRecovery : notre commit retrouve dans la plage meme suivi d'une autre integration legitime -> recovery reussit quand meme", async (t) => {
  const projectDir = initRepoWithCommit(tempDir("wt-rec-repo-"));
  const integrationPreHead = git(["rev-parse", "HEAD"], projectDir).stdout;
  const wtA = await makeTaskWorktree(projectDir, t);
  const wtB = await makeTaskWorktree(projectDir, t);
  fs.writeFileSync(path.join(wtA.worktreePath, "a.txt"), "contenu A", "utf8");
  fs.writeFileSync(path.join(wtB.worktreePath, "b.txt"), "contenu B", "utf8");
  const commitA = await worktreeService.commitWorktreeChanges({ projectDir, worktreePath: wtA.worktreePath, branchName: wtA.branchName, baseCommit: wtA.baseCommit, taskId: crypto.randomUUID(), worktreesRoot: t.worktreesRoot });
  const commitB = await worktreeService.commitWorktreeChanges({ projectDir, worktreePath: wtB.worktreePath, branchName: wtB.branchName, baseCommit: wtB.baseCommit, taskId: crypto.randomUUID(), worktreesRoot: t.worktreesRoot });
  assert.equal(commitA.ok, true);
  assert.equal(commitB.ok, true);

  // A s'integre (c'est CELUI-LA que le recovery doit retrouver)...
  const pickA = await worktreeService.cherryPickIntoMain({ projectDir, commitSha: commitA.commitSha, expectedBranch: "master" });
  assert.equal(pickA.ok, true);
  // ...puis B s'integre AUSSI, APRES A mais AVANT le crash simule -- HEAD
  // courant n'est donc plus le commit de A, mais celui de B.
  const pickB = await worktreeService.cherryPickIntoMain({ projectDir, commitSha: commitB.commitSha, expectedBranch: "master" });
  assert.equal(pickB.ok, true);
  assert.notEqual(pickB.newHead, pickA.newHead);

  const recovery = await worktreeService.inspectIntegrationRecovery({
    projectDir,
    expectedBranch: "master",
    integrationSourceCommit: commitA.commitSha,
    integrationPreHead,
  });
  assert.equal(recovery.ok, true);
  assert.equal(recovery.found, true);
  assert.equal(recovery.commitSha, pickA.newHead, "doit retrouver A precisement, pas HEAD (qui est desormais B)");
});
