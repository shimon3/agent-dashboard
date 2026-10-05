// orchestrator/taskManager.js — modele Task + machine a etats + verrouillage
// des dependances. Fonctions volontairement pures (pas d'IO, pas de CLI) :
// voir test/taskManager.test.js. C'est l'appelant (dispatcher.js/server.js)
// qui applique les transitions au bon moment.

const crypto = require("crypto");

const STATUSES = ["pending", "ready", "working", "review", "completed", "failed", "blocked"];

// "files" decrit les fichiers CONCERNES par la tache (utile pour le
// verrouillage, voir fileLocks.js) — ca ne dit rien de si un changement y
// est OBLIGATOIRE pour reussir. C'est taskType qui porte cette information :
// - create/modify : une tache MUTATIVE — completed exige un changement REEL
//   observe sur le disque (voir teamService.executeTask), jamais la seule
//   parole de l'agent.
// - verify : une tache de VERIFICATION (tests, build, relecture...). Aucun
//   changement de fichier n'est requis pour reussir ; elle peut neanmoins en
//   corriger un si elle en a les permissions, mais ca ne determine jamais
//   son succes a soi seul.
// - command : execute une commande et juge son succes sur son resultat reel
//   (code de sortie) — traitee comme "verify" pour la verification de
//   fichiers (aucune exigee) ; la capture d'un exitCode de commande INTERNE
//   a l'agent (pas celui du CLI lui-meme) est une extension P1 (voir le
//   plan, "Agent QA").
const TASK_TYPES = ["create", "modify", "verify", "command"];
const MUTATIVE_TASK_TYPES = ["create", "modify"];

// P1.5C2 : etat d'integration Git d'une tache mutative, PARALLELE au
// lifecycle task.status ci-dessus (jamais un nouveau task.status — voir
// teamService.attemptIntegrations, seul endroit qui fait progresser cette
// machine). "none" (repos crees avant P1.5C2, ou jamais mutative) ->
// "awaiting_integration" (mutative completed, pas encore traitee) ->
// "integrating" (traitement en cours, verrou projet detenu) -> "integrated"
// (cherry-pick reussi OU noop honnete, voir commitWorktreeChanges). Sorties
// d'erreur depuis "integrating" : "conflict" (cherry-pick en conflit, main
// restaure par abortCherryPick) ou "failed" (tout le reste : commits crees
// par l'agent, worktree/main incoherent, echec Git technique). "interrupted"
// : etat retrouve "integrating" au demarrage (voir
// reconcileIntegrationAfterRestart) — jamais repris aveuglement.
const INTEGRATION_STATUSES = ["none", "awaiting_integration", "integrating", "integrated", "conflict", "failed", "interrupted"];

// Repli prudent et deterministe pour un plan SANS taskType (retro-
// compatibilite) : reproduit EXACTEMENT le comportement d'avant l'ajout de
// ce champ — une tache qui annonce des fichiers est traitee comme mutative
// (verification stricte, protection contre les faux "completed" conservee),
// une tache sans fichier n'est jamais bloquee par une verification qui n'a
// de toute facon rien a verifier.
function normalizeTaskType(taskType, hasFiles) {
  if (TASK_TYPES.includes(taskType)) return taskType;
  return hasFiles ? "modify" : "verify";
}

function requiresFileVerification(taskType) {
  return MUTATIVE_TASK_TYPES.includes(taskType);
}

