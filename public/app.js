// Authentication gate: privileged API calls remain queued until the server
// session is established. The HttpOnly cookie is never read by this code.
const nativeFetch = window.fetch.bind(window);
let sessionAuthState = "checking";
let releaseAuth;
let authReady = new Promise((resolve) => { releaseAuth = resolve; });
const authGate = document.getElementById("authGate");
const pairingCode = document.getElementById("pairingCode");
const pairingConnect = document.getElementById("pairingConnect");
const pairingError = document.getElementById("pairingError");

function showPairingGate(message) {
  if (sessionAuthState === "authenticated") {
    authReady = new Promise((resolve) => { releaseAuth = resolve; });
  }
  sessionAuthState = "unauthenticated";
  if (window.__dashboardWsTimer) { clearTimeout(window.__dashboardWsTimer); window.__dashboardWsTimer = null; }
  if (window.__dashboardWs) { try { window.__dashboardWs.close(); } catch {} window.__dashboardWs = null; }
  window.__dashboardWsStarted = false;
  if (authGate) authGate.hidden = false;
  if (appShell) appShell.hidden = true;
  if (pairingError) { pairingError.textContent = message || ""; pairingError.hidden = !message; }
}

function allowAuthenticatedApp() {
  sessionAuthState = "authenticated";
  if (authGate) authGate.hidden = true;
  if (appShell) appShell.hidden = false;
  // Une session authentifiee efface toujours un message d'un essai de code
  // precedent (jamais laisse visible "pour plus tard" — voir showPairingGate,
  // qui est le seul autre endroit a ecrire ce champ) : ne depend pas
  // seulement du fait que authGate soit masque (defense en profondeur).
  if (pairingError) { pairingError.textContent = ""; pairingError.hidden = true; }
  releaseAuth();
  if (typeof connect === "function" && !window.__dashboardWsStarted) {
    window.__dashboardWsStarted = true;
    connect();
  }
}

window.fetch = (input, init) => {
  const url = typeof input === "string" ? input : input?.url || "";
  const publicAuthRoute = url === "/api/session/status" || url === "/api/bootstrap/exchange";
  if (!url.startsWith("/api/") || publicAuthRoute) return nativeFetch(input, init);
  if (sessionAuthState === "unauthenticated") return Promise.reject(new Error("AUTH_REQUIRED"));
  return authReady.then(() => nativeFetch(input, init).then((response) => {
    if (response.status === 401) showPairingGate();
    return response;
  }));
};

async function initializeAuthentication() {
  try {
    const response = await nativeFetch("/api/session/status");
    const data = await response.json();
    if (data.authenticated) allowAuthenticatedApp();
    else showPairingGate();
  } catch {
    showPairingGate();
  }
}

initializeAuthentication();

if (pairingConnect) pairingConnect.addEventListener("click", async () => {
  const code = pairingCode?.value.trim() || "";
  if (!code) { showPairingGate(t("auth.invalid")); return; }
  pairingConnect.disabled = true;
  try {
    const response = await nativeFetch("/api/bootstrap/exchange", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ code }),
    });
    if (!response.ok) { showPairingGate(t("auth.invalid")); return; }
    pairingCode.value = "";
    allowAuthenticatedApp();
  } catch { showPairingGate(t("auth.invalid")); }
  finally { pairingConnect.disabled = false; }
});

// --- Bandeau d'erreur non bloquant (remplace les popups alert()) -----------
const errorBanner = document.getElementById("errorBanner");
const errorBannerText = document.getElementById("errorBannerText");
document.getElementById("errorBannerClose").addEventListener("click", () => {
  errorBanner.hidden = true;
});

// `tone` optionnel ("error" par defaut, inchange pour tous les appels
// existants) : "neutral" pour un arret VOLONTAIRE (ex. analyse interrompue
// par Stop-All) qui ne doit jamais avoir l'air d'une vraie erreur technique
// (meme principe que le ton neutre du bouton TOUT ARRETER, voir
// public/stopAllOutcome.js).
function showError(message, tone = "error") {
  errorBannerText.textContent = message;
  errorBanner.classList.toggle("is-neutral", tone === "neutral");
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

// --- i18n (public/i18n.js, charge avant ce script) --------------------------
applyTranslations();
document.title = `Agent Dashboard — ${t("app.tagline")}`;

// Rejoue le rendu des vues dynamiques deja affichees a partir de l'etat deja
// en memoire (latestTeamState/latestHistory/currentProjectDir/lastUsage...) —
// jamais un nouvel appel reseau juste pour changer de langue.
function refreshDynamicTranslations() {
  document.title = `Agent Dashboard — ${t("app.tagline")}`;
  applyRoleLabels();
  updateTopbarProviderStatus();
  updateSidebarProviderSummary();
  updateTopbarProject();
  renderWorkspaceMenu();
  // applyTranslations() vient de reposer le libelle STATIQUE "Pause" via
  // data-i18n sur ces boutons — corrige immediatement les deux qui sont
  // reellement en pause (dataset.paused), sinon leur etat visuel mentirait.
  document.querySelectorAll(".pause-btn").forEach((btn) => {
    setPauseState(btn.dataset.agent, btn.dataset.paused === "true");
  });
  // dirStatus (voir loadConfig/dirSave) n'est pas re-rendu par un des appels
  // ci-dessous : le recalculer directement depuis currentProjectDir evite
  // qu'il reste fige dans l'ancienne langue apres un changement.
  if (currentProjectDir) {
    document.getElementById("dirStatus").textContent = t("settings.activeFolderPrefix", { dir: currentProjectDir });
  }
  if (lastUsagePayload) renderUsage(lastUsagePayload);
  if (latestTeamState) renderTeamState(latestTeamState);
  renderTeamHistory(latestHistory);
  if (teamHistoryDetail && !teamHistoryDetail.hidden && lastHistoryDetailData) {
    renderTeamHistoryDetail(lastHistoryDetailData);
  }
  if (currentView === "overview") renderOverview();
  if (currentView === "templates") renderTemplatesGrid();
  if (currentView === "reports") {
    if (currentReportDetail) renderReportDetail(currentReportDetail);
    else renderReportsList(latestReports);
  }
  renderChatThread();
}
onLanguageChange(refreshDynamicTranslations);

// --- Language Picker (Settings > Interface) ---------------------------------
// Combobox accessible (WAI-ARIA "collapsible listbox" pattern) qui remplace
// visuellement le <select> natif — mais appelle exactement le meme mecanisme
// canonique (setLang) que n'importe quel autre appelant : aucune seconde
// source de verite sur la langue active, juste une autre presentation.
// Badges code-langue (pas des emoji drapeau : sur ce Windows/Chromium, les
// sequences "regional indicator" retombent en repli texte brut "FR"/"EN"/"HE"
// en gras plutot qu'en drapeau colore — voir QA visuelle. Le badge stylise
// (voir .lang-picker-flag) assume ce texte au lieu de simuler un drapeau
// casse.
const LANG_FLAGS = { fr: "FR", en: "EN", he: "HE" };

function initLanguagePicker() {
  const trigger = document.getElementById("langPickerTrigger");
  const menu = document.getElementById("langPickerMenu");
  const flagEl = document.getElementById("langPickerFlag");
  const currentEl = document.getElementById("langPickerCurrent");
  if (!trigger || !menu) return;
  const options = Array.from(menu.querySelectorAll(".lang-picker-option"));

  // Reflete l'etat i18n reel (getLang()) sur le trigger + les options —
  // rejoue a chaque changement de langue (voir onLanguageChange plus bas),
  // apres que applyTranslations() ait deja repose les libelles traduits.
  function syncDisplay() {
    const lang = getLang();
    flagEl.textContent = LANG_FLAGS[lang] || "";
    options.forEach((opt) => {
      const isActive = opt.dataset.lang === lang;
      opt.setAttribute("aria-selected", String(isActive));
      opt.classList.toggle("is-active", isActive);
      if (isActive) {
        const label = opt.querySelector(".lang-picker-option-label");
        currentEl.textContent = label ? label.textContent : "";
      }
    });
  }

  function openMenu() {
    menu.hidden = false;
    trigger.setAttribute("aria-expanded", "true");
    trigger.classList.add("is-open");
    const active = options.find((o) => o.dataset.lang === getLang()) || options[0];
    active.focus();
    document.addEventListener("click", onOutsideClick, true);
  }
  function closeMenu(refocusTrigger) {
    if (menu.hidden) return;
    menu.hidden = true;
    trigger.setAttribute("aria-expanded", "false");
    trigger.classList.remove("is-open");
    document.removeEventListener("click", onOutsideClick, true);
    if (refocusTrigger) trigger.focus();
  }
  function onOutsideClick(evt) {
    if (!menu.contains(evt.target) && evt.target !== trigger) closeMenu(false);
  }

  trigger.addEventListener("click", () => {
    if (menu.hidden) openMenu();
    else closeMenu(false);
  });
  trigger.addEventListener("keydown", (evt) => {
    if (evt.key === "ArrowDown" || evt.key === "ArrowUp" || evt.key === "Enter" || evt.key === " ") {
      evt.preventDefault();
      openMenu();
    } else if (evt.key === "Escape") {
      closeMenu(false);
    }
  });

  options.forEach((opt, index) => {
    opt.addEventListener("click", () => {
      setLang(opt.dataset.lang);
      closeMenu(true);
    });
    opt.addEventListener("keydown", (evt) => {
      if (evt.key === "Enter" || evt.key === " ") {
        evt.preventDefault();
        setLang(opt.dataset.lang);
        closeMenu(true);
      } else if (evt.key === "Escape") {
        evt.preventDefault();
        closeMenu(true);
      } else if (evt.key === "ArrowDown") {
        evt.preventDefault();
        (options[index + 1] || options[0]).focus();
      } else if (evt.key === "ArrowUp") {
        evt.preventDefault();
        (options[index - 1] || options[options.length - 1]).focus();
      } else if (evt.key === "Home") {
        evt.preventDefault();
        options[0].focus();
      } else if (evt.key === "End") {
        evt.preventDefault();
        options[options.length - 1].focus();
      } else if (evt.key === "Tab") {
        closeMenu(false);
      }
    });
  });

  onLanguageChange(syncDisplay);
  syncDisplay();
}
initLanguagePicker();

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
  timeline: document.getElementById("view-timeline"),
  reports: document.getElementById("view-reports"),
  providers: document.getElementById("view-providers"),
  templates: document.getElementById("view-templates"),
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
    if (view === "overview") refreshGithubStatus();
    if (view === "history") {
      refreshTeamHistory();
      refreshClassicHistory();
    }
    if (view === "timeline") initTimelineView();
    if (view === "templates") renderTemplatesGrid();
    if (view === "reports") loadReports();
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
  roleLabels[master].textContent = t("runs.master");
  roleLabels[slave].textContent = t("runs.slave");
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
  lane.classList.remove("busy", "error", "stopped");
  if (status === "running") {
    el.textContent = t("status.running");
    lane.classList.add("busy");
  } else if (status === "done") {
    el.textContent = t("status.done");
  } else if (status === "error") {
    el.textContent = t("status.error");
    lane.classList.add("error");
  } else if (status === "stopped") {
    // Arret VOLONTAIRE (Stop-All / Stop manuel) : jamais la meme
    // presentation qu'une vraie erreur technique (voir handleOrchestrationStatus).
    el.textContent = t("status.stopped");
    lane.classList.add("stopped");
  } else if (status === "") {
    el.textContent = t("status.waiting");
  } else {
    el.textContent = t("status.idle");
  }
}

const feed = document.getElementById("activityFeed");
function addActivity(event, file) {
  if (feed.querySelector(".activity-empty")) feed.innerHTML = "";
  const row = document.createElement("div");
  row.className = "activity-item";
  const time = new Date().toLocaleTimeString(currentLocale());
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
    tag.textContent = s.assignee === "master" ? t("runs.master") : t("runs.slave");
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
  tag.textContent = entry.assignee === "master" ? t("runs.master") : t("runs.slave");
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
    li.classList.remove("running", "done", "error", "skipped", "stopped");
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
  } else if (items.some((li) => li.classList.contains("stopped"))) {
    // Arret volontaire : jamais confondu avec une erreur (voir setState).
    setState(agent, "stopped");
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
  const label = btn.querySelector(".copy-console-btn-label");
  btn.addEventListener("click", async () => {
    const agent = btn.dataset.agent;
    const el = consoles[agent];
    if (!el || !label) return;
    const text = el.textContent || "";
    if (!text) {
      label.textContent = t("runs.nothingToCopy");
    } else {
      label.textContent = (await copyText(text)) ? t("runs.copied") : t("runs.copyFailed");
    }
    setTimeout(() => { label.textContent = t("common.copy"); }, 1500);
  });
});

// --- WebSocket -------------------------------------------------------------
// Une fermeture/erreur WebSocket (reseau local instable, serveur qui redemarre,
// proxy qui coupe une connexion idle...) ne prouve JAMAIS a elle seule que la
// session HTTP est invalide : le cookie de session, lui, ne depend pas du
// WebSocket. Au-dela d'un nombre de tentatives consecutives, on verifie donc
// reellement via /api/session/status (voir checkHttpSessionStillValid)
// avant d'afficher l'ecran de jumelage — jamais sur la seule absence de WS.
// Le SEUL declencheur legitime de showPairingGate() pour une session qui etait
// authentifiee reste un vrai 401 (window.fetch override ci-dessus) ou un
// /api/session/status qui repond authenticated:false.
const WS_RECONNECT_BASE_DELAY_MS = 1500;
const WS_RECONNECT_MAX_DELAY_MS = 10000;
const WS_SESSION_CHECK_THRESHOLD = 5;
let wsReconnectAttempts = 0;

// nativeFetch (jamais le window.fetch patche) : cette verification doit
// pouvoir s'executer independamment de sessionAuthState, qu'elle est
// justement en train d'evaluer — pas de dependance circulaire.
async function checkHttpSessionStillValid() {
  try {
    const response = await nativeFetch("/api/session/status");
    if (response.status === 401) return false;
    const data = await response.json();
    return !!data.authenticated;
  } catch {
    // Panne reseau/serveur transitoire sur la verification elle-meme :
    // jamais conclure "session invalide" sur une simple erreur reseau
    // (regle : seul un 401/authenticated:false EXPLICITE declenche le
    // jumelage) — on continue simplement d'essayer de reconnecter le WS.
    return true;
  }
}

// Point d'entree UNIQUE de programmation d'une reconnexion : garantit qu'un
// seul timer peut etre en vol a la fois (clear defensif avant tout nouveau
// setTimeout), meme si onclose devait un jour se declencher plus d'une fois.
function scheduleWsReconnect() {
  if (window.__dashboardWsTimer) { clearTimeout(window.__dashboardWsTimer); window.__dashboardWsTimer = null; }
  const delay = Math.min(WS_RECONNECT_BASE_DELAY_MS * wsReconnectAttempts, WS_RECONNECT_MAX_DELAY_MS);
  window.__dashboardWsTimer = setTimeout(async () => {
    window.__dashboardWsTimer = null;
    if (sessionAuthState !== "authenticated") return;
    if (wsReconnectAttempts >= WS_SESSION_CHECK_THRESHOLD) {
      const stillAuthenticated = await checkHttpSessionStillValid();
      if (!stillAuthenticated) { showPairingGate(); return; }
    }
    if (sessionAuthState === "authenticated") connect();
  }, delay);
}

function connect() {
  const ws = new WebSocket(`ws://${location.host}`);
  window.__dashboardWs = ws;
  ws.onopen = () => { wsReconnectAttempts = 0; };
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
        if (["done", "failed", "stopped", "error"].includes(msg.status)) setTimeout(refreshClassicHistory, 300);
        break;
      case "review":
        reviewText.textContent = msg.text || t("runs.noMasterResponse");
        reviewSection.hidden = false;
        break;
      case "file":
        addActivity(msg.event, msg.file);
        break;
      case "config":
        document.getElementById("dirStatus").textContent = t("settings.activeFolderPrefix", { dir: msg.projectDir });
        applyConfigPayload(msg);
        // HIST-V1D POST-CLOSE FIX : fire-and-forget, ne bloque jamais le
        // traitement du message WS (voir refreshTimelineProjectsAfterWorkspaceSwitch).
        refreshTimelineProjectsAfterWorkspaceSwitch();
        if (currentView === "overview") refreshGithubStatus();
        break;
      case "usage":
        renderUsage({ claude: msg.claude, codex: msg.codex });
        break;
      case "chat":
        addChatTurn(msg.agent, msg.turn);
        break;
      case "chat-turn-save-failed":
        markChatTurnSaveFailed(msg.agent, msg.projectId, msg.conversationId, msg.turn);
        break;
      case "chat-status":
        chatThinking[msg.agent] = msg.status === "thinking";
        if (msg.agent === chatAgent) {
          chatStatus.textContent = chatThinking[msg.agent] ? t("chat.thinking") : "";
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
        // SEC-P0.7B-FIX1 : resultat EVENTUEL d'un arret differe (STOP_PENDING
        // pendant le demarrage, ou reconciliation post-sortie-naturelle de
        // la racine) — diffuse par orchestrator/executionOwnership.js des
        // que l'arbre possede est confirme arrete/perdu/non-confirme.
        // Jamais silencieux : "terminated" ne montre rien de plus (deja
        // reflete par le reste de l'UI), mais ownership_lost/stop_unconfirmed
        // doivent rester visibles pour l'utilisateur meme si personne ne
        // regardait l'ecran au moment du Stop initial.
        if (msg.outcome && msg.agent) {
          const label = msg.agent === "claude" ? "Claude" : "Codex";
          if (msg.outcome === "ownership_lost") showError(t("status.stopOwnershipLost", { agent: label }));
          else if (msg.outcome === "stop_unconfirmed") showError(t("status.stopUnconfirmed", { agent: label }));
          // SEC-P0.7C : ferme le trou de notification "STOP_PENDING puis
          // echec de spawn" (revue independante SEC-P0.7B-FIX1, section 4) —
          // jamais confondu avec "terminated" (rien n'a jamais tourne).
          else if (msg.outcome === "spawn_failed_after_stop_pending") showError(t("status.stopSpawnFailed", { agent: label }));
        }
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
  ws.onclose = () => {
    if (sessionAuthState !== "authenticated") return;
    wsReconnectAttempts += 1;
    scheduleWsReconnect();
  };
}
// Authentication initialization is started after the script has registered
// all normal application handlers; queued API calls are released on success.

// --- Connexion aux comptes ---------------------------------------------------
const authLog = document.getElementById("authLog");

// Libelle court reutilise partout ou le statut réel d'un provider doit
// s'afficher de facon compacte (pied de sidebar, top bar) — une seule
// formulation, jamais deux qui pourraient diverger.
function providerStatusLabel(status) {
  return status === "connected" ? t("providers.connected")
    : status === "connecting" ? t("providers.connecting")
    : status === "error" ? t("providers.error")
    : t("providers.unverified");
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
  if (connectedCount === 2) return { text: t("providers.allOnline"), tone: "online" };
  if (connectedCount === 1) return { text: t("providers.halfOnline"), tone: "partial" };
  return { text: t("providers.statusUnknown"), tone: "offline" };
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

  // Le serveur (evenements WebSocket "auth-status", voir
  // orchestrator/localAuth.js::safeAuthEvent) parle "authenticated"/
  // "failed"/"timeout"/"started"/"waiting-for-user" ; cette fonction ne
  // connaissait que "connecting"/"connected"/"error" (vocabulaire du
  // polling HTTP demarre au clic). Sans cette normalisation,
  // "authenticated" ET "failed" tombaient dans le "else" generique
  // ci-dessous : le bouton restait desactive indefiniment, succes comme
  // echec.
  if (status === "authenticated") status = "connected";
  else if (status === "failed" || status === "timeout") status = "error";

  // Garde anti-regression : un evenement non terminal en retard (ex:
  // "waiting-for-user" d'une tentative deja close) ne doit jamais effacer
  // un resultat terminal deja affiche. Seul un nouveau clic ("connecting",
  // voir plus bas) peut faire quitter un etat terminal.
  if (
    (status === "started" || status === "waiting-for-user") &&
    (authState[agent] === "connected" || authState[agent] === "error")
  ) {
    return;
  }

  el.classList.remove("connecting", "connected", "error");
  if (status === "connecting") {
    el.textContent = t("providers.connectingHint");
    el.classList.add("connecting");
  } else if (status === "connected") {
    el.textContent = email ? t("providers.connectedWithEmail", { email }) : t("providers.connectedPlain");
    el.classList.add("connected");
    if (btn) btn.disabled = false;
    stopCredentialsPoll(agent);
  } else if (status === "error") {
    el.textContent = error || t("providers.connectionFailed");
    el.classList.add("error");
    if (btn) btn.disabled = false;
    stopCredentialsPoll(agent);
  } else {
    el.textContent = t("providers.unverified");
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
      setAuthStatus(agent, "error", t("errors.serverConnection"));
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
  btn.textContent = paused ? t("common.resume") : t("common.pause");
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
      else showError(data.error || t("errors.genericFailed"));
    } catch {
      showError(t("errors.serverConnection"));
    }
  });
});

