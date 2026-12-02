// test/teamStopUi.test.js — SEC-P1C : bouton "Arreter l'equipe" (#teamStopBtn).
//
// Ce depot n'a aucun harnais DOM/navigateur (voir test/stopAllUx.test.js).
// Trois niveaux :
//   1. classifyTeamStopOutcome (public/teamStopOutcome.js) teste REELLEMENT ;
//   2. le VRAI bloc SEC-P1C de public/app.js (handler + affichage) extrait et
//      execute dans un contexte vm avec un DOM/fetch simules : double clic,
//      lecture reelle de la reponse, message affiche ;
//   3. public/i18n.js charge dans un contexte vm par langue (fr/en/he) : les
//      cles existent, s'interpolent, et l'hebreu est en RTL avec les noms
//      d'agents isoles (FSI/PDI).

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const vm = require("vm");

const { classifyTeamStopOutcome, TEAM_STOP_OUTCOME_KEYS, TEAM_STOP_ERROR_KEYS } = require("../public/teamStopOutcome");

const PUBLIC = path.join(__dirname, "..", "public");
const appSource = fs.readFileSync(path.join(PUBLIC, "app.js"), "utf8");
const htmlSource = fs.readFileSync(path.join(PUBLIC, "index.html"), "utf8");
const i18nSource = fs.readFileSync(path.join(PUBLIC, "i18n.js"), "utf8");

const EMPTY = { confirmed: [], pending: [], unconfirmed: [], ownershipLost: [], executionMismatch: [], stopErrors: [] };
const body = (outcome, ok, executions = {}, extra = {}) => ({ ok, outcome, runLogicallyStopped: true, executions: { ...EMPTY, ...executions }, ...extra });

// --- 1. Classification ------------------------------------------------------

test("classifyTeamStopOutcome : succes UNIQUEMENT pour 200 + ok:true + confirmed", () => {
  const c = classifyTeamStopOutcome(200, body("confirmed", true, { confirmed: [{ provider: "codex" }] }));
  assert.equal(c.tone, "success");
  assert.equal(c.key, "run.stopConfirmed");
});

test("classifyTeamStopOutcome : not_required et execution_mismatch sont neutres, jamais un succes", () => {
  assert.equal(classifyTeamStopOutcome(200, body("not_required", true)).tone, "neutral");
  const m = classifyTeamStopOutcome(200, body("execution_mismatch", true, { executionMismatch: [{ provider: "claude" }] }));
  assert.equal(m.tone, "neutral");
  assert.equal(m.key, "run.stopExecutionMismatch");
  assert.deepEqual(m.agents, ["claude"]);
});

test("classifyTeamStopOutcome : 'confirmed' annonce mais HTTP/ok incoherents -> erreur, jamais un succes", () => {
  assert.equal(classifyTeamStopOutcome(500, body("confirmed", true)).tone, "error");
  assert.equal(classifyTeamStopOutcome(200, body("confirmed", false)).tone, "error");
  assert.equal(classifyTeamStopOutcome(202, body("not_required", true)).tone, "error");
});

test("classifyTeamStopOutcome : stopped:true / runLogicallyStopped:true ne suffisent JAMAIS a un succes", () => {
  for (const data of [{ stopped: true }, { ok: true, stopped: true }, { ok: true, runLogicallyStopped: true }]) {
    assert.equal(classifyTeamStopOutcome(200, data).tone, "error", JSON.stringify(data));
  }
});

for (const [outcome, category, status, tone] of [
  ["pending", "pending", 202, "neutral"],
  ["unconfirmed", "unconfirmed", 504, "error"],
  ["ownership_lost", "ownershipLost", 500, "error"],
  ["stop_error", "stopErrors", 500, "error"],
]) {
  test(`classifyTeamStopOutcome : ${outcome} -> ton ${tone}, cle dediee, providers concernes`, () => {
    const c = classifyTeamStopOutcome(status, body(outcome, false, { [category]: [{ provider: "claude" }, { provider: "claude" }] }));
    assert.equal(c.tone, tone);
    assert.equal(c.outcome, outcome);
    assert.equal(c.key, TEAM_STOP_OUTCOME_KEYS[outcome]);
    assert.deepEqual(c.agents, ["claude"], "providers dedoublonnes");
  });
}

