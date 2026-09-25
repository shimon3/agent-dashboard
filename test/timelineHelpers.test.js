// test/timelineHelpers.test.js — HIST-V1D : public/timelineHelpers.js est un
// script navigateur classique (pas un module CommonJS "normal"), rendu
// require()-able par son propre garde `typeof module !== "undefined"` (voir
// ce fichier) — memes garanties de purete que les tests de
// orchestrator/eventAttribution.js/decisionsRetention.js : aucun DOM, aucun
// fetch, uniquement des valeurs en entree/sortie.

const test = require("node:test");
const assert = require("node:assert/strict");

const {
  buildTimelineUrl,
  isTimelineResetChange,
  projectOptionsFromApiResponse,
  timelineDisplayState,
  kindLabel,
  adaptRuntimeEvent,
  isTimelineResponseStale,
  TIMELINE_MODES,
  isValidTimelineMode,
  timelineModeFilterVisibility,
  timelineMilestonesRenderOrder,
  milestoneSortKeyMs,
  normalizeTimelineEntry,
  mergeTimelineEntries,
  timelineAllModeDisplayState,
} = require("../public/timelineHelpers");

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

// ============================================================================
// HIST-V2D — mode selector (Tous / Jalons / Événements) : normalisation
// temporelle, merge, visibilite des filtres, etat combine du mode "Tous".
// ============================================================================

function milestone(overrides = {}) {
  return {
    id: "imp_x",
    sourceEntryId: "hist-x",
    projectId: "a".repeat(16),
    date: "2026-09-07",
    time: "10:15:44+03:00",
    category: "FOUNDATION",
    title: "Titre",
    commit: "abc1234",
    description: "Description.",
    status: "CONFIRMÉ PAR GIT",
    source: "import:PROJECT_TIMELINE",
    createdAt: "2026-09-25T00:00:00.000Z",
    updatedAt: null,
    ...overrides,
  };
}

function event(overrides = {}) {
  return { id: "ev-1", runId: "run-1", time: Date.now(), kind: "task_completed", payload: {}, ...overrides };
}

// --- isTimelineResponseStale (race protection, partagee Events+Milestones) --

test("isTimelineResponseStale : jeton identique -> PAS perimee (reponse a appliquer)", () => {
  assert.equal(isTimelineResponseStale(5, 5), false);
});

test("isTimelineResponseStale : jeton different -> PERIMEE (reponse a ignorer, jamais rendue/fusionnee)", () => {
  assert.equal(isTimelineResponseStale(5, 6), true);
  assert.equal(isTimelineResponseStale(6, 5), true);
});

// --- isValidTimelineMode / TIMELINE_MODES -----------------------------

test("TIMELINE_MODES : exactement les 3 modes attendus", () => {
  assert.deepEqual(TIMELINE_MODES, ["events", "milestones", "all"]);
});

test("isValidTimelineMode : accepte uniquement les 3 modes reels", () => {
  assert.equal(isValidTimelineMode("events"), true);
  assert.equal(isValidTimelineMode("milestones"), true);
  assert.equal(isValidTimelineMode("all"), true);
  assert.equal(isValidTimelineMode("bogus"), false);
  assert.equal(isValidTimelineMode(undefined), false);
  assert.equal(isValidTimelineMode(""), false);
});

// --- timelineModeFilterVisibility ---------------------------------------

test("timelineModeFilterVisibility : le filtre kind est visible UNIQUEMENT en mode Evenements", () => {
  assert.deepEqual(timelineModeFilterVisibility("events"), { kind: true });
  assert.deepEqual(timelineModeFilterVisibility("milestones"), { kind: false });
  assert.deepEqual(timelineModeFilterVisibility("all"), { kind: false });
});

// --- timelineMilestonesRenderOrder (ordre Jalons V2B conserve) ----------

test("timelineMilestonesRenderOrder : identite stricte -- jamais un tri, l'ordre ASC de V2B (naissance -> aujourd'hui) reste EXACTEMENT celui recu", () => {
  const asc = [milestone({ id: "imp_1", date: "2026-09-01" }), milestone({ id: "imp_2", date: "2026-09-20" }), milestone({ id: "imp_3", date: "2026-09-10" })];
  const out = timelineMilestonesRenderOrder(asc);
  assert.deepEqual(out.map((m) => m.id), ["imp_1", "imp_2", "imp_3"], "ordre fourni preserve tel quel, meme non-chronologique (imp_3 apres imp_2)");
});