document.querySelectorAll(".stop-btn").forEach((btn) => {
  btn.addEventListener("click", async () => {
    const agent = btn.dataset.agent;
    const label = agent === "claude" ? "Claude" : "Codex";
    try {
      const res = await fetch("/api/agent/stop", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ agent }),
      });
      const data = await res.json();
      if (data.ok) return;
      // SEC-P0.7B-FIX1 : STOP_PENDING (HTTP 202) n'est ni un succes confirme
      // ni un echec generique — l'arret a ete enregistre sur CETTE
      // execution precise et sera confirme/diffuse sous peu via
      // l'evenement WebSocket "agent-control" (voir plus bas). On l'affiche
      // donc comme un statut neutre, jamais via le meme libelle qu'une
      // vraie erreur.
      if (data.code === "STOP_PENDING") {
        showError(t("status.stopPending", { agent: label }));
        return;
      }
      showError(data.error || t("errors.nothingToStop"));
    } catch {
      showError(t("errors.serverConnection"));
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
  time.textContent = new Date(entry.time).toLocaleTimeString(currentLocale());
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
const chatConversationList = document.getElementById("chatConversationList");
const chatNewConversationBtn = document.getElementById("chatNewConversation");
const chatReadonlyBanner = document.getElementById("chatReadonlyBanner");
const chatResumeBtn = document.getElementById("chatResumeBtn");

let chatAgent = "claude";
const chatThreads = { claude: [], codex: [] };
const chatThinking = { claude: false, codex: false };

// --- Historique des conversations (Etape 1) ---------------------------------
// Corrige le melange entre projets releve par l'audit de conception : avant
// ceci, chatThreads etait rempli une seule fois au chargement de la page via
// GET /api/chat/:agent (voir plus bas — route conservee pour compatibilite,
// mais plus jamais appelee par ce fichier), un historique GLOBAL au process
// serveur, jamais reinitialise au changement de projet. Desormais, la
// conversation LIVE affichee est TOUJOURS resolue depuis
// /api/projects/:projectId/conversations pour le projet ACTUELLEMENT actif
// (voir syncChatForCurrentProject, appelee depuis refreshTeamState).
//
// liveChatTurns = la conversation live reelle (celle que sendChatMessage
// continue). chatThreads = ce qui est RENDU (peut temporairement afficher une
// conversation ARCHIVEE en lecture seule, voir chatConversationList
// ci-dessous — jamais confondu avec liveChatTurns, qui ne bouge alors pas).
const liveChatTurns = { claude: [], codex: [] };
const activeConversationId = { claude: null, codex: null };
const viewingArchived = { claude: false, codex: false };
// Etape 2 : vrai UNIQUEMENT apres un clic explicite sur "Reprendre" reussi
// (jamais pose automatiquement) — indique a sendChatMessage d'envoyer
// resume:true pour activeConversationId[agent]. Reinitialise a chaque
// "Nouvelle discussion"/retour a "Discussion en cours"/changement de projet :
// jamais reporte sur une AUTRE conversation par erreur.
const resumeMode = { claude: false, codex: false };
// Rempli uniquement pendant l'affichage d'une conversation archivee (voir le
// handler "change" plus bas) : indique si CETTE conversation a un id de
// session pour l'agent courant, donc si "Reprendre" a un sens a proposer.
// Jamais suppose : vient toujours de la reponse reelle de GET .../conversations/:id.
let viewedArchivedHasSession = false;
let chatProjectId = null; // projet pour lequel activeConversationId/liveChatTurns sont valides

function currentTeamProjectId() {
  return (latestTeamState && latestTeamState.projectId) || null;
}

// Reouvrir une conversation archivee n'envoie JAMAIS de message tant qu'elle
// reste affichee — zone de saisie desactivee, jamais un --continue/resume
// --last implicite. Etape 2 : le bouton "Reprendre" (visible seulement si
// viewedArchivedHasSession) est le SEUL moyen de sortir de cet etat vers un
// envoi reel, et seulement apres verification serveur reussie (voir
// chatResumeBtn ci-dessous) — jamais automatique a la simple reouverture.
function updateChatReadonlyUi() {
  const archived = viewingArchived[chatAgent];
  chatReadonlyBanner.hidden = !archived;
  chatInput.disabled = archived;
  chatSend.disabled = archived;
  chatResumeBtn.hidden = !(archived && viewedArchivedHasSession);
}

// Peuple le selecteur de conversations pour UN agent, dans le projet actif.
// Metadonnees seules (id/titre/updatedAt) — jamais le transcript, voir
// teamService.getProjectConversations. Echec reseau -> reste silencieusement
// sur "Discussion en cours" seule, jamais bloquant pour le reste du chat.
async function loadConversationOptions(agent) {
  chatConversationList.innerHTML = "";
  const currentOpt = document.createElement("option");
  currentOpt.value = "";
  currentOpt.textContent = t("chat.conversations.current");
  chatConversationList.appendChild(currentOpt);

  const projectId = currentTeamProjectId();
  if (!projectId) return;
  try {
    const res = await fetch(`/api/projects/${encodeURIComponent(projectId)}/conversations`);
    const data = await res.json();
    if (!data.ok) return;
    data.conversations
      .filter((c) => c.agent === agent)
      .forEach((c) => {
        const opt = document.createElement("option");
        opt.value = c.id;
        opt.textContent = c.title || new Date(c.updatedAt).toLocaleString(currentLocale());
        chatConversationList.appendChild(opt);
      });
  } catch {
    // Reseau indisponible : liste incomplete, jamais une erreur bloquante.
  }
  chatConversationList.value = "";
}

// Resout la conversation LIVE d'un agent pour CE projet — la plus recemment
// mise a jour (voir orchestrator/conversations.js:sortByUpdatedAtDesc),
// jamais une supposition cote client. Aucune conversation existante -> pas
// d'id actif pour l'instant, cree automatiquement au premier message (voir
// sendChatMessage) — c'est ca, la "sauvegarde automatique".
async function resolveLiveConversation(agent, projectId) {
  try {
    const listRes = await fetch(`/api/projects/${encodeURIComponent(projectId)}/conversations`);
    const listData = await listRes.json();
    if (!listData.ok) return { id: null, turns: [] };
    const mostRecent = listData.conversations.find((c) => c.agent === agent);
    if (!mostRecent) return { id: null, turns: [] };
    const detailRes = await fetch(`/api/projects/${encodeURIComponent(projectId)}/conversations/${encodeURIComponent(mostRecent.id)}`);
    const detailData = await detailRes.json();
    if (!detailData.ok) return { id: null, turns: [] };
    return { id: mostRecent.id, turns: detailData.turns };
  } catch {
    return { id: null, turns: [] };
  }
}

// Appelee depuis refreshTeamState() (voir plus bas) a chaque fois que
// latestTeamState.projectId est connu — no-op des que le projet n'a pas
// change depuis le dernier appel (garde chatProjectId), pour ne jamais
// re-interroger les conversations a chaque poll d'etat Equipe alors que rien
// n'a change. C'est ce garde, pas une reinitialisation manuelle oubliable,
// qui garantit qu'un changement de projet ne laisse plus jamais les
// discussions d'un AUTRE projet affichees (le bug releve par l'audit).
async function syncChatForCurrentProject() {
  const projectId = currentTeamProjectId();
  if (!projectId || projectId === chatProjectId) return;
  chatProjectId = projectId;
  for (const agent of ["claude", "codex"]) {
    viewingArchived[agent] = false;
    // Etape 2 : un changement de projet invalide toujours un mode "reprise"
    // en cours -- jamais reporte sur la conversation live nouvellement
    // resolue pour CE projet, qui n'a rien a voir avec la precedente.
    resumeMode[agent] = false;
    const resolved = await resolveLiveConversation(agent, projectId);
    activeConversationId[agent] = resolved.id;
    liveChatTurns[agent] = resolved.turns;
    chatThreads[agent] = liveChatTurns[agent];
  }
  updateChatReadonlyUi();
  renderChatThread();
  loadConversationOptions(chatAgent);
}

chatConversationList.addEventListener("change", () => {
  const id = chatConversationList.value;
  // Correctif revue Etape 1 (defaut #1, voir public/chatHelpers.js) :
  // selectionner la discussion DEJA active (celle que sendChatMessage
  // continue reellement, voir activeConversationId) revient au MEME etat
  // que "Discussion en cours" — jamais un passage en lecture seule pour sa
  // propre discussion live.
  if (isSelectingLiveConversation(id, activeConversationId[chatAgent])) {
    viewingArchived[chatAgent] = false;
    chatThreads[chatAgent] = liveChatTurns[chatAgent];
    chatConversationList.value = "";
    updateChatReadonlyUi();
    renderChatThread();
    return;
  }
  const projectId = currentTeamProjectId();
  if (!projectId) return;
  // Reouverture : lecture seule, AUCUN appel a /api/chat ici — voir
  // teamService.getConversation, qui ne demarre jamais d'agent.
  fetch(`/api/projects/${encodeURIComponent(projectId)}/conversations/${encodeURIComponent(id)}`)
    .then((r) => r.json())
    .then((data) => {
      if (!data.ok) {
        showError(data.message || t("errors.serverConnection"));
        chatConversationList.value = "";
        return;
      }
      viewingArchived[chatAgent] = true;
      chatThreads[chatAgent] = data.turns;
      // Etape 2 : jamais suppose -- vient de la reponse reelle du serveur
      // (claudeSessionId/codexSessionId, voir teamService.shapeConversation).
      viewedArchivedHasSession = Boolean(
        chatAgent === "claude" ? data.conversation.claudeSessionId : data.conversation.codexSessionId
      );
      updateChatReadonlyUi();
      renderChatThread();
    })
    .catch(() => {
      showError(t("errors.serverConnection"));
      chatConversationList.value = "";
    });
});

// Etape 2 : reprise EXPLICITE. Verifie cote serveur (POST .../resume, voir
// teamService.resumeConversation) AVANT de sortir du mode lecture seule —
// jamais une confiance dans viewedArchivedHasSession seul, qui ne reflete que
// la presence d'un id, pas sa validite reelle sur disque au moment du clic.
chatResumeBtn.addEventListener("click", async () => {
  const id = chatConversationList.value;
  const projectId = currentTeamProjectId();
  if (!id || !projectId) return;
  try {
    const res = await fetch(`/api/projects/${encodeURIComponent(projectId)}/conversations/${encodeURIComponent(id)}/resume`, {
      method: "POST",
    });
    const data = await res.json();
    if (!data.ok) {
      showError(data.message || t("errors.serverConnection"));
      return;
    }
    activeConversationId[chatAgent] = id;
    resumeMode[chatAgent] = true;
    viewingArchived[chatAgent] = false;
    // Le transcript deja affiche (lecture seule) devient la base live : on
    // vient de PROUVER que cette conversation est bien celle qu'on continue.
    liveChatTurns[chatAgent] = chatThreads[chatAgent];
    chatConversationList.value = "";
    updateChatReadonlyUi();
    renderChatThread();
  } catch {
    showError(t("errors.serverConnection"));
  }
});

chatNewConversationBtn.addEventListener("click", async () => {
  const projectId = currentTeamProjectId();
  if (!projectId) return;
  try {
    const res = await fetch(`/api/projects/${encodeURIComponent(projectId)}/conversations`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ agent: chatAgent }),
    });
    const data = await res.json();
    if (!data.ok) {
      showError(data.message || t("errors.serverConnection"));
      return;
    }
    activeConversationId[chatAgent] = data.conversation.id;
    resumeMode[chatAgent] = false;
    liveChatTurns[chatAgent] = [];
    viewingArchived[chatAgent] = false;
    chatThreads[chatAgent] = liveChatTurns[chatAgent];
    updateChatReadonlyUi();
    renderChatThread();
    loadConversationOptions(chatAgent);
  } catch {
    showError(t("errors.serverConnection"));
  }
});

document.querySelectorAll(".pill[data-chat-agent]").forEach((btn) => {
  btn.addEventListener("click", () => {
    document.querySelectorAll(".pill[data-chat-agent]").forEach((b) => b.classList.remove("active"));
    btn.classList.add("active");
    chatAgent = btn.dataset.chatAgent;
    renderChatThread();
    updateChatReadonlyUi();
    loadConversationOptions(chatAgent);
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
  chatStatus.textContent = chatThinking[chatAgent] ? t("chat.thinking") : "";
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
  // Correctif revue Etape 1 (defaut #2) : un tour marque saveFailed (voir
  // markChatTurnSaveFailed) reste visible normalement ci-dessus (l'agent a
  // reellement repondu), mais porte en plus un avertissement explicite +
  // un bouton de re-essai, jamais un echec silencieux visible seulement dans
  // les logs serveur.
  if (turn.saveFailed) {
    const warn = document.createElement("div");
    warn.className = "msg-save-failed";
    const icon = document.createElement("span");
    icon.className = "icon icon-sm";
    icon.dataset.icon = "alert-triangle";
    const label = document.createElement("span");
    label.textContent = t("chat.turnSaveFailed");
    const retryBtn = document.createElement("button");
    retryBtn.type = "button";
    retryBtn.className = "btn-ghost btn-small";
    retryBtn.textContent = t("chat.turnSaveRetry");
    retryBtn.addEventListener("click", () => retryTurnSave(turn));
    warn.appendChild(icon);
    warn.appendChild(label);
    warn.appendChild(retryBtn);
    div.appendChild(warn);
  }
  // SANDBOX-P1 : meme esprit que msg-save-failed ci-dessus — le texte de
  // l'agent (deja construit cote serveur, voir server.js:POST /api/chat)
  // reste affiche integralement au-dessus, jamais masque ; ce badge ajoute
  // seulement un signal visuel distinct. Pas de bouton de reessai : rien a
  // reessayer automatiquement (voir server.js, jamais de bascule vers un
  // mode moins securise).
  // SEC-P1E : raisons issues de l'audit du sandbox Codex (voir server.js
  // chatSandboxReason). Table locale : buildBubble reste autonome.
  const codexSandboxKeys = {
    CODEX_SANDBOX_DOWNGRADED: "chat.codexSandboxDowngraded",
    CODEX_SANDBOX_SETUP_FAILED: "chat.sandboxNotWritable",
    CODEX_SANDBOX_UNVERIFIED: "chat.codexSandboxUnverified",
    CODEX_COMMAND_REJECTED: "chat.codexCommandRejected",
  };
  const codexSandboxKey = Object.prototype.hasOwnProperty.call(codexSandboxKeys, turn.reason) ? codexSandboxKeys[turn.reason] : null;
  if (turn.reason === "SANDBOX_NOT_WRITABLE") {
    const warn = document.createElement("div");
    warn.className = "msg-sandbox-warning";
    const icon = document.createElement("span");
    icon.className = "icon icon-sm";
    icon.dataset.icon = "alert-triangle";
    const label = document.createElement("span");
    label.textContent = t("chat.sandboxNotWritable");
    warn.appendChild(icon);
    warn.appendChild(label);
    div.appendChild(warn);
  } else if (codexSandboxKey) {
    // SEC-P1E : sandbox Codex reellement applique (voir server.js
    // chatSandboxReason) — meme badge, message precis, texte de l'agent
    // toujours affiche au-dessus. Aucun bouton : jamais d'elevation ni de
    // nouvelle tentative proposee.
    const warn = document.createElement("div");
    warn.className = "msg-sandbox-warning";
    warn.dataset.reason = turn.reason;
    const icon = document.createElement("span");
    icon.className = "icon icon-sm";
    icon.dataset.icon = "alert-triangle";
    const label = document.createElement("span");
    const sandbox = turn.sandbox || {};
    label.textContent = t(codexSandboxKey, { requested: sandbox.requested || "?", applied: sandbox.applied || "?" });
    warn.appendChild(icon);
    warn.appendChild(label);
    div.appendChild(warn);
  }
  return div;
}

// SEC-P1E : tache Equipe bloquee par l'audit du sandbox Codex — message
// traduit a partir du code STRUCTURE (result.blockedReason), jamais du texte
// serveur ni du texte du modele.
const TEAM_CODEX_SANDBOX_KEYS = {
  CODEX_SANDBOX_DOWNGRADED: "run.codexSandboxDowngraded",
  CODEX_SANDBOX_SETUP_FAILED: "run.codexSandboxSetupFailed",
  CODEX_SANDBOX_UNVERIFIED: "run.codexSandboxUnverified",
};

function taskResultNotes(result) {
  if (!result) return "";
  const key = Object.prototype.hasOwnProperty.call(TEAM_CODEX_SANDBOX_KEYS, result.blockedReason)
    ? TEAM_CODEX_SANDBOX_KEYS[result.blockedReason]
    : null;
  if (key) {
    const sandbox = result.codexSandbox || {};
    return t(key, { requested: sandbox.requestedMode || "?", applied: sandbox.appliedMode || "?" });
  }
  return result.agentNotes || "";
}

// Marque un tour deja affiche comme non sauvegarde (websocket
// "chat-turn-save-failed", voir server.js) — retrouve par `turn.id` (jamais
// par position, le tour est deja dans liveChatTurns au moment ou ce message
// arrive : voir server.js, le broadcast "chat" part AVANT la tentative de
// sauvegarde). Introuvable (ex. tableau vide entre-temps) -> rien a faire,
// jamais une exception.
function markChatTurnSaveFailed(agent, projectId, conversationId, turn) {
  liveChatTurns[agent] = markTurnSaveFailed(liveChatTurns[agent], turn.id, { agent, projectId, conversationId });
  if (!viewingArchived[agent]) {
    chatThreads[agent] = liveChatTurns[agent];
    if (agent === chatAgent) renderChatThread();
  }
}

// Re-essaie la sauvegarde d'UN tour precis, jamais lie a l'agent/projet
// COURANT (utilise le contexte capture au moment de l'echec, voir
// markChatTurnSaveFailed) : fonctionne meme si l'utilisateur a change de
// projet ou d'onglet entre l'echec et le clic sur "Reessayer". Idempotent
// cote serveur (meme turn.id, voir teamService.appendConversationTurn) :
// appelable plusieurs fois sans jamais dupliquer le tour.
async function retryTurnSave(turn) {
  const ctx = turn.saveFailedContext;
  if (!ctx) return;
  try {
    const res = await fetch(
      `/api/projects/${encodeURIComponent(ctx.projectId)}/conversations/${encodeURIComponent(ctx.conversationId)}/turns`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ agent: ctx.agent, turn: { id: turn.id, role: turn.role, text: turn.text, time: turn.time } }),
      }
    );
    const data = await res.json();
    if (!data.ok) {
      showError(data.message || t("errors.serverConnection"));
      return;
    }
    liveChatTurns[ctx.agent] = clearTurnSaveFailed(liveChatTurns[ctx.agent], turn.id);
    if (!viewingArchived[ctx.agent]) {
      chatThreads[ctx.agent] = liveChatTurns[ctx.agent];
      if (ctx.agent === chatAgent) renderChatThread();
    }
  } catch {
    showError(t("errors.serverConnection"));
  }
}

// Pousse toujours dans la conversation LIVE (jamais dans une vue archivee en
// cours d'affichage, voir viewingArchived/chatThreads plus haut) — un tour
// recu par websocket pendant qu'une conversation archivee est affichee reste
// donc invisible tant que l'utilisateur n'est pas revenu sur "Discussion en
// cours" (chatConversationList), sans jamais corrompre la vue archivee elle-meme.
function addChatTurn(agent, turn) {
  liveChatTurns[agent].push(turn);
  if (!viewingArchived[agent]) {
    chatThreads[agent] = liveChatTurns[agent];
    if (agent === chatAgent) renderChatThread();
  }
}

async function sendChatMessage() {
  const text = chatInput.value.trim();
  if (!text || viewingArchived[chatAgent]) return;
  chatInput.value = "";
  chatSend.disabled = true;

  // Sauvegarde automatique (Etape 1) : aucune conversation active pour cet
  // agent dans ce projet -> creee silencieusement ici, jamais besoin de
  // cliquer "Nouvelle discussion" juste pour que le premier message soit
  // persiste. Echec de creation -> le message part quand meme (comportement
  // identique a avant l'Etape 1), seule la sauvegarde de CE tour est perdue.
  const projectId = currentTeamProjectId();
  if (projectId && !activeConversationId[chatAgent]) {
    try {
      const res = await fetch(`/api/projects/${encodeURIComponent(projectId)}/conversations`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ agent: chatAgent }),
      });
      const data = await res.json();
      if (data.ok) activeConversationId[chatAgent] = data.conversation.id;
    } catch {
      // Voir commentaire ci-dessus : non bloquant.
    }
  }

  fetch("/api/chat", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      agent: chatAgent,
      message: text,
      conversationId: activeConversationId[chatAgent] || undefined,
      // Etape 2 : le serveur RE-verifie independamment avant tout envoi (voir
      // server.js:POST /api/chat) -- jamais une confiance dans ce seul
      // booleen client.
      resume: resumeMode[chatAgent] || undefined,
    }),
  })
    .then((r) => r.json())
    .then((data) => {
      if (!data.ok) showError(data.error || data.message || t("errors.chatSendFailed"));
      else loadConversationOptions(chatAgent); // rafraichit titre/position dans la liste
    })
    .catch(() => showError(t("errors.serverConnection")))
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
updateChatReadonlyUi();

// Le rechargement de l'historique existant apres un rechargement de page ne
// passe plus par GET /api/chat/:agent (historique GLOBAL non scope par
// projet, voir l'entete de la section "Historique des conversations"
// ci-dessus) — desormais fait par syncChatForCurrentProject(), appelee depuis
// refreshTeamState() des que latestTeamState.projectId est connu.

// --- Consommation de tokens en direct ---------------------------------------
function fmt(n) {
  return (n || 0).toLocaleString(currentLocale());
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

// Dernier payload reel recu (voir /api/usage et l'evenement WS "usage") :
// permet de re-rendre exactement les memes nombres avec les libelles/le
// formatage de la nouvelle langue au changement, sans nouvel appel reseau.
let lastUsagePayload = null;

function renderUsage(usage) {
  if (!usage) return;
  lastUsagePayload = usage;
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
  } else if (msg.status === "stopped") {
    // Arret VOLONTAIRE (Stop-All / Stop manuel) : jamais le badge rouge
    // "erreur" ni la banniere d'erreur globale — l'utilisateur sait deja
    // qu'il vient de demander cet arret (voir le bouton TOUT ARRETER,
    // public/stopAllOutcome.js, qui affiche deja sa propre confirmation).
    setState("claude", "stopped");
    setState("codex", "stopped");
    btn.disabled = false;
  } else if (msg.status === "error") {
    setState("claude", "error");
    setState("codex", "error");
    btn.disabled = false;
    showError(msg.error || t("errors.orchestrationFailed"));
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
      showError(data.error || t("errors.launchFailed"));
      btn.disabled = false;
    }
  } catch (err) {
    showError(t("errors.serverConnection"));
    btn.disabled = false;
  }
});

// --- Config du dossier / Project Workspace Selector -------------------------
let currentProjectDir = "";
// Projets recents + indisponibilite du dernier projet actif : memes champs
// que renvoyes par GET/POST /api/config et le message WS "config" (voir
// server.js/orchestrator/workspaceService.js) — jamais une deuxieme source
// de verite calculee cote client.
let recentProjects = [];
let projectUnavailable = null;

// Point d'entree UNIQUE pour appliquer une reponse de config reelle (GET
// initial, POST reussi, ou message WS "config") : evite que les trois
// endroits qui recoivent cette meme forme de donnees divergent.
function applyConfigPayload(data) {
  currentProjectDir = data.projectDir || "";
  recentProjects = Array.isArray(data.recentProjects) ? data.recentProjects : [];
  projectUnavailable = data.projectUnavailable || null;
  updateTopbarProject();
  renderWorkspaceMenu();
  if (currentView === "overview") renderOverview();
}

// Top bar : nom + chemin du projet actif reel, derives de currentProjectDir
// — ou etat "indisponible" honnete si le dernier projet persiste n'a pas pu
// etre restaure (voir projectUnavailable, jamais un workspace invente a sa
// place).
function updateTopbarProject() {
  const nameEl = document.getElementById("topbarProjectName");
  const pathEl = document.getElementById("topbarProjectPath");
  if (!nameEl) return;
  if (projectUnavailable) {
    nameEl.textContent = t("workspace.unavailable");
    if (pathEl) pathEl.textContent = projectUnavailable.path;
    return;
  }
  const dir = currentProjectDir || "";
  const segments = dir.replace(/[\\/]+$/, "").split(/[\\/]/);
  nameEl.textContent = segments[segments.length - 1] || t("topbar.defaultProjectName");
  if (pathEl) pathEl.textContent = dir;
}