test("classifyTeamStopOutcome : RUN_STOP_UNRESOLVED (alreadyStopped + stillActive) -> erreur, providers nommes, jamais neutre/succes", () => {
  const c = classifyTeamStopOutcome(409, {
    ok: false,
    outcome: "error",
    code: "RUN_STOP_UNRESOLVED",
    alreadyStopped: true,
    stillActive: [{ provider: "claude" }, { provider: "codex" }, { provider: "claude" }],
  });
  assert.equal(c.tone, "error");
  assert.equal(c.key, "run.stopUnresolved");
  assert.deepEqual(c.agents, ["claude", "codex"]);
});

test("classifyTeamStopOutcome : chaque code d'erreur serveur a sa cle ; inconnu/absent/non-JSON -> erreur generique", () => {
  for (const [code, key] of Object.entries(TEAM_STOP_ERROR_KEYS)) {
    const c = classifyTeamStopOutcome(400, { ok: false, outcome: "error", code });
    assert.equal(c.tone, "error");
    assert.equal(c.key, key);
  }
  assert.equal(classifyTeamStopOutcome(500, { ok: false, outcome: "error", code: "INTERNAL_ERROR" }).key, "run.stopFailed");
  assert.equal(classifyTeamStopOutcome(500, null).key, "run.stopFailed");
  assert.equal(classifyTeamStopOutcome(200, { ok: true, outcome: "inconnu" }).tone, "error");
});

const AGENT_KEYS = ["run.stopExecutionMismatch", "run.stopPending", "run.stopUnconfirmed", "run.stopOwnershipLost", "run.stopError", "run.stopUnresolved"];

// --- 2. Vrai bloc de public/app.js execute dans un DOM simule ----------------

function extractTeamStopBlock() {
  const start = appSource.indexOf("const teamStopStatusEl = document.getElementById(\"teamStopStatus\");");
  assert.ok(start >= 0, "bloc SEC-P1C introuvable dans app.js");
  const listener = appSource.indexOf("teamStopBtn.addEventListener(\"click\", async () => {", start);
  assert.ok(listener > start);
  const end = appSource.indexOf("\n});", listener);
  return appSource.slice(start, end + 4);
}

function fakeElement() {
  const classes = new Set();
  const attrs = {};
  const listeners = {};
  return {
    hidden: true,
    disabled: false,
    textContent: "",
    classList: {
      add: (c) => classes.add(c),
      remove: (...cs) => cs.forEach((c) => classes.delete(c)),
      has: (c) => classes.has(c),
    },
    setAttribute: (k, v) => {
      attrs[k] = String(v);
    },
    removeAttribute: (k) => {
      delete attrs[k];
    },
    getAttribute: (k) => (k in attrs ? attrs[k] : null),
    addEventListener: (type, fn) => {
      listeners[type] = fn;
    },
    listeners,
  };
}

function makeUi({ runId = "run-42", respond }) {
  const teamStopBtn = fakeElement();
  const statusEl = fakeElement();
  const fetchCalls = [];
  let refreshCount = 0;
  const sandbox = {
    document: { getElementById: (id) => (id === "teamStopStatus" ? statusEl : null) },
    teamStopBtn,
    latestTeamState: runId ? { run: { id: runId } } : { run: null },
    classifyTeamStopOutcome,
    // Ne montre {agents} que pour les cles qui l'utilisent (comme le vrai t()).
    t: (key, vars) => `${key}${AGENT_KEYS.includes(key) && vars && vars.agents ? `[${vars.agents}]` : ""}`,
    refreshTeamState: () => {
      refreshCount++;
    },
    fetch: (url, options) => {
      fetchCalls.push({ url, options });
      return respond(options);
    },
    JSON,
  };
  vm.createContext(sandbox);
  vm.runInContext(`${extractTeamStopBlock()}\nthis.__setTeamStopStatus = setTeamStopStatus;`, sandbox);
  return {
    sandbox,
    teamStopBtn,
    statusEl,
    fetchCalls,
    click: () => teamStopBtn.listeners.click(),
    refreshCount: () => refreshCount,
  };
}

const httpResponse = (status, data) => ({ status, json: async () => data });

