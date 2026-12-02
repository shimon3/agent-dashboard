// Agent Dashboard — orchestrateur local pour Claude Code + Codex CLI
// Les deux CLI restent authentifiees avec TON compte (claude.ai / ChatGPT),
// ce serveur ne stocke et n'utilise aucune cle API. Il se contente de lancer
// les commandes `claude` et `codex` en sous-processus, dans le dossier de
// projet que tu choisis, et de faire remonter leur sortie dans le navigateur.

const express = require("express");
const http = require("http");
const { WebSocketServer } = require("ws");
const spawn = require("cross-spawn");
// On utilise cross-spawn plutot que child_process.spawn directement : sur
// Windows, executer claude/codex (des scripts .cmd) demande de passer par
// cmd.exe, dont les regles de decoupage des arguments (guillemets, espaces,
// sauts de ligne) sont notoirement peu fiables a reproduire correctement a
// la main. cross-spawn est la librairie de reference qui gere exactement ce
// probleme, sans avoir besoin de shell:true ni de guillemets manuels.
const path = require("path");
const fs = require("fs");
const chokidar = require("chokidar");
const os = require("os");
const crypto = require("crypto");
const usageTracker = require("./usage-tracker");
const { createTeamService, ACTIVE_RUN_STATUSES } = require("./orchestrator/teamService");
const sessionIds = require("./orchestrator/sessionIds");
const workspaceService = require("./orchestrator/workspaceService");
const templatesCatalog = require("./orchestrator/templates");
const { createReportService } = require("./orchestrator/reportService");
const { createTeamStopHandler } = require("./orchestrator/teamStopResponse");
const codexSandboxAudit = require("./orchestrator/codexSandboxAudit");
const worktreeService = require("./orchestrator/worktreeService");
const projectContext = require("./orchestrator/projectContext");
const { createLocalAuth, safeAuthEvent, SESSION_COOKIE } = require("./orchestrator/localAuth");
const { resolveTrustedExecutable } = require("./orchestrator/execResolver");
const { resolveProviderCapabilities } = require("./orchestrator/agentModel");
const processTree = require("./orchestrator/processTree");
const { createExecutionOwnershipController } = require("./orchestrator/executionOwnership");
const vmRunnerBridge = require("./orchestrator/vmRunnerBridge");
const { createExecutionBackend } = require("./orchestrator/executionBackend");
const shutdownDiagnostics = require("./orchestrator/shutdownDiagnostics");
const { createClassicHistory } = require("./orchestrator/classicHistory");
const { createGithubStatusService } = require("./orchestrator/githubStatus");
const githubStatus = createGithubStatusService();
const { createGithubPublishService } = require("./orchestrator/githubPublish");
const githubPublish = createGithubPublishService();

// Persiste le token Claude recupere via la connexion in-app, pour qu'il
// survive a un redemarrage de l'application (sinon il faudrait se reconnecter
// a chaque lancement).
const CLAUDE_TOKEN_FILE = path.join(os.homedir(), ".agent-dashboard", "claude-token.txt");
try {
  const savedToken = fs.readFileSync(CLAUDE_TOKEN_FILE, "utf8").trim();
  if (savedToken) process.env.CLAUDE_CODE_OAUTH_TOKEN = savedToken;
} catch {}

// Sait si une session claude/codex existe deja pour le dossier de projet
// courant, afin d'enchainer avec --continue / resume --last plutot que de
// repartir de zero a chaque message. C'est le coeur de l'economie de tokens :
// sans ca, chaque message de discussion devait reexpliquer tout l'historique
// en texte, ce qui casse la mise en cache des tokens et fait grimper le cout
// de facon cumulative au fil de la conversation.
const SESSION_STATE_FILE = path.join(os.homedir(), ".agent-dashboard", "session-state.json");
const agentSessionStarted = { claude: false, codex: false };
try {
  const saved = JSON.parse(fs.readFileSync(SESSION_STATE_FILE, "utf8"));
  if (typeof saved.claude === "boolean") agentSessionStarted.claude = saved.claude;
  if (typeof saved.codex === "boolean") agentSessionStarted.codex = saved.codex;
} catch {}

function persistSessionState() {
  try {
    fs.mkdirSync(path.dirname(SESSION_STATE_FILE), { recursive: true });
    fs.writeFileSync(SESSION_STATE_FILE, JSON.stringify(agentSessionStarted));
  } catch {}
}

function resetSessions() {
  agentSessionStarted.claude = false;
  agentSessionStarted.codex = false;
  persistSessionState();
}

const PORT = process.env.PORT || 4173;
const app = express();
app.use(express.json());

// Protection CSRF : n'importe quelle page web ouverte dans N'IMPORTE QUEL
// onglet du navigateur (pas seulement la fenetre de l'app) peut techniquement
// envoyer une requete vers http://localhost:PORT — c'est un simple port TCP
// local, pas isole du reste du navigateur. Sans ce controle, une page
// malveillante visitee pendant que le dashboard tourne pourrait declencher
// /api/orchestrate ou /api/chat avec un prompt Bash arbitraire a l'insu de
// l'utilisateur (les agents ont acces au shell). Le header Origin est
// toujours present sur les requetes cross-site en POST/PUT/DELETE — on le
// verifie et on rejette tout ce qui ne vient pas de cette meme app.
const ALLOWED_ORIGINS = new Set([`http://localhost:${PORT}`, `http://127.0.0.1:${PORT}`]);
const CANONICAL_ORIGIN = `http://localhost:${PORT}`;
const CANONICAL_HOST = `localhost:${PORT}`;
const localAuth = createLocalAuth({ host: CANONICAL_HOST, origin: CANONICAL_ORIGIN });
app.use("/api", (req, res, next) => {
  if (!localAuth.validateHost(req.get("host"))) {
    return res.status(400).json({ ok: false, error: "Hote non autorise." });
  }
  const isBootstrap = req.method === "POST" && req.path === "/bootstrap/exchange";
  const isSessionStatus = req.method === "GET" && req.path === "/session/status";
  const origin = req.get("origin");
  if (isBootstrap) {
    if (!localAuth.validateOrigin(origin, { required: true })) {
      return res.status(403).json({ ok: false, error: "Origine non autorisee." });
    }
    return next();
  }
  if (isSessionStatus) return next();
  const session = localAuth.authenticateRequest(req);
  if (!session) return res.status(401).json({ ok: false, error: "Authentification requise." });
  if (req.method !== "GET" && !localAuth.validateOrigin(origin, { required: true })) {
    return res.status(403).json({ ok: false, error: "Origine non autorisee." });
  }
  if (req.method === "GET" && origin && !localAuth.validateOrigin(origin, { required: false })) {
    return res.status(403).json({ ok: false, error: "Origine non autorisee." });
  }
  req.localSession = session;
  next();
});

app.use(express.static(path.join(__dirname, "public")));

const server = http.createServer(app);
const wss = new WebSocketServer({ noServer: true });

server.on("upgrade", (req, socket, head) => {
  const reject = (status, message) => {
    socket.write(`HTTP/1.1 ${status} ${message}\r\nConnection: close\r\n\r\n`);
    socket.destroy();
  };
  if (!localAuth.validateHost(req.headers.host) || !localAuth.validateOrigin(req.headers.origin, { required: true })) {
    reject(403, "Forbidden");
    return;
  }
  const session = localAuth.authenticateRequest(req);
  if (!session) {
    reject(401, "Unauthorized");
    return;
  }
  wss.handleUpgrade(req, socket, head, (ws) => {
    ws.localSession = session;
    wss.emit("connection", ws, req);
  });
});

wss.on("connection", (ws) => {
  ws.send(JSON.stringify({ type: "config", projectDir, recentProjects: workspaceState.recentProjects, projectUnavailable }));
  ws.send(JSON.stringify({ type: "usage", ...usageTracker.state }));
  for (const entry of debugLog) ws.send(JSON.stringify({ type: "debug", entry }));
  // SEC-P0.7C : etat ownership_lost/stop_unconfirmed PERSISTANT, pas
  // seulement un toast au moment de la transition (revue independante
  // SEC-P0.7B-FIX1, section 3 : "prefer a persistent status derived from
  // the authoritative execution record"). Un client qui se connecte APRES
  // coup (page rechargee, nouvel onglet) doit quand meme apprendre qu'un
  // provider reste indisponible — derive ici directement du record
  // authoritatif d'executionOwnership, jamais d'un etat reconstruit a la
  // main. Reutilise le MEME evenement "agent-control" que la diffusion en
  // temps reel (voir orchestrator/executionOwnership.js) — aucun nouveau
  // canal.
  for (const agent of ["claude", "codex"]) {
    const execution = executionOwnership.getExecution(agent);
    if (execution && (execution.state === "ownership_lost" || execution.state === "stop_unconfirmed")) {
      ws.send(JSON.stringify({ type: "agent-control", agent, executionId: execution.executionId, outcome: execution.state }));
    }
  }
});

// --- Etat global ---------------------------------------------------------
// Project Workspace Selector — restaure le dernier projet actif persiste
// (voir orchestrator/workspaceService.js) au demarrage. Un chemin qui
// n'existe plus (disque deconnecte, dossier supprime/deplace, permissions
// perdues) n'est JAMAIS substitue silencieusement par un autre workspace :
// `projectDir` retombe sur process.cwd() par necessite technique (jamais
// null — tout le reste du code, y compris teamService, suppose un dossier
// valide), mais `projectUnavailable` garde la trace du VRAI projet attendu
// pour que le frontend l'affiche honnetement et propose "Ouvrir un
// dossier…", au lieu de laisser croire que process.cwd() est le projet
// choisi par l'utilisateur.
let workspaceState = workspaceService.loadState();
let projectUnavailable = null;
let projectDir = process.cwd();
// HIST-V1A : distingue une VRAIE restauration (l'utilisateur avait deja
// choisi ce dossier, il est toujours valide) du simple repli process.cwd()
// (aucun projet jamais choisi, ou dernier projet actif introuvable) — seul
// le premier cas doit enregistrer une ouverture dans le registre de projets
// (voir l'appel a teamService.registerProjectOpen plus bas, apres
// teamService.init() : teamService n'existe pas encore a ce point du
// fichier). Jamais process.cwd() lui-meme, qui n'est pas un choix reel de
// l'utilisateur et polluerait le registre.
let restoredActiveProject = false;
if (workspaceState.activeProjectPath) {
  const restored = workspaceService.validateProjectPath(workspaceState.activeProjectPath);
  if (restored.ok) {
    projectDir = restored.path;
    restoredActiveProject = true;
  } else {
    projectUnavailable = { path: workspaceState.activeProjectPath };
  }
}
let watcher = null;
let orchestration = null; // { master, slave, goal, subtasks, currentIndex, status }
const classicHistory = createClassicHistory();
let activeClassicRecorder = null;

// Toute route qui utilise un "agent" venu de la requete (req.body.agent,
// req.params.agent) comme cle d'objet (agentControl[agent], chatHistory[agent]...)
// DOIT valider avec cette liste explicite avant, jamais avec un simple
// `if (!obj[agent])` : sur un objet litteral classique, `obj["__proto__"]`
// renvoie Object.prototype (une valeur "vraie", qui passe ce genre de test),
// ce qui permettrait a une requete avec agent:"__proto__" de lire/ecrire sur
// le prototype global partage par tous les objets du process (pollution de
// prototype), ou de faire planter le process en appelant une methode
// inexistante dessus (ex: .push()) dans un handler async non protege.
function isValidAgent(agent) {
  return agent === "claude" || agent === "codex";
}

// SEC-P0.7C (revue independante SEC-P0.7B-FIX1, section 3 "ownership_lost
// operator visibility") : busy[agent] a lui seul ne distingue pas une
// occupation ORDINAIRE (temporaire, se resorbe d'elle-meme des que
// l'execution en cours se termine) d'une ownership_lost (PERMANENTE tant
// que l'application n'est pas redemarree — voir executionOwnership.js).
// Utiliser partout le MEME message generique "occupe pour l'instant" pour
// les deux laisserait a tort croire qu'attendre/reessayer suffira. Jamais
// d'instruction a tuer un processus par nom d'executable ici, jamais de
// promesse de recuperation automatique fabriquee.
function describeProviderUnavailability(agent) {
  const label = agent === "claude" ? "Claude" : "Codex";
  const execution = executionOwnership.getExecution(agent);
  if (execution && execution.state === "ownership_lost") {
    return {
      code: "OWNERSHIP_LOST",
      error:
        `${label} : le suivi du processus a ete perdu de facon irrecuperable (harnais disparu). ` +
        `Le processus peut etre encore actif en arriere-plan. Une verification manuelle ` +
        `(gestionnaire des taches) et/ou un redemarrage complet de l'application peuvent etre ` +
        `necessaires pour liberer ${label} a nouveau — ceci n'est PAS une occupation temporaire.`,
    };
  }
  return { code: "BUSY", error: `${label} est occupe pour l'instant.` };
}

// Journal de debogage : trace lisible des evenements significatifs (erreurs,
// changements de statut, arrets manuels...) independante des consoles brutes
// claude/codex, pour repondre a "pourquoi ca a echoue ?" sans avoir a
// recroiser plusieurs sources. Borne en memoire et renvoyee aux nouvelles
// connexions WS pour survivre a un rechargement de page.
const debugLog = [];
const MAX_DEBUG_LOG = 300;

function logDebug(level, message) {
  const entry = { time: Date.now(), level, message };
  debugLog.push(entry);
  if (debugLog.length > MAX_DEBUG_LOG) debugLog.shift();
  broadcast({ type: "debug", entry });
}

// Etat pause/arret manuel par agent. La pause ne peut pas interrompre un
// appel CLI deja en cours (Windows ne permet pas de suspendre un processus
// quelconque comme un vrai SIGSTOP) : elle empeche seulement le PROCHAIN
// appel de demarrer (prochaine sous-tache d'orchestration, prochain message
// de chat...), jusqu'a ce qu'elle soit levee. L'arret, lui, tue reellement
// le processus en cours s'il y en a un.
const agentControl = { claude: { paused: false }, codex: { paused: false } };
const busy = { claude: false, codex: false }; // verrou partage : un agent ne fait qu'une chose a la fois
// SEC-P0.7B-FIX1 : le cycle de vie complet d'une execution runOnce trackee
// (reservation, ownershipId, sortie naturelle, reconciliation de l'arbre,
// arret) vit desormais dans UNE SEULE implementation partagee
// (orchestrator/executionOwnership.js), importee ICI et par les tests —
// jamais un second miroir manuscrit de cette machine a etats (voir la revue
// independante SEC-P0.7B : un miroir fidele peut faire passer une suite de
// tests entiere alors que le vrai code contient un defaut reel).
//
// Invariant central (FIX1) : la duree de vie du PROCESSUS RACINE n'est PAS
// la duree de vie de l'ARBRE POSSEDE. `activeExecutions[provider]` — expose
// ci-dessous par reference stable pour teamService, comme avant — reste
// donc peuple tant que l'arbre entier n'est pas confirme vide (ou que la
// perte du harnais n'est pas confirmee), meme apres que le processus racine
// a lui-meme quitte.
const executionOwnership = createExecutionOwnershipController({
  processTree,
  busy,
  logDebug,
  broadcast,
});
const { activeExecutions } = executionOwnership;
// SEC-P0.7B : currentChild n'est plus une reference a un vrai ChildProcess
// pour une execution runOnce trackee (processTree.spawnTracked ne rend pas
// de ChildProcess : le processus reel vit a l'interieur du harnais). Il est
// conserve ici comme reference d'OBSERVATION uniquement (le record renvoye
// par executionOwnership.getExecution — jamais un objet possedant .kill()).
// Mis a jour en miroir d'activeExecutions dans runOnce (voir plus bas) —
// jamais une deuxieme source de verite independante.
//
// SEC-P0.7C : analyse repo-wide (voir le rapport) — AUCUN appelant de
// production ne peuple plus jamais currentChild avec un vrai ChildProcess
// depuis SEC-P0.7B ; le branchement `currentChild[provider].kill()` dans
// teamService.stopAll etait donc une compatibilite dangereuse et morte
// (jamais empruntee que par un double de test la repeuplant artificiellement)
// — il a ete retire de stopAll. currentChild n'est donc plus transmis a
// teamService du tout (voir createTeamService ci-dessous) ; il reste ici
// uniquement pour d'eventuels diagnostics futurs de ce fichier.
const currentChild = { claude: null, codex: null };
// SEC-P0.7B-FIX1 : ce drapeau partage par provider N'EST PLUS l'autorite
// pour une execution runOnce trackee (voir la revue SEC-P0.7B, defaut
// MEDIUM "stopRequested leak" — corrige : l'intention d'arret vit desormais
// sur le record de CHAQUE execution, voir executionOwnership.js). Conserve
// uniquement pour les chemins non migres (chat/orchestration classique
// affichent encore ce signal a des fins d'UI/journalisation existantes) —
// jamais relu par runOnce/executionOwnership pour decider quoi que ce soit.
const stopRequested = { claude: false, codex: false };

function broadcast(msg) {
  // Historique classique : observe les evenements de l'orchestration en
  // cours (voir orchestrator/classicHistory.js), jamais bloquant.
  if (activeClassicRecorder) {
    try {
      activeClassicRecorder.observe(msg);
    } catch {
      /* l'historique ne doit jamais casser la diffusion */
    }
  }
  const payload = JSON.stringify(msg);
  wss.clients.forEach((client) => {
    if (client.readyState === 1) client.send(payload);
  });
}

// Attend que l'agent soit depause avant de continuer (verifie toutes les
// 500ms). Renvoie immediatement si l'agent n'est pas en pause.
function waitWhilePaused(agent) {
  return new Promise((resolve) => {
    if (!agentControl[agent]?.paused) return resolve();
    const check = () => {
      if (!agentControl[agent]?.paused) resolve();
      else setTimeout(check, 500);
    };
    check();
  });
}

function startWatcher(dir) {
  if (watcher) watcher.close();
  watcher = chokidar.watch(dir, {
    ignored: /(^|[/\\])(\.git|node_modules|\.agent-dashboard-tmp)/,
    ignoreInitial: true,
    depth: 6,
  });
  watcher.on("all", (event, filePath) => {
    broadcast({
      type: "file",
      event,
      file: path.relative(dir, filePath),
      time: Date.now(),
    });
  });
}
startWatcher(projectDir);

