const test = require("node:test");
const assert = require("node:assert/strict");
const http = require("http");
const { spawn } = require("child_process");
const WebSocket = require("ws");
const fs = require("fs");
const os = require("os");
const path = require("path");

const PORT = 47000 + (process.pid % 1000);
const HOST = `localhost:${PORT}`;
const ORIGIN = `http://${HOST}`;

let child;
let home;
let cookie;
let bootstrap;

// Isolation : jamais le vrai ~/.agent-dashboard/orchestrator-state.json de
// la machine qui execute ces tests (voir test/vmExecutionRoutes.test.js,
// meme modele). server.js ne passe jamais stateFile a createTeamService —
// sans ceci, n'importe quelle ecriture d'etat du process enfant spawne
// ci-dessous atteindrait le vrai profil utilisateur.
function tempHomeDir() {
  return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "local-auth-integ-home-")));
}

function request({ method = "GET", path = "/api/config", headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ hostname: "127.0.0.1", port: PORT, method, path, headers }, (res) => {
      let text = "";
      res.setEncoding("utf8");
      res.on("data", (chunk) => { text += chunk; });
      res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, body: text }));
    });
    req.on("error", reject);
    if (body !== undefined) req.end(JSON.stringify(body));
    else req.end();
  });
}

function startServer() {
  return new Promise((resolve, reject) => {
    // P1.5D (sous-etape 3) : server.js n'appelle plus server.listen()
    // immediatement/synchroniquement a l'import -- l'ouverture reelle du
    // port attend desormais explicitement teamService.recoverStartupState()
    // (voir server.js, "le serveur ne doit pas devenir disponible pendant
    // que le recovery est encore en cours"). Imprimer "READY:" juste apres
    // require() (comme avant cette sous-etape) imprimait donc ce signal
    // AVANT que le port ne soit reellement ouvert -- ce test tentait alors
    // une connexion reelle sur un port pas encore en ecoute (ECONNREFUSED).
    // Attendre explicitement m.serverReady (deja exporte par server.js,
    // deja utilise par main.js) est la correction minimale : le signal
    // "READY" ne doit avoir jamais eu un sens different de "le port ecoute
    // reellement".
    home = tempHomeDir();
    const script = `process.env.PORT=${PORT}; const m=require(${JSON.stringify(require.resolve("../server"))}); m.serverReady.then(() => { console.log("READY:"+m.createElectronSession().cookie); console.log("BOOTSTRAP:"+m.localAuth.createBootstrap()); }).catch((e) => { console.error(e); process.exit(1); });`;
    child = spawn(process.execPath, ["-e", script], {
      stdio: ["ignore", "pipe", "pipe"],
      env: { ...process.env, HOME: home, USERPROFILE: home },
    });
    let output = "";
    const timer = setTimeout(() => reject(new Error("server did not start")), 10000);
    child.stdout.on("data", (chunk) => {
      output += chunk.toString();
      const match = output.match(/READY:([^\r\n]+)/);
      const code = output.match(/BOOTSTRAP:([^\r\n]+)/);
      if (match && code) { clearTimeout(timer); cookie = match[1].trim(); bootstrap = code[1].trim(); resolve(); }
    });
    child.on("error", reject);
  });
}

