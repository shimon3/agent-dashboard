// test/classicOrchestration.test.js — BETA TRUST PASS D : couverture
// minimale de POST /api/orchestrate et de runOrchestration (server.js),
// jamais atteinte auparavant (voir docs/context/features/classic-orchestration.md :
// "Aucun fichier de test dedie identifie").
//
// Meme approche que test/chatRoute.test.js (spawn reel de server.js,
// cookie via createElectronSession(), stub de module.exports.runOnce/
// checkClaudeAuth/checkCodexAuth injecte DANS le process enfant avant la
// premiere requete) + un client WebSocket reel (meme technique que
// test/localAuth.integration.test.js) pour observer les broadcasts
// "orchestration-status" — seul canal qui expose l'issue reelle d'un run
// classique (aucune route GET de statut n'existe pour ce mode, voir
// features/classic-orchestration.md, "Persistence: Aucune").
//
// Aucun vrai CLI Claude/Codex n'est jamais invoque : checkClaudeAuth,
// checkCodexAuth et runOnce sont TOUJOURS stubbes avant la moindre requete
// qui pourrait les atteindre.

const test = require("node:test");
const assert = require("node:assert/strict");
const http = require("http");
const { spawn } = require("child_process");
const WebSocket = require("ws");
const fs = require("fs");
const path = require("path");
const os = require("os");

const SERVER_PATH = require.resolve("../server");

// Isolation : jamais le vrai ~/.agent-dashboard/orchestrator-state.json de
// la machine qui execute ces tests (voir test/vmExecutionRoutes.test.js,
// meme modele). server.js ne passe jamais stateFile a createTeamService —
// sans ceci, n'importe quelle ecriture d'etat du process enfant spawne
// ci-dessous atteindrait le vrai profil utilisateur.
function tempHomeDir() {
  return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "classic-orch-home-")));
}

// Windows reserve dynamiquement des plages de ports TCP entieres (Hyper-V/
// WSL/Docker NAT — voir `netsh interface ipv4 show excludedportrange
// protocol=tcp`) : un port qui tombe dans une de ces plages echoue au
// listen() avec EACCES, INDEPENDAMMENT de tout autre process/fichier de
// test. Verifie empiriquement (PID/port instrumentes, plusieurs lancements) :
// un echec de ce fichier survient sur SON PROPRE port tombe dans une plage
// exclue pendant que test/timelineRoute.test.js tourne sur un port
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
      env: { ...process.env, HOME: home, USERPROFILE: home },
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
      if (m) { clearTimeout(timer); resolve({ child, home, port: p, cookie: m[1].trim() }); }
    });
    child.stderr.on("data", (d) => { err += d.toString(); });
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

// Attend la sortie REELLE de l'enfant AVANT de supprimer son home temporaire
// -- sur Windows, un rmSync immediatement apres kill() peut echouer
// (EBUSY/EPERM) si le process n'a pas encore relache ses handles de
// fichiers sous ce dossier. maxRetries/retryDelay restent un filet de
// securite supplementaire pour le meme motif, jamais le mecanisme principal.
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

