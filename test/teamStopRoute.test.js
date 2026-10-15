// test/teamStopRoute.test.js — SEC-P1C : POST /api/team/stop.
//
// Deux niveaux, tous en VRAIES requetes HTTP :
//   1. createTeamStopHandler (orchestrator/teamStopResponse.js) monte sur une
//      app Express locale avec un teamService SIMULE : seul moyen de produire
//      confirmed/pending/unconfirmed/ownership_lost/ambigu... sans lancer de
//      vrai agent Claude/Codex (interdit pour cette etape).
//   2. server.js REEL spawne (meme harnais que test/timelineRoute.test.js,
//      HOME isole) : prouve le cablage de la route dans server.js (runId
//      obligatoire, runId inconnu -> 404 sans effet). Aucun run reel ne peut
//      y etre cree sans CLI : les resultats d'arret reels sont couverts par
//      test/teamService.test.js (SEC-P1B/SEC-P1C).

const test = require("node:test");
const assert = require("node:assert/strict");
const http = require("http");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawn } = require("child_process");
const express = require("express");

const { buildTeamStopResponse, createTeamStopHandler } = require("../orchestrator/teamStopResponse");

function request(p, { method = "POST", path: reqPath = "/api/team/stop", headers = {} } = {}, body) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { hostname: "127.0.0.1", port: p, method, path: reqPath, headers: { "Content-Type": "application/json", ...headers } },
      (res) => {
        let text = "";
        res.setEncoding("utf8");
        res.on("data", (chunk) => {
          text += chunk;
        });
        res.on("end", () => resolve({ status: res.statusCode, body: text, json: () => JSON.parse(text) }));
      }
    );
    req.on("error", reject);
    if (body !== undefined) req.end(typeof body === "string" ? body : JSON.stringify(body));
    else req.end();
  });
}

// --- 1. Handler reel sur une app Express locale, teamService simule ---------

