// Identite metier interne d'une execution Mode Equipe.
//
// Un contexte n'est fiable que s'il a ete cree par createTeamExecutionContext
// dans CE process. La WeakSet joue le role de marque opaque : un objet JSON
// provenant d'une requete HTTP, meme s'il reproduit exactement les cinq
// champs publics, ne peut pas fabriquer cette identite.

const TEAM_TASK_KIND = "team-task";
const trustedContexts = new WeakSet();

function requireIdentifier(value, field) {
  if (typeof value !== "string" || !value.trim()) {
    const err = new Error(`Contexte d'execution Team invalide: ${field} est requis.`);
    err.code = "INVALID_TEAM_EXECUTION_CONTEXT";
    throw err;
  }
  return value;
}

function createTeamExecutionContext({ projectId, runId, taskId, agentId } = {}) {
  const context = Object.freeze({
    kind: TEAM_TASK_KIND,
    projectId: requireIdentifier(projectId, "projectId"),
    runId: requireIdentifier(runId, "runId"),
    taskId: requireIdentifier(taskId, "taskId"),
    agentId: requireIdentifier(agentId, "agentId"),
  });
  trustedContexts.add(context);
  return context;
}

// executionOwnership conserve sa PROPRE copie figee : meme le producteur
// interne du contexte ne partage donc jamais avec le record un objet mutable
// ou une reference dont il pourrait changer l'identite apres le spawn.
function copyTrustedExecutionContext(context) {
  if (context === undefined || context === null) return null;
  if (typeof context !== "object" || !trustedContexts.has(context)) {
    const err = new Error("Contexte d'execution non fiable refuse avant lancement.");
    err.code = "UNTRUSTED_EXECUTION_CONTEXT";
    throw err;
  }
  return createTeamExecutionContext(context);
}

module.exports = {
  TEAM_TASK_KIND,
  createTeamExecutionContext,
  copyTrustedExecutionContext,
};
