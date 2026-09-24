// test/projectMilestones.test.js — HIST-V2A : tests du module PUR
// orchestrator/projectMilestones.js (fondation projectMilestones[]). Aucun
// serveur, aucun teamService, aucune I/O disque ici — ce module ne fait rien
// de tout cela (voir son entete). Les tests d'integration
// persistence/V1C-non-regression vivent respectivement dans
// test/persistence.test.js et test/teamServiceTimeline.test.js.

const test = require("node:test");
const assert = require("node:assert/strict");

const projectMilestones = require("../orchestrator/projectMilestones");

const PROJECT_A = "a".repeat(16);
const PROJECT_B = "b".repeat(16);

function rawEntry(overrides = {}) {
  return {
    id: "hist-v1d",
    date: "2026-09-24",
    time: "21:23:02+03:00",
    category: "HISTORY",
    title: "HIST-V1D",
    commit: "685d0d6",
    description: "Ajout de l'interface Timeline.",
    status: "CONFIRMÉ PAR GIT",
    ...overrides,
  };
}

// --- sourceEntryId : valide/invalide ---------------------------------------

test("validateSourceEntryId : formes valides acceptees", () => {
  assert.equal(projectMilestones.validateSourceEntryId("hist-v1d").ok, true);
  assert.equal(projectMilestones.validateSourceEntryId("hist-v1d-post-close-fix").ok, true);
  assert.equal(projectMilestones.validateSourceEntryId("abc").ok, true); // longueur minimale (3)
  assert.equal(projectMilestones.validateSourceEntryId("a".repeat(80)).ok, true); // longueur maximale (80)
});

test("validateSourceEntryId : rejette majuscules, underscores, espaces, accents", () => {
  assert.equal(projectMilestones.validateSourceEntryId("HIST-V1D").ok, false);
  assert.equal(projectMilestones.validateSourceEntryId("hist_v1d").ok, false);
  assert.equal(projectMilestones.validateSourceEntryId("hist v1d").ok, false);
  assert.equal(projectMilestones.validateSourceEntryId("hist-v1d-créé").ok, false);
  assert.equal(projectMilestones.validateSourceEntryId("-hist-v1d").ok, false);
  assert.equal(projectMilestones.validateSourceEntryId("hist-v1d-").ok, false);
  assert.equal(projectMilestones.validateSourceEntryId("hist--v1d").ok, false);
});

test("validateSourceEntryId : rejette une longueur hors [3,80], une chaine vide, un type non-string", () => {
  assert.equal(projectMilestones.validateSourceEntryId("ab").ok, false); // 2 chars
  assert.equal(projectMilestones.validateSourceEntryId("a".repeat(81)).ok, false); // 81 chars
  assert.equal(projectMilestones.validateSourceEntryId("").ok, false);
  assert.equal(projectMilestones.validateSourceEntryId(null).ok, false);
  assert.equal(projectMilestones.validateSourceEntryId(undefined).ok, false);
  assert.equal(projectMilestones.validateSourceEntryId(42).ok, false);
});

test("validateSourceEntryId : jamais de troncature silencieuse -- un id trop long est REJETE, jamais coupe", () => {
  const tooLong = "a".repeat(81);
  const result = projectMilestones.validateSourceEntryId(tooLong);
  assert.equal(result.ok, false);
  assert.equal(result.code, "SOURCE_ENTRY_ID_LENGTH");
});

// --- Determinisme de l'identite --------------------------------------------

test("computeImportedId : deterministe -- memes entrees -> meme id, appels repetes", () => {
  const id1 = projectMilestones.computeImportedId(PROJECT_A, "hist-v1d");
  const id2 = projectMilestones.computeImportedId(PROJECT_A, "hist-v1d");
  assert.equal(id1, id2);
  assert.match(id1, /^imp_[0-9a-f]{16}$/);
});

test("computeImportedId : meme commit, deux sourceEntryId distincts -> deux id distincts (le probleme resolu par FIX2)", () => {
  // Reproduit exactement le cas reel : 861af8f porte deux jalons distincts
  // (Verdicts structures + P0 stable) -- jamais une collision.
  const idA = projectMilestones.computeImportedId(PROJECT_A, "verdicts-structures");
  const idB = projectMilestones.computeImportedId(PROJECT_A, "p0-stable");
  assert.notEqual(idA, idB);
});

