// test/worktreeServiceWindowsAlias.test.js — SEC-P1 (CI Windows) : couverture
// dediee de isPathContained() (orchestrator/worktreeService.js) pour la
// classe de bug "alias Windows 8.3" (ex. "RUNNER~1" vs "runneradmin" sur les
// runners GitHub Actions) qui a cause des faux PATH_OUTSIDE_ROOT une fois
// realpathOrSelf() passe a fs.realpathSync.native().
//
// La generation reelle d'un alias 8.3 depend du nom de compte Windows (elle
// ne se declenche que si le nom depasse 8 caracteres) et n'est donc PAS
// reproductible de facon fiable sur toutes les machines (ex. "samue", 5
// caracteres, n'en genere jamais). On reproduit ici le MEME mecanisme
// reel et sans mock : deux chaines textuellement differentes designant le
// MEME repertoire sur disque, via une divergence de CASSE plutot qu'un alias
// 8.3 — NTFS et fs.realpathSync.native() sont insensibles a la casse et
// renvoient la forme canonique stockee sur disque, exactement comme ils
// renvoient la forme longue pour un alias 8.3. Verifie empiriquement (voir
// diagnostic CI) : fs.realpathSync.native(dir.toUpperCase()) === forme
// canonique reelle de `dir`, sur cette machine comme sur les runners CI.
//
// Aucun mock de fs/realpath : uniquement de vrais dossiers et un vrai depot
// Git temporaire (meme garantie que le reste de la suite), isoles sous
// os.tmpdir() — jamais sous ~/.agent-dashboard reel (voir defaultWorktreesRoot
// dans orchestrator/worktreeService.js, jamais appele ici : worktreesRoot est
// toujours fourni explicitement).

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

function randomProjectId() {
  return crypto.createHash("sha256").update(crypto.randomUUID()).digest("hex").slice(0, 16);
}

// Racine reelle, puis forme "alias" (meme repertoire reel, chaine textuelle
// differente) — c'est cette forme "alias" qui est passee comme worktreesRoot,
// exactement comme os.tmpdir() renvoie une forme courte 8.3 sur un runner
// dont le compte depasse 8 caracteres.
function aliasedRoot(prefix) {
  const real = tempDir(prefix);
  return { real, alias: real.toUpperCase() };
}

test.beforeEach((t) => {
  t.projectDir = initRepoWithCommit(tempDir("wt-alias-project-"));
});

// --- 1. Racine sous forme "8.3"/alias, cible sous cette meme racine --------

test("buildWorktreePath : worktreesRoot fourni sous une forme alias (8.3-like) reste contenu -> ok", () => {
  const { real, alias } = aliasedRoot("wt-alias-root-");
  const result = worktreeService.buildWorktreePath({
    worktreesRoot: alias,
    projectId: randomProjectId(),
    runId: crypto.randomUUID(),
    taskId: crypto.randomUUID(),
  });
  assert.equal(result.ok, true, `attendu ok:true, recu: ${JSON.stringify(result)}`);
  assert.ok(result.code !== "PATH_OUTSIDE_ROOT");
  assert.ok(result.path.startsWith(fs.realpathSync.native(real) + path.sep));
});

test("createWorktree : worktreesRoot sous forme alias -> creation reelle reussie (non-regression PATH_OUTSIDE_ROOT)", async (t) => {
  const { alias } = aliasedRoot("wt-alias-root-");
  const created = await worktreeService.createWorktree({
    projectDir: t.projectDir,
    projectId: randomProjectId(),
    runId: crypto.randomUUID(),
    taskId: crypto.randomUUID(),
    worktreesRoot: alias,
  });
  assert.equal(created.ok, true, `creation refusee: ${JSON.stringify(created)}`);
  assert.ok(fs.existsSync(created.worktreePath));
});

// --- 6. Cible qui n'existe pas encore au moment du controle -----------------

test("buildWorktreePath : la cible renvoyee n'existe pas encore sur disque (controle avant creation)", () => {
  const { alias } = aliasedRoot("wt-alias-root-");
  const result = worktreeService.buildWorktreePath({
    worktreesRoot: alias,
    projectId: randomProjectId(),
    runId: crypto.randomUUID(),
    taskId: crypto.randomUUID(),
  });
  assert.equal(result.ok, true);
  assert.equal(fs.existsSync(result.path), false, "la cible ne doit pas exister avant git worktree add");
});

