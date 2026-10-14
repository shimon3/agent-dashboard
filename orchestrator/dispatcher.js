// orchestrator/dispatcher.js — ordonnance l'execution des agents PAR
// PROVIDER, sans rien savoir de claude/codex : on lui passe une fonction
// `run` a executer, il decide QUAND la lancer. Garanties :
//
// 1. Concurrence configurable par provider (maxConcurrentClaude/Codex,
//    defaut 1 chacun) : augmenter la limite plus tard ne demande PAS de
//    reecrire l'ordonnanceur, juste d'appeler setLimit() avec une valeur
//    plus grande (voir le plan, contrainte 10).
// 2. Claude et Codex ont chacun leur propre compteur/file : rien ne les
//    serialise l'un par rapport a l'autre, ils tournent deja en parallele
//    aujourd'hui et continuent de le faire ici.
// 3. `isProviderBusy(provider)` (M3) : point d'integration avec le verrou
//    `busy.claude`/`busy.codex` DEJA utilise par le chat et l'orchestration
//    maitre/esclave existants dans server.js. Le dispatcher ne demarre
//    JAMAIS un job pour un provider que ce verrou externe dit occupe — c'est
//    ce qui garantit qu'un chat Claude et un agent Equipe Claude ne peuvent
//    jamais tourner reellement en meme temps, SANS dupliquer de verrou :
//    teamService.js injecte `isProviderBusy: (p) => busy[p]` a la creation,
//    donc les deux mondes lisent le MEME etat partage. Par defaut (tests
//    M2, pas de valeur fournie), rien n'est jamais "busy" de l'exterieur.
//
// File equitable = FIFO STRICT a l'interieur d'un meme niveau de priorite :
// aucun job ne peut en doubler un autre du meme niveau, l'ordre d'arrivee
// est toujours respecte. Entre niveaux, HIGH est toujours servi avant
// NORMAL avant LOW des qu'un slot se libere — ce n'est PAS un anti-famine
// inter-niveaux (un flux HIGH continu peut faire attendre LOW indefiniment),
// c'est le comportement attendu d'une priorite : le P0 n'utilise de toute
// facon quasiment que NORMAL.

const PRIORITIES = ["HIGH", "NORMAL", "LOW"];
const KNOWN_PROVIDERS = ["claude", "codex"];

