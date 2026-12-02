// test/stateFileIsolation.test.js — garde-fou pour le defaut demontre :
// plusieurs fichiers de test spawnent le VRAI server.js (donc le VRAI
// orchestrator/teamService.js, orchestrator/workspaceService.js,
// usage-tracker.js, orchestrator/conversationStore.js) sans jamais
// rediriger HOME/USERPROFILE. server.js ne passe jamais stateFile a
// createTeamService : sans cette redirection, n'importe quelle ecriture
// d'etat du process enfant atteint le vrai ~/.agent-dashboard/ de la
// machine qui execute les tests (preuve physique : ~80 fichiers
// .orchestrator-state.json.tmp-* orphelins trouves sur disque).
//
// Deux garde-fous complementaires, aucun ne remplace l'autre :
//  A. Comportemental : un VRAI server.js, spawn sous un HOME temporaire,
//     doit resoudre CHAQUE chemin d'etat connu (persistence, workspace,
//     usage, conversations) SOUS ce home temporaire — jamais sous le vrai
//     os.homedir() de la machine. Ne depend JAMAIS du mtime du vrai
//     fichier (un faux echec serait possible si l'application tournait en
//     parallele pendant npm test) : uniquement le CHEMIN RESOLU.
//  B. Structurel : scanne AUTOMATIQUEMENT tout test/*.test.js qui spawn
//     server.js — jamais une liste figee — et echoue si un futur fichier
//     (ou un futur site spawn() dans un fichier existant) oublie cette
//     redirection.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const { spawn } = require("node:child_process");

const SERVER_PATH = require.resolve("../server");
const TEST_DIR = __dirname;

function port() {
  return 48000 + (process.pid % 500);
}

function tempHomeDir() {
  return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "state-isolation-home-")));
}

function cleanupHome(home) {
  if (home) fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}

// --- A. Garde-fou comportemental --------------------------------------------

test("un VRAI server.js spawn sous un HOME temporaire resout TOUS les chemins d'etat connus sous ce home, jamais sous le vrai os.homedir()", async () => {
  const home = tempHomeDir();
  const script = `
    (async () => {
      process.env.PORT = ${port()};
      const m = require(${JSON.stringify(SERVER_PATH)});
      await m.serverReady;
      const persistence = require(${JSON.stringify(require.resolve("../orchestrator/persistence"))});
      const workspaceService = require(${JSON.stringify(require.resolve("../orchestrator/workspaceService"))});
      const conversationStore = require(${JSON.stringify(require.resolve("../orchestrator/conversationStore"))});
      const usageTracker = require(${JSON.stringify(require.resolve("../usage-tracker"))});
      console.log("STATE_FILE:" + persistence.DEFAULT_STATE_FILE);
      console.log("WORKSPACE_FILE:" + workspaceService.DEFAULT_STATE_FILE);
      console.log("CONVERSATIONS_DIR:" + conversationStore.DEFAULT_CONVERSATIONS_DIR);
      console.log("CLAUDE_LOG_DIR:" + usageTracker.CLAUDE_LOG_DIR);
      console.log("CODEX_LOG_DIR:" + usageTracker.CODEX_LOG_DIR);
      process.exit(0);
    })().catch((err) => {
      console.error("HARNESS_ERROR:" + (err && err.stack || err));
      process.exit(1);
    });
  `;
  const { code, stdout, stderr } = await new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["-e", script], {
      stdio: ["ignore", "pipe", "pipe"],
      env: { ...process.env, HOME: home, USERPROFILE: home },
    });
    let out = "";
    let err = "";
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error(`harness timed out\nstdout:${out}\nstderr:${err}`));
    }, 15000);
    child.stdout.on("data", (d) => { out += d.toString(); });
    child.stderr.on("data", (d) => { err += d.toString(); });
    child.on("exit", (c) => { clearTimeout(timer); cleanupHome(home); resolve({ code: c, stdout: out, stderr: err }); });
    child.on("error", reject);
  });

  assert.equal(code, 0, `l'enfant isole doit demarrer et resoudre normalement, stderr:\n${stderr}\nstdout:\n${stdout}`);

  const realHome = path.resolve(os.homedir());
  const isolatedHome = path.resolve(home);
  // L'isolation elle-meme doit etre reelle : le vrai os.homedir() de cette
  // machine ne doit JAMAIS, par coincidence, se trouver a l'interieur du
  // dossier temporaire (sinon le test suivant ne prouverait rien).
  assert.ok(!realHome.startsWith(isolatedHome), "le vrai os.homedir() ne doit jamais etre a l'interieur du home temporaire (le test serait invalide)");

  // Le repertoire temporaire (os.tmpdir()) peut tout a fait se trouver SOUS
  // le vrai profil utilisateur sur Windows (ex. AppData\Local\Temp) -- un
  // simple `resolved.startsWith(realHome)` serait donc TOUJOURS vrai et ne
  // prouverait rien. Ce qui compte reellement : le chemin NE DOIT JAMAIS
  // etre a l'interieur du vrai ~/.agent-dashboard (ni ~/.claude/~/.codex
  // pour les journaux d'usage), independamment d'un ancetre commun plus
  // haut dans l'arborescence.
  const realAgentDashboardDir = path.join(realHome, ".agent-dashboard");
  const realClaudeDir = path.join(realHome, ".claude");
  const realCodexDir = path.join(realHome, ".codex");

  for (const key of ["STATE_FILE", "WORKSPACE_FILE", "CONVERSATIONS_DIR", "CLAUDE_LOG_DIR", "CODEX_LOG_DIR"]) {
    const m = stdout.match(new RegExp(`${key}:([^\\r\\n]+)`));
    assert.ok(m, `${key} doit avoir ete imprime par l'enfant, stdout:\n${stdout}`);
    const resolved = path.resolve(m[1].trim());
    assert.ok(
      resolved.startsWith(isolatedHome),
      `${key} doit resoudre sous le home temporaire (${isolatedHome}), trouve : ${resolved}`
    );
    for (const realDir of [realAgentDashboardDir, realClaudeDir, realCodexDir]) {
      assert.ok(
        !resolved.startsWith(realDir),
        `${key} ne doit JAMAIS resoudre sous le vrai ${realDir}, trouve : ${resolved}`
      );
    }
  }
});