// --- 2. Repertoire reellement exterieur -------------------------------------

test("buildWorktreePath (via removeWorktree) : repertoire reellement exterieur a la racine -> PATH_OUTSIDE_ROOT, meme avec une racine alias", async (t) => {
  const { alias } = aliasedRoot("wt-alias-root-");
  const outside = tempDir("wt-alias-outside-");

  const result = await worktreeService.removeWorktree({
    projectDir: t.projectDir,
    worktreePath: outside,
    worktreesRoot: alias,
  });
  assert.equal(result.ok, false);
  assert.equal(result.code, "PATH_OUTSIDE_ROOT");
});

// --- 3. Prefixe partiellement ressemblant -----------------------------------

test("buildWorktreePath (via removeWorktree) : prefixe partiellement ressemblant (dossier voisin, pas un sous-dossier) -> PATH_OUTSIDE_ROOT", async (t) => {
  const real = tempDir("wt-alias-root-prefix-");
  const alias = real.toUpperCase();
  // Un voisin dont le NOM commence par les memes caracteres que `real`, mais
  // qui n'est PAS un sous-dossier de `real` (pas de path.sep entre les deux) :
  // le controle ne doit jamais le traiter comme contenu dans la racine.
  const neighbour = `${real}-neighbour-${crypto.randomBytes(4).toString("hex")}`;
  fs.mkdirSync(neighbour, { recursive: true });

  const result = await worktreeService.removeWorktree({
    projectDir: t.projectDir,
    worktreePath: neighbour,
    worktreesRoot: alias,
  });
  assert.equal(result.ok, false);
  assert.equal(result.code, "PATH_OUTSIDE_ROOT");
});

// --- 4. Traversee avec '..' --------------------------------------------------

test("buildWorktreePath (via removeWorktree) : traversee via '..' a partir d'une racine alias -> PATH_OUTSIDE_ROOT (jamais contourne par la retraduction de prefixe)", async (t) => {
  const { alias } = aliasedRoot("wt-alias-root-");
  const outside = tempDir("wt-alias-outside-");
  const traversal = path.join(alias, "..", "..", path.basename(outside));

  const result = await worktreeService.removeWorktree({
    projectDir: t.projectDir,
    worktreePath: traversal,
    worktreesRoot: alias,
  });
  assert.equal(result.ok, false);
  assert.equal(result.code, "PATH_OUTSIDE_ROOT");
});

test(
  "buildWorktreePath (via removeWorktree) : un chemin sur un autre volume Windows reste PATH_OUTSIDE_ROOT",
  { skip: process.platform === "win32" ? false : "test specifique aux volumes Windows" },
  async (t) => {
    const { alias } = aliasedRoot("wt-alias-root-");
    const rootDrive = path.parse(alias).root.slice(0, 1).toUpperCase();
    const otherDrive = rootDrive === "Z" ? "Y" : "Z";
    const outside = path.win32.join(`${otherDrive}:\\`, "agent-dashboard-outside", "aaaaaaaa", "11111111", "22222222");

    const result = await worktreeService.removeWorktree({
      projectDir: t.projectDir,
      worktreePath: outside,
      worktreesRoot: alias,
    });
    assert.equal(result.ok, false);
    assert.equal(result.code, "PATH_OUTSIDE_ROOT");
  }
);

// --- 5. Jonction sortant de la racine, racine elle-meme sous forme alias ---

test("buildWorktreePath : jonction Windows intermediaire sortant d'une racine alias -> PATH_ESCAPES_VIA_SYMLINK (jamais masque par la retraduction de prefixe)", (t) => {
  const { real, alias } = aliasedRoot("wt-alias-root-");
  const projectId = randomProjectId();
  const decoy = tempDir("wt-alias-decoy-");
  const junctionPath = path.join(real, projectId);
  try {
    fs.symlinkSync(decoy, junctionPath, "junction");
  } catch (err) {
    t.skip(`jonction Windows non creable dans cet environnement: ${err.message}`);
    return;
  }

  const result = worktreeService.buildWorktreePath({
    worktreesRoot: alias,
    projectId,
    runId: crypto.randomUUID(),
    taskId: crypto.randomUUID(),
  });
  assert.equal(result.ok, false);
  assert.equal(result.code, "PATH_ESCAPES_VIA_SYMLINK");
});

