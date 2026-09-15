// orchestrator/worktreeService.js — P1.5A : fondations de l'isolation Git par
// worktree (voir l'audit P1.5). Ce module ne connait NI Claude NI Codex NI
// teamService : il expose uniquement des primitives Git sures, reutilisables
// plus tard (P1.5B/C) pour attacher un worktree a une tache mutante. Rien
// ici n'est branche automatiquement sur l'execution des taches Team.
//
// Regles absolues (voir l'audit) :
//   - AUCUNE commande shell construite par concatenation : toujours
//     spawn("git", [...args tableau...], { shell: false }) via cross-spawn,
//     jamais exec()/shell:true.
//   - AUCUN nom de branche/segment de chemin derive d'un texte LLM (goal,
//     titre de tache, prompt) : uniquement des identifiants generes/valides
//     cote serveur (UUID de run/task deja produits par crypto.randomUUID()).
//   - AUCUN nettoyage Git global (pas de `git worktree prune`, pas de
//     `git gc`) et AUCUNE commande destructive implicite (`reset --hard`,
//     `clean -fd`, `stash`, `checkout` destructif, `branch -D`, `--force`
//     par defaut) : chaque fonction refuse et renvoie une erreur structuree
//     plutot que de forcer.

const fs = require("fs");
const path = require("path");
const os = require("os");
const spawn = require("cross-spawn");

const BRANCH_PREFIX = "agent-dashboard";
// UUID v4 standard (crypto.randomUUID()) : seule forme jamais acceptee pour
// runId/taskId — refuse tout le reste AVANT meme de construire un chemin ou
// un nom de branche (defense en profondeur avec la verification de chemin
// ci-dessous, qui doit de toute facon rester correcte seule).
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// projectId = sha256(...).slice(0,16) (voir teamService.projectIdFor).
const PROJECT_ID_RE = /^[0-9a-f]{16}$/i;
// Segment court derive d'un UUID (voir shortId ci-dessous) : uniquement hex
// minuscule, 6 a 12 caracteres — jamais de texte libre.
const BRANCH_SEGMENT_RE = /^[0-9a-f]{6,12}$/;

function isValidRunOrTaskId(id) {
  return typeof id === "string" && UUID_RE.test(id);
}

function isValidProjectId(id) {
  return typeof id === "string" && PROJECT_ID_RE.test(id);
}

// Prefixe court et stable derive d'un UUID — jamais le texte de la tache.
// 8 caracteres hex (32 bits) : largement suffisant pour eviter toute
// collision pratique a l'echelle d'un seul projet local, tout en gardant des
// chemins de worktree COURTS — voir la note Windows/MAX_PATH plus bas
// (buildWorktreePath) : c'est le choix qui motive cette longueur.
function shortId(id) {
  return id.replace(/-/g, "").slice(0, 8).toLowerCase();
}

// Jamais construit a partir d'un texte LLM : uniquement shortId(runId) et
// shortId(taskId), deja valides plus haut. Voir isValidBranchName ci-dessous
// pour la RE-verification stricte avant toute commande Git, y compris pour
// un nom deja "construit ici" (defense en profondeur : ne jamais faire
// confiance a une valeur, meme la sienne, sans la revalider au point d'usage).
function buildBranchName(runId, taskId) {
  if (!isValidRunOrTaskId(runId) || !isValidRunOrTaskId(taskId)) return null;
  return `${BRANCH_PREFIX}/${shortId(runId)}/${shortId(taskId)}`;
}

function isValidBranchName(name) {
  if (typeof name !== "string") return false;
  const parts = name.split("/");
  if (parts.length !== 3) return false;
  const [prefix, runPart, taskPart] = parts;
  return prefix === BRANCH_PREFIX && BRANCH_SEGMENT_RE.test(runPart) && BRANCH_SEGMENT_RE.test(taskPart);
}

// --- Execution Git structuree (jamais de shell) -----------------------------