async function loadConfig() {
  const res = await fetch("/api/config");
  const data = await res.json();
  document.getElementById("dirInput").value = data.projectDir;
  document.getElementById("dirStatus").textContent = t("settings.activeFolderPrefix", { dir: data.projectDir });
  applyConfigPayload(data);
}
loadConfig();

document.getElementById("dirSave").addEventListener("click", async () => {
  const dir = document.getElementById("dirInput").value.trim();
  if (!dir) return;
  const data = await requestProjectSwitch(dir);
  document.getElementById("dirStatus").textContent = data.ok
    ? t("settings.activeFolderPrefix", { dir: data.projectDir })
    : `${t("providers.error")} : ${data.code === "PROJECT_SWITCH_BLOCKED_ACTIVE_RUN" ? t("workspace.runActiveBody") : data.error}`;
});

// --- VM Runner POC (Settings) ---------------------------------------------
// Test explicite et sans entree utilisateur : le navigateur soumet un message
// de sante fixe au bridge, puis attend le resultat produit par Agent-POC.
// Le chemin Exchange reste exclusivement une configuration serveur de
// confiance (AGENT_DASHBOARD_VM_EXCHANGE_DIR) et n'est jamais fourni ici.
const vmRunnerTestBtn = document.getElementById("vmRunnerTestBtn");
const vmRunnerStatus = document.getElementById("vmRunnerStatus");
let vmRunnerStatusState = "idle";

function renderVmRunnerStatus() {
  if (!vmRunnerStatus) return;
  const keyByState = {
    testing: "settings.vmRunnerTesting",
    ok: "settings.vmRunnerOk",
    timeout: "settings.vmRunnerTimeout",
    notConfigured: "settings.vmRunnerNotConfigured",
    error: "settings.vmRunnerError",
  };
  const key = keyByState[vmRunnerStatusState];
  vmRunnerStatus.textContent = key ? t(key) : "";
}

onLanguageChange(renderVmRunnerStatus);

function vmRunnerDelay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function testVmRunnerRoundTrip() {
  if (!vmRunnerTestBtn) return;
  const jobId = `ui-health-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
  vmRunnerStatusState = "testing";
  renderVmRunnerStatus();
  vmRunnerTestBtn.disabled = true;

  try {
    const submitResponse = await fetch("/api/vm/jobs", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ jobId, input: "VM_RUNNER_HEALTHCHECK" }),
    });
    const submitData = await submitResponse.json().catch(() => ({}));

    if (!submitResponse.ok) {
      vmRunnerStatusState = submitData.code === "VM_RUNNER_NOT_CONFIGURED"
        ? "notConfigured"
        : "error";
      return;
    }

    const deadline = Date.now() + 15000;
    while (Date.now() < deadline) {
      await vmRunnerDelay(1000);
      const resultResponse = await fetch(`/api/vm/jobs/${encodeURIComponent(jobId)}/result`);
      if (resultResponse.status === 404) continue;

      const resultData = await resultResponse.json().catch(() => ({}));
      const content = typeof resultData.content === "string" ? resultData.content : "";
      if (
        resultResponse.ok &&
        resultData.ok === true &&
        content.includes(`JOB_ID=${jobId}`) &&
        content.includes("INPUT=VM_RUNNER_HEALTHCHECK")
      ) {
        vmRunnerStatusState = "ok";
        return;
      }

      vmRunnerStatusState = "error";
      return;
    }

    vmRunnerStatusState = "timeout";
  } catch {
    vmRunnerStatusState = "error";
  } finally {
    vmRunnerTestBtn.disabled = false;
    renderVmRunnerStatus();
  }
}

if (vmRunnerTestBtn) {
  vmRunnerTestBtn.addEventListener("click", testVmRunnerRoundTrip);
}

// Test Claude reel via le meme bridge. La consigne envoyee est fixe et
// non destructive : aucun texte utilisateur n'est transforme en commande.
const vmClaudeTestBtn = document.getElementById("vmClaudeTestBtn");
const vmClaudeStatus = document.getElementById("vmClaudeStatus");
let vmClaudeStatusState = "idle";

function renderVmClaudeStatus() {
  if (!vmClaudeStatus) return;
  const keyByState = {
    testing: "settings.vmClaudeTesting",
    ok: "settings.vmClaudeOk",
    timeout: "settings.vmClaudeTimeout",
    notConfigured: "settings.vmRunnerNotConfigured",
    error: "settings.vmClaudeError",
  };
  const key = keyByState[vmClaudeStatusState];
  vmClaudeStatus.textContent = key ? t(key) : "";
}

onLanguageChange(renderVmClaudeStatus);

async function testVmClaudeRoundTrip() {
  if (!vmClaudeTestBtn) return;
  vmClaudeStatusState = "testing";
  renderVmClaudeStatus();
  vmClaudeTestBtn.disabled = true;

  try {
    const response = await fetch("/api/vm/execution-probe", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ provider: "claude" }),
    });
    const data = await response.json().catch(() => ({}));

    if (!response.ok) {
      if (data.code === "VM_RUNNER_NOT_CONFIGURED") vmClaudeStatusState = "notConfigured";
      else if (data.code === "VM_RESULT_TIMEOUT" || data.code === "VM_EXECUTION_TIMEOUT") vmClaudeStatusState = "timeout";
      else vmClaudeStatusState = "error";
      return;
    }

    vmClaudeStatusState = data.ok === true &&
      data.status === "OK" &&
      data.mode === "claude" &&
      data.rc === 0 &&
      typeof data.output === "string" &&
      data.output.includes("UI_CLAUDE_VM_OK")
      ? "ok"
      : "error";
  } catch {
    vmClaudeStatusState = "error";
  } finally {
    vmClaudeTestBtn.disabled = false;
    renderVmClaudeStatus();
  }
}

if (vmClaudeTestBtn) {
  vmClaudeTestBtn.addEventListener("click", testVmClaudeRoundTrip);
}

document.getElementById("topbarSettingsBtn").addEventListener("click", () => {
  document.querySelector('.nav-item[data-view="settings"]').click();
});

// Appel reseau UNIQUE pour changer de projet (utilise par le Project
// Workspace Selector ET le champ manuel de Settings) : le serveur reste la
// seule autorite de validation (chemin absolu/existant/dossier reel, run
// actif) — voir POST /api/config dans server.js. En cas de succes, rafraichit
// aussi les vues dont les donnees sont scopees par projet (Team/Task Board),
// pas seulement le topbar/Overview deja geres par applyConfigPayload.
async function requestProjectSwitch(dir) {
  try {
    const res = await fetch("/api/config", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ dir }),
    });
    const data = await res.json();
    if (data.ok) {
      applyConfigPayload(data);
      refreshTeamState();
    }
    return data;
  } catch (err) {
    return { ok: false, error: t("errors.serverConnection") };
  }
}

// --- Project Workspace Selector (topbar) ------------------------------------
// Combobox accessible (pattern menu — meme esprit que le Language Picker,
// voir initLanguagePicker) : ouvre/ferme au clic/clavier, liste le projet
// actuel + les projets recents + l'action "Ouvrir un dossier…". Appelle
// exclusivement requestProjectSwitch() ci-dessus, jamais un chemin reseau
// parallele.
function initWorkspacePicker() {
  const field = document.getElementById("workspacePickerField");
  const trigger = document.getElementById("workspacePickerTrigger");
  const menu = document.getElementById("workspacePickerMenu");
  const openBtn = document.getElementById("workspacePickerOpenBtn");
  if (!field || !trigger || !menu) return;

  function menuItems() {
    return Array.from(menu.querySelectorAll('[role="menuitem"]:not([disabled])'));
  }

  function openMenu() {
    renderWorkspaceMenu();
    menu.hidden = false;
    trigger.setAttribute("aria-expanded", "true");
    trigger.classList.add("is-open");
    document.addEventListener("click", onOutsideClick, true);
  }
  function closeMenu(refocusTrigger) {
    if (menu.hidden) return;
    menu.hidden = true;
    trigger.setAttribute("aria-expanded", "false");
    trigger.classList.remove("is-open");
    document.removeEventListener("click", onOutsideClick, true);
    if (refocusTrigger) trigger.focus();
  }
  function onOutsideClick(evt) {
    if (!field.contains(evt.target)) closeMenu(false);
  }

  trigger.addEventListener("click", () => {
    if (menu.hidden) openMenu();
    else closeMenu(false);
  });
  trigger.addEventListener("keydown", (evt) => {
    if (evt.key === "ArrowDown" || evt.key === "Enter" || evt.key === " ") {
      evt.preventDefault();
      openMenu();
      const items = menuItems();
      if (items.length) items[0].focus();
    } else if (evt.key === "Escape") {
      closeMenu(false);
    }
  });
  menu.addEventListener("keydown", (evt) => {
    const items = menuItems();
    const index = items.indexOf(document.activeElement);
    if (evt.key === "Escape") {
      evt.preventDefault();
      closeMenu(true);
    } else if (evt.key === "ArrowDown") {
      evt.preventDefault();
      (items[index + 1] || items[0])?.focus();
    } else if (evt.key === "ArrowUp") {
      evt.preventDefault();
      (items[index - 1] || items[items.length - 1])?.focus();
    } else if (evt.key === "Home") {
      evt.preventDefault();
      items[0]?.focus();
    } else if (evt.key === "End") {
      evt.preventDefault();
      items[items.length - 1]?.focus();
    } else if (evt.key === "Tab") {
      closeMenu(false);
    }
  });

  async function trySwitch(dir) {
    // Pre-verification cote client (meme regle EXACTE que le serveur, voir
    // isComposerLocked) : evite un aller-retour reseau pour le cas le plus
    // frequent, mais le serveur reste la seule autorite reelle — sa reponse
    // 409 est geree de toute facon si l'etat client etait perime.
    if (isComposerLocked()) {
      showWorkspaceRunWarning();
      return;
    }
    const data = await requestProjectSwitch(dir);
    if (data.ok) {
      closeMenu(true);
    } else if (data.code === "PROJECT_SWITCH_BLOCKED_ACTIVE_RUN") {
      showWorkspaceRunWarning();
    } else {
      showError(data.error || t("workspace.switchFailed"));
    }
  }

  function showWorkspaceRunWarning() {
    const warning = document.getElementById("workspacePickerRunWarning");
    if (warning) warning.hidden = false;
  }

  document.getElementById("workspacePickerRecentList").addEventListener("click", (evt) => {
    const item = evt.target.closest(".workspace-picker-recent-item");
    if (item && item.dataset.path) trySwitch(item.dataset.path);
  });

  openBtn.addEventListener("click", async () => {
    // Electron : selecteur de dossier NATIF (voir preload.js + main.js,
    // window.electronAPI n'existe que dans la fenetre packagee, jamais dans
    // un onglet navigateur classique). Web : aucune fausse boite de dialogue
    // HTML — on reutilise le seul mecanisme reel deja existant (le champ
    // manuel de Settings > Dossier de projet).
    if (window.electronAPI?.pickFolder) {
      const picked = await window.electronAPI.pickFolder();
      if (picked) trySwitch(picked);
    } else {
      closeMenu(true);
      document.querySelector('.nav-item[data-view="settings"]').click();
      document.getElementById("dirInput")?.focus();
    }
  });
}
initWorkspacePicker();

// Reconstruit le contenu du menu (projet actuel, indisponibilite, liste
// recente, avertissement run actif) a partir de l'etat deja en memoire —
// jamais d'appel reseau ici, rappelee par applyConfigPayload() et a
// l'ouverture du menu pour repartir d'un avertissement "run actif" masque.
function renderWorkspaceMenu() {
  const currentName = document.getElementById("workspacePickerCurrentName");
  const currentPath = document.getElementById("workspacePickerCurrentPath");
  const unavailableBox = document.getElementById("workspacePickerUnavailable");
  const unavailableText = document.getElementById("workspacePickerUnavailableText");
  const list = document.getElementById("workspacePickerRecentList");
  const empty = document.getElementById("workspacePickerEmpty");
  const runWarning = document.getElementById("workspacePickerRunWarning");
  if (!currentName || !list) return;

  currentName.textContent = projectUnavailable ? t("workspace.unavailable") : projectNameFromPathClient(currentProjectDir);
  currentPath.textContent = projectUnavailable ? projectUnavailable.path : currentProjectDir;

  unavailableBox.hidden = !projectUnavailable;
  if (projectUnavailable) unavailableText.textContent = t("workspace.unavailablePath", { path: projectUnavailable.path });

  if (runWarning) runWarning.hidden = true;

  const currentNorm = normalizeProjectPathClient(currentProjectDir);
  const others = recentProjects.filter((p) => normalizeProjectPathClient(p.path) !== currentNorm);

  list.innerHTML = "";
  others.forEach((p) => {
    const item = document.createElement("button");
    item.type = "button";
    item.className = "workspace-picker-recent-item";
    item.setAttribute("role", "menuitem");
    item.dataset.path = p.path;
    item.innerHTML = icon("folder", "icon-sm");
    const text = document.createElement("div");
    text.className = "workspace-picker-item-text";
    const name = document.createElement("strong");
    name.textContent = projectNameFromPathClient(p.path);
    const path = document.createElement("span");
    path.dir = "ltr"; // chemin Windows : toujours LTR, meme quand l'interface est en RTL
    path.textContent = p.path;
    text.append(name, path);
    item.appendChild(text);
    list.appendChild(item);
  });
  empty.hidden = others.length > 0;
}

// Memes regles que orchestrator/workspaceService.js cote serveur (nom =
// dernier segment du chemin reel, normalisation = suppression d'un
// separateur final pour dedupliquer), reimplementees ici en pur affichage :
// aucun appel reseau, juste deriver un libelle d'un chemin deja recu.
function projectNameFromPathClient(dir) {
  const norm = normalizeProjectPathClient(dir);
  const segments = norm.split(/[\\/]/);
  return segments[segments.length - 1] || norm;
}
function normalizeProjectPathClient(dir) {
  return String(dir || "").replace(/[\\/]+$/, "");
}

// --- Onglet Equipe (mode multi-agents dynamique) ----------------------------
// Additif : ne modifie rien au chat ni a l'orchestration classique ci-dessus.
// Toute donnee affichee ici peut venir d'un LLM (role, titre de tache,
// message de decision) : on construit toujours le DOM via textContent,
// jamais via innerHTML avec du contenu interpole (meme principe que
// buildBubble/addHandoffEntry plus haut).

let plannerProvider = "claude";
let currentProposal = null; // { proposalId, proposal }
let teamConfig = { roles: [], providers: ["claude", "codex"] };
// Auto-scroll vers la proposition (voir renderTeamProposal) : marque
// UNIQUEMENT quand un scroll a reellement eu lieu (jamais sur un
// simple changement de page) -- une notification restante (HTTP ou
// WS) pour ce meme proposalId peut donc encore scroller plus tard si
// l'utilisateur revient sur Equipe entre-temps, sans jamais doubler le
// scroll une fois le marquage fait (dedup HTTP+WS, et pas de re-scroll
// sur une simple edition de la meme proposition).
let lastRenderedProposalId = null;
// Vrai pendant toute la duree de l'appel /api/team/analyze lance par CET
// onglet (voir le handler de clic de teamAnalyzeBtn). Comble le trou de
// renderTeamState() : celle-ci ne desactive teamAnalyzeBtn que via
// run.status (planning/executing), or analyze() ne cree aucun run tant que
// /api/team/start n'a pas ete appele -- sans ce flag, tout rafraichissement
// (navigation, evenement WS team-status/task-update/agent-update/decision/
// stop-all) reactiverait prematurement le bouton pendant que l'analyse de
// CET onglet tourne encore. Ne protege que cet onglet : la protection
// reelle entre onglets/fenetres est le verrou serveur (voir
// orchestrator/teamService.js, TEAM_ANALYSIS_IN_PROGRESS).
let teamAnalysisInFlight = false;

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
const teamEditTeamBtn = document.getElementById("teamEditTeamBtn");
const teamAutoTeamBtn = document.getElementById("teamAutoTeamBtn");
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
// label = cle i18n (tasks.todo/working/...), resolue au rendu (voir
// renderTaskBoardBoard) — jamais figee dans la langue active au chargement.
const BOARD_COLUMNS = [
  { key: "todo", labelKey: "tasks.todo", icon: "clock", statuses: ["pending", "ready"] },
  { key: "working", labelKey: "tasks.working", icon: "activity", statuses: ["working", "review"] },
  { key: "completed", labelKey: "tasks.completed", icon: "check-circle", statuses: ["completed"] },
  { key: "failed", labelKey: "tasks.failed", icon: "x-circle", statuses: ["failed"] },
  { key: "blocked", labelKey: "tasks.blocked", icon: "pause-circle", statuses: ["blocked"] },
];
// Libelle du badge affiche sur une carte dont le VRAI statut differe de
// l'intitule de la colonne qui l'accueille visuellement (aujourd'hui : le
// seul cas est "review" regroupe dans "Working") — meme cle status.* que
// partout ailleurs (statusLabel), une seule source de verite.
const TASK_STATUS_BADGE_LABELS = { review: "status.review" };
// task.taskType reel (voir taskManager.TASK_TYPES) : jamais de "priorite"
// ici, ce champ n'existe pas cote serveur (voir diagnostic Task Board).
const TASK_TYPE_LABELS = { create: "taskType.create", modify: "taskType.modify", verify: "taskType.verify", command: "taskType.command" };
// Etat vide REEL par colonne (0 tache reelle dans ce statut pour ce run) —
// pas une colonne fantome : juste un message honnete a la place d'un espace
// blanc, meme esprit que la maquette ("No failed tasks — All good so far!").
const TASK_COLUMN_EMPTY = {
  todo: { icon: "check-circle", titleKey: "board.emptyTodoTitle", subKey: "board.emptyTodoSub" },
  working: { icon: "pause-circle", titleKey: "board.emptyWorkingTitle", subKey: "board.emptyWorkingSub" },
  completed: { icon: "clock", titleKey: "board.emptyCompletedTitle", subKey: "board.emptyCompletedSub" },
  failed: { icon: "check-circle", titleKey: "board.emptyFailedTitle", subKey: "board.emptyFailedSub" },
  blocked: { icon: "check-circle", titleKey: "board.emptyBlockedTitle", subKey: "board.emptyBlockedSub" },
};
// Libelle d'un type d'evenement reel (voir decisions.getEvents cote serveur)
// : cle i18n events.<type>, jamais de cle brute affichee (repli sur le type
// technique lui-meme si un futur type n'est pas encore couvert ici).
function teamEventLabel(type) {
  return t(`events.${type}`, null, type);
}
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
  analysis_stopped: "stop-circle",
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
// Meme principe que teamEventLabel() ci-dessus, pour l'autre champ reel
// (decision.payload.category, voir decisions.logDecision cote serveur).
function decisionCategoryLabel(category) {
  return t(`decisions.${category}`, null, category || t("decisions.fallback"));
}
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
  // Arret volontaire : meme ton que stop_requested/run_interrupted, JAMAIS
  // "failure" (voir le correctif Stop-All — un arret n'est pas une erreur).
  analysis_stopped: "warning",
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
  teamAnalysisInFlight = true;
  teamProposalSection.hidden = true;
  try {
    const res = await fetch("/api/team/analyze", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ goal, plannerProvider }),
    });
    const data = await res.json();
    if (!data.ok) {
      // ANALYSIS_STOPPED : arret VOLONTAIRE (Stop-All/Stop) pendant
      // l'analyse -- jamais presente comme une erreur rouge (meme principe
      // que le correctif Stop-All sur l'orchestration classique). fetch()
      // ne rejette JAMAIS sur un statut HTTP non-2xx (ici 409) : res.json()
      // lit donc bien ce corps quel que soit le code, cette branche est
      // reellement atteinte.
      if (data.code === "ANALYSIS_STOPPED") {
        showError(t("team.analyzeStopped", null, data.message), "neutral");
      } else {
        showError(data.message || t("errors.analyzeFailed"));
      }
    } else {
      renderTeamProposal(data.proposalId, data.proposal);
    }
  } catch (err) {
    showError(t("errors.serverConnection"));
  } finally {
    teamAnalysisInFlight = false;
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
// Valeurs = cles i18n (composer.presetXxxText), resolues au moment du clic —
// jamais figees dans la langue active au chargement de la page.
const GOAL_PRESETS = {
  feature: "composer.presetFeatureText",
  fix: "composer.presetFixText",
  tests: "composer.presetTestsText",
  improve: "composer.presetImproveText",
  security: "composer.presetSecurityText",
  docs: "composer.presetDocsText",
};
document.querySelectorAll(".quick-action-chip[data-goal-preset]").forEach((btn) => {
  btn.addEventListener("click", () => {
    const presetKey = GOAL_PRESETS[btn.dataset.goalPreset];
    if (!presetKey) return;
    teamGoalInputEl.value = t(presetKey);
    teamGoalInputEl.focus();
  });
});

function renderTeamProposal(proposalId, proposal) {
  currentProposal = { proposalId, proposal };
  const complexityLabel = t(proposal.complexity === "complex" ? "team.complex" : "team.simple");
  teamProposalSummary.textContent =
    t("team.proposalSummary", { complexity: complexityLabel, agents: proposal.agents.length, tasks: proposal.tasks.length }) +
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

    const taskCount = proposal.tasks.filter((tk) => tk.assignedAgentId === agent.id).length;
    const tasksLabel = document.createElement("span");
    tasksLabel.className = "team-proposal-agent-tasks";
    tasksLabel.textContent = t("team.taskCount", { n: taskCount });

    const removeBtn = document.createElement("button");
    removeBtn.type = "button";
    removeBtn.className = "btn-ghost btn-small team-proposal-agent-remove";
    removeBtn.textContent = t("common.remove");
    removeBtn.disabled = !canRemove;
    removeBtn.title = canRemove ? "" : t("team.cannotRemoveLastAgent");
    removeBtn.addEventListener("click", () => {
      editProposalRequest(agent.id, { remove: true });
    });

    row.append(roleSelect, providers, tasksLabel, removeBtn);
    teamProposalAgents.appendChild(row);
  });
  teamProposalSection.hidden = false;

  // Scroll auto vers la proposition (voir diagnostic : elle apparait
  // structurellement sous "Activite recente", hors zone visible sur la
  // plupart des resolutions). Ne scroll QUE si la page Equipe est
  // reellement affichee (jamais pendant que l'utilisateur consulte une
  // autre page) ET seulement une fois par proposalId (dedup HTTP+WS +
  // pas de re-scroll a chaque edition de la meme proposition) -- voir
  // lastRenderedProposalId ci-dessus.
  if (proposalId !== lastRenderedProposalId && !modeViews.team.hidden) {
    teamProposalSection.scrollIntoView({ behavior: "smooth", block: "start" });
    lastRenderedProposalId = proposalId;
  }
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
      showError(data.message || t("errors.proposalEditFailed"));
      return;
    }
    renderTeamProposal(data.proposalId, data.proposal);
  } catch (err) {
    showError(t("errors.serverConnection"));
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
      showError(data.message || t("errors.launchFailed"));
    } else {
      teamProposalSection.hidden = true;
      currentProposal = null;
      refreshTeamState();
    }
  } catch (err) {
    showError(t("errors.serverConnection"));
  } finally {
    btn.disabled = false;
  }
});

// SEC-P1C : arret CIBLE du run affiche. Le runId exact est lu au clic (jamais
// devine cote serveur) ; la reponse HTTP est reellement lue et classee par
// classifyTeamStopOutcome (public/teamStopOutcome.js, pure et testee) —
// succes UNIQUEMENT si la terminaison est confirmee ou non necessaire, jamais
// sur la seule foi d'un arret logique du run. Meme garde anti-double-clic
// que stopAllBtn (flag verifie EN PREMIER).
const teamStopStatusEl = document.getElementById("teamStopStatus");
let teamStopInFlight = false;
// Run auquel se rapporte le dernier message : masque des que le run affiche
// change (voir renderRunPanelCurrentRun), jamais attribue a un autre run.
let teamStopStatusRunId = null;

function setTeamStopStatus(tone, text, runId) {
  teamStopStatusRunId = text ? runId : null;
  teamStopStatusEl.textContent = text;
  teamStopStatusEl.hidden = !text;
  teamStopStatusEl.classList.remove("is-busy", "is-success", "is-neutral", "is-error");
  if (tone) teamStopStatusEl.classList.add(`is-${tone}`);
}

function teamStopOutcomeMessage(outcome) {
  const agents = outcome.agents && outcome.agents.length ? outcome.agents.join(", ") : "—";
  return { tone: outcome.tone, text: t(outcome.key, { agents }) };
}

teamStopBtn.addEventListener("click", async () => {
  if (teamStopInFlight) return;
  const runId = latestTeamState && latestTeamState.run ? latestTeamState.run.id : null;
  if (!runId) return;
  teamStopInFlight = true;
  teamStopBtn.disabled = true;
  teamStopBtn.setAttribute("aria-busy", "true");
  setTeamStopStatus("busy", t("run.stopBusy"), runId);
  try {
    const res = await fetch("/api/team/stop", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ runId }),
    });
    let data = null;
    try {
      data = await res.json();
    } catch {
      data = null;
    }
    const message = teamStopOutcomeMessage(classifyTeamStopOutcome(res.status, data));
    setTeamStopStatus(message.tone, message.text, runId);
  } catch (err) {
    setTeamStopStatus("error", t("errors.serverConnection"), runId);
  } finally {
    teamStopBtn.disabled = false;
    teamStopBtn.removeAttribute("aria-busy");
    teamStopInFlight = false;
    refreshTeamState();
  }
});

teamResumeBtn.addEventListener("click", async () => {
  teamResumeBtn.disabled = true;
  try {
    const res = await fetch("/api/team/resume", { method: "POST" });
    const data = await res.json();
    if (!data.ok || data.resumed === false) showError(data.reason || t("errors.nothingToResume"));
  } catch (err) {
    showError(t("errors.serverConnection"));
  } finally {
    teamResumeBtn.disabled = false;
  }
  refreshTeamState();
});

// Bouton "TOUT ARRETER" (providers.stopAll) : UX corrigee apres remontee
// manuelle (chevauchement icone/texte, aucun retour visuel au clic, effet
// backend non confirme). La classification succes/neutre/erreur vient de
// classifyStopAllOutcome (public/stopAllOutcome.js, pure et testee) —
// jamais recalculee ici a la main, pour ne jamais diverger du fail-closed
// deja en place cote backend (SEC-P0.7C : un arret partiel/non confirme
// n'est jamais presente comme un succes complet).
const stopAllBtn = document.getElementById("stopAllBtn");
const stopAllBtnLabel = document.getElementById("stopAllBtnLabel");
const stopAllStatusEl = document.getElementById("stopAllStatus");
// Garde anti-double-clic explicite : `disabled` seul ne suffit pas (un
// second `click` synthetique ou tres rapproche peut arriver avant que le
// rendu du DOM n'ait applique l'attribut) — ce flag est verifie AVANT toute
// autre action, jamais apres.
let stopAllInFlight = false;

function setStopAllStatus(tone, text) {
  stopAllStatusEl.textContent = text;
  stopAllStatusEl.hidden = !text;
  stopAllStatusEl.classList.remove("is-busy", "is-success", "is-neutral", "is-error");
  if (tone) stopAllStatusEl.classList.add(`is-${tone}`);
}

function stopAllOutcomeMessage(outcome) {
  if (outcome.reason === "none-active") return { tone: "neutral", text: t("providers.stopAllNoneActive") };
  if (outcome.reason === "stopped") return { tone: "success", text: t("providers.stopAllSuccess") };
  // "partial-or-failed" : jamais un succes, un diagnostic par categorie
  // reelle (jamais fusionnes en un seul message vague).
  const parts = [];
  if (outcome.ownershipLost.length) parts.push(t("status.stopAllOwnershipLost", { agents: outcome.ownershipLost.join(", ") }));
  if (outcome.unconfirmed.length) parts.push(t("status.stopAllUnconfirmed", { agents: outcome.unconfirmed.join(", ") }));
  if (outcome.pending.length) parts.push(t("status.stopAllPending", { agents: outcome.pending.join(", ") }));
  if (outcome.stopErrors.length) {
    const detail = outcome.stopErrors.map((e) => `${e.provider}: ${e.error}`).join(" / ");
    parts.push(t("status.stopAllError", { detail }));
  }
  return { tone: "error", text: parts.join(" ") };
}

stopAllBtn.addEventListener("click", async () => {
  if (stopAllInFlight) return;
  stopAllInFlight = true;
  stopAllBtn.disabled = true;
  stopAllBtn.setAttribute("aria-busy", "true");
  stopAllBtnLabel.textContent = t("providers.stopAllBusy");
  setStopAllStatus("busy", t("providers.stopAllBusy"));
  try {
    const res = await fetch("/api/stop-all", { method: "POST" });
    const data = await res.json();
    const outcome = classifyStopAllOutcome(data);
    const message = stopAllOutcomeMessage(outcome);
    setStopAllStatus(message.tone, message.text);
  } catch (err) {
    setStopAllStatus("error", t("errors.serverConnection"));
  } finally {
    stopAllBtn.disabled = false;
    stopAllBtn.removeAttribute("aria-busy");
    stopAllBtnLabel.textContent = t("providers.stopAll");
    stopAllInFlight = false;
    // Actualise immediatement les etats Claude/Codex (auth, taches/agents
    // Equipe) plutot que d'attendre le prochain poll — succes ET echec :
    // meme apres un echec partiel, l'etat reel cote serveur a pu changer
    // (ex: un provider bien arrete pendant qu'un autre reste ownership_lost).
    refreshTeamState();
  }
});

async function refreshTeamState() {
  try {
    const res = await fetch("/api/team/state");
    const data = await res.json();
    if (data.ok) {
      latestTeamState = data;
      renderTeamState(data);
      // Historique des conversations (Etape 1) : seul point unique ou
      // latestTeamState.projectId peut avoir change — voir
      // syncChatForCurrentProject, qui ne fait rien si le projet est le meme
      // qu'au dernier appel (jamais une re-synchro a chaque poll).
      syncChatForCurrentProject();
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
    status.textContent = statusLabel(run.status);

    const goal = document.createElement("span");
    goal.className = "team-history-cell team-history-goal";
    goal.textContent = run.goal || t("history.noObjective");
    goal.title = run.goal || "";

    const date = document.createElement("span");
    date.className = "team-history-cell team-history-date";
    date.textContent = run.completedAt ? new Date(run.completedAt).toLocaleString(currentLocale()) : "—";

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
      t("history.agentCount", { n: run.agentCount }),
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

// --- Historique des orchestrations classiques (lecture seule) --------------
// Donnees reelles de GET /api/classic/history (orchestrator/classicHistory.js).
// Tout le texte venant du serveur est insere via textContent, jamais en HTML.
const classicHistorySection = document.getElementById("classicHistorySection");
const classicHistoryList = document.getElementById("classicHistoryList");
const classicHistoryDetail = document.getElementById("classicHistoryDetail");

async function refreshClassicHistory() {
  try {
    const res = await fetch("/api/classic/history");
    const data = await res.json();
    if (data.ok) renderClassicHistory(data.history);
  } catch (err) {
    // Pas grave : le prochain affichage de la vue reessaiera.
  }
}

function renderClassicHistory(history) {
  classicHistorySection.hidden = !history.length;
  classicHistoryList.innerHTML = "";
  for (const entry of history) {
    const row = document.createElement("div");
    row.className = "team-history-row";
    const status = document.createElement("span");
    status.className = `team-history-cell team-history-status status-${entry.status}`;
    status.textContent = statusLabel(entry.status);
    const goal = document.createElement("span");
    goal.className = "team-history-cell team-history-goal";
    goal.textContent = entry.goal || t("history.noObjective");
    goal.title = entry.goal || "";
    const date = document.createElement("span");
    date.className = "team-history-cell team-history-date";
    date.textContent = new Date(entry.endedAt || entry.startedAt).toLocaleString(currentLocale());
    const meta = document.createElement("span");
    meta.className = "team-history-meta";
    const duration = entry.endedAt ? Date.parse(entry.endedAt) - Date.parse(entry.startedAt) : null;
    meta.textContent = [
      t("history.classicRoles", { master: entry.master, slave: entry.slave }),
      t("history.classicSubtasks", { done: entry.subtasksDone, total: entry.subtaskCount }),
      duration !== null && duration >= 0 ? formatDuration(duration) : "—",
    ].join(" · ");
    row.append(status, goal, date, meta);
    row.addEventListener("click", () => showClassicHistoryDetail(entry.id));
    classicHistoryList.appendChild(row);
  }
}

async function showClassicHistoryDetail(id) {
  try {
    const res = await fetch(`/api/classic/history/${encodeURIComponent(id)}`);
    const data = await res.json();
    if (!data.ok) {
      showError(t("errors.historyDetailFailed"));
      return;
    }
    renderClassicHistoryDetail(data.entry);
  } catch (err) {
    showError(t("errors.serverConnection"));
  }
}

function renderClassicHistoryDetail(entry) {
  classicHistoryDetail.innerHTML = "";
  classicHistoryDetail.hidden = false;
  const title = document.createElement("h4");
  title.textContent = entry.goal || t("history.noObjective");
  classicHistoryDetail.appendChild(title);
  if (entry.projectRoot) {
    const root = document.createElement("div");
    root.className = "team-history-meta";
    root.textContent = entry.projectRoot;
    classicHistoryDetail.appendChild(root);
  }
  if (entry.error) {
    const err = document.createElement("div");
    err.className = "task-card-integration-message";
    err.textContent = entry.error;
    classicHistoryDetail.appendChild(err);
  }
  if (entry.subtasks && entry.subtasks.length) {
    const list = document.createElement("ol");
    for (const s of entry.subtasks) {
      const li = document.createElement("li");
      const who = s.assignee === "master" ? entry.master : entry.slave;
      const files = s.files && s.files.length ? ` — ${s.files.join(", ")}` : "";
      li.textContent = `[${statusLabel(s.status)}] (${who}) ${s.task}${files}`;
      list.appendChild(li);
    }
    classicHistoryDetail.appendChild(list);
  }
  if (entry.review) {
    const heading = document.createElement("h5");
    heading.textContent = t("history.classicReview");
    const pre = document.createElement("pre");
    pre.className = "classic-history-review";
    pre.textContent = entry.review;
    classicHistoryDetail.append(heading, pre);
  }
}


// --- GitHub (lecture seule) ---------------------------------------------------
// Donnees de GET /api/github/status (orchestrator/githubStatus.js). Tout texte
// venant de GitHub (titres de PR...) est insere via textContent ; les liens
// sont limites a https://github.com/ (filtres cote serveur) et s'ouvrent
// dans un nouvel onglet sans acces a cette page (noopener).
const githubStatusBody = document.getElementById("githubStatusBody");
const githubRefreshBtn = document.getElementById("githubRefreshBtn");
let githubStatusLoading = false;

async function refreshGithubStatus({ refresh = false } = {}) {
  if (!githubStatusBody || githubStatusLoading) return;
  githubStatusLoading = true;
  if (githubRefreshBtn) githubRefreshBtn.disabled = true;
  if (!githubStatusBody.childNodes.length || refresh) {
    githubStatusBody.textContent = t("github.loading");
  }
  try {
    const res = await fetch(`/api/github/status${refresh ? "?refresh=1" : ""}`);
    const data = await res.json();
    renderGithubStatus(data.ok ? data.status : { ok: false, code: data.code || "GH_FAILED" });
  } catch (err) {
    renderGithubStatus({ ok: false, code: "GH_FAILED" });
  } finally {
    githubStatusLoading = false;
    if (githubRefreshBtn) githubRefreshBtn.disabled = false;
  }
}

function githubLine(text, muted = false) {
  const div = document.createElement("div");
  if (muted) div.className = "github-status-muted";
  div.textContent = text;
  return div;
}

function githubLink(url, text) {
  if (!url || !/^https:\/\/github\.com\//.test(url)) return document.createTextNode(text);
  const a = document.createElement("a");
  a.href = url;
  a.target = "_blank";
  a.rel = "noopener noreferrer";
  a.textContent = text;
  return a;
}

function renderGithubStatus(status) {
  githubStatusBody.innerHTML = "";
  if (!status || !status.ok) {
    githubStatusBody.appendChild(githubLine(t(`github.err.${(status && status.code) || "GH_FAILED"}`), true));
    return;
  }
  githubStatusBody.appendChild(githubLine(status.branch ? t("github.branch", { branch: status.branch }) : t("github.detached")));
  githubStatusBody.appendChild(
    status.upstream && status.ahead !== null
      ? githubLine(t("github.sync", { ahead: status.ahead, behind: status.behind, upstream: status.upstream }))
      : githubLine(t("github.noUpstream"), true)
  );
  if (status.github) githubStatusBody.appendChild(githubLine(t("github.repo", { slug: status.github.slug })));

  const side = status.githubSide || {};
  if (!side.available) {
    githubStatusBody.appendChild(githubLine(t(`github.err.${side.code || "GH_FAILED"}`), true));
    return;
  }
  if (side.latestRun) {
    const run = side.latestRun;
    const state = run.status !== "completed" ? "pending" : run.conclusion === "success" ? "success" : "failure";
    const line = document.createElement("div");
    line.appendChild(githubLink(run.url, t("github.lastRun", { state: t(`github.checks.${state}`) })));
    githubStatusBody.appendChild(line);
  }
  const prs = side.pullRequests || [];
  githubStatusBody.appendChild(githubLine(prs.length ? t("github.openPrs", { n: prs.length }) : t("github.noPrs"), !prs.length));
  if (prs.length) {
    const list = document.createElement("ul");
    list.className = "github-pr-list";
    for (const pr of prs) {
      const li = document.createElement("li");
      li.appendChild(githubLink(pr.url, `#${pr.number} ${pr.title}`));
      li.appendChild(document.createTextNode(` — ${pr.branch} · ${t(`github.checks.${pr.checks}`)}${pr.draft ? " · draft" : ""}`));
      list.appendChild(li);
    }
    githubStatusBody.appendChild(list);
  }
}