test("UI : double clic pendant l'arret -> UNE seule requete ; bouton desactive et aria-busy pendant l'attente", async () => {
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  const ui = makeUi({ respond: () => gate });
  const first = ui.click();
  const second = ui.click();
  const third = ui.click();
  assert.equal(ui.fetchCalls.length, 1, "un seul POST malgre trois clics");
  assert.equal(ui.teamStopBtn.disabled, true);
  assert.equal(ui.teamStopBtn.getAttribute("aria-busy"), "true");
  assert.equal(ui.statusEl.textContent, "run.stopBusy");
  assert.ok(ui.statusEl.classList.has("is-busy"));
  release(httpResponse(200, body("confirmed", true, { confirmed: [{ provider: "codex" }] })));
  await Promise.all([first, second, third]);
  assert.equal(ui.teamStopBtn.disabled, false, "reactive apres la reponse");
  assert.equal(ui.teamStopBtn.getAttribute("aria-busy"), null);
  assert.equal(ui.refreshCount(), 1);
  // Un clic ULTERIEUR reste possible (le verrou n'est pas permanent).
  await ui.click();
  assert.equal(ui.fetchCalls.length, 2);
});

test("UI : le runId EXACT du run affiche est envoye en JSON", async () => {
  const ui = makeUi({ runId: "run-exact-7", respond: async () => httpResponse(200, body("not_required", true)) });
  await ui.click();
  assert.equal(ui.fetchCalls[0].url, "/api/team/stop");
  assert.equal(ui.fetchCalls[0].options.method, "POST");
  assert.equal(ui.fetchCalls[0].options.headers["Content-Type"], "application/json");
  assert.deepEqual(JSON.parse(ui.fetchCalls[0].options.body), { runId: "run-exact-7" });
});

test("UI : aucun run affiche -> aucune requete", async () => {
  const ui = makeUi({ runId: null, respond: async () => assert.fail("aucune requete attendue") });
  await ui.click();
  assert.equal(ui.fetchCalls.length, 0);
  assert.equal(ui.teamStopBtn.disabled, false);
});

for (const [label, status, data, expectedText, expectedTone] of [
  ["confirmed", 200, body("confirmed", true, { confirmed: [{ provider: "codex" }] }), "run.stopConfirmed", "success"],
  ["not_required", 200, body("not_required", true), "run.stopNotRequired", "neutral"],
  ["execution_mismatch", 200, body("execution_mismatch", true, { executionMismatch: [{ provider: "claude" }] }), "run.stopExecutionMismatch[claude]", "neutral"],
  ["pending", 202, body("pending", false, { pending: [{ provider: "claude" }] }), "run.stopPending[claude]", "neutral"],
  ["unconfirmed", 504, body("unconfirmed", false, { unconfirmed: [{ provider: "codex" }] }), "run.stopUnconfirmed[codex]", "error"],
  ["ownership_lost", 500, body("ownership_lost", false, { ownershipLost: [{ provider: "codex" }] }), "run.stopOwnershipLost[codex]", "error"],
  ["stop_error", 500, body("stop_error", false, { stopErrors: [{ provider: "claude" }] }), "run.stopError[claude]", "error"],
  ["RUN_NOT_FOUND", 404, { ok: false, outcome: "error", code: "RUN_NOT_FOUND" }, "run.stopRunNotFound", "error"],
  ["AMBIGUOUS_RUN_SELECTION", 409, { ok: false, outcome: "error", code: "AMBIGUOUS_RUN_SELECTION" }, "run.stopAmbiguous", "error"],
  ["RUN_STOP_UNRESOLVED", 409, { ok: false, outcome: "error", code: "RUN_STOP_UNRESOLVED", alreadyStopped: true, stillActive: [{ provider: "codex" }] }, "run.stopUnresolved[codex]", "error"],
  ["INTERNAL_ERROR", 500, { ok: false, code: "INTERNAL_ERROR" }, "run.stopFailed", "error"],
]) {
  test(`UI : reponse ${label} (HTTP ${status}) -> message ${expectedText}, ton ${expectedTone}`, async () => {
    const ui = makeUi({ respond: async () => httpResponse(status, data) });
    await ui.click();
    assert.equal(ui.statusEl.textContent, expectedText);
    assert.equal(ui.statusEl.hidden, false);
    assert.ok(ui.statusEl.classList.has(`is-${expectedTone}`));
    for (const other of ["success", "neutral", "error", "busy"].filter((x) => x !== expectedTone)) {
      assert.ok(!ui.statusEl.classList.has(`is-${other}`), `jamais is-${other} en meme temps`);
    }
  });
}

