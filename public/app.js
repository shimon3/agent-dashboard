// --- Bandeau d'erreur non bloquant (remplace les popups alert()) -----------
const errorBanner = document.getElementById("errorBanner");
const errorBannerText = document.getElementById("errorBannerText");
document.getElementById("errorBannerClose").addEventListener("click", () => {
  errorBanner.hidden = true;
});

function showError(message) {
  errorBannerText.textContent = message;
  errorBanner.hidden = false;
}

// --- Bascule Chat / Orchestration -------------------------------------------
// "Fichiers touches" et "Debogage" restent en dehors des deux onglets (voir
// index.html) : ils sont utiles peu importe le mode actif, le chat pouvant
// lui aussi ecrire des fichiers.
const modeViews = {
  chat: document.getElementById("modeChat"),
  orch: document.getElementById("modeOrch"),
  team: document.getElementById("modeTeam"),
};
const modeTabs = {
  chat: document.getElementById("modeTabChat"),
  orch: document.getElementById("modeTabOrch"),
  team: document.getElementById("modeTabTeam"),
};

function setMode(mode) {
  for (const key of Object.keys(modeViews)) {
    modeViews[key].hidden = key !== mode;
    modeTabs[key].classList.toggle("active", key === mode);
    modeTabs[key].setAttribute("aria-selected", key === mode);
  }
}

modeTabs.chat.addEventListener("click", () => setMode("chat"));
modeTabs.orch.addEventListener("click", () => setMode("orch"));
modeTabs.team.addEventListener("click", () => {
  setMode("team");
  refreshTeamState();
});

const consoles = {
  claude: document.getElementById("console-claude"),
  codex: document.getElementById("console-codex"),
};
const states = {
  claude: document.getElementById("state-claude"),
  codex: document.getElementById("state-codex"),
};
const lanes = {
  claude: document.querySelector(".lane-claude"),
  codex: document.querySelector(".lane-codex"),
};
const roleLabels = {
  claude: document.getElementById("role-claude"),
  codex: document.getElementById("role-codex"),
};

let master = "claude";

function applyRoleLabels() {
  const slave = master === "claude" ? "codex" : "claude";
  roleLabels[master].textContent = "maitre";
  roleLabels[slave].textContent = "esclave";
  roleLabels[master].classList.add("is-master");
  roleLabels[slave].classList.remove("is-master");
}
applyRoleLabels();

document.querySelectorAll(".pill[data-master]").forEach((btn) => {
  btn.addEventListener("click", () => {
    document.querySelectorAll(".pill[data-master]").forEach((b) => b.classList.remove("active"));
    btn.classList.add("active");
    master = btn.dataset.master;
    applyRoleLabels();
  });
});

function looksLikeError(text) {
  return /(^|\s)(error|erreur|rejected|failed|fatal|401 unauthorized|exception)/i.test(text);
}

function appendLog(agent, chunk, isErr) {
  const el = consoles[agent];
  if (!el) return;
  const span = document.createElement("span");
  if (looksLikeError(chunk)) span.className = "err";
  span.textContent = chunk;
  el.appendChild(span);
  el.scrollTop = el.scrollHeight;
}

function setState(agent, status) {
  const el = states[agent];
  const lane = lanes[agent];
  if (!el || !lane) return;
  lane.classList.remove("busy", "error");
  if (status === "running") {
    el.textContent = "en cours...";
    lane.classList.add("busy");
  } else if (status === "done") {
    el.textContent = "termine";
  } else if (status === "error") {
    el.textContent = "erreur";
    lane.classList.add("error");
  } else if (status === "") {
    el.textContent = "en attente";
  } else {
    el.textContent = "au repos";
  }
}

const feed = document.getElementById("activityFeed");
function addActivity(event, file) {
  if (feed.querySelector(".activity-empty")) feed.innerHTML = "";
  const row = document.createElement("div");
  row.className = "activity-item";
  const time = new Date().toLocaleTimeString();
  row.innerHTML = `<span>${time}</span><span class="ev">${event}</span><span>${file}</span>`;
  feed.prepend(row);
  while (feed.children.length > 40) feed.removeChild(feed.lastChild);
}

// --- Plan (sous-taches du maitre) ------------------------------------------
const planSection = document.getElementById("planSection");
const planList = document.getElementById("planList");
const reviewSection = document.getElementById("reviewSection");
const reviewText = document.getElementById("reviewText");

function renderPlan(subtasks) {
  planList.innerHTML = "";
  subtasks.forEach((s) => {
    const li = document.createElement("li");
    li.dataset.assignee = s.assignee;
    const tag = document.createElement("span");
    tag.className = `subtask-tag subtask-tag-${s.assignee}`;
    tag.textContent = s.assignee === "master" ? "Maitre" : "Esclave";
    li.appendChild(tag);
    li.appendChild(document.createTextNode(s.task));
    planList.appendChild(li);
  });
  planSection.hidden = false;
  reviewSection.hidden = true;
  handoffFeed.innerHTML = "";
  handoffSection.hidden = true;
}

// --- Journal partage entre les deux agents ----------------------------------
// A chaque sous-tache terminee, le serveur transmet un resume de ce que
// l'agent vient de faire — c'est ce meme resume qui est aussi glisse dans le
// prochain prompt de l'AUTRE agent, pour qu'ils "se tiennent au courant"
// meme sans se parler directement pendant qu'ils travaillent en parallele.
const handoffSection = document.getElementById("handoffSection");
const handoffFeed = document.getElementById("handoffFeed");

