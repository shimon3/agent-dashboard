// public/timelineHelpers.js — HIST-V1D : logique PURE de la page Timeline,
// separee de app.js pour rester testable sans navigateur (voir
// test/timelineHelpers.test.js, node:test). Aucun acces DOM/fetch/state ici
// — uniquement des fonctions qui prennent des valeurs et renvoient des
// valeurs, meme discipline que orchestrator/eventAttribution.js/
// decisionsRetention.js cote serveur.
//
// Charge en <script> classique (voir index.html, comme icons.js) : les
// fonctions ci-dessous sont donc des globales navigateur ordinaires, jamais
// un objet namespace. Le garde `typeof module !== "undefined"` en bas de ce
// fichier ne s'execute JAMAIS dans un navigateur (qui ne definit pas
// `module`) — il ne sert qu'a rendre ce meme fichier `require()`-able
// directement par node:test, sans dupliquer la logique dans un second
// fichier, et sans affecter le comportement charge par index.html.

// Construit l'URL de GET /api/projects/:projectId/timeline. N'inclut QUE
// les parametres reellement fournis (cursor/kind/limit) — jamais une valeur
// vide/undefined envoyee comme si elle etait choisie. URLSearchParams gere
// deja tout l'encodage (projectId, kind en texte libre, cursor base64url) :
// aucune concatenation manuelle qui pourrait mal echapper un caractere.
function buildTimelineUrl(projectId, options) {
  const opts = options || {};
  const params = new URLSearchParams();
  if (opts.cursor) params.set("cursor", opts.cursor);
  if (opts.kind) params.set("kind", opts.kind);
  if (opts.limit !== undefined && opts.limit !== null) params.set("limit", String(opts.limit));
  const qs = params.toString();
  return `/api/projects/${encodeURIComponent(projectId)}/timeline${qs ? `?${qs}` : ""}`;
}

// Determine si passer de `prevQuery` a `nextQuery` doit reinitialiser
// cursor/events/suggestions (changement de CIBLE de requete — projet ou
// filtre kind) ou non (ex: seul le cursor avance, cas de "Charger plus").
// Pure, jamais lie a l'etat reel de l'app — voir HIST-V1D FINAL DESIGN
// section 4 (protection anti-course) et section 1 (reset du filtre kind).
function isTimelineResetChange(prevQuery, nextQuery) {
  const prev = prevQuery || {};
  const next = nextQuery || {};
  return prev.projectId !== next.projectId || prev.kind !== next.kind;
}

// Prepare la liste d'options pour le selecteur de projet a partir de la
// reponse brute de GET /api/projects. DEFENSIF : ne copie jamais `path`
// meme s'il apparaissait un jour dans la reponse par regression cote
// serveur — seuls les champs explicitement enumeres ci-dessous peuvent
// exister sur un objet resultat (voir HIST-V1D FINAL DESIGN section 12).
function projectOptionsFromApiResponse(projects) {
  if (!Array.isArray(projects)) return [];
  return projects
    .map((p) => ({
      projectId: p && typeof p.projectId === "string" ? p.projectId : "",
      displayName: p && typeof p.displayName === "string" ? p.displayName : "",
      firstOpenedAt: p && typeof p.firstOpenedAt === "string" ? p.firstOpenedAt : null,
      lastOpenedAt: p && typeof p.lastOpenedAt === "string" ? p.lastOpenedAt : null,
      reachable: !!(p && p.reachable),
    }))
    .filter((p) => p.projectId);
}

// Etat d'affichage de la zone Timeline (hors selecteur de projet) — priorite
// explicite : pas de projet selectionne > chargement > erreur > vide > liste.
// `showRetentionWarning` est INDEPENDANT de l'etat principal (un projet peut
// etre "empty" alors que TOUS ses evenements ont ete evinces par la
// retention, tout comme "list") — jamais fusionne en un seul enum qui
// masquerait cette combinaison. Jamais un texte ici : uniquement des noms
// d'etat, le rendu reel (i18n, DOM) reste dans app.js.
function timelineDisplayState(input) {
  const state_input = input || {};
  let state;
  if (state_input.noProjectSelected) state = "no-project";
  else if (state_input.loading) state = "loading";
  else if (state_input.error) state = "error";
  else if (!state_input.eventsCount) state = "empty";
  else state = "list";
  const showRetentionWarning =
    state !== "loading" && state !== "no-project" && state !== "error" && !!(state_input.retentionEvictedCount > 0);
  return { state, showRetentionWarning };
}