// Transitions autorisees : empeche un bug ailleurs de faire sauter une tache
// dans un etat incoherent (ex: "completed" directement depuis "pending").
// "completed" est terminal sans exception. "failed" n'a QU'UNE sortie,
// "pending" : jamais emprunte automatiquement (aucun code de production ne
// declenche ce chemin tout seul), reserve au retry manuel explicite d'un
// humain (voir teamService.retryTask) — meme logique que "blocked" -> "ready"/
// "pending" ci-dessous.
const TRANSITIONS = {
  pending: ["ready", "blocked", "failed"],
  ready: ["working", "blocked"],
  // "blocked" depuis "working" : verification post-execution qui trouve un
  // obstacle structurel (permissions insuffisantes...) plutot qu'un simple
  // echec de l'agent — voir teamService.executeTask.
  // "pending" depuis "working" (P1.4) : reserve EXCLUSIVEMENT au failover
  // provider interne de teamService.attemptProviderFailover — jamais une
  // route API, jamais une action utilisateur. Objectif : rebasculer une
  // tache vers l'autre provider sans jamais produire de "failed"
  // intermediaire artificiel (voir le plan P1.4) — contrairement a
  // "failed" -> "pending" plus bas, ce chemin n'est PAS un retry humain.
  working: ["review", "completed", "failed", "blocked", "pending"],
  review: ["working", "completed", "failed"],
  blocked: ["ready", "pending", "failed"],
  failed: ["pending"],
  completed: [],
};

