// orchestrator/teamService.js — toute la logique metier du mode "Equipe"
// (additif, separe du mode maitre/esclave existant qui reste inchange).
// server.js ne fait QUE traduire HTTP <-> ces fonctions ; la validation, la
// persistance et l'execution vivent ici. Les dependances "existantes"
// (runOnce, busy, currentChild, stopRequested, checkClaudeAuth/
// checkCodexAuth, detectAuthError, broadcast, logDebug) sont injectees par
// server.js au demarrage (voir createTeamService) — jamais de
// require("./server") circulaire, jamais de reecriture de ces fonctions.

const crypto = require("crypto");
const path = require("path");
const fs = require("fs");

const agentModel = require("./agentModel");
const taskManager = require("./taskManager");
const planValidator = require("./planValidator");
const fileLocks = require("./fileLocks");
const decisions = require("./decisions");
const persistence = require("./persistence");
const { createDispatcher } = require("./dispatcher");

const DEFAULT_MAX_AGENTS = 5;
const DEFAULT_MAX_AGENT_DEPTH = 2;
const ACTIVE_RUN_STATUSES = ["planning", "executing"];
const UNFINISHED_TASK_STATUSES = ["pending", "ready", "working", "review", "blocked"];

// Erreur "metier" (validation, regle refusee...) distincte d'un bug : server.js
// s'en sert pour distinguer un code d'erreur exploitable par l'UI d'une
// exception inattendue dont le detail ne doit JAMAIS atteindre le navigateur.
function apiError(code, message) {
  const err = new Error(message);
  err.apiCode = code;
  return err;
}

// Identifiant stable par dossier de projet (pas un uuid aleatoire) : le meme
// dossier redonne toujours le meme projectId, meme apres un redemarrage —
// c'est ce qui permet de refuser de lancer une proposition faite pour un
// AUTRE projet.
function projectIdFor(dir) {
  return crypto.createHash("sha256").update(path.resolve(dir)).digest("hex").slice(0, 16);
}