// Libelle humain d'un evenement, memes regles que teamEventLabel()/
// decisionCategoryLabel() deja existantes dans app.js (voir HIST-V1D FINAL
// DESIGN section 1 et 10) — generalisees ici avec `translate` INJECTE
// (meme signature que t(cle, vars, filetSecours) de i18n.js) plutot que
// d'appeler directement le t() global, pour rester testable sans charger
// tout i18n.js. Un kind/categorie INCONNU(e) ne masque jamais l'evenement :
// repli sur le kind technique brut, jamais une chaine vide ni "undefined".
function kindLabel(kind, category, translate) {
  const t =
    typeof translate === "function"
      ? translate
      : (key, vars, fallbackText) => (fallbackText !== undefined ? fallbackText : key);
  if (kind === "decision") {
    if (!category) return t("decisions.fallback", null, "decision");
    return t(`decisions.${category}`, null, category);
  }
  return t(`events.${kind}`, null, kind);
}

// ============================================================================
// HIST-V2D — Mode selector (Tous / Jalons / Événements) : logique PURE de
// normalisation temporelle et de fusion entre deux sources structurellement
// differentes (runtime events pagines par cursor, milestones complets non
// pagines). Meme discipline que le reste de ce fichier : aucun DOM, aucun
// fetch, aucun etat global — uniquement des fonctions valeur -> valeur,
// testees independamment (voir test/timelineHelpers.test.js).
// ============================================================================

// Point de decision UNIQUE "cette reponse est-elle perimee ?" (HIST-V2D
// IMPLEMENTATION "Race protection" : reutilise timelineRequestToken pour
// Events + Milestones, jamais un second jeton dedie). Reutilise A
// L'IDENTIQUE par public/app.js:fetchTimelinePage ET
// ensureTimelineMilestonesLoaded — jamais deux comparaisons `!==` qui
// pourraient un jour diverger silencieusement (meme discipline que
// isTimelineResetChange ci-dessus). Extrait ici (plutot qu'un `!==` inline
// duplique) precisement pour rendre cette protection prouvable par mutation
// test, app.js lui-meme n'etant jamais execute par ce harnais (voir entete
// de ce fichier).
function isTimelineResponseStale(myToken, currentToken) {
  return myToken !== currentToken;
}

const TIMELINE_MODES = ["events", "milestones", "all"];

function isValidTimelineMode(value) {
  return TIMELINE_MODES.indexOf(value) !== -1;
}

// Quels controles de filtre sont visibles pour un mode donne (HIST-V2D
// DESIGN section 7) : le filtre "kind" n'a de sens que pour des evenements
// runtime (vocabulaire task_completed/decision/...) — jamais applique
// silencieusement aux milestones (vocabulaire FOUNDATION/UI/FEATURE/...,
// disjoint). Masque (jamais desactive-en-place) en Jalons/Tous, pour ne
// jamais laisser croire qu'il filtre une source qu'il ne touche pas.
function timelineModeFilterVisibility(mode) {
  return { kind: mode === "events" };
}

// Normalise {date, time} d'un milestone (V2B) en epoch millisecondes,
// COMPARABLE directement a un event.time runtime (deja epoch ms, voir
// orchestrator/decisions.js). Ne reutilise JAMAIS la cle de tri backend
// (orchestrator/projectMilestones.js:milestoneSortKey) : celle-ci compare
// des STRINGS `${date}T${time}` lexicographiquement, correcte uniquement si
// tous les offsets UTC partages sont identiques (vrai sur le dataset reel a
// ce jour, pas une garantie generale) — voir HIST-V2D DESIGN section 12.
//
// Regles, dans l'ordre :
//  1. `time` present (string non vide) -> Date.parse(`${date}T${time}`).
//     L'offset EXPLICITE porte par `time` (ex. "+03:00") rend ce parsing
//     independant du fuseau du navigateur executant ce code — c'est
//     precisement le role d'un offset ISO 8601 explicite.
//  2. `time` absent, ou l'etape 1 a produit NaN (donnee corrompue) ->
//     repli sur minuit UTC de `date` seul : Date.parse(`${date}T00:00:00Z`)
//     — convention DETERMINISTE documentee ici, jamais un point flottant
//     invente. Toujours independant du fuseau navigateur (suffixe Z
//     explicite).
//  3. Meme `date` est illisible (etape 2 encore NaN) -> Number.NEGATIVE_INFINITY.
//     JAMAIS NaN : NaN comparerait toujours faux des deux cotes dans
//     Array.sort (ordre indetermine/instable, silencieux). -Infinity est un
//     nombre reel valide pour un comparateur — un milestone dont la date
//     elle-meme est corrompue est ainsi TOUJOURS affiche (jamais masque),
//     mais pousse deterministiquement en dernier (le plus "vieux" possible)
//     plutot que de fausser le tri ou de planter.
function milestoneSortKeyMs(milestone) {
  const m = milestone || {};
  const date = typeof m.date === "string" ? m.date : "";
  const time = typeof m.time === "string" && m.time ? m.time : null;

  if (time) {
    const withTime = Date.parse(`${date}T${time}`);
    if (!Number.isNaN(withTime)) return withTime;
  }

  const dateOnly = Date.parse(`${date}T00:00:00Z`);
  if (!Number.isNaN(dateOnly)) return dateOnly;

  return Number.NEGATIVE_INFINITY;
}

