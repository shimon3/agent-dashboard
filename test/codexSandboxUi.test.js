// test/codexSandboxUi.test.js — SEC-P1E : affichage des diagnostics du
// sandbox Codex (Chat et historique Equipe) et traductions fr/en/he.
//
// Meme discipline que test/sandboxWarningUi.test.js et test/teamStopUi.test.js :
// aucun navigateur ; le VRAI code de public/app.js est extrait et execute dans
// un contexte vm avec un DOM minimal ; public/i18n.js est charge par langue.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const PUBLIC = path.join(__dirname, "..", "public");
const appSource = fs.readFileSync(path.join(PUBLIC, "app.js"), "utf8");
const i18nSource = fs.readFileSync(path.join(PUBLIC, "i18n.js"), "utf8");

function extractFunctionSource(source, signature) {
  const start = source.indexOf(signature);
  assert.ok(start >= 0, `${signature} introuvable`);
  // public/app.js est en CRLF : fin de fonction = "}" seul sur sa ligne.
  const tail = /\r?\n\}\r?\n/g;
  tail.lastIndex = start;
  const m = tail.exec(source);
  assert.ok(m, `fin de ${signature} introuvable`);
  return source.slice(start, m.index + m[0].length);
}

function makeElement(tag) {
  return {
    tag,
    className: "",
    textContent: "",
    dataset: {},
    children: [],
    appendChild(child) {
      this.children.push(child);
      return child;
    },
    addEventListener() {},
  };
}
function findByClassName(node, className) {
  if (!node || !Array.isArray(node.children)) return null;
  for (const child of node.children) {
    if (child && child.className === className) return child;
    const nested = findByClassName(child, className);
    if (nested) return nested;
  }
  return null;
}
function allText(node) {
  if (!node) return "";
  let out = typeof node.textContent === "string" ? node.textContent : "";
  for (const child of node.children || []) out += allText(child);
  return out;
}

// t() simule : cle + variables, pour verifier QUELLE cle et QUELLES valeurs.
const fakeT = (key, vars) => (vars ? `${key}|${vars.requested}->${vars.applied}` : key);

function buildBubbleSandbox() {
  const sandbox = {
    document: { createElement: (tag) => makeElement(tag), createTextNode: (text) => ({ nodeType: 3, textContent: text }) },
    t: fakeT,
    retryTurnSave: () => {},
  };
  vm.createContext(sandbox);
  vm.runInContext(extractFunctionSource(appSource, "function buildBubble(turn) {"), sandbox);
  return sandbox;
}

// --- 1. Chat : badge par raison -------------------------------------------------

for (const [reason, key] of [
  ["CODEX_SANDBOX_DOWNGRADED", "chat.codexSandboxDowngraded"],
  ["CODEX_SANDBOX_SETUP_FAILED", "chat.sandboxNotWritable"],
  ["CODEX_SANDBOX_UNVERIFIED", "chat.codexSandboxUnverified"],
  ["CODEX_COMMAND_REJECTED", "chat.codexCommandRejected"],
]) {
  test(`Chat : raison ${reason} -> badge distinct (${key}), texte reel de l'agent jamais masque`, () => {
    const s = buildBubbleSandbox();
    const div = s.buildBubble({ role: "agent", text: "Reponse reelle de Codex.", reason, sandbox: { requested: "workspace-write", applied: "read-only" } });
    const warning = findByClassName(div, "msg-sandbox-warning");
    assert.ok(warning, "badge attendu");
    assert.equal(warning.dataset.reason, reason);
    assert.match(allText(warning), new RegExp(key.replace(".", "\\.")));
    assert.match(allText(div), /Reponse reelle de Codex\./);
    assert.equal(findByClassName(warning, "btn") , null, "jamais de bouton (ni elevation ni nouvelle tentative)");
  });
}

test("Chat : DOWNGRADED transmet les modes demande/applique au message", () => {
  const s = buildBubbleSandbox();
  const div = s.buildBubble({ role: "agent", text: "x", reason: "CODEX_SANDBOX_DOWNGRADED", sandbox: { requested: "workspace-write", applied: "read-only" } });
  assert.match(allText(findByClassName(div, "msg-sandbox-warning")), /chat\.codexSandboxDowngraded\|workspace-write->read-only/);
});

test("Chat : raison absente, inconnue ou heritee d'Object.prototype -> aucun badge", () => {
  const s = buildBubbleSandbox();
  for (const reason of [undefined, "codex_sandbox_downgraded", "OTHER", "toString", "__proto__", "constructor"]) {
    const div = s.buildBubble({ role: "agent", text: "x", reason });
    assert.equal(findByClassName(div, "msg-sandbox-warning"), null, String(reason));
  }
});

// --- 2. Historique Equipe : notes traduites depuis le code structure -----------

function taskResultNotesSandbox() {
  const start = appSource.indexOf("const TEAM_CODEX_SANDBOX_KEYS = {");
  assert.ok(start >= 0);
  const fn = extractFunctionSource(appSource.slice(start), "function taskResultNotes(result) {");
  const consts = appSource.slice(start, appSource.indexOf("function taskResultNotes(result) {", start));
  const sandbox = { t: fakeT };
  vm.createContext(sandbox);
  vm.runInContext(`${consts}\n${fn}\nthis.taskResultNotes = taskResultNotes;`, sandbox);
  return sandbox;
}