// --- Commandes des agents -------------------------------------------------
// Adapte ici si tes CLI utilisent d'autres flags/versions.
// Quand continueSession est vrai, on enchaine sur la derniere session connue
// de ce dossier plutot que d'en ouvrir une nouvelle : c'est le CLI lui-meme
// qui recharge l'historique (avec mise en cache efficace des tokens), au
// lieu qu'on le lui repasse nous-memes en texte a chaque fois.
// Historique des conversations, Etape 2 — priorite explicite, jamais
// ambigue : resumeSessionId (reprise EXPLICITE d'une conversation precise,
// deja verifiee reellement sur disque par teamService.resumeConversation
// avant d'arriver ici) > assignSessionId (Claude uniquement, PREMIER tour
// d'une conversation neuve : assigne l'id CHOISI a la creation, voir
// teamService.createConversation) > continueSession (comportement Etape 1
// inchange, jamais lie a une conversation precise) > rien (session neuve
// anonyme). Verifie reellement sur cette machine (claude --help / codex exec
// resume --help, voir docs/context/CURRENT_STATE.md) :
//  - Claude : `--session-id <uuid>` CHOISIT l'id a la creation ;
//    `-r/--resume <uuid>` reprend EXACTEMENT cette session (pas seulement
//    "la derniere") — les deux flags sont reels sur la version installee.
//  - Codex : `codex exec resume [SESSION_ID] [PROMPT]` accepte un id EXACT
//    en argument positionnel (pas seulement --last) — reel sur la version
//    installee. Codex n'a PAS d'equivalent "--session-id" a la creation :
//    codexSessionId n'est jamais assigne ici, seulement decouvert APRES coup
//    (voir server.js:POST /api/chat, sessionIds.discoverCodexSessionId).
const AGENT_COMMANDS = {
  claude: (prompt, tools, continueSession, resumeSessionId, assignSessionId) => [
    "claude",
    resumeSessionId
      ? ["--resume", resumeSessionId, "-p", prompt, "--allowedTools", tools || "Read,Write,Edit,Bash"]
      : assignSessionId
        ? ["--session-id", assignSessionId, "-p", prompt, "--allowedTools", tools || "Read,Write,Edit,Bash"]
        : continueSession
          ? ["--continue", "-p", prompt, "--allowedTools", tools || "Read,Write,Edit,Bash"]
          : ["-p", prompt, "--allowedTools", tools || "Read,Write,Edit,Bash"],
  ],
  // -c sandbox_mode="workspace-write" : sans ce reglage, `codex exec` tourne
  // en lecture seule par defaut et rejette silencieusement (code de sortie 0
  // quand meme) toute tentative d'ecriture de fichier — l'agent expliquait
  // juste dans sa reponse texte qu'il ne pouvait rien creer. Ce mode limite
  // l'ecriture au dossier de travail (le dossier de projet, passe via cwd
  // au spawn plus bas), sans donner d'acces disque complet. On passe par
  // -c (accepte aussi bien par `exec` que par `exec resume`) plutot que par
  // le raccourci -s/--sandbox, qui n'existe que sur `exec` et fait echouer
  // `exec resume` ("unexpected argument").
  //
  // SEC-P0.7 CRITICAL FIX (audit "Codex .cmd injection") : le PROMPT n'est
  // JAMAIS place ici — codex.cmd (resolu via PATH sur une installation npm
  // Windows standard, voir execResolver.js) est lance par le harnais natif
  // via `cmd.exe /d /s /c "..."` (voir windowsJobLauncher.cs:BuildCommand),
  // qui re-interprete `&`/`|`/`^`/`%`/`<`/`>` independamment des guillemets
  // — un contenu de prompt BRUT en argument y serait un vecteur d'injection
  // de commande reel. `codex exec`/`codex exec resume` lisent nativement
  // leur prompt sur STDIN quand l'argument positionnel est le marqueur
  // litteral "-" (verifie localement via `codex exec --help`/`codex exec
  // resume --help`) — jamais un outil de lecture de fichier agentique/
  // sandboxe (voir server.js:runOnce, qui livre le VRAI contenu via
  // stdinFilePath, jamais via cet argument). Le premier parametre de cette
  // fonction est donc desormais delibérement IGNORE : ce tableau ne doit
  // plus jamais contenir de texte derive du prompt, quel que soit ce qui lui
  // est passe.
  codex: (_prompt, capabilities, continueSession, resumeSessionId) => [
    "codex",
    resumeSessionId
      ? ["exec", "resume", resumeSessionId, "-c", `sandbox_mode=\"${capabilities.sandboxMode}\"`, "--skip-git-repo-check", "-"]
      : continueSession
        ? ["exec", "resume", "--last", "-c", `sandbox_mode=\"${capabilities.sandboxMode}\"`, "--skip-git-repo-check", "-"]
        : ["exec", "-c", `sandbox_mode=\"${capabilities.sandboxMode}\"`, "--skip-git-repo-check", "-"],
  ],
};

// --- Routes API ------------------------------------------------------------
app.post("/api/bootstrap/exchange", (req, res) => {
  const code = req.body && typeof req.body.code === "string" ? req.body.code : "";
  const result = localAuth.consumeBootstrap(code, "browser", req.ip || req.socket.remoteAddress || "unknown");
  if (!result.ok) return res.status(401).json({ ok: false, error: "Bootstrap invalide." });
  res.setHeader("Set-Cookie", result.cookie);
  res.json({ ok: true, authenticated: true });
});

app.get("/api/session/status", (req, res) => {
  const session = localAuth.authenticateRequest(req);
  res.json({ authenticated: Boolean(session) });
});

app.get("/api/config", (_req, res) => {
  res.json({ projectDir, recentProjects: workspaceState.recentProjects, projectUnavailable });
});

// --- VM runner POC --------------------------------------------------------
// Le navigateur ne choisit jamais le chemin Exchange. Celui-ci appartient
// a la configuration locale de confiance du process Agent Dashboard.
function getVmExchangeDir() {
  return typeof process.env.AGENT_DASHBOARD_VM_EXCHANGE_DIR === "string"
    ? process.env.AGENT_DASHBOARD_VM_EXCHANGE_DIR.trim()
    : "";
}

const executionBackend = createExecutionBackend({
  // Cette frontiere prepare la selection future sans modifier les appels
  // runOnce existants : en l'absence de backend demande, le meme runOnce
  // local recoit exactement les memes champs.
  executeLocal: ({ provider, prompt, tools, continueSession, options }) =>
    runOnce(provider, prompt, tools, continueSession, options),
  getVmExchangeDir,
});

function vmBridgeStatus(code) {
  if (code === "INVALID_JOB_ID" || code === "INVALID_JOB_INPUT") return 400;
  if (code === "JOB_INPUT_TOO_LARGE") return 413;
  if (code === "JOB_ALREADY_EXISTS") return 409;
  if (code === "RESULT_NOT_FOUND") return 404;
  if (
    code === "INVALID_EXCHANGE_DIR" ||
    code === "EXCHANGE_DIR_NOT_ABSOLUTE" ||
    code === "EXCHANGE_DIR_NOT_FOUND" ||
    code === "EXCHANGE_DIR_NOT_DIRECTORY" ||
    code === "INBOX_NOT_FOUND" ||
    code === "OUTBOX_NOT_FOUND"
  ) return 503;
  return 500;
}

function vmExecutionStatus(code) {
  if (code === "VM_CODEX_NOT_SUPPORTED") return 501;
  if (code === "VM_RESULT_TIMEOUT" || code === "VM_EXECUTION_TIMEOUT") return 504;
  if (code === "VM_PROJECT_CONTEXT_UNAVAILABLE") return 422;
  if (
    code === "INVALID_VM_PROVIDER" ||
    code === "INVALID_VM_PROMPT" ||
    code === "INVALID_VM_TIMEOUT" ||
    code === "INVALID_VM_POLL_INTERVAL" ||
    code === "INVALID_JOB_ID"
  ) return 400;
  if (code === "JOB_INPUT_TOO_LARGE" || code === "RESULT_TOO_LARGE") return 413;
  if (code === "JOB_ALREADY_EXISTS") return 409;
  if (
    code === "VM_RUNNER_NOT_CONFIGURED" ||
    code === "INVALID_EXCHANGE_DIR" ||
    code === "EXCHANGE_DIR_NOT_ABSOLUTE" ||
    code === "EXCHANGE_DIR_NOT_FOUND" ||
    code === "EXCHANGE_DIR_NOT_DIRECTORY" ||
    code === "INBOX_NOT_FOUND" ||
    code === "OUTBOX_NOT_FOUND"
  ) return 503;
  return 502;
}

function publicVmExecutionResult(result) {
  const response = { ok: result.ok === true };
  for (const key of ["code", "status", "jobId", "mode", "rc", "output", "timeoutMs"]) {
    if (result[key] !== undefined) response[key] = result[key];
  }
  return response;
}

app.post("/api/vm/jobs", (req, res) => {
  const exchangeDir = getVmExchangeDir();
  if (!exchangeDir) {
    return res.status(503).json({ ok: false, code: "VM_RUNNER_NOT_CONFIGURED" });
  }

  const result = vmRunnerBridge.submitTextJob({
    exchangeDir,
    jobId: req.body && req.body.jobId,
    input: req.body && req.body.input,
  });

  if (!result.ok) {
    return res.status(vmBridgeStatus(result.code)).json({
      ok: false,
      code: result.code,
    });
  }

  return res.status(201).json({
    ok: true,
    jobId: result.jobId,
  });
});

app.get("/api/vm/jobs/:jobId/result", (req, res) => {
  const exchangeDir = getVmExchangeDir();
  if (!exchangeDir) {
    return res.status(503).json({ ok: false, code: "VM_RUNNER_NOT_CONFIGURED" });
  }

  const result = vmRunnerBridge.readTextResult({
    exchangeDir,
    jobId: req.params.jobId,
  });

  if (!result.ok) {
    return res.status(vmBridgeStatus(result.code)).json({
      ok: false,
      code: result.code,
    });
  }

  return res.json({
    ok: true,
    jobId: result.jobId,
    content: result.content,
  });
});

// Probe Claude non mutatif. Le serveur choisit le jobId, le prompt fixe, le
// wire protocol et le polling borne. Cette route ne prend aucun cwd/projet et
// ne peut donc pas etre detournee pour executer une tache de code dans la VM.
app.post("/api/vm/execution-probe", async (req, res) => {
  try {
    const provider = req.body && req.body.provider;
    const jobId = `probe-${Date.now().toString(36)}-${crypto.randomBytes(6).toString("hex")}`;
    const result = await executionBackend.execute({
      backend: "vm",
      provider,
      jobId,
      prompt: "Reply exactly: UI_CLAUDE_VM_OK",
    });
    const body = publicVmExecutionResult(result);

    return res.status(result.ok ? 200 : vmExecutionStatus(result.code)).json(body);
  } catch {
    return res.status(502).json({ ok: false, code: "VM_EXECUTION_FAILED" });
  }
});

// Verite terrain pour savoir si Claude/Codex sont vraiment connectes : on
// interroge directement la commande de statut de chaque CLI (`claude auth
// status`, `codex login status`) plutot que de deviner a partir de la simple
// presence d'un fichier sur le disque. Un fichier de jeton peut exister mais
// etre perime/invalide ; ces commandes, elles, refletent l'etat reellement
// utilise par `claude -p` / `codex exec`, sans consommer le moindre token
// (aucun appel au modele, juste une verification locale/de session).
const CLAUDE_CREDENTIALS_FILE = path.join(os.homedir(), ".claude", ".credentials.json");
const CODEX_AUTH_CANDIDATES = [
  path.join(os.homedir(), ".codex", "auth.json"),
  path.join(os.homedir(), ".codex", "credentials.json"),
];

// Filet de securite seulement : si `claude auth status` echouait pour une
// raison quelconque (CLI introuvable dans le PATH de ce process, version
// trop ancienne sans cette sous-commande...), on retombe sur l'ancienne
// verification par fichier plutot que d'afficher "non connecte" a tort.
function hasClaudeTokenFallback() {
  if (process.env.CLAUDE_CODE_OAUTH_TOKEN) return true;
  try {
    return fs.readFileSync(CLAUDE_CREDENTIALS_FILE, "utf8").trim().length > 0;
  } catch {
    return false;
  }
}

function hasCodexTokenFallback() {
  for (const f of CODEX_AUTH_CANDIDATES) {
    try {
      if (fs.readFileSync(f, "utf8").trim().length > 0) return true;
    } catch {}
  }
  return false;
}

// `codex login status` ne renvoie qu'un texte ("Logged in using ChatGPT"),
// sans email, contrairement a `claude auth status --json` — d'ou l'email
// affiche pour Claude mais pas pour Codex dans l'UI. On recupere l'email de
// la meme facon que Claude en lisant le claim "email" du JWT id_token deja
// present dans le fichier d'identifiants local (aucun appel reseau, aucun
// jeton supplementaire, juste decoder ce qui est deja sur le disque).
function getCodexEmail() {
  for (const f of CODEX_AUTH_CANDIDATES) {
    try {
      const idToken = JSON.parse(fs.readFileSync(f, "utf8"))?.tokens?.id_token;
      const payloadB64 = idToken?.split(".")[1];
      if (!payloadB64) continue;
      const email = JSON.parse(Buffer.from(payloadB64, "base64url").toString("utf8"))?.email;
      if (email) return email;
    } catch {}
  }
  return null;
}

// Lance une commande courte (verification de statut, pas une tache) et
// capture sa sortie. Distinct de runOnce : pas de fichier prompt, pas de
// gestion de session, timeout court — pour des commandes qui repondent en
// une fraction de seconde a partir de l'etat local du CLI.
function runQuick(cmd, args, timeoutMs = 8000) {
  return new Promise((resolve) => {
    // SEC-P0.1 : voir orchestrator/execResolver.js — jamais spawn(cmd, ...)
    // avec un nom non qualifie ("claude"/"codex"), meme sans cwd explicite
    // ici (donc process.cwd() du serveur par defaut) : la resolution passe
    // toujours par le meme chemin de confiance, jamais une exception au cas
    // par cas selon que cwd est explicite ou non.
    const resolvedPath = resolveTrustedExecutable(cmd);
    if (!resolvedPath) {
      resolve({ code: -1, output: "", error: `${cmd} introuvable dans un repertoire de confiance (PATH).` });
      return;
    }
    let child;
    try {
      child = spawn(resolvedPath, args, { stdio: ["ignore", "pipe", "pipe"], shell: false });
    } catch (err) {
      resolve({ code: -1, output: "", error: err.message });
      return;
    }
    let output = "";
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try { child.kill(); } catch {}
      resolve({ code: -1, output, error: "timeout" });
    }, timeoutMs);
    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };
    child.stdout.on("data", (d) => { output += d.toString(); });
    child.stderr.on("data", (d) => { output += d.toString(); });
    child.on("close", (code) => finish({ code, output }));
    child.on("error", (err) => finish({ code: -1, output, error: err.message }));
  });
}

// Petit cache (3s) : ces verifications ne coutent aucun token, mais
// /api/auth/status est interroge toutes les 2s pendant qu'une connexion est
// en cours (voir startCredentialsPoll cote client) — inutile de relancer le
// CLI a chaque fois.
const authStatusCache = { claude: null, codex: null };
const AUTH_STATUS_TTL = 3000;

// "force" (P1.4, failover provider) : ignore le cache pour obtenir un
// statut a jour juste apres un incident candidat — tous les appels
// existants (analyze(), /api/auth/status, le flux de login) n'en passent
// jamais et gardent donc exactement leur comportement d'avant.
async function checkClaudeAuth(force = false) {
  const cached = authStatusCache.claude;
  if (!force && cached && Date.now() - cached.time < AUTH_STATUS_TTL) return cached.value;
  const res = await runQuick("claude", ["auth", "status", "--json"]);
  let value = { connected: false };
  try {
    const parsed = JSON.parse(res.output);
    if (parsed.loggedIn) value = { connected: true, email: parsed.email, subscriptionType: parsed.subscriptionType };
  } catch {}
  if (!value.connected && hasClaudeTokenFallback()) value = { connected: true };
  authStatusCache.claude = { value, time: Date.now() };
  return value;
}

async function checkCodexAuth(force = false) {
  const cached = authStatusCache.codex;
  if (!force && cached && Date.now() - cached.time < AUTH_STATUS_TTL) return cached.value;
  const res = await runQuick("codex", ["login", "status"]);
  const connected = res.code === 0 && /logged in/i.test(res.output);
  const value = { connected: connected || hasCodexTokenFallback() };
  if (value.connected) {
    const email = getCodexEmail();
    if (email) value.email = email;
  }
  authStatusCache.codex = { value, time: Date.now() };
  return value;
}

app.get("/api/auth/status", async (_req, res) => {
  const [claude, codex] = await Promise.all([checkClaudeAuth(), checkCodexAuth()]);
  res.json({ claude: claude.connected, codex: codex.connected, claudeEmail: claude.email, codexEmail: codex.email });
});

// Messages FR pour les codes d'erreur de validation du chemin (voir
// workspaceService.validateProjectPath) — le frontend traduit lui-meme les
// codes qu'il connait (voir workspace.* dans i18n.js) et ne retombe sur ce
// texte que si un jour une entree malformee produit un code inattendu.
const CONFIG_ERROR_MESSAGES = {
  INVALID_PATH: "Dossier introuvable.",
  PATH_NOT_ABSOLUTE: "Le chemin doit etre absolu.",
  NOT_FOUND: "Dossier introuvable.",
  NOT_A_DIRECTORY: "Ce chemin n'est pas un dossier.",
};

app.post("/api/config", (req, res) => {
  const { dir } = req.body || {};

  // Decision complete (validation + protection run actif) deleguee a
  // workspaceService.attemptProjectSwitch — la MEME fonction que
  // test/workspaceService.test.js exerce directement, pour que ces tests
  // prouvent reellement le comportement de cette route, pas une
  // reimplementation separee qui pourrait diverger. teamService.getState()
  // derive le run courant du projectDir ACTUEL (avant tout changement ici),
  // donc c'est bien le run du projet qu'on s'apprete a quitter qui est
  // verifie — jamais arrete automatiquement, seulement refuse.
  const activeState = teamService.getState();
  const attempt = workspaceService.attemptProjectSwitch({ dir, activeRun: activeState.run, activeStatuses: ACTIVE_RUN_STATUSES });
  if (!attempt.ok) {
    if (attempt.code === "PROJECT_SWITCH_BLOCKED_ACTIVE_RUN") {
      return res.status(409).json({
        ok: false,
        error: "Un run est actuellement en cours. Arretez ou terminez le run avant de changer de projet.",
        code: attempt.code,
      });
    }
    return res.status(400).json({ ok: false, error: CONFIG_ERROR_MESSAGES[attempt.code] || "Dossier introuvable.", code: attempt.code });
  }

  const previousProjectDir = projectDir;
  projectDir = attempt.path;
  projectUnavailable = null;
  // HIST-V1A : enregistre cette ouverture explicite dans le registre de
  // projets (state.projects) — chemin deja valide par attemptProjectSwitch
  // ci-dessus, teamService deja pret (cette route ne peut s'executer
  // qu'apres teamService.init(), voir l'ordre du fichier). N'a AUCUN rapport
  // avec workspaceState/recentProjects juste en dessous : deux registres
  // distincts (voir l'audit "Workspace History Discovery" section 3), aucun
  // des deux ne remplace l'autre.
  teamService.registerProjectOpen(projectDir);
  startWatcher(projectDir);
  // Cliquer sur "Utiliser" repart sur une session neuve pour ce dossier :
  // --continue / resume est scope par dossier de toute facon, et ca donne un
  // moyen simple de redemarrer volontairement une conversation.
  resetSessions();
  // Le projet qu'on QUITTE entre aussi dans les recents (sinon impossible
  // d'y revenir facilement juste apres l'avoir quitte) — enregistre AVANT
  // le nouveau projet : withRecentProject place toujours son argument en
  // tete, donc cet ordre garantit que le NOUVEAU projet reste bien le
  // premier de la liste.
  if (workspaceService.normalizeProjectPath(previousProjectDir) !== workspaceService.normalizeProjectPath(projectDir)) {
    workspaceState = workspaceService.withRecentProject(workspaceState, previousProjectDir, Date.now() - 1);
  }
  workspaceState = workspaceService.withRecentProject(workspaceState, projectDir);
  try {
    workspaceService.saveState(workspaceState);
  } catch (err) {
    logDebug("error", `Persistance workspace : echec d'ecriture (${err.message}).`);
  }
  broadcast({ type: "config", projectDir, recentProjects: workspaceState.recentProjects, projectUnavailable });
  res.json({ ok: true, projectDir, recentProjects: workspaceState.recentProjects });
});