test("computeImportedId : isolation par projet -- meme sourceEntryId, projectId different -> id different", () => {
  const idA = projectMilestones.computeImportedId(PROJECT_A, "hist-v1d");
  const idB = projectMilestones.computeImportedId(PROJECT_B, "hist-v1d");
  assert.notEqual(idA, idB);
});

test("computeImportedId : reordonnancement des entrees -- l'id ne depend QUE de projectId+sourceEntryId, jamais d'une position", () => {
  // Aucune notion de "position"/"ordinal" n'existe dans la formule : la
  // preuve est simplement qu'appeler la fonction dans n'importe quel ordre,
  // avec les memes arguments, produit toujours le meme resultat.
  const batchOrderX = ["hist-v1b2b", "hist-v1c", "hist-v1d"].map((id) => projectMilestones.computeImportedId(PROJECT_A, id));
  const batchOrderY = ["hist-v1d", "hist-v1b2b", "hist-v1c"].map((id) => projectMilestones.computeImportedId(PROJECT_A, id));
  assert.equal(batchOrderX[0], batchOrderY[1]); // hist-v1b2b
  assert.equal(batchOrderX[1], batchOrderY[2]); // hist-v1c
  assert.equal(batchOrderX[2], batchOrderY[0]); // hist-v1d
});

test("computeImportedId : rejette un projectId/sourceEntryId mal forme (defaut de programmation de l'appelant)", () => {
  assert.throws(() => projectMilestones.computeImportedId("pas-hex", "hist-v1d"));
  assert.throws(() => projectMilestones.computeImportedId(PROJECT_A, "HIST-V1D"));
  assert.throws(() => projectMilestones.computeImportedId(PROJECT_A, ""));
});

test("computeManualId : format man_ + uuid, deux appels -> deux id distincts", () => {
  const id1 = projectMilestones.computeManualId();
  const id2 = projectMilestones.computeManualId();
  assert.match(id1, /^man_[0-9a-f-]{36}$/);
  assert.notEqual(id1, id2);
});

// --- validateImportBatch : duplicate sourceEntryId dans un batch ----------

test("validateImportBatch : batch valide -> ok:true, aucune erreur", () => {
  const batch = [rawEntry({ id: "hist-v1b2b", commit: "79e2589" }), rawEntry({ id: "hist-v1c", commit: "8088c32" })];
  const result = projectMilestones.validateImportBatch(batch);
  assert.equal(result.ok, true);
  assert.deepEqual(result.errors, []);
});

test("validateImportBatch : deux entrees du MEME batch avec le meme sourceEntryId -> rejet du batch ENTIER", () => {
  const batch = [rawEntry({ id: "hist-v1d" }), rawEntry({ id: "hist-v1d", title: "Autre titre" })];
  const result = projectMilestones.validateImportBatch(batch);
  assert.equal(result.ok, false);
  assert.ok(result.errors.some((e) => e.code === "DUPLICATE_SOURCE_ENTRY_ID"));
});

test("validateImportBatch : collecte TOUTES les erreurs, pas seulement la premiere", () => {
  const batch = [
    rawEntry({ id: "HIST-V1D" }), // format invalide
    rawEntry({ id: "hist-v1c", date: "pas-une-date" }), // date invalide
    rawEntry({ id: "hist-v1b2b" }), // valide
  ];
  const result = projectMilestones.validateImportBatch(batch);
  assert.equal(result.ok, false);
  assert.equal(result.errors.length, 2);
});

test("validateImportBatch : donnees invalides -> rejet explicite avec code, jamais une correction silencieuse", () => {
  const missingField = rawEntry({ title: "" });
  const result = projectMilestones.validateImportBatch([missingField]);
  assert.equal(result.ok, false);
  assert.equal(result.errors[0].code, "ENTRY_FIELD_REQUIRED");
});

test("validateImportBatch : rejette un batch qui n'est pas un tableau", () => {
  const result = projectMilestones.validateImportBatch("pas un tableau");
  assert.equal(result.ok, false);
  assert.equal(result.errors[0].code, "BATCH_NOT_AN_ARRAY");
});

