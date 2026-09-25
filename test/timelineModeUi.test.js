// test/timelineModeUi.test.js — HIST-V2D : verification STRUCTURELLE (texte
// source) du selecteur de mode Tous/Jalons/Evenements et des traductions
// FR/EN/HE associees. Ce depot n'a AUCUN harnais DOM/navigateur pour les
// tests (voir public/timelineHelpers.js entete : app.js/index.html ne sont
// executes que par un vrai navigateur) — ces tests lisent donc directement
// public/i18n.js et public/index.html comme du texte, meme discipline que
// test/renderProjectTimelineMarkdown.test.js pour docs/history/*.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");

const i18nSource = fs.readFileSync(path.join(__dirname, "..", "public", "i18n.js"), "utf8");
const htmlSource = fs.readFileSync(path.join(__dirname, "..", "public", "index.html"), "utf8");

const NEW_MODE_KEYS = [
  "timeline.modeSelectorAriaLabel",
  "timeline.modeAll",
  "timeline.modeMilestones",
  "timeline.modeEvents",
  "timeline.emptyMilestones",
  "timeline.emptyAll",
  "timeline.milestonesUnavailableWarning",
  "timeline.eventsUnavailableWarning",
  "timeline.allProgressiveNotice",
];

function countOccurrences(haystack, needle) {
  return haystack.split(needle).length - 1;
}

test("i18n : chaque nouvelle cle timeline.mode*/empty*/warning*/notice existe EXACTEMENT 3 fois (fr+en+he), jamais une langue oubliee", () => {
  for (const key of NEW_MODE_KEYS) {
    const count = countOccurrences(i18nSource, `"${key}":`);
    assert.equal(count, 3, `"${key}" doit apparaitre exactement 3 fois (fr/en/he), trouve : ${count}`);
  }
});

test("i18n HE : modeAll/modeMilestones/modeEvents portent EXACTEMENT les chaines Unicode demandees (jamais une chaine visuellement copiee/inversee)", () => {
  assert.ok(i18nSource.includes('"timeline.modeAll": "הכול"'), "modeAll HE doit etre exactement הכול");
  assert.ok(i18nSource.includes('"timeline.modeMilestones": "אבני דרך"'), "modeMilestones HE doit etre exactement אבני דרך");
  assert.ok(i18nSource.includes('"timeline.modeEvents": "אירועים"'), "modeEvents HE doit etre exactement אירועים");
});

test("i18n FR/EN : modeAll/modeMilestones/modeEvents portent les libelles attendus", () => {
  assert.ok(i18nSource.includes('"timeline.modeAll": "Tous"'));
  assert.ok(i18nSource.includes('"timeline.modeMilestones": "Jalons"'));
  assert.ok(i18nSource.includes('"timeline.modeEvents": "Événements"'));
  assert.ok(i18nSource.includes('"timeline.modeAll": "All"'));
  assert.ok(i18nSource.includes('"timeline.modeMilestones": "Milestones"'));
  assert.ok(i18nSource.includes('"timeline.modeEvents": "Events"'));
});

test("index.html : le tablist du mode selector existe avec exactement 3 tabs (all/milestones/events), role tablist/tab, aria-selected", () => {
  const tabsBlockMatch = htmlSource.match(/<div class="timeline-mode-tabs"[\s\S]*?<\/div>/);
  assert.ok(tabsBlockMatch, "le conteneur .timeline-mode-tabs doit exister");
  const block = tabsBlockMatch[0];
  assert.ok(block.includes('role="tablist"'));
  const tabMatches = block.match(/role="tab"/g) || [];
  assert.equal(tabMatches.length, 3, "exactement 3 role=tab");
  ["all", "milestones", "events"].forEach((mode) => {
    assert.ok(block.includes(`data-mode="${mode}"`), `data-mode="${mode}" doit exister`);
  });
});