function runGit(args, { cwd } = {}) {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn("git", args, { cwd, stdio: ["ignore", "pipe", "pipe"], shell: false });
    } catch (err) {
      resolve({ code: -1, stdout: "", stderr: err.message });
      return;
    }
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => (stdout += d.toString()));
    child.stderr.on("data", (d) => (stderr += d.toString()));
    child.on("close", (code) => resolve({ code, stdout: stdout.trim(), stderr: stderr.trim() }));
    child.on("error", (err) => resolve({ code: -1, stdout, stderr: err.message }));
  });
}

// --- Inspection (jamais de mutation) ----------------------------------------

// Renvoie un etat FACTUEL, jamais une decision — c'est a l'appelant (ici
// createWorktree) de decider quoi bloquer. Aucune commande destructive n'est
// jamais executee ici.
async function inspectRepository(projectDir) {
  if (typeof projectDir !== "string" || !path.isAbsolute(projectDir) || !fs.existsSync(projectDir)) {
    return { isGitRepo: false, reason: "PROJECT_DIR_INVALID" };
  }

  const insideWorkTree = await runGit(["rev-parse", "--is-inside-work-tree"], { cwd: projectDir });
  if (insideWorkTree.code !== 0 || insideWorkTree.stdout !== "true") {
    return { isGitRepo: false };
  }

  const [toplevelRes, gitDirRes, branchRes, headRes, statusRes] = await Promise.all([
    runGit(["rev-parse", "--show-toplevel"], { cwd: projectDir }),
    runGit(["rev-parse", "--git-dir"], { cwd: projectDir }),
    runGit(["symbolic-ref", "-q", "--short", "HEAD"], { cwd: projectDir }),
    runGit(["rev-parse", "HEAD"], { cwd: projectDir }),
    runGit(["status", "--porcelain=v1"], { cwd: projectDir }),
  ]);

  const gitDir = gitDirRes.code === 0 ? path.resolve(projectDir, gitDirRes.stdout) : null;
  const detached = branchRes.code !== 0; // pas de ref symbolique -> HEAD detache
  const branch = detached ? null : branchRes.stdout;
  const head = headRes.code === 0 && headRes.stdout ? headRes.stdout : null;

  const statusLines = statusRes.code === 0 ? statusRes.stdout.split("\n").filter(Boolean) : [];
  const dirty = statusLines.some((l) => !l.startsWith("??"));
  const hasUntracked = statusLines.some((l) => l.startsWith("??"));

  // Marqueurs de fichiers standards de Git (pas une commande a part) :
  // presents des qu'un merge/rebase est en cours, quel que soit l'etat du
  // working tree par ailleurs.
  let mergeInProgress = false;
  let rebaseInProgress = false;
  if (gitDir) {
    mergeInProgress = fs.existsSync(path.join(gitDir, "MERGE_HEAD"));
    rebaseInProgress = fs.existsSync(path.join(gitDir, "rebase-merge")) || fs.existsSync(path.join(gitDir, "rebase-apply"));
  }

  return {
    isGitRepo: true,
    toplevel: toplevelRes.code === 0 ? toplevelRes.stdout : null,
    gitDir,
    head,
    branch,
    detached,
    dirty,
    hasUntracked,
    mergeInProgress,
    rebaseInProgress,
  };
}

