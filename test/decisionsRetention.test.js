const test = require("node:test");
const assert = require("node:assert/strict");
const { computeEviction, resolveBucketKey, SYSTEM_BUCKET } = require("../orchestrator/decisionsRetention");

function ev(id, bucket, time) {
  // `bucket` est une propriete de test arbitraire, jamais lue directement
  // par computeEviction — seul le `classify` injecte par chaque test decide
  // comment la traduire en cle de bucket, exactement comme en production
  // (voir orchestrator/eventAttribution.js, jamais importe ici).
  return { id, bucket, time };
}

function byBucketProp(event) {
  return event && typeof event.bucket === "string" ? event.bucket : null;
}

test("computeEviction : tableau vide -> aucune eviction", () => {
  const { evictedIds, evictedByBucket } = computeEviction([], byBucketProp, { perProjectCap: 2, systemCap: 2 });
  assert.deepEqual(evictedIds, []);
  assert.equal(evictedByBucket.size, 0);
});

test("computeEviction : sous le plafond -> aucune eviction", () => {
  const events = [ev("a", "p1"), ev("b", "p1")];
  const { evictedIds, evictedByBucket } = computeEviction(events, byBucketProp, { perProjectCap: 5, systemCap: 5 });
  assert.deepEqual(evictedIds, []);
  assert.equal(evictedByBucket.size, 0);
});

test("computeEviction : exactement au plafond -> aucune eviction", () => {
  const events = [ev("a", "p1"), ev("b", "p1")];
  const { evictedIds, evictedByBucket } = computeEviction(events, byBucketProp, { perProjectCap: 2, systemCap: 5 });
  assert.deepEqual(evictedIds, []);
  assert.equal(evictedByBucket.size, 0);
});

test("computeEviction : un seul de trop -> evince l'entree du plus faible index physique", () => {
  const events = [ev("oldest", "p1"), ev("middle", "p1"), ev("newest", "p1")];
  const { evictedIds, evictedByBucket } = computeEviction(events, byBucketProp, { perProjectCap: 2, systemCap: 5 });
  assert.deepEqual(evictedIds, ["oldest"]);
  assert.equal(evictedByBucket.get("p1"), 1);
});

test("computeEviction : plusieurs de trop -> evince exactement les N plus faibles index, dans l'ordre", () => {
  const events = [ev("e1", "p1"), ev("e2", "p1"), ev("e3", "p1"), ev("e4", "p1"), ev("e5", "p1")];
  const { evictedIds, evictedByBucket } = computeEviction(events, byBucketProp, { perProjectCap: 2, systemCap: 5 });
  assert.deepEqual(evictedIds, ["e1", "e2", "e3"]);
  assert.equal(evictedByBucket.get("p1"), 3);
});

test("computeEviction : deux projets independants -> chacun plafonne separement, jamais l'un par l'autre", () => {
  const events = [
    ev("a1", "projA"),
    ev("a2", "projA"),
    ev("a3", "projA"), // projA : 3 evenements, plafond 2 -> a1 evince
    ev("b1", "projB"),
    ev("b2", "projB"), // projB : 2 evenements, plafond 2 -> rien evince
  ];
  const { evictedIds, evictedByBucket } = computeEviction(events, byBucketProp, { perProjectCap: 2, systemCap: 5 });
  assert.deepEqual(evictedIds, ["a1"]);
  assert.equal(evictedByBucket.get("projA"), 1);
  assert.equal(evictedByBucket.has("projB"), false);
});

test("computeEviction : projet + System -> plafonds distincts (2000/500 en production, ici parametres au test)", () => {
  const events = [
    ev("p1-old", "projA"),
    ev("p1-new", "projA"),
    ev("sys-old", null), // null -> System, voir byBucketProp
    ev("sys-mid", null),
    ev("sys-new", null),
  ];
  const { evictedIds, evictedByBucket } = computeEviction(events, byBucketProp, { perProjectCap: 2, systemCap: 2 });
  assert.deepEqual(evictedIds, ["sys-old"]);
  assert.equal(evictedByBucket.get(SYSTEM_BUCKET), 1);
  assert.equal(evictedByBucket.has("projA"), false);
});