function createTask({
  title,
  description,
  assignedAgentId,
  provider,
  dependencies,
  files,
  taskType,
  maxReviewRounds,
  runId,
  acceptanceCriteria,
}) {
  if (!title) throw new Error("Le titre de la tache est requis.");
  const normalizedFiles = Array.isArray(files) ? [...files] : [];
  return {
    id: crypto.randomUUID(),
    title,
    description: description || "",
    assignedAgentId: assignedAgentId || null,
    provider: provider || null,
    // P1.4 : copie figee du provider AU MOMENT DE LA CREATION, jamais
    // modifiee ensuite — meme si "provider" ci-dessus change suite a un
    // failover (il devient alors "le provider de la tentative courante").
    // Permet de reconstruire apres coup "Claude -> incident -> Codex" sans
    // dupliquer un historique complet (voir failoverCount + le journal
    // decisions "provider_failover").
    initialProvider: provider || null,
    status: "pending",
    taskType: normalizeTaskType(taskType, normalizedFiles.length > 0),
    dependencies: Array.isArray(dependencies) ? [...dependencies] : [],
    files: normalizedFiles,
    // QA Guard 2 : criteres obligatoires (poses par le PLANNER, jamais par le
    // QA lui-meme) que la tache doit couvrir pour qu'un verdict "passed" soit
    // accepte — voir teamService.executeTask/evaluateCriterionCoverage.
    // Vide/absent (par defaut, et pour toute tache create/modify) : aucune
    // couverture exigee, comportement identique a avant l'introduction du
    // champ — c'est le seul levier de compatibilite retro necessaire ici.
    acceptanceCriteria: Array.isArray(acceptanceCriteria) ? [...acceptanceCriteria] : [],
    result: null,
    // Rempli par teamService.executeTask (delta de usage-tracker.state
    // encadrant l'appel runOnce de cette tache) : null tant qu'aucun appel
    // n'a ete fait, jamais invente si le tracking d'usage n'est pas injecte.
    usage: null,
    // P1.4 : meme principe que "usage" ci-dessus, mais reparti par provider
    // ({claude, codex}) pour attribuer correctement l'usage reel a chaque
    // tentative meme apres un failover — voir teamService.runUsage. Ajoute
    // en plus de "usage" (jamais a sa place) : un ancien run persiste sans
    // ce champ continue de fonctionner via le repli legacy de runUsage().
    usageByProvider: { claude: null, codex: null },
    // P1.4 : nombre de bascules provider AUTOMATIQUES deja effectuees pour
    // cette tache (jamais les retries manuels). Maximum 1 tant qu'il n'y a
    // que deux providers (sinon on reviendrait au point de depart, une
    // boucle) — voir teamService.attemptProviderFailover. Jamais remis a
    // zero par retryTask()/resumeRun().
    failoverCount: 0,
    reviewCount: 0,
    maxReviewRounds: typeof maxReviewRounds === "number" ? maxReviewRounds : 2,
    runId: runId || null,
    createdAt: new Date().toISOString(),
    startedAt: null,
    completedAt: null,
    // P1.5B : isolation Git (voir orchestrator/worktreeService.js et
    // teamService.prepareAndDispatchTask) — poses UNIQUEMENT par teamService
    // au moment reel de la creation/de l'emprunt du worktree, jamais ici
    // (createTask reste pur, sans aucun acces disque/Git). "none" par
    // defaut : une tache non mutative sans dependance mutative isolee garde
    // ces 4 champs a leur valeur neutre pour toute sa vie.
    worktreePath: null,
    branchName: null,
    baseCommit: null,
    // P1.5D (sous-etape 2) : branche REELLE du depot principal observee au
    // moment de la creation du worktree (voir worktreeService.createWorktree)
    // -- jamais rededuite plus tard depuis l'etat courant. null si le depot
    // principal etait en HEAD detachee a cet instant (aucune contrainte de
    // branche alors applicable), ou si la tache n'a jamais eu de worktree
    // propre. Transmise telle quelle a inspectMainIntegrationState/
    // cherryPickIntoMain au moment de l'integration (voir integrateOneTask).
    expectedBranch: null,
    worktreeStatus: "none", // none | creating | ready | interrupted | error
    // P1.5C2 : integration Git controlee (voir INTEGRATION_STATUSES
    // ci-dessus et teamService.attemptIntegrations) — jamais pose ici pour
    // autre chose qu'une tache mutative, mais laisse a sa valeur neutre pour
    // toute autre tache (jamais undefined : simplifie la persistance JSON et
    // toute lecture ulterieure, meme si le champ ne progresse jamais pour
    // elle).
    integrationStatus: "none",
    integratedCommit: null,
    integrationStartedAt: null,
    integratedAt: null,
    integrationError: null,
    // P1.5D (sous-etape 3) : metadonnees de reprise, persistees ATOMIQUEMENT
    // (voir teamService.integrateOneTask, un persistNow() juste apres chaque
    // affectation) avant toute mutation du depot principal -- jamais
    // rededuites, jamais recalculees apres coup. integrationSourceCommit =
    // le commit worktree a cherry-picker (connu des que commitWorktreeChanges
    // reussit) ; integrationPreHead = le HEAD du depot principal juste avant
    // la tentative de cherry-pick (connu des que inspectMainIntegrationState
    // reussit). Absence de l'un ou l'autre (etat persiste avant leur
    // introduction, ou crash avant leur ecriture) -> recovery au redemarrage
    // refuse toute deduction, voir RECOVERY_METADATA_MISSING.
    integrationSourceCommit: null,
    integrationPreHead: null,
    // P1.5C2-R : relation explicite "cette tache ne constitue jamais une
    // deuxieme unite d'integration independante — c'est <id> qui possede le
    // worktree/l'integration" (voir teamService.resolveIntegrationOwner et
    // attemptRemediation). null par defaut : une tache normale (jamais issue
    // d'une remediation) est sa PROPRE racine d'integration, jamais besoin
    // d'un pointeur explicite vers elle-meme. Pose UNIQUEMENT par
    // teamService.attemptRemediation au moment de la creation d'une tache de
    // correction qui reutilise le worktree d'une tache mutative deja
    // existante — jamais ici (createTask reste pur, sans connaissance de la
    // notion de remediation).
    integrationOwnerTaskId: null,
  };
}

function canTransition(fromStatus, toStatus) {
  return Array.isArray(TRANSITIONS[fromStatus]) && TRANSITIONS[fromStatus].includes(toStatus);
}

