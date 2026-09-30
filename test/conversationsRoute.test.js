// test/conversationsRoute.test.js — historique des conversations (Etape 1) :
// couverture HTTP REELLE de POST/GET /api/projects/:projectId/conversations*
// et du cablage conversationId dans POST /api/chat. Meme harnais que
// test/chatRoute.test.js/test/timelineRoute.test.js : spawn de server.js
// comme process REEL, requetes HTTP brutes, USERPROFILE/HOME redirige vers
// un dossier temporaire dedie (jamais le vrai ~/.agent-dashboard/* de la
// machine qui execute ces tests — isole aussi orchestrator-state.json ET les
// fichiers de transcript sous ~/.agent-dashboard/conversations/, tous deux
// derives de os.homedir()).
//
// Aucun vrai CLI Claude/Codex n'est jamais invoque : runOnce est stubbe a
// chaque fois avant d'envoyer la moindre requete (voir test/chatRoute.test.js
// pour ce meme precedent).

const test = require("node:test");
const assert = require("node:assert/strict");
const http = require("http");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawn } = require("child_process");
const WebSocket = require("ws");

const SERVER_PATH = require.resolve("../server");

// Windows reserve dynamiquement des plages de ports TCP entieres (Hyper-V/
// WSL/Docker NAT — voir `netsh interface ipv4 show excludedportrange
// protocol=tcp`) : un port qui tombe dans une de ces plages echoue au
// listen() avec EACCES, INDEPENDAMMENT de tout autre process/fichier de
// test — meme cause racine identifiee et corrigee pour
// test/timelineRoute.test.js/test/classicOrchestration.test.js (PID/port
// instrumentes, verifie qu'il ne s'agissait jamais d'une collision entre
// fichiers). Meme correctif ici : `attempt` decale de 1000 a chaque nouvel
// essai, jamais une plage elargie au hasard.
function port(attempt = 0) {
  return 47000 + (process.pid % 1000) + attempt * 1000;
}

function isPortBindFailure(stderrText) {
  return /listen (EACCES|EADDRINUSE)/.test(stderrText || "");
}

function request(p, { method = "GET", path: reqPath = "/api/config", headers = {} } = {}, body) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { hostname: "127.0.0.1", port: p, method, path: reqPath, headers: { "Content-Type": "application/json", ...headers } },
      (res) => {
        let text = "";
        res.setEncoding("utf8");
        res.on("data", (chunk) => { text += chunk; });
        res.on("end", () => resolve({ status: res.statusCode, body: text }));
      }
    );
    req.on("error", reject);
    if (body !== undefined) req.end(JSON.stringify(body));
    else req.end();
  });
}

function tempHomeDir() {
  return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "conv-route-home-")));
}

function tempProjectDir(prefix = "conv-route-proj-") {
  return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
}

function startServerOnce(p, setupScript) {
  return new Promise((resolve, reject) => {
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
      env: { ...process.env, USERPROFILE: home, HOME: home },
    });
    let out = "";
    let err = "";
    const timer = setTimeout(() => {
      child.kill();
      const failure = new Error(`server did not start\nstdout:${out}\nstderr:${err}`);
      failure.stderrText = err;
      reject(failure);
    }, 10000);
    child.stdout.on("data", (d) => {
      out += d.toString();
      const m = out.match(/READY:([^\r\n]+)/);
      if (m) {
        clearTimeout(timer);
        // `home` expose (Etape 2) pour ecrire de VRAIS fichiers de session
        // Claude/Codex sous <home>/.claude/.codex, lus par le process enfant
        // via os.homedir() (USERPROFILE redirige ci-dessus) — jamais le vrai
        // ~/.claude ou ~/.codex de la machine qui execute ces tests.
        resolve({ child, port: p, cookie: m[1].trim(), home });
      }
    });
    child.stderr.on("data", (d) => { err += d.toString(); });
    child.on("error", reject);
  });
}