// --- Arret / pause manuels d'un agent ---------------------------------------
// SEC-P0.7B-FIX1 : toute la decision vit dans executionOwnership.stopExecution
// (UNE SEULE implementation, partagee avec les tests — voir la revue
// independante SEC-P0.7B). Cette route ne fait plus que traduire son
// resultat en reponse HTTP. Invariant central : l'ownership reste
// adressable ("not_running" n'est jamais renvoye) tant qu'une execution
// reste enregistree — y compris pendant la reconciliation post-sortie-
// naturelle et en etat ownership_lost (voir executionOwnership.js) — et
// PENDING_START ne rapporte plus jamais ok:true avant confirmation reelle
// (voir SEC-P0.7B, defaut MEDIUM corrige : "STOP_PENDING" ci-dessous).
app.post("/api/agent/stop", async (req, res) => {
  const { agent } = req.body || {};
  if (!isValidAgent(agent)) return res.status(400).json({ ok: false, error: "Agent inconnu." });
  const label = agent === "claude" ? "Claude" : "Codex";

  let outcome;
  try {
    outcome = await executionOwnership.stopExecution(agent);
  } catch (err) {
    return res.status(500).json({ ok: false, code: "INTERNAL_ERROR", error: "Erreur interne lors de l'arret." });
  }

  logDebug(
    "info",
    `stop-tracked provider=${agent} executionId=${outcome.executionId || "-"} outcome=${outcome.outcome} reasonCode=${(outcome.result && outcome.result.reasonCode) || "-"}`
  );

  if (outcome.outcome === "not_running") {
    return res.status(409).json({ ok: false, code: "NOT_RUNNING", error: `${label} ne travaille sur rien actuellement.` });
  }

  if (outcome.outcome === "pending") {
    // SEC-P0.7B-FIX1 : jamais ok:true avant confirmation reelle (l'ancien
    // PENDING_START le faisait a tort — voir la revue SEC-P0.7B). 202
    // Accepted + ok:false explicite : ni un succes, ni une erreur classique
    // — l'intention est enregistree sur CETTE execution precise
    // (executionOwnership.js), sera appliquee des que l'ownership sera
    // connue, et son resultat final sera diffuse via le meme evenement
    // WebSocket "agent-control" que STOPPED/OWNERSHIP_LOST/TIMEOUT ci-
    // dessous (voir executionOwnership.js:performBoundedStop) — jamais un
    // resultat qui disparait silencieusement.
    return res.status(202).json({
      ok: false,
      code: "STOP_PENDING",
      pending: true,
      executionId: outcome.executionId,
      message: `${label} demarre encore ; l'arret sera applique et confirme des que possible (voir la notification de statut).`,
    });
  }

  if (outcome.outcome === "stopped") {
    logDebug("error", `${label} arrete manuellement par l'utilisateur (ownership terminee et verifiee).`);
    return res.json({ ok: true, code: "STOPPED" });
  }

  if (outcome.outcome === "ownership_lost") {
    logDebug("error", `SEC-P0.7B: ${label} — PROCESS_TREE_HARNESS_LOST, capacite de terminaison perdue. Intervention manuelle possible.`);
    return res.status(500).json({
      ok: false,
      code: "OWNERSHIP_LOST",
      error: `${label} : la capacite de suivi/arret du processus a ete perdue. Le processus peut rester actif ; une intervention manuelle (gestionnaire des taches) peut etre necessaire.`,
    });
  }

  // timeout_exhausted : jamais un succes, ownership INTACTE (voir
  // executionOwnership.js) — un nouvel appel utilisateur a cette meme route
  // retentera sur la meme ownership.
  logDebug("error", `SEC-P0.7B: ${label} — retries de Stop epuises (reasonCode=${outcome.result && outcome.result.reasonCode}).`);
  return res.status(503).json({
    ok: false,
    code: "STOP_TIMEOUT_EXHAUSTED",
    retryable: true,
    error: `${label} : l'arret n'a pas pu etre confirme apres plusieurs tentatives. Reessaie.`,
  });
});

app.post("/api/agent/pause", (req, res) => {
  const { agent, paused } = req.body || {};
  if (!isValidAgent(agent)) return res.status(400).json({ ok: false, error: "Agent inconnu." });
  agentControl[agent].paused = !!paused;
  const label = agent === "claude" ? "Claude" : "Codex";
  logDebug("info", `${label} ${paused ? "mis en pause" : "remis en route"} par l'utilisateur.`);
  broadcast({ type: "agent-control", agent, paused: agentControl[agent].paused });
  res.json({ ok: true, paused: agentControl[agent].paused });
});

// --- Connexion aux comptes depuis l'application (pas de terminal a ouvrir) --
// Ces commandes ouvrent elles-memes le navigateur pour la page de connexion
// (comportement natif des deux CLI) : l'app se contente de les lancer et de
// recuperer le resultat, sans jamais voir ni stocker de mot de passe.
const AUTH_COMMANDS = {
  claude: () => ["claude", ["setup-token"]],
  codex: () => ["codex", ["login"]],
};

const authBusy = { claude: false, codex: false }; // evite les connexions multiples en parallele

function runAuthFlow(agent, onToken) {
  return new Promise((resolve) => {
    const [cmd, args] = AUTH_COMMANDS[agent]();
    // SEC-P0.1 : cwd ci-dessous est le dossier de projet choisi par
    // l'utilisateur (pas de confiance, voir execResolver.js) — resolution en
    // chemin absolu via PATH uniquement, avant tout spawn.
    const resolvedPath = resolveTrustedExecutable(cmd);
    if (!resolvedPath) {
      resolve({ code: -1, output: "", error: `${cmd} introuvable dans un repertoire de confiance (PATH).` });
      return;
    }
    let child;
    try {
      // stdin en "pipe" (pas "ignore") : certaines versions de `claude
      // setup-token` attendent un appui sur Entree APRES la confirmation
      // dans le navigateur pour terminer proprement. Avec stdin ferme, cette
      // attente ne se termine jamais et le bouton reste bloque sur "connexion
      // en cours" meme quand la connexion a reussi cote navigateur.
      child = spawn(resolvedPath, args, { cwd: projectDir, stdio: ["pipe", "pipe", "pipe"], shell: false });
    } catch (err) {
      resolve({ code: -1, output: "", error: err.message });
      return;
    }
    // Ecrire sur stdin apres que le processus ait deja ferme la sienne (ex:
    // il vient de se terminer juste avant notre envoi) declenche une erreur
    // EPIPE asynchrone sur le flux, pas une exception classique — sans ce
    // gestionnaire, ça faisait planter tout le serveur.
    child.stdin.on("error", () => {});
    try { child.stdin.write("\n"); } catch {}

    let output = "";
    let settled = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      clearInterval(heartbeat);
      try { child.stdin.end(); } catch {}
      resolve(result);
    };

    // Filet de securite : si la commande ne se termine jamais (ex: attend une
    // confirmation qu'on ne peut pas lui donner), on ne laisse pas le bouton
    // tourner indefiniment — on signale l'echec et on arrete le processus.
    const timeout = setTimeout(() => {
      try { child.kill(); } catch {}
      finish({ code: -1, output, error: "Delai depasse (2 min) sans confirmation." });
    }, 120000);

    // Signal de vie toutes les 15s : sans ca, un silence prolonge est
    // ambigu (processus bloque ? deja mort ? encore en train d'attendre le
    // navigateur ?). Ce message confirme juste qu'on attend toujours.
    const heartbeat = setInterval(() => {
      broadcast(safeAuthEvent(agent, "waiting-for-user"));
    }, 15000);

    const checkForToken = () => {
      if (!onToken) return;
      const found = onToken(output);
      if (found) finish({ code: 0, output, earlyToken: found });
    };

    child.stdout.on("data", (d) => {
      const text = d.toString();
      output += text;
      // Nouvelle tentative d'envoyer Entree a chaque nouvelle sortie : si le
      // programme affiche une invite ("Press Enter to continue...") juste
      // apres la redirection du navigateur, ce retour a la ligne la debloque.
      try { child.stdin.write("\n"); } catch {}
      checkForToken();
    });
    child.stderr.on("data", (d) => {
      const text = d.toString();
      output += text;
      // Le jeton peut arriver sur stderr selon la version du CLI : on
      // verifie ici aussi, pas seulement sur stdout.
      checkForToken();
    });
    child.on("close", (code) => finish({ code, output }));
    child.on("error", (err) => finish({ code: -1, output, error: err.message }));
  });
}

app.post("/api/auth/login", async (req, res) => {
  const { agent } = req.body || {};
  if (!AUTH_COMMANDS[agent]) return res.status(400).json({ ok: false, error: "Agent inconnu." });
  if (authBusy[agent]) return res.status(409).json({ ok: false, error: "Une connexion est deja en cours pour cet agent." });

  res.json({ ok: true }); // le deroule (ouverture du navigateur, etc.) part sur le websocket

  // Si le CLI est deja connecte de son cote (ex: `claude auth login` ou
  // `codex login` deja fait dans un terminal avant de lancer l'app), inutile
  // de relancer toute la procedure OAuth : ca ouvrirait un navigateur pour
  // rien et c'est precisement ce qui donne l'impression trompeuse de "ca dit
  // connecte mais rien ne se passe" — en verite rien n'a besoin de se passer,
  // c'etait deja bon.
  authStatusCache[agent] = null;
  const already = agent === "claude" ? await checkClaudeAuth() : await checkCodexAuth();
  if (already.connected) {
    broadcast({ ...safeAuthEvent(agent, "authenticated"), email: already.email });
    return;
  }

  authBusy[agent] = true;
  broadcast(safeAuthEvent(agent, "started"));

  // Pour Claude, on n'attend pas que le processus se termine tout seul (il
  // peut rester ouvert apres coup) : des que le jeton apparait dans sa
  // sortie, on considere la procedure terminee, mais la connexion n'est
  // annoncee "reussie" qu'apres verification reelle via `claude auth
  // status` / `codex login status` juste en dessous — pas sur la seule foi
  // du texte affiche par le CLI, qui peut arriver avant que la connexion
  // soit reellement etablie cote serveur.
  const tokenMatcher = agent === "claude" ? (out) => out.match(/sk-ant-[a-zA-Z0-9-]{20,}/)?.[0] : null;
  const result = await runAuthFlow(agent, tokenMatcher);
  authBusy[agent] = false;

  if (agent === "claude") {
    const token = result.earlyToken || result.output.match(/sk-ant-[a-zA-Z0-9-]{20,}/)?.[0];
    if (token) {
      process.env.CLAUDE_CODE_OAUTH_TOKEN = token;
      try {
        fs.mkdirSync(path.dirname(CLAUDE_TOKEN_FILE), { recursive: true });
        fs.writeFileSync(CLAUDE_TOKEN_FILE, token);
      } catch {}
    }
  }

  authStatusCache[agent] = null; // force une re-verification a jour
  const verified = agent === "claude" ? await checkClaudeAuth() : await checkCodexAuth();
  if (verified.connected) {
    broadcast({ ...safeAuthEvent(agent, "authenticated"), email: verified.email });
  } else {
    const label = agent === "claude" ? "Claude" : "Codex";
    broadcast(safeAuthEvent(agent, "failed", result.error ? "provider_authentication_failed" : "not_confirmed"));
  }
});

// --- Consommation de tokens en direct ---------------------------------------
usageTracker.initBaseline();

app.get("/api/usage", (_req, res) => res.json(usageTracker.state));

app.post("/api/usage/reset", (_req, res) => {
  usageTracker.reset();
  broadcast({ type: "usage", ...usageTracker.state });
  res.json({ ok: true });
});

setInterval(() => {
  const changedClaude = usageTracker.scanClaude();
  const changedCodex = usageTracker.scanCodex();
  if (changedClaude || changedCodex) {
    usageTracker.persist();
    broadcast({ type: "usage", ...usageTracker.state });
  }
}, 4000);

const chatHistory = { claude: [], codex: [] }; // fils de discussion persistants (en memoire)

app.get("/api/chat/:agent", (req, res) => {
  const { agent } = req.params;
  if (!isValidAgent(agent)) return res.status(400).json({ ok: false, error: "Agent inconnu." });
  res.json({ ok: true, history: chatHistory[agent] });
});

app.post("/api/chat", async (req, res) => {
  const { agent, message, conversationId, resume } = req.body || {};
  if (!isValidAgent(agent)) return res.status(400).json({ ok: false, error: "Agent inconnu." });
  if (!message || !message.trim()) return res.status(400).json({ ok: false, error: "Message vide." });
  if (busy[agent]) {
    const info = describeProviderUnavailability(agent);
    return res.status(409).json({ ok: false, code: info.code, error: info.error });
  }
  if (agentControl[agent]?.paused) {
    return res.status(409).json({ ok: false, error: `${agent === "claude" ? "Claude" : "Codex"} est en pause — remets-le en route avant de lui ecrire.` });
  }
  // Historique des conversations (Etape 2) : une reprise EXPLICITE exige de
  // savoir LAQUELLE reprendre — jamais devinee. Rejet AVANT tout le reste
  // (busy/paused deja verifies ci-dessus restent la premiere ligne de
  // defense commune aux deux chemins).
  if (resume === true && (typeof conversationId !== "string" || !conversationId)) {
    return res.status(400).json({ ok: false, code: "MISSING_CONVERSATION_ID", error: "Une reprise explicite exige un conversationId." });
  }
  const chatContext = projectContext.captureProjectContext(projectDir);
  if (!chatContext.ok) return res.status(409).json({ ok: false, error: chatContext.code });

  const userTurn = { role: "user", text: message.trim(), time: Date.now() };

  // Historique des conversations (Etape 1) : conversationId optionnel, pour
  // compatibilite avec un appelant qui ne connait pas encore la
  // fonctionnalite (aucun changement de comportement dans ce cas — voir
  // test/chatRoute.test.js, inchange). Fourni : la persistance DOIT reussir
  // AVANT tout appel a runOnce, jamais un agent lance pour un tour qu'on
  // n'a pas pu sauvegarder. Le resultat (turnCount APRES ce tour) sert plus
  // bas a detecter le tout premier tour d'une conversation neuve (Etape 2 :
  // c'est le seul moment ou Claude recoit --session-id, voir plus bas).
  let userAppendResult = null;
  if (typeof conversationId === "string" && conversationId) {
    try {
      userAppendResult = teamService.appendConversationTurn({ projectId: chatContext.context.projectId, conversationId, agent, turn: userTurn });
    } catch (err) {
      return sendTeamError(res, err, null);
    }
  }

  // Historique des conversations (Etape 2) : reprise EXPLICITE — RE-verifiee
  // ici independamment de tout appel prealable a POST .../resume (jamais une
  // confiance dans une verification passee, voir teamService.resumeConversation :
  // un fichier de session peut disparaitre entre les deux). Echec -> refus
  // clair AVANT tout appel a runOnce, jamais --continue/resume --last comme
  // repli silencieux.
  let resumeSessionId = null;
  if (resume === true) {
    try {
      const resumed = teamService.resumeConversation({ projectId: chatContext.context.projectId, conversationId });
      resumeSessionId = resumed.sessionId;
    } catch (err) {
      return sendTeamError(res, err, null);
    }
  }

  chatHistory[agent].push(userTurn);
  broadcast({ type: "chat", agent, turn: userTurn });
  res.json({ ok: true }); // la reponse de l'agent arrive ensuite par websocket

  broadcast({ type: "chat-status", agent, status: "thinking" });
  // On envoie uniquement le nouveau message : si une session existe deja pour
  // cet agent dans ce dossier, --continue / resume lui fait retrouver tout
  // l'historique lui-meme (avec mise en cache des tokens), au lieu qu'on le
  // lui repasse nous-memes en texte a chaque fois — c'est ce qui faisait
  // grimper la consommation de tokens au fil d'une conversation. Ce
  // comportement (continueSession, flag global par agent) reste EXACTEMENT
  // celui d'Etape 1 pour toute conversation LIVE non reprise explicitement.
  //
  // Etape 2 : `assignSessionId` seulement pour le tout PREMIER tour d'une
  // conversation Claude neuve (turnCount vient de passer a 1 ci-dessus) —
  // assigne l'id CHOISI a la creation (voir teamService.createConversation)
  // via --session-id, jamais --continue pour ce tour precis (sinon Claude
  // choisirait lui-meme un id, jamais celui qu'on a deja stocke). Codex n'a
  // pas d'equivalent : codexSessionId est decouvert apres coup, plus bas.
  // Ignore silencieusement si `resume` est deja actif (priorite geree dans
  // AGENT_COMMANDS de toute facon, mais inutile de le calculer ici).
  const isFirstTurn = !!userAppendResult && userAppendResult.turnCount === 1;
  const assignSessionId = !resumeSessionId && isFirstTurn && agent === "claude" && userAppendResult
    ? userAppendResult.claudeSessionId
    : null;
  const turnStartedAt = Date.now();
  const result = await module.exports.runOnce(agent, userTurn.text, "Read,Write,Edit,Bash", agentSessionStarted[agent], {
    cwd: chatContext.context.root,
    resumeSessionId,
    assignSessionId,
  });

  const authError = detectAuthError(agent, providerResultText(result));
  if (authError) logDebug("error", `Chat ${agent === "claude" ? "Claude" : "Codex"} : ${authError}`);
  // `id` (Etape 1, correctif revue) : identifiant STABLE de ce tour, genere
  // UNE SEULE fois ici, jamais regenere par un re-essai — c'est cet id qui
  // permet a POST .../turns (ci-dessous) de re-sauvegarder ce MEME tour sans
  // jamais creer de doublon (voir teamService.appendConversationTurn).
  const successfulFunctionalOutput = (result.output || "").trim() || "(pas de reponse)";
  // SANDBOX-P1 : code 0 + pas d'erreur ne suffit plus seul a prouver un
  // succes quand runOnce a lui-meme signale son repli (result.sandboxNotWritable,
  // detecte sur la sortie du processus, jamais sur un fichier partage — voir
  // runOnce). Le texte reel de l'agent reste affiche integralement (jamais
  // masque), un avertissement explicite s'y ajoute plutot que de le
  // remplacer. Si le processus a au contraire echoue bruyamment pour la
  // meme cause (code != 0), le diagnostic existant continue de s'afficher
  // tel quel ; seul le marqueur `reason` ci-dessous est ajoute, pour que
  // l'UI puisse le distinguer sans changer le texte deja affiche.
  const apparentSuccessButSandboxNotWritable =
    result.sandboxNotWritable && result.code === 0 && !result.error && !result.stoppedByUser && !authError;
  // SEC-P1E : diagnostic precis du sandbox reellement applique (voir
  // auditCodexSandbox). Le marqueur SANDBOX_NOT_WRITABLE existant garde la
  // priorite (meme sens qu'avant). Un UNVERIFIED sans autre indice (simple
  // absence de metadonnees) n'est jamais affiche comme un probleme.
  const sandboxReason = chatSandboxReason(result);
  const apparentSuccessButSandboxDowngraded =
    sandboxReason === codexSandboxAudit.CODES.DOWNGRADED && result.code === 0 && !result.error && !authError;
  const agentTurn = {
    id: crypto.randomUUID(),
    role: "agent",
    text: result.stoppedByUser
      ? "(arrete par l'utilisateur)"
      : authError
        ? authError
        : apparentSuccessButSandboxNotWritable
          ? `${successfulFunctionalOutput}\n\n[sandbox Windows non confirme en ecriture] Codex a repondu normalement, mais son sandbox n'a pas pu confirmer l'ecriture demandee (workspace-write) — verifie les fichiers avant de t'y fier.`
          : apparentSuccessButSandboxDowngraded
            ? `${successfulFunctionalOutput}\n\n[sandbox Codex restreint] Codex a applique ${result.codexSandbox.appliedMode} au lieu de ${result.codexSandbox.requestedMode} : aucune ecriture ni commande n'est garantie.`
            : (result.code === 0 && !result.error ? successfulFunctionalOutput : providerFailureDiagnostic(result)),
    time: Date.now(),
  };
  if (result.sandboxNotWritable) agentTurn.reason = "SANDBOX_NOT_WRITABLE";
  else if (sandboxReason) {
    agentTurn.reason = sandboxReason;
    agentTurn.sandbox = { requested: result.codexSandbox.requestedMode, applied: result.codexSandbox.appliedMode || null };
  }
  // Le tour est toujours montre a l'utilisateur immediatement (broadcast
  // "chat"), QUE sa sauvegarde reussisse ou non ci-dessous — c'est
  // precisement pour ca qu'un echec de sauvegarde doit rester VISIBLE
  // explicitement (broadcast "chat-turn-save-failed" plus bas) plutot que
  // silencieux : l'utilisateur voit deja la reponse, il doit aussi savoir
  // si elle a ete conservee.
  chatHistory[agent].push(agentTurn);
  broadcast({ type: "chat", agent, turn: agentTurn });

  if (typeof conversationId === "string" && conversationId) {
    // Historique des conversations (Etape 2) : Codex n'assigne son
    // session_id qu'APRES coup (verifie reellement : `codex exec --help`
    // n'a aucun equivalent de --session-id) — decouvert ici, UNE SEULE fois,
    // au tout premier tour d'une conversation Codex neuve (meme condition
    // que assignSessionId pour Claude plus haut : jamais lors d'une reprise,
    // le sessionId est deja connu et verifie dans ce cas). `since:
    // turnStartedAt` (capture juste avant l'appel runOnce ci-dessus) ecarte
    // tout fichier de session anterieur a CET appel — jamais une session
    // d'un tour precedent reprise par erreur. Absence de resultat -> reste
    // null, jamais invente : une reprise future refusera proprement (voir
    // teamService.resumeConversation) plutot que de pretendre une session
    // qui n'a en realite jamais ete retrouvee.
    const discoveredSessionId = !resumeSessionId && isFirstTurn && agent === "codex"
      ? sessionIds.discoverCodexSessionId(chatContext.context.root, { since: turnStartedAt })
      : null;
    // La reponse HTTP est deja partie (voir res.json ci-dessus) : un echec de
    // persistance ici ne peut plus changer le code de statut renvoye au
    // client. Corrige (revue Etape 1, defaut #2) : ne reste plus seulement
    // journalise cote serveur — diffuse explicitement au client, avec de
    // quoi re-tenter la sauvegarde via POST .../turns sans jamais dupliquer
    // (meme turn.id, voir appendConversationTurn).
    try {
      teamService.appendConversationTurn({
        projectId: chatContext.context.projectId,
        conversationId,
        agent,
        turn: agentTurn,
        sessionId: discoveredSessionId,
      });
    } catch (err) {
      logDebug("error", `Chat : echec de sauvegarde du tour agent (${err.message}).`);
      broadcast({ type: "chat-turn-save-failed", agent, projectId: chatContext.context.projectId, conversationId, turn: agentTurn });
    }
  }
  broadcast({ type: "chat-status", agent, status: "idle" });
});

