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

// --- SANDBOX-P1 : propagation de result.sandboxNotWritable (calcule par
// runOnce reel, ici simule par le stub comme pour tous les tests ci-dessus)
// jusqu'au tour de chat et a son champ `reason`, consomme par
// public/app.js::buildBubble (voir test/sandboxWarningUi.test.js) --------

test("12. POST /api/chat (faux succes empeche) : code 0 + sandboxNotWritable -> le texte reel reste affiche, un avertissement s'ajoute, jamais masque", async () => {
  const srv = await startServer(`
    m.runOnce = async () => ({
      code: 0,
      output: "Fichier cree avec succes (reponse du modele).",
      diagnostics: "",
      error: null,
      sandboxNotWritable: true,
    });
  `);
  try {
    const chatRes = await request(srv.port, { method: "POST", path: "/api/chat", headers: HEADERS(srv) }, { agent: "codex", message: "Cree un fichier" });
    assert.equal(chatRes.status, 200);

    const deadline = Date.now() + 5000;
    let history = null;
    while (Date.now() < deadline) {
      const histRes = await request(srv.port, { method: "GET", path: "/api/chat/codex", headers: HEADERS(srv) });
      const parsed = JSON.parse(histRes.body);
      if (parsed.history && parsed.history.length >= 2) { history = parsed.history; break; }
      await new Promise((r) => setTimeout(r, 50));
    }
    assert.ok(history, "l'historique doit contenir le tour agent sous 5s");
    assert.match(history[1].text, /Fichier cree avec succes/, "le texte reel de l'agent ne doit JAMAIS etre masque");
    assert.match(history[1].text, /sandbox Windows non confirme/i, "un avertissement explicite doit s'ajouter au texte reel");
    assert.equal(history[1].reason, "SANDBOX_NOT_WRITABLE", "le tour doit porter le marqueur explicite consomme par l'UI");
  } finally { await stopServer(srv); }
});

test("13. POST /api/chat (echec bruyant de meme cause) : code != 0 + sandboxNotWritable -> diagnostic existant INCHANGE, seul le marqueur `reason` s'ajoute", async () => {
  const srv = await startServer(`
    m.runOnce = async () => ({
      code: 1,
      output: "",
      diagnostics: "helper_unknown_error: setup refresh had errors",
      error: null,
      sandboxNotWritable: true,
    });
  `);
  try {
    const chatRes = await request(srv.port, { method: "POST", path: "/api/chat", headers: HEADERS(srv) }, { agent: "codex", message: "Cree un fichier" });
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
    assert.match(history[1].text, /helper_unknown_error/, "le diagnostic existant (providerFailureDiagnostic) reste affiche tel quel, jamais remplace");
    assert.equal(history[1].reason, "SANDBOX_NOT_WRITABLE", "meme en echec bruyant, le marqueur doit permettre a l'UI de le distinguer");
  } finally { await stopServer(srv); }
});

test("14. POST /api/chat (non-regression Claude) : sandboxNotWritable du stub est ignore pour Claude, jamais de marqueur ni d'avertissement injecte", async () => {
  const srv = await startServer(`
    m.runOnce = async () => ({
      code: 0,
      output: "Reponse normale de Claude.",
      diagnostics: "",
      error: null,
      // Un vrai runOnce ne mettrait jamais ce champ a true pour Claude (voir
      // detectSandboxNotWritable, gate cliAgent === "codex") ; ce stub le
      // force volontairement a true pour prouver que le CHEMIN CHAT lui-meme
      // ne fait pas confiance au champ sans le gate cliAgent, au cas ou
      // runOnce serait un jour mal implemente pour un autre provider.
      sandboxNotWritable: true,
    });
  `);
  try {
    const chatRes = await request(srv.port, { method: "POST", path: "/api/chat", headers: HEADERS(srv) }, { agent: "claude", message: "Bonjour" });
    assert.equal(chatRes.status, 200);

    const deadline = Date.now() + 5000;
    let history = null;
    while (Date.now() < deadline) {
      const histRes = await request(srv.port, { method: "GET", path: "/api/chat/claude", headers: HEADERS(srv) });
      const parsed = JSON.parse(histRes.body);
      if (parsed.history && parsed.history.length >= 2) { history = parsed.history; break; }
      await new Promise((r) => setTimeout(r, 50));
    }
    assert.ok(history, "l'historique doit contenir le tour agent sous 5s");
  } finally { await stopServer(srv); }
});

