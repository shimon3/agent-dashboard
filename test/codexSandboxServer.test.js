// test/codexSandboxServer.test.js — SEC-P1E : integration de l'audit du
// sandbox Codex dans server.js (auditCodexSandbox, chatSandboxReason), avec de
// VRAIS fichiers de session sous un CODEX_HOME temporaire.
//
// Meme harnais que test/sandboxNotWritable.test.js : server.js est charge dans
// un process ENFANT jetable (HOME/USERPROFILE isoles, voir
// test/stateFileIsolation.test.js), qui calcule les resultats et se termine.
// Aucun vrai Codex/Claude n'est lance : le stderr analyse est la fixture
// reelle anonymisee de test/fixtures/codex-sandbox/.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawn } = require("child_process");

const SERVER_PATH = require.resolve("../server");
const FIX = path.join(__dirname, "fixtures", "codex-sandbox");
const STDERR = fs.readFileSync(path.join(FIX, "codex-0.162.1-exec-human-downgraded.stderr.txt"), "utf8");
const TURN_CONTEXT = JSON.parse(fs.readFileSync(path.join(FIX, "codex-0.162.1-session-turn_context-downgraded.json"), "utf8"));
const SESSION_ID = "00000000-0000-7000-8000-000000000001";

function tempDir(prefix) {
  return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
}

function writeSession(codexHome, { id = SESSION_ID, sandboxType = "read-only", sub = "2026/10/15", stamp = "2026-10-15T11-29-08" } = {}) {
  const dir = path.join(codexHome, "sessions", ...sub.split("/"));
  fs.mkdirSync(dir, { recursive: true });
  const meta = { type: "session_meta", payload: { id, session_id: id, cwd: "C:\\LAB\\probe", originator: "codex_exec" } };
  const tc = JSON.parse(JSON.stringify(TURN_CONTEXT));
  tc.payload.sandbox_policy = { type: sandboxType };
  fs.writeFileSync(path.join(dir, `rollout-${stamp}-${id}.jsonl`), `${JSON.stringify(meta)}\n${JSON.stringify(tc)}\n`);
}

const root = tempDir("codex-sandbox-server-");
const homes = {
  match: path.join(root, "match"),
  conflict: path.join(root, "conflict"),
  missing: path.join(root, "missing"),
  ambiguous: path.join(root, "ambiguous"),
  wrongHome: path.join(root, "wrong-home"),
};
writeSession(homes.match);
writeSession(homes.conflict, { sandboxType: "workspace-write" });
fs.mkdirSync(path.join(homes.missing, "sessions"), { recursive: true });
writeSession(homes.ambiguous, { sub: "2026/10/15" });
writeSession(homes.ambiguous, { sub: "2026/10/16", stamp: "2026-10-16T00-00-00" });
fs.mkdirSync(path.join(homes.wrongHome, "sessions"), { recursive: true });

const NO_HEADER_WITH_REJECTION = STDERR.replace(/^OpenAI Codex v0\.162\.1$/m, "Codex");

const CASES = [
  { name: "match", codexHome: homes.match, args: ["codex", "workspace-write", STDERR, false] },
  { name: "conflict", codexHome: homes.conflict, args: ["codex", "workspace-write", STDERR, false] },
  { name: "missing", codexHome: homes.missing, args: ["codex", "workspace-write", STDERR, false] },
  { name: "ambiguous", codexHome: homes.ambiguous, args: ["codex", "workspace-write", STDERR, false] },
  // Un fichier de session existe sous le HOME isole (~/.codex/sessions) mais
  // CODEX_HOME pointe ailleurs : jamais lu (CODEX_HOME fait strictement foi).
  { name: "wrong-home", codexHome: homes.wrongHome, homeSession: true, args: ["codex", "workspace-write", STDERR, false] },
  { name: "claude", codexHome: homes.match, args: ["claude", null, STDERR, false] },
  { name: "setup-failed", codexHome: homes.match, args: ["codex", "workspace-write", STDERR, true] },
  { name: "no-header", codexHome: homes.match, args: ["codex", "workspace-write", "", false] },
  { name: "no-header-with-rejection", codexHome: homes.match, args: ["codex", "workspace-write", NO_HEADER_WITH_REJECTION, false] },
];

