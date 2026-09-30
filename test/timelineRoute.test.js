// test/timelineRoute.test.js — HIST-V1C : couverture HTTP REELLE des routes
// (GET /api/projects, GET /api/projects/:projectId/timeline) — pas seulement
// des tests de fonctions internes (voir test/teamServiceTimeline.test.js
// pour la couverture exhaustive isolation/pagination/cursor/retention au
// niveau teamService, qui reste la couche la plus precise/rapide pour ces
// scenarios).
//
// HIST-V2B : etend ce meme fichier (meme harnais spawn/HTTP reutilise tel
// quel, jamais duplique) avec GET /api/projects/:projectId/milestones — voir
// test/teamServiceMilestones.test.js pour la couverture exhaustive
// isolation/ordre/tie-break/whitelist au niveau teamService ; cette suite HTTP
// prouve uniquement le CABLAGE reel de la nouvelle route (codes de statut,
// forme JSON, non-regression de /timeline). Aucun import reel de milestones
// n'est exerce ici (aucune route d'ecriture n'existe en V2B) : les scenarios
// necessitant de vraies donnees de milestone restent au niveau teamService.
//
// Reutilise EXACTEMENT le meme precedent que test/chatRoute.test.js : spawn
// de server.js comme process REEL, requetes HTTP brutes. AJOUT propre a ce
// fichier : USERPROFILE/HOME du process enfant sont rediriges vers un dossier
// temporaire dedie, pour que ces tests ne lisent/n'ecrivent JAMAIS le vrai
// ~/.agent-dashboard/orchestrator-state.json de la machine qui les execute
// (server.js n'expose aucun override direct du chemin de persistance — voir
// orchestrator/persistence.js:DEFAULT_STATE_FILE, derive de os.homedir()).
//
// Aucune route qui invoquerait un vrai CLI Claude/Codex n'est jamais
// exercee ici (jamais /api/team/analyze) : checkClaudeAuth/checkCodexAuth
// sont geles dans la closure de teamService des la construction de
// server.js (contrairement a runOnce cote chat, qui passe par
// module.exports.runOnce) — aucun moyen sur cote test de les stubber sans
// toucher a server.js, hors perimetre de HIST-V1C. Les scenarios necessitant
// de vrais evenements attribues (isolation A/B, pagination, retention,
// cursor evince...) sont donc couverts au niveau teamService directement
// (test/teamServiceTimeline.test.js), qui permet d'injecter runOnce
// librement — cette suite HTTP prouve le CABLAGE reel (routes, codes de
// statut, formes JSON, GET /api/projects de bout en bout via de vrais
// changements de projet).

const test = require("node:test");
const assert = require("node:assert/strict");
const http = require("http");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawn } = require("child_process");

const SERVER_PATH = require.resolve("../server");

// Windows reserve dynamiquement des plages de ports TCP entieres (Hyper-V/
// WSL/Docker NAT — voir `netsh interface ipv4 show excludedportrange
// protocol=tcp`) : un port qui tombe dans une de ces plages echoue au
// listen() avec EACCES, INDEPENDAMMENT de tout autre process/fichier de
// test. Verifie empiriquement (PID/port instrumentes, plusieurs lancements) :
// un echec de ce fichier survient sur SON PROPRE port tombe dans une plage
// exclue pendant que test/classicOrchestration.test.js tourne sur un port
// totalement distinct et reussit sans probleme — jamais une collision entre
// les deux fichiers, qui ne partagent d'ailleurs aucun port en pratique
// (chacun dans son propre process enfant, PID different). `attempt` decale
// de 1000 a chaque nouvel essai, largement au-dela de la largeur observee
// de ces plages (~100 ports), sans jamais toucher au code applicatif.
function port(attempt = 0) {
  return 46000 + (process.pid % 1000) + attempt * 1000;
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
        res.on("data", (chunk) => {
          text += chunk;
        });
        res.on("end", () => resolve({ status: res.statusCode, body: text }));
      }
    );
    req.on("error", reject);
    if (body !== undefined) req.end(JSON.stringify(body));
    else req.end();
  });
}

function tempHomeDir() {
  return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "hist-v1c-home-")));
}