test("computeEviction : buckets entrelaces -> aucune contamination croisee, ordre relatif des survivants inchange", () => {
  const events = [
    ev("a1", "A"),
    ev("b1", "B"),
    ev("a2", "A"),
    ev("b2", "B"),
    ev("a3", "A"), // A : 3 evenements (a1,a2,a3), plafond 2 -> a1 evince
    ev("b3", "B"), // B : 3 evenements (b1,b2,b3), plafond 2 -> b1 evince
  ];
  const { evictedIds, evictedByBucket } = computeEviction(events, byBucketProp, { perProjectCap: 2, systemCap: 5 });
  assert.deepEqual(new Set(evictedIds), new Set(["a1", "b1"]));
  assert.equal(evictedByBucket.get("A"), 1);
  assert.equal(evictedByBucket.get("B"), 1);

  // Simule l'application reelle (voir decisions.removeEvents) et verifie que
  // l'ordre PHYSIQUE relatif des survivants (a2,b2,a3,b3) est preserve tel
  // quel, jamais retrie/regroupe par bucket.
  const idSet = new Set(evictedIds);
  const survivors = events.filter((e) => !idSet.has(e.id)).map((e) => e.id);
  assert.deepEqual(survivors, ["a2", "b2", "a3", "b3"]);
});

test("computeEviction : timestamps volontairement inverses/dupliques -> jamais consultes, seul l'index physique fait foi", () => {
  const events = [
    ev("physically-first", "p1", 5000), // horodatage le PLUS RECENT, mais premier physiquement
    ev("physically-second", "p1", 1000), // horodatage le PLUS ANCIEN, mais second physiquement
    ev("physically-third", "p1", 1000), // horodatage DUPLIQUE avec le precedent
  ];
  const { evictedIds } = computeEviction(events, byBucketProp, { perProjectCap: 2, systemCap: 5 });
  // Si le temps faisait foi, "physically-second" (time=1000, le plus ancien)
  // serait candidat a l'eviction avant "physically-first" (time=5000). La
  // regle approuvee impose l'inverse : c'est l'index physique le plus faible
  // (0 = "physically-first") qui est evince, quel que soit `time`.
  assert.deepEqual(evictedIds, ["physically-first"]);
});

test("computeEviction : classify renvoyant une valeur non-chaine/vide -> System, jamais une exception ni un bucket invente", () => {
  const classify = (event) => event.weirdValue;
  const events = [
    ev("e1", null),
    { id: "e2", weirdValue: 42 },
    { id: "e3", weirdValue: "" },
    { id: "e4", weirdValue: undefined },
  ];
  const { evictedIds, evictedByBucket } = computeEviction(events, classify, { perProjectCap: 5, systemCap: 1 });
  // Les 4 evenements retombent tous sur System (aucune valeur n'est une
  // chaine non vide) ; plafond systeme = 1 -> 3 evinces, les 3 premiers par
  // index physique.
  assert.deepEqual(evictedIds, ["e1", "e2", "e3"]);
  assert.equal(evictedByBucket.get(SYSTEM_BUCKET), 3);
});

test("computeEviction : classify qui leve une exception -> jamais propagee, repli sur System", () => {
  const classify = () => {
    throw new Error("classify casse");
  };
  const events = [ev("e1"), ev("e2")];
  assert.doesNotThrow(() => {
    const { evictedIds, evictedByBucket } = computeEviction(events, classify, { perProjectCap: 5, systemCap: 1 });
    assert.deepEqual(evictedIds, ["e1"]);
    assert.equal(evictedByBucket.get(SYSTEM_BUCKET), 1);
  });
});

test("computeEviction : classify absent/non-fonction -> tout retombe sur System", () => {
  const events = [ev("e1"), ev("e2"), ev("e3")];
  const { evictedIds, evictedByBucket } = computeEviction(events, undefined, { perProjectCap: 5, systemCap: 2 });
  assert.deepEqual(evictedIds, ["e1"]);
  assert.equal(evictedByBucket.get(SYSTEM_BUCKET), 1);
});

test("computeEviction : plafond non exploitable (absent/negatif/non entier) -> jamais d'eviction pour ce bucket", () => {
  const events = [ev("e1", "p1"), ev("e2", "p1"), ev("e3", "p1")];
  const { evictedIds, evictedByBucket } = computeEviction(events, byBucketProp, { perProjectCap: -1, systemCap: 5 });
  assert.deepEqual(evictedIds, []);
  assert.equal(evictedByBucket.size, 0);
});

test("resolveBucketKey : expose la meme regle de repli System que computeEviction, pour reutilisation (voir decisions.js)", () => {
  assert.equal(resolveBucketKey(ev("e1", "p1"), byBucketProp, SYSTEM_BUCKET), "p1");
  assert.equal(resolveBucketKey(ev("e1", null), byBucketProp, SYSTEM_BUCKET), SYSTEM_BUCKET);
  assert.equal(resolveBucketKey(ev("e1"), null, SYSTEM_BUCKET), SYSTEM_BUCKET);
});
