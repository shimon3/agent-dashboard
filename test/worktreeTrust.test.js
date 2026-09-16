// test/worktreeTrust.test.js — SEC-P0.6B : tests de la primitive
// orchestrator/worktreeService.js:validateWorktreeTrust elle-meme (aucun
// teamService ici — voir test/worktreeTrustIntegration.test.js pour le
// dispatch bout-en-bout via un vrai service). Aucun appel Claude/Codex,
// aucune authentification provider, aucun reseau : uniquement de vrais
// depots Git temporaires locaux (le binaire `git`), memes garanties que
// test/worktreeService.test.js.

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

function initRepoWithCommit(dir) {
  git(["init", "-q"], dir);
  git(["config", "user.email", "test@example.com"], dir);
  git(["config", "user.name", "Test"], dir);
  git(["config", "core.autocrlf", "false"], dir);
  fs.writeFileSync(path.join(dir, "README.md"), "hello\n", "utf8");
  git(["add", "."], dir);
  git(["commit", "-q", "-m", "initial"], dir);
  return dir;
}

test.beforeEach((t) => {
  t.worktreesRoot = tempDir("wt-trust-root-");
});

async function makeTaskWorktree(projectDir, worktreesRoot) {
  const result = await worktreeService.createWorktree({
    projectDir,
    projectId: crypto.createHash("sha256").update(crypto.randomUUID()).digest("hex").slice(0, 16),
    runId: crypto.randomUUID(),
    taskId: crypto.randomUUID(),
    worktreesRoot,
  });
  assert.equal(result.ok, true, `creation du worktree de fixture a echoue: ${JSON.stringify(result)}`);
  return result;
}

// --- A. Worktree valide -------------------------------------------------------

test("A. worktree correct + repo correct + branche correcte : PASS", async (t) => {
  const projectDir = initRepoWithCommit(tempDir("wt-trust-project-"));
  const created = await makeTaskWorktree(projectDir, t.worktreesRoot);
  const result = await worktreeService.validateWorktreeTrust({
    projectDir,
    worktreePath: created.worktreePath,
    branchName: created.branchName,
    worktreesRoot: t.worktreesRoot,
  });
  assert.equal(result.ok, true);
});

// --- SEC-P0.6B-FIX1 : branchName invalide ne desactive JAMAIS la verification -
//
// Reproduit precisement le finding CRITICAL de l'audit independant : un
// worktreePath REEL, VALIDE, correctement enregistre (donc qui passerait
// toutes les autres verifications) doit quand meme etre refuse si
// branchName est absente/vide/espaces — jamais un moyen silencieux de
// "sauter" la verification de branche.

test("branchName null + worktreePath par ailleurs valide : REJECT (jamais un skip silencieux)", async (t) => {
  const projectDir = initRepoWithCommit(tempDir("wt-trust-project-"));
  const created = await makeTaskWorktree(projectDir, t.worktreesRoot);
  const result = await worktreeService.validateWorktreeTrust({
    projectDir,
    worktreePath: created.worktreePath, // reellement valide par ailleurs
    branchName: null,
    worktreesRoot: t.worktreesRoot,
  });
  assert.equal(result.ok, false);
  assert.equal(result.code, "BRANCH_NAME_MISSING");
});

test("branchName undefined (champ absent) + worktreePath par ailleurs valide : REJECT", async (t) => {
  const projectDir = initRepoWithCommit(tempDir("wt-trust-project-"));
  const created = await makeTaskWorktree(projectDir, t.worktreesRoot);
  const result = await worktreeService.validateWorktreeTrust({
    projectDir,
    worktreePath: created.worktreePath,
    // branchName volontairement omise (undefined)
    worktreesRoot: t.worktreesRoot,
  });
  assert.equal(result.ok, false);
  assert.equal(result.code, "BRANCH_NAME_MISSING");
});

test("branchName chaine vide + worktreePath par ailleurs valide : REJECT", async (t) => {
  const projectDir = initRepoWithCommit(tempDir("wt-trust-project-"));
  const created = await makeTaskWorktree(projectDir, t.worktreesRoot);
  const result = await worktreeService.validateWorktreeTrust({
    projectDir,
    worktreePath: created.worktreePath,
    branchName: "",
    worktreesRoot: t.worktreesRoot,
  });
  assert.equal(result.ok, false);
  assert.equal(result.code, "BRANCH_NAME_MISSING");
});