function createDispatcher({ maxConcurrent, isProviderBusy, retryIntervalMs = 250 } = {}) {
  const limits = { claude: 1, codex: 1, ...maxConcurrent };
  const active = { claude: 0, codex: 0 };
  const externallyBusy = typeof isProviderBusy === "function" ? isProviderBusy : () => false;
  const queues = {
    claude: { HIGH: [], NORMAL: [], LOW: [] },
    codex: { HIGH: [], NORMAL: [], LOW: [] },
  };
  const retryTimers = { claude: null, codex: null };
  // agentId -> { provider, priority, executionContext } ; permet a stop-all
  // (M3) de savoir quoi est reellement en cours, pas juste combien. Le
  // contexte est une identite interne opaque creee par teamService ; le
  // dispatcher ne l'interprete et ne le modifie jamais.
  const runningJobs = new Map();

  function assertKnownProvider(provider) {
    if (!queues[provider]) throw new Error(`Provider inconnu: ${provider}`);
  }

  function setLimit(provider, limit) {
    assertKnownProvider(provider);
    if (!Number.isInteger(limit) || limit < 1) throw new Error(`Limite invalide pour ${provider}: ${limit}`);
    limits[provider] = limit;
    pump(provider);
  }

  function getLimit(provider) {
    assertKnownProvider(provider);
    return limits[provider];
  }

  function queueLength(provider) {
    const q = queues[provider];
    return q.HIGH.length + q.NORMAL.length + q.LOW.length;
  }

  function dequeueNext(provider) {
    const q = queues[provider];
    for (const level of PRIORITIES) {
      if (q[level].length) return q[level].shift();
    }
    return null;
  }

  function clearRetry(provider) {
    if (retryTimers[provider]) {
      clearTimeout(retryTimers[provider]);
      retryTimers[provider] = null;
    }
  }

  // Le verrou externe (busy.claude/codex) peut se liberer sans que le
  // dispatcher en soit informe (runOnce ne connait pas ce module) : on
  // reessaie donc a intervalle court, mais SEULEMENT s'il y a reellement
  // quelque chose en attente — jamais de polling pour rien.
  function scheduleRetry(provider) {
    if (retryTimers[provider]) return;
    retryTimers[provider] = setTimeout(() => {
      retryTimers[provider] = null;
      pump(provider);
    }, retryIntervalMs);
  }

  function pump(provider) {
    while (active[provider] < limits[provider]) {
      if (externallyBusy(provider)) {
        if (queueLength(provider)) scheduleRetry(provider);
        break;
      }
      const job = dequeueNext(provider);
      if (!job) break;
      active[provider]++;
      runningJobs.set(job.agentId, {
        provider,
        priority: job.priority,
        executionContext: job.executionContext,
      });
      Promise.resolve()
        .then(() => job.run())
        .then(
          (result) => {
            active[provider]--;
            runningJobs.delete(job.agentId);
            job.resolve(result);
            pump(provider);
          },
          (err) => {
            active[provider]--;
            runningJobs.delete(job.agentId);
            job.reject(err);
            pump(provider);
          }
        );
    }
  }

  // `run` doit renvoyer une Promise (l'appel CLI reel, ou un mock dans les
  // tests). Le dispatcher ne connait jamais claude/codex directement.
  function schedule(provider, agentId, run, { priority = "NORMAL", executionContext = null } = {}) {
    assertKnownProvider(provider);
    if (!PRIORITIES.includes(priority)) throw new Error(`Priorite inconnue: ${priority}`);
    return new Promise((resolve, reject) => {
      queues[provider][priority].push({ agentId, run, resolve, reject, priority, executionContext });
      pump(provider);
    });
  }

  // Vide la file d'un provider (jobs pas encore demarres) et rejette leurs
  // promesses — utilise par stop-all (M3). Ne touche PAS a un job DEJA en
  // cours d'execution (active[provider]) : le seul moyen de l'arreter est
  // via l'ownership trackee (executionOwnership.stopExecution), ce que
  // teamService.js fait en dehors du dispatcher (voir teamService.stopAll,
  // SEC-P0.7C).
  function clearQueue(provider, reason = "Arrete par l'utilisateur.") {
    assertKnownProvider(provider);
    clearRetry(provider);
    const q = queues[provider];
    const drained = [...q.HIGH, ...q.NORMAL, ...q.LOW];
    q.HIGH.length = 0;
    q.NORMAL.length = 0;
    q.LOW.length = 0;
    for (const job of drained) job.reject(new Error(reason));
    return drained.length;
  }

  function stopAll(reason) {
    return KNOWN_PROVIDERS.reduce((total, provider) => total + clearQueue(provider, reason), 0);
  }

  // SEC-P1B : retire de TOUTES les files UNIQUEMENT les jobs Team en attente
  // rattaches a CE couple projectId/runId (identite opaque creee par
  // teamService, voir executionContext.js) et rejette leurs promesses. Seule
  // lecture du contexte par le dispatcher : une comparaison d'egalite stricte,
  // jamais une interpretation. Un job sans contexte (chat, orchestration
  // classique) ou d'un autre run/projet n'est JAMAIS touche, l'ordre FIFO des
  // jobs restants est preserve, et un job DEJA en cours (runningJobs) reste
  // hors de portee : son arret passe exclusivement par l'ownership trackee.
  function clearQueuedForRun({ projectId, runId } = {}, reason = "Arrete par l'utilisateur.") {
    if (typeof projectId !== "string" || !projectId || typeof runId !== "string" || !runId) {
      throw new Error("clearQueuedForRun exige un projectId et un runId non vides.");
    }
    const drained = [];
    for (const provider of KNOWN_PROVIDERS) {
      for (const level of PRIORITIES) {
        const kept = [];
        for (const job of queues[provider][level]) {
          const ctx = job.executionContext;
          if (ctx && ctx.kind === "team-task" && ctx.projectId === projectId && ctx.runId === runId) drained.push(job);
          else kept.push(job);
        }
        queues[provider][level] = kept;
      }
      if (!queueLength(provider)) clearRetry(provider);
    }
    for (const job of drained) job.reject(new Error(reason));
    return drained.length;
  }

  function stats() {
    return {
      limits: { ...limits },
      active: { ...active },
      queued: { claude: queueLength("claude"), codex: queueLength("codex") },
      running: Array.from(runningJobs.entries()).map(([agentId, info]) => ({ agentId, ...info })),
    };
  }

  return { schedule, setLimit, getLimit, stats, clearQueue, clearQueuedForRun, stopAll, PRIORITIES, KNOWN_PROVIDERS };
}

module.exports = { createDispatcher, PRIORITIES, KNOWN_PROVIDERS };
