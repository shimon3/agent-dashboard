// orchestrator/persistence.js — un seul fichier JSON pour tout l'etat du
// mode Equipe (projects/agents/tasks/runs/reviews/decisions), au meme
// endroit et selon le meme style que usage-state.json/session-state.json
// deja utilises par server.js (~/.agent-dashboard/). N'a AUCUN rapport avec
// le mode maitre/esclave existant, qui reste en memoire comme aujourd'hui.

const fs = require("fs");
const path = require("path");
const os = require("os");

const DEFAULT_STATE_FILE = path.join(os.homedir(), ".agent-dashboard", "orchestrator-state.json");

const COLLECTIONS = ["projects", "agents", "tasks", "runs", "reviews", "decisions"];

// SEC-P0.6A : marqueur explicite de version du format persiste. Un etat
// FRAIS (fichier absent, voir loadState ENOENT plus bas) est le SEUL cas ou
// on pose directement CURRENT_SCHEMA_VERSION — un etat CHARGE depuis un
// fichier existant ne l'obtient QUE si le fichier le portait deja lui-meme
// (voir sanitizeState) : jamais invente pour un fichier plus ancien qui ne
// l'a jamais ecrit. C'est orchestrator/stateValidator.js qui decide ensuite
// si un schemaVersion absent (0) peut quand meme etre prouve sur, jamais ce
// module — persistence.js reste volontairement ignorant de ce que "sur"
// veut dire.
const CURRENT_SCHEMA_VERSION = 1;

function defaultState() {
  const state = { schemaVersion: CURRENT_SCHEMA_VERSION };
  for (const key of COLLECTIONS) state[key] = [];
  return state;
}

// HIST-V1B2A : forme cible (future V2, PAS encore active — voir
// CURRENT_SCHEMA_VERSION plus haut, reste a 1 dans ce lot) pour
// state.decisionsRetention : { perProject: { "<projectId>": { evictedCount
// } }, system: { evictedCount } }. Compteurs UNIQUEMENT (jamais de liste
// d'ids evinces, jamais d'horodatage) — voir orchestrator/decisions.js et
// orchestrator/decisionsRetention.js pour ce qui les alimente.
//
// Un champ individuellement mal forme (compteur negatif/non entier) est
// remis a 0 SANS jamais detruire les autres compteurs valides du meme objet
// — meme principe que sanitizeState pour COLLECTIONS ci-dessous, jamais une
// reinitialisation totale pour une seule valeur suspecte.
function sanitizeRetentionCounter(raw) {
  return raw && typeof raw === "object" && Number.isInteger(raw.evictedCount) && raw.evictedCount >= 0
    ? { evictedCount: raw.evictedCount }
    : { evictedCount: 0 };
}

function sanitizeRetention(raw) {
  const perProject = {};
  if (raw && typeof raw === "object" && !Array.isArray(raw) && raw.perProject && typeof raw.perProject === "object" && !Array.isArray(raw.perProject)) {
    for (const [projectId, entry] of Object.entries(raw.perProject)) {
      perProject[projectId] = sanitizeRetentionCounter(entry);
    }
  }
  return { perProject, system: sanitizeRetentionCounter(raw && typeof raw === "object" ? raw.system : null) };
}

// Ne fait confiance a aucun champ individuellement : un objet bien forme
// mais avec un champ du mauvais type (ex: "agents": "oups") est assaini en
// silence vers le defaut de CE champ, sans reinitialiser tout le fichier —
// ce n'est pas une corruption, juste un etat partiel/plus ancien.
function sanitizeState(parsed) {
  const base = defaultState();
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const result = {};
  // 0 signifie explicitement "version inconnue/anterieure a ce marqueur" —
  // jamais confondu avec CURRENT_SCHEMA_VERSION, jamais invente au-dela de ce
  // que le fichier portait reellement.
  result.schemaVersion = Number.isInteger(parsed.schemaVersion) && parsed.schemaVersion >= 0 ? parsed.schemaVersion : 0;
  for (const key of COLLECTIONS) {
    result[key] = Array.isArray(parsed[key]) ? parsed[key] : base[key];
  }
  // HIST-V1B2A : round-trip PUREMENT OPTIONNEL — jamais synthetise pour un
  // fichier qui ne porte pas ce champ (un vrai fichier V1 aujourd'hui n'en a
  // jamais). Preserve/assainit `decisionsRetention` UNIQUEMENT s'il est deja
  // present dans `parsed`, pour que ce champ ne soit jamais silencieusement
  // perdu au prochain load/save d'un fichier qui le porterait deja (tests,
  // ou futur fichier V2 une fois B2B active) — sans jamais faire gagner de
  // semantique V2 a un fichier V1 ordinaire qui ne l'a jamais eu.
  if (parsed.decisionsRetention !== undefined) {
    result.decisionsRetention = sanitizeRetention(parsed.decisionsRetention);
  }
  return result;
}

// Ecriture atomique : fichier temporaire (meme dossier, donc meme volume)
// puis rename. Le rename est atomique au niveau du systeme de fichiers : un
// crash entre les deux ne peut jamais laisser le fichier final tronque ou a
// moitie ecrit — soit l'ancien contenu est encore la, soit le nouveau l'est
// entierement. C'est ce qui garantit "aucune perte silencieuse d'etat".
function saveState(state, file = DEFAULT_STATE_FILE) {
  const dir = path.dirname(file);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = path.join(dir, `.${path.basename(file)}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`);
  fs.writeFileSync(tmp, JSON.stringify(state, null, 2), "utf8");
  fs.renameSync(tmp, file);
}

// Un fichier illisible (JSON invalide, ou JSON valide mais dont la forme de
// base n'est pas un objet) n'est JAMAIS ecrase silencieusement : il est mis
// de cote (.corrupt-<timestamp>) pour inspection manuelle, et un etat vide
// est renvoye avec `recovered: true` pour que l'appelant journalise
// l'incident (voir decisions.js) au lieu de faire comme si de rien n'etait.
function loadState(file = DEFAULT_STATE_FILE) {
  let raw;
  try {
    raw = fs.readFileSync(file, "utf8");
  } catch (err) {
    if (err.code === "ENOENT") return { state: defaultState(), recovered: false, corruptPath: null };
    throw err;
  }

  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return quarantine(file);
  }

  const sanitized = sanitizeState(parsed);
  if (!sanitized) return quarantine(file);

  return { state: sanitized, recovered: false, corruptPath: null };
}

function quarantine(file) {
  const corruptPath = `${file}.corrupt-${Date.now()}`;
  try {
    fs.renameSync(file, corruptPath);
  } catch {
    // si meme le renommage echoue (fichier deja disparu entre-temps...), on
    // continue quand meme avec un etat vide plutot que de planter le serveur.
  }
  return { state: defaultState(), recovered: true, corruptPath };
}

module.exports = {
  DEFAULT_STATE_FILE,
  COLLECTIONS,
  CURRENT_SCHEMA_VERSION,
  defaultState,
  sanitizeState,
  saveState,
  loadState,
  // HIST-V1B2A : infrastructure preparatoire pour la future migration V1->V2
  // (voir orchestrator/teamService.js, migrateToV2 — pas encore appelee en
  // B2A). Exportee pour reutilisation directe par cette migration (meme
  // fonction d'assainissement que sanitizeState, jamais une deuxieme
  // implementation) et par ses tests.
  sanitizeRetention,
};
