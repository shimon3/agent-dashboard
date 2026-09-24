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

if (typeof module !== "undefined") {
  module.exports = { buildTimelineUrl, isTimelineResetChange, projectOptionsFromApiResponse, timelineDisplayState, kindLabel };
}