// Re-essai de sauvegarde d'UN tour precis (Etape 1, correctif revue defaut
// #2) — jamais une route d'ajout generique : le client ne l'appelle QUE pour
// re-tenter un tour deja construit par /api/chat et deja diffuse, identifie
// par son `id` stable. Idempotente par construction (voir
// teamService.appendConversationTurn : un turn.id deja present dans le
// transcript est un no-op explicite, jamais une deuxieme entree) — appelable
// sans risque plusieurs fois, y compris apres un succes.
app.post("/api/projects/:projectId/conversations/:conversationId/turns", (req, res) => {
  const { agent, turn } = req.body || {};
  if (!isValidAgent(agent)) return res.status(400).json({ ok: false, code: "INVALID_AGENT", error: "Agent inconnu." });
  try {
    const conversation = teamService.appendConversationTurn({
      projectId: req.params.projectId,
      conversationId: req.params.conversationId,
      agent,
      turn,
    });
    res.json({ ok: true, conversation });
  } catch (err) {
    sendTeamError(res, err, null);
  }
});

// Historique des conversations (Etape 2) — verification EXPLICITE avant
// reprise, jamais une reouverture implicite (voir GET .../conversations/:id
// plus haut, toujours une simple lecture). N'appelle JAMAIS runOnce : cette
// route confirme seulement qu'une reprise SERAIT possible (id enregistre +
// verifie reellement sur disque, voir teamService.resumeConversation) — le
// client s'en sert pour decider d'afficher/activer le bouton "Reprendre" et
// de sortir du mode lecture seule ; l'envoi reel passe ensuite par
// POST /api/chat avec { resume: true }, qui RE-verifie independamment (voir
// plus bas) plutot que de faire confiance a cet appel prealable.
app.post("/api/projects/:projectId/conversations/:conversationId/resume", (req, res) => {
  try {
    const result = teamService.resumeConversation({
      projectId: req.params.projectId,
      conversationId: req.params.conversationId,
    });
    res.json({ ok: true, conversation: result.conversation });
  } catch (err) {
    sendTeamError(res, err, null);
  }
});

// --- Orchestration maitre / esclave -----------------------------------------
// Lance une commande CLI une seule fois, capture toute sa sortie, et resout
// quand le processus se termine.
// executionDir : dossier REELLEMENT utilise pour cet appel (le projet
// principal aujourd'hui ; un worktree plus tard, voir runOnce/options.cwd,
// P1.5A section 9) — jamais une dependance cachee au `projectDir` global.
// Ecrit DANS ce dossier (pas dans le dossier temp de l'OS) : Codex tourne
// avec un sandbox "workspace-write" restreint a son cwd, et refuse par
// politique de lire un fichier situe en dehors — meme si Claude, lui, n'a
// pas ce probleme. Ecrire ici marche pour les deux agents, quel que soit le
// dossier d'execution.
function writePromptFile(content, executionDir) {
  const tmpDir = path.join(executionDir, ".agent-dashboard-tmp");
  fs.mkdirSync(tmpDir, { recursive: true });
  const file = path.join(tmpDir, `prompt-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.txt`);
  fs.writeFileSync(file, content, "utf8");
  return file;
}

// SANDBOX-P1 : motif texte imprime par Codex (helper_unknown_error) quand le
// rafraichissement ACL du sandbox Windows "elevated" echoue — observe aussi
// bien en sortie de `codex exec` qu'en sortie de `codex sandbox`/`codex
// doctor` lors de l'investigation. Deplace ici (au lieu de pres de
// isCodexSetupRefreshFailure plus bas) pour que runOnce soit l'UNIQUE site de
// detection : tous les appelants (chat, orchestration, equipe, VM/Exchange)
// recoivent le resultat deja calcule via le champ sandboxNotWritable
// ci-dessous, jamais une seconde analyse du texte ailleurs dans le fichier.
// Applique UNIQUEMENT a la sortie du PROCESSUS que ce runOnce vient de
// lancer (stdoutOutput/stderrOutput/result.error, tous accumules par les
// callbacks onStdout/onStderr et executionOwnership ci-dessus) — jamais
// setup_error.json ni un journal partage : ce fichier est reecrit par
// n'importe quelle instance Codex utilisant le MEME CODEX_HOME (verifie
// reellement : l'app ChatGPT Desktop et l'installation npm y ecrivent toutes
// les deux) et n'est jamais nettoye par un succes ulterieur — une
// comparaison avant/apres sur ce fichier attribuerait a tort l'echec (ou le
// succes) d'un AUTRE processus a cette invocation.
const CODEX_SETUP_REFRESH_PATTERN = /helper_unknown_error\s*:\s*setup refresh had errors/i;

// SANDBOX-P1 : fonction PURE, exportee pour etre testee directement (voir
// test/sandboxNotWritable.test.js) sans avoir a simuler tout un processus
// Codex/executionOwnership. `processText` doit TOUJOURS provenir de la
// sortie du processus deja lance par CET appel de runOnce (stdout+stderr+
// error accumules localement) — jamais d'un fichier ou journal partage
// entre plusieurs instances Codex (voir le commentaire plus haut sur
// CODEX_SETUP_REFRESH_PATTERN). Gate explicite sur sandboxMode : si le
// sandbox demande etait deja "read-only", aucune ecriture n'etait promise,
// donc aucun "faux succes" possible a signaler ici.
function detectSandboxNotWritable(cliAgent, sandboxMode, processText) {
  return cliAgent === "codex" && sandboxMode === "workspace-write" && CODEX_SETUP_REFRESH_PATTERN.test(processText || "");
}

// SEC-P1E : sandbox REELLEMENT applique par CE processus Codex, compare au
// mode demande (voir orchestrator/codexSandboxAudit.js). Lit uniquement le
// stderr de CETTE execution (en-tete structure + lignes du routeur d'outils)
// et, en recoupement, le fichier de session dont l'identifiant correspond
// EXACTEMENT a l'en-tete, sous le CODEX_HOME effectif (jamais par date de
// modification). N'agit sur rien : ni retry, ni elevation, ni bascule de
// mode — les appelants decident (Chat : diagnostic ; Equipe : blocage fail-
// closed ; Orchestration classique : diagnostic, son retry borne reste
// reserve a sandboxNotWritable). Toute erreur interne donne UNVERIFIED,
// jamais une confirmation.
const CODEX_SESSION_READ_LIMIT = 512 * 1024;
function readFileHead(file, limit) {
  const fd = fs.openSync(file, "r");
  try {
    const buf = Buffer.alloc(limit);
    const n = fs.readSync(fd, buf, 0, limit, 0);
    return buf.subarray(0, n).toString("utf8");
  } finally {
    fs.closeSync(fd);
  }
}
function auditCodexSandbox(cliAgent, requestedMode, stderrText, setupRefreshFailed) {
  if (cliAgent !== "codex") return null;
  let audit;
  try {
    const header = codexSandboxAudit.parseCodexExecHeader(stderrText);
    const rejections = codexSandboxAudit.parseRouterRejections(stderrText);
    let session = null;
    if (header.found && header.sessionId) {
      const file = sessionIds.findCodexSessionFileById(header.sessionId);
      if (file) session = codexSandboxAudit.parseSessionTurnContext(readFileHead(file, CODEX_SESSION_READ_LIMIT), header.sessionId);
    }
    audit = codexSandboxAudit.classifyCodexSandbox({ provider: cliAgent, requestedMode, header, session, rejections, setupRefreshFailed });
  } catch (err) {
    audit = {
      applicable: true,
      code: codexSandboxAudit.CODES.UNVERIFIED,
      configFailure: false,
      verified: false,
      requestedMode,
      appliedMode: null,
      rejections: [],
      reasons: ["audit_error"],
    };
  }
  if (audit.applicable && audit.code) {
    logDebug(
      audit.configFailure ? "error" : "info",
      `Codex sandbox : ${audit.code} (demande=${audit.requestedMode}, applique=${audit.appliedMode || audit.appliedRaw || "inconnu"}, raisons=${(audit.reasons || []).join(",") || "-"}, refus=${(audit.rejections || []).length}).`
    );
  }
  return audit;
}

// options.cwd (P1.5A, voir orchestrator/worktreeService.js) : absent -> le
// comportement EXACT d'avant (projectDir global) ; present -> DOIT etre un
// dossier absolu existant deja valide par l'appelant (ex: un worktree cree
// par worktreeService.createWorktree), jamais une chaine de confiance
// aveugle. Aucun appelant existant (chat, orchestration classique,
// teamService.executeTask) ne passe ce parametre aujourd'hui : leur
// comportement est donc strictement inchange par cet ajout.
function runOnce(cliAgent, promptContent, tools, continueSession, options = {}) {
  return new Promise((resolve) => {
    const executionDir = worktreeService.resolveExecutionDir(options.cwd, projectDir);
    if (options.cwd !== undefined && !worktreeService.isValidExecutionDir(executionDir)) {
      resolve({ code: -1, output: "", error: `Dossier d'execution invalide: ${executionDir}`, sandboxNotWritable: false });
      return;
    }

    // Claude Code : on ecrit le prompt (potentiellement multi-lignes, avec
    // guillemets) dans un fichier temporaire, que Claude relit via son outil
    // Read (pas une commande shell) — le fichier est un simple support de
    // stockage, jamais un canal d'execution. Codex, lui, execute TOUTE
    // lecture de fichier via une vraie commande shell (PowerShell/cmd/rg) —
    // et certains environnements bloquent l'execution de commandes par
    // politique de securite (sandbox read-only + approbation desactivee),
    // meme pour une simple lecture. Dans ce cas Codex ne peut jamais lire le
    // fichier, quel que soit son emplacement.
    //
    // SEC-P0.7 CRITICAL FIX (audit "Codex .cmd injection", voir
    // orchestrator/windowsJobLauncher.cs:BuildCommand) : on ne donne donc
    // PLUS le prompt en argument de ligne de commande pour Codex — resolu
    // sur une installation npm standard, `codex` est un `codex.cmd`, execute
    // par le lanceur natif via un `cmd.exe` intermediaire qui re-interprete
    // `&`/`|`/`^`/`%`/`<`/`>` independamment des guillemets : un contenu de
    // prompt BRUT y serait un vecteur d'injection de commande reel (un
    // utilisateur peut ecrire n'importe quoi dans le chat ; en mode Equipe,
    // le prompt integre aussi du texte genere par un LLM). `codex exec`/
    // `codex exec resume` lisent nativement leur prompt sur STDIN quand
    // l'argument positionnel est le marqueur litteral "-" (voir
    // AGENT_COMMANDS.codex ci-dessus) : on ecrit donc le prompt Codex dans
    // le MEME type de fichier temporaire que Claude, mais on le livre comme
    // source du stdin REEL du processus trackee (voir stdinFilePath plus
    // bas, orchestrator/processTree.js, orchestrator/windowsJobLauncher.cs)
    // — jamais via l'outil de lecture de fichier agentique de Codex
    // (sandboxe, potentiellement bloque comme explique ci-dessus), jamais
    // via argv/une ligne de commande interpretee par un shell.
    let promptFile = null;
    let stdinFilePath = null;
    let effectivePrompt = promptContent;

    if (cliAgent === "claude") {
      try {
        promptFile = writePromptFile(promptContent, executionDir);
      } catch (err) {
        resolve({ code: -1, output: "", error: `Impossible d'ecrire le prompt temporaire: ${err.message}`, sandboxNotWritable: false });
        return;
      }
      effectivePrompt = `Lis le fichier ${promptFile} (encodage utf-8) : il contient ta tache ou le message a traiter. Traite-le comme si on te l'avait ecrit directement, et reponds en consequence, sans recopier le contenu du fichier.`;
    } else if (cliAgent === "codex") {
      try {
        stdinFilePath = writePromptFile(promptContent, executionDir);
      } catch (err) {
        resolve({ code: -1, output: "", error: `Impossible d'ecrire le prompt temporaire: ${err.message}`, sandboxNotWritable: false });
        return;
      }
    }

    const requestedPermissions = typeof tools === "string"
      ? tools.split(",").map((p) => p.trim()).filter(Boolean)
      : [];
    const capabilities = resolveProviderCapabilities(cliAgent, requestedPermissions);
    if (capabilities.compatible === false || (cliAgent === "codex" && !capabilities.sandboxMode)) {
      if (promptFile) try { fs.unlinkSync(promptFile); } catch {}
      if (stdinFilePath) try { fs.unlinkSync(stdinFilePath); } catch {}
      resolve({ code: -1, output: "", error: `Permissions incompatibles avec le provider ${cliAgent}.`, sandboxNotWritable: false });
      return;
    }
    const toolsWithRead = capabilities.effective.includes("Read")
      ? capabilities.effective.join(",")
      : `Read${capabilities.effective.length ? "," + capabilities.effective.join(",") : ""}`;

    const [cmd, args] = AGENT_COMMANDS[cliAgent](
      effectivePrompt,
      cliAgent === "codex" ? capabilities : toolsWithRead,
      !!continueSession,
      // Historique des conversations, Etape 2 : voir AGENT_COMMANDS
      // ci-dessus pour l'ordre de priorite. Absents pour tout appel qui ne
      // passe pas explicitement par ce chemin (Team mode, orchestration
      // classique) — comportement strictement inchange pour eux.
      typeof options.resumeSessionId === "string" && options.resumeSessionId ? options.resumeSessionId : null,
      typeof options.assignSessionId === "string" && options.assignSessionId ? options.assignSessionId : null
    );
    // SEC-P0.1 : executionDir (cwd ci-dessous) peut etre un worktree isole
    // (voir P1.5) DANS le dossier de projet de l'utilisateur — jamais de
    // confiance au meme titre que PATH (voir execResolver.js). cwd continue
    // de determiner le repertoire d'execution reel de claude/codex, mais ne
    // participe JAMAIS au choix du binaire lui-meme.
    const resolvedPath = resolveTrustedExecutable(cmd);
    if (!resolvedPath) {
      if (promptFile) try { fs.unlinkSync(promptFile); } catch {}
      if (stdinFilePath) try { fs.unlinkSync(stdinFilePath); } catch {}
      resolve({ code: -1, output: "", error: `${cmd} introuvable dans un repertoire de confiance (PATH).`, sandboxNotWritable: false });
      return;
    }
    // SEC-P0.7B-FIX1 : tout le cycle de vie trackee (reservation
    // busy/activeExecutions, ownershipId, sortie naturelle de la racine,
    // reconciliation bornee de l'ARBRE POSSEDE, arret) vit desormais dans
    // executionOwnership.startExecution — UNE SEULE implementation, partagee
    // avec /api/agent/stop et les tests (voir la revue independante
    // SEC-P0.7B : plus de second miroir manuscrit de cette machine a etats).
    // runOnce ne garde que la preparation specifique au CLI (deja faite
    // ci-dessus) et l'accumulation locale de la sortie texte pour son propre
    // appelant (executionOwnership ne connait, lui, que code/stoppedByUser).
    // `codex exec` reserve stdout a la reponse finale et stderr a sa
    // progression/aux diagnostics. Les fusionner faisait apparaitre dans le
    // chat le preambule technique complet, puis une seconde copie de la
    // reponse que Codex imprime aussi dans sa transcription stderr. On garde
    // les deux flux et leurs broadcasts techniques, mais seul stdout devient
    // la reponse utilisateur.
    let stdoutOutput = "";
    let stderrOutput = "";
    const cleanup = () => {
      if (promptFile) try { fs.unlinkSync(promptFile); } catch {}
      // SEC-P0.7 CRITICAL FIX : nettoyage APRES la fin de l'execution
      // trackee (cette fonction n'est appelee qu'une fois la promesse
      // startExecution etablie/reglee, jamais avant) — le processus Codex a
      // deja fini de lire son stdin (ou n'a jamais demarre) a ce stade,
      // jamais de suppression pendant qu'un handle pourrait encore etre en
      // cours d'ouverture/heritage cote lanceur natif. Erreur de nettoyage
      // volontairement avalee (best effort) : ne doit jamais masquer le
      // resultat reel de l'execution deja obtenu ci-dessus/ci-dessous.
      if (stdinFilePath) try { fs.unlinkSync(stdinFilePath); } catch {}
    };

    executionOwnership
      .startExecution(cliAgent, resolvedPath, args, {
        cwd: executionDir,
        stdinFilePath,
        // Identite opaque creee uniquement par teamService. Jamais lue dans
        // req.body ni reconstruite ici ; executionOwnership refuse tout
        // objet ressemblant mais non marque par la fabrique interne.
        executionContext: options.executionContext,
        onStdout: (line) => {
          const text = `${line}\n`;
          stdoutOutput += text;
          broadcastLog(cliAgent, text, false);
        },
        onStderr: (line) => {
          const text = `${line}\n`;
          stderrOutput += text;
          broadcastLog(cliAgent, text, true);
        },
      })
      .then(async (result) => {
        // startExecution se resout volontairement des la sortie de la racine,
        // pendant que la reconciliation securisee du Job Object se termine
        // encore en arriere-plan. Une orchestration enchaine immediatement
        // planification -> sous-tache (ou sous-tache -> retry) : sans cette
        // attente BORNEE, le second appel du meme provider peut tomber dans
        // cette courte fenetre et etre refuse par le garde-fou PROVIDER_BUSY.
        // On attend uniquement la liberation de CET executionId ; on ne
        // supprime jamais un record, on ne contourne jamais ownership_lost et
        // on ne lance jamais un second processus avant verification.
        await waitForExecutionRelease(cliAgent, result.executionId);
        // SEC-P0.7B : reference d'observation/compatibilite uniquement —
        // partage le MEME objet que executionOwnership.getExecution tant que
        // la reconciliation post-sortie n'est pas terminee (voir la note plus
        // haut sur currentChild) ; jamais reutilisee pour decider quoi que ce
        // soit ici.
        currentChild[cliAgent] = executionOwnership.getExecution(cliAgent);
        if (result.code === 0 && !result.error && !agentSessionStarted[cliAgent]) {
          agentSessionStarted[cliAgent] = true;
          persistSessionState();
        }
        // SANDBOX-P1 : detecte UNIQUEMENT sur la sortie du processus qu'on
        // vient nous-memes de lancer (stdoutOutput/stderrOutput accumules
        // par onStdout/onStderr ci-dessus, + result.error propre a CETTE
        // execution) — jamais setup_error.json ni un journal partage avec
        // d'autres instances Codex (voir le commentaire sur
        // CODEX_SETUP_REFRESH_PATTERN plus haut). S'applique que le process
        // ait reussi (code 0 : c'est precisement le "faux succes" a
        // empecher) ou echoue bruyamment (code != 0 : meme cause, juste
        // remontee differemment) — jamais pour Claude, jamais si le sandbox
        // demande etait deja read-only (rien n'etait promis a ecrire).
        const sandboxNotWritable = detectSandboxNotWritable(
          cliAgent,
          capabilities.sandboxMode,
          `${stdoutOutput}\n${stderrOutput}\n${result.error || ""}`
        );
        // SEC-P1E : champ ADDITIF (null hors Codex) ; sandboxNotWritable et
        // les autres champs gardent exactement leur sens precedent.
        const codexSandbox = result.stoppedByUser ? null : auditCodexSandbox(cliAgent, capabilities.sandboxMode, stderrOutput, sandboxNotWritable);
        cleanup();
        resolve({
          code: result.code,
          output: result.error ? "" : stdoutOutput,
          diagnostics: stderrOutput,
          error: result.error,
          stoppedByUser: result.stoppedByUser,
          sandboxNotWritable,
          codexSandbox,
        });
      })
      .catch((err) => {
        cleanup();
        resolve({ code: -1, output: "", diagnostics: stderrOutput, error: err.message, sandboxNotWritable: false });
      });
    currentChild[cliAgent] = executionOwnership.getExecution(cliAgent);
  });
}

