// orchestrator/shutdownDiagnostics.js — SHUTDOWN-P1 : marqueur local,
// non sensible, ecrit UNIQUEMENT quand orchestrator/shutdownCoordinator.js
// n'a pas pu confirmer que tous les processus trackees etaient reellement
// arretes avant la fermeture (delai de 5000ms atteint, erreur de
// stopAllChildren, ou ownership restee ownership_lost/stop_unconfirmed/
// pending). Jamais ecrit sur le chemin propre (voir shutdownCoordinator.js).
//
// Ecriture atomique minimale et INDEPENDANTE de orchestrator/persistence.js
// (volontaire : persistence.js porte un schema specifique au mode Equipe
// — COLLECTIONS/decisionsRetention/migrations — sans rapport avec ce
// marqueur ; coupler les deux ferait porter a l'un des changements futurs
// de l'autre). Le motif tmp-puis-rename reste le meme principe deja prouve
// ailleurs dans ce depot.
//
// Contenu DELIBEREMENT minimal : jamais de PID (ephemere, non actionnable
// apres redemarrage), jamais de chemin de projet, jamais de contenu de
// prompt, jamais d'ownershipId interne — uniquement de quoi informer
// honnetement l'utilisateur sans rien exposer de sensible.

const fs = require("fs");
const path = require("path");
const os = require("os");

const DEFAULT_FILE = path.join(os.homedir(), ".agent-dashboard", "last-shutdown.json");

const SCHEMA_VERSION = 1;

function writeAtomic(file, data) {
  const dir = path.dirname(file);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = path.join(dir, `.${path.basename(file)}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`);
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2), "utf8");
  fs.renameSync(tmp, file);
}

// recordUnresolvedShutdown({ reasonCode, unresolvedProviders, deadlineMs, elapsedMs, file, now })
//
// reasonCode : "deadline_exceeded" | "stopAllChildren_error" | "unresolved_ownership"
//   — jamais le message d'erreur brut (pourrait contenir un chemin/detail
//   technique non destine a l'utilisateur) : uniquement ce tag fixe.
// unresolvedProviders : ["claude"|"codex", ...] — UNIQUEMENT quand on les
//   connait reellement (cas "unresolved_ownership", ou stopAllChildren()
//   a reellement resolu avec un detail par provider). Vide sinon : jamais
//   invente pour "deadline_exceeded"/"stopAllChildren_error", ou l'on ne
//   sait pas encore, au moment de l'ecriture, lesquels etaient en cause.
function recordUnresolvedShutdown({
  reasonCode,
  unresolvedProviders = [],
  deadlineMs,
  elapsedMs,
  file = DEFAULT_FILE,
  now = Date.now,
}) {
  const marker = {
    schemaVersion: SCHEMA_VERSION,
    at: new Date(now()).toISOString(),
    reasonCode,
    unresolvedProviders: Array.isArray(unresolvedProviders) ? [...unresolvedProviders] : [],
    deadlineMs,
    elapsedMs,
  };
  writeAtomic(file, marker);
  return marker;
}

