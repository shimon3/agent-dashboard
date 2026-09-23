// test/processTreeRetention.test.js — SEC-P0.7 Blocker #3 : retention bornee
// des enregistrements terminaux de orchestrator/processTree.js. Comme
// test/processTree.test.js (dont ce fichier reprend les conventions), aucun
// appel Claude/Codex, uniquement de vrais processus Windows verifies par
// leur vivacite REELLE. Windows uniquement (Job Object) : suite sautee
// ailleurs.

const test = require("node:test");
const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");

const processTree = require("../orchestrator/processTree");
const { createExecutionOwnershipController } = require("../orchestrator/executionOwnership");

const IS_WINDOWS = process.platform === "win32";
const CMD_EXE = "C:\\Windows\\System32\\cmd.exe";
const skipReason = "SEC-P0.7 Blocker #3 cible exclusivement le mecanisme Windows Job Object ; suite sautee sur une autre plateforme.";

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

async function terminateExactFixture({ pid, label }) {
  assert.ok(Number.isInteger(pid) && pid > 0, `${label}: PID exact invalide`);
  if (isAlive(pid)) process.kill(pid, "SIGKILL");
  const terminated = await waitUntil(() => !isAlive(pid), { timeoutMs: 3000 });
  assert.equal(terminated, true, `${label}: le PID exact ${pid} doit etre reellement termine par le cleanup de test`);
}

// Meme convention que processTree.test.js : chaque ownership trackee par un
// test est enregistree ici pour un nettoyage systematique en afterEach.
let trackedThisTest = [];
function track(spawned) {
  trackedThisTest.push(spawned.ownershipId);
  return spawned;
}

test.beforeEach(() => {
  trackedThisTest = [];
  processTree.__setRetentionLimitsForTests({}); // defauts de production
});

test.afterEach(async () => {
  processTree.__setRetentionLimitsForTests({}); // restaure les defauts
  for (const ownershipId of trackedThisTest) {
    const state = processTree.getOwnershipState(ownershipId);
    // `null` : soit jamais existe, soit un tombstone SAFE deja evince par la
    // politique de retention testee ici. Un tombstone SAFE n'est evincable
    // QUE si son arbre etait deja confirme vide au moment du tombstoning
    // (voir applyConfirmedTermination) : aucune fuite de processus possible.
    if (!state) continue;
    if (state.state === "ownership_lost") {
      if (state.rootPid !== null) {
        assert.equal(isAlive(state.rootPid), false, `afterEach: la racine ${state.rootPid} d'une ownership perdue doit avoir ete nettoyee explicitement par le test`);
      }
      continue;
    }
    // eslint-disable-next-line no-await-in-loop
    const cleanup = await processTree.stopTracked(ownershipId);
    assert.equal(cleanup.ok, true, `afterEach: stopTracked doit confirmer le cleanup de ${ownershipId}: ${JSON.stringify(cleanup)}`);
  }
  trackedThisTest = [];
});

async function spawnAndFullyStop(label) {
  const spawned = track(await processTree.spawnTracked(CMD_EXE, ["/c", "ping -t 127.0.0.1 >NUL"], {}));
  const result = await processTree.stopTracked(spawned.ownershipId);
  assert.equal(result.ok, true, `${label}: stopTracked doit reussir: ${JSON.stringify(result)}`);
  return spawned;
}

// --- A. De nombreuses executions successives ne font pas croitre les tombstones SAFE sans borne ---

