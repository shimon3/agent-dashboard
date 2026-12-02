// orchestrator/teamService.js — toute la logique metier du mode "Equipe"
// (additif, separe du mode maitre/esclave existant qui reste inchange).
// server.js ne fait QUE traduire HTTP <-> ces fonctions ; la validation, la
// persistance et l'execution vivent ici. Les dependances "existantes"
// (runOnce, busy, activeExecutions, getExecution, stopExecution,
// stopRequested, checkClaudeAuth/checkCodexAuth, detectAuthError, broadcast,
// logDebug) sont injectees par
// server.js au demarrage (voir createTeamService) — jamais de
// require("./server") circulaire, jamais de reecriture de ces fonctions.

const crypto = require("crypto");
const path = require("path");
const fs = require("fs");

const agentModel = require("./agentModel");
const taskManager = require("./taskManager");
const planValidator = require("./planValidator");
const fileLocks = require("./fileLocks");
const decisionsModule = require("./decisions");
const persistence = require("./persistence");
const { createDispatcher } = require("./dispatcher");
const defaultWorktreeService = require("./worktreeService");
const projectContext = require("./projectContext");
const stateValidator = require("./stateValidator");
const projectRegistry = require("./projectRegistry");
const eventAttribution = require("./eventAttribution");
const decisionsRetention = require("./decisionsRetention");
const timelineCursor = require("./timelineCursor");
const projectMilestonesModule = require("./projectMilestones");
const conversationsModule = require("./conversations");
const conversationStore = require("./conversationStore");
const sessionIdsModule = require("./sessionIds");
const { createTeamExecutionContext } = require("./executionContext");
const codexSandboxAudit = require("./codexSandboxAudit");

const DEFAULT_MAX_AGENTS = 5;
const DEFAULT_MAX_AGENT_DEPTH = 2;
const ACTIVE_RUN_STATUSES = ["planning", "executing"];
// P1.3 — un run n'apparait dans l'historique (getHistory/getRunDetail) que
// s'il a reellement conclu : jamais un run "planning"/"executing" (encore
// modifiable par le reste de l'app), pour qu'un vieux run affiche dans
// l'historique ne puisse jamais etre confondu avec le run actif courant.
const TERMINAL_RUN_STATUSES = ["done", "failed", "stopped", "needs_human_review"];
const UNFINISHED_TASK_STATUSES = ["pending", "ready", "working", "review", "blocked"];
// Une tentative, un rappel explicite si rien de reel ne s'est produit, puis
// on arrete d'insister — jamais de boucle infinie sur un agent qui pretend
// reussir sans rien produire.
const MAX_TASK_ATTEMPTS = 2;
// P1.1 : nombre de cycles correction+re-verification QA tentes
// automatiquement avant d'abandonner a un humain. Configurable via
// deps.maxRemediationCycles (meme pattern que maxAgents/maxAgentDepth).
const DEFAULT_MAX_REMEDIATION_CYCLES = 2;

function providerResultText(result) {
  if (!result || typeof result !== "object") return "";
  return [result.output, result.diagnostics, result.error]
    .filter((part) => typeof part === "string" && part)
    .join("\n");
}

// Les diagnostics techniques ne sont utilises que pour expliquer un echec.
// Les chemins de succes continuent de conserver exclusivement stdout afin
// de ne pas faire remonter les preambules/transcriptions CLI dans l'UI.
function providerFailureDiagnostic(result, fallback = "Le CLI a echoue sans fournir de diagnostic.") {
  if (!result || typeof result !== "object") return fallback;
  const diagnostic = [result.output, result.diagnostics, result.error]
    .filter((part) => typeof part === "string" && part.trim())
    .map((part) => part.trim())
    .join("\n")
    .trim();
  return (diagnostic || fallback).slice(-2000);
}

// HIST-V1B2B : plafonds de retention AUTORITAIRES, partages a l'identique par
// migrateToV2 (eviction historique, une fois) ET par la configuration reelle
// de decisions.configureRetention (eviction en continu, voir createTeamService
// plus bas) — UNE SEULE paire de constantes, jamais deux valeurs qui
// pourraient un jour diverger entre migration et fonctionnement courant. Le
// marqueur de version cible n'a plus besoin de sa propre constante ici :
// persistence.CURRENT_SCHEMA_VERSION (importe directement, voir migrateToV2)
// est desormais l'UNIQUE autorite — voir HIST-V1B2 FINAL DESIGN FIX1 section
// 1 et le probleme de double-constante qu'il decrit pour stateValidator.js,
// resolu ici de la meme facon : jamais une seconde valeur a maintenir.
const HIST_V1B2_PER_PROJECT_CAP = 2000;
const HIST_V1B2_SYSTEM_CAP = 500;

// Empreinte d'un fichier : jamais de confiance dans le texte de l'agent pour
// savoir s'il a "vraiment" fait le travail — seul un changement observable
// sur le disque compte. Le hash de contenu est la verification la plus
// fiable (detecte une reecriture au meme mtime/taille, improbable mais pas
// impossible) ; en repli, mtime+taille si la lecture echoue (fichier
// verrouille, binaire illisible, etc.) plutot que de planter.
function fileFingerprint(fullPath) {
  let stat;
  try {
    stat = fs.statSync(fullPath);
  } catch {
    return { existed: false, hash: null, mtimeMs: null, size: null };
  }
  if (!stat.isFile()) return { existed: true, hash: null, mtimeMs: stat.mtimeMs, size: stat.size };
  try {
    const hash = crypto.createHash("sha1").update(fs.readFileSync(fullPath)).digest("hex");
    return { existed: true, hash, mtimeMs: stat.mtimeMs, size: stat.size };
  } catch {
    return { existed: true, hash: null, mtimeMs: stat.mtimeMs, size: stat.size };
  }
}

function snapshotTaskFiles(dir, files) {
  return files.map((file) => ({ file, before: fileFingerprint(path.join(dir, file)) }));
}

// Renvoie les fichiers annonces par la tache qui n'ont subi AUCUN changement
// observable depuis l'instantane "before" : ni creation, ni modification de
// contenu (ou, a defaut de hash lisible, de mtime/taille). Un fichier qui
// existait puis a disparu est considere comme une modification volontaire,
// pas comme "non touche".
function detectUntouchedFiles(dir, snapshots) {
  return snapshots
    .filter(({ file, before }) => {
      const after = fileFingerprint(path.join(dir, file));
      if (!before.existed) return !after.existed;
      if (!after.existed) return false;
      if (before.hash !== null && after.hash !== null) return before.hash === after.hash;
      return before.mtimeMs === after.mtimeMs && before.size === after.size;
    })
    .map(({ file }) => file);
}

// Meme forme que usage-tracker.state.<provider> : deux providers, deux
// jeux de compteurs (Codex n'a pas de notion "cache write" distincte).
function emptyUsage(provider) {
  return provider === "codex"
    ? { input: 0, output: 0, cached: 0, reasoning: 0 }
    : { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
}

// Additionne dans "target" la difference (after - before) pour chaque champ
// connu du provider — jamais negative (un scan qui arrive entre-temps ne
// doit jamais faire reculer un total).
function accumulateUsageDelta(target, before, after) {
  if (!before || !after) return;
  for (const key of Object.keys(target)) {
    target[key] += Math.max(0, (after[key] || 0) - (before[key] || 0));
  }
}

// QA Guard 2 — compare des IDENTIFIANTS uniquement, jamais de texte libre.
// requiredCriteria vient de task.acceptanceCriteria (pose par le PLANNER,
// voir planValidator.validateAcceptanceCriteria) ; criterionResults vient du
// QA (planValidator.validateCriterionResults, deja valide en forme). Un
// criterionId present dans criterionResults mais ABSENT de requiredCriteria
// ne compte JAMAIS comme couverture d'un critere qui n'existe pas (voir le
// diagnostic — "critere invente") : il est exclu du calcul de missing/
// failed/blocked. Mais sa seule PRESENCE invalide quand meme le resultat —
// meme si, par ailleurs, tous les criteres reellement requis sont "passed" —
// car un id qui ne correspond a rien de connu signale un resultat qui ne
// correspond pas fidelement a ce qui etait demande (voir "unknown" dans le
// retour). Renvoie null seulement si tous les criteres obligatoires ont un
// resultat "passed" ET qu'aucun id etranger n'a ete rapporte ; sinon le
// detail (manquants/failed/blocked/inconnus) pour un message d'audit
// exploitable.
function evaluateCriterionCoverage(requiredCriteria, criterionResults) {
  const requiredIds = new Set(requiredCriteria.map((c) => c.id));
  const resultsById = new Map();
  const unknown = [];
  for (const r of Array.isArray(criterionResults) ? criterionResults : []) {
    if (!r || typeof r.criterionId !== "string") continue;
    resultsById.set(r.criterionId, r);
    if (!requiredIds.has(r.criterionId)) unknown.push(r.criterionId);
  }
  const missing = [];
  const failed = [];
  const blocked = [];
  for (const criterion of requiredCriteria) {
    const result = resultsById.get(criterion.id);
    if (!result) missing.push(criterion.id);
    else if (result.status === "failed") failed.push(criterion.id);
    else if (result.status === "blocked") blocked.push(criterion.id);
  }
  if (!missing.length && !failed.length && !blocked.length && !unknown.length) return null;
  return { missing, failed, blocked, unknown };
}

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
  const captured = projectContext.captureProjectContext(dir);
  if (!captured.ok) throw apiError("PROJECT_CONTEXT_UNAVAILABLE", "Le contexte du projet est indisponible.");
  return captured.context.projectId;
}