function transition(task, toStatus, extra) {
  if (!canTransition(task.status, toStatus)) {
    throw new Error(`Transition invalide: ${task.status} -> ${toStatus}`);
  }
  task.status = toStatus;
  if (toStatus === "working" && !task.startedAt) task.startedAt = new Date().toISOString();
  if ((toStatus === "completed" || toStatus === "failed") && !task.completedAt) {
    task.completedAt = new Date().toISOString();
  }
  if (extra && extra.result !== undefined) task.result = extra.result;
  return task;
}

function dependenciesSatisfied(task, tasksById) {
  return task.dependencies.every((depId) => tasksById.get(depId)?.status === "completed");
}

// Une tache "pending" dont au moins une dependance est definitivement
// "failed" ne deviendra JAMAIS "ready" (dependenciesSatisfied exige TOUTES
// les dependances "completed", et "failed" est un etat terminal — voir
// TRANSITIONS ci-dessus, aucune sortie possible). Sert a detecter un run
// bloque (ex: une tache de correction de remediation qui echoue, laissant
// sa tache de re-verification dependante coincee "pending" pour toujours)
// plutot que de le laisser silencieusement "executing" sans fin — voir
// teamService.maybeFinishRun.
function hasUnsatisfiableDependency(task, tasksById) {
  return task.dependencies.some((depId) => tasksById.get(depId)?.status === "failed");
}

// Fonction pure : ne mute rien, se contente de dire quelles taches pending
// peuvent maintenant passer a "ready". C'est a l'appelant de decider quand
// appliquer transition(task, "ready").
//
// IMPORTANT : "blocked" n'est PAS reconsidere automatiquement ici, meme sans
// dependance en attente. Une tache bloquee l'est pour un obstacle structurel
// (ex: permissions insuffisantes, voir teamService.executeTask) qui ne se
// resout jamais tout seul juste parce que ses dependances (vides ou deja
// terminees) sont "satisfaites" — la retenter automatiquement creerait une
// boucle infinie (bloquee -> ready -> re-execution -> bloquee -> ...).
// Sortir de "blocked" est volontairement une action EXPLICITE (transition()
// l'autorise toujours vers "ready"/"pending"), pas une consequence
// automatique de ce calcul.
function computeReadyTasks(tasks) {
  const tasksById = new Map(tasks.map((t) => [t.id, t]));
  return tasks.filter((t) => t.status === "pending" && dependenciesSatisfied(t, tasksById)).map((t) => t.id);
}

function validateDependenciesExist(tasks) {
  const ids = new Set(tasks.map((t) => t.id));
  for (const t of tasks) {
    for (const dep of t.dependencies) {
      if (!ids.has(dep)) return { ok: false, error: `Dependance inconnue: ${t.id} -> ${dep}` };
    }
  }
  return { ok: true };
}

// DFS 3 couleurs : detecte un cycle dans le graphe de dependances et renvoie
// le chemin du cycle (utile pour un message d'erreur exploitable), ou null
// si le graphe est acyclique.
function detectCycle(tasks) {
  const byId = new Map(tasks.map((t) => [t.id, t]));
  const color = new Map(); // 0 implicite (blanc), 1 = gris (en cours), 2 = noir (fini)
  const stack = [];

  function visit(id) {
    color.set(id, 1);
    stack.push(id);
    const deps = byId.get(id)?.dependencies || [];
    for (const dep of deps) {
      if (!byId.has(dep)) continue; // deja signale par validateDependenciesExist
      if (color.get(dep) === 1) {
        return [...stack.slice(stack.indexOf(dep)), dep];
      }
      if (color.get(dep) !== 2) {
        const found = visit(dep);
        if (found) return found;
      }
    }
    stack.pop();
    color.set(id, 2);
    return null;
  }

  for (const t of tasks) {
    if (!color.has(t.id)) {
      const found = visit(t.id);
      if (found) return found;
    }
  }
  return null;
}