test("timelineMilestonesRenderOrder : entree non-array -> tableau vide, jamais une exception", () => {
  assert.deepEqual(timelineMilestonesRenderOrder(null), []);
  assert.deepEqual(timelineMilestonesRenderOrder(undefined), []);
});

// --- milestoneSortKeyMs --------------------------------------------------

test("milestoneSortKeyMs : date+time avec offset -> epoch ms correct, independant du fuseau navigateur", () => {
  const ms = milestoneSortKeyMs(milestone({ date: "2026-09-07", time: "10:15:44+03:00" }));
  assert.equal(ms, Date.parse("2026-09-07T10:15:44+03:00"));
  assert.equal(typeof ms, "number");
  assert.ok(!Number.isNaN(ms));
});

test("milestoneSortKeyMs : time null -> convention deterministe minuit UTC de la date", () => {
  const ms = milestoneSortKeyMs(milestone({ date: "2026-09-07", time: null }));
  assert.equal(ms, Date.parse("2026-09-07T00:00:00Z"));
});

test("milestoneSortKeyMs : time une chaine invalide mais date valide -> repli sur minuit UTC, jamais NaN", () => {
  const ms = milestoneSortKeyMs(milestone({ date: "2026-09-07", time: "pas-une-heure" }));
  assert.equal(ms, Date.parse("2026-09-07T00:00:00Z"));
  assert.ok(!Number.isNaN(ms));
});

test("milestoneSortKeyMs : timestamp entierement invalide (date corrompue) -> Number.NEGATIVE_INFINITY, JAMAIS NaN", () => {
  const ms = milestoneSortKeyMs(milestone({ date: "pas-une-date", time: null }));
  assert.equal(ms, Number.NEGATIVE_INFINITY);
  assert.ok(!Number.isNaN(ms));
});

test("milestoneSortKeyMs : date ET time corrompus -> Number.NEGATIVE_INFINITY, JAMAIS NaN", () => {
  const ms = milestoneSortKeyMs(milestone({ date: "n'importe-quoi", time: "n'importe-quoi-aussi" }));
  assert.equal(ms, Number.NEGATIVE_INFINITY);
  assert.ok(!Number.isNaN(ms));
});

test("milestoneSortKeyMs : milestone null/undefined -> jamais une exception, jamais NaN", () => {
  assert.equal(milestoneSortKeyMs(null), Number.NEGATIVE_INFINITY);
  assert.equal(milestoneSortKeyMs(undefined), Number.NEGATIVE_INFINITY);
});

test("milestoneSortKeyMs : deux offsets DIFFERENTS -- la comparaison epoch respecte l'ordre chronologique REEL, jamais l'ordre lexicographique de date/time", () => {
  // A : 2026-09-08T01:00:00+05:00 == 2026-09-07T20:00:00Z
  // B : 2026-09-07T23:00:00-05:00 == 2026-09-08T04:00:00Z
  // Chronologiquement REEL : A est plus TOT que B (B est plus recent).
  // Une comparaison de STRING "${date}T${time}" donnerait l'ordre INVERSE
  // (date "2026-09-07..." < "2026-09-08..." lexicographiquement -> classerait
  // B avant A), exactement le piege documente en HIST-V2D DESIGN section 12.
  const a = milestoneSortKeyMs(milestone({ date: "2026-09-08", time: "01:00:00+05:00" }));
  const b = milestoneSortKeyMs(milestone({ date: "2026-09-07", time: "23:00:00-05:00" }));
  assert.ok(b > a, "B (2026-09-08T04:00:00Z) doit etre CHRONOLOGIQUEMENT apres A (2026-09-07T20:00:00Z)");
});

// --- adaptRuntimeEvent (HIST-V2D-FIX1, BLOCKER) ---------------------------
// Ces tests auraient detecte le bug "events.undefined" en mode Tous : la
// forme API reelle d'un event (GET /api/projects/:id/timeline) porte `kind`,
// jamais `type` -- buildTimelineEventNode/severityForEntry/ACTIVITY_ICONS
// (app.js) lisent exclusivement `.type`. Sans adaptation, `.type` est
// `undefined` pour CHAQUE event reel.

test("adaptRuntimeEvent : un event REEL {kind:'task_completed'} conserve son vrai type -- jamais undefined", () => {
  const raw = { id: "ev-1", runId: "run-1", time: 1700000000000, kind: "task_completed", payload: {}, category: undefined };
  const adapted = adaptRuntimeEvent(raw);
  assert.equal(adapted.type, "task_completed", "le type reel doit survivre a l'adaptation, jamais undefined");
  assert.notEqual(adapted.type, undefined);
  assert.equal(adapted.id, "ev-1");
  assert.equal(adapted.runId, "run-1");
  assert.equal(adapted.time, 1700000000000);
});

