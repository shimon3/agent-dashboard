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

// --- Icones locales (public/icons.js, charge avant ce script) --------------
applyStaticIcons();

// --- Navigation sidebar (etape 3) -------------------------------------------
// N'ecrase pas l'ancien mecanisme ci-dessus (setMode/modeViews/modeTabs,
// toujours utilise pour Team/Runs(classique)/Chat) : setView() l'appelle
// directement pour ces trois-la, et gere en plus les pages qui n'avaient
// pas d'equivalent "mode" avant (Activity/History/Providers/Settings) en
// jouant sur hidden. Overview reste desactive (etape 6, pas encore migree).
// "tasks" n'est pas une vraie page : c'est un raccourci vers Team (meme
// setMode("team")), qui scroll ensuite jusqu'au vrai Task Board — voir le
// gestionnaire de clic plus bas. Aucune nouvelle route/vue.
const LEGACY_MODE_BY_VIEW = { team: "team", tasks: "team", runs: "orch", chat: "chat" };
const sidebarViewPages = {
  overview: document.getElementById("view-overview"),
  activity: document.getElementById("view-activity"),
  history: document.getElementById("view-history"),
  providers: document.getElementById("view-providers"),
  settings: document.getElementById("view-settings"),
};

const appShell = document.getElementById("appShell");
const runPanel = document.getElementById("runPanel");
let currentView = "team"; // doit matcher le nav-item "active" par defaut dans index.html

function setView(view) {
  currentView = view;
  document.querySelectorAll(".nav-item[data-view]").forEach((btn) => {
    btn.classList.toggle("active", btn.dataset.view === view);
  });

  const legacyKey = LEGACY_MODE_BY_VIEW[view];
  if (legacyKey) {
    setMode(legacyKey);
    Object.values(sidebarViewPages).forEach((el) => { if (el) el.hidden = true; });
  } else {
    modeViews.chat.hidden = true;
    modeViews.orch.hidden = true;
    modeViews.team.hidden = true;
    Object.entries(sidebarViewPages).forEach(([key, el]) => { if (el) el.hidden = key !== view; });
  }
  updateRunPanelVisibility();
  if (view === "overview") renderOverview();
}

document.querySelectorAll(".nav-item[data-view]").forEach((btn) => {
  btn.addEventListener("click", () => {
    if (btn.disabled) return;
    const view = btn.dataset.view;
    setView(view);
    if (view === "team" || view === "tasks") refreshTeamState();
    if (view === "history") refreshTeamHistory();
    if (view === "tasks") {
      // Laisse le temps a setMode("team") de demasquer la page avant de
      // scroller — sinon taskBoardSection.scrollIntoView() n'a aucun effet
      // sur un conteneur encore display:none.
      setTimeout(() => taskBoardSection.scrollIntoView({ behavior: "smooth", block: "start" }), 60);
    }
    closeSidebar();
  });
});

// --- Sidebar mobile en tiroir (etape 8) -------------------------------------
const appSidebar = document.getElementById("appSidebar");
const mobileMenuBtn = document.getElementById("mobileMenuBtn");
const sidebarCloseBtn = document.getElementById("sidebarCloseBtn");
const sidebarBackdrop = document.getElementById("sidebarBackdrop");

function openSidebar() {
  appSidebar.classList.add("is-open");
  sidebarBackdrop.hidden = false;
  mobileMenuBtn.setAttribute("aria-expanded", "true");
}
function closeSidebar() {
  appSidebar.classList.remove("is-open");
  sidebarBackdrop.hidden = true;
  mobileMenuBtn.setAttribute("aria-expanded", "false");
}
mobileMenuBtn.addEventListener("click", openSidebar);
sidebarCloseBtn.addEventListener("click", closeSidebar);
sidebarBackdrop.addEventListener("click", closeSidebar);

// --- Run Panel (etape 5) : visible uniquement sur la page Team ET quand un
// run existe reellement. latestTeamState est mis a jour par refreshTeamState
// ci-dessous (seule source : jamais de donnee reconstruite ici).
let latestTeamState = null;

function updateRunPanelVisibility() {
  const hasRun = !!(latestTeamState && latestTeamState.run);
  const show = (currentView === "team" || currentView === "tasks") && hasRun;
  runPanel.hidden = !show;
  appShell.classList.toggle("has-run-panel", show);
}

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
        currentProjectDir = msg.projectDir || "";
        updateTopbarProject();
        if (currentView === "overview") renderOverview();
        break;
      case "usage":
        renderUsage({ claude: msg.claude, codex: msg.codex });
        break;
      case "chat":
        addChatTurn(msg.agent, msg.turn);
        break;
      case "chat-status":
        chatThinking[msg.agent] = msg.status === "thinking";
        if (msg.agent === chatAgent) {
          chatStatus.textContent = chatThinking[msg.agent] ? "en train d'ecrire..." : "";
          chatStatus.classList.toggle("is-thinking", chatThinking[msg.agent]);
        }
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

// Libelle court reutilise partout ou le statut réel d'un provider doit
// s'afficher de facon compacte (pied de sidebar, top bar) — une seule
// formulation, jamais deux qui pourraient diverger.
function providerStatusLabel(status) {
  return status === "connected" ? "connecte"
    : status === "connecting" ? "connexion..."
    : status === "error" ? "erreur"
    : "non verifie";
}

// Dernier statut reel connu par provider (mis a jour uniquement par
// setAuthStatus ci-dessous) : sert a composer le badge top bar/sidebar sans
// dupliquer la logique de setAuthStatus ni inventer un etat.
const authState = { claude: "unverified", codex: "unverified" };

// Resume reel partage entre la top bar et le pied de sidebar (v2.2) : un
// seul calcul, jamais deux formulations qui pourraient diverger. "online"
// seulement si les DEUX providers sont reellement connected — sinon un
// compte honnete (1/2) ou un intitule neutre, jamais un mensonge.
function providerStatusSummary() {
  const connectedCount = ["claude", "codex"].filter((p) => authState[p] === "connected").length;
  if (connectedCount === 2) return { text: "All Providers Online", tone: "online" };
  if (connectedCount === 1) return { text: "1/2 Providers Online", tone: "partial" };
  return { text: "Providers Status", tone: "offline" };
}

function applyProviderSummaryTone(dotEl, tone) {
  if (!dotEl) return;
  dotEl.classList.toggle("is-online", tone === "online");
  dotEl.classList.toggle("is-partial", tone === "partial");
}

function updateTopbarProviderStatus() {
  const el = document.getElementById("topbarProviderStatus");
  if (!el) return;
  const summary = providerStatusSummary();
  el.textContent = summary.text;
  applyProviderSummaryTone(document.getElementById("topbarProviderDot"), summary.tone);
  const pill = el.closest(".app-topbar-status");
  if (pill) {
    pill.classList.toggle("is-online", summary.tone === "online");
    pill.classList.toggle("is-partial", summary.tone === "partial");
  }
}

function updateSidebarProviderSummary() {
  const el = document.getElementById("sidebarProvidersSummaryText");
  if (!el) return;
  const summary = providerStatusSummary();
  el.textContent = summary.text;
  applyProviderSummaryTone(document.getElementById("sidebarProvidersSummaryDot"), summary.tone);
}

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

  // Miroir dans le pied de sidebar (etape 3) : meme information, forme
  // courte. Purement additif — n'affecte pas la logique ci-dessus. Couleur
  // du point : vert = connected, orange/rouge = erreur, gris = le reste
  // (non verifie/connexion en cours) — jamais une 4e couleur inventee.
  const sidebarStatusEl = document.getElementById(`sidebarStatus-${agent}`);
  const sidebarDotEl = document.getElementById(`sidebarDot-${agent}`);
  if (sidebarStatusEl) sidebarStatusEl.textContent = providerStatusLabel(status);
  if (sidebarDotEl) {
    sidebarDotEl.classList.toggle("is-online", status === "connected");
    sidebarDotEl.classList.toggle("is-error", status === "error");
  }

  authState[agent] = status;
  updateTopbarProviderStatus();
  updateSidebarProviderSummary();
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
  chatStatus.classList.toggle("is-thinking", chatThinking[chatAgent]);
}

