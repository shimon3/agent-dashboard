// orchestrator/stateValidator.js — SEC-P0.6A : validation STRUCTURELLE de
// l'etat restaure (orchestrator-state.json), appelee UNE SEULE FOIS au
// demarrage (voir teamService.js:init()), AVANT taskManager.reconcileAfterRestart
// et donc avant que quoi que ce soit puisse etre planifie/dispatche.
//
// Module volontairement PUR : ne mute jamais un enregistrement, ne touche
// jamais au disque/Git lui-meme (sauf via projectContext.resolveRunProjectContext,
// deja la primitive canonique SEC-P0.3 — jamais reimplementee ici). Ce module
// se contente de DECIDER ce qui est invalide ; c'est teamService.js qui
// applique les consequences (taskManager.forceFail / agentModel.disableAgent /
// escalateToHumanReview), jamais ce module.
//
// Perimetre volontaire (voir l'audit SEC-P0.6, section 19/21) : seul l'etat
// qui pourrait encore PARTICIPER A LA PLANIFICATION est valide en profondeur.
// Un run deja termine (TERMINAL_RUN_STATUSES) ne peut plus jamais redevenir
// actif (voir taskManager.TRANSITIONS et teamService.ACTIVE_RUN_STATUSES) :
// le valider ne changerait rien a la surface d'attaque reelle, et mettrait en
// quarantaine de l'historique purement informatif (rapports, run "done"/
// "failed" ancien) pour un defaut qui ne peut plus jamais etre exploite. Un
// statut de run AMBIGU (ni actif ni terminal reconnu) est en revanche TOUJOURS
// traite comme s'il pouvait etre actif — jamais suppose inoffensif.
//
// SEC-P0.6B (a venir, PAS ce module) : la revalidation du worktree restaure
// au moment du dispatch (containment sous ~/.agent-dashboard/worktrees,
// distinction avec le dossier projet, branche attendue) n'est PAS traitee
// ici — seule la FORME de task.worktreePath/branchName/baseCommit/
// integratedCommit (string ou null) est verifiee, jamais leur autorite au
// moment de choisir un cwd d'execution.

const taskManager = require("./taskManager");
const agentModel = require("./agentModel");
const projectContext = require("./projectContext");
const persistence = require("./persistence");

// HIST-V1B2B : n'est PLUS une valeur independante — persistence.js est
// desormais l'AUTORITE UNIQUE pour la version de schema courante dans tout
// le depot (voir HIST-V1B2 FINAL DESIGN section 1 : la revue independante de
// B2A avait prouve qu'une seconde constante maintenue a la main ici pouvait
// silencieusement diverger de celle de persistence.js, faisant passer un
// etat V2 fraichement migre pour "legacy"). persistence.js n'a AUCUNE
// dependance vers ce module (aucun cycle possible, verifie) : deriver la
// valeur ici plutot que de la dupliquer garantit qu'un futur bump de schema
// (3, 4, ...) ne touche plus jamais qu'UNE seule ligne, dans persistence.js.
// Reste exportee sous le meme nom pour compatibilite (rien d'autre dans le
// depot ne la consomme aujourd'hui, mais rien n'empeche que ce soit le cas
// demain).
const CURRENT_SCHEMA_VERSION = persistence.CURRENT_SCHEMA_VERSION;

const REASON_CODES = Object.freeze({
  SCHEMA_INVALID: "STATE_SCHEMA_INVALID",
  PROJECT_CONTEXT_INVALID: "STATE_PROJECT_CONTEXT_INVALID",
  GRAPH_INVALID: "STATE_GRAPH_INVALID",
  PERMISSION_INVALID: "STATE_PERMISSION_INVALID",
  STATUS_INVALID: "STATE_STATUS_INVALID",
  LEGACY_UNSAFE: "STATE_LEGACY_UNSAFE",
  // SEC-P0.6B : jamais STATE_PROJECT_CONTEXT_INVALID/STATE_GRAPH_INVALID —
  // ce code couvre SPECIFIQUEMENT l'absence de confiance dans le worktree
  // utilise comme cwd d'execution (containment/registration Git/branche/
  // distinction avec le project root), jamais la forme de l'etat lui-meme
  // (deja couverte par SCHEMA_INVALID plus haut) ni le contexte projet du
  // run (PROJECT_CONTEXT_INVALID). Voir teamService.validateTaskWorktreeTrust,
  // seul point d'attribution de ce code.
  WORKTREE_UNTRUSTED: "STATE_WORKTREE_UNTRUSTED",
});