// Re-essaie avec un port DECALE (voir port() ci-dessus) uniquement si
// l'echec est bien un echec de liaison de port (EACCES/EADDRINUSE) — jamais
// un retry aveugle qui masquerait une vraie regression applicative. Borne a
// 4 tentatives, meme discipline que test/timelineRoute.test.js/
// test/classicOrchestration.test.js.
async function startServer(setupScript = "", attempt = 0) {
  const MAX_ATTEMPTS = 4;
  try {
    return await startServerOnce(port(attempt), setupScript);
  } catch (err) {
    if (attempt + 1 < MAX_ATTEMPTS && isPortBindFailure(err.stderrText)) {
      return startServer(setupScript, attempt + 1);
    }
    throw err;
  }
}

function stopServer(srv) {
  if (srv && srv.child) srv.child.kill();
}

const HEADERS = (srv) => ({ Host: `localhost:${srv.port}`, Origin: `http://localhost:${srv.port}`, Cookie: srv.cookie });

async function switchProject(srv, dir) {
  const res = await request(srv.port, { method: "POST", path: "/api/config", headers: HEADERS(srv) }, { dir });
  assert.equal(res.status, 200, `POST /api/config vers ${dir} doit reussir : ${res.body}`);
  const stateRes = await request(srv.port, { path: "/api/team/state", headers: HEADERS(srv) });
  assert.equal(stateRes.status, 200);
  return JSON.parse(stateRes.body).projectId;
}