function createTeamService(deps) {
  const {
    getProjectDir,
    runOnce,
    detectAuthError,
    checkClaudeAuth,
    checkCodexAuth,
    busy,
    currentChild,
    stopRequested,
    broadcast = () => {},
    logDebug = () => {},
    stateFile,
    maxAgents = DEFAULT_MAX_AGENTS,
    maxAgentDepth = DEFAULT_MAX_AGENT_DEPTH,
  } = deps;

  // Etat en memoire, recharge depuis la persistance a init(). Un seul
  // dossier de projet est actif a la fois dans cette appli (comme pour le
  // reste de server.js) : "projectId" filtre simplement les enregistrements
  // qui appartiennent au projet COURANT parmi l'historique persiste.
  let state = persistence.defaultState();
  const proposalsByProject = new Map(); // projectId -> { proposalId, projectId, goal, createdAt, value }

  // Point d'integration avec le verrou busy.claude/busy.codex DEJA utilise
  // par le chat et l'orchestration maitre/esclave : le dispatcher ne demarre
  // jamais un agent Equipe pour un provider que ce verrou dit occupe (voir
  // dispatcher.js). C'est le SEUL mecanisme de concurrence pour le mode
  // Equipe — aucune autre file/verrou n'est introduit ici.
  const dispatcher = createDispatcher({ isProviderBusy: (p) => !!busy[p], retryIntervalMs: deps.dispatcherRetryIntervalMs });

  function persistNow() {
    try {
      persistence.saveState(state, stateFile);
    } catch (err) {
      logDebug("error", `Persistance Equipe : echec d'ecriture (${err.message}).`);
    }
  }

  // Appelee une fois au demarrage du serveur (voir server.js) : recharge
  // l'etat, et ne laisse JAMAIS une tache "working"/"review" fantome depuis
  // un serveur precedent (aucun processus CLI n'est plus reellement en vie).
  function init() {
    const { state: loaded, recovered, corruptPath } = persistence.loadState(stateFile);
    state = loaded;
    decisions.loadEvents(state.decisions);

    const reconciled = taskManager.reconcileAfterRestart(state.tasks);
    if (recovered) {
      decisions.logEvent(null, "state_corrupted", { corruptPath });
      logDebug("error", `Etat Equipe illisible, mis de cote (${corruptPath}) : redemarrage a vide.`);
    }
    if (reconciled.length) {
      decisions.logEvent(null, "run_interrupted", { taskIds: reconciled, reason: "redemarrage du serveur" });
      logDebug("info", `${reconciled.length} tache(s) Equipe reconciliee(s) apres redemarrage (etaient en cours).`);
    }
    if (recovered || reconciled.length) persistNow();
  }

  function findAgent(agentId) {
    return state.agents.find((a) => a.id === agentId) || null;
  }
  function findTask(taskId) {
    return state.tasks.find((t) => t.id === taskId) || null;
  }
  function findRun(runId) {
    return state.runs.find((r) => r.id === runId) || null;
  }
  function tasksForRun(runId) {
    return state.tasks.filter((t) => t.runId === runId);
  }
  function agentsForRun(runId) {
    return state.agents.filter((a) => a.runId === runId);
  }
  function activeRunForProject(projectId) {
    return state.runs.find((r) => r.projectId === projectId && ACTIVE_RUN_STATUSES.includes(r.status)) || null;
  }

  function ensureProjectDir() {
    const dir = getProjectDir();
    if (!dir || !fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) {
      throw apiError("PROJECT_DIR_INVALID", "Le dossier de projet configure est introuvable ou invalide.");
    }
    return dir;
  }

  // --- Analyse : produit UNE proposition validee, ne lance rien ------------
  async function analyze({ goal, plannerProvider = "claude", requestId }) {
    if (typeof goal !== "string" || !goal.trim()) {
      throw apiError("INVALID_GOAL", "L'objectif est requis.");
    }
    if (!agentModel.isValidProvider(plannerProvider)) {
      throw apiError("INVALID_PROVIDER", `Provider invalide: ${plannerProvider}`);
    }
    const dir = ensureProjectDir();

    const auth = plannerProvider === "claude" ? await checkClaudeAuth() : await checkCodexAuth();
    if (!auth.connected) {
      throw apiError("PROVIDER_UNAVAILABLE", `${plannerProvider === "claude" ? "Claude" : "Codex"} ne semble pas connecte.`);
    }

    const projectId = projectIdFor(dir);
    const goalTrimmed = goal.trim();
    const prompt = buildAnalyzePrompt(goalTrimmed, maxAgents);

    const res = await dispatcher.schedule(plannerProvider, "team-planner", () => runOnce(plannerProvider, prompt, "Read", false), {
      priority: "NORMAL",
    });

    const authError = detectAuthError(plannerProvider, res.output);
    if (authError) throw apiError("PROVIDER_UNAVAILABLE", authError);

    const validated = planValidator.validateTeamProposal(res.output, { maxAgents });
    if (!validated.ok) {
      decisions.logEvent(null, "plan_rejected", { requestId, reason: validated.error });
      throw apiError("INVALID_PLAN", validated.error);
    }

    const proposalId = crypto.randomUUID();
    proposalsByProject.set(projectId, {
      proposalId,
      projectId,
      goal: goalTrimmed,
      createdAt: new Date().toISOString(),
      value: validated.value,
    });

    decisions.logDecision(
      null,
      `Analyse terminee : complexite=${validated.value.complexity}, ${validated.value.agents.length} agent(s) propose(s), ${validated.value.tasks.length} tache(s).`,
      "team_analysis"
    );
    broadcast({ type: "team-proposal", proposalId, proposal: validated.value, requestId });

    return { proposalId, projectId, requestId, proposal: validated.value };
  }

  // --- Lancement : exige une proposition valide ET fraiche pour CE projet --
  function start({ proposalId, requestId }) {
    if (typeof proposalId !== "string" || !proposalId) {
      throw apiError("INVALID_PROPOSAL_ID", "proposalId est requis.");
    }
    const dir = ensureProjectDir();
    const projectId = projectIdFor(dir);
    const record = proposalsByProject.get(projectId);

    // Une seule verification couvre les 3 cas demandes : proposition absente,
    // perimee (un /analyze plus recent l'a remplacee) ou faite pour un AUTRE
    // dossier de projet (le Map est lui-meme indexe par projectId, donc une
    // proposition d'un autre projet n'apparaitrait meme pas ici).
    if (!record || record.proposalId !== proposalId) {
      throw apiError(
        "PROPOSAL_NOT_FOUND",
        "Cette proposition n'existe plus ou correspond a un autre projet — relance /api/team/analyze."
      );
    }
    if (activeRunForProject(projectId)) {
      throw apiError("TEAM_ALREADY_RUNNING", "Une equipe travaille deja sur ce projet.");
    }

    const runId = crypto.randomUUID();
    const run = {
      id: runId,
      projectId,
      goal: record.goal,
      complexity: record.value.complexity,
      status: "executing",
      createdAt: new Date().toISOString(),
      startedAt: new Date().toISOString(),
      completedAt: null,
    };
    state.runs.push(run);

    const proposalIdToAgentId = new Map();
    for (const proposed of record.value.agents) {
      const agent = agentModel.createAgent({
        name: proposed.name,
        role: proposed.role,
        provider: proposed.provider,
        objective: proposed.objective,
        // Deja assainies par planValidator (sanitizePermissions) au moment
        // de l'analyse : recalculees a partir du role, jamais du texte brut
        // renvoye par le LLM tel quel.
        permissions: proposed.permissions,
        projectId,
        runId,
      });
      proposalIdToAgentId.set(proposed.id, agent.id);
      state.agents.push(agent);
      decisions.logEvent(runId, "agent_created", { agentId: agent.id, role: agent.role, provider: agent.provider, requestId });
    }

    const tasks = record.value.tasks.map((proposed) => {
      const assignedAgentId = proposalIdToAgentId.get(proposed.assignedAgentId);
      return taskManager.createTask({
        title: proposed.title,
        description: proposed.description,
        assignedAgentId,
        provider: findAgent(assignedAgentId).provider,
        files: proposed.files,
        runId,
      });
    });
    // Deuxieme passe : remap des dependances (ids de PROPOSITION -> ids REELS
    // des taches qu'on vient de creer), dans le meme ordre que record.value.tasks.
    const proposalTaskIdToRealId = new Map(record.value.tasks.map((t, i) => [t.id, tasks[i].id]));
    record.value.tasks.forEach((proposed, i) => {
      tasks[i].dependencies = proposed.dependencies.map((depId) => proposalTaskIdToRealId.get(depId));
    });
    state.tasks.push(...tasks);

    proposalsByProject.delete(projectId); // consommee : ne peut pas etre relancee deux fois
    persistNow();
    decisions.logDecision(runId, `Equipe lancee : ${record.value.agents.length} agent(s), ${tasks.length} tache(s).`, "team_start");
    broadcast({ type: "team-status", runId, status: "executing", requestId });

    scheduleReadyTasks(runId);

    return { runId, requestId, agents: agentsForRun(runId), tasks: tasksForRun(runId) };
  }

  // --- Moteur d'execution : le dispatcher decide QUAND, ce module decide QUOI
  function scheduleReadyTasks(runId) {
    const run = findRun(runId);
    if (!run || run.status !== "executing") return;
    const tasks = tasksForRun(runId);
    for (const taskId of taskManager.computeReadyTasks(tasks)) {
      const task = findTask(taskId);
      taskManager.transition(task, "ready");
      const agent = findAgent(task.assignedAgentId);
      decisions.logEvent(runId, "task_queued", { taskId: task.id, agentId: agent.id, provider: agent.provider });
      broadcast({ type: "task-update", runId, task });

      dispatcher.schedule(agent.provider, agent.id, () => executeTask(run, task, agent), { priority: "NORMAL" }).catch((err) => {
        // Une rejection ici ne vient QUE d'un stop-all/clearQueue (voir
        // dispatcher.js) : la tache a deja ete forcee en "failed" par
        // interruptRun() avant meme ce rejet — rien de plus a faire, mais on
        // ne laisse jamais une rejection non geree remonter au process.
        logDebug("info", `Tache Equipe ${task.id} annulee : ${err.message}`);
      });
    }
    persistNow();
  }

  async function executeTask(run, task, agent) {
    taskManager.transition(task, "working");
    agent.status = "working";
    agent.currentTaskId = task.id;
    agentModel.addHistory(agent, "task_started", task.title);
    decisions.logEvent(run.id, "task_started", { taskId: task.id, agentId: agent.id });
    broadcast({ type: "task-update", runId: run.id, task });
    broadcast({ type: "agent-update", runId: run.id, agent });
    persistNow();

    const dir = getProjectDir();
    const lock = fileLocks.acquire(dir, task.id, agent.id, task.files);
    if (!lock.ok) {
      taskManager.forceFail(task, { interrupted: false, agentNotes: lock.error });
      agent.status = "error";
      agent.currentTaskId = null;
      decisions.logEvent(run.id, "task_failed", { taskId: task.id, reason: lock.error });
      persistNow();
      scheduleReadyTasks(run.id);
      maybeFinishRun(run.id);
      return;
    }

    const dependencyTasks = task.dependencies.map(findTask).filter(Boolean);
    const prompt = buildTaskPrompt(task, agent, dependencyTasks);

    let res;
    try {
      // Toujours un appel frais (pas de --continue) : le contexte utile est
      // entierement dans le prompt (voir buildTaskPrompt), donc plusieurs
      // agents sur le meme provider n'ont pas besoin de partager une notion
      // ambigue de "derniere session". DETTE P1 (voir le plan) : brancher la
      // reprise de session PAR AGENT (sessionIds.js, M2, deja construit et
      // teste) reste a faire — mais son interet reel (cache de tokens via
      // --resume/session id vs. contexte frais a chaque appel) n'a PAS
      // encore ete mesure. Ne pas presenter ce choix comme une economie
      // acquise avant d'avoir compare les deux approches sur un cas reel.
      res = await runOnce(agent.provider, prompt, agent.permissions.join(","), false);
    } finally {
      fileLocks.release(task.id);
    }

    agent.currentTaskId = null;
    if (res.stoppedByUser) {
      taskManager.forceFail(task, { interrupted: true, agentNotes: "Arrete par l'utilisateur." });
      agent.status = "stopped";
      decisions.logEvent(run.id, "task_failed", { taskId: task.id, reason: "arrete par l'utilisateur" });
    } else if (res.code === 0) {
      taskManager.transition(task, "completed", {
        result: { exitCode: 0, checks: [], agentNotes: (res.output || "").trim().slice(-2000), passed: true, interrupted: false },
      });
      agent.status = "idle";
      agentModel.addHistory(agent, "task_completed", task.title);
      decisions.logEvent(run.id, "task_completed", { taskId: task.id });
      maybeRequestSubAgent(run, task, agent, res.output);
    } else {
      const authError = detectAuthError(agent.provider, res.output);
      taskManager.transition(task, "failed", {
        result: {
          exitCode: res.code,
          checks: [],
          agentNotes: (authError || res.output || "").trim().slice(-2000),
          passed: false,
          interrupted: false,
        },
      });
      agent.status = "error";
      decisions.logEvent(run.id, "task_failed", { taskId: task.id, reason: authError || `code de sortie ${res.code}` });
    }

    broadcast({ type: "task-update", runId: run.id, task });
    broadcast({ type: "agent-update", runId: run.id, agent });
    persistNow();
    scheduleReadyTasks(run.id);
    maybeFinishRun(run.id);
  }

  function maybeFinishRun(runId) {
    const run = findRun(runId);
    if (!run || run.status !== "executing") return;
    const tasks = tasksForRun(runId);
    if (tasks.some((t) => UNFINISHED_TASK_STATUSES.includes(t.status))) return;

    const anyFailed = tasks.some((t) => t.status === "failed");
    run.status = anyFailed ? "failed" : "done";
    run.completedAt = new Date().toISOString();
    for (const agent of agentsForRun(runId)) {
      if (agent.status !== "stopped" && agent.status !== "error") agentModel.disableAgent(agent);
    }
    decisions.logDecision(
      runId,
      anyFailed ? "Run termine avec au moins une tache en echec." : "Run termine avec succes.",
      anyFailed ? "run_failed" : "run_done"
    );
    broadcast({ type: "team-status", runId, status: run.status });
    persistNow();
  }

  // Un agent SIGNALE un besoin via un bloc JSON STRUCTURE et COMPLET dans sa
  // sortie (format explique dans buildTaskPrompt) — il n'appelle jamais
  // directement requestAgent() lui-meme : c'est le serveur qui detecte le
  // signal et fait la demande EN SON NOM, avec les memes controles que si la
  // route HTTP avait ete appelee directement.
  //
  // Le predicat de reconnaissance exige la forme COMPLETE (type + role +
  // reason bien typés), pas seulement "a un champ type: agent_request" :
  // un objet incomplet ou mal forme (ex: un exemple de JSON que l'agent
  // produirait incidemment dans le cadre normal de sa tache) n'est meme pas
  // reconnu comme une demande — ce n'est qu'un filet de securite
  // supplementaire, requestAgent() revalide de toute facon integralement
  // cote serveur (role, raison, provider, profondeur, plafond) avant de
  // creer quoi que ce soit.
  function isStructuredAgentRequest(o) {
    return (
      o &&
      typeof o === "object" &&
      o.type === "agent_request" &&
      typeof o.role === "string" &&
      o.role.trim().length > 0 &&
      typeof o.reason === "string" &&
      o.reason.trim().length > 0
    );
  }

  function maybeRequestSubAgent(run, task, agent, rawOutput) {
    const obj = planValidator.extractJsonObject(rawOutput, isStructuredAgentRequest);
    if (!obj) return;
    try {
      requestAgent({
        runId: run.id,
        requestingAgentId: agent.id,
        role: obj.role,
        reason: obj.reason,
        preferredProvider: obj.preferredProvider,
      });
    } catch (err) {
      logDebug("info", `Demande de sous-agent ignoree (tache ${task.id}) : ${err.message}`);
    }
  }

  // --- Lecture seule --------------------------------------------------------
  function getState() {
    const dir = getProjectDir();
    let projectId = null;
    try {
      projectId = dir ? projectIdFor(dir) : null;
    } catch {
      projectId = null;
    }
    const run = projectId
      ? state.runs.filter((r) => r.projectId === projectId).sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1))[0] || null
      : null;
    const agents = run ? agentsForRun(run.id) : [];
    const tasks = run ? tasksForRun(run.id) : [];
    return {
      projectId,
      run,
      agents,
      tasks,
      decisions: decisions.getEvents(run ? run.id : undefined).slice(-100),
    };
  }

  // --- Arret du run Equipe courant (pas le chat, pas l'orchestration classique)
  function stopRun({ requestId }) {
    const dir = getProjectDir();
    const projectId = dir ? projectIdFor(dir) : null;
    const run = projectId ? activeRunForProject(projectId) : null;
    if (!run) return { stopped: false, alreadyStopped: true, requestId };

    // Un seul projet actif a la fois dans cette appli : vider les files du
    // dispatcher ici ne peut affecter que CE run.
    dispatcher.stopAll("Arrete manuellement (mode Equipe).");
    const touched = interruptRun(run, "Arrete manuellement (mode Equipe).", { requestId });
    return { stopped: true, runId: run.id, tasksInterrupted: touched, requestId };
  }

  // Force toute tache non-terminale du run vers "failed" et desactive ses
  // agents — jamais de tache laissee "working". Idempotent : appelee sur un
  // run deja arrete, elle ne trouve plus rien a faire (toutes les taches
  // sont deja terminales) et renvoie 0.
  function interruptRun(run, reason, { requestId } = {}) {
    let touched = 0;
    for (const task of tasksForRun(run.id)) {
      if (taskManager.forceFail(task, { interrupted: true, agentNotes: reason })) touched++;
    }
    for (const agent of agentsForRun(run.id)) {
      if (agent.status !== "done" && agent.status !== "stopped") agentModel.disableAgent(agent);
    }
    if (ACTIVE_RUN_STATUSES.includes(run.status)) {
      run.status = "stopped";
      run.completedAt = new Date().toISOString();
    }
    decisions.logEvent(run.id, "run_interrupted", { reason, requestId, tasksInterrupted: touched });
    broadcast({ type: "team-status", runId: run.id, status: "stopped", requestId });
    persistNow();
    return touched;
  }

  // --- Arret global : chat + orchestration classique (via les refs
  // injectees, memes qu'utilisees par /api/agent/stop) + tout run Equipe
  // actif + toute la file du dispatcher. Idempotent par construction : sans
  // rien en cours, chaque etape ne trouve rien a faire.
  function stopAll({ requestId }) {
    const killedProcesses = [];
    for (const provider of ["claude", "codex"]) {
      if (currentChild[provider]) {
        stopRequested[provider] = true;
        try {
          currentChild[provider].kill();
          killedProcesses.push(provider);
        } catch {
          // deja mort entre-temps : rien a faire.
        }
      }
    }

    const clearedFromQueue = dispatcher.stopAll("Arret global (STOP ALL).");

    const activeRuns = state.runs.filter((r) => ACTIVE_RUN_STATUSES.includes(r.status));
    let tasksInterrupted = 0;
    for (const run of activeRuns) tasksInterrupted += interruptRun(run, "Arret global (STOP ALL).", { requestId });

    decisions.logEvent(null, "stop_requested", {
      requestId,
      killedProcesses,
      clearedFromQueue,
      runsInterrupted: activeRuns.length,
      tasksInterrupted,
    });
    broadcast({ type: "stop-all", requestId });
    persistNow();

    return { killedProcesses, clearedFromQueue, runsInterrupted: activeRuns.length, tasksInterrupted, requestId };
  }

  // --- Demande de sous-agent : jamais un agent qui se cree lui-meme --------
  // Tout passe par ce controleur, qui recalcule TOUT cote serveur (role,
  // permissions, profondeur, plafond) : rien de ce que le navigateur ou le
  // LLM envoie n'est jamais utilise tel quel pour ces decisions.
  function requestAgent({ runId, requestingAgentId, role, reason, preferredProvider, requestId }) {
    const run = findRun(runId);
    if (!run) throw apiError("RUN_NOT_FOUND", `Run inconnu: ${runId}`);

    const requester = findAgent(requestingAgentId);
    if (!requester || requester.runId !== runId) {
      throw apiError("AGENT_NOT_FOUND", `Agent demandeur inconnu pour ce run: ${requestingAgentId}`);
    }
    if (typeof role !== "string" || !role.trim() || role.trim().length > 60) {
      throw apiError("INVALID_ROLE", "Role invalide ou manquant.");
    }
    if (typeof reason !== "string" || !reason.trim()) {
      throw apiError("MISSING_REASON", "La raison de la demande est requise.");
    }
    let provider = requester.provider;
    if (preferredProvider !== undefined && preferredProvider !== null) {
      if (!agentModel.isValidProvider(preferredProvider)) {
        throw apiError("INVALID_PROVIDER", `Provider invalide: ${preferredProvider}`);
      }
      provider = preferredProvider;
    }

    const depth = agentDepth(requester);
    if (depth + 1 > maxAgentDepth) {
      const decision = decisions.logDecision(runId, `Nouvel agent refuse : profondeur maximale (${maxAgentDepth}) atteinte.`, "agent_request_denied");
      broadcast({ type: "decision", decision, requestId });
      return { approved: false, reason: "profondeur maximale atteinte", requestId };
    }

    const activeCount = agentsForRun(runId).filter((a) => a.status !== "stopped" && a.status !== "done").length;
    if (activeCount >= maxAgents) {
      const decision = decisions.logDecision(runId, `Nouvel agent refuse : limite de ${maxAgents} agents atteinte.`, "agent_request_denied");
      broadcast({ type: "decision", decision, requestId });
      return { approved: false, reason: `limite de ${maxAgents} agents atteinte`, requestId };
    }

    const agent = agentModel.createAgent({
      role: role.trim(),
      provider,
      objective: reason.trim(),
      permissions: undefined, // toujours recalculees a partir du role, jamais fournies par l'appelant
      projectId: run.projectId,
      runId,
      parentAgentId: requester.id,
    });
    state.agents.push(agent);
    persistNow();

    const decision = decisions.logDecision(
      runId,
      `Nouvel agent approuve : ${agent.role} (${agent.provider}), demande par ${requester.role} — ${reason.trim()}`,
      "agent_request_approved"
    );
    broadcast({ type: "agent-update", runId, agent, requestId });
    broadcast({ type: "decision", decision, requestId });

    return { approved: true, agent, requestId };
  }

  function agentDepth(agent) {
    let depth = 0;
    let current = agent;
    const seen = new Set();
    while (current && current.parentAgentId && !seen.has(current.id)) {
      seen.add(current.id);
      current = findAgent(current.parentAgentId);
      depth++;
    }
    return depth;
  }

  return {
    init,
    analyze,
    start,
    getState,
    stopRun,
    stopAll,
    requestAgent,
    // Expose pour l'inspection dans les tests uniquement.
    _dispatcher: dispatcher,
  };
}

