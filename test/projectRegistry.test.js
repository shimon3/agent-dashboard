// test/projectRegistry.test.js — HIST-V1A : tests unitaires PURS de
// orchestrator/projectRegistry.js. Aucun teamService, aucun server.js —
// uniquement le module lui-meme, contre de VRAIS dossiers temporaires
// (jamais un chemin fictif) pour que le comportement de fs.realpathSync
// (canonicalisation, resolution de lien symbolique) soit reellement exerce,
// pas suppose. Jamais un dossier reel de l'utilisateur.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");

const projectRegistry = require("../orchestrator/projectRegistry");

function tempDir(prefix = "hist-v1a-project-") {
  return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
}

// --- 1. Premiere ouverture --------------------------------------------------

test("1. la premiere ouverture d'un projet cree exactement un enregistrement, avec les 5 champs requis", () => {
  const dir = tempDir();
  const result = projectRegistry.registerProjectOpen([], dir, Date.parse("2026-01-01T10:00:00.000Z"));
  assert.equal(result.ok, true);
  assert.equal(result.projects.length, 1);
  const record = result.projects[0];
  assert.equal(record.projectId, result.projectId);
  assert.equal(record.path, dir);
  assert.equal(record.displayName, path.basename(dir));
  assert.equal(record.firstOpenedAt, "2026-01-01T10:00:00.000Z");
  assert.equal(record.lastOpenedAt, "2026-01-01T10:00:00.000Z");
});

// --- 2/3. Reouverture du MEME projet ----------------------------------------

test("2. reouvrir le meme projet conserve firstOpenedAt et met a jour lastOpenedAt, sans dupliquer l'enregistrement", () => {
  const dir = tempDir();
  const first = projectRegistry.registerProjectOpen([], dir, Date.parse("2026-01-01T10:00:00.000Z"));
  const second = projectRegistry.registerProjectOpen(first.projects, dir, Date.parse("2026-01-05T09:30:00.000Z"));

  assert.equal(second.ok, true);
  assert.equal(second.projectId, first.projectId, "le meme dossier doit toujours redonner le meme projectId");
  assert.equal(second.projects.length, 1, "reouvrir ne doit jamais creer un second enregistrement");
  const record = second.projects[0];
  assert.equal(record.firstOpenedAt, "2026-01-01T10:00:00.000Z", "firstOpenedAt ne doit JAMAIS etre reecrit");
  assert.equal(record.lastOpenedAt, "2026-01-05T09:30:00.000Z", "lastOpenedAt doit refleter la reouverture");
});

test("3. reouvrir plusieurs fois de suite continue de n'avoir qu'un seul enregistrement", () => {
  const dir = tempDir();
  let projects = [];
  let projectId = null;
  for (const iso of ["2026-01-01T10:00:00.000Z", "2026-01-02T10:00:00.000Z", "2026-01-03T10:00:00.000Z"]) {
    const result = projectRegistry.registerProjectOpen(projects, dir, Date.parse(iso));
    projects = result.projects;
    projectId = result.projectId;
  }
  assert.equal(projects.length, 1);
  assert.equal(projects[0].projectId, projectId);
  assert.equal(projects[0].firstOpenedAt, "2026-01-01T10:00:00.000Z");
  assert.equal(projects[0].lastOpenedAt, "2026-01-03T10:00:00.000Z");
});

// --- 4. Chemins canoniquement equivalents -----------------------------------

test("4. un chemin avec un slash final equivalent ne cree jamais un second enregistrement", () => {
  const dir = tempDir();
  const withTrailingSep = dir.endsWith(path.sep) ? dir : dir + path.sep;
  const first = projectRegistry.registerProjectOpen([], dir, Date.now());
  const second = projectRegistry.registerProjectOpen(first.projects, withTrailingSep, Date.now());
  assert.equal(second.ok, true);
  assert.equal(second.projectId, first.projectId);
  assert.equal(second.projects.length, 1, "un slash final ne doit jamais etre traite comme un projet different");
});

// --- 5. Deux projets differents restent separes -----------------------------