// Attente bornee d'une condition sur les messages WS deja recus — jamais un
// sleep fixe arbitraire (voir test/processTreeServerIntegration.test.js,
// waitUntil, meme principe).
async function waitUntil(fn, { timeoutMs = 8000, intervalMs = 50 } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (true) {
    const result = fn();
    if (result) return result;
    if (Date.now() >= deadline) return null;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
}

const VALID_PLAN = JSON.stringify({
  subtasks: [
    { assignee: "master", task: "creer fichierA (stub, aucune ecriture disque)", files: [] },
    { assignee: "slave", task: "creer fichierB (stub, aucune ecriture disque)", files: [] },
  ],
});

// --- 1. Entrees invalides : jamais besoin de stub, retour AVANT tout appel
// CLI/reseau -----------------------------------------------------------

test("1. POST /api/orchestrate rejette un objectif vide (400)", async () => {
  const srv = await startServer();
  try {
    const res = await request(srv.port, { method: "POST", path: "/api/orchestrate", headers: HEADERS(srv) }, { goal: "   ", master: "claude" });
    assert.equal(res.status, 400);
    assert.equal(JSON.parse(res.body).ok, false);
  } finally { await stopServer(srv); }
});

test("2. POST /api/orchestrate rejette un master invalide (400)", async () => {
  const srv = await startServer();
  try {
    const res = await request(srv.port, { method: "POST", path: "/api/orchestrate", headers: HEADERS(srv) }, { goal: "objectif reel", master: "gpt5" });
    assert.equal(res.status, 400);
    assert.equal(JSON.parse(res.body).ok, false);
  } finally { await stopServer(srv); }
});

// --- 2. Verrou "une seule orchestration classique a la fois" : invariant
// documente dans features/classic-orchestration.md. checkClaudeAuth/
// checkCodexAuth stubbes connectes ; runOnce stubbe pour NE JAMAIS resoudre
// (garde `orchestration` non-null pendant toute la duree du test, sans
// jamais avoir besoin d'un vrai plan) ------------------------------------

test("3. POST /api/orchestrate renvoie 409 si une orchestration est deja en cours", async () => {
  const srv = await startServer(`
    m.checkClaudeAuth = async () => ({ connected: true });
    m.checkCodexAuth = async () => ({ connected: true });
    m.runOnce = () => new Promise(() => {}); // ne resout jamais : orchestration reste active
  `);
  try {
    const first = await request(srv.port, { method: "POST", path: "/api/orchestrate", headers: HEADERS(srv) }, { goal: "objectif reel", master: "claude" });
    assert.equal(first.status, 200);
    assert.equal(JSON.parse(first.body).ok, true);

    // orchestration = {...} est pose AVANT l'appel a runOnce (voir
    // server.js:runOrchestration) mais APRES les deux checkClaudeAuth/
    // checkCodexAuth (stubbes, donc quasi immediats) : une petite attente
    // bornee absorbe cette fenetre sans sleep arbitraire fixe.
    const second = await waitUntil(async () => {
      const res = await request(srv.port, { method: "POST", path: "/api/orchestrate", headers: HEADERS(srv) }, { goal: "autre objectif", master: "claude" });
      return res.status === 409 ? res : null;
    }, { timeoutMs: 3000, intervalMs: 100 });
    assert.ok(second, "une seconde orchestration doit etre refusee (409) tant que la premiere n'est pas terminee");
    assert.equal(JSON.parse(second.body).ok, false);
  } finally { await stopServer(srv); }
});

// --- 3. Agent en pause : verifie AVANT tout appel a checkClaudeAuth/
// checkCodexAuth/runOnce (voir server.js, route /api/orchestrate) — stubs
// qui plantent si jamais atteints, pour le prouver -------------------------

test("4. POST /api/orchestrate renvoie 409 si l'agent esclave est en pause, sans jamais appeler checkAuth/runOnce", async () => {
  const srv = await startServer(`
    m.checkClaudeAuth = async () => { throw new Error("checkClaudeAuth ne doit jamais etre appele quand un agent est en pause"); };
    m.checkCodexAuth = async () => { throw new Error("checkCodexAuth ne doit jamais etre appele quand un agent est en pause"); };
    m.runOnce = async () => { throw new Error("runOnce ne doit jamais etre appele quand un agent est en pause"); };
  `);
  try {
    const pauseRes = await request(srv.port, { method: "POST", path: "/api/agent/pause", headers: HEADERS(srv) }, { agent: "codex", paused: true });
    assert.equal(pauseRes.status, 200);
    const res = await request(srv.port, { method: "POST", path: "/api/orchestrate", headers: HEADERS(srv) }, { goal: "objectif reel", master: "claude" });
    assert.equal(res.status, 409);
    assert.equal(JSON.parse(res.body).ok, false);
  } finally { await stopServer(srv); }
});

// --- 4. Orchestration reussie de bout en bout : plan valide au premier
// appel de runOnce, reponse benigne ensuite (sous-taches + revue), aucune
// verification de fichier sur disque (files: []) ---------------------------

test("5. orchestration reussie : le plan, l'execution parallele et le statut final 'done' sont observables via WebSocket", async () => {
  const srv = await startServer(`
    m.checkClaudeAuth = async () => ({ connected: true });
    m.checkCodexAuth = async () => ({ connected: true });
    let calls = 0;
    m.runOnce = async () => {
      calls += 1;
      if (calls === 1) return { code: 0, output: ${JSON.stringify(VALID_PLAN)} };
      return { code: 0, output: "Fait (stub)." };
    };
  `);
  try {
    const { messages } = await openWs(srv);
    const res = await request(srv.port, { method: "POST", path: "/api/orchestrate", headers: HEADERS(srv) }, { goal: "construire un petit widget", master: "claude" });
    assert.equal(res.status, 200);

    const plan = await waitUntil(() => messages.find((m) => m.type === "plan"));
    assert.ok(plan, `un message 'plan' doit etre diffuse, messages recus:\n${JSON.stringify(messages)}`);
    assert.equal(plan.subtasks.length, 2);

    const done = await waitUntil(() => messages.find((m) => m.type === "orchestration-status" && m.status === "done"));
    assert.ok(done, `le statut final doit atteindre 'done', messages recus:\n${JSON.stringify(messages)}`);

    // Le verrou doit etre libere une fois le run reellement termine.
    const after = await request(srv.port, { method: "POST", path: "/api/orchestrate", headers: HEADERS(srv) }, { goal: "un autre objectif", master: "codex" });
    assert.equal(after.status, 200, "une nouvelle orchestration doit pouvoir demarrer une fois la precedente terminee");
  } finally { await stopServer(srv); }
});

// --- 5. Echec de planification (sortie du maitre non exploitable) : statut
// 'error' diffuse, ET le verrou est bien libere ensuite --------------------

test("6. echec de planification : statut 'error' diffuse et le verrou est libere ensuite", async () => {
  const srv = await startServer(`
    m.checkClaudeAuth = async () => ({ connected: true });
    m.checkCodexAuth = async () => ({ connected: true });
    m.runOnce = async () => ({ code: 0, output: "texte non-JSON, aucun plan exploitable ici" });
  `);
  try {
    const { messages } = await openWs(srv);
    const res = await request(srv.port, { method: "POST", path: "/api/orchestrate", headers: HEADERS(srv) }, { goal: "objectif reel", master: "claude" });
    assert.equal(res.status, 200, "la reponse HTTP est immediate (fire-and-forget) meme si la planification echoue ensuite");

    const errorMsg = await waitUntil(() => messages.find((m) => m.type === "orchestration-status" && m.status === "error"));
    assert.ok(errorMsg, `un statut 'error' doit etre diffuse sur un plan non exploitable, messages recus:\n${JSON.stringify(messages)}`);

    const after = await request(srv.port, { method: "POST", path: "/api/orchestrate", headers: HEADERS(srv) }, { goal: "un autre objectif", master: "claude" });
    assert.equal(after.status, 200, "le verrou 'orchestration en cours' doit etre libere apres un echec de planification, jamais bloque indefiniment");
  } finally { await stopServer(srv); }
});

test("7. helper_unknown_error Codex : une seule relance bornee permet a l'orchestration de terminer", async () => {
  const srv = await startServer(`
    m.checkClaudeAuth = async () => ({ connected: true });
    m.checkCodexAuth = async () => ({ connected: true });
    let planned = false;
    let codexAttempts = 0;
    m.runOnce = async (provider, prompt) => {
      if (!planned) {
        planned = true;
        return { code: 0, output: ${JSON.stringify(VALID_PLAN)}, diagnostics: "" };
      }
      if (provider === "codex") {
        codexAttempts += 1;
        if (codexAttempts === 1) {
          // SANDBOX-P1 : runOnce calcule desormais lui-meme ce booleen (sur la
          // sortie du processus, voir server.js) ; le stub doit le fournir
          // explicitement puisqu'il remplace runOnce entierement.
          return { code: 0, output: "Impossible de lancer la commande.", diagnostics: "Failed to create unified exec process: helper_unknown_error: setup refresh had errors", sandboxNotWritable: true };
        }
        return { code: 0, output: "Codex a termine apres la relance.", diagnostics: "" };
      }
      if (prompt.includes("Inspecte rapidement le dossier")) {
        return { code: 0, output: "CODEX_SUBTASK_CALLS=" + codexAttempts, diagnostics: "" };
      }
      return { code: 0, output: "Claude a termine.", diagnostics: "" };
    };
  `);
  try {
    const { messages } = await openWs(srv);
    const res = await request(srv.port, { method: "POST", path: "/api/orchestrate", headers: HEADERS(srv) }, { goal: "tester la relance Codex", master: "claude" });
    assert.equal(res.status, 200);

    const done = await waitUntil(() => messages.find((m) => m.type === "orchestration-status" && m.status === "done"));
    assert.ok(done, `la relance ciblee doit permettre le statut final 'done', messages recus:\n${JSON.stringify(messages)}`);
    const review = messages.find((m) => m.type === "review");
    assert.equal(review && review.text, "CODEX_SUBTASK_CALLS=2", "la relance reussie doit effectuer exactement deux appels Codex");
    assert.equal(messages.some((m) => m.type === "orchestration-status" && m.status === "error"), false);
  } finally { await stopServer(srv); }
});

test("8. helper_unknown_error Codex persistant : echec explicite apres exactement une relance, jamais de fallback non sandboxe", async () => {
  const srv = await startServer(`
    m.checkClaudeAuth = async () => ({ connected: true });
    m.checkCodexAuth = async () => ({ connected: true });
    let planned = false;
    let codexAttempts = 0;
    m.runOnce = async (provider) => {
      if (!planned) {
        planned = true;
        return { code: 0, output: ${JSON.stringify(VALID_PLAN)}, diagnostics: "" };
      }
      if (provider === "codex") {
        codexAttempts += 1;
        return { code: 0, output: "Impossible de lancer la commande.", diagnostics: "CODEX_ATTEMPT_" + codexAttempts + ": helper_unknown_error: setup refresh had errors", sandboxNotWritable: true };
      }
      return { code: 0, output: "Claude a termine.", diagnostics: "" };
    };
  `);
  try {
    const { messages } = await openWs(srv);
    const res = await request(srv.port, { method: "POST", path: "/api/orchestrate", headers: HEADERS(srv) }, { goal: "tester l'echec sandbox persistant", master: "claude" });
    assert.equal(res.status, 200);

    const failed = await waitUntil(() => messages.find((m) => m.type === "orchestration-status" && m.status === "error"));
    assert.ok(failed, `l'echec persistant doit etre rapporte, messages recus:\n${JSON.stringify(messages)}`);
    assert.match(failed.error, /sandbox Windows de Codex/i);
    assert.match(failed.error, /Aucune commande de cette phase n'a demarre/i);
    assert.match(failed.error, /exactement 2 appels/i);
    assert.match(failed.error, /CODEX_ATTEMPT_2/i, "le diagnostic doit provenir du second et dernier appel Codex");
    assert.doesNotMatch(failed.error, /CODEX_ATTEMPT_3/i);
    assert.equal(messages.some((m) => m.type === "orchestration-status" && m.status === "done"), false);
  } finally { await stopServer(srv); }
});

test("9. planification Codex : helper_unknown_error puis succes, exactement deux appels", async () => {
  const srv = await startServer(`
    m.checkClaudeAuth = async () => ({ connected: true });
    m.checkCodexAuth = async () => ({ connected: true });
    let planningAttempts = 0;
    m.runOnce = async (provider, prompt) => {
      if (provider === "codex" && prompt.includes("Tu es l'agent MAITRE")) {
        planningAttempts += 1;
        if (planningAttempts === 1) {
          return { code: 0, output: "Impossible de planifier.", diagnostics: "helper_unknown_error: setup refresh had errors", sandboxNotWritable: true };
        }
        return { code: 0, output: ${JSON.stringify(VALID_PLAN)}, diagnostics: "" };
      }
      if (provider === "codex" && prompt.includes("Inspecte rapidement le dossier")) {
        return { code: 0, output: "PLANNING_CODEX_CALLS=" + planningAttempts, diagnostics: "" };
      }
      return { code: 0, output: "Sous-tache terminee.", diagnostics: "" };
    };
  `);
  try {
    const { messages } = await openWs(srv);
    const res = await request(srv.port, { method: "POST", path: "/api/orchestrate", headers: HEADERS(srv) }, { goal: "tester la planification Codex", master: "codex" });
    assert.equal(res.status, 200);

    const done = await waitUntil(() => messages.find((m) => m.type === "orchestration-status" && m.status === "done"));
    assert.ok(done, `la planification doit reprendre puis finir, messages recus:\n${JSON.stringify(messages)}`);
    const review = messages.find((m) => m.type === "review");
    assert.equal(review && review.text, "PLANNING_CODEX_CALLS=2");
    assert.equal(messages.some((m) => m.type === "orchestration-status" && m.status === "failed"), false);
  } finally { await stopServer(srv); }
});

test("10. Codex maitre, revue finale : helper_unknown_error puis succes au second appel", async () => {
  const srv = await startServer(`
    m.checkClaudeAuth = async () => ({ connected: true });
    m.checkCodexAuth = async () => ({ connected: true });
    let planned = false;
    let reviewAttempts = 0;
    m.runOnce = async (provider, prompt) => {
      if (!planned) {
        planned = true;
        return { code: 0, output: ${JSON.stringify(VALID_PLAN)}, diagnostics: "" };
      }
      if (provider === "codex" && prompt.includes("Inspecte rapidement le dossier")) {
        reviewAttempts += 1;
        if (reviewAttempts === 1) {
          return { code: 0, output: "Impossible de revoir.", diagnostics: "helper_unknown_error: setup refresh had errors", sandboxNotWritable: true };
        }
        return { code: 0, output: "REVIEW_CODEX_CALLS=" + reviewAttempts, diagnostics: "" };
      }
      return { code: 0, output: "Sous-tache terminee.", diagnostics: "" };
    };
  `);
  try {
    const { messages } = await openWs(srv);
    const res = await request(srv.port, { method: "POST", path: "/api/orchestrate", headers: HEADERS(srv) }, { goal: "tester la revue Codex", master: "codex" });
    assert.equal(res.status, 200);

    const done = await waitUntil(() => messages.find((m) => m.type === "orchestration-status" && m.status === "done"));
    assert.ok(done, `la revue relancee doit atteindre done, messages recus:\n${JSON.stringify(messages)}`);
    const review = messages.find((m) => m.type === "review");
    assert.equal(review && review.text, "REVIEW_CODEX_CALLS=2", "la revue reussie doit effectuer exactement deux appels Codex");
    assert.equal(messages.some((m) => m.type === "orchestration-status" && m.status === "failed"), false);
  } finally { await stopServer(srv); }
});

test("11. Codex maitre, revue finale persistante : failed, jamais done, exactement deux appels", async () => {
  const srv = await startServer(`
    m.checkClaudeAuth = async () => ({ connected: true });
    m.checkCodexAuth = async () => ({ connected: true });
    let planned = false;
    let reviewAttempts = 0;
    m.runOnce = async (provider, prompt) => {
      if (!planned) {
        planned = true;
        return { code: 0, output: ${JSON.stringify(VALID_PLAN)}, diagnostics: "" };
      }
      if (provider === "codex" && prompt.includes("Inspecte rapidement le dossier")) {
        reviewAttempts += 1;
        return { code: 0, output: "Impossible de revoir.", diagnostics: "REVIEW_ATTEMPT_" + reviewAttempts + ": helper_unknown_error: setup refresh had errors", sandboxNotWritable: true };
      }
      return { code: 0, output: "Sous-tache terminee.", diagnostics: "" };
    };
  `);
  try {
    const { messages } = await openWs(srv);
    const res = await request(srv.port, { method: "POST", path: "/api/orchestrate", headers: HEADERS(srv) }, { goal: "tester l'echec persistant de revue", master: "codex" });
    assert.equal(res.status, 200);

    const failed = await waitUntil(() => messages.find((m) => m.type === "orchestration-status" && m.status === "failed"));
    assert.ok(failed, `la revue persistante doit atteindre failed, messages recus:\n${JSON.stringify(messages)}`);
    assert.equal(failed.phase, "reviewing");
    assert.equal(failed.attempts, 2);
    assert.match(failed.error, /REVIEW_ATTEMPT_2/);
    assert.doesNotMatch(failed.error, /REVIEW_ATTEMPT_3/);
    assert.equal(messages.some((m) => m.type === "orchestration-status" && m.status === "done"), false);
    assert.equal(messages.some((m) => m.type === "review"), false, "une revue en echec ne doit pas etre presentee comme une revue fonctionnelle reussie");
  } finally { await stopServer(srv); }
});

// --- Semantique d'etat Stop-All (correctif : les cartes Claude/Codex
// affichaient "erreur" rouge apres un arret manuel) ---------------------
//
// res.stoppedByUser (voir executionOwnership.js:record.stopRequested,
// propage par server.js:runOnce) distingue DEJA un arret demande par
// l'utilisateur (Stop-All/Stop) d'une vraie erreur technique -- l'info
// existait, elle n'etait simplement jamais reportee jusqu'au statut final
// diffuse ici. Les 4 tests suivants couvrent exactement les 4 scenarios
// demandes : arret manuel, vraie erreur, arret partiel avec erreur reelle
// sur un seul des deux agents, et l'etat final de l'orchestration.

test("12. arret manuel (Stop-All/Stop) pendant une sous-tache : statut 'stopped', jamais 'error' ni 'done'", async () => {
  const srv = await startServer(`
    m.checkClaudeAuth = async () => ({ connected: true });
    m.checkCodexAuth = async () => ({ connected: true });
    let planned = false;
    m.runOnce = async () => {
      if (!planned) {
        planned = true;
        return { code: 0, output: ${JSON.stringify(VALID_PLAN)} };
      }
      // Stop-All/Stop reel pendant l'execution : processus tue (code
      // technique non-zero) MAIS stoppedByUser=true -- c'est cette
      // information, DEJA DISPONIBLE, que runOrchestration doit desormais
      // propager jusqu'au statut final, jamais comme "error".
      return { code: -1, output: "", stoppedByUser: true };
    };
  `);
  try {
    const { messages } = await openWs(srv);
    const res = await request(srv.port, { method: "POST", path: "/api/orchestrate", headers: HEADERS(srv) }, { goal: "tester l'arret manuel", master: "claude" });
    assert.equal(res.status, 200);

    const stopped = await waitUntil(() => messages.find((m) => m.type === "orchestration-status" && m.status === "stopped"));
    assert.ok(stopped, `l'arret manuel doit produire le statut 'stopped', messages recus:\n${JSON.stringify(messages)}`);
    assert.match(stopped.error, /arretee manuellement/i);
    assert.equal(messages.some((m) => m.type === "orchestration-status" && m.status === "error"), false, "un arret volontaire ne doit jamais etre presente comme une erreur");
    assert.equal(messages.some((m) => m.type === "orchestration-status" && m.status === "done"), false);
    const stoppedSubtask = messages.find((m) => m.type === "subtask-status" && m.status === "stopped");
    assert.ok(stoppedSubtask, "la sous-tache arretee doit porter le statut 'stopped', jamais 'error' (voir public/app.js:setSubtaskStatus)");
  } finally { await stopServer(srv); }
});

test("13. vraie erreur technique (jamais stoppedByUser) pendant une sous-tache : statut 'error' inchange, jamais 'stopped'", async () => {
  const srv = await startServer(`
    m.checkClaudeAuth = async () => ({ connected: true });
    m.checkCodexAuth = async () => ({ connected: true });
    let planned = false;
    m.runOnce = async () => {
      if (!planned) {
        planned = true;
        return { code: 0, output: ${JSON.stringify(VALID_PLAN)} };
      }
      // Vraie erreur technique (crash CLI, sandbox...) -- stoppedByUser
      // reste absent, AUCUN rapport avec Stop-All/Stop.
      return { code: 1, output: "", diagnostics: "GENUINE_CLI_CRASH" };
    };
  `);
  try {
    const { messages } = await openWs(srv);
    const res = await request(srv.port, { method: "POST", path: "/api/orchestrate", headers: HEADERS(srv) }, { goal: "tester une vraie erreur", master: "claude" });
    assert.equal(res.status, 200);

    const errorMsg = await waitUntil(() => messages.find((m) => m.type === "orchestration-status" && m.status === "error"));
    assert.ok(errorMsg, `une vraie erreur technique doit toujours produire 'error', messages recus:\n${JSON.stringify(messages)}`);
    assert.match(errorMsg.error, /GENUINE_CLI_CRASH/);
    assert.equal(messages.some((m) => m.type === "orchestration-status" && m.status === "stopped"), false, "une vraie erreur ne doit jamais etre presentee comme un arret volontaire");
  } finally { await stopServer(srv); }
});

test("14. arret partiel : Claude arrete manuellement, Codex en vraie erreur -> statut global 'error' (fail-closed), jamais 'stopped'", async () => {
  const srv = await startServer(`
    m.checkClaudeAuth = async () => ({ connected: true });
    m.checkCodexAuth = async () => ({ connected: true });
    let planned = false;
    m.runOnce = async (provider) => {
      if (!planned) {
        planned = true;
        return { code: 0, output: ${JSON.stringify(VALID_PLAN)} };
      }
      if (provider === "claude") return { code: -1, output: "", stoppedByUser: true };
      return { code: 1, output: "", diagnostics: "CODEX_REAL_FAILURE" };
    };
  `);
  try {
    const { messages } = await openWs(srv);
    const res = await request(srv.port, { method: "POST", path: "/api/orchestrate", headers: HEADERS(srv) }, { goal: "tester l'arret partiel", master: "claude" });
    assert.equal(res.status, 200);

    const finalMsg = await waitUntil(() => messages.find((m) => m.type === "orchestration-status" && (m.status === "error" || m.status === "stopped")));
    assert.ok(finalMsg, `un statut final doit etre diffuse, messages recus:\n${JSON.stringify(messages)}`);
    assert.equal(
      finalMsg.status,
      "error",
      "une vraie erreur sur UN SEUL des deux agents doit l'emporter sur l'arret volontaire de l'autre -- jamais un faux 'stopped' global (meme principe fail-closed que teamService.stopAll)"
    );
    assert.equal(messages.some((m) => m.type === "orchestration-status" && m.status === "done"), false);
  } finally { await stopServer(srv); }
});

test("15. etat final de l'orchestration apres un arret manuel pendant la revue finale : 'stopped', jamais 'failed' ni 'done', verrou libere", async () => {
  const srv = await startServer(`
    m.checkClaudeAuth = async () => ({ connected: true });
    m.checkCodexAuth = async () => ({ connected: true });
    let planned = false;
    m.runOnce = async (provider, prompt) => {
      if (!planned) {
        planned = true;
        return { code: 0, output: ${JSON.stringify(VALID_PLAN)} };
      }
      if (prompt.includes("Inspecte rapidement le dossier")) {
        return { code: -1, output: "", stoppedByUser: true };
      }
      return { code: 0, output: "Sous-tache terminee." };
    };
  `);
  try {
    const { messages } = await openWs(srv);
    const res = await request(srv.port, { method: "POST", path: "/api/orchestrate", headers: HEADERS(srv) }, { goal: "tester l'arret pendant la revue", master: "claude" });
    assert.equal(res.status, 200);

    const stopped = await waitUntil(() => messages.find((m) => m.type === "orchestration-status" && m.status === "stopped" && m.phase === "reviewing"));
    assert.ok(stopped, `l'arret pendant la revue doit produire 'stopped' (phase reviewing), messages recus:\n${JSON.stringify(messages)}`);
    assert.match(stopped.error, /arretee manuellement/i);
    assert.equal(messages.some((m) => m.type === "orchestration-status" && m.status === "failed"), false);
    assert.equal(messages.some((m) => m.type === "orchestration-status" && m.status === "done"), false);

    // Le verrou doit etre libere : une nouvelle orchestration peut demarrer.
    const after = await request(srv.port, { method: "POST", path: "/api/orchestrate", headers: HEADERS(srv) }, { goal: "un autre objectif", master: "codex" });
    assert.equal(after.status, 200, "le verrou 'orchestration en cours' doit etre libere apres un arret manuel, jamais bloque indefiniment");
  } finally { await stopServer(srv); }
});

// --- SEC-P1E : un sandbox Codex reduit (DOWNGRADED) est deterministe : jamais
// de relance bornee (reservee a sandboxNotWritable / setup refresh), diagnostic
// precis en cas d'echec, comportement de succes inchange -----------------------

const P1E_CLASSIC_DOWNGRADED = {
  applicable: true,
  code: "CODEX_SANDBOX_DOWNGRADED",
  configFailure: true,
  verified: false,
  requestedMode: "workspace-write",
  appliedMode: "read-only",
  rejections: [],
  reasons: ["applied_stricter_than_requested"],
};

function p1eClassicStub(codexResult) {
  return `
    m.checkClaudeAuth = async () => ({ connected: true });
    m.checkCodexAuth = async () => ({ connected: true });
    let planned = false;
    let codexCalls = 0;
    m.runOnce = async (provider) => {
      if (!planned) {
        planned = true;
        return { code: 0, output: ${JSON.stringify(VALID_PLAN)}, diagnostics: "" };
      }
      if (provider === "codex") {
        codexCalls += 1;
        require("fs").writeFileSync(require("path").join(require("os").homedir(), "p1e-codex-calls.txt"), String(codexCalls));
        return ${JSON.stringify(codexResult)};
      }
      return { code: 0, output: "Claude a termine.", diagnostics: "" };
    };
  `;
}

test("16. SEC-P1E Codex en echec avec sandbox DOWNGRADED : statut 'error', diagnostic precis, UN SEUL appel Codex (aucune relance)", async () => {
  const srv = await startServer(p1eClassicStub({ code: 1, output: "", diagnostics: "DIAG_BRUT", sandboxNotWritable: false, codexSandbox: P1E_CLASSIC_DOWNGRADED }));
  try {
    const { messages } = await openWs(srv);
    const res = await request(srv.port, { method: "POST", path: "/api/orchestrate", headers: HEADERS(srv) }, { goal: "tester le sandbox reduit", master: "claude" });
    assert.equal(res.status, 200);
    const failed = await waitUntil(() => messages.find((m) => m.type === "orchestration-status" && m.status === "error"));
    assert.ok(failed, `echec attendu, messages:\n${JSON.stringify(messages)}`);
    assert.match(failed.error, /\[CODEX_SANDBOX_DOWNGRADED\] Codex a applique le sandbox read-only au lieu de workspace-write\./);
    assert.match(failed.error, /DIAG_BRUT/);
    assert.doesNotMatch(failed.error, /exactement 2 appels/i, "jamais traite comme un echec de setup a relancer");
    assert.equal(fs.readFileSync(path.join(srv.home, "p1e-codex-calls.txt"), "utf8"), "1");
  } finally { await stopServer(srv); }
});

test("17. SEC-P1E code 0 + sandbox DOWNGRADED + AUCUN fichier attendu : sous-tache 'error', orchestration en erreur, aucun handoff, aucune revue, UN SEUL appel", async () => {
  const srv = await startServer(p1eClassicTrackedStub({ codex: { code: 0, output: "Codex a termine.", diagnostics: "", sandboxNotWritable: false, codexSandbox: P1E_CLASSIC_DOWNGRADED } }));
  try {
    const { messages } = await openWs(srv);
    const res = await request(srv.port, { method: "POST", path: "/api/orchestrate", headers: HEADERS(srv) }, { goal: "tester le sandbox reduit", master: "claude" });
    assert.equal(res.status, 200);
    const failed = await waitUntil(() => messages.find((m) => m.type === "orchestration-status" && m.status === "error"));
    assert.ok(failed, `echec attendu (jamais 'done'), messages:\n${JSON.stringify(messages)}`);
    assert.match(failed.error, /^\[CODEX_SANDBOX_DOWNGRADED\] Codex a applique le sandbox read-only au lieu de workspace-write : sous-tache 2 non executee avec les permissions demandees\.$/);
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(messages.some((m) => m.type === "orchestration-status" && m.status === "done"), false);
    assert.equal(messages.some((m) => m.type === "orchestration-status" && m.status === "reviewing"), false, "aucune revue finale");
    assert.ok(messages.some((m) => m.type === "subtask-status" && m.index === 1 && m.status === "error"), "sous-tache Codex en erreur");
    assert.equal(messages.some((m) => m.type === "handoff" && m.entry && m.entry.assignee === "slave"), false, "aucun handoff de la sous-tache Codex");
    const calls = p1eReadCalls(srv);
    assert.deepEqual(calls.filter((c) => c.provider === "codex").map((c) => c.phase), ["subtask"], "UN SEUL appel Codex, jamais de repetition");
    assert.equal(calls.some((c) => c.phase === "review"), false, "la revue finale n'est jamais lancee");
  } finally { await stopServer(srv); }
});

test("18. SEC-P1E code 0 + sandbox DOWNGRADED + fichiers attendus : 'error' avec la cause sandbox, sans la relance 'livrable manquant'", async () => {
  const srv = await startServer(p1eClassicTrackedStub({ plan: P1E_PLAN_WITH_FILES, codex: { code: 0, output: "Codex a termine.", diagnostics: "", sandboxNotWritable: false, codexSandbox: P1E_CLASSIC_DOWNGRADED } }));
  try {
    const { messages } = await openWs(srv);
    await request(srv.port, { method: "POST", path: "/api/orchestrate", headers: HEADERS(srv) }, { goal: "tester le sandbox reduit", master: "claude" });
    const failed = await waitUntil(() => messages.find((m) => m.type === "orchestration-status" && m.status === "error"));
    assert.ok(failed, `echec attendu, messages:\n${JSON.stringify(messages)}`);
    assert.match(failed.error, /CODEX_SANDBOX_DOWNGRADED/);
    assert.doesNotMatch(failed.error, /n'a pas cree\/modifie/, "la cause etablie (sandbox) prime sur le simple constat de fichier manquant");
    await new Promise((r) => setTimeout(r, 300));
    assert.deepEqual(p1eReadCalls(srv).filter((c) => c.provider === "codex").map((c) => c.phase), ["subtask"], "aucune tentative identique supplementaire");
    assert.equal(messages.some((m) => m.type === "handoff" && m.entry && m.entry.assignee === "slave"), false);
  } finally { await stopServer(srv); }
});

for (const [label, codexSandbox] of [
  ["refus legitime COMMAND_REJECTED (applique = demande)", { applicable: true, code: "CODEX_COMMAND_REJECTED", configFailure: false, verified: true, requestedMode: "workspace-write", appliedMode: "workspace-write", rejections: [{ kind: "blocked_by_policy", detail: "x" }], reasons: ["command_rejected_by_policy"] }],
  ["UNVERIFIED sans preuve de downgrade (en-tete absent)", { applicable: true, code: "CODEX_SANDBOX_UNVERIFIED", configFailure: false, verified: false, requestedMode: "workspace-write", appliedMode: null, rejections: [], reasons: ["header_missing"] }],
]) {
  test(`19. SEC-P1E ${label} : comportement existant (orchestration 'done', handoff et revue normaux)`, async () => {
    const srv = await startServer(p1eClassicTrackedStub({ codex: { code: 0, output: "Codex a termine.", diagnostics: "", sandboxNotWritable: false, codexSandbox } }));
    try {
      const { messages } = await openWs(srv);
      await request(srv.port, { method: "POST", path: "/api/orchestrate", headers: HEADERS(srv) }, { goal: "tester un refus legitime", master: "claude" });
      const done = await waitUntil(() => messages.find((m) => m.type === "orchestration-status" && (m.status === "done" || m.status === "error")));
      assert.ok(done, `fin attendue, messages:\n${JSON.stringify(messages)}`);
      assert.equal(done.status, "done", `jamais traite comme un downgrade : ${done.error || ""}`);
      assert.ok(messages.some((m) => m.type === "handoff" && m.entry && m.entry.assignee === "slave"));
      assert.ok(p1eReadCalls(srv).some((c) => c.phase === "review"));
    } finally { await stopServer(srv); }
  });
}

test("20. SEC-P1E arret utilisateur (stoppedByUser) + audit DOWNGRADED : statut 'stopped', jamais requalifie en erreur de sandbox", async () => {
  const srv = await startServer(p1eClassicTrackedStub({ codex: { code: -1, output: "", stoppedByUser: true, sandboxNotWritable: false, codexSandbox: P1E_CLASSIC_DOWNGRADED } }));
  try {
    const { messages } = await openWs(srv);
    await request(srv.port, { method: "POST", path: "/api/orchestrate", headers: HEADERS(srv) }, { goal: "tester l'arret", master: "claude" });
    const stopped = await waitUntil(() => messages.find((m) => m.type === "orchestration-status" && (m.status === "stopped" || m.status === "error")));
    assert.ok(stopped, `fin attendue, messages:\n${JSON.stringify(messages)}`);
    assert.equal(stopped.status, "stopped");
    assert.match(stopped.error, /arretee manuellement/i);
    assert.doesNotMatch(stopped.error, /CODEX_SANDBOX_DOWNGRADED/);
    assert.ok(messages.some((m) => m.type === "subtask-status" && m.index === 1 && m.status === "stopped"));
  } finally { await stopServer(srv); }
});

test("21. SEC-P1E echec de setup reel : le retry borne existant est preserve (exactement 2 appels), jamais confondu avec un downgrade", async () => {
  const setupFailed = { applicable: true, code: "CODEX_SANDBOX_SETUP_FAILED", configFailure: true, verified: false, requestedMode: "workspace-write", appliedMode: null, rejections: [], reasons: ["setup_refresh_failed"] };
  const srv = await startServer(p1eClassicTrackedStub({ codex: { code: 0, output: "Impossible.", diagnostics: "helper_unknown_error: setup refresh had errors", sandboxNotWritable: true, codexSandbox: setupFailed } }));
  try {
    const { messages } = await openWs(srv);
    await request(srv.port, { method: "POST", path: "/api/orchestrate", headers: HEADERS(srv) }, { goal: "tester le setup", master: "claude" });
    const failed = await waitUntil(() => messages.find((m) => m.type === "orchestration-status" && m.status === "error"));
    assert.ok(failed, `echec attendu, messages:\n${JSON.stringify(messages)}`);
    assert.match(failed.error, /exactement 2 appels/i, "message et retry de setup existants inchanges");
    await new Promise((r) => setTimeout(r, 300));
    assert.deepEqual(p1eReadCalls(srv).filter((c) => c.provider === "codex").map((c) => c.phase), ["subtask", "subtask"]);
  } finally { await stopServer(srv); }
});

test("22. SEC-P1E non-regression Claude : sous-taches Claude sans audit Codex -> orchestration 'done' (comportement inchange)", async () => {
  const srv = await startServer(p1eClassicTrackedStub({ codex: { code: 0, output: "Codex a termine.", diagnostics: "" } }));
  try {
    const { messages } = await openWs(srv);
    await request(srv.port, { method: "POST", path: "/api/orchestrate", headers: HEADERS(srv) }, { goal: "tester sans audit", master: "claude" });
    const done = await waitUntil(() => messages.find((m) => m.type === "orchestration-status" && (m.status === "done" || m.status === "error")));
    assert.ok(done);
    assert.equal(done.status, "done");
    assert.ok(messages.some((m) => m.type === "handoff" && m.entry && m.entry.assignee === "master"), "handoff Claude");
  } finally { await stopServer(srv); }
});

// Stub instrumente : journalise chaque appel (provider + phase deduite du
// prompt) dans le HOME isole du process enfant.
const P1E_PLAN_WITH_FILES = JSON.stringify({
  subtasks: [
    { assignee: "master", task: "creer fichierA (stub, aucune ecriture disque)", files: [] },
    { assignee: "slave", task: "creer out-codex.txt", files: ["out-codex.txt"] },
  ],
});

function p1eClassicTrackedStub({ plan = VALID_PLAN, codex }) {
  return `
    m.checkClaudeAuth = async () => ({ connected: true });
    m.checkCodexAuth = async () => ({ connected: true });
    const logFile = require("path").join(require("os").homedir(), "p1e-calls.jsonl");
    let planned = false;
    m.runOnce = async (provider, prompt) => {
      const phase = !planned ? "plan" : /^Les sous-taches suivantes viennent d'etre executees/.test(prompt) ? "review" : "subtask";
      require("fs").appendFileSync(logFile, JSON.stringify({ provider, phase }) + "\\n");
      if (!planned) {
        planned = true;
        return { code: 0, output: ${JSON.stringify(plan)}, diagnostics: "" };
      }
      if (provider === "codex") return ${JSON.stringify(codex)};
      return { code: 0, output: "Claude a termine.", diagnostics: "" };
    };
  `;
}

function p1eReadCalls(srv) {
  const file = path.join(srv.home, "p1e-calls.jsonl");
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
}