test("UI : corps non-JSON -> erreur generique, jamais un succes", async () => {
  const ui = makeUi({
    respond: async () => ({
      status: 200,
      json: async () => {
        throw new SyntaxError("pas du JSON");
      },
    }),
  });
  await ui.click();
  assert.equal(ui.statusEl.textContent, "run.stopFailed");
  assert.ok(ui.statusEl.classList.has("is-error"));
  assert.equal(ui.teamStopBtn.disabled, false);
});

test("UI : erreur reseau -> errors.serverConnection, bouton reactive, etat rafraichi", async () => {
  const ui = makeUi({ respond: async () => Promise.reject(new TypeError("Failed to fetch")) });
  await ui.click();
  assert.equal(ui.statusEl.textContent, "errors.serverConnection");
  assert.ok(ui.statusEl.classList.has("is-error"));
  assert.equal(ui.teamStopBtn.disabled, false);
  assert.equal(ui.teamStopBtn.getAttribute("aria-busy"), null);
  assert.equal(ui.refreshCount(), 1);
});

test("app.js : le message reste visible apres l'interruption du meme run, masque seulement si un AUTRE run est affiche", () => {
  const fnMatch = appSource.match(/function renderRunPanelCurrentRun\(run, tasks\) \{([\s\S]*?)\n\}/);
  assert.ok(fnMatch);
  assert.match(fnMatch[1], /if \(teamStopStatusRunId && teamStopStatusRunId !== run\.id\) setTeamStopStatus\(null, "", null\);/);
  assert.match(fnMatch[1], /\["planning", "executing", "needs_human_review"\]\.includes\(run\.status\)/, "arret explicite possible en revue humaine");
});

test("index.html : zone #teamStopStatus aria-live HORS de #runPanelActions, decrite par le bouton ; script charge avant app.js", () => {
  const actions = htmlSource.match(/<div class="run-panel-actions" id="runPanelActions">[\s\S]*?<\/div>/);
  assert.ok(actions);
  assert.ok(!actions[0].includes("id=\"teamStopStatus\""), "pas dans le conteneur masque apres l'arret");
  assert.match(actions[0], /id="teamStopBtn"[^>]*aria-describedby="teamStopStatus"/);
  const status = htmlSource.match(/<p[^>]*id="teamStopStatus"[^>]*>/);
  assert.ok(status);
  assert.match(status[0], /aria-live="polite"/);
  assert.match(status[0], /role="status"/);
  assert.match(status[0], /\bhidden\b/);
  const outcomeScript = htmlSource.indexOf('<script src="teamStopOutcome.js"></script>');
  assert.ok(outcomeScript >= 0);
  assert.ok(outcomeScript < htmlSource.indexOf('<script src="app.js"></script>'));
});

// --- 3. Traductions fr / en / he ---------------------------------------------

function loadI18n(lang) {
  const documentElement = { lang: "", dir: "" };
  const sandbox = {
    localStorage: { getItem: () => lang, setItem: () => {} },
    document: { documentElement, querySelectorAll: () => [] },
  };
  vm.createContext(sandbox);
  vm.runInContext(`${i18nSource}\nthis.__TRANSLATIONS = TRANSLATIONS; this.__t = t;`, sandbox);
  return { t: sandbox.__t, translations: sandbox.__TRANSLATIONS, documentElement };
}

const UI_KEYS = [...new Set(["run.stopBusy", "run.stopFailed", ...Object.values(TEAM_STOP_OUTCOME_KEYS), ...Object.values(TEAM_STOP_ERROR_KEYS)])];