test("branchName uniquement des espaces + worktreePath par ailleurs valide : REJECT", async (t) => {
  const projectDir = initRepoWithCommit(tempDir("wt-trust-project-"));
  const created = await makeTaskWorktree(projectDir, t.worktreesRoot);
  const result = await worktreeService.validateWorktreeTrust({
    projectDir,
    worktreePath: created.worktreePath,
    branchName: "   ",
    worktreesRoot: t.worktreesRoot,
  });
  assert.equal(result.ok, false);
  assert.equal(result.code, "BRANCH_NAME_MISSING");
});

test("branchName correcte + worktreePath valide : PASS (non-regression)", async (t) => {
  const projectDir = initRepoWithCommit(tempDir("wt-trust-project-"));
  const created = await makeTaskWorktree(projectDir, t.worktreesRoot);
  const result = await worktreeService.validateWorktreeTrust({
    projectDir,
    worktreePath: created.worktreePath,
    branchName: created.branchName,
    worktreesRoot: t.worktreesRoot,
  });
  assert.equal(result.ok, true);
});

test("branchName non vide mais INCORRECTE + worktreePath valide : REJECT (UNEXPECTED_BRANCH, non-regression)", async (t) => {
  const projectDir = initRepoWithCommit(tempDir("wt-trust-project-"));
  const created = await makeTaskWorktree(projectDir, t.worktreesRoot);
  const result = await worktreeService.validateWorktreeTrust({
    projectDir,
    worktreePath: created.worktreePath,
    branchName: "agent-dashboard/ffffffff/00000000",
    worktreesRoot: t.worktreesRoot,
  });
  assert.equal(result.ok, false);
  assert.equal(result.code, "UNEXPECTED_BRANCH");
});

// --- B. Main project root (scenario critique) ---------------------------------

test("B. task.worktreePath === project root : FAIL CLOSED, WORKTREE_EQUALS_PROJECT_ROOT", async (t) => {
  const projectDir = initRepoWithCommit(tempDir("wt-trust-project-"));
  const result = await worktreeService.validateWorktreeTrust({
    projectDir,
    worktreePath: projectDir,
    branchName: "agent-dashboard/aaaaaaaa/bbbbbbbb",
    worktreesRoot: t.worktreesRoot,
  });
  assert.equal(result.ok, false);
  assert.equal(result.code, "WORKTREE_EQUALS_PROJECT_ROOT");
});

// --- I. Alias canonique du project root (".." ) --------------------------------

test("I. representation alternative du project root via '..' : reconnue comme le meme dossier, refusee", async (t) => {
  const projectDir = initRepoWithCommit(tempDir("wt-trust-project-"));
  // path.join() normalise deja ".." en interne (le resultat serait
  // identique a projectDir avant meme d'atteindre le code teste) : on
  // construit ici une chaine brute NON normalisee par simple concatenation,
  // pour prouver que la canonicalisation a bien lieu DANS validateWorktreeTrust
  // lui-meme, pas seulement grace a path.join en amont du test.
  const alias = `${projectDir}${path.sep}..${path.sep}${path.basename(projectDir)}`;
  assert.notEqual(alias, projectDir); // preuve que la chaine brute differe reellement
  const result = await worktreeService.validateWorktreeTrust({
    projectDir,
    worktreePath: alias,
    branchName: "agent-dashboard/aaaaaaaa/bbbbbbbb",
    worktreesRoot: t.worktreesRoot,
  });
  assert.equal(result.ok, false);
  assert.equal(result.code, "WORKTREE_EQUALS_PROJECT_ROOT");
});

// --- C. Worktree manquant ------------------------------------------------------

test("C. chemin inexistant : FAIL CLOSED", async (t) => {
  const projectDir = initRepoWithCommit(tempDir("wt-trust-project-"));
  const neverCreated = path.join(t.worktreesRoot, "p1", "aaaaaaaa", "bbbbbbbb");
  const result = await worktreeService.validateWorktreeTrust({
    projectDir,
    worktreePath: neverCreated,
    branchName: "agent-dashboard/aaaaaaaa/bbbbbbbb",
    worktreesRoot: t.worktreesRoot,
  });
  assert.equal(result.ok, false);
});