test(
  "A. de nombreuses executions terminees avec succes restent bornees (tombstones SAFE)",
  { skip: IS_WINDOWS ? false : skipReason },
  async () => {
    processTree.__setRetentionLimitsForTests({ maxCount: 3 });
    const ownershipIds = [];
    for (let i = 0; i < 8; i++) {
      // eslint-disable-next-line no-await-in-loop
      const spawned = await spawnAndFullyStop(`A#${i}`);
      ownershipIds.push(spawned.ownershipId);
      trackedThisTest.push(spawned.ownershipId);
    }
    const snapshot = processTree.__getRetentionSnapshotForTests();
    assert.ok(snapshot.safeTombstones <= 3, `les tombstones SAFE doivent rester <= 3, observe ${snapshot.safeTombstones}`);
    assert.equal(snapshot.pendingResolvers, 0, "aucun resolveur ne doit rester en attente apres convergence");
    assert.equal(snapshot.retainedCallbacks, 0, "aucun callback ne doit rester attache apres convergence");

    // Les plus anciennes ownerships (au-dela de la borne) doivent avoir ete
    // evincees ; les plus recentes doivent rester adressables.
    const oldest = ownershipIds.slice(0, ownershipIds.length - 3);
    const newest = ownershipIds.slice(ownershipIds.length - 3);
    for (const id of oldest) {
      assert.equal(processTree.getOwnershipState(id), null, `l'ownership ${id} (ancienne) doit avoir ete evincee`);
    }
    for (const id of newest) {
      assert.ok(processTree.getOwnershipState(id), `l'ownership ${id} (recente) doit rester adressable`);
    }
  }
);

// --- B. Liberation des references lourdes apres une terminaison confirmee ---

test(
  "B. heavy cleanup : callbacks/harnais/readline/resolveurs liberes apres terminaison confirmee",
  { skip: IS_WINDOWS ? false : skipReason },
  async () => {
    let stdoutCalls = 0;
    const spawned = track(
      await processTree.spawnTracked(CMD_EXE, ["/c", "ping -t 127.0.0.1 >NUL"], {
        onStdout: () => stdoutCalls++,
        onStderr: () => {},
        onExit: () => {},
      })
    );

    const before = processTree.__getRecordDebugForTests(spawned.ownershipId);
    assert.equal(before.hasOnStdout, true);
    assert.equal(before.hasHarnessProcess, true);
    assert.equal(before.heavyReleased, false);

    const result = await processTree.stopTracked(spawned.ownershipId);
    assert.equal(result.ok, true, JSON.stringify(result));

    const after = processTree.__getRecordDebugForTests(spawned.ownershipId);
    assert.equal(after.heavyReleased, true);
    assert.equal(after.hasOnStdout, false);
    assert.equal(after.hasOnStderr, false);
    assert.equal(after.hasOnExit, false);
    assert.equal(after.hasRl, false);
    assert.equal(after.hasHarnessProcess, false);
    assert.equal(after.pendingResolverCount, 0);
    assert.equal(after.stderrTailLength, 0);
    assert.equal(typeof after.tombstonedAt, "number");

    // Idempotent : un second appel a la liberation (via un nouveau
    // stopTracked, deja terminal) ne doit rien casser.
    const again = await processTree.stopTracked(spawned.ownershipId);
    assert.deepEqual(again, result);
    assert.deepEqual(processTree.__getRecordDebugForTests(spawned.ownershipId), after);
  }
);

// --- C. Aucun evenement tardif / duplique n'affecte un tombstone SAFE ---

