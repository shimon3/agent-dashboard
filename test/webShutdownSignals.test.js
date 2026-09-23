// test/webShutdownSignals.test.js — SEC-P0.7C, condition #1 de la revue
// independante (voir docs/context — rapport SEC-P0.7C) : un SIGINT/SIGTERM
// recu en mode web/CLI (`npm start` / `node server.js`, sans Electron) doit
// declencher EXACTEMENT le meme arret verifie que le before-quit Electron
// (stopAllChildren -> teamService.stopAll -> executionOwnership, PUIS
// fermeture du serveur, PUIS sortie du process, borne par le meme
// deadlineMs) — jamais une deuxieme implementation, jamais une sortie
// prematuree avant la fin du Stop-All verifie.
//
// Limitation Windows constatee EMPIRIQUEMENT pendant cette revue (script
// jetable hors depot, voir le rapport) : `child_process.kill('SIGINT'
// /'SIGTERM')` envoye depuis un process Node SEPARE ne delivre PAS un
// signal attrapable par process.on('SIGINT'|'SIGTERM') dans l'enfant sur
// cette machine — Windows termine l'enfant de force (TerminateProcess),
// sans jamais invoquer son gestionnaire, meme avec { detached: true }. Ceci
// est un ecart Windows connu de Node (pas de vrais signaux POSIX pour un
// process externe), DISTINCT du cas de production reel : un humain qui
// appuie Ctrl+C dans une VRAIE console attachee au process recoit bel et
// bien un SIGINT attrapable par process.on(...) — comportement Node etabli
// de longue date, non remis en cause ici, et non modifie par ce correctif.
//
// Pour verifier la logique de maniere fiable et deterministe malgre cette
// limitation plateforme, ce fichier declenche le signal EN PROCESS
// (process.emit("SIGINT"|"SIGTERM") dans le processus enfant lui-meme,
// apres avoir require() server.js et appele manuellement
// wireWebShutdownSignals() — server.js n'etant pas le point d'entree dans
// ce cas, require.main !== module et l'auto-cablage normal ne se declenche
// pas tout seul, voir server.js) : process.emit() invoque exactement les
// memes gestionnaires qu'un vrai signal OS aurait invoques — seule la
// SOURCE du declenchement differe, jamais le chemin de code exerce. Un
// controle structurel complementaire (test 5) verifie que l'auto-cablage
// `require.main === module` est bien present et correctement garde dans le
// source, puisque son declenchement reel ne peut pas etre simule de maniere
// fiable depuis un test automatise sur cette plateforme.

const test = require("node:test");
const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const fs = require("node:fs");

const SERVER_PATH = require.resolve("../server");
const SERVER_SOURCE = fs.readFileSync(SERVER_PATH, "utf8");

function port() {
  return 49000 + (process.pid % 500);
}

// Cable server.js manuellement (require.main !== module ici, voir
// l'en-tete) puis instrumente stopAllChildren en TRAVERSANT toujours
// l'implementation reelle (jamais un mock qui la remplace) : wireWebShutdownSignals()
// invoque module.exports.stopAllChildren(...) dynamiquement (voir server.js),
// donc reassigner cette propriete ici capture chaque appel reel sans jamais
// changer ce qu'il fait.
const HARNESS_PRELUDE = `
  const realStopAllChildren = m.stopAllChildren;
  let stopAllCalls = 0;
  m.stopAllChildren = async (...args) => {
    stopAllCalls += 1;
    console.log("EVT:STOPALL_CALLED:" + Date.now() + ":" + stopAllCalls);
    const result = await realStopAllChildren(...args);
    console.log("EVT:STOPALL_RESOLVED:" + Date.now() + ":" + stopAllCalls);
    return result;
  };
  m.server.on("close", () => console.log("EVT:SERVER_CLOSED:" + Date.now()));
  console.log("EVT:LISTENERS_BEFORE_WIRE:" + Date.now() + ":" + process.listenerCount("SIGINT") + ":" + process.listenerCount("SIGTERM"));
  m.wireWebShutdownSignals();
  m.wireWebShutdownSignals(); // appel repete deliberee : doit etre un no-op (idempotence)
  console.log("EVT:LISTENERS_AFTER_WIRE:" + Date.now() + ":" + process.listenerCount("SIGINT") + ":" + process.listenerCount("SIGTERM"));
`;

