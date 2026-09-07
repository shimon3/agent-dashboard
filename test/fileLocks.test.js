const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const { resolveInsideProject, acquire, release, isLocked, clearAll } = require("../orchestrator/fileLocks");

const PROJECT = path.resolve("C:\\fake\\project");

test.beforeEach(() => clearAll());

test("resolveInsideProject accepte un chemin relatif normal", () => {
  const resolved = resolveInsideProject(PROJECT, "src/api.js");
  assert.equal(resolved, path.join(PROJECT, "src", "api.js"));
});

test("resolveInsideProject rejette une remontee par ..", () => {
  assert.equal(resolveInsideProject(PROJECT, "../../etc/passwd"), null);
});

test("resolveInsideProject rejette un chemin absolu hors du projet", () => {
  assert.equal(resolveInsideProject(PROJECT, "C:\\Windows\\System32\\evil.dll"), null);
});

test("resolveInsideProject accepte un chemin absolu qui reste a l'interieur du projet", () => {
  const inside = path.join(PROJECT, "src", "api.js");
  assert.equal(resolveInsideProject(PROJECT, inside), inside);
});

test("acquire pose la reservation pour une tache", () => {
  const result = acquire(PROJECT, "task-1", "agent-1", ["src/api.js"]);
  assert.equal(result.ok, true);
  assert.equal(isLocked(PROJECT, "src/api.js"), true);
});

test("acquire refuse un fichier deja reserve par une autre tache", () => {
  acquire(PROJECT, "task-1", "agent-1", ["src/api.js"]);
  const result = acquire(PROJECT, "task-2", "agent-2", ["src/api.js"]);
  assert.equal(result.ok, false);
  assert.equal(result.conflictingTaskId, "task-1");
});

test("acquire est idempotent pour la MEME tache (re-acquisition, ex: retry)", () => {
  acquire(PROJECT, "task-1", "agent-1", ["src/api.js"]);
  const result = acquire(PROJECT, "task-1", "agent-1", ["src/api.js", "src/other.js"]);
  assert.equal(result.ok, true);
});

test("acquire est tout-ou-rien : un chemin hors-projet annule toute la reservation", () => {
  const result = acquire(PROJECT, "task-1", "agent-1", ["src/api.js", "../../etc/passwd"]);
  assert.equal(result.ok, false);
  assert.equal(isLocked(PROJECT, "src/api.js"), false); // rien n'a ete pose
});

test("release libere tous les fichiers d'une tache", () => {
  acquire(PROJECT, "task-1", "agent-1", ["src/api.js", "src/db.js"]);
  release("task-1");
  assert.equal(isLocked(PROJECT, "src/api.js"), false);
  assert.equal(isLocked(PROJECT, "src/db.js"), false);
});

test("isLocked traite un chemin hors-projet comme indisponible", () => {
  assert.equal(isLocked(PROJECT, "../../etc/passwd"), true);
});
