// orchestrator/execResolver.js — SEC-P0.1 : resolution de confiance d'un nom
// d'executable (git, claude, codex...) VERS UN CHEMIN ABSOLU, avant tout
// spawn. Ce module ne connait ni Git ni Claude ni Codex specifiquement — il
// resout n'importe quel nom, en s'appuyant EXCLUSIVEMENT sur PATH (jamais
// sur le dossier de travail d'une commande a venir, jamais sur une simple
// resolution shell qui laisserait Windows/cmd.exe consulter le repertoire
// courant AVANT PATH).
//
// Probleme corrige (audit securite, finding AD-01) : `spawn("git"|"claude"|
// "codex", args, { cwd: <dossier de projet/worktree potentiellement
// hostile> })` sans chemin absolu peut, sur Windows, executer un
// git.cmd/claude.cmd/codex.cmd (ou .exe/.bat) POSE PAR L'UTILISATEUR (ou un
// attaquant) DANS CE DOSSIER, au lieu du vrai programme — cmd.exe (via lequel
// cross-spawn doit necessairement passer pour lancer un script .cmd/.bat,
// meme avec shell:false cote Node) resout un nom de commande NON QUALIFIE en
// consultant le repertoire courant avant (ou en plus de) PATH. Un dossier de
// projet choisi par l'utilisateur (voir Project Workspace Selector) n'est
// JAMAIS suppose de confiance au meme titre que PATH : c'est un contenu
// potentiellement importe/clone depuis n'importe ou.
//
// Correctif : on resout ICI, une seule fois, un CHEMIN ABSOLU en scannant
// EXCLUSIVEMENT les repertoires ABSOLUS de PATH (jamais le cwd cible,
// jamais un segment relatif de PATH qui dependrait du cwd). Une fois ce
// chemin absolu obtenu, spawn() ne fait plus
// AUCUNE resolution ambigue : un chemin absolu est utilise tel quel, sans
// jamais reconsulter PATH ni le cwd du processus lance.
//
// Portee volontairement minimale (SEC-P0.1) : ce module resout un
// EXECUTABLE de facon sure. Il ne filtre/nettoie PAS l'environnement (PATH,
// ComSpec, jetons...) transmis aux processus enfants au-dela de cette
// resolution — un nettoyage plus large de l'environnement des enfants est un
// perimetre distinct, documente separement (voir le rapport SEC-P0.1),
// jamais elargi silencieusement ici.

const fs = require("fs");
const path = require("path");

const IS_WINDOWS = process.platform === "win32";

// Extensions candidates, dans l'ordre. Sur Windows, respecte PATHEXT si
// defini (comportement/attentes de l'utilisateur), avec un repli standard
// sinon. Sur les autres plateformes, un seul candidat : le nom lui-meme,
// sans extension. `platform` injectable (defaut : process.platform reel) —
// UNIQUEMENT pour permettre aux tests de prouver le comportement POSIX sans
// dependre de la plateforme qui execute reellement la suite ; jamais utilise
// pour changer un comportement en production (aucun appelant reel ne le
// fournit).
function candidateExtensions(env = process.env, platform = process.platform) {
  if (platform !== "win32") return [""];
  const raw = typeof env.PATHEXT === "string" ? env.PATHEXT.trim() : "";
  const list = raw ? raw.split(";") : [".COM", ".EXE", ".BAT", ".CMD"];
  return list.map((e) => e.trim()).filter((e) => /^\.[a-zA-Z0-9]+$/.test(e));
}

// Repertoires de recherche : EXCLUSIVEMENT les segments absolus de PATH.
// Tout segment relatif (dont vide, ".", "./", ".\\" ou "bin") est ignore :
// il changerait de sens avec le cwd du processus ou de la commande lancee.
// Fonction pure : ne lit jamais process.env elle-meme (voir resolveTrustedExecutable).
function searchDirectories(pathEnv, platform = process.platform) {
  const raw = typeof pathEnv === "string" ? pathEnv : "";
  const platformPath = platform === "win32" ? path.win32 : path.posix;
  return raw
    .split(platformPath.delimiter)
    .map((entry) => entry.trim())
    .filter((entry) => platformPath.isAbsolute(entry));
}

// Verifie que le chemin resolu existe REELLEMENT et est un fichier regulier
// (jamais un dossier) — jamais de confiance dans la seule presence d'un nom
// dans un repertoire de PATH. Sur une plateforme POSIX, verifie en plus
// qu'au moins un bit d'execution est pose (owner/group/other) : un fichier
// regulier sans aucun droit d'execution n'est jamais un candidat valide,
// meme s'il porte le bon nom au bon endroit.
function isRegularExecutableFile(candidatePath) {
  let stat;
  try {
    stat = fs.statSync(candidatePath);
  } catch {
    return false;
  }
  if (!stat.isFile()) return false;
  if (!IS_WINDOWS) {
    const EXEC_BITS = 0o111;
    if ((stat.mode & EXEC_BITS) === 0) return false;
  }
  return true;
}

const resolutionCache = new Map(); // contexte de resolution -> chemin absolu, ou null

// Resout `name` (ex: "git", "claude", "codex") vers un chemin absolu,
// exclusivement via les repertoires de PATH — jamais via le cwd d'un appel a
// venir, jamais via une resolution shell implicite. Renvoie `null` si aucun
// candidat valide n'est trouve (jamais un repli sur le nom nu : c'est a
// l'appelant de traiter explicitement l'absence, jamais de spawn("git", ...)
// en secours qui rouvrirait exactement le risque corrige ici).
//
// `pathEnv`/`env` injectables (jamais lus depuis process.env par defaut a
// l'interieur des fonctions pures ci-dessus) : permet aux tests de fournir
// un PATH entierement controle, sans jamais dependre ni modifier le PATH
// reel de la machine qui execute la suite.
function resolveTrustedExecutable(
  name,
  { pathEnv = process.env.PATH, env = process.env, platform = process.platform, useCache = true } = {}
) {
  if (typeof name !== "string" || !/^[a-zA-Z0-9_-]+$/.test(name)) return null;
  const cacheKey = JSON.stringify([platform, name, pathEnv, platform === "win32" ? env.PATHEXT : null]);
  if (useCache && resolutionCache.has(cacheKey)) return resolutionCache.get(cacheKey);

  const dirs = searchDirectories(pathEnv, platform);
  const exts = candidateExtensions(env, platform);
  const platformPath = platform === "win32" ? path.win32 : path.posix;
  let resolved = null;
  outer: for (const dir of dirs) {
    for (const ext of exts) {
      const candidate = platformPath.join(dir, `${name}${ext}`);
      if (platformPath.isAbsolute(candidate) && isRegularExecutableFile(candidate)) {
        resolved = candidate;
        break outer;
      }
    }
  }

  if (useCache) resolutionCache.set(cacheKey, resolved);
  return resolved;
}

// Oublie les resolutions mises en cache et force un scan reel au prochain appel.
function clearResolutionCache() {
  resolutionCache.clear();
}

module.exports = {
  resolveTrustedExecutable,
  clearResolutionCache,
  searchDirectories,
  candidateExtensions,
  isRegularExecutableFile,
};
