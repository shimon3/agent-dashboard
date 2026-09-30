// test/chatHelpers.test.js — correctifs de revue de l'historique des
// conversations (Etape 1) : public/chatHelpers.js, logique PURE. Meme
// discipline que test/timelineHelpers.test.js : ce depot n'a aucun harnais
// DOM/navigateur, ces fonctions sont donc testees directement via
// require(), grace au garde `typeof module !== "undefined"` du fichier.

const test = require("node:test");
const assert = require("node:assert/strict");

const { isSelectingLiveConversation, markTurnSaveFailed, clearTurnSaveFailed } = require("../public/chatHelpers");

// --- Defaut #1 : isSelectingLiveConversation --------------------------

test("isSelectingLiveConversation : valeur vide (Discussion en cours) -> true, quel que soit activeId", () => {
  assert.equal(isSelectingLiveConversation("", "conv-1"), true);
  assert.equal(isSelectingLiveConversation("", null), true);
});

test("isSelectingLiveConversation : id selectionne EGAL a l'id actif -> true (jamais un passage en lecture seule pour sa propre discussion)", () => {
  assert.equal(isSelectingLiveConversation("conv-1", "conv-1"), true);
});

test("isSelectingLiveConversation : id selectionne DIFFERENT de l'id actif -> false (vraie reouverture archivee)", () => {
  assert.equal(isSelectingLiveConversation("conv-2", "conv-1"), false);
});

test("isSelectingLiveConversation : aucune conversation active (null) et un id reellement selectionne -> false", () => {
  assert.equal(isSelectingLiveConversation("conv-2", null), false);
});

// --- Defaut #2 : markTurnSaveFailed / clearTurnSaveFailed ---------------

function turns() {
  return [
    { id: "t1", role: "user", text: "salut", time: 1000 },
    { id: "t2", role: "agent", text: "bonjour", time: 2000 },
  ];
}

test("markTurnSaveFailed : marque le tour cible, laisse les autres intacts, ne mute jamais le tableau recu", () => {
  const original = turns();
  const ctx = { agent: "claude", projectId: "p1", conversationId: "c1" };
  const updated = markTurnSaveFailed(original, "t2", ctx);

  assert.notEqual(updated, original, "doit renvoyer un NOUVEAU tableau");
  assert.deepEqual(original, turns(), "le tableau original ne doit jamais etre modifie");
  assert.equal(updated[0].saveFailed, undefined, "le tour non cible ne doit jamais etre touche");
  assert.equal(updated[1].saveFailed, true);
  assert.deepEqual(updated[1].saveFailedContext, ctx);
});

test("markTurnSaveFailed : turnId introuvable -> tableau de contenu inchange, jamais une exception", () => {
  const original = turns();
  const updated = markTurnSaveFailed(original, "id-invente", { agent: "claude", projectId: "p1", conversationId: "c1" });
  assert.deepEqual(updated, original);
});

test("clearTurnSaveFailed : retire ENTIEREMENT saveFailed/saveFailedContext (pas juste false)", () => {
  const marked = markTurnSaveFailed(turns(), "t2", { agent: "claude", projectId: "p1", conversationId: "c1" });
  const cleared = clearTurnSaveFailed(marked, "t2");
  assert.equal("saveFailed" in cleared[1], false);
  assert.equal("saveFailedContext" in cleared[1], false);
  assert.deepEqual(cleared[1], { id: "t2", role: "agent", text: "bonjour", time: 2000 });
});

test("clearTurnSaveFailed : un tour jamais marque et un tour dont l'echec est resolu sont structurellement identiques", () => {
  const marked = markTurnSaveFailed(turns(), "t2", { agent: "claude", projectId: "p1", conversationId: "c1" });
  const cleared = clearTurnSaveFailed(marked, "t2");
  assert.deepEqual(cleared, turns());
});

test("clearTurnSaveFailed : turnId introuvable -> tableau de contenu inchange", () => {
  const original = turns();
  assert.deepEqual(clearTurnSaveFailed(original, "id-invente"), original);
});
