// test/conversations.test.js — historique des conversations (Etape 1) :
// orchestrator/conversations.js, module PUR (metadonnees d'une conversation).
// Meme discipline que test/projectMilestones.test.js : aucun acces disque
// exerce ici (voir test/conversationStore.test.js pour l'I/O du transcript).

const test = require("node:test");
const assert = require("node:assert/strict");

const conversations = require("../orchestrator/conversations");

const PROJECT_A = "a".repeat(16);
const PROJECT_B = "b".repeat(16);
const NOW = "2026-09-30T00:00:00.000Z";

// --- createConversation -----------------------------------------------

test("createConversation : forme complete, turnCount 0, title null", () => {
  const c = conversations.createConversation({ projectId: PROJECT_A, agent: "claude" }, NOW);
  assert.equal(c.projectId, PROJECT_A);
  assert.equal(c.agent, "claude");
  assert.equal(c.title, null);
  assert.equal(c.turnCount, 0);
  assert.equal(c.createdAt, NOW);
  assert.equal(c.updatedAt, NOW);
  assert.equal(typeof c.id, "string");
  assert.ok(c.id.length > 0);
});

test("createConversation : deux appels produisent des id DIFFERENTS (jamais rejouable)", () => {
  const a = conversations.createConversation({ projectId: PROJECT_A, agent: "claude" }, NOW);
  const b = conversations.createConversation({ projectId: PROJECT_A, agent: "claude" }, NOW);
  assert.notEqual(a.id, b.id);
});

test("createConversation : projectId invalide -> exception explicite", () => {
  assert.throws(() => conversations.createConversation({ projectId: "pas-un-id", agent: "claude" }, NOW));
});

test("createConversation : agent invalide -> exception explicite", () => {
  assert.throws(() => conversations.createConversation({ projectId: PROJECT_A, agent: "gpt5" }, NOW));
});

// --- validateConversation -----------------------------------------------

function validConversation(overrides = {}) {
  return {
    id: "conv-1",
    projectId: PROJECT_A,
    agent: "claude",
    title: null,
    createdAt: NOW,
    updatedAt: NOW,
    turnCount: 0,
    claudeSessionId: null,
    codexSessionId: null,
    ...overrides,
  };
}

test("validateConversation : un enregistrement bien forme est valide", () => {
  assert.equal(conversations.validateConversation(validConversation()).ok, true);
});

test("validateConversation : projectId mal forme -> rejet", () => {
  const check = conversations.validateConversation(validConversation({ projectId: "oups" }));
  assert.equal(check.ok, false);
  assert.equal(check.code, "CONVERSATION_INVALID_PROJECT_ID");
});

test("validateConversation : agent inconnu -> rejet", () => {
  const check = conversations.validateConversation(validConversation({ agent: "gpt5" }));
  assert.equal(check.ok, false);
  assert.equal(check.code, "CONVERSATION_INVALID_AGENT");
});

test("validateConversation : title ni chaine ni null -> rejet", () => {
  const check = conversations.validateConversation(validConversation({ title: 42 }));
  assert.equal(check.ok, false);
  assert.equal(check.code, "CONVERSATION_INVALID_TITLE");
});

test("validateConversation : createdAt non-ISO -> rejet", () => {
  const check = conversations.validateConversation(validConversation({ createdAt: "pas une date" }));
  assert.equal(check.ok, false);
  assert.equal(check.code, "CONVERSATION_INVALID_CREATED_AT");
});

test("validateConversation : turnCount negatif -> rejet", () => {
  const check = conversations.validateConversation(validConversation({ turnCount: -1 }));
  assert.equal(check.ok, false);
  assert.equal(check.code, "CONVERSATION_INVALID_TURN_COUNT");
});

test("validateConversation : n'est pas un objet -> rejet", () => {
  assert.equal(conversations.validateConversation(null).ok, false);
  assert.equal(conversations.validateConversation("x").ok, false);
  assert.equal(conversations.validateConversation([]).ok, false);
});

// --- validateTurn ---------------------------------------------------------