test("index.html : le mode initial actif est EXACTEMENT Evenements (preserve V1D par defaut)", () => {
  const tabsBlockMatch = htmlSource.match(/<div class="timeline-mode-tabs"[\s\S]*?<\/div>/);
  const block = tabsBlockMatch[0];
  const activeMatch = block.match(/<button[^>]*class="timeline-mode-tab active"[^>]*>/);
  assert.ok(activeMatch, "un seul bouton doit porter la classe active au chargement");
  assert.ok(activeMatch[0].includes('data-mode="events"'), "le mode actif par defaut doit etre data-mode=events");
  assert.ok(activeMatch[0].includes('aria-selected="true"'));
  const otherActiveSelected = (block.match(/aria-selected="true"/g) || []).length;
  assert.equal(otherActiveSelected, 1, "un seul tab aria-selected=true a la fois");
});

test("index.html : le champ filtre kind porte l'id attendu par timelineModeFilterVisibility (public/app.js)", () => {
  assert.ok(htmlSource.includes('class="timeline-filter-field" id="timelineKindFilterField"'));
});

test("index.html : les nouveaux bandeaux mode Tous existent (source-warning, progressive-notice), caches par defaut", () => {
  assert.ok(htmlSource.includes('id="timelineSourceWarning"') && htmlSource.match(/id="timelineSourceWarning"[^>]*hidden/));
  assert.ok(
    htmlSource.includes('id="timelineAllProgressiveNotice"') && htmlSource.match(/id="timelineAllProgressiveNotice"[^>]*hidden/)
  );
});

// --- HIST-V2D-FIX1 (finding C) : relation tab <-> panel ---------------
// Devient rouge si cette relation est retiree (aria-controls sur un tab,
// role=tabpanel/id/aria-labelledby sur le panel partage) -- meme discipline
// "structurelle, texte source" que le reste de ce fichier (aucun harnais DOM
// dans ce depot).

const EXPECTED_TAB_IDS = {
  all: "timelineModeTabAll",
  milestones: "timelineModeTabMilestones",
  events: "timelineModeTabEvents",
};

test("index.html : chaque tab a un id stable ET aria-controls pointant vers l'UNIQUE panel partage #timelineTabpanel", () => {
  const tabsBlockMatch = htmlSource.match(/<div class="timeline-mode-tabs"[\s\S]*?<\/div>/);
  assert.ok(tabsBlockMatch);
  const block = tabsBlockMatch[0];
  for (const [mode, id] of Object.entries(EXPECTED_TAB_IDS)) {
    const tabMatch = block.match(new RegExp(`<button[^>]*data-mode="${mode}"[^>]*>`));
    assert.ok(tabMatch, `le tab data-mode="${mode}" doit exister`);
    assert.ok(tabMatch[0].includes(`id="${id}"`), `data-mode="${mode}" doit porter id="${id}"`);
    assert.ok(tabMatch[0].includes('aria-controls="timelineTabpanel"'), `data-mode="${mode}" doit porter aria-controls="timelineTabpanel"`);
  }
});

test("index.html : le panel de contenu partage porte role=tabpanel, l'id cible, et un aria-labelledby vers le tab actif par defaut", () => {
  const panelMatch = htmlSource.match(/<section[^>]*id="timelineTabpanel"[^>]*>/);
  assert.ok(panelMatch, "le panel #timelineTabpanel doit exister");
  const panel = panelMatch[0];
  assert.ok(panel.includes('role="tabpanel"'));
  assert.ok(
    panel.includes(`aria-labelledby="${EXPECTED_TAB_IDS.events}"`),
    "au chargement (mode Evenements actif par defaut), aria-labelledby doit pointer vers le tab Evenements"
  );
});

test("app.js : renderTimelineModeTabs met a jour dynamiquement aria-labelledby du panel vers le tab ACTUELLEMENT actif", () => {
  const appSource = fs.readFileSync(path.join(__dirname, "..", "public", "app.js"), "utf8");
  const fnMatch = appSource.match(/function renderTimelineModeTabs\(\) \{[\s\S]*?\n\}/);
  assert.ok(fnMatch, "renderTimelineModeTabs doit exister");
  assert.ok(
    fnMatch[0].includes('setAttribute("aria-labelledby"'),
    "renderTimelineModeTabs doit mettre a jour aria-labelledby du panel a chaque changement de tab actif"
  );
});