if (githubRefreshBtn) githubRefreshBtn.addEventListener("click", () => refreshGithubStatus({ refresh: true }));


function formatDuration(ms) {
  const totalSeconds = Math.round(ms / 1000);
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  if (hours) return t("duration.hoursMinutes", { h: hours, m: minutes });
  if (minutes) return t("duration.minutesSeconds", { m: minutes, s: seconds });
  return t("duration.seconds", { s: seconds });
}

// Dernieres donnees reelles affichees (voir /api/team/history/:runId) :
// permet de re-rendre ce meme detail dans la nouvelle langue au changement,
// sans nouvel appel reseau (voir refreshDynamicTranslations plus haut).
let lastHistoryDetailData = null;

async function showTeamHistoryDetail(runId) {
  try {
    const res = await fetch(`/api/team/history/${runId}`);
    const data = await res.json();
    if (!data.ok) {
      showError(data.message || t("errors.historyDetailFailed"));
      return;
    }
    lastHistoryDetailData = data;
    renderTeamHistoryDetail(data);
  } catch (err) {
    showError(t("errors.serverConnection"));
  }
}

// --- Integration GitHub, brique 2 : publier un run "done" en Pull Request --
// 1. "Publier sur GitHub…" -> GET apercu (AUCUN effet : rien n'est pousse) ;
// 2. l'apercu montre base, branche creee, commits, titre ;
// 3. "Confirmer" -> POST avec le SHA vu (le serveur refuse si HEAD a bouge).
// Tout texte venant du serveur/Git est rendu via textContent.
function appendGithubPublish(run) {
  const box = document.createElement("div");
  box.className = "github-publish";
  teamHistoryDetail.appendChild(box);

  const showLink = (url) => {
    box.innerHTML = "";
    const line = document.createElement("div");
    line.textContent = t("github.publish.opened");
    line.appendChild(document.createTextNode(" "));
    line.appendChild(githubLink(url, url));
    box.appendChild(line);
  };
  if (run.githubPublication && run.githubPublication.url) {
    showLink(run.githubPublication.url);
    return;
  }

  const startBtn = document.createElement("button");
  startBtn.type = "button";
  startBtn.className = "btn-ghost btn-small";
  startBtn.textContent = t("github.publish.start");
  box.appendChild(startBtn);

  const errorLine = (code, message) => {
    const p = document.createElement("p");
    p.className = "task-card-integration-message";
    p.textContent = t(`github.publish.err.${code}`, null, t("github.publish.err.generic", { code })) + (message ? ` — ${message}` : "");
    return p;
  };

  startBtn.addEventListener("click", async () => {
    startBtn.disabled = true;
    let preview;
    try {
      const res = await fetch(`/api/github/publish/${encodeURIComponent(run.id)}/preview`);
      preview = await res.json();
    } catch (err) {
      showError(t("errors.serverConnection"));
      startBtn.disabled = false;
      return;
    }
    box.innerHTML = "";
    if (preview.ok && preview.alreadyPublished) return showLink(preview.url);
    if (!preview.ok) {
      box.appendChild(errorLine(preview.code || "generic"));
      return;
    }

    const summary = document.createElement("div");
    summary.className = "team-history-detail-meta";
    summary.textContent = t("github.publish.summary", {
      n: preview.commits.length,
      branch: preview.headBranch,
      base: preview.base,
      slug: preview.slug,
    });
    box.appendChild(summary);
    if (preview.behind) {
      const warn = document.createElement("div");
      warn.className = "task-card-integration-message";
      warn.textContent = t("github.publish.behind", { n: preview.behind, base: preview.base });
      box.appendChild(warn);
    }
    const title = document.createElement("div");
    title.textContent = t("github.publish.title", { title: preview.title });
    box.appendChild(title);
    const list = document.createElement("ul");
    list.className = "github-pr-list";
    for (const c of preview.commits) {
      const li = document.createElement("li");
      li.textContent = `${c.sha.slice(0, 7)} ${c.subject}`;
      list.appendChild(li);
    }
    box.appendChild(list);

    const actions = document.createElement("div");
    actions.className = "github-publish-actions";
    const confirmBtn = document.createElement("button");
    confirmBtn.type = "button";
    confirmBtn.className = "btn-primary btn-small";
    confirmBtn.textContent = t("github.publish.confirm", { n: preview.commits.length });
    const cancelBtn = document.createElement("button");
    cancelBtn.type = "button";
    cancelBtn.className = "btn-ghost btn-small";
    cancelBtn.textContent = t("github.publish.cancel");
    actions.append(confirmBtn, cancelBtn);
    box.appendChild(actions);

    cancelBtn.addEventListener("click", () => {
      box.remove();
      appendGithubPublish(run);
    });
    confirmBtn.addEventListener("click", async () => {
      confirmBtn.disabled = true;
      cancelBtn.disabled = true;
      confirmBtn.textContent = t("github.publish.running");
      try {
        const res = await fetch(`/api/github/publish/${encodeURIComponent(run.id)}`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ expectedHead: preview.head }),
        });
        const data = await res.json();
        if (data.ok && data.url) {
          run.githubPublication = { url: data.url };
          showLink(data.url);
          return;
        }
        actions.remove();
        box.appendChild(errorLine(data.code || "generic", data.message || (data.pushedBranch ? data.pushedBranch : "")));
      } catch (err) {
        showError(t("errors.serverConnection"));
        confirmBtn.disabled = false;
        cancelBtn.disabled = false;
      }
    });
  });
}

