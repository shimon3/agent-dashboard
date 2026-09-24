const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const { defaultState, sanitizeState, saveState, loadState, sanitizeRetention, CURRENT_SCHEMA_VERSION } = require("../orchestrator/persistence");

// Jamais le vrai ~/.agent-dashboard/orchestrator-state.json dans les tests :
// un fichier temporaire dedie par test, nettoye juste apres.
function tempFile() {
  return path.join(os.tmpdir(), `agent-dashboard-test-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.json`);
}

function cleanup(file) {
  for (const candidate of [file, ...fs.readdirSync(path.dirname(file))
    .filter((f) => f.startsWith(path.basename(file)))
    .map((f) => path.join(path.dirname(file), f))]) {
    try {
      fs.unlinkSync(candidate);
    } catch {}
  }
}

test("saveState puis loadState fait un aller-retour fidele", () => {
  const file = tempFile();
  try {
    const state = { ...defaultState(), agents: [{ id: "a1" }], tasks: [{ id: "t1" }] };
    saveState(state, file);
    const { state: loaded, recovered } = loadState(file);
    assert.equal(recovered, false);
    assert.deepEqual(loaded.agents, [{ id: "a1" }]);
    assert.deepEqual(loaded.tasks, [{ id: "t1" }]);
    assert.deepEqual(loaded.decisions, []);
  } finally {
    cleanup(file);
  }
});

test("loadState sur un fichier absent renvoie l'etat par defaut sans le marquer corrompu", () => {
  const file = tempFile();
  const { state, recovered, corruptPath } = loadState(file);
  assert.deepEqual(state, defaultState());
  assert.equal(recovered, false);
  assert.equal(corruptPath, null);
});

test("loadState met de cote un fichier JSON invalide au lieu de l'ecraser silencieusement", () => {
  const file = tempFile();
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, "{ ceci n'est pas du json valide", "utf8");
    const { state, recovered, corruptPath } = loadState(file);
    assert.equal(recovered, true);
    assert.deepEqual(state, defaultState());
    assert.ok(corruptPath);
    assert.equal(fs.existsSync(corruptPath), true); // le contenu original est preserve a cote
    assert.equal(fs.existsSync(file), false); // plus la, pour ne pas etre reconsomme tel quel
  } finally {
    cleanup(file);
  }
});

test("loadState traite un JSON valide mais de mauvaise forme (tableau) comme corrompu", () => {
  const file = tempFile();
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify([1, 2, 3]), "utf8");
    const { state, recovered, corruptPath } = loadState(file);
    assert.equal(recovered, true);
    assert.deepEqual(state, defaultState());
    assert.ok(corruptPath);
  } finally {
    cleanup(file);
  }
});

test("loadState comble les champs manquants d'un etat partiel SANS le traiter comme corrompu", () => {
  const file = tempFile();
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ agents: [{ id: "a1" }] }), "utf8");
    const { state, recovered, corruptPath } = loadState(file);
    assert.equal(recovered, false); // pas une corruption, juste un ancien format partiel
    assert.equal(corruptPath, null);
    assert.deepEqual(state.agents, [{ id: "a1" }]);
    assert.deepEqual(state.tasks, []); // comble par defaut
  } finally {
    cleanup(file);
  }
});

test("sanitizeState assainit un champ du mauvais type sans planter", () => {
  const sanitized = sanitizeState({ agents: "oups", tasks: [{ id: "t1" }] });
  assert.deepEqual(sanitized.agents, []);
  assert.deepEqual(sanitized.tasks, [{ id: "t1" }]);
});

test("sanitizeState renvoie null pour une racine qui n'est pas un objet", () => {
  assert.equal(sanitizeState([1, 2, 3]), null);
  assert.equal(sanitizeState("texte"), null);
  assert.equal(sanitizeState(null), null);
});

test("un crash simule entre l'ecriture du temporaire et le rename ne corrompt jamais le fichier existant", () => {
  const file = tempFile();
  try {
    saveState({ ...defaultState(), agents: [{ id: "avant" }] }, file);
    // Simule une ecriture avortee : le fichier temporaire existe, mais le
    // rename n'a jamais eu lieu (equivalent d'un crash pile a ce moment-la).
    const dir = path.dirname(file);
    const abortedTmp = path.join(dir, `.${path.basename(file)}.tmp-simulated`);
    fs.writeFileSync(abortedTmp, "{ incomplet", "utf8");

    const { state, recovered } = loadState(file);
    assert.equal(recovered, false);
    assert.deepEqual(state.agents, [{ id: "avant" }]); // l'ancien contenu est toujours intact
  } finally {
    cleanup(file);
  }
});