// Decision (jamais dans inspectRepository, qui reste STRICTEMENT lecture
// seule et neutre) : c'est ICI, et ICI SEULEMENT, qu'un etat factuel devient
// un refus. checkSupport() et createWorktree() partagent cette MEME
// fonction, pour ne jamais pouvoir diverger l'un de l'autre.
//
// Un worktree cree automatiquement doit repartir d'un etat SANS AMBIGUITE :
//   - HEAD detache : le futur P1.5B (integration) a besoin d'une branche
//     principale clairement identifiable pour raisonner dessus — un HEAD
//     detache n'en fournit aucune, meme si Git sait techniquement creer un
//     worktree depuis ce commit.
//   - Working tree dirty (fichiers suivis modifies OU fichiers non suivis) :
//     un worktree cree depuis HEAD ne contient QUE l'etat commite (A). Si
//     l'utilisateur a des modifications locales non commitees (B), l'agent
//     travaillerait sur un etat different de celui que l'utilisateur
//     considere comme son projet actuel — jamais de stash/commit/reset/clean
//     automatique pour "regler" ca a sa place, juste un refus explicite.
// L'ordre des verifications privilegie la cause la plus specifique/utile a
// afficher (ex: un rebase EN COURS detache aussi HEAD — signaler
// REBASE_IN_PROGRESS est plus actionnable que DETACHED_HEAD dans ce cas).
function evaluateCreateSupport(info) {
  if (!info.isGitRepo) return { supported: false, reason: "NOT_GIT_REPOSITORY" };
  if (!info.head) return { supported: false, reason: "NO_HEAD_COMMIT" };
  if (info.mergeInProgress) return { supported: false, reason: "MERGE_IN_PROGRESS" };
  if (info.rebaseInProgress) return { supported: false, reason: "REBASE_IN_PROGRESS" };
  if (info.detached) return { supported: false, reason: "DETACHED_HEAD" };
  // Untracked compte comme dirty ici (voir le principe ci-dessus : l'agent
  // ne doit jamais travailler sur un sous-ensemble de "ce que l'utilisateur
  // considere comme son projet actuel") — inspectRepository, elle, continue
  // de distinguer precisement dirty/hasUntracked pour tout autre usage.
  if (info.dirty || info.hasUntracked) return { supported: false, reason: "WORKTREE_DIRTY" };
  return { supported: true };
}

// Verification legere que l'appelant peut faire AVANT de tenter quoi que ce
// soit (ex: griser un bouton) — createWorktree re-verifie de toute facon tout
// integralement, jamais confiance a un appel externe non revalide.
async function checkSupport(projectDir) {
  const info = await inspectRepository(projectDir);
  return evaluateCreateSupport(info);
}

// --- Racine des worktrees + confinement des chemins -------------------------
//
// ~/.agent-dashboard/worktrees/<projectId>/<runShort>/<taskShort>/ — meme
// dossier de base que persistence.js/usage-tracker.js/workspaceService.js
// (deja etabli, deja dans le profil utilisateur, jamais dans le dossier de
// projet lui-meme).
//
// Note Windows/MAX_PATH (verifiee explicitement, pas supposee) : un chemin
// du type
//   C:\Users\<user>\.agent-dashboard\worktrees\<16 hex>\<8 hex>\<8 hex>\
// fait deja ~70-90 caracteres selon la longueur du nom d'utilisateur, AVANT
// meme le contenu reel du projet copie dedans par Git. Avec un run/task id
// COMPLET (36 caracteres, x2), on depasserait vite les 260 caracteres
// (limite MAX_PATH par defaut sur Windows, sans LongPathsEnabled) des que le
// projet contient des chemins de fichiers moyennement profonds — c'est POUR
// CA que buildWorktreePath n'utilise JAMAIS l'UUID complet, seulement
// shortId() (8 caracteres hex). Ce n'est pas qu'une question de lisibilite :
// c'est une contrainte Windows reelle qui a guide ce choix.
function defaultWorktreesRoot() {
  return path.join(os.homedir(), ".agent-dashboard", "worktrees");
}

function realpathOrSelf(p) {
  try {
    return fs.realpathSync(p);
  } catch {
    return null;
  }
}

function deepestExistingAncestor(p) {
  let current = p;
  for (;;) {
    if (fs.existsSync(current)) return current;
    const parent = path.dirname(current);
    if (parent === current) return current; // racine du systeme de fichiers atteinte
    current = parent;
  }
}

