// test/commitWorktreeChangesTrust.test.js — SEC-P0.6B-FIX2 : tests DIRECTS
// contre orchestrator/worktreeService.js:commitWorktreeChanges lui-meme —
// jamais via teamService, jamais via canIntegrateTask (voir
// test/integrationTrustIntegration.test.js pour le bout-en-bout). Prouve que
// commitWorktreeChanges reste FAIL-CLOSED meme appelee directement, sans
// aucune dependance sur un appelant qui aurait deja valide quoi que ce soit.
//
// Aucun appel Claude/Codex, aucune authentification provider, aucun reseau :
// uniquement de vrais depots Git temporaires locaux, memes garanties que
// test/worktreeTrust.test.js.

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
  t.worktreesRoot = tempDir("commit-trust-root-");
});

async function makeTaskWorktree(projectDir, worktreesRoot, { withChange = true } = {}) {
  const result = await worktreeService.createWorktree({
    projectDir,
    projectId: crypto.createHash("sha256").update(crypto.randomUUID()).digest("hex").slice(0, 16),
    runId: crypto.randomUUID(),
    taskId: crypto.randomUUID(),
    worktreesRoot,
  });
  assert.equal(result.ok, true, `creation du worktree de fixture a echoue: ${JSON.stringify(result)}`);
  if (withChange) {
    fs.writeFileSync(path.join(result.worktreePath, "change.txt"), "contenu reel\n", "utf8");
  }
  return result;
}

function worktreeHead(dir) {
  return git(["rev-parse", "HEAD"], dir).stdout;
}

// --- 1-4. branchName invalide : REJECT, aucun commit cree --------------------

for (const [label, branchName] of [
  ["1. branchName null", null],
  ["2. branchName undefined", undefined],
  ["3. branchName vide (\"\")", ""],
  ["4. branchName espaces uniquement (\"   \")", "   "],
]) {
  test(`${label} : commitWorktreeChanges REJECT, aucun commit cree`, async (t) => {
    const projectDir = initRepoWithCommit(tempDir("commit-trust-project-"));
    const wt = await makeTaskWorktree(projectDir, t.worktreesRoot);
    const before = worktreeHead(wt.worktreePath);

    const args = { projectDir, worktreePath: wt.worktreePath, baseCommit: wt.baseCommit, taskId: crypto.randomUUID(), worktreesRoot: t.worktreesRoot };
    if (!label.includes("undefined")) args.branchName = branchName;
    const result = await worktreeService.commitWorktreeChanges(args);

    assert.equal(result.ok, false);
    assert.equal(result.code, "BRANCH_NAME_MISSING");
    assert.equal(worktreeHead(wt.worktreePath), before, "aucun commit cree dans le worktree");
  });
}

// --- 5. Worktree d'une AUTRE tache + branchName manquante ---------------------

test("5. worktree d'une AUTRE tache (reel, distinct) + branchName manquante : REJECT, aucun commit cree", async (t) => {
  const projectDir = initRepoWithCommit(tempDir("commit-trust-project-"));
  // wtOwner : le worktree REEL d'une autre tache legitime.
  const wtOwner = await makeTaskWorktree(projectDir, t.worktreesRoot);
  const before = worktreeHead(wtOwner.worktreePath);

  const result = await worktreeService.commitWorktreeChanges({
    projectDir,
    worktreePath: wtOwner.worktreePath, // une tache C tente de reutiliser le worktree de wtOwner
    branchName: null,
    baseCommit: wtOwner.baseCommit,
    taskId: crypto.randomUUID(),
    worktreesRoot: t.worktreesRoot,
  });

  assert.equal(result.ok, false);
  assert.equal(result.code, "BRANCH_NAME_MISSING");
  assert.equal(worktreeHead(wtOwner.worktreePath), before, "le worktree de la tache proprietaire n'est jamais modifie");
});

// --- 6. Worktree enregistre, mauvaise branche non vide ------------------------

