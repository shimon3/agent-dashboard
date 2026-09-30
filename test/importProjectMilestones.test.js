// test/importProjectMilestones.test.js — HIST-V2C : tests de
// scripts/import-project-milestones.js. Deux familles de tests :
//  - le coeur PUR (computeImportPlan/validateCanonicalDataset), rapide, en
//    memoire, aucune I/O ;
//  - le CLI mince (main()), qui fait de la VRAIE I/O disque mais UNIQUEMENT
//    contre des fichiers temporaires dedies -- jamais le vrai
//    ~/.agent-dashboard/orchestrator-state.json ni le vrai
//    docs/history/PROJECT_TIMELINE.json/.md (chemins toujours passes
//    explicitement via --json-path/--state-file/--md-path). main() ne fait
//    jamais process.exit() (seulement process.exitCode = ...), donc
//    appelable directement en-process ici, sans spawn.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");

const importTool = require("../scripts/import-project-milestones");
const projectMilestones = require("../orchestrator/projectMilestones");
const projectRegistry = require("../orchestrator/projectRegistry");
const projectContext = require("../orchestrator/projectContext");
const persistence = require("../orchestrator/persistence");
const decisions = require("../orchestrator/decisions");
const fileLocks = require("../orchestrator/fileLocks");
const { createTeamService } = require("../orchestrator/teamService");

const REAL_DATASET = require("../docs/history/PROJECT_TIMELINE.json");
const PROJECT_A = "a".repeat(16);
const PROJECT_B = "b".repeat(16);

function tempDir(prefix = "hist-v2c-") {
  return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
}

function tempFilePath(name) {
  return path.join(os.tmpdir(), `hist-v2c-${name}-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`);
}

function emptyState(overrides = {}) {
  return {
    schemaVersion: 2,
    decisionsRetention: { perProject: {}, system: { evictedCount: 0 } },
    projects: [],
    agents: [],
    tasks: [],
    runs: [],
    reviews: [],
    decisions: [],
    projectMilestones: [],
    ...overrides,
  };
}

function baseDeps(stateFile, projectDir) {
  return {
    getProjectDir: () => projectDir || tempDir(),
    detectAuthError: () => null,
    checkClaudeAuth: async () => ({ connected: true }),
    checkCodexAuth: async () => ({ connected: true }),
    busy: { claude: false, codex: false },
    stopRequested: { claude: false, codex: false },
    broadcast: () => {},
    logDebug: () => {},
    stateFile,
    dispatcherRetryIntervalMs: 10,
  };
}

test.beforeEach(() => {
  decisions.clearAll();
  fileLocks.clearAll();
});

// =========================================================================
// 1-3 : dataset reel = exactement 49 entrees, 49 sourceEntryId, unicite
// =========================================================================

test("1. le dataset reel contient exactement 49 entrees", () => {
  assert.equal(REAL_DATASET.length, 49);
});

test("2. les 49 entrees reelles portent chacune un sourceEntryId valide (regex/longueur)", () => {
  for (const e of REAL_DATASET) {
    const check = projectMilestones.validateSourceEntryId(e.id);
    assert.equal(check.ok, true, `id "${e.id}" doit etre valide : ${check.message || ""}`);
  }
});

test("3. les 49 sourceEntryId reels sont strictement uniques", () => {
  const ids = REAL_DATASET.map((e) => e.id);
  assert.equal(new Set(ids).size, ids.length);
});

test("le dataset reel passe integralement validateCanonicalDataset (compte + contrat commit/status + primitives V2A)", () => {
  const check = importTool.validateCanonicalDataset(REAL_DATASET);
  assert.equal(check.ok, true, check.ok ? "" : JSON.stringify(check.errors, null, 2));
});

// =========================================================================
// 4-6 : import complet, reimport identique, correction d'une entree
// =========================================================================

test("4. import complet du dataset reel sur un etat vide -> 49 created, 0 updated, 0 unchanged", () => {
  const state = emptyState({ runs: [{ id: "r1", projectId: PROJECT_A, status: "done" }] });
  const plan = importTool.computeImportPlan({ rawEntries: REAL_DATASET, projectId: PROJECT_A, state, now: "2026-01-01T00:00:00.000Z" });
  assert.equal(plan.ok, true);
  assert.equal(plan.created.length, 49);
  assert.equal(plan.updated.length, 0);
  assert.equal(plan.unchanged.length, 0);
  assert.equal(plan.milestones.length, 49);
});