// Cree la racine si absente (dossier entierement controle par Agent
// Dashboard, jamais par un chemin venu de l'exterieur) puis renvoie sa forme
// REELLE (symlinks/jonctions resolus) — base de toute comparaison de
// confinement ci-dessous.
function ensureRoot(root) {
  fs.mkdirSync(root, { recursive: true });
  return realpathOrSelf(root) || path.resolve(root);
}

// Verifie qu'un chemin cible (deja construit, potentiellement inexistant)
// reste reellement sous la racine — deux passes :
//  1. Textuelle (path.resolve resout deja les ".." avant comparaison) :
//     rejette tout traversal simple.
//  2. Reelle (fs.realpathSync du plus profond ANCETRE EXISTANT) : rejette un
//     segment intermediaire qui aurait ete remplace par un symlink/jonction
//     Windows pointant hors de la racine, meme si la partie qui n'existe pas
//     encore semble textuellement correcte.
function isPathContained(realRoot, targetPath) {
  const resolvedRoot = path.resolve(realRoot);
  const resolvedTarget = path.resolve(targetPath);
  if (resolvedTarget !== resolvedRoot && !resolvedTarget.startsWith(resolvedRoot + path.sep)) {
    return { ok: false, code: "PATH_OUTSIDE_ROOT" };
  }
  const existingAncestor = deepestExistingAncestor(resolvedTarget);
  const realAncestor = realpathOrSelf(existingAncestor);
  if (realAncestor && realAncestor !== resolvedRoot && !realAncestor.startsWith(resolvedRoot + path.sep)) {
    return { ok: false, code: "PATH_ESCAPES_VIA_SYMLINK" };
  }
  return { ok: true, path: resolvedTarget };
}

// Construit ET valide le chemin d'un worktree a partir d'identifiants deja
// verifies (projectId/runId/taskId) — jamais a partir d'un chemin fourni tel
// quel par l'appelant.
function buildWorktreePath({ worktreesRoot, projectId, runId, taskId }) {
  if (!isValidProjectId(projectId)) return { ok: false, code: "INVALID_PROJECT_ID" };
  if (!isValidRunOrTaskId(runId)) return { ok: false, code: "INVALID_RUN_ID" };
  if (!isValidRunOrTaskId(taskId)) return { ok: false, code: "INVALID_TASK_ID" };

  const root = worktreesRoot || defaultWorktreesRoot();
  const realRoot = ensureRoot(root);
  const target = path.join(root, projectId, shortId(runId), shortId(taskId));
  return isPathContained(realRoot, target);
}