test("6. worktree valide, branchName non vide mais INCORRECTE : REJECT (UNEXPECTED_BRANCH), aucun commit cree", async (t) => {
  const projectDir = initRepoWithCommit(tempDir("commit-trust-project-"));
  const wt = await makeTaskWorktree(projectDir, t.worktreesRoot);
  const before = worktreeHead(wt.worktreePath);

  const result = await worktreeService.commitWorktreeChanges({
    projectDir,
    worktreePath: wt.worktreePath,
    branchName: "agent-dashboard/ffffffff/00000000",
    baseCommit: wt.baseCommit,
    taskId: crypto.randomUUID(),
    worktreesRoot: t.worktreesRoot,
  });

  assert.equal(result.ok, false);
  assert.equal(result.code, "UNEXPECTED_BRANCH");
  assert.equal(worktreeHead(wt.worktreePath), before);
});

// --- 7. Project root -----------------------------------------------------------

test("7. worktreePath === project root : REJECT (WORKTREE_EQUALS_PROJECT_ROOT), aucun commit cree, main jamais touche", async (t) => {
  const projectDir = initRepoWithCommit(tempDir("commit-trust-project-"));
  const mainHeadBefore = worktreeHead(projectDir);

  const result = await worktreeService.commitWorktreeChanges({
    projectDir,
    worktreePath: projectDir,
    branchName: "agent-dashboard/aaaaaaaa/bbbbbbbb",
    baseCommit: mainHeadBefore,
    taskId: crypto.randomUUID(),
    worktreesRoot: t.worktreesRoot,
  });

  assert.equal(result.ok, false);
  assert.equal(result.code, "WORKTREE_EQUALS_PROJECT_ROOT");
  assert.equal(worktreeHead(projectDir), mainHeadBefore, "le depot principal (project root) n'est jamais touche");
});

// --- 8. Worktree hors de worktreesRoot -----------------------------------------

test("8. chemin hors de worktreesRoot : REJECT, aucun commit cree", async (t) => {
  const projectDir = initRepoWithCommit(tempDir("commit-trust-project-"));
  const elsewhere = tempDir("commit-trust-elsewhere-");
  fs.writeFileSync(path.join(elsewhere, "innocuous.txt"), "x\n", "utf8");

  const result = await worktreeService.commitWorktreeChanges({
    projectDir,
    worktreePath: elsewhere,
    branchName: "agent-dashboard/aaaaaaaa/bbbbbbbb",
    baseCommit: "0".repeat(40),
    taskId: crypto.randomUUID(),
    worktreesRoot: t.worktreesRoot,
  });

  assert.equal(result.ok, false);
  assert.equal(result.code, "PATH_OUTSIDE_ROOT");
});

// --- 9. Worktree d'un AUTRE repository -----------------------------------------

test("9. worktree reel mais appartenant a un AUTRE repository : REJECT, aucun commit cree", async (t) => {
  const projectA = initRepoWithCommit(tempDir("commit-trust-project-a-"));
  const projectB = initRepoWithCommit(tempDir("commit-trust-project-b-"));
  const wtA = await makeTaskWorktree(projectA, t.worktreesRoot);
  const before = worktreeHead(wtA.worktreePath);

  const result = await worktreeService.commitWorktreeChanges({
    projectDir: projectB, // le mauvais depot principal
    worktreePath: wtA.worktreePath,
    branchName: wtA.branchName,
    baseCommit: wtA.baseCommit,
    taskId: crypto.randomUUID(),
    worktreesRoot: t.worktreesRoot,
  });

  assert.equal(result.ok, false);
  assert.equal(result.code, "NOT_A_REGISTERED_WORKTREE");
  assert.equal(worktreeHead(wtA.worktreePath), before);
});

// --- 10. Worktree correct + branchName correcte : accepte (non-regression) ---

test("10. worktree gere valide, branche exactement attendue : commit REELLEMENT cree", async (t) => {
  const projectDir = initRepoWithCommit(tempDir("commit-trust-project-"));
  const wt = await makeTaskWorktree(projectDir, t.worktreesRoot);
  const before = worktreeHead(wt.worktreePath);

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
  assert.ok(result.commitSha);
  assert.notEqual(worktreeHead(wt.worktreePath), before, "un commit reel a bien ete cree");
});