// Miroir de teamService.ACTIVE_RUN_STATUSES/TERMINAL_RUN_STATUSES : jamais un
// require("./teamService") ici, qui creerait une dependance circulaire
// (teamService -> stateValidator -> teamService). teamService.js passe sa
// VRAIE liste vivante via options.activeRunStatuses/terminalRunStatuses a
// chaque appel reel (voir son init()) ; ces valeurs par defaut ne servent
// qu'aux appels directs de ce module (tests en isolation).
const DEFAULT_ACTIVE_RUN_STATUSES = ["planning", "executing"];
const DEFAULT_TERMINAL_RUN_STATUSES = ["done", "failed", "stopped", "needs_human_review"];

function isNonEmptyString(v) {
  return typeof v === "string" && v.length > 0;
}
function isStringOrNull(v) {
  return v === null || v === undefined || typeof v === "string";
}
function issue(code, reason) {
  return { ok: false, code, reason };
}
const OK = { ok: true };

// --- Validation de forme d'un enregistrement individuel ---------------------

function validateAgentShape(agent) {
  if (!agent || typeof agent !== "object" || Array.isArray(agent)) return issue(REASON_CODES.SCHEMA_INVALID, "agent_not_object");
  if (!isNonEmptyString(agent.id)) return issue(REASON_CODES.SCHEMA_INVALID, "agent_id");
  if (!isNonEmptyString(agent.role)) return issue(REASON_CODES.SCHEMA_INVALID, "agent_role");
  if (!isNonEmptyString(agent.runId)) return issue(REASON_CODES.SCHEMA_INVALID, "agent_runId");
  if (!isNonEmptyString(agent.projectId)) return issue(REASON_CODES.SCHEMA_INVALID, "agent_projectId");
  if (!agentModel.isValidProvider(agent.provider)) return issue(REASON_CODES.STATUS_INVALID, "agent_provider");
  if (!agentModel.AGENT_STATUSES.includes(agent.status)) return issue(REASON_CODES.STATUS_INVALID, "agent_status");
  // Forme uniquement : jamais la LISTE de valeurs autorisees pour ce role —
  // c'est agentModel.sanitizePermissions (SEC-P0.2), deja appelee SANS
  // CONDITION avant chaque dispatch (teamService.executeTask) et JAMAIS
  // modifiee ici, qui reste la SEULE autorite reelle sur l'ensemble effectif
  // de permissions. Un tableau de chaines mal forme a ce niveau est un
  // defaut structurel (JSON trafique/corrompu), pas une tentative
  // d'escalade qui pourrait fonctionner : SEC-P0.2 la neutraliserait de
  // toute facon au moment de l'executer.
  if (agent.permissions !== undefined) {
    if (!Array.isArray(agent.permissions) || agent.permissions.some((p) => typeof p !== "string")) {
      return issue(REASON_CODES.PERMISSION_INVALID, "agent_permissions_shape");
    }
  }
  return OK;
}