test("validateTurn : un tour bien forme est valide", () => {
  assert.equal(conversations.validateTurn({ role: "user", text: "salut", time: 1000 }).ok, true);
  assert.equal(conversations.validateTurn({ role: "agent", text: "salut", time: 1000 }).ok, true);
});

test("validateTurn : role invalide -> rejet", () => {
  const check = conversations.validateTurn({ role: "system", text: "salut", time: 1000 });
  assert.equal(check.ok, false);
  assert.equal(check.code, "TURN_INVALID_ROLE");
});

test("validateTurn : text vide -> rejet", () => {
  assert.equal(conversations.validateTurn({ role: "user", text: "", time: 1000 }).ok, false);
});

test("validateTurn : time non entier -> rejet", () => {
  const check = conversations.validateTurn({ role: "user", text: "salut", time: "1000" });
  assert.equal(check.ok, false);
  assert.equal(check.code, "TURN_INVALID_TIME");
});

// --- appendTurnMeta ---------------------------------------------------------

test("appendTurnMeta : le PREMIER tour utilisateur derive le titre", () => {
  const c = conversations.createConversation({ projectId: PROJECT_A, agent: "claude" }, NOW);
  const updated = conversations.appendTurnMeta(c, { role: "user", text: "Explique-moi ce bug", time: 1000 }, "2026-09-30T00:01:00.000Z");
  assert.equal(updated.title, "Explique-moi ce bug");
  assert.equal(updated.turnCount, 1);
  assert.equal(updated.updatedAt, "2026-09-30T00:01:00.000Z");
});

test("appendTurnMeta : un titre deja pose n'est JAMAIS ecrase par un tour suivant", () => {
  let c = conversations.createConversation({ projectId: PROJECT_A, agent: "claude" }, NOW);
  c = conversations.appendTurnMeta(c, { role: "user", text: "Premier message", time: 1000 }, "2026-09-30T00:01:00.000Z");
  c = conversations.appendTurnMeta(c, { role: "agent", text: "Reponse", time: 2000 }, "2026-09-30T00:02:00.000Z");
  c = conversations.appendTurnMeta(c, { role: "user", text: "Deuxieme message, jamais le titre", time: 3000 }, "2026-09-30T00:03:00.000Z");
  assert.equal(c.title, "Premier message");
  assert.equal(c.turnCount, 3);
});

test("appendTurnMeta : ne mute jamais la conversation recue (nouvel objet)", () => {
  const c = conversations.createConversation({ projectId: PROJECT_A, agent: "claude" }, NOW);
  const updated = conversations.appendTurnMeta(c, { role: "user", text: "salut", time: 1000 }, "2026-09-30T00:01:00.000Z");
  assert.equal(c.turnCount, 0, "l'original ne doit jamais etre modifie");
  assert.notEqual(updated, c);
});

// --- deriveTitle ---------------------------------------------------------

test("deriveTitle : collapse les sauts de ligne/espaces multiples", () => {
  assert.equal(conversations.deriveTitle("Bonjour\n\ncomment   vas-tu ?"), "Bonjour comment vas-tu ?");
});

test("deriveTitle : tronque au-dela de 80 caracteres avec une ellipse", () => {
  const long = "x".repeat(200);
  const title = conversations.deriveTitle(long);
  assert.equal(title.length, 80);
  assert.ok(title.endsWith("…"));
});

test("deriveTitle : texte vide/blanc -> null", () => {
  assert.equal(conversations.deriveTitle("   "), null);
  assert.equal(conversations.deriveTitle(""), null);
});

// --- filterByProjectId / sortByUpdatedAtDesc -------------------------------

test("filterByProjectId : isolation stricte entre deux projets", () => {
  const a1 = conversations.createConversation({ projectId: PROJECT_A, agent: "claude" }, NOW);
  const b1 = conversations.createConversation({ projectId: PROJECT_B, agent: "claude" }, NOW);
  const isolated = conversations.filterByProjectId([a1, b1], PROJECT_A);
  assert.deepEqual(isolated, [a1]);
});

test("filterByProjectId : ignore les entrees malformees sans planter", () => {
  assert.deepEqual(conversations.filterByProjectId([null, "x", 42], PROJECT_A), []);
  assert.deepEqual(conversations.filterByProjectId("pas-un-tableau", PROJECT_A), []);
});

