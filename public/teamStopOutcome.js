// public/teamStopOutcome.js — SEC-P1C : logique PURE de classification de la
// reponse HTTP de POST /api/team/stop (bouton "Arreter l'equipe", voir
// #teamStopBtn dans index.html/app.js). Meme discipline que
// public/stopAllOutcome.js : aucun acces DOM/fetch/state, jamais les chaines
// traduites elles-memes (composees par app.js via t()).
//
// Charge en <script> classique (voir index.html). Le garde
// `typeof module !== "undefined"` en bas ne s'execute jamais dans un
// navigateur — il rend ce fichier require()-able par node:test.

// Cles i18n par resultat. `outcome` vient du serveur
// (orchestrator/teamStopResponse.js) ; toute valeur inconnue est traitee
// comme une erreur, jamais comme un succes.
const TEAM_STOP_OUTCOME_KEYS = {
  confirmed: "run.stopConfirmed",
  not_required: "run.stopNotRequired",
  execution_mismatch: "run.stopExecutionMismatch",
  pending: "run.stopPending",
  unconfirmed: "run.stopUnconfirmed",
  ownership_lost: "run.stopOwnershipLost",
  stop_error: "run.stopError",
};

const TEAM_STOP_ERROR_KEYS = {
  INVALID_RUN_ID: "run.stopInvalidRun",
  RUN_NOT_FOUND: "run.stopRunNotFound",
  AMBIGUOUS_RUN_SELECTION: "run.stopAmbiguous",
  EXECUTION_READ_FAILED: "run.stopReadFailed",
  RUN_STOP_UNRESOLVED: "run.stopUnresolved",
};

const OUTCOME_CATEGORY = {
  pending: "pending",
  unconfirmed: "unconfirmed",
  ownership_lost: "ownershipLost",
  stop_error: "stopErrors",
  execution_mismatch: "executionMismatch",
};

function providersFor(details, category) {
  const entry = details.find((d) => d.category === category);
  return entry ? entry.providers : [];
}

// Succes UNIQUEMENT si le serveur a repondu 200, ok:true et une terminaison
// confirmee ou non necessaire. `runLogicallyStopped`/`stopped` ne sont
// JAMAIS lus comme preuve d'une terminaison OS.
function classifyTeamStopOutcome(httpStatus, data) {
  if (!data || typeof data !== "object") {
    return { tone: "error", outcome: "error", key: "run.stopFailed", details: [] };
  }
  const outcome = typeof data.outcome === "string" ? data.outcome : "error";

  if (outcome === "error" || !TEAM_STOP_OUTCOME_KEYS[outcome]) {
    const key = TEAM_STOP_ERROR_KEYS[data.code] || "run.stopFailed";
    // RUN_STOP_UNRESOLVED : nomme les providers dont une execution
    // appartient encore au run (stillActive).
    const agents = Array.isArray(data.stillActive)
      ? [...new Set(data.stillActive.map((e) => e && e.provider).filter(Boolean))]
      : [];
    return { tone: "error", outcome: "error", code: data.code || null, key, agents, details: [] };
  }

  const okResponse = httpStatus === 200 && data.ok === true;
  const executions = data.executions || {};
  const details = [];
  for (const [category, list] of [
    ["pending", executions.pending],
    ["unconfirmed", executions.unconfirmed],
    ["ownershipLost", executions.ownershipLost],
    ["executionMismatch", executions.executionMismatch],
    ["stopErrors", executions.stopErrors],
  ]) {
    if (Array.isArray(list) && list.length) {
      details.push({ category, providers: [...new Set(list.map((e) => e && e.provider).filter(Boolean))] });
    }
  }

  if (outcome === "confirmed" || outcome === "not_required") {
    if (!okResponse) return { tone: "error", outcome: "error", key: "run.stopFailed", details };
    return { tone: outcome === "confirmed" ? "success" : "neutral", outcome, key: TEAM_STOP_OUTCOME_KEYS[outcome], details };
  }
  if (outcome === "execution_mismatch") {
    // Rien ne reste a arreter pour CE run, mais ce n'est pas un arret
    // effectue par cet appel : ton neutre, jamais "succes".
    if (!okResponse) return { tone: "error", outcome: "error", key: "run.stopFailed", details };
    return { tone: "neutral", outcome, key: TEAM_STOP_OUTCOME_KEYS[outcome], agents: providersFor(details, "executionMismatch"), details };
  }
  const agents = providersFor(details, OUTCOME_CATEGORY[outcome]);
  if (outcome === "pending") {
    return { tone: "neutral", outcome, key: TEAM_STOP_OUTCOME_KEYS[outcome], agents, details };
  }
  // unconfirmed / ownership_lost / stop_error : jamais un succes.
  return { tone: "error", outcome, key: TEAM_STOP_OUTCOME_KEYS[outcome], agents, details };
}

if (typeof module !== "undefined") {
  module.exports = { classifyTeamStopOutcome, TEAM_STOP_OUTCOME_KEYS, TEAM_STOP_ERROR_KEYS };
}
