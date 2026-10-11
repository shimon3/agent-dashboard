// public/stopAllOutcome.js — logique PURE de classification du resultat de
// POST /api/stop-all (bouton "TOUT ARRETER", voir providers.stopAll dans
// index.html/app.js), separee de app.js pour rester testable sans navigateur
// (meme discipline que public/timelineHelpers.js/chatHelpers.js — voir leurs
// entetes). Aucun acces DOM/fetch/state ici — uniquement une fonction qui
// prend la reponse JSON du serveur et renvoie une classification stable,
// jamais les chaines traduites elles-memes (composees par app.js via t()).
//
// Charge en <script> classique (voir index.html). Le garde
// `typeof module !== "undefined"` en bas ne s'execute jamais dans un
// navigateur — il rend ce fichier require()-able par node:test.

// orchestrator/teamService.js:stopAll() distingue deja cote serveur
// terminated/ownershipLost/unconfirmed/pending/notRunning/stopErrors — AUCUN
// defaut reel cote backend n'a jamais ete demontre (voir l'audit Stop-All) :
// cette fonction se contente de regrouper ces listes DEJA correctes en trois
// categories UX (succes / neutre / erreur), sans jamais presenter un arret
// partiel ou non confirme comme un succes complet (meme principe fail-closed
// que SEC-P0.7C, voir le handler stop-btn individuel existant).
function classifyStopAllOutcome(data) {
  const terminated = (data && data.terminated) || [];
  const ownershipLost = (data && data.ownershipLost) || [];
  const unconfirmed = (data && data.unconfirmed) || [];
  const pending = (data && data.pending) || [];
  const stopErrors = (data && data.stopErrors) || [];

  const hadAnyActivity = terminated.length + ownershipLost.length + unconfirmed.length + pending.length + stopErrors.length > 0;

  if (!hadAnyActivity) {
    // Les deux providers etaient dans notRunning : rien n'etait actif, ce
    // n'est ni un succes ("on a arrete quelque chose") ni un echec.
    return { tone: "neutral", reason: "none-active" };
  }

  if (ownershipLost.length || unconfirmed.length || pending.length || stopErrors.length) {
    // Au moins un provider n'est pas confirme arrete (ou a leve une erreur
    // reelle) : jamais presente comme un succes global, meme si d'autres
    // providers ont bien ete termines (voir `terminated` conserve ici pour
    // que l'appelant puisse quand meme le mentionner si besoin).
    return { tone: "error", reason: "partial-or-failed", terminated, ownershipLost, unconfirmed, pending, stopErrors };
  }

  return { tone: "success", reason: "stopped", terminated };
}

if (typeof module !== "undefined") {
  module.exports = { classifyStopAllOutcome };
}
