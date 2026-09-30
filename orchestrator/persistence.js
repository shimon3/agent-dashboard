// orchestrator/persistence.js — un seul fichier JSON pour tout l'etat du
// mode Equipe (projects/agents/tasks/runs/reviews/decisions), au meme
// endroit et selon le meme style que usage-state.json/session-state.json
// deja utilises par server.js (~/.agent-dashboard/). N'a AUCUN rapport avec
// le mode maitre/esclave existant, qui reste en memoire comme aujourd'hui.

const fs = require("fs");
const path = require("path");
const os = require("os");

const DEFAULT_STATE_FILE = path.join(os.homedir(), ".agent-dashboard", "orchestrator-state.json");

// HIST-V2A : "projectMilestones" ajoute ici, jamais comme champ dedie a la
// decisionsRetention.js — un membre de COLLECTIONS est deja assaini/default
// a [] pour tout etat existant qui ne le porte pas (voir sanitizeState
// ci-dessous), SANS aucun bump de schemaVersion : contrairement a
// decisionsRetention (HIST-V1B2B), qui necessitait une migration reelle
// (eviction retroactive de decisions[] deja existantes), l'ajout de cette
// collection ne transforme JAMAIS de donnee preexistante — un etat qui ne
// l'a jamais eue obtient simplement [] au chargement, exactement comme
// "reviews"/"decisions" l'ont toujours fait pour un fichier plus ancien qui
// ne les portait pas encore. Voir test/persistence.test.js pour la preuve.
// Historique des conversations (Etape 1) : "conversations" ajoute ici selon
// EXACTEMENT le meme precedent additif que "projectMilestones" ci-dessus —
// un membre de COLLECTIONS est deja assaini/default a [] pour tout etat
// existant qui ne le porte pas, SANS aucun bump de schemaVersion. Ne stocke
// que les METADONNEES de chaque conversation (voir orchestrator/conversations.js)
// — le transcript complet vit dans un fichier separe par conversation (voir
// orchestrator/conversationStore.js), jamais ici.
const COLLECTIONS = ["projects", "agents", "tasks", "runs", "reviews", "decisions", "projectMilestones", "conversations"];

// SEC-P0.6A : marqueur explicite de version du format persiste. Un etat
// FRAIS (fichier absent, voir loadState ENOENT plus bas) est le SEUL cas ou
// on pose directement CURRENT_SCHEMA_VERSION — un etat CHARGE depuis un
// fichier existant ne l'obtient QUE si le fichier le portait deja lui-meme
// (voir sanitizeState) : jamais invente pour un fichier plus ancien qui ne
// l'a jamais ecrit. C'est orchestrator/stateValidator.js qui decide ensuite
// si un schemaVersion absent (0) peut quand meme etre prouve sur, jamais ce
// module — persistence.js reste volontairement ignorant de ce que "sur"
// veut dire.
//
// HIST-V1B2B : passage a 2 — AUTORITE UNIQUE pour la version de schema dans
// tout le depot (voir orchestrator/stateValidator.js, qui derive desormais
// la sienne de celle-ci au lieu de maintenir sa propre valeur independante —
// voir HIST-V1B2 FINAL DESIGN section 1). Un futur bump (3, 4, ...) ne
// touchera plus jamais qu'UNE seule ligne, ici.
const CURRENT_SCHEMA_VERSION = 2;

// HIST-V1B2B : forme V2 par defaut (voir sanitizeRetention plus bas) —
// state.decisionsRetention est desormais un champ REEL d'un etat frais,
// jamais absent (contrairement a B2A ou aucun fichier n'atteignait jamais
// schemaVersion 2 en production) : une toute nouvelle installation demarre
// directement en V2, sans jamais avoir besoin de migrateToV2.
function defaultState() {
  const state = { schemaVersion: CURRENT_SCHEMA_VERSION, decisionsRetention: { perProject: {}, system: { evictedCount: 0 } } };
  for (const key of COLLECTIONS) state[key] = [];
  return state;
}

// HIST-V1B2B : forme V2 de state.decisionsRetention : { perProject: {
// "<projectId>": { evictedCount } }, system: { evictedCount } }. Compteurs
// UNIQUEMENT (jamais de liste d'ids evinces, jamais d'horodatage) — voir
// orchestrator/decisions.js et orchestrator/decisionsRetention.js pour ce
// qui les alimente.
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
  // HIST-V1B2B : round-trip OPTIONNEL au niveau du sanitizer — jamais
  // synthetise ici pour un fichier qui ne porte pas ce champ. Un VRAI
  // fichier V1 anterieur a B2B n'en a jamais eu : il reste absent du
  // resultat de sanitizeState, exactement comme avant — c'est
  // orchestrator/teamService.js:migrateToV2() qui l'ajoute explicitement,
  // UNE FOIS, au moment de la migration (jamais ce module, qui reste
  // volontairement ignorant de la notion de migration). Un fichier qui le
  // porte deja (tout fichier ecrit par du code V2, y compris un etat frais
  // via defaultState() ci-dessus) le voit correctement preserve/assaini.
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
  // Reutilisee directement par orchestrator/teamService.js:migrateToV2 (meme
  // fonction d'assainissement que sanitizeState, jamais une deuxieme
  // implementation) et par ses tests.
  sanitizeRetention,
};
