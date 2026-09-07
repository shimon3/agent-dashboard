const test = require("node:test");
const assert = require("node:assert/strict");
const {
  createTask,
  canTransition,
  transition,
  computeReadyTasks,
  validateDependenciesExist,
  detectCycle,
  forceFail,
  reconcileAfterRestart,
} = require("../orchestrator/taskManager");

test("createTask pose les valeurs par defaut attendues", () => {
  const task = createTask({ title: "Ecrire l'API" });
  assert.equal(task.status, "pending");
  assert.equal(task.reviewCount, 0);
  assert.equal(task.maxReviewRounds, 2);
  assert.deepEqual(task.dependencies, []);
  assert.equal(task.result, null);
});

test("createTask refuse un titre vide", () => {
  assert.throws(() => createTask({ title: "" }), /titre/);
});

test("canTransition/transition respectent la machine a etats", () => {
  const task = createTask({ title: "Tache" });
  assert.equal(canTransition("pending", "completed"), false);
  assert.equal(canTransition("pending", "ready"), true);
  transition(task, "ready");
  transition(task, "working");
  assert.ok(task.startedAt);
  transition(task, "completed");
  assert.ok(task.completedAt);
  assert.throws(() => transition(task, "working"), /Transition invalide/);
});

test("une tache working peut etre bloquee (obstacle structurel, ex: permissions insuffisantes)", () => {
  const task = createTask({ title: "Tache" });
  transition(task, "ready");
  transition(task, "working");
  assert.equal(canTransition("working", "blocked"), true);
  transition(task, "blocked", { result: { exitCode: 0, checks: [], agentNotes: "permissions insuffisantes", passed: false, interrupted: false } });
  assert.equal(task.status, "blocked");
  assert.equal(task.result.agentNotes, "permissions insuffisantes");
  assert.equal(task.completedAt, null); // bloque n'est pas termine
});

test("une tache ne devient ready que si toutes ses dependances sont completed", () => {
  const a = createTask({ title: "A" });
  const b = createTask({ title: "B", dependencies: [a.id] });
  assert.deepEqual(computeReadyTasks([a, b]), [a.id]);
  transition(a, "ready");
  transition(a, "working");
  transition(a, "completed");
  assert.deepEqual(computeReadyTasks([a, b]), [b.id]);
});

test("validateDependenciesExist detecte une dependance vers un id inconnu", () => {
  const a = createTask({ title: "A", dependencies: ["id-fantome"] });
  const result = validateDependenciesExist([a]);
  assert.equal(result.ok, false);
  assert.match(result.error, /inconnue/);
});

test("detectCycle trouve un cycle direct A -> B -> A", () => {
  const a = { id: "a", dependencies: ["b"] };
  const b = { id: "b", dependencies: ["a"] };
  const cycle = detectCycle([a, b]);
  assert.ok(cycle);
  assert.ok(cycle.includes("a") && cycle.includes("b"));
});

test("detectCycle renvoie null pour un graphe acyclique", () => {
  const a = { id: "a", dependencies: [] };
  const b = { id: "b", dependencies: ["a"] };
  const c = { id: "c", dependencies: ["a", "b"] };
  assert.equal(detectCycle([a, b, c]), null);
});

test("forceFail fonctionne depuis n'importe quel etat actif (pending, ready, working)", () => {
  const pending = createTask({ title: "Pending" });
  assert.equal(forceFail(pending, { agentNotes: "stoppe" }), true);
  assert.equal(pending.status, "failed");
  assert.equal(pending.result.agentNotes, "stoppe");

  const working = createTask({ title: "Working" });
  transition(working, "ready");
  transition(working, "working");
  assert.equal(forceFail(working), true);
  assert.equal(working.status, "failed");
});

test("forceFail est idempotent : ne fait rien sur une tache deja terminale", () => {
  const done = createTask({ title: "Done" });
  transition(done, "ready");
  transition(done, "working");
  transition(done, "completed");
  const completedAtBefore = done.completedAt;

  assert.equal(forceFail(done), false);
  assert.equal(done.status, "completed"); // pas ecrase
  assert.equal(done.completedAt, completedAtBefore);
});

test("reconcileAfterRestart force working/review vers failed+interrupted", () => {
  const working = createTask({ title: "En cours" });
  transition(working, "ready");
  transition(working, "working");
  const reviewing = createTask({ title: "En revue" });
  transition(reviewing, "ready");
  transition(reviewing, "working");
  transition(reviewing, "review");
  const done = createTask({ title: "Deja fini" });
  transition(done, "ready");
  transition(done, "working");
  transition(done, "completed");

  const reconciled = reconcileAfterRestart([working, reviewing, done]);

  assert.deepEqual(reconciled.sort(), [reviewing.id, working.id].sort());
  assert.equal(working.status, "failed");
  assert.equal(working.result.interrupted, true);
  assert.equal(working.result.recoveryRequired, true);
  assert.equal(reviewing.status, "failed");
  assert.equal(done.status, "completed"); // pas touchee, deja terminale
});

test("reconcileAfterRestart est un no-op si rien n'est en working/review", () => {
  const done = createTask({ title: "Fini" });
  transition(done, "ready");
  transition(done, "working");
  transition(done, "completed");
  assert.deepEqual(reconcileAfterRestart([done]), []);
});
