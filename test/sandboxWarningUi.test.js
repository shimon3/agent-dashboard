// test/sandboxWarningUi.test.js — SANDBOX-P1 : verifie que
// public/app.js::buildBubble affiche un etat visuel DISTINCT pour
// turn.reason === "SANDBOX_NOT_WRITABLE", jamais absorbe par le rendu
// generique, et jamais le texte reel de l'agent masque.
//
// Meme methode que test/authStatusMapping.test.js (ce depot n'a aucun
// harnais DOM/navigateur) : extraction brace-balancee de la fonction REELLE
// depuis public/app.js (jamais une reimplementation separee qui pourrait
// diverger), executee dans un sandbox vm avec un DOM minimal simule.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const vm = require("vm");

const appJsPath = path.join(__dirname, "..", "public", "app.js");
const appJsSource = fs.readFileSync(appJsPath, "utf8");

function extractFunctionSource(source, signature) {
  const start = source.indexOf(signature);
  assert.ok(start >= 0, `signature "${signature}" introuvable dans public/app.js`);
  const braceStart = source.indexOf("{", start);
  let depth = 0;
  let i = braceStart;
  for (; i < source.length; i++) {
    if (source[i] === "{") depth++;
    else if (source[i] === "}") {
      depth--;
      if (depth === 0) break;
    }
  }
  assert.ok(depth === 0, "accolade fermante de buildBubble introuvable (extraction cassee)");
  return source.slice(start, i + 1);
}

const buildBubbleSource = extractFunctionSource(appJsSource, "function buildBubble(turn) {");

// --- Couplage structurel : si public/app.js renomme ou retire le marqueur,
// ce test doit le savoir sans qu'on ait a s'en souvenir manuellement ici.
test("public/app.js : buildBubble teste bien turn.reason === \"SANDBOX_NOT_WRITABLE\"", () => {
  assert.match(buildBubbleSource, /turn\.reason === "SANDBOX_NOT_WRITABLE"/);
});

// --- DOM minimal simule ------------------------------------------------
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

function buildSandbox() {
  const sandbox = {
    document: {
      createElement: (tag) => makeElement(tag),
      createTextNode: (text) => ({ nodeType: 3, textContent: text }),
    },
    t: (key) => key, // echo la cle, comme authStatusMapping.test.js
    retryTurnSave: () => {},
  };
  vm.createContext(sandbox);
  vm.runInContext(buildBubbleSource, sandbox);
  return sandbox;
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
  if (Array.isArray(node.children)) {
    for (const child of node.children) out += allText(child);
  }
  return out;
}

test("reason SANDBOX_NOT_WRITABLE -> badge distinct present, texte reel non masque", () => {
  const sandbox = buildSandbox();
  const turn = { role: "agent", text: "Fichier cree avec succes.\n\n[sandbox Windows non confirme en ecriture] ...", reason: "SANDBOX_NOT_WRITABLE" };
  const div = sandbox.buildBubble(turn);

  const warning = findByClassName(div, "msg-sandbox-warning");
  assert.ok(warning, "le badge .msg-sandbox-warning doit etre rendu");
  assert.match(allText(warning), /chat\.sandboxNotWritable/, "le badge doit utiliser la cle de traduction dediee");
  assert.match(allText(div), /Fichier cree avec succes/, "le texte reel de l'agent ne doit jamais etre masque par le badge");
});

test("absence de reason -> aucun badge, jamais une branche generique qui l'afficherait par erreur", () => {
  const sandbox = buildSandbox();
  const div = sandbox.buildBubble({ role: "agent", text: "Reponse normale." });
  assert.equal(findByClassName(div, "msg-sandbox-warning"), null);
});

test("reason inconnue/differente -> aucun badge (jamais un match partiel/insensible a la casse)", () => {
  const sandbox = buildSandbox();
  const div = sandbox.buildBubble({ role: "agent", text: "Reponse normale.", reason: "sandbox_not_writable" });
  assert.equal(findByClassName(div, "msg-sandbox-warning"), null);
});

test("saveFailed ET reason SANDBOX_NOT_WRITABLE simultanes -> les deux badges coexistent, aucun n'ecrase l'autre", () => {
  const sandbox = buildSandbox();
  const div = sandbox.buildBubble({ role: "agent", text: "Reponse.", saveFailed: true, reason: "SANDBOX_NOT_WRITABLE" });
  assert.ok(findByClassName(div, "msg-save-failed"), "le badge existant ne doit pas disparaitre");
  assert.ok(findByClassName(div, "msg-sandbox-warning"), "le nouveau badge doit coexister avec l'existant");
});

test("badge SANDBOX_NOT_WRITABLE n'a pas de bouton (rien a reessayer automatiquement, jamais de bascule de mode)", () => {
  const sandbox = buildSandbox();
  const div = sandbox.buildBubble({ role: "agent", text: "Reponse.", reason: "SANDBOX_NOT_WRITABLE" });
  const warning = findByClassName(div, "msg-sandbox-warning");
  const hasButton = (warning.children || []).some((c) => c.tag === "button");
  assert.equal(hasButton, false);
});