function renderTeamHistoryDetail({ run, agents, tasks, decisions, usage, remediationCycles }) {
  teamHistoryDetail.innerHTML = "";

  const header = document.createElement("h4");
  header.textContent = `${run.goal || t("history.noObjective")} — ${statusLabel(run.status)}`;
  teamHistoryDetail.appendChild(header);

  const meta = document.createElement("p");
  meta.className = "team-history-detail-meta";
  meta.textContent = t("history.detailMeta", {
    cycles: remediationCycles === null ? "—" : remediationCycles,
    started: run.startedAt ? new Date(run.startedAt).toLocaleString(currentLocale()) : "—",
    completed: run.completedAt ? new Date(run.completedAt).toLocaleString(currentLocale()) : "—",
  });
  teamHistoryDetail.appendChild(meta);

  // Nettoyage manuel des worktrees integres (run "done" uniquement) : le
  // serveur reverifie tout (integration, worktree propre, branche conservee).
  // "stopped" : run non reprenable, tout worktree encore present (le serveur
  // laisse Git refuser un worktree sale). failed/en revue : jamais (reprise
  // encore possible).
  const cleanable =
    (run.status === "done" && tasks.some((tk) => tk.worktreePath && !tk.worktreeRemovedAt && tk.integrationStatus === "integrated")) ||
    (run.status === "stopped" && tasks.some((tk) => tk.worktreePath && !tk.worktreeRemovedAt));
  if (cleanable) {
    const cleanupBtn = document.createElement("button");
    cleanupBtn.type = "button";
    cleanupBtn.className = "btn-ghost btn-small";
    cleanupBtn.textContent = t(run.status === "stopped" ? "history.cleanupWorktreesStopped" : "history.cleanupWorktrees");
    cleanupBtn.addEventListener("click", async () => {
      cleanupBtn.disabled = true;
      try {
        const res = await fetch(`/api/team/history/${encodeURIComponent(run.id)}/cleanup-worktrees`, { method: "POST" });
        const data = await res.json();
        if (!data.ok) {
          showError(data.message || t("errors.historyDetailFailed"));
          cleanupBtn.disabled = false;
          return;
        }
        cleanupBtn.textContent = t("history.cleanupWorktreesDone", { removed: data.removed, skipped: data.skipped });
      } catch (err) {
        showError(t("errors.serverConnection"));
        cleanupBtn.disabled = false;
      }
    });
    teamHistoryDetail.appendChild(cleanupBtn);
  }
  if (!cleanable && (run.status === "failed" || run.status === "needs_human_review") && tasks.some((tk) => tk.worktreePath && !tk.worktreeRemovedAt)) {
    const hint = document.createElement("p");
    hint.className = "team-history-detail-meta";
    hint.textContent = t("history.cleanupWorktreesBlocked");
    teamHistoryDetail.appendChild(hint);
  }

  // Integration GitHub, brique 2 : publier un run reussi en Pull Request.
  if (run.status === "done") appendGithubPublish(run);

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
  for (const historyTask of tasks) {
    const li = document.createElement("li");
    const depsText = historyTask.dependencies.length ? t("history.dependsOnCount", { n: historyTask.dependencies.length }) : "";
    li.textContent = `${historyTask.title} — ${statusLabel(historyTask.status)}${depsText}`;
    if (historyTask.result) {
      const resultLine = document.createElement("div");
      resultLine.className = "team-history-detail-task-result";
      resultLine.textContent = taskResultNotes(historyTask.result);
      li.appendChild(resultLine);
    }
    tasksList.appendChild(li);
  }
  teamHistoryDetail.appendChild(tasksList);

  const decisionsList = document.createElement("ul");
  decisionsList.className = "team-history-detail-decisions";
  for (const entry of decisions) {
    const li = document.createElement("li");
    const text = entry.type === "decision" ? entry.payload.message : (t(`events.${entry.type}`, null, entry.type));
    li.textContent = `${new Date(entry.time).toLocaleTimeString(currentLocale())} — ${text}`;
    decisionsList.appendChild(li);
  }
  teamHistoryDetail.appendChild(decisionsList);

  teamHistoryDetail.hidden = false;
}

// --- Reports V1 (lecture seule, voir orchestrator/reportService.js) --------
// Un Report = un run Team TERMINAL existant. Aucune mutation, aucun
// lancement d'agent ici : uniquement GET /api/reports et
// GET /api/reports/:runId. Chaque section n'affiche que des donnees
// reellement fournies par le DTO — "Non disponible" des qu'un champ est
// null/absent, jamais une valeur substituee (voir buildReportDTO).

let latestReports = [];
let currentReportDetail = null; // dernier Report affiche, pour rejouer le rendu au changement de langue sans nouvel appel reseau

const reportsListEl = document.getElementById("reportsList");
const reportsEmptyEl = document.getElementById("reportsEmpty");
const reportsDetailEl = document.getElementById("reportsDetail");
const reportsDetailContentEl = document.getElementById("reportsDetailContent");
const reportsCurrentProjectEl = document.getElementById("reportsCurrentProject");
const reportsCurrentProjectNameEl = document.getElementById("reportsCurrentProjectName");

function reportEl(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined && text !== null) node.textContent = text;
  return node;
}

function updateReportsCurrentProject() {
  if (currentProjectDir && !projectUnavailable) {
    reportsCurrentProjectNameEl.textContent = projectNameFromPathClient(currentProjectDir);
    reportsCurrentProjectEl.hidden = false;
  } else {
    reportsCurrentProjectEl.hidden = true;
  }
}

// Bascule list<->detail SANS toucher a reportsEmpty ici (renderReportsList
// est seul responsable de son etat, rejoue au retour a la liste).
function setReportsDetailVisible(visible) {
  reportsDetailEl.hidden = !visible;
  reportsListEl.hidden = visible;
  reportsEmptyEl.hidden = visible || latestReports.length > 0;
}

async function loadReports() {
  updateReportsCurrentProject();
  try {
    const res = await fetch("/api/reports");
    const data = await res.json();
    if (!data.ok) {
      showError(data.message || t("errors.serverConnection"));
      return;
    }
    latestReports = data.reports;
    currentReportDetail = null;
    setReportsDetailVisible(false);
    renderReportsList(latestReports);
  } catch (err) {
    showError(t("errors.serverConnection"));
  }
}

function reportTokensText(usageEntry) {
  return usageEntry.available ? `${fmt(usageEntry.tokens)} ${t("reports.tokensSuffix")}` : t("reports.notAvailable");
}

function renderReportsList(reports) {
  reportsListEl.innerHTML = "";
  reportsEmptyEl.hidden = reports.length > 0;
  reportsEmptyEl.textContent = t("reports.empty");

  for (const report of reports) {
    const card = document.createElement("button");
    card.type = "button";
    card.className = "report-card panel-card";
    card.addEventListener("click", () => showReportDetail(report.runId));

    const head = reportEl("div", "report-card-head");
    const goal = reportEl("span", "report-card-goal", report.goal || t("history.noObjective"));
    goal.title = report.goal || "";
    const status = reportEl("span", `team-run-status status-${report.status}`, statusLabel(report.status));
    head.append(goal, status);

    const meta = reportEl("div", "report-card-row");
    meta.append(
      reportEl("span", "report-card-date", report.completedAt ? new Date(report.completedAt).toLocaleString(currentLocale()) : "—"),
      reportEl("span", "report-card-duration", report.durationMs !== null ? formatDuration(report.durationMs) : t("reports.notAvailable"))
    );

    const stats = reportEl("div", "report-card-row");
    stats.append(
      reportEl("span", null, t("reports.tasksCount", { completed: report.tasks.completed, total: report.tasks.total })),
      reportEl("span", null, reportTokensText(report.usage.total))
    );

    card.append(head, meta, stats);
    reportsListEl.appendChild(card);
  }
}

async function showReportDetail(runId) {
  try {
    const res = await fetch(`/api/reports/${runId}`);
    const data = await res.json();
    if (!data.ok) {
      showError(data.message || t("errors.serverConnection"));
      return;
    }
    currentReportDetail = data.report;
    renderReportDetail(currentReportDetail);
    setReportsDetailVisible(true);
  } catch (err) {
    showError(t("errors.serverConnection"));
  }
}

document.getElementById("reportsDetailBackBtn").addEventListener("click", () => {
  currentReportDetail = null;
  setReportsDetailVisible(false);
});

function reportSection(titleKey) {
  const section = reportEl("section", "report-detail-section");
  section.appendChild(reportEl("h3", null, t(titleKey)));
  return section;
}

function renderReportSummary(report) {
  const section = reportSection("reports.section.summary");
  const goal = reportEl("p", "report-detail-goal", report.goal || t("history.noObjective"));
  const status = reportEl("span", `team-run-status status-${report.status}`, statusLabel(report.status));
  const head = reportEl("div", "report-detail-summary-head");
  head.append(goal, status);
  section.appendChild(head);

  const grid = reportEl("dl", "report-detail-summary-grid");
  const rows = [
    ["reports.field.startedAt", report.startedAt ? new Date(report.startedAt).toLocaleString(currentLocale()) : t("reports.notAvailable")],
    ["reports.field.completedAt", report.completedAt ? new Date(report.completedAt).toLocaleString(currentLocale()) : t("reports.notAvailable")],
    ["reports.field.duration", report.durationMs !== null ? formatDuration(report.durationMs) : t("reports.notAvailable")],
    ["reports.field.runId", report.runId],
  ];
  for (const [labelKey, value] of rows) {
    const dt = reportEl("dt", null, t(labelKey));
    const dd = reportEl("dd", null, value);
    if (labelKey === "reports.field.runId") dd.dir = "ltr";
    grid.append(dt, dd);
  }
  section.appendChild(grid);
  return section;
}

function renderReportTeam(report) {
  const section = reportSection("reports.section.team");
  if (!report.team.length) {
    section.appendChild(reportEl("p", "report-detail-empty", t("reports.notAvailable")));
    return section;
  }
  const list = reportEl("ul", "report-detail-list");
  for (const agent of report.team) {
    const li = reportEl("li", "report-team-row");
    li.appendChild(reportEl("span", "report-team-name", `${agent.name} — ${agent.role}`));
    li.appendChild(reportEl("span", "report-team-provider", agent.provider || t("reports.notAvailable")));
    if (agent.failoverEvents.length) {
      const note = agent.failoverEvents
        .map((f) => t("reports.failoverInline", { from: f.fromProvider, to: f.toProvider }))
        .join(" · ");
      li.appendChild(reportEl("span", "report-team-failover", note));
    }
    list.appendChild(li);
  }
  section.appendChild(list);
  return section;
}

function renderReportTasks(report) {
  const section = reportSection("reports.section.tasks");
  const counts = reportEl(
    "p",
    "report-detail-meta",
    t("reports.taskCounts", {
      total: report.tasks.total,
      completed: report.tasks.completed,
      failed: report.tasks.failed,
      blocked: report.tasks.blocked,
    })
  );
  section.appendChild(counts);

  const list = reportEl("ul", "report-detail-list");
  for (const item of report.tasks.items) {
    const li = reportEl("li", "report-task-row");
    const head = reportEl("div", "report-task-row-head");
    head.append(
      reportEl("span", "report-task-title", item.title),
      reportEl("span", `team-run-status status-${item.status}`, statusLabel(item.status))
    );
    li.appendChild(head);
    const metaParts = [];
    if (item.role) metaParts.push(item.role);
    if (item.provider) metaParts.push(item.provider);
    metaParts.push(item.dependencies.length ? t("history.dependsOnCount", { n: item.dependencies.length }) : t("reports.noDependencies"));
    li.appendChild(reportEl("span", "report-task-meta", metaParts.join(" · ")));
    list.appendChild(li);
  }
  section.appendChild(list);
  return section;
}

function renderReportQa(report) {
  const section = reportSection("reports.section.qa");

  if (!report.qa.tasks.length) {
    section.appendChild(reportEl("p", "report-detail-empty", t("reports.qaNoTasks")));
  } else {
    const list = reportEl("ul", "report-detail-list");
    for (const qaTask of report.qa.tasks) {
      const li = reportEl("li", "report-qa-row");
      const head = reportEl("div", "report-task-row-head");
      const verdictText = !qaTask.resultAvailable
        ? t("reports.notAvailable")
        : qaTask.passed
        ? t("status.passed")
        : t("status.failed");
      head.append(reportEl("span", "report-task-title", qaTask.title), reportEl("span", "report-qa-verdict", verdictText));
      li.appendChild(head);
      if (qaTask.checks === null) {
        li.appendChild(reportEl("span", "report-task-meta", t("reports.qaChecksNotAvailable")));
      } else if (qaTask.checks.length === 0) {
        li.appendChild(reportEl("span", "report-task-meta", t("reports.qaChecksEmpty")));
      } else {
        const checksLine = qaTask.checks
          .map((c) => `${c && c.label ? c.label : "?"} (${c && c.passed ? t("status.passed") : t("status.failed")})`)
          .join(" · ");
        li.appendChild(reportEl("span", "report-task-meta", checksLine));
      }
      if (qaTask.supersededByRemediation) {
        li.appendChild(reportEl("span", "report-task-meta report-superseded", t("reports.qaSuperseded")));
      }
      list.appendChild(li);
    }
    section.appendChild(list);
  }

  const humanReview = reportEl("div", "report-human-review");
  humanReview.appendChild(
    reportEl("p", "report-detail-meta", report.humanReview.required ? t("reports.humanReviewRequired") : t("reports.humanReviewNotRequired"))
  );
  if (report.humanReview.required) {
    humanReview.appendChild(reportEl("p", "report-detail-meta", report.humanReview.reason || t("reports.notAvailable")));
  }
  section.appendChild(humanReview);

  const remediation = reportEl(
    "p",
    "report-detail-meta",
    t("reports.remediationCycles", {
      n: report.remediation.cyclesUsed === null ? t("reports.notAvailable") : report.remediation.cyclesUsed,
    })
  );
  section.appendChild(remediation);

  return section;
}

function renderReportFailovers(report) {
  const section = reportSection("reports.section.failovers");
  if (!report.failovers.length) {
    const text = report.timelineMayBeIncomplete ? t("reports.noFailoversMaybeIncomplete") : t("reports.noFailovers");
    section.appendChild(reportEl("p", "report-detail-empty", text));
    return section;
  }
  const list = reportEl("ul", "report-detail-list");
  for (const fo of report.failovers) {
    const li = reportEl("li", "report-failover-row");
    li.appendChild(reportEl("span", null, t("reports.failoverLine", { from: fo.fromProvider, to: fo.toProvider, category: fo.category })));
    li.appendChild(reportEl("span", "report-task-meta", t("reports.failoverAttempt", { n: fo.attempt })));
    list.appendChild(li);
  }
  section.appendChild(list);
  return section;
}

function renderReportUsage(report) {
  const section = reportSection("reports.section.usage");
  const grid = reportEl("dl", "report-detail-summary-grid");
  const rows = [
    ["reports.field.claudeTokens", reportTokensText(report.usage.claude)],
    ["reports.field.codexTokens", reportTokensText(report.usage.codex)],
    ["reports.field.totalTokens", reportTokensText(report.usage.total)],
  ];
  for (const [labelKey, value] of rows) {
    grid.append(reportEl("dt", null, t(labelKey)), reportEl("dd", null, value));
  }
  section.appendChild(grid);
  section.appendChild(reportEl("p", "report-detail-note", t("reports.usageAttributionNote")));
  return section;
}

function renderReportTimeline(report) {
  const section = reportSection("reports.section.timeline");
  if (report.timelineMayBeIncomplete) {
    section.appendChild(reportEl("p", "report-detail-note report-timeline-warning", t("reports.timelineMayBeIncomplete")));
  }
  if (!report.timeline.length) {
    section.appendChild(reportEl("p", "report-detail-empty", t("reports.notAvailable")));
    return section;
  }
  const list = reportEl("ul", "report-detail-list report-timeline-list");
  for (const entry of report.timeline) {
    const li = reportEl("li", "report-timeline-row");
    li.appendChild(reportEl("span", "report-timeline-time", new Date(entry.time).toLocaleTimeString(currentLocale())));
    const label = entry.type === "decision" ? entry.message || t(`events.${entry.type}`, null, entry.type) : t(`events.${entry.type}`, null, entry.type);
    li.appendChild(reportEl("span", null, label));
    list.appendChild(li);
  }
  section.appendChild(list);
  return section;
}

function renderReportDetail(report) {
  reportsDetailContentEl.innerHTML = "";
  reportsDetailContentEl.append(
    renderReportSummary(report),
    renderReportTeam(report),
    renderReportTasks(report),
    renderReportQa(report),
    renderReportFailovers(report),
    renderReportUsage(report),
    renderReportTimeline(report)
  );
}