test("5. reimport identique une deuxieme fois -> 49 unchanged, aucun created/updated", () => {
  const state = emptyState({ runs: [{ id: "r1", projectId: PROJECT_A, status: "done" }] });
  const first = importTool.computeImportPlan({ rawEntries: REAL_DATASET, projectId: PROJECT_A, state, now: "2026-01-01T00:00:00.000Z" });
  const stateAfterFirst = { ...state, projectMilestones: first.milestones };
  const second = importTool.computeImportPlan({
    rawEntries: REAL_DATASET,
    projectId: PROJECT_A,
    state: stateAfterFirst,
    now: "2026-01-02T00:00:00.000Z",
  });
  assert.equal(second.ok, true);
  assert.equal(second.created.length, 0);
  assert.equal(second.updated.length, 0);
  assert.equal(second.unchanged.length, 49);
  assert.deepEqual(second.milestones, first.milestones, "aucune reecriture inutile : le tableau resultant reste identique");
});

test("6. correction d'une entree (titre) -> meme id, meme createdAt, exactement 1 updated", () => {
  const state = emptyState({ runs: [{ id: "r1", projectId: PROJECT_A, status: "done" }] });
  const t1 = "2026-01-01T00:00:00.000Z";
  const t2 = "2026-01-02T00:00:00.000Z";
  const first = importTool.computeImportPlan({ rawEntries: REAL_DATASET, projectId: PROJECT_A, state, now: t1 });
  const stateAfterFirst = { ...state, projectMilestones: first.milestones };

  const corrected = REAL_DATASET.map((e) => (e.id === "hist-v1d" ? { ...e, title: "HIST-V1D (titre corrige)" } : e));
  const second = importTool.computeImportPlan({ rawEntries: corrected, projectId: PROJECT_A, state: stateAfterFirst, now: t2 });

  assert.equal(second.ok, true);
  assert.equal(second.updated.length, 1);
  assert.equal(second.created.length, 0);
  assert.equal(second.unchanged.length, 48);

  const before = first.milestones.find((m) => m.sourceEntryId === "hist-v1d");
  const after = second.milestones.find((m) => m.sourceEntryId === "hist-v1d");
  assert.equal(after.id, before.id, "l'id ne change jamais pour une correction de contenu");
  assert.equal(after.createdAt, t1, "createdAt reste celui de la premiere insertion");
  assert.equal(after.updatedAt, t2);
  assert.equal(after.title, "HIST-V1D (titre corrige)");
});

// =========================================================================
// 7 : batch invalide -> aucune mutation
// =========================================================================

test("7. une entree canonique invalide -> plan.ok=false, aucune mutation calculee", () => {
  const state = emptyState({ runs: [{ id: "r1", projectId: PROJECT_A, status: "done" }] });
  const corrupted = REAL_DATASET.map((e, i) => (i === 10 ? { ...e, title: "" } : e));
  const plan = importTool.computeImportPlan({ rawEntries: corrupted, projectId: PROJECT_A, state, now: "2026-01-01T00:00:00.000Z" });
  assert.equal(plan.ok, false);
  assert.equal(plan.stage, "dataset_validation");
  assert.equal("milestones" in plan, false);
});

test("7bis. contrat commit/status viole (CONFIRMÉ PAR GIT sans commit valide) -> rejet explicite", () => {
  const state = emptyState({ runs: [{ id: "r1", projectId: PROJECT_A, status: "done" }] });
  const corrupted = REAL_DATASET.map((e, i) => (i === 0 ? { ...e, commit: null } : e));
  const plan = importTool.computeImportPlan({ rawEntries: corrupted, projectId: PROJECT_A, state, now: "2026-01-01T00:00:00.000Z" });
  assert.equal(plan.ok, false);
  assert.ok(plan.errors.some((err) => err.code === "DATASET_INVALID_COMMIT_FOR_STATUS"));
});

