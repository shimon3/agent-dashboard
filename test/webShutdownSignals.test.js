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
const os = require("node:os");
const path = require("node:path");

const SERVER_PATH = require.resolve("../server");
const SERVER_SOURCE = fs.readFileSync(SERVER_PATH, "utf8");

function port() {
  return 49000 + (process.pid % 500);
}

// Isolation : jamais le vrai ~/.agent-dashboard/orchestrator-state.json de
// la machine qui execute ces tests (voir test/vmExecutionRoutes.test.js,
// meme modele). server.js ne passe jamais stateFile a createTeamService —
// et ce fichier declenche REELLEMENT teamService.stopAll()/persistNow() via
// wireWebShutdownSignals() : sans isolation, l'ecriture atteint le vrai
// profil utilisateur (defaut demontre, voir le rapport).
function tempHomeDir() {
  return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "web-shutdown-home-")));
}

// Supprime le home temporaire APRES la sortie reelle de l'enfant (deja
// garantie ici : appelee uniquement depuis child.on("exit", ...) ou apres
// child.kill() + attente, jamais avant) -- maxRetries/retryDelay restent un
// filet de securite supplementaire pour un verrou Windows transitoire.
function cleanupHome(home) {
  if (home) fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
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
    const home = tempHomeDir();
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
    const child = spawn(process.execPath, ["-e", script], {
      stdio: ["ignore", "pipe", "pipe"],
      env: { ...process.env, HOME: home, USERPROFILE: home },
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => { stdout += d.toString(); });
    child.stderr.on("data", (d) => { stderr += d.toString(); });
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error(`harness timed out\n--- stdout ---\n${stdout}\n--- stderr ---\n${stderr}`));
    }, 20000);
    // L'enfant est deja REELLEMENT sorti a ce point (evenement "exit") --
    // jamais de rmSync avant un kill() non confirme (meme motif Windows que
    // test/classicOrchestration.test.js:stopServer).
    child.on("exit", (code, signal) => {
      clearTimeout(timer);
      cleanupHome(home);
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

// --- BETA TRUST PASS B : gestion fatale (uncaughtException/
// unhandledRejection) — MEME coordinateur/MEME isQuitting que SIGINT/SIGTERM
// ci-dessus (voir server.js: wireWebShutdownSignals, `fatalObserved`) :
// jamais une deuxieme autorite d'arret, seul le code de sortie differe
// (process.exit(1) des qu'un incident fatal a ete observe, meme si l'arret
// avait deja ete initie par un SIGINT/SIGTERM normal). process.emit(...) ici
// aussi (voir la limitation Windows documentee en tete de fichier) —
// process.emit("uncaughtException"/"unhandledRejection", ...) invoque
// exactement les memes listeners qu'un vrai incident aurait invoques, sans
// jamais passer par le mecanisme interne de Node pour une VRAIE exception
// non rattrapee (qu'on ne cherche pas a declencher ici).

test("6. uncaughtException (mode web/CLI) declenche le Stop-All verifie, ferme le serveur, et sort avec le code 1", async () => {
  const { code, stdout, stderr } = await spawnHarness(`process.emit("uncaughtException", new Error("boom-uncaught"));`);
  assert.equal(code, 1, `un incident fatal doit sortir avec le code 1 (jamais 0), stdout:\n${stdout}\nstderr:\n${stderr}`);
  assert.match(stderr, /FATAL \(uncaughtException\)/, "l'incident doit etre journalise clairement comme FATAL");
  const evts = events(stdout);
  assert.equal(countCalls(evts), 1, "stopAllChildren (reel) doit etre appele exactement une fois");
  const called = evts.find((e) => e.name === "STOPALL_CALLED");
  const resolved = evts.find((e) => e.name === "STOPALL_RESOLVED");
  const closed = evts.find((e) => e.name === "SERVER_CLOSED");
  assert.ok(called && resolved && closed, `le Stop-All verifie et la fermeture serveur doivent etre alles au bout meme apres un incident fatal, stdout:\n${stdout}`);
  assert.ok(called.t <= resolved.t && resolved.t <= closed.t);
});

test("7. unhandledRejection (mode web/CLI) suit exactement le meme chemin fatal (code 1)", async () => {
  const { code, stdout, stderr } = await spawnHarness(`process.emit("unhandledRejection", new Error("boom-rejection"), Promise.resolve());`);
  assert.equal(code, 1, `stdout:\n${stdout}\nstderr:\n${stderr}`);
  assert.match(stderr, /FATAL \(unhandledRejection\)/);
  const evts = events(stdout);
  assert.equal(countCalls(evts), 1);
  assert.ok(evts.find((e) => e.name === "SERVER_CLOSED"), `stdout:\n${stdout}`);
});

// --- 8. Double faute AVEC UN STOP-ALL REELEMENT EN VOL (FIX1, revue
// independante defaut #1) : l'ancienne version de ce test ne prouvait que
// "au plus un appel a stopAllChildren", ce qui restait vrai meme si le
// second incident tuait le process PENDANT que le premier Stop-All etait
// encore en cours (demontre empiriquement par la revue independante — voir
// orchestrator/processTree.js, en-tete : KILL_ON_JOB_CLOSE n'est pas fiable
// quand le harnais est tue de l'exterieur, donc un process.exit() immediat
// ici pouvait laisser un processus trackee orphelin). Ce test remplace donc
// stopAllChildren par une version dont la resolution est tenue ouverte par
// une gate EXPLICITE (jamais un delai arbitraire) jusqu'a ce que CE test la
// libere — ce qui permet de prouver par CONSTRUCTION que si le second
// incident forcait encore une sortie immediate, la ligne qui libere la gate
// ne s'executerait jamais et STOPALL_RESOLVED/SERVER_CLOSED n'apparaitraient
// jamais dans la sortie du process. --------------------------------------

test("8. deux incidents fatals avec un Stop-All REELEMENT en cours : le second ne relance rien et ne tue rien, le premier va au bout", async () => {
  const script = `
    process.env.PORT=${port()};
    (async () => {
      const m = require(${JSON.stringify(SERVER_PATH)});
      await m.serverReady;
      const realStopAllChildren = m.stopAllChildren;
      let stopAllCalls = 0;
      let releaseStopAll = null;
      const stopAllGate = new Promise((resolve) => { releaseStopAll = resolve; });
      m.stopAllChildren = async (...args) => {
        stopAllCalls += 1;
        console.log("EVT:STOPALL_CALLED:" + Date.now() + ":" + stopAllCalls);
        // Tenu ouvert deterministiquement jusqu'a ce que CE test le libere
        // explicitement plus bas — simule un Stop-All REELEMENT en vol
        // (ex: attente d'une confirmation TerminateJobObject), jamais un
        // delai arbitraire.
        await stopAllGate;
        const result = await realStopAllChildren(...args);
        console.log("EVT:STOPALL_RESOLVED:" + Date.now() + ":" + stopAllCalls);
        return result;
      };
      m.server.on("close", () => console.log("EVT:SERVER_CLOSED:" + Date.now()));
      m.wireWebShutdownSignals();

      process.emit("uncaughtException", new Error("boom-1"));

      // Attente deterministe PAR CONDITION (jamais un sleep fixe) : le
      // second incident n'est declenche qu'une fois prouve que le premier
      // Stop-All a reellement demarre (stopAllCalls === 1) — il est alors
      // necessairement encore bloque sur la gate, donc genuinement "en vol".
      while (stopAllCalls < 1) { await new Promise((r) => setImmediate(r)); }
      console.log("EVT:SECOND_FATAL_FIRING:" + Date.now());
      process.emit("uncaughtException", new Error("boom-2"));

      // Preuve par construction : si le second incident avait (a tort)
      // appele process.exit() immediatement, cette ligne ne s'executerait
      // JAMAIS (le process serait deja mort) — la seule facon pour
      // STOPALL_RESOLVED/SERVER_CLOSED d'apparaitre ensuite dans stdout est
      // que le second incident ait bien rendu la main sans rien tuer.
      console.log("EVT:RELEASING_STOPALL:" + Date.now());
      releaseStopAll();
    })().catch((err) => {
      console.error("HARNESS_ERROR:" + (err && err.stack || err));
      process.exitCode = 1;
    });
  `;
  const home = tempHomeDir();
  const { code, stdout, stderr } = await new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["-e", script], {
      stdio: ["ignore", "pipe", "pipe"],
      env: { ...process.env, HOME: home, USERPROFILE: home },
    });
    let out = "";
    let err = "";
    const timer = setTimeout(() => { child.kill(); reject(new Error(`harness timed out\nstdout:${out}\nstderr:${err}`)); }, 20000);
    child.stdout.on("data", (d) => { out += d.toString(); });
    child.stderr.on("data", (d) => { err += d.toString(); });
    child.on("exit", (c) => { clearTimeout(timer); cleanupHome(home); resolve({ code: c, stdout: out, stderr: err }); });
    child.on("error", reject);
  });

  assert.match(stderr, /FATAL \(uncaughtException\)/, `le premier incident doit etre journalise, stderr:\n${stderr}`);
  assert.match(stderr, /second incident pendant l'arret d'urgence deja en cours/, `le second incident doit etre detecte comme double faute, jamais retraite comme le premier, stderr:\n${stderr}`);
  assert.doesNotMatch(stderr, /sortie forcee/, `le hard-exit timer (10s) ne doit jamais avoir eu besoin de se declencher dans ce scenario, stderr:\n${stderr}`);

  const evts = events(stdout);
  assert.equal(countCalls(evts), 1, `le second incident ne doit JAMAIS relancer un second Stop-All, stdout:\n${stdout}`);
  const resolved = evts.find((e) => e.name === "STOPALL_RESOLVED");
  assert.ok(resolved, `le PREMIER Stop-All (encore en vol au moment du second incident) doit pouvoir se terminer et se confirmer, jamais etre coupe sous lui, stdout:\n${stdout}`);
  const closed = evts.find((e) => e.name === "SERVER_CLOSED");
  assert.ok(closed, `le serveur doit etre ferme apres la resolution du Stop-All, stdout:\n${stdout}`);
  assert.ok(resolved.t <= closed.t, "le Stop-All doit se terminer AVANT la fermeture du serveur");

  assert.equal(code, 1, `le code de sortie final doit rester 1 (un incident fatal a bien eu lieu), stdout:\n${stdout}\nstderr:\n${stderr}`);
});