// --- importMilestones : rejet atomique, aucune mutation partielle ---------

test("importMilestones : batch avec une entree invalide -> AUCUNE mutation (l'entree valide n'est pas non plus inseree)", () => {
  const batch = [rawEntry({ id: "hist-v1b2b" }), rawEntry({ id: "hist-v1c", date: "invalide" })];
  const result = projectMilestones.importMilestones([], PROJECT_A, batch, "2026-09-25T00:00:00.000Z");
  assert.equal(result.ok, false);
  // Aucune fonction de ce module n'a d'effet de bord sur un tableau externe
  // (toujours un nouveau tableau renvoye) -- la seule preuve pertinente ici
  // est que le RESULTAT ne contient aucun milestone.
  assert.equal("milestones" in result, false);
});

test("importMilestones : batch avec sourceEntryId duplique -> rejet total, aucune insertion partielle", () => {
  const batch = [rawEntry({ id: "hist-v1d" }), rawEntry({ id: "hist-v1d" })];
  const result = projectMilestones.importMilestones([], PROJECT_A, batch, "2026-09-25T00:00:00.000Z");
  assert.equal(result.ok, false);
});

test("importMilestones : rejette un projectId mal forme", () => {
  const result = projectMilestones.importMilestones([], "pas-un-projectId", [rawEntry()], "2026-09-25T00:00:00.000Z");
  assert.equal(result.ok, false);
  assert.equal(result.errors[0].code, "INVALID_PROJECT_ID");
});

// HIST-V2A-FIX1 : batch avec une entree valide + une entree a sourceEntryId
// INVALIDE (pas seulement une date invalide, voir la revue independante
// HIST-V2A section 9 -- c'est precisement ce cas qui echappait a la
// couverture precedente et qui aurait pu, sous une mauvaise implementation,
// faire planter importMilestones() par une exception au lieu de renvoyer
// proprement {ok:false}).
test("importMilestones : entree valide + entree a sourceEntryId invalide dans le meme batch -> ok:false, JAMAIS de throw, aucune mutation partielle, existants inchanges", () => {
  const existingId = projectMilestones.computeImportedId(PROJECT_A, "deja-present");
  const existing = [
    {
      id: existingId,
      sourceEntryId: "deja-present",
      projectId: PROJECT_A,
      date: "2026-09-01",
      time: null,
      category: "HISTORY",
      title: "Deja present",
      commit: null,
      description: "D",
      status: "S",
      source: "import:PROJECT_TIMELINE",
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: null,
    },
  ];
  const existingSnapshot = JSON.parse(JSON.stringify(existing));

  const batch = [rawEntry({ id: "hist-v1b2b" }), rawEntry({ id: "BAD_SOURCE_ENTRY_ID_FORMAT" })];

  let result;
  assert.doesNotThrow(() => {
    result = projectMilestones.importMilestones(existing, PROJECT_A, batch, "2026-09-25T00:00:00.000Z");
  }, "importMilestones ne doit jamais laisser une exception s'echapper pour une donnee externe invalide");

  assert.equal(result.ok, false);
  assert.equal("milestones" in result, false, "aucune mutation partielle : pas de resultat milestones sur un batch rejete");
  assert.deepEqual(existing, existingSnapshot, "le tableau existant fourni par l'appelant reste structurellement identique -- aucune mutation, meme partielle");
});

// HIST-V2A-FIX1 : buildMilestonesFromImportBatch() appelee DIRECTEMENT (en
// contournant importMilestones()/validateImportBatch()) doit desormais
// refuser explicitement une raw entry invalide, jamais construire un
// milestone avec des champs undefined (voir revue independante HIST-V2A,
// finding non-bloquant #2 -- ce test prouve que le trou est ferme).
test("buildMilestonesFromImportBatch : appelee directement avec une raw entry invalide -> leve une exception, ne construit RIEN silencieusement", () => {
  assert.throws(
    () => projectMilestones.buildMilestonesFromImportBatch([{ id: "hist-v1d" }], PROJECT_A, "2026-09-25T00:00:00.000Z"),
    /entree 0 invalide/
  );
});