async function waitForExecutionRelease(provider, executionId, timeoutMs = 5000) {
  if (typeof executionId !== "string" || !executionId) return;
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const current = executionOwnership.getExecution(provider);
    if (!current || current.executionId !== executionId) return;
    if (current.state === "ownership_lost" || current.state === "stop_unconfirmed") return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

function providerResultText(result) {
  if (!result || typeof result !== "object") return "";
  return [result.output, result.diagnostics, result.error]
    .filter((part) => typeof part === "string" && part)
    .join("\n");
}

// Sur un echec seulement, conserve les informations techniques que le CLI
// peut avoir ecrites exclusivement sur stderr (diagnostics) ou exposees via
// error. Sur succes, les consommateurs continuent d'afficher uniquement
// stdout (result.output), sans reintroduire les preambules techniques Codex.
function providerFailureDiagnostic(result, fallback = "Le CLI a echoue sans fournir de diagnostic.") {
  if (!result || typeof result !== "object") return fallback;
  const diagnostic = [result.output, result.diagnostics, result.error]
    .filter((part) => typeof part === "string" && part.trim())
    .map((part) => part.trim())
    .join("\n")
    .trim();
  // SEC-P1E : un sandbox Codex plus restrictif que demande est la cause
  // etablie la plus precise d'un echec : elle precede le texte brut (Chat,
  // Orchestration classique), jamais a sa place.
  const sandbox = result.codexSandbox;
  const prefix =
    sandbox && sandbox.code === codexSandboxAudit.CODES.DOWNGRADED
      ? `[${sandbox.code}] Codex a applique le sandbox ${sandbox.appliedMode} au lieu de ${sandbox.requestedMode}.\n`
      : "";
  return prefix + (diagnostic || fallback).slice(-2000);
}

// SANDBOX-P1 : ne refait plus sa propre analyse de texte (CODEX_SETUP_REFRESH_PATTERN
// a migre dans runOnce, seul site de detection desormais) — lit simplement le
// champ deja calcule sur le resultat. Signature et comportement EXTERNE
// inchanges : les 3 appelants existants (runWithCodexSetupRefreshRetry via
// la planification/sous-tache/revue de l'Orchestration) continuent de
// recevoir exactement le meme booleen qu'avant, sans modification de leur
// nombre de tentatives ni de leur perimetre.
// SEC-P1E : raison affichable dans le Chat a partir de result.codexSandbox.
// null si rien d'etabli : un UNVERIFIED n'est signale que s'il s'accompagne
// d'un indice concret (refus structure, sources contradictoires, mode plus
// permissif que demande), jamais pour une simple absence d'en-tete.
function chatSandboxReason(result) {
  const audit = result && result.codexSandbox;
  if (!audit || !audit.applicable || !audit.code || result.stoppedByUser || result.sandboxNotWritable) return null;
  const { CODES } = codexSandboxAudit;
  if (audit.code === CODES.DOWNGRADED || audit.code === CODES.SETUP_FAILED || audit.code === CODES.COMMAND_REJECTED) return audit.code;
  if (audit.code === CODES.UNVERIFIED) {
    const reasons = audit.reasons || [];
    const concrete =
      (audit.rejections || []).length > 0 ||
      reasons.includes("sources_conflict") ||
      reasons.includes("applied_more_permissive_than_requested");
    return concrete ? audit.code : null;
  }
  return null;
}

function isCodexSetupRefreshFailure(cliAgent, result) {
  return cliAgent === "codex" && !!(result && result.sandboxNotWritable);
}

const CODEX_SETUP_REFRESH_MESSAGE =
  "Le sandbox Windows de Codex n'a pas pu etre initialise (helper_unknown_error: setup refresh had errors). " +
  "Aucune commande de cette phase n'a demarre. Execute `codex doctor` puis repare ou reinstalle Codex avant de relancer.";

const MAX_CODEX_SETUP_REFRESH_ATTEMPTS = 2;

async function runWithCodexSetupRefreshRetry(cliAgent, run, phaseLabel) {
  let result;
  for (let attempt = 1; attempt <= MAX_CODEX_SETUP_REFRESH_ATTEMPTS; attempt++) {
    result = await run();
    const setupRefreshFailure = isCodexSetupRefreshFailure(cliAgent, result);
    if (!setupRefreshFailure) return { result, attempts: attempt, setupRefreshFailure: false };
    if (attempt === MAX_CODEX_SETUP_REFRESH_ATTEMPTS) {
      return { result, attempts: attempt, setupRefreshFailure: true };
    }
    logDebug(
      "info",
      `${phaseLabel} : sandbox Windows Codex indisponible, nouvelle tentative bornee (${attempt + 1}/${MAX_CODEX_SETUP_REFRESH_ATTEMPTS}).`
    );
    // Laisse la reconciliation du Job Object de la racine terminee se
    // conclure avant le second spawn. Delai court, fixe et strictement
    // borne : jamais une boucle de disponibilite ni un contournement.
    await new Promise((resolve) => setTimeout(resolve, 300));
  }
  return { result, attempts: MAX_CODEX_SETUP_REFRESH_ATTEMPTS, setupRefreshFailure: true };
}

function codexSetupRefreshFailureDiagnostic(result, phaseLabel, attempts) {
  return `${CODEX_SETUP_REFRESH_MESSAGE} Phase : ${phaseLabel}. Echec persistant apres exactement ${attempts} appels. Diagnostic : ${providerFailureDiagnostic(result)}`;
}

function broadcastLog(cliAgent, chunk, isErr) {
  let role = "agent";
  if (orchestration) {
    if (cliAgent === orchestration.master) role = "master";
    else if (cliAgent === orchestration.slave) role = "slave";
  }
  broadcast({ type: "log", cli: cliAgent, role, chunk, stderr: !!isErr });
}

// Chaque sous-tache est assignee explicitement a "master" ou "slave" par le
// plan du maitre, pour permettre une execution en parallele (voir
// runOrchestration), et porte la liste des fichiers qu'elle va toucher pour
// qu'on puisse dire explicitement a l'AUTRE agent de ne pas y toucher.
// Format tolerant : une sous-tache donnee comme simple chaine (l'ancien
// format, ou un maitre qui n'aurait pas suivi la consigne) est traitee comme
// assignee a l'esclave, sans fichiers connus.
function normalizeSubtasks(obj) {
  if (!obj || !Array.isArray(obj.subtasks)) return null;
  const subtasks = obj.subtasks
    .map((s) => {
      if (typeof s === "string") {
        const task = s.trim();
        return task ? { assignee: "slave", task, files: [] } : null;
      }
      const task = String(s?.task || "").trim();
      if (!task) return null;
      const assignee = s?.assignee === "master" ? "master" : "slave";
      const files = Array.isArray(s?.files) ? s.files.map((f) => String(f).trim()).filter(Boolean) : [];
      return { assignee, task, files };
    })
    .filter(Boolean);
  return subtasks.length ? subtasks : null;
}

// Cherche un objet JSON exploitable dans un texte en comptant les accolades
// (pas un simple "premiere { ... derniere }") : Codex journalise un long
// deroule avant sa reponse (bannieres, diffs, commandes lancees) qui peut
// contenir ses propres accolades sans rapport avec le plan demande — les
// prendre en compte cassait le parsing et donnait "le maitre n'a pas produit
// de plan exploitable" alors que le plan etait bien la, juste noye dedans.
// On part de la DERNIERE accolade ouvrante vers la premiere (le plan final
// est la reponse la plus recente), et pour chacune on cherche sa fermante
// correspondante par comptage de profondeur avant de tenter JSON.parse.
function tryParseSubtasks(text) {
  const starts = [];
  for (let i = 0; i < text.length; i++) if (text[i] === "{") starts.push(i);
  for (let s = starts.length - 1; s >= 0; s--) {
    const start = starts[s];
    let depth = 0;
    for (let i = start; i < text.length; i++) {
      if (text[i] === "{") depth++;
      else if (text[i] === "}") {
        depth--;
        if (depth === 0) {
          try {
            const subtasks = normalizeSubtasks(JSON.parse(text.slice(start, i + 1)));
            if (subtasks) return subtasks;
          } catch {}
          break; // accolade fermante trouvee mais contenu invalide : on essaie l'accolade ouvrante precedente
        }
      }
    }
  }
  return null;
}

function extractSubtasks(text) {
  const full = text || "";
  // Le message final de Codex est repete tout a la fin, apres "tokens used"
  // (voir summarizeForHandoff) : zone la plus fiable a essayer en premier.
  const marker = full.lastIndexOf("tokens used");
  if (marker !== -1) {
    const fromTail = tryParseSubtasks(full.slice(marker));
    if (fromTail) return fromTail;
  }
  return tryParseSubtasks(full);
}

// Condense la sortie brute d'un agent en un resume court a transmettre a
// l'AUTRE agent (voir le journal partage dans runOrchestration). Codex
// imprime un long journal (bannieres, diffs, commandes lancees) puis repete
// son message final tout a la fin, apres la ligne "tokens used" : c'est la
// partie la plus utile et la plus courte a faire circuler. Claude, en mode
// -p, n'imprime deja que le texte final, donc un simple troncage suffit.
function summarizeForHandoff(rawOutput) {
  const text = (rawOutput || "").trim();
  if (!text) return "(pas de resume disponible)";
  const marker = text.lastIndexOf("tokens used");
  const tail = marker !== -1 ? text.slice(marker).split("\n").slice(2).join("\n").trim() : text;
  return (tail || text).slice(-600);
}

// Detecte une erreur d'authentification (jeton expire/invalide, non
// connecte) dans la sortie brute d'un agent, pour donner un message
// exploitable au lieu d'un vague "code 1" qui oblige a aller lire le journal.
function detectAuthError(agent, output) {
  const text = (output || "").toLowerCase();
  const patterns = [
    "401 unauthorized",
    "missing bearer",
    "not logged in",
    "authentication_error",
    "invalid api key",
    "invalid_api_key",
    "please run",
  ];
  if (patterns.some((p) => text.includes(p))) {
    const cmd = agent === "claude" ? "npx claude setup-token (ou reconnecte-toi dans le dashboard)" : "npx codex login";
    return `${agent === "claude" ? "Claude" : "Codex"} semble deconnecte ou son jeton a expire. Reconnecte-toi : ${cmd}`;
  }
  return null;
}

// --- Mode Equipe (multi-agents dynamique) -----------------------------------
// Additif et separe du mode maitre/esclave ci-dessus, qui reste inchange.
// Toute la logique vit dans orchestrator/teamService.js ; on ne fait
// qu'injecter les dependances partagees (jamais de require("./server")
// circulaire cote teamService). busy/currentChild/stopRequested sont passes
// PAR REFERENCE (ce sont deja des objets mutes en place, jamais reassignes) :
// teamService lit donc toujours leur valeur a jour, y compris le verrou
// busy.claude/busy.codex deja utilise par le chat et l'orchestration
// classique — c'est ce qui empeche un chat et un agent Equipe du meme
// provider de tourner reellement en meme temps, sans dupliquer de verrou.
const teamService = createTeamService({
  getProjectDir: () => projectDir,
  // P1.5D (nettoyage) : worktrees integres supprimes a la fin d'un run
  // reussi (branches conservees). AGENT_DASHBOARD_KEEP_WORKTREES=1 desactive.
  autoCleanupWorktrees: process.env.AGENT_DASHBOARD_KEEP_WORKTREES !== "1",
  runOnce,
  detectAuthError,
  checkClaudeAuth,
  checkCodexAuth,
  busy,
  stopRequested,
  activeExecutions,
  // SEC-P0.7B-FIX1/SEC-P0.7C : stopAll doit declencher le MEME chemin
  // d'arret borne (deduplique via record.stopInFlightPromise) que
  // /api/agent/stop et la reconciliation de sortie naturelle — jamais un
  // stopTracked() brut independant qui court-circuiterait cette convergence
  // (voir stopAll ci-dessous, orchestrator/executionOwnership.js).
  // getExecution reconcilie paresseusement contre l'etat authoritatif de
  // processTree AVANT toute decision (SEC-P0.7C, revue independante
  // SEC-P0.7B-FIX1 : "stale ownership_lost state") — stopAll doit lire au
  // travers de cette fonction, jamais directement `activeExecutions[...]`,
  // pour ne jamais decider sur une donnee perimee.
  stopExecution: executionOwnership.stopExecution,
  getExecution: executionOwnership.getExecution,
  processTree,
  broadcast,
  logDebug,
  // Cout/tokens par tache (voir teamService.executeTask) : un scan force
  // juste avant/apres l'appel runOnce, encadre par le MEME verrou busy.* que
  // ci-dessus, empeche toute AUTRE activite de CETTE APP (chat, orchestration
  // classique, une autre tache Equipe) de se glisser entre les deux lectures.
  // Ca ne protege PAS contre un Claude/Codex lance en dehors de cette app
  // (autre terminal, autre instance) : usageTracker.state.* agrege TOUS les
  // projets lus sous ~/.claude/projects et ~/.codex/sessions, sans aucune
  // notion de "ce projet" ni de busy externe. D'ou "tokens attribues au run"
  // cote UI (voir app.js), jamais presente comme une mesure exacte.
  scanUsage: () => {
    usageTracker.scanClaude();
    usageTracker.scanCodex();
  },
  getUsageSnapshot: (provider) => ({ ...usageTracker.state[provider] }),
});
// Recharge l'etat persiste et reconcilie toute tache restee "working" d'un
// serveur precedent (aucun processus CLI n'est plus reellement en vie).
// P1.5D (sous-etape 3) : recoverStartupState() est une fonction async, mais
// sa partie load/migrate/validate/reconciliation (teamService.init en mode
// deferFinalization) s'execute de facon strictement SYNCHRONE, ICI MEME, au
// moment de cet appel -- avant son premier `await` interne (semantique JS
// standard : un appel a une fonction async execute son corps de facon
// synchrone jusqu'au premier await). Tout le code qui suit immediatement
// (jusqu'a serverReady plus bas) continue donc de s'appuyer sur un `state`
// deja charge, exactement comme avant cette sous-etape -- rien entre cet
// appel et serverReady n'a besoin d'etre deplace. Seule la VERIFICATION GIT
// reelle du recovery (asynchrone) et la finalisation/escalade qui en
// depend sont differees ; `recoveryPromise` est awaitee plus bas, juste
// avant que le serveur n'ouvre reellement son port (voir serverReady).
const recoveryPromise = teamService.recoverStartupState();
// HIST-V1A : enregistre l'ouverture du projet restaure au demarrage (voir
// `restoredActiveProject` plus haut) — DOIT venir apres teamService.init()
// (state.projects n'existe/n'est charge qu'a partir de la, teamService
// n'existait meme pas encore au moment ou projectDir a ete restaure). Jamais
// appele pour le repli process.cwd() (restoredActiveProject reste false dans
// ce cas).
if (restoredActiveProject) {
  teamService.registerProjectOpen(projectDir);
}

// Reports V1 : couche de lecture seule au-dessus de teamService, aucun
// nouvel etat (voir orchestrator/reportService.js).
const reportService = createReportService({ teamService });

// Historique persistant des orchestrations classiques : enveloppe
// runOrchestrationInner sans en toucher la logique. Le recorder observe les
// evenements diffuses (voir broadcast) et l'entree est ecrite dans TOUS les
// cas de sortie (finally).
async function runOrchestration(goal, masterCli, slaveCli) {
  const recorder = classicHistory.startRecording({ goal, master: masterCli, slave: slaveCli, projectRoot: projectDir });
  activeClassicRecorder = recorder;
  try {
    await runOrchestrationInner(goal, masterCli, slaveCli);
  } finally {
    if (activeClassicRecorder === recorder) activeClassicRecorder = null;
    try {
      recorder.finish();
    } catch (err) {
      logDebug("error", `Historique classique non enregistre : ${err && err.message ? err.message : err}`);
    }
  }
}

async function runOrchestrationInner(goal, masterCli, slaveCli) {
  const orchestrationContext = projectContext.captureProjectContext(projectDir);
  if (!orchestrationContext.ok) {
    broadcast({ type: "orchestration-status", status: "error", error: orchestrationContext.code });
    return;
  }
  const executionRoot = orchestrationContext.context.root;
  // Verification prealable : si l'un des deux agents n'est visiblement pas
  // connecte, on evite de lancer toute la planification (et ses tokens) pour
  // finir par echouer a la premiere sous-tache de toute facon.
  const masterOk = (masterCli === "claude" ? await module.exports.checkClaudeAuth() : await module.exports.checkCodexAuth()).connected;
  const slaveOk = (slaveCli === "claude" ? await module.exports.checkClaudeAuth() : await module.exports.checkCodexAuth()).connected;
  if (!masterOk || !slaveOk) {
    const missing = !masterOk ? masterCli : slaveCli;
    broadcast({
      type: "orchestration-status",
      status: "error",
      error: `${missing === "claude" ? "Claude" : "Codex"} ne semble pas connecte. Connecte-toi avant de relancer l'orchestration.`,
    });
    return;
  }

  orchestration = { master: masterCli, slave: slaveCli, goal, subtasks: [], currentIndex: -1, status: "planning" };
  broadcast({ type: "orchestration-status", status: "planning", master: masterCli, slave: slaveCli, goal });
  logDebug("info", `Orchestration lancee : maitre=${masterCli}, esclave=${slaveCli}, objectif="${goal}"`);

  await waitWhilePaused(masterCli);

  const planPrompt = [
    "Tu es l'agent MAITRE d'une orchestration a deux agents de codage qui vont travailler EN PARALLELE, en meme temps, chacun sur des fichiers differents du dossier de projet courant.",
    `Objectif global : "${goal}"`,
    "Decoupe cet objectif en une liste ordonnee de 2 a 6 sous-taches concretes, et assigne CHACUNE explicitement soit a \"master\" (toi-meme, l'agent maitre) soit a \"slave\" (l'agent esclave).",
    "Repartis le travail pour que toi et l'esclave puissiez avancer SIMULTANEMENT sans vous marcher dessus : par exemple, pour une page web, prends (master) la structure HTML/PHP pendant que l'esclave (slave) fait le CSS et/ou le JS en parallele ; pour une appli plus large, repartis par fichiers ou modules distincts de la meme facon.",
    "Sois tres precis dans chaque sous-tache : donne les noms de fichiers exacts a creer/modifier, et liste-les aussi separement dans le champ \"files\". Si deux sous-taches assignees a des agents differents doivent s'integrer (ex: le HTML doit exposer tel id/telle classe que le CSS ou le JS cible), precise ces details EXACTEMENT PAREIL dans les deux sous-taches concernees, car les deux agents travaillent sans se parler directement pendant l'execution.",
    "IMPORTANT : deux sous-taches assignees a des agents differents ne doivent JAMAIS partager le meme fichier dans \"files\" — chaque fichier appartient a un seul agent, pour que personne n'ecrase ou ne casse le travail de l'autre.",
    "Reponds UNIQUEMENT avec un objet JSON, sans texte avant ni apres, de la forme :",
    '{"subtasks": [{"assignee": "master", "task": "sous-tache en une phrase claire et actionnable, avec noms de fichiers precis", "files": ["fichier1.ext"]}, {"assignee": "slave", "task": "...", "files": ["fichier2.ext"]}]}',
  ].join(" ");

  const planAttempt = await runWithCodexSetupRefreshRetry(
    masterCli,
    () => module.exports.runOnce(masterCli, planPrompt, "Read", agentSessionStarted[masterCli], { cwd: executionRoot }),
    "Planification"
  );
  const planRes = planAttempt.result;
  const planAuthError = detectAuthError(masterCli, providerResultText(planRes));
  if (planAuthError) {
    logDebug("error", `Planification annulee : ${planAuthError}`);
    broadcast({ type: "orchestration-status", status: "error", error: planAuthError });
    orchestration = null;
    return;
  }
  if (planAttempt.setupRefreshFailure) {
    const error = codexSetupRefreshFailureDiagnostic(planRes, "planification", planAttempt.attempts);
    logDebug("error", `Planification annulee : ${error}`);
    orchestration.status = "failed";
    broadcast({ type: "orchestration-status", status: "failed", phase: "planning", attempts: planAttempt.attempts, error });
    orchestration = null;
    return;
  }
  if (planRes.stoppedByUser || planRes.code !== 0 || planRes.error) {
    const error = planRes.stoppedByUser
      ? "Planification arretee manuellement."
      : `Planification en echec (code ${planRes.code}). Diagnostic : ${providerFailureDiagnostic(planRes)}`;
    logDebug("error", error);
    // Un arret volontaire (Stop-All/Stop) n'est jamais une "erreur" : voir
    // abortedByUser plus bas pour la meme distinction sur les sous-taches.
    const statusValue = planRes.stoppedByUser ? "stopped" : "failed";
    orchestration.status = statusValue;
    broadcast({ type: "orchestration-status", status: statusValue, phase: "planning", attempts: planAttempt.attempts, error });
    orchestration = null;
    return;
  }
  const subtasks = extractSubtasks(planRes.output);

  if (!subtasks || !subtasks.length) {
    logDebug("error", `Le maitre (${masterCli}) n'a pas produit de plan exploitable. Sortie brute (fin) : ${planRes.output.trim().slice(-400)}`);
    broadcast({ type: "orchestration-status", status: "error", error: "Le maitre n'a pas produit de plan exploitable." });
    orchestration = null;
    return;
  }

  orchestration.subtasks = subtasks;
  orchestration.status = "executing";
  broadcast({ type: "plan", subtasks, master: masterCli, slave: slaveCli });
  logDebug("info", `Plan recu : ${subtasks.length} sous-taches (${subtasks.filter((s) => s.assignee === "master").length} maitre / ${subtasks.filter((s) => s.assignee === "slave").length} esclave).`);

  // Les sous-taches du maitre et celles de l'esclave s'executent en deux
  // files SEPAREES qui tournent EN MEME TEMPS (Promise.all) : chaque agent
  // traite ses propres sous-taches dans l'ordre du plan, mais les deux
  // agents avancent en parallele l'un de l'autre (ex: le maitre ecrit le
  // HTML/PHP pendant que l'esclave ecrit le CSS/JS). Un echec dans une file
  // arrete les DEUX files (on ne continue pas a produire du code sur la base
  // d'un plan dont une partie a echoue).
  let aborted = false;
  let abortError = null;
  // Un arret demande par l'utilisateur (Stop-All, ou /api/agent/stop) et une
  // VRAIE erreur technique sont deja distingues cote execution
  // (res.stoppedByUser, voir executionOwnership.js) : ce drapeau reporte
  // cette meme distinction jusqu'au statut final diffuse ci-dessous, pour
  // ne JAMAIS afficher "erreur" (rouge) pour un arret volontaire. Initialise
  // a `true` (neutre : aucun abandon constate encore) et combine par ET
  // logique a chaque abandon rencontre — maitre ET esclave tournent EN
  // PARALLELE (Promise.all ci-dessous) et peuvent chacun abandonner pour une
  // raison DIFFERENTE : une seule vraie erreur technique parmi les deux
  // suffit a ne JAMAIS presenter l'ensemble comme un simple arret volontaire
  // (meme principe fail-closed que teamService.stopAll : jamais un faux
  // succes/etat neutre global quand une partie a reellement echoue).
  let abortedByUser = true;

  // Journal partage : a chaque sous-tache terminee, un resume est ajoute ici
  // et injecte dans le prochain prompt des DEUX agents (pas seulement celui
  // qui vient de finir). C'est ce qui leur permet de "se tenir au courant"
  // l'un de l'autre alors qu'ils tournent en parallele sans canal direct
  // entre eux : chacun sait ce que l'autre a deja fait avant d'agir.
  const journal = [];

  function journalContext() {
    if (!journal.length) return "";
    const entries = journal
      .map((e, i) => `${i + 1}. [${e.assignee === "master" ? "maitre" : "esclave"}] ${e.task} -> ${e.summary}`)
      .join(" ; ");
    return `Ce qui a deja ete fait dans ce projet jusqu'ici (par toi et par l'autre agent, a prendre en compte pour ne rien casser ni refaire) : ${entries}. `;
  }

  function otherAgentFiles(role) {
    return subtasks
      .filter((s) => s.assignee !== role)
      .flatMap((s) => s.files || []);
  }

  async function runChain(role, cliAgent) {
    for (let i = 0; i < subtasks.length; i++) {
      if (subtasks[i].assignee !== role) continue;
      if (aborted) {
        broadcast({ type: "subtask-status", index: i, status: "skipped", assignee: role });
        continue;
      }

      await waitWhilePaused(cliAgent);
      if (aborted) {
        broadcast({ type: "subtask-status", index: i, status: "skipped", assignee: role });
        continue;
      }

      broadcast({ type: "subtask-status", index: i, status: "running", assignee: role });

      const forbiddenFiles = otherAgentFiles(role);
      const guard = forbiddenFiles.length
        ? `Fichiers geres par l'AUTRE agent, en cours ou deja modifies par lui EN PARALLELE : ${forbiddenFiles.join(", ")}. Ne les modifie et ne les supprime SOUS AUCUN PRETEXTE, meme si ca te semble utile pour ta propre tache. `
        : "";

      // Un agent peut repondre "code 0" (aucune erreur technique) sans avoir
      // reellement produit le livrable attendu — observe en pratique avec
      // Codex a plusieurs reprises, en se contentant de reconnaitre le
      // contexte sans creer le fichier demande. On verifie que les fichiers
      // annonces dans le plan existent bel et bien ET ont ete touches DEPUIS
      // le debut de cette sous-tache. Comme ca ressemble a un alea ponctuel
      // plutot qu'a un vrai blocage systemique (sandbox, auth...), on
      // retente UNE fois avec un rappel explicite avant d'abandonner tout le
      // reste de l'orchestration pour ça.
      let res, ok, failReason, setupRefreshFailure, setupAttempts, sandboxDowngrade;
      const MAX_ATTEMPTS = 2;
      for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
        const retryNotice =
          attempt > 1
            ? `RAPPEL : ta tentative precedente a repondu sans erreur mais n'a PAS reellement cree/modifie ${failReason ? subtasks[i].files.join(", ") : ""} — cette fois, cree vraiment le(s) fichier(s) sur le disque et assure-toi qu'ils existent avant de terminer. `
            : "";

        // Une fois la premiere sous-tache lancee, l'agent enchaine sur sa
        // propre session : il se souvient de ce qu'il vient de faire (utile
        // pour la coherence entre sous-taches) sans qu'on ait a tout redire.
        const continueThis = agentSessionStarted[cliAgent];
        const subtaskPrompt = continueThis
          ? `${journalContext()}${guard}${retryNotice}Sous-tache suivante qui t'est assignee (${i + 1}/${subtasks.length}), a mener EN PARALLELE de l'autre agent qui travaille au meme moment sur d'autres fichiers : ${subtasks[i].task}`
          : [
              `Contexte : tu executes une sous-tache dans le cadre de l'objectif global "${goal}", EN PARALLELE d'un autre agent qui travaille au meme moment sur d'autres fichiers du meme projet.`,
              journalContext(),
              guard,
              retryNotice,
              `Sous-tache qui t'est assignee (${i + 1}/${subtasks.length}) : ${subtasks[i].task}`,
            ].join(" ");

        const startedAt = Date.now();
        const setupAttempt = await runWithCodexSetupRefreshRetry(
          cliAgent,
          () => module.exports.runOnce(cliAgent, subtaskPrompt, "Read,Write,Edit,Bash", continueThis, { cwd: executionRoot }),
          `[${role === "master" ? "maitre" : "esclave"}/${cliAgent}] Sous-tache ${i + 1}`
        );
        res = setupAttempt.result;
        setupRefreshFailure = setupAttempt.setupRefreshFailure;
        setupAttempts = setupAttempt.attempts;
        // SEC-P1E : un sandbox Codex confirme plus restrictif que demande
        // (res.codexSandbox.configFailure, voir auditCodexSandbox) n'est
        // jamais un succes, meme avec un code 0 et sans fichier attendu — et
        // jamais une raison de reessayer a l'identique (cause deterministe).
        // Un arret utilisateur garde la priorite (voir abortError plus bas) ;
        // un echec de setup reste traite par le retry borne ci-dessus ;
        // CODEX_COMMAND_REJECTED et un UNVERIFIED sans preuve ne sont pas
        // des configFailure.
        sandboxDowngrade = !res.stoppedByUser && !setupRefreshFailure && !!(res.codexSandbox && res.codexSandbox.configFailure);
        ok = res.code === 0 && !setupRefreshFailure && !sandboxDowngrade;
        failReason = setupRefreshFailure
          ? codexSetupRefreshFailureDiagnostic(res, `sous-tache ${i + 1}`, setupAttempts)
          : sandboxDowngrade && res.code === 0
            ? `[${res.codexSandbox.code}] Codex a applique le sandbox ${res.codexSandbox.appliedMode || "inconnu"} au lieu de ${res.codexSandbox.requestedMode} : sous-tache ${i + 1} non executee avec les permissions demandees.`
            : null;

        if (ok && subtasks[i].files?.length) {
          const untouched = subtasks[i].files.filter((f) => {
            try {
              return fs.statSync(path.join(executionRoot, f)).mtimeMs < startedAt - 1500;
            } catch {
              return true; // fichier absent
            }
          });
          if (untouched.length) {
            ok = false;
            failReason = `L'agent a repondu sans erreur mais n'a pas cree/modifie : ${untouched.join(", ")} (regarde son journal ci-dessus — sandbox ou permissions probables).`;
          }
        }

        // On ne retente QUE ce cas precis (reponse "ok" mais livrable
        // manquant) : une vraie erreur (auth, code non-zero, arret manuel)
        // ne se resoudra pas en insistant, autant s'arreter tout de suite.
        if (ok || failReason === null || setupRefreshFailure || sandboxDowngrade || attempt === MAX_ATTEMPTS) break;
        logDebug("info", `[${role === "master" ? "maitre" : "esclave"}/${cliAgent}] Sous-tache ${i + 1} : fichier(s) manquant(s), nouvelle tentative (${attempt + 1}/${MAX_ATTEMPTS}).`);
      }

      broadcast({ type: "subtask-status", index: i, status: ok ? "done" : res.stoppedByUser ? "stopped" : "error", assignee: role });

      if (!ok) {
        const authError = detectAuthError(cliAgent, providerResultText(res));
        abortedByUser = abortedByUser && !!res.stoppedByUser;
        abortError = res.stoppedByUser
          ? `Sous-tache ${i + 1} arretee manuellement.`
          : authError || failReason || `Sous-tache ${i + 1} en echec (code ${res.code}). Diagnostic : ${providerFailureDiagnostic(res)}`;
        logDebug("error", `[${role === "master" ? "maitre" : "esclave"}/${cliAgent}] ${abortError}`);
        aborted = true;
      } else {
        const entry = { assignee: role, task: subtasks[i].task, summary: summarizeForHandoff(res.output) };
        journal.push(entry);
        broadcast({ type: "handoff", entry });
      }
    }
  }

  await Promise.all([runChain("master", masterCli), runChain("slave", slaveCli)]);

  if (aborted) {
    orchestration.status = abortedByUser ? "stopped" : "failed";
    broadcast({ type: "orchestration-status", status: abortedByUser ? "stopped" : "error", error: abortError });
    orchestration = null;
    return;
  }

  orchestration.status = "reviewing";
  broadcast({ type: "orchestration-status", status: "reviewing" });
  await waitWhilePaused(masterCli);

  const reviewPrompt = [
    "Les sous-taches suivantes viennent d'etre executees EN PARALLELE dans le dossier de projet, certaines par toi (maitre), d'autres par l'agent esclave, en meme temps :",
    subtasks
      .map((s, i) => `${i + 1}. [${s.assignee === "master" ? "toi, maitre" : "esclave"}] ${s.task}${s.files?.length ? ` (fichiers : ${s.files.join(", ")})` : ""}`)
      .join(" ; "),
    "Inspecte rapidement le dossier (lecture seule) et donne un compte-rendu court (5 lignes maximum) :",
    "ce qui semble fait, si les fichiers produits par les deux agents s'integrent bien ensemble (ex: le HTML utilise bien les ids/classes attendus par le CSS ou le JS), si un agent a touche par erreur a un fichier assigne a l'autre, et ce qui manque ou pourrait etre incomplet.",
  ].join(" ");

  const reviewAttempt = await runWithCodexSetupRefreshRetry(
    masterCli,
    () => module.exports.runOnce(masterCli, reviewPrompt, "Read,Bash", agentSessionStarted[masterCli], { cwd: executionRoot }),
    "Revue finale"
  );
  const reviewRes = reviewAttempt.result;
  const reviewAuthError = detectAuthError(masterCli, providerResultText(reviewRes));
  const reviewFailed = reviewAttempt.setupRefreshFailure || reviewRes.stoppedByUser || reviewRes.code !== 0 || reviewRes.error || reviewAuthError;
  if (reviewFailed) {
    const error = reviewAttempt.setupRefreshFailure
      ? codexSetupRefreshFailureDiagnostic(reviewRes, "revue finale", reviewAttempt.attempts)
      : reviewRes.stoppedByUser
        ? "Revue finale arretee manuellement."
        : reviewAuthError || `Revue finale en echec (code ${reviewRes.code}). Diagnostic : ${providerFailureDiagnostic(reviewRes)}`;
    // Un arret volontaire (Stop-All/Stop) n'est jamais une "erreur" : voir
    // abortedByUser plus haut pour la meme distinction sur les sous-taches.
    // setupRefreshFailure reste TOUJOURS une vraie erreur technique, meme si
    // reviewRes.stoppedByUser etait aussi vrai par ailleurs.
    const statusValue = !reviewAttempt.setupRefreshFailure && reviewRes.stoppedByUser ? "stopped" : "failed";
    orchestration.status = statusValue;
    logDebug("error", error);
    broadcast({ type: "orchestration-status", status: statusValue, phase: "reviewing", attempts: reviewAttempt.attempts, error });
    orchestration = null;
    return;
  }
  broadcast({ type: "review", text: reviewRes.output.trim() });

  orchestration.status = "done";
  broadcast({ type: "orchestration-status", status: "done" });
  logDebug("info", "Orchestration terminee avec succes.");
  orchestration = null;
}