test("7ter. nombre d'entrees different de 49 -> rejet explicite", () => {
  const state = emptyState({ runs: [{ id: "r1", projectId: PROJECT_A, status: "done" }] });
  const truncated = REAL_DATASET.slice(0, 48);
  const plan = importTool.computeImportPlan({ rawEntries: truncated, projectId: PROJECT_A, state, now: "2026-01-01T00:00:00.000Z" });
  assert.equal(plan.ok, false);
  assert.ok(plan.errors.some((err) => err.code === "DATASET_WRONG_COUNT"));
});

// =========================================================================
// 8-11 : autorite/resolution du projet
// =========================================================================

test("8. projet inconnu -> main() met exitCode non-zero, le fichier d'etat REEL reste byte-identique", () => {
  const stateFile = tempFilePath("state");
  const jsonPath = tempFilePath("json") + ".json";
  const mdPath = tempFilePath("md") + ".md";
  const dir = tempDir();

  persistence.saveState(emptyState(), stateFile); // projet PAS enregistre
  fs.writeFileSync(jsonPath, JSON.stringify(REAL_DATASET), "utf8");
  const before = fs.readFileSync(stateFile, "utf8");

  const savedExitCode = process.exitCode;
  process.exitCode = undefined;
  importTool.main(["--dir", dir, "--json-path", jsonPath, "--state-file", stateFile, "--md-path", mdPath]);
  const observedExitCode = process.exitCode;
  process.exitCode = savedExitCode;

  assert.notEqual(observedExitCode, 0);
  assert.ok(observedExitCode, "exitCode doit etre truthy/non-zero");
  const after = fs.readFileSync(stateFile, "utf8");
  assert.equal(before, after, "le fichier d'etat doit rester BYTE-IDENTIQUE");
  assert.equal(fs.existsSync(mdPath), false, "le Markdown ne doit pas non plus etre ecrit");
});

test("9. projet connu via state.projects[] -> plan accepte", () => {
  const dir = tempDir();
  const projectId = projectContext.computeProjectId(dir);
  const state = emptyState({ projects: [{ projectId, path: dir, displayName: "x", firstOpenedAt: "t", lastOpenedAt: "t" }] });
  const plan = importTool.computeImportPlan({ rawEntries: REAL_DATASET, projectId, state, now: "2026-01-01T00:00:00.000Z" });
  assert.equal(plan.ok, true);
  assert.equal(plan.knownViaRegistry, true);
});

test("10. projet connu UNIQUEMENT via state.runs[] -> plan accepte (meme autorite que V2B)", () => {
  const state = emptyState({ runs: [{ id: "r1", projectId: PROJECT_A, status: "done" }] });
  const plan = importTool.computeImportPlan({ rawEntries: REAL_DATASET, projectId: PROJECT_A, state, now: "2026-01-01T00:00:00.000Z" });
  assert.equal(plan.ok, true);
  assert.equal(plan.knownViaRegistry, false, "connu via runs[] uniquement -- l'avertissement registry doit se declencher");
});

test("11. projectMilestones[] deja peuple pour ce projet NE le rend PAS connu a lui seul", () => {
  const existingMilestone = projectMilestones.importMilestones([], PROJECT_A, [REAL_DATASET[0]], "2026-01-01T00:00:00.000Z").milestones;
  const state = emptyState({ projectMilestones: existingMilestone }); // AUCUN projects[]/runs[] pour PROJECT_A
  const plan = importTool.computeImportPlan({ rawEntries: REAL_DATASET, projectId: PROJECT_A, state, now: "2026-01-02T00:00:00.000Z" });
  assert.equal(plan.ok, false);
  assert.equal(plan.stage, "project_unknown");
});

// =========================================================================
// 12-14 : isolation, milestone manuel, suppression canonique (upsert-only)
// =========================================================================