function renderTeamState(state) {
  const { run, agents, tasks, decisions } = state;
  const hasRun = !!run;
  teamViewSection.hidden = !hasRun;
  taskBoardSection.hidden = !hasRun;

  if (hasRun) {
    teamRunStatus.textContent = statusLabel(run.status);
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
      : t("run.reviewFallbackReason");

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
  teamEditTeamBtn.hidden = isEmpty;
  teamAutoTeamBtn.hidden = isEmpty;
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
  // teamAnalysisInFlight (voir sa declaration) : analyze() ne cree aucun
  // run, donc runLocksComposer seul ne protege pas une analyse de CET
  // onglet encore en vol au moment d'un rafraichissement (navigation,
  // evenement WS) -- jamais une reactivation prematuree du bouton pendant
  // que l'envoi en cours n'est pas termine.
  teamAnalyzeBtn.disabled = runLocksComposer || teamAnalysisInFlight;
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
    empty.textContent = t("team.noRunsYet");
    teamEmptyRecentRuns.appendChild(empty);
  } else {
    recentRuns.forEach((historyRun) => {
      const row = document.createElement("div");
      row.className = "overview-history-row";
      const goal = document.createElement("span");
      goal.className = "overview-history-goal";
      goal.textContent = historyRun.goal || t("history.noObjective");
      goal.title = historyRun.goal || "";
      const status = document.createElement("span");
      status.className = `badge ${badgeToneForStatus(historyRun.status)}`;
      status.textContent = statusLabel(historyRun.status);
      const date = document.createElement("span");
      date.className = "overview-history-date";
      date.textContent = historyRun.completedAt ? new Date(historyRun.completedAt).toLocaleDateString(currentLocale()) : "—";
      row.append(goal, status, date);
      teamEmptyRecentRuns.appendChild(row);
    });
  }

  teamEmptyRecentActivity.innerHTML = "";
  const recentDecisions = (state.decisions || []).slice(-6).reverse();
  if (!recentDecisions.length) {
    const empty = document.createElement("p");
    empty.className = "run-panel-empty";
    empty.textContent = t("team.noEventsYet");
    teamEmptyRecentActivity.appendChild(empty);
  } else {
    recentDecisions.forEach((entry) => {
      const row = document.createElement("div");
      row.className = "run-panel-activity-item";
      row.innerHTML = icon(ACTIVITY_ICONS[entry.type] || "activity", "icon-sm");
      const body = document.createElement("div");
      const text = document.createElement("div");
      text.className = "run-panel-activity-text";
      text.textContent = entry.type === "decision" ? entry.payload.message : teamEventLabel(entry.type);
      const time = document.createElement("div");
      time.className = "run-panel-activity-time";
      time.textContent = new Date(entry.time).toLocaleTimeString(currentLocale());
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
// Libelle du groupe-jour d'un timestamp (regroupement PUREMENT visuel — voir
// buildTimelineItems ci-dessous : n'affecte JAMAIS l'ordre des entrees,
// seulement l'insertion d'un en-tete ENTRE deux entrees deja dans l'ordre
// fourni par l'appelant). "Aujourd'hui"/"Hier" compares sur le debut de
// journee LOCALE (pas UTC, pas un simple delta de 24h qui glisserait au fil
// de la journee) ; toute autre date retombe sur un format localise standard.
function timelineDayGroupLabel(time) {
  const d = new Date(time);
  const now = new Date();
  const startOfDay = (date) => new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();
  const diffDays = Math.round((startOfDay(now) - startOfDay(d)) / 86400000);
  if (diffDays === 0) return t("timeline.todayGroup");
  if (diffDays === 1) return t("timeline.yesterdayGroup");
  return d.toLocaleDateString(currentLocale());
}

// HIST-V1D : `alreadyOrdered` (defaut false, comportement INCHANGE pour
// Activity/Run Panel) — l'API GET /api/projects/:projectId/timeline (V1C)
// fournit deja les evenements les plus recents en premier, dans l'ordre
// physique/d'insertion du journal (jamais un tri sur `time`, voir HIST-V1C
// FINAL DESIGN section "ordre") : quand `alreadyOrdered` est vrai, cette
// fonction ne doit JAMAIS re-trier ni re-inverser cet ordre deja correct —
// seul le cas historique (decisions.js brut, oldest-first, voir
// getState().decisions) continue a etre tronque/inverse comme avant.
// `groupByDay` insere un `.timeline-group-header` ENTRE deux entrees dont le
// jour local differe — jamais un reordonnancement, seulement une insertion
// dans la sequence deja fixee par `list`.
function buildTimelineItems(container, decisions, { limit, emptyText, showTag, alreadyOrdered, groupByDay } = {}) {
  container.innerHTML = "";
  const list = alreadyOrdered ? decisions : (limit ? decisions.slice(-limit) : decisions).slice().reverse();
  if (!list.length) {
    const empty = document.createElement("p");
    empty.className = "timeline-empty";
    empty.textContent = emptyText || t("team.noEventsYet");
    container.appendChild(empty);
    return;
  }
  let lastDayKey = null;
  list.forEach((entry) => {
    if (groupByDay) {
      const dayKey = new Date(entry.time).toDateString();
      if (dayKey !== lastDayKey) {
        lastDayKey = dayKey;
        const header = document.createElement("div");
        header.className = "timeline-group-header";
        header.textContent = timelineDayGroupLabel(entry.time);
        container.appendChild(header);
      }
    }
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
    // kindLabel (public/timelineHelpers.js) generalise teamEventLabel()/
    // decisionCategoryLabel() avec un `translate` injecte — memes cles i18n,
    // meme repli sur le kind/categorie technique brut si aucune traduction
    // n'existe (voir test/timelineHelpers.test.js), jamais un evenement masque.
    label.textContent = kindLabel(entry.type, entry.payload && entry.payload.category, t);
    const time = document.createElement("span");
    time.className = "timeline-time";
    time.textContent = new Date(entry.time).toLocaleString(currentLocale());
    top.append(label, time);
    body.appendChild(top);

    const detail = document.createElement("div");
    detail.className = "timeline-detail";
    detail.textContent = entry.type === "decision" ? entry.payload.message : "";
    if (detail.textContent) body.appendChild(detail);

    if (showTag) {
      const tag = document.createElement("span");
      tag.className = "timeline-tag";
      tag.textContent = t(`severity.${severity}`, null, severity.replace("-", " "));
      body.appendChild(tag);
    }

    item.append(iconWrap, body);
    container.appendChild(item);
  });
}

function renderActivityTeamTimeline(decisions) {
  buildTimelineItems(activityTeamTimeline, decisions, { emptyText: t("activity.noTeamRuns"), showTag: true });
}

// --- TIMELINE (HIST-V1D) -----------------------------------------------
// Page de premier niveau (groupe Monitoring, entre History et Reports) :
// journal complet des evenements d'UN projet EXPLICITE — via GET
// /api/projects (selecteur) puis GET /api/projects/:projectId/timeline
// (HIST-V1C, aucune route nouvelle). A la difference d'Activity/History,
// jamais borne au projet actif : le selecteur de projet ci-dessous ne fait
// JAMAIS POST /api/config (voir initWorkspacePicker plus haut, entierement
// distinct) — changer le projet consulte ici ne modifie jamais le Workspace
// actif de l'application.
//
// Logique pure (construction d'URL, detection de reset de requete, forme du
// selecteur, etat d'affichage, repli i18n) deplacee dans
// public/timelineHelpers.js — testee independamment du DOM (voir
// test/timelineHelpers.test.js) ; tout ce qui reste ici est de l'orchestration
// DOM/fetch qui appelle ces fonctions pures.

const timelineProjectPickerTrigger = document.getElementById("timelineProjectPickerTrigger");
const timelineProjectPickerCurrent = document.getElementById("timelineProjectPickerCurrent");
const timelineProjectPickerUnreachableIcon = document.getElementById("timelineProjectPickerUnreachableIcon");
const timelineProjectPickerMenu = document.getElementById("timelineProjectPickerMenu");
const timelineProjectPickerEmpty = document.getElementById("timelineProjectPickerEmpty");
const timelineKindFilterEl = document.getElementById("timelineKindFilter");
const timelineKindFilterFieldEl = document.getElementById("timelineKindFilterField");
const timelineKindSuggestionsEl = document.getElementById("timelineKindSuggestions");
const timelineRetentionWarningEl = document.getElementById("timelineRetentionWarning");
const timelineSourceWarningEl = document.getElementById("timelineSourceWarning");
const timelineAllProgressiveNoticeEl = document.getElementById("timelineAllProgressiveNotice");
const timelineLoadingEl = document.getElementById("timelineLoading");
const timelineEmptyEl = document.getElementById("timelineEmpty");
const timelineListEl = document.getElementById("timelineList");
const timelineLoadMoreBtn = document.getElementById("timelineLoadMoreBtn");
const timelineModeTabsEl = document.getElementById("timelineModeTabs");
const timelineTabpanelEl = document.getElementById("timelineTabpanel");

let timelineProjects = []; // forme normalisee (voir projectOptionsFromApiResponse), jamais `path`
let timelineSelectedProjectId = null;
let timelineSelectedKind = ""; // "" = Tous
let timelineKindSuggestionSet = new Set();
let timelineEvents = []; // accumules au fil des pages POUR LA REQUETE COURANTE
let timelinePageInfo = { nextCursor: null, hasMore: false, limit: 50 };
let timelineRetentionEvictedCount = 0;
let timelineLoading = false;
let timelineLoadingMore = false;
let timelineError = null;

// HIST-V2D — mode selectionne (Tous / Jalons / Événements, voir
// public/timelineHelpers.js:TIMELINE_MODES). "events" par defaut : PRESERVE
// le comportement V1D des l'entree sur la page, jamais un mode different par
// defaut qui changerait ce que voit un utilisateur n'ayant jamais touche au
// selecteur. Changer de MODE seul n'est JAMAIS un isTimelineResetChange —
// voir setTimelineMode plus bas : aucune donnee deja chargee (events OU
// milestones) n'est jamais invalidee par un simple changement de mode.
let timelineMode = "events";

// HIST-V2D — cache milestones du projet Timeline COURANT uniquement (jamais
// multi-projets, voir HIST-V2D DESIGN section 13) : charge au plus UNE fois
// par projet (voir ensureTimelineMilestonesLoaded), reutilise tel quel entre
// Jalons/Tous, jamais retrie cote client (voir
// timelineHelpers.js:timelineMilestonesRenderOrder — l'ordre ASC de V2B,
// "naissance du projet -> aujourd'hui", reste EXACTEMENT celui recu).
let timelineMilestones = [];
let timelineMilestonesLoaded = false;
let timelineMilestonesLoading = false;
let timelineMilestonesError = null;

// HIST-V1D FINAL DESIGN section 4 (protection anti-course) : incremente
// pour CHAQUE nouvelle requete de fond (reset projet/kind, y compris
// implicitement via "Charger plus" qui capture la valeur courante) ; une
// reponse dont le jeton capture ne correspond plus a la valeur ACTUELLE au
// moment ou elle arrive est ignoree integralement — jamais rendue, jamais
// fusionnee dans l'etat courant. Un changement de LANGUE n'incremente
// jamais ce jeton (voir onLanguageChange plus bas) : la donnee demandee ne
// depend pas de la langue, seule sa presentation en depend.
let timelineRequestToken = 0;

// HIST-V1D POST-CLOSE FIX : autorite de fraicheur DEDIEE et UNIQUE pour
// toute ecriture de timelineProjects — partagee par loadTimelineProjects()
// ET refreshTimelineProjectsAfterWorkspaceSwitch() (voir plus bas).
// Deliberement SEPAREE de timelineRequestToken : deux compteurs
// independants protegeant le meme tableau permettaient a une reponse
// /api/projects plus ancienne (issue de l'une des deux fonctions) d'ecraser
// une reponse plus recente issue de l'autre, meme si timelineRequestToken
// lui-meme n'avait pas change entre les deux (voir revue HIST-V1D
// POST-CLOSE FIX — scenario A/B). timelineRequestToken garde son role
// inchange : autorite de la SESSION de page (reset projet/kind,
// preselection), pas de l'ecriture de ce tableau.
let timelineProjectsFetchSeq = 0;

// Appelee a chaque entree sur la page (voir le gestionnaire de clic sidebar
// plus haut) — meme principe que refreshTeamHistory()/loadReports() : un
// rafraichissement complet a chaque ouverture, jamais un etat qui resterait
// perime silencieusement.
async function initTimelineView() {
  // HIST-V1D-FIX1 : entrer sur la page est, tout comme un changement de
  // projet/kind, une nouvelle "session" logique Timeline — reutilise le
  // MEME jeton que fetchTimelinePage (jamais une seconde autorite de
  // fraicheur parallele) : incrementer ici invalide deja tout appel de
  // loadTimelineProjects()/fetchTimelinePage() en vol issu d'une entree
  // precedente sur cette page, exactement comme un changement de
  // projet/kind invalide deja une requete Timeline en vol (voir
  // startTimelineQuery ci-dessous).
  timelineRequestToken++;
  const myToken = timelineRequestToken;
  timelineSelectedProjectId = null;
  timelineSelectedKind = "";
  if (timelineKindFilterEl) timelineKindFilterEl.value = "";
  timelineKindSuggestionSet = new Set();
  renderTimelineKindSuggestions();
  timelineEvents = [];
  timelinePageInfo = { nextCursor: null, hasMore: false, limit: 50 };
  timelineRetentionEvictedCount = 0;
  timelineError = null;
  // HIST-V2D : mode initial = "events", pour PRESERVER le comportement V1D
  // par defaut a chaque nouvelle entree sur la page (meme philosophie que le
  // reset complet ci-dessus, deja applique a tout le reste de l'etat) —
  // jamais un mode different qui persisterait silencieusement d'une session
  // de page a l'autre. Milestones egalement invalidees : nouvelle session
  // logique Timeline, jamais des donnees d'un projet precedent.
  timelineMode = "events";
  timelineMilestones = [];
  timelineMilestonesLoaded = false;
  timelineMilestonesLoading = false;
  timelineMilestonesError = null;
  renderTimelineModeTabs();
  closeTimelineProjectMenu(false);
  renderTimelineProjectPicker();
  renderTimelineFilterVisibility();
  renderTimelineContent();
  await loadTimelineProjects(myToken);
}

// HIST-V1D-FIX1 : `myToken` capture la valeur de timelineRequestToken au
// moment ou CET appel a demarre (voir initTimelineView ci-dessus). Une
// initialisation Timeline plus recente (nouvelle entree sur la page, ou
// une selection/changement de kind survenu entre-temps, qui incrementent
// tous deja ce meme jeton) rend cet appel perime — verifie AVANT toute
// mutation de timelineProjects/du selecteur/de la preselection, jamais
// apres coup : un appel perime ne doit JAMAIS ecraser un etat plus recent,
// meme partiellement (voir la revue independante HIST-V1D, finding
// "loadTimelineProjects non protege").
async function loadTimelineProjects(myToken) {
  if (timelineProjectPickerTrigger) timelineProjectPickerTrigger.disabled = true;
  // HIST-V1D POST-CLOSE FIX : myFetchSeq (timelineProjectsFetchSeq, voir plus
  // haut) protege specifiquement l'ecriture de timelineProjects, partagee
  // avec refreshTimelineProjectsAfterWorkspaceSwitch() — myToken reste
  // verifie plus bas, mais uniquement pour la session de page (rendu +
  // preselection), jamais plus pour cette ecriture.
  const myFetchSeq = ++timelineProjectsFetchSeq;
  let activeProjectId = null;
  try {
    const [projectsRes, stateRes] = await Promise.all([fetch("/api/projects"), fetch("/api/team/state")]);
    const projectsData = await projectsRes.json();
    if (!projectsData.ok) throw new Error(projectsData.message || "projects failed");
    const stateData = await stateRes.json();
    if (myFetchSeq !== timelineProjectsFetchSeq) return; // reponse perimee (fetch /api/projects plus recent deja applique) : jamais appliquee
    timelineProjects = projectOptionsFromApiResponse(projectsData.projects);
    if (stateData.ok) activeProjectId = stateData.projectId || null;
  } catch (err) {
    if (myFetchSeq !== timelineProjectsFetchSeq) return; // reponse (ou echec) perime(e) : jamais applique(e)
    timelineProjects = [];
    showError(t("errors.projectsFailed"));
  } finally {
    if (timelineProjectPickerTrigger) timelineProjectPickerTrigger.disabled = false;
  }
  if (myToken !== timelineRequestToken) return; // session de page perimee entre-temps : jamais de rendu/preselection
  renderTimelineProjectMenu();

  // Preselection du projet ACTIF s'il figure dans la liste (voir HIST-V1D
  // FINAL DESIGN section 3) — sinon on laisse l'utilisateur choisir, jamais
  // d'appel Timeline avec un projectId devine/absent.
  if (activeProjectId && timelineProjects.some((p) => p.projectId === activeProjectId)) {
    selectTimelineProject(activeProjectId);
  } else {
    renderTimelineProjectPicker();
    renderTimelineEvents();
  }
}

// HIST-V1D POST-CLOSE FIX : reagit au broadcast WS "config" (changement de
// workspace actif, voir case "config" plus bas dans le handler WS) quand
// Timeline est deja ouverte — sans quoi le picker restait fige sur la liste
// chargee a la derniere entree sur la page (voir diagnostic POST-V1D
// PROJECT REGISTRY). Ne rafraichit QUE le menu des projets disponibles :
// ne touche JAMAIS timelineSelectedProjectId/timelineSelectedKind/
// timelineEvents/timelinePageInfo/timelineRequestToken — un changement de
// workspace ailleurs dans l'appli ne doit jamais faire basculer
// silencieusement ce que l'utilisateur consulte ici, ni interrompre un
// "Charger plus" ou un filtre kind en cours (timelineRequestToken n'est ni
// lu ni ecrit ici, donc totalement insensible a cette fonction). Jamais de
// POST /api/config depuis Timeline.
//
// Partage timelineProjectsFetchSeq (voir plus haut) avec
// loadTimelineProjects() : SEULE autorite de fraicheur pour toute ecriture
// de timelineProjects — deux compteurs independants permettaient a une
// reponse plus ancienne d'ecraser une reponse plus recente issue de
// l'autre fonction (voir revue HIST-V1D POST-CLOSE FIX).
async function refreshTimelineProjectsAfterWorkspaceSwitch() {
  if (currentView !== "timeline") return;
  const myFetchSeq = ++timelineProjectsFetchSeq;
  try {
    const res = await fetch("/api/projects");
    const data = await res.json();
    if (myFetchSeq !== timelineProjectsFetchSeq) return; // reponse perimee : jamais appliquee
    if (!data.ok) throw new Error(data.message || "projects failed");
    timelineProjects = projectOptionsFromApiResponse(data.projects);
  } catch (err) {
    if (myFetchSeq !== timelineProjectsFetchSeq) return; // reponse (ou echec) perime(e) : jamais applique(e)
    // Echec silencieux : rafraichissement passif d'un picker deja
    // fonctionnel — l'ancienne liste reste affichee telle quelle, jamais
    // videe ni signalee par un toast (contrairement a l'echec initial de
    // loadTimelineProjects, qui lui communique une absence totale de
    // donnees a l'entree sur la page).
    return;
  }
  renderTimelineProjectMenu();
  renderTimelineProjectPicker();
}

function renderTimelineProjectMenu() {
  if (!timelineProjectPickerMenu) return;
  timelineProjectPickerMenu.innerHTML = "";
  if (timelineProjectPickerEmpty) timelineProjectPickerEmpty.hidden = timelineProjects.length > 0;
  timelineProjects.forEach((p) => {
    const li = document.createElement("li");
    li.className = "timeline-project-picker-item";
    li.setAttribute("role", "option");
    li.tabIndex = -1;
    li.dataset.projectId = p.projectId;
    li.setAttribute("aria-selected", String(p.projectId === timelineSelectedProjectId));
    const label = document.createElement("span");
    label.className = "timeline-project-picker-item-label";
    label.textContent = p.displayName || p.projectId;
    li.appendChild(label);
    if (!p.reachable) {
      const warn = document.createElement("span");
      warn.className = "timeline-project-picker-unreachable";
      warn.innerHTML = icon("alert-triangle", "icon-sm");
      warn.title = t("timeline.projectUnreachableHint");
      li.appendChild(warn);
    }
    timelineProjectPickerMenu.appendChild(li);
  });
}

// Reflete la selection courante sur le trigger (jamais `path`, voir
// projectOptionsFromApiResponse) + sur les options deja rendues du menu.
function renderTimelineProjectPicker() {
  if (!timelineProjectPickerCurrent) return;
  const selected = timelineProjects.find((p) => p.projectId === timelineSelectedProjectId);
  if (selected) {
    timelineProjectPickerCurrent.textContent = selected.displayName || selected.projectId;
    if (timelineProjectPickerUnreachableIcon) timelineProjectPickerUnreachableIcon.hidden = !!selected.reachable;
  } else {
    timelineProjectPickerCurrent.textContent = t("timeline.selectProject");
    if (timelineProjectPickerUnreachableIcon) timelineProjectPickerUnreachableIcon.hidden = true;
  }
  if (timelineProjectPickerMenu) {
    Array.from(timelineProjectPickerMenu.querySelectorAll(".timeline-project-picker-item")).forEach((li) => {
      li.setAttribute("aria-selected", String(li.dataset.projectId === timelineSelectedProjectId));
    });
  }
}

function openTimelineProjectMenu() {
  if (!timelineProjectPickerMenu || !timelineProjects.length) return;
  timelineProjectPickerMenu.hidden = false;
  timelineProjectPickerTrigger.setAttribute("aria-expanded", "true");
  timelineProjectPickerTrigger.classList.add("is-open");
  const items = Array.from(timelineProjectPickerMenu.querySelectorAll(".timeline-project-picker-item"));
  const active = items.find((el) => el.dataset.projectId === timelineSelectedProjectId) || items[0];
  if (active) active.focus();
  document.addEventListener("click", onTimelineProjectPickerOutsideClick, true);
}
function closeTimelineProjectMenu(refocusTrigger) {
  if (!timelineProjectPickerMenu || timelineProjectPickerMenu.hidden) return;
  timelineProjectPickerMenu.hidden = true;
  timelineProjectPickerTrigger.setAttribute("aria-expanded", "false");
  timelineProjectPickerTrigger.classList.remove("is-open");
  document.removeEventListener("click", onTimelineProjectPickerOutsideClick, true);
  if (refocusTrigger) timelineProjectPickerTrigger.focus();
}
function onTimelineProjectPickerOutsideClick(evt) {
  if (!timelineProjectPickerMenu.contains(evt.target) && evt.target !== timelineProjectPickerTrigger) closeTimelineProjectMenu(false);
}

// Selection reelle — JAMAIS un POST /api/config ici (voir l'entete de
// section) : ne touche que l'etat local de cette page. Changement de
// projet => reset complet (kind, suggestions, cursor, events), voir HIST-V1D
// FINAL DESIGN section 1/5.
function selectTimelineProject(projectId) {
  closeTimelineProjectMenu(true);
  // isTimelineResetChange (public/timelineHelpers.js) est l'autorite UNIQUE
  // pour decider si projet/kind different exige un reset — meme fonction
  // pure testee independamment (voir test/timelineHelpers.test.js), jamais
  // une deuxieme comparaison qui pourrait diverger.
  const isReset = isTimelineResetChange(
    { projectId: timelineSelectedProjectId, kind: timelineSelectedKind },
    { projectId, kind: timelineSelectedKind }
  );
  if (!isReset) return; // meme projet re-selectionne : rien a faire
  timelineSelectedProjectId = projectId;
  timelineSelectedKind = "";
  if (timelineKindFilterEl) timelineKindFilterEl.value = "";
  timelineKindSuggestionSet = new Set();
  renderTimelineKindSuggestions();
  renderTimelineProjectPicker();
  // HIST-V2D : un changement de PROJET invalide toujours milestones (events
  // deja invalides ci-dessous par startTimelineQuery) — jamais un changement
  // de kind seul (voir le handler timelineKindFilterEl plus bas, qui passe
  // `false`) : le filtre kind n'a aucun sens pour les milestones (HIST-V2D
  // DESIGN section 7), les invalider sur un simple changement de kind serait
  // un refetch reseau inutile pour une donnee que ce filtre ne touche pas.
  startTimelineQuery(true);
}

if (timelineProjectPickerTrigger) {
  timelineProjectPickerTrigger.addEventListener("click", () => {
    if (timelineProjectPickerMenu.hidden) openTimelineProjectMenu();
    else closeTimelineProjectMenu(false);
  });
  timelineProjectPickerTrigger.addEventListener("keydown", (evt) => {
    if (evt.key === "ArrowDown" || evt.key === "ArrowUp" || evt.key === "Enter" || evt.key === " ") {
      evt.preventDefault();
      openTimelineProjectMenu();
    } else if (evt.key === "Escape") {
      closeTimelineProjectMenu(false);
    }
  });
}
if (timelineProjectPickerMenu) {
  timelineProjectPickerMenu.addEventListener("click", (evt) => {
    const item = evt.target.closest(".timeline-project-picker-item");
    if (item) selectTimelineProject(item.dataset.projectId);
  });
  timelineProjectPickerMenu.addEventListener("keydown", (evt) => {
    const items = Array.from(timelineProjectPickerMenu.querySelectorAll(".timeline-project-picker-item"));
    const index = items.indexOf(document.activeElement);
    if (evt.key === "Enter" || evt.key === " ") {
      if (index === -1) return;
      evt.preventDefault();
      selectTimelineProject(items[index].dataset.projectId);
    } else if (evt.key === "Escape") {
      evt.preventDefault();
      closeTimelineProjectMenu(true);
    } else if (evt.key === "ArrowDown") {
      evt.preventDefault();
      const next = items[index + 1] || items[0];
      if (next) next.focus();
    } else if (evt.key === "ArrowUp") {
      evt.preventDefault();
      const prev = items[index - 1] || items[items.length - 1];
      if (prev) prev.focus();
    } else if (evt.key === "Home") {
      evt.preventDefault();
      if (items[0]) items[0].focus();
    } else if (evt.key === "End") {
      evt.preventDefault();
      if (items[items.length - 1]) items[items.length - 1].focus();
    } else if (evt.key === "Tab") {
      closeTimelineProjectMenu(false);
    }
  });
}

function renderTimelineKindSuggestions() {
  if (!timelineKindSuggestionsEl) return;
  timelineKindSuggestionsEl.innerHTML = "";
  Array.from(timelineKindSuggestionSet)
    .sort()
    .forEach((k) => {
      const opt = document.createElement("option");
      opt.value = k;
      timelineKindSuggestionsEl.appendChild(opt);
    });
}

// "change" (pas "input") : evite une requete par frappe sur un champ texte
// libre — se declenche a la perte de focus, a Entree, ou a la selection
// d'une suggestion <datalist> (voir HIST-V1D FINAL DESIGN section 1 : le
// filtre accepte TOUJOURS n'importe quelle valeur tapee, les suggestions ne
// sont jamais une contrainte).
if (timelineKindFilterEl) {
  timelineKindFilterEl.addEventListener("change", () => {
    const value = timelineKindFilterEl.value.trim();
    const isReset = isTimelineResetChange(
      { projectId: timelineSelectedProjectId, kind: timelineSelectedKind },
      { projectId: timelineSelectedProjectId, kind: value }
    );
    if (!isReset) return;
    timelineSelectedKind = value;
    // HIST-V2D : un changement de KIND seul ne touche JAMAIS milestones (le
    // filtre kind n'a pas de sens pour elles, voir DESIGN section 7) —
    // `false` ici, contrairement a selectTimelineProject ci-dessus.
    startTimelineQuery(false);
  });
}

// Nouvelle requete de fond (reset) : projet ou filtre kind different de la
// requete precedente — jamais utilisee pour "Charger plus" (voir
// loadMoreTimeline ci-dessous, qui ne fait JAMAIS repartir de zero).
// HIST-V2D : `resetMilestones` distingue un changement de PROJET (true —
// milestones invalidees, elles appartiennent a un projet different) d'un
// changement de KIND seul (false — milestones inchangees, ce filtre ne les
// concerne jamais). events/cursor/pageInfo sont TOUJOURS reinitialises dans
// les deux cas (comportement V1D inchange).
function startTimelineQuery(resetMilestones) {
  timelineRequestToken++;
  const myToken = timelineRequestToken;
  timelineEvents = [];
  timelinePageInfo = { nextCursor: null, hasMore: false, limit: 50 };
  timelineRetentionEvictedCount = 0;
  timelineError = null;
  timelineLoading = true;
  if (resetMilestones) {
    timelineMilestones = [];
    timelineMilestonesLoaded = false;
    timelineMilestonesLoading = false;
    timelineMilestonesError = null;
  }
  renderTimelineContent();
  fetchTimelinePage(myToken, undefined);
  // Milestones : jamais fetchees en mode Evenements (HIST-V2D DESIGN "Mode
  // switching/cache" — economie reseau tant que l'utilisateur ne demande
  // jamais Jalons/Tous). ensureTimelineMilestonesLoaded reste idempotent :
  // no-op si deja chargees/en vol/en erreur pour ce projet.
  if (timelineMode !== "events") ensureTimelineMilestonesLoaded(myToken);
}

// "Charger plus" : continuation de la MEME requete logique — ne modifie que
// le cursor (voir HIST-V1D FINAL DESIGN section 6), projet/kind identiques,
// jamais reinitialises. Garde anti-double-clic SEPAREE du jeton de requete
// (voir section 4) : deux clics rapides sur CE bouton ne sont pas une course
// entre deux CIBLES differentes, juste un doublon a empecher a la source.
function loadMoreTimeline() {
  if (timelineLoadingMore || !timelinePageInfo.hasMore) return;
  timelineLoadingMore = true;
  if (timelineLoadMoreBtn) timelineLoadMoreBtn.disabled = true;
  const myToken = timelineRequestToken; // capture la valeur COURANTE, jamais incrementee ici
  fetchTimelinePage(myToken, timelinePageInfo.nextCursor).finally(() => {
    timelineLoadingMore = false;
    if (timelineLoadMoreBtn) timelineLoadMoreBtn.disabled = false;
  });
}
if (timelineLoadMoreBtn) timelineLoadMoreBtn.addEventListener("click", loadMoreTimeline);

async function fetchTimelinePage(myToken, cursor) {
  const projectId = timelineSelectedProjectId;
  const kind = timelineSelectedKind;
  try {
    const url = buildTimelineUrl(projectId, { cursor, kind: kind || undefined, limit: timelinePageInfo.limit });
    const res = await fetch(url);
    const data = await res.json();
    // Reponse perimee (une selection/filtre plus recent est deja parti) :
    // jamais rendue, jamais fusionnee — voir HIST-V1D FINAL DESIGN section 4.
    // HIST-V2D : isTimelineResponseStale (public/timelineHelpers.js) reste le
    // MEME point de decision reutilise par ensureTimelineMilestonesLoaded
    // ci-dessous — comportement identique a l'ancien `!==` inline (V1D),
    // seulement factorise pour rester prouvable par mutation test.
    if (isTimelineResponseStale(myToken, timelineRequestToken)) return;
    if (!data.ok) {
      timelineError = data.code || "error";
      timelineLoading = false;
      renderTimelineContent();
      showError(data.message || t("errors.timelineFailed"));
      return;
    }
    timelineEvents = timelineEvents.concat(data.events);
    timelinePageInfo = data.pageInfo;
    timelineRetentionEvictedCount = (data.retention && data.retention.evictedCount) || 0;
    data.events.forEach((e) => {
      const suggestion = e.kind === "decision" ? e.category : e.kind;
      if (suggestion) timelineKindSuggestionSet.add(suggestion);
    });
    renderTimelineKindSuggestions();
    timelineError = null;
    timelineLoading = false;
    renderTimelineContent();
  } catch (err) {
    if (isTimelineResponseStale(myToken, timelineRequestToken)) return;
    timelineError = "network";
    timelineLoading = false;
    renderTimelineContent();
    showError(t("errors.timelineFailed"));
  }
}

// HIST-V2D — charge les milestones du projet Timeline COURANT, UNE SEULE
// FOIS (voir timelineMilestonesLoaded/timelineMilestonesError ci-dessus,
// DESIGN "Mode switching/cache" : jamais reessaye automatiquement apres une
// erreur, jamais reessaye si deja en vol ou deja charge). Reutilise
// EXACTEMENT timelineRequestToken (JAMAIS un second jeton dedie) : une
// reponse tardive du projet A, arrivant apres un changement de projet vers
// B, est rejetee par la MEME comparaison que fetchTimelinePage ci-dessus —
// symetrie deliberee avec la protection anti-course V1D deja en place.
async function ensureTimelineMilestonesLoaded(myToken) {
  if (timelineMilestonesLoaded || timelineMilestonesLoading || timelineMilestonesError) return;
  const projectId = timelineSelectedProjectId;
  if (!projectId) return;
  timelineMilestonesLoading = true;
  renderTimelineContent();
  try {
    const res = await fetch(`/api/projects/${encodeURIComponent(projectId)}/milestones`);
    const data = await res.json();
    // Reponse perimee (changement de projet/kind entre-temps) : jamais
    // appliquee — MEME primitive isTimelineResponseStale que fetchTimelinePage
    // ci-dessus (HIST-V2D IMPLEMENTATION "Race protection" : reutilise
    // timelineRequestToken pour Events + Milestones, jamais un second jeton).
    if (isTimelineResponseStale(myToken, timelineRequestToken)) return;
    if (!data.ok) {
      timelineMilestonesError = data.code || "error";
      timelineMilestonesLoading = false;
      renderTimelineContent();
      return;
    }
    timelineMilestones = data.milestones;
    timelineMilestonesLoaded = true;
    timelineMilestonesError = null;
    timelineMilestonesLoading = false;
    renderTimelineContent();
  } catch (err) {
    if (isTimelineResponseStale(myToken, timelineRequestToken)) return;
    timelineMilestonesError = "network";
    timelineMilestonesLoading = false;
    renderTimelineContent();
  }
}

// Rendu de la zone Timeline (hors selecteur de projet, gere par
// renderTimelineProjectPicker) — s'appuie sur timelineDisplayState (pure,
// voir public/timelineHelpers.js) pour decider QUEL etat afficher, et sur
// buildTimelineItems (alreadyOrdered:true — jamais de re-tri/re-reverse,
// voir son entete) pour le rendu reel de la liste.
function renderTimelineEvents() {
  const display = timelineDisplayState({
    noProjectSelected: !timelineSelectedProjectId,
    loading: timelineLoading,
    error: timelineError,
    eventsCount: timelineEvents.length,
    retentionEvictedCount: timelineRetentionEvictedCount,
  });

  if (timelineLoadingEl) timelineLoadingEl.hidden = display.state !== "loading";

  if (timelineEmptyEl) {
    timelineEmptyEl.hidden = display.state !== "empty" && display.state !== "no-project";
    if (display.state === "empty") timelineEmptyEl.textContent = t("timeline.empty");
    else if (display.state === "no-project") timelineEmptyEl.textContent = t("timeline.selectProject");
  }

  if (timelineListEl) {
    if (display.state === "list") {
      // Adapte la forme V1C ({kind, payload, ...}) vers la forme deja
      // attendue par buildTimelineItems ({type, payload, ...}) — meme
      // reference `payload` (jamais copiee/transformee), voir HIST-V1D
      // FINAL DESIGN section 8.
      const adapted = timelineEvents.map((e) => ({ id: e.id, runId: e.runId, time: e.time, type: e.kind, payload: e.payload }));
      buildTimelineItems(timelineListEl, adapted, { emptyText: t("timeline.empty"), showTag: true, alreadyOrdered: true, groupByDay: true });
    } else {
      timelineListEl.innerHTML = "";
    }
  }

  if (timelineRetentionWarningEl) {
    timelineRetentionWarningEl.hidden = !display.showRetentionWarning;
    if (display.showRetentionWarning) {
      timelineRetentionWarningEl.textContent = t("timeline.retentionWarning", { n: timelineRetentionEvictedCount });
    }
  }

  if (timelineLoadMoreBtn) timelineLoadMoreBtn.hidden = display.state !== "list" || !timelinePageInfo.hasMore;
}

// ============================================================================
// HIST-V2D — mode selector (Tous / Jalons / Événements). renderTimelineEvents
// ci-dessus reste EXACTEMENT le rendu du mode Evenements, INCHANGE (voir
// IMPLEMENTATION "Preserve le comportement V1D") — tout ce qui suit est un
// AJOUT : un dispatcher (renderTimelineContent) et deux nouveaux rendus
// (Jalons, Tous), jamais une modification du chemin Evenements existant.
// ============================================================================

// HIST-V2D-FIX1 (finding C) : les 3 tabs partagent l'UNIQUE panel
// #timelineTabpanel (jamais 3 sous-arbres separes, voir index.html) — son
// aria-labelledby doit donc suivre dynamiquement l'id du tab ACTUELLEMENT
// selectionne, mis a jour a chaque changement de mode, pour que la relation
// tab <-> panel reste correcte pour un lecteur d'ecran.
function renderTimelineModeTabs() {
  if (!timelineModeTabsEl) return;
  Array.from(timelineModeTabsEl.querySelectorAll(".timeline-mode-tab")).forEach((btn) => {
    const active = btn.dataset.mode === timelineMode;
    btn.classList.toggle("active", active);
    btn.setAttribute("aria-selected", String(active));
    btn.tabIndex = active ? 0 : -1;
    if (active && timelineTabpanelEl && btn.id) timelineTabpanelEl.setAttribute("aria-labelledby", btn.id);
  });
}

// Visibilite du filtre kind selon le mode (timelineModeFilterVisibility,
// pure — voir public/timelineHelpers.js et HIST-V2D DESIGN section 7) :
// MASQUE (jamais desactive-en-place) en Jalons/Tous, pour ne jamais laisser
// croire qu'il filtre une source qu'il ne touche pas.
function renderTimelineFilterVisibility() {
  if (!timelineKindFilterFieldEl) return;
  const visibility = timelineModeFilterVisibility(timelineMode);
  timelineKindFilterFieldEl.hidden = !visibility.kind;
}

// Point d'entree UNIQUE de rendu de la zone Timeline (hors selecteur de
// projet/mode) — TOUS les call-sites qui re-rendaient renderTimelineEvents()
// directement en V1D appellent desormais celui-ci, pour que le mode
// EFFECTIVEMENT actif au moment ou une reponse arrive determine le rendu
// (et non plus toujours le mode Evenements). Masque par defaut les zones
// specifiques au mode Tous avant de dispatcher : evite qu'un avertissement/
// bandeau du mode Tous reste visible apres un retour a Evenements/Jalons,
// sans dupliquer cette remise a zero dans renderTimelineEvents (INCHANGE).
function renderTimelineContent() {
  if (timelineSourceWarningEl) timelineSourceWarningEl.hidden = true;
  if (timelineAllProgressiveNoticeEl) timelineAllProgressiveNoticeEl.hidden = true;
  if (timelineMode === "milestones") return renderTimelineMilestonesView();
  if (timelineMode === "all") return renderTimelineAllView();
  return renderTimelineEvents();
}

// Mode "Jalons" seul : reutilise timelineDisplayState (meme fonction pure
// que le mode Evenements, DESIGN section 5 : la priorite d'etat
// no-project > loading > error > empty > list est generique, pas specifique
// aux events) — jamais de pagination (timelineLoadMoreBtn toujours cache),
// jamais de retention (concept propre aux events runtime). L'ordre affiche
// est EXACTEMENT celui recu de l'API (timelineMilestonesRenderOrder,
// identite stricte — voir DESIGN "Ne retrie pas Jalons en descendant").
function renderTimelineMilestonesView() {
  const display = timelineDisplayState({
    noProjectSelected: !timelineSelectedProjectId,
    loading: timelineMilestonesLoading,
    error: timelineMilestonesError,
    eventsCount: timelineMilestones.length,
  });

  if (timelineLoadingEl) timelineLoadingEl.hidden = display.state !== "loading";

  if (timelineEmptyEl) {
    timelineEmptyEl.hidden = display.state !== "empty" && display.state !== "no-project" && display.state !== "error";
    if (display.state === "empty") timelineEmptyEl.textContent = t("timeline.emptyMilestones");
    else if (display.state === "no-project") timelineEmptyEl.textContent = t("timeline.selectProject");
    else if (display.state === "error") timelineEmptyEl.textContent = t("errors.timelineFailed");
  }

  if (timelineListEl) {
    if (display.state === "list") renderTimelineMilestonesList(timelineListEl, timelineMilestones);
    else timelineListEl.innerHTML = "";
  }

  if (timelineRetentionWarningEl) timelineRetentionWarningEl.hidden = true;
  if (timelineLoadMoreBtn) timelineLoadMoreBtn.hidden = true;
}

// Mode "Tous" : union honnete milestones complets + events runtime
// actuellement charges (HIST-V2D DESIGN section 6) — timelineAllModeDisplayState
// (pure) decide priorite d'etat + degradation honnete (une source valide
// reste visible meme si l'autre echoue, jamais masquee a cause de l'echec de
// l'autre) + si le bandeau de pagination progressive doit apparaitre.
function renderTimelineAllView() {
  const display = timelineAllModeDisplayState({
    noProjectSelected: !timelineSelectedProjectId,
    milestonesLoading: timelineMilestonesLoading,
    milestonesError: timelineMilestonesError,
    milestonesLoaded: timelineMilestonesLoaded,
    milestonesCount: timelineMilestones.length,
    // eventsLoaded reutilise EXACTEMENT l'etat V1D existant (!timelineLoading)
    // plutot qu'une nouvelle autorite parallele — timelineError est deja
    // remis a null AVANT que timelineLoading passe a true (startTimelineQuery),
    // donc aucune valeur perimee ne fuite pendant un chargement en cours.
    eventsLoading: timelineLoading,
    eventsError: timelineError,
    eventsLoaded: !timelineLoading,
    eventsCount: timelineEvents.length,
    hasMore: timelinePageInfo.hasMore,
  });

  if (timelineLoadingEl) timelineLoadingEl.hidden = display.state !== "loading";

  if (timelineEmptyEl) {
    timelineEmptyEl.hidden = display.state !== "empty" && display.state !== "no-project" && display.state !== "error";
    if (display.state === "empty") timelineEmptyEl.textContent = t("timeline.emptyAll");
    else if (display.state === "no-project") timelineEmptyEl.textContent = t("timeline.selectProject");
    else if (display.state === "error") timelineEmptyEl.textContent = t("errors.timelineFailed");
  }

  if (timelineListEl) {
    if (display.state === "list") {
      // HIST-V2D-FIX1 (BLOCKER) : adaptRuntimeEvent (public/timelineHelpers.js)
      // convertit chaque event brut ({kind,...}, forme API V1C) vers la forme
      // attendue par buildTimelineEventNode ({type,...}) AVANT le merge —
      // meme adaptation que celle deja appliquee par renderTimelineEvents()
      // pour le mode Evenements, ici appliquee au mode Tous ou elle manquait
      // (cause racine du bug "events.undefined").
      const adaptedEvents = display.eventsVisible ? timelineEvents.map(adaptRuntimeEvent) : [];
      const merged = mergeTimelineEntries(display.milestonesVisible ? timelineMilestones : [], adaptedEvents);
      renderTimelineMergedList(timelineListEl, merged);
    } else {
      timelineListEl.innerHTML = "";
    }
  }

  if (timelineRetentionWarningEl) timelineRetentionWarningEl.hidden = true; // concept Evenements uniquement

  if (timelineSourceWarningEl) {
    if (display.milestonesWarning) {
      timelineSourceWarningEl.hidden = false;
      timelineSourceWarningEl.textContent = t("timeline.milestonesUnavailableWarning");
    } else if (display.eventsWarning) {
      timelineSourceWarningEl.hidden = false;
      timelineSourceWarningEl.textContent = t("timeline.eventsUnavailableWarning");
    } else {
      timelineSourceWarningEl.hidden = true;
    }
  }

  // Jamais pretendre que "Tous" est l'historique runtime complet tant que
  // hasMore=true (DESIGN section 6) — visible uniquement si des events sont
  // effectivement affiches ET qu'il en reste a charger.
  if (timelineAllProgressiveNoticeEl) timelineAllProgressiveNoticeEl.hidden = !display.showAllModeProgressiveNotice;

  if (timelineLoadMoreBtn) timelineLoadMoreBtn.hidden = display.state !== "list" || !display.eventsVisible || !timelinePageInfo.hasMore;
}

// --- Construction des noeuds DOM Jalons/Tous --------------------------
// Duplique DELIBEREMENT une petite partie de la construction par-item deja
// faite dans buildTimelineItems (evenements) plutot que de refactoriser
// cette fonction partagee avec Activity/Run Panel — HIST-V2D reste
// scope-limite a la page Timeline, et toucher une fonction partagee avec
// d'autres pages pour un besoin propre a UNE page augmenterait le risque de
// regression hors-perimetre sans necessite reelle.

// Jalons : distinct visuellement d'un event runtime PAR STRUCTURE (icone
// dediee "rocket", categorie + commit + description longue), jamais
// seulement par couleur (HIST-V2D DESIGN section 5/14). N'affiche JAMAIS
// id/sourceEntryId/source/createdAt/updatedAt — details d'implementation
// import, aucune valeur pour l'utilisateur.
function buildMilestoneNode(m) {
  const item = document.createElement("div");
  item.className = "milestone-item";

  const iconWrap = document.createElement("span");
  iconWrap.className = "milestone-icon";
  iconWrap.innerHTML = icon("rocket", "icon-sm");

  const body = document.createElement("div");
  body.className = "milestone-body";

  const top = document.createElement("div");
  top.className = "milestone-top";
  const category = document.createElement("span");
  category.className = "milestone-category";
  category.textContent = m.category;
  const time = document.createElement("span");
  time.className = "milestone-time";
  time.textContent = m.time ? `${m.date} ${m.time}` : m.date;
  top.append(category, time);
  body.appendChild(top);

  const title = document.createElement("div");
  title.className = "milestone-title";
  title.textContent = m.title;
  body.appendChild(title);

  if (m.description) {
    const desc = document.createElement("div");
    desc.className = "milestone-description";
    desc.textContent = m.description;
    body.appendChild(desc);
  }

  if (m.commit || m.status) {
    const meta = document.createElement("div");
    meta.className = "milestone-meta";
    if (m.commit) {
      const commitEl = document.createElement("span");
      commitEl.className = "milestone-commit";
      commitEl.textContent = m.commit;
      meta.appendChild(commitEl);
    }
    if (m.status) {
      const statusEl = document.createElement("span");
      statusEl.className = "milestone-status";
      statusEl.textContent = m.status;
      meta.appendChild(statusEl);
    }
    body.appendChild(meta);
  }

  item.append(iconWrap, body);
  return item;
}

// Event runtime en mode Tous : meme vocabulaire visuel que buildTimelineItems
// (.timeline-item/is-<severity>, icone ACTIVITY_ICONS, kindLabel) — sans le
// groupement par jour (gere globalement par renderTimelineMergedList
// ci-dessous, uniforme sur les 2 sources).
function buildTimelineEventNode(e) {
  const severity = severityForEntry(e);
  const item = document.createElement("div");
  item.className = `timeline-item is-${severity}`;

  const iconWrap = document.createElement("span");
  iconWrap.className = "timeline-icon";
  iconWrap.innerHTML = icon(ACTIVITY_ICONS[e.type] || "activity", "icon-sm");

  const body = document.createElement("div");
  body.className = "timeline-body";
  const top = document.createElement("div");
  top.className = "timeline-top";
  const label = document.createElement("span");
  label.className = "timeline-label";
  label.textContent = kindLabel(e.type, e.payload && e.payload.category, t);
  const time = document.createElement("span");
  time.className = "timeline-time";
  time.textContent = new Date(e.time).toLocaleString(currentLocale());
  top.append(label, time);
  body.appendChild(top);

  const detail = document.createElement("div");
  detail.className = "timeline-detail";
  detail.textContent = e.type === "decision" ? e.payload.message : "";
  if (detail.textContent) body.appendChild(detail);

  item.append(iconWrap, body);
  return item;
}

// Mode Jalons seul : ordre IDENTITE stricte (timelineMilestonesRenderOrder),
// jamais un tri cote client, jamais un groupement par jour (pas demande par
// le design — liste simple, complete, non paginee).
function renderTimelineMilestonesList(container, milestones) {
  container.innerHTML = "";
  timelineMilestonesRenderOrder(milestones).forEach((m) => container.appendChild(buildMilestoneNode(m)));
}

// Mode Tous : `mergedEntries` est DEJA trie/tie-broken par mergeTimelineEntries
// (pure, voir public/timelineHelpers.js) — cette fonction ne fait QUE
// dispatcher chaque entree vers le bon constructeur de noeud et inserer un
// en-tete de groupe-jour entre deux entrees dont le jour local differe
// (purement visuel, jamais un reordonnancement — meme principe que
// buildTimelineItems/groupByDay).
function renderTimelineMergedList(container, mergedEntries) {
  container.innerHTML = "";
  let lastDayKey = null;
  mergedEntries.forEach((entry) => {
    const d = new Date(entry.sortKeyMs);
    const dayKey = d.toDateString();
    if (dayKey !== lastDayKey) {
      lastDayKey = dayKey;
      const header = document.createElement("div");
      header.className = "timeline-group-header";
      header.textContent = timelineDayGroupLabel(entry.sortKeyMs);
      container.appendChild(header);
    }
    container.appendChild(entry.kind === "milestone" ? buildMilestoneNode(entry.raw) : buildTimelineEventNode(entry.raw));
  });
}

// Changement de MODE (Tous/Jalons/Evenements) : JAMAIS un isTimelineResetChange
// (HIST-V2D DESIGN section 8) — aucune donnee deja chargee (events OU
// milestones) n'est invalidee, timelineRequestToken n'est PAS incremente
// ici. Charge les milestones au premier passage vers Jalons/Tous pour ce
// projet (idempotent, voir ensureTimelineMilestonesLoaded) ; en mode Tous,
// charge egalement la premiere page d'events SEULEMENT si, pour une raison
// reelle, aucune n'a encore ete chargee et qu'aucun chargement n'est deja en
// cours (jamais un refetch si les events existent deja — meme projet, meme
// requete logique que le mode Evenements).
function setTimelineMode(mode) {
  if (!isValidTimelineMode(mode) || mode === timelineMode) return;
  timelineMode = mode;
  renderTimelineModeTabs();
  renderTimelineFilterVisibility();

  // HIST-V2D-FIX1 (finding B) : entrer en mode Tous alors qu'un filtre kind
  // est actif rendrait "Tous" trompeur — les events deja charges (et tout
  // Load More ulterieur, qui reutilise toujours timelineSelectedKind)
  // resteraient silencieusement filtres, alors que le champ filtre est
  // masque dans ce mode (voir renderTimelineFilterVisibility). Efface le
  // filtre ET son champ UI, puis reutilise EXACTEMENT startTimelineQuery
  // (meme fonction, meme protection timelineRequestToken, meme chemin que
  // n'importe quel autre reset events) avec resetMilestones=false : les
  // milestones du meme projet ne sont JAMAIS invalidees par un changement
  // de filtre kind (DESIGN section 7) — ensureTimelineMilestonesLoaded,
  // appele par startTimelineQuery des lors que timelineMode!=="events", est
  // idempotent et ne refait rien si elles sont deja chargees/en vol/en
  // erreur pour ce projet. Revenir ensuite a Evenements reutilise ces MEMES
  // events desormais non filtres (changement de mode seul = jamais un
  // refetch, voir setTimelineMode plus bas).
  if (mode === "all" && timelineSelectedKind) {
    timelineSelectedKind = "";
    if (timelineKindFilterEl) timelineKindFilterEl.value = "";
    startTimelineQuery(false);
    return;
  }

  renderTimelineContent();
  if (mode === "events") return;
  ensureTimelineMilestonesLoaded(timelineRequestToken);
  if (mode === "all" && timelineSelectedProjectId && !timelineEvents.length && !timelineLoading && !timelineError) {
    timelineLoading = true;
    renderTimelineContent();
    fetchTimelinePage(timelineRequestToken, undefined);
  }
}

if (timelineModeTabsEl) {
  timelineModeTabsEl.addEventListener("click", (evt) => {
    const btn = evt.target.closest(".timeline-mode-tab");
    if (btn) setTimelineMode(btn.dataset.mode);
  });
  // Pattern tablist standard (APG "automatic activation") : les fleches
  // deplacent le focus ET activent immediatement l'onglet cible — adapte a
  // un petit tablist de 3 items comme celui-ci. tabIndex roving (0 sur
  // l'onglet actif, -1 sur les autres, voir renderTimelineModeTabs) pour que
  // Tab n'entre qu'une seule fois dans le groupe.
  timelineModeTabsEl.addEventListener("keydown", (evt) => {
    const tabs = Array.from(timelineModeTabsEl.querySelectorAll(".timeline-mode-tab"));
    const index = tabs.indexOf(document.activeElement);
    if (index === -1) return;
    let target = null;
    if (evt.key === "ArrowRight") target = tabs[(index + 1) % tabs.length];
    else if (evt.key === "ArrowLeft") target = tabs[(index - 1 + tabs.length) % tabs.length];
    else if (evt.key === "Home") target = tabs[0];
    else if (evt.key === "End") target = tabs[tabs.length - 1];
    if (!target) return;
    evt.preventDefault();
    target.focus();
    setTimelineMode(target.dataset.mode);
  });
}

// Changement de langue EN COURS d'une requete : ne touche jamais
// timelineRequestToken (la donnee demandee ne depend pas de la langue) —
// simplement rejoue le rendu depuis les donnees deja en memoire, sans
// nouvel appel reseau (meme principe que lastHistoryDetailData pour
// History). Si une requete etait en vol, son resultat, a son arrivee,
// se rend automatiquement dans la langue courante (t()/currentLocale()
// sont lus au moment du RENDU, pas de la requete).
onLanguageChange(() => {
  if (sidebarViewPages.timeline && !sidebarViewPages.timeline.hidden) {
    renderTimelineProjectMenu();
    renderTimelineProjectPicker();
    renderTimelineContent();
  }
});

// --- Run Panel : Current Run (etape 5) --------------------------------------
// Uniquement des champs reels de `run`/`tasks` — jamais de temps restant, ETA
// ou score invente. Le bouton Stop (#teamStopBtn) est le meme element que
// celui deja cable plus bas (juste relocalise dans le run-panel) : sa
// logique de disabled reste celle deja posee dans renderTeamState ci-dessus.
function renderRunPanelCurrentRun(run, tasks) {
  if (!run) return;
  runPanelGoal.textContent = run.goal || t("run.noGoal");
  runPanelStatus.textContent = statusLabel(run.status);
  runPanelStatus.className = `team-run-status status-${run.status}`;

  const { completed, total } = computeRunProgress(tasks);
  runPanelProgressFill.style.width = total ? `${Math.round((completed / total) * 100)}%` : "0%";
  runPanelProgressLabel.textContent = total ? t("run.tasksCompletedProgress", { completed, total }) : t("run.noTasks");

  const metaParts = [];
  if (run.startedAt) metaParts.push(t("run.startedPrefix", { date: new Date(run.startedAt).toLocaleString(currentLocale()) }));
  if (run.completedAt) metaParts.push(t("run.completedPrefix", { date: new Date(run.completedAt).toLocaleString(currentLocale()) }));
  runPanelMeta.textContent = metaParts.join(" · ");

  // Le bouton Stop ne s'affiche que pour un run reellement arretable — pas
  // seulement disabled (evite un bouton mort visible sur un run termine/en
  // revue, voir diagnostic layout §9 "pas de boutons Stop/Pause inutiles").
  // SEC-P1C : un run "needs_human_review" peut encore posseder une execution
  // (voir teamService.stopRun) — l'arret explicite y reste donc possible ;
  // sans execution, le serveur repond "not_required" et le run garde son
  // etat de revue.
  runPanelActions.hidden = !["planning", "executing", "needs_human_review"].includes(run.status);
  // Le message d'arret reste visible apres l'interruption (bouton masque)
  // tant que c'est le meme run ; jamais attribue a un autre run.
  if (teamStopStatusRunId && teamStopStatusRunId !== run.id) setTeamStopStatus(null, "", null);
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

  runPanelAcceptanceCount.textContent = t("run.passedCount", { passed: passedCount, total: task.acceptanceCriteria.length });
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
  // "working"/"review" : memes deux statuts reels regroupes dans la colonne
  // visuelle "Working" du Task Board (voir BOARD_COLUMNS) — coherence entre
  // les deux affichages, jamais un second calcul divergent.
  const workingTasksCount = tasks.filter((t) => t.status === "working" || t.status === "review").length;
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
    workingTasksCount,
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
  teamStatAgentsSub.textContent = stats.agentsCount ? t("team.agentsWorkingSub", { n: stats.workingCount }) : "";

  teamStatTasksValue.textContent = String(stats.tasksCount);
  teamStatTasksSub.textContent = stats.tasksCount
    ? t("team.tasksSummarySub", { completed: stats.completedCount, working: stats.workingTasksCount })
    : "";

  teamStatRunValue.textContent = statusLabel(stats.runStatus) || "—";
  // Duree reelle ecoulee depuis startedAt (jamais un ETA/pourcentage
  // invente) — meme formatDuration() que le Task Board, une seule source.
  teamStatRunSub.textContent =
    run && run.startedAt ? t("team.startedSince", { duration: formatDuration(Date.now() - new Date(run.startedAt)) }) : "";

  teamStatTokensValue.textContent = fmt(stats.totalTokens);
}

// "Attribues", pas "exacts" : mesures entre le debut et la fin de chaque
// appel CLI de ce run (voir teamService.executeTask), mais si un Claude ou
// Codex lance EN DEHORS de cette app (autre terminal, autre instance...)
// ecrit dans ses journaux locaux pendant ce court intervalle, ces tokens-la
// sont comptes ici par erreur — busy.<provider> ne protege que cette app.
function teamUsageCaveat() {
  return t("team.usageCaveat");
}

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
  teamUsageSummary.title = teamUsageCaveat();

  const label = document.createElement("span");
  label.className = "team-usage-label";
  label.textContent = t("team.tokensAttributed");
  teamUsageSummary.appendChild(label);

  if (claudeTotal) {
    const span = document.createElement("span");
    span.className = "team-usage-item team-usage-claude";
    span.textContent = t("team.usageClaudeLine", {
      total: fmt(claudeTotal),
      input: fmt(c.input),
      output: fmt(c.output),
      cache: fmt((c.cacheRead || 0) + (c.cacheWrite || 0)),
    });
    teamUsageSummary.appendChild(span);
  }
  if (codexTotal) {
    const span = document.createElement("span");
    span.className = "team-usage-item team-usage-codex";
    span.textContent = t("team.usageCodexLine", {
      total: fmt(codexTotal),
      input: fmt(x.input),
      output: fmt(x.output),
      cache: fmt(x.cached),
    });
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
    status.textContent = statusLabel(agent.status);

    head.append(avatar, heading, status);

    const taskLine = document.createElement("div");
    taskLine.className = "team-agent-task";
    const taskLabel = document.createElement("span");
    taskLabel.className = "team-agent-task-label";
    taskLabel.textContent = t("team.currentTask");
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
      footer.title = teamUsageCaveat();
      const stat = document.createElement("div");
      stat.className = "team-agent-stat";
      const statLabel = document.createElement("span");
      statLabel.className = "team-agent-stat-label";
      statLabel.textContent = t("team.tokensUsed");
      const statValue = document.createElement("span");
      statValue.className = "team-agent-stat-value";
      statValue.textContent = fmt(agentTokens);
      stat.append(statLabel, statValue);
      footer.appendChild(stat);
      card.appendChild(footer);
    }

    teamAgentsGrid.appendChild(card);
  });

  // Aucune API n'ajoute reellement un agent a un run DEJA lance (voir
  // diagnostic Task Board — editProposal ne touche qu'une proposition avant
  // start()) : carte visuelle desactivee, jamais un faux "+" fonctionnel.
  const addCard = document.createElement("div");
  addCard.className = "team-agent-card team-agent-add";
  addCard.setAttribute("aria-disabled", "true");
  addCard.title = t("common.comingSoon");
  const addIcon = document.createElement("div");
  addIcon.className = "team-agent-add-icon";
  addIcon.textContent = "+";
  const addLabel = document.createElement("div");
  addLabel.className = "team-agent-add-label";
  addLabel.textContent = t("team.addAgent");
  const addSoon = document.createElement("div");
  addSoon.className = "team-agent-add-soon";
  addSoon.textContent = t("common.comingSoon");
  addCard.append(addIcon, addLabel, addSoon);
  teamAgentsGrid.appendChild(addCard);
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
    ? t("board.countSummary", { tasks: tasks.length, deps: totalDeps })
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

// Etat d'integration Git REEL de la tache (task.integrationStatus, pose par
// teamService) — "none"/absent : rien n'est affiche. Le message d'erreur
// (ex. mauvaise branche) est rendu en texte, jamais en HTML.
const INTEGRATION_BADGE = {
  awaiting_integration: { key: "board.integration.awaiting", tone: "pending" },
  integrating: { key: "board.integration.integrating", tone: "pending" },
  integrated: { key: "board.integration.integrated", tone: "ok" },
  conflict: { key: "board.integration.conflict", tone: "error" },
  failed: { key: "board.integration.failed", tone: "error" },
  interrupted: { key: "board.integration.interrupted", tone: "warn" },
};
function appendIntegrationInfo(card, task) {
  const spec = INTEGRATION_BADGE[task.integrationStatus];
  if (!spec) return;
  const badge = document.createElement("span");
  badge.className = `task-card-integration task-card-integration-${spec.tone}`;
  badge.textContent = t(spec.key);
  const err = task.integrationError;
  if (err && err.code) badge.title = err.code;
  card.appendChild(badge);
  if (err && err.message && (spec.tone === "error" || spec.tone === "warn")) {
    const msg = document.createElement("div");
    msg.className = "task-card-integration-message";
    msg.textContent = err.message;
    card.appendChild(msg);
  }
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
    label.appendChild(document.createTextNode(t(col.labelKey)));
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
      emptyTitle.textContent = t(empty.titleKey);
      const emptySub = document.createElement("div");
      emptySub.className = "task-column-empty-sub";
      emptySub.textContent = t(empty.subKey);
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
        typeTag.textContent = t(TASK_TYPE_LABELS[task.taskType]);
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
        deps.textContent = t("board.dependencyCount", { n: task.dependencies.length });
        card.appendChild(deps);
      }
      if (task.reviewCount) {
        const reviews = document.createElement("div");
        reviews.className = "task-card-reviews";
        reviews.textContent = t("board.reviewCount", { n: task.reviewCount });
        card.appendChild(reviews);
      }
      // Le vrai task.status ("review") reste affiche via ce badge, meme
      // quand la colonne visuelle qui accueille la carte porte un autre nom
      // (voir BOARD_COLUMNS/TASK_STATUS_BADGE_LABELS) — jamais perdu.
      if (TASK_STATUS_BADGE_LABELS[task.status]) {
        const statusBadge = document.createElement("span");
        statusBadge.className = "task-card-status-badge";
        statusBadge.textContent = t(TASK_STATUS_BADGE_LABELS[task.status]);
        card.appendChild(statusBadge);
      }
      appendIntegrationInfo(card, task);
      // Le bouton Reprendre se base sur le VRAI statut (failed/blocked),
      // jamais sur la cle de colonne visuelle.
      if (task.status === "failed" || task.status === "blocked") {
        const retryBtn = document.createElement("button");
        retryBtn.type = "button";
        retryBtn.className = "btn-ghost btn-small task-card-retry";
        retryBtn.innerHTML = icon("refresh-cw", "icon-sm");
        retryBtn.appendChild(document.createTextNode(t("common.retry")));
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
    empty.textContent = t("board.noTasksList");
    taskBoardList.appendChild(empty);
    return;
  }
  tasks.forEach((task) => {
    const agent = agents.find((a) => a.id === task.assignedAgentId);
    const row = document.createElement("div");
    row.className = "task-list-row";

    const status = document.createElement("span");
    status.className = `task-list-status task-list-status-${task.status}`;
    status.textContent = statusLabel(task.status);
    row.appendChild(status);

    const main = document.createElement("div");
    main.className = "task-list-main";
    const title = document.createElement("div");
    title.className = "task-list-title";
    title.textContent = task.title;
    main.appendChild(title);

    const metaParts = [];
    if (TASK_TYPE_LABELS[task.taskType]) metaParts.push(t(TASK_TYPE_LABELS[task.taskType]));
    if (agent) metaParts.push(`${agent.provider} · ${agent.role}`);
    if (task.dependencies.length) metaParts.push(t("board.dependencyCount", { n: task.dependencies.length }));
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
      badge.textContent = t(TASK_STATUS_BADGE_LABELS[task.status]);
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
      retryBtn.appendChild(document.createTextNode(t("common.retry")));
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
    empty.textContent = t("board.noDependencies");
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
      text.textContent = dep ? dep.title : t("board.unknownTask");
      li.appendChild(text);
      if (dep) {
        const depStatus = document.createElement("span");
        depStatus.className = `task-list-status task-list-status-${dep.status}`;
        depStatus.textContent = statusLabel(dep.status);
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
      showError(data.message || t("errors.taskRetryFailed"));
      btn.disabled = false;
      return;
    }
  } catch (err) {
    showError(t("errors.serverConnection"));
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
  overviewProjectDirEl.textContent = t("overview.currentProject", { dir: currentProjectDir || "—" });

  if (!latestTeamState) return; // pas encore charge : le prochain refresh reappellera renderOverview()

  const { run, agents, tasks, decisions } = latestTeamState;
  const stats = computeTeamStats(latestTeamState);

  overviewStatAgents.textContent = String(stats.agentsCount);
  overviewStatTasks.textContent = String(stats.tasksCount);
  overviewStatRun.textContent = statusLabel(stats.runStatus) || "—";
  overviewStatTokens.textContent = fmt(stats.totalTokens);

  overviewCurrentRun.hidden = !run;
  if (run) {
    overviewRunStatus.textContent = statusLabel(run.status);
    overviewRunStatus.className = `team-run-status status-${run.status}`;
    overviewRunGoal.textContent = run.goal || t("run.noGoal");
    const { completed, total } = computeRunProgress(tasks);
    overviewRunProgress.textContent = total ? t("run.tasksCompletedProgress", { completed, total }) : t("run.noTasks");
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
    status.textContent = statusLabel(agent.status);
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
        : t("overview.reviewRequired"),
    });
  }
  tasks.filter((tsk) => tsk.status === "failed").forEach((tsk) => {
    attentionItems.push({ kind: "failed", icon: "x-circle", text: t("overview.failedPrefix", { title: tsk.title }) });
  });
  tasks.filter((tsk) => tsk.status === "blocked").forEach((tsk) => {
    attentionItems.push({ kind: "blocked", icon: "pause-circle", text: t("overview.blockedPrefix", { title: tsk.title }) });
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
    goal.textContent = historyRun.goal || t("history.noObjective");
    goal.title = historyRun.goal || "";
    const status = document.createElement("span");
    status.className = `badge ${badgeToneForStatus(historyRun.status)}`;
    status.textContent = statusLabel(historyRun.status);
    const date = document.createElement("span");
    date.className = "overview-history-date";
    date.textContent = historyRun.completedAt ? new Date(historyRun.completedAt).toLocaleDateString(currentLocale()) : "—";
    row.append(goal, status, date);
    overviewHistoryList.appendChild(row);
  });
}

// --- Templates (V1) ----------------------------------------------------
// Un template ne lance JAMAIS d'agent lui-meme : "Utiliser" n'ouvre qu'un
// ecran de preparation (voir openTemplatePrepare). Une fois un objectif REEL
// fourni, le flux reutilise integralement le pipeline Team deja existant
// (#teamGoalInput -> #teamAnalyzeBtn -> POST /api/team/analyze -> proposition
// reelle validee par planValidator -> POST /api/team/start, cf. plus haut) —
// exactement le meme mecanisme que les "quick-action chips" d'Ask the team
// (GOAL_PRESETS). Aucune proposition n'est jamais construite ici, aucune
// validation n'est contournee.
let templateCatalog = [];
let activeTemplate = null;

async function loadTemplateCatalog() {
  try {
    const res = await fetch("/api/templates");
    const data = await res.json();
    if (data.ok) templateCatalog = data.templates;
  } catch (err) {
    // La page Templates reste vide plutot que de planter le reste de
    // l'app — revisiter la vue redeclenchera naturellement un chargement.
  }
}
loadTemplateCatalog();

function renderTemplatesGrid() {
  const grid = document.getElementById("templatesGrid");
  if (!grid) return;
  grid.innerHTML = "";
  templateCatalog.forEach((tpl) => {
    const card = document.createElement("div");
    card.className = "template-card panel-card";

    const iconBox = document.createElement("span");
    iconBox.className = "template-card-icon";
    iconBox.innerHTML = icon(tpl.icon, "icon-lg");

    const title = document.createElement("h3");
    title.textContent = t(tpl.nameKey);

    const desc = document.createElement("p");
    desc.className = "template-card-desc";
    desc.textContent = t(tpl.descriptionKey);

    const roles = document.createElement("div");
    roles.className = "target-pills";
    tpl.preferredRoles.forEach((role) => {
      const chip = document.createElement("span");
      chip.className = "template-role-chip";
      chip.textContent = role;
      roles.appendChild(chip);
    });

    const useBtn = document.createElement("button");
    useBtn.type = "button";
    useBtn.className = "btn-primary btn-small template-card-use";
    useBtn.textContent = t("templates.useButton");
    useBtn.addEventListener("click", () => openTemplatePrepare(tpl));

    card.append(iconBox, title, desc, roles, useBtn);
    grid.appendChild(card);
  });
}

const templatePrepareBackdrop = document.getElementById("templatePrepareBackdrop");
const templatePrepareModal = document.getElementById("templatePrepareModal");
const templateGoalInputEl = document.getElementById("templateGoalInput");

function templatePrepareLastFocus() {
  return document.querySelector('.nav-item[data-view="templates"]');
}

function openTemplatePrepare(tpl) {
  activeTemplate = tpl;
  document.getElementById("templatePrepareIcon").innerHTML = icon(tpl.icon, "icon-lg");
  document.getElementById("templatePrepareModalTitle").textContent = t(tpl.nameKey);
  templateGoalInputEl.value = "";
  templateGoalInputEl.placeholder = t(tpl.suggestedGoalKey);
  document.getElementById("templatePrepareGoalError").hidden = true;

  // Meme donnee que la topbar/Overview (currentProjectDir/projectUnavailable,
  // voir applyConfigPayload) : jamais une deuxieme source de verite projet,
  // et le selecteur reutilise est le VRAI Project Workspace Selector.
  const hasProject = !!(currentProjectDir && !projectUnavailable);
  document.getElementById("templatePrepareProjectRow").hidden = !hasProject;
  document.getElementById("templatePrepareNoProject").hidden = hasProject;
  if (hasProject) {
    document.getElementById("templatePrepareProjectName").textContent = projectNameFromPathClient(currentProjectDir);
  }

  const previewRoles = document.getElementById("templatePreviewRoles");
  previewRoles.innerHTML = "";
  tpl.preferredRoles.forEach((role) => {
    const chip = document.createElement("span");
    chip.className = "template-role-chip";
    chip.textContent = role;
    previewRoles.appendChild(chip);
  });
  document.getElementById("templatePreviewWorkflow").textContent = t(tpl.workflowKey);

  templatePrepareBackdrop.hidden = false;
  templatePrepareModal.hidden = false;
  templateGoalInputEl.focus();
  document.addEventListener("keydown", onTemplatePrepareKeydown);
}

function closeTemplatePrepare(refocus) {
  templatePrepareBackdrop.hidden = true;
  templatePrepareModal.hidden = true;
  document.removeEventListener("keydown", onTemplatePrepareKeydown);
  activeTemplate = null;
  if (refocus) templatePrepareLastFocus()?.focus();
}

function onTemplatePrepareKeydown(evt) {
  if (evt.key === "Escape") closeTemplatePrepare(true);
}

document.getElementById("templatePrepareCloseBtn").addEventListener("click", () => closeTemplatePrepare(true));
document.getElementById("templatePrepareCancelBtn").addEventListener("click", () => closeTemplatePrepare(true));
templatePrepareBackdrop.addEventListener("click", () => closeTemplatePrepare(false));

document.getElementById("templatePrepareChooseProjectBtn").addEventListener("click", () => {
  // Reutilise EXACTEMENT le Project Workspace Selector existant (topbar) —
  // jamais un second selecteur de dossier.
  closeTemplatePrepare(false);
  document.getElementById("workspacePickerTrigger")?.click();
});

// Compose l'objectif REELLEMENT envoye a /api/team/analyze. Meme algorithme
// que orchestrator/templates.js:buildAnalyzeGoal (voir test/templates.test.js
// qui le verifie cote serveur) : duplique ici uniquement parce que
// public/app.js est un script navigateur sans acces a require() — la FORME
// (objectif utilisateur verbatim et etiquete en tete, contexte template sur
// une ligne separee, jamais de guillemets bruts — buildAnalyzePrompt enrobe
// deja tout le goal dans SES guillemets cote serveur) reste strictement
// identique.
function composeTemplateGoal(tpl, goal) {
  return [
    `OBJECTIF UTILISATEUR : ${goal}`,
    `CONTEXTE DU TEMPLATE (indicatif, non contraignant) : type=${tpl.id}, roles suggeres dans l'ordre indicatif=${tpl.preferredRoles.join(
      " -> "
    )}. Ce ne sont que des suggestions : adapte librement selon les besoins reels du projet.`,
  ].join("\n");
}

document.getElementById("templatePrepareSubmitBtn").addEventListener("click", async () => {
  if (!activeTemplate) return;
  const goal = templateGoalInputEl.value.trim();
  const errorEl = document.getElementById("templatePrepareGoalError");
  // Objectif obligatoire : jamais de preparation avec un objectif vide (voir
  // orchestrator/templates.js:validateGoal, meme regle).
  if (!goal) {
    errorEl.hidden = false;
    templateGoalInputEl.focus();
    return;
  }
  errorEl.hidden = true;
  if (!currentProjectDir || projectUnavailable) return;

  const enrichedGoal = composeTemplateGoal(activeTemplate, goal);
  closeTemplatePrepare(false);

  document.querySelector('.nav-item[data-view="team"]').click();
  // Etat run RE-verifie a chaud (jamais celui potentiellement perime affiche
  // avant l'ouverture du template) avant de decider si l'analyse peut partir
  // — meme garde reelle que le reste de la page Team (isComposerLocked),
  // jamais contournee ici.
  await refreshTeamState();
  teamGoalInputEl.value = enrichedGoal;
  if (!teamAnalyzeBtn.disabled) {
    teamAnalyzeBtn.click();
  } else {
    showError(t("workspace.runActiveBody"));
  }
});

refreshTeamState();