function spawnHarness(afterWireBody) {
  return new Promise((resolve, reject) => {
    const script = `
      process.env.PORT=${port()};
      (async () => {
        const m = require(${JSON.stringify(SERVER_PATH)});
        await m.serverReady;
        ${HARNESS_PRELUDE}
        ${afterWireBody}
      })().catch((err) => {
        console.error("HARNESS_ERROR:" + (err && err.stack || err));
        process.exitCode = 1;
      });
    `;
    const child = spawn(process.execPath, ["-e", script], { stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => { stdout += d.toString(); });
    child.stderr.on("data", (d) => { stderr += d.toString(); });
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error(`harness timed out\n--- stdout ---\n${stdout}\n--- stderr ---\n${stderr}`));
    }, 20000);
    child.on("exit", (code, signal) => {
      clearTimeout(timer);
      resolve({ code, signal, stdout, stderr });
    });
    child.on("error", reject);
  });
}

function events(stdout) {
  const out = [];
  for (const line of stdout.split("\n")) {
    const m = line.match(/^EVT:([A-Z_]+):(\d+)(?::(-?\d+))?(?::(-?\d+))?$/);
    if (m) out.push({ name: m[1], t: Number(m[2]), a: m[3] !== undefined ? Number(m[3]) : undefined, b: m[4] !== undefined ? Number(m[4]) : undefined });
  }
  return out;
}

function countCalls(evts) {
  return evts.filter((e) => e.name === "STOPALL_CALLED").length;
}

// --- 1. SIGINT declenche le Stop-All verifie AVANT la fermeture du serveur
// et AVANT la sortie du process ------------------------------------------

test("1. SIGINT (mode web/CLI) declenche le Stop-All verifie avant fermeture serveur et sortie process", async () => {
  const { code, stdout, stderr } = await spawnHarness(`process.emit("SIGINT");`);
  assert.equal(stderr, "", `stderr inattendu:\n${stderr}`);
  assert.equal(code, 0, `le process doit sortir avec le code 0 apres l'arret verifie\nstdout:\n${stdout}`);
  const evts = events(stdout);
  const before = evts.find((e) => e.name === "LISTENERS_BEFORE_WIRE");
  const after = evts.find((e) => e.name === "LISTENERS_AFTER_WIRE");
  assert.ok(before && after, "evenements de cablage manquants");
  assert.deepEqual([before.a, before.b], [0, 0], "avant wireWebShutdownSignals(), aucun handler SIGINT/SIGTERM ne doit deja etre enregistre (require() seul ne cable rien)");
  assert.deepEqual([after.a, after.b], [1, 1], "apres deux appels a wireWebShutdownSignals(), exactement 1 handler SIGINT et 1 handler SIGTERM doivent etre enregistres (idempotence)");

  assert.equal(countCalls(evts), 1, "stopAllChildren (reel) doit etre appele exactement une fois");
  const called = evts.find((e) => e.name === "STOPALL_CALLED");
  const resolved = evts.find((e) => e.name === "STOPALL_RESOLVED");
  const closed = evts.find((e) => e.name === "SERVER_CLOSED");
  assert.ok(called && resolved && closed, `evenements manquants, stdout:\n${stdout}`);
  assert.ok(called.t <= resolved.t, "STOPALL_CALLED doit preceder STOPALL_RESOLVED");
  assert.ok(resolved.t <= closed.t, "le Stop-All verifie doit se terminer AVANT la fermeture du serveur (jamais apres)");
  assert.ok(closed.t - called.t < 8000, "l'ensemble (Stop-All + fermeture) doit rester borne (< 8s, deadlineMs=5000 + marge)");
});

