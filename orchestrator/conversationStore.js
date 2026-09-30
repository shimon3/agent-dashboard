// orchestrator/conversationStore.js — I/O du transcript d'UNE conversation.
// Separe deliberement de orchestrator-state.json (voir l'audit de conception
// "sauvegarde des conversations") : ce dernier est reecrit EN ENTIER a
// chaque persistence.saveState (voir orchestrator/persistence.js) — y stocker
// des transcripts (texte libre, potentiellement des blocs de code volumineux)
// reecrirait tout l'etat Equipe a chaque message de chat, un cout et un rayon
// de risque disproportionnes face a un enregistrement projectMilestones. Un
// fichier PAR conversation garde chaque ecriture bornee a la taille d'UNE
// conversation, jamais de tout l'etat de l'app.
//
// Meme discipline d'ecriture atomique que persistence.js:saveState (tmp+rename
// dans le meme dossier) et meme traitement de fichier corrompu que
// persistence.js:loadState (mis de cote en .corrupt-<timestamp>, jamais
// ecrase silencieusement) — deux modules independants, meme conventions,
// jamais une dependance croisee entre eux.

const fs = require("fs");
const path = require("path");
const os = require("os");

const DEFAULT_CONVERSATIONS_DIR = path.join(os.homedir(), ".agent-dashboard", "conversations");

// projectId/conversationId sont deja valides en amont (format 16-hex / uuid)
// par orchestrator/teamService.js avant d'atteindre ce module — mais on
// n'ecrit jamais un chemin construit a partir d'une chaine non verifiee ici
// non plus : path.join sur deux segments deja contraints par le format des
// appelants (jamais un `..`/separateur possible dans un projectId 16-hex ou
// un uuid v4).
function conversationFilePath(conversationsDir, projectId, conversationId) {
  return path.join(conversationsDir, projectId, `${conversationId}.json`);
}

function saveTranscript(turns, file) {
  const dir = path.dirname(file);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = path.join(dir, `.${path.basename(file)}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`);
  fs.writeFileSync(tmp, JSON.stringify({ turns }, null, 2), "utf8");
  fs.renameSync(tmp, file);
}

function quarantine(file) {
  const corruptPath = `${file}.corrupt-${Date.now()}`;
  try {
    fs.renameSync(file, corruptPath);
  } catch {
    // Meme principe que persistence.js:quarantine : si meme le renommage
    // echoue (fichier deja disparu entre-temps...), on continue quand meme
    // avec un transcript vide plutot que de planter le serveur.
  }
  return { turns: [], recovered: true, corruptPath };
}

// Absent (ENOENT, conversation jamais encore ecrite sur disque — cree en
// memoire mais son premier tour n'a pas encore ete ajoute) -> transcript
// vide, jamais une erreur : c'est l'etat normal d'une conversation flambant
// neuve, pas une corruption.
function loadTranscript(file) {
  let raw;
  try {
    raw = fs.readFileSync(file, "utf8");
  } catch (err) {
    if (err.code === "ENOENT") return { turns: [], recovered: false, corruptPath: null };
    throw err;
  }

  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return quarantine(file);
  }

  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed) || !Array.isArray(parsed.turns)) {
    return quarantine(file);
  }

  return { turns: parsed.turns, recovered: false, corruptPath: null };
}

module.exports = {
  DEFAULT_CONVERSATIONS_DIR,
  conversationFilePath,
  saveTranscript,
  loadTranscript,
};