function runInChild() {
  return new Promise((resolve, reject) => {
    const home = tempDir("codex-sandbox-server-home-");
    const script = `
      (async () => {
        const fs = require("fs");
        const path = require("path");
        const os = require("os");
        const m = require(${JSON.stringify(SERVER_PATH)});
        await m.serverReady;
        const cases = ${JSON.stringify(CASES)};
        const out = [];
        for (const c of cases) {
          if (c.homeSession) {
            const dir = path.join(os.homedir(), ".codex", "sessions", "2026", "10", "15");
            fs.mkdirSync(dir, { recursive: true });
            fs.writeFileSync(path.join(dir, "rollout-x-${SESSION_ID}.jsonl"), "{}\\n");
          }
          process.env.CODEX_HOME = c.codexHome;
          const audit = m.auditCodexSandbox(...c.args);
          const reason = m.chatSandboxReason({ code: 0, codexSandbox: audit, sandboxNotWritable: false, stoppedByUser: false });
          const reasonWhenNotWritable = m.chatSandboxReason({ code: 0, codexSandbox: audit, sandboxNotWritable: true });
          out.push({ name: c.name, audit, reason, reasonWhenNotWritable });
        }
        console.log("LISTEN_PORT:" + m.server.address().port);
        console.log("RESULTS_JSON:" + JSON.stringify(out));
        process.exit(0);
      })().catch((err) => { console.error("HARNESS_ERROR:" + (err && err.stack || err)); process.exit(1); });
    `;
    // PORT "0" : port EPHEMERE attribue par l'OS — ce harnais ne fait aucun
    // appel HTTP et ne doit jamais entrer en collision avec un autre fichier
    // de test (ou une instance reelle) sur le port par defaut 4173.
    // CODEX_HOME herite exclu (jamais le profil reel) ; chaque cas le fixe
    // lui-meme vers un CODEX_HOME temporaire. HOME/USERPROFILE isoles (voir
    // test/stateFileIsolation.test.js).
    const { CODEX_HOME: _ignoredCodexHome, ...baseEnv } = process.env;
    const child = spawn(process.execPath, ["-e", script], {
      stdio: ["ignore", "pipe", "pipe"],
      env: {
        ...baseEnv,
        HOME: home,
        USERPROFILE: home,
        PORT: "0",
      },
    });
    let out = "";
    let err = "";
    child.stdout.on("data", (d) => { out += d.toString(); });
    child.stderr.on("data", (d) => { err += d.toString(); });
    const timer = setTimeout(() => { child.kill(); reject(new Error(`timeout\nstdout:${out}\nstderr:${err}`)); }, 15000);
    child.on("exit", (code) => {
      clearTimeout(timer);
      fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
      const m = out.match(/RESULTS_JSON:(.+)/);
      if (!m) return reject(new Error(`pas de resultats (code ${code})\nstdout:${out}\nstderr:${err}`));
      const listen = out.match(/LISTEN_PORT:(\d+)/);
      resolve({ cases: JSON.parse(m[1]), listenPort: listen ? Number(listen[1]) : null });
    });
    child.on("error", reject);
  });
}

let results;
let listenPort;
test.before(async () => {
  ({ cases: results, listenPort } = await runInChild());
});

test("harnais : le serveur enfant ecoute sur un port EPHEMERE, jamais sur le port par defaut 4173", () => {
  assert.ok(Number.isInteger(listenPort) && listenPort > 0, `port d'ecoute attendu, recu ${listenPort}`);
  assert.notEqual(listenPort, 4173);
});
test.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
const get = (name) => results.find((r) => r.name === name);

test("auditCodexSandbox : en-tete read-only + fichier de session concordant sous CODEX_HOME -> DOWNGRADED, recoupement 'match'", () => {
  const { audit, reason } = get("match");
  assert.equal(audit.code, "CODEX_SANDBOX_DOWNGRADED");
  assert.equal(audit.sessionCheck, "match");
  assert.equal(audit.sessionId, SESSION_ID);
  assert.equal(audit.configFailure, true);
  assert.equal(reason, "CODEX_SANDBOX_DOWNGRADED");
});

test("auditCodexSandbox : fichier de session contradictoire (workspace-write) -> UNVERIFIED sources_conflict, raison Chat affichee", () => {
  const { audit, reason } = get("conflict");
  assert.equal(audit.code, "CODEX_SANDBOX_UNVERIFIED");
  assert.deepEqual(audit.reasons, ["sources_conflict"]);
  assert.equal(reason, "CODEX_SANDBOX_UNVERIFIED");
});

test("auditCodexSandbox : aucun fichier, ou deux fichiers pour le meme identifiant -> jamais de choix, l'en-tete seul decide", () => {
  for (const name of ["missing", "ambiguous"]) {
    const { audit } = get(name);
    assert.equal(audit.code, "CODEX_SANDBOX_DOWNGRADED", name);
    assert.equal(audit.sessionCheck, "not_checked", name);
  }
});

test("auditCodexSandbox : CODEX_HOME fait strictement foi (un fichier sous ~/.codex n'est jamais lu)", () => {
  const { audit } = get("wrong-home");
  assert.equal(audit.sessionCheck, "not_checked");
  assert.equal(audit.code, "CODEX_SANDBOX_DOWNGRADED");
});

test("auditCodexSandbox : Claude -> null ; setup refresh -> SETUP_FAILED", () => {
  assert.equal(get("claude").audit, null);
  assert.equal(get("setup-failed").audit.code, "CODEX_SANDBOX_SETUP_FAILED");
});

test("chatSandboxReason : simple absence d'en-tete -> aucune raison ; absence d'en-tete + refus structure -> UNVERIFIED affiche", () => {
  assert.equal(get("no-header").audit.code, "CODEX_SANDBOX_UNVERIFIED");
  assert.equal(get("no-header").reason, null);
  assert.equal(get("no-header-with-rejection").reason, "CODEX_SANDBOX_UNVERIFIED");
});

test("chatSandboxReason : le marqueur existant SANDBOX_NOT_WRITABLE garde toujours la priorite", () => {
  for (const r of results) assert.equal(r.reasonWhenNotWritable, null, r.name);
});