test.before(async () => { await startServer(); });
// Attend la sortie REELLE de l'enfant AVANT de supprimer son home temporaire
// -- voir test/classicOrchestration.test.js:stopServer, meme motif Windows
// (EBUSY/EPERM si le process n'a pas encore relache ses handles).
test.after(async () => {
  if (child) {
    if (child.exitCode === null && child.signalCode === null) {
      await new Promise((resolve) => {
        child.once("exit", resolve);
        child.kill();
      });
    }
  }
  if (home) fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

test("HTTP middleware enforces session, Host, and Origin on a privileged POST", async () => {
  const accepted = await request({ method: "POST", path: "/api/usage/reset", headers: { Host: HOST, Origin: ORIGIN, Cookie: cookie } });
  assert.equal(accepted.status, 200);
  for (const headers of [
    { Host: HOST, Origin: ORIGIN },
    { Host: HOST, Origin: ORIGIN, Cookie: "agent_dashboard_session=invalid" },
    { Host: `127.0.0.1:${PORT}`, Origin: ORIGIN, Cookie: cookie },
    { Host: HOST, Origin: "http://evil.example", Cookie: cookie },
    { Host: HOST, Cookie: cookie },
    { Host: HOST, Origin: "null", Cookie: cookie },
  ]) {
    const rejected = await request({ method: "POST", path: "/api/usage/reset", headers });
    assert.ok([400, 401, 403].includes(rejected.status));
  }
});

test("authenticated sensitive GET may omit Origin, unauthenticated GET cannot", async () => {
  const allowed = await request({ headers: { Host: HOST, Cookie: cookie } });
  assert.equal(allowed.status, 200);
  const rejected = await request({ headers: { Host: HOST } });
  assert.equal(rejected.status, 401);
});

test("session status exposes only local authentication state", async () => {
  const anonymous = await request({ path: "/api/session/status", headers: { Host: HOST } });
  assert.equal(anonymous.status, 200);
  assert.deepEqual(JSON.parse(anonymous.body), { authenticated: false });
  const authenticated = await request({ path: "/api/session/status", headers: { Host: HOST, Cookie: cookie, Origin: "http://evil.example" } });
  assert.equal(authenticated.status, 200);
  assert.deepEqual(JSON.parse(authenticated.body), { authenticated: true });
  const wrongHost = await request({ path: "/api/session/status", headers: { Host: `127.0.0.1:${PORT}` } });
  assert.equal(wrongHost.status, 400);
});

test("bootstrap exchange is canonical, one-time, and never returns the code", async () => {
  const response = await request({ method: "POST", path: "/api/bootstrap/exchange", headers: { Host: HOST, Origin: ORIGIN, "Content-Type": "application/json" }, body: { code: bootstrap } });
  assert.equal(response.status, 200);
  assert.match(response.headers["set-cookie"][0], /HttpOnly/);
  assert.match(response.headers["set-cookie"][0], /SameSite=Strict/);
  assert.match(response.headers["set-cookie"][0], /Path=\//);
  assert.match(response.headers["set-cookie"][0], /Max-Age=/);
  assert.equal(response.body.includes(bootstrap), false);
  const exchangedCookie = response.headers["set-cookie"][0].split(";", 1)[0];
  const status = await request({ path: "/api/session/status", headers: { Host: HOST, Cookie: exchangedCookie } });
  assert.deepEqual(JSON.parse(status.body), { authenticated: true });
  const replay = await request({ method: "POST", path: "/api/bootstrap/exchange", headers: { Host: HOST, Origin: ORIGIN, "Content-Type": "application/json" }, body: { code: bootstrap } });
  assert.equal(replay.status, 401);
  for (const headers of [{ Host: `127.0.0.1:${PORT}`, Origin: ORIGIN }, { Host: HOST, Origin: "http://evil.example" }, { Host: HOST }, { Host: HOST, Origin: "null" }]) {
    const rejected = await request({ method: "POST", path: "/api/bootstrap/exchange", headers: { ...headers, "Content-Type": "application/json" }, body: { code: "invalid" } });
    assert.ok([400, 403].includes(rejected.status));
  }
});

function openWebSocket(headers) {
  return new Promise((resolve) => {
    const ws = new WebSocket(`ws://127.0.0.1:${PORT}`, { headers });
    let events = 0;
    ws.on("message", () => { events += 1; });
    ws.on("open", () => setTimeout(() => resolve({ ws, accepted: true, events }), 50));
    ws.on("unexpected-response", (_req, res) => resolve({ ws, accepted: false, status: res.statusCode, events }));
    ws.on("error", () => {});
    setTimeout(() => resolve({ ws, accepted: false, events }), 1000);
  });
}

test("WebSocket accepts only authenticated canonical Origin/Host clients", async () => {
  const accepted = await openWebSocket({ Host: HOST, Origin: ORIGIN, Cookie: cookie });
  assert.equal(accepted.accepted, true);
  assert.ok(accepted.events >= 2);
  accepted.ws.close();
  for (const headers of [
    { Host: HOST, Origin: ORIGIN },
    { Host: HOST, Origin: "http://evil.example", Cookie: cookie },
    { Host: HOST, Cookie: cookie },
    { Host: HOST, Origin: "null", Cookie: cookie },
    { Host: `127.0.0.1:${PORT}`, Origin: ORIGIN, Cookie: cookie },
    { Host: HOST, Origin: ORIGIN, Cookie: "agent_dashboard_session=invalid" },
  ]) {
    const rejected = await openWebSocket(headers);
    assert.equal(rejected.accepted, false);
    assert.equal(rejected.events, 0);
    rejected.ws.close();
  }
});
