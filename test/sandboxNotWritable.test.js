// test/sandboxNotWritable.test.js — SANDBOX-P1 : couvre detectSandboxNotWritable
// (server.js), seul site de detection du repli silencieux du sandbox Windows
// "elevated" de Codex (voir docs/context : investigation "Agent Dashboard —
// diagnostic Codex Windows", commits SANDBOX-P1).
//
// Fonction PURE, exportee specifiquement pour etre testee ainsi : jamais de
// vrai processus Codex/Claude lance ici, jamais de lecture de
// setup_error.json ou d'un journal partage (voir le commentaire sur
// CODEX_SETUP_REFRESH_PATTERN dans server.js) — uniquement du texte fourni
// en argument, exactement comme runOnce le ferait avec la sortie du
// processus qu'il vient de lancer.
//
// require("../server") EN PROCESS ferait tourner server.js jusqu'au bout
// (startWatcher/chokidar et autres initialisations gardent la boucle
// d'evenements active meme sans app.listen -- voir
// `if (require.main === module)` dans server.js, qui ne protege que
// .listen(), pas le reste du module) : jamais atteint le test precedent.
// Meme remede que test/chatRoute.test.js/test/classicOrchestration.test.js
// (deja necessaire pour les memes raisons) : un process ENFANT jetable,
// calcule les resultats, les imprime, se termine explicitement.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawn } = require("child_process");

const SERVER_PATH = require.resolve("../server");

// Isolation obligatoire (voir test/stateFileIsolation.test.js, garde-fou
// automatique sur tout lancement d'un process enfant Node executant
// server.js) : jamais le vrai ~/.agent-dashboard de la machine qui execute
// ces tests, meme pour ce process enfant jetable qui ne fait qu'appeler une
// fonction pure.
function tempHomeDir() {
  return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "sandbox-not-writable-home-")));
}

const REAL_ERROR_TEXT =
  "runtime read/execute validation failed: ... os error 32\\n" +
  "setup refresh completed with errors: [...]\\n" +
  "setup error: setup refresh had errors\\n" +
  "helper_unknown_error: setup refresh had errors\\n" +
  "read-acl-only mode: applying read ACLs";

const CASES = [
  { name: "codex+workspace-write+motif", args: ["codex", "workspace-write", REAL_ERROR_TEXT] },
  { name: "codex+workspace-write+propre", args: ["codex", "workspace-write", "TEST DASHBOARD OK"] },
  { name: "codex+workspace-write+vide", args: ["codex", "workspace-write", ""] },
  // JSON.stringify ne transporte pas `undefined` (il devient `null` dans le
  // tableau serialise pour le process enfant) -- `null` exerce le MEME
  // chemin (`processText || ""`) que `undefined` aurait exerce, donc le cas
  // reste valable pour verifier qu'aucune entree absente ne leve jamais.
  { name: "codex+workspace-write+null", args: ["codex", "workspace-write", null] },
  { name: "codex+read-only+motif", args: ["codex", "read-only", REAL_ERROR_TEXT] },
  { name: "claude+workspace-write+motif", args: ["claude", "workspace-write", REAL_ERROR_TEXT] },
  { name: "claude+null+motif", args: ["claude", null, REAL_ERROR_TEXT] },
  { name: "claude+recopie-litterale-du-motif", args: ["claude", "workspace-write", "Voici le log : helper_unknown_error: setup refresh had errors"] },
  { name: "concurrence+sortie-propre-uniquement", args: ["codex", "workspace-write", "Notre propre appel a reussi sans aucune erreur."] },
  { name: "fichier-perime-sans-incidence+sortie-propre", args: ["codex", "workspace-write", "Tache terminee, fichier cree avec succes."] },
];