// --- Creation ----------------------------------------------------------------
//
// Preconditions bloquantes, TOUTES requises pour une creation automatique
// (voir evaluateCreateSupport ci-dessus, partagee avec checkSupport — jamais
// deux logiques separees qui pourraient diverger) : repo Git valide, un
// commit HEAD resoluble, aucun merge/rebase en cours, HEAD attache a une
// branche (pas detache), working tree propre (aucune modification suivie NI
// aucun fichier non suivi). Refuser sur dirty/detached est un choix
// DELIBEREMENT plus strict que ce que Git permettrait techniquement (un
// `git worktree add` depuis un commit explicite fonctionnerait meme detache
// ou avec un principal dirty) — voir le commentaire de evaluateCreateSupport
// pour le raisonnement complet. Aucune consequence sur inspectRepository,
// qui continue de rapporter l'etat reel sans jamais rien refuser elle-meme.
async function createWorktree({ projectDir, projectId, runId, taskId, worktreesRoot }) {
  if (!isValidProjectId(projectId)) return { ok: false, code: "INVALID_PROJECT_ID" };
  if (!isValidRunOrTaskId(runId)) return { ok: false, code: "INVALID_RUN_ID" };
  if (!isValidRunOrTaskId(taskId)) return { ok: false, code: "INVALID_TASK_ID" };

  const info = await inspectRepository(projectDir);
  const support = evaluateCreateSupport(info);
  if (!support.supported) return { ok: false, code: support.reason };

  const branchName = buildBranchName(runId, taskId);
  if (!branchName || !isValidBranchName(branchName)) return { ok: false, code: "INVALID_BRANCH_NAME" };

  const pathCheck = buildWorktreePath({ worktreesRoot, projectId, runId, taskId });
  if (!pathCheck.ok) return pathCheck;
  const worktreePath = pathCheck.path;

  if (fs.existsSync(worktreePath)) return { ok: false, code: "WORKTREE_PATH_EXISTS" };

  const branchExists = await runGit(["show-ref", "--verify", "--quiet", `refs/heads/${branchName}`], { cwd: projectDir });
  if (branchExists.code === 0) return { ok: false, code: "BRANCH_EXISTS" };

  // Cree uniquement le PARENT du worktree (ex: .../worktrees/<projectId>/<runShort>/)
  // — le dossier final est cree par `git worktree add` lui-meme, jamais par nous.
  fs.mkdirSync(path.dirname(worktreePath), { recursive: true });

  // Commit explicite (info.head), jamais le symbole "HEAD" : reproductible
  // et independant d'un changement de HEAD survenant entre l'inspection et
  // cet appel (fenetre courte, mais autant etre precis).
  const addRes = await runGit(["worktree", "add", "-b", branchName, worktreePath, info.head], { cwd: projectDir });
  if (addRes.code !== 0) {
    // Aucune tentative de nettoyage automatique ici (voir l'entete du
    // fichier) : ni le worktree principal ni un nettoyage Git global ne sont
    // jamais touches sur un echec. Un dossier partiel eventuel reste tel
    // quel, signale dans l'erreur — a traiter explicitement par l'appelant
    // (P1.5B), jamais silencieusement.
    return { ok: false, code: "GIT_WORKTREE_ADD_FAILED", message: addRes.stderr || addRes.stdout, worktreePath };
  }

  return { ok: true, worktreePath, branchName, baseCommit: info.head };
}

// --- Inspection d'un worktree existant ---------------------------------------