test("buildMilestonesFromImportBatch : appelee directement, une entree valide suivie d'une invalide -> leve avant de renvoyer un tableau partiel", () => {
  const valid = rawEntry({ id: "hist-v1b2b" });
  const invalid = { id: "hist-v1c" }; // champs requis manquants
  assert.throws(() => projectMilestones.buildMilestonesFromImportBatch([valid, invalid], PROJECT_A, "2026-09-25T00:00:00.000Z"), /entree 1 invalide/);
});

test("buildMilestonesFromImportBatch : appelee directement avec un batch entierement valide continue de fonctionner normalement (comportement correct inchange)", () => {
  const built = projectMilestones.buildMilestonesFromImportBatch([rawEntry({ id: "hist-v1d" })], PROJECT_A, "2026-09-25T00:00:00.000Z");
  assert.equal(built.length, 1);
  assert.equal(built[0].title, "HIST-V1D");
  assert.equal(projectMilestones.validateMilestone(built[0]).ok, true);
});

// --- Import identique = no-op semantique / mise a jour de contenu ---------

test("importMilestones : premier import -> created, createdAt=now, updatedAt=null", () => {
  const now = "2026-09-25T00:00:00.000Z";
  const batch = [rawEntry({ id: "hist-v1d" })];
  const result = projectMilestones.importMilestones([], PROJECT_A, batch, now);
  assert.equal(result.ok, true);
  assert.equal(result.created.length, 1);
  assert.equal(result.updated.length, 0);
  assert.equal(result.unchanged.length, 0);
  const m = result.milestones[0];
  assert.equal(m.createdAt, now);
  assert.equal(m.updatedAt, null);
  assert.equal(m.sourceEntryId, "hist-v1d");
  assert.equal(m.id, projectMilestones.computeImportedId(PROJECT_A, "hist-v1d"));
});

test("importMilestones : reimport strictement identique -> no-op semantique (unchanged, createdAt/updatedAt intacts)", () => {
  const t1 = "2026-09-25T00:00:00.000Z";
  const t2 = "2026-09-26T00:00:00.000Z";
  const batch = [rawEntry({ id: "hist-v1d" })];
  const first = projectMilestones.importMilestones([], PROJECT_A, batch, t1);
  const second = projectMilestones.importMilestones(first.milestones, PROJECT_A, batch, t2);

  assert.equal(second.ok, true);
  assert.equal(second.created.length, 0);
  assert.equal(second.updated.length, 0);
  assert.equal(second.unchanged.length, 1);
  const m = second.milestones[0];
  assert.equal(m.createdAt, t1, "createdAt jamais touche par un reimport identique");
  assert.equal(m.updatedAt, null, "updatedAt reste null tant qu'aucun contenu n'a reellement change");
});

test("importMilestones : meme sourceEntryId, contenu modifie -> meme id, createdAt conserve, updatedAt actualise", () => {
  const t1 = "2026-09-25T00:00:00.000Z";
  const t2 = "2026-09-26T00:00:00.000Z";
  const first = projectMilestones.importMilestones([], PROJECT_A, [rawEntry({ id: "hist-v1d", title: "HIST-V1D" })], t1);
  const second = projectMilestones.importMilestones(
    first.milestones,
    PROJECT_A,
    [rawEntry({ id: "hist-v1d", title: "HIST-V1D (titre corrige)" })],
    t2
  );

  assert.equal(second.updated.length, 1);
  assert.equal(second.created.length, 0);
  assert.equal(second.unchanged.length, 0);
  const before = first.milestones[0];
  const after = second.milestones[0];
  assert.equal(after.id, before.id, "l'id ne change jamais pour une correction de contenu");
  assert.equal(after.createdAt, t1, "createdAt reste celui de la premiere insertion");
  assert.equal(after.updatedAt, t2, "updatedAt reflete la mise a jour reelle");
  assert.equal(after.title, "HIST-V1D (titre corrige)");
});