test("12. isolation A/B -- import pour A n'affecte jamais les milestones de B", () => {
  const existingForB = projectMilestones.importMilestones([], PROJECT_B, [REAL_DATASET[0]], "2026-01-01T00:00:00.000Z").milestones;
  const state = emptyState({
    runs: [
      { id: "ra", projectId: PROJECT_A, status: "done" },
      { id: "rb", projectId: PROJECT_B, status: "done" },
    ],
    projectMilestones: existingForB,
  });
  const plan = importTool.computeImportPlan({ rawEntries: REAL_DATASET, projectId: PROJECT_A, state, now: "2026-01-02T00:00:00.000Z" });
  assert.equal(plan.ok, true);
  const bMilestones = plan.milestones.filter((m) => m.projectId === PROJECT_B);
  assert.deepEqual(bMilestones, existingForB, "les milestones de B restent structurellement intacts");
});

test("13. un milestone source:manual preexistant reste intact apres un import reel du meme projet", () => {
  const manual = projectMilestones.createManualMilestone(
    { projectId: PROJECT_A, date: "2026-09-25", category: "FEATURE", title: "Jalon manuel", description: "D", status: "MANUEL" },
    "2026-01-01T00:00:00.000Z"
  );
  const state = emptyState({ runs: [{ id: "ra", projectId: PROJECT_A, status: "done" }], projectMilestones: [manual] });
  const plan = importTool.computeImportPlan({ rawEntries: REAL_DATASET, projectId: PROJECT_A, state, now: "2026-01-02T00:00:00.000Z" });
  assert.equal(plan.ok, true);
  const survivor = plan.milestones.find((m) => m.id === manual.id);
  assert.deepEqual(survivor, manual, "le milestone manuel doit survivre STRUCTURELLEMENT identique");
});

// HIST-V2C-FIX1 : ce test passe reellement par computeImportPlan() -- pas
// par la primitive V2A sous-jacente prise isolement (voir la revue
// independante HIST-V2C section 15, mutation 7 : un prune introduit dans
// l'orchestration du SCRIPT lui-meme n'etait detecte par AUCUN test, puisque
// l'ancienne version de ce test appelait projectMilestones.importMilestones()
// directement, contournant entierement computeImportPlan(). Pour rester
// compatible avec le garde-fou "exactement N entrees" (N = EXPECTED_ENTRY_COUNT,
// specifique a ce dataset canonique, impose par validateCanonicalDataset), le
// second batch retire une entree existante ET en ajoute une nouvelle
// synthetique -- un dataset toujours valide a N entrees, qui exerce a la fois
// la disparition et l'arrivee d'un sourceEntryId a travers le VRAI chemin de
// code du script. N = 49 depuis l'ajout de hist-v2c/hist-v2d (2026-09-30).
test("14. computeImportPlan() reel : une entree disparue reste presente (upsert-only), une entree nouvelle est ajoutee, un milestone manuel reste intact", () => {
  const t1 = "2026-01-01T00:00:00.000Z";
  const t2 = "2026-01-02T00:00:00.000Z";

  const manual = projectMilestones.createManualMilestone(
    { projectId: PROJECT_A, date: "2026-09-25", category: "FEATURE", title: "Jalon manuel preexistant", description: "D", status: "MANUEL" },
    t1
  );

  const state = emptyState({ runs: [{ id: "ra", projectId: PROJECT_A, status: "done" }], projectMilestones: [manual] });
  const first = importTool.computeImportPlan({ rawEntries: REAL_DATASET, projectId: PROJECT_A, state, now: t1 });
  assert.equal(first.ok, true);
  assert.equal(first.milestones.length, 50, "les 49 importes + le milestone manuel preexistant");

  const disappearing = REAL_DATASET[0]; // "hist-fondation" -- retiree du batch suivant
  const arriving = {
    date: "2026-09-26",
    time: "12:00:00+00:00",
    category: "FEATURE",
    title: "Nouveau jalon synthetique (test FIX1)",
    commit: "abc1234",
    description: "Entree ajoutee uniquement pour ce test.",
    status: "CONFIRMÉ PAR GIT",
    id: "hist-nouveau-jalon-synthetique-fix1",
  };
  const secondRaw = [...REAL_DATASET.slice(1), arriving]; // 48 inchangees + 1 nouvelle = toujours 49
  assert.equal(secondRaw.length, 49, "le second batch doit rester un dataset de 49 entrees valide, comme le VRAI dataset canonique le serait");

  const stateAfterFirst = { ...state, projectMilestones: first.milestones };
  const second = importTool.computeImportPlan({ rawEntries: secondRaw, projectId: PROJECT_A, state: stateAfterFirst, now: t2 });

  assert.equal(second.ok, true);
  assert.equal(second.created.length, 1, "seule la nouvelle entree doit etre creee");
  assert.equal(second.updated.length, 0);
  assert.equal(second.unchanged.length, 48, "les 48 entrees inchangees restent unchanged");
  assert.equal(
    second.milestones.length,
    51,
    "50 precedents (49 importes + 1 manuel) + 1 nouveau -- AUCUN prune de l'entree disparue"
  );

  const orphan = second.milestones.find((m) => m.sourceEntryId === disappearing.id);
  assert.ok(orphan, "le milestone dont l'entree a disparu du JSON canonique DOIT rester present -- upsert-only, jamais de suppression");

  const newlyAdded = second.milestones.find((m) => m.sourceEntryId === arriving.id);
  assert.ok(newlyAdded, "le nouveau jalon doit avoir ete correctement ajoute");
  assert.equal(newlyAdded.id, second.created[0]);

  const survivingManual = second.milestones.find((m) => m.id === manual.id);
  assert.deepEqual(survivingManual, manual, "le milestone source:manual doit rester STRUCTURELLEMENT identique apres les deux imports reels");
});

