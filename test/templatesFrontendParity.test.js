"use strict";

// ISSUE-003 : public/app.js (script navigateur, sans require()) duplique
// volontairement orchestrator/templates.js:buildAnalyzeGoal dans
// composeTemplateGoal. Ce test extrait la fonction frontend du vrai fichier
// source et verifie mecaniquement que les deux produisent EXACTEMENT le meme
// texte pour chaque template du catalogue : toute divergence future casse ici.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const { TEMPLATE_CATALOG, buildAnalyzeGoal } = require("../orchestrator/templates");

function loadFrontendComposeTemplateGoal() {
  const source = fs.readFileSync(path.join(__dirname, "..", "public", "app.js"), "utf8");
  const start = source.indexOf("function composeTemplateGoal(");
  assert.ok(start >= 0, "composeTemplateGoal introuvable dans public/app.js");
  const endMatch = /\r?\n\}\r?\n/.exec(source.slice(start));
  assert.ok(endMatch, "fin de composeTemplateGoal introuvable");
  const fnSource = source.slice(start, start + endMatch.index + endMatch[0].length);
  const context = {};
  vm.runInNewContext(`${fnSource}\nthis.composeTemplateGoal = composeTemplateGoal;`, context);
  return context.composeTemplateGoal;
}

test("ISSUE-003 : composeTemplateGoal (frontend) == buildAnalyzeGoal (serveur) pour chaque template", () => {
  const composeTemplateGoal = loadFrontendComposeTemplateGoal();
  assert.ok(TEMPLATE_CATALOG.length > 0);
  const goals = ["Construire une page de contact", "objectif avec \"guillemets\" et accents éàü", "ligne1\nligne2"];
  let compared = 0;
  for (const tpl of TEMPLATE_CATALOG) {
    for (const goal of goals) {
      const server = buildAnalyzeGoal(tpl.id, goal);
      // Un objectif refuse par validateGoal n'est jamais envoye par le
      // frontend non plus : seule la composition des objectifs valides compte.
      if (!server.ok) continue;
      compared += 1;
      assert.equal(composeTemplateGoal(tpl, goal.trim()), server.goal, `divergence frontend/serveur pour ${tpl.id}`);
    }
  }
  assert.ok(compared >= TEMPLATE_CATALOG.length, "au moins un objectif compare par template");
});
