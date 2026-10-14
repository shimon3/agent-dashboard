// Aucun test ici n'invoque claude/codex : `run` est toujours une fonction
// mock controlee via deferred() ci-dessous, jamais un vrai appel CLI.
const test = require("node:test");
const assert = require("node:assert/strict");
const { createDispatcher } = require("../orchestrator/dispatcher");
const { createTeamExecutionContext } = require("../orchestrator/executionContext");

function deferred() {
  let resolve;
  const promise = new Promise((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

const tick = () => new Promise((r) => setImmediate(r));

test("les limites par defaut sont 1 pour claude et codex", () => {
  const dispatcher = createDispatcher();
  assert.equal(dispatcher.getLimit("claude"), 1);
  assert.equal(dispatcher.getLimit("codex"), 1);
});

test("claude et codex tournent en parallele, aucun ne bloque l'autre", async () => {
  const dispatcher = createDispatcher();
  const dClaude = deferred();
  const dCodex = deferred();
  const order = [];

  const pClaude = dispatcher.schedule("claude", "a1", async () => {
    order.push("claude-start");
    await dClaude.promise;
    order.push("claude-end");
    return "ok-claude";
  });
  const pCodex = dispatcher.schedule("codex", "a2", async () => {
    order.push("codex-start");
    await dCodex.promise;
    order.push("codex-end");
    return "ok-codex";
  });

  await tick();
  assert.deepEqual(order, ["claude-start", "codex-start"]); // les deux ont demarre, sans s'attendre

  dClaude.resolve();
  dCodex.resolve();
  assert.equal(await pClaude, "ok-claude");
  assert.equal(await pCodex, "ok-codex");
});

test("deux agents du meme provider restent en file avec la limite par defaut (1)", async () => {
  const dispatcher = createDispatcher();
  const d1 = deferred();
  const order = [];

  const p1 = dispatcher.schedule("codex", "a1", async () => {
    order.push("a1-start");
    await d1.promise;
    order.push("a1-end");
  });
  const p2 = dispatcher.schedule("codex", "a2", async () => {
    order.push("a2-start");
  });

  await tick();
  assert.deepEqual(order, ["a1-start"]); // a2 n'a pas demarre : le seul slot codex est pris

  d1.resolve();
  await p1;
  await p2;
  assert.deepEqual(order, ["a1-start", "a1-end", "a2-start"]);
});

test("ordre FIFO strict entre jobs de meme priorite (aucun ne double un autre)", async () => {
  const dispatcher = createDispatcher();
  const started = [];
  const jobs = [1, 2, 3, 4].map((n) => dispatcher.schedule("codex", `a${n}`, async () => started.push(n)));
  await Promise.all(jobs);
  assert.deepEqual(started, [1, 2, 3, 4]);
});

test("une tache HIGH double une tache LOW en attente, mais jamais un job deja demarre", async () => {
  const dispatcher = createDispatcher();
  const blocker = deferred();
  const started = [];

  const pBlocker = dispatcher.schedule("codex", "blocker", async () => {
    started.push("blocker");
    await blocker.promise;
  });
  await tick(); // le blocker occupe deja le seul slot codex

  const pLow = dispatcher.schedule("codex", "low", async () => started.push("low"), { priority: "LOW" });
  const pHigh = dispatcher.schedule("codex", "high", async () => started.push("high"), { priority: "HIGH" });

  blocker.resolve();
  await pBlocker;
  await Promise.all([pLow, pHigh]);

  assert.deepEqual(started, ["blocker", "high", "low"]);
});

test("setLimit augmente la concurrence sans reecrire l'ordonnanceur", async () => {
  const dispatcher = createDispatcher();
  dispatcher.setLimit("codex", 2);
  const d1 = deferred();
  const d2 = deferred();
  const started = [];

  const p1 = dispatcher.schedule("codex", "a1", async () => {
    started.push("a1");
    await d1.promise;
  });
  const p2 = dispatcher.schedule("codex", "a2", async () => {
    started.push("a2");
    await d2.promise;
  });

  await tick();
  assert.deepEqual(started.sort(), ["a1", "a2"]); // les deux ont demarre en parallele

  d1.resolve();
  d2.resolve();
  await Promise.all([p1, p2]);
});

test("setLimit est configurable independamment par provider", () => {
  const dispatcher = createDispatcher({ maxConcurrent: { claude: 3 } });
  assert.equal(dispatcher.getLimit("claude"), 3);
  assert.equal(dispatcher.getLimit("codex"), 1); // pas affecte
});

test("schedule rejette un provider inconnu", async () => {
  const dispatcher = createDispatcher();
  await assert.rejects(
    () => Promise.resolve().then(() => dispatcher.schedule("gpt4", "a1", async () => {})),
    /Provider inconnu/
  );
});

test("schedule rejette une priorite inconnue", () => {
  const dispatcher = createDispatcher();
  assert.throws(() => dispatcher.schedule("codex", "a1", async () => {}, { priority: "URGENT" }), /Priorite inconnue/);
});

test("une erreur dans le job rejette la promesse sans bloquer la file", async () => {
  const dispatcher = createDispatcher();
  const started = [];
  const pFail = dispatcher.schedule("codex", "a1", async () => {
    throw new Error("boom");
  });
  const pOk = dispatcher.schedule("codex", "a2", async () => started.push("a2"));

  await assert.rejects(pFail, /boom/);
  await pOk;
  assert.deepEqual(started, ["a2"]);
});

test("isProviderBusy bloque le demarrage tant que le verrou externe (chat/orchestration) est actif", async () => {
  let claudeBusy = true; // simule busy.claude deja vrai (un chat est en cours)
  const dispatcher = createDispatcher({ isProviderBusy: (p) => p === "claude" && claudeBusy, retryIntervalMs: 5 });
  const started = [];

  const p = dispatcher.schedule("claude", "team-agent", async () => started.push("team-agent"));
  await tick();
  assert.deepEqual(started, []); // rien ne demarre tant que busy.claude est vrai

  claudeBusy = false; // le chat se termine
  await new Promise((r) => setTimeout(r, 20)); // laisse le retry interne se declencher
  await p;
  assert.deepEqual(started, ["team-agent"]);
});

test("isProviderBusy n'affecte pas un provider different (codex tourne pendant que claude est bloque)", async () => {
  const dispatcher = createDispatcher({ isProviderBusy: (p) => p === "claude" });
  const started = [];
  // claude reste "busy" pour toujours dans ce test : sans nettoyage, le
  // dispatcher retenterait indefiniment toutes les 250ms et empecherait le
  // process de test de se terminer — d'ou le clearQueue explicite a la fin.
  const pClaude = dispatcher.schedule("claude", "a1", async () => started.push("claude"));
  pClaude.catch(() => {});
  const pCodex = dispatcher.schedule("codex", "a2", async () => started.push("codex"));
  await pCodex;
  assert.deepEqual(started, ["codex"]);
  dispatcher.clearQueue("claude");
});

test("clearQueue vide la file d'un provider et rejette les jobs pas encore demarres", async () => {
  const blocker = deferred();
  const dispatcher = createDispatcher();
  const pBlocker = dispatcher.schedule("codex", "blocker", async () => blocker.promise);
  await tick();
  const pQueued = dispatcher.schedule("codex", "queued", async () => "jamais execute");

  const cleared = dispatcher.clearQueue("codex", "Stoppe pour test");
  assert.equal(cleared, 1);
  await assert.rejects(pQueued, /Stoppe pour test/);

  blocker.resolve();
  await pBlocker; // le job DEJA en cours n'est pas affecte par clearQueue
});

test("stopAll vide les files des deux providers d'un coup", async () => {
  const dispatcher = createDispatcher();
  const pClaude = dispatcher.schedule("claude", "a1", async () => {});
  const pCodex = dispatcher.schedule("codex", "a2", async () => {});
  // les deux demarrent immediatement (limite 1, rien d'autre en file) : on
  // en ajoute un deuxieme par provider pour avoir vraiment quelque chose a vider.
  const pQueuedClaude = dispatcher.schedule("claude", "a3", async () => {});
  const pQueuedCodex = dispatcher.schedule("codex", "a4", async () => {});

  const total = dispatcher.stopAll("Arret global");
  assert.equal(total, 2);
  await assert.rejects(pQueuedClaude, /Arret global/);
  await assert.rejects(pQueuedCodex, /Arret global/);
  await pClaude;
  await pCodex;
});

test("stats() reflete limites, actifs et file d'attente en temps reel", async () => {
  const dispatcher = createDispatcher();
  const d1 = deferred();
  dispatcher.schedule("codex", "a1", async () => d1.promise);
  dispatcher.schedule("codex", "a2", async () => {});
  await tick();

  const stats = dispatcher.stats();
  assert.equal(stats.limits.codex, 1);
  assert.equal(stats.active.codex, 1);
  assert.equal(stats.queued.codex, 1);
  assert.equal(stats.running.length, 1);
  assert.equal(stats.running[0].agentId, "a1");

  d1.resolve();
});

test("le dispatcher propage l'identite Team immuable sans l'interpreter ni la modifier", async () => {
  const dispatcher = createDispatcher();
  const blocker = deferred();
  const executionContext = createTeamExecutionContext({
    projectId: "project-1",
    runId: "run-1",
    taskId: "task-1",
    agentId: "agent-1",
  });

  const running = dispatcher.schedule("codex", "agent-1", async () => blocker.promise, {
    executionContext,
  });
  await tick();

  const [job] = dispatcher.stats().running;
  assert.equal(job.executionContext, executionContext);
  assert.equal(Object.isFrozen(job.executionContext), true);
  assert.deepEqual(job.executionContext, {
    kind: "team-task",
    projectId: "project-1",
    runId: "run-1",
    taskId: "task-1",
    agentId: "agent-1",
  });

  blocker.resolve();
  await running;
});

test("SEC-P1B : clearQueuedForRun retire uniquement les jobs en attente du couple projectId/runId", async () => {
  const dispatcher = createDispatcher();
  const blocker = deferred();
  const ctx = (projectId, runId, taskId) => createTeamExecutionContext({ projectId, runId, taskId, agentId: `agent-${taskId}` });
  const runningCtx = ctx("p1", "r1", "t-running");

  const running = dispatcher.schedule("codex", "agent-running", async () => blocker.promise, { executionContext: runningCtx });
  await tick();
  const order = [];
  const settled = (label, promise) => promise.then(() => order.push(`${label}:ok`), (err) => order.push(`${label}:${err.message}`));
  const targetA = settled("A", dispatcher.schedule("codex", "a", async () => "A", { executionContext: ctx("p1", "r1", "ta") }));
  const otherRun = settled("B", dispatcher.schedule("codex", "b", async () => order.push("B:run"), { executionContext: ctx("p1", "r2", "tb") }));
  const noContext = settled("C", dispatcher.schedule("codex", "c", async () => order.push("C:run")));
  const otherProject = settled("D", dispatcher.schedule("claude", "d", async () => order.push("D:run"), { executionContext: ctx("p2", "r1", "td") }));
  const targetE = settled("E", dispatcher.schedule("codex", "e", async () => "E", { executionContext: ctx("p1", "r1", "te"), priority: "HIGH" }));
  await tick();

  const cleared = dispatcher.clearQueuedForRun({ projectId: "p1", runId: "r1" }, "arret cible");
  assert.equal(cleared, 2);
  await Promise.all([targetA, targetE]);
  assert.deepEqual(order.filter((o) => o.startsWith("A") || o.startsWith("E")).sort(), ["A:arret cible", "E:arret cible"]);
  assert.deepEqual(dispatcher.stats().running.map((j) => j.agentId), ["agent-running"], "un job deja en cours n'est jamais touche");

  blocker.resolve();
  await running;
  await Promise.all([otherRun, noContext, otherProject]);
  assert.ok(order.includes("D:run"), "autre projet (autre provider) jamais touche");
  assert.ok(order.includes("B:run") && order.includes("C:run"), "autre run et job hors Team toujours executes");
  assert.ok(order.indexOf("B:run") < order.indexOf("C:run"), "ordre FIFO preserve sur codex");
});

test("SEC-P1B : clearQueuedForRun exige un projectId et un runId non vides", () => {
  const dispatcher = createDispatcher();
  for (const bad of [{}, { projectId: "p1" }, { runId: "r1" }, { projectId: "", runId: "r1" }, { projectId: "p1", runId: 7 }]) {
    assert.throws(() => dispatcher.clearQueuedForRun(bad), /projectId et un runId/);
  }
});
