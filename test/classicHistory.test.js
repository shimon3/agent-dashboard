"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");

const { createClassicHistory } = require("../orchestrator/classicHistory");

function tempFile() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "classic-history-"));
  return path.join(dir, "classic-history.json");
}

test("run reussi : plan, sous-taches, journal et revue persistes", () => {
  const file = tempFile();
  const history = createClassicHistory({ file });
  const rec = history.startRecording({ goal: "Site vitrine", master: "claude", slave: "codex", projectRoot: "C:/proj" });
  rec.observe({ type: "orchestration-status", status: "planning" });
  rec.observe({ type: "plan", subtasks: [{ assignee: "master", task: "HTML", files: ["index.html"] }, { assignee: "slave", task: "CSS", files: ["style.css"] }] });
  rec.observe({ type: "subtask-status", index: 0, status: "done" });
  rec.observe({ type: "subtask-status", index: 1, status: "done" });
  rec.observe({ type: "handoff", entry: { assignee: "master", task: "HTML", summary: "index cree" } });
  rec.observe({ type: "review", text: "Tout est en place." });
  rec.observe({ type: "orchestration-status", status: "done" });
  rec.observe({ type: "log", chunk: "ignore" });
  rec.finish();

  const reloaded = createClassicHistory({ file });
  const [summary] = reloaded.list();
  assert.equal(summary.status, "done");
  assert.equal(summary.subtaskCount, 2);
  assert.equal(summary.subtasksDone, 2);
  assert.equal(summary.projectRoot, "C:/proj");
  const full = reloaded.get(summary.id);
  assert.equal(full.review, "Tout est en place.");
  assert.equal(full.journal.length, 1);
  assert.ok(full.endedAt);
});

test("sortie sans statut terminal (exception) : jamais presentee comme un succes", () => {
  const file = tempFile();
  const history = createClassicHistory({ file });
  const rec = history.startRecording({ goal: "x", master: "codex", slave: "claude" });
  rec.observe({ type: "orchestration-status", status: "executing" });
  rec.finish();
  const [summary] = history.list();
  assert.equal(summary.status, "error");
  assert.match(summary.error, /sans statut final/);
});

test("echec avec erreur : statut et message conserves ; finish idempotent", () => {
  const file = tempFile();
  const history = createClassicHistory({ file });
  const rec = history.startRecording({ goal: "x", master: "claude", slave: "codex" });
  rec.observe({ type: "orchestration-status", status: "failed", phase: "planning", error: "Planification en echec (code 1)" });
  rec.finish();
  rec.finish();
  rec.observe({ type: "orchestration-status", status: "done" });
  const list = history.list();
  assert.equal(list.length, 1);
  assert.equal(list[0].status, "failed");
  assert.match(list[0].error, /code 1/);
});

test("retention bornee : les plus anciennes entrees sont evincees", () => {
  const file = tempFile();
  let t = Date.parse("2026-01-01T00:00:00Z");
  const history = createClassicHistory({ file, maxEntries: 3, now: () => new Date((t += 1000)) });
  const goals = ["g1", "g2", "g3", "g4", "g5"];
  for (const goal of goals) {
    const rec = history.startRecording({ goal, master: "claude", slave: "codex" });
    rec.observe({ type: "orchestration-status", status: "done" });
    rec.finish();
  }
  assert.deepEqual(history.list().map((e) => e.goal), ["g5", "g4", "g3"]);
});

test("fichier corrompu : mis de cote, jamais ecrase en silence, historique repart vide", () => {
  const file = tempFile();
  fs.writeFileSync(file, "{pas du json", "utf8");
  const history = createClassicHistory({ file });
  assert.deepEqual(history.list(), []);
  const quarantined = fs.readdirSync(path.dirname(file)).filter((f) => f.includes(".corrupt-"));
  assert.equal(quarantined.length, 1);
});