app.post("/api/orchestrate", (req, res) => {
  const { goal, master } = req.body || {};
  if (!goal || !goal.trim()) return res.status(400).json({ ok: false, error: "Objectif vide." });
  if (!["claude", "codex"].includes(master)) {
    return res.status(400).json({ ok: false, error: "Choisis quel agent est le maitre." });
  }
  if (orchestration) {
    return res.status(409).json({ ok: false, error: "Une orchestration est deja en cours." });
  }
  if (busy.claude || busy.codex) {
    const stuckAgent = ["claude", "codex"].find((a) => busy[a] && executionOwnership.getExecution(a)?.state === "ownership_lost");
    if (stuckAgent) {
      const info = describeProviderUnavailability(stuckAgent);
      return res.status(409).json({ ok: false, code: info.code, error: info.error });
    }
    return res.status(409).json({ ok: false, code: "BUSY", error: "Un agent est occupe (discussion ou tache en cours) : attends qu'il soit libre." });
  }
  const slave = master === "claude" ? "codex" : "claude";
  // L'orchestration a toujours besoin des DEUX agents (maitre + esclave) :
  // si l'un est en pause (ex: quota de tokens epuise pour la journee), on ne
  // peut pas juste attendre en silence qu'il se debloque — on le dit tout de
  // suite, et on renvoie vers le chat/la tache pour travailler avec l'agent
  // restant seul en attendant.
  const pausedAgents = [master, slave].filter((a) => agentControl[a]?.paused);
  if (pausedAgents.length) {
    const label = pausedAgents.map((a) => (a === "claude" ? "Claude" : "Codex")).join(" et ");
    return res.status(409).json({
      ok: false,
      error: `${label} en pause — l'orchestration a besoin des deux agents. Remets-le en route, ou utilise le chat/la tache pour faire travailler l'autre agent seul en attendant.`,
    });
  }
  runOrchestration(goal.trim(), master, slave); // asynchrone, la progression part sur le websocket
  res.json({ ok: true, master, slave });
});