function addHandoffEntry(entry) {
  handoffSection.hidden = false;
  const row = document.createElement("div");
  row.className = "handoff-item";
  const tag = document.createElement("span");
  tag.className = `subtask-tag subtask-tag-${entry.assignee}`;
  tag.textContent = entry.assignee === "master" ? "Maitre" : "Esclave";
  row.appendChild(tag);
  const body = document.createElement("div");
  body.className = "handoff-body";
  const taskLine = document.createElement("div");
  taskLine.className = "handoff-task";
  taskLine.textContent = entry.task;
  const summaryLine = document.createElement("div");
  summaryLine.className = "handoff-summary";
  summaryLine.textContent = entry.summary;
  body.appendChild(taskLine);
  body.appendChild(summaryLine);
  row.appendChild(body);
  handoffFeed.appendChild(row);
  handoffFeed.scrollTop = handoffFeed.scrollHeight;
}

// Les deux agents executent leurs sous-taches en parallele : on derive
// l'etat de chaque lane (au repos / en cours / termine / erreur) a partir
// des sous-taches qui lui sont assignees, plutot que d'un simple "c'est au
// tour de l'esclave" comme avant.
function setSubtaskStatus(index, status, assignee) {
  const li = planList.children[index];
  if (li) {
    li.classList.remove("running", "done", "error", "skipped");
    li.classList.add(status);
  }
  if (assignee) updateLaneFromSubtasks(assignee);
}

function updateLaneFromSubtasks(agent) {
  const items = Array.from(planList.children).filter((li) => li.dataset.assignee === agent);
  if (!items.length) return;
  if (items.some((li) => li.classList.contains("running"))) {
    setState(agent, "running");
  } else if (items.some((li) => li.classList.contains("error"))) {
    setState(agent, "error");
  } else if (items.every((li) => li.classList.contains("done"))) {
    setState(agent, "done");
  }
}

// --- Copier la sortie d'un agent --------------------------------------------
// navigator.clipboard.writeText peut echouer avec "Document is not focused"
// selon le focus exact de la fenetre au moment du clic : on retombe sur
// l'ancienne methode execCommand ("copy" via un textarea temporaire), plus
// tolerante, plutot que de laisser le bouton echouer silencieusement.
async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    try {
      const ta = document.createElement("textarea");
      ta.value = text;
      ta.style.position = "fixed";
      ta.style.opacity = "0";
      document.body.appendChild(ta);
      ta.focus();
      ta.select();
      const ok = document.execCommand("copy");
      document.body.removeChild(ta);
      return ok;
    } catch {
      return false;
    }
  }
}

document.querySelectorAll(".copy-console-btn").forEach((btn) => {
  btn.addEventListener("click", async () => {
    const agent = btn.dataset.agent;
    const el = consoles[agent];
    if (!el) return;
    const text = el.textContent || "";
    const original = btn.textContent;
    if (!text) {
      btn.textContent = "Rien a copier";
    } else {
      btn.textContent = (await copyText(text)) ? "Copie !" : "Echec de la copie";
    }
    setTimeout(() => { btn.textContent = original; }, 1500);
  });
});

// --- WebSocket -------------------------------------------------------------
function connect() {
  const ws = new WebSocket(`ws://${location.host}`);
  ws.onmessage = (evt) => {
    const msg = JSON.parse(evt.data);
    switch (msg.type) {
      case "log":
        appendLog(msg.cli, msg.chunk, msg.stderr);
        break;
      case "plan":
        renderPlan(msg.subtasks);
        break;
      case "subtask-status":
        setSubtaskStatus(msg.index, msg.status, msg.assignee);
        break;
      case "handoff":
        addHandoffEntry(msg.entry);
        break;
      case "orchestration-status":
        handleOrchestrationStatus(msg);
        break;
      case "review":
        reviewText.textContent = msg.text || "(pas de reponse du maitre)";
        reviewSection.hidden = false;
        break;
      case "file":
        addActivity(msg.event, msg.file);
        break;
      case "config":
        document.getElementById("dirStatus").textContent = `Dossier actif : ${msg.projectDir}`;
        break;
      case "usage":
        renderUsage({ claude: msg.claude, codex: msg.codex });
        break;
      case "chat":
        addChatTurn(msg.agent, msg.turn);
        break;
      case "chat-status":
        chatThinking[msg.agent] = msg.status === "thinking";
        if (msg.agent === chatAgent) chatStatus.textContent = chatThinking[msg.agent] ? "en train d'ecrire..." : "";
        break;
      case "auth-log":
        authLog.hidden = false;
        authLog.textContent += msg.chunk;
        authLog.scrollTop = authLog.scrollHeight;
        break;
      case "auth-status":
        setAuthStatus(msg.agent, msg.status, msg.error, msg.email);
        break;
      case "debug":
        addDebugEntry(msg.entry);
        break;
      case "agent-control":
        if (typeof msg.paused === "boolean") setPauseState(msg.agent, msg.paused);
        break;
      case "team-proposal":
        if (msg.proposal) renderTeamProposal(msg.proposalId, msg.proposal);
        break;
      case "team-status":
      case "task-update":
      case "agent-update":
      case "decision":
      case "stop-all":
        // Plutot que de patcher finement le DOM pour chaque type
        // d'evenement, on relit l'etat courant en une fois : plus simple,
        // pas de risque de desynchronisation, et le volume (quelques
        // agents/taches) rend ce cout negligeable.
        refreshTeamState();
        break;
    }
  };
  ws.onclose = () => setTimeout(connect, 1500);
}
connect();

// --- Connexion aux comptes ---------------------------------------------------
const authLog = document.getElementById("authLog");

function setAuthStatus(agent, status, error, email) {
  const el = document.getElementById(`authStatus-${agent}`);
  const btn = document.getElementById(`authBtn-${agent}`);
  if (!el) return;
  el.classList.remove("connecting", "connected", "error");
  if (status === "connecting") {
    el.textContent = "connexion en cours (regarde ton navigateur)...";
    el.classList.add("connecting");
  } else if (status === "connected") {
    el.textContent = email ? `connecte — ${email}` : "connecte";
    el.classList.add("connected");
    if (btn) btn.disabled = false;
    stopCredentialsPoll(agent);
  } else if (status === "error") {
    el.textContent = error || "echec de connexion";
    el.classList.add("error");
    if (btn) btn.disabled = false;
    stopCredentialsPoll(agent);
  } else {
    el.textContent = "non verifie";
  }
}