test("sortByUpdatedAtDesc : la plus recemment mise a jour d'abord", () => {
  const older = { id: "1", updatedAt: "2026-09-30T00:00:00.000Z" };
  const newer = { id: "2", updatedAt: "2026-09-30T01:00:00.000Z" };
  assert.deepEqual(conversations.sortByUpdatedAtDesc([older, newer]), [newer, older]);
});

test("sortByUpdatedAtDesc : tie-break deterministe par id (ASC) a updatedAt egal", () => {
  const b = { id: "b", updatedAt: NOW };
  const a = { id: "a", updatedAt: NOW };
  assert.deepEqual(sortByUpdatedAtDescIds([b, a]), ["a", "b"]);
});

function sortByUpdatedAtDescIds(list) {
  return conversations.sortByUpdatedAtDesc(list).map((c) => c.id);
}

// --- Historique des conversations, Etape 2 : attachSessionId ---------------

test("attachSessionId : agent claude -> pose claudeSessionId, laisse codexSessionId intact", () => {
  const c = conversations.createConversation({ projectId: PROJECT_A, agent: "claude" }, NOW);
  const updated = conversations.attachSessionId(c, "claude", "session-abc");
  assert.equal(updated.claudeSessionId, "session-abc");
  assert.equal(updated.codexSessionId, null);
});

test("attachSessionId : agent codex -> pose codexSessionId, laisse claudeSessionId intact", () => {
  const c = conversations.createConversation({ projectId: PROJECT_A, agent: "codex" }, NOW);
  const updated = conversations.attachSessionId(c, "codex", "session-xyz");
  assert.equal(updated.codexSessionId, "session-xyz");
  assert.equal(updated.claudeSessionId, null);
});

test("attachSessionId : ne mute jamais la conversation recue (nouvel objet)", () => {
  const c = conversations.createConversation({ projectId: PROJECT_A, agent: "claude" }, NOW);
  const updated = conversations.attachSessionId(c, "claude", "session-abc");
  assert.equal(c.claudeSessionId, null, "l'original ne doit jamais etre modifie");
  assert.notEqual(updated, c);
});

test("attachSessionId : ecrase une valeur precedente (remplacement, jamais un empilement)", () => {
  let c = conversations.createConversation({ projectId: PROJECT_A, agent: "claude" }, NOW);
  c = conversations.attachSessionId(c, "claude", "premiere-session");
  c = conversations.attachSessionId(c, "claude", "deuxieme-session");
  assert.equal(c.claudeSessionId, "deuxieme-session");
});

test("attachSessionId : agent invalide -> exception explicite", () => {
  const c = conversations.createConversation({ projectId: PROJECT_A, agent: "claude" }, NOW);
  assert.throws(() => conversations.attachSessionId(c, "gpt5", "session-abc"));
});

test("attachSessionId : sessionId vide -> exception explicite", () => {
  const c = conversations.createConversation({ projectId: PROJECT_A, agent: "claude" }, NOW);
  assert.throws(() => conversations.attachSessionId(c, "claude", ""));
});

// --- Historique des conversations, Etape 2 : validateConversation des champs de session ---

test("validateConversation : claudeSessionId/codexSessionId non-null valides -> ok", () => {
  assert.equal(conversations.validateConversation(validConversation({ claudeSessionId: "abc" })).ok, true);
  assert.equal(conversations.validateConversation(validConversation({ codexSessionId: "abc" })).ok, true);
});

test("validateConversation : claudeSessionId chaine vide (ni valeur reelle ni null) -> rejet", () => {
  const check = conversations.validateConversation(validConversation({ claudeSessionId: "" }));
  assert.equal(check.ok, false);
  assert.equal(check.code, "CONVERSATION_INVALID_CLAUDE_SESSION_ID");
});

test("validateConversation : codexSessionId d'un type incorrect -> rejet", () => {
  const check = conversations.validateConversation(validConversation({ codexSessionId: 42 }));
  assert.equal(check.ok, false);
  assert.equal(check.code, "CONVERSATION_INVALID_CODEX_SESSION_ID");
});