test("15. POST /api/chat (concurrence) : deux agents distincts appeles presque simultanement, aucune contamination du marqueur entre eux", async () => {
  const srv = await startServer(`
    m.runOnce = async (cliAgent) => {
      if (cliAgent === "codex") {
        return { code: 0, output: "Codex: succes apparent.", diagnostics: "", error: null, sandboxNotWritable: true };
      }
      return { code: 0, output: "Claude: succes normal.", diagnostics: "", error: null, sandboxNotWritable: false };
    };
  `);
  try {
    const [codexRes, claudeRes] = await Promise.all([
      request(srv.port, { method: "POST", path: "/api/chat", headers: HEADERS(srv) }, { agent: "codex", message: "A" }),
      request(srv.port, { method: "POST", path: "/api/chat", headers: HEADERS(srv) }, { agent: "claude", message: "B" }),
    ]);
    assert.equal(codexRes.status, 200);
    assert.equal(claudeRes.status, 200);

    const deadline = Date.now() + 5000;
    let codexHistory = null;
    let claudeHistory = null;
    while (Date.now() < deadline && (!codexHistory || !claudeHistory)) {
      if (!codexHistory) {
        const r = JSON.parse((await request(srv.port, { method: "GET", path: "/api/chat/codex", headers: HEADERS(srv) })).body);
        if (r.history && r.history.length >= 2) codexHistory = r.history;
      }
      if (!claudeHistory) {
        const r = JSON.parse((await request(srv.port, { method: "GET", path: "/api/chat/claude", headers: HEADERS(srv) })).body);
        if (r.history && r.history.length >= 2) claudeHistory = r.history;
      }
      if (!codexHistory || !claudeHistory) await new Promise((r) => setTimeout(r, 50));
    }
    assert.ok(codexHistory && claudeHistory, "les deux historiques doivent etre observables sous 5s");
    assert.equal(codexHistory[1].reason, "SANDBOX_NOT_WRITABLE", "le marqueur de Codex ne doit pas disparaitre");
    assert.equal(claudeHistory[1].reason, undefined, "le marqueur de Codex ne doit jamais contaminer le tour de Claude execute en parallele");
  } finally { await stopServer(srv); }
});

// --- SEC-P1E : result.codexSandbox (audit du sandbox reellement applique,
// calcule par runOnce reel, ici simule par le stub) jusqu'au tour de chat ---

const P1E_DOWNGRADED = {
  applicable: true,
  code: "CODEX_SANDBOX_DOWNGRADED",
  configFailure: true,
  verified: false,
  requestedMode: "workspace-write",
  appliedMode: "read-only",
  rejections: [{ kind: "blocked_by_policy", detail: "x" }],
  reasons: ["applied_stricter_than_requested"],
};

async function p1eChatHistory(srv, calls) {
  const chatRes = await request(srv.port, { method: "POST", path: "/api/chat", headers: HEADERS(srv) }, { agent: "codex", message: "Cree un fichier" });
  assert.equal(chatRes.status, 200);
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    const parsed = JSON.parse((await request(srv.port, { method: "GET", path: "/api/chat/codex", headers: HEADERS(srv) })).body);
    if (parsed.history && parsed.history.length >= 2) return parsed.history;
    await new Promise((r) => setTimeout(r, 50));
  }
  assert.fail("l'historique doit contenir le tour agent sous 5s");
}