["claude", "codex"].forEach((agent) => {
  const btn = document.getElementById(`authBtn-${agent}`);
  btn.addEventListener("click", async () => {
    authLog.hidden = false;
    authLog.textContent = "";
    setAuthStatus(agent, "connecting");
    btn.disabled = true;
    startCredentialsPoll(agent);
    try {
      const res = await fetch("/api/auth/login", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ agent }),
      });
      const data = await res.json();
      if (!data.ok) {
        setAuthStatus(agent, "error", data.error);
        btn.disabled = false;
      }
    } catch {
      setAuthStatus(agent, "error", "Erreur de connexion au serveur.");
      btn.disabled = false;
    }
  });
});

// --- Verite terrain : le fichier d'identifiants, pas le texte affiche -------
// Ce que le processus de connexion affiche (ou pas) n'est pas toujours
// fiable selon la machine/le reseau. On verifie plutot directement si le
// fichier d'identifiants existe sur le disque — c'est ce que claude/codex
// utilisent reellement, donc c'est la seule source qui ne ment jamais.
const credentialsPollTimers = { claude: null, codex: null };

function startCredentialsPoll(agent) {
  stopCredentialsPoll(agent);
  credentialsPollTimers[agent] = setInterval(async () => {
    try {
      const res = await fetch("/api/auth/status");
      const data = await res.json();
      if (data[agent]) {
        stopCredentialsPoll(agent);
        setAuthStatus(agent, "connected");
      }
    } catch {}
  }, 2000);
}

function stopCredentialsPoll(agent) {
  if (credentialsPollTimers[agent]) {
    clearInterval(credentialsPollTimers[agent]);
    credentialsPollTimers[agent] = null;
  }
}

// Verification au chargement de la page : si tu t'es deja connecte
// autrement (ex: `claude` dans un terminal), le statut l'affiche tout de
// suite sans qu'il faille cliquer sur "Se connecter".
fetch("/api/auth/status")
  .then((r) => r.json())
  .then((data) => {
    if (data.claude) setAuthStatus("claude", "connected", null, data.claudeEmail);
    if (data.codex) setAuthStatus("codex", "connected", null, data.codexEmail);
  })
  .catch(() => {});

// --- Pause / arret manuel d'un agent -----------------------------------------
// La pause n'interrompt pas un appel deja en cours (impossible a suspendre
// proprement pour un CLI quelconque sur Windows) : elle empeche seulement le
// PROCHAIN appel de demarrer, jusqu'a ce qu'elle soit levee. L'arret, lui,
// tue reellement le processus en cours s'il y en a un.
function setPauseState(agent, paused) {
  const btn = document.getElementById(`pauseBtn-${agent}`);
  if (!btn) return;
  btn.dataset.paused = paused ? "true" : "false";
  btn.textContent = paused ? "Reprendre" : "Pause";
  btn.classList.toggle("is-paused", paused);
}

document.querySelectorAll(".pause-btn").forEach((btn) => {
  btn.addEventListener("click", async () => {
    const agent = btn.dataset.agent;
    const wantPause = btn.dataset.paused !== "true";
    try {
      const res = await fetch("/api/agent/pause", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ agent, paused: wantPause }),
      });
      const data = await res.json();
      if (data.ok) setPauseState(agent, data.paused);
      else showError(data.error || "Echec.");
    } catch {
      showError("Erreur de connexion au serveur.");
    }
  });
});

document.querySelectorAll(".stop-btn").forEach((btn) => {
  btn.addEventListener("click", async () => {
    const agent = btn.dataset.agent;
    try {
      const res = await fetch("/api/agent/stop", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ agent }),
      });
      const data = await res.json();
      if (!data.ok) showError(data.error || "Rien a arreter.");
    } catch {
      showError("Erreur de connexion au serveur.");
    }
  });
});

// --- Panneau de debogage -----------------------------------------------------
const debugFeed = document.getElementById("debugFeed");
const debugEmpty = document.getElementById("debugEmpty");

function addDebugEntry(entry) {
  if (debugEmpty) debugEmpty.remove();
  const row = document.createElement("div");
  row.className = `debug-item debug-${entry.level}`;
  const time = document.createElement("span");
  time.className = "debug-time";
  time.textContent = new Date(entry.time).toLocaleTimeString();
  const msg = document.createElement("span");
  msg.className = "debug-msg";
  msg.textContent = entry.message;
  row.appendChild(time);
  row.appendChild(msg);
  debugFeed.appendChild(row);
  while (debugFeed.children.length > 200) debugFeed.removeChild(debugFeed.firstChild);
}

// --- Discussion en direct avec Claude ou Codex -------------------------------
const chatMessagesEl = document.getElementById("chatMessages");
const chatEmpty = document.getElementById("chatEmpty");
const chatStatus = document.getElementById("chatStatus");
const chatInput = document.getElementById("chatInput");
const chatSend = document.getElementById("chatSend");
const chatPanel = document.querySelector(".chat-panel");

let chatAgent = "claude";
const chatThreads = { claude: [], codex: [] };
const chatThinking = { claude: false, codex: false };

document.querySelectorAll(".pill[data-chat-agent]").forEach((btn) => {
  btn.addEventListener("click", () => {
    document.querySelectorAll(".pill[data-chat-agent]").forEach((b) => b.classList.remove("active"));
    btn.classList.add("active");
    chatAgent = btn.dataset.chatAgent;
    renderChatThread();
  });
});

