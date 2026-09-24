// test/timelineHelpers.test.js — HIST-V1D : public/timelineHelpers.js est un
// script navigateur classique (pas un module CommonJS "normal"), rendu
// require()-able par son propre garde `typeof module !== "undefined"` (voir
// ce fichier) — memes garanties de purete que les tests de
// orchestrator/eventAttribution.js/decisionsRetention.js : aucun DOM, aucun
// fetch, uniquement des valeurs en entree/sortie.

const test = require("node:test");
const assert = require("node:assert/strict");

const { buildTimelineUrl, isTimelineResetChange, projectOptionsFromApiResponse, timelineDisplayState, kindLabel } = require(
  "../public/timelineHelpers"
);

// --- buildTimelineUrl -------------------------------------------------

test("buildTimelineUrl : sans cursor/kind -> pas de query string", () => {
  assert.equal(buildTimelineUrl("a".repeat(16)), "/api/projects/" + "a".repeat(16) + "/timeline");
  assert.equal(buildTimelineUrl("a".repeat(16), {}), "/api/projects/" + "a".repeat(16) + "/timeline");
});

test("buildTimelineUrl : avec cursor seul", () => {
  const url = buildTimelineUrl("a".repeat(16), { cursor: "abc123" });
  assert.equal(url, "/api/projects/" + "a".repeat(16) + "/timeline?cursor=abc123");
});

test("buildTimelineUrl : avec kind seul", () => {
  const url = buildTimelineUrl("a".repeat(16), { kind: "task_completed" });
  assert.equal(url, "/api/projects/" + "a".repeat(16) + "/timeline?kind=task_completed");
});

test("buildTimelineUrl : cursor + kind + limit combines", () => {
  const url = buildTimelineUrl("a".repeat(16), { cursor: "xyz", kind: "task_failed", limit: 25 });
  const parsed = new URL(url, "http://localhost");
  assert.equal(parsed.pathname, "/api/projects/" + "a".repeat(16) + "/timeline");
  assert.equal(parsed.searchParams.get("cursor"), "xyz");
  assert.equal(parsed.searchParams.get("kind"), "task_failed");
  assert.equal(parsed.searchParams.get("limit"), "25");
});

test("buildTimelineUrl : encode correctement projectId/kind/cursor (caracteres speciaux)", () => {
  const url = buildTimelineUrl("proj id/&=", { kind: "espace et +/&", cursor: "curseur=/valeur" });
  assert.ok(!url.includes(" "), "aucun espace brut dans l'URL");
  const parsed = new URL(url, "http://localhost");
  assert.equal(parsed.pathname, "/api/projects/" + encodeURIComponent("proj id/&=") + "/timeline");
  assert.equal(parsed.searchParams.get("kind"), "espace et +/&");
  assert.equal(parsed.searchParams.get("cursor"), "curseur=/valeur");
});

test("buildTimelineUrl : limit 0 est un parametre reel, jamais omis comme 'absent'", () => {
  const url = buildTimelineUrl("a".repeat(16), { limit: 0 });
  const parsed = new URL(url, "http://localhost");
  assert.equal(parsed.searchParams.get("limit"), "0");
});

// --- isTimelineResetChange ---------------------------------------------

test("isTimelineResetChange : changement de projectId -> reset", () => {
  assert.equal(isTimelineResetChange({ projectId: "a", kind: "" }, { projectId: "b", kind: "" }), true);
});

test("isTimelineResetChange : changement de kind -> reset", () => {
  assert.equal(isTimelineResetChange({ projectId: "a", kind: "" }, { projectId: "a", kind: "task_completed" }), true);
});

test("isTimelineResetChange : seul le cursor change (projet/kind identiques) -> PAS de reset", () => {
  assert.equal(isTimelineResetChange({ projectId: "a", kind: "x" }, { projectId: "a", kind: "x" }), false);
});

test("isTimelineResetChange : requete initiale (prevQuery absente) -> reset", () => {
  assert.equal(isTimelineResetChange(null, { projectId: "a", kind: "" }), true);
});

// --- projectOptionsFromApiResponse --------------------------------------

test("projectOptionsFromApiResponse : forme attendue, aucune fuite de path", () => {
  const input = [
    { projectId: "a".repeat(16), displayName: "mon-projet", firstOpenedAt: "2026-01-01T00:00:00.000Z", lastOpenedAt: "2026-02-01T00:00:00.000Z", reachable: true },
  ];
  const out = projectOptionsFromApiResponse(input);
  assert.equal(out.length, 1);
  assert.deepEqual(Object.keys(out[0]).sort(), ["displayName", "firstOpenedAt", "lastOpenedAt", "projectId", "reachable"]);
});