// =========================================================================
// 15 : restart/persistence (vraie I/O disque)
// =========================================================================

test("15. restart/persistence -- apres un vrai import via main(), une instance FRAICHE relit les 49 milestones depuis le disque", () => {
  const stateFile = tempFilePath("state");
  const jsonPath = tempFilePath("json") + ".json";
  const mdPath = tempFilePath("md") + ".md";
  const dir = tempDir();
  const projectId = projectContext.computeProjectId(dir);

  persistence.saveState(emptyState({ projects: [{ projectId, path: dir, displayName: "x", firstOpenedAt: "t", lastOpenedAt: "t" }] }), stateFile);
  fs.writeFileSync(jsonPath, JSON.stringify(REAL_DATASET), "utf8");

  const savedExitCode = process.exitCode;
  process.exitCode = undefined;
  importTool.main(["--dir", dir, "--json-path", jsonPath, "--state-file", stateFile, "--md-path", mdPath]);
  const observedExitCode = process.exitCode;
  process.exitCode = savedExitCode;
  assert.equal(observedExitCode, undefined, "un import reussi ne doit jamais positionner exitCode");

  // Instance de lecture totalement FRAICHE, depuis le VRAI fichier sur disque.
  const { state: reloaded } = persistence.loadState(stateFile);
  assert.equal(reloaded.projectMilestones.length, 49);
  assert.ok(fs.existsSync(mdPath));
});

// =========================================================================
// 16-17 : aucun impact sur decisions[]/V1C
// =========================================================================

test("16. l'import ne touche jamais state.decisions -- comparaison avant/apres", () => {
  const existingDecisions = [{ id: "d1", runId: null, time: 1000, type: "run_started", payload: {} }];
  const state = emptyState({ runs: [{ id: "ra", projectId: PROJECT_A, status: "done" }], decisions: existingDecisions });
  const plan = importTool.computeImportPlan({ rawEntries: REAL_DATASET, projectId: PROJECT_A, state, now: "2026-01-01T00:00:00.000Z" });
  assert.equal(plan.ok, true);
  assert.deepEqual(state.decisions, existingDecisions, "state.decisions ne doit jamais etre lu ni modifie par ce plan");
});

test("17. getProjectTimeline() reste byte-identique apres un import reel pour le meme projet", () => {
  const stateFile = tempFilePath("state");
  const service = createTeamService(baseDeps(stateFile));
  service.init();
  const runs = [{ id: "ra", projectId: PROJECT_A, status: "done" }];
  service._getState().runs = runs;

  const before = service.getProjectTimeline(PROJECT_A);
  const plan = importTool.computeImportPlan({
    rawEntries: REAL_DATASET,
    projectId: PROJECT_A,
    state: service._getState(),
    now: "2026-01-01T00:00:00.000Z",
  });
  assert.equal(plan.ok, true);
  service._getState().projectMilestones = plan.milestones;
  const after = service.getProjectTimeline(PROJECT_A);

  assert.deepEqual(after, before, "getProjectTimeline() doit rester totalement insensible a l'import de milestones");
});