// HIST-V2D-FIX1 (BLOCKER) — adapte un event runtime BRUT, forme API V1C
// (GET /api/projects/:id/timeline -> {id, runId, time, kind, payload,
// category?}, voir orchestrator/teamService.js:shapeTimelineEvent) vers la
// forme attendue par le rendu DOM partage (buildTimelineItems dans app.js,
// et buildTimelineEventNode pour le mode Tous : {id, runId, time, type,
// payload}). POINT UNIQUE de cette conversion, reutilise A L'IDENTIQUE par
// le mode Evenements (renderTimelineEvents) ET le mode Tous
// (renderTimelineAllView) — jamais deux adaptations independantes qui
// pourraient un jour diverger : c'est EXACTEMENT l'absence de cette meme
// conversion dans le second chemin (Tous) qui produisait "events.undefined"
// (kindLabel(undefined, ...) -> repli sur la cle litterale "events.undefined"),
// une icone generique au lieu de l'icone reelle (ACTIVITY_ICONS[undefined]),
// une severite toujours "info" (EVENT_TYPE_SEVERITY[undefined]), et la perte
// du message des events "decision" (`e.type === "decision"` toujours faux).
// `category` (top-niveau, ajoute par shapeTimelineEvent pour les suggestions
// du filtre kind) n'est jamais lu par le rendu — kindLabel lit exclusivement
// `payload.category` — donc jamais reporte ici, memes champs EXACTEMENT que
// l'adaptation historique deja presente dans renderTimelineEvents.
function adaptRuntimeEvent(e) {
  const r = e || {};
  return { id: r.id, runId: r.runId, time: r.time, type: r.kind, payload: r.payload };
}

// Forme commune {sortKeyMs, kind, id, raw} pour un event runtime OU un
// milestone — seul point d'entree pour comparer les deux sources (jamais de
// comparaison ad hoc ailleurs). `id` alimente UNIQUEMENT le tie-break de
// mergeTimelineEntries, jamais affiche tel quel a l'utilisateur (voir HIST-V2D
// DESIGN section 5 : id/sourceEntryId/source/createdAt/updatedAt restent des
// details d'implementation, jamais montres).
function normalizeTimelineEntry(raw, kind) {
  const r = raw || {};
  if (kind === "milestone") {
    return { sortKeyMs: milestoneSortKeyMs(r), kind: "milestone", id: typeof r.id === "string" ? r.id : "", raw: r };
  }
  // Event runtime : event.time est deja un epoch ms reel (Date.now(), voir
  // orchestrator/decisions.js) — jamais reparse. Meme discipline defensive
  // que milestoneSortKeyMs ci-dessus : une valeur inattendue (jamais NaN
  // silencieux dans le comparateur) retombe sur -Infinity, pas sur NaN.
  const time = typeof r.time === "number" && !Number.isNaN(r.time) ? r.time : Number.NEGATIVE_INFINITY;
  return { sortKeyMs: time, kind: "event", id: typeof r.id === "string" ? r.id : "", raw: r };
}

// Ordre d'affichage du mode "Jalons" seul : IDENTITE stricte, jamais un tri
// cote client (HIST-V2D DESIGN/IMPLEMENTATION : "Ne retrie pas Jalons en
// descendant" — l'ordre ASC deja fourni par GET /api/projects/:id/milestones
// (orchestrator/projectMilestones.js:sortMilestones, "naissance du projet ->
// aujourd'hui") doit rester EXACTEMENT celui recu). Exister comme fonction
// nommee et testee (plutot qu'un simple passage direct de `data.milestones`
// dans app.js) documente et PROUVE cette invariance par un test automatise,
// dans un projet ou app.js lui-meme n'est jamais execute par les tests (voir
// entete de ce fichier — DOM/fetch absents du harnais de test).
function timelineMilestonesRenderOrder(milestones) {
  return Array.isArray(milestones) ? milestones : [];
}