test("projectOptionsFromApiResponse : un champ `path` present en entree (regression serveur hypothetique) n'apparait JAMAIS en sortie", () => {
  const input = [
    { projectId: "a".repeat(16), path: "/Users/secret/mon-projet", displayName: "mon-projet", firstOpenedAt: "x", lastOpenedAt: "y", reachable: true },
  ];
  const out = projectOptionsFromApiResponse(input);
  assert.ok(!("path" in out[0]), "path ne doit jamais atteindre le modele utilise par le selecteur");
});

test("projectOptionsFromApiResponse : entree non-array -> tableau vide, jamais une exception", () => {
  assert.deepEqual(projectOptionsFromApiResponse(null), []);
  assert.deepEqual(projectOptionsFromApiResponse(undefined), []);
  assert.deepEqual(projectOptionsFromApiResponse("oops"), []);
});

test("projectOptionsFromApiResponse : un enregistrement sans projectId exploitable est exclu", () => {
  const out = projectOptionsFromApiResponse([{ displayName: "sans id" }, { projectId: "", displayName: "id vide" }]);
  assert.deepEqual(out, []);
});

// --- timelineDisplayState ------------------------------------------------

test("timelineDisplayState : aucun projet selectionne", () => {
  assert.deepEqual(timelineDisplayState({ noProjectSelected: true }), { state: "no-project", showRetentionWarning: false });
});

test("timelineDisplayState : chargement", () => {
  assert.deepEqual(timelineDisplayState({ loading: true }), { state: "loading", showRetentionWarning: false });
});

test("timelineDisplayState : erreur", () => {
  assert.deepEqual(timelineDisplayState({ error: "boom" }), { state: "error", showRetentionWarning: false });
});

test("timelineDisplayState : vide (0 evenement, pas d'erreur/chargement)", () => {
  assert.deepEqual(timelineDisplayState({ eventsCount: 0 }), { state: "empty", showRetentionWarning: false });
});

test("timelineDisplayState : liste normale", () => {
  assert.deepEqual(timelineDisplayState({ eventsCount: 5, retentionEvictedCount: 0 }), { state: "list", showRetentionWarning: false });
});

test("timelineDisplayState : bannière retention avec une liste non vide", () => {
  assert.deepEqual(timelineDisplayState({ eventsCount: 5, retentionEvictedCount: 3 }), { state: "list", showRetentionWarning: true });
});

test("timelineDisplayState : bannière retention MEME quand la page visible est vide (tout evince)", () => {
  assert.deepEqual(timelineDisplayState({ eventsCount: 0, retentionEvictedCount: 12 }), { state: "empty", showRetentionWarning: true });
});

test("timelineDisplayState : priorite loading/error/no-project sur la retention (jamais affichee pendant un chargement)", () => {
  assert.deepEqual(timelineDisplayState({ loading: true, retentionEvictedCount: 9 }).showRetentionWarning, false);
  assert.deepEqual(timelineDisplayState({ error: "x", retentionEvictedCount: 9 }).showRetentionWarning, false);
  assert.deepEqual(timelineDisplayState({ noProjectSelected: true, retentionEvictedCount: 9 }).showRetentionWarning, false);
});

// --- kindLabel -------------------------------------------------------------

test("kindLabel : kind connu -> traduit via la fonction injectee", () => {
  const translate = (key, vars, fallback) => (key === "events.task_completed" ? "Tâche terminée" : fallback);
  assert.equal(kindLabel("task_completed", undefined, translate), "Tâche terminée");
});

test("kindLabel : kind INCONNU -> repli sur le nom technique brut, jamais masque", () => {
  const translate = (key, vars, fallback) => fallback; // simule une cle i18n absente
  assert.equal(kindLabel("totally_new_kind_never_seen", undefined, translate), "totally_new_kind_never_seen");
});

test("kindLabel : sans fonction translate injectee -> repli direct sur le kind brut", () => {
  assert.equal(kindLabel("some_kind", undefined), "some_kind");
});

test("kindLabel : decision avec categorie connue", () => {
  const translate = (key, vars, fallback) => (key === "decisions.team_analysis" ? "Analyse d'équipe" : fallback);
  assert.equal(kindLabel("decision", "team_analysis", translate), "Analyse d'équipe");
});

test("kindLabel : decision avec categorie INCONNUE -> repli sur la categorie brute", () => {
  const translate = (key, vars, fallback) => fallback;
  assert.equal(kindLabel("decision", "never_seen_category", translate), "never_seen_category");
});

test("kindLabel : decision sans categorie du tout -> repli generique, jamais une chaine vide/undefined", () => {
  const translate = (key, vars, fallback) => fallback;
  const label = kindLabel("decision", undefined, translate);
  assert.equal(typeof label, "string");
  assert.ok(label.length > 0);
});
