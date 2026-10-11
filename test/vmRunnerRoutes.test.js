const test = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const { spawn } = require("node:child_process");

const SERVER_PATH = require.resolve("../server");

function port() {
  return 46000 + (process.pid % 1000);
}

function createExchange() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agent-dashboard-vm-route-"));
  fs.mkdirSync(path.join(dir, "inbox"));
  fs.mkdirSync(path.join(dir, "outbox"));
  return dir;
}

// Isolation : jamais le vrai ~/.agent-dashboard/orchestrator-state.json de
// la machine qui execute ces tests (voir test/vmExecutionRoutes.test.js,
// meme modele). server.js ne passe jamais stateFile a createTeamService —
// sans ceci, n'importe quelle ecriture d'etat du process enfant spawne
// ci-dessous atteindrait le vrai profil utilisateur.
function tempHomeDir() {
  return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "vm-runner-routes-home-")));
}

function request(p, { method = "GET", path: reqPath, headers = {} } = {}, body) {
  return new Promise((resolve, reject) => {
    const req = http.request({
      hostname: "127.0.0.1",
      port: p,
      method,
      path: reqPath,
      headers: {
        "Content-Type": "application/json",
        ...headers,
      },
    }, (res) => {
      let text = "";
      res.setEncoding("utf8");
      res.on("data", (chunk) => { text += chunk; });
      res.on("end", () => resolve({
        status: res.statusCode,
        body: text,
      }));
    });

    req.on("error", reject);

    if (body !== undefined) req.end(JSON.stringify(body));
    else req.end();
  });
}

function startServer(exchangeDir) {
  return new Promise((resolve, reject) => {
    const p = port();
    const home = tempHomeDir();

    const script = `
      (async () => {
        process.env.PORT = ${p};
        ${exchangeDir === null
          ? 'delete process.env.AGENT_DASHBOARD_VM_EXCHANGE_DIR;'
          : `process.env.AGENT_DASHBOARD_VM_EXCHANGE_DIR = ${JSON.stringify(exchangeDir)};`
        }

        const m = require(${JSON.stringify(SERVER_PATH)});
        await m.serverReady;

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

    const timer = setTimeout(() => {
      child.kill();
      reject(new Error(
        `server did not start\nstdout:${out}\nstderr:${err}`
      ));
    }, 10000);

    child.stdout.on("data", (d) => {
      out += d.toString();
      const match = out.match(/READY:([^\r\n]+)/);

      if (match) {
        clearTimeout(timer);
        resolve({
          child,
          home,
          port: p,
          cookie: match[1].trim(),
        });
      }
    });

    child.stderr.on("data", (d) => {
      err += d.toString();
    });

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

function headers(srv) {
  return {
    Host: `localhost:${srv.port}`,
    Origin: `http://localhost:${srv.port}`,
    Cookie: srv.cookie,
  };
}

test("POST /api/vm/jobs renvoie 503 si le runner VM n'est pas configure", async () => {
  const srv = await startServer(null);

  try {
    const res = await request(
      srv.port,
      {
        method: "POST",
        path: "/api/vm/jobs",
        headers: headers(srv),
      },
      {
        jobId: "route001",
        input: "TEST",
      }
    );

    assert.equal(res.status, 503);

    assert.deepEqual(JSON.parse(res.body), {
      ok: false,
      code: "VM_RUNNER_NOT_CONFIGURED",
    });
  } finally {
    await stopServer(srv);
  }
});

test("POST /api/vm/jobs cree un job sans exposer le chemin Exchange", async () => {
  const exchangeDir = createExchange();
  const srv = await startServer(exchangeDir);

  try {
    const res = await request(
      srv.port,
      {
        method: "POST",
        path: "/api/vm/jobs",
        headers: headers(srv),
      },
      {
        jobId: "route002",
        input: "HELLO_VM",
      }
    );

    assert.equal(res.status, 201);

    const parsed = JSON.parse(res.body);

    assert.deepEqual(parsed, {
      ok: true,
      jobId: "route002",
    });

    assert.equal(
      fs.readFileSync(
        path.join(exchangeDir, "inbox", "job-route002.txt"),
        "utf8"
      ),
      "HELLO_VM"
    );

    assert.equal(res.body.includes(exchangeDir), false);
    assert.equal(Object.hasOwn(parsed, "jobPath"), false);
  } finally {
    await stopServer(srv);
    fs.rmSync(exchangeDir, { recursive: true, force: true });
  }
});

test("POST /api/vm/jobs rejette un jobId de traversal", async () => {
  const exchangeDir = createExchange();
  const srv = await startServer(exchangeDir);

  try {
    const res = await request(
      srv.port,
      {
        method: "POST",
        path: "/api/vm/jobs",
        headers: headers(srv),
      },
      {
        jobId: "../secret",
        input: "TEST",
      }
    );

    assert.equal(res.status, 400);

    assert.deepEqual(JSON.parse(res.body), {
      ok: false,
      code: "INVALID_JOB_ID",
    });
  } finally {
    await stopServer(srv);
    fs.rmSync(exchangeDir, { recursive: true, force: true });
  }
});

test("GET /api/vm/jobs/:jobId/result renvoie 404 avant le resultat", async () => {
  const exchangeDir = createExchange();
  const srv = await startServer(exchangeDir);

  try {
    const res = await request(
      srv.port,
      {
        method: "GET",
        path: "/api/vm/jobs/route003/result",
        headers: headers(srv),
      }
    );

    assert.equal(res.status, 404);

    assert.deepEqual(JSON.parse(res.body), {
      ok: false,
      code: "RESULT_NOT_FOUND",
    });
  } finally {
    await stopServer(srv);
    fs.rmSync(exchangeDir, { recursive: true, force: true });
  }
});

test("GET /api/vm/jobs/:jobId/result renvoie le resultat sans exposer son chemin", async () => {
  const exchangeDir = createExchange();

  fs.writeFileSync(
    path.join(exchangeDir, "outbox", "result-route004.txt"),
    "STATUS=PROCESSED\nJOB_ID=route004\nINPUT=HELLO_VM\n",
    "utf8"
  );

  const srv = await startServer(exchangeDir);

  try {
    const res = await request(
      srv.port,
      {
        method: "GET",
        path: "/api/vm/jobs/route004/result",
        headers: headers(srv),
      }
    );

    assert.equal(res.status, 200);

    const parsed = JSON.parse(res.body);

    assert.deepEqual(parsed, {
      ok: true,
      jobId: "route004",
      content: "STATUS=PROCESSED\nJOB_ID=route004\nINPUT=HELLO_VM\n",
    });

    assert.equal(res.body.includes(exchangeDir), false);
    assert.equal(Object.hasOwn(parsed, "resultPath"), false);
  } finally {
    await stopServer(srv);
    fs.rmSync(exchangeDir, { recursive: true, force: true });
  }
});