test("importMilestones : changement title/description/date/time -> id IDENTIQUE dans tous les cas", () => {
  const base = projectMilestones.importMilestones([], PROJECT_A, [rawEntry({ id: "hist-v1d" })], "2026-09-25T00:00:00.000Z");
  const baseId = base.milestones[0].id;

  const variants = [
    rawEntry({ id: "hist-v1d", title: "Titre different" }),
    rawEntry({ id: "hist-v1d", description: "Description differente" }),
    rawEntry({ id: "hist-v1d", date: "2026-09-25" }),
    rawEntry({ id: "hist-v1d", time: "23:59:59+03:00" }),
  ];
  for (const variant of variants) {
    const result = projectMilestones.importMilestones([], PROJECT_A, [variant], "2026-09-25T00:00:00.000Z");
    assert.equal(result.milestones[0].id, baseId);
  }
});

test("importMilestones : isolation stricte par projectId -- un import pour A n'affecte jamais les milestones de B", () => {
  const forA = projectMilestones.importMilestones([], PROJECT_A, [rawEntry({ id: "hist-v1d" })], "2026-09-25T00:00:00.000Z");
  const forB = projectMilestones.importMilestones(forA.milestones, PROJECT_B, [rawEntry({ id: "hist-v1d" })], "2026-09-25T00:00:00.000Z");

  assert.equal(forB.milestones.length, 2);
  const onlyA = projectMilestones.filterByProjectId(forB.milestones, PROJECT_A);
  const onlyB = projectMilestones.filterByProjectId(forB.milestones, PROJECT_B);
  assert.equal(onlyA.length, 1);
  assert.equal(onlyB.length, 1);
  assert.notEqual(onlyA[0].id, onlyB[0].id, "meme sourceEntryId, projet different -> id different, jamais confondus");
});

// --- Milestone manuel -------------------------------------------------------

test("createManualMilestone : source=manual, sourceEntryId=null, id prefixe man_", () => {
  const now = "2026-09-25T00:00:00.000Z";
  const m = projectMilestones.createManualMilestone(
    { projectId: PROJECT_A, date: "2026-09-25", category: "FEATURE", title: "Jalon manuel", description: "Ajoute a la main.", status: "MANUEL" },
    now
  );
  assert.equal(m.source, "manual");
  assert.equal(m.sourceEntryId, null);
  assert.match(m.id, /^man_/);
  assert.equal(m.createdAt, now);
  assert.equal(m.updatedAt, null);
  assert.equal(projectMilestones.validateMilestone(m).ok, true);
});

test("createManualMilestone : rejette des champs invalides (projectId mal forme)", () => {
  assert.throws(() =>
    projectMilestones.createManualMilestone(
      { projectId: "invalide", date: "2026-09-25", category: "FEATURE", title: "x", description: "x", status: "x" },
      "2026-09-25T00:00:00.000Z"
    )
  );
});

// --- validateMilestone : forme complete ------------------------------------

test("validateMilestone : accepte un enregistrement importe bien forme", () => {
  const result = projectMilestones.importMilestones([], PROJECT_A, [rawEntry({ id: "hist-v1d" })], "2026-09-25T00:00:00.000Z");
  assert.equal(projectMilestones.validateMilestone(result.milestones[0]).ok, true);
});

test("validateMilestone : rejette id incoherent avec projectId+sourceEntryId (falsification/corruption)", () => {
  const result = projectMilestones.importMilestones([], PROJECT_A, [rawEntry({ id: "hist-v1d" })], "2026-09-25T00:00:00.000Z");
  const tampered = { ...result.milestones[0], id: "imp_0000000000000000" };
  assert.equal(projectMilestones.validateMilestone(tampered).ok, false);
});

test("validateMilestone : rejette un objet non-objet, ou un champ requis absent", () => {
  assert.equal(projectMilestones.validateMilestone(null).ok, false);
  assert.equal(projectMilestones.validateMilestone("texte").ok, false);
  assert.equal(projectMilestones.validateMilestone([]).ok, false);
  assert.equal(projectMilestones.validateMilestone({}).ok, false);
});

// --- filterByProjectId / sortMilestones / dedupeMilestonesById ------------

