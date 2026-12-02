// test/shutdownDiagnosticsEntrypoint.test.js — SHUTDOWN-P1, correctif revue
// (defaut non bloquant #2) : verifie avec un VRAI server.js spawn en point
// d'entree (require.main === module) que la consommation du marqueur de
// fermeture n'a lieu QUE si CE process reussit reellement a demarrer
// (serverReady resolu) — jamais si une autre instance detient deja le port
// (EADDRINUSE). Jamais un agent Claude/Codex reel : aucune tache n'est
// envoyee a ce serveur, seul son demarrage/arret est observe.

const test = require("node:test");
const assert = require("node:assert/strict");
const net = require("node:net");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawn } = require("node:child_process");

const SERVER_PATH = require.resolve("../server");

function tempHomeDir() {
  return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "shutdown-entrypoint-home-")));
}
function tempProjectDir() {
  return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "shutdown-entrypoint-project-")));
}
function markerFile(home) {
  return path.join(home, ".agent-dashboard", "last-shutdown.json");
}
function writeMarker(home) {
  fs.mkdirSync(path.dirname(markerFile(home)), { recursive: true });
  fs.writeFileSync(
    markerFile(home),
    JSON.stringify({ schemaVersion: 1, at: new Date().toISOString(), reasonCode: "deadline_exceeded", unresolvedProviders: [], deadlineMs: 5000, elapsedMs: 5049 }),
    "utf8"
  );
}

// Occupe reellement un port TCP depuis CE process de test (jamais un
// process externe non controle) — pour forcer de maniere deterministe
// l'EADDRINUSE du prochain spawn, sans dependre d'un timing fragile entre
// deux process enfants.
function occupyPort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => resolve(srv));
  });
}
function freePort(srv) {
  return new Promise((resolve) => srv.close(resolve));
}

function spawnServerEntrypoint({ port, home, projectDir }) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [SERVER_PATH], {
      cwd: projectDir,
      env: { ...process.env, PORT: String(port), HOME: home, USERPROFILE: home },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let out = "";
    let err = "";
    child.stdout.on("data", (d) => { out += d.toString(); });
    child.stderr.on("data", (d) => { err += d.toString(); });
    // Delai borne : qu'il reussisse ou echoue a demarrer, on le termine
    // nous-memes apres une fenetre d'observation courte et fixe -- jamais
    // une attente illimitee.
    const timer = setTimeout(() => {
      child.kill();
    }, 2500);
    child.on("exit", () => {
      clearTimeout(timer);
      resolve({ stdout: out, stderr: err });
    });
  });
}

test(
  "6. deuxieme instance EADDRINUSE : le marqueur n'est JAMAIS consomme par l'instance vouee a l'echec",
  async () => {
    const home = tempHomeDir();
    const projectDir = tempProjectDir();
    writeMarker(home);
    assert.equal(fs.existsSync(markerFile(home)), true, "precondition : le marqueur doit exister avant le test");

    const occupied = await occupyPort();
    const port = occupied.address().port;
    try {
      // console.warn() ecrit sur stderr (comportement Node standard), pas
      // stdout -- on verifie les deux flux combines pour ne jamais rater
      // l'avertissement par erreur de flux.
      const { stdout, stderr } = await spawnServerEntrypoint({ port, home, projectDir });
      assert.doesNotMatch(
        stdout + stderr,
        /derniere fermeture n'a pas pu confirmer/,
        "une instance qui n'a jamais reussi a demarrer (EADDRINUSE) ne doit jamais afficher l'avertissement"
      );
      assert.equal(
        fs.existsSync(markerFile(home)),
        true,
        "le marqueur doit rester intact pour une instance qui pourra reellement demarrer ensuite"
      );
    } finally {
      await freePort(occupied);
      fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
      fs.rmSync(projectDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  }
);

test(
  "7. instance qui demarre reellement : consommation unique, avertissement affiche exactement une fois, marqueur efface",
  async () => {
    const home = tempHomeDir();
    const projectDir = tempProjectDir();
    writeMarker(home);

    const occupied = await occupyPort();
    const port = occupied.address().port;
    // Libere immediatement : ce port est maintenant reellement disponible
    // pour le process enfant qui va reussir a l'occuper.
    await freePort(occupied);

    try {
      const { stdout, stderr } = await spawnServerEntrypoint({ port, home, projectDir });
      const combined = stdout + stderr;
      assert.match(
        combined,
        /derniere fermeture n'a pas pu confirmer/,
        "une instance qui demarre reellement doit afficher l'avertissement issu du marqueur preexistant"
      );
      const occurrences = (combined.match(/derniere fermeture n'a pas pu confirmer/g) || []).length;
      assert.equal(occurrences, 1, "l'avertissement ne doit apparaitre qu'UNE SEULE fois");
      assert.equal(fs.existsSync(markerFile(home)), false, "le marqueur doit avoir ete reellement consomme (efface) apres ce demarrage reussi");
    } finally {
      fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
      fs.rmSync(projectDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  }
);