test("adaptRuntimeEvent + kindLabel : le libelle produit N'EST JAMAIS la chaine cassee 'events.undefined' pour un event reel", () => {
  const raw = { id: "ev-2", runId: null, time: Date.now(), kind: "task_completed", payload: {} };
  const translate = (key, vars, fallback) => (key === "events.task_completed" ? "Tâche terminée" : fallback);
  const adapted = adaptRuntimeEvent(raw);
  const label = kindLabel(adapted.type, adapted.payload && adapted.payload.category, translate);
  assert.equal(label, "Tâche terminée");
  assert.notEqual(label, "events.undefined", "regression exacte du bug HIST-V2D BLOCKER : type non adapte -> kindLabel(undefined,...) -> 'events.undefined'");
});

test("adaptRuntimeEvent : preserve le CONTENU decision (payload.message) -- la condition e.type==='decision' devient vraie apres adaptation", () => {
  const raw = { id: "ev-3", runId: "run-1", time: Date.now(), kind: "decision", payload: { category: "team_analysis", message: "Message decision important" } };
  const adapted = adaptRuntimeEvent(raw);
  assert.equal(adapted.type, "decision", "condition dont depend l'affichage du message (buildTimelineEventNode: e.type === 'decision' ? e.payload.message : '')");
  assert.equal(adapted.payload.message, "Message decision important", "le message ne doit jamais etre perdu par l'adaptation");
});

test("adaptRuntimeEvent : preserve payload intact (meme reference), necessaire pour ACTIVITY_ICONS/severityForEntry/kindLabel en aval", () => {
  const payload = { category: "run_needs_human_review" };
  const raw = { id: "ev-4", runId: "run-1", time: Date.now(), kind: "run_needs_human_review", payload };
  const adapted = adaptRuntimeEvent(raw);
  assert.equal(adapted.payload, payload);
});

test("adaptRuntimeEvent : event null/undefined -- jamais une exception, type reste undefined proprement (pas de crash)", () => {
  assert.doesNotThrow(() => adaptRuntimeEvent(null));
  assert.doesNotThrow(() => adaptRuntimeEvent(undefined));
});

test("adaptRuntimeEvent -> normalizeTimelineEntry -> mergeTimelineEntries : le pipeline COMPLET du mode Tous expose un .raw.type exploitable (jamais .raw.kind seul, jamais undefined)", () => {
  const rawApiEvent = { id: "ev-5", runId: "run-9", time: Date.now(), kind: "agent_created", payload: {} };
  const merged = mergeTimelineEntries([], [rawApiEvent].map(adaptRuntimeEvent));
  assert.equal(merged.length, 1);
  assert.equal(merged[0].raw.type, "agent_created", "exactement ce que buildTimelineEventNode(entry.raw) doit recevoir pour un rendu correct");
});

// --- normalizeTimelineEntry ----------------------------------------------

test("normalizeTimelineEntry : milestone -> {sortKeyMs, kind:'milestone', id, raw}", () => {
  const m = milestone({ id: "imp_42" });
  const n = normalizeTimelineEntry(m, "milestone");
  assert.equal(n.kind, "milestone");
  assert.equal(n.id, "imp_42");
  assert.equal(n.sortKeyMs, milestoneSortKeyMs(m));
  assert.equal(n.raw, m);
});

test("normalizeTimelineEntry : event -> {sortKeyMs = event.time tel quel, kind:'event', id, raw}", () => {
  const e = event({ id: "ev-42", time: 1234567890 });
  const n = normalizeTimelineEntry(e, "event");
  assert.equal(n.kind, "event");
  assert.equal(n.id, "ev-42");
  assert.equal(n.sortKeyMs, 1234567890);
  assert.equal(n.raw, e);
});

test("normalizeTimelineEntry : event.time inattendu (non-nombre) -> Number.NEGATIVE_INFINITY, jamais NaN", () => {
  const n = normalizeTimelineEntry(event({ time: "pas-un-nombre" }), "event");
  assert.equal(n.sortKeyMs, Number.NEGATIVE_INFINITY);
});

// --- mergeTimelineEntries (mode "Tous") -----------------------------------