function buildAnalyzePrompt(goal, maxAgents) {
  return [
    "Tu es l'orchestrateur d'une equipe d'agents de codage (Claude Code et Codex CLI) qui vont travailler sur le dossier de projet courant.",
    `Objectif global : "${goal}"`,
    `Analyse la complexite de cet objectif et propose une equipe adaptee, au maximum ${maxAgents} agents.`,
    'Si un seul agent suffit largement, propose complexity="simple" avec un seul agent et une ou plusieurs taches sequentielles pour lui.',
    'Si l\'objectif necessite plusieurs competences (architecture, backend, frontend, QA, revue de securite...), propose complexity="complex" avec plusieurs agents.',
    'Pour chaque agent, choisis un role explicite (ex: architect, backend, frontend, qa, security-reviewer, devops) et un provider ("claude" ou "codex") — le choix du provider doit dependre de la tache, pas d\'une regle fixe.',
    'Decoupe le travail en taches precises, chacune assignee a un seul agent, avec les fichiers exacts a creer/modifier dans "files". Utilise "dependencies" (liste d\'ids de taches) pour les taches qui doivent attendre qu\'une autre soit terminee — les taches sans dependance commune peuvent etre executees en parallele.',
    'IMPORTANT : deux taches assignees a des agents DIFFERENTS ne doivent JAMAIS partager le meme fichier dans "files".',
    "Reponds UNIQUEMENT avec un objet JSON, sans texte avant ni apres, de la forme :",
    '{"complexity": "simple"|"complex", "reason": "...", "agents": [{"id": "a1", "role": "...", "provider": "claude"|"codex", "objective": "..."}], "tasks": [{"id": "t1", "title": "...", "assignedAgentId": "a1", "dependencies": [], "files": ["..."]}]}',
  ].join(" ");
}