function createTeamService(deps) {
  const {
    getProjectDir,
    runOnce,
    detectAuthError,
    checkClaudeAuth,
    checkCodexAuth,
    busy,
    stopRequested,
    // SEC-P0.7B : reference partagee vers les executions runOnce trackees
    // par orchestrator/processTree.js (via executionOwnership.js).
    // Optionnelle (defaut {}) pour ne casser aucun test existant qui
    // n'injecte pas ces deps.
    //
    // SEC-P0.7C : `currentChild` N'EST PLUS accepte/lu ici. Analyse
    // repo-wide (voir le rapport SEC-P0.7C) : depuis SEC-P0.7B, AUCUN
    // appelant de production ne peuple plus jamais currentChild avec un
    // vrai ChildProcess — le branchement `currentChild[provider].kill()`
    // qui existait ici etait donc une compatibilite dangereuse et morte
    // (jamais empruntee que par un double de test la repeuplant
    // artificiellement, jamais par le vrai runOnce). Retire plutot que
    // conserve indefiniment : une execution runOnce trackee ne peut
    // desormais JAMAIS etre arretee autrement qu'via stopExecutionDep/
    // processTreeDep.stopTracked ci-dessous — jamais un fallback qui cible
    // un objet arbitraire simplement parce qu'il possede une methode .kill().
    activeExecutions = {},
    // SEC-P0.7C (revue independante SEC-P0.7B-FIX1, defaut "stale
    // ownership_lost state") : lecture RECONCILIEE d'une execution —
    // interroge paresseusement processTree.getOwnershipState avant de
    // renvoyer le record, et ne fait JAMAIS que CONVERGER vers
    // "ownership_lost" si processTree le sait deja (jamais l'inverse,
    // jamais un appel qui pourrait lui-meme terminer quoi que ce soit).
    // Optionnelle (defaut : lecture directe non reconciliee de
    // activeExecutions, comportement historique) pour ne casser aucun test
    // existant qui n'injecte pas cette dep. stopAll DOIT lire au travers de
    // cette fonction quand elle est fournie, jamais directement
    // `activeExecutions[provider]`, pour ne jamais decider Stop-All sur une
    // donnee perimee (voir stopAll ci-dessous).
    getExecution: getExecutionDep = null,
    // SEC-P0.7B-FIX1 : fonction d'arret borne PARTAGEE (voir
    // orchestrator/executionOwnership.js:stopExecution) — optionnelle
    // (defaut null) pour ne casser aucun test existant qui n'injecte pas
    // cette dep ; dans ce cas stopAll retombe sur son comportement minimal
    // historique (stopTracked direct) tel quel. Quand elle est fournie,
    // stopAll l'utilise PLUTOT QUE processTreeDep.stopTracked pour
    // converger avec toute reconciliation deja en cours pour la meme
    // ownership (jamais une seconde sequence de retry independante) — ET
    // stopAll ATTEND desormais (SEC-P0.7C) son resultat VERIFIE avant de
    // rapporter une execution comme reellement terminee (jamais plus "Stop
    // demande" confondu avec "Stop confirme").
    stopExecution: stopExecutionDep = null,
    processTree: processTreeDep = null,
    broadcast = () => {},
    logDebug = () => {},
    // Cout/tokens par tache/run : optionnels (defaut = pas de tracking) pour
    // ne casser aucun test existant qui n'injecte pas ces deps — task.usage
    // reste alors simplement null, jamais une valeur inventee.
    scanUsage = () => {},
    getUsageSnapshot = () => null,
    // P1.5B : injectable comme le reste (meme raison que runOnce/scanUsage
    // ci-dessus) — server.js utilise implicitement le vrai module (aucun
    // changement necessaire cote server.js), les tests peuvent injecter un
    // faux service rapide sans toucher a un vrai `git`/au disque.
    worktreeService = defaultWorktreeService,
    // Racine des worktrees : optionnelle, propagee telle quelle a
    // worktreeService.createWorktree (voir defaultWorktreesRoot() si absente
    // — ~/.agent-dashboard/worktrees en production). Les tests l'isolent
    // dans un dossier temporaire dedie pour ne jamais toucher au vrai
    // profil utilisateur de la machine qui execute la suite.
    worktreesRoot,
    // P1.5D (nettoyage) : suppression automatique des worktrees integres a
    // la fin d'un run "done" (voir cleanupIntegratedWorktrees). Desactivee
    // par defaut ici (les tests existants verifient la presence des
    // worktrees) ; server.js l'active en production.
    autoCleanupWorktrees = false,
    stateFile,
    // Historique des conversations (Etape 1) : optionnelle, propagee telle
    // quelle a conversationStore (defaut DEFAULT_CONVERSATIONS_DIR si absente
    // — meme convention que worktreesRoot ci-dessus). Les tests l'isolent
    // dans un dossier temporaire dedie.
    conversationsDir,
    // Historique des conversations (Etape 2) : optionnelles, propagees telle
    // quelles a sessionIds.verifyClaudeSessionExists/verifyCodexSessionExists
    // (defaut ~/.claude/projects et ~/.codex/sessions si absentes — meme
    // convention que worktreesRoot/conversationsDir ci-dessus). Les tests les
    // isolent dans des dossiers temporaires dedies : jamais le vrai
    // ~/.claude ou ~/.codex de la machine qui execute la suite.
    claudeSessionsDir,
    codexSessionsDir,
    maxAgents = DEFAULT_MAX_AGENTS,
    maxAgentDepth = DEFAULT_MAX_AGENT_DEPTH,
    maxRemediationCycles = DEFAULT_MAX_REMEDIATION_CYCLES,
  } = deps;

  // HIST-V1B2B-FIX1 : `decisions` (utilise par TOUT le reste de cette
  // fonction ci-dessous, ~60 sites d'appel) est desormais un handle PROPRE A
  // CETTE INSTANCE (voir decisionsModule.createHandle(), orchestrator/
  // decisions.js) — plus une reference directe au module singleton. Ombrage
  // deliberement le `decisionsModule` importe en tete de fichier : chaque
  // appel `decisions.xxx(...)` plus bas dans cette closure resout donc vers
  // CE handle, jamais vers un autre, sans qu'aucun de ces sites d'appel
  // n'ait besoin d'etre modifie individuellement. La construction d'un second
  // TeamService (createHandle() rappelee) rend IMMEDIATEMENT perime tout
  // handle precedent encore ferme sur une closure `decisions` plus ancienne —
  // voir BLOCKER 1 de la revue independante HIST-V1B2B-FIX1 : le journal
  // decisions.js reste un singleton process-wide DELIBERE (un seul dossier de
  // projet actif a la fois dans cette appli), mais un TeamService REMPLACE ne
  // doit plus jamais pouvoir lire/evincer/compter/persister sur ce journal.
  const decisions = decisionsModule.createHandle();

  // Etat en memoire, recharge depuis la persistance a init(). Un seul
  // dossier de projet est actif a la fois dans cette appli (comme pour le
  // reste de server.js) : "projectId" filtre simplement les enregistrements
  // qui appartiennent au projet COURANT parmi l'historique persiste.
  let state = persistence.defaultState();
  const proposalsByProject = new Map(); // projectId -> { proposalId, projectId, goal, createdAt, value }
  // Verrou autoritaire par projet (cote serveur, donc valable entre
  // plusieurs onglets/fenetres du meme serveur -- un verrou uniquement
  // cote navigateur ne protege qu'un seul onglet) : analyze() n'a sinon
  // aucune protection contre deux appels concurrents qui ecraseraient
  // silencieusement proposalsByProject.set(projectId, ...) l'un apres
  // l'autre (voir diagnostic Correctif 2). Ephemere comme
  // proposalsByProject, jamais persiste.
  const analysisInProgressByProject = new Set();

  // HIST-V1B2B : active la retention par bucket en continu AVANT que init()
  // ne puisse jamais s'executer (voir HIST-V1B2 FINAL DESIGN section 4) — il
  // ne doit jamais exister de TeamService construit qui pretendrait operer
  // sous schemaVersion 2 sans que la retention en continu soit deja active.
  // `classify` ferme sur la variable `state` du closure, jamais une copie
  // figee au moment de cet appel : init() la REASSIGNE plus tard (state =
  // loaded), et chaque appel ulterieur de classify lit `state.runs` A JOUR —
  // exactement le meme principe que le classify de migrateToV2 ci-dessous.
  // Memes plafonds AUTORITAIRES que migrateToV2 (HIST_V1B2_PER_PROJECT_CAP/
  // HIST_V1B2_SYSTEM_CAP, voir plus haut) : une seule paire de constantes,
  // jamais deux valeurs qui pourraient un jour diverger entre migration et
  // fonctionnement courant.
  const retentionConfigured = decisions.configureRetention({
    classify: (event) => eventAttribution.resolveEventProjectId(event, state.runs),
    perProjectCap: HIST_V1B2_PER_PROJECT_CAP,
    systemCap: HIST_V1B2_SYSTEM_CAP,
    systemKey: decisionsRetention.SYSTEM_BUCKET,
    // Accumule directement dans state.decisionsRetention — meme fonction de
    // pliage (applyEvictionCounts) que migrateToV2, jamais une deuxieme
    // implementation de "System vs projet" qui pourrait diverger. Le garde
    // defensif sur `state.decisionsRetention` absent ne devrait jamais se
    // declencher en pratique (persistence.defaultState()/migrateToV2 le
    // posent tous deux avant qu'aucun evenement ne puisse etre journalise),
    // mais protege quand meme contre un futur changement d'ordre dans
    // init() qui logerait un evenement avant que l'un des deux n'ait eu
    // lieu.
    onEvicted: (bucketKey, count) => {
      if (!state.decisionsRetention) state.decisionsRetention = { perProject: {}, system: { evictedCount: 0 } };
      state.decisionsRetention = decisionsRetention.applyEvictionCounts(state.decisionsRetention, bucketKey, count);
    },
  });
  if (!retentionConfigured) {
    // Un plafond de production est TOUJOURS un entier litteral connu
    // (HIST_V1B2_PER_PROJECT_CAP/HIST_V1B2_SYSTEM_CAP ci-dessus) : un rejet
    // ici ne peut venir que d'un vrai defaut de programmation, jamais d'une
    // donnee externe a tolerer. Echoue FORT et TOT, ici, avant meme que
    // init() ne puisse jamais s'executer — jamais un TeamService qui
    // limiterait silencieusement sa retention a "desactivee".
    throw new Error(
      "HIST-V1B2B : configuration de retention invalide au demarrage — refus de construire TeamService sans retention V2 active."
    );
  }

  // Point d'integration avec le verrou busy.claude/busy.codex DEJA utilise
  // par le chat et l'orchestration maitre/esclave : le dispatcher ne demarre
  // jamais un agent Equipe pour un provider que ce verrou dit occupe (voir
  // dispatcher.js). C'est le SEUL mecanisme de concurrence pour le mode
  // Equipe — aucune autre file/verrou n'est introduit ici.
  const dispatcher = createDispatcher({ isProviderBusy: (p) => !!busy[p], retryIntervalMs: deps.dispatcherRetryIntervalMs });

  function persistNow() {
    try {
      // P1.3 — decisions.js garde son propre journal en memoire (jamais la
      // meme reference que state.decisions, seulement copie une fois par
      // decisions.loadEvents() a init()) : sans cette synchronisation, TOUT
      // evenement/decision journalise depuis le demarrage etait perdu au
      // redemarrage suivant (state.decisions restait fige a son contenu
      // d'avant ce demarrage). Le plafond global MAX_EVENTS de decisions.js
      // s'applique deja en amont, inchange (voir decisions.js) — jamais
      // duplique ici.
      state.decisions = decisions.getEvents();
      persistence.saveState(state, stateFile);
    } catch (err) {
      // HIST-V1B2B-FIX1 : un TeamService PERIME (remplace par une instance
      // plus recente, voir decisionsModule.createHandle()) ne doit JAMAIS
      // persister silencieusement — ce catch existe pour absorber un vrai
      // echec d'ecriture disque (ENOSPC, permissions...), pas pour masquer
      // une violation d'ownership du journal decisions, qui doit remonter
      // fort exactement comme RetentionInvariantError ailleurs dans ce
      // fichier.
      if (err instanceof decisionsModule.StaleTeamServiceInstanceError) throw err;
      logDebug("error", `Persistance Equipe : echec d'ecriture (${err.message}).`);
    }
  }

  // HIST-V1B1 : regroupe une liste de taskId (potentiellement issues de
  // PLUSIEURS runs/projets differents, voir reconcileAfterRestart ci-dessous)
  // par leur runId reel — jamais un seul evenement generique melangeant des
  // taches de runs distincts, qui ne serait par construction jamais
  // attribuable a un projet (voir orchestrator/eventAttribution.js). Une
  // tache dont le runId ne resout pas (ne devrait jamais arriver a ce stade,
  // voir validateTaskShape) est simplement exclue du regroupement, jamais
  // placee dans un groupe devine.
  function groupTaskIdsByRunId(taskIds) {
    const byRunId = new Map();
    for (const taskId of taskIds) {
      const task = findTask(taskId);
      if (!task || typeof task.runId !== "string" || !task.runId) continue;
      if (!byRunId.has(task.runId)) byRunId.set(task.runId, []);
      byRunId.get(task.runId).push(taskId);
    }
    return byRunId;
  }

  // Appelee une fois au demarrage du serveur (voir server.js) : recharge
  // l'etat, et ne laisse JAMAIS une tache "working"/"review" fantome depuis
  // un serveur precedent (aucun processus CLI n'est plus reellement en vie).
  // P1.5D (sous-etape 3) : deferFinalization=false (defaut, TOUS les
  // appelants existants — 156 sites a l'audit, jamais touches) preserve
  // EXACTEMENT le comportement historique : load/migrate/validate puis
  // reconciliation puis finalisation (maybeFinishRun/escalateToHumanReview)
  // puis persist, tout dans cet appel synchrone unique, comme avant cette
  // sous-etape. deferFinalization=true (utilise UNIQUEMENT par
  // recoverStartupState ci-dessous) s'arrete juste apres la reconciliation
  // et renvoie l'info necessaire a l'appelant pour finaliser plus tard, une
  // fois le recovery Git reellement termine — jamais d'escalade/conclusion
  // de run avant que cette preuve ne soit disponible (voir l'audit, section
  // "ordre de startup").
  function init({ deferFinalization = false } = {}) {
    const { state: loaded, recovered, corruptPath } = persistence.loadState(stateFile);
    state = loaded;
    decisions.loadEvents(state.decisions);

    // HIST-V1B2B : migration V1->V2 — AVANT toute validation/reconciliation
    // (voir HIST-V1B2 FINAL DESIGN section 4) : classifie et evince la
    // TOTALITE de l'historique restaure exactement tel qu'il etait, avant
    // qu'un nouvel evenement de CE redemarrage (quarantaine, reconciliation)
    // ne commence a s'accumuler. La retention en continu est deja active a
    // ce stade (voir createTeamService, configuree a la CONSTRUCTION, avant
    // meme cet appel a init()) — aucune fenetre ou un evenement V2 pourrait
    // etre journalise/persiste sans retention active. no-op idempotent si
    // l'etat est deja V2 (voir migrateToV2 plus bas).
    const migration = migrateToV2();

    // SEC-P0.6A : validation STRUCTURELLE de l'etat restaure — AVANT toute
    // reconciliation de statut ou planification (voir applyStateValidation
    // plus bas). Une tache/agent/run structurellement invalide (forme, enum,
    // graphe, contexte projet) est mis en quarantaine ici, jamais laisse
    // participer normalement au reste de init() ni a scheduleReadyTasks.
    applyStateValidation(
      stateValidator.validateState(state, {
        activeRunStatuses: ACTIVE_RUN_STATUSES,
        terminalRunStatuses: TERMINAL_RUN_STATUSES,
        // HIST-V1B2B : autorite UNIQUE (voir HIST-V1B2 FINAL DESIGN section
        // 1) — jamais laisser stateValidator deriver sa propre valeur par
        // defaut pour cet appel reel, exactement comme activeRunStatuses/
        // terminalRunStatuses ci-dessus ne sont jamais laisses a leurs
        // valeurs par defaut ici.
        currentSchemaVersion: persistence.CURRENT_SCHEMA_VERSION,
      })
    );

    const reconciled = taskManager.reconcileAfterRestart(state.tasks);
    // P1.5D (sous-etape 4) : reconcileAfterRestart (pur, ne recoit jamais
    // les agents) force la TACHE en "failed" mais ne peut pas toucher
    // l'agent qui l'executait -- sans ce rattrapage, l'agent reste
    // "working" avec un currentTaskId pointant vers une tache terminale
    // (fantome). Seul l'agent qui avait REELLEMENT cette tache en cours est
    // touche (currentTaskId === taskId). "error" : meme convention que les
    // autres sites ou une tache bascule "failed" pendant l'execution.
    // Synchrone, sans dependance Git, identique quel que soit
    // deferFinalization.
    for (const taskId of reconciled) {
      const task = findTask(taskId);
      const agent = task && findAgent(task.assignedAgentId);
      if (agent && agent.currentTaskId === taskId) {
        agent.status = "error";
        agent.currentTaskId = null;
      }
    }
    // P1.5C2 — section 15 : une integration retrouvee "integrating" au
    // demarrage n'a JAMAIS son cherry-pick repris aveuglement ici (l'etat
    // reel du depot principal a l'instant du crash n'est pas verifie a CE
    // point) — seulement marquee "interrupted" ; c'est recoverStartupState
    // (P1.5D sous-etape 3, voir plus bas) qui tente ensuite une VRAIE
    // verification Git, jamais ce module pur ni cette fonction elle-meme.
    const integrationReconciled = taskManager.reconcileIntegrationAfterRestart(state.tasks);
    if (recovered) {
      decisions.logEvent(null, "state_corrupted", { corruptPath });
      logDebug("error", `Etat Equipe illisible, mis de cote (${corruptPath}) : redemarrage a vide.`);
    }

    const info = { recovered, corruptPath, reconciled, integrationReconciled, migration };
    if (!deferFinalization) finalizeStartupReconciliation(info);
    return info;
  }

  // Extrait de l'ancien corps de init() (P1.5D sous-etape 3) — SEULE
  // fonction qui conclut/escalade un run au demarrage, que ce soit appelee
  // immediatement par init() (deferFinalization=false, comportement
  // historique inchange) ou plus tard par recoverStartupState() une fois le
  // recovery Git termine. Jamais une deuxieme logique divergente.
  function finalizeStartupReconciliation({ recovered, reconciled, integrationReconciled, migration }) {
    if (reconciled.length) {
      logDebug("info", `${reconciled.length} tache(s) Equipe reconciliee(s) apres redemarrage (etaient en cours).`);

      // HIST-V1B1 : un evenement "run_interrupted" PAR run reellement
      // affecte (jamais un seul evenement generique runId=null melangeant
      // des taches de runs/projets potentiellement differents) — chaque
      // evenement porte le VRAI runId concerne, donc reste resolvable vers
      // son projectId via orchestrator/eventAttribution.js (runId ->
      // run.projectId), jamais un evenement non attribuable par construction
      // alors que l'information etait deja disponible. Meme forme de
      // payload que l'autre emetteur reel de "run_interrupted" (arret manuel
      // via stopRun, voir plus bas : { reason, tasksInterrupted }).
      const reconciledByRun = groupTaskIdsByRunId(reconciled);
      for (const [runId, taskIds] of reconciledByRun) {
        decisions.logEvent(runId, "run_interrupted", { reason: "redemarrage du serveur", tasksInterrupted: taskIds });
      }

      // Choix DELIBEREMENT conservateur (voir le plan, section 5) : on
      // CONSTATE seulement l'etat du run apres coup (le regler a un statut
      // terminal si plus rien ne peut progresser), on ne relance JAMAIS
      // automatiquement scheduleReadyTasks ici — un redemarrage ne doit
      // jamais silencieusement reprendre des appels CLI reels (donc de la
      // consommation de tokens) sans action explicite de l'utilisateur.
      for (const runId of reconciledByRun.keys()) maybeFinishRun(runId);
    }
    // P1.5D (sous-etape 3) : ne jamais escalader un run pour une tache dont
    // le recovery (s'il a eu lieu, voir recoverStartupState) a entre-temps
    // prouve l'integration reussie (integrationStatus:"integrated") — seules
    // les taches TOUJOURS "interrupted" au moment de cette finalisation
    // pesent encore sur la decision. Quand deferFinalization=false (defaut,
    // aucun recovery n'a encore pu s'executer), ceci est un no-op strict :
    // chaque tache listee ici est encore necessairement "interrupted" (rien
    // d'autre n'a pu la toucher entre reconcileIntegrationAfterRestart et
    // cet appel), donc le comportement historique est preserve a l'identique.
    const stillInterrupted = [];
    const recoveredRunIds = new Set();
    for (const taskId of integrationReconciled) {
      const task = findTask(taskId);
      if (!task) continue;
      if (task.integrationStatus === "interrupted") stillInterrupted.push(taskId);
      // Promue "integrated" par recoverStartupState entre-temps (jamais par
      // cette fonction elle-meme) : le run correspondant n'a jamais ete
      // reconsidere par maybeFinishRun depuis (ce chemin n'appelait
      // jusqu'ici QUE escalateToHumanReview, voir plus bas) -- sans ce
      // rattrapage, un run entierement recupere resterait "executing" pour
      // toujours, meme si plus rien ne progresse reellement. Idempotent et
      // sans effet si le run attend encore autre chose (voir maybeFinishRun).
      else if (task.integrationStatus === "integrated") recoveredRunIds.add(task.runId);
    }
    for (const runId of recoveredRunIds) maybeFinishRun(runId);
    if (stillInterrupted.length) {
      logDebug(
        "error",
        `${stillInterrupted.length} integration(s) Equipe interrompue(s) par un redemarrage (etat "integrating") : revue humaine requise.`
      );
      // HIST-V1B1 : plus d'evenement generique "integration_human_review"
      // (runId=null, jamais attribuable) ici — escalateToHumanReview(...)
      // ci-dessous journalise DEJA, PAR RUN, un "run_needs_human_review"
      // correctement rattache (voir sa propre implementation), ce qui rendait
      // l'evenement generique a la fois non attribuable ET redondant.
      // L'information reellement supplementaire qu'il portait (quelles
      // taches precises, pour CE run) est desormais incluse dans la raison
      // transmise a escalateToHumanReview, jamais perdue.
      //
      // Meme choix conservateur que ci-dessus : jamais de nouvelle tentative
      // de cherry-pick automatique au redemarrage — juste escalader le(s)
      // run(s) concerne(s), toujours encore actifs a ce stade puisque
      // maybeFinishRun n'aurait jamais pu conclure un run avec une tache
      // "integrating" en cours (voir maybeFinishRun, UNFINISHED_TASK_STATUSES
      // ne couvre pas ce champ — c'est integrationStatus qui bloquait deja
      // implicitement via la tache dependante encore "blocked"/"pending").
      const integrationReconciledByRun = groupTaskIdsByRunId(stillInterrupted);
      for (const [runId, taskIds] of integrationReconciledByRun) {
        const run = findRun(runId);
        if (run) {
          escalateToHumanReview(
            run,
            `Integration interrompue par un redemarrage du serveur (tache(s) ${taskIds.join(", ")}) : verification manuelle requise avant toute reprise.`
          );
        }
      }
    }
    // HIST-V1B2B : migration.applied ajoute a la condition — un redemarrage
    // qui n'a RIEN d'autre a reconcilier doit quand meme persister si la
    // migration a reellement eu lieu (jamais laisser un schemaVersion=2 et
    // des compteurs deja calcules en memoire sans jamais les ecrire, voir
    // HIST-V1B2 FINAL DESIGN section 4 : une seule ecriture atomique en fin
    // d'init() couvre migration + validation + reconciliation ensemble,
    // jamais une persistance separee au milieu de la migration). P1.5D
    // sous-etape 3 : integrationReconciled.length (pas stillInterrupted.length)
    // reste dans cette condition -- une tache promue "integrated" par le
    // recovery a, elle aussi, reellement mute l'etat depuis le dernier
    // persist, et doit donc etre ecrite, meme si elle ne pese plus sur
    // l'escalade ci-dessus.
    if (recovered || reconciled.length || integrationReconciled.length || migration.applied) persistNow();
  }

  // P1.5D (sous-etape 3) : point d'entree UNIQUE pour un recovery intelligent
  // au demarrage — appelle init() en mode deferre (la partie load/migrate/
  // validate/reconciliation reste IDENTIQUE et s'execute de facon
  // SYNCHRONE, au moment ou cette fonction est appelee, avant le premier
  // await ci-dessous — voir l'audit, "architecture minimale"), tente une
  // VRAIE verification Git pour chaque tache retrouvee "integrating" au
  // demarrage, puis SEULEMENT APRES finalise (escalade/conclusion de run) —
  // jamais l'inverse. Jamais appelee par les 156 appelants historiques de
  // init() : ceux-ci continuent a l'appeler sans argument, comportement
  // inchange. Seul le bootstrap de production (server.js) et les tests
  // dedies au recovery P1.5D appellent cette fonction, toujours awaitee.
  async function recoverStartupState() {
    const info = init({ deferFinalization: true });
    for (const taskId of info.integrationReconciled) {
      const task = findTask(taskId);
      if (!task) continue;
      const run = findRun(task.runId);
      if (!run) continue;
      // Meme verrou que toute mutation/lecture d'integration pour ce
      // projet (voir attemptIntegrations) — defense en profondeur : rien ne
      // peut normalement etre concurrent a ce stade du demarrage (aucun
      // agent n'est encore reparti, voir l'audit), mais ce recovery lit
      // reellement le depot principal et ne doit jamais diverger du seul
      // mecanisme de serialisation par projet deja etabli.
      await withIntegrationLock(run.projectId, () => attemptTaskIntegrationRecovery(run, task));
    }
    finalizeStartupReconciliation(info);
  }

  // P1.5D (sous-etape 3) : tentative de reconnaissance, avec PREUVE Git
  // deterministe, qu'une tache "interrupted" a en realite ete integree avec
  // succes avant le crash qui a interrompu le serveur. Ne mute JAMAIS
  // task.status, ne lance JAMAIS cherryPickIntoMain/commitWorktreeChanges —
  // lecture seule cote Git (voir worktreeService.inspectIntegrationRecovery),
  // seule la MUTATION DE VERDICT (integrationStatus/integratedCommit/
  // integratedAt/integrationError) est faite ici, en memoire — la
  // persistance reste la responsabilite de finalizeStartupReconciliation,
  // appelee une seule fois par recoverStartupState apres TOUTES les taches.
  async function attemptTaskIntegrationRecovery(run, task) {
    if (!task.expectedBranch || !task.integrationSourceCommit || !task.integrationPreHead) {
      // Cas legacy (P1.5D, section 6) : etat persiste AVANT l'introduction
      // de ces champs, ou crash survenu avant leur propre ecriture durable
      // (voir integrateOneTask) — aucune deduction, jamais une supposition :
      // reste "interrupted", diagnostic clair, revue humaine requise.
      task.integrationError = {
        code: "RECOVERY_METADATA_MISSING",
        message: "Metadonnees de reprise absentes (etat persiste avant leur introduction, ou crash avant leur ecriture durable) : aucune deduction automatique, revue manuelle requise.",
      };
      return;
    }
    const resolved = projectContext.resolveRunProjectContext(run);
    if (!resolved.ok) {
      task.integrationError = { code: "RECOVERY_PROJECT_CONTEXT_UNAVAILABLE", message: null };
      return;
    }
    const recovery = await worktreeService.inspectIntegrationRecovery({
      projectDir: resolved.context.root,
      expectedBranch: task.expectedBranch,
      integrationSourceCommit: task.integrationSourceCommit,
      integrationPreHead: task.integrationPreHead,
    });
    if (recovery.ok && recovery.found) {
      // Preuve certaine (voir worktreeService.inspectIntegrationRecovery) :
      // le cherry-pick a REELLEMENT abouti avant le crash. Restaure l'etat
      // final EXACTEMENT comme l'aurait fait integrateOneTask lui-meme a
      // l'epoque — jamais un second cherry-pick, jamais un second commit.
      task.integrationStatus = "integrated";
      task.integratedCommit = recovery.commitSha;
      task.integratedAt = new Date().toISOString();
      task.integrationError = null;
      decisions.logEvent(run.id, "integration_recovered", { taskId: task.id, integratedCommit: recovery.commitSha });
      unblockIntegrationDependents(run);
      return;
    }
    // Zero preuve exploitable (RECOVERY_NOT_PRESENT) ou ambiguite
    // structurelle (branche/operation en cours/historique reecrit/
    // candidates multiples) : reste "interrupted", jamais de retry
    // automatique, diagnostic precis plutot qu'une affirmation causale non
    // prouvee (voir l'audit, correction du Cas A).
    task.integrationError = { code: recovery.code || "RECOVERY_AMBIGUOUS_HISTORY", message: recovery.message || null };
  }

  // SEC-P0.6A : applique les consequences d'un verdict de
  // orchestrator/stateValidator.js (jamais reimplemente ici) — seule
  // fonction du fichier a MUTER l'etat sur la base de ce verdict. Reutilise
  // EXCLUSIVEMENT des mecanismes deja existants : taskManager.forceFail
  // (meme echappatoire que reconcileAfterRestart ci-dessus), agentModel.
  // disableAgent, escalateToHumanReview (avec { force: true } pour un run
  // dont le champ status lui-meme etait invalide/inconnu, donc absent par
  // construction de ACTIVE_RUN_STATUSES — voir sa definition plus haut). Ne
  // supprime JAMAIS un enregistrement du tableau persiste : quarantaine ==
  // etat terminal explicite + evenement journalise, jamais une disparition
  // silencieuse ni une valeur devinee a sa place.
  function applyStateValidation(validation) {
    if (validation.legacy) {
      decisions.logEvent(null, "state_legacy_schema", { schemaVersion: validation.schemaVersion });
    }
    for (const { task, code, reason } of validation.invalidTasks) {
      const applied = taskManager.forceFail(task, {
        interrupted: true,
        recoveryRequired: true,
        agentNotes: `Etat restaure invalide (${code}:${reason}) : tache mise en quarantaine avant toute planification.`,
      });
      decisions.logEvent(typeof task?.runId === "string" ? task.runId : null, "state_task_quarantined", {
        taskId: typeof task?.id === "string" ? task.id : null,
        code,
        reason,
        applied,
      });
    }
    for (const { agent, code, reason } of validation.invalidAgents) {
      if (agent && typeof agent === "object" && agent.status !== "stopped" && agent.status !== "error") {
        agentModel.disableAgent(agent);
      }
      decisions.logEvent(typeof agent?.runId === "string" ? agent.runId : null, "state_agent_quarantined", {
        agentId: typeof agent?.id === "string" ? agent.id : null,
        code,
        reason,
      });
    }
    for (const { run, code, reason } of validation.invalidRuns) {
      escalateToHumanReview(run, `Etat restaure invalide (${code}:${reason}) : revue humaine requise avant toute reprise.`, { force: true });
      decisions.logEvent(typeof run?.id === "string" ? run.id : null, "state_run_quarantined", { code, reason });
    }
    // HIST-V1A : un enregistrement projects[] invalide n'a pas d'equivalent
    // forceFail/disableAgent/escalateToHumanReview (un projet ne participe
    // jamais a une planification/execution) — la SEULE consequence sure est
    // de ne jamais l'exposer via le registre : retire de state.projects,
    // jamais reecrit/reendevine (voir stateValidator.validateProjectShape,
    // "jamais recalcule/corrige ici"). Le champ malforme original reste
    // journalise (code/reason) pour diagnostic, jamais silencieusement perdu.
    if (validation.invalidProjects && validation.invalidProjects.length) {
      const invalidSet = new Set(validation.invalidProjects.map(({ project }) => project));
      state.projects = state.projects.filter((p) => !invalidSet.has(p));
      for (const { project, code, reason } of validation.invalidProjects) {
        decisions.logEvent(null, "state_project_quarantined", {
          projectId: typeof project?.projectId === "string" ? project.projectId : null,
          code,
          reason,
        });
      }
    }
    if (
      validation.invalidTasks.length ||
      validation.invalidAgents.length ||
      validation.invalidRuns.length ||
      (validation.invalidProjects && validation.invalidProjects.length) ||
      validation.legacy
    ) {
      persistNow();
    }
  }

  // HIST-V1B2B : migration V1 -> V2 (classification historique des
  // decisions[] existantes + application immediate de la retention par
  // bucket, voir HIST-V1B2 FINAL DESIGN section 4, Option A). Desormais
  // reellement appelee depuis init() ci-dessus, dans le meme commit qui
  // active decisions.configureRetention en production (voir
  // createTeamService plus bas) — exactement l'atterrissage ENSEMBLE exige
  // par HIST-V1B2 FINAL DESIGN FIX1 section 1, jamais l'un sans l'autre.
  //
  // Mute `state` EN PLACE (memes garanties que le reste de ce fichier) et
  // renvoie un resume ; n'appelle JAMAIS persistNow() elle-meme (decider
  // QUAND persister reste a l'appelant — init(), une seule fois a la fin,
  // voir HIST-V1B2 FINAL DESIGN section 4 : jamais de persistance separee au
  // milieu de la migration).
  //
  // Idempotente sous sa propre garde de schemaVersion : un second appel une
  // fois state.schemaVersion >= persistence.CURRENT_SCHEMA_VERSION est un
  // no-op immediat, jamais une double eviction/double comptage — verifie
  // AVANT tout calcul (computeEviction n'est meme pas appelee), donc AUCUNE
  // mutation partielle possible meme si computeEviction levait
  // InvalidRetentionCapError (ne devrait jamais arriver ici : les plafonds
  // sont des litteraux connus, voir HIST_V1B2_PER_PROJECT_CAP/
  // HIST_V1B2_SYSTEM_CAP plus haut, jamais mal formes) — calcul-d'abord/
  // application-ensuite : rien n'est mute avant que computeEviction ait deja
  // reussi.
  function migrateToV2() {
    if (Number.isInteger(state.schemaVersion) && state.schemaVersion >= persistence.CURRENT_SCHEMA_VERSION) {
      return { applied: false };
    }

    // Classification EXCLUSIVEMENT via le resolveur B1, seule autorite
    // (voir orchestrator/eventAttribution.js) — jamais une deuxieme facon de
    // deviner un projectId, jamais de reference a state.projects (aucune
    // exigence d'appartenance ni de joignabilite du dossier projet pour
    // attribuer un evenement historique, voir HIST-V1B2 FINAL DESIGN section
    // 5). Un evenement pre-B1 sans attribution recuperable retombe sur
    // System, jamais devine (DEFER BACKFILL, voir section 6) — accepte comme
    // perte d'information permanente.
    const classify = (event) => eventAttribution.resolveEventProjectId(event, state.runs);
    // COMPUTE (pure, aucune mutation) — si ceci leve (plafond mal forme),
    // rien n'a encore ete touche ni dans decisions.js ni dans state.
    const { evictedIds, evictedByBucket } = decisionsRetention.computeEviction(decisions.getEvents(), classify, {
      perProjectCap: HIST_V1B2_PER_PROJECT_CAP,
      systemCap: HIST_V1B2_SYSTEM_CAP,
      systemKey: decisionsRetention.SYSTEM_BUCKET,
    });

    // APPLY — a partir d'ici, computeEviction a deja reussi ; tout ce qui
    // suit est une simple ecriture de donnees deja validees, sans nouveau
    // point de defaillance realiste.
    if (evictedIds.length) decisions.removeEvents(evictedIds);

    // Compteurs EXACTS (jamais re-derivables depuis decisions[] une fois
    // l'eviction faite, voir HIST-V1B2 FINAL DESIGN section 4) — repart
    // toujours d'un etat vierge : un fichier V1 n'a jamais porte
    // decisionsRetention avant cette migration (persistence.sanitizeState ne
    // le synthetise jamais pour un fichier qui ne l'a pas). Meme fonction de
    // pliage (applyEvictionCounts) que le callback onEvicted de la retention
    // en continu (voir createTeamService) — une seule implementation de
    // "System vs projet", jamais deux qui pourraient diverger.
    let retention = { perProject: {}, system: { evictedCount: 0 } };
    for (const [bucketKey, count] of evictedByBucket) {
      retention = decisionsRetention.applyEvictionCounts(retention, bucketKey, count);
    }
    state.decisionsRetention = retention;
    state.schemaVersion = persistence.CURRENT_SCHEMA_VERSION;

    return { applied: true, evictedIds: evictedIds.slice(), evictedByBucket: new Map(evictedByBucket) };
  }

  // HIST-V1A : POINT D'ENTREE UNIQUE pour enregistrer l'ouverture reelle d'un
  // projet dans le registre persiste (state.projects) — jamais une deuxieme
  // facon d'ecrire dans cette collection. Toute la decision (nouveau vs
  // reouverture, calcul du projectId canonique) vit dans
  // orchestrator/projectRegistry.js (module pur, teste isolement) ; cette
  // fonction ne fait qu'appliquer le resultat a state et persister, exactement
  // comme pour toute autre mutation de ce fichier. Appelee par server.js aux
  // DEUX points ou projectDir change reellement pour de bon (switch explicite
  // /api/config, restauration au demarrage APRES teamService.init()) — jamais
  // pour le repli process.cwd() quand aucun projet n'a jamais ete choisi ou
  // que le dernier projet actif est introuvable (voir server.js).
  //
  // Echoue silencieusement (jamais une exception qui romprait le flux
  // appelant, dont la responsabilite reelle — changer/restaurer projectDir —
  // est deja accomplie avant cet appel) : meme principe de robustesse que
  // persistNow() plus haut. `dir` invalide/introuvable => rien n'est
  // enregistre, jamais un projet devine pour un chemin qu'on ne peut pas
  // resoudre reellement.
  function registerProjectOpen(dir, now = Date.now()) {
    const result = projectRegistry.registerProjectOpen(state.projects, dir, now);
    if (!result.ok) {
      logDebug("error", `Registre de projets : ouverture non enregistree (${result.code}).`);
      return null;
    }
    state.projects = result.projects;
    persistNow();
    return result.projectId;
  }

  // Lecture seule — copie defensive (jamais la reference interne de state.projects,
  // pour qu'un appelant ne puisse jamais muter le registre en dehors de
  // registerProjectOpen).
  //
  // HIST-V1C : deux ajouts, strictement additifs, pour /api/projects —
  // aucun champ existant retire/transforme, donc aucune regression pour un
  // appelant qui n'attendait que la forme d'avant :
  //  - `reachable` (voir projectRegistry.isProjectReachable) : calcule ICI, a
  //    la LECTURE, jamais persiste (memes garanties que la fonction elle-
  //    meme : un dossier absent aujourd'hui peut redevenir accessible
  //    demain) ;
  //  - tri par `lastOpenedAt` decroissant (le plus recent d'abord), desormais
  //    garanti plutot que laisse a la charge de chaque appelant. Ceci N'EST
  //    PAS une reintroduction de `time` comme autorite de retention/
  //    attribution (voir getProjectTimeline plus haut, qui n'utilise QUE
  //    l'ordre physique du tableau pour les evenements) : state.projects est
  //    une collection totalement distincte, sans notion d'eviction/retention,
  //    ou trier par horodatage n'a jamais ete que du confort d'affichage.
  function getProjects() {
    return state.projects
      .map((p) => ({ ...p, reachable: projectRegistry.isProjectReachable(p) }))
      .sort((a, b) => (a.lastOpenedAt < b.lastOpenedAt ? 1 : a.lastOpenedAt > b.lastOpenedAt ? -1 : 0));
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

  // SEC-P1B : barriere logique d'arret PAR RUN. Posee de facon synchrone par
  // stopRun avant toute autre action, elle est consultee a chaque point ou
  // une tache de ce run pourrait encore lancer un agent (mise en file,
  // debut d'executeTask, chaque tentative juste avant runOnce) ou appliquer
  // un resultat tardif (completion, failover, retry, remediation). Un run
  // "stopped" (stopRun comme STOP ALL, via interruptRun) est toujours
  // considere arrete : cet etat n'a aucune sortie (voir retryTask/resumeRun).
  const stopRequestedRunIds = new Set();
  function isRunStopRequested(run) {
    return !!run && (stopRequestedRunIds.has(run.id) || run.status === "stopped");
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
    const captured = projectContext.captureProjectContext(dir);
    if (!captured.ok) throw apiError(captured.code, "Le contexte canonique du projet est indisponible.");

    const auth = plannerProvider === "claude" ? await checkClaudeAuth() : await checkCodexAuth();
    if (!auth.connected) {
      throw apiError("PROVIDER_UNAVAILABLE", `${plannerProvider === "claude" ? "Claude" : "Codex"} ne semble pas connecte.`);
    }

    const projectId = projectIdFor(dir);

    // Verrou autoritaire par projet (voir analysisInProgressByProject plus
    // haut) : verification puis acquisition STRICTEMENT synchrones, aucun
    // await entre les deux -- sinon deux appels concurrents pourraient
    // tous les deux lire "libre" avant que l'un des deux ne pose le
    // verrou (TOCTOU). Englobe tout le reste (dispatcher.schedule,
    // validation, stockage de la proposition, broadcast) dans un
    // try/finally : le verrou est leve dans TOUS les cas (succes,
    // INVALID_PLAN, PROVIDER_UNAVAILABLE, ANALYSIS_STOPPED, ou toute
    // exception imprevue), jamais seulement sur le chemin de succes --
    // une analyse suivante (meme projet) doit toujours pouvoir demarrer
    // immediatement apres, quelle que soit l'issue de celle-ci.
    if (analysisInProgressByProject.has(projectId)) {
      throw apiError("TEAM_ANALYSIS_IN_PROGRESS", "Une analyse est deja en cours pour ce projet.");
    }
    analysisInProgressByProject.add(projectId);
    try {
      const goalTrimmed = goal.trim();
      const prompt = buildAnalyzePrompt(goalTrimmed, maxAgents);

      const res = await dispatcher.schedule(plannerProvider, "team-planner", () => runOnce(plannerProvider, prompt, "Read", false, { cwd: captured.context.root }), {
        priority: "NORMAL",
      });

      // Un arret volontaire (Stop-All/Stop) n'est JAMAIS un plan invalide —
      // meme principe que runOrchestration() (voir server.js, correctif
      // Stop-All). Fail-closed : seul res.stoppedByUser === true (strict)
      // declenche cette branche ; absent, false ou ambigu retombe INCHANGE
      // sur la classification existante (authError puis validateTeamProposal)
      // juste en dessous. dispatcher.schedule a deja libere son slot avant de
      // resoudre cette promesse (voir pump() dans dispatcher.js) : rien a
      // nettoyer ici, exactement comme pour les autres throw de cette fonction.
      if (res.stoppedByUser === true) {
        decisions.logEvent(null, "analysis_stopped", { requestId, projectId });
        throw apiError("ANALYSIS_STOPPED", "Analyse interrompue : arret demande par l'utilisateur.");
      }

      const authError = detectAuthError(plannerProvider, providerResultText(res));
      if (authError) throw apiError("PROVIDER_UNAVAILABLE", authError);

      const validated = planValidator.validateTeamProposal(res.output, { maxAgents });
      if (!validated.ok) {
        // HIST-V1B1 : aucun run n'existe encore a ce stade (start() n'a pas
        // ete appele) — projectId est deja connu (calcule ci-dessus), donc
        // journalise explicitement dans le payload plutot que perdu (voir
        // orchestrator/eventAttribution.js, PROJECT_SCOPED_WITHOUT_RUN).
        decisions.logEvent(null, "plan_rejected", { requestId, reason: validated.error, projectId });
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

      // HIST-V1B1 : aucun run n'existe encore (analyze() ne fait que produire
      // une proposition) — projectId deja connu, transmis explicitement (voir
      // orchestrator/eventAttribution.js, PROJECT_SCOPED_WITHOUT_RUN).
      decisions.logDecision(
        null,
        `Analyse terminee : complexite=${validated.value.complexity}, ${validated.value.agents.length} agent(s) propose(s), ${validated.value.tasks.length} tache(s).`,
        "team_analysis",
        { projectId }
      );
      broadcast({ type: "team-proposal", proposalId, proposal: validated.value, requestId });

      return { proposalId, projectId, requestId, proposal: validated.value };
    } finally {
      analysisInProgressByProject.delete(projectId);
    }
  }

  // --- Edition d'une proposition avant lancement (retirer un agent, changer
  // son role/provider) : mute directement record.value, jamais persiste
  // (proposalsByProject est ephemere, comme dans analyze() ci-dessus) — le
  // seul etat qui compte reellement est ecrit au disque au moment de start().
  function editProposal({ proposalId, agentId, remove, role, provider, requestId }) {
    const dir = ensureProjectDir();
    const projectId = projectIdFor(dir);
    const record = proposalsByProject.get(projectId);
    if (!record || record.proposalId !== proposalId) {
      throw apiError(
        "PROPOSAL_NOT_FOUND",
        "Cette proposition n'existe plus ou correspond a un autre projet — relance /api/team/analyze."
      );
    }
    if (typeof agentId !== "string" || !agentId) {
      throw apiError("INVALID_AGENT_ID", "agentId est requis.");
    }
    const agents = record.value.agents;
    const agent = agents.find((a) => a.id === agentId);
    if (!agent) {
      throw apiError("AGENT_NOT_FOUND", "Cet agent ne fait plus partie de la proposition.");
    }

    if (remove) {
      if (agents.length <= 1) {
        throw apiError("LAST_AGENT", "Impossible de retirer le dernier agent de la proposition.");
      }
      const remainingTasks = record.value.tasks.filter((t) => t.assignedAgentId !== agentId);
      if (!remainingTasks.length) {
        throw apiError(
          "LAST_AGENT_TASKS",
          "Cet agent porte toutes les taches de la proposition — change plutot son role/provider au lieu de le retirer."
        );
      }
      // Les dependances vers les taches retirees sont simplement effacees
      // (jamais de suppression en cascade des taches qui en dependaient) :
      // une tache qui n'attend plus une dependance disparue devient juste
      // executable plus tot, ce qui reste plus sur qu'un plan tronque de
      // proche en proche sur decision d'une seule suppression d'agent.
      const removedTaskIds = new Set(
        record.value.tasks.filter((t) => t.assignedAgentId === agentId).map((t) => t.id)
      );
      record.value.agents = agents.filter((a) => a.id !== agentId);
      record.value.tasks = remainingTasks.map((t) => ({
        ...t,
        dependencies: t.dependencies.filter((depId) => !removedTaskIds.has(depId)),
      }));
      // HIST-V1B1 : aucun run n'existe encore ; projectId deja connu (voir
      // orchestrator/eventAttribution.js, PROJECT_SCOPED_WITHOUT_RUN).
      decisions.logDecision(
        null,
        `Proposition modifiee : agent "${agent.role}" retire (${removedTaskIds.size} tache(s) avec lui).`,
        "team_proposal_edit",
        { projectId }
      );
    } else {
      if (typeof role === "string" && role.trim()) {
        if (role.trim().length > 60) throw apiError("INVALID_ROLE", "Role trop long (60 caracteres max).");
        agent.role = role.trim();
        // Recalculees a partir du role choisi, jamais conservees telles
        // quelles depuis l'ancien role — memes garanties qu'a la creation
        // reelle de l'agent (voir agentModel.createAgent).
        agent.permissions = agentModel.permissionsForRole(agent.role);
      }
      if (typeof provider === "string") {
        if (!agentModel.isValidProvider(provider)) throw apiError("INVALID_PROVIDER", `Provider invalide: ${provider}`);
        agent.provider = provider;
      }
      // HIST-V1B1 : idem, projectId deja connu.
      decisions.logDecision(
        null,
        `Proposition modifiee : agent mis a jour (${agent.role}, ${agent.provider}).`,
        "team_proposal_edit",
        { projectId }
      );
    }

    broadcast({ type: "team-proposal", proposalId, proposal: record.value, requestId });
    return { proposalId, requestId, proposal: record.value };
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
      // P1.1 : nombre de cycles correction+re-verification QA deja tentes
      // pour ce run — voir attemptRemediation/escalateToHumanReview.
      // Persiste comme le reste de "run" (persistNow serialise tout
      // state.runs), donc restaure tel quel apres un redemarrage.
      remediationCycles: 0,
      projectContext: (() => {
        const captured = projectContext.captureProjectContext(dir);
        if (!captured.ok) throw apiError(captured.code, "Le contexte canonique du projet est indisponible.");
        return captured.context;
      })(),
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
        taskType: proposed.taskType, // null (plan sans type) -> repli deterministe applique par createTask
        files: proposed.files,
        acceptanceCriteria: proposed.acceptanceCriteria, // QA Guard 2 : [] si absent du plan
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

      // P1.5B : preparation (worktree ou emprunt QA, voir prepareAndDispatchTask
      // ci-dessous) AVANT tout dispatch provider — jamais d'agent lance tant
      // que cette preparation n'a pas explicitement reussi.
      //
      // SEC-P0.7 Blocker #4 : une rejection ici peut venir d'un stop-all/
      // clearQueue (voir dispatcher.js — la tache a alors DEJA ete forcee en
      // "failed" par interruptRun() avant meme ce rejet, voir
      // recoverFromUnexpectedTaskException ci-dessus pour l'idempotence) OU
      // d'une exception REELLEMENT inattendue echappee de la preparation
      // elle-meme (ex. worktreeService.createWorktree — voir l'audit, un
      // fs.mkdirSync non protege). Les DEUX cas convergent desormais vers la
      // MEME sequence que executeTask (voir plus bas) au lieu d'un simple
      // logDebug qui laissait la tache "ready"/le run "executing" pour
      // toujours en cas d'exception reelle. (prepareAndDispatchTask est une
      // `async function` : un throw synchrone en son sein devient deja une
      // rejection de la promesse ci-dessous, jamais un throw qui s'echapperait
      // directement de cette boucle — un seul point de recuperation suffit.)
      prepareAndDispatchTask(run, task, agent).catch((err) => {
        recoverFromUnexpectedTaskException(run, task, agent, err, "la preparation");
      });
    }
    persistNow();
  }

  // --- P1.5B : isolation Git par worktree (voir orchestrator/worktreeService.js) --
  // 1 tache mutative = 1 branche = 1 worktree — EXACTEMENT la distinction
  // deja existante dans taskManager (create/modify vs verify/command),
  // jamais une nouvelle heuristique sur le texte du prompt/goal.

  function taskNeedsWorktree(task) {
    return taskManager.requiresFileVerification(task.taskType);
  }

  // Refus explicite, jamais un fallback silencieux vers projectDir : meme
  // forme qu'un refus "permissions insuffisantes" existant (task_blocked +
  // "blocked", voir executeTask) — reutilise le meme vocabulaire d'evenement
  // plutot que d'en inventer un second qui pourrait diverger.
  // SEC-P1E : resume STRUCTURE (jamais de texte du modele) conserve dans le
  // resultat de la tache et l'historique pour le diagnostic.
  function summarizeCodexSandbox(sandbox) {
    return {
      code: sandbox.code,
      requestedMode: sandbox.requestedMode || null,
      appliedMode: sandbox.appliedMode || null,
      codexVersion: sandbox.codexVersion || null,
      sessionCheck: sandbox.sessionCheck || null,
      reasons: Array.isArray(sandbox.reasons) ? sandbox.reasons.slice(0, 10) : [],
      rejectionCount: Array.isArray(sandbox.rejections) ? sandbox.rejections.length : 0,
    };
  }

  function codexSandboxBlockNotes(sandbox) {
    const { CODES } = codexSandboxAudit;
    if (sandbox.code === CODES.DOWNGRADED) {
      return `Sandbox Codex restreint : ${sandbox.appliedMode} applique au lieu de ${sandbox.requestedMode}. Aucune ecriture ni commande n'est garantie ; verifier la configuration du sandbox Windows de Codex et la confiance du projet.`;
    }
    if (sandbox.code === CODES.SETUP_FAILED) {
      return "Le sandbox Windows de Codex n'a pas pu etre initialise (setup refresh) : aucune ecriture n'est garantie.";
    }
    return "Sandbox Codex non verifie et commandes refusees par la politique : le verdict de verification n'est pas confirme.";
  }

  function blockTaskForReason(run, task, agent, agentNotes, eventReason, extraResult = null) {
    taskManager.transition(task, "blocked", {
      // P1.5C2 : "blockedReason" est TOUJOURS ce meme code deterministe deja
      // journalise (jamais du texte LLM) — sert de marqueur STRUCTURE a
      // attemptIntegrations/unblockIntegrationDependents pour ne redonner
      // sa chance QU'AUX taches bloquees precisement pour
      // "dependency_awaiting_integration", jamais aux autres raisons de
      // blocage (permissions, worktree invalide...), qui restent des
      // arrets exigeant une action humaine explicite (resumeRun/retryTask).
      result: { exitCode: null, checks: [], agentNotes, passed: false, interrupted: false, blockedReason: eventReason, ...(extraResult || {}) },
    });
    agent.status = "error";
    decisions.logEvent(run.id, "task_blocked", { taskId: task.id, reason: eventReason });
    broadcast({ type: "task-update", runId: run.id, task });
    broadcast({ type: "agent-update", runId: run.id, agent });
    persistNow();
    scheduleReadyTasks(run.id);
    maybeFinishRun(run.id);
  }

  // SEC-P0.7 Blocker #4 : convergence PARTAGEE pour toute exception BRUTE
  // (jamais structuree en {ok:false}/blockTaskForReason) qui echappe a une
  // tache Equipe active — que ce soit AVANT tout dispatch (preparation :
  // contexte projet, worktree, voir prepareAndDispatchTask) ou PENDANT
  // executeTask lui-meme (voir le point d'appel dans prepareAndDispatchTask,
  // apres dispatcher.schedule). Une seule implementation, jamais deux
  // modeles de recuperation qui pourraient diverger : SEC-P0.7C avait deja
  // etabli ce contrat pour executeTask ; Blocker #4 l'etend au chemin de
  // preparation, qui n'avait jusque-la qu'un simple logDebug (voir l'audit
  // SEC-P0.7, "un run reste executing indefiniment si la preparation leve").
  //
  // Idempotent PAR CONSTRUCTION via taskManager.forceFail : si la tache est
  // deja terminale (typiquement parce qu'un clearQueue/Stop All/
  // interruptRun CONCURRENT l'a deja forcee en echec, avec SA PROPRE raison
  // "interrupted:true") avant meme que cette exception ne soit traitee ici,
  // forceFail renvoie `false` et cette fonction ne touche RIEN de plus —
  // jamais un ecrasement de la raison d'ANNULATION intentionnelle par une
  // fausse "erreur de preparation/execution", jamais une seconde sequence
  // de convergence en plus de celle deja declenchee par l'autre voie.
  function recoverFromUnexpectedTaskException(run, task, agent, err, stage) {
    // Protege le protege : une erreur PENDANT cette recuperation elle-meme
    // (ex. broadcast qui leve) ne doit jamais redevenir un nouvel avalage
    // silencieux ni une rejection non geree — meme garde-fou qu'avant
    // Blocker #4 pour le chemin executeTask (SEC-P0.7C).
    try {
      logDebug("error", `Tache Equipe ${task.id} : exception inattendue echappee de ${stage} (${err && err.message}).`);
      const applied = taskManager.forceFail(task, {
        interrupted: false,
        agentNotes: `Exception inattendue pendant ${stage} : ${err && err.message}`,
      });
      if (!applied) return; // deja terminale par une autre voie (cancellation/recovery concurrente) : rien de plus a faire.

      agent.currentTaskId = null;
      agent.status = "error";
      // La tache n'est jamais restee assignee a un agent qui semblerait a tort
      // encore occupe/associe : jamais de fuite d'etat agent au-dela de cette
      // tache desormais terminale (voir l'audit Blocker #4, section 4).
      if (task.worktreeStatus === "creating") {
        // Preparation de worktree interrompue en plein vol par l'exception
        // elle-meme (jamais par cette fonction de recuperation) : seule la
        // METADONNEE est corrigee ("creating" ne doit jamais survivre
        // indefiniment comme si une reprise pouvait la trouver "en cours") —
        // aucune suppression de repertoire, aucun appel Git, jamais un worktree
        // DEJA cree avec succes ("ready") touche ici (voir l'audit, section 5).
        task.worktreeStatus = "error";
      }

      decisions.logEvent(run.id, "task_failed", { taskId: task.id, reason: `exception inattendue (${stage})` });
      broadcast({ type: "task-update", runId: run.id, task });
      broadcast({ type: "agent-update", runId: run.id, agent });
      persistNow();
      scheduleReadyTasks(run.id);
      maybeFinishRun(run.id);
      attemptIntegrations(run.id).catch((integrationErr) => {
        logDebug("error", `[Equipe] Integration automatique (run ${run.id}) : erreur inattendue (${integrationErr.message}).`);
      });
    } catch (recoveryErr) {
      logDebug("error", `Tache Equipe ${task.id} : echec du recovery apres exception inattendue (${recoveryErr && recoveryErr.message}).`);
    }
  }

  // SEC-P0.6B — point d'entree UNIQUE de la question "ce worktree persiste
  // est-il ENCORE digne de confiance MAINTENANT" : jamais dispersee dans
  // plusieurs fonctions (voir l'audit SEC-P0.6, section 7.1 — le defaut
  // corrige ici). Une valeur persistee comme task.worktreePath est une
  // CLAIM, jamais une preuve ; le filesystem/Git font seuls autorite au
  // moment de l'utiliser comme cwd. Reutilise EXCLUSIVEMENT :
  //   - projectContext.resolveTaskProjectContext (SEC-P0.3, jamais une
  //     deuxieme resolution du project root) ;
  //   - worktreeService.validateWorktreeTrust (jamais une deuxieme
  //     implementation des primitives Git — containment, registration,
  //     branche, distinction avec le project root).
  // N'a AUCUN effet de bord : ne mute rien, ne decide jamais seule de la
  // consequence (blockTaskForReason/forceFail/escalateToHumanReview) —
  // c'est TOUJOURS l'appelant qui applique le fail-closed. Appelee a CHAQUE
  // point ou task.worktreePath pourrait devenir un cwd d'execution :
  // prepareAndDispatchTask (avant dispatch) ET executeTask (immediatement
  // avant runOnce, pour fermer la fenetre TOCTOU entre les deux — le
  // filesystem/Git peuvent changer entre-temps, voir l'audit section 8).
  //
  // task.worktreePath absent (aucune claim de worktree) : {ok:true} trivial,
  // rien a valider — comportement "pas de worktree, retombe sur projectDir"
  // totalement inchange.
  async function validateTaskWorktreeTrust(run, task) {
    if (!task.worktreePath) return { ok: true, applicable: false };
    const resolved = projectContext.resolveTaskProjectContext(task, run);
    if (!resolved.ok) {
      return { ok: false, code: stateValidator.REASON_CODES.WORKTREE_UNTRUSTED, detail: resolved.code };
    }
    const trust = await worktreeService.validateWorktreeTrust({
      projectDir: resolved.context.root,
      worktreePath: task.worktreePath,
      branchName: task.branchName,
      worktreesRoot,
    });
    if (!trust.ok) {
      return { ok: false, code: stateValidator.REASON_CODES.WORKTREE_UNTRUSTED, detail: trust.code };
    }
    return { ok: true, applicable: true };
  }

  // Cree REELLEMENT le worktree (jamais appelee si task.worktreePath est deja
  // pose — voir prepareAndDispatchTask, qui revalide au lieu de recreer).
  async function prepareTaskWorktree(run, task) {
    const resolved = projectContext.resolveTaskProjectContext(task, run);
    if (!resolved.ok) return { ok: false, code: resolved.code };
    const projectDir = resolved.context.root;
    task.worktreeStatus = "creating";
    persistNow();

    const support = await worktreeService.checkSupport(projectDir);
    if (!support.supported) {
      task.worktreeStatus = "error";
      return { ok: false, code: support.reason };
    }

    const created = await worktreeService.createWorktree({
      projectDir,
      projectId: resolved.context.projectId,
      runId: run.id,
      taskId: task.id,
      worktreesRoot,
    });
    if (!created.ok) {
      task.worktreeStatus = "error";
      return { ok: false, code: created.code };
    }

    task.worktreePath = created.worktreePath;
    task.branchName = created.branchName;
    task.baseCommit = created.baseCommit;
    // P1.5D (sous-etape 2) : capturee UNE SEULE FOIS, ici, au moment reel de
    // la creation -- jamais rededuite plus tard depuis l'etat courant du
    // depot principal (voir integrateOneTask, seul consommateur).
    task.expectedBranch = created.expectedBranch;
    task.worktreeStatus = "ready";
    decisions.logEvent(run.id, "worktree_created", {
      taskId: task.id,
      worktreePath: created.worktreePath,
      branchName: created.branchName,
      baseCommit: created.baseCommit,
      expectedBranch: created.expectedBranch,
    });
    persistNow();
    return { ok: true };
  }

  // QA/verify : une verification locale a un seul worktree emprunte ce
  // worktree. Une verification globale couvrant plusieurs worktrees
  // distincts attend leur integration commune puis s'execute sur le depot
  // principal. Zero dependance mutative conserve le comportement legacy
  // (projectDir). Aucun worktree n'est choisi arbitrairement.
  function resolveVerificationWorktreeSource(task) {
    const mutativeDeps = task.dependencies
      .map(findTask)
      .filter(Boolean)
      .filter((dep) => taskNeedsWorktree(dep));
    const unintegratedDeps = mutativeDeps.filter((dep) => dep.integrationStatus !== "integrated");
    if (unintegratedDeps.length === 0) return { ok: true, source: null };

    // Une verification qui couvre plusieurs worktrees distincts ne peut
    // produire un verdict fiable avant leur integration commune. Elle
    // attend donc le depot principal au lieu de choisir arbitrairement le
    // dernier worktree encore isole (qui peut avoir ete cree avant les
    // autres integrations et ne pas les contenir).
    if (mutativeDeps.length > 1 && mutativeDeps.some((dep) => !dep.worktreePath)) {
      return { ok: false, waitingForIntegration: true };
    }
    const distinctPaths = new Set(mutativeDeps.filter((dep) => dep.worktreePath).map((dep) => path.resolve(dep.worktreePath)));
    if (distinctPaths.size > 1) return { ok: false, waitingForIntegration: true };

    const source = unintegratedDeps.find((dep) => dep.worktreePath);
    if (!source) return { ok: true, source: null };
    // Plusieurs taches de correction qui partagent le MEME worktree (ex:
    // une remediation) representent un seul etat verifiable et peuvent
    // conserver la garde QA locale avant integration.
    return { ok: true, source };
  }

  // Point d'entree unique avant tout dispatch provider. Garantit : jamais un
  // agent lance sans preparation reussie ; jamais un second worktree pour la
  // MEME tache (task.worktreePath deja pose -> revalidation, jamais
  // recreation — sert aussi bien la reprise apres failover P1.4 que le retry
  // manuel) ; jamais une tache QA executee silencieusement sur le mauvais
  // arbre.
  async function prepareAndDispatchTask(run, task, agent) {
    const resolvedContext = projectContext.resolveTaskProjectContext(task, run);
    if (!resolvedContext.ok) {
      blockTaskForReason(run, task, agent, "Contexte projet indisponible ou incoherent : dispatch refuse.", resolvedContext.code);
      return;
    }
    const projectDir = resolvedContext.context.root;

    if (taskNeedsWorktree(task)) {
      // P1.5C2 : si une dependance DIRECTE est elle-meme mutative, que son
      // resultat vit REELLEMENT ailleurs (worktree resolu different du
      // dossier principal — jamais une supposition basee sur le seul
      // taskType) ET qu'elle n'est PAS ENCORE integree (voir
      // attemptIntegrations/canIntegrateTask), lancer cette tache
      // maintenant la ferait partir d'un HEAD qui ne contient pas ce
      // resultat — reste bloquee, raison explicite, jusqu'a ce que
      // l'integration progresse reellement (voir
      // unblockIntegrationDependents, appelee par attemptIntegrations —
      // jamais une reprise manuelle requise pour ce cas precis). La
      // comparaison de chemins REELS (pas juste taskType) est deliberee : un
      // worktreeService qui ne cree pas reellement d'environnement isole
      // (voir test/teamService.test.js:makeFakeWorktreeService, ou tout
      // futur cas ou dep.worktreePath === projectDir) ne doit jamais
      // declencher ce blocage — le resultat est deja visible, aucune notion
      // d'integration ne s'applique.
      const dependsOnUnintegratedMutation = task.dependencies
        .map(findTask)
        .filter(Boolean)
        .some(
          (dep) =>
            taskNeedsWorktree(dep) &&
            dep.worktreePath &&
            path.resolve(dep.worktreePath) !== path.resolve(projectDir) &&
            dep.integrationStatus !== "integrated"
        );
      if (dependsOnUnintegratedMutation) {
        blockTaskForReason(
          run,
          task,
          agent,
          "En attente d'integration d'une dependance (dependency awaiting integration) : cette tache ne peut pas encore demarrer sans le resultat d'une tache mutative isolee non integree.",
          "dependency_awaiting_integration"
        );
        return;
      }

      if (task.worktreePath) {
        // Deja tente au moins une fois (reprise apres failover P1.4, retry
        // manuel, ou reprise apres redemarrage) : ne JAMAIS recreer — voir
        // le principe "ne fais pas confiance au chemin persiste" (audit
        // P1.5, section 7/8 ; SEC-P0.6B : ce n'est plus une simple
        // verification "Git le reconnait" mais l'AUTORITE complete —
        // confinement, branche attendue, distinction avec le project root).
        const trust = await validateTaskWorktreeTrust(run, task);
        if (!trust.ok) {
          task.worktreeStatus = "error";
          blockTaskForReason(
            run,
            task,
            agent,
            `Le worktree de cette tache n'est plus digne de confiance (verifie a la reprise, ${trust.detail}) : aucune re-creation/reprise automatique.`,
            `state_worktree_untrusted:${trust.detail}`
          );
          return;
        }
        task.worktreeStatus = "ready";
        persistNow();
      } else {
        const prepared = await prepareTaskWorktree(run, task);
        if (!prepared.ok) {
          blockTaskForReason(run, task, agent, `Isolation Git impossible pour cette tache : ${prepared.code}.`, `worktree_unsupported:${prepared.code}`);
          return;
        }
      }
    } else {
      const resolved = resolveVerificationWorktreeSource(task);
      if (!resolved.ok) {
        if (resolved.waitingForIntegration) {
          blockTaskForReason(
            run,
            task,
            agent,
            "En attente de l'integration commune des dependances mutatives avant la verification globale.",
            "dependency_awaiting_integration"
          );
          return;
        }
        blockTaskForReason(
          run,
          task,
          agent,
          "Plusieurs taches mutatives isolees distinctes dependent de cette verification : impossible de determiner sans ambiguite quel etat verifier — aucune supposition faite.",
          "verification_ambiguous_worktree"
        );
        return;
      }
      if (resolved.source) {
        // SEC-P0.6B : meme autorite complete que ci-dessus, jamais une
        // deuxieme logique — resolved.source est une tache a part entiere
        // (meme run), validateTaskWorktreeTrust fonctionne identiquement.
        const trust = await validateTaskWorktreeTrust(run, resolved.source);
        if (!trust.ok) {
          blockTaskForReason(
            run,
            task,
            agent,
            `Le worktree de la tache mutative verifiee n'est plus digne de confiance (${trust.detail}) : verification refusee plutot que faite sur le mauvais arbre.`,
            `state_worktree_untrusted:${trust.detail}`
          );
          return;
        }
        // Emprunt, jamais une propriete : task.worktreeStatus reste "none"
        // (voir taskNeedsWorktree(task)===false ci-dessus) — cette tache ne
        // cree/ne supprime rien en son propre nom.
        task.worktreePath = resolved.source.worktreePath;
        task.branchName = resolved.source.branchName;
        task.baseCommit = resolved.source.baseCommit;
      }
    }

    // SEC-P1B : la preparation ci-dessus peut avoir attendu (worktree, Git)
    // pendant qu'un arret de ce run etait demande — jamais de mise en file
    // apres la barriere (la tache a deja ete terminalisee par interruptRun).
    if (isRunStopRequested(run)) return;

    const teamExecutionContext = createTeamExecutionContext({
      projectId: run.projectId,
      runId: run.id,
      taskId: task.id,
      agentId: agent.id,
    });
    dispatcher.schedule(agent.provider, agent.id, () => executeTask(run, task, agent, teamExecutionContext), {
      priority: "NORMAL",
      executionContext: teamExecutionContext,
    }).catch((err) => {
      // SEC-P0.7C / SEC-P0.7 Blocker #4 : une exception BRUTE (non structuree
      // en {ok:false}) qui echappe entierement a executeTask ne doit JAMAIS se
      // contenter d'etre journalisee — sans ceci, la tache reste "working" et
      // le run reste "executing" pour toujours, silencieusement, sans echec ni
      // escalade (audit SEC-P0.7C, "run reste bloque executing"). Reutilise
      // desormais l'UNIQUE implementation partagee avec le chemin de
      // preparation (voir recoverFromUnexpectedTaskException ci-dessus,
      // Blocker #4) — jamais deux modeles de recuperation qui pourraient
      // diverger entre "avant dispatch" et "pendant executeTask".
      recoverFromUnexpectedTaskException(run, task, agent, err, "l'execution");
    });
  }

  // --- P1.5C2 : integration Git controlee (worktree -> main) --------------
  // Connecte les primitives P1.5C1 (worktreeService.inspectTaskWorktreeGitState/
  // commitWorktreeChanges/inspectMainIntegrationState/cherryPickIntoMain/
  // abortCherryPick) au lifecycle Equipe : SEUL point d'appel de ces
  // primitives dans tout le code (jamais un cherry-pick/commit disperse
  // ailleurs). Rien ici ne supprime/reset/rebase/stash/squash quoi que ce
  // soit — chaque chemin d'erreur laisse le worktree source et le depot
  // principal exactement tels quels, et escalade a un humain plutot que de
  // deviner (voir escalateToHumanReview).

  // Verrou PAR PROJET (pas par run/tache/provider — voir l'audit P1.5C,
  // section 4) : une chaine de promesses par projectId garantit qu'au plus
  // UNE integration (donc au plus un cherry-pick) s'execute a la fois vers
  // CE depot principal, quel que soit le nombre de taches qui terminent au
  // meme instant. Le verrou est TOUJOURS libere (le maillon suivant de la
  // chaine demarre des que fn() se termine, succes ou echec — voir
  // withIntegrationLock) : aucun chemin de sortie ne peut le laisser
  // bloque indefiniment.
  const integrationLocks = new Map(); // projectId -> Promise (tail de la chaine)

  function withIntegrationLock(projectId, fn) {
    const tail = (integrationLocks.get(projectId) || Promise.resolve()).catch(() => {});
    const result = tail.then(() => fn());
    // Le MAILLON SUIVANT n'attend jamais le resultat (succes/erreur) de
    // "result" lui-meme (voir le .catch ci-dessus applique a CE nouveau
    // maillon) : seul l'appelant original de withIntegrationLock voit
    // l'eventuelle exception de fn(), jamais le prochain arrivant sur ce
    // meme projet.
    integrationLocks.set(projectId, result.catch(() => {}));
    return result;
  }

  // Une QA directe ne garde une tache mutative hors du depot principal que
  // lorsqu'elle peut verifier CE worktree sans ambiguite. Une verification
  // globale A+B+C ne garde donc aucune des trois integrations : elle attend
  // leur etat combine et le verifie ensuite dans le depot principal.
  function findDirectQaTasksFor(run, task) {
    return tasksForRun(run.id).filter((t) => {
      if (t.id === task.id || taskManager.requiresFileVerification(t.taskType) || !t.dependencies.includes(task.id)) return false;
      // La QA ne garde que le worktree qu'elle peut reellement verifier.
      // Une QA globale avec plusieurs worktrees non integres est ambigue et
      // ne doit pas creer un cycle ou chaque integration attend cette QA.
      const resolvedSource = resolveVerificationWorktreeSource(t);
      return resolvedSource.ok && resolvedSource.source && resolvedSource.source.id === task.id;
    });
  }

  // P1.5C2-R — une tache de correction (voir attemptRemediation) qui
  // reutilise le worktree d'une tache mutative deja existante NE constitue
  // JAMAIS une deuxieme unite d'integration independante : c'est
  // task.integrationOwnerTaskId (jamais le seul chemin de worktree partage,
  // voir l'audit) qui porte cette relation explicite. resolveIntegrationOwner
  // la RE-VALIDE integralement a chaque lecture (jamais une confiance
  // aveugle dans un champ persiste, meme pose par ce module lui-meme) :
  // proprietaire introuvable, d'un AUTRE run, non mutatif, ou dont le
  // worktree ne correspond plus exactement echouent tous de facon
  // conservatrice (jamais une resolution partielle). Un compteur de sauts
  // borne (jamais une simple detection de cycle a un seul niveau) protege
  // contre un cycle A->R->A comme contre une chaine anormalement longue —
  // dans les deux cas, ce module n'ecrit JAMAIS de chaine a plus d'un saut
  // (voir attemptRemediation, qui resout toujours vers la racine AVANT
  // d'ecrire integrationOwnerTaskId), donc plus d'un saut ici ne peut venir
  // que d'un etat incoherent, jamais du fonctionnement normal.
  const MAX_INTEGRATION_OWNER_HOPS = 8;
  function resolveIntegrationOwner(run, task) {
    let current = task;
    const seen = new Set();
    for (let hops = 0; hops < MAX_INTEGRATION_OWNER_HOPS; hops++) {
      if (!current.integrationOwnerTaskId) return { ok: true, owner: current };
      if (seen.has(current.id)) return { ok: false, code: "INTEGRATION_OWNER_CYCLE" };
      seen.add(current.id);
      const next = findTask(current.integrationOwnerTaskId);
      if (!next) return { ok: false, code: "INTEGRATION_OWNER_NOT_FOUND" };
      if (next.runId !== run.id) return { ok: false, code: "INTEGRATION_OWNER_WRONG_RUN" };
      if (!taskManager.requiresFileVerification(next.taskType)) return { ok: false, code: "INTEGRATION_OWNER_NOT_MUTATIVE" };
      if (!next.worktreePath || !current.worktreePath || path.resolve(next.worktreePath) !== path.resolve(current.worktreePath)) {
        return { ok: false, code: "INTEGRATION_OWNER_WORKTREE_MISMATCH" };
      }
      current = next;
    }
    return { ok: false, code: "INTEGRATION_OWNER_CYCLE" };
  }

  // Le membre le PLUS RECENT (racine elle-meme, ou la derniere tache de
  // correction creee pour cette meme racine — voir attemptRemediation, qui
  // pousse toujours dans state.tasks dans l'ordre chronologique, jamais
  // reordonne) porte la validation QA la plus a jour de toute l'unite —
  // voir l'audit section 4 : "il faut suivre la chaine reelle A ->
  // remediation -> re-verification", jamais seulement "une QA completed
  // existe quelque part" ni seulement "une QA failed existe quelque part".
  function findLatestIntegrationUnitMember(run, owner) {
    const members = tasksForRun(run.id).filter(
      (t) => t.id === owner.id || (taskManager.requiresFileVerification(t.taskType) && t.integrationOwnerTaskId === owner.id)
    );
    return members[members.length - 1];
  }

  // Candidate SEULEMENT si : completed, mutative, worktree reellement isole
  // (jamais projectDir lui-meme — voir le meme principe que
  // dependsOnUnintegratedMutation ci-dessus, condition partagee pour ne
  // JAMAIS diverger), sa PROPRE racine d'integration (integrationOwnerTaskId
  // absent — voir resolveIntegrationOwner : seule la racine s'integre,
  // jamais une tache de correction qui reutilise son worktree, sous peine de
  // deux verites Git independantes pour le MEME worktree — voir l'audit),
  // worktreeStatus coherent ("ready", jamais "error"/"interrupted"/
  // "creating"), integrationStatus pas deja integrated/integrating/conflict/
  // failed (voir l'audit, section 2), ET — seulement si une QA directe
  // existe pour le membre le PLUS RECENT de son unite d'integration (voir
  // findLatestIntegrationUnitMember : jamais la QA originale seule, qui peut
  // rester "failed" pour toujours meme apres une remediation reussie) —
  // cette QA "completed". Fonction PURE (aucune lecture disque/Git) : c'est
  // integrateOneTask, plus bas, qui fait les VRAIS appels Git, toujours
  // apres avoir retrouve un candidat FRAIS sous verrou (voir
  // runIntegrationBatch) plutot que de faire confiance a un instantane
  // perime.

  // SEC-P0.6B-FIX2 : canonicalisation ALIGNEE sur worktreeService.samePath
  // (realpath, resout symlinks/jonctions, comparaison insensible a la casse
  // Windows) — jamais une comparaison plus faible en parallele (l'audit
  // independant a releve que canIntegrateTask comparait avec un simple
  // path.resolve, plus faible que validateWorktreeTrust). Fonction LOCALE,
  // jamais worktreeService injecte : canIntegrateTask/hasPendingIntegration
  // restent volontairement synchrones et ne sont de toute facon PAS la
  // frontiere de securite reelle (voir commitWorktreeChanges, qui revalide
  // integralement et independamment via validateWorktreeTrust juste avant
  // tout commit — passer par le worktreeService injectable ici forcerait ces
  // deux fonctions a devenir asynchrones, sans le moindre gain de securite
  // reel puisque la frontiere authoritative est ailleurs). N'evite qu'une
  // chose : presenter comme "eligible" un candidat trivialement egal au
  // project root via un alias canonique, avant d'etre de toute facon rejete
  // plus loin par la vraie frontiere.
  function sameCanonicalPath(a, b) {
    function real(p) {
      try {
        return fs.realpathSync(p);
      } catch {
        return path.resolve(p);
      }
    }
    return real(a).toLowerCase() === real(b).toLowerCase();
  }

  function canIntegrateTask(run, task) {
    if (run.status !== "executing") return false;
    if (!task || task.runId !== run.id) return false;
    if (task.integrationOwnerTaskId) return false;
    if (task.status !== "completed") return false;
    if (!taskManager.requiresFileVerification(task.taskType)) return false;
    if (!task.worktreePath) return false;
    // SEC-P0.6B-FIX2 : canIntegrateTask reste un PRE-FILTRE d'eligibilite,
    // jamais la frontiere de securite (voir commitWorktreeChanges, qui
    // revalide integralement et independamment juste avant tout commit) —
    // mais un candidat sans branchName exploitable n'a de toute facon aucun
    // sens a etre presente comme "eligible" (voir l'audit independant,
    // finding CRITICAL : une branchName absente/vide/espaces ne doit JAMAIS
    // etre traitee comme "pas de contrainte de branche").
    if (typeof task.branchName !== "string" || !task.branchName.trim()) return false;
    const resolved = projectContext.resolveRunProjectContext(run);
    if (!resolved.ok) return false;
    const projectDir = resolved.context.root;
    if (sameCanonicalPath(task.worktreePath, projectDir)) return false;
    if (task.worktreeStatus !== "ready") return false;
    const status = task.integrationStatus || "none";
    // P1.5D (sous-etape 1) : "interrupted" (pose par
    // reconcileIntegrationAfterRestart) signifie qu'un redemarrage a coupe le
    // serveur pendant un cherry-pick en vol -- l'etat reel du depot principal
    // a cet instant n'est pas verifie. Jamais de reprise automatique ici,
    // meme invariant que reconcileIntegrationAfterRestart : seule une
    // verification Git dediee (future) ou une action humaine explicite peut
    // faire progresser cette tache.
    if (status === "integrated" || status === "integrating" || status === "conflict" || status === "failed" || status === "interrupted") return false;
    const latestMember = findLatestIntegrationUnitMember(run, task);
    const qaTasks = findDirectQaTasksFor(run, latestMember);
    if (qaTasks.some((t) => t.status !== "completed")) return false;
    return true;
  }

  // Utilisee par maybeFinishRun (jamais par canIntegrateTask, qui reste la
  // SEULE source de verite sur "peut-on integrer MAINTENANT") pour
  // distinguer une integration ENCORE POSSIBLE (le run doit attendre) d'une
  // integration DEFINITIVEMENT ecartee (le run peut conclure normalement).
  // Meme principe "membre le plus recent" que canIntegrateTask (jamais deux
  // logiques distinctes qui pourraient diverger) : si le membre le plus
  // recent porte une QA directe deja figee "failed"/"blocked" (jamais
  // retentee automatiquement — voir taskManager.TRANSITIONS) — et non une
  // ancienne QA supersedee par une remediation reussie depuis — l'integration
  // ne pourra plus jamais avoir lieu, ce n'est alors plus une attente
  // transitoire (deja pris en charge par les mecanismes existants, jamais
  // une seconde logique ici). Seule la racine (integrationOwnerTaskId
  // absent) est consideree : une tache de correction elle-meme
  // "awaiting_integration" (avant le correctif) ne pese plus jamais sur
  // cette decision — voir executeTask, qui ne pose plus ce statut que sur la
  // racine.
  function hasPendingIntegration(run, task) {
    if (task.integrationOwnerTaskId) return false;
    if (task.status !== "completed") return false;
    if (!taskManager.requiresFileVerification(task.taskType)) return false;
    if (!task.worktreePath) return false;
    // SEC-P0.6B-FIX2 : meme principe que canIntegrateTask ci-dessus, jamais
    // une logique divergente.
    if (typeof task.branchName !== "string" || !task.branchName.trim()) return false;
    const resolved = projectContext.resolveRunProjectContext(run);
    if (!resolved.ok) return false;
    const projectDir = resolved.context.root;
    if (sameCanonicalPath(task.worktreePath, projectDir)) return false;
    const status = task.integrationStatus || "none";
    if (status !== "awaiting_integration" && status !== "integrating") return false;
    const latestMember = findLatestIntegrationUnitMember(run, task);
    const qaTasks = findDirectQaTasksFor(run, latestMember);
    if (qaTasks.some((t) => t.status === "failed" || t.status === "blocked")) return false;
    return true;
  }

  // P1.5C2 — section 8 : une tache bloquee "dependency_awaiting_integration"
  // (voir blockTaskForReason/prepareAndDispatchTask) redevient "pending" DES
  // QUE TOUTES ses dependances mutatives isolees sont "integrated" — jamais
  // une seule suffit (voir le cas A+B->C : reste bloquee tant que l'une des
  // deux manque). Rejouee apres CHAQUE integration/noop reussi (voir
  // integrateOneTask) : une tache qui attend deux dependances est donc
  // re-evaluee a chaque fois que l'une d'elles progresse, jamais seulement
  // une fois. "pending" (jamais "ready" directement) : computeReadyTasks
  // (appelee par le scheduleReadyTasks final de runIntegrationBatch) reste
  // la SEULE source de verite sur "les dependances sont-elles vraiment
  // toutes satisfaites" — aucune duplication de cette logique ici.
  function unblockIntegrationDependents(run) {
    const resolved = projectContext.resolveRunProjectContext(run);
    if (!resolved.ok) return;
    const projectDir = resolved.context.root;
    const unblocked = [];
    for (const task of tasksForRun(run.id)) {
      if (task.status !== "blocked") continue;
      if (!task.result || task.result.blockedReason !== "dependency_awaiting_integration") continue;
      const stillWaiting = task.dependencies
        .map(findTask)
        .filter(Boolean)
        .some(
          (dep) =>
            taskNeedsWorktree(dep) &&
            dep.worktreePath &&
            path.resolve(dep.worktreePath) !== path.resolve(projectDir) &&
            dep.integrationStatus !== "integrated"
        );
      if (stillWaiting) continue;
      taskManager.transition(task, "pending");
      task.result = null;
      unblocked.push(task.id);
      decisions.logEvent(run.id, "task_retry", { taskId: task.id, reason: "dependency_integrated" });
      broadcast({ type: "task-update", runId: run.id, task });
    }
    return unblocked;
  }

  // Sortie d'erreur COMMUNE a tout chemin d'integration qui ne peut pas
  // continuer (AGENT_CREATED_COMMITS, worktree incoherent, main
  // dirty/detache/merge-rebase-cherry-pick en cours...) : integrationStatus
  // toujours "failed" (voir taskManager.INTEGRATION_STATUSES — pas de code
  // dedie "needs_human_review" au niveau tache, ce N'EST PAS un nouveau
  // task.status), mais integrationError.code conserve PRECISEMENT la raison
  // (voir worktreeService pour le vocabulaire de codes) pour qu'un humain
  // (ou l'UI plus tard) distingue un vrai bug Git d'un cas attendu comme
  // AGENT_CREATED_COMMITS. humanReview=true journalise "integration_human_review"
  // (signal explicite "ce n'est pas un echec du code produit", voir l'audit
  // section 5) plutot que "integration_failed" — mais dans les deux cas,
  // run.status passe a "needs_human_review" : jamais de run "executing" qui
  // attendrait indefiniment une integration qui ne peut plus progresser.
  function failIntegration(run, task, resultLike, { humanReview = false } = {}) {
    if (["UNSUPPORTED_EXECUTABLE_ATTRIBUTE", "UNSUPPORTED_GIT_LFS_REQUIRED", "ATTRIBUTE_CHECK_FAILED"].includes(resultLike.code)) {
      humanReview = true;
    }
    task.integrationStatus = "failed";
    // P1.5D (sous-etape 2, diagnostic) : UNEXPECTED_BRANCH porte la branche
    // attendue (capturee a la creation du worktree) et la branche reelle --
    // les exposer telles quelles plutot qu'un code opaque.
    const branchMismatch = resultLike.code === "UNEXPECTED_BRANCH";
    const branchMessage = branchMismatch
      ? `Le depot principal est sur la branche "${resultLike.actualBranch || "(HEAD detachee)"}" au lieu de "${resultLike.expectedBranch}" : revenez sur "${resultLike.expectedBranch}" puis relancez l'integration.`
      : null;
    task.integrationError = {
      code: resultLike.code || "UNKNOWN",
      message: resultLike.message || branchMessage || null,
      ...(branchMismatch ? { expectedBranch: resultLike.expectedBranch || null, actualBranch: resultLike.actualBranch || null } : {}),
    };
    const eventType = humanReview ? "integration_human_review" : "integration_failed";
    decisions.logEvent(run.id, eventType, { taskId: task.id, code: task.integrationError.code });
    broadcast({ type: "task-update", runId: run.id, task });
    escalateToHumanReview(
      run,
      branchMismatch
        ? `Integration impossible pour la tache "${task.title}" : ${branchMessage} Le worktree source reste intact.`
        : `Integration impossible pour la tache "${task.title}" (${task.integrationError.code}) : le worktree source reste intact, aucune action Git destructive n'a ete tentee.`
    );
    persistNow();
    return { integrated: false, taskId: task.id, code: task.integrationError.code };
  }

  // P1.5C2 — section 7 : SEUL mecanisme de recuperation apres un conflit de
  // cherry-pick — jamais de reset/checkout/clean manuel, uniquement
  // worktreeService.abortCherryPick (deja lui-meme le seul mecanisme
  // autorise cote primitive, voir worktreeService.js). Revalide ENSUITE,
  // via de VRAIES donnees Git deja renvoyees par la primitive (jamais
  // supposees) : HEAD principal == SHA d'avant tentative (headBefore,
  // capture par inspectMainIntegrationState juste avant cherryPickIntoMain),
  // main clean, aucun CHERRY_PICK_HEAD restant (garanti par abortResult.ok
  // lui-meme, voir worktreeService.abortCherryPick). Un abort qui echoue OU
  // qui laisse une trace incoherente est une erreur CRITIQUE : aucune
  // deuxieme reparation automatique n'est jamais tentee (voir stopBatch),
  // le lot d'integration s'arrete la pour ce run.
  async function handleCherryPickFailure(run, task, cpResult, headBefore, projectDir) {
    if (cpResult.code !== "CHERRY_PICK_CONFLICT") {
      return failIntegration(run, task, cpResult, { humanReview: false });
    }

    const abortResult = await worktreeService.abortCherryPick({ projectDir });
    const restored = !!(abortResult.ok && abortResult.mainClean && abortResult.head === headBefore);

    if (!restored) {
      task.integrationStatus = "failed";
      task.integrationError = {
        code: abortResult.code === "UNSUPPORTED_EXECUTABLE_ATTRIBUTE" ||
          abortResult.code === "UNSUPPORTED_GIT_LFS_REQUIRED" ||
          abortResult.code === "ATTRIBUTE_CHECK_FAILED" ? abortResult.code : "CHERRY_PICK_ABORT_FAILED",
        critical: true,
        message: abortResult.message || null,
      };
      decisions.logEvent(run.id, "integration_failed", { taskId: task.id, code: task.integrationError.code, critical: true });
      broadcast({ type: "task-update", runId: run.id, task });
      escalateToHumanReview(
        run,
        `Echec critique : impossible de restaurer proprement le depot principal apres un conflit de cherry-pick pour la tache "${task.title}" — intervention manuelle immediate requise, aucune autre reparation automatique ne sera tentee.`
      );
      persistNow();
      return { integrated: false, taskId: task.id, code: task.integrationError.code, stopBatch: true };
    }

    task.integrationStatus = "conflict";
    task.integrationError = { code: "CHERRY_PICK_CONFLICT", message: cpResult.message || null };
    decisions.logEvent(run.id, "integration_conflict", { taskId: task.id });
    broadcast({ type: "task-update", runId: run.id, task });
    escalateToHumanReview(
      run,
      `Conflit de cherry-pick pour la tache "${task.title}" : depot principal restaure exactement a son etat d'avant tentative, revue humaine requise (le worktree source n'a pas ete touche).`
    );
    persistNow();
    return { integrated: false, taskId: task.id, code: "CHERRY_PICK_CONFLICT" };
  }

  // Traite UN candidat deja valide par canIntegrateTask, sous verrou projet
  // (voir runIntegrationBatch) — jamais appelee directement ailleurs.
  // Compose EXCLUSIVEMENT les primitives P1.5C1, dans l'ordre impose par
  // l'audit (section 5) : commitWorktreeChanges revalide et commite (ou
  // AGENT_CREATED_COMMITS/noChanges, voir plus bas), puis
  // inspectMainIntegrationState revalide le depot principal juste avant le
  // cherry-pick, puis cherryPickIntoMain. Rien d'autre ne touche jamais au
  // depot principal ni au worktree ici.
  async function integrateOneTask(run, task, projectDir) {
    task.integrationStatus = "integrating";
    task.integrationStartedAt = new Date().toISOString();
    task.integrationError = null;
    decisions.logEvent(run.id, "integration_started", { taskId: task.id });
    broadcast({ type: "task-update", runId: run.id, task });
    persistNow();

    // commitWorktreeChanges revalide integralement l'etat du worktree
    // (inspectTaskWorktreeGitState) AVANT de committer — jamais une
    // deuxieme logique de validation ici qui pourrait diverger (voir le
    // commentaire de commitWorktreeChanges dans worktreeService.js).
    const commitResult = await worktreeService.commitWorktreeChanges({
      projectDir,
      worktreePath: task.worktreePath,
      branchName: task.branchName,
      baseCommit: task.baseCommit,
      taskId: task.id,
      worktreesRoot,
    });

    if (!commitResult.ok) {
      // AGENT_CREATED_COMMITS : ce n'est PAS un echec du code produit — voir
      // l'audit section 5B, distingue via humanReview=true (evenement
      // "integration_human_review" plutot que "integration_failed"). Aucun
      // reset/rebase/squash/cherry-pick n'est jamais tente sur ce chemin :
      // le worktree reste exactement tel quel.
      return failIntegration(run, task, commitResult, { humanReview: commitResult.code === "AGENT_CREATED_COMMITS" });
    }

    if (commitResult.noChanges) {
      // P1.5C2 — section 5D : la tache a reellement satisfait son resultat
      // (verifie par executeTask AVANT meme d'atteindre "completed" — voir
      // detectUntouchedFiles) SANS laisser de diff Git au moment de
      // l'integration (ex: un cycle de remediation precedent avait deja
      // committe exactement ce contenu dans ce meme worktree). Rien a
      // committer, rien a cherry-picker : "integrated" quand meme (noop
      // honnete, jamais un commit vide) pour ne jamais laisser une tache
      // dependante bloquee sur un resultat qui, en verite, est deja la.
      task.integrationStatus = "integrated";
      task.integratedCommit = null;
      task.integratedAt = new Date().toISOString();
      decisions.logEvent(run.id, "integration_noop", { taskId: task.id });
      broadcast({ type: "task-update", runId: run.id, task });
      unblockIntegrationDependents(run);
      persistNow();
      return { integrated: false, noop: true, taskId: task.id };
    }

    // P1.5D (sous-etape 3) : persistance ATOMIQUE immediate, AVANT toute
    // autre lecture/mutation du depot principal -- jamais une fenetre ou le
    // cherry-pick pourrait demarrer alors que ce SHA n'est pas encore
    // durable sur disque (sinon un crash juste apres un cherry-pick reussi
    // laisserait un recovery sans preuve a verifier, voir
    // worktreeService.inspectIntegrationRecovery).
    task.integrationSourceCommit = commitResult.commitSha;
    persistNow();

    // Revalidation du depot principal JUSTE AVANT le cherry-pick (voir
    // l'audit section 5E) : HEAD != baseCommit de la tache n'est PAS un
    // motif de refus ici (une autre tache a pu etre integree entre-temps —
    // cas normal, voir inspectMainIntegrationState), seuls dirty/mauvaise
    // branche/detache/merge-rebase-cherry-pick en cours le sont.
    // P1.5D (sous-etape 2) : task.expectedBranch (capturee une seule fois a
    // la creation du worktree, voir prepareTaskWorktree) est transmise telle
    // quelle -- la primitive gere deja UNEXPECTED_BRANCH, jamais une
    // deuxieme logique ici. undefined/null (tache persistee avant ce champ,
    // ou HEAD detachee a la creation) desactive simplement ce controle,
    // comportement deja existant de la primitive, inchange.
    const mainState = await worktreeService.inspectMainIntegrationState({ projectDir, expectedBranch: task.expectedBranch });
    if (!mainState.ok) {
      // Section 6 : jamais de stash/reset/clean/checkout/commit automatique
      // des modifications utilisateur — juste un refus explicite. Le
      // commit cree ci-dessus reste dans le worktree/la branche de la
      // tache, intact, pret a etre cherry-picke plus tard une fois le
      // depot principal remis en ordre par un humain.
      return failIntegration(run, task, mainState, { humanReview: false });
    }

    // P1.5D (sous-etape 3) : meme discipline que ci-dessus -- persiste AVANT
    // le cherry-pick lui-meme, jamais apres. Les deux metadonnees
    // (integrationSourceCommit + integrationPreHead) sont desormais TOUTES
    // LES DEUX durables avant que la moindre mutation du depot principal ne
    // commence : aucune fenetre de crash ne peut laisser l'une sans l'autre.
    task.integrationPreHead = mainState.head;
    persistNow();

    const cpResult = await worktreeService.cherryPickIntoMain({ projectDir, commitSha: commitResult.commitSha, expectedBranch: task.expectedBranch });
    if (!cpResult.ok) {
      return handleCherryPickFailure(run, task, cpResult, mainState.head, projectDir);
    }

    task.integrationStatus = "integrated";
    task.integratedCommit = cpResult.newHead;
    task.integratedAt = new Date().toISOString();
    decisions.logEvent(run.id, "integration_completed", { taskId: task.id, integratedCommit: cpResult.newHead });
    broadcast({ type: "task-update", runId: run.id, task });
    unblockIntegrationDependents(run);
    persistNow();
    return { integrated: true, taskId: task.id };
  }

  // Boucle sous verrou : retrouve les candidats FRAIS (jamais un instantane
  // pris avant l'acquisition du verrou — voir withIntegrationLock) a
  // CHAQUE iteration, pour que deux appels concurrents d'attemptIntegrations
  // sur le MEME projet se completent l'un l'autre au lieu de se marcher
  // dessus (voir l'audit section 4 : le second appel, une fois le verrou
  // libere, ne retrouve plus rien a faire si le premier a deja tout traite).
  // S'arrete immediatement sur un echec critique (stopBatch, voir
  // handleCherryPickFailure) : aucune tentative supplementaire sur ce meme
  // run tant qu'un humain n'a pas repris la main.
  async function runIntegrationBatch(run) {
    if (run.status !== "executing") return { outcomes: [] };
    const resolved = projectContext.resolveRunProjectContext(run);
    if (!resolved.ok) return { outcomes: [{ integrated: false, code: resolved.code }] };
    const projectDir = resolved.context.root;
    const outcomes = [];
    for (;;) {
      const candidates = tasksForRun(run.id).filter((t) => canIntegrateTask(run, t));
      if (!candidates.length) break;
      const outcome = await integrateOneTask(run, candidates[0], projectDir);
      outcomes.push(outcome);
      if (outcome.stopBatch) break;
    }
    // Idempotent sur un run qui n'est plus "executing" (voir
    // scheduleReadyTasks/maybeFinishRun) : sans effet si rien n'a ete
    // integre/deverrouille, et c'est ICI (jamais dans executeTask) que les
    // taches dependantes debloquees par unblockIntegrationDependents sont
    // reellement redispatchees.
    scheduleReadyTasks(run.id);
    maybeFinishRun(run.id);
    return { outcomes };
  }

  // Point d'entree public de la section (section 3 de l'audit) : SEUL appel
  // a runIntegrationBatch dans tout le module (voir la fin d'executeTask).
  async function attemptIntegrations(runId) {
    const run = findRun(runId);
    if (!run) return { outcomes: [] };
    return withIntegrationLock(run.projectId, () => runIntegrationBatch(run));
  }

  // --- P1.4 : Provider Failover ------------------------------------------
  // Classification STRUCTURELLE d'un incident provider — jamais de mot-cle
  // fragile sur du texte libre. code===-1 vient de runOnce lui-meme (echec
  // de spawn/lancement, jamais du texte de l'agent — voir server.js). Pour
  // tout autre code!=0, on interroge une sonde d'auth FRAICHE (force=true,
  // voir server.js) plutot que de deviner sur res.output : le cache normal
  // (3s) ne garantit pas de refleter une deconnexion survenue pendant la
  // tache. quota_exceeded n'est PAS detecte automatiquement en v1 : aucun
  // motif verifie sur une vraie sortie CLI n'existe a ce jour (voir le
  // plan P1.4) — inventer une regex ici serait exactement le genre de
  // detection fragile que ce module doit eviter. Un code!=0 qui n'est ni
  // l'un ni l'autre reste donc "unknown" : classifyProviderIncident renvoie
  // null, et unknown ne declenche jamais de failover automatique.
  async function classifyProviderIncident(agent, res) {
    if (res.code === -1) return "provider_unavailable";
    const probe = agent.provider === "claude" ? await checkClaudeAuth(true) : await checkCodexAuth(true);
    if (!probe.connected) return "auth_error";
    return null;
  }

  // Tente une bascule provider pour un incident STRUCTUREL (jamais un echec
  // fonctionnel de tache — voir l'appelant, qui ne passe ici que sur
  // res.code !== 0 et !stoppedByUser). Renvoie true si l'incident a ete
  // entierement pris en charge ICI (bascule reussie vers "pending", tache
  // laissee "blocked" faute d'alternative, ou etat deja change par un autre
  // evenement) : dans tous ces cas, la classification failed/blocked
  // normale de executeTask ne doit PAS s'executer en plus. Renvoie false
  // si ce n'est pas un incident provider : la classification normale
  // s'applique, totalement inchangee.
  async function attemptProviderFailover(run, task, agent, res) {
    const category = await classifyProviderIncident(agent, res);
    if (!category) return false;

    const fromProvider = agent.provider;
    const targetProvider = fromProvider === "claude" ? "codex" : "claude";

    // Limite stricte : au plus 1 bascule automatique par tache tant qu'il
    // n'existe que deux providers (sinon on reviendrait vers fromProvider,
    // une boucle A -> B -> A). retryTask()/resumeRun() ne remettent jamais
    // failoverCount a zero (voir ces fonctions) : la limite est a vie pour
    // la tache, pas par cycle d'execution.
    let canFailover =
      task.failoverCount < 1 && agentModel.isProviderCompatible(agent.role, agent.permissions, targetProvider);

    if (canFailover) {
      // Etre "busy" n'est PAS une indisponibilite : le dispatcher sait deja
      // attendre son tour (voir dispatcher.js) — seule une sonde FRAICHE
      // negative sur la cible empeche reellement la bascule. La "pause"
      // (bouton UI) n'est verifiee nulle part dans le pipeline Equipe
      // aujourd'hui (voir chat/orchestration classique uniquement) : on ne
      // l'introduit pas ici pour rester coherent avec le reste du mode.
      const targetProbe = targetProvider === "claude" ? await checkClaudeAuth(true) : await checkCodexAuth(true);
      canFailover = !!targetProbe.connected;
    }

    // Re-verification OBLIGATOIRE juste avant toute mutation, apres les
    // sondes async ci-dessus (STOP ALL ou un redemarrage a pu s'intercaler
    // pendant l'attente) : si l'etat a deja change, on abandonne
    // silencieusement — ni bascule, ni "blocked", ni journal, ni mutation
    // d'aucun provider/compteur — plutot que de ressusciter en "pending"
    // une tache que STOP ALL vient de terminer deliberement.
    if (task.status !== "working" || !ACTIVE_RUN_STATUSES.includes(run.status)) {
      return true;
    }

    if (canFailover) {
      agent.provider = targetProvider;
      task.provider = targetProvider;
      task.failoverCount += 1;
      // Direct working -> pending (jamais via "failed") : un failover
      // technique ne doit jamais produire un task_failed artificiel dans le
      // journal/l'historique — voir taskManager.TRANSITIONS.
      taskManager.transition(task, "pending");
      decisions.logEvent(run.id, "provider_failover", {
        taskId: task.id,
        agentId: agent.id,
        fromProvider,
        toProvider: targetProvider,
        category,
        attempt: task.failoverCount,
      });
      decisions.logDecision(
        run.id,
        `Bascule provider : agent "${agent.role}" de ${fromProvider} vers ${targetProvider} (${category}).`,
        "provider_failover"
      );
      agent.status = "idle";
      return true;
    }

    // Aucune bascule possible (limite atteinte, provider incompatible, ou
    // cible elle-meme indisponible) : "blocked", jamais "failed" — meme
    // semantique que le reste du code pour une cause externe/recuperable
    // (voir taskManager.js), et corrige au passage l'incoherence
    // preexistante entre taches verify (blocked sur auth) et mutatives
    // (toujours failed) face au meme type d'incident.
    taskManager.transition(task, "blocked", {
      result: {
        exitCode: res.code,
        checks: [],
        agentNotes: `Incident provider (${category}) sur ${fromProvider}, aucune bascule possible.`,
        passed: false,
        interrupted: false,
      },
    });
    agent.status = "error";
    decisions.logEvent(run.id, "task_blocked", { taskId: task.id, reason: `incident_provider:${category}` });
    return true;
  }

  // SEC-P1B : un resultat qui arrive APRES la barriere d'arret de son run
  // (agent arrete, sortie naturelle concurrente, lancement refuse) n'est
  // jamais applique : ni completion, ni failover, ni retry, ni remediation,
  // ni integration. La tache est deja terminalisee par interruptRun ;
  // forceFail reste idempotent si ce n'etait pas encore le cas. Les
  // integrations Git deja entrees dans leur section critique ne passent pas
  // par ici et ne sont jamais interrompues.
  function discardLateTaskResult(run, task, agent) {
    if (taskManager.forceFail(task, { interrupted: true, agentNotes: "Arrete manuellement (mode Equipe)." })) {
      if (task.worktreeStatus === "creating" || task.worktreeStatus === "ready") task.worktreeStatus = "interrupted";
    }
    agent.currentTaskId = null;
    if (agent.status !== "done" && agent.status !== "stopped") agentModel.disableAgent(agent);
    decisions.logEvent(run.id, "task_late_result_discarded", { taskId: task.id, agentId: agent.id });
    broadcast({ type: "task-update", runId: run.id, task });
    broadcast({ type: "agent-update", runId: run.id, agent });
    persistNow();
  }

  async function executeTask(run, task, agent, teamExecutionContext) {
    // SEC-P1B : job sorti de la file juste avant que la barriere ne le
    // retire — jamais de passage a "working" ni de lancement.
    if (isRunStopRequested(run)) return;
    // SEC-P0.2 : l'etat de permission persiste est revalide au dernier point
    // avant dispatch, afin qu'aucun planner/failover/retry ne puisse elargir
    // les droits au-dela du plafond statique du role.
    agent.permissions = agentModel.sanitizePermissions(agent.permissions, agent.role);
    if (!agent.permissions.length) {
      blockTaskForReason(
        run,
        task,
        agent,
        "Aucune permission effective autorisee pour la politique demandee.",
        "permissions_empty_intersection"
      );
      return;
    }
    taskManager.transition(task, "working");
    agent.status = "working";
    agent.currentTaskId = task.id;
    agentModel.addHistory(agent, "task_started", task.title);
    decisions.logEvent(run.id, "task_started", { taskId: task.id, agentId: agent.id });
    broadcast({ type: "task-update", runId: run.id, task });
    broadcast({ type: "agent-update", runId: run.id, agent });
    persistNow();

    // P1.5B : le worktree de la tache (deja pose par prepareAndDispatchTask —
    // cree, ou emprunte pour une verification, voir plus haut) devient le
    // SEUL dossier reellement utilise ici : verrouillage de fichiers, prise
    // d'empreinte avant/apres, ET cwd reel du spawn CLI plus bas (voir
    // runOnce(..., { cwd: dir })). Une tache sans worktree (non mutative
    // sans dependance mutative isolee) retombe sur projectDir, exactement
    // le comportement d'avant P1.5B.
    const executionContext = projectContext.resolveTaskProjectContext(task, run);
    if (!executionContext.ok) {
      blockTaskForReason(run, task, agent, "Contexte projet indisponible ou incoherent : dispatch refuse.", executionContext.code);
      return;
    }
    const dir = task.worktreePath || executionContext.context.root;

    // SEC-P0.6B — fenetre TOCTOU : prepareAndDispatchTask a deja valide ce
    // worktree AVANT de mettre la tache en file (voir dispatcher.schedule
    // plus haut), mais du temps reel peut s'ecouler avant que cette
    // executeTask() soit reellement invoquee (provider occupe par une autre
    // tache, file d'attente...) — le filesystem/Git peuvent changer entre
    // les deux (worktree supprime/remplace/reoriente). La validation au
    // demarrage (init()/prepareAndDispatchTask) n'est donc jamais suffisante
    // a elle seule : REVALIDATION AUTORITAIRE, ICI, IMMEDIATEMENT AVANT tout
    // usage reel de `dir` (verrouillage de fichiers, empreinte, et surtout
    // runOnce ci-dessous) — jamais de confiance dans la validation deja
    // faite plus haut dans la pile d'appel. Seulement si task.worktreePath
    // est reellement une claim (sinon `dir` est deja executionContext.context.root,
    // jamais une valeur a revalider).
    if (task.worktreePath) {
      const trust = await validateTaskWorktreeTrust(run, task);
      if (!trust.ok) {
        taskManager.forceFail(task, {
          interrupted: false,
          recoveryRequired: true,
          agentNotes: `Le worktree de cette tache n'est plus digne de confiance juste avant l'execution (${trust.detail}) : aucun agent lance (NO TRUSTED WORKTREE -> NO AGENT EXECUTION).`,
        });
        agent.status = "error";
        agent.currentTaskId = null;
        decisions.logEvent(run.id, "state_task_quarantined", {
          taskId: task.id,
          code: stateValidator.REASON_CODES.WORKTREE_UNTRUSTED,
          reason: trust.detail,
          applied: true,
        });
        persistNow();
        scheduleReadyTasks(run.id);
        maybeFinishRun(run.id);
        return;
      }
    }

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
    // "files" dit quels fichiers sont CONCERNES (utile pour fileLocks
    // ci-dessus, quel que soit le type) ; seul taskType dit si un changement
    // y est OBLIGATOIRE pour reussir. Une tache "verify"/"command" peut
    // legitimement reussir sans toucher a rien — voir taskManager.js pour la
    // justification complete. Ne verifier une empreinte de fichier QUE pour
    // les types mutatifs (create/modify) evite exactement le bug observe en
    // pratique : une tache de verification finale declaree "failed" alors
    // qu'elle avait reellement fait son travail (verifier), juste parce
    // qu'elle n'avait rien eu a modifier.
    const needsFileVerification = taskManager.requiresFileVerification(task.taskType) && task.files.length > 0;
    // verify/command : le succes TECHNIQUE du CLI (exitCode 0) ne dit rien
    // du verdict FONCTIONNEL de la verification elle-meme — un agent QA peut
    // repondre normalement (exitCode 0) tout en concluant "echec" en prose.
    // Ces types exigent donc un verdict STRUCTURE (voir buildTaskPrompt +
    // planValidator.validateTaskResult), jamais une recherche de mots dans
    // le texte libre ni le seul exitCode.
    const isVerificationTask = !taskManager.requiresFileVerification(task.taskType);

    // Ne se fie JAMAIS au seul texte de l'agent pour declarer un succes : si
    // la tache est mutative, on compare une empreinte avant/apres reelle
    // (fileFingerprint) — creation ou modification de contenu effective,
    // jamais la parole du LLM. Une seule tentative de rappel explicite si
    // rien de reel ne s'est produit, puis on arrete (voir MAX_TASK_ATTEMPTS) :
    // ce n'est PAS le meme genre de retry qu'un probleme reseau, c'est un
    // doute sur la sincerite du resultat. Les taches de verification
    // n'utilisent pas cette boucle (un seul appel : le point critique pour
    // elles est le verdict structure, pas un changement de fichier).
    let res;
    let untouchedFiles = [];
    try {
      for (let attempt = 1; attempt <= MAX_TASK_ATTEMPTS; attempt++) {
        const beforeSnapshot = needsFileVerification ? snapshotTaskFiles(dir, task.files) : [];
        const retryNotice =
          attempt > 1
            ? `RAPPEL : ta tentative precedente a repondu sans erreur mais AUCUN changement reel n'a ete detecte sur le disque pour ${untouchedFiles.join(", ")}. Cette fois, cree/modifie VRAIMENT le(s) fichier(s) — ne termine pas tant que ce n'est pas fait. Si tu n'as pas les permissions necessaires pour le faire, dis-le EXPLICITEMENT dans ta reponse plutot que de pretendre avoir reussi. `
            : "";
        // Toujours un appel frais (pas de --continue) : le contexte utile
        // est entierement dans le prompt (voir buildTaskPrompt), donc
        // plusieurs agents sur le meme provider n'ont pas besoin de
        // partager une notion ambigue de "derniere session". DETTE P1 (voir
        // le plan) : brancher la reprise de session PAR AGENT (sessionIds.js,
        // M2, deja construit et teste) reste a faire — mais son interet reel
        // (cache de tokens via --resume/session id vs. contexte frais a
        // chaque appel) n'a PAS encore ete mesure. Ne pas presenter ce choix
        // comme une economie acquise avant d'avoir compare les deux
        // approches sur un cas reel.
        //
        // Cout/tokens ("attribue", pas "exact") : busy.<provider> (voir
        // server.js, injecte partout ailleurs aussi) empeche toute AUTRE
        // activite DE CETTE APP (chat, orchestration classique, une autre
        // tache Equipe du meme provider) d'ecrire entre ces deux snapshots —
        // runOnce() ne rejette jamais et n'a pas de timeout, donc ce bloc
        // s'execute toujours, et aucun autre appel interne ne peut se glisser
        // entre le "busy=false" du child et la lecture "after" (tout ce
        // chemin est synchrone, sans await, donc aucune autre macrotache —
        // ex: une requete /api/chat/send qui arriverait pile a cet instant —
        // ne peut s'executer avant que "after" soit capture). CE QUE CA NE
        // COUVRE PAS : usage-tracker.state.* agrege TOUS les projets lus sous
        // ~/.claude/projects et ~/.codex/sessions, et busy.<provider> n'a
        // aucune prise sur un Claude/Codex lance EN DEHORS de cette app (un
        // autre terminal, une autre instance du dashboard...) — si un tel
        // processus ecrit pendant cette fenetre, ses tokens sont comptes ici
        // par erreur. D'ou "tokens ATTRIBUES au run" cote UI, jamais "tokens
        // exacts". Best-effort explicite : une erreur de tracking (ex: fichier
        // de log supprime entre deux lectures) ne doit JAMAIS faire echouer
        // la tache elle-meme, seulement priver ce passage de son usage.
        // SEC-P1B : verifie de facon SYNCHRONE juste avant runOnce, qui
        // enregistre lui-meme l'execution trackee sans aucun await
        // intermediaire (voir server.js:runOnce -> startExecution). Un arret
        // demande avant ce point empeche donc le lancement ; demande apres,
        // il trouve forcement l'execution par son executionContext.
        if (isRunStopRequested(run)) {
          res = { code: -1, output: "", stoppedByUser: true, launchRefused: true };
          break;
        }
        let usageBefore = null;
        try {
          usageBefore = getUsageSnapshot(agent.provider);
        } catch (err) {
          logDebug("info", `[Equipe] Lecture usage (avant) impossible pour la tache ${task.id} : ${err.message}`);
        }
        res = await runOnce(agent.provider, retryNotice + buildTaskPrompt(task, agent, dependencyTasks), agent.permissions.join(","), false, {
          cwd: dir,
          executionContext: teamExecutionContext,
        });
        try {
          scanUsage();
          const usageAfter = getUsageSnapshot(agent.provider);
          if (usageBefore && usageAfter) {
            if (!task.usage) task.usage = emptyUsage(agent.provider);
            accumulateUsageDelta(task.usage, usageBefore, usageAfter);
            // P1.4 : meme delta, range EN PLUS (task.usage ci-dessus reste
            // inchange) dans le bucket du provider REELLEMENT utilise pour
            // cette tentative precise — voir runUsage(). Defensif sur
            // task.usageByProvider absent : un vieux run persiste avant
            // P1.4 n'a pas ce champ, il est alors simplement recree ici.
            if (!task.usageByProvider) task.usageByProvider = { claude: null, codex: null };
            if (!task.usageByProvider[agent.provider]) task.usageByProvider[agent.provider] = emptyUsage(agent.provider);
            accumulateUsageDelta(task.usageByProvider[agent.provider], usageBefore, usageAfter);
          }
        } catch (err) {
          logDebug("info", `[Equipe] Lecture usage (apres) impossible pour la tache ${task.id} : ${err.message}`);
        }

        if (isVerificationTask || res.stoppedByUser || res.code !== 0 || !needsFileVerification || (res.codexSandbox && res.codexSandbox.configFailure)) {
          untouchedFiles = [];
          break;
        }
        untouchedFiles = detectUntouchedFiles(dir, beforeSnapshot);
        if (!untouchedFiles.length) break; // changement reel detecte : pas besoin de reessayer

        if (attempt < MAX_TASK_ATTEMPTS) {
          logDebug("info", `[Equipe] Tache ${task.id} : code 0 mais aucun changement reel detecte, nouvelle tentative.`);
        }
      }
    } finally {
      fileLocks.release(task.id);
    }

    agent.currentTaskId = null;

    if (isRunStopRequested(run)) {
      discardLateTaskResult(run, task, agent);
      return;
    }

    // SEC-P1E : sandbox Codex REELLEMENT applique (res.codexSandbox, calcule
    // par runOnce sur la sortie de CE processus). Bloque UNIQUEMENT si les
    // preuves etablissent que l'operation n'a pas dispose de ses permissions
    // (voir codexSandboxAudit.teamSandboxBlock) : jamais de failover (un refus
    // de politique ne se contourne pas en changeant de provider), jamais de
    // retry, jamais d'elevation. Un verdict "passed" du modele ne peut pas
    // passer outre (cette decision precede toute lecture du verdict). Les
    // protections de fingerprint et d'ownership restent inchangees pour tous
    // les autres cas.
    if (!res.stoppedByUser && res.codexSandbox && res.codexSandbox.applicable) {
      const sandbox = res.codexSandbox;
      const sandboxBlock = codexSandboxAudit.teamSandboxBlock(sandbox, { isVerificationTask });
      if (sandboxBlock) {
        agent.currentTaskId = null;
        blockTaskForReason(run, task, agent, codexSandboxBlockNotes(sandbox), sandboxBlock.code, {
          exitCode: typeof res.code === "number" ? res.code : null,
          codexSandbox: summarizeCodexSandbox(sandbox),
        });
        return;
      }
      if (sandbox.code) {
        decisions.logEvent(run.id, "codex_sandbox_observation", { taskId: task.id, ...summarizeCodexSandbox(sandbox) });
      }
    }

    // P1.4 — tente une bascule provider AVANT toute classification
    // failed/blocked normale, mais seulement pour un vrai echec technique du
    // CLI (jamais un verdict de contenu : celui-ci n'est determine que plus
    // bas, apres ce bloc). providerIncidentHandled===true signifie que
    // attemptProviderFailover a deja tout fait (bascule vers "pending", ou
    // "blocked" faute d'alternative, ou rien du tout si un autre evenement a
    // deja traite la tache) : la classification normale ci-dessous doit
    // alors etre entierement sautee pour ne jamais la re-appliquer par-dessus.
    let providerIncidentHandled = false;
    if (!res.stoppedByUser && res.code !== 0) {
      providerIncidentHandled = await attemptProviderFailover(run, task, agent, res);
      // SEC-P1B : les sondes d'auth ci-dessus attendent ; un arret survenu
      // pendant ce delai ne doit jamais laisser la classification suivante
      // ecrire un verdict tardif (attemptProviderFailover se protege deja
      // lui-meme, cette garde couvre son retour `false`).
      if (!providerIncidentHandled && isRunStopRequested(run)) {
        discardLateTaskResult(run, task, agent);
        return;
      }
    }

    const canWrite = agent.permissions.includes("Write") || agent.permissions.includes("Edit");
    const taskResultValidation =
      !providerIncidentHandled && isVerificationTask && !res.stoppedByUser
        ? planValidator.validateTaskResult(res.output)
        : null;

    if (providerIncidentHandled) {
      // deja entierement traite par attemptProviderFailover ci-dessus.
    } else if (res.stoppedByUser) {
      taskManager.forceFail(task, { interrupted: true, agentNotes: "Arrete par l'utilisateur." });
      agent.status = "stopped";
      decisions.logEvent(run.id, "task_failed", { taskId: task.id, reason: "arrete par l'utilisateur" });
    } else if (isVerificationTask) {
      if (res.code !== 0) {
        // exitCode != 0 : echec TECHNIQUE reel du CLI. "blocked" seulement
        // si la cause identifiee est externe/recuperable (auth/connexion),
        // "failed" sinon — jamais "completed" quoi qu'il arrive.
        const authError = detectAuthError(agent.provider, providerResultText(res));
        if (authError) {
          taskManager.transition(task, "blocked", {
            result: { exitCode: res.code, checks: [], agentNotes: authError, passed: false, interrupted: false },
          });
          agent.status = "error";
          decisions.logEvent(run.id, "task_blocked", { taskId: task.id, reason: authError });
        } else {
          taskManager.transition(task, "failed", {
            result: {
              exitCode: res.code,
              checks: [],
              agentNotes: providerFailureDiagnostic(res),
              passed: false,
              interrupted: false,
            },
          });
          agent.status = "error";
          decisions.logEvent(run.id, "task_failed", { taskId: task.id, reason: `code de sortie ${res.code}` });
        }
      } else if (taskResultValidation && taskResultValidation.ok) {
        // Verdict STRUCTURE trouve et valide : c'est LUI qui decide, jamais
        // exitCode seul ni un mot-cle repere dans le texte libre.
        const { verdict, summary, checks, issues, criterionResults } = taskResultValidation.value;
        const agentNotes = summary || (res.output || "").trim().slice(-2000);
        // QA Guard 1 : un verdict "passed" declare par l'agent n'est accepte
        // que si AUCUN check structure ne le contredit explicitement. Purement
        // structurel — jamais d'analyse du texte libre ni de mot-cle (404,
        // error...) : seul checks[].passed === false (deja demande tel quel
        // dans buildTaskPrompt) compte. Une entree non-objet ou sans "passed"
        // booleen est simplement ignoree (jamais une exception). Ne fabrique
        // JAMAIS d'issue a partir du check en echec : la tache finit "failed"
        // SANS issues[], donc P1.1 (attemptRemediation, qui exige issues[]
        // non vide) ne se declenche pas depuis ce chemin — voir le diagnostic.
        const inconsistentCheck = Array.isArray(checks)
          ? checks.find((c) => c && typeof c === "object" && c.passed === false)
          : null;
        // QA Guard 2 : couverture des acceptance criteria poses par le
        // PLANNER (task.acceptanceCriteria, jamais choisis par le QA
        // lui-meme). Ne s'evalue que si la tache en porte au moins un
        // (retro-compatibilite explicite : une tache sans acceptanceCriteria
        // n'est jamais soumise a cette regle) ET que QA Guard 1 n'a pas deja
        // rejete la tache (evite un double rejet/double evenement pour la
        // meme cause racine). Comparaison PAR IDENTIFIANTS uniquement — voir
        // evaluateCriterionCoverage.
        const coverageGap =
          verdict === "passed" && !inconsistentCheck && task.acceptanceCriteria.length > 0
            ? evaluateCriterionCoverage(task.acceptanceCriteria, criterionResults)
            : null;
        if (verdict === "passed" && inconsistentCheck) {
          const checkLabel =
            typeof inconsistentCheck.label === "string" && inconsistentCheck.label.trim()
              ? inconsistentCheck.label.trim()
              : "(sans nom)";
          const reason = `Agent Dashboard a rejete un verdict "passed" incoherent avec ses propres checks : "${checkLabel}" est marque en echec (passed:false).`;
          taskManager.transition(task, "failed", {
            result: { exitCode: 0, checks, agentNotes: reason, passed: false, interrupted: false },
          });
          agent.status = "error";
          // Type d'evenement DISTINCT de "task_failed" : ceci n'est pas "la QA
          // a dit echec" mais "la QA a dit succes, le serveur ne l'a pas
          // cru" — les deux doivent rester differenciables dans le journal.
          decisions.logEvent(run.id, "qa_verdict_rejected", { taskId: task.id, reason, checkLabel });
        } else if (verdict === "passed" && coverageGap) {
          const { missing, failed, blocked, unknown } = coverageGap;
          const parts = [];
          if (missing.length) parts.push(`manquant(s) : ${missing.join(", ")}`);
          if (failed.length) parts.push(`en echec : ${failed.join(", ")}`);
          if (blocked.length) parts.push(`bloque(s) : ${blocked.join(", ")}`);
          if (unknown.length) parts.push(`id(s) inconnu(s) rapporte(s) : ${unknown.join(", ")}`);
          const reason = `Agent Dashboard a rejete un verdict "passed" : acceptance criteria non couverts (${parts.join(" ; ")}).`;
          taskManager.transition(task, "failed", {
            result: { exitCode: 0, checks, agentNotes: reason, passed: false, interrupted: false },
          });
          agent.status = "error";
          // Encore un type distinct : ni "la QA a dit echec" (qa_verdict_rejected
          // non plus, qui parle d'incoherence checks/verdict) mais "la QA a dit
          // succes sans avoir prouve couvrir tout ce que le planner exigeait".
          decisions.logEvent(run.id, "qa_coverage_rejected", {
            taskId: task.id,
            reason,
            missingCriteria: missing,
            failedCriteria: failed,
            blockedCriteria: blocked,
            unknownCriteria: unknown,
          });
        } else if (verdict === "passed") {
          taskManager.transition(task, "completed", {
            result: { exitCode: 0, checks, agentNotes, passed: true, interrupted: false },
          });
          agent.status = "idle";
          agentModel.addHistory(agent, "task_completed", task.title);
          decisions.logEvent(run.id, "task_completed", { taskId: task.id });
          maybeRequestSubAgent(run, task, agent, res.output);
        } else if (verdict === "blocked") {
          taskManager.transition(task, "blocked", {
            result: { exitCode: 0, checks, agentNotes, passed: false, interrupted: false },
          });
          agent.status = "error";
          decisions.logEvent(run.id, "task_blocked", { taskId: task.id, reason: agentNotes });
        } else {
          taskManager.transition(task, "failed", {
            result: { exitCode: 0, checks, agentNotes, passed: false, interrupted: false },
          });
          agent.status = "error";
          decisions.logEvent(run.id, "task_failed", { taskId: task.id, reason: agentNotes });
          // P1.1 : un verdict "failed" AVEC issues[] structurees est un point
          // de depart pour une correction ciblee, pas juste une fin de run —
          // voir attemptRemediation. Sans issues (comportement P0 inchange),
          // le run finit "failed" normalement via maybeFinishRun ci-dessous.
          if (Array.isArray(issues) && issues.length > 0) {
            attemptRemediation(run, task, agent, issues);
          }
        }
      } else {
        // Aucun verdict structure exploitable (bloc absent ou malforme) :
        // ne JAMAIS declarer completed par defaut — voir la regle explicite.
        const reason = `Aucun verdict structure exploitable dans la reponse (bloc taskResult attendu)${
          taskResultValidation ? ` : ${taskResultValidation.error}` : ""
        }.`;
        taskManager.transition(task, "failed", {
          result: { exitCode: 0, checks: [], agentNotes: reason, passed: false, interrupted: false },
        });
        agent.status = "error";
        decisions.logEvent(run.id, "task_failed", { taskId: task.id, reason });
      }
    } else if (res.code === 0 && !untouchedFiles.length) {
      taskManager.transition(task, "completed", {
        result: { exitCode: 0, checks: [], agentNotes: (res.output || "").trim().slice(-2000), passed: true, interrupted: false },
      });
      agent.status = "idle";
      agentModel.addHistory(agent, "task_completed", task.title);
      decisions.logEvent(run.id, "task_completed", { taskId: task.id });
      // P1.5C2 : marqueur de depart de la machine d'integration PARALLELE
      // (voir taskManager.INTEGRATION_STATUSES) — pose ICI, jamais dans
      // taskManager.transition (qui reste ignorant de cette notion), et
      // seulement pour une tache reellement mutative (cette branche ne peut
      // etre atteinte que par create/modify, voir isVerificationTask
      // ci-dessus). attemptIntegrations (appelee plus bas) decide seule et
      // en toute confiance si une integration reelle est possible.
      //
      // P1.5C2-R : JAMAIS pose sur une tache de correction qui reutilise le
      // worktree d'une autre (task.integrationOwnerTaskId deja pose par
      // attemptRemediation AVANT ce point, voir la creation de la tache) —
      // elle reste "none" pour toute sa vie (voir l'audit, section 6) : seule
      // sa RACINE (integrationOwnerTaskId absent) porte le statut
      // d'integration, jamais deux verites independantes pour le meme
      // worktree.
      if (!task.integrationOwnerTaskId) task.integrationStatus = "awaiting_integration";
      maybeRequestSubAgent(run, task, agent, res.output);
    } else if (res.code === 0 && untouchedFiles.length) {
      // Le CLI n'a signale aucune erreur, mais AUCUN changement reel n'a ete
      // detecte sur les fichiers annonces, meme apres un rappel explicite.
      const reason = `Aucun changement reel detecte sur ${untouchedFiles.join(", ")} apres ${MAX_TASK_ATTEMPTS} tentative(s) (code de sortie 0 mais rien sur le disque).`;
      if (!canWrite) {
        // Cause identifiee avec CERTITUDE (fait structurel connu, pas une
        // supposition sur le texte de l'agent) : cet agent n'a pas la
        // permission d'ecrire/editer. "blocked", pas "failed" : ce n'est pas
        // l'agent qui a echoue, c'est une erreur d'affectation — un agent
        // avec les bonnes permissions pourrait reprendre ce travail.
        taskManager.transition(task, "blocked", {
          result: { exitCode: 0, checks: [], agentNotes: `${reason} Permissions de l'agent : ${agent.permissions.join(",")}.`, passed: false, interrupted: false },
        });
        agent.status = "error";
        decisions.logEvent(run.id, "task_blocked", { taskId: task.id, reason: `permissions insuffisantes (${agent.permissions.join(",")})` });
        // Demande DETERMINISTE d'un agent "developer" (role canonique
        // writable) plutot que de laisser l'agent bloque en re-demander un
        // clone de lui-meme : l'orchestrateur, pas le texte de l'agent,
        // decide ici du role de remplacement.
        try {
          requestAgent({
            runId: run.id,
            requestingAgentId: agent.id,
            role: "developer",
            reason: `La tache "${task.title}" necessite des permissions d'ecriture que l'agent ${agent.role} n'a pas.`,
            preferredProvider: agent.provider,
          });
        } catch (err) {
          logDebug("info", `Demande automatique de developer ignoree (tache ${task.id}) : ${err.message}`);
        }
      } else {
        // L'agent AVAIT les permissions necessaires et pretend quand meme
        // avoir termine : ce n'est pas un probleme d'affectation, c'est
        // l'agent qui n'a pas fait le travail annonce.
        taskManager.transition(task, "failed", {
          result: { exitCode: 0, checks: [], agentNotes: reason, passed: false, interrupted: false },
        });
        agent.status = "error";
        decisions.logEvent(run.id, "task_failed", { taskId: task.id, reason });
      }
    } else {
      const authError = detectAuthError(agent.provider, providerResultText(res));
      taskManager.transition(task, "failed", {
        result: {
          exitCode: res.code,
          checks: [],
          agentNotes: authError || providerFailureDiagnostic(res),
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
    // P1.5C2 : point d'entree unique de l'integration Git controlee (voir
    // attemptIntegrations plus bas) — jamais attendue ici (meme pattern que
    // prepareAndDispatchTask ci-dessus, .catch jamais laisse remonter au
    // process) : c'est attemptIntegrations elle-meme qui, une fois
    // l'integration reellement conclue (integree ou definitivement en
    // echec), redeclenche scheduleReadyTasks/maybeFinishRun pour les taches
    // dependantes eventuellement debloquees. Un run sans aucune tache
    // mutative isolee candidate (quasi-totalite des tests existants, faux
    // worktreeService compris) ne declenche jamais le moindre appel Git ici
    // — voir canIntegrateTask.
    attemptIntegrations(run.id).catch((err) => {
      logDebug("error", `[Equipe] Integration automatique (run ${run.id}) : erreur inattendue (${err.message}).`);
    });
  }

  function maybeFinishRun(runId) {
    const run = findRun(runId);
    if (!run || run.status !== "executing") return;
    const tasks = tasksForRun(runId);

    // Du travail progresse encore (une tache va bientot etre executee ou
    // est en train de l'etre) : rien a decider pour l'instant, quel que
    // soit l'etat des autres taches.
    const active = tasks.filter((t) => t.status === "ready" || t.status === "working" || t.status === "review");
    if (active.length) return;

    // P1.5C2 : une integration encore possible (awaiting_integration/
    // integrating, voir hasPendingIntegration) pour une tache DEJA
    // "completed" est, elle aussi, du travail qui progresse encore — sans
    // ce controle, le run pourrait conclure "done"/"failed" alors qu'un
    // commit worktree/cherry-pick reel est encore en vol (voir
    // attemptIntegrations), ce qui laisserait ce travail Git sans personne
    // pour le surveiller ensuite (grave pour la reprise apres redemarrage,
    // voir hasPendingIntegration/reconcileIntegrationAfterRestart). Rejouee
    // par attemptIntegrations elle-meme une fois l'integration reellement
    // conclue (integree ou definitivement en echec) — jamais une seconde
    // logique de conclusion ici.
    if (tasks.some((t) => hasPendingIntegration(run, t))) return;

    // Plus rien ne progresse : verifie si une ou plusieurs taches sont
    // DEFINITIVEMENT coincees (ne se resoudront jamais sans intervention).
    // "blocked" ne quitte jamais cet etat tout seul (voir taskManager.js,
    // computeReadyTasks) ; un "pending" dont une dependance a echoue pour
    // de bon ne deviendra jamais "ready" (dependenciesSatisfied). Sans ce
    // controle, le run resterait "executing" indefiniment — voir le plan,
    // section 6 (trou pre-existant en P0 que P1.1 corrige au passage).
    const tasksById = new Map(tasks.map((t) => [t.id, t]));
    // P1.5C2 : une tache bloquee PRECISEMENT pour "dependency_awaiting_integration"
    // (voir blockTaskForReason/prepareAndDispatchTask) n'est PAS un blocage
    // definitif — c'est un blocage TRANSITOIRE tant qu'une integration
    // legitime peut encore progresser : attemptIntegrations (deja
    // declenchee par l'achevement de la tache mutative dont celle-ci
    // depend, voir la fin d'executeTask) va soit l'integrer reellement (ce
    // qui debloque cette tache via unblockIntegrationDependents et relance
    // maybeFinishRun elle-meme), soit echouer DEFINITIVEMENT — et dans ce
    // dernier cas, c'est attemptIntegrations elle-meme qui appelle
    // escalateToHumanReview (voir integration_human_review/integration_failed/
    // integration_conflict), jamais cette heuristique generique. Exclue
    // ici, elle tombe dans le controle UNFINISHED_TASK_STATUSES ci-dessous
    // (qui inclut deja "blocked") : le run attend simplement, sans conclure
    // ni escalader a tort — voir le diagnostic P1.5C (audit C1).
    const stuckBlocked = tasks.filter(
      (t) => t.status === "blocked" && !(t.result && t.result.blockedReason === "dependency_awaiting_integration")
    );
    const stuckPending = tasks.filter(
      (t) => t.status === "pending" && taskManager.hasUnsatisfiableDependency(t, tasksById)
    );
    if (stuckBlocked.length || stuckPending.length) {
      const reason = stuckBlocked.length
        ? `${stuckBlocked.length} tache(s) bloquee(s) sans possibilite de reprise automatique.`
        : `${stuckPending.length} tache(s) en attente d'une dependance definitivement en echec.`;
      escalateToHumanReview(run, reason);
      return;
    }

    if (tasks.some((t) => UNFINISHED_TASK_STATUSES.includes(t.status))) return;

    // Un echec QA remplace par un cycle de remediation reussi (voir
    // attemptRemediation) ne doit plus peser sur le verdict final du run —
    // la tache elle-meme reste "failed" pour l'historique, mais ce n'est
    // plus, seule, une raison de conclure le run en echec.
    const anyFailed = tasks.some((t) => t.status === "failed" && !(t.result && t.result.supersededByRemediation));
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
    if (run.status === "done" && autoCleanupWorktrees) {
      cleanupIntegratedWorktrees(run).catch((err) => {
        logDebug("error", `Nettoyage des worktrees du run ${runId} : ${err && err.message ? err.message : err}`);
      });
    }
  }

  // P1.5D (nettoyage) : supprime le DOSSIER des worktrees dont tout le
  // travail est deja integre dans le depot principal, une fois le run
  // termine avec succes ("done" uniquement -- jamais failed/stopped/revue
  // humaine, ou le worktree peut encore servir a un diagnostic/retry).
  // Garanties :
  //  - seuls les worktrees dont AU MOINS une tache est "integrated" et
  //    AUCUNE tache n'a un autre statut d'integration que integrated/none
  //    (une remediation garde "none", voir integrationOwnerTaskId) ;
  //  - worktreeService.removeWorktree : confinement sous la racine,
  //    worktree enregistre par Git, garde d'attributs, `git worktree remove`
  //    SANS --force (Git refuse un worktree sale : rien n'est jamais perdu) ;
  //  - la BRANCHE est conservee : le commit d'origine reste recuperable.
  // Un echec est journalise et laisse le worktree en place, jamais retente
  // de force.
  // requireIntegrated=false (run "stopped" uniquement, voir
  // cleanupRunWorktrees) : un run arrete ne peut plus etre repris
  // (retryTask/resumeRun le refusent), son worktree ne servira donc plus a
  // l'orchestrateur. Le travail reste protege par les MEMES garanties : Git
  // refuse un worktree sale, et la branche (avec tout commit deja fait) est
  // conservee.
  async function cleanupIntegratedWorktrees(run, { requireIntegrated = true } = {}) {
    const resolved = projectContext.resolveRunProjectContext(run);
    if (!resolved.ok) return { removed: [], skipped: [] };
    const projectDir = resolved.context.root;
    const byPath = new Map();
    for (const task of tasksForRun(run.id)) {
      if (!task.worktreePath || task.worktreeRemovedAt) continue;
      if (!byPath.has(task.worktreePath)) byPath.set(task.worktreePath, []);
      byPath.get(task.worktreePath).push(task);
    }
    const removed = [];
    const skipped = [];
    for (const [worktreePath, tasks] of byPath) {
      const anyIntegrated = tasks.some((t) => t.integrationStatus === "integrated");
      const allSettled = tasks.every((t) => t.integrationStatus === "integrated" || !t.integrationStatus || t.integrationStatus === "none");
      if (requireIntegrated && (!anyIntegrated || !allSettled)) {
        skipped.push({ worktreePath, code: "NOT_FULLY_INTEGRATED" });
        continue;
      }
      const res = await worktreeService.removeWorktree({ projectDir, worktreePath, worktreesRoot });
      if (!res.ok) {
        skipped.push({ worktreePath, code: res.code });
        decisions.logEvent(run.id, "worktree_cleanup_skipped", { worktreePath, code: res.code });
        continue;
      }
      const at = new Date().toISOString();
      for (const t of tasks) t.worktreeRemovedAt = at;
      removed.push(worktreePath);
      decisions.logEvent(run.id, "worktree_cleaned", { worktreePath, taskIds: tasks.map((t) => t.id) });
    }
    if (removed.length) {
      logDebug("info", `${removed.length} worktree(s) integre(s) supprime(s) pour le run ${run.id} (branches conservees).`);
      persistNow();
    }
    return { removed, skipped };
  }

  // P1.1 — Point de sortie unique pour tout cas ou l'orchestrateur ne peut
  // pas continuer seul en toute confiance (plafond de cycles de
  // remediation atteint, perimetre de correction non resoluble, tache de
  // correction definitivement coincee...). Toujours accompagne d'une
  // raison EXPLICITE, journalisee comme decision ET comme evenement —
  // jamais une transition silencieuse. Idempotent : sans effet sur un run
  // deja termine/arrete/en revue.
  // SEC-P0.6A : `force` (jamais utilise par un appelant existant — tous
  // continuent sans ce 3e argument, comportement identique) permet a
  // applyStateValidation ci-dessous d'escalader un run dont le CHAMP status
  // lui-meme est invalide/inconnu (donc absent de ACTIVE_RUN_STATUSES par
  // construction) : sans ce contournement explicite, un run structurellement
  // invalide resterait bloque dans un statut illisible au lieu d'etre
  // clairement marque needs_human_review.
  function escalateToHumanReview(run, reason, { force = false } = {}) {
    if (!force && !ACTIVE_RUN_STATUSES.includes(run.status)) return;
    run.status = "needs_human_review";
    run.completedAt = new Date().toISOString();
    for (const agent of agentsForRun(run.id)) {
      if (agent.status !== "stopped" && agent.status !== "error") agentModel.disableAgent(agent);
    }
    decisions.logEvent(run.id, "run_needs_human_review", { reason });
    decisions.logDecision(run.id, `Revue humaine requise : ${reason}`, "run_needs_human_review");
    broadcast({ type: "team-status", runId: run.id, status: "needs_human_review" });
    persistNow();
  }

  // P1.1 — Politique DELIBEREMENT conservatrice (voir le plan, section 3) :
  // jamais de correction partielle, jamais d'agent invente par defaut. Des
  // qu'UNE SEULE issue n'a pas un perimetre ENTIEREMENT resoluble (aucun
  // fichier liste, ou un fichier sans proprietaire connu dans ce run), la
  // fonction refuse EN BLOC — aucune tache de correction n'est creee pour
  // AUCUNE des issues du verdict, meme celles qui auraient un proprietaire
  // clair. Fonction pure : ne mute rien, ne cree rien.
  function resolveIssueOwnership(issues, fileOwnership) {
    const groupsByAgent = new Map(); // agentId -> { agentId, files: Set, issueIds: Set, descriptions: [] }
    for (const issue of issues) {
      if (!issue.files.length) {
        return {
          ok: false,
          reason: `L'issue "${issue.id}" ne liste aucun fichier : aucun perimetre verifiable pour une correction automatique.`,
        };
      }
      for (const file of issue.files) {
        const ownerAgentId = fileOwnership.get(file);
        if (!ownerAgentId) {
          return {
            ok: false,
            reason: `Le fichier "${file}" (issue "${issue.id}") n'a aucun proprietaire connu dans ce run : correction refusee.`,
          };
        }
        let group = groupsByAgent.get(ownerAgentId);
        if (!group) {
          group = { agentId: ownerAgentId, files: new Set(), issueIds: new Set(), descriptions: [] };
          groupsByAgent.set(ownerAgentId, group);
        }
        group.files.add(file);
        group.issueIds.add(issue.id);
        if (!group.descriptions.includes(issue.description)) group.descriptions.push(issue.description);
      }
    }
    const groups = [...groupsByAgent.values()].map((g) => ({
      agentId: g.agentId,
      files: [...g.files],
      issueIds: [...g.issueIds],
      description: g.descriptions.join(" ; "),
    }));
    return { ok: true, groups };
  }

  // P1.2 — Determine, pour un lot d'issues DEJA validees (chaque fichier a
  // un proprietaire connu, voir resolveIssueOwnership ci-dessus), quel
  // agent doit corriger EN PREMIER quand une meme issue couvre plusieurs
  // agents : l'"owner" est le proprietaire du PREMIER fichier liste dans
  // issue.files — un pur mecanisme d'ordonnancement DETERMINISTE, jamais
  // une autorite architecturale sur le contrat (voir le plan). Politique
  // fail-closed symetrique a resolveIssueOwnership : au premier conflit
  // d'ordre detecte (deux issues qui imposent un ordre contradictoire
  // entre les deux memes agents, ce qui creerait un cycle), la fonction
  // s'arrete et ne renvoie AUCUN graphe partiel — a l'appelant d'annuler
  // tout le lot plutot que de risquer un deadlock silencieux (deux taches
  // qui s'attendraient mutuellement, jamais "failed" donc jamais detectees
  // par hasUnsatisfiableDependency, le run resterait "executing" pour
  // toujours). Fonction pure : ne cree, ne mute et ne dispatch rien.
  function computeOwnerFollowerDependencies(issues, fileOwnership) {
    const dependsOn = new Map(); // agentId -> Set<agentId> ("depend de")

    // Vrai si `target` est atteignable depuis `from` en suivant dependsOn
    // VERS L'AVANT (from depend de X, X depend de Y, ... est-ce que target
    // apparait ?). Ajouter l'arete follower->owner creerait un cycle SI ET
    // SEULEMENT SI owner depend deja, directement ou transitivement, de
    // follower — d'ou l'appel reachable(owner, follower) plus bas, jamais
    // l'inverse (un parcours partant de follower ne detecterait rien).
    function reachable(from, target, seen = new Set()) {
      if (from === target) return true;
      if (seen.has(from)) return false;
      seen.add(from);
      for (const next of dependsOn.get(from) || []) {
        if (reachable(next, target, seen)) return true;
      }
      return false;
    }

    for (const issue of issues) {
      const ownedAgents = [];
      for (const file of issue.files) {
        const agentId = fileOwnership.get(file);
        if (!ownedAgents.includes(agentId)) ownedAgents.push(agentId);
      }
      if (ownedAgents.length < 2) continue; // issue a un seul agent : rien a ordonner

      const owner = ownedAgents[0];
      for (const follower of ownedAgents.slice(1)) {
        if (reachable(owner, follower)) {
          return { ok: false, conflict: { issueId: issue.id, ownerAgentId: owner, followerAgentId: follower } };
        }
        if (!dependsOn.has(follower)) dependsOn.set(follower, new Set());
        dependsOn.get(follower).add(owner);
      }
    }

    return { ok: true, dependsOn };
  }

  // P1.5C2-R — section 2/10 : retrouve, pour un ENSEMBLE de fichiers a
  // corriger, la RACINE d'integration (jamais seulement "un worktree", voir
  // resolveIntegrationOwner) qui possede DEJA leur changement original —
  // jamais une supposition, uniquement le mapping REEL fichier -> tache
  // mutative deja executee dans ce run (meme source de verite que
  // fileOwnership ci-dessus, mais indexee sur la racine d'integration
  // plutot que sur l'agent), chaque tache candidate etant elle-meme
  // RESOLUE vers sa propre racine (jamais son seul worktreePath brut — une
  // tache de correction PRECEDENTE candidate ici doit remonter jusqu'a la
  // MEME racine que l'originale, jamais devenir sa propre racine
  // independante). Un fichier peut apparaitre dans plusieurs taches
  // mutatives successives (create initiale + correction(s) precedente(s)) :
  // toutes doivent resoudre vers la MEME racine unique, jamais une
  // supposition de "toujours le meme worktree" sans re-verification a
  // chaque appel (voir resolveIntegrationOwner, qui re-valide integralement
  // a chaque lecture). Une VRAIE divergence (deux taches candidates
  // resolvent vers deux racines differentes, ou une resolution individuelle
  // echoue — cycle, racine d'un autre run, racine non mutative...) fait
  // echouer ok:false, jamais une resolution partielle/arbitraire. Fonction
  // PURE : ne mute rien, ne cree rien.
  function findIntegrationOwnerForFiles(run, files) {
    // Cle = chemin de worktree REEL de la racine resolue (jamais son seul
    // id de tache) : deux racines differentes qui pointeraient (cas
    // legacy/non isole, ex. test/teamService.test.js:makeFakeWorktreeService,
    // ou tout futur worktreeService qui ne cree pas reellement
    // d'environnement isole) vers le MEME chemin physique ne sont jamais
    // une ambiguite — juste plusieurs preuves du meme etat, exactement le
    // meme principe que resolveVerificationWorktreeSource/
    // dependsOnUnintegratedMutation ailleurs dans ce module. Un id de
    // tache different ne suffit donc jamais a lui seul a declarer une
    // divergence reelle.
    const ownersByPath = new Map();
    for (const t of tasksForRun(run.id)) {
      if (!taskManager.requiresFileVerification(t.taskType)) continue;
      if (!t.worktreePath) continue;
      if (!t.files.some((f) => files.includes(f))) continue;
      const resolution = resolveIntegrationOwner(run, t);
      if (!resolution.ok) return { ok: false, code: resolution.code };
      ownersByPath.set(path.resolve(resolution.owner.worktreePath), resolution.owner);
    }
    if (ownersByPath.size === 0) return { ok: true, owner: null };
    if (ownersByPath.size > 1) return { ok: false, code: "AMBIGUOUS_INTEGRATION_OWNER" };
    return { ok: true, owner: [...ownersByPath.values()][0] };
  }

  // P1.1 — Appelee UNIQUEMENT quand une tache verify/command vient de
  // terminer avec verdict="failed" ET issues[] non vide (voir executeTask).
  // La tache QA elle-meme reste "failed" (deja transitionnee par
  // l'appelant : elle a reellement echoue, ce n'est pas remis en cause) —
  // ce qui suit decide seulement si le RUN peut continuer avec une
  // correction ciblee ou doit s'arreter a une revue humaine.
  function attemptRemediation(run, qaTask, qaAgent, issues) {
    if (run.remediationCycles >= maxRemediationCycles) {
      escalateToHumanReview(
        run,
        `Plafond de ${maxRemediationCycles} cycle(s) de correction automatique atteint sans verdict QA "passed".`
      );
      return;
    }

    // Source de verite UNIQUE pour "qui a produit quoi" : les taches
    // create/modify DEJA EXECUTEES de ce run — jamais une supposition
    // basee sur le role, les permissions ou la disponibilite d'un agent.
    const fileOwnership = new Map();
    for (const t of tasksForRun(run.id)) {
      if (!taskManager.requiresFileVerification(t.taskType)) continue;
      for (const file of t.files) fileOwnership.set(file, t.assignedAgentId);
    }

    const resolution = resolveIssueOwnership(issues, fileOwnership);
    if (!resolution.ok) {
      // Perimetre non resoluble : AUCUNE tentative n'a ete faite, le
      // compteur de cycles n'est donc PAS incremente (voir le plan).
      escalateToHumanReview(run, resolution.reason);
      return;
    }

    // P1.2 — Valide l'ORDRE de correction AVANT de creer la moindre tache :
    // si une meme issue multi-agent impose un ordre owner/follower qui
    // entre en conflit avec celui d'une autre issue du meme lot (cycle),
    // TOUT le lot est abandonne — jamais de correction partielle sur un
    // perimetre dont l'ordre est ambigu, et le compteur de cycles n'est
    // pas incremente (aucune tentative reelle n'a eu lieu), exactement
    // comme pour un perimetre non resoluble ci-dessus.
    const ordering = computeOwnerFollowerDependencies(issues, fileOwnership);
    if (!ordering.ok) {
      const { issueId, ownerAgentId, followerAgentId } = ordering.conflict;
      decisions.logEvent(run.id, "remediation_order_conflict", { issueId, ownerAgentId, followerAgentId });
      escalateToHumanReview(
        run,
        `Ordre de correction ambigu entre les agents ${ownerAgentId} et ${followerAgentId} : deux issues imposent un ordre contradictoire (issue concernee : ${issueId}).`
      );
      return;
    }

    // P1.5C2-R (correction de l'audit C1, puis de l'audit C2) : une
    // correction doit TOUJOURS retravailler dans le worktree qui contient
    // DEJA le changement original a corriger, jamais dans un worktree neuf
    // cree a partir de la branche principale (qui ne contiendrait pas ce
    // changement — la QA re-verifierait alors un etat qui n'a jamais
    // existe) — ET elle ne doit JAMAIS devenir une deuxieme unite
    // d'integration independante pour ce meme worktree (voir
    // integrationOwnerTaskId/resolveIntegrationOwner/canIntegrateTask :
    // c'est la RACINE, jamais la correction, qui porte le statut
    // d'integration). Resolu pour la TOTALITE du lot avant de creer la
    // moindre tache de correction (meme politique fail-closed que
    // resolveIssueOwnership ci-dessus) : si les fichiers a corriger
    // resolvent vers plusieurs racines d'integration REELLEMENT distinctes
    // (ou qu'une resolution individuelle echoue — cycle, racine d'un autre
    // run...), aucun choix arbitraire n'est jamais fait — revue humaine,
    // aucune tache creee. Une seule racine (ou aucune, cas legacy/non
    // isole) : reutilisee pour TOUTES les taches de correction de ce cycle,
    // quel que soit l'agent qui les execute.
    const allIssueFiles = [...new Set(resolution.groups.flatMap((g) => g.files))];
    const ownerResolution = findIntegrationOwnerForFiles(run, allIssueFiles);
    if (!ownerResolution.ok) {
      decisions.logEvent(run.id, "remediation_worktree_ambiguous", { files: allIssueFiles, code: ownerResolution.code });
      escalateToHumanReview(
        run,
        `Remediation impossible : les fichiers a corriger (${allIssueFiles.join(", ")}) n'ont pas pu etre resolus vers une racine d'integration unique (${ownerResolution.code}) — aucun choix automatique, revue humaine requise.`
      );
      return;
    }

    const correctionTaskIds = [];
    const correctionTaskByAgent = new Map();
    const allFiles = [];
    for (const group of resolution.groups) {
      const correctionAgent = findAgent(group.agentId);
      const correctionTask = taskManager.createTask({
        title: `Corriger : ${group.description.slice(0, 80)}`,
        description: group.description,
        assignedAgentId: group.agentId,
        provider: correctionAgent.provider,
        taskType: "modify",
        files: group.files,
        runId: run.id,
      });
      if (ownerResolution.owner) {
        // Meme mecanisme que la revalidation deja faite par
        // prepareAndDispatchTask pour toute tache dont task.worktreePath
        // est deja pose (voir plus haut) : ce n'est PAS une creation, la
        // tache va REVALIDER ce worktree existant avant d'y etre
        // dispatchee, jamais en creer un second. integrationOwnerTaskId
        // pointe TOUJOURS directement vers la racine deja resolue (jamais
        // vers la tache "source" intermediaire si celle-ci etait
        // elle-meme une correction) : la chaine ne s'allonge jamais d'un
        // cycle a l'autre, elle reste plate (voir resolveIntegrationOwner).
        correctionTask.worktreePath = ownerResolution.owner.worktreePath;
        correctionTask.branchName = ownerResolution.owner.branchName;
        correctionTask.baseCommit = ownerResolution.owner.baseCommit;
        correctionTask.integrationOwnerTaskId = ownerResolution.owner.id;
      }
      state.tasks.push(correctionTask);
      correctionTaskIds.push(correctionTask.id);
      correctionTaskByAgent.set(group.agentId, correctionTask);
      allFiles.push(...group.files);
      decisions.logEvent(run.id, "remediation_task_created", {
        taskId: correctionTask.id,
        agentId: group.agentId,
        issueIds: group.issueIds,
        files: group.files,
        worktreePath: correctionTask.worktreePath,
        integrationOwnerTaskId: correctionTask.integrationOwnerTaskId,
      });
    }

    // P1.2 — Applique l'ordre owner->follower calcule ci-dessus : mutation
    // directe de "dependencies" (simple champ de donnees, deja lu a la
    // volee par taskManager.computeReadyTasks — pas de nouvelle primitive).
    // Les ids des taches owner sont tous connus a ce stade puisque la
    // boucle precedente les a TOUTES creees, quel que soit l'ordre des
    // groupes dans resolution.groups.
    for (const [agentId, task] of correctionTaskByAgent) {
      const owners = ordering.dependsOn.get(agentId);
      if (!owners || !owners.size) continue;
      task.dependencies = [...owners].map((ownerAgentId) => correctionTaskByAgent.get(ownerAgentId).id);
    }

    const retryTask = taskManager.createTask({
      title: `Re-verification QA (cycle ${run.remediationCycles + 1})`,
      description: `Rejoue la verification apres correction des problemes suivants : ${issues
        .map((i) => i.description)
        .join(" ; ")}`,
      assignedAgentId: qaAgent.id,
      provider: qaAgent.provider,
      taskType: qaTask.taskType, // preserve verify/command, jamais suppose
      files: [...new Set(allFiles)],
      dependencies: correctionTaskIds,
      runId: run.id,
      // QA Guard 2 : la re-verification doit reprouver EXACTEMENT les memes
      // criteres que la tache QA d'origine (jamais un sous-ensemble limite
      // aux issues corrigees) — sans ce transfert explicite, une tache creee
      // via taskManager.createTask() repartirait avec acceptanceCriteria:[]
      // et perdrait silencieusement toute exigence de couverture au premier
      // cycle de remediation. Voir le diagnostic ("survie aux QA retries").
      acceptanceCriteria: qaTask.acceptanceCriteria,
    });
    state.tasks.push(retryTask);

    // La tache QA reste honnetement "failed" (historique complet preserve —
    // voir le plan, section 1), mais une re-verification est desormais
    // programmee pour la remplacer : sans ce marqueur, maybeFinishRun
    // continuerait a voir CETTE tache "failed" et a conclure le run en echec
    // meme apres un retry QA reussi. Un simple champ informatif dans
    // "result" (deja une structure libre), jamais un nouveau statut ni une
    // nouvelle transition dans la machine a etats.
    if (qaTask.result) qaTask.result.supersededByRemediation = true;

    run.remediationCycles += 1;
    decisions.logDecision(
      run.id,
      `Remediation automatique (cycle ${run.remediationCycles}/${maxRemediationCycles}) : ${correctionTaskIds.length} tache(s) de correction creee(s), re-verification programmee.`,
      "remediation_cycle_started"
    );
    broadcast({ type: "task-update", runId: run.id, task: retryTask });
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
  // Agrege le usage par tache (voir executeTask) par provider, pour tout le
  // run d'un coup — une tache sans usage encore mesure (jamais executee, ou
  // deps de tracking non injectees) contribue simplement 0, jamais invente.
  function runUsage(tasks) {
    const usage = { claude: emptyUsage("claude"), codex: emptyUsage("codex") };
    for (const task of tasks) {
      // P1.4 : task.usageByProvider (additif, voir taskManager.createTask et
      // executeTask) attribue correctement l'usage meme si un failover a
      // change task.provider en cours de route — prefere des qu'il existe.
      // task.usage (forme historique, une seule tranche) n'est PLUS lu ici
      // que pour un run persiste AVANT P1.4, qui n'a jamais ce champ : aucune
      // migration de donnees, le repli reproduit exactement le comportement
      // d'avant P1.4 pour ces vieux runs.
      if (task.usageByProvider) {
        for (const provider of ["claude", "codex"]) {
          const bucket = task.usageByProvider[provider];
          if (!bucket) continue;
          for (const key of Object.keys(usage[provider])) {
            usage[provider][key] += bucket[key] || 0;
          }
        }
        continue;
      }
      if (!task.usage || (task.provider !== "claude" && task.provider !== "codex")) continue;
      for (const key of Object.keys(usage[task.provider])) {
        usage[task.provider][key] += task.usage[key] || 0;
      }
    }
    return usage;
  }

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
      usage: run ? runUsage(tasks) : null,
    };
  }

  // --- P1.3 : historique read-only des runs termines/interrompus -----------
  // Jamais de mutation ici : ces deux fonctions ne font que lire state.* et
  // agreger via les memes helpers purs que getState() (runUsage,
  // tasksForRun, agentsForRun) — aucun appel a scheduleReadyTasks,
  // maybeFinishRun ou une quelconque transition. Un run deja termine relu
  // via l'historique reste strictement inchange.
  function currentProjectId() {
    const dir = getProjectDir();
    try {
      return dir ? projectIdFor(dir) : null;
    } catch {
      return null;
    }
  }

  // Une valeur absente (vieux run cree avant l'ajout d'un champ, ex.
  // remediationCycles avant P1.2) reste null : jamais une valeur inventee
  // (0, "", etc.) a sa place.
  function runDuration(run) {
    if (!run.startedAt || !run.completedAt) return null;
    const start = Date.parse(run.startedAt);
    const end = Date.parse(run.completedAt);
    if (Number.isNaN(start) || Number.isNaN(end)) return null;
    return end - start; // millisecondes ; le formatage est un choix d'UI, pas de cette couche
  }

  function normalizedRemediationCycles(run) {
    return typeof run.remediationCycles === "number" ? run.remediationCycles : null;
  }

  function runSummary(run) {
    const agents = agentsForRun(run.id);
    const tasks = tasksForRun(run.id);
    const taskCounts = { completed: 0, failed: 0, blocked: 0 };
    for (const t of tasks) {
      if (t.status === "completed") taskCounts.completed++;
      else if (t.status === "failed") taskCounts.failed++;
      else if (t.status === "blocked") taskCounts.blocked++;
    }
    return {
      runId: run.id,
      goal: run.goal,
      status: run.status,
      startedAt: run.startedAt,
      completedAt: run.completedAt,
      duration: runDuration(run),
      agentCount: agents.length,
      providers: [...new Set(agents.map((a) => a.provider))],
      taskCounts,
      usage: runUsage(tasks),
      remediationCycles: normalizedRemediationCycles(run),
    };
  }

  // Tri du plus recent au plus ancien : completedAt est toujours pose des
  // qu'un run atteint un des TERMINAL_RUN_STATUSES (escalateToHumanReview,
  // interruptRun, conclusion done/failed le posent tous) — jamais besoin de
  // repli sur createdAt pour un run deja filtre comme terminal ci-dessous.
  function getHistory() {
    const projectId = currentProjectId();
    if (!projectId) return [];
    return state.runs
      .filter((r) => r.projectId === projectId && TERMINAL_RUN_STATUSES.includes(r.status))
      .sort((a, b) => (a.completedAt < b.completedAt ? 1 : -1))
      .map(runSummary);
  }

  // Un run d'un AUTRE projet est traite EXACTEMENT comme un run inconnu
  // (meme code RUN_NOT_FOUND) : jamais de fuite cross-projet, meme pour
  // confirmer qu'un runId existe ailleurs.
  // Nettoyage MANUEL (depuis l'Historique) des worktrees d'un run du projet
  // courant — memes garanties que le nettoyage automatique (voir
  // cleanupIntegratedWorktrees). "done" : worktrees integres uniquement.
  // "stopped" : tout worktree propre (run non reprenable). Jamais pour un run
  // failed/en revue : le worktree peut encore servir a une reprise.
  async function cleanupRunWorktrees(runId) {
    const run = findRun(runId);
    if (!run || run.projectId !== currentProjectId() || !TERMINAL_RUN_STATUSES.includes(run.status)) {
      throw apiError("RUN_NOT_FOUND", "Ce run n'existe pas (ou plus) pour ce projet.");
    }
    // "failed"/"needs_human_review" restent EXCLUS : retryTask/resumeRun
    // peuvent encore reutiliser leurs worktrees (y compris une tache de
    // remediation qui reprend le worktree de sa racine).
    if (run.status === "done") return cleanupIntegratedWorktrees(run);
    if (run.status === "stopped") return cleanupIntegratedWorktrees(run, { requireIntegrated: false });
    throw apiError(
      "RUN_NOT_DONE",
      "Seuls les worktrees d'un run termine avec succes ou arrete peuvent etre nettoyes (un run en echec ou en revue peut encore etre repris)."
    );
  }

  // Integration GitHub, brique 2 : trace PERSISTEE de la PR ouverte pour un
  // run "done" du projet courant (voir orchestrator/githubPublish.js). Rend
  // la publication idempotente (l'apercu suivant renvoie cette PR au lieu
  // d'en proposer une seconde). Seuls des champs valides sont conserves.
  function recordGithubPublication(runId, { url, branch, head } = {}) {
    const run = findRun(runId);
    if (!run || run.projectId !== currentProjectId() || run.status !== "done") {
      throw apiError("RUN_NOT_FOUND", "Ce run n'existe pas (ou plus) pour ce projet.");
    }
    if (typeof url !== "string" || !/^https:\/\/github\.com\/[A-Za-z0-9-]+\/[A-Za-z0-9._-]+\/pull\/\d+$/.test(url)) {
      throw apiError("INVALID_PUBLICATION", "URL de Pull Request invalide.");
    }
    run.githubPublication = {
      url,
      branch: typeof branch === "string" ? branch.slice(0, 200) : null,
      head: typeof head === "string" && /^[0-9a-f]{40}$/.test(head) ? head : null,
      at: new Date().toISOString(),
    };
    decisions.logEvent(run.id, "github_pr_opened", { url, branch: run.githubPublication.branch });
    persistNow();
    return run.githubPublication;
  }

  function getRunDetail(runId) {
    const run = findRun(runId);
    // Un run "planning"/"executing" est traite EXACTEMENT comme un run
    // absent (meme code, meme message) : l'historique ne represente QUE des
    // runs termines/interrompus (voir TERMINAL_RUN_STATUSES et getHistory
    // ci-dessus), jamais l'etat live d'un run encore actif — sinon cet
    // endpoint read-only exposerait des donnees en cours de modification
    // par le reste de l'app (executeTask, scheduleReadyTasks...).
    if (!run || run.projectId !== currentProjectId() || !TERMINAL_RUN_STATUSES.includes(run.status)) {
      throw apiError("RUN_NOT_FOUND", "Ce run n'existe pas (ou plus) pour ce projet.");
    }
    const tasks = tasksForRun(runId);
    return {
      run,
      agents: agentsForRun(runId),
      tasks,
      decisions: decisions.getEvents(runId),
      usage: runUsage(tasks),
      // Reports (voir orchestrator/reportService.js) a besoin de la duree
      // exactement comme runSummary() ci-dessus : meme calcul null-safe,
      // jamais reimplemente ailleurs.
      duration: runDuration(run),
      remediationCycles: normalizedRemediationCycles(run),
    };
  }

  // --- HIST-V1C : Timeline persistee d'UN projet, pas necessairement le ----
  // projet actif (jamais currentProjectId() — a la difference de
  // getHistory()/getRunDetail() ci-dessus, qui restent volontairement bornes
  // au projet courant). La donnee sous-jacente (state.runs,
  // decisions.getEvents()) n'a jamais ete scopee au projet courant au niveau
  // du STOCKAGE — seules ces deux fonctions choisissaient de filtrer sur
  // currentProjectId(). getProjectTimeline accepte donc un `projectId`
  // EXPLICITE, pour n'importe quel projet CONNU (registre OU au moins un
  // run), pas seulement celui actuellement ouvert.
  //
  // ISOLATION : reutilise EXCLUSIVEMENT eventAttribution.resolveEventProjectId
  // (meme autorite d'attribution que la retention, voir
  // decisions.configureRetention plus haut) — jamais une deuxieme regle qui
  // pourrait diverger. Le filtre `resolveEventProjectId(...) === projectId`
  // exclut STRUCTURELLEMENT System et tout evenement non-attribuable (les
  // deux resolvent vers null, qui n'egale jamais un projectId reel) — ce
  // n'est jamais un cas particulier code a part.
  //
  // ORDRE : decisions.js est append-only par construction (voir son entete)
  // — la liste isolee est donc DEJA dans l'ordre physique/chronologique.
  // "Plus recent d'abord" est un .reverse() de CET ordre, JAMAIS un tri sur
  // `event.time` : deux evenements a horodatage identique ou non-monotone
  // (collision possible de Date.now() sous forte frequence) conservent ainsi
  // TOUJOURS le meme ordre relatif que celui dans lequel logEvent les a
  // reellement recus — exactement la meme autorite que
  // decisionsRetention.computeEviction ("seule la position dans le tableau
  // recu compte, jamais event.time"). Le curseur resout sa position dans CE
  // MEME tableau .reverse() par recherche d'`id` — jamais par time, jamais
  // par index de page precedente, jamais par un chemin (voir
  // timelineCursor.js et la resolution ci-dessous).
  const PROJECT_ID_FORMAT = /^[0-9a-f]{16}$/i;

  // "Connu" = present dans le registre (voir projectRegistry.js) OU au moins
  // un run lui appartient deja dans state.runs — les deux sont verifies car
  // aucune relation stricte n'existe entre eux (un projet peut avoir des
  // runs sans jamais avoir ete enregistre via registerProjectOpen, voir son
  // entete : "aucune exigence d'appartenance ni de joignabilite du dossier
  // projet pour attribuer un evenement historique").
  function isKnownProject(projectId) {
    if (projectRegistry.findProject(state.projects, projectId)) return true;
    return state.runs.some((r) => r && r.projectId === projectId);
  }

  // Un `kind` filtre soit sur event.type directement, soit (pour un
  // evenement "decision") sur payload.category — meme distinction que
  // eventAttribution.eventKey, rendue explicite ici plutot que fusionnee.
  // Repetable : matche des qu'UN SEUL des kinds demandes correspond.
  function timelineEventMatchesKind(event, kinds) {
    if (!kinds.length) return true;
    for (const kind of kinds) {
      if (event.type === kind) return true;
      if (event.type === "decision" && event.payload && event.payload.category === kind) return true;
    }
    return false;
  }

  // Forme STABLE, independante de la langue de l'interface (voir HIST-V1C
  // FINAL DESIGN) : `kind` = event.type tel quel ; `category` seulement
  // present pour un evenement "decision" qui en porte une — jamais fusionne,
  // jamais invente pour un evenement qui n'en a pas. `payload` jamais
  // filtre/resume, transmis tel quel (memes garanties que
  // getRunDetail().decisions aujourd'hui).
  function shapeTimelineEvent(event) {
    const shaped = { id: event.id, runId: event.runId, time: event.time, kind: event.type, payload: event.payload };
    if (event.type === "decision" && event.payload && typeof event.payload.category === "string") {
      shaped.category = event.payload.category;
    }
    return shaped;
  }

  function getProjectTimeline(projectId, options = {}) {
    if (typeof projectId !== "string" || !PROJECT_ID_FORMAT.test(projectId)) {
      throw apiError("INVALID_PROJECT_ID", "projectId invalide : doit etre exactement 16 caracteres hexadecimaux.");
    }
    if (!isKnownProject(projectId)) {
      throw apiError("PROJECT_NOT_FOUND", "Ce projet est inconnu (jamais ouvert, aucun run associe).");
    }

    // limit : 50 par defaut, [1,200] sinon rejet explicite — jamais un clamp
    // silencieux (meme philosophie que decisions.configureRetention, qui
    // refuse deja une config mal formee plutot que de deviner une valeur a
    // sa place).
    let limit = 50;
    if (options.limit !== undefined) {
      const n = typeof options.limit === "string" ? Number(options.limit) : options.limit;
      if (!Number.isInteger(n) || n < 1 || n > 200) {
        throw apiError("INVALID_LIMIT", "limit doit etre un entier entre 1 et 200.");
      }
      limit = n;
    }

    const kinds = (Array.isArray(options.kind) ? options.kind : options.kind !== undefined ? [options.kind] : []).filter(
      (k) => typeof k === "string" && k
    );
    const runIdFilter = typeof options.runId === "string" && options.runId ? options.runId : null;

    // since/until : bornes ISO 8601 optionnelles sur event.time — un filtre
    // d'AFFICHAGE supplementaire seulement, jamais une autorite de
    // retention/attribution (celles-ci restent exclusivement
    // resolveEventProjectId + l'ordre physique du tableau, entierement
    // inchangees par ce filtre). Mal forme -> rejet explicite, jamais une
    // plage silencieusement ignoree.
    let sinceMs = null;
    let untilMs = null;
    if (options.since !== undefined) {
      const parsed = Date.parse(options.since);
      if (Number.isNaN(parsed)) throw apiError("INVALID_DATE_RANGE", "since doit etre une date ISO 8601 valide.");
      sinceMs = parsed;
    }
    if (options.until !== undefined) {
      const parsed = Date.parse(options.until);
      if (Number.isNaN(parsed)) throw apiError("INVALID_DATE_RANGE", "until doit etre une date ISO 8601 valide.");
      untilMs = parsed;
    }
    if (sinceMs !== null && untilMs !== null && sinceMs > untilMs) {
      throw apiError("INVALID_DATE_RANGE", "since doit etre anterieur ou egal a until.");
    }

    // ISOLATION : unique autorite d'attribution, identique a la retention.
    const isolated = decisions
      .getEvents()
      .filter((event) => eventAttribution.resolveEventProjectId(event, state.runs) === projectId);

    const filtered = isolated.filter((event) => {
      if (!timelineEventMatchesKind(event, kinds)) return false;
      if (runIdFilter !== null && event.runId !== runIdFilter) return false;
      if (sinceMs !== null && event.time < sinceMs) return false;
      if (untilMs !== null && event.time > untilMs) return false;
      return true;
    });

    // "Plus recent d'abord" = .reverse() de l'ordre physique/append-only —
    // JAMAIS un .sort() sur event.time (voir l'entete ci-dessus).
    const ordered = filtered.slice().reverse();

    let startIndex = 0;
    if (options.cursor !== undefined) {
      const decoded = timelineCursor.decodeCursor(options.cursor);
      if (!decoded) {
        throw apiError("INVALID_CURSOR", "Le curseur fourni est illisible ou mal forme.");
      }
      // Resolution UNIQUEMENT dans `ordered`, deja isole a `projectId` (et
      // deja filtre par kind/runId/since/until) : un id evince par la
      // retention, un id invente, ou un id d'un AUTRE projet produisent
      // EXACTEMENT la meme reponse — jamais de distinction (indemontrable
      // avec les donnees existantes, voir HIST-V1C FINAL DESIGN section 1).
      // Chercher dans le journal NON isole revelerait qu'un id existe
      // ailleurs — une fuite d'isolation — d'ou la recherche exclusivement
      // dans `ordered`.
      const idx = ordered.findIndex((event) => event.id === decoded.id);
      if (idx === -1) {
        throw apiError("CURSOR_EXPIRED", "Ce curseur ne correspond plus a une position connue pour ce projet.");
      }
      startIndex = idx + 1;
    }

    const page = ordered.slice(startIndex, startIndex + limit);
    const hasMore = startIndex + limit < ordered.length;
    const nextCursor = hasMore ? timelineCursor.encodeCursor(page[page.length - 1].id) : null;

    const retentionEntry =
      state.decisionsRetention && state.decisionsRetention.perProject ? state.decisionsRetention.perProject[projectId] : null;
    const evictedCount = retentionEntry && Number.isInteger(retentionEntry.evictedCount) ? retentionEntry.evictedCount : 0;

    return {
      projectId,
      events: page.map(shapeTimelineEvent),
      pageInfo: { nextCursor, hasMore, limit },
      retention: { evictedCount },
    };
  }

  // HIST-V2B : forme PUBLIQUE d'un enregistrement projectMilestones[] --
  // whitelist EXPLICITE champ par champ (jamais un spread brut de
  // l'enregistrement persiste), meme discipline que shapeTimelineEvent
  // ci-dessus. Aucun champ filesystem n'existe sur ce schema (rien a
  // retirer pour cette raison), mais l'enumeration explicite protege quand
  // meme contre une fuite future si le schema interne gagnait un jour un
  // champ purement interne.
  function shapeMilestone(m) {
    const { id, sourceEntryId, projectId, date, time, category, title, commit, description, status, source, createdAt, updatedAt } = m;
    return { id, sourceEntryId, projectId, date, time, category, title, commit, description, status, source, createdAt, updatedAt };
  }

  // HIST-V2B — Milestones persistes d'UN projet (creation, grandes etapes,
  // jalons historiques -- voir orchestrator/projectMilestones.js), lecture
  // seule, jamais paginee (ensemble petit et cure, voir HIST-V2 FINAL DESIGN
  // FIX2). Reutilise EXACTEMENT isKnownProject ci-dessus -- state.projects[]
  // et state.runs[] restent l'unique autorite de "projet connu" ; un
  // projectId qui n'existe QUE dans state.projectMilestones[] (jamais dans
  // projects[]/runs[]) reste PROJECT_NOT_FOUND, jamais une deuxieme
  // definition de projet connu, jamais projectMilestones[] promu au rang
  // d'autorite.
  //
  // Pipeline : isolation stricte par projectId (projectMilestonesModule.
  // filterByProjectId, meme garantie d'isolation que resolveEventProjectId
  // pour V1C) -> exclusion des enregistrements malformes
  // (projectMilestonesModule.validateMilestone, defense en profondeur contre
  // un state.json corrompu/edite a la main) -> tri chronologique
  // deterministe (projectMilestonesModule.sortMilestones, autorite
  // INDEPENDANTE de l'ordre physique qui fait foi pour V1C -- jamais un
  // .sort(time) sur decisions[], jamais touche ici) -> shaping public
  // explicite (shapeMilestone ci-dessus).
  function getProjectMilestones(projectId) {
    if (typeof projectId !== "string" || !PROJECT_ID_FORMAT.test(projectId)) {
      throw apiError("INVALID_PROJECT_ID", "projectId invalide : doit etre exactement 16 caracteres hexadecimaux.");
    }
    if (!isKnownProject(projectId)) {
      throw apiError("PROJECT_NOT_FOUND", "Ce projet est inconnu (jamais ouvert, aucun run associe).");
    }

    const isolated = projectMilestonesModule.filterByProjectId(state.projectMilestones, projectId);
    const valid = isolated.filter((m) => projectMilestonesModule.validateMilestone(m).ok);
    const ordered = projectMilestonesModule.sortMilestones(valid);

    return { projectId, milestones: ordered.map(shapeMilestone) };
  }

  // --- Historique des conversations (Etape 1) --------------------------------
  // Metadonnees dans state.conversations[] (voir orchestrator/conversations.js),
  // transcript complet dans un fichier separe par conversation (voir
  // orchestrator/conversationStore.js — raison detaillee dans ce module).
  // Reutilise EXACTEMENT isKnownProject ci-dessus, meme garde que
  // getProjectMilestones/getProjectTimeline : un projectId qui n'existe QUE
  // dans state.conversations[] reste PROJECT_NOT_FOUND, jamais une deuxieme
  // definition de "projet connu".

  function conversationsBaseDir() {
    return conversationsDir || conversationStore.DEFAULT_CONVERSATIONS_DIR;
  }

  function transcriptPathFor(projectId, conversationId) {
    return conversationStore.conversationFilePath(conversationsBaseDir(), projectId, conversationId);
  }

  // Whitelist EXPLICITE, jamais un spread brut — meme discipline que
  // shapeMilestone ci-dessus. Ne porte jamais le transcript (turns[]) : la
  // liste et la creation restent volontairement legeres, seule une lecture
  // explicite d'UNE conversation (getConversation) le charge.
  function shapeConversation(c) {
    const { id, projectId, agent, title, createdAt, updatedAt, turnCount, claudeSessionId, codexSessionId } = c;
    return { id, projectId, agent, title, createdAt, updatedAt, turnCount, claudeSessionId, codexSessionId };
  }

  // Isolation stricte : cherche par (projectId, id) ensemble, jamais par id
  // seul — un conversationId qui existe mais appartient a un AUTRE projet ne
  // doit jamais etre trouvable via ce projectId (meme garantie que
  // resolveEventProjectId pour V1C, worktreeTrust pour les worktrees).
  function findConversationRecord(projectId, conversationId) {
    return state.conversations.find((c) => c && c.projectId === projectId && c.id === conversationId) || null;
  }

  function assertKnownProjectId(projectId) {
    if (typeof projectId !== "string" || !PROJECT_ID_FORMAT.test(projectId)) {
      throw apiError("INVALID_PROJECT_ID", "projectId invalide : doit etre exactement 16 caracteres hexadecimaux.");
    }
    if (!isKnownProject(projectId)) {
      throw apiError("PROJECT_NOT_FOUND", "Ce projet est inconnu (jamais ouvert, aucun run associe).");
    }
  }

  // Cree une conversation VIDE pour ce projet — ne demarre AUCUN agent, ne
  // touche jamais au transcript sur disque (le fichier n'est cree qu'au
  // premier appel a appendConversationTurn, voir plus bas : pas de fichier
  // vide pour une conversation qui ne recevra peut-etre jamais de message).
  function createConversation({ projectId, agent }) {
    assertKnownProjectId(projectId);
    if (!conversationsModule.AGENTS.has(agent)) {
      throw apiError("INVALID_AGENT", `agent invalide (${[...conversationsModule.AGENTS].join("/")} attendu).`);
    }
    let conversation = conversationsModule.createConversation({ projectId, agent }, new Date().toISOString());
    // Etape 2 : Claude permet de CHOISIR l'id de session des la creation
    // (`--session-id <uuid>`, verifie reellement via `claude --help` sur
    // cette machine — voir orchestrator/sessionIds.js et docs/context/
    // CURRENT_STATE.md pour le detail de cette verification). Codex, lui,
    // n'assigne son session_id qu'APRES coup (voir sessionIds.js:
    // discoverCodexSessionId) : codexSessionId reste null ici, rempli plus
    // tard par appendConversationTurn (voir server.js, apres le premier tour
    // agent). Cet id est assigne immediatement mais JAMAIS suppose valide
    // avant d'avoir ete reellement utilise puis verifie sur disque au moment
    // d'une reprise explicite (voir resumeConversation plus bas) — si le
    // premier envoi echoue avant meme d'atteindre le CLI, cet id restera
    // simplement non verifiable, refuse proprement, jamais une fausse
    // confiance.
    if (agent === "claude") {
      conversation = conversationsModule.attachSessionId(conversation, "claude", sessionIdsModule.issueClaudeSessionId());
    }
    state.conversations = [...state.conversations, conversation];
    persistNow();
    return shapeConversation(conversation);
  }

  // Liste des conversations d'UN projet, metadonnees seules (jamais le
  // transcript) — ensemble potentiellement plus grand qu'un jalon Timeline
  // mais reste petit (une entree par conversation, pas par message) :
  // pas de pagination en Etape 1, meme choix que getProjectMilestones.
  function getProjectConversations(projectId) {
    assertKnownProjectId(projectId);
    const isolated = conversationsModule.filterByProjectId(state.conversations, projectId);
    const valid = isolated.filter((c) => conversationsModule.validateConversation(c).ok);
    const ordered = conversationsModule.sortByUpdatedAtDesc(valid);
    return { projectId, conversations: ordered.map(shapeConversation) };
  }

  // Reouverture d'UNE conversation : metadonnees + transcript complet, lus
  // depuis le disque. N'appelle JAMAIS runOnce ni aucune primitive
  // d'execution — une lecture pure, jamais un demarrage d'agent (voir
  // l'exigence explicite de conception : rouvrir une discussion ne doit
  // jamais en relancer le contexte CLI, ce que Etape 1 ne pretend pas faire).
  function getConversation(projectId, conversationId) {
    assertKnownProjectId(projectId);
    if (typeof conversationId !== "string" || !conversationId) {
      throw apiError("INVALID_CONVERSATION_ID", "conversationId invalide : doit etre une chaine non vide.");
    }
    const record = findConversationRecord(projectId, conversationId);
    if (!record || !conversationsModule.validateConversation(record).ok) {
      throw apiError("CONVERSATION_NOT_FOUND", "Cette conversation est inconnue pour ce projet.");
    }
    const { turns } = conversationStore.loadTranscript(transcriptPathFor(projectId, conversationId));
    return { conversation: shapeConversation(record), turns };
  }

  // Ajoute UN tour au transcript d'une conversation existante, et met a jour
  // ses metadonnees (updatedAt/turnCount/title) — appele deux fois par
  // message de chat reel (tour utilisateur, puis tour agent une fois
  // runOnce resolu, voir server.js:POST /api/chat), jamais depuis cette
  // fonction elle-meme : appendConversationTurn ne lance jamais d'agent, elle
  // ne fait que persister un tour DEJA produit ailleurs.
  //
  // `agent` est revalide contre celui de la conversation trouvee (jamais une
  // confiance aveugle au body de la requete) : un conversationId valide pour
  // un AUTRE agent que celui demande est refuse explicitement, plutot que
  // d'ecrire silencieusement un tour Codex dans le transcript d'une
  // conversation Claude (ou inversement).
  // `sessionId` (Etape 2, optionnel) : identifiant de session CLI decouvert
  // pour CE tour (Codex uniquement en pratique — voir server.js, decouverte
  // apres le premier tour agent via sessionIds.discoverCodexSessionId ;
  // Claude porte deja le sien depuis createConversation, le repasser ici
  // reste un no-op idempotent, jamais une deuxieme source de verite). Une
  // fois attache, PERSISTE avec le reste de la conversation — mais jamais
  // pris comme preuve de validite en lecture (voir resumeConversation, seul
  // endroit qui verifie reellement sur disque avant une reprise).
  function appendConversationTurn({ projectId, conversationId, agent, turn, sessionId }) {
    assertKnownProjectId(projectId);
    const record = findConversationRecord(projectId, conversationId);
    if (!record || !conversationsModule.validateConversation(record).ok) {
      throw apiError("CONVERSATION_NOT_FOUND", "Cette conversation est inconnue pour ce projet.");
    }
    if (record.agent !== agent) {
      throw apiError("CONVERSATION_AGENT_MISMATCH", "Cette conversation n'appartient pas a l'agent demande.");
    }
    const turnCheck = conversationsModule.validateTurn(turn);
    if (!turnCheck.ok) {
      throw apiError("INVALID_TURN", turnCheck.message);
    }

    const file = transcriptPathFor(projectId, conversationId);
    const { turns: existingTurns } = conversationStore.loadTranscript(file);

    // Idempotence pour un re-essai de sauvegarde (correctif revue Etape 1,
    // defaut #2) : le tour agent est diffuse au client puis sauvegarde en
    // best-effort APRES que la reponse HTTP de /api/chat soit deja partie
    // (voir server.js) — un `turn.id` deja present dans le transcript
    // signifie que cette sauvegarde a en realite deja reussi (ou a deja ete
    // rejouee avec succes) : jamais une deuxieme entree pour le meme tour,
    // jamais une erreur non plus (le but EST que le re-essai soit sans
    // risque, appelable plusieurs fois). Un turn sans `id` (le tour
    // utilisateur, jamais re-essaye puisque sa sauvegarde est synchrone et
    // bloquante AVANT toute reponse, voir server.js) ignore simplement cette
    // verification et est toujours ajoute.
    if (typeof turn.id === "string" && turn.id && existingTurns.some((t) => t && t.id === turn.id)) {
      return shapeConversation(record);
    }

    conversationStore.saveTranscript([...existingTurns, turn], file);

    const now = new Date().toISOString();
    let updated = conversationsModule.appendTurnMeta(record, turn, now);
    if (typeof sessionId === "string" && sessionId) {
      updated = conversationsModule.attachSessionId(updated, agent, sessionId);
    }
    state.conversations = state.conversations.map((c) => (c.id === conversationId ? updated : c));
    persistNow();
    return shapeConversation(updated);
  }

  // Historique des conversations, Etape 2 : reprise EXPLICITE d'une
  // conversation — jamais implicite, jamais declenchee par une simple
  // reouverture (voir getConversation ci-dessus, inchangee). Verifie
  // TOUJOURS sur disque au moment de l'appel (jamais une confiance dans le
  // champ stocke seul, meme s'il a deja ete verifie par le passe — un
  // fichier de session peut disparaitre entre deux appels) :
  //  1. le projet est connu ET son chemin REEL est resolvable (state.projects[],
  //     jamais devine depuis projectId) ;
  //  2. la conversation existe, isolee par (projectId, conversationId) ;
  //  3. un sessionId est enregistre pour l'agent de CETTE conversation ;
  //  4. ce sessionId existe TOUJOURS reellement sur disque pour ce projet
  //     (orchestrator/sessionIds.js:verifyClaudeSessionExists/
  //     verifyCodexSessionExists — jamais --continue/resume --last comme
  //     repli silencieux si la verification echoue : un refus explicite,
  //     voir server.js pour ce que ca produit cote appelant).
  // Ne lance JAMAIS d'agent elle-meme (comme getConversation) — retourne
  // simplement de quoi construire l'appel runOnce reel (voir server.js).
  function resumeConversation({ projectId, conversationId }) {
    assertKnownProjectId(projectId);
    if (typeof conversationId !== "string" || !conversationId) {
      throw apiError("INVALID_CONVERSATION_ID", "conversationId invalide : doit etre une chaine non vide.");
    }
    const record = findConversationRecord(projectId, conversationId);
    if (!record || !conversationsModule.validateConversation(record).ok) {
      throw apiError("CONVERSATION_NOT_FOUND", "Cette conversation est inconnue pour ce projet.");
    }

    const projectEntry = projectRegistry.findProject(state.projects, projectId);
    if (!projectEntry || typeof projectEntry.path !== "string" || !projectEntry.path) {
      throw apiError("PROJECT_PATH_UNKNOWN", "Le chemin reel de ce projet est introuvable : reprise impossible.");
    }

    const sessionId = record.agent === "claude" ? record.claudeSessionId : record.codexSessionId;
    if (!sessionId) {
      throw apiError("SESSION_ID_MISSING", "Aucun identifiant de session CLI n'est enregistre pour cette discussion.");
    }

    const verified = record.agent === "claude"
      ? sessionIdsModule.verifyClaudeSessionExists(sessionId, projectEntry.path, { sessionsDir: claudeSessionsDir })
      : sessionIdsModule.verifyCodexSessionExists(sessionId, projectEntry.path, { sessionsDir: codexSessionsDir });
    if (!verified) {
      throw apiError(
        "SESSION_NOT_VERIFIABLE",
        "La session CLI associee a cette discussion est introuvable ou n'appartient plus a ce projet : reprise refusee."
      );
    }

    return { conversation: shapeConversation(record), agent: record.agent, sessionId };
  }

  // --- Arret du run Equipe courant (pas le chat, pas l'orchestration classique)
  //
  // SEC-P1B : arret CIBLE et VERIFIE. Tout ce qui decide du perimetre est
  // synchrone et precede le premier `await` (meme principe que stopAll) :
  //   1. barriere logique du run (plus aucun lancement ni resultat tardif) ;
  //   2. retrait des seuls jobs en file de CE projectId/runId ;
  //   3. terminalisation logique des taches/agents (interruptRun) ;
  //   4. selection des executions actives par leur executionContext interne
  //      UNIQUEMENT (jamais par provider seul : un chat, une orchestration
  //      classique ou un autre run sur le meme provider ne correspondent
  //      jamais), chacune arretee via stopExecution(provider,
  //      { expectedExecutionId }) — l'executionId est lu et transmis dans le
  //      MEME tick, une execution qui l'aurait remplacee entre-temps est
  //      refusee (execution_mismatch), jamais arretee.
  // Seul le resultat VERIFIE de ces arrets est attendu. Le legacy
  // stopRequested[provider] n'est jamais pose ici (il est partage par
  // provider et toucherait d'autres sessions).
  //
  // Ne rejette JAMAIS : une erreur est rapportee dans `error` (jamais un
  // faux succes, jamais un unhandledRejection cote route).
  //
  // SEC-P1C : `runId` EXPLICITE (optionnel ; /api/team/stop l'exige).
  // Valide de facon synchrone AVANT toute mutation ou demande de
  // terminaison : un runId vide, inconnu ou d'un autre projet est refuse
  // sans aucun effet (INVALID_RUN_ID / RUN_NOT_FOUND). Seul CE run peut
  // alors etre cible : actif (planning/executing), ou needs_human_review
  // possedant encore une execution (aucune ambiguite possible, le run est
  // nomme). Tout autre etat -> alreadyStopped, rien n'est arrete (avec
  // stillActive si une execution s'en reclame encore). Sans
  // runId (appels internes existants), la selection SEC-P1B ci-dessous
  // est inchangee.
  //
  // Selection du run (correctif SEC-P1B, defaut "needs_human_review") :
  //   - le run actif (planning/executing) du projet s'il existe ;
  //   - sinon, un run "needs_human_review" de CE projet qui possede encore
  //     une execution trackee (escalateToHumanReview ne fait que desactiver
  //     logiquement ses agents). Il passe alors a "stopped" : jamais repris,
  //     jamais relance. Si PLUSIEURS runs de ce type correspondent, aucun
  //     choix arbitraire : rien n'est arrete, resultat explicite non
  //     confirme (AMBIGUOUS_RUN_SELECTION).
  // Chaque lecture d'execution est isolee PAR provider (correctif SEC-P1B,
  // defaut "erreur de lecture") : une lecture qui leve est rapportee dans
  // stopErrors, rend verified=false, et n'empeche jamais l'examen ni l'arret
  // des executions du run sur l'autre provider.
  async function stopRun({ requestId, runId: explicitRunId } = {}) {
    let run = null;
    try {
      const explicit = explicitRunId !== undefined;
      if (explicit && (typeof explicitRunId !== "string" || !explicitRunId.trim())) {
        return { stopped: false, verified: false, error: { code: "INVALID_RUN_ID", message: "runId manquant ou invalide." }, requestId };
      }
      const dir = getProjectDir();
      const projectId = dir ? projectIdFor(dir) : null;
      if (explicit) {
        const named = findRun(explicitRunId);
        if (!projectId || !named || named.projectId !== projectId) {
          // Meme reponse pour inconnu et cross-projet : jamais de fuite.
          return { stopped: false, verified: false, error: { code: "RUN_NOT_FOUND", message: "Ce run n'existe pas (ou plus) pour ce projet." }, requestId };
        }
      }
      if (!projectId) return { stopped: false, alreadyStopped: true, requestId };

      // Lecture UNIQUE et synchrone de l'ownership, avant toute decision :
      // la meme photographie sert a la selection du run et au ciblage.
      const reads = [];
      const readErrors = [];
      for (const provider of ["claude", "codex"]) {
        try {
          reads.push({ provider, execution: getExecutionDep ? getExecutionDep(provider) : activeExecutions[provider] });
        } catch (err) {
          readErrors.push({ provider, phase: "read", error: err && err.message });
        }
      }
      const teamContextOf = (execution) => {
        const ctx = execution && execution.executionContext;
        return ctx && ctx.kind === "team-task" && ctx.projectId === projectId ? ctx : null;
      };

      let previousStatus = null;
      if (explicit) {
        const named = findRun(explicitRunId);
        if (ACTIVE_RUN_STATUSES.includes(named.status)) {
          run = named;
          previousStatus = named.status;
        } else if (named.status === "needs_human_review") {
          const ownsExecution = reads.some(({ execution }) => {
            const ctx = teamContextOf(execution);
            return !!ctx && ctx.runId === named.id;
          });
          if (!ownsExecution) {
            if (readErrors.length) {
              return {
                stopped: false,
                verified: false,
                runId: named.id,
                readErrors,
                error: { code: "EXECUTION_READ_FAILED", message: "Lecture de l'ownership impossible : absence d'execution non verifiable." },
                requestId,
              };
            }
            return { stopped: false, alreadyStopped: true, runId: named.id, previousStatus: named.status, requestId };
          }
          run = named;
          previousStatus = named.status;
          // Meme regle que la selection implicite ci-dessous.
          run.status = "stopped";
          run.completedAt = new Date().toISOString();
        } else {
          // Run deja stopped/done/failed : jamais "rien a arreter" sans
          // l'avoir verifie. Une execution qui s'en reclame encore (ex.
          // arret precedent pending/unconfirmed) est SIGNALEE dans
          // stillActive, jamais arretee ici (seul STOP ALL reessaie) ; une
          // lecture impossible interdit toute conclusion.
          if (readErrors.length) {
            return {
              stopped: false,
              verified: false,
              runId: named.id,
              readErrors,
              error: { code: "EXECUTION_READ_FAILED", message: "Lecture de l'ownership impossible : absence d'execution non verifiable." },
              requestId,
            };
          }
          const stillActive = [];
          for (const { provider, execution } of reads) {
            const ctx = teamContextOf(execution);
            if (ctx && ctx.runId === named.id) {
              stillActive.push({ provider, executionId: execution.executionId, state: execution.state, taskId: ctx.taskId, agentId: ctx.agentId });
            }
          }
          const already = { stopped: false, alreadyStopped: true, runId: named.id, previousStatus: named.status, requestId };
          if (stillActive.length) {
            already.verified = false;
            already.stillActive = stillActive;
          }
          return already;
        }
      } else {
        run = activeRunForProject(projectId);
        previousStatus = run ? run.status : null;
      }
      if (!run) {
        const candidateRunIds = [];
        for (const { execution } of reads) {
          const ctx = teamContextOf(execution);
          if (!ctx || candidateRunIds.includes(ctx.runId)) continue;
          const candidate = findRun(ctx.runId);
          if (candidate && candidate.projectId === projectId && candidate.status === "needs_human_review") {
            candidateRunIds.push(candidate.id);
          }
        }
        if (candidateRunIds.length > 1) {
          return {
            stopped: false,
            verified: false,
            candidateRunIds,
            error: { code: "AMBIGUOUS_RUN_SELECTION", message: "Plusieurs runs en revue humaine possedent encore une execution : identification explicite requise." },
            requestId,
          };
        }
        if (candidateRunIds.length === 0) {
          if (readErrors.length) {
            // Impossible d'affirmer qu'il ne reste rien : jamais alreadyStopped.
            return {
              stopped: false,
              verified: false,
              readErrors,
              error: { code: "EXECUTION_READ_FAILED", message: "Lecture de l'ownership impossible : absence d'execution non verifiable." },
              requestId,
            };
          }
          return { stopped: false, alreadyStopped: true, requestId };
        }
        run = findRun(candidateRunIds[0]);
        previousStatus = run.status;
        // Jamais repris ni relance : "stopped" n'a aucune sortie
        // (resumeRun ne cible que needs_human_review, retryTask refuse).
        run.status = "stopped";
        run.completedAt = new Date().toISOString();
      }

      const reason = "Arrete manuellement (mode Equipe).";
      stopRequestedRunIds.add(run.id);
      const clearedFromQueue = dispatcher.clearQueuedForRun({ projectId: run.projectId, runId: run.id }, reason);
      const touched = interruptRun(run, reason, { requestId });

      const executions = {
        confirmed: [],
        pending: [],
        unconfirmed: [],
        ownershipLost: [],
        executionMismatch: [],
        stopErrors: [...readErrors],
      };
      // Executions Team d'AUTRES runs du meme projet : rapportees, jamais
      // arretees par cet appel.
      const untargeted = [];
      const trackedStopPromises = [];
      for (const { provider, execution } of reads) {
        const ctx = teamContextOf(execution);
        if (!ctx) continue;
        const entry = { provider, executionId: execution.executionId, taskId: ctx.taskId, agentId: ctx.agentId };
        if (ctx.runId !== run.id) {
          untargeted.push({ ...entry, runId: ctx.runId });
          continue;
        }

        if (execution.state === "ownership_lost") {
          executions.ownershipLost.push(entry);
          continue;
        }
        if (!stopExecutionDep) {
          // Aucune autorite d'arret verifiee injectee : jamais un succes
          // presume, jamais un repli sur une autre voie de terminaison.
          executions.unconfirmed.push({ ...entry, reasonCode: "NO_VERIFIED_STOP_AUTHORITY" });
          continue;
        }
        // Appel SYNCHRONE (jamais differe d'une microtache) : la comparaison
        // d'executionId et la pose de stopRequested par executionOwnership
        // se font dans le meme tick que la lecture ci-dessus.
        let stopPromise;
        try {
          stopPromise = Promise.resolve(stopExecutionDep(provider, { expectedExecutionId: execution.executionId }));
        } catch (err) {
          stopPromise = Promise.reject(err);
        }
        trackedStopPromises.push(
          stopPromise
            .then((result) => {
              const outcome = result && result.outcome;
              if (outcome === "stopped") executions.confirmed.push(entry);
              else if (outcome === "pending") executions.pending.push(entry);
              else if (outcome === "ownership_lost") executions.ownershipLost.push(entry);
              else if (outcome === "execution_mismatch") {
                executions.executionMismatch.push({ ...entry, currentExecutionId: result.executionId || null });
              } else if (outcome === "not_running") executions.confirmed.push({ ...entry, alreadyEnded: true });
              else executions.unconfirmed.push({ ...entry, reasonCode: outcome || "UNKNOWN" }); // timeout_exhausted / inconnu : jamais un succes par defaut
            })
            .catch((err) => {
              executions.stopErrors.push({ ...entry, phase: "stop", error: err && err.message });
            })
        );
      }

      await Promise.all(trackedStopPromises);

      const verified =
        !executions.pending.length &&
        !executions.unconfirmed.length &&
        !executions.ownershipLost.length &&
        !executions.stopErrors.length;
      decisions.logEvent(run.id, "run_stop_verified", { requestId, previousStatus, clearedFromQueue, verified, untargeted, ...executions });
      broadcast({ type: "team-stop-result", runId: run.id, requestId, verified, ...executions });
      persistNow();

      return {
        stopped: true,
        runId: run.id,
        previousStatus,
        tasksInterrupted: touched,
        clearedFromQueue,
        verified,
        executions,
        untargeted,
        requestId,
      };
    } catch (err) {
      logDebug("error", `[Equipe] stopRun : erreur inattendue (${err && err.message}).`);
      return {
        stopped: false,
        runId: run ? run.id : null,
        error: { code: (err && err.code) || "STOP_RUN_FAILED", message: err && err.message },
        requestId,
      };
    }
  }

  // --- Reprise manuelle depuis "needs_human_review" (bouton "Reprendre") ---
  // Seule action qui fait sortir une tache "blocked" de cet etat (voir
  // taskManager.computeReadyTasks : c'est volontairement une action
  // EXPLICITE, jamais automatique). Ne pretend pas resoudre le probleme de
  // fond : elle redonne juste sa chance a l'execution, et si rien ne peut
  // reellement progresser (ex: dependance definitivement en echec),
  // maybeFinishRun ci-dessous re-escalade aussitot avec la meme raison.
  function resumeRun({ requestId } = {}) {
    const dir = getProjectDir();
    const projectId = dir ? projectIdFor(dir) : null;
    const run = projectId
      ? state.runs.find((r) => r.projectId === projectId && r.status === "needs_human_review")
      : null;
    if (!run) return { resumed: false, reason: "aucun run en attente de revue humaine pour ce projet", requestId };

    for (const task of tasksForRun(run.id)) {
      if (task.status === "blocked") taskManager.transition(task, "pending");
    }
    for (const agent of agentsForRun(run.id)) {
      if (agent.status === "stopped") {
        agent.status = "idle";
        agent.disabledAt = null;
      }
    }
    run.status = "executing";
    run.completedAt = null;

    decisions.logEvent(run.id, "run_resumed", { requestId });
    decisions.logDecision(run.id, "Reprise manuelle apres revue humaine.", "run_resumed");
    broadcast({ type: "team-status", runId: run.id, status: "executing", requestId });
    persistNow();

    scheduleReadyTasks(run.id);
    maybeFinishRun(run.id);

    return { resumed: true, runId: run.id, requestId };
  }

  // --- Retry manuel d'UNE tache "failed" ou "blocked" (bouton sur la carte
  // de la tache, pas seulement le bandeau de revue humaine) : plus cible que
  // resumeRun ci-dessus, qui reprend TOUTES les taches bloquees d'un coup.
  // Fonctionne aussi bien pendant un run encore "executing" (une tache a
  // echoue mais d'autres progressent encore ailleurs) qu'apres qu'il ait
  // conclu "failed" ou "needs_human_review" — dans ces deux derniers cas, le
  // run est ramene "executing" comme le ferait resumeRun.
  function retryTask({ taskId, requestId }) {
    const task = findTask(taskId);
    if (!task) throw apiError("TASK_NOT_FOUND", "Cette tache n'existe pas (ou plus).");
    if (!["failed", "blocked"].includes(task.status)) {
      throw apiError(
        "TASK_NOT_RETRYABLE",
        `Seule une tache "failed" ou "blocked" peut etre reprise (etat actuel : ${task.status}).`
      );
    }
    const run = findRun(task.runId);
    if (!run || !["executing", "needs_human_review", "failed"].includes(run.status)) {
      throw apiError(
        "RUN_NOT_RETRYABLE",
        "Le run de cette tache n'est plus dans un etat permettant une reprise (arrete manuellement ou termine)."
      );
    }

    const agent = findAgent(task.assignedAgentId);
    if (agent && agent.status === "stopped") {
      agent.status = "idle";
      agent.disabledAt = null;
    }

    taskManager.transition(task, "pending");
    // Repart comme une tache neuve : l'ancien verdict/horodatage d'un essai
    // precedent n'a plus de sens une fois qu'on redonne sa chance a la tache.
    task.result = null;
    task.startedAt = null;
    task.completedAt = null;
    // task.usage n'est PAS remis a zero, volontairement : les tokens des
    // tentatives echouees ont reellement ete depenses, le retry ne les
    // efface pas retroactivement. executeTask accumule dessus (voir plus
    // haut), donc le total reflete le cout REEL de toutes les tentatives.
    // P1.4 : task.failoverCount n'est PAS remis a zero non plus, meme
    // principe — la limite d'une bascule automatique est a vie pour la
    // tache, pas par cycle de retry manuel (sinon un humain pourrait la
    // contourner en cliquant "Reprendre" plusieurs fois).

    if (run.status !== "executing") {
      run.status = "executing";
      run.completedAt = null;
    }

    decisions.logEvent(run.id, "task_retry", { taskId: task.id, requestId });
    decisions.logDecision(run.id, `Reprise manuelle de la tache "${task.title}".`, "task_retry");
    broadcast({ type: "task-update", runId: run.id, task });
    broadcast({ type: "team-status", runId: run.id, status: "executing", requestId });
    persistNow();

    scheduleReadyTasks(run.id);
    maybeFinishRun(run.id);

    return { retried: true, runId: run.id, taskId: task.id, requestId };
  }

  // Force toute tache non-terminale du run vers "failed" et desactive ses
  // agents — jamais de tache laissee "working". Idempotent : appelee sur un
  // run deja arrete, elle ne trouve plus rien a faire (toutes les taches
  // sont deja terminales) et renvoie 0.
  function interruptRun(run, reason, { requestId } = {}) {
    let touched = 0;
    for (const task of tasksForRun(run.id)) {
      if (taskManager.forceFail(task, { interrupted: true, agentNotes: reason })) {
        touched++;
        // P1.5B : le worktree lui-meme n'est JAMAIS touche ici (aucune
        // suppression automatique, voir orchestrator/worktreeService.js et
        // le rapport P1.5B) — seule la metadonnee change, pour qu'une
        // reprise ulterieure (retry manuel) sache qu'une revalidation est
        // necessaire avant reutilisation (voir prepareAndDispatchTask).
        if (task.worktreeStatus === "creating" || task.worktreeStatus === "ready") {
          task.worktreeStatus = "interrupted";
        }
      }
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
  //
  // SEC-P0.7C : cette fonction est desormais ASYNC et VERIFIEE pour les
  // executions trackees — demander un arret n'est plus confondu avec un
  // arret confirme (revue independante SEC-P0.7B-FIX1, principe central de
  // ce correctif). Ordre volontaire a l'interieur de la fonction : TOUT ce
  // qui est synchrone aujourd'hui (etat des runs/taches Equipe, file du
  // dispatcher, drapeau stopRequested legacy) reste execute AVANT le
  // premier `await` — un appelant qui n'attend pas la promesse renvoyee
  // (comme le faisait deja tout le code existant) voit donc ces effets
  // s'appliquer immediatement, exactement comme avant ; SEUL le resultat
  // VERIFIE des executions trackees necessite reellement d'attendre.
  async function stopAll({ requestId }) {
    const terminated = [];
    const ownershipLost = [];
    const unconfirmed = [];
    const pending = [];
    const notRunning = [];
    const stopErrors = [];
    const trackedStopPromises = [];

    for (const provider of ["claude", "codex"]) {
      // SEC-P0.7C : lecture RECONCILIEE (voir getExecutionDep plus haut) —
      // jamais une decision Stop-All sur un `.state` potentiellement perime
      // (revue independante SEC-P0.7B-FIX1, defaut "stale ownership_lost
      // state"). Repli sur la lecture directe historique si aucune fonction
      // de reconciliation n'est injectee (tests plus anciens).
      const execution = getExecutionDep ? getExecutionDep(provider) : activeExecutions[provider];
      if (!execution) {
        notRunning.push(provider);
        continue;
      }

      stopRequested[provider] = true;

      if (execution.state === "ownership_lost") {
        // Deja confirme perdu (par processTree, reconcilie ci-dessus si
        // besoin) : ne JAMAIS tenter un Stop, ne JAMAIS presenter comme
        // arrete avec succes — juste le rapporter, tel quel (revue
        // independante SEC-P0.7B-FIX1, section 12).
        ownershipLost.push(provider);
        continue;
      }

      if (stopExecutionDep) {
        // Chemin partage : converge avec toute reconciliation deja en
        // cours pour la MEME ownership (record.stopInFlightPromise) au
        // lieu d'une seconde sequence de retry independante — EXACTEMENT
        // le meme mecanisme que /api/agent/stop, la sortie naturelle, ou
        // un autre appel Stop-All concurrent (voir section 6 du rapport :
        // une seule autorite de terminaison par ownership, plusieurs
        // appelants peuvent attendre le meme resultat). On ATTEND
        // desormais le resultat VERIFIE avant de classer le provider —
        // jamais un "killedProcesses" optimiste base sur la seule
        // initiation du Stop.
        trackedStopPromises.push(
          stopExecutionDep(provider)
            .then((result) => {
              if (result.outcome === "stopped") terminated.push(provider);
              else if (result.outcome === "ownership_lost") ownershipLost.push(provider);
              else if (result.outcome === "pending") pending.push(provider);
              else if (result.outcome === "not_running") notRunning.push(provider);
              else unconfirmed.push(provider); // timeout_exhausted / inconnu : jamais un succes par defaut
            })
            .catch((err) => {
              stopErrors.push({ provider, error: err.message });
            })
        );
      } else if (execution.ownershipId && processTreeDep) {
        // Compat : aucune fonction d'arret partagee injectee (tests plus
        // anciens) — repli sur l'appel direct historique, mais desormais
        // ATTENDU lui aussi (jamais fire-and-forget) pour honorer le meme
        // principe "requete != confirmation".
        trackedStopPromises.push(
          processTreeDep
            .stopTracked(execution.ownershipId)
            .then((r) => {
              if (r.ok) terminated.push(provider);
              else if (r.reasonCode === "PROCESS_TREE_HARNESS_LOST") ownershipLost.push(provider);
              else unconfirmed.push(provider);
            })
            .catch((err) => {
              stopErrors.push({ provider, error: err.message });
            })
        );
      } else {
        // Execution enregistree (ex: "starting", ownershipId pas encore
        // connu) mais aucune fonction d'arret partagee injectee : rien de
        // sur a tenter ici (jamais de kill sur une reference qui n'existe
        // pas encore) — stopRequested ci-dessus sera applique des que
        // possible par executionOwnership lui-meme des que l'ownership sera
        // connue (voir server.js).
        pending.push(provider);
      }
    }

    // SEC-P0.7C : plus de branchement `currentChild[provider].kill()` ici.
    // Analyse repo-wide (voir le rapport) : depuis SEC-P0.7B, plus aucun
    // appelant de production ne peuple currentChild avec un vrai
    // ChildProcess — ce chemin n'etait plus emprunte que par des doubles de
    // test qui le repeuplaient artificiellement. Le conserver aurait
    // maintenu une compatibilite dangereuse et morte (un fallback qui tue
    // n'importe quel objet portant une methode .kill(), sans lien avec
    // l'ownership verifiee) ; il a ete retire plutot que preserve
    // indefiniment.

    const clearedFromQueue = dispatcher.stopAll("Arret global (STOP ALL).");

    const activeRuns = state.runs.filter((r) => ACTIVE_RUN_STATUSES.includes(r.status));
    let tasksInterrupted = 0;
    for (const run of activeRuns) tasksInterrupted += interruptRun(run, "Arret global (STOP ALL).", { requestId });

    // Seul point d'attente reel de la fonction : le resultat VERIFIE de
    // chaque execution trackee. Tout ce qui precede (etat des runs/taches,
    // file du dispatcher, stopRequested legacy) s'est deja applique de
    // facon synchrone, avant ce point — un appelant qui n'attend pas cette
    // promesse voit donc deja ces effets, exactement comme avant SEC-P0.7C.
    await Promise.all(trackedStopPromises);

    // SEC-P0.7C : jamais fusionnes dans un seul "killedProcesses" optimiste
    // — ownershipLost/unconfirmed/pending restent diagnostiquement distincts,
    // jamais presentes comme un arret reussi (revue independante
    // SEC-P0.7B-FIX1, section 12 ; voir aussi §13 du rapport SEC-P0.7C).
    // `killedProcesses` est conserve en alias de `terminated` uniquement
    // pour la compatibilite ascendante des appelants existants (frontend,
    // decisions.logEvent) — jamais une source de verite distincte.
    const killedProcesses = terminated;

    decisions.logEvent(null, "stop_requested", {
      requestId,
      killedProcesses,
      terminated,
      ownershipLost,
      unconfirmed,
      pending,
      notRunning,
      stopErrors,
      clearedFromQueue,
      runsInterrupted: activeRuns.length,
      tasksInterrupted,
    });
    broadcast({ type: "stop-all", requestId, terminated, ownershipLost, unconfirmed, pending, notRunning });
    persistNow();

    return {
      killedProcesses,
      terminated,
      ownershipLost,
      unconfirmed,
      pending,
      notRunning,
      stopErrors,
      clearedFromQueue,
      runsInterrupted: activeRuns.length,
      tasksInterrupted,
      requestId,
    };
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

    // Un sous-agent n'herite JAMAIS aveuglement d'un nom de role ambigu :
    // "generalist"/"software-engineer"/... sont toujours normalises vers
    // leur role canonique writable (ex: "developer") ici, sans la condition
    // "seulement si la tache a besoin d'ecrire" de validateTeamProposal —
    // par definition, une DEMANDE de sous-agent signale deja un besoin non
    // couvert par l'agent demandeur, donc cloner son role ambigu (souvent
    // celui qui vient de bloquer, voir executeTask) n'aurait aucun sens. Un
    // role vraiment specialise (ex: "postgresql-specialist") n'est PAS un
    // alias connu et reste donc inchange (toujours Read par defaut).
    const effectiveRole = agentModel.resolveRoleAlias(role.trim());

    const agent = agentModel.createAgent({
      role: effectiveRole,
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

  // Roles canoniques (et leur permissions par defaut) exposes tels quels a
  // l'UI d'edition de proposition : jamais duplique en dur cote front, pour
  // ne jamais desynchroniser la liste de ce que agentModel sait vraiment
  // faire correspondre a des permissions.
  function getConfig() {
    return { roles: Object.keys(agentModel.ROLE_PERMISSIONS), providers: agentModel.PROVIDERS, maxAgents };
  }

  return {
    init,
    recoverStartupState,
    analyze,
    editProposal,
    start,
    getState,
    getHistory,
    getRunDetail,
    cleanupRunWorktrees,
    recordGithubPublication,
    getConfig,
    stopRun,
    resumeRun,
    retryTask,
    stopAll,
    requestAgent,
    // HIST-V1A : registre de projets (voir orchestrator/projectRegistry.js).
    registerProjectOpen,
    getProjects,
    // HIST-V1C : Timeline par projet EXPLICITE — jamais currentProjectId(),
    // voir sa definition plus haut.
    getProjectTimeline,
    // HIST-V2B : Milestones par projet EXPLICITE, jamais paginee — voir sa
    // definition plus haut.
    getProjectMilestones,
    // Historique des conversations (Etape 1) : creation/liste/reouverture par
    // projet EXPLICITE, jamais currentProjectId() — voir leurs definitions
    // plus haut. getConversation/appendConversationTurn ne demarrent jamais
    // d'agent, ne font jamais d'I/O CLI.
    createConversation,
    getProjectConversations,
    getConversation,
    appendConversationTurn,
    // Etape 2 : reprise explicite verifiee, jamais implicite — voir sa
    // definition plus haut.
    resumeConversation,
    // Expose pour l'inspection dans les tests uniquement.
    _dispatcher: dispatcher,
    _attemptIntegrations: attemptIntegrations,
    _canIntegrateTask: canIntegrateTask,
    // HIST-V1B2B : migration V1->V2 — desormais appelee pour de vrai par
    // init() ci-dessus ; reste aussi exposee ici pour l'inspection/l'appel
    // direct dans les tests (voir migrateToV2 ci-dessus).
    _migrateToV2: migrateToV2,
    // Introspection directe de l'etat interne, reservee aux tests (meme
    // principe que _dispatcher ci-dessus) — necessaire pour verifier
    // schemaVersion/decisionsRetention apres _migrateToV2() sans devoir
    // passer par un effet de bord non lie (ex. registerProjectOpen).
    _getState: () => state,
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
    'Decoupe le travail en taches precises, chacune assignee a un seul agent, avec les fichiers concernes dans "files" (ceux que la tache va lire, creer ou modifier — voir taskType ci-dessous pour savoir lesquels sont OBLIGATOIRES). Utilise "dependencies" (liste d\'ids de taches) pour les taches qui doivent attendre qu\'une autre soit terminee — les taches sans dependance commune peuvent etre executees en parallele.',
    'Pour CHAQUE tache, precise aussi "taskType", une des 4 valeurs suivantes : "create" (cree un ou plusieurs NOUVEAUX fichiers — un changement reel sur le disque est OBLIGATOIRE pour reussir), "modify" (modifie un fichier EXISTANT — un changement reel est aussi OBLIGATOIRE), "verify" (verifie quelque chose de deja fait — tests, build, relecture de code, coherence entre les fichiers d\'autres agents — AUCUN changement de fichier n\'est requis pour reussir ; elle peut neanmoins corriger un probleme trouve si elle en a les permissions, mais ce n\'est jamais obligatoire) ou "command" (execute une verification et juge son succes sur son resultat reel, comme "verify"). Choisis "create"/"modify" UNIQUEMENT quand un changement de fichier reel doit exister a la fin pour que la tache soit consideree reussie — une derniere tache de verification globale doit etre "verify", jamais "modify".',
    'IMPORTANT : deux taches assignees a des agents DIFFERENTS ne doivent JAMAIS partager le meme fichier dans "files".',
    // QA Guard 2 : les criteres d'acceptation sont un choix du PLANNER, pas
    // du QA lui-meme (voir le diagnostic) — le format "acceptanceCriteria"
    // est OPTIONNEL et n'a de sens que sur une tache "verify"/"command" :
    // rien n'empeche un plan de ne pas en fournir (comportement retro-
    // compatible inchange), mais toute tache de verification qui conclut
    // l'objectif (ou une partie testable de celui-ci) DEVRAIT en porter,
    // sans quoi rien n'empeche le QA de ne verifier qu'une partie facile de
    // l'objectif tout en repondant "passed".
    'Pour toute tache "verify"/"command" (surtout une verification finale/d\'integration), ajoute "acceptanceCriteria" : une liste des exigences PRECISES et VERIFIABLES que cette tache doit reellement couvrir, chacune avec un id STABLE et court (ex: "ac-1") et une description en une phrase. Ne saute AUCUNE exigence testable de l\'objectif original (ex: si l\'objectif demande un frontend ET un backend integres, un critere doit explicitement couvrir l\'accessibilite reelle du frontend ET la communication reelle frontend/backend, pas seulement l\'API backend). "acceptanceCriteria" est optionnel et absent par defaut pour les taches "create"/"modify" (qui n\'ont pas de verdict structure).',
    "Reponds UNIQUEMENT avec un objet JSON, sans texte avant ni apres, de la forme :",
    '{"complexity": "simple"|"complex", "reason": "...", "agents": [{"id": "a1", "role": "...", "provider": "claude"|"codex", "objective": "..."}], "tasks": [{"id": "t1", "title": "...", "assignedAgentId": "a1", "taskType": "create"|"modify"|"verify"|"command", "dependencies": [], "files": ["..."], "acceptanceCriteria": [{"id": "ac-1", "description": "..."}]}]}',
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
    `Ta tache (type: ${task.taskType}) : ${task.title}.`,
    task.description || "",
    task.files.length
      ? `Fichiers concernes : ${task.files.join(", ")}. Ne modifie aucun fichier assigne a un autre agent.`
      : "",
    // Trouve son origine dans un vrai incident : un agent QA a lance
    // `taskkill /F /IM node.exe` pour liberer un port deja occupe par SON
    // PROPRE serveur de test resteant d'une tentative precedente, et a ainsi
    // tue AUSSI le process orchestrateur (lui-meme un node.exe) qui l'avait
    // lance — le run est reste bloque indefiniment, sans que le verdict
    // (pourtant "passed") n'ait jamais pu etre recupere. S'applique a TOUTE
    // tache ayant Bash, pas seulement verify/command : n'importe quel role
    // peut avoir besoin de demarrer/arreter un serveur de test.
    agent.permissions.includes("Bash")
      ? "Tu as acces a Bash : n'arrete JAMAIS un processus par nom generique ou par image globale — interdits : `taskkill /IM node.exe`, `taskkill /F /IM node.exe`, `pkill node`, `killall node`, `Stop-Process -Name node` (ou tout equivalent qui cible un NOM plutot qu'un PID precis). Un tel nom correspond aussi bien au processus qui t'a lance qu'a ceux des autres agents : le tuer casserait tout le run, pas seulement ton propre serveur de test. Si tu dois arreter un serveur que TU as toi-meme demarre, identifie et cible UNIQUEMENT son PID exact (ex: repere-le via `netstat -ano` ou l'ID renvoye au lancement, puis `taskkill /PID <pid> /F` ou `kill <pid>`). Ne tue jamais le processus parent/orchestrateur, ni un processus que tu n'as pas toi-meme cree."
      : "",
    task.taskType === "verify" || task.taskType === "command"
      ? [
          "Ceci est une tache de VERIFICATION : tu n'as PAS besoin de modifier de fichier pour reussir, contente-toi de verifier reellement (tests, build, relecture...) et de rapporter le resultat honnetement. Si tu detectes un probleme que tu peux corriger avec tes permissions actuelles, tu peux le faire, mais ce n'est pas obligatoire pour reussir.",
          // Protocole explicite du verdict (voir planValidator.validateTaskResult
          // et teamService.executeTask) : le succes de cette tache n'est
          // JAMAIS deduit du texte libre ni du seul fait que tu repondes sans
          // planter — seul ce bloc JSON final compte.
          'IMPORTANT : termine IMPERATIVEMENT ta reponse par UN SEUL bloc JSON de cette forme exacte, sans rien d\'autre sur cette ligne : {"taskResult":{"verdict":"passed"|"failed"|"blocked","summary":"resume honnete en une phrase","checks":[{"label":"...","passed":true|false}],"issues":[{"id":"issue-1","severity":"low"|"medium"|"high"|"critical","category":"...","description":"probleme precis et actionnable","files":["chemin/concerne.ext"]}]}}. Le champ "verdict" doit refleter ton evaluation REELLE, jamais "passed" par defaut : utilise "failed" si la verification echoue reellement, "blocked" si tu ne peux pas conclure (permissions insuffisantes, dependance manquante, information indisponible...). Sans ce bloc JSON exploitable, ta tache sera consideree en echec meme si le reste de ta reponse semble positif. Le champ "issues" est OPTIONNEL et n\'a de sens que si "verdict":"failed" : liste chaque probleme CONCRET que tu as identifie, avec "files" listant UNIQUEMENT les fichiers reellement concernes par CE probleme precis (jamais tous les fichiers du projet par defaut) — une correction cible sera tentee automatiquement a partir de ces fichiers, donc precision et honnetete comptent plus qu\'exhaustivite. Omets "issues" (ou laisse-le vide) si tu ne peux pas identifier de fichiers precis a corriger.',
          // QA Guard 1 : rend explicite au modele une regle desormais
          // appliquee cote serveur (voir executeTask) — un "passed" global
          // incoherent avec ses propres checks sera de toute facon rejete,
          // autant que l'agent le sache et reste honnete des le depart.
          'A global verdict of "passed" is only valid when none of the reported checks has passed:false — if even one check failed, the verdict must be "failed" (or "blocked" if you cannot conclude), never "passed".',
          // QA Guard 2 : n'apparait que si le planner a effectivement pose des
          // criteres sur CETTE tache (task.acceptanceCriteria) — une tache
          // sans critere ne recoit aucune consigne supplementaire ici, prompt
          // strictement inchange pour elle. La liste vient du plan, jamais du
          // QA lui-meme (voir le diagnostic : "eviter qu'un QA puisse choisir
          // lui-meme les criteres qu'il va verifier").
          task.acceptanceCriteria.length > 0
            ? `You must ALSO verify each of the following acceptance criteria and report a structured result for EVERY one of them in "criterionResults" — add this field to the SAME final taskResult JSON block: "criterionResults":[{"criterionId":"...","status":"passed"|"failed"|"blocked","details":"..."}]. Required criteria: ${task.acceptanceCriteria
                .map((c) => `[${c.id}] ${c.description}`)
                .join(" ; ")}. A criterion with no matching criterionId in your response, or with status "failed"/"blocked", makes a global verdict of "passed" invalid — it will be rejected even if every check passed. Use the EXACT criterionId given above (never invent your own).`
            : "",
        ].join(" ")
      : "Ceci est une tache qui doit produire un changement REEL et VERIFIABLE sur le disque (creation ou modification d'un fichier) — ne termine pas en pretendant avoir reussi si le changement n'existe pas vraiment.",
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

module.exports = {
  createTeamService,
  projectIdFor,
  ACTIVE_RUN_STATUSES,
  DEFAULT_MAX_AGENTS,
  DEFAULT_MAX_AGENT_DEPTH,
  DEFAULT_MAX_REMEDIATION_CYCLES,
};