// Fusion DETERMINISTE de milestones complets + events runtime actuellement
// charges (HIST-V2D DESIGN section 6, mode "Tous" — union honnete, jamais un
// pretendu ordre global complet tant que tous les events runtime ne sont pas
// charges). Tri DESCENDANT (le plus recent en premier, coherent avec le mode
// Evenements deja newest-first) : cle primaire `sortKeyMs`, tie-break
// EXPLICITE `kind` (ASC, "event" < "milestone") puis `id` (ASC) — jamais un
// repli implicite sur l'ordre d'arrivee reseau/insertion, qui rendrait le
// resultat instable selon quelle reponse HTTP est arrivee en premier.
//
// Comparaisons faites avec des operateurs (> / <), JAMAIS une soustraction
// (`b.sortKeyMs - a.sortKeyMs`) : deux entrees a -Infinity (donnees
// corrompues, voir milestoneSortKeyMs) donneraient `-Infinity - -Infinity`
// = NaN avec une soustraction, un comparateur invalide qui casserait
// silencieusement tout le tri. Les operateurs de comparaison restent
// corrects et deterministes meme pour -Infinity/-Infinity (egalite ->
// tie-break normal).
function mergeTimelineEntries(milestones, events) {
  const ms = Array.isArray(milestones) ? milestones : [];
  const ev = Array.isArray(events) ? events : [];
  const normalized = ms.map((m) => normalizeTimelineEntry(m, "milestone")).concat(ev.map((e) => normalizeTimelineEntry(e, "event")));

  return normalized.sort((a, b) => {
    if (a.sortKeyMs > b.sortKeyMs) return -1;
    if (a.sortKeyMs < b.sortKeyMs) return 1;
    if (a.kind !== b.kind) return a.kind < b.kind ? -1 : 1;
    if (a.id !== b.id) return a.id < b.id ? -1 : 1;
    return 0;
  });
}

// Etat d'affichage combine du mode "Tous" (deux sources independantes,
// chacune avec son propre cycle loading/error/loaded — voir HIST-V2D DESIGN
// section 10). Priorite explicite :
//  - noProjectSelected -> "no-project" (comme timelineDisplayState).
//  - NI l'une NI l'autre source n'a encore de resultat exploitable
//    (chargee avec succes OU en erreur) -> "loading" (rien a montrer).
//  - LES DEUX sources sont en erreur -> "error" (echec complet, jamais une
//    page vide silencieuse).
//  - Sinon : degradation honnete — chaque source reussie reste VISIBLE meme
//    si l'autre a echoue (jamais masquee a cause de l'echec de l'autre),
//    avec un avertissement dedie nommant explicitement la source en echec.
//    "empty" seulement si les deux sources visibles sont vides, "list"
//    sinon. `showAllModeProgressiveNotice` : uniquement quand des events
//    sont effectivement affiches ET qu'il en reste a charger (hasMore) —
//    ne jamais laisser croire que "Tous" est l'historique runtime complet
//    tant que hasMore est vrai (HIST-V2D DESIGN section 6).
function timelineAllModeDisplayState(input) {
  const i = input || {};
  if (i.noProjectSelected) {
    return {
      state: "no-project",
      milestonesVisible: false,
      eventsVisible: false,
      milestonesWarning: false,
      eventsWarning: false,
      showAllModeProgressiveNotice: false,
    };
  }

  const milestonesSettled = !!i.milestonesLoaded || !!i.milestonesError;
  const eventsSettled = !!i.eventsLoaded || !!i.eventsError;

  if (!milestonesSettled && !eventsSettled) {
    return {
      state: "loading",
      milestonesVisible: false,
      eventsVisible: false,
      milestonesWarning: false,
      eventsWarning: false,
      showAllModeProgressiveNotice: false,
    };
  }

  if (i.milestonesError && i.eventsError) {
    return {
      state: "error",
      milestonesVisible: false,
      eventsVisible: false,
      milestonesWarning: false,
      eventsWarning: false,
      showAllModeProgressiveNotice: false,
    };
  }

  const milestonesVisible = milestonesSettled && !i.milestonesError;
  const eventsVisible = eventsSettled && !i.eventsError;
  const totalCount = (milestonesVisible ? Number(i.milestonesCount) || 0 : 0) + (eventsVisible ? Number(i.eventsCount) || 0 : 0);

  return {
    state: totalCount === 0 ? "empty" : "list",
    milestonesVisible,
    eventsVisible,
    // Un avertissement ne nomme que la source EFFECTIVEMENT en echec, et
    // seulement quand l'autre source reste affichee (sinon c'est deja
    // couvert par l'etat "error" complet ci-dessus).
    milestonesWarning: !!i.milestonesError && eventsVisible,
    eventsWarning: !!i.eventsError && milestonesVisible,
    showAllModeProgressiveNotice: eventsVisible && !!i.hasMore,
  };
}

if (typeof module !== "undefined") {
  module.exports = {
    buildTimelineUrl,
    isTimelineResetChange,
    projectOptionsFromApiResponse,
    timelineDisplayState,
    kindLabel,
    isTimelineResponseStale,
    TIMELINE_MODES,
    isValidTimelineMode,
    timelineModeFilterVisibility,
    timelineMilestonesRenderOrder,
    milestoneSortKeyMs,
    adaptRuntimeEvent,
    normalizeTimelineEntry,
    mergeTimelineEntries,
    timelineAllModeDisplayState,
  };
}