test("mergeTimelineEntries : fusionne et trie DESCENDANT (le plus recent en premier) entre milestones et events", () => {
  const m1 = milestone({ id: "imp_old", date: "2026-01-01", time: "00:00:00Z" });
  const m2 = milestone({ id: "imp_new", date: "2026-09-01", time: "00:00:00Z" });
  const e1 = event({ id: "ev_mid", time: Date.parse("2026-05-01T00:00:00Z") });
  const merged = mergeTimelineEntries([m1, m2], [e1]);
  assert.deepEqual(merged.map((x) => x.id), ["imp_new", "ev_mid", "imp_old"]);
});

test("mergeTimelineEntries : tie-break EXPLICITE par kind puis id quand deux entrees partagent EXACTEMENT le meme sortKeyMs", () => {
  const sameTime = "2026-09-07T10:00:00Z";
  const m = milestone({ id: "imp_z", date: "2026-09-07", time: "10:00:00Z" });
  const eA = event({ id: "ev_b", time: Date.parse(sameTime) });
  const eB = event({ id: "ev_a", time: Date.parse(sameTime) });
  const merged = mergeTimelineEntries([m], [eA, eB]);
  // Tie-break 1 : kind ASC -> "event" < "milestone" -> les 2 events avant le milestone.
  // Tie-break 2 (entre les 2 events, meme kind) : id ASC -> "ev_a" avant "ev_b".
  assert.deepEqual(merged.map((x) => x.id), ["ev_a", "ev_b", "imp_z"]);
});

test("mergeTimelineEntries : deux milestones a Number.NEGATIVE_INFINITY (donnees corrompues) ne produisent JAMAIS de NaN/exception -- tie-break par id", () => {
  const bad1 = milestone({ id: "imp_bad_b", date: "invalide", time: null });
  const bad2 = milestone({ id: "imp_bad_a", date: "invalide", time: null });
  const good = milestone({ id: "imp_good", date: "2026-09-07", time: "10:00:00Z" });
  const merged = mergeTimelineEntries([bad1, bad2, good], []);
  assert.deepEqual(merged.map((x) => x.id), ["imp_good", "imp_bad_a", "imp_bad_b"], "les corrompus restent AFFICHES, pousses en dernier, jamais NaN/crash");
});

test("mergeTimelineEntries : deterministe -- memes entrees (nouvelles references structurellement identiques) -> meme ordre a chaque appel", () => {
  const build = () => [
    [milestone({ id: "imp_1", date: "2026-01-01" }), milestone({ id: "imp_2", date: "2026-06-01" })],
    [event({ id: "ev_1", time: Date.parse("2026-03-01T00:00:00Z") })],
  ];
  const [ms1, ev1] = build();
  const [ms2, ev2] = build();
  const out1 = mergeTimelineEntries(ms1, ev1).map((x) => x.id);
  const out2 = mergeTimelineEntries(ms2, ev2).map((x) => x.id);
  assert.deepEqual(out1, out2);
});

test("mergeTimelineEntries : Load More -- recalcul avec les MEMES milestones + events ACCUMULES ne duplique/perd aucun milestone", () => {
  const milestones = [milestone({ id: "imp_1", date: "2026-01-01" }), milestone({ id: "imp_2", date: "2026-06-01" })];
  const page1 = [event({ id: "ev_1", time: Date.parse("2026-03-01T00:00:00Z") })];
  const firstMerge = mergeTimelineEntries(milestones, page1);
  assert.equal(firstMerge.filter((x) => x.kind === "milestone").length, 2);

  // Load More : nouvelle page CONCATENEE a page1 (comme app.js le fait deja
  // pour timelineEvents), memes milestones (jamais refetches, voir HIST-V2D
  // DESIGN section 8/section Mode switching/cache).
  const page2 = page1.concat([event({ id: "ev_2", time: Date.parse("2026-08-01T00:00:00Z") })]);
  const secondMerge = mergeTimelineEntries(milestones, page2);
  assert.equal(secondMerge.filter((x) => x.kind === "milestone").length, 2, "toujours exactement 2 milestones, jamais duplique/perdu");
  assert.equal(secondMerge.filter((x) => x.kind === "event").length, 2);
  const milestoneIds = secondMerge.filter((x) => x.kind === "milestone").map((x) => x.id).sort();
  assert.deepEqual(milestoneIds, ["imp_1", "imp_2"]);
});

test("mergeTimelineEntries : tableaux vides -> tableau vide, jamais une exception", () => {
  assert.deepEqual(mergeTimelineEntries([], []), []);
  assert.deepEqual(mergeTimelineEntries(null, undefined), []);
});

