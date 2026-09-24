// test/timelineCursor.test.js — HIST-V1C : orchestrator/timelineCursor.js,
// module PURE (aucun acces state/decisions). Meme discipline que
// test/decisionsRetention.test.js/test/eventAttribution.test.js : teste ce
// module seul, jamais via un TeamService.

const test = require("node:test");
const assert = require("node:assert/strict");

const { encodeCursor, decodeCursor } = require("../orchestrator/timelineCursor");

test("encodeCursor puis decodeCursor : aller-retour fidele", () => {
  const decoded = decodeCursor(encodeCursor("event-id-123"));
  assert.deepEqual(decoded, { id: "event-id-123" });
});

test("encodeCursor refuse un id vide/non-string (defaut de programmation, pas une donnee externe)", () => {
  assert.throws(() => encodeCursor(""));
  assert.throws(() => encodeCursor(null));
  assert.throws(() => encodeCursor(undefined));
  assert.throws(() => encodeCursor(42));
});

test("decodeCursor : base64 illisible -> null", () => {
  assert.equal(decodeCursor("!!!not-base64-json!!!"), null);
});

test("decodeCursor : chaine vide/non-string -> null", () => {
  assert.equal(decodeCursor(""), null);
  assert.equal(decodeCursor(null), null);
  assert.equal(decodeCursor(undefined), null);
  assert.equal(decodeCursor(42), null);
});

test("decodeCursor : base64 valide mais contenu non-JSON -> null", () => {
  const raw = Buffer.from("ceci n'est pas du JSON", "utf8").toString("base64url");
  assert.equal(decodeCursor(raw), null);
});

test("decodeCursor : JSON valide mais sans id exploitable -> null", () => {
  const cases = [{ time: 123 }, { id: 42 }, { id: "" }, { id: null }, [1, 2, 3], "just a string", 123, null];
  for (const c of cases) {
    const raw = Buffer.from(JSON.stringify(c), "utf8").toString("base64url");
    assert.equal(decodeCursor(raw), null, `attendu null pour ${JSON.stringify(c)}`);
  }
});

test("decodeCursor : un id INVENTE mais bien forme decode SANS erreur (la distinction evince/invente n'est pas du ressort de ce module)", () => {
  const raw = Buffer.from(JSON.stringify({ id: "never-actually-logged" }), "utf8").toString("base64url");
  assert.deepEqual(decodeCursor(raw), { id: "never-actually-logged" });
});

test("le curseur n'encode JAMAIS `time` ni aucun autre champ que `id`", () => {
  const raw = encodeCursor("abc");
  const jsonStr = Buffer.from(raw, "base64url").toString("utf8");
  const parsed = JSON.parse(jsonStr);
  assert.deepEqual(Object.keys(parsed), ["id"]);
});
