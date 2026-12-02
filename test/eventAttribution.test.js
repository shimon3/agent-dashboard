// test/eventAttribution.test.js — HIST-V1B1 : tests unitaires PURS de
// orchestrator/eventAttribution.js. Aucun teamService, aucun disque, aucun
// fichier d'etat — uniquement le resolveur lui-meme, contre des objets
// event/run construits a la main.

const test = require("node:test");
const assert = require("node:assert/strict");

const { resolveEventProjectId, eventKey, PROJECT_SCOPED_WITHOUT_RUN } = require("../orchestrator/eventAttribution");

function run(overrides = {}) {
  return { id: "run-1", projectId: "proj-abc", status: "executing", ...overrides };
}

// --- 1. Evenement run-scoped resout via runId -> run.projectId -------------

test("1. un evenement run-scoped resout son projectId via runId -> run.projectId", () => {
  const r = run();
  const event = { id: "e1", runId: "run-1", type: "task_completed", payload: { taskId: "t1" } };
  assert.equal(resolveEventProjectId(event, [r]), "proj-abc");
});

test("resolveEventProjectId accepte aussi une Map runsById (pas seulement un tableau)", () => {
  const r = run();
  const runsById = new Map([[r.id, r]]);
  const event = { id: "e1", runId: "run-1", type: "task_completed", payload: {} };
  assert.equal(resolveEventProjectId(event, runsById), "proj-abc");
});

// --- 2/3/4. Evenements pre-run explicitement lites ---------------------------

test("2. plan_rejected (pre-run) resout via payload.projectId explicite", () => {
  const event = { id: "e2", runId: null, type: "plan_rejected", payload: { requestId: "r1", reason: "invalide", projectId: "proj-xyz" } };
  assert.equal(resolveEventProjectId(event, []), "proj-xyz");
});

test("3. team_analysis (logDecision, pre-run) resout via payload.projectId explicite", () => {
  const event = { id: "e3", runId: null, type: "decision", payload: { message: "Analyse terminee", category: "team_analysis", projectId: "proj-xyz" } };
  assert.equal(resolveEventProjectId(event, []), "proj-xyz");
});

test("4. team_proposal_edit (logDecision, pre-run) resout via payload.projectId explicite", () => {
  const event = { id: "e4", runId: null, type: "decision", payload: { message: "Proposition modifiee", category: "team_proposal_edit", projectId: "proj-xyz" } };
  assert.equal(resolveEventProjectId(event, []), "proj-xyz");
});

test("un evenement 'decision' d'une AUTRE categorie que celles listees ne resout jamais via payload.projectId, meme si le champ est present", () => {
  const event = { id: "e4b", runId: null, type: "decision", payload: { message: "x", category: "team_start", projectId: "proj-xyz" } };
  assert.equal(resolveEventProjectId(event, []), null, "team_start n'est pas dans PROJECT_SCOPED_WITHOUT_RUN : jamais une exception silencieuse");
});

// --- 5. runId manquant -> null, jamais une fabrication ----------------------

test("5. un evenement dont le runId ne correspond a AUCUN run connu renvoie null (jamais devine)", () => {
  const event = { id: "e5", runId: "run-does-not-exist", type: "task_completed", payload: {} };
  assert.equal(resolveEventProjectId(event, [run()]), null);
});

// --- 6. Absence d'un enregistrement projects[] n'affecte jamais l'attribution run-scoped

test("6. l'attribution run-scoped ne depend jamais de l'existence d'un enregistrement projects[] (le resolveur ne recoit meme pas ce parametre)", () => {
  // Le resolveur ne prend meme pas `projects` en parametre : structurellement
  // incapable d'en dependre. Ce test documente cette garantie architecturale.
  const r = run();
  const event = { id: "e6", runId: "run-1", type: "task_completed", payload: {} };
  assert.equal(resolveEventProjectId(event, [r]), "proj-abc");
  assert.equal(resolveEventProjectId.length, 2, "le resolveur ne prend que (event, runs) — jamais un 3e parametre projects[]");
});

// --- 7. Chemin de projet actuellement injoignable : sans effet -------------

test("7. un run dont le projectContext pointe vers un chemin desormais injoignable resout quand meme via son projectId deja persiste (aucun acces disque ici)", () => {
  const r = run({ projectContext: { projectId: "proj-abc", root: "C:\\ce\\chemin\\n-existe-plus" } });
  const event = { id: "e7", runId: "run-1", type: "task_failed", payload: {} };
  assert.equal(resolveEventProjectId(event, [r]), "proj-abc", "le resolveur ne touche jamais au disque, donc la joignabilite du chemin est sans effet");
});

// --- 8. Evenement malforme/type inconnu : fail-closed a null ---------------

test("8. un evenement malforme ou d'un type totalement inconnu echoue proprement a null", () => {
  assert.equal(resolveEventProjectId(null, [run()]), null);
  assert.equal(resolveEventProjectId(undefined, [run()]), null);
  assert.equal(resolveEventProjectId({}, [run()]), null);
  assert.equal(resolveEventProjectId({ id: "e8", runId: null, type: "some_unknown_type", payload: {} }, []), null);
  assert.equal(resolveEventProjectId({ id: "e8b", runId: null, type: "some_unknown_type", payload: { projectId: "proj-xyz" } }, []), null, "un type non liste ne doit jamais lire payload.projectId, meme s'il est present");
});

// --- 9. Un evenement systeme reste non-attribue ----------------------------

test("9. un evenement systeme (state_corrupted, stop_requested, ...) reste non-attribue (null)", () => {
  for (const type of ["state_corrupted", "state_legacy_schema", "stop_requested", "state_project_quarantined"]) {
    const event = { id: `sys-${type}`, runId: null, type, payload: { projectId: "proj-abc" } };
    assert.equal(resolveEventProjectId(event, []), null, `${type} ne doit jamais s'attribuer via payload.projectId meme si le champ est present`);
  }
});

// --- eventKey : distingue bien logDecision (type="decision") de logEvent direct

test("eventKey distingue un evenement logDecision (type=decision, categorie dans le payload) d'un evenement logEvent direct", () => {
  assert.equal(eventKey({ type: "decision", payload: { category: "team_analysis" } }), "decision:team_analysis");
  assert.equal(eventKey({ type: "plan_rejected", payload: {} }), "plan_rejected");
  assert.equal(eventKey({ type: "decision", payload: {} }), "decision");
});

test("PROJECT_SCOPED_WITHOUT_RUN contient exactement les 4 types attendus, ni plus ni moins", () => {
  assert.deepEqual(
    [...PROJECT_SCOPED_WITHOUT_RUN].sort(),
    ["analysis_stopped", "decision:team_analysis", "decision:team_proposal_edit", "plan_rejected"].sort()
  );
});