function tempProjectDir(prefix = "hist-v1c-proj-") {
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
      // Isolation : jamais le vrai ~/.agent-dashboard/orchestrator-state.json
      // de la machine qui execute ces tests (voir l'entete du fichier).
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

// Re-essaie avec un port DECALE (voir port() ci-dessus) uniquement si
// l'echec est bien un echec de liaison de port (EACCES/EADDRINUSE) — jamais
// un retry aveugle qui masquerait une vraie regression applicative. Borne a
// 4 tentatives (4000 ports de plage balayee, largement suffisant face a des
// plages exclues observees a ~100 ports de large).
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

// --- GET /api/projects ------------------------------------------------

test("GET /api/projects : registre vide sur un serveur fraichement demarre", async () => {
  const srv = await startServer();
  try {
    const res = await request(srv.port, { path: "/api/projects", headers: HEADERS(srv) });
    assert.equal(res.status, 200);
    assert.deepEqual(JSON.parse(res.body), { ok: true, projects: [] });
  } finally {
    stopServer(srv);
  }
});

test("GET /api/projects : apres un switch reel, le projet apparait SANS `path`, avec reachable:true", async () => {
  const srv = await startServer();
  try {
    const dir = tempProjectDir();
    const projectId = await switchProject(srv, dir);

    const res = await request(srv.port, { path: "/api/projects", headers: HEADERS(srv) });
    assert.equal(res.status, 200);
    const parsed = JSON.parse(res.body);
    assert.equal(parsed.projects.length, 1);
    const entry = parsed.projects[0];
    assert.equal(entry.projectId, projectId);
    assert.equal(entry.reachable, true);
    assert.ok(entry.firstOpenedAt);
    assert.ok(entry.lastOpenedAt);
    assert.ok(!("path" in entry), "le chemin brut du dossier ne doit JAMAIS apparaitre dans la reponse HTTP");
  } finally {
    stopServer(srv);
  }
});

test("GET /api/projects : plusieurs projets, tri par lastOpenedAt decroissant, reouverture sans doublon", async () => {
  const srv = await startServer();
  try {
    const dirA = tempProjectDir("hist-v1c-proj-a-");
    const dirB = tempProjectDir("hist-v1c-proj-b-");

    const idA = await switchProject(srv, dirA);
    await new Promise((r) => setTimeout(r, 5));
    const idB = await switchProject(srv, dirB);
    await new Promise((r) => setTimeout(r, 5));
    // Reouverture de A : ne doit JAMAIS creer un second enregistrement, doit
    // passer A en tete (le plus recemment ouvert).
    await switchProject(srv, dirA);

    const res = await request(srv.port, { path: "/api/projects", headers: HEADERS(srv) });
    const parsed = JSON.parse(res.body);
    assert.equal(parsed.projects.length, 2, "A et B seulement, jamais un troisieme enregistrement pour la reouverture de A");
    assert.deepEqual(parsed.projects.map((p) => p.projectId), [idA, idB], "A (reouvert en dernier) doit passer en tete");
  } finally {
    stopServer(srv);
  }
});

// --- GET /api/projects/:projectId/timeline -----------------------------

test("GET /api/projects/:projectId/timeline : projectId mal forme -> 400 INVALID_PROJECT_ID", async () => {
  const srv = await startServer();
  try {
    const res = await request(srv.port, { path: "/api/projects/not-a-valid-id/timeline", headers: HEADERS(srv) });
    assert.equal(res.status, 400);
    const parsed = JSON.parse(res.body);
    assert.equal(parsed.ok, false);
    assert.equal(parsed.code, "INVALID_PROJECT_ID");
  } finally {
    stopServer(srv);
  }
});

test("GET /api/projects/:projectId/timeline : projectId bien forme mais jamais vu -> 404 PROJECT_NOT_FOUND", async () => {
  const srv = await startServer();
  try {
    const res = await request(srv.port, { path: `/api/projects/${"f".repeat(16)}/timeline`, headers: HEADERS(srv) });
    assert.equal(res.status, 404);
    assert.equal(JSON.parse(res.body).code, "PROJECT_NOT_FOUND");
  } finally {
    stopServer(srv);
  }
});

test("GET /api/projects/:projectId/timeline : projet connu (switch reel) mais sans evenement -> 200, events vide", async () => {
  const srv = await startServer();
  try {
    const dir = tempProjectDir();
    const projectId = await switchProject(srv, dir);

    const res = await request(srv.port, { path: `/api/projects/${projectId}/timeline`, headers: HEADERS(srv) });
    assert.equal(res.status, 200);
    const parsed = JSON.parse(res.body);
    assert.equal(parsed.ok, true);
    assert.equal(parsed.projectId, projectId);
    assert.deepEqual(parsed.events, []);
    assert.deepEqual(parsed.pageInfo, { nextCursor: null, hasMore: false, limit: 50 });
    assert.deepEqual(parsed.retention, { evictedCount: 0 });
  } finally {
    stopServer(srv);
  }
});

test("GET /api/projects/:projectId/timeline : limit invalide -> 400 INVALID_LIMIT", async () => {
  const srv = await startServer();
  try {
    const dir = tempProjectDir();
    const projectId = await switchProject(srv, dir);

    for (const bad of ["0", "-1", "201", "abc"]) {
      const res = await request(srv.port, { path: `/api/projects/${projectId}/timeline?limit=${bad}`, headers: HEADERS(srv) });
      assert.equal(res.status, 400, `limit=${bad} doit etre refuse`);
      assert.equal(JSON.parse(res.body).code, "INVALID_LIMIT");
    }
  } finally {
    stopServer(srv);
  }
});

test("GET /api/projects/:projectId/timeline : cursor mal forme -> 400 INVALID_CURSOR", async () => {
  const srv = await startServer();
  try {
    const dir = tempProjectDir();
    const projectId = await switchProject(srv, dir);

    const res = await request(srv.port, {
      path: `/api/projects/${projectId}/timeline?cursor=${encodeURIComponent("!!!not-base64-json!!!")}`,
      headers: HEADERS(srv),
    });
    assert.equal(res.status, 400);
    assert.equal(JSON.parse(res.body).code, "INVALID_CURSOR");
  } finally {
    stopServer(srv);
  }
});

test("GET /api/projects/:projectId/timeline : cursor valide mais id introuvable -> 400 CURSOR_EXPIRED", async () => {
  const srv = await startServer();
  try {
    const dir = tempProjectDir();
    const projectId = await switchProject(srv, dir);

    const fabricatedCursor = Buffer.from(JSON.stringify({ id: "never-logged" }), "utf8").toString("base64url");
    const res = await request(srv.port, {
      path: `/api/projects/${projectId}/timeline?cursor=${fabricatedCursor}`,
      headers: HEADERS(srv),
    });
    assert.equal(res.status, 400);
    assert.equal(JSON.parse(res.body).code, "CURSOR_EXPIRED");
  } finally {
    stopServer(srv);
  }
});

// --- HIST-V2B : GET /api/projects/:projectId/milestones ----------------

test("GET /api/projects/:projectId/milestones : projectId mal forme -> 400 INVALID_PROJECT_ID", async () => {
  const srv = await startServer();
  try {
    const res = await request(srv.port, { path: "/api/projects/not-a-valid-id/milestones", headers: HEADERS(srv) });
    assert.equal(res.status, 400);
    const parsed = JSON.parse(res.body);
    assert.equal(parsed.ok, false);
    assert.equal(parsed.code, "INVALID_PROJECT_ID");
  } finally {
    stopServer(srv);
  }
});

test("GET /api/projects/:projectId/milestones : projectId bien forme mais jamais vu -> 404 PROJECT_NOT_FOUND", async () => {
  const srv = await startServer();
  try {
    const res = await request(srv.port, { path: `/api/projects/${"f".repeat(16)}/milestones`, headers: HEADERS(srv) });
    assert.equal(res.status, 404);
    assert.equal(JSON.parse(res.body).code, "PROJECT_NOT_FOUND");
  } finally {
    stopServer(srv);
  }
});

test("GET /api/projects/:projectId/milestones : projet connu (switch reel) -> 200, forme exacte {ok, projectId, milestones}, sans pagination/cursor", async () => {
  const srv = await startServer();
  try {
    const dir = tempProjectDir();
    const projectId = await switchProject(srv, dir);

    const res = await request(srv.port, { path: `/api/projects/${projectId}/milestones`, headers: HEADERS(srv) });
    assert.equal(res.status, 200);
    const parsed = JSON.parse(res.body);
    assert.equal(parsed.ok, true);
    assert.equal(parsed.projectId, projectId);
    assert.deepEqual(parsed.milestones, [], "aucun import reel en V2B : le registre de milestones est toujours vide");
    assert.deepEqual(
      Object.keys(parsed).sort(),
      ["milestones", "ok", "projectId"],
      "aucun champ de pagination (pageInfo/cursor) ne doit apparaitre : V2B n'est jamais paginee"
    );
  } finally {
    stopServer(srv);
  }
});

test("GET /api/projects/:projectId/milestones : un appel a cette route n'a AUCUN effet sur une reponse /timeline ulterieure pour le meme projet", async () => {
  const srv = await startServer();
  try {
    const dir = tempProjectDir();
    const projectId = await switchProject(srv, dir);

    await request(srv.port, { path: `/api/projects/${projectId}/milestones`, headers: HEADERS(srv) });

    const res = await request(srv.port, { path: `/api/projects/${projectId}/timeline`, headers: HEADERS(srv) });
    assert.equal(res.status, 200);
    const parsed = JSON.parse(res.body);
    assert.equal(parsed.ok, true);
    assert.equal(parsed.projectId, projectId);
    assert.deepEqual(parsed.events, []);
    assert.deepEqual(parsed.pageInfo, { nextCursor: null, hasMore: false, limit: 50 });
    assert.deepEqual(parsed.retention, { evictedCount: 0 });
  } finally {
    stopServer(srv);
  }
});

// --- Non-regression des routes existantes -------------------------------

test("Non-regression : /api/team/history, /api/team/state, /api/config repondent normalement apres HIST-V1C", async () => {
  const srv = await startServer();
  try {
    const history = await request(srv.port, { path: "/api/team/history", headers: HEADERS(srv) });
    assert.equal(history.status, 200);
    assert.equal(JSON.parse(history.body).ok, true);

    const state = await request(srv.port, { path: "/api/team/state", headers: HEADERS(srv) });
    assert.equal(state.status, 200);
    assert.equal(JSON.parse(state.body).ok, true);

    const config = await request(srv.port, { path: "/api/config", headers: HEADERS(srv) });
    assert.equal(config.status, 200);
  } finally {
    stopServer(srv);
  }
});
