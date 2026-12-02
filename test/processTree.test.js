// test/processTree.test.js — SEC-P0.7A : tests de la primitive
// orchestrator/processTree.js elle-meme (aucun teamService/server.js/runOnce
// ici — ce module reste isole, voir son en-tete). Aucun appel Claude/Codex,
// aucune authentification provider, aucun reseau : uniquement de vrais
// processus Windows (cmd.exe/ping.exe), verifies par leur vivacite REELLE
// (process.kill(pid, 0)), jamais par une simple assertion que kill() a ete
// appele. Windows uniquement (Job Object) : suite entiere sautee ailleurs.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const crypto = require("node:crypto");
const { spawn } = require("node:child_process");

const processTree = require("../orchestrator/processTree");

const IS_WINDOWS = process.platform === "win32";
const CMD_EXE = "C:\\Windows\\System32\\cmd.exe";
const skipReason = "SEC-P0.7A cible exclusivement le mecanisme Windows Job Object ; suite sautee sur une autre plateforme.";

function isAlive(pid) {
  if (typeof pid !== "number" || !Number.isFinite(pid)) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitUntil(fn, { timeoutMs = 5000, intervalMs = 50 } = {}) {
  const deadline = Date.now() + timeoutMs;
  // eslint-disable-next-line no-constant-condition
  while (true) {
    if (await fn()) return true;
    if (Date.now() >= deadline) return false;
    // eslint-disable-next-line no-await-in-loop
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
}

async function terminateExactFixture({ pid, ownershipId = null, label }) {
  assert.ok(Number.isInteger(pid) && pid > 0, `${label}: PID exact invalide`);
  if (ownershipId) {
    const state = processTree.getOwnershipState(ownershipId);
    assert.ok(state, `${label}: ownership disparue avant le cleanup de fixture`);
    assert.equal(state.rootPid, pid, `${label}: le PID capture n'est plus la racine de cette ownership`);
  }
  if (isAlive(pid)) process.kill(pid, "SIGKILL");
  const terminated = await waitUntil(() => !isAlive(pid), { timeoutMs: 3000 });
  assert.equal(terminated, true, `${label}: le PID exact ${pid} doit etre reellement termine par le cleanup de test`);
}

// Toute ownership trackee par un test est enregistree ici pour un nettoyage
// systematique en afterEach (scenario "arreter tous les arbres trackes du
// test"), meme si une assertion echoue en cours de route.
let trackedThisTest = [];
function track(spawned) {
  trackedThisTest.push(spawned.ownershipId);
  return spawned;
}

test.beforeEach(() => {
  trackedThisTest = [];
});

test.afterEach(async () => {
  for (const ownershipId of trackedThisTest) {
    const state = processTree.getOwnershipState(ownershipId);
    if (!state) continue;
    if (state.state === "ownership_lost") {
      // Avec une perte du harness avant `spawned`, le produit peut ne jamais
      // avoir recu le PID racine. Le test qui possede alors la fixture doit
      // conserver son identite exacte et la nettoyer dans son propre finally;
      // `null` n'est jamais interprete comme une preuve de mort.
      if (state.rootPid !== null) {
        assert.equal(isAlive(state.rootPid), false, `afterEach: la racine ${state.rootPid} d'une ownership perdue doit avoir ete nettoyee explicitement`);
      }
      continue;
    }
    // eslint-disable-next-line no-await-in-loop
    const cleanup = await processTree.stopTracked(ownershipId);
    assert.equal(cleanup.ok, true, `afterEach: stopTracked doit confirmer le cleanup de ${ownershipId}: ${JSON.stringify(cleanup)}`);
    // eslint-disable-next-line no-await-in-loop
    const verified = await processTree.verifyTerminated(ownershipId, { timeoutMs: 3000 });
    assert.equal(verified.ok, true, `afterEach: verifyTerminated doit confirmer le cleanup de ${ownershipId}: ${JSON.stringify(verified)}`);
  }
  trackedThisTest = [];
});

// --- A. Enfant direct ---------------------------------------------------

test(
  "A. enfant direct : spawnTracked puis stopTracked termine reellement le processus",
  { skip: IS_WINDOWS ? false : skipReason },
  async () => {
    const spawned = track(await processTree.spawnTracked(CMD_EXE, ["/c", "ping -t 127.0.0.1 >NUL"], {}));
    assert.equal(typeof spawned.ownershipId, "string");
    assert.equal(isAlive(spawned.rootPid), true, "le processus doit reellement etre en vie apres spawn");

    const result = await processTree.stopTracked(spawned.ownershipId);
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(isAlive(spawned.rootPid), false, "le PID racine doit etre reellement mort apres stopTracked");
  }
);

// --- B. Enfant -> petit-enfant -------------------------------------------

test(
  "B. enfant -> petit-enfant : les deux niveaux meurent, jamais seulement le PID racine",
  { skip: IS_WINDOWS ? false : skipReason },
  async () => {
    // racine (cmd.exe) lance un cmd.exe enfant, qui lance ping.exe (petit-enfant)
    const spawned = track(await processTree.spawnTracked(CMD_EXE, ["/c", "cmd /c ping -t 127.0.0.1 >NUL"], {}));
    await new Promise((r) => setTimeout(r, 500));

    const result = await processTree.stopTracked(spawned.ownershipId);
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.ok(
      result.pidsBefore.length >= 2,
      `au moins 2 PID attendus (enfant cmd + petit-enfant ping), obtenu: ${JSON.stringify(result.pidsBefore)}`
    );
    for (const pid of result.pidsBefore) {
      assert.equal(isAlive(pid), false, `PID ${pid} (niveau enfant/petit-enfant) doit etre reellement mort`);
    }
  }
);

// --- C. Descendants multiples --------------------------------------------

test(
  "C. descendants multiples (branches paralleles) : tous meurent, aucun survivant",
  { skip: IS_WINDOWS ? false : skipReason },
  async () => {
    const spawned = track(
      await processTree.spawnTracked(
        CMD_EXE,
        ["/c", "start /b ping -t 127.0.0.1 >NUL & start /b ping -t 127.0.0.1 >NUL & ping -t 127.0.0.1 >NUL"],
        {}
      )
    );
    await new Promise((r) => setTimeout(r, 800));

    const result = await processTree.stopTracked(spawned.ownershipId);
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.ok(
      result.pidsBefore.length >= 3,
      `au moins 3 descendants attendus, obtenu: ${JSON.stringify(result.pidsBefore)}`
    );
    for (const pid of result.pidsBefore) {
      assert.equal(isAlive(pid), false, `PID ${pid} doit etre reellement mort`);
    }
  }
);

// --- D. Deux arbres independants -----------------------------------------

test(
  "D. deux arbres concurrents A et B : arreter A ne touche jamais B",
  { skip: IS_WINDOWS ? false : skipReason },
  async () => {
    const a = track(await processTree.spawnTracked(CMD_EXE, ["/c", "ping -t 127.0.0.1 >NUL"], {}));
    const b = track(await processTree.spawnTracked(CMD_EXE, ["/c", "ping -t 127.0.0.1 >NUL"], {}));

    assert.equal(isAlive(a.rootPid), true);
    assert.equal(isAlive(b.rootPid), true);
    assert.notEqual(a.ownershipId, b.ownershipId);

    const stopA = await processTree.stopTracked(a.ownershipId);
    assert.equal(stopA.ok, true, JSON.stringify(stopA));
    assert.equal(isAlive(a.rootPid), false, "A doit etre reellement mort");
    assert.equal(isAlive(b.rootPid), true, "B doit rester reellement en vie apres l'arret de A");

    const stopB = await processTree.stopTracked(b.ownershipId);
    assert.equal(stopB.ok, true, JSON.stringify(stopB));
    assert.equal(isAlive(b.rootPid), false, "B doit etre reellement mort apres son propre arret");
  }
);

// --- E. Arreter tous les arbres trackes d'un coup ------------------------

test(
  "E. arreter tous les arbres trackes du test : chacun meurt independamment",
  { skip: IS_WINDOWS ? false : skipReason },
  async () => {
    const trees = [];
    for (let i = 0; i < 3; i++) {
      // eslint-disable-next-line no-await-in-loop
      trees.push(track(await processTree.spawnTracked(CMD_EXE, ["/c", "ping -t 127.0.0.1 >NUL"], {})));
    }
    for (const t of trees) assert.equal(isAlive(t.rootPid), true);

    const results = await Promise.all(trees.map((t) => processTree.stopTracked(t.ownershipId)));
    for (const r of results) assert.equal(r.ok, true, JSON.stringify(r));
    for (const t of trees) assert.equal(isAlive(t.rootPid), false);
  }
);

// --- F. Double Stop (idempotence) ----------------------------------------

test(
  "F. double Stop : idempotent, jamais d'erreur ni de seconde tentative sur un harnais mort",
  { skip: IS_WINDOWS ? false : skipReason },
  async () => {
    const spawned = track(await processTree.spawnTracked(CMD_EXE, ["/c", "ping -t 127.0.0.1 >NUL"], {}));

    const first = await processTree.stopTracked(spawned.ownershipId);
    assert.equal(first.ok, true, JSON.stringify(first));

    const second = await processTree.stopTracked(spawned.ownershipId);
    assert.equal(second.ok, true, JSON.stringify(second));
    assert.deepEqual(second, first, "le second appel doit renvoyer exactement le meme resultat mis en cache");

    // Concurrent double-stop egalement sans danger (serialise en interne).
    const spawned2 = track(await processTree.spawnTracked(CMD_EXE, ["/c", "ping -t 127.0.0.1 >NUL"], {}));
    const [r1, r2] = await Promise.all([
      processTree.stopTracked(spawned2.ownershipId),
      processTree.stopTracked(spawned2.ownershipId),
    ]);
    assert.equal(r1.ok, true);
    assert.equal(r2.ok, true);
    assert.equal(isAlive(spawned2.rootPid), false);
  }
);

// --- G. Le processus sort tout seul avant Stop ---------------------------

test(
  "G. le processus sort naturellement avant Stop : ALREADY_EXITED, succes idempotent",
  { skip: IS_WINDOWS ? false : skipReason },
  async () => {
    const spawned = track(await processTree.spawnTracked(CMD_EXE, ["/c", "ver >NUL"], {}));
    const exited = await waitUntil(() => !isAlive(spawned.rootPid), { timeoutMs: 3000 });
    assert.equal(exited, true, "le processus de test doit reellement sortir tout seul avant qu'on ne l'arrete");

    const result = await processTree.stopTracked(spawned.ownershipId);
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(result.reasonCode, processTree.REASON_CODES.ALREADY_EXITED);
  }
);

// --- H. Le parent sort, un descendant reste en vie -----------------------

test(
  "H. le parent sort tout seul mais un descendant detache reste en vie : Stop le trouve et le termine quand meme",
  { skip: IS_WINDOWS ? false : skipReason },
  async () => {
    const spawned = track(await processTree.spawnTracked(CMD_EXE, ["/c", "start /b ping -t 127.0.0.1 >NUL"], {}));
    const rootExited = await waitUntil(() => !isAlive(spawned.rootPid), { timeoutMs: 3000 });
    assert.equal(rootExited, true, "le processus racine (cmd.exe) doit reellement sortir tout seul");

    const result = await processTree.stopTracked(spawned.ownershipId);
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.ok(result.pidsBefore.length >= 1, "le descendant detache doit avoir ete trouve via le job, pas via le PID racine");
    for (const pid of result.pidsBefore) {
      assert.equal(isAlive(pid), false, `descendant ${pid} doit etre reellement mort`);
    }
  }
);

// --- I. Aucun processus non lie n'est jamais touche ----------------------

test(
  "I. un processus non trackee (bystander) survit intact a l'arret d'un arbre trackee",
  { skip: IS_WINDOWS ? false : skipReason },
  async () => {
    // Spawn direct de ping.exe (jamais via cmd.exe /c) : bystander.pid est
    // ainsi reellement le PID du processus a verifier/nettoyer, sans niveau
    // intermediaire — pertinent uniquement pour ce test-ci, qui n'a besoin
    // que d'un processus non lie quelconque, jamais d'un arbre cmd->ping.
    const bystander = spawn("ping", ["-t", "127.0.0.1"], { stdio: "ignore", windowsHide: true });
    await new Promise((resolve) => bystander.once("spawn", resolve));
    assert.equal(isAlive(bystander.pid), true);

    try {
      const spawned = track(await processTree.spawnTracked(CMD_EXE, ["/c", "ping -t 127.0.0.1 >NUL"], {}));
      const result = await processTree.stopTracked(spawned.ownershipId);
      assert.equal(result.ok, true, JSON.stringify(result));
      assert.equal(isAlive(spawned.rootPid), false, "l'arbre trackee doit reellement etre mort");
      assert.equal(isAlive(bystander.pid), true, "le bystander non trackee ne doit JAMAIS etre touche");
    } finally {
      // Nettoyage par PID exact uniquement — jamais par nom (meme principe
      // que l'invariant de securite verifie ci-dessus).
      await terminateExactFixture({ pid: bystander.pid, label: "test I bystander" });
    }
  }
);

// --- J. Timeout de Stop : RECUPERABLE (SEC-P0.7A-FIX1) ---------------------
//
// Reecrite pour SEC-P0.7A-FIX1 : la revue independante SEC-P0.7A a demontre
// qu'un simple timeout de reponse figeait a tort l'ownership dans un etat
// terminal d'echec permanent (le harnais etait tue, le Job Object perdu
// pour toujours). Cette version verifie le comportement CORRIGE : un
// timeout de communication n'est jamais une preuve que le Job Object est
// mort ; l'ownership reste recuperable et un appel ulterieur retente REELLEMENT
// sur EXACTEMENT le meme harnais/job.

test(
  "J. timeout de Stop : RECUPERABLE — n'est jamais une preuve que le Job Object est mort, un retry ulterieur reussit",
  { skip: IS_WINDOWS ? false : skipReason },
  async () => {
    const spawned = track(await processTree.spawnTracked(CMD_EXE, ["/c", "ping -t 127.0.0.1 >NUL"], {}));

    // Delai volontairement plus court que le moindre aller-retour reel avec
    // le harnais (deja demarre et reactif) pour reproduire un timeout de
    // maniere deterministe, sans casser le mecanisme lui-meme.
    const first = await processTree.stopTracked(spawned.ownershipId, { timeoutMs: 1 });
    assert.equal(first.ok, false, JSON.stringify(first));
    assert.equal(first.reasonCode, processTree.REASON_CODES.STOP_TIMEOUT);

    // Invariant central de FIX1 : l'ownership n'est PAS terminale, et le
    // harnais n'a JAMAIS ete tue sur cette seule base — le processus reel
    // doit donc etre encore vivant.
    const stateAfterTimeout = processTree.getOwnershipState(spawned.ownershipId);
    assert.equal(stateAfterTimeout.state, "stop_unconfirmed", JSON.stringify(stateAfterTimeout));
    assert.equal(stateAfterTimeout.harnessAvailable, true, "le harnais ne doit jamais etre tue sur un simple timeout de reponse");
    assert.equal(isAlive(spawned.rootPid), true, "le timeout ne doit jamais avoir tue le processus trackee");

    // Un retry avec un delai realiste doit reellement re-tenter sur le MEME
    // harnais/job et reussir a terminer l'arbre entier.
    const second = await processTree.stopTracked(spawned.ownershipId, { timeoutMs: 5000 });
    assert.equal(second.ok, true, JSON.stringify(second));
    assert.equal(isAlive(spawned.rootPid), false, "le retry doit reellement avoir termine le processus");

    const verify = await processTree.verifyTerminated(spawned.ownershipId);
    assert.equal(verify.ok, true, JSON.stringify(verify));
    assert.equal(processTree.getOwnershipState(spawned.ownershipId).state, "stopped");
  }
);

// --- SEC-P0.7A-FIX1 : tests dedies aux defauts corriges --------------------

test(
  "FIX1-A. STOP_TIMEOUT recovery complet : timeout -> etat recuperable -> retry -> arbre entier termine -> verification independante a zero",
  { skip: IS_WINDOWS ? false : skipReason },
  async () => {
    const spawned = track(
      await processTree.spawnTracked(CMD_EXE, ["/c", "cmd /c ping -t 127.0.0.1 >NUL"], {})
    );
    await new Promise((r) => setTimeout(r, 400));

    const first = await processTree.stopTracked(spawned.ownershipId, { timeoutMs: 1 });
    assert.equal(first.ok, false);
    assert.equal(first.reasonCode, processTree.REASON_CODES.STOP_TIMEOUT);
    assert.equal(processTree.getOwnershipState(spawned.ownershipId).state, "stop_unconfirmed");
    assert.equal(processTree.getOwnershipState(spawned.ownershipId).harnessAvailable, true);

    const second = await processTree.stopTracked(spawned.ownershipId, { timeoutMs: 5000 });
    assert.equal(second.ok, true, JSON.stringify(second));
    assert.ok(second.pidsBefore.length >= 2, `chaine enfant+petit-enfant attendue, obtenu: ${JSON.stringify(second.pidsBefore)}`);
    for (const pid of second.pidsBefore) assert.equal(isAlive(pid), false);

    const verify = await processTree.verifyTerminated(spawned.ownershipId);
    assert.equal(verify.ok, true, JSON.stringify(verify));
    assert.equal(verify.remainingPids, undefined);
  }
);

test(
  "FIX1-B. timeouts repetes : n'elargissent jamais la portee de la terminaison et ne corrompent jamais l'enregistrement",
  { skip: IS_WINDOWS ? false : skipReason },
  async () => {
    const spawned = track(await processTree.spawnTracked(CMD_EXE, ["/c", "ping -t 127.0.0.1 >NUL"], {}));
    const bystander = track(await processTree.spawnTracked(CMD_EXE, ["/c", "ping -t 127.0.0.1 >NUL"], {}));

    for (let i = 0; i < 5; i++) {
      // eslint-disable-next-line no-await-in-loop
      const r = await processTree.stopTracked(spawned.ownershipId, { timeoutMs: 1 });
      // NOTE : un timeout cote Node n'annule jamais la commande deja ecrite
      // sur le stdin du harnais (voir sendCommandRaw) -- le harnais peut
      // donc, en arriere-plan, terminer reellement l'arbre APRES que Node a
      // deja abandonne l'attente d'un essai precedent. C'est le comportement
      // VOULU (on ne tue jamais le harnais sur un simple timeout) : on
      // n'affirme donc jamais ici que `r.ok` doit forcement etre false a
      // chaque iteration, seulement que la reponse (quelle qu'elle soit)
      // reste strictement scopee a la MEME ownership -- jamais de derive.
      assert.equal(r.ownershipId, spawned.ownershipId, "un timeout repete ne doit jamais deriver vers une autre ownership");
      assert.equal(isAlive(bystander.rootPid), true, "un arbre totalement independant ne doit jamais etre affecte par des timeouts repetes sur un autre");
    }

    // Quel que soit l'etat exact atteint pendant le burst (mort en
    // arriere-plan suite a un essai dont Node a abandonne l'attente, ou
    // toujours vivant), un appel final avec un delai realiste doit toujours
    // converger vers un succes honnete -- jamais rester bloque en
    // "ownership_lost" pour un harnais qui, en realite, a fait son travail.
    const final = await processTree.stopTracked(spawned.ownershipId, { timeoutMs: 5000 });
    assert.equal(final.ok, true, JSON.stringify(final));
    assert.equal(isAlive(spawned.rootPid), false);
    assert.equal(isAlive(bystander.rootPid), true, "le bystander reste intact apres la resolution finale de l'autre ownership");
  }
);

test(
  "FIX1-C. retry concurrent : stop/verify concurrents apres un timeout, aucune double-resolution ni corruption",
  { skip: IS_WINDOWS ? false : skipReason },
  async () => {
    const spawned = track(await processTree.spawnTracked(CMD_EXE, ["/c", "ping -t 127.0.0.1 >NUL"], {}));
    await processTree.stopTracked(spawned.ownershipId, { timeoutMs: 1 });
    assert.equal(processTree.getOwnershipState(spawned.ownershipId).state, "stop_unconfirmed");

    const [r1, r2, v1] = await Promise.all([
      processTree.stopTracked(spawned.ownershipId, { timeoutMs: 5000 }),
      processTree.stopTracked(spawned.ownershipId, { timeoutMs: 5000 }),
      processTree.verifyTerminated(spawned.ownershipId, { timeoutMs: 5000 }),
    ]);
    assert.equal(r1.ok, true, JSON.stringify(r1));
    assert.equal(r2.ok, true, JSON.stringify(r2));
    assert.equal(v1.ok, true, JSON.stringify(v1));
    assert.deepEqual(r1, r2, "des stopTracked concurrents apres retry doivent converger vers le meme resultat, jamais une resolution divergente");
    assert.equal(isAlive(spawned.rootPid), false);
    assert.equal(processTree.getOwnershipState(spawned.ownershipId).state, "stopped");
  }
);

test(
  "FIX1-D. HARNESS_LOST genuine : distinct d'un timeout, terminal, jamais de faux succes, jamais de repli PID/nom, aucun processus non lie touche",
  { skip: IS_WINDOWS ? false : skipReason },
  async () => {
    // Spawn direct (voir commentaire du test I) : suffisant ici aussi, ce
    // test ne verifie rien de specifique a un arbre cmd->ping pour CE
    // processus non lie.
    const bystander = spawn("ping", ["-t", "127.0.0.1"], { stdio: "ignore", windowsHide: true });
    await new Promise((resolve) => bystander.once("spawn", resolve));

    let spawned = null;
    try {
      // Ce scenario valide HARNESS_LOST/fail-closed, pas la cascade d'un
      // arbre parent/enfant (deja couverte par B/C/H). Une racine Node
      // directe donne donc au test un PID exact qu'il peut nettoyer sans
      // taskkill ni enumeration globale une fois le Job Object perdu.
      spawned = track(await processTree.spawnTracked(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {}));
      const state = processTree.getOwnershipState(spawned.ownershipId);

      // Mort REELLE et deliberee du harnais (jamais provoquee par le module
      // lui-meme sur un simple timeout — voir FIX1-A/J) : cible son PROPRE
      // PID de harnais, jamais un nom generique.
      process.kill(state.harnessPid, "SIGKILL");
      await waitUntil(() => !isAlive(state.harnessPid), { timeoutMs: 3000 });

      const result = await processTree.stopTracked(spawned.ownershipId);
      assert.equal(result.ok, false, JSON.stringify(result));
      assert.equal(result.reasonCode, processTree.REASON_CODES.HARNESS_LOST);
      assert.equal(processTree.getOwnershipState(spawned.ownershipId).state, "ownership_lost");

      // Terminal : un appel ulterieur ne re-essaie jamais (rien a re-essayer,
      // la capacite est reellement perdue) et renvoie le meme echec.
      const retry = await processTree.stopTracked(spawned.ownershipId);
      assert.deepEqual(retry, result);

      // Documente honnetement : ce cas precis N'EST PAS recuperable dans
      // l'architecture actuelle (le seul handle du Job Object disparait
      // avec le harnais). Le processus trackee peut donc rester vivant --
      // jamais compense ici par un taskkill/PID/nom.
      assert.equal(isAlive(bystander.pid), true, "un processus totalement non lie ne doit jamais etre touche, meme dans ce cas degrade");

    } finally {
      if (spawned) {
        await terminateExactFixture({ pid: spawned.rootPid, ownershipId: spawned.ownershipId, label: "FIX1-D racine trackee" });
      }
      await terminateExactFixture({ pid: bystander.pid, label: "FIX1-D bystander" });
    }
  }
);

test(
  "FIX1-E. Unicode round-trip exact (café/☃/hebreu/francais accentue/mixte, argv+cwd+env, dans les deux sens)",
  { skip: IS_WINDOWS ? false : skipReason },
  async () => {
    const marker = path.join(os.tmpdir(), `pt-fix1-unicode-${crypto.randomUUID()}.json`);
    const fixture = path.join(os.tmpdir(), `pt-fix1-fixture-${crypto.randomUUID()}.js`);
    fs.writeFileSync(
      fixture,
      `const fs=require('fs');fs.writeFileSync(${JSON.stringify(marker)}, JSON.stringify({argv:process.argv.slice(2),cwd:process.cwd(),env:process.env.PT_UNICODE_VAR||null}));`,
      "utf8"
    );

    const weirdArgs = [
      "café",
      "☃snowman",
      "עברית",
      "éàçùÉÀÇÙ français",
      "mixed ASCII + café + ☃ + עברית",
    ];
    const unicodeCwd = fs.mkdtempSync(path.join(os.tmpdir(), "pt-fix1-café-"));
    const unicodeEnvValue = "valeur-café-☃-עברית";

    const spawned = track(
      await processTree.spawnTracked(process.execPath, [fixture, ...weirdArgs], {
        cwd: unicodeCwd,
        env: { ...process.env, PT_UNICODE_VAR: unicodeEnvValue },
      })
    );

    const exited = await waitUntil(() => !isAlive(spawned.rootPid), { timeoutMs: 5000 });
    assert.equal(exited, true, "le fixture Node doit reellement sortir tout seul apres avoir ecrit le marqueur");
    const stopResult = await processTree.stopTracked(spawned.ownershipId);
    assert.equal(stopResult.ok, true, JSON.stringify(stopResult));

    const received = JSON.parse(fs.readFileSync(marker, "utf8"));
    assert.deepEqual(received.argv, weirdArgs, "argv (Node -> PowerShell -> processus reel) doit etre EXACTEMENT preserve, jamais de mojibake");
    assert.equal(received.cwd, unicodeCwd, "cwd Unicode doit etre EXACTEMENT preserve");
    assert.equal(received.env, unicodeEnvValue, "valeur d'environnement Unicode doit etre EXACTEMENT preservee");

    try { fs.unlinkSync(marker); } catch { /* ignore */ }
    try { fs.unlinkSync(fixture); } catch { /* ignore */ }
    try { fs.rmdirSync(unicodeCwd); } catch { /* ignore */ }

    // Sens retour (PowerShell -> Node) : un champ de diagnostic (command)
    // echo par le harnais sur un echec de spawn doit lui aussi preserver
    // l'Unicode caractere pour caractere (le message d'exception .NET
    // lui-meme n'echo pas toujours le chemin en cause).
    const badCommand = `C:\\Users\\${os.userInfo().username}\\AppData\\Local\\Temp\\ne-existe-pas-café-☃-עברית-${crypto.randomUUID()}.exe`;
    await assert.rejects(
      () => processTree.spawnTracked(badCommand, ["--version"], {}),
      (err) => {
        assert.equal(err.details && err.details.command, badCommand, "le champ 'command' echo par le harnais doit etre EXACTEMENT preserve, sens PowerShell -> Node");
        return true;
      }
    );
  }
);

test(
  "FIX1-F. pression stderr du harnais : le pipe est activement draine et ne peut jamais bloquer le protocole de controle",
  { skip: IS_WINDOWS ? false : skipReason },
  async () => {
    // Le stderr PROPRE du harnais (powershell.exe vu par Node) est distinct
    // du stderr du processus trackee (capture en interne par .NET dans le
    // harnais, jamais relaye tel quel) : il ne peut donc pas etre gonfle a
    // volonte via l'API publique spawnTracked. Cette demonstration isolee
        // reproduit exactement le risque (meme executable resolu, meme
    // configuration stdio que celle utilisee en interne par ce module) et
    // prouve que le drain empeche tout blocage, quel que soit le volume.
    const execResolver = require("../orchestrator/execResolver");
    const { spawn: rawSpawn } = require("node:child_process");
    const powershellPath = execResolver.resolveTrustedExecutable("powershell");
    assert.ok(powershellPath, "powershell.exe doit etre resoluble (meme resolution que celle utilisee par processTree.js)");

    // ~8 Mo sur stderr : tres largement au-dela de la taille de tampon d'un
    // pipe anonyme Windows -- de quoi bloquer une ecriture non drainee.
    const script = "for ($i=0; $i -lt 80; $i++) { [Console]::Error.Write([string]::new('x', 100000)) }";

    function runOnce(drain) {
      return new Promise((resolve, reject) => {
        const child = rawSpawn(powershellPath, ["-NoProfile", "-NonInteractive", "-Command", script], {
          stdio: ["ignore", "ignore", "pipe"],
        });
        let bytes = 0;
        let watchdogFired = false;
        let cleanupDeadline = null;
        if (drain) {
          // Wiring identique a processTree.js:attachStderrDrain -- un
          // simple listener 'data' met le flux en mode "flowing", ce qui
          // garantit par construction (Node.js) qu'aucune pression de
          // buffer OS ne peut plus jamais s'accumuler.
          child.stderr.on("data", (chunk) => { bytes += chunk.length; });
        }
        const start = Date.now();
        const watchdog = setTimeout(() => {
          watchdogFired = true;
          try {
            const requested = child.kill("SIGKILL");
            if (!requested && isAlive(child.pid)) {
              reject(new Error(`FIX1-F: le kill exact du PowerShell ${child.pid} a ete refuse`));
              return;
            }
          } catch (err) {
            reject(new Error(`FIX1-F: echec du kill exact du PowerShell ${child.pid}: ${err.message}`));
            return;
          }
          cleanupDeadline = setTimeout(() => {
            reject(new Error(`FIX1-F: le PowerShell exact ${child.pid} est toujours vivant apres le watchdog`));
          }, 3000);
        }, 4000);
        child.once("error", reject);
        child.once("exit", async () => {
          clearTimeout(watchdog);
          if (cleanupDeadline) clearTimeout(cleanupDeadline);
          const terminated = await waitUntil(() => !isAlive(child.pid), { timeoutMs: 3000 });
          assert.equal(terminated, true, `FIX1-F: le PowerShell exact ${child.pid} doit etre reellement termine`);
          resolve({ hung: watchdogFired, elapsedMs: Date.now() - start, bytes });
        });
      });
    }

    const undrained = await runOnce(false);
    const drained = await runOnce(true);

    assert.equal(undrained.hung, true, "sans drain, une ecriture stderr volumineuse doit reellement bloquer (demontre le risque corrige)");
    assert.equal(drained.hung, false, "avec le drain de production, le meme volume ne doit jamais bloquer");
    assert.ok(drained.bytes >= 8000000, `le drain doit avoir reellement consomme le volume ecrit, obtenu: ${drained.bytes}`);
  }
);

// --- K. verifyTerminated independant --------------------------------------

test(
  "K. verifyTerminated reverifie independamment via l'OS, sans dependre du harnais",
  { skip: IS_WINDOWS ? false : skipReason },
  async () => {
    const spawned = track(await processTree.spawnTracked(CMD_EXE, ["/c", "ping -t 127.0.0.1 >NUL"], {}));
    const stopResult = await processTree.stopTracked(spawned.ownershipId);
    assert.equal(stopResult.ok, true, JSON.stringify(stopResult));

    const verify = await processTree.verifyTerminated(spawned.ownershipId);
    assert.equal(verify.ok, true, JSON.stringify(verify));
    assert.ok(verify.checkedPids.length >= 1);

    // Sur une ownership totalement inconnue, verifyTerminated echoue de
    // maniere explicite (UNTRACKED), jamais un succes par defaut.
    const unknown = await processTree.verifyTerminated("00000000-0000-0000-0000-000000000000");
    assert.equal(unknown.ok, false);
    assert.equal(unknown.reasonCode, processTree.REASON_CODES.UNTRACKED);
  }
);

// --- L. Nettoyage de l'ownership apres succes -----------------------------

test(
  "L. nettoyage de l'ownership apres un arret reussi (forgetOwnership explicite)",
  { skip: IS_WINDOWS ? false : skipReason },
  async () => {
    const spawned = await processTree.spawnTracked(CMD_EXE, ["/c", "ping -t 127.0.0.1 >NUL"], {});
    const stopResult = await processTree.stopTracked(spawned.ownershipId);
    assert.equal(stopResult.ok, true, JSON.stringify(stopResult));

    const stateBefore = processTree.getOwnershipState(spawned.ownershipId);
    assert.equal(stateBefore.state, "stopped");

    // Impossible d'oublier une ownership encore active (jamais d'oubli
    // silencieux d'un arbre toujours en vie).
    const active = await processTree.spawnTracked(CMD_EXE, ["/c", "ping -t 127.0.0.1 >NUL"], {});
    assert.equal(processTree.forgetOwnership(active.ownershipId), false);
    await processTree.stopTracked(active.ownershipId);
    assert.equal(processTree.forgetOwnership(active.ownershipId), true);

    assert.equal(processTree.forgetOwnership(spawned.ownershipId), true);
    assert.equal(processTree.getOwnershipState(spawned.ownershipId), null);

    // Un second forgetOwnership sur une ownership deja oubliee est un no-op
    // honnete (false), jamais une exception.
    assert.equal(processTree.forgetOwnership(spawned.ownershipId), false);
  }
);

// --- M. Garde-fous d'entree -------------------------------------------------

test(
  "SEC-P0.7 blocker #1 : barriere pre-Resume deterministe, aucune instruction utilisateur avant ownership",
  { skip: IS_WINDOWS ? false : skipReason },
  async () => {
    const marker = path.join(os.tmpdir(), `pt-pre-resume-${crypto.randomUUID()}.json`);
    const ready = path.join(os.tmpdir(), `pt-pre-resume-ready-${crypto.randomUUID()}`);
    const release = path.join(os.tmpdir(), `pt-pre-resume-release-${crypto.randomUUID()}`);
    const code = `const fs=require('fs'),cp=require('child_process');const m=${JSON.stringify(marker)};const c=cp.spawn(process.execPath,['-e','setInterval(()=>{},10000)'],{stdio:'ignore'});fs.writeFileSync(m,JSON.stringify({child:c.pid}));setInterval(()=>{},10000);`;
    let spawned = null;
    try {
      const pending = processTree.spawnTracked(process.execPath, ["-e", code], {
        __testHooks: { preResumeReadyPath: ready, preResumeReleasePath: release },
      });
      const gateReady = await waitUntil(() => fs.existsSync(ready), { timeoutMs: 5000 });
      assert.equal(gateReady, true, "le launcher doit atteindre la barriere avant ResumeThread");
      assert.equal(fs.existsSync(marker), false, "aucune instruction root ne doit s'executer avant ResumeThread");
      fs.writeFileSync(release, "release");
      spawned = track(await pending);
      const markerReady = await waitUntil(() => fs.existsSync(marker), { timeoutMs: 5000 });
      assert.equal(markerReady, true);
      const childPid = JSON.parse(fs.readFileSync(marker, "utf8")).child;
      assert.equal(isAlive(childPid), true, "le descendant doit etre cree apres ResumeThread");
      const stopped = await processTree.stopTracked(spawned.ownershipId);
      assert.equal(stopped.ok, true, JSON.stringify(stopped));
      assert.ok(stopped.pidsBefore.includes(childPid), `le descendant doit appartenir au Job: ${JSON.stringify(stopped)}`);
      assert.equal(isAlive(childPid), false);
    } finally {
      for (const f of [marker, ready, release]) { try { fs.unlinkSync(f); } catch {} }
      if (!spawned) { /* aucun ownership public si le bootstrap echoue */ }
    }
  }
);

test(
  "SEC-P0.7 blocker #1 : descendant immediat root et bystander sont correctement separes",
  { skip: IS_WINDOWS ? false : skipReason },
  async () => {
    const marker = path.join(os.tmpdir(), `pt-immediate-child-${crypto.randomUUID()}.json`);
    const bystander = spawn("ping", ["-t", "127.0.0.1"], { stdio: "ignore", windowsHide: true });
    await new Promise((resolve) => bystander.once("spawn", resolve));
    const code = `const fs=require('fs'),cp=require('child_process');const c=cp.spawn(process.execPath,['-e','setInterval(()=>{},10000)'],{stdio:'ignore'});fs.writeFileSync(${JSON.stringify(marker)},JSON.stringify({child:c.pid}));setInterval(()=>{},10000);`;
    let spawned = null;
    try {
      spawned = track(await processTree.spawnTracked(process.execPath, ["-e", code], {}));
      assert.equal(await waitUntil(() => fs.existsSync(marker), { timeoutMs: 5000 }), true);
      const childPid = JSON.parse(fs.readFileSync(marker, "utf8")).child;
      assert.equal(isAlive(childPid), true);
      const stopped = await processTree.stopTracked(spawned.ownershipId);
      assert.equal(stopped.ok, true, JSON.stringify(stopped));
      assert.equal(isAlive(spawned.rootPid), false);
      assert.equal(isAlive(childPid), false);
      assert.equal(isAlive(bystander.pid), true, "le bystander hors Job doit rester vivant");
    } finally {
      if (isAlive(bystander.pid)) process.kill(bystander.pid, "SIGKILL");
      await waitUntil(() => !isAlive(bystander.pid), { timeoutMs: 3000 });
      try { fs.unlinkSync(marker); } catch {}
    }
  }
);

test(
  "SEC-P0.7 blocker #1 : echec d'association sans execution root ni atteinte au bystander",
  { skip: IS_WINDOWS ? false : skipReason },
  async () => {
    const marker = path.join(os.tmpdir(), `pt-association-failure-${crypto.randomUUID()}.json`);
    const bystander = spawn("ping", ["-t", "127.0.0.1"], { stdio: "ignore", windowsHide: true });
    await new Promise((resolve) => bystander.once("spawn", resolve));
    const code = `require('fs').writeFileSync(${JSON.stringify(marker)},'ran');setInterval(()=>{},10000);`;
    try {
      await assert.rejects(
        () => processTree.spawnTracked(process.execPath, ["-e", code], { __testHooks: { forceAssociationFailure: true } }),
        /echec du harnais|spawn|association/i
      );
      assert.equal(fs.existsSync(marker), false, "le root suspendu ne doit jamais atteindre le code utilisateur");
      assert.equal(isAlive(bystander.pid), true);
    } finally {
      if (isAlive(bystander.pid)) process.kill(bystander.pid, "SIGKILL");
      await waitUntil(() => !isAlive(bystander.pid), { timeoutMs: 3000 });
      try { fs.unlinkSync(marker); } catch {}
    }
  }
);

test(
  "SEC-P0.7 blocker #1 : echec ResumeThread termine le Job exact sans faux spawned",
  { skip: IS_WINDOWS ? false : skipReason },
  async () => {
    const marker = path.join(os.tmpdir(), `pt-resume-failure-${crypto.randomUUID()}.json`);
    const bystander = spawn("ping", ["-t", "127.0.0.1"], { stdio: "ignore", windowsHide: true });
    await new Promise((resolve) => bystander.once("spawn", resolve));
    const code = `require('fs').writeFileSync(${JSON.stringify(marker)},'ran');setInterval(()=>{},10000);`;
    try {
      await assert.rejects(
        () => processTree.spawnTracked(process.execPath, ["-e", code], { __testHooks: { forceResumeFailure: true } }),
        /echec du harnais|spawn|ResumeThread/i
      );
      assert.equal(fs.existsSync(marker), false, "aucune instruction utilisateur avant ResumeThread");
      assert.equal(isAlive(bystander.pid), true);
    } finally {
      if (isAlive(bystander.pid)) process.kill(bystander.pid, "SIGKILL");
      await waitUntil(() => !isAlive(bystander.pid), { timeoutMs: 3000 });
      try { fs.unlinkSync(marker); } catch {}
    }
  }
);

test(
  "SEC-P0.7 blocker #2 A : spawned perdu apres Resume conserve l'ownership et se reconcilie",
  { skip: IS_WINDOWS ? false : skipReason },
  async () => {
    const spawned = track(await processTree.spawnTracked(CMD_EXE, ["/c", "ping -t 127.0.0.1 >NUL"], {
      spawnTimeoutMs: 100,
      __testHooks: { dropSpawned: true },
    }));
    const ambiguous = processTree.getOwnershipState(spawned.ownershipId);
    assert.ok(ambiguous, "timeout ambigu doit conserver le record");
    // SEC-P1F : etat interne explicite ; le contrat public de spawnTracked reste "spawn_reconciling".
    assert.equal(ambiguous.spawnPhase, "spawn_late");
    assert.equal(spawned.spawnState, "spawn_reconciling");
    assert.equal(ambiguous.harnessAvailable, true, "le timeout ne doit pas tuer le harness");
    const reconciled = await processTree.reconcileSpawn(spawned.ownershipId, { budgetMs: 5000 });
    assert.equal(reconciled.state, "owned_running");
    assert.ok(processTree.getOwnershipState(spawned.ownershipId).rootPid > 0);
  }
);

test(
  "SEC-P0.7 blocker #2 B : spawned retarde est adopte sans double ownership",
  { skip: IS_WINDOWS ? false : skipReason },
  async () => {
    const spawned = track(await processTree.spawnTracked(CMD_EXE, ["/c", "ping -t 127.0.0.1 >NUL"], {
      spawnTimeoutMs: 100,
      __testHooks: { delaySpawnedMs: 500 },
    }));
    assert.equal(processTree.getOwnershipState(spawned.ownershipId).spawnPhase, "spawn_late");
    const reconciled = await processTree.reconcileSpawn(spawned.ownershipId, { budgetMs: 5000 });
    assert.equal(reconciled.state, "owned_running");
    assert.equal(processTree.getOwnershipState(spawned.ownershipId).ownershipId, spawned.ownershipId);
  }
);

test(
  "SEC-P0.7 blocker #2 C/D : harness perdu ou root sorti avant spawned ne devient jamais not_started",
  { skip: IS_WINDOWS ? false : skipReason },
  async () => {
    // Ce scénario ne vérifie pas la cascade parent/enfant : il vérifie la
    // conservation fail-closed quand le harness disparaît avant `spawned`.
    // Un root Node direct permet à la fixture de publier un PID + token exacts
    // et de demander sa sortie coopérative sans PID kill ni nom/global scan.
    const fixtureDir = fs.mkdtempSync(path.join(os.tmpdir(), "sec-p07-cd-"));
    const marker = path.join(fixtureDir, "root.json");
    const stop = path.join(fixtureDir, "stop");
    const token = crypto.randomUUID();
    const fixtureCode = [
      "const fs=require('fs');",
      "const [marker,stop,token]=process.argv.slice(1);",
      "fs.writeFileSync(marker,JSON.stringify({pid:process.pid,token}));",
      "const timer=setInterval(()=>{if(fs.existsSync(stop)){clearInterval(timer);fs.unlinkSync(marker);process.exit(0);}},25);",
    ].join("");
    let fixturePid = null;
    try {
      const lost = track(await processTree.spawnTracked(process.execPath, ["-e", fixtureCode, marker, stop, token], {
        spawnTimeoutMs: 100,
        __testHooks: { exitBeforeSpawned: true },
      }));

      assert.equal(await waitUntil(() => fs.existsSync(marker), { timeoutMs: 5000 }), true, "la fixture doit publier son identite avant la perte du harness");
      const identity = JSON.parse(fs.readFileSync(marker, "utf8"));
      assert.equal(identity.token, token, "le marqueur doit appartenir a cette fixture");
      fixturePid = identity.pid;
      assert.ok(Number.isInteger(fixturePid) && fixturePid > 0);
      assert.equal(isAlive(fixturePid), true, "la fixture doit etre vivante avant les assertions ownership_lost");

      assert.equal(await waitUntil(() => processTree.getOwnershipState(lost.ownershipId)?.state === "ownership_lost", { timeoutMs: 5000 }), true);
      const lostState = processTree.getOwnershipState(lost.ownershipId);
      assert.ok(lostState);
      assert.equal(lostState.spawnPhase, "ownership_lost");
      assert.notEqual(lostState.spawnPhase, "not_started");
      assert.equal(lostState.rootPid, null, "le produit ne peut pas exposer un rootPid absent du message spawned");
      assert.equal(isAlive(fixturePid), true, "la perte du harness ne doit pas etre transformee en preuve de terminaison");

      const exited = track(await processTree.spawnTracked(CMD_EXE, ["/c", "exit 0"], {
        spawnTimeoutMs: 100,
        __testHooks: { delaySpawnedMs: 500 },
      }));
      const reconciled = await processTree.reconcileSpawn(exited.ownershipId, { budgetMs: 5000 });
      assert.ok(["terminated_verified", "owned_running"].includes(reconciled.state));
    } finally {
      // Autorite de fixture uniquement : le produit a volontairement perdu
      // son Job/harness authority. Le token + PID ont ete captures a la
      // creation; l'arret coopere ne peut pas toucher un PID reutilise.
      assert.ok(Number.isInteger(fixturePid) && fixturePid > 0, "cleanup fixture: PID exact absent");
      fs.writeFileSync(stop, token, "utf8");
      assert.equal(await waitUntil(() => !isAlive(fixturePid), { timeoutMs: 3000 }), true, `cleanup fixture: le PID exact ${fixturePid} doit sortir`);
      if (fs.existsSync(marker)) fs.unlinkSync(marker);
      if (fs.existsSync(stop)) fs.unlinkSync(stop);
      fs.rmSync(fixtureDir, { recursive: true, force: false });
    }
  }
);

test(
  "SEC-P0.7 blocker #2 J : not_started explicite seulement avant CreateProcessW libere l'ownership",
  { skip: IS_WINDOWS ? false : skipReason },
  async () => {
    await assert.rejects(
      processTree.spawnTracked(CMD_EXE, ["/c", "exit 0"], { __testHooks: { forceNotStarted: true } }),
      (err) => err.provenNotStarted === true
    );
  }
);

test(
  "M. spawnTracked refuse un nom nu (jamais de resolution implicite) et un chemin non-Windows",
  { skip: IS_WINDOWS ? false : skipReason },
  async () => {
    await assert.rejects(
      () => processTree.spawnTracked("cmd.exe", ["/c", "ver"], {}),
      (err) => err.reasonCode === processTree.REASON_CODES.INVALID_COMMAND
    );
  }
);

test("N. plateforme non-Windows : echec structure explicite, jamais un repli silencieux", { skip: IS_WINDOWS ? "test specifique non-Windows" : false }, async () => {
  await assert.rejects(
    () => processTree.spawnTracked("/bin/sleep", ["100"], {}),
    (err) => err.reasonCode === processTree.REASON_CODES.UNSUPPORTED_PLATFORM
  );
});

// --- O. Garde-fou permanent : taille de la charge -EncodedCommand ----------
// SEC-P0.7B-FIX1 : la revue independante SEC-P0.7B a releve que HARNESS_SCRIPT
// encode ne laissait qu'environ 23% de marge sous la limite Windows
// CreateProcess (~32767 caracteres pour la ligne de commande complete). Ce
// test ne redessine PAS le harnais (voir processTree.js:getEncodedCommandSize,
// lecture seule, aucun changement de comportement) — il verifie seulement
// que la charge REELLEMENT transmise a `-EncodedCommand` reste sous un seuil
// documente et nettement inferieur a la limite reelle, pour detecter toute
// future croissance du harnais AVANT qu'elle ne devienne dangereuse.
// Pas de skip Windows-only : HARNESS_SCRIPT est une simple constante chaine,
// aucun processus n'est lance ici.
test("O. la charge -EncodedCommand du harnais reste sous le seuil de securite documente", () => {
  const size = processTree.getEncodedCommandSize();
  const marginChars = size.windowsLimitChars - size.encodedChars;
  const marginPct = (100 * marginChars) / size.windowsLimitChars;
  assert.ok(
    size.encodedChars <= size.maxEncodedChars,
    `Charge -EncodedCommand actuelle = ${size.encodedChars} caracteres, seuil configure = ${size.maxEncodedChars}, ` +
      `limite Windows CreateProcess = ${size.windowsLimitChars} caracteres (marge reelle actuelle = ${marginChars} caracteres, ` +
      `${marginPct.toFixed(1)}%). Depasser ce seuil documente est dangereux : une commande utilisateur ` +
      `legitime peut faire echouer CreateProcess de facon opaque pres de la limite reelle. ` +
      `Le contenu du script n'est pas affiche ici (voir orchestrator/processTree.js:HARNESS_SCRIPT).`
  );
  // Le seuil lui-meme doit rester une marge de securite reelle sous la
  // limite Windows (jamais un seuil affaibli pour "faire passer" ce test) :
  // au moins 10% de marge doivent subsister SOUS le seuil configure, pas
  // seulement sous la limite brute.
  assert.ok(
    size.maxEncodedChars <= 0.9 * size.windowsLimitChars,
    `Seuil configure (${size.maxEncodedChars}) trop proche de la limite Windows reelle (${size.windowsLimitChars}) : ` +
      `le garde-fou doit conserver une marge documentee d'au moins 10% sous la limite reelle.`
  );
});

// --- SEC-P1F : lancement Windows tardif (R1 a R7) ----------------------------
//
// Lenteur reproduite de facon DETERMINISTE (aucun warm-up) : spawnTimeoutMs
// tres court + hook de test delayBeforeSpawnMs (le harnais attend AVANT
// CreateProcess, comme pendant une compilation froide). Preuve de lancement :
// la commande trackee ecrit un marqueur des son demarrage ; son absence
// prouve que l'agent n'a jamais execute une instruction.

function launchMarkerFixture(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const marker = path.join(dir, "started.txt");
  return { dir, marker, args: ["/c", `echo started>${marker} & ping -t 127.0.0.1 >NUL`] };
}

function cleanupMarkerFixture(fixture) {
  try {
    fs.rmSync(fixture.dir, { recursive: true, force: true });
  } catch {
    /* best effort */
  }
}

function debugOf(ownershipId) {
  return processTree.__getRecordDebugForTests(ownershipId);
}

test(
  "SEC-P1F R1 : spawned tardif adopte seulement apres preuve d'ownership (PID dans le Job), puis arret reel verifie",
  { skip: IS_WINDOWS ? false : skipReason },
  async () => {
    const fixture = launchMarkerFixture("sec-p1f-r1-");
    try {
      const spawned = track(await processTree.spawnTracked(CMD_EXE, fixture.args, {
        spawnTimeoutMs: 100,
        __testHooks: { delayBeforeSpawnMs: 1500 },
      }));
      assert.equal(spawned.spawnState, "spawn_reconciling", "contrat public inchange");
      assert.equal(spawned.launchState, "spawn_late");
      assert.equal(spawned.rootPid, null);
      const late = processTree.getOwnershipState(spawned.ownershipId);
      assert.equal(late.state, "spawn_late");
      assert.equal(late.harnessAvailable, true, "un lancement lent n'est jamais une perte du harnais");
      assert.equal(fs.existsSync(fixture.marker), false, "l'agent n'a pas encore demarre");

      const adopted = await waitUntil(() => processTree.getOwnershipState(spawned.ownershipId).state === "running", { timeoutMs: 20000 });
      const owned = processTree.getOwnershipState(spawned.ownershipId);
      assert.equal(adopted, true, `adoption tardive attendue : ${JSON.stringify(owned)}`);
      assert.equal(owned.spawnPhase, "owned_running");
      assert.ok(Number.isInteger(owned.rootPid) && owned.rootPid > 0);
      assert.ok(owned.knownPids.includes(owned.rootPid), "le PID adopte a ete confirme par le Job Object du harnais");
      assert.equal(isAlive(owned.rootPid), true);
      assert.equal(await waitUntil(() => fs.existsSync(fixture.marker), { timeoutMs: 5000 }), true, "l'agent a reellement demarre");
      assert.equal(debugOf(spawned.ownershipId).launchArtifactsPresent, false, "marqueur prive retire apres adoption");
      assert.equal(debugOf(spawned.ownershipId).launchTimersArmed, false);

      const stop = await processTree.stopTracked(spawned.ownershipId);
      assert.equal(stop.ok, true, JSON.stringify(stop));
      assert.equal(isAlive(owned.rootPid), false, "PID racine reellement termine");
      assert.equal((await processTree.verifyTerminated(spawned.ownershipId)).ok, true);
    } finally {
      cleanupMarkerFixture(fixture);
    }
  }
);

test(
  "SEC-P1F R2 : Stop pendant le lancement (avant CreateProcess) -> en attente, jamais un succes, puis non-demarrage PROUVE",
  { skip: IS_WINDOWS ? false : skipReason },
  async () => {
    const fixture = launchMarkerFixture("sec-p1f-r2-");
    try {
      const spawned = track(await processTree.spawnTracked(CMD_EXE, fixture.args, {
        spawnTimeoutMs: 100,
        __testHooks: { delayBeforeSpawnMs: 2500 },
      }));
      const harnessPid = processTree.getOwnershipState(spawned.ownershipId).harnessPid;
      const first = await processTree.stopTracked(spawned.ownershipId, { timeoutMs: 200 });
      assert.equal(first.ok, false, "jamais un succes avant preuve");
      assert.equal(first.reasonCode, processTree.REASON_CODES.STOP_DEFERRED);
      assert.equal(first.pending, true);
      assert.equal(processTree.getOwnershipState(spawned.ownershipId).state, "spawn_abandoning");
      assert.equal(debugOf(spawned.ownershipId).launchCancelRequested, true);
      assert.equal(debugOf(spawned.ownershipId).launchEofSent, true);
      assert.equal((await processTree.verifyTerminated(spawned.ownershipId)).ok, false, "verification jamais 'vide' pendant le lancement");

      assert.equal(await waitUntil(() => processTree.getOwnershipState(spawned.ownershipId).state === "stopped", { timeoutMs: 20000 }), true);
      const settled = processTree.getOwnershipState(spawned.ownershipId);
      assert.equal(settled.spawnPhase, "not_started", "la porte d'annulation a empeche CreateProcess");
      const second = await processTree.stopTracked(spawned.ownershipId);
      assert.equal(second.ok, true);
      assert.equal(second.reasonCode, processTree.REASON_CODES.NOT_STARTED);
      assert.equal(fs.existsSync(fixture.marker), false, "l'agent n'a jamais execute une instruction");
      assert.equal(await waitUntil(() => !isAlive(harnessPid), { timeoutMs: 10000 }), true, "le harnais sort de lui-meme");
      assert.equal(debugOf(spawned.ownershipId).launchArtifactsPresent, false);
      assert.deepEqual(await processTree.reconcileSpawn(spawned.ownershipId), { ok: true, state: "not_started", ownershipId: spawned.ownershipId });
    } finally {
      cleanupMarkerFixture(fixture);
    }
  }
);

test(
  "SEC-P1F R2b : Stop apres CreateProcess mais avant spawned -> EOF, le harnais termine SON Job, terminated(id:null) accepte avec preuve",
  { skip: IS_WINDOWS ? false : skipReason },
  async () => {
    const fixture = launchMarkerFixture("sec-p1f-r2b-");
    try {
      const spawned = track(await processTree.spawnTracked(CMD_EXE, fixture.args, {
        spawnTimeoutMs: 100,
        __testHooks: { delaySpawnedMs: 2500 },
      }));
      assert.equal(await waitUntil(() => fs.existsSync(fixture.marker), { timeoutMs: 10000 }), true, "precondition : l'agent a demarre (porte deja franchie)");
      const first = await processTree.stopTracked(spawned.ownershipId, { timeoutMs: 200 });
      assert.equal(first.ok, false);
      assert.equal(first.reasonCode, processTree.REASON_CODES.STOP_DEFERRED);

      assert.equal(await waitUntil(() => processTree.getOwnershipState(spawned.ownershipId).state === "stopped", { timeoutMs: 20000 }), true);
      const settled = processTree.getOwnershipState(spawned.ownershipId);
      assert.equal(settled.spawnPhase, "terminated_verified");
      assert.ok(settled.knownPids.length >= 1, "PIDs de l'agent retenus pour la verification");
      for (const pid of settled.knownPids) assert.equal(isAlive(pid), false, `PID ${pid} reellement termine`);
      const second = await processTree.stopTracked(spawned.ownershipId);
      assert.equal(second.ok, true);
      assert.equal((await processTree.verifyTerminated(spawned.ownershipId)).ok, true);
    } finally {
      cleanupMarkerFixture(fixture);
    }
  }
);

// R3/R4 : executes dans un processus Node ENFANT pour prouver qu'aucune
// ressource (timer, flux, processus harnais) n'empeche Node de quitter de
// lui-meme (aucun process.exit dans l'enfant).
function runLateLaunchChild(spawnOptions, marker, timeoutMs) {
  return new Promise((resolve, reject) => {
    const script = `
      const processTree = require(${JSON.stringify(require.resolve("../orchestrator/processTree"))});
      (async () => {
        const spawned = await processTree.spawnTracked(${JSON.stringify(CMD_EXE)}, ["/c", ${JSON.stringify(`echo started>${marker} & ping -t 127.0.0.1 >NUL`)}], ${JSON.stringify(spawnOptions)});
        const first = processTree.getOwnershipState(spawned.ownershipId);
        const started = Date.now();
        while (!["stopped", "launch_unresolved", "ownership_lost"].includes(processTree.getOwnershipState(spawned.ownershipId).state) && Date.now() - started < 30000) {
          await new Promise((r) => setTimeout(r, 50));
        }
        const final = processTree.getOwnershipState(spawned.ownershipId);
        const stop = await processTree.stopTracked(spawned.ownershipId);
        const verify = await processTree.verifyTerminated(spawned.ownershipId);
        const reconcile = await processTree.reconcileSpawn(spawned.ownershipId);
        const debug = processTree.__getRecordDebugForTests(spawned.ownershipId);
        console.log("RESULT:" + JSON.stringify({ spawned, first, final, stop, verify, reconcile, debug }));
      })().catch((err) => { console.error("CHILD_ERROR:" + (err && err.stack || err)); process.exitCode = 1; });
    `;
    const child = spawn(process.execPath, ["-e", script], { stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    let err = "";
    const startedAt = Date.now();
    child.stdout.on("data", (d) => { out += d.toString(); });
    child.stderr.on("data", (d) => { err += d.toString(); });
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error(`le processus Node enfant n'est pas sorti de lui-meme sous ${timeoutMs} ms (ressource retenue ?)\nstdout:${out}\nstderr:${err}`));
    }, timeoutMs);
    child.on("exit", (code) => {
      clearTimeout(timer);
      const m = out.match(/RESULT:(.+)/);
      if (!m) return reject(new Error(`resultat absent (code ${code})\nstdout:${out}\nstderr:${err}`));
      resolve({ code, exitedAfterMs: Date.now() - startedAt, result: JSON.parse(m[1]) });
    });
  });
}

test(
  "SEC-P1F R3 : deadline expiree -> annulation + EOF, non-demarrage prouve, aucun faux succes et Node quitte seul",
  { skip: IS_WINDOWS ? false : skipReason },
  async () => {
    const fixture = launchMarkerFixture("sec-p1f-r3-");
    try {
      // ISSUE-012 : launchConfirmMs EXPLICITE. Le harnais doit atteindre sa
      // porte d'annulation (demarrage PowerShell + compilation C# + 2500 ms
      // injectes) avant deadline + launchConfirmMs. Avec la valeur par defaut
      // (5000 ms), ce test dependait de la vitesse de la machine : demarrage
      // du harnais mesure a ~4 s le 2026-12-02 (antivirus actif) -> 6,5 s >
      // 5,4 s -> launch_unresolved (fail-closed, mais pas ce que R3 verifie).
      // R4 couvre deja le cas "bornes epuisees" avec une fenetre courte.
      const { code, result } = await runLateLaunchChild(
        { spawnTimeoutMs: 100, lateSpawnDeadlineMs: 300, launchConfirmMs: 20000, __testHooks: { delayBeforeSpawnMs: 2500 } },
        fixture.marker,
        40000
      );
      assert.equal(code, 0);
      assert.equal(result.spawned.spawnState, "spawn_reconciling");
      assert.equal(result.first.state, "spawn_late");
      assert.equal(result.final.state, "stopped", JSON.stringify(result.final));
      assert.equal(result.final.spawnPhase, "not_started");
      assert.equal(result.stop.ok, true);
      assert.equal(result.stop.reasonCode, processTree.REASON_CODES.NOT_STARTED);
      assert.equal(result.verify.ok, true);
      assert.equal(result.reconcile.state, "not_started");
      assert.equal(result.debug.launchCancelRequested, true);
      assert.equal(result.debug.launchEofSent, true);
      assert.equal(result.debug.launchArtifactsPresent, false);
      assert.equal(fs.existsSync(fixture.marker), false, "l'agent n'a jamais demarre");
    } finally {
      cleanupMarkerFixture(fixture);
    }
  }
);

test(
  "SEC-P1F R4 : harnais bloque au-dela des bornes -> LAUNCH_UNRESOLVED (jamais ownership_lost ni succes), ressources liberees, Node quitte, fournisseur non libere",
  { skip: IS_WINDOWS ? false : skipReason },
  async () => {
    const fixture = launchMarkerFixture("sec-p1f-r4-");
    const launchDirsBefore = new Set(fs.readdirSync(os.tmpdir()).filter((n) => n.startsWith("ad-pt-launch-")));
    try {
      const { code, exitedAfterMs, result } = await runLateLaunchChild(
        { spawnTimeoutMs: 100, lateSpawnDeadlineMs: 200, launchConfirmMs: 800, __testHooks: { delayBeforeSpawnMs: 9000 } },
        fixture.marker,
        40000
      );
      assert.equal(code, 0);
      assert.equal(result.final.state, "launch_unresolved", JSON.stringify(result.final));
      assert.equal(result.stop.ok, false, "jamais un succes");
      assert.equal(result.stop.reasonCode, processTree.REASON_CODES.LAUNCH_UNRESOLVED);
      assert.notEqual(result.stop.reasonCode, processTree.REASON_CODES.HARNESS_LOST, "jamais confondu avec une mort du harnais");
      assert.equal(result.verify.ok, false, "verification jamais 'vide'");
      assert.equal(result.reconcile.state, "launch_unresolved");
      assert.equal(result.debug.hasHarnessProcess, false, "ressources Node liberees");
      assert.equal(result.debug.hasRl, false);
      assert.equal(result.debug.launchTimersArmed, false);
      assert.equal(result.debug.launchArtifactsPresent, true, "marqueur conserve tant que le harnais peut encore atteindre la porte");
      assert.ok(exitedAfterMs < 9000, `Node quitte avant que le harnais bloque ne se reveille (${exitedAfterMs} ms)`);

      // Le harnais (sans parent Node) se reveille, voit le marqueur et sort
      // SANS jamais lancer l'agent. Observation par PID exact uniquement.
      const harnessPid = result.first.harnessPid;
      assert.equal(await waitUntil(() => !isAlive(harnessPid), { timeoutMs: 20000 }), true, "le harnais sort de lui-meme, aucun residu");
      assert.equal(fs.existsSync(fixture.marker), false, "l'agent n'a jamais demarre");
      // Residu connu : le processus Node etant sorti avant le harnais, le
      // dossier d'annulation prive n'a pas pu etre retire par lui ; le
      // test retire uniquement les dossiers apparus pendant CE test.
      for (const name of fs.readdirSync(os.tmpdir()).filter((n) => n.startsWith("ad-pt-launch-") && !launchDirsBefore.has(n))) {
        fs.rmSync(path.join(os.tmpdir(), name), { recursive: true, force: true });
      }

      // Fournisseur : un arret LAUNCH_UNRESOLVED n'est jamais 'stopped' pour
      // executionOwnership (controle reel, processTree simule).
      const { createExecutionOwnershipController } = require("../orchestrator/executionOwnership");
      const busy = { claude: false, codex: false };
      const fakeTree = {
        spawnTracked: async () => ({ ownershipId: "own-r4", rootPid: null, spawnState: "spawn_reconciling", launchState: "spawn_late" }),
        reconcileSpawn: async () => ({ ok: false, state: "launch_unresolved", reasonCode: processTree.REASON_CODES.LAUNCH_UNRESOLVED }),
        stopTracked: async () => ({ ok: false, reasonCode: processTree.REASON_CODES.LAUNCH_UNRESOLVED }),
        getOwnershipState: () => ({ state: "launch_unresolved" }),
      };
      const controller = createExecutionOwnershipController({ processTree: fakeTree, busy, retryDelaysMs: [1, 1] });
      const res = await controller.startExecution("codex", CMD_EXE, ["/c", "exit 0"], {});
      // SEC-P1F / F2 : resultat explicite, jamais un simple echec de spawn.
      assert.equal(res.spawnState, "launch_uncertain");
      assert.equal(res.launchUncertain, true);
      const stopOutcome = await controller.stopExecution("codex");
      assert.notEqual(stopOutcome.outcome, "stopped");
      assert.equal(stopOutcome.outcome, "launch_uncertain");
      assert.equal(busy.codex, true, "fournisseur jamais libere sur une terminaison incertaine");
    } finally {
      cleanupMarkerFixture(fixture);
    }
  }
);

test(
  "SEC-P1F R5 : crash reel du harnais pendant le lancement -> ownership_lost reel, aucun processus etranger touche",
  { skip: IS_WINDOWS ? false : skipReason },
  async () => {
    const fixture = launchMarkerFixture("sec-p1f-r5-");
    // Processus etranger cree DIRECTEMENT (PING.EXE, sans cmd.exe
    // intermediaire) : le nettoyage de fixture vise exactement ce processus
    // via son propre handle, sans jamais laisser d'orphelin.
    const bystander = spawn("C:\\Windows\\System32\\PING.EXE", ["-t", "127.0.0.1"], { stdio: "ignore", windowsHide: true });
    try {
      assert.ok(Number.isInteger(bystander.pid) && bystander.pid > 0, "precondition : processus etranger demarre");
      const spawned = track(await processTree.spawnTracked(CMD_EXE, fixture.args, {
        spawnTimeoutMs: 100,
        __testHooks: { delayBeforeSpawnMs: 8000 },
      }));
      const late = processTree.getOwnershipState(spawned.ownershipId);
      assert.equal(late.state, "spawn_late");
      // Crash simule par l'autorite de FIXTURE sur le PID exact du harnais
      // qu'elle vient de creer (jamais un mecanisme du produit).
      process.kill(late.harnessPid);
      assert.equal(await waitUntil(() => processTree.getOwnershipState(spawned.ownershipId).state === "ownership_lost", { timeoutMs: 15000 }), true);
      const stop = await processTree.stopTracked(spawned.ownershipId);
      assert.equal(stop.ok, false);
      assert.equal(stop.reasonCode, processTree.REASON_CODES.HARNESS_LOST);
      assert.equal(isAlive(bystander.pid), true, "un processus etranger n'est jamais touche");
      assert.equal(fs.existsSync(fixture.marker), false, "l'agent n'a jamais demarre");
      assert.equal(debugOf(spawned.ownershipId).launchArtifactsPresent, false);
    } finally {
      // Autorite de FIXTURE uniquement, sur le handle exact qu'elle a cree.
      bystander.kill();
      const bystanderGone = await waitUntil(() => !isAlive(bystander.pid), { timeoutMs: 3000 });
      cleanupMarkerFixture(fixture);
      assert.equal(bystanderGone, true, `cleanup fixture : le processus etranger exact ${bystander.pid} doit etre termine`);
    }
  }
);

test(
  "SEC-P1F R6 : terminated(id:null) non sollicite ou falsifie, et spawned forge -> refuses",
  { skip: IS_WINDOWS ? false : skipReason },
  async () => {
    const fixture = launchMarkerFixture("sec-p1f-r6-");
    try {
      const spawned = track(await processTree.spawnTracked(CMD_EXE, fixture.args, {
        spawnTimeoutMs: 100,
        __testHooks: { delayBeforeSpawnMs: 2500 },
      }));
      const id = spawned.ownershipId;
      const inject = (obj) => processTree.__injectHarnessLineForTests(id, JSON.stringify(obj));

      // 1. Non sollicite (aucun EOF envoye par Node) : refuse.
      inject({ type: "terminated", id: null, ok: true, pidsBefore: [], pidsAfter: [] });
      assert.equal(processTree.getOwnershipState(id).state, "spawn_late");

      // 2. spawned forge avec un PID etranger (celui du runner de test) : jamais adopte.
      inject({ type: "spawned", id: "1", ok: true, pid: process.pid });
      await new Promise((r) => setTimeout(r, 300));
      assert.notEqual(processTree.getOwnershipState(id).rootPid, process.pid);
      assert.equal(processTree.getOwnershipState(id).state, "spawn_late");

      // 3. Apres EOF : Job non vide, PID encore vivant, champs absents -> refuses.
      const pending = await processTree.stopTracked(id, { timeoutMs: 100 });
      assert.equal(pending.reasonCode, processTree.REASON_CODES.STOP_DEFERRED);
      inject({ type: "terminated", id: null, ok: true, pidsBefore: [123456], pidsAfter: [123456] });
      inject({ type: "terminated", id: null, ok: true, pidsBefore: [process.pid], pidsAfter: [] });
      inject({ type: "terminated", id: null, ok: true });
      inject({ type: "terminated", id: null, ok: false, pidsBefore: [], pidsAfter: [] });
      assert.equal(processTree.getOwnershipState(id).state, "spawn_abandoning", "aucune confirmation sans preuve complete");
      assert.equal(isAlive(process.pid), true);

      // Issue reelle : la porte d'annulation empeche le lancement.
      assert.equal(await waitUntil(() => processTree.getOwnershipState(id).state === "stopped", { timeoutMs: 20000 }), true);
      assert.equal(processTree.getOwnershipState(id).spawnPhase, "not_started");
      assert.equal(fs.existsSync(fixture.marker), false);
    } finally {
      cleanupMarkerFixture(fixture);
    }
  }
);

test("SEC-P1F R7 : hooks de delai et options de lancement tardif inaccessibles depuis les interfaces publiques", async () => {
  // Statique : aucun module de production hors processTree ne les mentionne.
  const root = path.join(__dirname, "..");
  for (const rel of ["server.js", "main.js", "orchestrator/executionOwnership.js", "orchestrator/teamService.js", "orchestrator/executionBackend.js", "orchestrator/vmRunnerBridge.js"]) {
    const file = path.join(root, rel);
    if (!fs.existsSync(file)) continue;
    const src = fs.readFileSync(file, "utf8");
    for (const word of ["__testHooks", "delayBeforeSpawnMs", "lateSpawnDeadlineMs", "launchConfirmMs", "cancelPath", "__injectHarnessLineForTests"]) {
      assert.equal(src.includes(word), false, `${rel} ne doit jamais mentionner ${word}`);
    }
  }
  // Dynamique : executionOwnership ne relaie qu'une liste fermee d'options.
  const { createExecutionOwnershipController } = require("../orchestrator/executionOwnership");
  let captured = null;
  const fakeTree = {
    spawnTracked: async (command, args, options) => {
      captured = options;
      return { ownershipId: "own-r7", rootPid: 4242, spawnState: "owned_running" };
    },
    reconcileSpawn: async () => ({ ok: true, state: "owned_running" }),
    stopTracked: async () => ({ ok: true }),
    getOwnershipState: () => ({ state: "running" }),
  };
  const controller = createExecutionOwnershipController({ processTree: fakeTree, busy: { claude: false, codex: false } });
  controller.startExecution("codex", CMD_EXE, ["/c", "exit 0"], {
    __testHooks: { delayBeforeSpawnMs: 1 },
    lateSpawnDeadlineMs: 1,
    launchConfirmMs: 1,
    cancelPath: "C:\\x",
    spawnTimeoutMs: 1,
  });
  assert.equal(await waitUntil(() => captured !== null, { timeoutMs: 2000 }), true);
  for (const key of ["__testHooks", "lateSpawnDeadlineMs", "launchConfirmMs", "cancelPath", "spawnTimeoutMs"]) {
    assert.equal(Object.prototype.hasOwnProperty.call(captured, key), false, `${key} ne doit jamais atteindre processTree depuis executionOwnership`);
  }
  // Le chemin prive n'est jamais expose par l'etat public.
  if (IS_WINDOWS) {
    const spawned = track(await processTree.spawnTracked(CMD_EXE, ["/c", "ping -t 127.0.0.1 >NUL"], {}));
    const exposed = JSON.stringify(processTree.getOwnershipState(spawned.ownershipId)) + JSON.stringify(spawned) + JSON.stringify(debugOf(spawned.ownershipId));
    assert.equal(exposed.includes("ad-pt-launch-"), false, "le dossier d'annulation prive n'est jamais expose");
  }
});