function renderChatThread() {
  chatPanel.classList.remove("chat-claude", "chat-codex");
  chatPanel.classList.add(`chat-${chatAgent}`);

  const turns = chatThreads[chatAgent];
  chatMessagesEl.innerHTML = "";
  if (!turns.length) {
    chatMessagesEl.appendChild(chatEmpty);
  } else {
    turns.forEach((t) => chatMessagesEl.appendChild(buildBubble(t)));
  }
  chatMessagesEl.scrollTop = chatMessagesEl.scrollHeight;
  chatStatus.textContent = chatThinking[chatAgent] ? "en train d'ecrire..." : "";
}

function buildBubble(turn) {
  const div = document.createElement("div");
  div.className = `msg ${turn.role === "user" ? "msg-user" : "msg-agent"}`;
  div.textContent = turn.text;
  return div;
}

function addChatTurn(agent, turn) {
  chatThreads[agent].push(turn);
  if (agent === chatAgent) renderChatThread();
}

function sendChatMessage() {
  const text = chatInput.value.trim();
  if (!text) return;
  chatInput.value = "";
  chatSend.disabled = true;

  fetch("/api/chat", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ agent: chatAgent, message: text }),
  })
    .then((r) => r.json())
    .then((data) => {
      if (!data.ok) showError(data.error || "Echec de l'envoi.");
    })
    .catch(() => showError("Erreur de connexion au serveur."))
    .finally(() => { chatSend.disabled = false; });
}

chatSend.addEventListener("click", sendChatMessage);
chatInput.addEventListener("keydown", (e) => {
  if (e.key === "Enter" && !e.shiftKey) {
    e.preventDefault();
    sendChatMessage();
  }
});

renderChatThread();

// Recharge l'historique existant (utile apres un rechargement de la page)
["claude", "codex"].forEach((agent) => {
  fetch(`/api/chat/${agent}`)
    .then((r) => r.json())
    .then((data) => {
      if (data.ok && data.history.length) {
        chatThreads[agent] = data.history;
        if (agent === chatAgent) renderChatThread();
      }
    })
    .catch(() => {});
});

// --- Consommation de tokens en direct ---------------------------------------
function fmt(n) {
  return (n || 0).toLocaleString("fr-FR");
}

function renderUsage(usage) {
  if (!usage) return;
  const c = usage.claude || {};
  const x = usage.codex || {};
  document.getElementById("usage-claude-input").textContent = fmt(c.input);
  document.getElementById("usage-claude-output").textContent = fmt(c.output);
  document.getElementById("usage-claude-cacheRead").textContent = fmt(c.cacheRead);
  document.getElementById("usage-claude-cacheWrite").textContent = fmt(c.cacheWrite);
  document.getElementById("usage-claude-total").textContent = fmt(
    (c.input || 0) + (c.output || 0) + (c.cacheRead || 0) + (c.cacheWrite || 0)
  );

  document.getElementById("usage-codex-input").textContent = fmt(x.input);
  document.getElementById("usage-codex-output").textContent = fmt(x.output);
  document.getElementById("usage-codex-cached").textContent = fmt(x.cached);
  document.getElementById("usage-codex-reasoning").textContent = fmt(x.reasoning);
  document.getElementById("usage-codex-total").textContent = fmt(
    (x.input || 0) + (x.output || 0) + (x.cached || 0) + (x.reasoning || 0)
  );
}

document.getElementById("usageReset").addEventListener("click", async () => {
  await fetch("/api/usage/reset", { method: "POST" });
});

fetch("/api/usage").then((r) => r.json()).then((data) => renderUsage({ claude: data.claude, codex: data.codex }));

function handleOrchestrationStatus(msg) {
  const btn = document.getElementById("sendTask");

  if (msg.status === "planning") {
    setState("claude", "");
    setState("codex", "");
    setState(msg.master, "running");
    btn.disabled = true;
  } else if (msg.status === "executing") {
    // Les etats des deux lanes sont ensuite pilotes en direct par les
    // evenements subtask-status au fur et a mesure que chaque agent avance
    // sur ses propres sous-taches (les deux peuvent tourner en meme temps).
  } else if (msg.status === "reviewing") {
    setState(msg.master, "running");
  } else if (msg.status === "done") {
    setState("claude", "done");
    setState("codex", "done");
    btn.disabled = false;
  } else if (msg.status === "error") {
    setState("claude", "error");
    setState("codex", "error");
    btn.disabled = false;
    showError(msg.error || "L'orchestration a echoue.");
  }
}

// --- Composer ----------------------------------------------------------------
document.getElementById("sendTask").addEventListener("click", async () => {
  const goal = document.getElementById("promptInput").value.trim();
  if (!goal) return;
  const btn = document.getElementById("sendTask");
  btn.disabled = true;
  planSection.hidden = true;
  reviewSection.hidden = true;
  consoles.claude.textContent = "";
  consoles.codex.textContent = "";

  try {
    const res = await fetch("/api/orchestrate", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ goal, master }),
    });
    const data = await res.json();
    if (!data.ok) {
      showError(data.error || "Echec du lancement.");
      btn.disabled = false;
    }
  } catch (err) {
    showError("Erreur de connexion au serveur.");
    btn.disabled = false;
  }
});

// --- Config du dossier -------------------------------------------------------
async function loadConfig() {
  const res = await fetch("/api/config");
  const data = await res.json();
  document.getElementById("dirInput").value = data.projectDir;
  document.getElementById("dirStatus").textContent = `Dossier actif : ${data.projectDir}`;
}
loadConfig();

document.getElementById("dirSave").addEventListener("click", async () => {
  const dir = document.getElementById("dirInput").value.trim();
  if (!dir) return;
  const res = await fetch("/api/config", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ dir }),
  });
  const data = await res.json();
  document.getElementById("dirStatus").textContent = data.ok
    ? `Dossier actif : ${data.projectDir}`
    : `Erreur : ${data.error}`;
});

