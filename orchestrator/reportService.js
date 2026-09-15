// orchestrator/reportService.js — Reports V1 : couche de LECTURE SEULE au
// dessus de teamService (getHistory/getRunDetail), qui normalise les donnees
// deja persistees en un DTO stable pour l'API/l'UI. N'introduit AUCUN
// nouveau stockage : rien n'est ecrit ici, rien de nouveau n'est journalise.
//
// Principe absolu (voir l'audit Reports V1 Phase 1) : ne jamais transformer
// une donnee ABSENTE en valeur inventee (0, "aucun", "passed"...). Chaque
// section du DTO distingue explicitement "prouve" de "non disponible".
//
// Un Report = un run TERMINAL existant (teamService.getRunDetail refuse deja
// tout run actif ou d'un autre projet — RUN_NOT_FOUND, jamais de donnees
// live exposees ici). Ce module ne duplique aucune regle metier : il ne fait
// que lire les objets deja valides par teamService/taskManager/decisions.

// Meme formule que public/app.js (renderUsage/renderTeamHistory/
// renderOverview) : un seul total par provider, jamais une deuxieme
// convention de calcul pour le meme nombre.
function sumProviderUsage(provider, usage) {
  if (!usage) return 0;
  if (provider === "codex") {
    return (usage.input || 0) + (usage.output || 0) + (usage.cached || 0) + (usage.reasoning || 0);
  }
  return (usage.input || 0) + (usage.output || 0) + (usage.cacheRead || 0) + (usage.cacheWrite || 0);
}

// Un provider est "implique" dans le run des qu'une tache lui a ete
// assignee, meme en cours d'execution (provider actuel) ou a l'origine
// (initialProvider, avant un eventuel failover) — jamais suppose depuis les
// agents seuls, qui ne portent pas d'historique de provider.
function providerInvolved(tasks, provider) {
  return tasks.some((t) => t.provider === provider || t.initialProvider === provider);
}

// Le tracking est considere fiable pour un provider des qu'AU MOINS une
// tache porte un delta d'usage reellement enregistre pour lui — jamais
// suppose depuis le seul fait que le provider a ete utilise (voir
// teamService.executeTask : la lecture usage peut echouer silencieusement
// tache par tache, task.usage/usageByProvider restent alors null).
function providerUsageTracked(tasks, provider) {
  return tasks.some((t) => {
    if (t.usageByProvider && t.usageByProvider[provider]) return true;
    if (t.usage && t.provider === provider) return true;
    return false;
  });
}

// claude/codex : { available, tokens } — "tokens" n'est JAMAIS 0 par defaut
// quand le provider a ete implique sans tracking fiable (available:false,
// tokens:null). Un provider jamais implique dans le run a reellement
// consomme 0 token : ce n'est pas une supposition, c'est prouve par
// l'absence totale de tache qui lui soit rattachee.
function buildUsageSection(tasks, usage) {
  const perProvider = {};
  for (const provider of ["claude", "codex"]) {
    if (!providerInvolved(tasks, provider)) {
      perProvider[provider] = { available: true, tokens: 0 };
    } else if (providerUsageTracked(tasks, provider)) {
      perProvider[provider] = { available: true, tokens: sumProviderUsage(provider, usage[provider]) };
    } else {
      perProvider[provider] = { available: false, tokens: null };
    }
  }
  const totalAvailable = perProvider.claude.available && perProvider.codex.available;
  return {
    claude: perProvider.claude,
    codex: perProvider.codex,
    total: { available: totalAvailable, tokens: totalAvailable ? perProvider.claude.tokens + perProvider.codex.tokens : null },
    // Rappel volontairement porte jusque dans le DTO (voir teamService.js,
    // commentaire sur getUsageSnapshot) : usage-tracker.state agrege TOUTE
    // activite CLI locale, pas seulement celle de ce run — "attribue",
    // jamais presente comme une mesure exacte.
    attributionOnly: true,
  };
}