// --- 9/10. Ordres d'arrivee mixtes (SIGINT/fatal) : un seul Stop-All effectif
// dans TOUS les cas, et le code de sortie refletant TOUJOURS qu'un incident
// fatal a eu lieu, meme si l'arret avait deja ete initie normalement --------

test("9. SIGINT puis un incident fatal : un seul Stop-All effectif, sortie avec le code 1 (le fatal a bien eu lieu)", async () => {
  const { code, stdout, stderr } = await spawnHarness(`
    process.emit("SIGINT");
    process.emit("uncaughtException", new Error("boom-after-sigint"));
  `);
  assert.equal(code, 1, `un incident fatal survenu APRES un SIGINT doit quand meme faire sortir le process avec le code 1, stdout:\n${stdout}\nstderr:\n${stderr}`);
  const evts = events(stdout);
  assert.equal(countCalls(evts), 1, `un seul Stop-All effectif malgre SIGINT + incident fatal, stdout:\n${stdout}`);
  assert.ok(evts.find((e) => e.name === "SERVER_CLOSED"), `stdout:\n${stdout}`);
});

test("10. incident fatal puis SIGINT : un seul Stop-All effectif, sortie avec le code 1", async () => {
  const { code, stdout, stderr } = await spawnHarness(`
    process.emit("uncaughtException", new Error("boom-before-sigint"));
    process.emit("SIGINT");
  `);
  assert.equal(code, 1, `stdout:\n${stdout}\nstderr:\n${stderr}`);
  const evts = events(stdout);
  assert.equal(countCalls(evts), 1, `le SIGINT qui suit un incident fatal deja en cours de traitement ne doit jamais declencher un second Stop-All, stdout:\n${stdout}`);
  assert.ok(evts.find((e) => e.name === "SERVER_CLOSED"), `stdout:\n${stdout}`);
});