function validateTaskShape(task) {
  if (!task || typeof task !== "object" || Array.isArray(task)) return issue(REASON_CODES.SCHEMA_INVALID, "task_not_object");
  if (!isNonEmptyString(task.id)) return issue(REASON_CODES.SCHEMA_INVALID, "task_id");
  if (!isNonEmptyString(task.runId)) return issue(REASON_CODES.SCHEMA_INVALID, "task_runId");
  if (!taskManager.STATUSES.includes(task.status)) return issue(REASON_CODES.STATUS_INVALID, "task_status");
  if (!Array.isArray(task.dependencies) || task.dependencies.some((d) => typeof d !== "string")) {
    return issue(REASON_CODES.SCHEMA_INVALID, "task_dependencies");
  }
  if (!Array.isArray(task.files)) return issue(REASON_CODES.SCHEMA_INVALID, "task_files");
  if (task.taskType !== undefined && !taskManager.TASK_TYPES.includes(task.taskType)) {
    return issue(REASON_CODES.STATUS_INVALID, "task_taskType");
  }
  if (task.integrationStatus !== undefined && !taskManager.INTEGRATION_STATUSES.includes(task.integrationStatus)) {
    return issue(REASON_CODES.STATUS_INVALID, "task_integrationStatus");
  }
  if (task.integrationOwnerTaskId !== undefined && task.integrationOwnerTaskId !== null && !isNonEmptyString(task.integrationOwnerTaskId)) {
    return issue(REASON_CODES.SCHEMA_INVALID, "task_integrationOwnerTaskId");
  }
  // Forme uniquement (string ou null) — jamais leur AUTORITE au moment du
  // dispatch : voir l'entete de ce fichier, c'est le perimetre volontairement
  // exclu de SEC-P0.6A (SEC-P0.6B separement).
  if (!isStringOrNull(task.worktreePath)) return issue(REASON_CODES.SCHEMA_INVALID, "task_worktreePath");
  if (!isStringOrNull(task.branchName)) return issue(REASON_CODES.SCHEMA_INVALID, "task_branchName");
  // SEC-P0.6B-FIX1 — defense en profondeur UNIQUEMENT : un worktreePath
  // present sans branchName exploitable (absente/vide/espaces) est deja
  // rejete de facon INDEPENDANTE et fail-closed par
  // worktreeService.validateWorktreeTrust, la VRAIE frontiere de securite
  // (revalidee a chaque dispatch, y compris a travers la fenetre TOCTOU —
  // voir teamService.validateTaskWorktreeTrust). Cette verification ICI ne
  // remplace jamais celle-la : meme si elle etait retiree, le cwd d'un agent
  // resterait protege. Elle sert seulement a mettre en quarantaine cet etat
  // incoherent DES le redemarrage plutot que d'attendre le premier dispatch.
  if (isNonEmptyString(task.worktreePath) && (typeof task.branchName !== "string" || !task.branchName.trim())) {
    return issue(REASON_CODES.SCHEMA_INVALID, "task_worktreePath_without_branchName");
  }
  if (!isStringOrNull(task.baseCommit)) return issue(REASON_CODES.SCHEMA_INVALID, "task_baseCommit");
  if (!isStringOrNull(task.integratedCommit)) return issue(REASON_CODES.SCHEMA_INVALID, "task_integratedCommit");
  if (task.provider !== undefined && task.provider !== null && !agentModel.isValidProvider(task.provider)) {
    return issue(REASON_CODES.STATUS_INVALID, "task_provider");
  }
  return OK;
}

// HIST-V1A : validation de FORME + coherence interne d'un enregistrement
// projects[] — jamais une resolution disque (pas de fs.realpathSync ici,
// contrairement a validateRunProjectContext plus bas) : un dossier de projet
// deplace/supprime depuis l'ecriture de cet enregistrement ne doit JAMAIS le
// faire mettre en quarantaine (voir la discussion V1 "missing/moved
// project" — la joignabilite est une question de LECTURE, jamais de
// validite structurelle). Seule la coherence INTERNE est verifiee : le
// projectId enregistre doit correspondre exactement a
// projectContext.computeProjectId(SON PROPRE path stocke) — un ecart ne peut
// venir que d'un JSON trafique/corrompu, jamais d'un dossier deplace (deplacer
// un dossier ne change ni le path ni le projectId DEJA enregistres, seule une
// PROCHAINE ouverture recalculerait un projectId different pour le nouveau
// chemin — voir projectRegistry.registerProjectOpen).
function validateProjectShape(project) {
  if (!project || typeof project !== "object" || Array.isArray(project)) return issue(REASON_CODES.SCHEMA_INVALID, "project_not_object");
  if (!isNonEmptyString(project.projectId)) return issue(REASON_CODES.SCHEMA_INVALID, "project_projectId");
  if (!isNonEmptyString(project.path)) return issue(REASON_CODES.SCHEMA_INVALID, "project_path");
  if (!isNonEmptyString(project.displayName)) return issue(REASON_CODES.SCHEMA_INVALID, "project_displayName");
  if (!isNonEmptyString(project.firstOpenedAt)) return issue(REASON_CODES.SCHEMA_INVALID, "project_firstOpenedAt");
  if (!isNonEmptyString(project.lastOpenedAt)) return issue(REASON_CODES.SCHEMA_INVALID, "project_lastOpenedAt");
  // Jamais recalcule/corrige ici : une incoherence est DETECTEE, jamais
  // reparee (voir l'entete du fichier — ce module decide, teamService.js
  // applique la consequence, toujours une quarantaine, jamais une reecriture
  // silencieuse d'un champ qui deviendrait une identite devinee).
  if (projectContext.computeProjectId(project.path) !== project.projectId) {
    return issue(REASON_CODES.PROJECT_CONTEXT_INVALID, "project_projectId_mismatch");
  }
  return OK;
}

