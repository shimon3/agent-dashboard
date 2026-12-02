// orchestrator/worktreeService.js — P1.5A : fondations de l'isolation Git par
// worktree (voir l'audit P1.5). Ce module ne connait NI Claude NI Codex NI
// teamService : il expose uniquement des primitives Git sures, reutilisables
// plus tard (P1.5B/C) pour attacher un worktree a une tache mutante. Rien
// ici n'est branche automatiquement sur l'execution des taches Team.
//
// Regles absolues (voir l'audit) :
//   - AUCUNE commande shell construite par concatenation : toujours
//     spawn(<chemin absolu resolu>, [...args tableau...], { shell: false })
//     via cross-spawn, jamais exec()/shell:true.
//   - SEC-P0.1 : jamais spawn("git", ...) avec un nom NON QUALIFIE — "git"
//     est toujours resolu en chemin absolu via execResolver.js (PATH
//     uniquement, jamais le cwd de la commande a venir) AVANT le spawn, pour
//     qu'un git.exe/git.cmd pose dans un depot de projet hostile ne puisse
//     jamais etre execute a sa place.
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
const { runSecureGit, readUserGlobalIdentity } = require("./secureGit");
const { inspectGitExecutionAttributes } = require("./gitAttributeGuard");

function guardFailure(guard) {
  return { ok: false, code: guard.reason, details: guard.details };
}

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

function runGit(args, { cwd, input } = {}) {
  return runSecureGit(args, { cwd, input });
}

// Identite pour les commandes qui CREENT un commit (commit, cherry-pick).
// runSecureGit neutralise la config globale : sans identite LOCALE au depot,
// Git refuse de committer ("Author identity unknown"). Priorite :
//  1. identite locale du depot (lue via la config visible en environnement
//     securise = depot/worktree uniquement) : rien n'est injecte ;
//  2. identite globale reelle de l'utilisateur (lecture seule, voir
//     secureGit.readUserGlobalIdentity) ;
//  3. identite neutre "Agent Dashboard".
// Injectee via `-c user.name=... -c user.email=...` (portee : CETTE commande).
async function commitIdentityArgs(cwd, { readIdentity = readUserGlobalIdentity } = {}) {
  const [nameRes, emailRes] = await Promise.all([
    runGit(["config", "--get", "user.name"], { cwd }),
    runGit(["config", "--get", "user.email"], { cwd }),
  ]);
  if (nameRes.code === 0 && nameRes.stdout && emailRes.code === 0 && emailRes.stdout) return [];
  const identity = await readIdentity();
  return ["-c", `user.name=${identity.name}`, "-c", `user.email=${identity.email}`];
}

// --- Inspection (jamais de mutation) ----------------------------------------