// --- Onglet Equipe (mode multi-agents dynamique) ----------------------------
// Additif : ne modifie rien au chat ni a l'orchestration classique ci-dessus.
// Toute donnee affichee ici peut venir d'un LLM (role, titre de tache,
// message de decision) : on construit toujours le DOM via textContent,
// jamais via innerHTML avec du contenu interpole (meme principe que
// buildBubble/addHandoffEntry plus haut).

let plannerProvider = "claude";
let currentProposal = null; // { proposalId, proposal }
let teamConfig = { roles: [], providers: ["claude", "codex"] };

async function loadTeamConfig() {
  try {
    const res = await fetch("/api/team/config");
    const data = await res.json();
    if (data.ok) teamConfig = { roles: data.roles, providers: data.providers };
  } catch (err) {
    // Sans config chargee, l'edition de proposition retombe sur une liste de
    // roles vide (select limite au role courant de chaque agent) : degrade
    // proprement plutot que de planter l'affichage de la proposition.
  }
}
loadTeamConfig();

document.querySelectorAll(".pill[data-planner]").forEach((btn) => {
  btn.addEventListener("click", () => {
    document.querySelectorAll(".pill[data-planner]").forEach((b) => b.classList.remove("active"));
    btn.classList.add("active");
    plannerProvider = btn.dataset.planner;
  });
});

const teamProposalSection = document.getElementById("teamProposalSection");
const teamProposalSummary = document.getElementById("teamProposalSummary");
const teamProposalAgents = document.getElementById("teamProposalAgents");
const teamViewSection = document.getElementById("teamViewSection");
const teamRunStatus = document.getElementById("teamRunStatus");
const teamAgentsGrid = document.getElementById("teamAgentsGrid");
const taskBoardSection = document.getElementById("taskBoardSection");
const taskBoardColumns = document.getElementById("taskBoardColumns");
const teamDecisionsSection = document.getElementById("teamDecisionsSection");
const teamDecisionsFeed = document.getElementById("teamDecisionsFeed");
const teamHistorySection = document.getElementById("teamHistorySection");
const teamHistoryList = document.getElementById("teamHistoryList");
const teamHistoryDetail = document.getElementById("teamHistoryDetail");
const teamStopBtn = document.getElementById("teamStopBtn");
const teamReviewBanner = document.getElementById("teamReviewBanner");
const teamReviewBannerReason = document.getElementById("teamReviewBannerReason");
const teamResumeBtn = document.getElementById("teamResumeBtn");
const teamUsageSummary = document.getElementById("teamUsageSummary");

const TASK_BOARD_COLUMNS = ["pending", "ready", "working", "review", "blocked", "completed", "failed"];
const TASK_STATUS_LABELS = {
  pending: "A faire",
  ready: "Pret",
  working: "En cours",
  review: "Revue",
  blocked: "Bloque",
  completed: "Termine",
  failed: "Echec",
};
const TEAM_EVENT_LABELS = {
  agent_created: "Agent cree",
  agent_request_approved: "Sous-agent approuve",
  agent_request_denied: "Sous-agent refuse",
  task_queued: "Tache mise en file",
  task_started: "Tache demarree",
  task_completed: "Tache terminee",
  task_failed: "Tache en echec",
  task_retry: "Tache reprise manuellement",
  run_interrupted: "Run interrompu",
  run_needs_human_review: "Revue humaine requise",
  run_resumed: "Reprise manuelle",
  stop_requested: "Arret demande",
  plan_rejected: "Plan rejete",
  state_corrupted: "Etat corrompu recupere",
};

document.getElementById("teamAnalyzeBtn").addEventListener("click", async () => {
  const goal = document.getElementById("teamGoalInput").value.trim();
  if (!goal) return;
  const btn = document.getElementById("teamAnalyzeBtn");
  btn.disabled = true;
  teamProposalSection.hidden = true;
  try {
    const res = await fetch("/api/team/analyze", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ goal, plannerProvider }),
    });
    const data = await res.json();
    if (!data.ok) {
      showError(data.message || "Echec de l'analyse.");
    } else {
      renderTeamProposal(data.proposalId, data.proposal);
    }
  } catch (err) {
    showError("Erreur de connexion au serveur.");
  } finally {
    btn.disabled = false;
  }
});

function renderTeamProposal(proposalId, proposal) {
  currentProposal = { proposalId, proposal };
  const complexityLabel = proposal.complexity === "complex" ? "Complexe" : "Simple";
  teamProposalSummary.textContent =
    `${complexityLabel} — ${proposal.agents.length} agent(s), ${proposal.tasks.length} tache(s).` +
    (proposal.reason ? ` ${proposal.reason}` : "");
  teamProposalAgents.innerHTML = "";
  const canRemove = proposal.agents.length > 1;

  proposal.agents.forEach((agent) => {
    const row = document.createElement("div");
    row.className = "team-proposal-agent";

    const roleSelect = document.createElement("select");
    roleSelect.className = "team-proposal-agent-role";
    const roleOptions = teamConfig.roles.includes(agent.role) ? teamConfig.roles : [agent.role, ...teamConfig.roles];
    roleOptions.forEach((role) => {
      const opt = document.createElement("option");
      opt.value = role;
      opt.textContent = role;
      if (role === agent.role) opt.selected = true;
      roleSelect.appendChild(opt);
    });
    roleSelect.addEventListener("change", () => {
      editProposalRequest(agent.id, { role: roleSelect.value });
    });

    const providers = document.createElement("div");
    providers.className = "target-pills team-proposal-agent-providers";
    teamConfig.providers.forEach((provider) => {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = `pill pill-${provider}${agent.provider === provider ? " active" : ""}`;
      btn.textContent = provider === "claude" ? "Claude" : "Codex";
      btn.addEventListener("click", () => {
        if (agent.provider === provider) return;
        editProposalRequest(agent.id, { provider });
      });
      providers.appendChild(btn);
    });

    const taskCount = proposal.tasks.filter((t) => t.assignedAgentId === agent.id).length;
    const tasksLabel = document.createElement("span");
    tasksLabel.className = "team-proposal-agent-tasks";
    tasksLabel.textContent = `${taskCount} tache(s)`;

    const removeBtn = document.createElement("button");
    removeBtn.type = "button";
    removeBtn.className = "btn-ghost btn-small team-proposal-agent-remove";
    removeBtn.textContent = "Retirer";
    removeBtn.disabled = !canRemove;
    removeBtn.title = canRemove ? "" : "Impossible de retirer le dernier agent.";
    removeBtn.addEventListener("click", () => {
      editProposalRequest(agent.id, { remove: true });
    });

    row.append(roleSelect, providers, tasksLabel, removeBtn);
    teamProposalAgents.appendChild(row);
  });
  teamProposalSection.hidden = false;
}

