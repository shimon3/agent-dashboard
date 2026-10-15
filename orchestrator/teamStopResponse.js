// orchestrator/teamStopResponse.js — SEC-P1C : traduction PURE du resultat de
// teamService.stopRun() (SEC-P1B, arret cible et verifie) en reponse HTTP
// pour POST /api/team/stop. Aucun acces a l'etat, aucune terminaison ici :
// uniquement une classification, testable sans serveur.
//
// Principe fail-closed : `ok: true` UNIQUEMENT quand aucune terminaison OS
// requise n'est restee non prouvee. `stopped` (arret LOGIQUE du run) n'est
// jamais renvoye tel quel : il devient `runLogicallyStopped`, pour qu'aucun
// client ne le prenne pour une preuve de terminaison du processus.
//
// Ordre de gravite (le pire l'emporte quand plusieurs executions sont
// concernees) : stop_error > ownership_lost > unconfirmed > pending >
// execution_mismatch > confirmed > not_required.

const ERROR_STATUS = {
  INVALID_RUN_ID: 400,
  RUN_NOT_FOUND: 404,
  AMBIGUOUS_RUN_SELECTION: 409,
  // Lecture de l'ownership impossible : rien n'a ete fait, une nouvelle
  // tentative peut reussir.
  EXECUTION_READ_FAILED: 503,
};

const OUTCOME_STATUS = {
  confirmed: 200,
  not_required: 200,
  // verified=true cote SEC-P1B : l'execution visee s'est terminee et a ete
  // remplacee par une autre (jamais arretee ici). Rien ne reste a arreter
  // pour CE run.
  execution_mismatch: 200,
  // Demarrage encore en cours : l'arret est enregistre et s'appliquera,
  // mais n'est pas encore prouve.
  pending: 202,
  // Terminaison tentee, jamais prouvee dans les limites existantes.
  unconfirmed: 504,
  // Suivi perdu : le processus peut encore tourner.
  ownership_lost: 500,
  stop_error: 500,
};

const OK_OUTCOMES = new Set(["confirmed", "not_required", "execution_mismatch"]);

function list(value) {
  return Array.isArray(value) ? value : [];
}

function normalizeExecutions(executions) {
  const e = executions || {};
  return {
    confirmed: list(e.confirmed),
    pending: list(e.pending),
    unconfirmed: list(e.unconfirmed),
    ownershipLost: list(e.ownershipLost),
    executionMismatch: list(e.executionMismatch),
    stopErrors: list(e.stopErrors),
  };
}

function outcomeOf(executions) {
  if (executions.stopErrors.length) return "stop_error";
  if (executions.ownershipLost.length) return "ownership_lost";
  if (executions.unconfirmed.length) return "unconfirmed";
  if (executions.pending.length) return "pending";
  if (executions.executionMismatch.length) return "execution_mismatch";
  // not_running -> confirmed { alreadyEnded: true } cote SEC-P1B : rien
  // n'a ete termine par cet appel, la terminaison n'etait pas requise.
  if (executions.confirmed.some((entry) => !entry.alreadyEnded)) return "confirmed";
  return "not_required";
}

function internalError(requestId) {
  return {
    status: 500,
    body: { ok: false, outcome: "error", code: "INTERNAL_ERROR", message: "Une erreur interne est survenue.", requestId },
  };
}

function buildTeamStopResponse(result, requestId) {
  if (!result || typeof result !== "object") return internalError(requestId);

  if (result.error) {
    const code = result.error.code || "STOP_RUN_FAILED";
    const body = { ok: false, outcome: "error", code, message: result.error.message || "", requestId };
    if (result.runId) body.runId = result.runId;
    if (Array.isArray(result.candidateRunIds)) body.candidateRunIds = result.candidateRunIds;
    if (Array.isArray(result.readErrors)) body.readErrors = result.readErrors;
    return { status: ERROR_STATUS[code] || 500, body };
  }

  if (result.alreadyStopped && list(result.stillActive).length) {
    // Run deja arrete mais une execution s'en reclame encore (arret
    // precedent pending/unconfirmed) : jamais "aucun arret necessaire".
    // Rien n'est arrete par cet appel ; seul STOP ALL reessaie.
    return {
      status: 409,
      body: {
        ok: false,
        outcome: "error",
        code: "RUN_STOP_UNRESOLVED",
        message: "Run deja arrete, mais une execution lui appartient encore : utiliser STOP ALL.",
        runLogicallyStopped: false,
        alreadyStopped: true,
        runId: result.runId || null,
        previousStatus: result.previousStatus || null,
        stillActive: list(result.stillActive),
        requestId,
      },
    };
  }

  if (result.alreadyStopped) {
    return {
      status: 200,
      body: {
        ok: true,
        outcome: "not_required",
        runLogicallyStopped: false,
        alreadyStopped: true,
        runId: result.runId || null,
        previousStatus: result.previousStatus || null,
        requestId,
      },
    };
  }

  if (result.stopped !== true) return internalError(requestId);

  const executions = normalizeExecutions(result.executions);
  let outcome = outcomeOf(executions);
  // Garde-fou : un resultat que SEC-P1B n'a pas verifie n'est jamais
  // presente comme un succes, quelle que soit la classification ci-dessus.
  if (OK_OUTCOMES.has(outcome) && result.verified !== true) outcome = "stop_error";
  return {
    status: OUTCOME_STATUS[outcome],
    body: {
      ok: OK_OUTCOMES.has(outcome),
      outcome,
      runLogicallyStopped: true,
      verified: result.verified === true,
      runId: result.runId,
      previousStatus: result.previousStatus || null,
      tasksInterrupted: result.tasksInterrupted || 0,
      clearedFromQueue: result.clearedFromQueue || 0,
      executions,
      untargeted: list(result.untargeted),
      requestId,
    },
  };
}

// Handler Express de POST /api/team/stop, factorise ici pour etre exerce
// par de vraies requetes HTTP en test avec un teamService simule (aucun
// vrai agent). `runId` obligatoire ; stopRun() est ATTENDU ; une exception
// devient une erreur (sendTeamError), jamais un faux succes.
function createTeamStopHandler({ teamService, sendTeamError, logDebug = () => {}, randomUUID }) {
  return async function teamStopHandler(req, res) {
    const requestId = randomUUID();
    const { runId } = req.body || {};
    if (typeof runId !== "string" || !runId.trim()) {
      return res.status(400).json({ ok: false, outcome: "error", code: "INVALID_RUN_ID", message: "runId manquant ou invalide.", requestId });
    }
    try {
      const result = await teamService.stopRun({ requestId, runId });
      const { status, body } = buildTeamStopResponse(result, requestId);
      if (status >= 500) {
        logDebug("error", `[Equipe] Arret du run ${runId} non confirme (requestId=${requestId}, outcome=${body.outcome}, code=${body.code || "-"}).`);
      }
      return res.status(status).json(body);
    } catch (err) {
      return sendTeamError(res, err, requestId);
    }
  };
}

module.exports = { buildTeamStopResponse, createTeamStopHandler, OUTCOME_STATUS, ERROR_STATUS };