for (const lang of ["fr", "en", "he"]) {
  test(`i18n ${lang} : toutes les cles d'arret existent, distinctes, et {agents} est interpole`, () => {
    const { t, translations } = loadI18n(lang);
    const texts = new Set();
    for (const key of UI_KEYS) {
      const raw = translations[lang][key];
      assert.equal(typeof raw, "string", `${lang}:${key} manquant`);
      assert.ok(raw.trim().length > 0);
      texts.add(raw);
      if (AGENT_KEYS.includes(key)) {
        assert.ok(raw.includes("{agents}"), `${lang}:${key} doit nommer les agents concernes`);
        const rendered = t(key, { agents: "claude, codex" });
        assert.ok(rendered.includes("claude, codex"));
        assert.ok(!rendered.includes("{agents}"));
      } else {
        assert.ok(!raw.includes("{"), `${lang}:${key} sans variable non resolue`);
      }
    }
    assert.equal(texts.size, UI_KEYS.length, "chaque resultat a un message distinct");
  });
}

test("i18n : seul run.stopConfirmed parle d'un arret confirme ; les etats non prouves ne l'affirment jamais", () => {
  const { translations } = loadI18n("fr");
  for (const key of ["run.stopPending", "run.stopUnconfirmed", "run.stopOwnershipLost", "run.stopError", "run.stopFailed"]) {
    assert.match(translations.fr[key], /pas encore confirmé|n'est pas confirmée|perdu|échoué|n'a pas pu être confirmé/, key);
  }
  for (const key of ["run.stopPending", "run.stopUnconfirmed", "run.stopOwnershipLost", "run.stopError", "run.stopFailed"]) {
    assert.match(translations.en[key], /not yet confirmed|not confirmed|lost|failed|could not be confirmed/, key);
  }
});

test("i18n he : document en RTL, noms d'agents isoles (FSI/PDI) et ponctuation non inversee", () => {
  const { t, documentElement } = loadI18n("he");
  assert.equal(documentElement.dir, "rtl");
  assert.equal(documentElement.lang, "he");
  for (const key of AGENT_KEYS) {
    const rendered = t(key, { agents: "claude, codex" });
    assert.ok(rendered.includes("\u2068claude, codex\u2069"), `${key} : noms latins isoles du texte RTL`);
    assert.match(rendered, /[֐-׿]/, `${key} : texte hebreu`);
  }
  for (const key of UI_KEYS) {
    assert.match(t(key, { agents: "claude" }), /^[֐-׿]/, `${key} commence par un caractere hebreu (sens RTL)`);
  }
});

test("i18n : run.stopUnresolved recommande le vrai STOP ALL dans les trois langues", () => {
  const { translations } = loadI18n("fr");
  assert.match(translations.fr["run.stopUnresolved"], /TOUT ARRÊTER/);
  assert.match(translations.en["run.stopUnresolved"], /STOP ALL/);
  assert.match(translations.he["run.stopUnresolved"], /עצור הכול/);
  assert.equal(translations.fr["providers.stopAll"], "TOUT ARRÊTER");
  assert.equal(translations.en["providers.stopAll"], "STOP ALL");
  assert.equal(translations.he["providers.stopAll"], "עצור הכול");
});

test("public/i18n.js (source) : aucun caractere de controle bidi BRUT ; isolations ecrites en sequences \\u2068/\\u2069 visibles", () => {
  assert.equal((i18nSource.match(/[\u2066-\u2069\u202a-\u202e\u200e\u200f]/g) || []).length, 0);
  const escapedFsi = i18nSource.split("\\u2068").length - 1;
  const escapedPdi = i18nSource.split("\\u2069").length - 1;
  // Invariant (pas un nombre fige : d'autres messages, ex. SEC-P1E, isolent
  // aussi leurs variables) : chaque ouverture a sa fermeture, et au moins
  // les 6 isolations des messages d'arret SEC-P1C sont presentes.
  assert.equal(escapedFsi, escapedPdi);
  assert.ok(escapedFsi >= 6, `au moins 6 isolations attendues, trouve ${escapedFsi}`);
});

test("i18n fr/en : aucun caractere d'isolation bidi parasite", () => {
  for (const lang of ["fr", "en"]) {
    const { translations } = loadI18n(lang);
    for (const key of UI_KEYS) assert.ok(!/[\u2066-\u2069]/.test(translations[lang][key]), `${lang}:${key}`);
  }
});