// Renvoie un etat FACTUEL, jamais une decision — c'est a l'appelant (ici
// createWorktree) de decider quoi bloquer. Aucune commande destructive n'est
// jamais executee ici.
// ISSUE-010 (voir KNOWN_ISSUES.md) : un verdict "sur" errone rendu par
// inspectGitExecutionAttributes AUTORISAIT jusqu'ici `git status` a partir
// juste apres, dans CETTE fonction — meme quand l'appelant (validateWorktreeTrust)
// n'a structurellement AUCUN besoin du resultat de ce `status` (il ne
// consulte jamais dirty/hasUntracked/statusLines, seulement ok/code/
// worktreePath/branch, voir plus bas). Empiler un DEUXIEME controle
// d'attributs juste avant ce `status` n'aurait rien garanti contre un
// detecteur qui se trompe de facon deterministe sur le MEME depot (les deux
// appels verraient alors le meme etat et rendraient le meme verdict errone) —
// voir l'analyse dans KNOWN_ISSUES.md, ISSUE-010, "Direction proposee". La
// seule garantie reelle : ne jamais lancer une commande capable de
// declencher un filtre quand l'appelant n'en a pas besoin. skipStatus retire
// entierement `git status` de cet appel plutot que d'ajouter un controle
// dessus — jamais un troisieme cas special, un seul parametre explicite.
async function inspectRepository(projectDir, { skipStatus = false } = {}) {
  if (typeof projectDir !== "string" || !path.isAbsolute(projectDir) || !fs.existsSync(projectDir)) {
    return { isGitRepo: false, reason: "PROJECT_DIR_INVALID" };
  }

  const insideWorkTree = await runGit(["rev-parse", "--is-inside-work-tree"], { cwd: projectDir });
  if (insideWorkTree.code !== 0 || insideWorkTree.stdout !== "true") {
    return { isGitRepo: false };
  }

  const attributes = await inspectGitExecutionAttributes({ projectDir });
  if (!attributes.safe) return { isGitRepo: true, attributeGuard: guardFailure(attributes) };

  const [toplevelRes, gitDirRes, branchRes, headRes] = await Promise.all([
    runGit(["rev-parse", "--show-toplevel"], { cwd: projectDir }),
    runGit(["rev-parse", "--git-dir"], { cwd: projectDir }),
    runGit(["symbolic-ref", "-q", "--short", "HEAD"], { cwd: projectDir }),
    runGit(["rev-parse", "HEAD"], { cwd: projectDir }),
  ]);

  let statusRes = null;
  if (!skipStatus) {
    statusRes = await runGit(["status", "--porcelain=v1"], { cwd: projectDir });
    if (statusRes.code !== 0) return { isGitRepo: true, attributeGuard: { ok: false, code: "GIT_STATUS_FAILED" } };
  }

  const gitDir = gitDirRes.code === 0 ? path.resolve(projectDir, gitDirRes.stdout) : null;
  const detached = branchRes.code !== 0; // pas de ref symbolique -> HEAD detache
  const branch = detached ? null : branchRes.stdout;
  const head = headRes.code === 0 && headRes.stdout ? headRes.stdout : null;

  // null (jamais [] / jamais false) quand skipStatus : distingue explicitement
  // "non lu du tout" de "lu, et vide/propre" — un appelant qui lirait ce champ
  // par erreur sans passer par le contrat skipStatus se heurte a null plutot
  // qu'a une valeur par defaut silencieusement trompeuse.
  const statusLines = statusRes ? statusRes.stdout.split("\n").filter(Boolean) : null;
  const dirty = statusLines ? statusLines.some((l) => !l.startsWith("??")) : null;
  const hasUntracked = statusLines ? statusLines.some((l) => l.startsWith("??")) : null;

  // Marqueurs de fichiers standards de Git (pas une commande a part) :
  // presents des qu'un merge/rebase/cherry-pick est en cours, quel que soit
  // l'etat du working tree par ailleurs. Applique aussi bien au depot
  // principal qu'a un worktree lie : chacun a son PROPRE git-dir (voir
  // gitDir ci-dessus, resolu via --git-dir depuis CE cwd), donc ces
  // marqueurs refletent toujours l'etat reel de CE worktree precis — jamais
  // celui d'un autre worktree du meme depot.
  let mergeInProgress = false;
  let rebaseInProgress = false;
  let cherryPickInProgress = false;
  if (gitDir) {
    mergeInProgress = fs.existsSync(path.join(gitDir, "MERGE_HEAD"));
    rebaseInProgress = fs.existsSync(path.join(gitDir, "rebase-merge")) || fs.existsSync(path.join(gitDir, "rebase-apply"));
    // P1.5C1 : necessaire pour refuser toute operation (commit Dashboard,
    // cherry-pick vers main) tant qu'un cherry-pick precedent n'a pas ete
    // proprement conclu/abandonne (voir cherryPickIntoMain/abortCherryPick).
    cherryPickInProgress = fs.existsSync(path.join(gitDir, "CHERRY_PICK_HEAD"));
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
    cherryPickInProgress,
    // Expose les lignes brutes du statut DEJA lu ci-dessus (guarde par LE
    // MEME controle d'attributs que tout le reste de cette fonction, ligne
    // 103) — voir inspectTaskWorktreeGitState : reutilise ceci au lieu de
    // relire un DEUXIEME `git status` derriere un DEUXIEME controle
    // independant. Correctif du defaut trouve par trace reelle
    // (instrumentation directe de runSecureGit) : inspectTaskWorktreeGitState
    // refaisait un controle + un `git status` totalement separes de ceux-ci,
    // ce qui ouvrait une DEUXIEME fenetre independante ou un verdict "safe"
    // isole pouvait laisser partir un `git status` reel avant que le verdict
    // FINAL (du deuxieme controle) ne bloque l'operation dans son ensemble —
    // exactement le symptome observe (code final bloque, mais une commande
    // "status" deja presente dans la trace). Un seul controle, une seule
    // lecture de statut, jamais deux fenetres pour la meme information.
    // null quand skipStatus (voir plus haut) : aucune lecture n'a eu lieu du
    // tout pour CET appel, distinct de [] (lu, et propre).
    statusLines,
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
  if (info.attributeGuard) return { supported: false, reason: info.attributeGuard.code };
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
    return fs.realpathSync.native(p);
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
//
// `root` (forme BRUTE recue par ensureRoot) est fourni en plus de `realRoot`
// (sa forme REELLE, deja verifiee identique par l'OS via realpathOrSelf()
// dans ensureRoot) uniquement pour neutraliser un alias Windows 8.3 (ex.
// "RUNNER~1" vs "runneradmin") qui peut diverger entre la racine et un
// chemin cible construit sur cette meme racine avant resolution.
//
// path.relative() conserve la semantique native de la plateforme : les
// variantes de casse d'un meme prefixe sont equivalentes sous Windows mais
// restent distinctes sous Linux. Un chemin absolu, egal a ".." ou commencant
// par "..<sep>" est toujours hors racine. Toute cible acceptee est ensuite
// reconstruite sous `realRoot` : les operations Git recoivent donc la forme
// canonique reelle de la racine, jamais son alias brut.
// Le controle anti-jonction (deuxieme passe) n'est JAMAIS modifie : il
// continue de s'executer sur le chemin (eventuellement retraduit) et
// detecte toujours une jonction/symlink intermediaire pointant hors racine.
function relativeIfContained(root, target) {
  const relative = path.relative(root, target);
  if (relative === "") return "";
  if (path.isAbsolute(relative) || relative === ".." || relative.startsWith(`..${path.sep}`)) {
    return null;
  }
  return relative;
}

function isPathContained(root, realRoot, targetPath) {
  const resolvedRoot = path.resolve(realRoot);
  const resolvedRawRoot = path.resolve(root);
  let resolvedTarget = path.resolve(targetPath);

  let relative = relativeIfContained(resolvedRawRoot, resolvedTarget);
  if (relative === null) {
    relative = relativeIfContained(resolvedRoot, resolvedTarget);
  }
  if (relative === null) {
    return { ok: false, code: "PATH_OUTSIDE_ROOT" };
  }

  // Reconstruit toujours sous la racine canonique. Le controle textuel qui
  // suit reste volontairement present comme defense en profondeur.
  resolvedTarget = path.resolve(resolvedRoot, relative);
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
  return isPathContained(root, realRoot, target);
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

  const sourceGuard = await inspectGitExecutionAttributes({ projectDir, commitSha: info.head });
  if (!sourceGuard.safe) return guardFailure(sourceGuard);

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

  // Recheck the tree and local config immediately before population.
  const finalGuard = await inspectGitExecutionAttributes({ projectDir, commitSha: info.head });
  if (!finalGuard.safe) return guardFailure(finalGuard);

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

  // P1.5D (sous-etape 2) : branche REELLE du depot principal observee par
  // l'inspection ci-dessus (info.branch, deja calculee -- jamais rededuite
  // ici), au moment precis de cette creation -- null si HEAD etait detachee.
  // Renvoyee telle quelle a l'appelant, qui la persiste sur la tache pour
  // l'utiliser plus tard a l'integration (voir teamService.integrateOneTask).
  return { ok: true, worktreePath, branchName, baseCommit: info.head, expectedBranch: info.branch };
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
  const realA = realpathOrSelf(a);
  const ra = realA || path.resolve(a);
  const realB = realpathOrSelf(b);
  const rb = realB || path.resolve(b);
  const match = ra.toLowerCase() === rb.toLowerCase();
  return match;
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
  const containment = isPathContained(root, realRoot, worktreePath);
  if (!containment.ok) return containment;
  const resolvedTarget = containment.path;

  const check = await inspectWorktree({ projectDir, worktreePath: resolvedTarget });
  if (!check.ok) return check;
  if (!check.registered) return { ok: false, code: "NOT_A_REGISTERED_WORKTREE" };

  const guard = await inspectGitExecutionAttributes({ projectDir: resolvedTarget });
  if (!guard.safe) return guardFailure(guard);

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

// --- P1.5C1 : primitives d'integration controlee (LECTURE + commit du ----
//     worktree + cherry-pick vers main) — RIEN ici n'est branche sur
//     teamService/taskManager (voir l'audit P1.5C Phase 1) : ce ne sont que
//     des primitives Git surete, testees isolement. Aucune politique
//     d'integration automatique, aucun cleanup, aucune decision sur les
//     commits crees par un agent (voir inspectTaskWorktreeGitState) —
//     seulement de quoi construire cette politique plus tard en toute
//     confiance.

// SHA-1 complet uniquement (40 hex) : jamais une forme abregee, un nom de
// branche, un tag, ou "HEAD~1" — aucune ambiguite possible sur CE commit
// precis. Codex/Claude ne fournissent jamais ce SHA directement a ces
// fonctions (aucun branchement teamService dans cette phase) ; cette
// validation protege le futur appelant contre lui-meme autant que contre un
// texte LLM qui s'y glisserait par erreur.
const COMMIT_SHA_RE = /^[0-9a-f]{40}$/i;

function isValidCommitSha(sha) {
  return typeof sha === "string" && COMMIT_SHA_RE.test(sha);
}

// Etat Git REEL d'un worktree de tache, en lecture seule — jamais de
// mutation. Combine et reutilise integralement inspectWorktree (source de
// verite Git sur "ce chemin est-il un worktree enregistre") et
// inspectRepository (etat factuel scope au worktree lui-meme, qui a son
// PROPRE git-dir — merge/rebase/cherry-pick y sont donc detectes
// correctement, independamment du depot principal).
//
// commitsSinceBase / agentCreatedCommits : constate SEULEMENT si baseCommit
// est un ANCETRE reel de HEAD (verifie via merge-base --is-ancestor, jamais
// suppose) — un HEAD qui a diverge de baseCommit d'une autre facon (branche
// changee, historique reecrit dans le worktree...) est un etat DIFFERENT
// (HEAD_DIVERGED_FROM_BASE), jamais confondu avec "l'agent a commite
// normalement au-dessus de la base".
// skipStatus : voir ISSUE-010 (KNOWN_ISSUES.md) et le commentaire d'inspectRepository
// ci-dessus. Utilise UNIQUEMENT par validateWorktreeTrust, dont le seul besoin
// reel est ok/code/worktreePath/branch — jamais dirty/clean/additions/
// deletions/statusLines, qui necessiteraient `git status`. Ne calcule ALORS
// jamais ces champs (retourne statusSkipped:true a la place d'une valeur
// devinee) plutot que d'empiler un controle supplementaire avant une commande
// qui n'a de toute facon aucune raison de partir pour cet appelant.
async function inspectTaskWorktreeGitState({ projectDir, worktreePath, branchName, baseCommit, worktreesRoot, skipStatus = false }) {
  const root = worktreesRoot || defaultWorktreesRoot();
  const realRoot = ensureRoot(root);
  const containment = isPathContained(root, realRoot, worktreePath);
  if (!containment.ok) return { ok: false, code: containment.code };
  const resolvedWorktreePath = containment.path;

  const registration = await inspectWorktree({ projectDir, worktreePath: resolvedWorktreePath });
  if (!registration.ok) return registration;
  if (!registration.registered) return { ok: false, code: "NOT_A_REGISTERED_WORKTREE" };
  if (!registration.existsOnDisk) return { ok: false, code: "WORKTREE_MISSING_ON_DISK" };

  const info = await inspectRepository(resolvedWorktreePath, { skipStatus });
  if (info.attributeGuard) return info.attributeGuard;
  if (!info.isGitRepo) return { ok: false, code: "WORKTREE_NOT_GIT" };

  // Ordre delibere (meme principe que evaluateCreateSupport, P1.5A) : un
  // rebase EN COURS detache aussi HEAD/change la branche apparente —
  // signaler REBASE_IN_PROGRESS est plus actionnable que UNEXPECTED_BRANCH
  // dans ce cas, jamais l'inverse.
  if (info.mergeInProgress) return { ok: false, code: "MERGE_IN_PROGRESS" };
  if (info.rebaseInProgress) return { ok: false, code: "REBASE_IN_PROGRESS" };
  if (info.cherryPickInProgress) return { ok: false, code: "CHERRY_PICK_IN_PROGRESS" };

  const actualBranch = registration.entry.branch;
  if (branchName && actualBranch !== branchName) {
    return { ok: false, code: "UNEXPECTED_BRANCH", actualBranch, expectedBranch: branchName };
  }
  if (!info.head) return { ok: false, code: "NO_HEAD_COMMIT" };

  let commitsSinceBase = 0;
  let agentCreatedCommits = false;
  if (baseCommit && info.head !== baseCommit) {
    const ancestry = await runGit(["merge-base", "--is-ancestor", baseCommit, "HEAD"], { cwd: resolvedWorktreePath });
    if (ancestry.code !== 0) {
      return { ok: false, code: "HEAD_DIVERGED_FROM_BASE", head: info.head, baseCommit };
    }
    const countRes = await runGit(["rev-list", "--count", `${baseCommit}..HEAD`], { cwd: resolvedWorktreePath });
    commitsSinceBase = countRes.code === 0 ? parseInt(countRes.stdout, 10) || 0 : 0;
    agentCreatedCommits = commitsSinceBase > 0;
  }

  if (skipStatus) {
    return {
      ok: true,
      worktreePath: resolvedWorktreePath,
      branch: actualBranch,
      head: info.head,
      baseCommit: baseCommit || null,
      commitsSinceBase,
      gitState: agentCreatedCommits ? "AGENT_CREATED_COMMITS" : "BASE",
      statusSkipped: true,
    };
  }

  // Defaut corrige (trace reelle a l'appui, voir inspectRepository ci-dessus) :
  // ceci re-executait AUPARAVANT un DEUXIEME controle d'attributs
  // (inspectGitExecutionAttributes) puis un DEUXIEME `git status`,
  // totalement independants de ceux DEJA effectues par inspectRepository
  // juste au-dessus (ligne 504) — deux fenetres au lieu d'une pour lire
  // EXACTEMENT la meme information (le statut du working tree de CE
  // worktree). `info.statusLines` vient du SEUL `git status` reellement
  // execute, deja protege par le controle d'attributs qui a laisse passer
  // `info` jusqu'ici (si ce controle avait echoue, `info.attributeGuard`
  // aurait deja fait sortir cette fonction a la ligne 505 — jamais atteint
  // ce point avec un controle non passe).
  const lines = info.statusLines;
  let additions = 0;
  let deletions = 0;
  let trackedModifications = 0;
  let untracked = 0;
  for (const line of lines) {
    const code = line.slice(0, 2);
    if (code.startsWith("??")) untracked++;
    else if (code.includes("A")) additions++;
    else if (code.includes("D")) deletions++;
    else if (code.includes("M")) trackedModifications++;
  }

  return {
    ok: true,
    worktreePath: resolvedWorktreePath,
    branch: actualBranch,
    head: info.head,
    baseCommit: baseCommit || null,
    commitsSinceBase,
    // Etat structure demande par l'audit P1.5C : jamais decide/agi ici,
    // seulement rapporte. Voir commitWorktreeChanges pour la seule
    // consequence actuelle (refus explicite, aucune politique adoptee).
    gitState: agentCreatedCommits ? "AGENT_CREATED_COMMITS" : "BASE",
    clean: lines.length === 0,
    trackedModifications,
    additions,
    deletions,
    untracked,
    statusSkipped: false,
  };
}

// --- SEC-P0.6B : autorite de confiance d'un worktree AVANT dispatch --------
//
// Une valeur persistee comme task.worktreePath est une CLAIM, jamais une
// preuve : seul le filesystem/Git font autorite au moment de l'utiliser
// comme cwd d'un agent (voir l'audit SEC-P0.6, section 7.1 — un
// task.worktreePath trafique/perime pouvait jusqu'ici passer la seule
// verification "registered" et faire tourner un agent Bash directement sur
// le vrai dossier du projet). Cette fonction ne fait QUE composer des
// primitives DEJA existantes — inspectTaskWorktreeGitState ci-dessus (donc
// confinement sous worktreesRoot avec resolution symlink/jonction, existence
// disque, autorite Git via "git worktree list --porcelain" execute depuis
// PROJECTDIR, branche reellement checkoutee, aucun merge/rebase/cherry-pick
// en cours) — en y ajoutant la SEULE verification qui manquait : le
// worktree doit etre REELLEMENT DISTINCT du dossier principal du projet.
// Jamais une deuxieme implementation concurrente de ces controles.
//
// Volontairement AUCUNE notion de baseCommit/ancetre ici (baseCommit=null
// passe a inspectTaskWorktreeGitState) : ce garde-fou autorise ou refuse
// uniquement un cwd d'execution, il ne juge jamais l'integration Git
// (P1.5C2, deja gere ailleurs par commitWorktreeChanges/cherryPickIntoMain).
async function validateWorktreeTrust({ projectDir, worktreePath, branchName, worktreesRoot }) {
  if (typeof worktreePath !== "string" || !worktreePath) {
    return { ok: false, code: "WORKTREE_PATH_MISSING" };
  }
  if (typeof projectDir !== "string" || !projectDir) {
    return { ok: false, code: "PROJECT_DIR_INVALID" };
  }

  // SEC-P0.6B-FIX1 : un worktreePath present sans branchName EXPLOITABLE
  // (null/absent/vide/uniquement des espaces) ne doit JAMAIS desactiver
  // silencieusement la verification de branche plus bas — voir l'audit
  // independant SEC-P0.6B, finding CRITICAL. inspectTaskWorktreeGitState()
  // (fonction Git generale, PARTAGEE avec commitWorktreeChanges/P1.5C2, ou
  // aucun appelant existant ne passe jamais une branchName absente
  // aujourd'hui) n'est PAS modifiee ici : son contrat general reste
  // "branchName absente = pas de contrainte de branche exprimee par
  // l'appelant". C'est ICI, a la frontiere de securite P0.6B, que
  // l'invariant devient OBLIGATOIRE et FAIL-CLOSED — aucun appelant de
  // validateWorktreeTrust ne peut jamais obtenir {ok:true} pour un
  // worktreePath present sans fournir une branchName reelle. Verifie AVANT
  // meme l'egalite avec le project root : peu importe l'ordre reel des
  // rejets, mais celui-ci ne doit jamais etre contournable en amont.
  if (typeof branchName !== "string" || !branchName.trim()) {
    return { ok: false, code: "BRANCH_NAME_MISSING" };
  }

  // Verification EXPLICITE et directe, AVANT tout le reste : le scenario le
  // plus critique (voir l'audit) est qu'un worktree trafique pointe
  // EXACTEMENT vers le dossier principal du projet. Jamais suppose couvert
  // implicitement par le seul confinement sous worktreesRoot ci-dessous
  // (qui suffirait deja en pratique, mais defense en profondeur : cette
  // egalite doit etre rejetee de facon inconditionnelle et lisible,
  // independamment de toute configuration de worktreesRoot). samePath()
  // resout deja symlinks/jonctions ET la casse Windows — "..'/traversal et
  // separateurs sont normalises par path.resolve() en amont dans
  // realpathOrSelf()/samePath() (voir plus haut dans ce fichier).
  if (samePath(worktreePath, projectDir)) {
    return { ok: false, code: "WORKTREE_EQUALS_PROJECT_ROOT" };
  }

  // ISSUE-010 : cette inspection ne sert ICI qu'a etablir la confiance (ok/
  // code/worktreePath/branch, lignes suivantes) — jamais dirty/clean/
  // additions/deletions. skipStatus:true retire `git status` de CETTE
  // passe : un verdict "sur" errone du controle d'attributs qui la precede
  // ne peut alors plus laisser partir aucune commande capable de declencher
  // un filtre hostile depuis ce point d'entree (voir inspectRepository et le
  // second appel, non skip, plus bas dans commitWorktreeChanges, qui reste
  // le SEUL endroit ou `git status` peut reellement s'executer).
  const inspection = await inspectTaskWorktreeGitState({
    projectDir,
    worktreePath,
    branchName,
    baseCommit: null,
    worktreesRoot,
    skipStatus: true,
  });
  if (!inspection.ok) return inspection;

  return { ok: true, worktreePath: inspection.worktreePath, branch: inspection.branch };
}

// Cree le commit Dashboard dans un worktree DEJA valide (voir
// inspectTaskWorktreeGitState ci-dessus, appelee integralement ici — jamais
// une seconde logique de validation qui pourrait diverger). Message de
// commit construit UNIQUEMENT a partir de shortId(taskId) (deja valide
// serveur, voir buildBranchName) — jamais un texte LLM (goal/titre/prompt)
// comme element de la commande.
//
// "git add -A" execute avec cwd=worktreePath (jamais un chemin en argument
// distinct) : un worktree lie est un checkout physiquement separe avec sa
// PROPRE racine et son PROPRE index — Git ne peut structurellement pas
// suivre un chemin hors de cette racine avec cette commande, quel que soit
// le contenu du disque a cote (verifie par test, voir
// test/worktreeService.test.js).
//
// SEC-P0.6B-FIX2 : commitWorktreeChanges est le POINT D'ENTREE reel vers une
// mutation Git IRREVERSIBLE (commit, puis cherry-pick vers main via
// l'appelant) — il doit rester INDEPENDAMMENT sur, meme appele directement
// (tests, code futur), sans jamais dependre du fait que l'appelant
// (teamService.integrateOneTask/canIntegrateTask) ait deja verifie quoi que
// ce soit. C'est pourquoi il commence par validateWorktreeTrust — la MEME
// primitive authoritative que le garde-fou de dispatch (SEC-P0.6B/FIX1),
// jamais une deuxieme logique de validation qui pourrait diverger : worktree
// distinct du project root (canonicalise), confine sous worktreesRoot,
// reellement enregistre par Git pour CE projet, ET — le point precis du
// finding CRITICAL de l'audit independant — une branchName REELLEMENT non
// vide/non-espaces qui doit correspondre exactement a la branche checkoutee.
// Une branchName absente/null/vide/espaces ne signifie JAMAIS "ne verifie pas
// la branche" : validateWorktreeTrust la rejette inconditionnellement AVANT
// que quoi que ce soit ici ne touche a Git en ecriture. Revalide l'etat REEL
// juste avant le commit (ferme la fenetre TOCTOU entre canIntegrateTask, qui
// n'est qu'un pre-filtre d'eligibilite, et cette fonction, qui est la vraie
// frontiere de securite).
async function commitWorktreeChanges({ projectDir, worktreePath, branchName, baseCommit, taskId, worktreesRoot }) {
  if (!isValidRunOrTaskId(taskId)) return { ok: false, code: "INVALID_TASK_ID" };

  const trust = await validateWorktreeTrust({ projectDir, worktreePath, branchName, worktreesRoot });
  if (!trust.ok) return trust;

  const inspection = await inspectTaskWorktreeGitState({ projectDir, worktreePath, branchName, baseCommit, worktreesRoot });
  if (!inspection.ok) return inspection;

  // P1.5C1 ne choisit PAS encore de politique pour des commits crees par
  // l'agent (voir l'audit) : ni commit Dashboard par-dessus, ni integration,
  // ni reecriture — un refus structure explicite, jamais un silence ni une
  // action par defaut.
  if (inspection.gitState === "AGENT_CREATED_COMMITS") {
    return {
      ok: false,
      code: "AGENT_CREATED_COMMITS",
      commitsSinceBase: inspection.commitsSinceBase,
      head: inspection.head,
    };
  }

  if (inspection.clean) {
    return { ok: true, noChanges: true };
  }

  const addGuard = await inspectGitExecutionAttributes({ projectDir: inspection.worktreePath });
  if (!addGuard.safe) return guardFailure(addGuard);

  const addRes = await runGit(["add", "-A"], { cwd: inspection.worktreePath });
  if (addRes.code !== 0) return { ok: false, code: "GIT_ADD_FAILED", message: addRes.stderr || addRes.stdout };

  const message = `Agent Dashboard task ${shortId(taskId)}`;
  const identityArgs = await commitIdentityArgs(inspection.worktreePath);
  const commitRes = await runGit([...identityArgs, "commit", "-m", message], { cwd: inspection.worktreePath });
  if (commitRes.code !== 0) return { ok: false, code: "GIT_COMMIT_FAILED", message: commitRes.stderr || commitRes.stdout };

  // SHA reel RELU via Git (jamais parse depuis la sortie texte de "commit",
  // dont le format n'est pas un contrat stable) — meme discipline que
  // createWorktree (baseCommit vient toujours de rev-parse, jamais devine).
  const headRes = await runGit(["rev-parse", "HEAD"], { cwd: inspection.worktreePath });
  if (headRes.code !== 0 || !isValidCommitSha(headRes.stdout)) {
    return { ok: false, code: "COMMIT_SHA_UNREADABLE" };
  }

  return { ok: true, noChanges: false, commitSha: headRes.stdout };
}

// Primitive READ-ONLY de revalidation du depot principal avant toute
// integration — IMPORTANT (voir l'audit) : HEAD != baseCommit d'une tache
// n'est PAS verifie ici et n'est PAS une erreur — une autre tache a pu etre
// integree entre-temps, c'est le cas normal que P1.5C2 doit gerer, jamais
// une raison de refuser a ce niveau.
async function inspectMainIntegrationState({ projectDir, expectedBranch }) {
  const info = await inspectRepository(projectDir);
  if (info.attributeGuard) return info.attributeGuard;
  if (!info.isGitRepo) return { ok: false, code: "NOT_GIT_REPOSITORY" };
  // Ordre delibere, meme principe que evaluateCreateSupport/
  // inspectTaskWorktreeGitState : un merge/rebase/cherry-pick EN COURS
  // laisse presque toujours le working tree "dirty" (fichiers en conflit
  // non resolus) — verifier ces causes plus specifiques AVANT le simple
  // dirty evite de masquer la vraie raison derriere WORKTREE_DIRTY.
  if (info.mergeInProgress) return { ok: false, code: "MERGE_IN_PROGRESS" };
  if (info.rebaseInProgress) return { ok: false, code: "REBASE_IN_PROGRESS" };
  if (info.cherryPickInProgress) return { ok: false, code: "CHERRY_PICK_IN_PROGRESS" };
  if (info.detached) return { ok: false, code: "DETACHED_HEAD" };
  if (expectedBranch && info.branch !== expectedBranch) {
    return { ok: false, code: "UNEXPECTED_BRANCH", actualBranch: info.branch, expectedBranch };
  }
  if (info.dirty || info.hasUntracked) return { ok: false, code: "WORKTREE_DIRTY" };
  return { ok: true, head: info.head, branch: info.branch };
}

// Cherry-pick CONTROLE d'un commit REEL et deja valide vers le depot
// principal. N'accepte jamais un texte LLM, un nom de branche, ou une
// revision relative : uniquement un SHA-1 complet, verifie EXISTANT comme
// objet commit reel (git cat-file) avant toute mutation. "-x" (jamais omis)
// laisse une trace verifiable ("cherry picked from commit ...") dans le
// message final — coherent avec le principe "Agent Dashboard reste
// proprietaire et tracable du lifecycle Git".
async function cherryPickIntoMain({ projectDir, commitSha, expectedBranch }) {
  if (!isValidCommitSha(commitSha)) return { ok: false, code: "INVALID_COMMIT_SHA" };

  const validation = await inspectMainIntegrationState({ projectDir, expectedBranch });
  if (!validation.ok) return validation;

  const exists = await runGit(["cat-file", "-e", `${commitSha}^{commit}`], { cwd: projectDir });
  if (exists.code !== 0) return { ok: false, code: "COMMIT_NOT_FOUND" };

  // Cherry-pick can materialize paths from the incoming tree, while the
  // existing main tree/config can differ from the task worktree.
  const sourceGuard = await inspectGitExecutionAttributes({ projectDir, commitSha, includeWorkingTreePaths: true });
  if (!sourceGuard.safe) return guardFailure(sourceGuard);
  const targetGuard = await inspectGitExecutionAttributes({ projectDir });
  if (!targetGuard.safe) return guardFailure(targetGuard);

  const identityArgs = await commitIdentityArgs(projectDir);
  const res = await runGit([...identityArgs, "cherry-pick", "-x", commitSha], { cwd: projectDir });
  if (res.code !== 0) {
    const gitDirRes = await runGit(["rev-parse", "--git-dir"], { cwd: projectDir });
    const gitDir = gitDirRes.code === 0 ? path.resolve(projectDir, gitDirRes.stdout) : null;
    const conflict = gitDir ? fs.existsSync(path.join(gitDir, "CHERRY_PICK_HEAD")) : false;
    // Jamais resolu ici (pas de --continue/--skip/reecriture) : un conflit
    // remonte tel quel, a traiter exclusivement via abortCherryPick.
    return { ok: false, code: conflict ? "CHERRY_PICK_CONFLICT" : "CHERRY_PICK_FAILED", message: res.stderr || res.stdout };
  }

  const headRes = await runGit(["rev-parse", "HEAD"], { cwd: projectDir });
  if (headRes.code !== 0 || !isValidCommitSha(headRes.stdout)) {
    return { ok: false, code: "COMMIT_SHA_UNREADABLE" };
  }
  return { ok: true, newHead: headRes.stdout };
}

// SEUL mecanisme de recuperation autorise apres un conflit (voir l'entete du
// fichier : jamais reset --hard/checkout ./clean -fd). Verifie ENSUITE,
// via de vraies commandes Git (jamais suppose depuis le seul code de
// sortie de --abort), que le depot est reellement revenu a son etat propre
// d'avant le cherry-pick — un abort qui echoue ou laisse une trace ne doit
// JAMAIS declencher une seconde tentative automatique de reparation.
async function abortCherryPick({ projectDir }) {
  const gitDirRes = await runGit(["rev-parse", "--git-dir"], { cwd: projectDir });
  if (gitDirRes.code !== 0) return { ok: false, code: "NOT_GIT_REPOSITORY" };
  const gitDir = path.resolve(projectDir, gitDirRes.stdout);

  if (!fs.existsSync(path.join(gitDir, "CHERRY_PICK_HEAD"))) {
    return { ok: false, code: "NO_CHERRY_PICK_IN_PROGRESS" };
  }

  // Abort restores worktree files too. Refuse if current attributes or
  // configuration have become unsafe; recovery then requires human review.
  const abortGuard = await inspectGitExecutionAttributes({ projectDir });
  if (!abortGuard.safe) return guardFailure(abortGuard);

  // --abort restores the pre-pick HEAD tree. Its attributes may differ from
  // the conflicted worktree, and current config may have changed meanwhile.
  const restoreHead = await runGit(["rev-parse", "HEAD"], { cwd: projectDir });
  if (restoreHead.code !== 0 || !isValidCommitSha(restoreHead.stdout)) {
    return { ok: false, code: "ATTRIBUTE_CHECK_FAILED" };
  }
  const restoreGuard = await inspectGitExecutionAttributes({ projectDir, commitSha: restoreHead.stdout,
    includeWorkingTreePaths: true });
  if (!restoreGuard.safe) return guardFailure(restoreGuard);

  const abortRes = await runGit(["cherry-pick", "--abort"], { cwd: projectDir });

  const stillPresent = fs.existsSync(path.join(gitDir, "CHERRY_PICK_HEAD"));
  const restoredGuard = await inspectGitExecutionAttributes({ projectDir });
  if (!restoredGuard.safe) return guardFailure(restoredGuard);
  const statusRes = await runGit(["status", "--porcelain=v1"], { cwd: projectDir });
  const mainClean = statusRes.code === 0 && statusRes.stdout.trim() === "";
  const headRes = await runGit(["rev-parse", "HEAD"], { cwd: projectDir });

  if (abortRes.code !== 0 || stillPresent || !mainClean) {
    return {
      ok: false,
      code: "CHERRY_PICK_ABORT_FAILED",
      message: abortRes.stderr || abortRes.stdout,
      cherryPickHeadStillPresent: stillPresent,
      mainClean,
    };
  }

  return { ok: true, head: headRes.code === 0 ? headRes.stdout : null, mainClean: true };
}

// --- P1.5D (sous-etape 3) : recovery intelligent d'une integration --------
// interrompue par un redemarrage -------------------------------------------
//
// Primitive PURE en lecture seule (aucune mutation Git) : reconnait, avec une
// preuve Git deterministe, qu'un cherry-pick a REELLEMENT abouti sur main
// avant un crash survenu entre son succes et la persistance de
// integrationStatus:"integrated" -- jamais une presomption, jamais un
// deuxieme cherry-pick tente ici ou par l'appelant.
//
// Correction verifiee experimentalement (depot temporaire hors de ce
// projet, git 2.42.0) avant d'ecrire cette fonction : la ligne produite par
// `git cherry-pick -x` ("(cherry picked from commit <SHA>)") N'EST PAS un
// trailer Git structure -- `git log --format=%(trailers:only=true)` et
// `git interpret-trailers --parse` la renvoient tous deux VIDE, meme sur un
// message multi-paragraphe. Seul `%(trailers)` par defaut l'affiche, par une
// heuristique de mise en page ("dernier paragraphe"), pas par une analyse
// reelle -- NON FIABLE. Cette fonction ne lit donc jamais %(trailers) :
// uniquement %B (corps complet du message), recherche d'une ligne EXACTE.
//
// Preuve exigee, dans cet ordre, UNE SEULE candidate doit satisfaire TOUT :
//   1-2. branche courante === expectedBranch, aucune operation Git en cours,
//        worktree principal propre -- reutilise inspectMainIntegrationState
//        telle quelle, jamais une deuxieme logique qui pourrait diverger.
//   3-4. integrationSourceCommit et integrationPreHead fournis (sinon
//        RECOVERY_METADATA_MISSING, verifie par l'appelant avant meme
//        d'appeler cette fonction -- voir teamService -- mais revalide ici
//        aussi, defense en profondeur, jamais une confiance aveugle).
//   5-6. les deux SHA existent reellement comme objets commit (`cat-file -e`)
//        -- jamais supposes lisibles.
//   7.   integrationPreHead est un ANCETRE reel du HEAD courant
//        (`merge-base --is-ancestor`) -- si ce n'est plus le cas (reset,
//        reecriture d'historique), aucune conclusion n'est possible :
//        RECOVERY_AMBIGUOUS_HISTORY. Un commit est son propre ancetre : si
//        integrationPreHead === HEAD courant, ce test reussit et la plage
//        ci-dessous est simplement vide (voir RECOVERY_NOT_PRESENT).
//   8.   seule la plage integrationPreHead..HEAD est examinee -- jamais tout
//        l'historique, et jamais seulement HEAD lui-meme (une AUTRE tache a
//        pu etre integree apres la notre mais avant le crash -- cas normal,
//        meme principe que inspectMainIntegrationState : voir l'audit).
//   9.   %B de la candidate contient la ligne EXACTE
//        "(cherry picked from commit <integrationSourceCommit>)".
//   10.  patch-id --stable de la candidate === patch-id --stable du commit
//        source (defense en profondeur contre un trailer qui, en theorie,
//        pourrait avoir ete ecrit par autre chose que notre propre
//        cherryPickIntoMain -- la preuve de contenu, jamais seulement le
//        texte du message).
//   11.  implicite : aucune operation Git n'est en cours (deja verifie en
//        1-2, applique au moment de l'inspection, pas seulement au moment du
//        cherry-pick).
//   12.  EXACTEMENT une candidate satisfait 9+10 ensemble -- zero ou
//        plusieurs -> jamais de promotion automatique.
async function inspectIntegrationRecovery({ projectDir, expectedBranch, integrationSourceCommit, integrationPreHead }) {
  if (!isValidCommitSha(integrationSourceCommit) || !isValidCommitSha(integrationPreHead)) {
    return { ok: false, code: "RECOVERY_METADATA_MISSING" };
  }

  // 1-2 : branche attendue, aucune operation en cours, worktree principal
  // propre -- primitive EXISTANTE, inchangee, jamais une deuxieme logique.
  const mainState = await inspectMainIntegrationState({ projectDir, expectedBranch });
  if (!mainState.ok) return mainState;

  // 5 : le commit source existe-t-il toujours (objet lisible) ?
  const sourceExists = await runGit(["cat-file", "-e", `${integrationSourceCommit}^{commit}`], { cwd: projectDir });
  if (sourceExists.code !== 0) return { ok: false, code: "RECOVERY_SOURCE_COMMIT_UNREADABLE" };

  // 6 : integrationPreHead existe-t-il toujours ?
  const preHeadExists = await runGit(["cat-file", "-e", `${integrationPreHead}^{commit}`], { cwd: projectDir });
  if (preHeadExists.code !== 0) return { ok: false, code: "RECOVERY_PREHEAD_UNREADABLE" };

  // 7 : integrationPreHead est-il toujours un ancetre reel du HEAD courant ?
  const ancestry = await runGit(["merge-base", "--is-ancestor", integrationPreHead, mainState.head], { cwd: projectDir });
  if (ancestry.code !== 0) return { ok: false, code: "RECOVERY_AMBIGUOUS_HISTORY" };

  // 8 : uniquement la plage integrationPreHead..HEAD (jamais tout
  // l'historique, jamais seulement HEAD) -- vide si integrationPreHead ===
  // HEAD courant (voir le commentaire d'entete : pas une erreur).
  const rangeRes = await runGit(["log", "--format=%H", `${integrationPreHead}..${mainState.head}`], { cwd: projectDir });
  if (rangeRes.code !== 0) return { ok: false, code: "RECOVERY_HISTORY_UNREADABLE" };
  const candidates = rangeRes.stdout.split("\n").map((l) => l.trim()).filter(Boolean);

  const expectedLine = `(cherry picked from commit ${integrationSourceCommit})`;
  const sourceShow = await runGit(["show", integrationSourceCommit], { cwd: projectDir });
  if (sourceShow.code !== 0) return { ok: false, code: "RECOVERY_SOURCE_COMMIT_UNREADABLE" };
  const sourcePatchId = await runGit(["patch-id", "--stable"], { cwd: projectDir, input: sourceShow.stdout });
  const sourcePatchIdValue = sourcePatchId.code === 0 ? sourcePatchId.stdout.split(/\s+/)[0] : null;

  const confirmed = [];
  for (const candidateSha of candidates) {
    // 9 : ligne EXACTE dans le corps complet du message -- jamais
    // %(trailers) (voir l'entete : non fiable, verifie experimentalement).
    const bodyRes = await runGit(["log", "-1", "--format=%B", candidateSha], { cwd: projectDir });
    if (bodyRes.code !== 0) continue;
    const bodyLines = bodyRes.stdout.split("\n").map((l) => l.replace(/\r$/, ""));
    if (!bodyLines.includes(expectedLine)) continue;

    // 10 : preuve de contenu, en plus du texte du message.
    if (!sourcePatchIdValue) continue;
    const candidateShow = await runGit(["show", candidateSha], { cwd: projectDir });
    if (candidateShow.code !== 0) continue;
    const candidatePatchId = await runGit(["patch-id", "--stable"], { cwd: projectDir, input: candidateShow.stdout });
    if (candidatePatchId.code !== 0) continue;
    const candidatePatchIdValue = candidatePatchId.stdout.split(/\s+/)[0];
    if (candidatePatchIdValue !== sourcePatchIdValue) continue;

    confirmed.push(candidateSha);
  }

  // 12 : exactement une candidate -- zero ou plusieurs -> jamais de
  // promotion automatique.
  if (confirmed.length === 0) return { ok: true, found: false, code: "RECOVERY_NOT_PRESENT" };
  if (confirmed.length > 1) return { ok: false, code: "RECOVERY_AMBIGUOUS_CANDIDATES" };

  return { ok: true, found: true, commitSha: confirmed[0] };
}

module.exports = {
  BRANCH_PREFIX,
  isValidRunOrTaskId,
  isValidProjectId,
  shortId,
  buildBranchName,
  isValidBranchName,
  isValidCommitSha,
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
  inspectTaskWorktreeGitState,
  validateWorktreeTrust,
  commitWorktreeChanges,
  inspectMainIntegrationState,
  cherryPickIntoMain,
  abortCherryPick,
  inspectIntegrationRecovery,
};