test("C-bis. worktree enregistre par Git mais supprime du disque (sans 'git worktree remove') : FAIL CLOSED", async (t) => {
  const projectDir = initRepoWithCommit(tempDir("wt-trust-project-"));
  const created = await makeTaskWorktree(projectDir, t.worktreesRoot);
  fs.rmSync(created.worktreePath, { recursive: true, force: true }); // jamais "git worktree remove" : Git le liste encore
  const result = await worktreeService.validateWorktreeTrust({
    projectDir,
    worktreePath: created.worktreePath,
    branchName: created.branchName,
    worktreesRoot: t.worktreesRoot,
  });
  assert.equal(result.ok, false);
  assert.equal(result.code, "WORKTREE_MISSING_ON_DISK");
});

// --- D. Depot different --------------------------------------------------------

test("D. chemin Git valide mais appartenant a un AUTRE repository : FAIL CLOSED", async (t) => {
  const projectA = initRepoWithCommit(tempDir("wt-trust-project-a-"));
  const projectB = initRepoWithCommit(tempDir("wt-trust-project-b-"));
  const createdInA = await makeTaskWorktree(projectA, t.worktreesRoot);
  // Le meme chemin de worktree (reel, enregistre pour A) est presente comme
  // s'il appartenait a B : "git worktree list" execute depuis B ne le
  // reconnait jamais comme un de SES worktrees.
  const result = await worktreeService.validateWorktreeTrust({
    projectDir: projectB,
    worktreePath: createdInA.worktreePath,
    branchName: createdInA.branchName,
    worktreesRoot: t.worktreesRoot,
  });
  assert.equal(result.ok, false);
  assert.equal(result.code, "NOT_A_REGISTERED_WORKTREE");
});

// --- E. Mauvaise branche --------------------------------------------------------

test("E. worktree valide mais branche checkoutee differente de task.branchName : FAIL CLOSED", async (t) => {
  const projectDir = initRepoWithCommit(tempDir("wt-trust-project-"));
  const created = await makeTaskWorktree(projectDir, t.worktreesRoot);
  const result = await worktreeService.validateWorktreeTrust({
    projectDir,
    worktreePath: created.worktreePath,
    branchName: "agent-dashboard/ffffffff/00000000", // jamais la branche reellement checkoutee
    worktreesRoot: t.worktreesRoot,
  });
  assert.equal(result.ok, false);
  assert.equal(result.code, "UNEXPECTED_BRANCH");
});

// --- J. Worktree Git-valide mais pas celui autorise pour CETTE tache ----------

test("J. worktree reellement enregistre du BON repo, mais pas celui de la tache (branche d'une AUTRE tache) : FAIL CLOSED", async (t) => {
  const projectDir = initRepoWithCommit(tempDir("wt-trust-project-"));
  const createdA = await makeTaskWorktree(projectDir, t.worktreesRoot);
  const createdB = await makeTaskWorktree(projectDir, t.worktreesRoot);
  // Le chemin EST un vrai worktree enregistre de CE repo (createdB) — mais
  // on attend la branche de la tache A : jamais suffisant que Git reconnaisse
  // simplement "un" worktree du bon repo, il doit correspondre a CETTE tache.
  const result = await worktreeService.validateWorktreeTrust({
    projectDir,
    worktreePath: createdB.worktreePath,
    branchName: createdA.branchName,
    worktreesRoot: t.worktreesRoot,
  });
  assert.equal(result.ok, false);
  assert.equal(result.code, "UNEXPECTED_BRANCH");
});

// --- Confinement / canonicalisation (complements) ------------------------------

test("chemin hors de worktreesRoot (ni le project root, ni un worktree enregistre) : FAIL CLOSED", async (t) => {
  const projectDir = initRepoWithCommit(tempDir("wt-trust-project-"));
  const elsewhere = tempDir("wt-trust-elsewhere-");
  const result = await worktreeService.validateWorktreeTrust({
    projectDir,
    worktreePath: elsewhere,
    branchName: "agent-dashboard/aaaaaaaa/bbbbbbbb",
    worktreesRoot: t.worktreesRoot,
  });
  assert.equal(result.ok, false);
  assert.equal(result.code, "PATH_OUTSIDE_ROOT");
});

test("worktreePath absent/vide : refuse explicitement, jamais un fallback silencieux", async (t) => {
  const projectDir = initRepoWithCommit(tempDir("wt-trust-project-"));
  const resultNull = await worktreeService.validateWorktreeTrust({ projectDir, worktreePath: null, worktreesRoot: t.worktreesRoot });
  assert.equal(resultNull.ok, false);
  const resultEmpty = await worktreeService.validateWorktreeTrust({ projectDir, worktreePath: "", worktreesRoot: t.worktreesRoot });
  assert.equal(resultEmpty.ok, false);
});