function taskCounts(tasks) {
  const counts = { total: tasks.length, completed: 0, failed: 0, blocked: 0 };
  for (const t of tasks) {
    if (t.status === "completed") counts.completed++;
    else if (t.status === "failed") counts.failed++;
    else if (t.status === "blocked") counts.blocked++;
  }
  return counts;
}

function buildTeamSection(agents, decisionEvents) {
  return agents.map((agent) => {
    const failoverEvents = decisionEvents
      .filter((e) => e.type === "provider_failover" && e.payload && e.payload.agentId === agent.id)
      .map((e) => ({ time: e.time, fromProvider: e.payload.fromProvider, toProvider: e.payload.toProvider, category: e.payload.category }));
    return {
      agentId: agent.id,
      name: agent.name,
      role: agent.role,
      // "provider" est la valeur COURANTE stockee sur l'agent (fait, pas une
      // deduction) — voir agentModel.js : aucun champ separe ne garde le
      // provider D'ORIGINE une fois mute par un failover, donc on ne
      // pretend connaitre un changement que si un evenement structure le
      // prouve (failoverEvents ci-dessous), jamais par comparaison implicite.
      provider: agent.provider,
      failoverEvents,
    };
  });
}

function buildTasksSection(tasks, agentsById) {
  const counts = taskCounts(tasks);
  return {
    ...counts,
    items: tasks.map((t) => ({
      taskId: t.id,
      title: t.title,
      status: t.status,
      taskType: t.taskType,
      assignedAgentId: t.assignedAgentId,
      role: t.assignedAgentId && agentsById.has(t.assignedAgentId) ? agentsById.get(t.assignedAgentId).role : null,
      provider: t.provider,
      initialProvider: typeof t.initialProvider === "undefined" ? null : t.initialProvider,
      dependencies: t.dependencies,
    })),
  };
}

// QA : uniquement les taches qui portent reellement une donnee QA exploitable
// (verdict structure et/ou acceptance criteria poses par le planner).
// checks:null = jamais execute/jamais de verdict capture (non disponible) ;
// checks:[] = verdict capture mais sans check structure rapporte (disponible,
// reellement vide) — les deux ne doivent JAMAIS s'afficher pareil.
function buildQaSection(tasks) {
  const qaTasks = tasks.filter(
    (t) => t.taskType === "verify" || t.taskType === "command" || (Array.isArray(t.acceptanceCriteria) && t.acceptanceCriteria.length > 0)
  );
  return {
    tasks: qaTasks.map((t) => ({
      taskId: t.id,
      title: t.title,
      status: t.status,
      resultAvailable: !!t.result,
      passed: t.result ? t.result.passed : null,
      checks: t.result && Array.isArray(t.result.checks) ? t.result.checks : null,
      acceptanceCriteria: t.acceptanceCriteria || [],
      supersededByRemediation: !!(t.result && t.result.supersededByRemediation),
    })),
  };
}

function buildHumanReviewSection(run, decisionEvents) {
  const required = run.status === "needs_human_review";
  if (!required) return { required: false, reason: null };
  const match = [...decisionEvents].reverse().find((e) => e.type === "run_needs_human_review");
  return { required: true, reason: match && match.payload ? match.payload.reason || null : null };
}

function buildRemediationSection(run, remediationCycles, decisionEvents) {
  const events = decisionEvents
    .filter((e) => e.type === "remediation_task_created" || e.type === "remediation_order_conflict")
    .map((e) => ({ time: e.time, type: e.type, payload: e.payload }));
  return {
    // Jamais 0 par defaut : un run persiste avant l'ajout de ce champ (P1.2)
    // reste explicitement null (voir teamService.normalizedRemediationCycles).
    cyclesUsed: typeof remediationCycles === "number" ? remediationCycles : null,
    events,
  };
}