// --- Mode Equipe (multi-agents dynamique) -----------------------------------
// Additif : n'affecte jamais le chat ni /api/orchestrate ci-dessus. Chaque
// route ne fait QUE valider la FORME des champs attendus (jamais de fusion
// directe de req.body dans l'etat interne, voir isValidAgent plus haut pour
// le meme principe applique au reste de l'app) et deleguer entierement a
// orchestrator/teamService.js, qui recalcule tout ce qui compte cote
// securite (permissions, profondeur, plafonds, chemins de fichiers).

// Traduit une erreur "metier" (err.apiCode, pose par teamService.js) en
// reponse structuree {ok:false, code, message}. Toute AUTRE exception
// (bug inattendu) ne renvoie JAMAIS son message ou sa pile d'appel au
// navigateur — seulement un code generique — mais reste journalisee
// cote serveur pour le debogage.
const TEAM_ERROR_STATUS = {
  INVALID_GOAL: 400,
  INVALID_PROVIDER: 400,
  INVALID_PROPOSAL_ID: 400,
  INVALID_ROLE: 400,
  MISSING_REASON: 400,
  PROJECT_DIR_INVALID: 400,
  PROVIDER_UNAVAILABLE: 409,
  // Arret volontaire (Stop-All/Stop) pendant l'analyse : pas une erreur de
  // requete (jamais 4xx "malforme"), juste pas le bon moment -- meme
  // famille que PROVIDER_UNAVAILABLE/TEAM_ALREADY_RUNNING ci-dessous.
  ANALYSIS_STOPPED: 409,
  // Une analyse est deja en cours pour ce projet (verrou serveur par
  // projectId, voir orchestrator/teamService.js:analyze()) -- meme famille
  // que PROVIDER_UNAVAILABLE/TEAM_ALREADY_RUNNING ci-dessous, jamais un
  // 4xx "requete malformee".
  TEAM_ANALYSIS_IN_PROGRESS: 409,
  INVALID_PLAN: 422,
  PROPOSAL_NOT_FOUND: 409,
  TEAM_ALREADY_RUNNING: 409,
  RUN_NOT_FOUND: 404,
  RUN_NOT_DONE: 409,
  AGENT_NOT_FOUND: 404,
  // HIST-V1C : GET /api/projects/:projectId/timeline.
  INVALID_PROJECT_ID: 400,
  PROJECT_NOT_FOUND: 404,
  INVALID_LIMIT: 400,
  INVALID_CURSOR: 400,
  // Curseur syntaxiquement valide mais dont l'id ne resout a rien dans ce
  // projet — evince, invente, ou d'un autre projet produisent EXACTEMENT ce
  // meme code (jamais de distinction, voir orchestrator/teamService.js:
  // getProjectTimeline).
  CURSOR_EXPIRED: 400,
  INVALID_DATE_RANGE: 400,
  // Historique des conversations (Etape 1) : POST/GET /api/projects/:projectId/conversations*.
  INVALID_AGENT: 400,
  INVALID_CONVERSATION_ID: 400,
  CONVERSATION_NOT_FOUND: 404,
  CONVERSATION_AGENT_MISMATCH: 400,
  INVALID_TURN: 400,
  // Historique des conversations (Etape 2) : POST .../conversations/:id/resume.
  PROJECT_PATH_UNKNOWN: 409,
  SESSION_ID_MISSING: 409,
  SESSION_NOT_VERIFIABLE: 409,
};

function sendTeamError(res, err, requestId) {
  if (err && err.apiCode) {
    const status = TEAM_ERROR_STATUS[err.apiCode] || 400;
    return res.status(status).json({ ok: false, code: err.apiCode, message: err.message, requestId });
  }
  logDebug("error", `Erreur interne (mode Equipe) : ${err && err.message}`);
  console.error("[mode Equipe]", err);
  return res.status(500).json({ ok: false, code: "INTERNAL_ERROR", message: "Une erreur interne est survenue.", requestId });
}

// Ne produit qu'une proposition validee — ne lance AUCUN agent.
app.post("/api/team/analyze", async (req, res) => {
  const requestId = crypto.randomUUID();
  const { goal, plannerProvider } = req.body || {};
  try {
    const result = await teamService.analyze({
      goal: typeof goal === "string" ? goal : "",
      plannerProvider: typeof plannerProvider === "string" ? plannerProvider : "claude",
      requestId,
    });
    res.json({ ok: true, ...result });
  } catch (err) {
    sendTeamError(res, err, requestId);
  }
});

// Liste des roles canoniques (et providers) que l'UI d'edition de
// proposition peut proposer — jamais duplique en dur cote front.
app.get("/api/team/config", (_req, res) => {
  try {
    res.json({ ok: true, ...teamService.getConfig() });
  } catch (err) {
    sendTeamError(res, err, null);
  }
});

// Catalogue des templates "Equipe" (V1) — livre avec l'app, aucune base de
// donnees : lecture seule, jamais de mutation ici. Le front s'en sert
// uniquement pour l'AFFICHAGE (cartes, roles suggeres) ; le lancement reel
// reste exclusivement POST /api/team/analyze puis /api/team/start (voir
// orchestrator/templates.js).
app.get("/api/templates", (_req, res) => {
  res.json({ ok: true, templates: templatesCatalog.getTemplateCatalog() });
});

// Modifie une proposition avant lancement : retire un agent (et ses taches)
// ou change le role/provider d'un agent existant. Ne lance rien.
app.post("/api/team/proposal/edit", (req, res) => {
  const requestId = crypto.randomUUID();
  const { proposalId, agentId, remove, role, provider } = req.body || {};
  try {
    const result = teamService.editProposal({
      proposalId: typeof proposalId === "string" ? proposalId : "",
      agentId: typeof agentId === "string" ? agentId : "",
      remove: remove === true,
      role: typeof role === "string" ? role : undefined,
      provider: typeof provider === "string" ? provider : undefined,
      requestId,
    });
    res.json({ ok: true, ...result });
  } catch (err) {
    sendTeamError(res, err, requestId);
  }
});

// Exige une proposition valide et fraiche (voir teamService.start) ; genere
// un runId et lance reellement l'equipe.
app.post("/api/team/start", (req, res) => {
  const requestId = crypto.randomUUID();
  const { proposalId } = req.body || {};
  try {
    const result = teamService.start({ proposalId: typeof proposalId === "string" ? proposalId : "", requestId });
    res.json({ ok: true, ...result });
  } catch (err) {
    sendTeamError(res, err, requestId);
  }
});

app.get("/api/team/state", (_req, res) => {
  try {
    res.json({ ok: true, ...teamService.getState() });
  } catch (err) {
    sendTeamError(res, err, null);
  }
});

// P1.3 — historique read-only : runs deja termines/interrompus du projet
// courant uniquement, du plus recent au plus ancien. Ne mute rien, jamais
// de rerun/reprise depuis ces routes.
// Integration GitHub, premiere brique : etat LECTURE SEULE du projet actif
// (voir orchestrator/githubStatus.js). Jamais de push/PR/jeton ici.
app.get("/api/github/status", async (req, res) => {
  try {
    const status = await githubStatus.getStatus(projectDir, { refresh: req.query.refresh === "1" });
    res.json({ ok: true, status });
  } catch (err) {
    logDebug("error", `Etat GitHub : ${err && err.message ? err.message : err}`);
    res.status(500).json({ ok: false, code: "GITHUB_STATUS_UNAVAILABLE" });
  }
});

// Integration GitHub, brique 2 : publier un run "done" en Pull Request
// (voir orchestrator/githubPublish.js). GET = apercu SANS effet ; POST =
// action explicite, avec le SHA vu dans l'apercu (refus si HEAD a bouge).
// Un seul publish a la fois par run (double clic, deux onglets).
const githubPublishInFlight = new Set();
const GITHUB_PUBLISH_STATUS = {
  RUN_NOT_DONE: 409, NOTHING_TO_PUBLISH: 409, HEAD_CHANGED: 409, PUBLISH_IN_PROGRESS: 409,
  NO_GITHUB_REMOTE: 409, NO_UPSTREAM: 409, UPSTREAM_NOT_GITHUB: 409, DETACHED_HEAD: 409, TOO_MANY_COMMITS: 409,
  NOT_GIT_REPOSITORY: 409, INVALID_EXPECTED_HEAD: 400, GH_NOT_INSTALLED: 409, PUSH_FAILED: 502, PR_CREATE_FAILED: 502,
};

function sendPublishResult(res, result) {
  if (result.ok) return res.json(result);
  return res.status(GITHUB_PUBLISH_STATUS[result.code] || 500).json(result);
}

app.get("/api/github/publish/:runId/preview", async (req, res) => {
  try {
    const { run, tasks } = teamService.getRunDetail(String(req.params.runId || ""));
    sendPublishResult(res, await githubPublish.preview({ projectDir, run, tasks }));
  } catch (err) {
    if (err && err.apiCode) return sendTeamError(res, err, null);
    logDebug("error", `Apercu publication GitHub : ${err && err.message ? err.message : err}`);
    res.status(500).json({ ok: false, code: "GITHUB_PUBLISH_UNAVAILABLE" });
  }
});

app.post("/api/github/publish/:runId", async (req, res) => {
  const runId = String(req.params.runId || "");
  if (githubPublishInFlight.has(runId)) return res.status(409).json({ ok: false, code: "PUBLISH_IN_PROGRESS" });
  githubPublishInFlight.add(runId);
  try {
    const { run, tasks } = teamService.getRunDetail(runId);
    const result = await githubPublish.publish({ projectDir, run, tasks, expectedHead: req.body && req.body.expectedHead });
    if (result.ok && !result.alreadyPublished) {
      teamService.recordGithubPublication(runId, { url: result.url, branch: result.branch, head: result.head });
      logDebug("info", `Pull Request ouverte pour le run ${runId} : ${result.url}`);
    }
    sendPublishResult(res, result);
  } catch (err) {
    if (err && err.apiCode) return sendTeamError(res, err, null);
    logDebug("error", `Publication GitHub : ${err && err.message ? err.message : err}`);
    res.status(500).json({ ok: false, code: "GITHUB_PUBLISH_UNAVAILABLE" });
  } finally {
    githubPublishInFlight.delete(runId);
  }
});

// Historique des orchestrations classiques (voir orchestrator/classicHistory.js).
app.get("/api/classic/history", (_req, res) => {
  try {
    res.json({ ok: true, history: classicHistory.list() });
  } catch (err) {
    logDebug("error", `Lecture de l'historique classique : ${err && err.message ? err.message : err}`);
    res.status(500).json({ ok: false, code: "CLASSIC_HISTORY_UNAVAILABLE" });
  }
});

app.get("/api/classic/history/:id", (req, res) => {
  const id = String(req.params.id || "");
  if (!/^[0-9a-f-]{36}$/i.test(id)) return res.status(400).json({ ok: false, code: "INVALID_ID" });
  try {
    const entry = classicHistory.get(id);
    if (!entry) return res.status(404).json({ ok: false, code: "NOT_FOUND" });
    res.json({ ok: true, entry });
  } catch (err) {
    logDebug("error", `Lecture de l'historique classique : ${err && err.message ? err.message : err}`);
    res.status(500).json({ ok: false, code: "CLASSIC_HISTORY_UNAVAILABLE" });
  }
});

app.get("/api/team/history", (_req, res) => {
  try {
    res.json({ ok: true, history: teamService.getHistory() });
  } catch (err) {
    sendTeamError(res, err, null);
  }
});

// Un run d'un autre projet (ou inconnu) renvoie RUN_NOT_FOUND (404, deja
// defini dans TEAM_ERROR_STATUS) — jamais de fuite cross-projet.
app.get("/api/team/history/:runId", (req, res) => {
  try {
    res.json({ ok: true, ...teamService.getRunDetail(req.params.runId) });
  } catch (err) {
    sendTeamError(res, err, null);
  }
});

// Reports V1 — lecture seule, memes garanties que /api/team/history* :
// runs termines uniquement, strictement scopes au projet actif (voir
// reportService.js et teamService.getHistory/getRunDetail). Aucune
// mutation, aucun nouvel etat.
app.get("/api/reports", (_req, res) => {
  try {
    res.json({ ok: true, reports: reportService.listReports() });
  } catch (err) {
    sendTeamError(res, err, null);
  }
});

// Un runId d'un autre projet (ou actif, ou inconnu) renvoie RUN_NOT_FOUND
// (404) — exactement le meme code que /api/team/history/:runId, jamais de
// fuite cross-projet ni d'expose d'un run en cours comme Report.
app.get("/api/reports/:runId", (req, res) => {
  try {
    res.json({ ok: true, report: reportService.getReport(req.params.runId) });
  } catch (err) {
    sendTeamError(res, err, null);
  }
});

// HIST-V1C — registre des projets connus (voir orchestrator/projectRegistry.js
// et teamService.getProjects()). N'expose JAMAIS `path` (le chemin brut du
// dossier) dans cette reponse HTTP : cette route sert uniquement a decouvrir
// des projectId pour /api/projects/:projectId/timeline ci-dessous, qui n'a
// structurellement pas besoin du chemin — teamService.getProjects() le garde
// tel quel en interne (pour un futur usage interne), seule cette route
// l'omet a la sortie. Aucun parametre en V1 : le nombre de projets reellement
// ouverts reste petit.
app.get("/api/projects", (_req, res) => {
  try {
    const projects = teamService
      .getProjects()
      .map(({ projectId, displayName, firstOpenedAt, lastOpenedAt, reachable }) => ({
        projectId,
        displayName,
        firstOpenedAt,
        lastOpenedAt,
        reachable,
      }));
    res.json({ ok: true, projects });
  } catch (err) {
    sendTeamError(res, err, null);
  }
});

// HIST-V1C — Timeline persistee d'UN projet, pas necessairement le projet
// actif (isolation stricte par :projectId, voir
// orchestrator/teamService.js:getProjectTimeline — jamais currentProjectId()
// comme /api/team/history). Route strictement un adaptateur HTTP : ne touche
// jamais state/decisions elle-meme, seulement teamService.getProjectTimeline().
app.get("/api/projects/:projectId/timeline", (req, res) => {
  const { cursor, limit, kind, runId, since, until } = req.query;
  try {
    const result = teamService.getProjectTimeline(req.params.projectId, {
      cursor: typeof cursor === "string" ? cursor : undefined,
      limit: limit === undefined ? undefined : limit,
      kind: kind === undefined ? undefined : kind,
      runId: typeof runId === "string" ? runId : undefined,
      since: typeof since === "string" ? since : undefined,
      until: typeof until === "string" ? until : undefined,
    });
    res.json({ ok: true, ...result });
  } catch (err) {
    sendTeamError(res, err, null);
  }
});

// HIST-V2B — Milestones persistes d'UN projet (creation, grandes etapes,
// jalons historiques), lecture seule, jamais paginee (voir
// orchestrator/teamService.js:getProjectMilestones). Route strictement un
// adaptateur HTTP mince : ne touche jamais state.projectMilestones
// elle-meme, ne fait aucun reshape ici (deja fait par teamService via
// shapeMilestone) — meme patron que /timeline ci-dessus. Aucun parametre de
// requete : pas de cursor, pas de filtre, pas de pagination (voir HIST-V2
// FINAL DESIGN FIX2).
app.get("/api/projects/:projectId/milestones", (req, res) => {
  try {
    const result = teamService.getProjectMilestones(req.params.projectId);
    res.json({ ok: true, ...result });
  } catch (err) {
    sendTeamError(res, err, null);
  }
});

// Historique des conversations (Etape 1) — voir orchestrator/teamService.js
// pour la logique, ce bloc reste un adaptateur HTTP mince, meme patron que
// /milestones ci-dessus. Cree une conversation VIDE, ne demarre AUCUN agent.
app.post("/api/projects/:projectId/conversations", (req, res) => {
  const { agent } = req.body || {};
  try {
    const conversation = teamService.createConversation({ projectId: req.params.projectId, agent });
    res.json({ ok: true, conversation });
  } catch (err) {
    sendTeamError(res, err, null);
  }
});

// Liste des conversations d'un projet — metadonnees seules (jamais le
// transcript), voir teamService.getProjectConversations.
app.get("/api/projects/:projectId/conversations", (req, res) => {
  try {
    const result = teamService.getProjectConversations(req.params.projectId);
    res.json({ ok: true, ...result });
  } catch (err) {
    sendTeamError(res, err, null);
  }
});

// Reouverture d'une conversation : metadonnees + transcript complet.
// N'APPELLE JAMAIS runOnce ni aucune primitive d'execution — une lecture
// pure. Etape 1 n'utilise ni --continue ni resume --last pour une conversation
// rouverte : le contexte CLI n'est ni restaure ni pretendu restaure ici
// (prevu, avec verification explicite, par l'Etape 2 du plan).
app.get("/api/projects/:projectId/conversations/:conversationId", (req, res) => {
  try {
    const result = teamService.getConversation(req.params.projectId, req.params.conversationId);
    res.json({ ok: true, ...result });
  } catch (err) {
    sendTeamError(res, err, null);
  }
});

// Arrete uniquement le run Equipe NOMME (pas le chat, pas l'orchestration
// classique). SEC-P1C : `runId` obligatoire, valide par stopRun() avant
// tout effet (inconnu ou autre projet -> 404, sans aucun effet). La route
// ATTEND le resultat verifie (SEC-P1B), que createTeamStopHandler
// (orchestrator/teamStopResponse.js) traduit en code HTTP honnete :
// ok:true uniquement si aucune terminaison requise n'est restee non
// prouvee (200), 202 si encore en cours, 4xx/5xx sinon. /api/stop-all
// reste l'arret global, inchange.
app.post("/api/team/stop", createTeamStopHandler({ teamService, sendTeamError, logDebug, randomUUID: () => crypto.randomUUID() }));

