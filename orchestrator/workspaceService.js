// orchestrator/workspaceService.js — logique pure + persistance du Project
// Workspace Selector (dossier de projet actif + projets recents). Separe de
// orchestrator/persistence.js sur la FORME de l'etat (runs/agents/tasks/
// decisions vs. activeProjectPath/recentProjects) et sa frequence d'ecriture
// (uniquement quand l'utilisateur choisit explicitement un dossier) — mais
// reutilise le MEME helper d'ecriture atomique (fichier temporaire + rename,
// voir persistence.saveState plus bas) : un crash pile pendant l'ecriture ne
// laisse jamais workspace-state.json tronque/partiel.
//
// server.js reste la SEULE source de verite en memoire pour `projectDir`
// (via sa propre variable, lue par teamService a travers getProjectDir) —
// ce module ne fait que : valider un chemin candidat, calculer la liste
// recente mise a jour (fonction pure), et lire/ecrire le fichier de
// persistance. Aucun etat global ici.

const fs = require("fs");
const path = require("path");
const os = require("os");
// Reutilise le helper d'ecriture atomique DEJA eprouve (fichier temporaire
// dans le meme dossier + rename atomique, voir persistence.js) plutot que
// d'en recreer un : agnostique de la forme de l'etat, donc directement
// reutilisable ici sans dupliquer la logique fs.
const { saveState: atomicSaveState } = require("./persistence");

const DEFAULT_STATE_FILE = path.join(os.homedir(), ".agent-dashboard", "workspace-state.json");
const MAX_RECENT_PROJECTS = 5;

// Forme canonique d'un chemin pour COMPARAISON uniquement (deduplication) —
// jamais utilisee comme chemin reel a passer a fs/spawn : un slash/backslash
// final ne doit pas faire apparaitre "C:\x" et "C:\x\" comme deux projets
// differents dans la liste recente.
function normalizeProjectPath(p) {
  return path.resolve(String(p)).replace(/[\\/]+$/, "");
}

// Nom affiche = dernier segment du chemin reel, jamais un nom fictif.
function projectNameFromPath(p) {
  const norm = normalizeProjectPath(p);
  return path.basename(norm) || norm;
}

// Valide un chemin candidat venu d'une entree non fiable (dialogue natif
// Electron, saisie manuelle, projet recent stocke sur disque) : absolu,
// existant, reellement un dossier. Ne lance jamais de commande shell avec ce
// chemin — uniquement des appels fs structures (statSync), jamais de
// concatenation.
function validateProjectPath(dir) {
  if (typeof dir !== "string" || !dir.trim()) {
    return { ok: false, code: "INVALID_PATH" };
  }
  if (!path.isAbsolute(dir)) {
    return { ok: false, code: "PATH_NOT_ABSOLUTE" };
  }
  let stat;
  try {
    stat = fs.statSync(dir);
  } catch {
    return { ok: false, code: "NOT_FOUND" };
  }
  if (!stat.isDirectory()) {
    return { ok: false, code: "NOT_A_DIRECTORY" };
  }
  return { ok: true, path: path.resolve(dir) };
}

function defaultState() {
  return { activeProjectPath: null, recentProjects: [] };
}

// N'accorde sa confiance a aucun champ individuellement (meme philosophie
// que persistence.sanitizeState) : un fichier partiellement corrompu ou d'un
// ancien format degrade proprement vers les valeurs par defaut du SEUL champ
// concerne, jamais tout le fichier.
function sanitizeState(parsed) {
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return defaultState();
  const activeProjectPath = typeof parsed.activeProjectPath === "string" ? parsed.activeProjectPath : null;
  const recentProjects = Array.isArray(parsed.recentProjects)
    ? parsed.recentProjects
        .filter((p) => p && typeof p.path === "string" && Number.isFinite(p.lastOpenedAt))
        .slice(0, MAX_RECENT_PROJECTS)
    : [];
  return { activeProjectPath, recentProjects };
}

function loadState(file = DEFAULT_STATE_FILE) {
  try {
    return sanitizeState(JSON.parse(fs.readFileSync(file, "utf8")));
  } catch {
    return defaultState();
  }
}

function saveState(state, file = DEFAULT_STATE_FILE) {
  atomicSaveState(state, file);
}

// Fonction PURE (ne touche jamais au disque) : deplace/ajoute `dir` en tete
// de la liste recente, deduplique par chemin normalise, plafonne a
// MAX_RECENT_PROJECTS. Le chemin STOCKE reste la forme non-normalisee passee
// en entree (deja resolue par validateProjectPath en amont dans server.js).
function withRecentProject(state, dir, now = Date.now()) {
  const norm = normalizeProjectPath(dir);
  const recentProjects = [
    { path: dir, lastOpenedAt: now },
    ...(state.recentProjects || []).filter((p) => normalizeProjectPath(p.path) !== norm),
  ].slice(0, MAX_RECENT_PROJECTS);
  return { activeProjectPath: dir, recentProjects };
}

// Un run reellement "actif" (voir ACTIVE_RUN_STATUSES, teamService.js — la
// SEULE source de verite sur ces statuts) bloque le changement de projet.
// `activeStatuses` reste un parametre (pas un require de teamService) pour
// que ce module garde zero dependance vers l'orchestrateur Equipe et reste
// testable isolement ; server.js lui passe toujours la vraie liste exportee.
function isProjectSwitchBlocked(run, activeStatuses = ["planning", "executing"]) {
  return !!(run && activeStatuses.includes(run.status));
}

// Decision COMPLETE d'un changement de projet (validation + garde run actif)
// — la MEME fonction que POST /api/config (server.js) appelle reellement,
// pour qu'un test unitaire ici prouve le comportement reel du serveur, pas
// une reimplementation separee qui pourrait diverger. Aucun effet de bord :
// ne mute ni ne persiste rien, ne fait AUCUN appel Claude/Codex — juste la
// decision. C'est l'appelant (server.js) qui applique ensuite le resultat
// (mutation de projectDir, watcher, sessions, liste recente, persistance).
function attemptProjectSwitch({ dir, activeRun, activeStatuses = ["planning", "executing"] }) {
  const validated = validateProjectPath(dir);
  if (!validated.ok) return { ok: false, code: validated.code };
  if (isProjectSwitchBlocked(activeRun, activeStatuses)) {
    return { ok: false, code: "PROJECT_SWITCH_BLOCKED_ACTIVE_RUN" };
  }
  return { ok: true, path: validated.path };
}

module.exports = {
  DEFAULT_STATE_FILE,
  MAX_RECENT_PROJECTS,
  normalizeProjectPath,
  projectNameFromPath,
  validateProjectPath,
  defaultState,
  sanitizeState,
  loadState,
  saveState,
  withRecentProject,
  isProjectSwitchBlocked,
  attemptProjectSwitch,
};