function validateRunShape(run, { activeRunStatuses, terminalRunStatuses }) {
  if (!run || typeof run !== "object" || Array.isArray(run)) return issue(REASON_CODES.SCHEMA_INVALID, "run_not_object");
  if (!isNonEmptyString(run.id)) return issue(REASON_CODES.SCHEMA_INVALID, "run_id");
  if (!isNonEmptyString(run.projectId)) return issue(REASON_CODES.SCHEMA_INVALID, "run_projectId");
  const known = activeRunStatuses.includes(run.status) || terminalRunStatuses.includes(run.status);
  if (!known) return issue(REASON_CODES.STATUS_INVALID, "run_status");
  return OK;
}

// SEC-P0.3 : reutilise integralement projectContext.resolveRunProjectContext
// (canonicalisation via realpath + comparaison de projectId deja calcule) —
// jamais une seconde implementation qui pourrait diverger.
function validateRunProjectContext(run) {
  if (
    !run.projectContext ||
    typeof run.projectContext !== "object" ||
    typeof run.projectContext.root !== "string" ||
    typeof run.projectContext.projectId !== "string"
  ) {
    return issue(REASON_CODES.PROJECT_CONTEXT_INVALID, "run_projectContext_shape");
  }
  const resolved = projectContext.resolveRunProjectContext(run);
  if (!resolved.ok) return issue(REASON_CODES.PROJECT_CONTEXT_INVALID, resolved.code);
  return OK;
}

// --- Graphe : IDs et relations ----------------------------------------------

function findDuplicateIds(records) {
  const seen = new Set();
  const duplicates = new Set();
  for (const r of records) {
    if (!r || typeof r.id !== "string") continue;
    if (seen.has(r.id)) duplicates.add(r.id);
    else seen.add(r.id);
  }
  return duplicates;
}

