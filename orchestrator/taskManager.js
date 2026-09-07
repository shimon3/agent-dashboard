// orchestrator/taskManager.js — modele Task + machine a etats + verrouillage
// des dependances. Fonctions volontairement pures (pas d'IO, pas de CLI) :
// voir test/taskManager.test.js. C'est l'appelant (dispatcher.js/server.js)
// qui applique les transitions au bon moment.

const crypto = require("crypto");

const STATUSES = ["pending", "ready", "working", "review", "completed", "failed", "blocked"];

// Transitions autorisees : empeche un bug ailleurs de faire sauter une tache
// dans un etat incoherent (ex: "completed" directement depuis "pending").
// "failed" et "completed" sont terminaux pour le P0 (pas de retry automatique).
const TRANSITIONS = {
  pending: ["ready", "blocked", "failed"],
  ready: ["working", "blocked"],
  // "blocked" depuis "working" : verification post-execution qui trouve un
  // obstacle structurel (permissions insuffisantes...) plutot qu'un simple
  // echec de l'agent — voir teamService.executeTask.
  working: ["review", "completed", "failed", "blocked"],
  review: ["working", "completed", "failed"],
  blocked: ["ready", "pending", "failed"],
  failed: [],
  completed: [],
};

function createTask({ title, description, assignedAgentId, provider, dependencies, files, maxReviewRounds, runId }) {
  if (!title) throw new Error("Le titre de la tache est requis.");
  return {
    id: crypto.randomUUID(),
    title,
    description: description || "",
    assignedAgentId: assignedAgentId || null,
    provider: provider || null,
    status: "pending",
    dependencies: Array.isArray(dependencies) ? [...dependencies] : [],
    files: Array.isArray(files) ? [...files] : [],
    result: null,
    reviewCount: 0,
    maxReviewRounds: typeof maxReviewRounds === "number" ? maxReviewRounds : 2,
    runId: runId || null,
    createdAt: new Date().toISOString(),
    startedAt: null,
    completedAt: null,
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
      reconciled.push(task.id);
    }
  }
  return reconciled;
}

module.exports = {
  STATUSES,
  createTask,
  canTransition,
  transition,
  dependenciesSatisfied,
  computeReadyTasks,
  validateDependenciesExist,
  detectCycle,
  forceFail,
  reconcileAfterRestart,
};