// Meme precedent que test/classicOrchestration.test.js : client WebSocket
// reel, seul canal qui expose "chat-turn-save-failed" (aucune route GET
// pour cet evenement, voir server.js).
function openWs(srv) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${srv.port}`, { headers: HEADERS(srv) });
    const messages = [];
    ws.on("message", (raw) => {
      try { messages.push(JSON.parse(raw.toString())); } catch { /* ignore non-JSON */ }
    });
    ws.on("open", () => resolve({ ws, messages }));
    ws.on("error", reject);
  });
}

async function waitUntil(fn, { timeoutMs = 8000, intervalMs = 50 } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (true) {
    const result = fn();
    if (result) return result;
    if (Date.now() > deadline) throw new Error("waitUntil: timeout");
    await new Promise((r) => setTimeout(r, intervalMs));
  }
}

// Historique des conversations (Etape 2) : ecrit un VRAI fichier de session
// Claude/Codex sous <home>/.claude ou .codex, meme format que celui observe
// sur une vraie installation (voir orchestrator/sessionIds.js et
// test/teamServiceConversations.test.js pour ce meme precedent au niveau
// teamService). `home` DOIT etre celui renvoye par startServer() ci-dessus
// (le process enfant y lit os.homedir() via USERPROFILE redirige) — jamais
// le vrai ~/.claude ou ~/.codex de la machine qui execute ces tests.
function writeClaudeSessionFile(home, sessionId, cwd) {
  const dir = path.join(home, ".claude", "projects", "some-encoded-project-folder");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, `${sessionId}.jsonl`),
    `${JSON.stringify({ type: "ai-title", aiTitle: "x" })}\n${JSON.stringify({ type: "user", cwd })}\n`,
    "utf8"
  );
}

function writeCodexSessionFile(home, sessionId, cwd) {
  const dir = path.join(home, ".codex", "sessions", "2026", "01", "01");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, `rollout-2026-01-01T00-00-00-${sessionId}.jsonl`),
    `${JSON.stringify({ type: "session_meta", payload: { session_id: sessionId, cwd } })}\n`,
    "utf8"
  );
}

// --- Validation avant toute autorite projet -----------------------------

test("1. POST /api/projects/:projectId/conversations : projectId malforme -> 400 INVALID_PROJECT_ID, jamais d'appel CLI", async () => {
  const srv = await startServer(`m.runOnce = async () => { throw new Error("ne doit jamais etre appele"); };`);
  try {
    const res = await request(srv.port, { method: "POST", path: "/api/projects/pas-un-id/conversations", headers: HEADERS(srv) }, { agent: "claude" });
    assert.equal(res.status, 400);
    assert.equal(JSON.parse(res.body).code, "INVALID_PROJECT_ID");
  } finally { stopServer(srv); }
});

test("2. GET /api/projects/:projectId/conversations/:id : projet jamais ouvert -> 404 PROJECT_NOT_FOUND", async () => {
  const srv = await startServer();
  try {
    const unknown = "d".repeat(16);
    const res = await request(srv.port, { path: `/api/projects/${unknown}/conversations/x`, headers: HEADERS(srv) });
    assert.equal(res.status, 404);
    assert.equal(JSON.parse(res.body).code, "PROJECT_NOT_FOUND");
  } finally { stopServer(srv); }
});

// --- Flux complet : creer, lister, rouvrir --------------------------------

test("3. Creation, liste, reouverture : flux complet via de vrais changements de projet", async () => {
  const srv = await startServer();
  try {
    const dir = tempProjectDir();
    const projectId = await switchProject(srv, dir);

    const createRes = await request(
      srv.port,
      { method: "POST", path: `/api/projects/${projectId}/conversations`, headers: HEADERS(srv) },
      { agent: "claude" }
    );
    assert.equal(createRes.status, 200);
    const created = JSON.parse(createRes.body).conversation;
    assert.equal(created.projectId, projectId);
    assert.equal(created.agent, "claude");
    assert.equal(created.turnCount, 0);

    const listRes = await request(srv.port, { path: `/api/projects/${projectId}/conversations`, headers: HEADERS(srv) });
    assert.equal(listRes.status, 200);
    const list = JSON.parse(listRes.body);
    assert.equal(list.conversations.length, 1);
    assert.equal(list.conversations[0].id, created.id);
    assert.equal("turns" in list.conversations[0], false, "la liste ne doit jamais porter le transcript");

    const getRes = await request(srv.port, { path: `/api/projects/${projectId}/conversations/${created.id}`, headers: HEADERS(srv) });
    assert.equal(getRes.status, 200);
    const detail = JSON.parse(getRes.body);
    assert.deepEqual(detail.turns, []);
    assert.equal(detail.conversation.id, created.id);
  } finally { stopServer(srv); }
});

test("4. Isolation : une conversation du projet A n'apparait jamais dans la liste du projet B", async () => {
  const srv = await startServer();
  try {
    const dirA = tempProjectDir();
    const projectA = await switchProject(srv, dirA);
    await request(srv.port, { method: "POST", path: `/api/projects/${projectA}/conversations`, headers: HEADERS(srv) }, { agent: "claude" });

    const dirB = tempProjectDir();
    const projectB = await switchProject(srv, dirB);
    const listB = await request(srv.port, { path: `/api/projects/${projectB}/conversations`, headers: HEADERS(srv) });
    assert.deepEqual(JSON.parse(listB.body), { ok: true, projectId: projectB, conversations: [] });

    const listA = await request(srv.port, { path: `/api/projects/${projectA}/conversations`, headers: HEADERS(srv) });
    assert.equal(JSON.parse(listA.body).conversations.length, 1);
  } finally { stopServer(srv); }
});

// --- Exigence centrale de l'Etape 1 : rouvrir n'appelle JAMAIS runOnce ----
// Preuve DIRECTE, pas indirecte : runOnce ecrit son nombre d'appels dans un
// fichier compteur partage entre le process serveur (enfant) et ce test
// (parent) — seul canal simple entre les deux process. Le compteur doit
// rester a "0" apres N reouvertures, quel que soit N.

test("5. GET (reouverture) d'une conversation n'appelle JAMAIS runOnce, meme avec des tours deja persistes", async () => {
  const counterFile = path.join(fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "conv-route-counter-"))), "runonce-calls.txt");
  const escapedCounterFile = JSON.stringify(counterFile);
  const srv = await startServer(`
    const fsMod = require("fs");
    let calls = 0;
    fsMod.writeFileSync(${escapedCounterFile}, "0", "utf8");
    m.runOnce = async () => {
      calls += 1;
      fsMod.writeFileSync(${escapedCounterFile}, String(calls), "utf8");
      return { code: 0, output: "ne devrait jamais s'executer" };
    };
  `);
  try {
    const dir = tempProjectDir();
    const projectId = await switchProject(srv, dir);
    const createRes = await request(
      srv.port,
      { method: "POST", path: `/api/projects/${projectId}/conversations`, headers: HEADERS(srv) },
      { agent: "claude" }
    );
    const created = JSON.parse(createRes.body).conversation;

    // Reouvre plusieurs fois de suite : une lecture pure, jamais un
    // demarrage d'agent, quel que soit le nombre d'appels.
    for (let i = 0; i < 3; i++) {
      const getRes = await request(srv.port, { path: `/api/projects/${projectId}/conversations/${created.id}`, headers: HEADERS(srv) });
      assert.equal(getRes.status, 200);
    }

    assert.equal(fs.readFileSync(counterFile, "utf8"), "0", "runOnce ne doit jamais avoir ete appele par une reouverture");
  } finally { stopServer(srv); }
});

// --- POST /api/chat : cablage conversationId ------------------------------

test("6. POST /api/chat avec un conversationId inconnu -> erreur explicite AVANT tout appel a runOnce, jamais d'agent lance", async () => {
  const srv = await startServer(`
    m.runOnce = async () => { throw new Error("ne doit jamais etre appele pour un conversationId invalide"); };
  `);
  try {
    const dir = tempProjectDir();
    await switchProject(srv, dir);
    const res = await request(
      srv.port,
      { method: "POST", path: "/api/chat", headers: HEADERS(srv) },
      { agent: "claude", message: "salut", conversationId: "id-invente" }
    );
    assert.equal(res.status, 404);
    assert.equal(JSON.parse(res.body).code, "CONVERSATION_NOT_FOUND");
  } finally { stopServer(srv); }
});

test("7. POST /api/chat avec conversationId valide : le tour utilisateur ET le tour agent (stubbe) sont persistes dans CETTE conversation", async () => {
  const srv = await startServer(`
    m.runOnce = async () => ({ code: 0, output: "Reponse stubbee, jamais un vrai CLI." });
  `);
  try {
    const dir = tempProjectDir();
    const projectId = await switchProject(srv, dir);
    const createRes = await request(
      srv.port,
      { method: "POST", path: `/api/projects/${projectId}/conversations`, headers: HEADERS(srv) },
      { agent: "claude" }
    );
    const created = JSON.parse(createRes.body).conversation;

    const chatRes = await request(
      srv.port,
      { method: "POST", path: "/api/chat", headers: HEADERS(srv) },
      { agent: "claude", message: "Bonjour", conversationId: created.id }
    );
    assert.equal(chatRes.status, 200);

    const deadline = Date.now() + 5000;
    let turns = null;
    while (Date.now() < deadline) {
      const getRes = await request(srv.port, { path: `/api/projects/${projectId}/conversations/${created.id}`, headers: HEADERS(srv) });
      const parsed = JSON.parse(getRes.body);
      if (parsed.turns && parsed.turns.length >= 2) { turns = parsed.turns; break; }
      await new Promise((r) => setTimeout(r, 50));
    }
    assert.ok(turns, "le transcript persiste doit contenir le tour utilisateur ET le tour agent sous 5s");
    assert.equal(turns[0].role, "user");
    assert.equal(turns[0].text, "Bonjour");
    assert.equal(turns[1].role, "agent");
    assert.equal(turns[1].text, "Reponse stubbee, jamais un vrai CLI.");

    const listRes = await request(srv.port, { path: `/api/projects/${projectId}/conversations`, headers: HEADERS(srv) });
    const list = JSON.parse(listRes.body);
    assert.equal(list.conversations[0].turnCount, 2);
    assert.equal(list.conversations[0].title, "Bonjour");
  } finally { stopServer(srv); }
});

test("8. POST /api/chat SANS conversationId : comportement inchange (non-regression, meme contrat qu'avant l'Etape 1)", async () => {
  const srv = await startServer(`
    m.runOnce = async () => ({ code: 0, output: "Reponse stubbee." });
  `);
  try {
    const dir = tempProjectDir();
    await switchProject(srv, dir);
    const res = await request(srv.port, { method: "POST", path: "/api/chat", headers: HEADERS(srv) }, { agent: "claude", message: "Bonjour" });
    assert.equal(res.status, 200);
    assert.equal(JSON.parse(res.body).ok, true);
  } finally { stopServer(srv); }
});

// --- Correctifs de revue Etape 1 --------------------------------------

test("9. POST .../turns (re-essai direct) : appelee deux fois avec le MEME turn.id, jamais de doublon dans le transcript", async () => {
  const srv = await startServer();
  try {
    const dir = tempProjectDir();
    const projectId = await switchProject(srv, dir);
    const createRes = await request(
      srv.port,
      { method: "POST", path: `/api/projects/${projectId}/conversations`, headers: HEADERS(srv) },
      { agent: "claude" }
    );
    const created = JSON.parse(createRes.body).conversation;
    const turn = { id: "retry-turn-1", role: "agent", text: "Reponse re-essayee", time: 12345 };

    const first = await request(
      srv.port,
      { method: "POST", path: `/api/projects/${projectId}/conversations/${created.id}/turns`, headers: HEADERS(srv) },
      { agent: "claude", turn }
    );
    assert.equal(first.status, 200);
    assert.equal(JSON.parse(first.body).conversation.turnCount, 1);

    const second = await request(
      srv.port,
      { method: "POST", path: `/api/projects/${projectId}/conversations/${created.id}/turns`, headers: HEADERS(srv) },
      { agent: "claude", turn }
    );
    assert.equal(second.status, 200);
    assert.equal(JSON.parse(second.body).conversation.turnCount, 1, "un re-essai avec le meme id ne doit jamais incrementer turnCount");

    const getRes = await request(srv.port, { path: `/api/projects/${projectId}/conversations/${created.id}`, headers: HEADERS(srv) });
    assert.deepEqual(JSON.parse(getRes.body).turns, [turn], "le transcript ne doit contenir qu'UNE seule copie du tour");
  } finally { stopServer(srv); }
});

test("10. Echec reel de sauvegarde du tour agent : diffusion WS 'chat-turn-save-failed' avec de quoi re-essayer, puis re-essai reussi SANS doublon", async () => {
  // teamService.appendConversationTurn (expose via m.teamService, voir
  // server.js module.exports) est monkey-patche pour echouer UNIQUEMENT au
  // 2e appel (le tour utilisateur, synchrone et bloquant AVANT toute
  // reponse HTTP, doit reussir normalement ; le tour agent, sauvegarde en
  // best-effort APRES la reponse deja partie, echoue une fois puis
  // reussit au re-essai) — simule fidelement un vrai echec d'ecriture
  // disque transitoire, sans avoir besoin de casser reellement le disque.
  const srv = await startServer(`
    m.runOnce = async () => ({ code: 0, output: "Reponse stubbee, jamais un vrai CLI." });
    const originalAppend = m.teamService.appendConversationTurn.bind(m.teamService);
    let callCount = 0;
    m.teamService.appendConversationTurn = (args) => {
      callCount += 1;
      if (callCount === 2) { throw new Error("echec simule d'ecriture disque"); }
      return originalAppend(args);
    };
  `);
  try {
    const dir = tempProjectDir();
    const projectId = await switchProject(srv, dir);
    const createRes = await request(
      srv.port,
      { method: "POST", path: `/api/projects/${projectId}/conversations`, headers: HEADERS(srv) },
      { agent: "claude" }
    );
    const created = JSON.parse(createRes.body).conversation;

    const { ws, messages } = await openWs(srv);
    try {
      const chatRes = await request(
        srv.port,
        { method: "POST", path: "/api/chat", headers: HEADERS(srv) },
        { agent: "claude", message: "Bonjour", conversationId: created.id }
      );
      assert.equal(chatRes.status, 200);

      const failedMsg = await waitUntil(() => messages.find((m) => m.type === "chat-turn-save-failed"));
      assert.equal(failedMsg.agent, "claude");
      assert.equal(failedMsg.projectId, projectId);
      assert.equal(failedMsg.conversationId, created.id);
      assert.equal(failedMsg.turn.role, "agent");
      assert.equal(failedMsg.turn.text, "Reponse stubbee, jamais un vrai CLI.");
      assert.equal(typeof failedMsg.turn.id, "string");
      assert.ok(failedMsg.turn.id.length > 0, "le tour non sauvegarde doit porter un id stable pour permettre un re-essai");

      // Le tour reste visible normalement malgre l'echec (l'agent a
      // reellement repondu) -- verifie via le broadcast "chat" standard,
      // deja recu avant "chat-turn-save-failed" (voir l'ordre dans server.js).
      const normalMsg = messages.find((m) => m.type === "chat" && m.turn && m.turn.id === failedMsg.turn.id);
      assert.ok(normalMsg, "le tour agent doit avoir ete diffuse normalement AVANT la notification d'echec");

      // A ce stade, le transcript persiste ne doit PAS contenir ce tour
      // (l'ecriture a reellement echoue) -- seul le tour utilisateur y est.
      const beforeRetry = await request(srv.port, { path: `/api/projects/${projectId}/conversations/${created.id}`, headers: HEADERS(srv) });
      assert.equal(JSON.parse(beforeRetry.body).turns.length, 1, "seul le tour utilisateur doit etre persiste avant le re-essai");

      // Re-essai via la route dediee (meme turn.id que celui diffuse) --
      // callCount est maintenant a 3, l'echec simule ne visait que le 2e appel.
      const retryRes = await request(
        srv.port,
        { method: "POST", path: `/api/projects/${projectId}/conversations/${created.id}/turns`, headers: HEADERS(srv) },
        { agent: "claude", turn: failedMsg.turn }
      );
      assert.equal(retryRes.status, 200);
      assert.equal(JSON.parse(retryRes.body).conversation.turnCount, 2);

      const afterRetry = await request(srv.port, { path: `/api/projects/${projectId}/conversations/${created.id}`, headers: HEADERS(srv) });
      const afterTurns = JSON.parse(afterRetry.body).turns;
      assert.equal(afterTurns.length, 2, "le tour agent doit maintenant etre persiste, sans jamais dupliquer le tour utilisateur");
      assert.equal(afterTurns.filter((t) => t.id === failedMsg.turn.id).length, 1, "jamais plus d'une copie du tour agent re-essaye");

      // Un DEUXIEME re-essai (ex. double-clic) reste sans danger.
      const secondRetry = await request(
        srv.port,
        { method: "POST", path: `/api/projects/${projectId}/conversations/${created.id}/turns`, headers: HEADERS(srv) },
        { agent: "claude", turn: failedMsg.turn }
      );
      assert.equal(JSON.parse(secondRetry.body).conversation.turnCount, 2, "un second re-essai ne doit jamais dupliquer davantage");
    } finally {
      ws.close();
    }
  } finally { stopServer(srv); }
});

// --- Historique des conversations, Etape 2 : reprise explicite verifiee ---

test("11. POST .../resume : fichier de session Claude reel present -> succes, jamais d'appel a runOnce", async () => {
  const srv = await startServer(`
    m.runOnce = async () => { throw new Error("resumeConversation ne doit jamais appeler runOnce"); };
  `);
  try {
    const dir = tempProjectDir();
    const projectId = await switchProject(srv, dir);
    const createRes = await request(
      srv.port,
      { method: "POST", path: `/api/projects/${projectId}/conversations`, headers: HEADERS(srv) },
      { agent: "claude" }
    );
    const created = JSON.parse(createRes.body).conversation;
    assert.ok(created.claudeSessionId, "precondition : un id est assigne des la creation");
    writeClaudeSessionFile(srv.home, created.claudeSessionId, dir);

    const resumeRes = await request(
      srv.port,
      { method: "POST", path: `/api/projects/${projectId}/conversations/${created.id}/resume`, headers: HEADERS(srv) }
    );
    assert.equal(resumeRes.status, 200);
    const body = JSON.parse(resumeRes.body);
    assert.equal(body.ok, true);
    assert.equal(body.conversation.claudeSessionId, created.claudeSessionId);
  } finally { stopServer(srv); }
});

test("12. POST .../resume : aucun fichier de session reel -> 409 SESSION_NOT_VERIFIABLE, jamais d'appel a runOnce", async () => {
  const srv = await startServer(`
    m.runOnce = async () => { throw new Error("resumeConversation ne doit jamais appeler runOnce"); };
  `);
  try {
    const dir = tempProjectDir();
    const projectId = await switchProject(srv, dir);
    const createRes = await request(
      srv.port,
      { method: "POST", path: `/api/projects/${projectId}/conversations`, headers: HEADERS(srv) },
      { agent: "claude" }
    );
    const created = JSON.parse(createRes.body).conversation;

    const resumeRes = await request(
      srv.port,
      { method: "POST", path: `/api/projects/${projectId}/conversations/${created.id}/resume`, headers: HEADERS(srv) }
    );
    assert.equal(resumeRes.status, 409);
    assert.equal(JSON.parse(resumeRes.body).code, "SESSION_NOT_VERIFIABLE");
  } finally { stopServer(srv); }
});

test("13. POST /api/chat resume:true sans conversationId -> 400 MISSING_CONVERSATION_ID, jamais d'appel a runOnce", async () => {
  const srv = await startServer(`
    m.runOnce = async () => { throw new Error("ne doit jamais etre appele"); };
  `);
  try {
    const dir = tempProjectDir();
    await switchProject(srv, dir);
    const res = await request(srv.port, { method: "POST", path: "/api/chat", headers: HEADERS(srv) }, { agent: "claude", message: "salut", resume: true });
    assert.equal(res.status, 400);
    assert.equal(JSON.parse(res.body).code, "MISSING_CONVERSATION_ID");
  } finally { stopServer(srv); }
});

test("14. POST /api/chat resume:true avec une session non verifiable -> refus explicite AVANT tout appel a runOnce", async () => {
  const srv = await startServer(`
    m.runOnce = async () => { throw new Error("ne doit jamais etre appele pour une reprise refusee"); };
  `);
  try {
    const dir = tempProjectDir();
    const projectId = await switchProject(srv, dir);
    const createRes = await request(
      srv.port,
      { method: "POST", path: `/api/projects/${projectId}/conversations`, headers: HEADERS(srv) },
      { agent: "claude" }
    );
    const created = JSON.parse(createRes.body).conversation;
    // Aucun fichier de session ecrit : la reprise doit etre refusee.
    const res = await request(
      srv.port,
      { method: "POST", path: "/api/chat", headers: HEADERS(srv) },
      { agent: "claude", message: "salut", conversationId: created.id, resume: true }
    );
    assert.equal(res.status, 409);
    assert.equal(JSON.parse(res.body).code, "SESSION_NOT_VERIFIABLE");
  } finally { stopServer(srv); }
});

test("15. POST /api/chat resume:true avec une session verifiee : runOnce recoit resumeSessionId (jamais assignSessionId, jamais continueSession pris en compte)", async () => {
  const srv = await startServer(`
    m.runOnce = async (agent, prompt, tools, continueSession, options) => ({
      code: 0,
      output: "ARGS:" + JSON.stringify({ continueSession, resumeSessionId: options.resumeSessionId, assignSessionId: options.assignSessionId }),
    });
  `);
  try {
    const dir = tempProjectDir();
    const projectId = await switchProject(srv, dir);
    const createRes = await request(
      srv.port,
      { method: "POST", path: `/api/projects/${projectId}/conversations`, headers: HEADERS(srv) },
      { agent: "claude" }
    );
    const created = JSON.parse(createRes.body).conversation;
    writeClaudeSessionFile(srv.home, created.claudeSessionId, dir);

    const chatRes = await request(
      srv.port,
      { method: "POST", path: "/api/chat", headers: HEADERS(srv) },
      { agent: "claude", message: "salut", conversationId: created.id, resume: true }
    );
    assert.equal(chatRes.status, 200);

    const turns = await waitUntil(async () => {
      const r = await request(srv.port, { path: `/api/projects/${projectId}/conversations/${created.id}`, headers: HEADERS(srv) });
      const parsed = JSON.parse(r.body);
      return parsed.turns && parsed.turns.length >= 2 ? parsed.turns : null;
    });
    const agentText = turns[1].text;
    assert.ok(agentText.startsWith("ARGS:"));
    const args = JSON.parse(agentText.slice("ARGS:".length));
    assert.equal(args.resumeSessionId, created.claudeSessionId);
    assert.equal(args.assignSessionId, null);
  } finally { stopServer(srv); }
});

test("16. POST /api/chat SANS resume, premier tour d'une conversation claude neuve : runOnce recoit assignSessionId (jamais resumeSessionId)", async () => {
  const srv = await startServer(`
    m.runOnce = async (agent, prompt, tools, continueSession, options) => ({
      code: 0,
      output: "ARGS:" + JSON.stringify({ continueSession, resumeSessionId: options.resumeSessionId, assignSessionId: options.assignSessionId }),
    });
  `);
  try {
    const dir = tempProjectDir();
    const projectId = await switchProject(srv, dir);
    const createRes = await request(
      srv.port,
      { method: "POST", path: `/api/projects/${projectId}/conversations`, headers: HEADERS(srv) },
      { agent: "claude" }
    );
    const created = JSON.parse(createRes.body).conversation;

    const chatRes = await request(
      srv.port,
      { method: "POST", path: "/api/chat", headers: HEADERS(srv) },
      { agent: "claude", message: "premier message", conversationId: created.id }
    );
    assert.equal(chatRes.status, 200);

    const turns = await waitUntil(async () => {
      const r = await request(srv.port, { path: `/api/projects/${projectId}/conversations/${created.id}`, headers: HEADERS(srv) });
      const parsed = JSON.parse(r.body);
      return parsed.turns && parsed.turns.length >= 2 ? parsed.turns : null;
    });
    const args = JSON.parse(turns[1].text.slice("ARGS:".length));
    assert.equal(args.assignSessionId, created.claudeSessionId);
    assert.equal(args.resumeSessionId, null);
  } finally { stopServer(srv); }
});

test("17. Verrou d'execution preserve : busy[agent]=true + resume:true -> 409, jamais d'appel a runOnce", async () => {
  const srv = await startServer(`
    m.busy.claude = true;
    m.runOnce = async () => { throw new Error("ne doit jamais etre appele pendant que busy est vrai"); };
  `);
  try {
    const dir = tempProjectDir();
    const projectId = await switchProject(srv, dir);
    const res = await request(
      srv.port,
      { method: "POST", path: "/api/chat", headers: HEADERS(srv) },
      { agent: "claude", message: "salut", conversationId: "peu-importe", resume: true }
    );
    assert.equal(res.status, 409);
  } finally { stopServer(srv); }
});