test("16. SEC-P1E POST /api/chat : code 0 + sandbox DOWNGRADED -> texte reel conserve, avertissement precis, raison et modes exposes a l'UI", async () => {
  const srv = await startServer(`
    m.runOnce = async () => ({ code: 0, output: "Fichier cree (reponse du modele).", diagnostics: "", error: null, sandboxNotWritable: false, codexSandbox: ${JSON.stringify(P1E_DOWNGRADED)} });
  `);
  try {
    const history = await p1eChatHistory(srv);
    assert.match(history[1].text, /Fichier cree \(reponse du modele\)\./, "jamais masque");
    assert.match(history[1].text, /\[sandbox Codex restreint\].*read-only.*workspace-write/);
    assert.equal(history[1].reason, "CODEX_SANDBOX_DOWNGRADED");
    assert.deepEqual(history[1].sandbox, { requested: "workspace-write", applied: "read-only" });
  } finally { await stopServer(srv); }
});

test("17. SEC-P1E POST /api/chat : code != 0 + sandbox DOWNGRADED -> diagnostic existant precede de la cause etablie", async () => {
  const srv = await startServer(`
    m.runOnce = async () => ({ code: 1, output: "", diagnostics: "DIAG_BRUT", error: null, sandboxNotWritable: false, codexSandbox: ${JSON.stringify(P1E_DOWNGRADED)} });
  `);
  try {
    const history = await p1eChatHistory(srv);
    assert.match(history[1].text, /^\[CODEX_SANDBOX_DOWNGRADED\] Codex a applique le sandbox read-only au lieu de workspace-write\./);
    assert.match(history[1].text, /DIAG_BRUT/, "le diagnostic brut reste affiche");
    assert.equal(history[1].reason, "CODEX_SANDBOX_DOWNGRADED");
  } finally { await stopServer(srv); }
});

test("18. SEC-P1E POST /api/chat : UNVERIFIED sans autre indice (simple absence d'en-tete) -> aucune raison, texte inchange", async () => {
  const srv = await startServer(`
    m.runOnce = async () => ({ code: 0, output: "Reponse normale.", diagnostics: "", error: null, sandboxNotWritable: false,
      codexSandbox: { applicable: true, code: "CODEX_SANDBOX_UNVERIFIED", configFailure: false, verified: false, requestedMode: "workspace-write", appliedMode: null, rejections: [], reasons: ["header_missing"] } });
  `);
  try {
    const history = await p1eChatHistory(srv);
    assert.equal(history[1].text, "Reponse normale.");
    assert.equal(history[1].reason, undefined);
  } finally { await stopServer(srv); }
});

test("19. SEC-P1E POST /api/chat : refus legitime (COMMAND_REJECTED) -> raison informative, texte inchange, UN SEUL appel (aucune nouvelle tentative)", async () => {
  const srv = await startServer(`
    globalThis.__p1eCalls = 0;
    m.runOnce = async () => {
      globalThis.__p1eCalls += 1;
      require("fs").writeFileSync(require("path").join(require("os").homedir(), "p1e-calls.txt"), String(globalThis.__p1eCalls));
      return { code: 0, output: "Commande refusee par la politique.", diagnostics: "", error: null, sandboxNotWritable: false,
        codexSandbox: { applicable: true, code: "CODEX_COMMAND_REJECTED", configFailure: false, verified: true, requestedMode: "workspace-write", appliedMode: "workspace-write", rejections: [{ kind: "blocked_by_policy", detail: "x" }], reasons: ["command_rejected_by_policy"] } };
    };
  `);
  try {
    const history = await p1eChatHistory(srv);
    assert.equal(history[1].text, "Commande refusee par la politique.");
    assert.equal(history[1].reason, "CODEX_COMMAND_REJECTED");
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(fs.readFileSync(path.join(srv.home, "p1e-calls.txt"), "utf8"), "1");
  } finally { await stopServer(srv); }
});