// Fonction pure : ne mute rien, renvoie uniquement des ENSEMBLES D'IDS —
// jamais de reference d'objet ici (une meme id peut, en cas de tampering,
// designer PLUSIEURS objets distincts dans le tableau source ; c'est
// validateState, plus bas, qui revisite le tableau original pour marquer
// TOUTES les copies concernees, jamais une seule au hasard).
function validateGraph(runs, tasks, agents) {
  const duplicateRunIds = findDuplicateIds(runs);
  const duplicateTaskIds = findDuplicateIds(tasks);
  const duplicateAgentIds = findDuplicateIds(agents);

  const runIds = new Set(runs.filter((r) => r && typeof r.id === "string").map((r) => r.id));
  const taskById = new Map(tasks.filter((t) => t && typeof t.id === "string").map((t) => [t.id, t]));

  const orphanTaskIds = new Set();
  for (const t of tasks) {
    if (!t || typeof t.id !== "string" || typeof t.runId !== "string") continue;
    if (!runIds.has(t.runId)) orphanTaskIds.add(t.id);
  }

  // Reutilise taskManager.validateDependenciesExist (deja teste, deja source
  // de verite) pour DETECTER le probleme, mais reconstruit ici la liste
  // PRECISE des taches fautives (le message d'erreur original ne cible
  // qu'une seule dependance a la fois) — jamais une deuxieme logique de
  // decision, seulement une deuxieme passe de collecte.
  const danglingDependencyTaskIds = new Set();
  if (!taskManager.validateDependenciesExist(tasks).ok) {
    const knownTaskIds = new Set(tasks.filter((t) => t && typeof t.id === "string").map((t) => t.id));
    for (const t of tasks) {
      if (!t || typeof t.id !== "string" || !Array.isArray(t.dependencies)) continue;
      if (t.dependencies.some((dep) => !knownTaskIds.has(dep))) danglingDependencyTaskIds.add(t.id);
    }
  }

  // Reutilise taskManager.detectCycle (DFS 3 couleurs, deja teste) — jamais
  // reimplemente ici.
  const cycle = taskManager.detectCycle(tasks);
  const cycleTaskIds = new Set(cycle || []);
  const cycleRunIds = new Set();
  for (const id of cycleTaskIds) {
    const t = taskById.get(id);
    if (t && typeof t.runId === "string") cycleRunIds.add(t.runId);
  }

  // integrationOwnerTaskId : doit exister, appartenir au MEME run, jamais
  // s'auto-referencer, jamais former de cycle de propriete (A possede B qui
  // possede A). Voir teamService.resolveIntegrationOwner pour l'equivalent
  // en usage normal — ici, on ne fait que DETECTER une incoherence deja
  // presente dans l'etat restaure, jamais suivre une chaine en confiance.
  const invalidOwnershipTaskIds = new Set();
  for (const t of tasks) {
    if (!t || typeof t.id !== "string") continue;
    const ownerId = t.integrationOwnerTaskId;
    if (ownerId === undefined || ownerId === null) continue;
    if (ownerId === t.id) {
      invalidOwnershipTaskIds.add(t.id);
      continue;
    }
    const owner = taskById.get(ownerId);
    if (!owner) {
      invalidOwnershipTaskIds.add(t.id);
      continue;
    }
    if (owner.runId !== t.runId) {
      invalidOwnershipTaskIds.add(t.id);
      continue;
    }
    const seen = new Set([t.id]);
    let current = owner;
    let cyclic = false;
    while (current && current.integrationOwnerTaskId) {
      if (seen.has(current.id)) {
        cyclic = true;
        break;
      }
      seen.add(current.id);
      current = taskById.get(current.integrationOwnerTaskId);
    }
    if (cyclic) invalidOwnershipTaskIds.add(t.id);
  }

  return {
    duplicateRunIds,
    duplicateTaskIds,
    duplicateAgentIds,
    orphanTaskIds,
    danglingDependencyTaskIds,
    cycleTaskIds,
    cycleRunIds,
    invalidOwnershipTaskIds,
  };
}

// --- Orchestration -----------------------------------------------------------