// --- HIST-V1B2B : decisionsRetention (V2 active en production) -------------

test("HIST-V1B2B : CURRENT_SCHEMA_VERSION === 2 (autorite unique, voir aussi stateValidator)", () => {
  assert.equal(CURRENT_SCHEMA_VERSION, 2);
});

test("HIST-V1B2B : defaultState() est V2 des la premiere installation, avec la forme decisionsRetention approuvee", () => {
  const state = defaultState();
  assert.equal(state.schemaVersion, 2);
  assert.deepEqual(state.decisionsRetention, { perProject: {}, system: { evictedCount: 0 } });
});

test("sanitizeRetention : forme valide preservee telle quelle", () => {
  const input = { perProject: { proj1: { evictedCount: 5 }, proj2: { evictedCount: 0 } }, system: { evictedCount: 12 } };
  assert.deepEqual(sanitizeRetention(input), input);
});

test("sanitizeRetention : forme manquante/mal formee retombe sur des compteurs a zero, jamais une exception", () => {
  const empty = { perProject: {}, system: { evictedCount: 0 } };
  assert.deepEqual(sanitizeRetention(undefined), empty);
  assert.deepEqual(sanitizeRetention(null), empty);
  assert.deepEqual(sanitizeRetention("pas un objet"), empty);
  assert.deepEqual(sanitizeRetention([1, 2, 3]), empty);
  assert.deepEqual(sanitizeRetention({}), empty);
});

test("sanitizeRetention : un compteur de projet mal forme ne detruit jamais les compteurs valides des autres projets", () => {
  const sanitized = sanitizeRetention({
    perProject: {
      bon: { evictedCount: 3 },
      negatif: { evictedCount: -1 },
      texte: { evictedCount: "oups" },
      manquant: {},
    },
    system: { evictedCount: 7 },
  });
  assert.deepEqual(sanitized, {
    perProject: {
      bon: { evictedCount: 3 },
      negatif: { evictedCount: 0 },
      texte: { evictedCount: 0 },
      manquant: { evictedCount: 0 },
    },
    system: { evictedCount: 7 },
  });
});

test("sanitizeRetention : compteur systeme negatif/non entier est remis a zero", () => {
  assert.deepEqual(sanitizeRetention({ system: { evictedCount: -3 } }), { perProject: {}, system: { evictedCount: 0 } });
  assert.deepEqual(sanitizeRetention({ system: { evictedCount: 1.5 } }), { perProject: {}, system: { evictedCount: 0 } });
  assert.deepEqual(sanitizeRetention({ system: { evictedCount: "oups" } }), { perProject: {}, system: { evictedCount: 0 } });
});

test("sanitizeState : decisionsRetention deja present dans le fichier est preserve/assaini (round-trip)", () => {
  const parsed = { decisions: [], decisionsRetention: { perProject: { p1: { evictedCount: 4 } }, system: { evictedCount: 1 } } };
  const sanitized = sanitizeState(parsed);
  assert.deepEqual(sanitized.decisionsRetention, { perProject: { p1: { evictedCount: 4 } }, system: { evictedCount: 1 } });
});

test("sanitizeState : decisionsRetention ABSENT du fichier reste absent du resultat (jamais synthetise pour un vrai fichier V1)", () => {
  const sanitized = sanitizeState({ agents: [] });
  assert.equal("decisionsRetention" in sanitized, false);
});

test("HIST-V1B2B : un aller-retour save/load d'un VRAI etat V1 (anterieur a B2B, construit explicitement) ne gagne jamais de decisionsRetention", () => {
  const file = tempFile();
  try {
    // Construit a la main (jamais via defaultState(), qui est desormais V2)
    // exactement la forme qu'un fichier ecrit par du code anterieur a B2B
    // aurait reellement : schemaVersion 1, aucune trace de decisionsRetention.
    const legacyV1State = { schemaVersion: 1, projects: [], agents: [{ id: "a1" }], tasks: [], runs: [], reviews: [], decisions: [] };
    saveState(legacyV1State, file);
    const { state } = loadState(file);
    assert.equal("decisionsRetention" in state, false, "un vrai fichier V1 ne doit jamais gagner decisionsRetention hors migration explicite");
    assert.equal(state.schemaVersion, 1, "sanitizeState ne bumpe jamais schemaVersion lui-meme -- seul migrateToV2 le fait");
  } finally {
    cleanup(file);
  }
});