// Parse `git worktree list --porcelain`, seule source de verite sur ce que
// GIT considere reellement comme un worktree enregistre — jamais deduit du
// seul systeme de fichiers (voir removeWorktree, qui s'appuie dessus avant
// toute suppression).
async function listWorktrees(projectDir) {
  const res = await runGit(["worktree", "list", "--porcelain"], { cwd: projectDir });
  if (res.code !== 0) return { ok: false, code: "GIT_WORKTREE_LIST_FAILED", message: res.stderr || res.stdout };

  const entries = [];
  let current = null;
  for (const line of res.stdout.split("\n")) {
    if (line.startsWith("worktree ")) {
      if (current) entries.push(current);
      current = { path: line.slice("worktree ".length), branch: null, head: null, detached: false, bare: false, locked: false };
    } else if (!current) {
      continue;
    } else if (line.startsWith("HEAD ")) {
      current.head = line.slice("HEAD ".length);
    } else if (line.startsWith("branch ")) {
      current.branch = line.slice("branch ".length).replace(/^refs\/heads\//, "");
    } else if (line === "detached") {
      current.detached = true;
    } else if (line === "bare") {
      current.bare = true;
    } else if (line.startsWith("locked")) {
      current.locked = true;
    }
  }
  if (current) entries.push(current);
  return { ok: true, entries };
}

// Windows : comparaison de chemins insensible a la casse (NTFS), toujours
// via la forme REELLE (realpath) quand elle existe encore sur disque.
function samePath(a, b) {
  const ra = realpathOrSelf(a) || path.resolve(a);
  const rb = realpathOrSelf(b) || path.resolve(b);
  return ra.toLowerCase() === rb.toLowerCase();
}

async function inspectWorktree({ projectDir, worktreePath }) {
  const list = await listWorktrees(projectDir);
  if (!list.ok) return list;
  const entry = list.entries.find((e) => samePath(e.path, worktreePath));
  if (!entry) return { ok: true, registered: false, existsOnDisk: fs.existsSync(worktreePath) };
  return { ok: true, registered: true, entry, existsOnDisk: fs.existsSync(worktreePath) };
}

// --- Suppression ---------------------------------------------------------
//
// Trois gardes obligatoires avant toute suppression, dans cet ordre :
//  1. le chemin cible est bien confine sous la racine Agent Dashboard
//     (memes protections que buildWorktreePath : textuelle + symlink) ;
//  2. GIT lui-meme reconnait ce chemin comme un worktree enregistre de CE
//     repo (jamais une suppression de dossier "parce que le chemin a la
//     bonne forme") ;
//  3. `git worktree remove` (jamais --force, jamais fs.rm en mecanisme
//     principal) — un refus de Git (ex: modifications non commitees dans le
//     worktree) remonte tel quel comme erreur structuree, jamais contourne.
async function removeWorktree({ projectDir, worktreePath, worktreesRoot }) {
  const root = worktreesRoot || defaultWorktreesRoot();
  const realRoot = ensureRoot(root);
  const containment = isPathContained(realRoot, worktreePath);
  if (!containment.ok) return containment;
  const resolvedTarget = containment.path;

  const check = await inspectWorktree({ projectDir, worktreePath: resolvedTarget });
  if (!check.ok) return check;
  if (!check.registered) return { ok: false, code: "NOT_A_REGISTERED_WORKTREE" };

  const res = await runGit(["worktree", "remove", resolvedTarget], { cwd: projectDir });
  if (res.code !== 0) {
    return { ok: false, code: "GIT_WORKTREE_REMOVE_FAILED", message: res.stderr || res.stdout };
  }
  return { ok: true, worktreePath: resolvedTarget };
}

// Operation SEPAREE et explicite (jamais appelee automatiquement par
// removeWorktree) : P1.5A ne decide pas quand une branche doit disparaitre,
// ca reste une decision de P1.5B/C. `-d` (minuscule, jamais `-D`) refuse de
// supprimer une branche non entierement fusionnee plutot que de forcer.
async function deleteBranch({ projectDir, branchName }) {
  if (!isValidBranchName(branchName)) return { ok: false, code: "INVALID_BRANCH_NAME" };
  const res = await runGit(["branch", "-d", branchName], { cwd: projectDir });
  if (res.code !== 0) return { ok: false, code: "GIT_BRANCH_DELETE_FAILED", message: res.stderr || res.stdout };
  return { ok: true, branchName };
}

// --- cwd d'execution (utilise par server.js:runOnce, voir P1.5A section 8) --
//
// Fonctions PURES, aucun spawn : resolvent seulement QUEL dossier utiliser,
// sans jamais rien creer/muter. server.js reste proprietaire du spawn
// claude/codex lui-meme (ce module ne connait toujours pas ces CLI).
function resolveExecutionDir(cwdOption, fallbackDir) {
  if (typeof cwdOption === "string" && cwdOption.trim()) return path.resolve(cwdOption);
  return fallbackDir;
}

function isValidExecutionDir(dir) {
  if (typeof dir !== "string" || !path.isAbsolute(dir)) return false;
  try {
    return fs.statSync(dir).isDirectory();
  } catch {
    return false;
  }
}

module.exports = {
  BRANCH_PREFIX,
  isValidRunOrTaskId,
  isValidProjectId,
  shortId,
  buildBranchName,
  isValidBranchName,
  runGit,
  inspectRepository,
  checkSupport,
  defaultWorktreesRoot,
  buildWorktreePath,
  createWorktree,
  listWorktrees,
  inspectWorktree,
  removeWorktree,
  deleteBranch,
  resolveExecutionDir,
  isValidExecutionDir,
};