// --- 2. SIGTERM suit exactement le meme chemin --------------------------

test("2. SIGTERM (mode web/CLI) declenche le meme Stop-All verifie avant fermeture serveur et sortie process", async () => {
  const { code, stdout, stderr } = await spawnHarness(`process.emit("SIGTERM");`);
  assert.equal(stderr, "", `stderr inattendu:\n${stderr}`);
  assert.equal(code, 0, `stdout:\n${stdout}`);
  const evts = events(stdout);
  assert.equal(countCalls(evts), 1);
  const called = evts.find((e) => e.name === "STOPALL_CALLED");
  const resolved = evts.find((e) => e.name === "STOPALL_RESOLVED");
  const closed = evts.find((e) => e.name === "SERVER_CLOSED");
  assert.ok(called && resolved && closed, `evenements manquants, stdout:\n${stdout}`);
  assert.ok(called.t <= resolved.t && resolved.t <= closed.t);
});

// --- 3. Deux SIGINT consecutifs (meme tick) : un seul arret effectif,
// jamais de double Stop-All --------------------------------------------

test("3. deux SIGINT consecutifs ne declenchent qu'un seul arret effectif (reentrance)", async () => {
  const { code, stdout, stderr } = await spawnHarness(`
    process.emit("SIGINT");
    process.emit("SIGINT");
  `);
  assert.equal(stderr, "", `stderr inattendu:\n${stderr}`);
  assert.equal(code, 0, `stdout:\n${stdout}`);
  const evts = events(stdout);
  assert.equal(countCalls(evts), 1, `stopAllChildren doit rester appele une seule fois malgre 2 signaux, stdout:\n${stdout}`);
  assert.equal(evts.filter((e) => e.name === "SERVER_CLOSED").length, 1, "le serveur ne doit etre ferme qu'une seule fois");
});

// --- 4. SIGINT puis SIGTERM (signaux differents, meme rafale) : idem, un
// seul arret effectif -----------------------------------------------------

test("4. SIGINT suivi de SIGTERM dans la meme rafale ne declenchent qu'un seul arret effectif", async () => {
  const { code, stdout, stderr } = await spawnHarness(`
    process.emit("SIGINT");
    process.emit("SIGTERM");
  `);
  assert.equal(stderr, "", `stderr inattendu:\n${stderr}`);
  assert.equal(code, 0, `stdout:\n${stdout}`);
  const evts = events(stdout);
  assert.equal(countCalls(evts), 1, `stopAllChildren doit rester appele une seule fois malgre SIGINT+SIGTERM, stdout:\n${stdout}`);
});

// --- 5. Controle structurel : l'auto-cablage de production existe et est
// correctement garde (require.main === module) — la delivrance reelle d'un
// signal OS externe n'est pas testable de maniere fiable sur cette
// plateforme (voir l'en-tete de ce fichier et le rapport SEC-P0.7C) --------

test("5. l'auto-cablage require.main===module est present et precede par la definition de wireWebShutdownSignals", () => {
  const wireIdx = SERVER_SOURCE.indexOf("function wireWebShutdownSignals");
  const gateIdx = SERVER_SOURCE.indexOf("if (require.main === module)");
  assert.ok(wireIdx !== -1, "wireWebShutdownSignals doit etre defini dans server.js");
  assert.ok(gateIdx !== -1, "le garde require.main === module doit exister dans server.js");
  assert.ok(wireIdx < gateIdx, "wireWebShutdownSignals doit etre defini AVANT le bloc qui l'appelle automatiquement");
  const gateBlock = SERVER_SOURCE.slice(gateIdx, gateIdx + 200);
  assert.match(gateBlock, /wireWebShutdownSignals\(\)/, "le bloc require.main === module doit appeler wireWebShutdownSignals()");
});