// --- B. Garde-fou structurel -------------------------------------------------

// Un fichier "spawn server.js" s'il requiert "../server" via require.resolve
// (c'est systematiquement ainsi que SERVER_PATH, ou l'inline equivalent, est
// construit dans ce depot — voir classicOrchestration/chatRoute/
// vmRunnerRoutes/webShutdownSignals/localAuth.integration/timelineRoute/
// conversationsRoute/vmExecutionRoutes.test.js). Compte les sites
// spawn(process.execPath ET les blocs env:{...HOME/USERPROFILE...} :
// un fichier isole doit en avoir AUTANT que de sites spawn — jamais moins
// (heuristique volontairement simple : un garde-fou, pas un analyseur
// statique complet).
function countMatches(text, regex) {
  return (text.match(regex) || []).length;
}

const SPAWNS_SERVER_RE = /require\.resolve\(\s*["']\.\.\/server["']\s*\)/;
const SPAWN_SITE_RE = /spawn\(\s*process\.execPath/g;
const ISOLATED_ENV_RE = /env:\s*\{[^}]*\b(?:HOME|USERPROFILE)\b[^}]*\}/g;

test("garde-fou automatique : TOUT fichier test/*.test.js qui spawn server.js redirige HOME/USERPROFILE a CHAQUE site spawn(process.execPath", () => {
  const files = fs.readdirSync(TEST_DIR).filter((f) => f.endsWith(".test.js"));
  assert.ok(files.length > 50, "sanity check : la liste des fichiers de test ne doit jamais etre anormalement courte (scan casse ?)");

  const selfName = path.basename(__filename);
  const offenders = [];
  const checked = [];
  for (const file of files) {
    // Ce fichier lui-meme est exclu : ses propres commentaires et les
    // regex de detection ci-dessus contiennent litteralement les motifs
    // recherches ("spawn(process.execPath", "env:{...HOME...}"), ce qui
    // fausserait le comptage par auto-correspondance. Son unique site
    // spawn() reel (le garde-fou A ci-dessus) est deja isole a l'oeil nu.
    if (file === selfName) continue;
    const src = fs.readFileSync(path.join(TEST_DIR, file), "utf8");
    if (!SPAWNS_SERVER_RE.test(src)) continue;
    const spawnSites = countMatches(src, SPAWN_SITE_RE);
    const isolatedSites = countMatches(src, ISOLATED_ENV_RE);
    checked.push(file);
    if (isolatedSites < spawnSites) {
      offenders.push(`${file} : ${spawnSites} site(s) spawn(process.execPath mais seulement ${isolatedSites} bloc(s) env{HOME|USERPROFILE}`);
    }
  }

  // Sanity check additionnel : ce garde-fou doit reellement examiner les
  // fichiers connus pour spawn server.js — sinon la regle de detection
  // elle-meme serait cassee et ce test passerait a tort.
  assert.ok(checked.length >= 8, `au moins 8 fichiers connus spawn server.js, seulement ${checked.length} detectes : ${checked.join(", ")}`);

  assert.deepEqual(offenders, [], `fichier(s) non isole(s) detecte(s) automatiquement :\n${offenders.join("\n")}`);
});