test("5. deux dossiers reellement differents restent deux enregistrements distincts", () => {
  const dirA = tempDir("hist-v1a-project-a-");
  const dirB = tempDir("hist-v1a-project-b-");
  const afterA = projectRegistry.registerProjectOpen([], dirA, Date.now());
  const afterB = projectRegistry.registerProjectOpen(afterA.projects, dirB, Date.now());

  assert.equal(afterB.projects.length, 2);
  assert.notEqual(afterA.projectId, afterB.projectId);
  const paths = afterB.projects.map((p) => p.path).sort();
  assert.deepEqual(paths, [dirA, dirB].sort());
});

// --- Chemin invalide/introuvable : jamais un projet devine ------------------

test("un dossier introuvable n'enregistre rien (jamais un projet devine pour un chemin non resolu)", () => {
  const bogus = path.join(os.tmpdir(), "hist-v1a-does-not-exist-" + Date.now());
  const result = projectRegistry.registerProjectOpen([], bogus, Date.now());
  assert.equal(result.ok, false);
  assert.ok(result.code);
});

// --- 8 (partiel). Dossier deplace/supprime : jamais supprime/reassigne -----

test("isProjectReachable : un dossier existant reste reachable ; un dossier supprime depuis devient non-reachable SANS jamais etre supprime de l'enregistrement", () => {
  const dir = tempDir();
  const registered = projectRegistry.registerProjectOpen([], dir, Date.now());
  const record = registered.projects[0];
  assert.equal(projectRegistry.isProjectReachable(record), true);

  fs.rmSync(dir, { recursive: true, force: true });
  assert.equal(projectRegistry.isProjectReachable(record), false, "un dossier supprime doit etre detecte comme non-reachable");
  // isProjectReachable est une fonction de LECTURE pure : l'enregistrement
  // source, lui, n'a jamais ete touche par cet appel.
  assert.deepEqual(registered.projects[0], record);
});

test("findProject retrouve un enregistrement existant par projectId, renvoie null pour un id inconnu", () => {
  const dir = tempDir();
  const result = projectRegistry.registerProjectOpen([], dir, Date.now());
  const found = projectRegistry.findProject(result.projects, result.projectId);
  assert.deepEqual(found, result.projects[0]);
  assert.equal(projectRegistry.findProject(result.projects, "inconnu"), null);
});

// --- HIST-V2C : isProjectKnown -- meme regle conceptuelle que
// teamService.js:isKnownProject (state.projects[] OU state.runs[], JAMAIS
// projectMilestones[]), reimplementee ici comme fonction PURE et exportee
// pour reutilisation hors de TeamService (voir scripts/import-project-milestones.js
// et HIST-V2C DESIGN FIX1 section 1). ---------------------------------------

const PROJECT_A = "a".repeat(16);

test("isProjectKnown : connu via state.projects[] -> true", () => {
  const state = { projects: [{ projectId: PROJECT_A, path: "x", displayName: "x", firstOpenedAt: "t", lastOpenedAt: "t" }], runs: [] };
  assert.equal(projectRegistry.isProjectKnown(state, PROJECT_A), true);
});

test("isProjectKnown : connu UNIQUEMENT via state.runs[] (jamais dans projects[]) -> true", () => {
  const state = { projects: [], runs: [{ id: "r1", projectId: PROJECT_A, status: "done" }] };
  assert.equal(projectRegistry.isProjectKnown(state, PROJECT_A), true);
});

test("isProjectKnown : inconnu partout -> false", () => {
  const state = { projects: [], runs: [] };
  assert.equal(projectRegistry.isProjectKnown(state, PROJECT_A), false);
});

test("isProjectKnown : n'accede JAMAIS a state.projectMilestones -- meme presente pour ce projectId, reste false", () => {
  const state = {
    projects: [],
    runs: [],
    projectMilestones: [{ id: "imp_x", projectId: PROJECT_A, sourceEntryId: "x" }],
  };
  assert.equal(
    projectRegistry.isProjectKnown(state, PROJECT_A),
    false,
    "projectMilestones[] ne doit jamais pouvoir, a lui seul, rendre un projectId connu"
  );
});

test("isProjectKnown : state.runs absent/mal forme ne fait jamais planter (repli sur projects[] uniquement)", () => {
  assert.equal(projectRegistry.isProjectKnown({ projects: [] }, PROJECT_A), false);
  assert.equal(projectRegistry.isProjectKnown({ projects: [], runs: null }, PROJECT_A), false);
  assert.equal(projectRegistry.isProjectKnown({ projects: [], runs: "pas un tableau" }, PROJECT_A), false);
});
