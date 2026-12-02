// orchestrator/eventAttribution.js — HIST-V1B1 : resolveur PUR et unique
// pour repondre a "a quel projet appartient cet evenement du journal
// decisions.js ?". Aucun autre module ne doit reimplementer cette regle.
//
// Deux sources d'attribution, JAMAIS une troisieme :
//  1) event.runId -> state.runs (le run DOIT exister et porter un
//     projectId non vide) — la source normale pour l'ecrasante majorite des
//     evenements (task_*, run_*, integration_*, qa_*, remediation_*,
//     agent_created, provider_failover, decisions "run-scoped"...).
//  2) event.payload.projectId — UNIQUEMENT pour les quelques types
//     d'evenements explicitement journalises AVANT qu'un run existe
//     (analyse/edition de proposition) ; jamais utilise pour un type non
//     explicitement liste ci-dessous, meme si un payload contient par
//     hasard un champ "projectId".
//
// Ce module ne fait JAMAIS : deviner via le projet actif/l'espace de travail
// courant, le run le plus recent, un rapprochement par horodatage, une
// proximite sur le systeme de fichiers, ou l'appartenance a projects[] (voir
// la revue de conception HIST-V1B, section 3 : l'attribution ne depend
// JAMAIS de la validite/existence d'un enregistrement projects[]). Aucun
// acces disque, aucune mutation de event/run.

// event.type est TOUJOURS "decision" pour tout evenement journalise via
// decisions.logDecision (voir decisions.js) — la vraie categorie semantique
// vit alors dans event.payload.category, jamais dans event.type. Les deux
// formes sont donc distinguees explicitement ici, jamais confondues.
const PROJECT_SCOPED_WITHOUT_RUN = new Set([
  "plan_rejected", // decisions.logEvent direct, type = le nom semantique
  "analysis_stopped", // decisions.logEvent direct (analyze() interrompu par un Stop-All/Stop), meme forme que plan_rejected
  "decision:team_analysis", // decisions.logDecision, categorie = team_analysis
  "decision:team_proposal_edit", // decisions.logDecision, categorie = team_proposal_edit
]);

function eventKey(event) {
  if (event.type === "decision" && event.payload && typeof event.payload.category === "string") {
    return `decision:${event.payload.category}`;
  }
  return event.type;
}

// Accepte soit un tableau (state.runs tel quel), soit une Map deja indexee
// par id (runsById) — jamais impose a l'appelant de pre-construire une Map
// pour un petit nombre de runs, mais permet a un futur appelant a fort
// volume (retention, V1B2) d'en fournir une sans changer ce contrat.
function findRunById(runs, runId) {
  if (!runs) return null;
  if (typeof runs.get === "function") return runs.get(runId) || null;
  if (Array.isArray(runs)) return runs.find((r) => r && r.id === runId) || null;
  return null;
}

// resolveEventProjectId(event, runs) -> projectId (string) | null
//
// Fonction PURE : ne mute jamais `event` ni les objets de `runs`, ne touche
// jamais au disque. Renvoie null des que l'attribution ne peut pas etre
// etablie avec certitude — jamais une valeur devinee.
function resolveEventProjectId(event, runs) {
  if (!event || typeof event !== "object") return null;

  if (typeof event.runId === "string" && event.runId) {
    const run = findRunById(runs, event.runId);
    if (run && typeof run.projectId === "string" && run.projectId) {
      return run.projectId;
    }
    // runId present mais introuvable/invalide : ne bascule sur
    // payload.projectId que si ce type d'evenement est explicitement
    // liste ci-dessus — en pratique, aucun des types de la liste n'est
    // jamais journalise avec un runId non-null (ils le sont toujours avec
    // null, voir teamService.js), donc cette branche reste inerte
    // aujourd'hui ; conservee pour la fidelite exacte a la regle plutot que
    // supposee impossible.
  }

  if (PROJECT_SCOPED_WITHOUT_RUN.has(eventKey(event))) {
    const projectId = event.payload && event.payload.projectId;
    return typeof projectId === "string" && projectId ? projectId : null;
  }

  return null;
}

module.exports = {
  PROJECT_SCOPED_WITHOUT_RUN,
  eventKey,
  resolveEventProjectId,
};