test("filterByProjectId : tolerant -- ignore les entrees malformees sans planter", () => {
  const result = projectMilestones.filterByProjectId([null, "texte", { projectId: PROJECT_A, id: "x" }, { id: "y" }], PROJECT_A);
  assert.equal(result.length, 1);
  assert.equal(result[0].id, "x");
});

test("sortMilestones : tri chronologique par date puis time, independant de l'ordre d'insertion", () => {
  const unordered = [
    { id: "3", date: "2026-09-24", time: "21:23:02+03:00" },
    { id: "1", date: "2026-09-07", time: "10:15:44+03:00" },
    { id: "2", date: "2026-09-16", time: null },
  ];
  const sorted = projectMilestones.sortMilestones(unordered);
  assert.deepEqual(
    sorted.map((m) => m.id),
    ["1", "2", "3"]
  );
});

test("sortMilestones : ne mute jamais le tableau recu", () => {
  const input = [
    { id: "b", date: "2026-09-24" },
    { id: "a", date: "2026-09-07" },
  ];
  const copy = input.map((m) => ({ ...m }));
  projectMilestones.sortMilestones(input);
  assert.deepEqual(input, copy);
});

test("sortMilestones : date/time manquante ou malformee ne fait jamais planter le tri", () => {
  const input = [{ id: "a", date: "2026-09-24" }, { id: "b" }, { id: "c", date: null, time: 42 }];
  assert.doesNotThrow(() => projectMilestones.sortMilestones(input));
});

// HIST-V2B : tie-break explicite par id ASC quand date+time sont strictement
// identiques -- jamais un repli sur le tri stable du moteur (qui dependrait
// de l'ordre physique d'insertion). Le critere prouve ici : un MEME ensemble
// de milestones, fourni dans DEUX ordres physiques differents, doit produire
// EXACTEMENT le meme resultat trie (voir HIST-V2B FINAL DESIGN section 2).
test("sortMilestones : date+time identiques -> tie-break par id ASC", () => {
  const m1 = { id: "imp_bbbb000000000000", date: "2026-09-24", time: "21:23:02+03:00" };
  const m2 = { id: "imp_aaaa000000000000", date: "2026-09-24", time: "21:23:02+03:00" };
  const sorted = projectMilestones.sortMilestones([m1, m2]);
  assert.deepEqual(
    sorted.map((m) => m.id),
    ["imp_aaaa000000000000", "imp_bbbb000000000000"]
  );
});

test("sortMilestones : le resultat d'un MEME ensemble de milestones est identique quel que soit l'ordre physique d'insertion fourni", () => {
  const a = { id: "imp_aaaa000000000000", date: "2026-09-24", time: "21:23:02+03:00" };
  const b = { id: "imp_bbbb000000000000", date: "2026-09-24", time: "21:23:02+03:00" };
  const c = { id: "imp_cccc000000000000", date: "2026-09-24", time: "21:23:02+03:00" };

  const orderX = projectMilestones.sortMilestones([c, a, b]).map((m) => m.id);
  const orderY = projectMilestones.sortMilestones([b, c, a]).map((m) => m.id);
  const orderZ = projectMilestones.sortMilestones([a, b, c]).map((m) => m.id);

  assert.deepEqual(orderX, ["imp_aaaa000000000000", "imp_bbbb000000000000", "imp_cccc000000000000"]);
  assert.deepEqual(orderX, orderY);
  assert.deepEqual(orderX, orderZ);
});

test("sortMilestones : tie-break id ne fait jamais planter le tri si id est manquant/mal type", () => {
  const input = [
    { date: "2026-09-24", time: "21:23:02+03:00" }, // id absent
    { id: 42, date: "2026-09-24", time: "21:23:02+03:00" }, // id mal type
  ];
  assert.doesNotThrow(() => projectMilestones.sortMilestones(input));
});

test("dedupeMilestonesById : conserve la derniere occurrence par id, ignore les entrees malformees", () => {
  const input = [
    { id: "x", title: "ancienne version" },
    { id: "y", title: "unique" },
    { id: "x", title: "version la plus recente" },
    null,
    "texte",
  ];
  const result = projectMilestones.dedupeMilestonesById(input);
  assert.equal(result.length, 2);
  assert.equal(result.find((m) => m.id === "x").title, "version la plus recente");
});