// =========================================================================
// 18-20 : Markdown
// =========================================================================

test("18. le Markdown calcule par computeImportPlan est deterministe pour le meme dataset", () => {
  const state = emptyState({ runs: [{ id: "ra", projectId: PROJECT_A, status: "done" }] });
  const plan1 = importTool.computeImportPlan({ rawEntries: REAL_DATASET, projectId: PROJECT_A, state, now: "2026-01-01T00:00:00.000Z" });
  const plan2 = importTool.computeImportPlan({ rawEntries: REAL_DATASET, projectId: PROJECT_A, state, now: "2026-01-01T00:00:00.000Z" });
  assert.equal(plan1.markdown, plan2.markdown);
});

test("19. les 49 entrees du dataset reel sont toutes representees dans le Markdown calcule", () => {
  const state = emptyState({ runs: [{ id: "ra", projectId: PROJECT_A, status: "done" }] });
  const plan = importTool.computeImportPlan({ rawEntries: REAL_DATASET, projectId: PROJECT_A, state, now: "2026-01-01T00:00:00.000Z" });
  for (const e of REAL_DATASET) assert.ok(plan.markdown.includes(e.title));
});

test("20. dataset invalide -> le Markdown REEL n'est jamais ecrit (ni l'etat)", () => {
  const stateFile = tempFilePath("state");
  const jsonPath = tempFilePath("json") + ".json";
  const mdPath = tempFilePath("md") + ".md";
  const dir = tempDir();
  const projectId = projectContext.computeProjectId(dir);

  persistence.saveState(emptyState({ projects: [{ projectId, path: dir, displayName: "x", firstOpenedAt: "t", lastOpenedAt: "t" }] }), stateFile);
  const corrupted = REAL_DATASET.slice(0, 48); // nombre invalide
  fs.writeFileSync(jsonPath, JSON.stringify(corrupted), "utf8");
  const stateBefore = fs.readFileSync(stateFile, "utf8");

  const savedExitCode = process.exitCode;
  process.exitCode = undefined;
  importTool.main(["--dir", dir, "--json-path", jsonPath, "--state-file", stateFile, "--md-path", mdPath]);
  const observedExitCode = process.exitCode;
  process.exitCode = savedExitCode;

  assert.notEqual(observedExitCode, 0);
  assert.equal(fs.existsSync(mdPath), false);
  assert.equal(fs.readFileSync(stateFile, "utf8"), stateBefore);
});

// =========================================================================
// 21 : non-divergence isProjectKnown (pur) vs isKnownProject reel
// (teamService.js) -- sans jamais MODIFIER teamService.js, uniquement le
// consommer en lecture depuis ce test, hors scope de production.
// =========================================================================

test("21. isProjectKnown (pur, projectRegistry.js) ne diverge jamais de isKnownProject reel (teamService.js) sur les memes fixtures", () => {
  const cases = [
    { label: "connu via projects[]", projects: [{ projectId: PROJECT_A, path: "x", displayName: "x", firstOpenedAt: "t", lastOpenedAt: "t" }], runs: [] },
    { label: "connu uniquement via runs[]", projects: [], runs: [{ id: "r1", projectId: PROJECT_A, status: "done" }] },
    { label: "inconnu partout", projects: [], runs: [] },
  ];

  for (const c of cases) {
    const stateFile = tempFilePath("state");
    persistence.saveState(emptyState({ projects: c.projects, runs: c.runs }), stateFile);
    const service = createTeamService(baseDeps(stateFile));
    service.init();

    let realKnown = true;
    try {
      service.getProjectTimeline(PROJECT_A);
    } catch (err) {
      realKnown = err.apiCode !== "PROJECT_NOT_FOUND";
    }

    const pureKnown = projectRegistry.isProjectKnown(service._getState(), PROJECT_A);
    assert.equal(pureKnown, realKnown, `divergence pour le cas "${c.label}"`);
  }
});