test("Historique : tache bloquee par le sandbox -> message traduit depuis blockedReason, jamais le texte serveur", () => {
  const s = taskResultNotesSandbox();
  const notes = s.taskResultNotes({
    agentNotes: "Sandbox Codex restreint : texte serveur francais",
    blockedReason: "CODEX_SANDBOX_DOWNGRADED",
    codexSandbox: { requestedMode: "workspace-write", appliedMode: "read-only" },
  });
  assert.equal(notes, "run.codexSandboxDowngraded|workspace-write->read-only");
  assert.equal(s.taskResultNotes({ blockedReason: "CODEX_SANDBOX_SETUP_FAILED" }), "run.codexSandboxSetupFailed|?->?");
  assert.equal(s.taskResultNotes({ blockedReason: "CODEX_SANDBOX_UNVERIFIED", codexSandbox: {} }), "run.codexSandboxUnverified|?->?");
});

test("Historique : autres raisons ou resultat sans code -> agentNotes inchangees (retro-compatibilite)", () => {
  const s = taskResultNotesSandbox();
  assert.equal(s.taskResultNotes({ agentNotes: "Arrete manuellement.", blockedReason: "worktree_invalid" }), "Arrete manuellement.");
  assert.equal(s.taskResultNotes({ agentNotes: "ok" }), "ok");
  assert.equal(s.taskResultNotes({}), "");
  assert.equal(s.taskResultNotes(null), "");
  assert.equal(s.taskResultNotes({ agentNotes: "x", blockedReason: "toString" }), "x");
});

test("app.js : l'historique utilise taskResultNotes (jamais agentNotes brut)", () => {
  assert.match(appSource, /resultLine\.textContent = taskResultNotes\(historyTask\.result\);/);
});

// --- 3. Traductions fr / en / he -----------------------------------------------------

function loadI18n(lang) {
  const documentElement = { lang: "", dir: "" };
  const sandbox = { localStorage: { getItem: () => lang, setItem: () => {} }, document: { documentElement, querySelectorAll: () => [] } };
  vm.createContext(sandbox);
  vm.runInContext(`${i18nSource}\nthis.__T = TRANSLATIONS; this.__t = t;`, sandbox);
  return { t: sandbox.__t, translations: sandbox.__T, documentElement };
}

const KEYS = [
  "chat.codexSandboxDowngraded",
  "chat.codexSandboxUnverified",
  "chat.codexCommandRejected",
  "run.codexSandboxDowngraded",
  "run.codexSandboxSetupFailed",
  "run.codexSandboxUnverified",
  "events.codex_sandbox_observation",
];
const WITH_MODES = ["chat.codexSandboxDowngraded", "run.codexSandboxDowngraded"];

for (const lang of ["fr", "en", "he"]) {
  test(`i18n ${lang} : toutes les cles SEC-P1E existent, sont distinctes et s'interpolent`, () => {
    const { t, translations } = loadI18n(lang);
    const seen = new Set();
    for (const key of KEYS) {
      const raw = translations[lang][key];
      assert.equal(typeof raw, "string", `${lang}:${key} manquant`);
      assert.ok(raw.trim());
      seen.add(raw);
      if (WITH_MODES.includes(key)) {
        const out = t(key, { requested: "workspace-write", applied: "read-only" });
        assert.ok(out.includes("workspace-write") && out.includes("read-only"), `${lang}:${key}`);
        assert.ok(!out.includes("{"), `${lang}:${key} variable non resolue`);
      } else {
        assert.ok(!raw.includes("{"), `${lang}:${key} sans variable`);
      }
    }
    assert.equal(seen.size, KEYS.length);
  });
}

test("i18n : aucun message ne propose d'elever les permissions ni de desactiver le sandbox", () => {
  const { translations } = loadI18n("fr");
  for (const lang of ["fr", "en", "he"]) {
    for (const key of KEYS) {
      assert.doesNotMatch(translations[lang][key], /danger-full-access|bypass|desactiv|disable|dangerously/i, `${lang}:${key}`);
    }
  }
});

test("i18n he : RTL, modes latins isoles par FSI/PDI, texte hebreu en tete", () => {
  const { t, documentElement } = loadI18n("he");
  assert.equal(documentElement.dir, "rtl");
  for (const key of WITH_MODES) {
    const out = t(key, { requested: "workspace-write", applied: "read-only" });
    assert.ok(out.includes("\u2068read-only\u2069"), key);
    assert.ok(out.includes("\u2068workspace-write\u2069"), key);
  }
  for (const key of KEYS) assert.match(t(key, { requested: "a", applied: "b" }), /^[֐-׿]/, key);
});

test("public/i18n.js (source) : aucun caractere bidi BRUT ; isolations SEC-P1E ecrites en sequences d'echappement", () => {
  assert.equal((i18nSource.match(/[\u2066-\u2069\u202a-\u202e\u200e\u200f]/g) || []).length, 0);
  const heLines = i18nSource.split(/\r?\n/).filter((l) => /"(chat|run)\.codexSandboxDowngraded"/.test(l) && /[֐-׿]/.test(l));
  assert.equal(heLines.length, 2);
  for (const l of heLines) {
    assert.equal(l.split("\\u2068").length - 1, 2);
    assert.equal(l.split("\\u2069").length - 1, 2);
  }
});