async function withHandler(stopRun, fn) {
  const calls = [];
  const logs = [];
  const app = express();
  app.use(express.json());
  app.post(
    "/api/team/stop",
    createTeamStopHandler({
      teamService: {
        stopRun: (args) => {
          calls.push(args);
          return stopRun(args);
        },
      },
      sendTeamError: (res, err, requestId) =>
        res.status(500).json({ ok: false, code: "INTERNAL_ERROR", message: "Une erreur interne est survenue.", requestId }),
      logDebug: (level, message) => logs.push({ level, message }),
      randomUUID: () => "req-test",
    })
  );
  const server = await new Promise((resolve) => {
    const s = app.listen(0, "127.0.0.1", () => resolve(s));
  });
  try {
    await fn({ port: server.address().port, calls, logs });
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

const EMPTY = { confirmed: [], pending: [], unconfirmed: [], ownershipLost: [], executionMismatch: [], stopErrors: [] };
const entry = (provider, extra = {}) => ({ provider, executionId: `exec-${provider}`, taskId: "t", agentId: "a", ...extra });
const stoppedResult = (executions, extra = {}) => ({
  stopped: true,
  runId: "run-1",
  previousStatus: "executing",
  tasksInterrupted: 1,
  clearedFromQueue: 0,
  verified: true,
  executions: { ...EMPTY, ...executions },
  untargeted: [],
  requestId: "req-test",
  ...extra,
});

for (const [label, body] of [
  ["corps absent", undefined],
  ["runId absent", {}],
  ["runId vide", { runId: "" }],
  ["runId espaces", { runId: "   " }],
  ["runId nombre", { runId: 42 }],
  ["runId objet", { runId: { id: "run-1" } }],
]) {
  test(`SEC-P1C route : ${label} -> 400 INVALID_RUN_ID, stopRun jamais appele`, async () => {
    await withHandler(async () => assert.fail("stopRun ne doit pas etre appele"), async ({ port, calls }) => {
      const res = await request(port, {}, body);
      assert.equal(res.status, 400);
      const data = res.json();
      assert.equal(data.ok, false);
      assert.equal(data.code, "INVALID_RUN_ID");
      assert.equal(data.outcome, "error");
      assert.deepEqual(calls, []);
    });
  });
}

test("SEC-P1C route : le runId exact est transmis a stopRun avec un requestId serveur", async () => {
  await withHandler(async () => stoppedResult({ confirmed: [entry("codex")] }), async ({ port, calls }) => {
    const res = await request(port, {}, { runId: "run-1", requestId: "fourni-par-le-client" });
    assert.equal(res.status, 200);
    assert.deepEqual(calls, [{ requestId: "req-test", runId: "run-1" }]);
  });
});

test("SEC-P1C route : la reponse ATTEND reellement stopRun (aucune reponse avant la confirmation)", async () => {
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  await withHandler(
    () => gate.then(() => stoppedResult({ confirmed: [entry("claude")] })),
    async ({ port }) => {
      let answered = false;
      const pendingRequest = request(port, {}, { runId: "run-1" }).then((res) => {
        answered = true;
        return res;
      });
      await new Promise((r) => setTimeout(r, 50));
      assert.equal(answered, false, "aucune reponse tant que stopRun n'est pas resolu");
      release();
      const res = await pendingRequest;
      assert.equal(res.status, 200);
      assert.equal(res.json().outcome, "confirmed");
    }
  );
});

const OUTCOME_CASES = [
  ["confirmed", stoppedResult({ confirmed: [entry("codex")] }), 200, true],
  ["not_required (run sans execution)", stoppedResult({}), 200, true, "not_required"],
  ["not_required (execution deja terminee)", stoppedResult({ confirmed: [entry("codex", { alreadyEnded: true })] }), 200, true, "not_required"],
  ["not_required (alreadyStopped)", { stopped: false, alreadyStopped: true, runId: "run-1", previousStatus: "done", requestId: "req-test" }, 200, true, "not_required"],
  ["execution_mismatch", stoppedResult({ executionMismatch: [entry("claude", { currentExecutionId: "exec-autre" })] }), 200, true],
  ["pending", stoppedResult({ pending: [entry("claude")] }, { verified: false }), 202, false],
  ["unconfirmed", stoppedResult({ unconfirmed: [entry("claude", { reasonCode: "timeout_exhausted" })] }, { verified: false }), 504, false],
  ["ownership_lost", stoppedResult({ ownershipLost: [entry("codex")] }, { verified: false }), 500, false],
  ["stop_error", stoppedResult({ stopErrors: [entry("codex", { phase: "stop", error: "boom" })] }, { verified: false }), 500, false],
  ["stop_error (lecture)", stoppedResult({ confirmed: [entry("codex")], stopErrors: [{ provider: "claude", phase: "read", error: "x" }] }, { verified: false }), 500, false, "stop_error"],
  ["pending l'emporte sur confirmed", stoppedResult({ confirmed: [entry("codex")], pending: [entry("claude")] }, { verified: false }), 202, false, "pending"],
  ["ownership_lost l'emporte sur unconfirmed", stoppedResult({ ownershipLost: [entry("codex")], unconfirmed: [entry("claude")] }, { verified: false }), 500, false, "ownership_lost"],
];

for (const [label, result, status, ok, expectedOutcome] of OUTCOME_CASES) {
  test(`SEC-P1C route : ${label} -> HTTP ${status}, ok:${ok}`, async () => {
    await withHandler(async () => result, async ({ port }) => {
      const res = await request(port, {}, { runId: "run-1" });
      assert.equal(res.status, status);
      const data = res.json();
      assert.equal(data.ok, ok);
      assert.equal(data.outcome, expectedOutcome || label);
      assert.equal(data.requestId, "req-test");
      assert.ok(!("stopped" in data), "`stopped` (arret logique) n'est jamais expose comme preuve de terminaison");
    });
  });
}

test("SEC-P1C route : run deja arrete dont une execution se reclame encore -> 409 RUN_STOP_UNRESOLVED, ok:false, jamais not_required", async () => {
  const stillActive = [{ provider: "codex", executionId: "exec-codex", state: "running", taskId: "t", agentId: "a" }];
  await withHandler(
    async () => ({ stopped: false, alreadyStopped: true, verified: false, runId: "run-1", previousStatus: "stopped", stillActive, requestId: "req-test" }),
    async ({ port }) => {
      const res = await request(port, {}, { runId: "run-1" });
      assert.equal(res.status, 409);
      const data = res.json();
      assert.equal(data.ok, false);
      assert.equal(data.outcome, "error");
      assert.equal(data.code, "RUN_STOP_UNRESOLVED");
      assert.deepEqual(data.stillActive, stillActive);
      assert.notEqual(data.outcome, "not_required");
    }
  );
});

test("SEC-P1C route : alreadyStopped avec stillActive VIDE -> 200 not_required (chemin legitime inchange)", async () => {
  await withHandler(
    async () => ({ stopped: false, alreadyStopped: true, runId: "run-1", previousStatus: "stopped", stillActive: [], requestId: "req-test" }),
    async ({ port }) => {
      const res = await request(port, {}, { runId: "run-1" });
      assert.equal(res.status, 200);
      assert.equal(res.json().outcome, "not_required");
      assert.equal(res.json().ok, true);
    }
  );
});

test("SEC-P1C route : liste d'executions vide mais verified=false -> jamais un succes", async () => {
  await withHandler(async () => stoppedResult({}, { verified: false }), async ({ port }) => {
    const res = await request(port, {}, { runId: "run-1" });
    assert.equal(res.status, 500);
    assert.equal(res.json().ok, false);
  });
});

test("SEC-P1C route : runLogicallyStopped distingue l'arret logique de la terminaison", async () => {
  await withHandler(async () => stoppedResult({ pending: [entry("claude")] }, { verified: false }), async ({ port }) => {
    const data = (await request(port, {}, { runId: "run-1" })).json();
    assert.equal(data.runLogicallyStopped, true);
    assert.equal(data.verified, false);
    assert.equal(data.ok, false);
    assert.deepEqual(data.executions.pending.map((e) => e.provider), ["claude"]);
  });
});

for (const [code, status] of [
  ["INVALID_RUN_ID", 400],
  ["RUN_NOT_FOUND", 404],
  ["AMBIGUOUS_RUN_SELECTION", 409],
  ["EXECUTION_READ_FAILED", 503],
  ["STOP_RUN_FAILED", 500],
  ["CODE_INCONNU", 500],
]) {
  test(`SEC-P1C route : erreur ${code} de stopRun -> HTTP ${status}, ok:false`, async () => {
    const result = { stopped: false, verified: false, error: { code, message: "m" }, requestId: "req-test" };
    if (code === "AMBIGUOUS_RUN_SELECTION") result.candidateRunIds = ["run-1", "run-2"];
    if (code === "EXECUTION_READ_FAILED") result.readErrors = [{ provider: "claude", phase: "read", error: "x" }];
    await withHandler(async () => result, async ({ port, logs }) => {
      const res = await request(port, {}, { runId: "run-1" });
      assert.equal(res.status, status);
      const data = res.json();
      assert.equal(data.ok, false);
      assert.equal(data.outcome, "error");
      assert.equal(data.code, code);
      if (code === "AMBIGUOUS_RUN_SELECTION") assert.deepEqual(data.candidateRunIds, ["run-1", "run-2"]);
      if (code === "EXECUTION_READ_FAILED") assert.equal(data.readErrors.length, 1);
      assert.equal(logs.length > 0, status >= 500, "toute reponse 5xx est journalisee");
    });
  });
}

for (const [label, stopRun] of [
  ["exception synchrone", () => {
    throw new Error("boom");
  }],
  ["promesse rejetee", async () => {
    throw new Error("boom");
  }],
  ["resultat absent", async () => undefined],
  ["resultat incoherent", async () => ({ stopped: "oui" })],
]) {
  test(`SEC-P1C route : ${label} -> 500, jamais un faux succes`, async () => {
    await withHandler(stopRun, async ({ port }) => {
      const res = await request(port, {}, { runId: "run-1" });
      assert.equal(res.status, 500);
      assert.equal(res.json().ok, false);
    });
  });
}

test("SEC-P1C buildTeamStopResponse : chaque executionId/provider est rapporte tel quel, jamais regroupe en succes", () => {
  const { status, body } = buildTeamStopResponse(
    stoppedResult({ confirmed: [entry("codex")], unconfirmed: [entry("claude", { reasonCode: "timeout_exhausted" })] }, { verified: false }),
    "r"
  );
  assert.equal(status, 504);
  assert.deepEqual(body.executions.confirmed.map((e) => e.executionId), ["exec-codex"]);
  assert.deepEqual(body.executions.unconfirmed.map((e) => [e.executionId, e.reasonCode]), [["exec-claude", "timeout_exhausted"]]);
});

// --- 2. server.js reel (cablage) -------------------------------------------

const SERVER_PATH = require.resolve("../server");

// Meme strategie de ports que test/timelineRoute.test.js (plages Windows
// exclues), base distincte pour ne jamais partager un port avec lui.
function port(attempt = 0) {
  return 49000 + (process.pid % 1000) + attempt * 1000;
}

function isPortBindFailure(stderrText) {
  return /listen (EACCES|EADDRINUSE)/.test(stderrText || "");
}

function tempDir(prefix) {
  return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
}

function startServerOnce(p) {
  return new Promise((resolve, reject) => {
    const home = tempDir("sec-p1c-home-");
    const script = `
      (async () => {
        process.env.PORT=${p};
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
        resolve({ child, port: p, cookie: m[1].trim() });
      }
    });
    child.stderr.on("data", (d) => {
      err += d.toString();
    });
    child.on("error", reject);
  });
}

async function startServer(attempt = 0) {
  const MAX_ATTEMPTS = 4;
  try {
    return await startServerOnce(port(attempt));
  } catch (err) {
    if (attempt + 1 < MAX_ATTEMPTS && isPortBindFailure(err.stderrText)) return startServer(attempt + 1);
    throw err;
  }
}

const HEADERS = (srv) => ({ Host: `localhost:${srv.port}`, Origin: `http://localhost:${srv.port}`, Cookie: srv.cookie });

test("SEC-P1C server.js : POST /api/team/stop sans runId -> 400 INVALID_RUN_ID ; runId inconnu -> 404 RUN_NOT_FOUND, run courant inchange", async () => {
  const srv = await startServer();
  try {
    const dir = tempDir("sec-p1c-proj-");
    const config = await request(srv.port, { path: "/api/config", headers: HEADERS(srv) }, { dir });
    assert.equal(config.status, 200, config.body);

    const missing = await request(srv.port, { headers: HEADERS(srv) }, {});
    assert.equal(missing.status, 400);
    assert.equal(missing.json().code, "INVALID_RUN_ID");
    assert.equal(missing.json().ok, false);

    const before = await request(srv.port, { method: "GET", path: "/api/team/state", headers: HEADERS(srv) });
    const unknown = await request(srv.port, { headers: HEADERS(srv) }, { runId: "run-inexistant" });
    assert.equal(unknown.status, 404);
    assert.equal(unknown.json().code, "RUN_NOT_FOUND");
    assert.equal(unknown.json().ok, false);
    const after = await request(srv.port, { method: "GET", path: "/api/team/state", headers: HEADERS(srv) });
    assert.deepEqual(JSON.parse(after.body).run, JSON.parse(before.body).run, "aucun effet");
  } finally {
    srv.child.kill();
  }
});

test("SEC-P1C server.js : /api/stop-all reste disponible et inchange (ok:true, aucun runId requis)", async () => {
  const srv = await startServer();
  try {
    const res = await request(srv.port, { path: "/api/stop-all", headers: HEADERS(srv) }, {});
    assert.equal(res.status, 200, res.body);
    assert.equal(res.json().ok, true);
  } finally {
    srv.child.kill();
  }
});
