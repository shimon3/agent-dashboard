// test/stopAllOutcome.test.js — public/stopAllOutcome.js est un script
// navigateur classique (comme public/timelineHelpers.js/chatHelpers.js —
// voir leurs entetes), rendu require()-able par son propre garde `typeof
// module !== "undefined"`. Couvre la classification reelle du resultat de
// POST /api/stop-all (succes complet, aucun agent actif, echec/partiel reel)
// consommee par le bouton "TOUT ARRETER" (voir public/app.js).

const test = require("node:test");
const assert = require("node:assert/strict");

const { classifyStopAllOutcome } = require("../public/stopAllOutcome");

test("classifyStopAllOutcome : aucune activite (notRunning seul) -> neutre, 'none-active'", () => {
  const outcome = classifyStopAllOutcome({
    terminated: [],
    ownershipLost: [],
    unconfirmed: [],
    pending: [],
    notRunning: ["claude", "codex"],
    stopErrors: [],
  });
  assert.deepEqual(outcome, { tone: "neutral", reason: "none-active" });
});

test("classifyStopAllOutcome : objet vide/champs absents -> neutre, 'none-active' (jamais un crash)", () => {
  assert.deepEqual(classifyStopAllOutcome({}), { tone: "neutral", reason: "none-active" });
  assert.deepEqual(classifyStopAllOutcome(null), { tone: "neutral", reason: "none-active" });
});

test("classifyStopAllOutcome : un provider reellement termine, rien d'autre -> succes complet", () => {
  const outcome = classifyStopAllOutcome({
    terminated: ["claude"],
    ownershipLost: [],
    unconfirmed: [],
    pending: [],
    notRunning: ["codex"],
    stopErrors: [],
  });
  assert.equal(outcome.tone, "success");
  assert.equal(outcome.reason, "stopped");
  assert.deepEqual(outcome.terminated, ["claude"]);
});

test("classifyStopAllOutcome : les DEUX providers termines -> succes complet", () => {
  const outcome = classifyStopAllOutcome({
    terminated: ["claude", "codex"],
    ownershipLost: [],
    unconfirmed: [],
    pending: [],
    notRunning: [],
    stopErrors: [],
  });
  assert.equal(outcome.tone, "success");
});

test("classifyStopAllOutcome : ownershipLost present -> erreur, JAMAIS un succes meme si l'autre provider est termine (SEC-P0.7C)", () => {
  const outcome = classifyStopAllOutcome({
    terminated: ["claude"],
    ownershipLost: ["codex"],
    unconfirmed: [],
    pending: [],
    notRunning: [],
    stopErrors: [],
  });
  assert.equal(outcome.tone, "error");
  assert.equal(outcome.reason, "partial-or-failed");
  assert.deepEqual(outcome.ownershipLost, ["codex"]);
  assert.deepEqual(outcome.terminated, ["claude"]);
});

test("classifyStopAllOutcome : unconfirmed present -> erreur", () => {
  const outcome = classifyStopAllOutcome({
    terminated: [],
    ownershipLost: [],
    unconfirmed: ["claude"],
    pending: [],
    notRunning: ["codex"],
    stopErrors: [],
  });
  assert.equal(outcome.tone, "error");
  assert.deepEqual(outcome.unconfirmed, ["claude"]);
});

test("classifyStopAllOutcome : stopErrors (exception reelle levee par stopExecution) -> erreur, diagnostic conserve", () => {
  const outcome = classifyStopAllOutcome({
    terminated: [],
    ownershipLost: [],
    unconfirmed: [],
    pending: [],
    notRunning: [],
    stopErrors: [{ provider: "codex", error: "ESRCH: no such process" }],
  });
  assert.equal(outcome.tone, "error");
  assert.deepEqual(outcome.stopErrors, [{ provider: "codex", error: "ESRCH: no such process" }]);
});

test("classifyStopAllOutcome : pending seul (provider encore 'starting') -> erreur/neutre explicite, jamais annonce comme arrete avec certitude", () => {
  const outcome = classifyStopAllOutcome({
    terminated: [],
    ownershipLost: [],
    unconfirmed: [],
    pending: ["claude"],
    notRunning: ["codex"],
    stopErrors: [],
  });
  assert.equal(outcome.tone, "error");
  assert.deepEqual(outcome.pending, ["claude"]);
});

test("classifyStopAllOutcome : plusieurs categories simultanees -> toutes conservees, jamais une seule retenue au hasard", () => {
  const outcome = classifyStopAllOutcome({
    terminated: [],
    ownershipLost: ["claude"],
    unconfirmed: ["codex"],
    pending: [],
    notRunning: [],
    stopErrors: [{ provider: "claude", error: "boom" }],
  });
  assert.equal(outcome.tone, "error");
  assert.deepEqual(outcome.ownershipLost, ["claude"]);
  assert.deepEqual(outcome.unconfirmed, ["codex"]);
  assert.deepEqual(outcome.stopErrors, [{ provider: "claude", error: "boom" }]);
});