function buildFailoversSection(decisionEvents) {
  return decisionEvents
    .filter((e) => e.type === "provider_failover")
    .map((e) => ({
      time: e.time,
      taskId: e.payload.taskId,
      agentId: e.payload.agentId,
      fromProvider: e.payload.fromProvider,
      toProvider: e.payload.toProvider,
      category: e.payload.category,
      attempt: e.payload.attempt,
    }));
}

// Preuve DIRECTE (jamais une supposition) que le journal global plafonne a
// decisions.MAX_EVENTS (voir orchestrator/decisions.js) a deja evince le
// debut de CE run precis : un "agent_created" est TOUJOURS journalise une
// fois par agent au demarrage (teamService.start), donc son absence pour un
// run qui a reellement des agents ne peut signifier qu'une chose — ces
// evenements-la sont sortis du buffer. Sans agent (jamais le cas en
// pratique, planValidator exige au moins un agent), on ne peut rien prouver
// : on ne signale alors aucune incompletude non plus.
function timelineMayBeIncomplete(agents, decisionEvents) {
  if (!agents.length) return false;
  return !decisionEvents.some((e) => e.type === "agent_created");
}

function buildTimeline(decisionEvents) {
  return [...decisionEvents]
    .sort((a, b) => a.time - b.time)
    .map((e) => ({
      id: e.id,
      time: e.time,
      type: e.type,
      // Une entree "decision" porte deja son message final (voir
      // decisions.logDecision) — le meme texte, verbatim, que l'historique
      // Equipe existant affiche (public/app.js:renderTeamHistoryDetail),
      // jamais reformule ici.
      message: e.type === "decision" && e.payload ? e.payload.message || null : null,
      payload: e.payload || {},
    }));
}

// Construit le DTO Report complet a partir de la forme EXACTE renvoyee par
// teamService.getRunDetail() — aucune autre source de donnees.
function buildReportDTO(detail) {
  const { run, agents, tasks, decisions, usage, duration, remediationCycles } = detail;
  const agentsById = new Map(agents.map((a) => [a.id, a]));
  const incomplete = timelineMayBeIncomplete(agents, decisions);

  return {
    runId: run.id,
    projectId: run.projectId,
    goal: run.goal,
    status: run.status,
    startedAt: run.startedAt,
    completedAt: run.completedAt,
    durationMs: duration,
    team: buildTeamSection(agents, decisions),
    tasks: buildTasksSection(tasks, agentsById),
    qa: buildQaSection(tasks),
    humanReview: buildHumanReviewSection(run, decisions),
    remediation: buildRemediationSection(run, remediationCycles, decisions),
    failovers: buildFailoversSection(decisions),
    usage: buildUsageSection(tasks, usage),
    timeline: buildTimeline(decisions),
    timelineMayBeIncomplete: incomplete,
  };
}

// teamService : instance deja creee par server.js (createTeamService(...)),
// jamais un second etat — reportService n'est qu'une lecture normalisee de
// getHistory()/getRunDetail(), deja scopes au projet courant et deja
// restreints aux runs terminaux (voir teamService.js:TERMINAL_RUN_STATUSES).
function createReportService({ teamService }) {
  // Liste des Reports du workspace actuel, du plus recent au plus ancien —
  // meme ordre que getHistory(). Un getRunDetail() par run (donnees deja en
  // memoire, aucun I/O) : reutilise integralement la meme logique
  // d'agregation que le detail, jamais une deuxieme version simplifiee qui
  // pourrait diverger.
  function listReports() {
    return teamService.getHistory().map((summary) => buildReportDTO(teamService.getRunDetail(summary.runId)));
  }

  // Propage tel quel RUN_NOT_FOUND (run actif, d'un autre projet, ou
  // inconnu) : meme garde que teamService.getRunDetail, jamais reimplementee
  // ici.
  function getReport(runId) {
    return buildReportDTO(teamService.getRunDetail(runId));
  }

  return { listReports, getReport };
}

module.exports = { createReportService, buildReportDTO, sumProviderUsage };