async function editProposalRequest(agentId, patch) {
  if (!currentProposal) return;
  try {
    const res = await fetch("/api/team/proposal/edit", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ proposalId: currentProposal.proposalId, agentId, ...patch }),
    });
    const data = await res.json();
    if (!data.ok) {
      showError(data.message || "Echec de la modification de la proposition.");
      return;
    }
    renderTeamProposal(data.proposalId, data.proposal);
  } catch (err) {
    showError("Erreur de connexion au serveur.");
  }
}

document.getElementById("teamCancelBtn").addEventListener("click", () => {
  currentProposal = null;
  teamProposalSection.hidden = true;
});

document.getElementById("teamLaunchBtn").addEventListener("click", async () => {
  if (!currentProposal) return;
  const btn = document.getElementById("teamLaunchBtn");
  btn.disabled = true;
  try {
    const res = await fetch("/api/team/start", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ proposalId: currentProposal.proposalId }),
    });
    const data = await res.json();
    if (!data.ok) {
      showError(data.message || "Echec du lancement.");
    } else {
      teamProposalSection.hidden = true;
      currentProposal = null;
      refreshTeamState();
    }
  } catch (err) {
    showError("Erreur de connexion au serveur.");
  } finally {
    btn.disabled = false;
  }
});

teamStopBtn.addEventListener("click", async () => {
  try {
    await fetch("/api/team/stop", { method: "POST" });
  } catch (err) {
    showError("Erreur de connexion au serveur.");
  }
  refreshTeamState();
});

teamResumeBtn.addEventListener("click", async () => {
  teamResumeBtn.disabled = true;
  try {
    const res = await fetch("/api/team/resume", { method: "POST" });
    const data = await res.json();
    if (!data.ok || data.resumed === false) showError(data.reason || "Rien a reprendre.");
  } catch (err) {
    showError("Erreur de connexion au serveur.");
  } finally {
    teamResumeBtn.disabled = false;
  }
  refreshTeamState();
});

document.getElementById("stopAllBtn").addEventListener("click", async () => {
  try {
    await fetch("/api/stop-all", { method: "POST" });
  } catch (err) {
    showError("Erreur de connexion au serveur.");
  }
  refreshTeamState();
});

async function refreshTeamState() {
  try {
    const res = await fetch("/api/team/state");
    const data = await res.json();
    if (data.ok) renderTeamState(data);
  } catch (err) {
    // Un rafraichissement manque une fois n'est pas grave : le prochain
    // evenement WS ou changement d'onglet en redeclenchera un.
  }
  refreshTeamHistory();
}

// --- P1.3 : historique read-only des runs termines/interrompus -------------
// Jamais de rerun/reprise/suppression ici : uniquement de l'affichage.

async function refreshTeamHistory() {
  try {
    const res = await fetch("/api/team/history");
    const data = await res.json();
    if (data.ok) renderTeamHistory(data.history);
  } catch (err) {
    // Comme refreshTeamState : pas grave, le prochain rafraichissement reessaiera.
  }
}

function renderTeamHistory(history) {
  teamHistorySection.hidden = !history.length;
  teamHistoryList.innerHTML = "";
  for (const run of history) {
    const row = document.createElement("div");
    row.className = "team-history-row";

    const date = document.createElement("span");
    date.className = "team-history-cell team-history-date";
    date.textContent = run.completedAt ? new Date(run.completedAt).toLocaleString() : "—";

    const goal = document.createElement("span");
    goal.className = "team-history-cell team-history-goal";
    goal.textContent = run.goal || "—";
    goal.title = run.goal || "";

    const status = document.createElement("span");
    status.className = `team-history-cell team-history-status status-${run.status}`;
    status.textContent = run.status;

    const agentsCell = document.createElement("span");
    agentsCell.className = "team-history-cell";
    agentsCell.textContent = `${run.agentCount} agent(s)`;

    const providersCell = document.createElement("span");
    providersCell.className = "team-history-cell";
    providersCell.textContent = run.providers.join(", ") || "—";

    const tokensCell = document.createElement("span");
    tokensCell.className = "team-history-cell";
    const totalTokens =
      (run.usage.claude.input || 0) +
      (run.usage.claude.output || 0) +
      (run.usage.claude.cacheRead || 0) +
      (run.usage.claude.cacheWrite || 0) +
      (run.usage.codex.input || 0) +
      (run.usage.codex.output || 0) +
      (run.usage.codex.cached || 0) +
      (run.usage.codex.reasoning || 0);
    tokensCell.textContent = totalTokens ? `${fmt(totalTokens)} tokens` : "—";

    const durationCell = document.createElement("span");
    durationCell.className = "team-history-cell";
    durationCell.textContent = run.duration !== null ? formatDuration(run.duration) : "—";

    row.append(date, goal, status, agentsCell, providersCell, tokensCell, durationCell);
    row.addEventListener("click", () => showTeamHistoryDetail(run.runId));
    teamHistoryList.appendChild(row);
  }
}

