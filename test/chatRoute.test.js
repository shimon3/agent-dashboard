// test/chatRoute.test.js — BETA TRUST PASS D : couverture minimale de
// POST /api/chat et GET /api/chat/:agent, jamais atteinte auparavant (voir
// docs/context/features/chat.md : "Aucun fichier de test dedie identifie").
//
// Approche (reutilise deux precedents deja presents dans ce depot, jamais
// une troisieme architecture de test) :
//  - test/localAuth.integration.test.js : spawn de server.js comme process
//    REEL, cookie de session obtenu via createElectronSession() (le meme
//    hook que main.js utilise pour la fenetre Electron), requetes HTTP
//    brutes avec Host/Origin/Cookie corrects.
//  - test/webShutdownSignals.test.js : injection d'un script de reglage
//    execute DANS le process enfant juste apres serverReady, pour remplacer
//    une frontiere exportee (ici module.exports.runOnce, ou directement
//    module.exports.busy) avant la premiere requete.
//
// Aucun vrai CLI Claude/Codex n'est jamais invoque : runOnce est stubbe a
// chaque fois avant d'envoyer la moindre requete.

const test = require("node:test");
const assert = require("node:assert/strict");
const http = require("http");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawn } = require("child_process");

const { createTeamService } = require("../orchestrator/teamService");

const SERVER_PATH = require.resolve("../server");

function port() {
  return 45000 + (process.pid % 1000);
}

// Isolation : jamais le vrai ~/.agent-dashboard/orchestrator-state.json de
// la machine qui execute ces tests (voir test/vmExecutionRoutes.test.js,
// meme modele). server.js ne passe jamais stateFile a createTeamService —
// sans ceci, n'importe quelle ecriture d'etat du process enfant spawne
// ci-dessous atteindrait le vrai profil utilisateur.
function tempHomeDir() {
  return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "chat-route-home-")));
}

function request(p, { method = "GET", path = "/api/config", headers = {} } = {}, body) {
  return new Promise((resolve, reject) => {
    const req = http.request({ hostname: "127.0.0.1", port: p, method, path, headers: { "Content-Type": "application/json", ...headers } }, (res) => {
      let text = "";
      res.setEncoding("utf8");
      res.on("data", (chunk) => { text += chunk; });
      res.on("end", () => resolve({ status: res.statusCode, body: text }));
    });
    req.on("error", reject);
    if (body !== undefined) req.end(JSON.stringify(body));
    else req.end();
  });
}

// setupScript : code JS execute dans le process enfant juste apres
// serverReady (peut reassigner m.runOnce, m.busy.<agent>, ...). Toujours
// execute AVANT que le process n'imprime READY, donc toujours applique avant
// la premiere requete envoyee par le test.
function startServer(setupScript = "") {
  return new Promise((resolve, reject) => {
    const p = port();
    const home = tempHomeDir();
    const script = `
      (async () => {
        process.env.PORT=${p};
        const m = require(${JSON.stringify(SERVER_PATH)});
        await m.serverReady;
        ${setupScript}
        const cookie = m.createElectronSession().cookie;
        console.log("READY:" + cookie);
      })().catch((err) => {
        console.error("HARNESS_ERROR:" + (err && err.stack || err));
        process.exitCode = 1;
      });
    `;
    const child = spawn(process.execPath, ["-e", script], {
      stdio: ["ignore", "pipe", "pipe"],
      env: { ...process.env, HOME: home, USERPROFILE: home },
    });
    let out = "";
    let err = "";
    const timer = setTimeout(() => { child.kill(); reject(new Error(`server did not start\nstdout:${out}\nstderr:${err}`)); }, 10000);
    child.stdout.on("data", (d) => {
      out += d.toString();
      const m = out.match(/READY:([^\r\n]+)/);
      if (m) { clearTimeout(timer); resolve({ child, home, port: p, cookie: m[1].trim() }); }
    });
    child.stderr.on("data", (d) => { err += d.toString(); });
    child.on("error", reject);
  });
}