// --- 7. Suppression/inspection d'un worktree enregistre ou non, racine alias -

test("removeWorktree : worktree reellement enregistre par Git, racine fournie sous forme alias -> suppression reussie", async (t) => {
  const { alias } = aliasedRoot("wt-alias-root-");
  const created = await worktreeService.createWorktree({
    projectDir: t.projectDir,
    projectId: randomProjectId(),
    runId: crypto.randomUUID(),
    taskId: crypto.randomUUID(),
    worktreesRoot: alias,
  });
  assert.equal(created.ok, true);

  const removed = await worktreeService.removeWorktree({
    projectDir: t.projectDir,
    worktreePath: created.worktreePath,
    worktreesRoot: alias,
  });
  assert.equal(removed.ok, true, `suppression refusee: ${JSON.stringify(removed)}`);
  assert.equal(fs.existsSync(created.worktreePath), false);
});

test("removeWorktree : chemin sous la racine alias mais jamais enregistre par Git -> NOT_A_REGISTERED_WORKTREE (jamais PATH_OUTSIDE_ROOT)", async (t) => {
  const { real, alias } = aliasedRoot("wt-alias-root-");
  const fakePath = path.join(real, "aaaaaaaaaaaaaaaa", "11111111", "22222222");
  fs.mkdirSync(fakePath, { recursive: true });

  const result = await worktreeService.removeWorktree({
    projectDir: t.projectDir,
    worktreePath: fakePath,
    worktreesRoot: alias,
  });
  assert.equal(result.ok, false);
  assert.equal(result.code, "NOT_A_REGISTERED_WORKTREE");
  assert.ok(fs.existsSync(fakePath), "un chemin non reconnu par git ne doit jamais etre supprime");
});

test("inspectTaskWorktreeGitState : worktree reellement enregistre, racine fournie sous forme alias -> registration reconnue (jamais PATH_OUTSIDE_ROOT ni NOT_A_REGISTERED_WORKTREE)", async (t) => {
  const { alias } = aliasedRoot("wt-alias-root-");
  const created = await worktreeService.createWorktree({
    projectDir: t.projectDir,
    projectId: randomProjectId(),
    runId: crypto.randomUUID(),
    taskId: crypto.randomUUID(),
    worktreesRoot: alias,
  });
  assert.equal(created.ok, true);

  const state = await worktreeService.inspectTaskWorktreeGitState({
    projectDir: t.projectDir,
    worktreePath: created.worktreePath,
    branchName: created.branchName,
    baseCommit: created.baseCommit,
    worktreesRoot: alias,
    skipStatus: true,
  });
  assert.equal(state.ok, true, `attendu ok:true, recu: ${JSON.stringify(state)}`);
});

test("inspectTaskWorktreeGitState : chemin sous la racine alias mais jamais enregistre -> NOT_A_REGISTERED_WORKTREE", async (t) => {
  const { real, alias } = aliasedRoot("wt-alias-root-");
  const fakePath = path.join(real, "aaaaaaaaaaaaaaaa", "11111111", "22222222");
  fs.mkdirSync(fakePath, { recursive: true });

  const state = await worktreeService.inspectTaskWorktreeGitState({
    projectDir: t.projectDir,
    worktreePath: fakePath,
    branchName: "agent-dashboard/11111111/22222222",
    baseCommit: git(["rev-parse", "HEAD"], t.projectDir).stdout,
    worktreesRoot: alias,
    skipStatus: true,
  });
  assert.equal(state.ok, false);
  assert.equal(state.code, "NOT_A_REGISTERED_WORKTREE");
  assert.ok(fs.existsSync(fakePath), "un chemin non reconnu par git ne doit jamais etre supprime");
});