// Rendu des blocs de code (```...```) en <pre> monospace : le texte de
// chaque segment reste pose via textContent (jamais d'interpretation HTML
// du contenu de l'agent), seule la STRUCTURE (decoupage sur les fences) est
// ajoutee cote client pour l'affichage.
function buildBubble(turn) {
  const div = document.createElement("div");
  div.className = `msg ${turn.role === "user" ? "msg-user" : "msg-agent"}`;
  const parts = String(turn.text).split(/```/);
  parts.forEach((part, i) => {
    if (!part) return;
    if (i % 2 === 1) {
      const pre = document.createElement("pre");
      pre.className = "msg-code";
      pre.textContent = part.replace(/^[a-zA-Z0-9_-]*\n/, "");
      div.appendChild(pre);
    } else {
      div.appendChild(document.createTextNode(part));
    }
  });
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

// Format compact (1.15B / 128.5K...) pour le pied de sidebar (v2.2) — la
// valeur exacte reste toujours disponible via fmt() dans l'attribut title.
// Jamais de quota/pourcentage : uniquement une mise en forme du meme nombre
// reel.
// .toFixed() seul arrondit parfois mal une valeur ".5" (ex: 12.45.toFixed(1)
// === "12.4") a cause de l'imprecision binaire des flottants (12.45 est
// reellement stocke comme 12.44999999999999928...) : un epsilon minuscule
// avant Math.round() corrige ce cas sans affecter les valeurs normales.
function roundHalfUp(value, decimals) {
  const factor = Math.pow(10, decimals);
  const eps = value >= 0 ? 1e-9 : -1e-9;
  return Math.round(value * factor + eps) / factor;
}

function formatCompactNumber(n) {
  const value = n || 0;
  const abs = Math.abs(value);
  if (abs >= 1e9) return roundHalfUp(value / 1e9, 2).toFixed(2) + "B";
  if (abs >= 1e6) return roundHalfUp(value / 1e6, 2).toFixed(2) + "M";
  if (abs >= 1e3) return roundHalfUp(value / 1e3, 1).toFixed(1) + "K";
  return fmt(value);
}

function renderUsage(usage) {
  if (!usage) return;
  const c = usage.claude || {};
  const x = usage.codex || {};
  const claudeTotal = (c.input || 0) + (c.output || 0) + (c.cacheRead || 0) + (c.cacheWrite || 0);
  const codexTotal = (x.input || 0) + (x.output || 0) + (x.cached || 0) + (x.reasoning || 0);

  document.getElementById("usage-claude-input").textContent = fmt(c.input);
  document.getElementById("usage-claude-output").textContent = fmt(c.output);
  document.getElementById("usage-claude-cacheRead").textContent = fmt(c.cacheRead);
  document.getElementById("usage-claude-cacheWrite").textContent = fmt(c.cacheWrite);
  document.getElementById("usage-claude-total").textContent = fmt(claudeTotal);

  document.getElementById("usage-codex-input").textContent = fmt(x.input);
  document.getElementById("usage-codex-output").textContent = fmt(x.output);
  document.getElementById("usage-codex-cached").textContent = fmt(x.cached);
  document.getElementById("usage-codex-reasoning").textContent = fmt(x.reasoning);
  document.getElementById("usage-codex-total").textContent = fmt(codexTotal);

  // Bas de sidebar (v2.2) : meme total reel, formate en compact (1.15B...),
  // valeur exacte dans title — jamais de quota/pourcentage invente
  // (usage-tracker.js n'a aucune notion de plafond, voir diagnostic v2.1).
  const sidebarTokensValue = document.getElementById("sidebarTokensValue");
  if (sidebarTokensValue) {
    const total = claudeTotal + codexTotal;
    sidebarTokensValue.textContent = formatCompactNumber(total);
    sidebarTokensValue.title = `${fmt(total)} tokens`;
  }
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
let currentProjectDir = "";

// Top bar (v2.1) : nom + chemin du projet actif reel, derives de
// currentProjectDir — jamais de selecteur multi-projet invente (un seul
// dossier actif a la fois dans cette app, voir server.js).
function updateTopbarProject() {
  const nameEl = document.getElementById("topbarProjectName");
  const pathEl = document.getElementById("topbarProjectPath");
  if (!nameEl) return;
  const dir = currentProjectDir || "";
  const segments = dir.replace(/[\\/]+$/, "").split(/[\\/]/);
  nameEl.textContent = segments[segments.length - 1] || "Projet";
  if (pathEl) pathEl.textContent = dir;
}

async function loadConfig() {
  const res = await fetch("/api/config");
  const data = await res.json();
  document.getElementById("dirInput").value = data.projectDir;
  document.getElementById("dirStatus").textContent = `Dossier actif : ${data.projectDir}`;
  currentProjectDir = data.projectDir || "";
  updateTopbarProject();
  if (currentView === "overview") renderOverview();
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
  if (data.ok) {
    currentProjectDir = data.projectDir || "";
    updateTopbarProject();
    if (currentView === "overview") renderOverview();
  }
});

document.getElementById("topbarSettingsBtn").addEventListener("click", () => {
  document.querySelector('.nav-item[data-view="settings"]').click();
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
const taskBoardCount = document.getElementById("taskBoardCount");
const taskBoardList = document.getElementById("taskBoardList");
const taskBoardDeps = document.getElementById("taskBoardDeps");

// Vue active du Task Board (Board/List/Dependencies) : etat purement visuel,
// jamais persiste, ne touche a aucune donnee reelle — voir renderTaskBoard.
let taskBoardViewMode = "board";
let latestTaskBoardTasks = [];
let latestTaskBoardAgents = [];
document.querySelectorAll(".task-board-tab").forEach((btn) => {
  btn.addEventListener("click", () => {
    taskBoardViewMode = btn.dataset.boardView;
    document.querySelectorAll(".task-board-tab").forEach((b) => {
      b.classList.toggle("active", b === btn);
      b.setAttribute("aria-selected", String(b === btn));
    });
    renderTaskBoardView();
  });
});
const teamHistorySection = document.getElementById("teamHistorySection");
const teamHistoryList = document.getElementById("teamHistoryList");
const teamHistoryDetail = document.getElementById("teamHistoryDetail");
const teamStopBtn = document.getElementById("teamStopBtn");
const teamReviewBanner = document.getElementById("teamReviewBanner");
const teamReviewBannerReason = document.getElementById("teamReviewBannerReason");
const teamReviewBannerTasks = document.getElementById("teamReviewBannerTasks");
const teamResumeBtn = document.getElementById("teamResumeBtn");
const teamUsageSummary = document.getElementById("teamUsageSummary");
const teamStatGrid = document.getElementById("teamStatGrid");

// --- Densification Team v2 (composer unique deplace, etat EMPTY) -----------
const teamNewObjectiveBtn = document.getElementById("teamNewObjectiveBtn");
const teamEmptyHero = document.getElementById("teamEmptyHero");
const teamEmptyRecent = document.getElementById("teamEmptyRecent");
const teamEmptyRecentRuns = document.getElementById("teamEmptyRecentRuns");
const teamEmptyRecentActivity = document.getElementById("teamEmptyRecentActivity");
const teamComposerEl = document.getElementById("teamComposer");
const teamComposerHeroSlot = document.getElementById("teamComposerHeroSlot");
const teamComposerBarSlot = document.getElementById("teamComposerBarSlot");
const teamAnalyzeBtn = document.getElementById("teamAnalyzeBtn");
const teamGoalInputEl = document.getElementById("teamGoalInput");
const composerLockedHint = document.getElementById("composerLockedHint");
const runPanelActions = document.getElementById("runPanelActions");
const teamStatAgentsValue = document.getElementById("teamStatAgentsValue");
const teamStatAgentsSub = document.getElementById("teamStatAgentsSub");
const teamStatTasksValue = document.getElementById("teamStatTasksValue");
const teamStatTasksSub = document.getElementById("teamStatTasksSub");
const teamStatRunValue = document.getElementById("teamStatRunValue");
const teamStatRunSub = document.getElementById("teamStatRunSub");
const teamStatTokensValue = document.getElementById("teamStatTokensValue");

// --- Run Panel (etape 5) -----------------------------------------------------
const runPanelStatus = document.getElementById("runPanelStatus");
const runPanelGoal = document.getElementById("runPanelGoal");
const runPanelProgressFill = document.getElementById("runPanelProgressFill");
const runPanelProgressLabel = document.getElementById("runPanelProgressLabel");
const runPanelMeta = document.getElementById("runPanelMeta");
const runPanelAcceptance = document.getElementById("runPanelAcceptance");
const runPanelAcceptanceCount = document.getElementById("runPanelAcceptanceCount");
const runPanelAcceptanceList = document.getElementById("runPanelAcceptanceList");
const runPanelActivityList = document.getElementById("runPanelActivityList");
const activityTeamTimeline = document.getElementById("activityTeamTimeline");

// --- Overview (etape 6) -------------------------------------------------------
const overviewProjectDirEl = document.getElementById("overviewProjectDir");
const overviewStatAgents = document.getElementById("overviewStatAgents");
const overviewStatTasks = document.getElementById("overviewStatTasks");
const overviewStatRun = document.getElementById("overviewStatRun");
const overviewStatTokens = document.getElementById("overviewStatTokens");
const overviewCurrentRun = document.getElementById("overviewCurrentRun");
const overviewRunStatus = document.getElementById("overviewRunStatus");
const overviewRunGoal = document.getElementById("overviewRunGoal");
const overviewRunProgress = document.getElementById("overviewRunProgress");
const overviewTeamSection = document.getElementById("overviewTeamSection");
const overviewTeamList = document.getElementById("overviewTeamList");
const overviewAttentionSection = document.getElementById("overviewAttentionSection");
const overviewAttentionList = document.getElementById("overviewAttentionList");
const overviewHistorySection = document.getElementById("overviewHistorySection");
const overviewHistoryList = document.getElementById("overviewHistoryList");

// Consolidation PUREMENT presentationnelle (etape densification v2) : 7
// task.status reels regroupes en 5 colonnes visuelles, demandee explicitement
// pour se rapprocher de la maquette. task.status n'est JAMAIS reecrit — seule
// la colonne d'AFFICHAGE change. "pending"+"ready" fusionnent dans "Todo"
// (aucune des deux n'est encore commencee, distinction sans interet pour
// l'utilisateur) ; "review" (jamais emis par le code de production actuel,
// mais couvert par securite) s'affiche dans "Working" avec un badge "Review"
// sur la carte (voir renderTaskBoard) pour que le vrai statut reste visible.
// Chaque statut reel appartient a EXACTEMENT une colonne : aucune tache ne
// peut disparaitre du board.
const BOARD_COLUMNS = [
  { key: "todo", label: "A faire", icon: "clock", statuses: ["pending", "ready"] },
  { key: "working", label: "En cours", icon: "activity", statuses: ["working", "review"] },
  { key: "completed", label: "Termine", icon: "check-circle", statuses: ["completed"] },
  { key: "failed", label: "Echec", icon: "x-circle", statuses: ["failed"] },
  { key: "blocked", label: "Bloque", icon: "pause-circle", statuses: ["blocked"] },
];
// Libelle du badge affiche sur une carte dont le VRAI statut differe de
// l'intitule de la colonne qui l'accueille visuellement (aujourd'hui : le
// seul cas est "review" regroupe dans "Working").
const TASK_STATUS_BADGE_LABELS = { review: "Review" };
// task.taskType reel (voir taskManager.TASK_TYPES) : jamais de "priorite"
// ici, ce champ n'existe pas cote serveur (voir diagnostic Task Board).
const TASK_TYPE_LABELS = { create: "Creation", modify: "Modification", verify: "Verification", command: "Commande" };
// Etat vide REEL par colonne (0 tache reelle dans ce statut pour ce run) —
// pas une colonne fantome : juste un message honnete a la place d'un espace
// blanc, meme esprit que la maquette ("No failed tasks — All good so far!").
const TASK_COLUMN_EMPTY = {
  todo: { icon: "check-circle", title: "Rien en attente", sub: "Aucune tache a demarrer." },
  working: { icon: "pause-circle", title: "Aucune tache en cours", sub: "Personne ne travaille dessus pour l'instant." },
  completed: { icon: "clock", title: "Rien de termine pour l'instant", sub: "Les taches terminees apparaitront ici." },
  failed: { icon: "check-circle", title: "Aucun echec", sub: "Tout va bien." },
  blocked: { icon: "check-circle", title: "Aucune tache bloquee", sub: "Tout progresse normalement." },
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
// Icone par type d'evenement pour la timeline compacte du Run Panel (etape 5)
// et d'Overview (etape 6) — purement decoratif, ne change aucun libelle.
const ACTIVITY_ICONS = {
  agent_created: "users",
  agent_request_approved: "check-circle",
  agent_request_denied: "x-circle",
  task_queued: "clock",
  task_started: "activity",
  task_completed: "check-circle",
  task_failed: "x-circle",
  task_retry: "refresh-cw",
  run_interrupted: "pause-circle",
  run_needs_human_review: "alert-triangle",
  run_resumed: "play-circle",
  stop_requested: "stop-circle",
  plan_rejected: "x-circle",
  state_corrupted: "alert-triangle",
};

// Categorie visuelle (etape 7, timeline Activity) pour un evenement reel de
// `decisions` — construite a partir des VRAIES valeurs de type/category
// utilisees par le backend (voir TEAM_EVENT_LABELS ci-dessus et les appels
// decisions.logDecision(...) dans orchestrator/teamService.js) : jamais une
// categorie inventee. Neutre ("info") par defaut pour tout type/categorie
// non explicitement reconnu, plutot que de deviner.
// Libelle humain pour chaque categorie reelle de decision (voir les appels
// decisions.logDecision(..., "categorie") dans orchestrator/teamService.js —
// meme principe que TEAM_EVENT_LABELS, pour l'autre champ reel (category,
// pas type).
const DECISION_CATEGORY_LABELS = {
  team_analysis: "Analyse de l'objectif",
  team_proposal_edit: "Proposition modifiee",
  team_start: "Equipe lancee",
  provider_failover: "Bascule provider",
  run_failed: "Run en echec",
  run_done: "Run termine",
  run_needs_human_review: "Revue humaine requise",
  remediation_cycle_started: "Cycle de remediation",
  run_resumed: "Reprise manuelle",
  task_retry: "Tache reprise",
  agent_request_denied: "Sous-agent refuse",
  agent_request_approved: "Sous-agent approuve",
};
const DECISION_CATEGORY_SEVERITY = {
  team_analysis: "info",
  team_proposal_edit: "info",
  team_start: "info",
  provider_failover: "failover",
  run_failed: "failure",
  run_done: "success",
  run_needs_human_review: "human-review",
  remediation_cycle_started: "remediation",
  run_resumed: "success",
  task_retry: "warning",
  agent_request_denied: "warning",
  agent_request_approved: "success",
};
const EVENT_TYPE_SEVERITY = {
  agent_created: "info",
  agent_request_approved: "success",
  agent_request_denied: "warning",
  task_queued: "info",
  task_started: "info",
  task_completed: "success",
  task_failed: "failure",
  task_retry: "warning",
  run_interrupted: "warning",
  run_needs_human_review: "human-review",
  run_resumed: "success",
  stop_requested: "warning",
  plan_rejected: "failure",
  state_corrupted: "failure",
};
function severityForEntry(entry) {
  if (entry.type === "decision") return DECISION_CATEGORY_SEVERITY[entry.payload.category] || "info";
  return EVENT_TYPE_SEVERITY[entry.type] || "info";
}

// Ton visuel generique (badge) pour un statut reel connu — utilise par
// Overview (agents/runs). Neutre par defaut : jamais de couleur inventee
// pour un statut non reconnu.
function badgeToneForStatus(status) {
  if (["done", "completed", "passed"].includes(status)) return "is-success";
  if (["failed", "error"].includes(status)) return "is-danger";
  if (["needs_human_review", "blocked", "waiting", "paused", "review"].includes(status)) return "is-warning";
  if (["working", "executing", "planning", "ready"].includes(status)) return "is-accent";
  return "";
}

// Vrai garde-fou (voir renderTeamState) : une equipe deja "planning"/
// "executing" bloque reellement /api/team/start cote serveur (memes deux
// statuts, ACTIVE_RUN_STATUSES) — le bouton est desactive tant que c'est le
// cas, jamais juste pendant l'appel reseau ci-dessous.
function isComposerLocked() {
  const run = latestTeamState && latestTeamState.run;
  return !!run && ["planning", "executing"].includes(run.status);
}

teamAnalyzeBtn.addEventListener("click", async () => {
  if (teamAnalyzeBtn.disabled) return;
  const goal = teamGoalInputEl.value.trim();
  if (!goal) return;
  teamAnalyzeBtn.disabled = true;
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
    // Ne reactive jamais un envoi qui doit rester bloque (run devenu actif
    // entre-temps) — voir isComposerLocked().
    teamAnalyzeBtn.disabled = isComposerLocked();
  }
});

// Raccourcis "Ask the team" : preremplissent le VRAI champ #teamGoalInput
// avec une intention realiste, sans jamais envoyer a la place de
// l'utilisateur — le meme pipeline reel (/api/team/analyze -> proposition ->
// /api/team/start) reste declenche uniquement par "Envoyer", relu/editable
// avant depart.
const GOAL_PRESETS = {
  feature: "Planifie et implemente une nouvelle fonctionnalite pour ce projet.",
  fix: "Corrige le probleme ou le bug rencontre dans ce projet.",
  tests: "Lance la suite de tests du projet et corrige ce qui echoue.",
  improve: "Ameliore la qualite et la structure du code existant, sans changer son comportement.",
  security: "Revois la securite du code et corrige les failles trouvees.",
  docs: "Met a jour la documentation du projet pour refleter l'etat actuel du code.",
};
document.querySelectorAll(".quick-action-chip[data-goal-preset]").forEach((btn) => {
  btn.addEventListener("click", () => {
    const preset = GOAL_PRESETS[btn.dataset.goalPreset];
    if (!preset) return;
    teamGoalInputEl.value = preset;
    teamGoalInputEl.focus();
  });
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
    if (data.ok) {
      latestTeamState = data;
      renderTeamState(data);
    }
  } catch (err) {
    // Un rafraichissement manque une fois n'est pas grave : le prochain
    // evenement WS ou changement d'onglet en redeclenchera un.
  }
  refreshTeamHistory();
}

// --- P1.3 : historique read-only des runs termines/interrompus -------------
// Jamais de rerun/reprise/suppression ici : uniquement de l'affichage.

let latestHistory = [];

async function refreshTeamHistory() {
  try {
    const res = await fetch("/api/team/history");
    const data = await res.json();
    if (data.ok) {
      latestHistory = data.history;
      renderTeamHistory(data.history);
    }
  } catch (err) {
    // Comme refreshTeamState : pas grave, le prochain rafraichissement reessaiera.
  }
  if (currentView === "overview") renderOverview();
}

// Carte par run (etape 7) : status/objectif/date en tete, une ligne de
// meta (agents, providers, tokens, duree) en dessous — memes champs reels
// qu'avant, juste reorganises pour rester lisibles sur petit ecran (voir
// .team-history-row dans style.css, grid-template-areas).
function renderTeamHistory(history) {
  teamHistorySection.hidden = !history.length;
  teamHistoryList.innerHTML = "";
  for (const run of history) {
    const row = document.createElement("div");
    row.className = "team-history-row";

    const status = document.createElement("span");
    status.className = `team-history-cell team-history-status status-${run.status}`;
    status.textContent = run.status;

    const goal = document.createElement("span");
    goal.className = "team-history-cell team-history-goal";
    goal.textContent = run.goal || "(sans objectif)";
    goal.title = run.goal || "";

    const date = document.createElement("span");
    date.className = "team-history-cell team-history-date";
    date.textContent = run.completedAt ? new Date(run.completedAt).toLocaleString() : "—";

    const totalTokens =
      (run.usage.claude.input || 0) +
      (run.usage.claude.output || 0) +
      (run.usage.claude.cacheRead || 0) +
      (run.usage.claude.cacheWrite || 0) +
      (run.usage.codex.input || 0) +
      (run.usage.codex.output || 0) +
      (run.usage.codex.cached || 0) +
      (run.usage.codex.reasoning || 0);
    const metaParts = [
      `${run.agentCount} agent(s)`,
      run.providers.join(", ") || "—",
      totalTokens ? `${fmt(totalTokens)} tokens` : "0 tokens",
      run.duration !== null ? formatDuration(run.duration) : "—",
    ];
    const meta = document.createElement("span");
    meta.className = "team-history-meta";
    meta.textContent = metaParts.join(" · ");

    row.append(status, goal, date, meta);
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

  if (hasRun) {
    teamRunStatus.textContent = run.status;
    teamRunStatus.className = `team-run-status status-${run.status}`;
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

    // Tache(s) affectee(s), si identifiable : les taches "blocked" reelles de
    // ce run sont la cause la plus frequente d'une revue humaine (voir
    // taskManager.hasUnsatisfiableDependency/escalateToHumanReview cote
    // serveur) — jamais fabrique, masque si aucune.
    const affectedTasks = tasks.filter((t) => t.status === "blocked");
    teamReviewBannerTasks.innerHTML = "";
    teamReviewBannerTasks.hidden = !affectedTasks.length;
    affectedTasks.forEach((t) => {
      const li = document.createElement("li");
      li.textContent = t.title;
      teamReviewBannerTasks.appendChild(li);
    });
  }

  // --- Densification v2 : etat EMPTY (aucun agent/tache pour ce projet) ---
  // Composer unique deplace entre la carte hero (EMPTY) et la barre compacte
  // (equipe/taches existantes) — jamais duplique, memes champs reels.
  const isEmpty = agents.length === 0 && tasks.length === 0;
  teamEmptyHero.hidden = !isEmpty;
  teamEmptyRecent.hidden = !isEmpty;
  teamNewObjectiveBtn.hidden = isEmpty;
  placeComposer(isEmpty);
  if (isEmpty) renderTeamEmptyRecent(state);

  // "Ask the team" pendant un run deja actif : le VRAI garde-fou serveur
  // (teamService.start -> TEAM_ALREADY_RUNNING) ne bloque qu'au lancement de
  // la proposition, pas a l'analyse elle-meme — desactiver l'envoi ici evite
  // de faire croire que ca ajoute une tache au run en cours (aucune API ne
  // fait ca, voir diagnostic) ET evite un appel LLM reel pour un plan
  // qu'on ne pourrait de toute facon pas lancer. Memes statuts EXACTS que
  // ACTIVE_RUN_STATUSES cote serveur — jamais une regle inventee ici.
  const runLocksComposer = hasRun && ["planning", "executing"].includes(run.status);
  teamAnalyzeBtn.disabled = runLocksComposer;
  composerLockedHint.hidden = !runLocksComposer;

  renderTeamMetrics(state);
  renderTeamUsageSummary(state.usage);
  renderTeamAgents(agents, tasks);
  renderTaskBoard(tasks, agents);

  renderRunPanelCurrentRun(run, tasks);
  renderAcceptanceCriteria(tasks);
  renderRunPanelActivity(decisions);
  renderActivityTeamTimeline(decisions);
  updateRunPanelVisibility();
}

// Deplace le composer reel (#teamComposer, memes #teamGoalInput/
// #teamAnalyzeBtn partout) entre les deux emplacements possibles — jamais
// recree, jamais duplique : appendChild sur un noeud deja attache le
// DEPLACE simplement, ses ecouteurs restent intacts.
function placeComposer(isEmpty) {
  const target = isEmpty ? teamComposerHeroSlot : teamComposerBarSlot;
  if (teamComposerEl.parentElement !== target) target.appendChild(teamComposerEl);
  teamComposerEl.classList.toggle("is-bar", !isEmpty);
}

teamNewObjectiveBtn.addEventListener("click", () => {
  teamComposerBarSlot.scrollIntoView({ behavior: "smooth", block: "center" });
  document.getElementById("teamGoalInput").focus();
});

// --- Etat EMPTY : Recent Runs + Recent Activity (etape densification v2) ---
// Reutilise latestHistory (deja charge par refreshTeamHistory) et
// state.decisions — quand aucun run n'est actif, teamService.getState()
// renvoie decisions.getEvents(undefined) = TOUT le journal cross-run, donc
// deja la bonne donnee pour "Recent Activity" sans nouvelle route.
function renderTeamEmptyRecent(state) {
  teamEmptyRecentRuns.innerHTML = "";
  const recentRuns = latestHistory.slice(0, 5);
  if (!recentRuns.length) {
    const empty = document.createElement("p");
    empty.className = "run-panel-empty";
    empty.textContent = "Aucun run pour l'instant.";
    teamEmptyRecentRuns.appendChild(empty);
  } else {
    recentRuns.forEach((historyRun) => {
      const row = document.createElement("div");
      row.className = "overview-history-row";
      const goal = document.createElement("span");
      goal.className = "overview-history-goal";
      goal.textContent = historyRun.goal || "(sans objectif)";
      goal.title = historyRun.goal || "";
      const status = document.createElement("span");
      status.className = `badge ${badgeToneForStatus(historyRun.status)}`;
      status.textContent = historyRun.status;
      const date = document.createElement("span");
      date.className = "overview-history-date";
      date.textContent = historyRun.completedAt ? new Date(historyRun.completedAt).toLocaleDateString() : "—";
      row.append(goal, status, date);
      teamEmptyRecentRuns.appendChild(row);
    });
  }

  teamEmptyRecentActivity.innerHTML = "";
  const recentDecisions = (state.decisions || []).slice(-6).reverse();
  if (!recentDecisions.length) {
    const empty = document.createElement("p");
    empty.className = "run-panel-empty";
    empty.textContent = "Aucun evenement pour l'instant.";
    teamEmptyRecentActivity.appendChild(empty);
  } else {
    recentDecisions.forEach((entry) => {
      const row = document.createElement("div");
      row.className = "run-panel-activity-item";
      row.innerHTML = icon(ACTIVITY_ICONS[entry.type] || "activity", "icon-sm");
      const body = document.createElement("div");
      const text = document.createElement("div");
      text.className = "run-panel-activity-text";
      text.textContent = entry.type === "decision" ? entry.payload.message : (TEAM_EVENT_LABELS[entry.type] || entry.type);
      const time = document.createElement("div");
      time.className = "run-panel-activity-time";
      time.textContent = new Date(entry.time).toLocaleTimeString();
      body.append(text, time);
      row.appendChild(body);
      teamEmptyRecentActivity.appendChild(row);
    });
  }
}

// --- Activity : timeline complete des evenements d'equipe (etape 7) --------
// Meme source (`decisions`) que teamDecisionsFeed/runPanelActivityList, juste
// une presentation plus riche (icone + categorie + heure + detail) sur la
// page Activity dediee. Aucun evenement deduit/invente : severityForEntry
// classe uniquement des types/categories reels emis par le backend.
// Construit une timeline verticale (icone + titre + sous-titre + heure,
// reliee par un connecteur CSS entre les points — voir .timeline-item dans
// style.css) dans `container`, a partir des vraies `decisions` du run.
// Partagee par la page Activity (liste complete) et l'Activity Feed compact
// du run-panel (`limit` derniers evenements) : un seul endroit qui decide du
// libelle/de la severite d'un evenement, jamais deux implementations qui
// pourraient diverger. Aucun evenement synthetique : uniquement ce que
// `decisions` contient reellement.
function buildTimelineItems(container, decisions, { limit, emptyText, showTag } = {}) {
  container.innerHTML = "";
  const list = (limit ? decisions.slice(-limit) : decisions).slice().reverse();
  if (!list.length) {
    const empty = document.createElement("p");
    empty.className = "timeline-empty";
    empty.textContent = emptyText || "Aucun evenement pour l'instant.";
    container.appendChild(empty);
    return;
  }
  list.forEach((entry) => {
    const severity = severityForEntry(entry);
    const item = document.createElement("div");
    item.className = `timeline-item is-${severity}`;

    const iconWrap = document.createElement("span");
    iconWrap.className = "timeline-icon";
    iconWrap.innerHTML = icon(ACTIVITY_ICONS[entry.type] || "activity", "icon-sm");

    const body = document.createElement("div");
    body.className = "timeline-body";
    const top = document.createElement("div");
    top.className = "timeline-top";
    const label = document.createElement("span");
    label.className = "timeline-label";
    label.textContent = entry.type === "decision" ? (DECISION_CATEGORY_LABELS[entry.payload.category] || entry.payload.category || "Decision") : (TEAM_EVENT_LABELS[entry.type] || entry.type);
    const time = document.createElement("span");
    time.className = "timeline-time";
    time.textContent = new Date(entry.time).toLocaleString();
    top.append(label, time);
    body.appendChild(top);

    const detail = document.createElement("div");
    detail.className = "timeline-detail";
    detail.textContent = entry.type === "decision" ? entry.payload.message : "";
    if (detail.textContent) body.appendChild(detail);

    if (showTag) {
      const tag = document.createElement("span");
      tag.className = "timeline-tag";
      tag.textContent = severity.replace("-", " ");
      body.appendChild(tag);
    }

    item.append(iconWrap, body);
    container.appendChild(item);
  });
}

function renderActivityTeamTimeline(decisions) {
  buildTimelineItems(activityTeamTimeline, decisions, { emptyText: "Aucun run Team pour l'instant.", showTag: true });
}

// --- Run Panel : Current Run (etape 5) --------------------------------------
// Uniquement des champs reels de `run`/`tasks` — jamais de temps restant, ETA
// ou score invente. Le bouton Stop (#teamStopBtn) est le meme element que
// celui deja cable plus bas (juste relocalise dans le run-panel) : sa
// logique de disabled reste celle deja posee dans renderTeamState ci-dessus.
function renderRunPanelCurrentRun(run, tasks) {
  if (!run) return;
  runPanelGoal.textContent = run.goal || "(sans objectif)";
  runPanelStatus.textContent = run.status;
  runPanelStatus.className = `team-run-status status-${run.status}`;

  const { completed, total } = computeRunProgress(tasks);
  runPanelProgressFill.style.width = total ? `${Math.round((completed / total) * 100)}%` : "0%";
  runPanelProgressLabel.textContent = total ? `${completed} / ${total} taches terminees` : "Aucune tache";

  const metaParts = [];
  if (run.startedAt) metaParts.push(`Demarre : ${new Date(run.startedAt).toLocaleString()}`);
  if (run.completedAt) metaParts.push(`Termine : ${new Date(run.completedAt).toLocaleString()}`);
  runPanelMeta.textContent = metaParts.join(" · ");

  // Le bouton Stop ne s'affiche que pour un run reellement arretable — pas
  // seulement disabled (evite un bouton mort visible sur un run termine/en
  // revue, voir diagnostic layout §9 "pas de boutons Stop/Pause inutiles").
  runPanelActions.hidden = !["planning", "executing"].includes(run.status);
}

// --- Run Panel : Acceptance Criteria (etape 5) ------------------------------
// Regle deterministe quand plusieurs taches verify/QA existent dans le run :
// on prend la tache de type "verify" ayant reellement des acceptanceCriteria
// dont l'activite (completedAt, sinon startedAt, sinon createdAt) est la plus
// RECENTE — c'est la verification la plus a jour sur l'etat actuel du run.
// Les taches "create"/"modify"/"command" ne sont jamais candidates ici, meme
// si elles portent des acceptanceCriteria : ce panneau represente un verdict
// QA, pas la liste de toutes les exigences du run.
function pickAcceptanceTask(tasks) {
  const candidates = tasks.filter(
    (t) => t.taskType === "verify" && Array.isArray(t.acceptanceCriteria) && t.acceptanceCriteria.length
  );
  if (!candidates.length) return null;
  const activityTime = (t) => Date.parse(t.completedAt || t.startedAt || t.createdAt || 0) || 0;
  return candidates.slice().sort((a, b) => activityTime(b) - activityTime(a))[0];
}

// QA Guard 2 en lecture seule : un criterionId present dans
// task.result.criterionResults mais ABSENT de task.acceptanceCriteria n'est
// jamais affiche comme un critere valide (meme logique que
// teamService.evaluateCriterionCoverage, reimplementee ici cote lecture
// seule — le backend n'est pas modifie).
function renderAcceptanceCriteria(tasks) {
  const task = pickAcceptanceTask(tasks);
  if (!task) {
    runPanelAcceptance.hidden = true;
    runPanelAcceptanceList.innerHTML = "";
    return;
  }

  const rawResults = task.result && Array.isArray(task.result.criterionResults) ? task.result.criterionResults : [];
  const resultsById = new Map();
  rawResults.forEach((r) => {
    if (r && typeof r.criterionId === "string") resultsById.set(r.criterionId, r);
  });

  runPanelAcceptanceList.innerHTML = "";
  let passedCount = 0;
  task.acceptanceCriteria.forEach((criterion) => {
    const result = resultsById.get(criterion.id);
    let statusClass = "is-pending";
    let iconName = "clock";
    if (result && result.status === "passed") { statusClass = "is-passed"; iconName = "check-circle"; passedCount++; }
    else if (result && result.status === "failed") { statusClass = "is-failed"; iconName = "x-circle"; }
    else if (result && result.status === "blocked") { statusClass = "is-blocked"; iconName = "pause-circle"; }

    const li = document.createElement("li");
    li.className = `acceptance-item ${statusClass}`;
    li.innerHTML = icon(iconName, "icon-sm");
    const text = document.createElement("span");
    text.textContent = `${criterion.id} — ${criterion.description}`;
    li.appendChild(text);
    runPanelAcceptanceList.appendChild(li);
  });

  runPanelAcceptanceCount.textContent = `${passedCount} / ${task.acceptanceCriteria.length} passed`;
  runPanelAcceptance.hidden = false;
}

// --- Run Panel : Activity Feed (v2.1) ---------------------------------------
// Meme timeline que la page Activity (buildTimelineItems), limitee aux 6
// derniers evenements reels de `decisions` — icone/titre/sous-titre/heure +
// connecteur vertical CSS. Aucun evenement synthetique.
function renderRunPanelActivity(decisions) {
  buildTimelineItems(runPanelActivityList, decisions, { limit: 6 });
}

// Agrege {run, agents, tasks, usage} (forme exacte de /api/team/state) en
// quelques nombres reels. Partage entre le stat-grid Team (etape 4) et
// Overview (etape 6) : une seule formule de calcul, jamais deux qui
// pourraient diverger.
function computeTeamStats(state) {
  const { run, agents, tasks, usage } = state;
  const workingCount = agents.filter((a) => a.status === "working").length;
  const completedCount = tasks.filter((t) => t.status === "completed").length;
  const c = (usage && usage.claude) || {};
  const x = (usage && usage.codex) || {};
  const totalTokens =
    (c.input || 0) + (c.output || 0) + (c.cacheRead || 0) + (c.cacheWrite || 0) +
    (x.input || 0) + (x.output || 0) + (x.cached || 0) + (x.reasoning || 0);
  return {
    agentsCount: agents.length,
    workingCount,
    tasksCount: tasks.length,
    completedCount,
    runStatus: run ? run.status : null,
    totalTokens,
  };
}

function computeRunProgress(tasks) {
  const total = tasks.length;
  const completed = tasks.filter((t) => t.status === "completed").length;
  return { completed, total };
}

// --- Metriques du run (etape 4) : uniquement des agregats des donnees deja
// chargees par /api/team/state (agents/tasks/run/usage), jamais de nouvelle
// route ni de valeur fabriquee.
function renderTeamMetrics(state) {
  const { run } = state;
  const stats = computeTeamStats(state);
  teamStatGrid.hidden = false;

  teamStatAgentsValue.textContent = String(stats.agentsCount);
  teamStatAgentsSub.textContent = stats.agentsCount ? `${stats.workingCount} en cours` : "";

  teamStatTasksValue.textContent = String(stats.tasksCount);
  teamStatTasksSub.textContent = stats.tasksCount ? `${stats.completedCount} termine(s)` : "";

  teamStatRunValue.textContent = stats.runStatus || "—";
  teamStatRunSub.textContent = run && run.startedAt ? `depuis ${new Date(run.startedAt).toLocaleTimeString()}` : "";

  teamStatTokensValue.textContent = fmt(stats.totalTokens);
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

// Agent != provider : le role logique (Backend Developer, QA...) est ce qui
// identifie l'agent, Claude/Codex n'est que le moteur CLI sous-jacent — le
// role est donc mis visuellement en avant, le provider en secondaire (voir
// agentModel.js). agent.name vaut agent.role tant qu'aucun nom distinct
// n'est fourni par le planificateur (voir createAgent) : on n'affiche donc
// la ligne "name" que si elle differe reellement du role, jamais une
// duplication fabriquee.
function renderTeamAgents(agents, tasks) {
  teamAgentsGrid.innerHTML = "";
  agents.forEach((agent) => {
    const card = document.createElement("div");
    card.className = `team-agent-card team-agent-${agent.provider}`;

    const head = document.createElement("div");
    head.className = "team-agent-head";

    const avatar = document.createElement("span");
    avatar.className = "team-agent-avatar";
    avatar.setAttribute("aria-hidden", "true");
    avatar.textContent = agent.provider === "codex" ? "CX" : "CL";

    const heading = document.createElement("div");
    heading.className = "team-agent-heading";
    const roleTitle = document.createElement("div");
    roleTitle.className = "team-agent-role-title";
    roleTitle.textContent = agent.role;
    const providerTag = document.createElement("div");
    providerTag.className = "team-agent-provider";
    providerTag.textContent = agent.provider;
    heading.append(roleTitle, providerTag);
    if (agent.name && agent.name !== agent.role) {
      const nameNote = document.createElement("div");
      nameNote.className = "team-agent-name-note";
      nameNote.textContent = agent.name;
      heading.appendChild(nameNote);
    }

    const status = document.createElement("span");
    status.className = `team-agent-status badge status-${agent.status}`;
    status.textContent = agent.status;

    head.append(avatar, heading, status);

    const taskLine = document.createElement("div");
    taskLine.className = "team-agent-task";
    const taskLabel = document.createElement("span");
    taskLabel.className = "team-agent-task-label";
    taskLabel.textContent = "Tache en cours";
    const currentTask = tasks.find((t) => t.id === agent.currentTaskId);
    taskLine.append(taskLabel, document.createTextNode(currentTask ? currentTask.title : "—"));

    card.append(head, taskLine);

    // Footer "stat" (etape maquette) : une seule colonne reelle (Tokens) —
    // jamais de "Files modified" fabrique, aucune donnee de ce type n'existe
    // par agent cote serveur.
    const agentTokens = tasks
      .filter((t) => t.assignedAgentId === agent.id && t.usage)
      .reduce((sum, t) => sum + Object.values(t.usage).reduce((a, b) => a + b, 0), 0);
    if (agentTokens) {
      const footer = document.createElement("div");
      footer.className = "team-agent-footer";
      footer.title = TEAM_USAGE_CAVEAT;
      const stat = document.createElement("div");
      stat.className = "team-agent-stat";
      const statLabel = document.createElement("span");
      statLabel.className = "team-agent-stat-label";
      statLabel.textContent = "Tokens utilises";
      const statValue = document.createElement("span");
      statValue.className = "team-agent-stat-value";
      statValue.textContent = fmt(agentTokens);
      stat.append(statLabel, statValue);
      footer.appendChild(stat);
      card.appendChild(footer);
    }

    teamAgentsGrid.appendChild(card);
  });
}

// Duree reelle uniquement si startedAt existe (jamais une estimation) : une
// tache en cours affiche son temps ecoule jusqu'a MAINTENANT (pas une ETA),
// une tache terminee/en echec affiche son temps ecoule jusqu'a completedAt.
function taskRealDuration(task) {
  if (!task.startedAt) return null;
  const end = task.completedAt ? new Date(task.completedAt) : new Date();
  const ms = end - new Date(task.startedAt);
  if (!Number.isFinite(ms) || ms < 0) return null;
  return formatDuration(ms);
}

// Point d'entree appele par renderTeamState : met a jour le sous-titre reel
// (compteur de taches/dependances) et memorise les donnees pour permettre a
// renderTaskBoardView() de rebasculer entre Board/List/Dependencies SANS
// refaire d'appel reseau — memes donnees, juste une autre presentation.
function renderTaskBoard(tasks, agents) {
  latestTaskBoardTasks = tasks;
  latestTaskBoardAgents = agents;
  const totalDeps = tasks.reduce((sum, t) => sum + t.dependencies.length, 0);
  taskBoardCount.textContent = tasks.length
    ? `${tasks.length} tache${tasks.length > 1 ? "s" : ""} · ${totalDeps} dependance${totalDeps > 1 ? "s" : ""}`
    : "";
  renderTaskBoardView();
}

function renderTaskBoardView() {
  taskBoardColumns.hidden = taskBoardViewMode !== "board";
  taskBoardList.hidden = taskBoardViewMode !== "list";
  taskBoardDeps.hidden = taskBoardViewMode !== "deps";
  if (taskBoardViewMode === "list") renderTaskBoardList(latestTaskBoardTasks, latestTaskBoardAgents);
  else if (taskBoardViewMode === "deps") renderTaskBoardDependencies(latestTaskBoardTasks);
  else renderTaskBoardBoard(latestTaskBoardTasks, latestTaskBoardAgents);
}

function renderTaskBoardBoard(tasks, agents) {
  taskBoardColumns.innerHTML = "";
  BOARD_COLUMNS.forEach((col) => {
    const columnTasks = tasks.filter((t) => col.statuses.includes(t.status));
    const column = document.createElement("div");
    // Hook visuel uniquement (todo/working/completed/failed/blocked) : colore
    // l'entete de colonne comme la maquette, ne touche a aucun task.status reel.
    column.className = `task-column task-column-${col.key}`;

    const heading = document.createElement("h4");
    const label = document.createElement("span");
    label.className = "task-column-label";
    label.innerHTML = icon(col.icon, "icon-sm");
    label.appendChild(document.createTextNode(col.label));
    const count = document.createElement("span");
    count.className = "task-count";
    count.textContent = String(columnTasks.length);
    heading.append(label, count);
    column.appendChild(heading);

    if (!columnTasks.length) {
      // Etat vide REEL (voir TASK_COLUMN_EMPTY) : cette colonne n'a
      // effectivement aucune tache dans ce statut pour ce run, jamais une
      // carte fantome pour combler l'espace.
      const empty = TASK_COLUMN_EMPTY[col.key];
      const emptyBox = document.createElement("div");
      emptyBox.className = "task-column-empty";
      emptyBox.innerHTML = icon(empty.icon, "icon-lg");
      const emptyTitle = document.createElement("div");
      emptyTitle.className = "task-column-empty-title";
      emptyTitle.textContent = empty.title;
      const emptySub = document.createElement("div");
      emptySub.className = "task-column-empty-sub";
      emptySub.textContent = empty.sub;
      emptyBox.append(emptyTitle, emptySub);
      column.appendChild(emptyBox);
    }

    columnTasks.forEach((task) => {
      const agent = agents.find((a) => a.id === task.assignedAgentId);
      const card = document.createElement("div");
      card.className = "task-card";

      const title = document.createElement("div");
      title.className = "task-card-title";
      title.textContent = task.title;
      card.appendChild(title);

      const tags = document.createElement("div");
      tags.className = "task-card-tags";
      if (TASK_TYPE_LABELS[task.taskType]) {
        const typeTag = document.createElement("span");
        typeTag.className = "task-card-type-badge";
        typeTag.textContent = TASK_TYPE_LABELS[task.taskType];
        tags.appendChild(typeTag);
      }
      if (tags.childNodes.length) card.appendChild(tags);

      if (agent) {
        const meta = document.createElement("div");
        meta.className = "task-card-meta";
        const who = document.createElement("span");
        who.textContent = `${agent.provider} · ${agent.role}`;
        meta.appendChild(who);
        // Duree reelle uniquement si calculable (voir taskRealDuration) —
        // jamais une progression/ETA fabriquee pour une tache "working".
        const duration = taskRealDuration(task);
        if (duration) {
          const durationEl = document.createElement("span");
          durationEl.className = "task-card-duration";
          durationEl.innerHTML = icon("clock", "icon-sm");
          durationEl.appendChild(document.createTextNode(duration));
          meta.appendChild(durationEl);
        }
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
      // Le vrai task.status ("review") reste affiche via ce badge, meme
      // quand la colonne visuelle qui accueille la carte porte un autre nom
      // (voir BOARD_COLUMNS/TASK_STATUS_BADGE_LABELS) — jamais perdu.
      if (TASK_STATUS_BADGE_LABELS[task.status]) {
        const statusBadge = document.createElement("span");
        statusBadge.className = "task-card-status-badge";
        statusBadge.textContent = TASK_STATUS_BADGE_LABELS[task.status];
        card.appendChild(statusBadge);
      }
      // Le bouton Reprendre se base sur le VRAI statut (failed/blocked),
      // jamais sur la cle de colonne visuelle.
      if (task.status === "failed" || task.status === "blocked") {
        const retryBtn = document.createElement("button");
        retryBtn.type = "button";
        retryBtn.className = "btn-ghost btn-small task-card-retry";
        retryBtn.innerHTML = icon("refresh-cw", "icon-sm");
        retryBtn.appendChild(document.createTextNode("Reprendre"));
        retryBtn.addEventListener("click", () => retryTaskRequest(task.id, retryBtn));
        card.appendChild(retryBtn);
      }
      column.appendChild(card);
    });

    taskBoardColumns.appendChild(column);
  });
}

// --- Task Board : vue List --------------------------------------------------
// Memes vraies taches que Board, a plat, une ligne par tache — aucune donnee
// nouvelle, juste une autre presentation (voir renderTaskBoardView).
function renderTaskBoardList(tasks, agents) {
  taskBoardList.innerHTML = "";
  if (!tasks.length) {
    const empty = document.createElement("p");
    empty.className = "run-panel-empty";
    empty.textContent = "Aucune tache pour ce run.";
    taskBoardList.appendChild(empty);
    return;
  }
  tasks.forEach((task) => {
    const agent = agents.find((a) => a.id === task.assignedAgentId);
    const row = document.createElement("div");
    row.className = "task-list-row";

    const status = document.createElement("span");
    status.className = `task-list-status task-list-status-${task.status}`;
    status.textContent = task.status;
    row.appendChild(status);

    const main = document.createElement("div");
    main.className = "task-list-main";
    const title = document.createElement("div");
    title.className = "task-list-title";
    title.textContent = task.title;
    main.appendChild(title);

    const metaParts = [];
    if (TASK_TYPE_LABELS[task.taskType]) metaParts.push(TASK_TYPE_LABELS[task.taskType]);
    if (agent) metaParts.push(`${agent.provider} · ${agent.role}`);
    if (task.dependencies.length) metaParts.push(`${task.dependencies.length} dependance(s)`);
    if (metaParts.length) {
      const meta = document.createElement("div");
      meta.className = "task-list-meta";
      meta.textContent = metaParts.join(" · ");
      main.appendChild(meta);
    }
    row.appendChild(main);

    const right = document.createElement("div");
    right.className = "task-list-right";
    if (TASK_STATUS_BADGE_LABELS[task.status]) {
      const badge = document.createElement("span");
      badge.className = "task-card-status-badge";
      badge.textContent = TASK_STATUS_BADGE_LABELS[task.status];
      right.appendChild(badge);
    }
    const duration = taskRealDuration(task);
    if (duration) {
      const durationEl = document.createElement("span");
      durationEl.className = "task-card-duration";
      durationEl.innerHTML = icon("clock", "icon-sm");
      durationEl.appendChild(document.createTextNode(duration));
      right.appendChild(durationEl);
    }
    if (task.status === "failed" || task.status === "blocked") {
      const retryBtn = document.createElement("button");
      retryBtn.type = "button";
      retryBtn.className = "btn-ghost btn-small";
      retryBtn.innerHTML = icon("refresh-cw", "icon-sm");
      retryBtn.appendChild(document.createTextNode("Reprendre"));
      retryBtn.addEventListener("click", () => retryTaskRequest(task.id, retryBtn));
      right.appendChild(retryBtn);
    }
    row.appendChild(right);

    taskBoardList.appendChild(row);
  });
}

// --- Task Board : vue Dependencies ------------------------------------------
// Resolution ID -> titre a partir des VRAIES task.dependencies[] (voir
// taskManager.js) — aucun graphe fabrique, juste la liste reelle "cette
// tache attend telle(s) autre(s)". Les taches sans dependance n'apparaissent
// pas ici (rien a montrer pour elles).
function renderTaskBoardDependencies(tasks) {
  taskBoardDeps.innerHTML = "";
  const withDeps = tasks.filter((t) => t.dependencies.length);
  if (!withDeps.length) {
    const empty = document.createElement("p");
    empty.className = "run-panel-empty";
    empty.textContent = "Aucune dependance entre les taches de ce run.";
    taskBoardDeps.appendChild(empty);
    return;
  }
  const byId = new Map(tasks.map((t) => [t.id, t]));
  withDeps.forEach((task) => {
    const row = document.createElement("div");
    row.className = "task-deps-row";

    const title = document.createElement("div");
    title.className = "task-deps-title";
    title.textContent = task.title;
    row.appendChild(title);

    const list = document.createElement("ul");
    list.className = "task-deps-list";
    task.dependencies.forEach((depId) => {
      const dep = byId.get(depId);
      const li = document.createElement("li");
      li.innerHTML = icon("chevron-right", "icon-sm");
      const text = document.createElement("span");
      text.textContent = dep ? dep.title : "(tache inconnue)";
      li.appendChild(text);
      if (dep) {
        const depStatus = document.createElement("span");
        depStatus.className = `task-list-status task-list-status-${dep.status}`;
        depStatus.textContent = dep.status;
        li.appendChild(depStatus);
      }
      list.appendChild(li);
    });
    row.appendChild(list);
    taskBoardDeps.appendChild(row);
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

// renderTeamDecisions (bloc "Decisions" brut) a ete retire de Team (etape
// densification v2) : le journal complet, avec categorisation, vit desormais
// uniquement dans la vue Activity (renderActivityTeamTimeline, reutilise la
// meme donnee `decisions`).

// --- Overview (etape 6) ------------------------------------------------------
// Resume du projet/run courant a partir des donnees deja chargees
// (currentProjectDir, latestTeamState, latestHistory) : aucune nouvelle
// route API, aucune valeur fabriquee (pas de taux de reussite, cout,
// ETA ou compte utilisateur). Chaque bloc reste cache si sa donnee reelle
// est absente.
function renderOverview() {
  overviewProjectDirEl.textContent = currentProjectDir || "—";

  if (!latestTeamState) return; // pas encore charge : le prochain refresh reappellera renderOverview()

  const { run, agents, tasks, decisions } = latestTeamState;
  const stats = computeTeamStats(latestTeamState);

  overviewStatAgents.textContent = String(stats.agentsCount);
  overviewStatTasks.textContent = String(stats.tasksCount);
  overviewStatRun.textContent = stats.runStatus || "—";
  overviewStatTokens.textContent = fmt(stats.totalTokens);

  overviewCurrentRun.hidden = !run;
  if (run) {
    overviewRunStatus.textContent = run.status;
    overviewRunStatus.className = `team-run-status status-${run.status}`;
    overviewRunGoal.textContent = run.goal || "(sans objectif)";
    const { completed, total } = computeRunProgress(tasks);
    overviewRunProgress.textContent = total ? `${completed} / ${total} taches terminees` : "Aucune tache";
  }

  overviewTeamSection.hidden = !agents.length;
  overviewTeamList.innerHTML = "";
  agents.forEach((agent) => {
    const row = document.createElement("div");
    row.className = "overview-team-row";
    const role = document.createElement("span");
    role.className = "overview-team-role";
    role.textContent = agent.role;
    const provider = document.createElement("span");
    provider.className = "overview-team-provider";
    provider.textContent = agent.provider;
    const status = document.createElement("span");
    status.className = `badge ${badgeToneForStatus(agent.status)}`;
    status.textContent = agent.status;
    row.append(role, provider, status);
    overviewTeamList.appendChild(row);
  });

  const attentionItems = [];
  if (run && run.status === "needs_human_review") {
    const lastReviewDecision = [...decisions]
      .reverse()
      .find((entry) => entry.type === "decision" && entry.payload.category === "run_needs_human_review");
    attentionItems.push({
      kind: "review",
      icon: "alert-triangle",
      text: lastReviewDecision
        ? lastReviewDecision.payload.message.replace(/^Revue humaine requise\s*:\s*/, "")
        : "Revue humaine requise.",
    });
  }
  tasks.filter((t) => t.status === "failed").forEach((t) => {
    attentionItems.push({ kind: "failed", icon: "x-circle", text: `Echec : ${t.title}` });
  });
  tasks.filter((t) => t.status === "blocked").forEach((t) => {
    attentionItems.push({ kind: "blocked", icon: "pause-circle", text: `Bloque : ${t.title}` });
  });

  overviewAttentionSection.hidden = !attentionItems.length;
  overviewAttentionList.innerHTML = "";
  attentionItems.forEach((item) => {
    const row = document.createElement("div");
    row.className = `overview-attention-item is-${item.kind}`;
    row.innerHTML = icon(item.icon, "icon-sm");
    row.appendChild(document.createTextNode(item.text));
    overviewAttentionList.appendChild(row);
  });

  const recentRuns = latestHistory.slice(0, 5);
  overviewHistorySection.hidden = !recentRuns.length;
  overviewHistoryList.innerHTML = "";
  recentRuns.forEach((historyRun) => {
    const row = document.createElement("div");
    row.className = "overview-history-row";
    const goal = document.createElement("span");
    goal.className = "overview-history-goal";
    goal.textContent = historyRun.goal || "(sans objectif)";
    goal.title = historyRun.goal || "";
    const status = document.createElement("span");
    status.className = `badge ${badgeToneForStatus(historyRun.status)}`;
    status.textContent = historyRun.status;
    const date = document.createElement("span");
    date.className = "overview-history-date";
    date.textContent = historyRun.completedAt ? new Date(historyRun.completedAt).toLocaleDateString() : "—";
    row.append(goal, status, date);
    overviewHistoryList.appendChild(row);
  });
}

refreshTeamState();