function formatDuration(ms) {
  const totalSeconds = Math.round(ms / 1000);
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return minutes ? `${minutes} min ${seconds}s` : `${seconds}s`;
}

async function showTeamHistoryDetail(runId) {
  try {
    const res = await fetch(`/api/team/history/${runId}`);
    const data = await res.json();
    if (!data.ok) {
      showError(data.message || "Impossible de charger le detail de ce run.");
      return;
    }
    renderTeamHistoryDetail(data);
  } catch (err) {
    showError("Erreur de connexion au serveur.");
  }
}

function renderTeamHistoryDetail({ run, agents, tasks, decisions, usage, remediationCycles }) {
  teamHistoryDetail.innerHTML = "";

  const header = document.createElement("h4");
  header.textContent = `${run.goal || "(sans objectif)"} — ${run.status}`;
  teamHistoryDetail.appendChild(header);

  const meta = document.createElement("p");
  meta.className = "team-history-detail-meta";
  meta.textContent = `remediationCycles : ${remediationCycles === null ? "—" : remediationCycles} · demarre : ${run.startedAt ? new Date(run.startedAt).toLocaleString() : "—"} · termine : ${run.completedAt ? new Date(run.completedAt).toLocaleString() : "—"}`;
  teamHistoryDetail.appendChild(meta);

  const agentsList = document.createElement("ul");
  agentsList.className = "team-history-detail-agents";
  for (const agent of agents) {
    const li = document.createElement("li");
    li.textContent = `${agent.name} — ${agent.role} (${agent.provider})`;
    agentsList.appendChild(li);
  }
  teamHistoryDetail.appendChild(agentsList);

  const tasksList = document.createElement("ul");
  tasksList.className = "team-history-detail-tasks";
  for (const task of tasks) {
    const li = document.createElement("li");
    const depsText = task.dependencies.length ? ` (depend de ${task.dependencies.length} tache(s))` : "";
    li.textContent = `${task.title} — ${task.status}${depsText}`;
    if (task.result) {
      const resultLine = document.createElement("div");
      resultLine.className = "team-history-detail-task-result";
      resultLine.textContent = task.result.agentNotes || "";
      li.appendChild(resultLine);
    }
    tasksList.appendChild(li);
  }
  teamHistoryDetail.appendChild(tasksList);

  const decisionsList = document.createElement("ul");
  decisionsList.className = "team-history-detail-decisions";
  for (const entry of decisions) {
    const li = document.createElement("li");
    const text = entry.type === "decision" ? entry.payload.message : TEAM_EVENT_LABELS[entry.type] || entry.type;
    li.textContent = `${new Date(entry.time).toLocaleTimeString()} — ${text}`;
    decisionsList.appendChild(li);
  }
  teamHistoryDetail.appendChild(decisionsList);

  teamHistoryDetail.hidden = false;
}

function renderTeamState(state) {
  const { run, agents, tasks, decisions } = state;
  const hasRun = !!run;
  teamViewSection.hidden = !hasRun;
  taskBoardSection.hidden = !hasRun;
  teamDecisionsSection.hidden = !decisions.length;

  if (hasRun) {
    teamRunStatus.textContent = run.status;
    teamRunStatus.className = `team-run-status status-${run.status}`;
    teamStopBtn.disabled = !["planning", "executing"].includes(run.status);
  }

  const needsReview = hasRun && run.status === "needs_human_review";
  teamReviewBanner.hidden = !needsReview;
  if (needsReview) {
    const lastReviewDecision = [...decisions]
      .reverse()
      .find((entry) => entry.type === "decision" && entry.payload.category === "run_needs_human_review");
    teamReviewBannerReason.textContent = lastReviewDecision
      ? lastReviewDecision.payload.message.replace(/^Revue humaine requise\s*:\s*/, "")
      : "Aucun agent ne peut plus faire progresser ce run automatiquement.";
  }

  renderTeamUsageSummary(state.usage);
  renderTeamAgents(agents, tasks);
  renderTaskBoard(tasks, agents);
  renderTeamDecisions(decisions);
}

// "Attribues", pas "exacts" : mesures entre le debut et la fin de chaque
// appel CLI de ce run (voir teamService.executeTask), mais si un Claude ou
// Codex lance EN DEHORS de cette app (autre terminal, autre instance...)
// ecrit dans ses journaux locaux pendant ce court intervalle, ces tokens-la
// sont comptes ici par erreur — busy.<provider> ne protege que cette app.
const TEAM_USAGE_CAVEAT =
  "Mesure entre le debut et la fin de chaque appel CLI de ce run. Peut inclure des tokens d'un Claude/Codex lance ailleurs sur la machine pendant cet intervalle : a lire comme une attribution, pas un total exact.";

function renderTeamUsageSummary(usage) {
  if (!usage) {
    teamUsageSummary.hidden = true;
    return;
  }
  const c = usage.claude || {};
  const x = usage.codex || {};
  const claudeTotal = (c.input || 0) + (c.output || 0) + (c.cacheRead || 0) + (c.cacheWrite || 0);
  const codexTotal = (x.input || 0) + (x.output || 0) + (x.cached || 0) + (x.reasoning || 0);
  if (!claudeTotal && !codexTotal) {
    teamUsageSummary.hidden = true;
    return;
  }
  teamUsageSummary.innerHTML = "";
  teamUsageSummary.title = TEAM_USAGE_CAVEAT;

  const label = document.createElement("span");
  label.className = "team-usage-label";
  label.textContent = "Tokens attribues au run :";
  teamUsageSummary.appendChild(label);

  if (claudeTotal) {
    const span = document.createElement("span");
    span.className = "team-usage-item team-usage-claude";
    span.textContent = `Claude : ${fmt(claudeTotal)} tokens (${fmt(c.input)} entree, ${fmt(c.output)} sortie, ${fmt((c.cacheRead || 0) + (c.cacheWrite || 0))} cache)`;
    teamUsageSummary.appendChild(span);
  }
  if (codexTotal) {
    const span = document.createElement("span");
    span.className = "team-usage-item team-usage-codex";
    span.textContent = `Codex : ${fmt(codexTotal)} tokens (${fmt(x.input)} entree, ${fmt(x.output)} sortie, ${fmt(x.cached)} cache)`;
    teamUsageSummary.appendChild(span);
  }
  teamUsageSummary.hidden = false;
}