// --- HIST-V2A : projectMilestones[] (membre de COLLECTIONS, AUCUN bump de
// schemaVersion -- voir orchestrator/persistence.js, commentaire au-dessus
// de COLLECTIONS : contrairement a decisionsRetention, cet ajout ne
// transforme jamais de donnee preexistante) ---------------------------------

test("HIST-V2A : defaultState() porte projectMilestones: [] sans toucher CURRENT_SCHEMA_VERSION", () => {
  const state = defaultState();
  assert.deepEqual(state.projectMilestones, []);
  assert.equal(state.schemaVersion, CURRENT_SCHEMA_VERSION);
});

test("HIST-V2A : sanitizeState comble projectMilestones absent par [] pour un etat SCHEMA V2 existant", () => {
  const sanitized = sanitizeState({ schemaVersion: 2, agents: [{ id: "a1" }] });
  assert.deepEqual(sanitized.projectMilestones, []);
});

test("HIST-V2A : sanitizeState comble projectMilestones absent par [] pour un VRAI etat V1 (anterieur a toute notion de milestones), SANS bump de schemaVersion", () => {
  const legacyV1State = { schemaVersion: 1, projects: [], agents: [], tasks: [], runs: [], reviews: [], decisions: [] };
  const sanitized = sanitizeState(legacyV1State);
  assert.deepEqual(sanitized.projectMilestones, []);
  assert.equal(sanitized.schemaVersion, 1, "aucun bump : cet ajout ne necessite aucune migration, contrairement a decisionsRetention/B2B");
});

test("HIST-V2A : sanitizeState comble projectMilestones absent par [] pour un etat SANS schemaVersion du tout (fichier tres ancien)", () => {
  const sanitized = sanitizeState({ agents: [] });
  assert.deepEqual(sanitized.projectMilestones, []);
  assert.equal(sanitized.schemaVersion, 0);
});

test("HIST-V2A : un champ projectMilestones du mauvais type est assaini vers [] sans planter, sans detruire le reste de l'etat", () => {
  const sanitized = sanitizeState({ agents: [{ id: "a1" }], projectMilestones: "oups" });
  assert.deepEqual(sanitized.projectMilestones, []);
  assert.deepEqual(sanitized.agents, [{ id: "a1" }]);
});

test("HIST-V2A : sanitizeState preserve projectMilestones deja bien forme (round-trip)", () => {
  const milestone = {
    id: "imp_0123456789abcdef",
    sourceEntryId: "hist-v1d",
    projectId: "a".repeat(16),
    date: "2026-09-24",
    time: "21:23:02+03:00",
    category: "HISTORY",
    title: "HIST-V1D",
    commit: "685d0d6",
    description: "Ajout de l'interface Timeline.",
    status: "CONFIRMÉ PAR GIT",
    source: "import:PROJECT_TIMELINE",
    createdAt: "2026-09-25T00:00:00.000Z",
    updatedAt: null,
  };
  const sanitized = sanitizeState({ agents: [], projectMilestones: [milestone] });
  assert.deepEqual(sanitized.projectMilestones, [milestone]);
});

test("HIST-V2A : saveState puis loadState fait un aller-retour fidele pour projectMilestones", () => {
  const file = tempFile();
  try {
    const milestone = {
      id: "man_11111111-1111-1111-1111-111111111111",
      sourceEntryId: null,
      projectId: "b".repeat(16),
      date: "2026-09-25",
      time: null,
      category: "FEATURE",
      title: "Jalon manuel",
      commit: null,
      description: "Ajoute a la main.",
      status: "MANUEL",
      source: "manual",
      createdAt: "2026-09-25T00:00:00.000Z",
      updatedAt: null,
    };
    const state = { ...defaultState(), projectMilestones: [milestone] };
    saveState(state, file);
    const { state: loaded } = loadState(file);
    assert.deepEqual(loaded.projectMilestones, [milestone]);
  } finally {
    cleanup(file);
  }
});

test("HIST-V2A : un aller-retour save/load d'un VRAI etat V1 (jamais projectMilestones) obtient [] au chargement, jamais une exception", () => {
  const file = tempFile();
  try {
    const legacyV1State = { schemaVersion: 1, projects: [], agents: [{ id: "a1" }], tasks: [], runs: [], reviews: [], decisions: [] };
    saveState(legacyV1State, file);
    const { state } = loadState(file);
    assert.deepEqual(state.projectMilestones, []);
    assert.equal(state.schemaVersion, 1);
  } finally {
    cleanup(file);
  }
});