test(
  "C. tombstone SAFE : aucun evenement tardif ne peut plus atteindre les callbacks, aucune resurrection",
  { skip: IS_WINDOWS ? false : skipReason },
  async () => {
    let exitCalls = 0;
    const spawned = track(
      await processTree.spawnTracked(CMD_EXE, ["/c", "ping -t 127.0.0.1 >NUL"], { onExit: () => exitCalls++ })
    );
    await processTree.stopTracked(spawned.ownershipId);

    // La terminaison elle-meme (TerminateJobObject) provoque la sortie
    // REELLE du processus trackee : le harnais relaie donc legitimement AU
    // PLUS UNE fois son evenement `exited` naturel (course benigne avec le
    // message `terminated` — voir le docstring SEC-P0.7B de spawnTracked).
    // Ce n'est PAS l'evenement "tardif/duplique" vise par ce test.
    const callsRightAfterStop = exitCalls;
    assert.ok(callsRightAfterStop <= 1, `au plus un onExit legitime attendu, observe ${callsRightAfterStop}`);

    const debug = processTree.__getRecordDebugForTests(spawned.ownershipId);
    // Aucun canal ne peut plus jamais relayer un message pour cette
    // ownership (rl ferme, flux detruits, harnais detache) : la preuve que
    // C. tient est structurelle, pas seulement observee a un instant donne.
    assert.equal(debug.hasRl, false);
    assert.equal(debug.hasHarnessProcess, false);
    assert.equal(debug.hasOnExit, false);

    // Repeter les operations publiques APRES le tombstone ne doit plus JAMAIS
    // invoquer onExit une seconde fois (aucun canal ne peut plus le
    // declencher : la preuve structurelle ci-dessus est ce qui le garantit),
    // ni faire regresser l'etat.
    await processTree.verifyTerminated(spawned.ownershipId);
    await processTree.stopTracked(spawned.ownershipId);
    assert.equal(exitCalls, callsRightAfterStop, "onExit ne doit jamais etre invoque une seconde fois pour un tombstone deja pose");
    assert.equal(processTree.getOwnershipState(spawned.ownershipId).state, "stopped");
  }
);

// --- D. Stop repete sur un tombstone retenu reste idempotent ---

test(
  "D. stopTracked repete sur un tombstone SAFE retourne le meme resultat, sans nouvelle commande",
  { skip: IS_WINDOWS ? false : skipReason },
  async () => {
    const spawned = await spawnAndFullyStop("D");
    trackedThisTest.push(spawned.ownershipId);
    const first = await processTree.stopTracked(spawned.ownershipId);
    const second = await processTree.stopTracked(spawned.ownershipId);
    const third = await processTree.stopTracked(spawned.ownershipId);
    assert.deepEqual(first, second);
    assert.deepEqual(second, third);
    assert.equal(processTree.__getRecordDebugForTests(spawned.ownershipId).pendingResolverCount, 0);
  }
);

// --- E. verifyTerminated reste correct sans harnais vivant ---

test(
  "E. verifyTerminated confirme un tombstone SAFE sans dependre d'un harnais vivant",
  { skip: IS_WINDOWS ? false : skipReason },
  async () => {
    const spawned = await spawnAndFullyStop("E");
    trackedThisTest.push(spawned.ownershipId);
    assert.equal(processTree.__getRecordDebugForTests(spawned.ownershipId).hasHarnessProcess, false);
    const verified = await processTree.verifyTerminated(spawned.ownershipId, { timeoutMs: 1000 });
    assert.equal(verified.ok, true, JSON.stringify(verified));
  }
);

// --- F. Eviction bornee : les tombstones SAFE les plus anciens partent en premier ---

test(
  "F. eviction : cardinalite/TTL n'evincent que les tombstones SAFE les plus anciens, jamais les etats actifs/ambigus/ownership_lost",
  { skip: IS_WINDOWS ? false : skipReason },
  async () => {
    processTree.__setRetentionLimitsForTests({ maxCount: 2 });

    // Une execution active qui ne sera JAMAIS arretee au cours de ce test :
    // ne doit jamais etre affectee par la politique d'eviction des SAFE.
    const active = track(await processTree.spawnTracked(CMD_EXE, ["/c", "ping -t 127.0.0.1 >NUL"], {}));

    // Une ownership_lost genuine (mort reelle du harnais) : doit rester
    // adressable indefiniment quel que soit le nombre de SAFE tombstones
    // produits ensuite.
    const lostSpawned = track(await processTree.spawnTracked(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {}));
    const lostState = processTree.getOwnershipState(lostSpawned.ownershipId);
    process.kill(lostState.harnessPid, "SIGKILL");
    await waitUntil(() => processTree.getOwnershipState(lostSpawned.ownershipId)?.state === "ownership_lost", { timeoutMs: 3000 });
    await terminateExactFixture({ pid: lostSpawned.rootPid, label: "F ownership_lost racine" });

    const safeIds = [];
    for (let i = 0; i < 4; i++) {
      // eslint-disable-next-line no-await-in-loop
      const spawned = await spawnAndFullyStop(`F#${i}`);
      safeIds.push(spawned.ownershipId);
      trackedThisTest.push(spawned.ownershipId);
    }

    // Les 2 plus anciens tombstones SAFE doivent avoir ete evinces, les 2
    // plus recents doivent rester.
    assert.equal(processTree.getOwnershipState(safeIds[0]), null);
    assert.equal(processTree.getOwnershipState(safeIds[1]), null);
    assert.ok(processTree.getOwnershipState(safeIds[2]));
    assert.ok(processTree.getOwnershipState(safeIds[3]));

    // L'execution active et l'ownership_lost survivent a l'eviction des SAFE.
    assert.equal(processTree.getOwnershipState(active.ownershipId).state, "running");
    assert.equal(processTree.getOwnershipState(lostSpawned.ownershipId).state, "ownership_lost");
  }
);