// Reprend un run en "needs_human_review" (bouton "Reprendre" du bandeau) —
// idempotent : sans run en attente de revue, renvoie resumed=false.
app.post("/api/team/resume", (req, res) => {
  const requestId = crypto.randomUUID();
  try {
    res.json({ ok: true, ...teamService.resumeRun({ requestId }) });
  } catch (err) {
    sendTeamError(res, err, requestId);
  }
});

// Nettoyage manuel des worktrees integres d'un run "done" (bouton dans le
// detail de l'Historique). Memes gardes que le nettoyage automatique.
app.post("/api/team/history/:runId/cleanup-worktrees", async (req, res) => {
  const requestId = crypto.randomUUID();
  try {
    const result = await teamService.cleanupRunWorktrees(String(req.params.runId || ""));
    res.json({ ok: true, removed: result.removed.length, skipped: result.skipped.length });
  } catch (err) {
    sendTeamError(res, err, requestId);
  }
});

// Reprend UNE tache "failed"/"blocked" precise (bouton sur sa carte) — plus
// cible que /api/team/resume qui reprend tout le run d'un coup.
app.post("/api/team/task/retry", (req, res) => {
  const requestId = crypto.randomUUID();
  const { taskId } = req.body || {};
  try {
    const result = teamService.retryTask({ taskId: typeof taskId === "string" ? taskId : "", requestId });
    res.json({ ok: true, ...result });
  } catch (err) {
    sendTeamError(res, err, requestId);
  }
});

// Un agent ne cree jamais un sous-agent lui-meme : cette route (appelee par
// le serveur quand un agent le signale dans sa sortie, voir
// maybeRequestSubAgent dans teamService.js) est le SEUL chemin de creation,
// et recalcule tout cote serveur (role, permissions, profondeur, plafond).
app.post("/api/agent/request", (req, res) => {
  const requestId = crypto.randomUUID();
  const { runId, requestingAgentId, role, reason, preferredProvider } = req.body || {};
  try {
    const result = teamService.requestAgent({
      runId: typeof runId === "string" ? runId : "",
      requestingAgentId: typeof requestingAgentId === "string" ? requestingAgentId : "",
      role: typeof role === "string" ? role : "",
      reason: typeof reason === "string" ? reason : "",
      preferredProvider: typeof preferredProvider === "string" ? preferredProvider : undefined,
      requestId,
    });
    res.json({ ok: true, ...result });
  } catch (err) {
    sendTeamError(res, err, requestId);
  }
});

// Arret global : chat + orchestration classique + tout run Equipe actif +
// toute la file du dispatcher (voir teamService.stopAll). Idempotent.
// SEC-P0.7C : teamService.stopAll est desormais ASYNC et VERIFIE pour les
// executions trackees (requete d'arret != arret confirme) — cette route
// attend donc le resultat reel avant de repondre, plutot que de rapporter
// un succes des la seule initiation. Le corps de reponse reste retro-
// compatible (`killedProcesses`/`ok:true` inchanges) et gagne des champs
// additifs (`terminated`/`ownershipLost`/`unconfirmed`/`pending`/
// `notRunning`/`stopErrors`) — jamais un provider non resolu presente comme
// "killed".
app.post("/api/stop-all", async (req, res) => {
  const requestId = crypto.randomUUID();
  try {
    const result = await teamService.stopAll({ requestId });
    logDebug(
      "info",
      `STOP ALL confirme (requestId=${requestId}, terminated=${(result.terminated || []).join(",") || "-"}, ownershipLost=${(result.ownershipLost || []).join(",") || "-"}, unconfirmed=${(result.unconfirmed || []).join(",") || "-"}).`
    );
    res.json({ ok: true, ...result });
  } catch (err) {
    sendTeamError(res, err, requestId);
  }
});

// IMPORTANT (securite) : sans hote explicite, Node ecoute par defaut sur
// TOUTES les interfaces reseau (0.0.0.0), pas seulement localhost. Comme ce
// serveur permet de lancer des commandes shell arbitraires via les agents
// (Bash) et de choisir n'importe quel dossier du disque comme "projet", ca
// exposerait un controle total de la machine a n'importe quel autre appareil
// du meme reseau (wifi partage, reseau d'entreprise...). On restreint donc
// explicitement a 127.0.0.1.
//
// SEC-P1.6 : `server` est un EventEmitter — sans ce handler, une erreur de
// listen() (ex: EADDRINUSE si le port est deja pris par une autre instance
// d'Agent Dashboard deja lancee) est un evenement 'error' JAMAIS ecoute, que
// Node relance alors en exception non interceptee : ca plante tout le
// process, y compris le process Electron principal qui a require() ce
// module directement (voir main.js) — avant meme que le .catch() pose sur
// serverReady par l'appelant ait la moindre chance de s'executer. On la
// transforme ici en simple rejet de cette promesse, deja gere proprement par
// main.js (dialog.showErrorBox + app.quit()).
let serverListenSettled = false;
// P1.5D (sous-etape 3) : le port n'est reellement ouvert (server.listen)
// qu'APRES `await recoveryPromise` -- jamais avant. Le serveur ne doit pas
// devenir disponible pendant que le recovery Git d'une integration
// interrompue est encore en cours (voir l'audit, "architecture minimale") :
// envelopper tout ce bloc dans une IIFE async, avec le `server.listen` ci-
// dessous TEXTUELLEMENT APRES l'await, garantit qu'aucune requete HTTP ne
// peut jamais atteindre ce process avant la fin de la finalisation/escalade
// de recoverStartupState.
const serverReady = (async () => {
  await recoveryPromise;
  return new Promise((resolve, reject) => {
    server.on("error", (err) => {
      if (serverListenSettled) return;
      serverListenSettled = true;
      reject(err);
    });
    server.listen(PORT, "127.0.0.1", () => {
      if (serverListenSettled) return;
      serverListenSettled = true;
      console.log(`Agent Dashboard sur http://localhost:${PORT}`);
      console.log(`Dossier de projet actuel: ${projectDir}`);
      if (projectUnavailable) {
        console.log(`Attention : le dernier projet actif est introuvable (${projectUnavailable.path}) — en attente d'un nouveau choix.`);
      }
      const browserCode = localAuth.createBootstrap();
      console.log(`Code de jumelage navigateur (valable 5 minutes) : ${browserCode}`);
      resolve(server);
    });
  });
})();
// Filet de securite pour l'usage web pur (`npm start`, sans Electron pour
// consommer cette promesse) : Node termine le process sur un rejet de
// promesse jamais observe (unhandledRejection) depuis Node 15 — ce .catch()
// ne fait qu'ajouter un message clair avant cette fin de process deja
// inevitable (deux serveurs ne peuvent de toute facon pas partager le meme
// port). N'empeche jamais main.js d'observer independamment ce meme rejet
// (une promesse peut avoir plusieurs consommateurs .then()/.catch()).
serverReady.catch((err) => {
  console.error(`Agent Dashboard : impossible de demarrer le serveur local (${err.message}).`);
});

// Trusted Electron main-process hook. This is intentionally not an HTTP route:
// only code that already loaded this server module can request a session.
function createElectronSession() {
  return localAuth.createSession("electron");
}

// Arret propre reutilisable par un appelant EN PROCESS (voir main.js, avant
// app.quit()) : reutilise EXACTEMENT la meme logique que POST /api/stop-all
// (teamService.stopAll) — jamais une deuxieme implementation qui pourrait
// diverger. SEC-P0.7C : teamService.stopAll est desormais async et VERIFIE
// (arret trackee confirme, pas seulement demande) — cette fonction renvoie
// donc directement cette promesse ; l'appelant (le coordinateur d'arret
// Electron, voir orchestrator/shutdownCoordinator.js) doit l'attendre (sous
// un delai borne de son cru) plutot que de la considerer comme fire-and-
// forget. Termine tout sous-processus claude/codex encore vivant via
// executionOwnership/processTree (jamais currentChild.kill(), retire —
// voir teamService.stopAll), vide la file du dispatcher, interrompt les
// runs Equipe actifs.
function stopAllChildren() {
  return teamService.stopAll({ requestId: crypto.randomUUID() });
}

// SHUTDOWN-P2 : lecture SEULE de l'etat brut executionOwnership pour
// chaque provider trackee — jamais une decision, jamais une terminaison,
// uniquement ce qui est deja connu a l'instant de l'appel (voir
// orchestrator/shutdownCoordinator.js::captureProviderSnapshot, interroge
// UNIQUEMENT quand le delai global de fermeture est atteint). Reutilise
// executionOwnership.getExecution — jamais une deuxieme source de verite.
function getProviderStatesSnapshot() {
  return {
    claude: executionOwnership.getExecution("claude")?.state ?? null,
    codex: executionOwnership.getExecution("codex")?.state ?? null,
  };
}

// SEC-P0.7C : arret verifie egalement pour le mode web/CLI (`npm start` /
// `node server.js`), qui n'a aucun evenement "before-quit" Electron pour
// declencher orchestrator/shutdownCoordinator.js. Reutilise EXACTEMENT le
// meme coordinateur que main.js (stopAllChildren -> teamService.stopAll ->
// executionOwnership, puis fermeture du serveur, puis sortie du process,
// borne par le meme deadlineMs par defaut) — jamais une deuxieme
// implementation d'arret.
//
// Cable UNIQUEMENT quand ce module est le point d'entree direct du process
// (`require.main === module`, c-a-d `node server.js` / `npm start`, voir
// l'appel plus bas) : sous Electron, main.js fait `require("./server")`
// depuis son propre module, donc `require.main` reste main.js et ce bloc ne
// s'execute JAMAIS dans ce cas — le avant-quit d'Electron (via
// orchestrator/shutdownCoordinator.js, cable dans main.js) reste alors la
// SEULE voie d'arret, sans risque de doublon. Le cache de module Node
// garantit par ailleurs qu'un second require() de ce fichier dans le meme
// process ne peut de toute facon jamais reexecuter ce bloc top-niveau ;
// `webShutdownSignalsWired` protege explicitement, en plus, tout appel
// direct repete de wireWebShutdownSignals() elle-meme (utilisee par
// test/webShutdownSignals.test.js, qui l'appelle manuellement puisqu'un
// require() non entry-point ne la declenche pas automatiquement).
let webShutdownSignalsWired = false;
function wireWebShutdownSignals() {
  if (webShutdownSignalsWired) return;
  webShutdownSignalsWired = true;
  const { createShutdownCoordinator } = require("./orchestrator/shutdownCoordinator");
  // BETA TRUST PASS B : `fatalObserved` est LA seule difference entre l'arret
  // normal (SIGINT/SIGTERM) et l'arret d'urgence (uncaughtException/
  // unhandledRejection, voir plus bas) — jamais une deuxieme instance du
  // coordinateur. Les deux chemins partagent le MEME `isQuitting`/
  // `runShutdown` (voir shutdownCoordinator.js) : structurellement
  // impossible qu'un Stop-All parte deux fois en parallele contre le meme
  // arbre de process, quel que soit l'ordre d'arrivee. Seul le code de
  // sortie change : process.exit(1) des qu'un incident fatal a ete observe
  // (meme si l'arret avait ete initie par un SIGINT/SIGTERM normal avant que
  // l'exception ne survienne), process.exit(0) sinon.
  let fatalObserved = false;
  const webShutdownCoordinator = createShutdownCoordinator({
    // Indirection deliberee via module.exports.stopAllChildren plutot que
    // l'identifiant local stopAllChildren : en usage reel c'est TOUJOURS la
    // meme fonction de production (module.exports.stopAllChildren ===
    // stopAllChildren par defaut), mais ca laisse un test observer/
    // instrumenter l'appel reel (timing, nombre d'invocations) sans jamais
    // reimplementer la logique d'arret elle-meme.
    stopAllChildren: (...args) => module.exports.stopAllChildren(...args),
    closeServer: (cb) => server.close(cb),
    quit: () => process.exit(fatalObserved ? 1 : 0),
    deadlineMs: 5000,
    logDebug,
    // SHUTDOWN-P1 : meme marqueur que le coordinateur Electron (main.js) —
    // consomme et affiche en console au PROCHAIN demarrage de ce mode
    // web/CLI, voir plus bas juste avant wireWebShutdownSignals().
    persistShutdownDiagnostic: (payload) => shutdownDiagnostics.recordUnresolvedShutdown(payload),
    // SHUTDOWN-P2 : meme instantane en lecture seule que le coordinateur
    // Electron (main.js, via localServer.getProviderStatesSnapshot).
    captureProviderSnapshot: getProviderStatesSnapshot,
  });
  const onShutdownSignal = (signal) => {
    logDebug("info", `SEC-P0.7C: signal ${signal} recu (mode web/CLI) — arret verifie en cours.`);
    webShutdownCoordinator.handleBeforeQuit();
  };
  process.on("SIGINT", () => onShutdownSignal("SIGINT"));
  process.on("SIGTERM", () => onShutdownSignal("SIGTERM"));

  // BETA TRUST PASS B : filet de securite pour toute exception/rejet non
  // gere ailleurs — invariant central : ne JAMAIS logger puis continuer
  // comme si le process etait sain. Reutilise le MEME webShutdownCoordinator
  // que SIGINT/SIGTERM (voir commentaire ci-dessus) ; double garde
  // independante de la sienne (`fatalHandling`) pour ne jamais retenter le
  // chemin de log/Stop-All si l'incident se reproduit PENDANT l'arret
  // d'urgence lui-meme (ex: logDebug qui replante). `hardExitTimer` est un
  // filet INDEPENDANT du deadline interne du coordinateur (5000ms + 2000ms
  // de marge de fermeture serveur) : si le coordinateur lui-meme restait
  // bloque pour une raison imprevue, le process termine quand meme.
  //
  // FIX1 (revue independante, defaut #1) : un DEUXIEME incident fatal
  // pendant que le Stop-All verifie du PREMIER est encore en cours ne doit
  // JAMAIS forcer une sortie immediate — la revue independante a demontre
  // empiriquement qu'un process.exit() immediat ici pouvait tuer Node
  // PENDANT que stopAllChildren() attendait encore une confirmation reelle
  // de TerminateJobObject (voir orchestrator/processTree.js, en-tete : le
  // filet KILL_ON_JOB_CLOSE n'est PAS fiable quand le harnais est tue de
  // l'exterieur) — un risque reel de laisser un processus Claude/Codex
  // trackee orphelin. Le second incident se contente donc de logger et de
  // RENDRE LA MAIN : il ne relance jamais un second Stop-All (isQuitting du
  // coordinateur partage l'empeche de toute facon), et surtout il ne tente
  // plus JAMAIS de terminaison immediate propre a lui — c'est le
  // `hardExitTimer` DEJA ARME par le PREMIER incident (ci-dessous) qui reste
  // l'unique filet de secours borne, laissant au Stop-All en cours sa pleine
  // fenetre pour se terminer et confirmer proprement avant toute sortie
  // forcee.
  let fatalHandling = false;
  function handleFatal(kind, err) {
    if (fatalHandling) {
      try {
        console.error("FATAL: second incident pendant l'arret d'urgence deja en cours — aucun nouveau Stop-All, aucune sortie immediate ; le delai borne deja arme par le premier incident reste l'unique filet de secours.");
      } catch {
        /* rien de plus a faire */
      }
      return;
    }
    fatalHandling = true;
    fatalObserved = true;
    const detail = (err && err.stack) || err;
    try {
      console.error(`FATAL (${kind}) non gere :`, detail);
    } catch {
      /* rien de plus a faire */
    }
    try {
      logDebug("error", `FATAL (${kind}) non gere : ${detail} — arret d'urgence en cours (Stop-All verifie, jamais d'elargissement de l'autorite de terminaison).`);
    } catch {
      /* rien de plus a faire */
    }
    const hardExitTimer = setTimeout(() => {
      try {
        console.error("FATAL: arret d'urgence non confirme sous le delai, sortie forcee.");
      } catch {
        /* rien de plus a faire */
      }
      process.exit(1);
    }, 10000);
    hardExitTimer.unref?.();
    webShutdownCoordinator.handleBeforeQuit();
  }
  process.on("uncaughtException", (err) => handleFatal("uncaughtException", err));
  process.on("unhandledRejection", (reason) => handleFatal("unhandledRejection", reason));
}
if (require.main === module) {
  wireWebShutdownSignals();
  // SHUTDOWN-P1 (correctif revue, defaut non bloquant #2) : consomme
  // SEULEMENT une fois que CE process a reellement reussi a demarrer
  // (serverReady resolu) — jamais avant, et JAMAIS si serverReady echoue
  // (ex: EADDRINUSE, une autre instance detient deja le port). Dans ce
  // dernier cas, ce process n'est pas la "vraie" instance utilisateur : le
  // marqueur doit rester intact pour une instance qui demarrera reellement
  // ensuite — consommer ici, avant meme de savoir si .listen() va reussir,
  // privait a tort cette instance (vouee a l'echec) de l'avertissement
  // destine a la bonne. L'echec lui-meme reste journalise par le .catch()
  // deja pose sur serverReady plus haut dans ce fichier ; rien de plus a
  // faire ici dans ce cas.
  serverReady
    .then(() => {
      const pendingShutdownWarning = shutdownDiagnostics.consumePendingShutdownWarning({ logDebug });
      if (pendingShutdownWarning) {
        const providers = pendingShutdownWarning.unresolvedProviders.length
          ? pendingShutdownWarning.unresolvedProviders.join(", ")
          : null;
        console.warn(
          providers
            ? `Agent Dashboard : la derniere fermeture n'a pas pu confirmer l'arret de : ${providers}. Verifiez le Gestionnaire des taches si necessaire.`
            : `Agent Dashboard : la derniere fermeture n'a pas pu confirmer l'arret complet des agents (${pendingShutdownWarning.reasonCode}). Verifiez le Gestionnaire des taches si necessaire.`
        );
      }
    })
    .catch(() => {
      // Deja journalise par le .catch() existant sur serverReady — ne
      // JAMAIS consommer le marqueur ici.
    });
}

// BETA TRUST PASS D : `busy` exporte tel quel (meme reference d'objet, zero
// changement de site d'appel — server.js continue de lire `busy[agent]` par
// closure comme avant) uniquement pour permettre a un test (voir
// test/chatRoute.test.js) de positionner deterministiquement le verrou
// partage chat/orchestration avant une requete, sans jamais spawner de vrai
// CLI pour l'atteindre organiquement. `agentControl`/`chatHistory` n'ont pas
// besoin du meme traitement : leurs invariants restent atteignables via les
// vraies routes existantes (`POST /api/agent/pause`, `GET /api/chat/:agent`).
// BETA TRUST PASS D : runOnce/checkClaudeAuth/checkCodexAuth exportes et
// appeles en interne via module.exports.fn(...) (jamais l'identifiant local
// nu) — MEME indirection deja utilisee pour stopAllChildren ci-dessus,
// jamais une deuxieme architecture de test. Objectif unique : permettre a un
// test (voir test/chatRoute.test.js, test/classicOrchestration.test.js) de
// remplacer ces trois frontieres avant d'emettre une requete HTTP, sans
// jamais spawner un vrai CLI/processus ni toucher au reseau. En usage reel
// c'est TOUJOURS la meme fonction de production (module.exports.fn === fn
// par defaut) : comportement strictement inchange hors tests.
module.exports = { app, server, serverReady, createElectronSession, stopAllChildren, getProviderStatesSnapshot, wireWebShutdownSignals, localAuth, SESSION_COOKIE, logDebug, runOnce, checkClaudeAuth, checkCodexAuth, busy, teamService, detectSandboxNotWritable, auditCodexSandbox, chatSandboxReason };