function buildTaskPrompt(task, agent, dependencyTasks) {
  // Contexte synthetique (voir le plan, section 13) : jamais tout
  // l'historique, seulement ce qui est utile a CETTE tache pour CET agent.
  const depSummaries = dependencyTasks
    .filter((d) => d.status === "completed" && d.result)
    .map((d) => `${d.title} -> ${(d.result.agentNotes || "").slice(0, 300)}`)
    .join(" ; ");
  return [
    `Tu es l'agent "${agent.name}" (role : ${agent.role}) au sein d'une equipe qui travaille sur le dossier de projet courant, en parallele avec d'autres agents sur d'autres fichiers.`,
    depSummaries ? `Ce qui a deja ete fait par les taches dont tu dependais : ${depSummaries}.` : "",
    `Ta tache : ${task.title}.`,
    task.description || "",
    task.files.length
      ? `Fichiers dont tu es responsable : ${task.files.join(", ")}. Ne modifie aucun autre fichier assigne a un autre agent.`
      : "",
    "Traite cette tache maintenant et reponds en consequence.",
    // Protocole explicite pour la demande de sous-agent (voir
    // maybeRequestSubAgent/isStructuredAgentRequest ci-dessus) : sans cette
    // consigne, rien ne relie le format attendu a un signal reellement
    // emis par l'agent — la detection ne devient un vrai canal structure
    // que si l'agent sait exactement quoi produire, et rien d'autre.
    'Si, et SEULEMENT SI, cette tache necessite un specialiste que tu n\'es pas (ex: une competence tres specifique hors de ton role), termine ta reponse par UNE SEULE ligne JSON de cette forme exacte, sans rien d\'autre sur cette ligne : {"type":"agent_request","role":"nom-du-role","reason":"pourquoi precisement","preferredProvider":"claude"|"codex"} (preferredProvider est optionnel). N\'utilise ce format QUE pour cette demande precise ; ne l\'utilise jamais dans un exemple de code ou une explication.',
  ]
    .filter(Boolean)
    .join(" ");
}

module.exports = { createTeamService, projectIdFor, DEFAULT_MAX_AGENTS, DEFAULT_MAX_AGENT_DEPTH };