// --- G. ownership_lost reste fail-closed malgre le nettoyage memoire ---

test(
  "G. ownership_lost : nettoyage memoire des refs inutiles, mais barrage fail-closed permanent et provider verrouille",
  { skip: IS_WINDOWS ? false : skipReason },
  async () => {
    const bystander = spawn("ping", ["-t", "127.0.0.1"], { stdio: "ignore", windowsHide: true });
    await new Promise((resolve) => bystander.once("spawn", resolve));

    let spawned = null;
    try {
      spawned = track(await processTree.spawnTracked(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {}));
      const state = processTree.getOwnershipState(spawned.ownershipId);
      process.kill(state.harnessPid, "SIGKILL");
      await waitUntil(() => !isAlive(state.harnessPid), { timeoutMs: 3000 });

      const result = await processTree.stopTracked(spawned.ownershipId);
      assert.equal(result.ok, false);
      assert.equal(result.reasonCode, processTree.REASON_CODES.HARNESS_LOST);
      assert.equal(processTree.getOwnershipState(spawned.ownershipId).state, "ownership_lost");

      // Nettoyage memoire autorise (refs provablement inutiles) ...
      const debug = await waitUntil(
        () => processTree.__getRecordDebugForTests(spawned.ownershipId).heavyReleased === true,
        { timeoutMs: 2000 }
      ).then(() => processTree.__getRecordDebugForTests(spawned.ownershipId));
      assert.equal(debug.hasHarnessProcess, false);
      assert.equal(debug.hasRl, false);
      assert.equal(debug.pendingResolverCount, 0);

      // ... mais JAMAIS convertie en succes, jamais effacee automatiquement,
      // meme apres un grand nombre de pruneSafeTombstones() declenches par
      // d'autres executions SAFE.
      processTree.__setRetentionLimitsForTests({ maxCount: 1 });
      for (let i = 0; i < 3; i++) {
        // eslint-disable-next-line no-await-in-loop
        const other = await spawnAndFullyStop(`G-churn#${i}`);
        trackedThisTest.push(other.ownershipId);
      }
      assert.equal(processTree.getOwnershipState(spawned.ownershipId).state, "ownership_lost", "ownership_lost ne doit jamais etre evincee par la politique de retention SAFE");

      // Cote executionOwnership (vrai module, pas un mock) : le provider
      // reste verrouille pour un ownership_lost, jamais libere par un
      // nettoyage memoire.
      const busy = { claude: false };
      const controller = createExecutionOwnershipController({
        processTree: {
          spawnTracked: async () => ({ ownershipId: spawned.ownershipId, rootPid: null, spawnState: "ownership_lost" }),
          reconcileSpawn: async () => ({ state: "ownership_lost" }),
          stopTracked: () => processTree.stopTracked(spawned.ownershipId),
          getOwnershipState: () => processTree.getOwnershipState(spawned.ownershipId),
        },
        busy,
      });
      await controller.startExecution("claude", "C:\\agent.exe", []);
      const stopped = await controller.stopExecution("claude");
      assert.equal(stopped.outcome, "ownership_lost");
      assert.equal(busy.claude, true, "le slot provider doit rester verrouille pour ownership_lost");

      assert.equal(isAlive(bystander.pid), true, "un processus totalement non lie ne doit jamais etre touche");
    } finally {
      if (spawned) {
        await terminateExactFixture({ pid: spawned.rootPid, label: "G racine trackee" });
      }
      await terminateExactFixture({ pid: bystander.pid, label: "G bystander" });
    }
  }
);