// Force une tache non-terminale vers "failed", quelle que soit sa position
// dans la machine a etats (contrairement a transition(), qui refuse tout
// saut non autorise) : c'est volontairement une echappatoire, reservee aux
// deux seuls cas ou on DOIT pouvoir clore une tache depuis n'importe quel
// etat actif — un arret utilisateur (STOP ALL) ou une reprise apres
// redemarrage (reconcileAfterRestart, ci-dessous). Ne fait rien si la tache
// est deja terminale (completed/failed) : idempotent par construction.
function forceFail(task, { interrupted = true, recoveryRequired = false, agentNotes = "" } = {}) {
  if (task.status === "completed" || task.status === "failed") return false;
  task.status = "failed";
  task.completedAt = task.completedAt || new Date().toISOString();
  task.result = {
    exitCode: null,
    checks: [],
    agentNotes,
    passed: false,
    interrupted,
    recoveryRequired,
  };
  return true;
}

// Appelee au chargement de la persistance (voir persistence.js, M2) : apres
// un redemarrage du serveur, aucun processus CLI n'est plus reellement en
// cours, donc aucune tache ne doit rester "working"/"review" comme si de
// rien n'etait — ca ferait croire a l'UI qu'un agent travaille encore alors
// que le processus a disparu avec l'ancien serveur. Mute et renvoie la liste
// des ids effectivement reconcilies (pour journaliser un evenement dedie).
function reconcileAfterRestart(tasks) {
  const reconciled = [];
  for (const task of tasks) {
    if (task.status === "working" || task.status === "review") {
      forceFail(task, {
        interrupted: true,
        recoveryRequired: true,
        agentNotes: "Tache interrompue par un redemarrage du serveur.",
      });
      // P1.5B : le worktree (s'il existe) n'est ni supprime ni recree ici —
      // seule sa metadonnee reflete qu'une revalidation sera necessaire
      // avant toute reprise (voir teamService.prepareAndDispatchTask), meme
      // principe que STOP ALL (teamService.interruptRun).
      if (task.worktreeStatus === "creating" || task.worktreeStatus === "ready") {
        task.worktreeStatus = "interrupted";
      }
      reconciled.push(task.id);
    }
  }
  return reconciled;
}

// P1.5C2 — meme esprit que reconcileAfterRestart ci-dessus, pour la machine
// d'integration PARALLELE : un etat "integrating" retrouve au chargement de
// la persistance signifie qu'un redemarrage a coupe le serveur pendant une
// operation Git d'integration (commit worktree / cherry-pick vers main).
// JAMAIS de reprise aveugle (pas de nouveau cherry-pick automatique — l'etat
// reel du depot principal apres un crash a cet instant precis n'est pas
// verifiable sans inspection Git dediee, hors perimetre de cette fonction
// PURE) : on se contente de marquer "interrupted" + une erreur structuree,
// pour qu'un humain (ou une verification Git dediee future, P1.5D) tranche.
// task.status (lifecycle normal) n'est JAMAIS touche ici : integrationStatus
// reste strictement parallele, comme partout ailleurs dans ce module.
function reconcileIntegrationAfterRestart(tasks) {
  const reconciled = [];
  for (const task of tasks) {
    if (task.integrationStatus === "integrating") {
      task.integrationStatus = "interrupted";
      task.integrationError = {
        code: "INTERRUPTED_BY_RESTART",
        message: "Integration interrompue par un redemarrage du serveur : verification manuelle requise avant toute reprise.",
      };
      reconciled.push(task.id);
    }
  }
  return reconciled;
}

module.exports = {
  STATUSES,
  TASK_TYPES,
  MUTATIVE_TASK_TYPES,
  INTEGRATION_STATUSES,
  normalizeTaskType,
  requiresFileVerification,
  createTask,
  canTransition,
  transition,
  dependenciesSatisfied,
  hasUnsatisfiableDependency,
  computeReadyTasks,
  validateDependenciesExist,
  detectCycle,
  forceFail,
  reconcileAfterRestart,
  reconcileIntegrationAfterRestart,
};
