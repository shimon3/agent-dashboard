const test = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const { spawn } = require("node:child_process");

const SERVER_PATH = require.resolve("../server");
let nextPort = 0;

function createTempDir(prefix) {
  return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
}

function createExchange() {
  const dir = createTempDir("agent-dashboard-vm-execution-route-");
  fs.mkdirSync(path.join(dir, "inbox"));
  fs.mkdirSync(path.join(dir, "outbox"));
  return dir;
}

function request(p, reqPath, body, headers) {
  return new Promise((resolve, reject) => {
    const req = http.request({
      hostname: "127.0.0.1",
      port: p,
      method: "POST",
      path: reqPath,
      headers: { "Content-Type": "application/json", ...headers },
    }, (res) => {
      let text = "";
      res.setEncoding("utf8");
      res.on("data", (chunk) => { text += chunk; });
      res.on("end", () => resolve({ status: res.statusCode, body: text }));
    });
    req.on("error", reject);
    req.end(JSON.stringify(body));
  });
}

// Windows reserve des plages de ports (Hyper-V/WinNAT, voir a8e9913) :
// listen() peut echouer en EACCES/EADDRINUSE independamment du test. On
// re-essaie sur un port DECALE, uniquement pour un echec de liaison de port
// -- jamais un retry aveugle qui masquerait une vraie regression.
function isPortBindFailure(stderrText) {
  return /listen (EACCES|EADDRINUSE)/.test(stderrText || "");
}

async function startServer(exchangeDir, attempt = 0) {
  const MAX_ATTEMPTS = 4;
  const p = 42000 + (process.pid % 1000) * 10 + nextPort++ + attempt * 1000;
  try {
    return await startServerOnce(exchangeDir, p);
  } catch (err) {
    if (attempt + 1 < MAX_ATTEMPTS && isPortBindFailure(err.stderrText)) {
      return startServer(exchangeDir, attempt + 1);
    }
    throw err;
  }
}

function startServerOnce(exchangeDir, p) {
  return new Promise((resolve, reject) => {
    const home = createTempDir("agent-dashboard-vm-execution-home-");
    const script = `
      (async () => {
        process.env.PORT = ${p};
        ${exchangeDir === null
          ? "delete process.env.AGENT_DASHBOARD_VM_EXCHANGE_DIR;"
          : `process.env.AGENT_DASHBOARD_VM_EXCHANGE_DIR = ${JSON.stringify(exchangeDir)};`
        }
        const m = require(${JSON.stringify(SERVER_PATH)});
        await m.serverReady;
        console.log("READY:" + m.createElectronSession().cookie);
      })().catch((err) => {
        console.error("HARNESS_ERROR:" + (err && err.stack || err));
        process.exitCode = 1;
      });
    `;
    const child = spawn(process.execPath, ["-e", script], {
      stdio: ["ignore", "pipe", "pipe"],
      env: { ...process.env, HOME: home, USERPROFILE: home },
    });
    let stdout = "";
    let stderr = "";
    let settled = false;
    const fail = (message) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.kill();
      const err = new Error(`${message}\nstdout:${stdout}\nstderr:${stderr}`);
      err.stderrText = stderr;
      reject(err);
    };
    const timer = setTimeout(() => fail("server did not start"), 10000);
    child.stdout.on("data", (chunk) => {
      stdout += chunk.toString();
      const match = stdout.match(/READY:([^\r\n]+)/);
      if (!match || settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({
        child,
        home,
        port: p,
        headers: {
          Host: `localhost:${p}`,
          Origin: `http://localhost:${p}`,
          Cookie: match[1].trim(),
        },
      });
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk.toString();
      // Echec de demarrage explicite : conclure tout de suite (le process
      // enfant peut rester vivant, voir CI : sinon 10 s d'attente inutile).
      if (/HARNESS_ERROR:/.test(stderr)) fail("server failed to start");
    });
    child.on("error", (err) => fail(`spawn error: ${err.message}`));
    child.on("exit", (code) => fail(`server exited before READY (code ${code})`));
  });
}

function stopServer(server) {
  if (!server) return;
  server.child.kill();
  fs.rmSync(server.home, { recursive: true, force: true });
}

async function waitForJob(exchangeDir) {
  const inbox = path.join(exchangeDir, "inbox");
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    const job = fs.readdirSync(inbox).find((name) => /^job-probe-[A-Za-z0-9_-]+\.txt$/.test(name));
    if (job) return job;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error("VM probe job was not created");
}

test("le probe VM refuse Codex et le runner absent sans fallback", async () => {
  const server = await startServer(null);
  try {
    const codex = await request(
      server.port,
      "/api/vm/execution-probe",
      { provider: "codex" },
      server.headers
    );
    assert.equal(codex.status, 501);
    assert.deepEqual(JSON.parse(codex.body), {
      ok: false,
      code: "VM_CODEX_NOT_SUPPORTED",
    });

    const claude = await request(
      server.port,
      "/api/vm/execution-probe",
      { provider: "claude" },
      server.headers
    );
    assert.equal(claude.status, 503);
    assert.deepEqual(JSON.parse(claude.body), {
      ok: false,
      code: "VM_RUNNER_NOT_CONFIGURED",
    });
  } finally {
    stopServer(server);
  }
});

test("le serveur construit le protocole Claude, attend et ne divulgue pas Exchange", async () => {
  const exchangeDir = createExchange();
  const server = await startServer(exchangeDir);
  try {
    const responsePromise = request(
      server.port,
      "/api/vm/execution-probe",
      { provider: "claude" },
      server.headers
    );
    const jobFile = await waitForJob(exchangeDir);
    const jobId = jobFile.slice("job-".length, -".txt".length);

    assert.equal(
      fs.readFileSync(path.join(exchangeDir, "inbox", jobFile), "utf8"),
      "MODE=claude\nReply exactly: UI_CLAUDE_VM_OK"
    );

    fs.writeFileSync(
      path.join(exchangeDir, "outbox", `result-${jobId}.txt`),
      [
        "STATUS=OK",
        `JOB_ID=${jobId}`,
        "MODE=claude",
        "RC=0",
        "OUTPUT<<EOF_OUTPUT",
        "UI_CLAUDE_VM_OK",
        "EOF_OUTPUT",
      ].join("\n"),
      "utf8"
    );

    const response = await responsePromise;
    assert.equal(response.status, 200);
    assert.deepEqual(JSON.parse(response.body), {
      ok: true,
      status: "OK",
      jobId,
      mode: "claude",
      rc: 0,
      output: "UI_CLAUDE_VM_OK",
    });
    assert.equal(response.body.includes(exchangeDir), false);
  } finally {
    stopServer(server);
    fs.rmSync(exchangeDir, { recursive: true, force: true });
  }
});