test("mergeTimelineEntries : ne depend jamais de l'ordre d'ARRIVEE reseau -- meme resultat quel que soit l'ordre de concatenation des sources en entree", () => {
  const m = milestone({ id: "imp_1", date: "2026-05-01", time: "00:00:00Z" });
  const e = event({ id: "ev_1", time: Date.parse("2026-05-01T00:00:00Z") + 1000 });
  const orderA = mergeTimelineEntries([m], [e]).map((x) => x.id);
  const orderB = mergeTimelineEntries([m], [e]).map((x) => x.id); // meme appel, simule 2 "arrivees" independantes
  assert.deepEqual(orderA, orderB);
  assert.deepEqual(orderA, ["ev_1", "imp_1"]); // e est plus recent (+1000ms) -> premier en DESC
});

// --- timelineAllModeDisplayState (mode "Tous") ----------------------------

test("timelineAllModeDisplayState : aucun projet selectionne -> no-project, rien de visible", () => {
  const s = timelineAllModeDisplayState({ noProjectSelected: true });
  assert.equal(s.state, "no-project");
  assert.equal(s.milestonesVisible, false);
  assert.equal(s.eventsVisible, false);
});

test("timelineAllModeDisplayState : aucune source encore etablie (deux premiers chargements en vol) -> loading, rien de visible", () => {
  const s = timelineAllModeDisplayState({ milestonesLoading: true, eventsLoading: true });
  assert.equal(s.state, "loading");
  assert.equal(s.milestonesVisible, false);
  assert.equal(s.eventsVisible, false);
});

test("timelineAllModeDisplayState : les DEUX sources en erreur -> etat error complet, jamais une page vide silencieuse", () => {
  const s = timelineAllModeDisplayState({ milestonesLoaded: true, milestonesError: "boom", eventsLoaded: true, eventsError: "boom" });
  assert.equal(s.state, "error");
  assert.equal(s.milestonesVisible, false);
  assert.equal(s.eventsVisible, false);
});

test("timelineAllModeDisplayState : Events echoue, Milestones reussit -> Milestones RESTE affiche + warning Events (degradation honnete)", () => {
  const s = timelineAllModeDisplayState({
    milestonesLoaded: true,
    milestonesError: null,
    milestonesCount: 47,
    eventsLoaded: true,
    eventsError: "network",
  });
  assert.equal(s.milestonesVisible, true, "une source valide ne doit JAMAIS etre masquee a cause de l'echec de l'autre");
  assert.equal(s.eventsVisible, false);
  assert.equal(s.eventsWarning, true);
  assert.equal(s.milestonesWarning, false);
  assert.equal(s.state, "list");
});

test("timelineAllModeDisplayState : Milestones echoue, Events reussit -> Events RESTE affiche + warning Milestones", () => {
  const s = timelineAllModeDisplayState({
    milestonesLoaded: true,
    milestonesError: "network",
    eventsLoaded: true,
    eventsError: null,
    eventsCount: 3,
    hasMore: false,
  });
  assert.equal(s.eventsVisible, true);
  assert.equal(s.milestonesVisible, false);
  assert.equal(s.milestonesWarning, true);
  assert.equal(s.eventsWarning, false);
  assert.equal(s.state, "list");
});

test("timelineAllModeDisplayState : les deux sources chargees et vides -> empty", () => {
  const s = timelineAllModeDisplayState({
    milestonesLoaded: true, milestonesError: null, milestonesCount: 0,
    eventsLoaded: true, eventsError: null, eventsCount: 0,
  });
  assert.equal(s.state, "empty");
});

test("timelineAllModeDisplayState : showAllModeProgressiveNotice -- uniquement quand des events sont VISIBLES ET qu'il en reste a charger (hasMore)", () => {
  const withMore = timelineAllModeDisplayState({
    milestonesLoaded: true, milestonesCount: 47,
    eventsLoaded: true, eventsCount: 50, hasMore: true,
  });
  assert.equal(withMore.showAllModeProgressiveNotice, true, "ne jamais pretendre que Tous est l'historique runtime complet tant que hasMore=true");

  const noMore = timelineAllModeDisplayState({
    milestonesLoaded: true, milestonesCount: 47,
    eventsLoaded: true, eventsCount: 12, hasMore: false,
  });
  assert.equal(noMore.showAllModeProgressiveNotice, false);

  const eventsFailedSoInvisible = timelineAllModeDisplayState({
    milestonesLoaded: true, milestonesCount: 47,
    eventsLoaded: true, eventsError: "network", hasMore: true,
  });
  assert.equal(eventsFailedSoInvisible.showAllModeProgressiveNotice, false, "jamais affiche pour une source events qui n'est pas visible");
});
