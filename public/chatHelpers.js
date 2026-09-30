// public/chatHelpers.js — historique des conversations (Etape 1, correctifs
// de revue) : logique PURE du chat, separee de app.js pour rester testable
// sans navigateur (meme discipline que public/timelineHelpers.js — voir son
// entete). Aucun acces DOM/fetch/state ici — uniquement des fonctions qui
// prennent des valeurs et renvoient des valeurs.
//
// Charge en <script> classique (voir index.html) : les fonctions ci-dessous
// sont donc des globales navigateur ordinaires. Le garde
// `typeof module !== "undefined"` en bas ne s'execute jamais dans un
// navigateur — il rend ce fichier require()-able par node:test.

// Correctif revue Etape 1, defaut #1 : selectionner dans le menu la
// discussion DEJA active (ou la valeur vide "Discussion en cours") doit
// revenir au meme etat live, jamais un passage en lecture seule pour sa
// propre discussion en cours. `activeId` peut etre `null` (aucune
// conversation active pour l'instant) — `selectedId` vide compare alors a
// `null` et matche deja via le premier terme du `||`.
function isSelectingLiveConversation(selectedId, activeId) {
  return !selectedId || selectedId === activeId;
}

// Correctif revue Etape 1, defaut #2 : marque le tour dont `id === turnId`
// comme non sauvegarde, avec le contexte necessaire pour re-tenter plus
// tard (agent/projectId/conversationId — jamais l'agent/projet COURANT au
// moment du clic sur "Reessayer", qui pourrait avoir change). Ne mute
// jamais le tableau recu (nouveau tableau, meme discipline que les modules
// purs cote serveur) ; `turnId` introuvable -> tableau inchange (meme
// reference de contenu, jamais une exception).
function markTurnSaveFailed(turns, turnId, context) {
  const idx = turns.findIndex((t) => t && t.id && t.id === turnId);
  if (idx === -1) return turns;
  const next = turns.slice();
  next[idx] = { ...next[idx], saveFailed: true, saveFailedContext: context };
  return next;
}

// Retire le marqueur saveFailed/saveFailedContext d'un tour apres un
// re-essai reussi — jamais une simple mise a `false` (le champ disparait
// entierement, un tour jamais en echec et un tour dont l'echec est resolu
// doivent etre structurellement identiques).
function clearTurnSaveFailed(turns, turnId) {
  const idx = turns.findIndex((t) => t && t.id === turnId);
  if (idx === -1) return turns;
  const next = turns.slice();
  const { saveFailed, saveFailedContext, ...clean } = next[idx];
  next[idx] = clean;
  return next;
}

if (typeof module !== "undefined") {
  module.exports = {
    isSelectingLiveConversation,
    markTurnSaveFailed,
    clearTurnSaveFailed,
  };
}