// Attend la sortie REELLE de l'enfant AVANT de supprimer son home temporaire
// -- voir test/classicOrchestration.test.js:stopServer, meme motif Windows
// (EBUSY/EPERM si le process n'a pas encore relache ses handles).
async function stopServer(srv) {
  if (!srv || !srv.child) return;
  if (srv.child.exitCode === null && srv.child.signalCode === null) {
    await new Promise((resolve) => {
      srv.child.once("exit", resolve);
      srv.child.kill();
    });
  }
  if (srv.home) {
    fs.rmSync(srv.home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}

const HEADERS = (srv) => ({ Host: `localhost:${srv.port}`, Origin: `http://localhost:${srv.port}`, Cookie: srv.cookie });

// --- 1. Entrees invalides : jamais besoin de stub runOnce, retour AVANT tout
// appel CLI --------------------------------------------------------------

test("1. POST /api/chat rejette un agent inconnu (400), jamais d'appel CLI", async () => {
  const srv = await startServer();
  try {
    const res = await request(srv.port, { method: "POST", path: "/api/chat", headers: HEADERS(srv) }, { agent: "gpt5", message: "salut" });
    assert.equal(res.status, 400);
    assert.equal(JSON.parse(res.body).ok, false);
  } finally { await stopServer(srv); }
});

test("2. POST /api/chat rejette un message vide (400)", async () => {
  const srv = await startServer();
  try {
    const res = await request(srv.port, { method: "POST", path: "/api/chat", headers: HEADERS(srv) }, { agent: "claude", message: "   " });
    assert.equal(res.status, 400);
    assert.equal(JSON.parse(res.body).ok, false);
  } finally { await stopServer(srv); }
});

// --- 2. Verrou partage busy[agent] : LE MEME verrou que l'orchestration
// classique/le mode Equipe (voir features/chat.md, "Important invariants")
// -- positionne directement via module.exports.busy (meme reference
// d'objet que celle lue par le handler), jamais en attendant qu'un vrai
// CLI parte reellement -----------------------------------------------------

test("3. POST /api/chat renvoie 409 si l'agent est deja occupe (busy), jamais d'appel CLI", async () => {
  // runOnce stubbe pour REJETER immediatement : si le verrou busy echouait a
  // bloquer la requete AVANT tout appel a runOnce, cette rejection non geree
  // ferait planter le handler (donc pas un simple 409 propre) — un stub qui
  // reussit silencieusement s'il n'est jamais appele n'aurait rien prouve.
  const srv = await startServer(`
    m.busy.claude = true;
    m.runOnce = async () => { throw new Error("runOnce ne doit JAMAIS etre appele quand busy.claude est deja vrai"); };
  `);
  try {
    const res = await request(srv.port, { method: "POST", path: "/api/chat", headers: HEADERS(srv) }, { agent: "claude", message: "salut" });
    assert.equal(res.status, 409, "le verrou busy doit renvoyer 409 avant meme d'atteindre runOnce");
    const parsed = JSON.parse(res.body);
    assert.equal(parsed.ok, false);
  } finally { await stopServer(srv); }
});

// --- 3. Agent en pause -----------------------------------------------------

test("4. POST /api/chat renvoie 409 si l'agent est en pause (via la vraie route /api/agent/pause)", async () => {
  const srv = await startServer();
  try {
    const pauseRes = await request(srv.port, { method: "POST", path: "/api/agent/pause", headers: HEADERS(srv) }, { agent: "codex", paused: true });
    assert.equal(pauseRes.status, 200);
    const res = await request(srv.port, { method: "POST", path: "/api/chat", headers: HEADERS(srv) }, { agent: "codex", message: "salut" });
    assert.equal(res.status, 409);
    assert.equal(JSON.parse(res.body).ok, false);
  } finally { await stopServer(srv); }
});

// --- 4. Chemin de succes : runOnce stubbe, jamais de vrai CLI, tour
// utilisateur ET tour agent verifies via GET /api/chat/:agent (route reelle,
// jamais un acces direct a un etat interne) ---------------------------------

test("5. POST /api/chat (succes) : seule la reponse stdout devient le tour agent, jamais les diagnostics stderr", async () => {
  const srv = await startServer(`
    m.runOnce = async (cliAgent, promptContent) => ({
      code: 0,
      output: "Reponse stubbee, jamais un vrai CLI.",
      diagnostics: "Preambule technique Codex et transcription stderr a ne jamais afficher."
    });
  `);
  try {
    const chatRes = await request(srv.port, { method: "POST", path: "/api/chat", headers: HEADERS(srv) }, { agent: "claude", message: "Bonjour" });
    assert.equal(chatRes.status, 200);
    assert.equal(JSON.parse(chatRes.body).ok, true);

    const deadline = Date.now() + 5000;
    let history = null;
    while (Date.now() < deadline) {
      const histRes = await request(srv.port, { method: "GET", path: "/api/chat/claude", headers: HEADERS(srv) });
      const parsed = JSON.parse(histRes.body);
      if (parsed.history && parsed.history.length >= 2) { history = parsed.history; break; }
      await new Promise((r) => setTimeout(r, 50));
    }
    assert.ok(history, "l'historique doit contenir le tour utilisateur ET le tour agent sous 5s");
    assert.equal(history[0].role, "user");
    assert.equal(history[0].text, "Bonjour");
    assert.equal(history[1].role, "agent");
    assert.equal(history[1].text, "Reponse stubbee, jamais un vrai CLI.");
    assert.equal(history[1].text.includes("Preambule technique"), false);
  } finally { await stopServer(srv); }
});

// --- 5. Chemin d'erreur provider : sortie stubbee contenant un motif
// d'authentification reconnu par detectAuthError() -> le tour agent doit
// afficher le message d'erreur exploitable, jamais la sortie brute --------

test("6. POST /api/chat (erreur provider) : une sortie stubbee 'not logged in' produit le message d'auth exploitable, pas la sortie brute", async () => {
  const srv = await startServer(`
    m.runOnce = async () => ({ code: 1, output: "", diagnostics: "Error: not logged in. Please run codex login." });
  `);
  try {
    const chatRes = await request(srv.port, { method: "POST", path: "/api/chat", headers: HEADERS(srv) }, { agent: "codex", message: "Bonjour" });
    assert.equal(chatRes.status, 200);

    const deadline = Date.now() + 5000;
    let history = null;
    while (Date.now() < deadline) {
      const histRes = await request(srv.port, { method: "GET", path: "/api/chat/codex", headers: HEADERS(srv) });
      const parsed = JSON.parse(histRes.body);
      if (parsed.history && parsed.history.length >= 2) { history = parsed.history; break; }
      await new Promise((r) => setTimeout(r, 50));
    }
    assert.ok(history, "l'historique doit contenir le tour d'erreur sous 5s");
    assert.match(history[1].text, /deconnecte ou son jeton a expire/);
    assert.doesNotMatch(history[1].text, /Please run codex login/, "la sortie brute ne doit jamais remonter telle quelle sur une erreur d'auth reconnue");
  } finally { await stopServer(srv); }
});

test("7. POST /api/chat (erreur CLI generique) : un diagnostic present uniquement sur stderr est conserve", async () => {
  const srv = await startServer(`
    m.runOnce = async () => ({ code: 1, output: "", diagnostics: "GENERIC_STDERR_ONLY: executable introuvable" });
  `);
  try {
    const chatRes = await request(srv.port, { method: "POST", path: "/api/chat", headers: HEADERS(srv) }, { agent: "codex", message: "Bonjour" });
    assert.equal(chatRes.status, 200);

    const deadline = Date.now() + 5000;
    let history = null;
    while (Date.now() < deadline) {
      const histRes = await request(srv.port, { method: "GET", path: "/api/chat/codex", headers: HEADERS(srv) });
      const parsed = JSON.parse(histRes.body);
      if (parsed.history && parsed.history.length >= 2) { history = parsed.history; break; }
      await new Promise((r) => setTimeout(r, 50));
    }
    assert.ok(history, "l'historique doit contenir le tour d'erreur sous 5s");
    assert.equal(history[1].text, "GENERIC_STDERR_ONLY: executable introuvable");
    assert.notEqual(history[1].text, "(pas de reponse)");
  } finally { await stopServer(srv); }
});

test("8. Mode Equipe : une erreur CLI generique uniquement sur stderr conserve son diagnostic", async () => {
  const projectDir = fs.mkdtempSync(path.join(os.tmpdir(), "team-stderr-diagnostic-"));
  const stateFile = path.join(os.tmpdir(), `team-stderr-state-${process.pid}-${Date.now()}.json`);
  const proposalOutput = JSON.stringify({
    complexity: "simple",
    agents: [{ id: "a1", role: "qa", provider: "codex" }],
    tasks: [{ id: "t1", title: "Verifier le projet", taskType: "verify", assignedAgentId: "a1", dependencies: [], files: [] }],
  });
  let call = 0;
  const service = createTeamService({
    getProjectDir: () => projectDir,
    runOnce: async () => {
      call += 1;
      if (call === 1) return { code: 0, output: proposalOutput };
      return { code: 1, output: "", diagnostics: "TEAM_STDERR_ONLY: lancement impossible" };
    },
    detectAuthError: () => null,
    checkClaudeAuth: async () => ({ connected: true }),
    checkCodexAuth: async () => ({ connected: true }),
    busy: { claude: false, codex: false },
    stopRequested: { claude: false, codex: false },
    activeExecutions: {},
    broadcast: () => {},
    logDebug: () => {},
    stateFile,
    dispatcherRetryIntervalMs: 5,
  });

  const proposal = await service.analyze({ goal: "verifie le projet", plannerProvider: "codex" });
  service.start({ proposalId: proposal.proposalId });

  const deadline = Date.now() + 5000;
  let task = null;
  while (Date.now() < deadline) {
    task = service.getState().tasks[0] || null;
    if (task && task.status === "failed") break;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.ok(task, "la tache Team doit etre observable");
  assert.equal(task.status, "failed");
  assert.equal(task.result.exitCode, 1);
  assert.equal(task.result.agentNotes, "TEAM_STDERR_ONLY: lancement impossible");
});