function renderTeamAgents(agents, tasks) {
  teamAgentsGrid.innerHTML = "";
  agents.forEach((agent) => {
    const card = document.createElement("div");
    card.className = `team-agent-card team-agent-${agent.provider}`;

    const head = document.createElement("div");
    head.className = "team-agent-head";
    const dot = document.createElement("span");
    dot.className = "dot";
    const name = document.createElement("b");
    name.textContent = agent.name;
    const providerTag = document.createElement("span");
    providerTag.className = "team-agent-provider";
    providerTag.textContent = agent.provider;
    head.append(dot, name, providerTag);

    const role = document.createElement("div");
    role.className = "team-agent-role";
    role.textContent = agent.role;

    const taskLine = document.createElement("div");
    taskLine.className = "team-agent-task";
    const currentTask = tasks.find((t) => t.id === agent.currentTaskId);
    taskLine.textContent = currentTask ? currentTask.title : "—";

    const status = document.createElement("span");
    status.className = `team-agent-status status-${agent.status}`;
    status.textContent = agent.status;

    card.append(head, role, taskLine, status);

    const agentTokens = tasks
      .filter((t) => t.assignedAgentId === agent.id && t.usage)
      .reduce((sum, t) => sum + Object.values(t.usage).reduce((a, b) => a + b, 0), 0);
    if (agentTokens) {
      const tokens = document.createElement("div");
      tokens.className = "team-agent-tokens";
      tokens.textContent = `${fmt(agentTokens)} tokens attribues`;
      tokens.title = TEAM_USAGE_CAVEAT;
      card.appendChild(tokens);
    }

    teamAgentsGrid.appendChild(card);
  });
}

function renderTaskBoard(tasks, agents) {
  taskBoardColumns.innerHTML = "";
  TASK_BOARD_COLUMNS.forEach((status) => {
    const columnTasks = tasks.filter((t) => t.status === status);
    const column = document.createElement("div");
    column.className = "task-column";

    const heading = document.createElement("h4");
    const label = document.createElement("span");
    label.textContent = TASK_STATUS_LABELS[status] || status;
    const count = document.createElement("span");
    count.className = "task-count";
    count.textContent = String(columnTasks.length);
    heading.append(label, count);
    column.appendChild(heading);

    columnTasks.forEach((task) => {
      const agent = agents.find((a) => a.id === task.assignedAgentId);
      const card = document.createElement("div");
      card.className = "task-card";

      const title = document.createElement("div");
      title.className = "task-card-title";
      title.textContent = task.title;
      card.appendChild(title);

      if (agent) {
        const meta = document.createElement("div");
        meta.className = "task-card-meta";
        meta.textContent = `${agent.provider} · ${agent.role}`;
        card.appendChild(meta);
      }
      if (task.dependencies.length) {
        const deps = document.createElement("div");
        deps.className = "task-card-deps";
        deps.textContent = `${task.dependencies.length} dependance(s)`;
        card.appendChild(deps);
      }
      if (task.reviewCount) {
        const reviews = document.createElement("div");
        reviews.className = "task-card-reviews";
        reviews.textContent = `${task.reviewCount} revue(s)`;
        card.appendChild(reviews);
      }
      if (status === "failed" || status === "blocked") {
        const retryBtn = document.createElement("button");
        retryBtn.type = "button";
        retryBtn.className = "btn-ghost btn-small task-card-retry";
        retryBtn.textContent = "Reprendre";
        retryBtn.addEventListener("click", () => retryTaskRequest(task.id, retryBtn));
        card.appendChild(retryBtn);
      }
      column.appendChild(card);
    });

    taskBoardColumns.appendChild(column);
  });
}

async function retryTaskRequest(taskId, btn) {
  btn.disabled = true;
  try {
    const res = await fetch("/api/team/task/retry", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ taskId }),
    });
    const data = await res.json();
    if (!data.ok) {
      showError(data.message || "Impossible de reprendre cette tache.");
      btn.disabled = false;
      return;
    }
  } catch (err) {
    showError("Erreur de connexion au serveur.");
    btn.disabled = false;
    return;
  }
  refreshTeamState();
}

function renderTeamDecisions(decisions) {
  teamDecisionsFeed.innerHTML = "";
  if (!decisions.length) {
    const empty = document.createElement("p");
    empty.className = "team-decisions-empty";
    empty.textContent = "Rien a signaler pour l'instant.";
    teamDecisionsFeed.appendChild(empty);
    return;
  }
  decisions.forEach((entry) => {
    const row = document.createElement("div");
    row.className = "team-decision-item";
    const time = document.createElement("span");
    time.className = "team-decision-time";
    time.textContent = new Date(entry.time).toLocaleTimeString();
    const text = document.createElement("span");
    text.className = "team-decision-text";
    text.textContent = entry.type === "decision" ? entry.payload.message : TEAM_EVENT_LABELS[entry.type] || entry.type;
    row.append(time, text);
    teamDecisionsFeed.appendChild(row);
  });
}

refreshTeamState();