function runCasesInChildProcess() {
  return new Promise((resolve, reject) => {
    const script = `
      (async () => {
        const m = require(${JSON.stringify(SERVER_PATH)});
        await m.serverReady;
        const cases = ${JSON.stringify(CASES)};
        const results = cases.map((c) => ({ name: c.name, result: m.detectSandboxNotWritable(...c.args), arity: m.detectSandboxNotWritable.length }));
        console.log("RESULTS_JSON:" + JSON.stringify(results));
        process.exit(0);
      })().catch((err) => {
        console.error("HARNESS_ERROR:" + (err && err.stack || err));
        process.exit(1);
      });
    `;
    const home = tempHomeDir();
    const child = spawn(process.execPath, ["-e", script], {
      stdio: ["ignore", "pipe", "pipe"],
      // PORT=0 : port libre choisi par l'OS. Ce test n'appelle qu'une fonction
      // pure ; sans cela, server.js prenait 4173 et echouait (EADDRINUSE)
      // des que l'application Agent Dashboard etait ouverte sur la machine.
      env: { ...process.env, HOME: home, USERPROFILE: home, PORT: "0" },
    });
    let out = "";
    let err = "";
    child.stdout.on("data", (d) => { out += d.toString(); });
    child.stderr.on("data", (d) => { err += d.toString(); });
    const timer = setTimeout(() => { child.kill(); reject(new Error(`timeout\nstdout:${out}\nstderr:${err}`)); }, 10000);
    child.on("exit", (code) => {
      clearTimeout(timer);
      fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
      const m = out.match(/RESULTS_JSON:(.+)/);
      if (!m) return reject(new Error(`pas de resultats JSON (code ${code})\nstdout:${out}\nstderr:${err}`));
      try { resolve(JSON.parse(m[1])); } catch (parseErr) { reject(parseErr); }
    });
    child.on("error", reject);
  });
}

let results;
test.before(async () => {
  results = await runCasesInChildProcess();
});

function resultOf(name) {
  const entry = results.find((r) => r.name === name);
  assert.ok(entry, `cas "${name}" introuvable dans les resultats`);
  return entry.result;
}

test("Codex + workspace-write + motif present -> true", () => {
  assert.equal(resultOf("codex+workspace-write+motif"), true);
});

test("Codex + workspace-write + sortie propre (aucun motif) -> false (zone grise connue, pas une confirmation inventee)", () => {
  assert.equal(resultOf("codex+workspace-write+propre"), false);
});

test("Codex + workspace-write + sortie vide/null -> false, jamais d'exception", () => {
  assert.equal(resultOf("codex+workspace-write+vide"), false);
  assert.equal(resultOf("codex+workspace-write+null"), false);
});

test("Codex + read-only + motif present -> false (rien n'etait promis en ecriture, rien a signaler)", () => {
  assert.equal(resultOf("codex+read-only+motif"), false);
});

test("Claude + motif present + sandboxMode quelconque -> toujours false", () => {
  assert.equal(resultOf("claude+workspace-write+motif"), false);
  assert.equal(resultOf("claude+null+motif"), false);
});

test("Claude peut meme citer litteralement le motif dans sa reponse (ex: il recopie un log a la demande) -> toujours false", () => {
  assert.equal(resultOf("claude+recopie-litterale-du-motif"), false);
});

// --- Immunite structurelle a l'etat partage de CODEX_HOME -------------------
// Preuve (pas une supposition) que cette fonction ne peut PAS etre contaminee
// par un setup_error.json "perime" laisse par un ECHEC passe ou par un AUTRE
// processus Codex partageant le meme CODEX_HOME (confirme reellement sur
// cette machine : l'app ChatGPT Desktop et l'installation npm y ecrivent
// toutes les deux) : la fonction ne prend JAMAIS de chemin de fichier en
// argument, uniquement le texte du processus EXECUTE PAR CET APPEL.
test("concurrence/CODEX_HOME partage : un appel sans motif reste false quelle que soit la sortie d'un AUTRE appel concurrent", () => {
  assert.equal(resultOf("concurrence+sortie-propre-uniquement"), false);
  const entry = results.find((r) => r.name === "concurrence+sortie-propre-uniquement");
  // Signature de la fonction : exactement 3 parametres (cliAgent, sandboxMode,
  // processText) — aucun parametre CODEX_HOME/chemin de fichier n'existe,
  // donc aucun appelant ne peut lui faire lire un fichier partage par erreur.
  assert.equal(entry.arity, 3);
});

test("fichier de diagnostic perime (setup_error.json d'un echec ANCIEN, jamais nettoye) : sans incidence, seule la sortie du processus courant compte", () => {
  assert.equal(resultOf("fichier-perime-sans-incidence+sortie-propre"), false);
});