// --- H. Nettoyage des requetes en attente lors d'une convergence concurrente ---

test(
  "H. une reconciliation en vol converge correctement (jamais un faux ownership_lost) quand un Stop concurrent termine l'arbre en premier",
  { skip: IS_WINDOWS ? false : skipReason },
  async () => {
    const spawned = track(await processTree.spawnTracked(CMD_EXE, ["/c", "ping -t 127.0.0.1 >NUL"], {}));

    // `commandTimeoutMs: 1` force de facon fiable l'echec (timeout) du tout
    // premier `status` de reconcileSpawn (1ms est bien en-deca de tout
    // aller-retour IPC reel vers le harnais PowerShell — cette meme valeur
    // sert deja de "timeout garanti" ailleurs dans la suite, voir FIX1-C
    // dans processTree.test.js). reconcileSpawn boucle alors vers sa 2e
    // iteration APRES un court sommeil (`pollIntervalMs`) ; on termine
    // REELLEMENT l'arbre via stopTracked pendant cette fenetre : au sommet de
    // la 2e iteration, `record.harnessProcess` est deja `null`
    // (closeHarness/releaseHeavyResources, voir applyConfirmedTermination) —
    // exactement le scenario que la garde ajoutee a reconcileSpawn() doit
    // distinguer d'une mort reelle du harnais (jamais un faux ownership_lost).
    const reconcilePromise = processTree.reconcileSpawn(spawned.ownershipId, { budgetMs: 5000, pollIntervalMs: 75, commandTimeoutMs: 1 });
    const stopped = await processTree.stopTracked(spawned.ownershipId);
    const reconciled = await reconcilePromise;

    assert.equal(stopped.ok, true, JSON.stringify(stopped));
    // Quelle que soit la promesse qui a effectivement confirme la
    // terminaison en premier, reconcileSpawn ne doit JAMAIS rapporter un
    // ownership_lost pour un arbre en realite confirme vide.
    assert.notEqual(reconciled.state, "ownership_lost", JSON.stringify(reconciled));
    assert.ok(reconciled.ok !== false || reconciled.reasonCode !== processTree.REASON_CODES.HARNESS_LOST, JSON.stringify(reconciled));

    const debug = processTree.__getRecordDebugForTests(spawned.ownershipId);
    assert.equal(debug.pendingResolverCount, 0, "aucune requete ne doit rester en attente apres convergence concurrente");
    assert.equal(processTree.getOwnershipState(spawned.ownershipId).state, "stopped");
  }
);

// --- I. Un processus non lie n'est jamais affecte par le churn de retention ---

test(
  "I. un processus totalement non lie survit intact a un grand nombre de cycles spawn/stop/eviction",
  { skip: IS_WINDOWS ? false : skipReason },
  async () => {
    const bystander = spawn("ping", ["-t", "127.0.0.1"], { stdio: "ignore", windowsHide: true });
    await new Promise((resolve) => bystander.once("spawn", resolve));
    try {
      processTree.__setRetentionLimitsForTests({ maxCount: 2 });
      for (let i = 0; i < 5; i++) {
        // eslint-disable-next-line no-await-in-loop
        const spawned = await spawnAndFullyStop(`I#${i}`);
        trackedThisTest.push(spawned.ownershipId);
      }
      assert.equal(isAlive(bystander.pid), true, "le processus non lie doit rester vivant tout au long du churn de retention");
    } finally {
      await terminateExactFixture({ pid: bystander.pid, label: "I bystander" });
    }
  }
);