// Renvoie des references DIRECTES aux objets source (jamais seulement leur
// id) : un enregistrement si malforme qu'il n'a meme pas d'id exploitable
// (voir validateRunShape/validateTaskShape/validateAgentShape) doit quand
// meme pouvoir etre mis en quarantaine par l'appelant — un id absent ne doit
// JAMAIS devenir une echappatoire.
function validateState(state, options = {}) {
  const activeRunStatuses = options.activeRunStatuses || DEFAULT_ACTIVE_RUN_STATUSES;
  const terminalRunStatuses = options.terminalRunStatuses || DEFAULT_TERMINAL_RUN_STATUSES;
  // HIST-V1B2B : meme principe que activeRunStatuses/terminalRunStatuses
  // ci-dessus — teamService.js passe sa VRAIE valeur vivante
  // (persistence.CURRENT_SCHEMA_VERSION) a son unique appel reel ; ce defaut
  // (deja lui-meme derive de persistence.js, jamais une constante
  // independante) ne sert qu'aux appels directs de ce module (tests en
  // isolation).
  const currentSchemaVersion = Number.isInteger(options.currentSchemaVersion) ? options.currentSchemaVersion : CURRENT_SCHEMA_VERSION;

  const runs = Array.isArray(state.runs) ? state.runs : [];
  const tasks = Array.isArray(state.tasks) ? state.tasks : [];
  const agents = Array.isArray(state.agents) ? state.agents : [];
  const projects = Array.isArray(state.projects) ? state.projects : [];

  // 0 = jamais ecrit par une version qui posait ce marqueur (voir
  // persistence.sanitizeState) : traite comme "legacy", jamais comme
  // currentSchemaVersion par defaut.
  const schemaVersion = Number.isInteger(state.schemaVersion) ? state.schemaVersion : 0;
  const legacy = schemaVersion !== currentSchemaVersion;

  const invalidRuns = new Map(); // objet run (reference) -> issue
  const invalidTasks = new Map();
  const invalidAgents = new Map();
  const invalidProjects = new Map();

  function markRun(run, iss) {
    if (run && !invalidRuns.has(run)) invalidRuns.set(run, iss);
  }
  function markTask(task, iss) {
    if (task && !invalidTasks.has(task)) invalidTasks.set(task, iss);
  }
  function markAgent(agent, iss) {
    if (agent && !invalidAgents.has(agent)) invalidAgents.set(agent, iss);
  }
  function markProject(project, iss) {
    if (project && !invalidProjects.has(project)) invalidProjects.set(project, iss);
  }

  // 1) Forme + contexte projet de chaque run — UNIQUEMENT pour les runs qui
  // pourraient encore participer a la planification (voir l'entete de ce
  // fichier). Un statut inconnu (ni actif ni terminal reconnu) est traite
  // comme s'il pouvait etre actif, jamais suppose inoffensif.
  const schedulableRunIds = new Set();
  for (const run of runs) {
    const shape = validateRunShape(run, { activeRunStatuses, terminalRunStatuses });
    if (!shape.ok) {
      markRun(run, shape);
      if (isNonEmptyString(run?.id)) schedulableRunIds.add(run.id);
      continue;
    }
    if (terminalRunStatuses.includes(run.status)) continue; // inerte : jamais revalide plus loin
    schedulableRunIds.add(run.id);
    const ctx = validateRunProjectContext(run);
    if (!ctx.ok) markRun(run, ctx);
  }

  const allRunIds = new Set(runs.filter((r) => isNonEmptyString(r?.id)).map((r) => r.id));

  // 2) Forme de chaque tache — uniquement pour les taches d'un run
  // "schedulable" (voir ci-dessus) OU orpheline (runId ne correspond a AUCUN
  // run connu : on ne peut pas savoir si le run manquant aurait ete actif,
  // donc jamais suppose inoffensif non plus).
  for (const task of tasks) {
    const runId = task?.runId;
    const relevant = !isNonEmptyString(runId) || !allRunIds.has(runId) || schedulableRunIds.has(runId);
    if (!relevant) continue;
    const shape = validateTaskShape(task);
    if (!shape.ok) markTask(task, shape);
  }

  // 3) Forme de chaque agent — meme principe.
  for (const agent of agents) {
    const runId = agent?.runId;
    const relevant = !isNonEmptyString(runId) || !allRunIds.has(runId) || schedulableRunIds.has(runId);
    if (!relevant) continue;
    const shape = validateAgentShape(agent);
    if (!shape.ok) markAgent(agent, shape);
  }

  // HIST-V1A : forme + coherence de chaque enregistrement projects[] —
  // TOUJOURS verifie (pas de notion de "schedulable" pour un registre pur,
  // contrairement aux runs/taches/agents ci-dessus : un projet ne participe
  // jamais a l'ordonnancement). Un projectId duplique est egalement une
  // incoherence structurelle (deux enregistrements pretendant etre le meme
  // projet, avec potentiellement des firstOpenedAt/lastOpenedAt divergents) —
  // detecte ici plutot que par validateGraph (qui reste dedie a
  // runs/tasks/agents) pour ne pas melanger deux graphes independants.
  const projectIdCounts = new Map();
  for (const project of projects) {
    if (isNonEmptyString(project?.projectId)) {
      projectIdCounts.set(project.projectId, (projectIdCounts.get(project.projectId) || 0) + 1);
    }
  }
  for (const project of projects) {
    const shape = validateProjectShape(project);
    if (!shape.ok) {
      markProject(project, shape);
      continue;
    }
    if ((projectIdCounts.get(project.projectId) || 0) > 1) {
      markProject(project, issue(REASON_CODES.GRAPH_INVALID, "duplicate_project_id"));
    }
  }

  // 4) Graphe : IDs et relations. Detecte sur l'INTEGRALITE de tasks/runs/
  // agents (un doublon d'ID ou un cycle reste une incoherence structurelle
  // meme s'il implique un run termine) mais les CONSEQUENCES (quarantaine)
  // ne sont appliquees qu'aux runs/taches/agents encore "schedulables" ou
  // orphelins — jamais a de l'historique deja clos.
  const graph = validateGraph(runs, tasks, agents);

  for (const t of tasks) {
    if (!isNonEmptyString(t?.id)) continue;
    const runId = t.runId;
    const relevant = !isNonEmptyString(runId) || !allRunIds.has(runId) || schedulableRunIds.has(runId);
    if (!relevant) continue;
    if (graph.orphanTaskIds.has(t.id)) markTask(t, issue(REASON_CODES.GRAPH_INVALID, "orphan_run_reference"));
    if (graph.danglingDependencyTaskIds.has(t.id)) markTask(t, issue(REASON_CODES.GRAPH_INVALID, "dangling_dependency"));
    if (graph.invalidOwnershipTaskIds.has(t.id)) markTask(t, issue(REASON_CODES.GRAPH_INVALID, "invalid_integration_owner"));
  }

  for (const agent of agents) {
    if (!isNonEmptyString(agent?.id) || !graph.duplicateAgentIds.has(agent.id)) continue;
    const runId = agent.runId;
    const relevant = !isNonEmptyString(runId) || !allRunIds.has(runId) || schedulableRunIds.has(runId);
    if (relevant) markAgent(agent, issue(REASON_CODES.GRAPH_INVALID, "duplicate_agent_id"));
  }

  // Cycle de dependances : ambigu sur QUELLE tache precise est fautive ->
  // le(s) run(s) concerne(s) sont escalades dans leur ensemble plutot qu'un
  // choix arbitraire de tache — seulement si ce run est schedulable (sinon
  // rien a proteger).
  for (const run of runs) {
    if (!isNonEmptyString(run?.id) || !schedulableRunIds.has(run.id)) continue;
    if (graph.cycleRunIds.has(run.id)) markRun(run, issue(REASON_CODES.GRAPH_INVALID, "dependency_cycle"));
    if (graph.duplicateRunIds.has(run.id)) markRun(run, issue(REASON_CODES.GRAPH_INVALID, "duplicate_run_id"));
  }

  // ID de tache duplique : ambigu sur laquelle des deux copies est
  // authentique -> escalade TOUS les runs schedulables concernes, jamais un
  // choix arbitraire entre les deux copies.
  if (graph.duplicateTaskIds.size) {
    for (const t of tasks) {
      if (!isNonEmptyString(t?.id) || !graph.duplicateTaskIds.has(t.id)) continue;
      if (!isNonEmptyString(t.runId) || !schedulableRunIds.has(t.runId)) continue;
      for (const run of runs) {
        if (run?.id === t.runId) markRun(run, issue(REASON_CODES.GRAPH_INVALID, "duplicate_task_id"));
      }
    }
  }

  return {
    legacy,
    schemaVersion,
    invalidRuns: [...invalidRuns.entries()].map(([run, iss]) => ({ run, code: iss.code, reason: iss.reason })),
    invalidTasks: [...invalidTasks.entries()].map(([task, iss]) => ({ task, code: iss.code, reason: iss.reason })),
    invalidAgents: [...invalidAgents.entries()].map(([agent, iss]) => ({ agent, code: iss.code, reason: iss.reason })),
    invalidProjects: [...invalidProjects.entries()].map(([project, iss]) => ({ project, code: iss.code, reason: iss.reason })),
  };
}

module.exports = {
  CURRENT_SCHEMA_VERSION,
  REASON_CODES,
  DEFAULT_ACTIVE_RUN_STATUSES,
  DEFAULT_TERMINAL_RUN_STATUSES,
  validateAgentShape,
  validateTaskShape,
  validateRunShape,
  validateProjectShape,
  validateRunProjectContext,
  validateGraph,
  validateState,
};