// consumePendingShutdownWarning({ file, logDebug, fsImpl }) -> marker | null
//
// Lit PUIS consomme le fichier (jamais un etat "echec passe" qui resterait
// indefiniment, voir l'investigation SANDBOX_NOT_WRITABLE — meme lecon
// appliquee ici) : un appel ulterieur REUSSI ne revoit plus jamais le meme
// marqueur. Un contenu illisible (JSON invalide/forme inattendue) est
// traite comme "rien a montrer", jamais comme une raison de planter ou de
// boucler.
//
// CORRECTIF REVUE (defaut non bloquant #1) : la consommation tente d'abord
// un RENOMMAGE du fichier canonique vers un nom voisin, puis seulement la
// suppression de ce voisin — plutot qu'une suppression directe unique.
// Sur Windows, un verrou transitoire (antivirus/synchronisation cloud qui
// retient brievement un handle) ne bloque pas toujours les DEUX operations
// de la meme facon ; tenter les deux donne une meilleure chance de reussir
// sans jamais introduire de boucle ni de delai d'attente. Si le RENOMMAGE
// reussit, le chemin canonique est deja libere pour tout lecteur FUTUR —
// peu importe que la suppression du voisin renomme reussisse ensuite ou
// non (au pire, un fichier `.consumed-*` benin et non lu par ce module
// reste sur disque). Si NI le renommage NI un dernier recours de
// suppression directe ne reussissent (erreur de permission/E-S
// PERSISTANTE), ce module ne pretend JAMAIS avoir reussi : il le
// journalise honnetement et retourne quand meme le contenu deja lu (pour
// ne pas perdre l'avertissement DE CETTE fois-ci), en acceptant que la
// deduplication ne soit alors pas garantie pour le lancement suivant —
// limite connue et documentee, jamais masquee.
//
// ENOENT (fichier absent, le cas le plus frequent) est distingue
// explicitement de toute autre erreur de lecture (permission/E-S) : le
// premier est silencieux (rien a montrer, situation normale), le second
// est journalise (voir logDebug) pour rester honnetement visible au lieu
// de disparaitre sans trace.
//
// fsImpl : injectable pour des tests deterministes (voir
// test/shutdownDiagnostics.test.js) — defaut le vrai module "fs", aucun
// appelant de production existant n'a besoin de le fournir.
function consumePendingShutdownWarning({ file = DEFAULT_FILE, logDebug = () => {}, fsImpl = fs } = {}) {
  let raw;
  try {
    raw = fsImpl.readFileSync(file, "utf8");
  } catch (err) {
    if (err && err.code === "ENOENT") return null;
    logDebug(
      "error",
      `SHUTDOWN-P1: lecture du marqueur de fermeture impossible (${(err && err.code) || "erreur inconnue"}) — aucun avertissement ne pourra etre affiche a ce lancement.`
    );
    return null;
  }

  const consumedPath = `${file}.consumed-${process.pid}-${Date.now()}`;
  let canonicalCleared = false;
  try {
    fsImpl.renameSync(file, consumedPath);
    canonicalCleared = true;
  } catch (err) {
    if (err && err.code === "ENOENT") {
      // Disparu entre la lecture et ce renommage (course avec un autre
      // consommateur) : rien de plus a nettoyer, le contenu deja lu reste
      // valable a retourner.
      canonicalCleared = true;
    } else {
      // Dernier recours : suppression DIRECTE de l'original (une seule
      // tentative, jamais une boucle).
      try {
        fsImpl.unlinkSync(file);
        canonicalCleared = true;
      } catch (err2) {
        if (err2 && err2.code === "ENOENT") canonicalCleared = true;
      }
    }
  }
  if (canonicalCleared) {
    // Nettoyage best-effort du voisin renomme : son echec ne doit jamais
    // faire regresser ce qui compte deja ("une seule fois" est garanti par
    // la liberation du chemin CANONIQUE ci-dessus, pas par ce nettoyage).
    try {
      fsImpl.unlinkSync(consumedPath);
    } catch {
      /* debris benin, jamais lu par ce module */
    }
  } else {
    // NI le renommage NI la suppression directe n'ont reussi : le fichier
    // original existe TOUJOURS a son chemin canonique. Jamais presente
    // comme consomme — journalise honnetement que la deduplication n'est
    // pas garantie pour cette fois (le marqueur sera relu, avec le meme
    // contenu, au prochain appel).
    logDebug(
      "error",
      `SHUTDOWN-P1: impossible de consommer definitivement le marqueur de fermeture (${file}) — une erreur de systeme de fichiers persistante empeche de garantir un affichage unique ; il pourra reapparaitre au prochain lancement.`
    );
  }

  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || !Array.isArray(parsed.unresolvedProviders)) return null;
  return parsed;
}

module.exports = { DEFAULT_FILE, recordUnresolvedShutdown, consumePendingShutdownWarning };
