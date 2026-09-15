const test = require("node:test");
const assert = require("node:assert/strict");
const {
  TEMPLATE_CATALOG,
  getTemplateCatalog,
  getTemplateById,
  validateCatalog,
  validateGoal,
  buildAnalyzeGoal,
} = require("../orchestrator/templates");
const agentModel = require("../orchestrator/agentModel");

test("le catalogue contient exactement les 6 templates V1", () => {
  assert.equal(TEMPLATE_CATALOG.length, 6);
  assert.deepEqual(
    getTemplateCatalog().map((t) => t.id).sort(),
    ["bugfix", "docs", "feature", "refactor", "security", "tests"]
  );
});

test("chaque template a un id unique", () => {
  const ids = TEMPLATE_CATALOG.map((t) => t.id);
  assert.equal(new Set(ids).size, ids.length);
});

test("chaque template ne reference que des roles reellement supportes par agentModel", () => {
  const validRoles = new Set(Object.keys(agentModel.ROLE_PERMISSIONS));
  for (const tpl of TEMPLATE_CATALOG) {
    assert.ok(tpl.preferredRoles.length > 0, `${tpl.id} doit avoir au moins un role suggere`);
    for (const role of tpl.preferredRoles) {
      assert.ok(validRoles.has(role), `${tpl.id} reference un role inconnu: ${role}`);
    }
  }
});

test('le template "docs" n\'invente pas un role "documentation" inexistant', () => {
  const docs = getTemplateById("docs");
  assert.deepEqual(docs.preferredRoles, ["developer"]);
});

test("un template ne porte ni permissions ni provider (separation intention/execution)", () => {
  for (const tpl of TEMPLATE_CATALOG) {
    assert.equal(tpl.permissions, undefined);
    assert.equal(tpl.provider, undefined);
    assert.equal(tpl.providers, undefined);
  }
});

test("validateCatalog() ne remonte aucune erreur sur le catalogue reel", () => {
  const result = validateCatalog();
  assert.deepEqual(result.errors, []);
  assert.equal(result.ok, true);
});

test("getTemplateById renvoie null pour un template inconnu", () => {
  assert.equal(getTemplateById("does-not-exist"), null);
  assert.equal(getTemplateById(""), null);
  assert.equal(getTemplateById(undefined), null);
});

test("validateGoal rejette un objectif vide ou uniquement des espaces", () => {
  assert.equal(validateGoal("").ok, false);
  assert.equal(validateGoal("   ").ok, false);
  assert.equal(validateGoal(undefined).ok, false);
  assert.equal(validateGoal(null).ok, false);
  assert.equal(validateGoal("   ").code, "EMPTY_GOAL");
});

test("validateGoal accepte un objectif reel et le renvoie trim()", () => {
  const result = validateGoal("  Le bouton Login ne fonctionne plus apres expiration de session.  ");
  assert.equal(result.ok, true);
  assert.equal(result.goal, "Le bouton Login ne fonctionne plus apres expiration de session.");
});

test("buildAnalyzeGoal rejette un template inconnu", () => {
  const result = buildAnalyzeGoal("not-a-template", "Un objectif valide");
  assert.equal(result.ok, false);
  assert.equal(result.code, "UNKNOWN_TEMPLATE");
});

test("buildAnalyzeGoal rejette un objectif vide meme avec un template valide (jamais de lancement generique)", () => {
  const result = buildAnalyzeGoal("bugfix", "");
  assert.equal(result.ok, false);
  assert.equal(result.code, "EMPTY_GOAL");
});

test("buildAnalyzeGoal produit une chaine compatible avec teamService.analyze({goal}) : type string non vide", () => {
  const result = buildAnalyzeGoal("bugfix", "Le bouton Login ne fonctionne plus apres expiration de session.");
  assert.equal(result.ok, true);
  assert.equal(typeof result.goal, "string");
  assert.ok(result.goal.trim().length > 0);
});

test("buildAnalyzeGoal place l'objectif utilisateur VERBATIM en tete, clairement etiquete (jamais reformule ni fusionne)", () => {
  const goal = "Le bouton Login ne fonctionne plus apres expiration de session.";
  const result = buildAnalyzeGoal("bugfix", goal);
  assert.ok(result.goal.startsWith(`OBJECTIF UTILISATEUR : ${goal}`));
});

test("buildAnalyzeGoal separe clairement objectif utilisateur et contexte template (jamais fusionnes en une seule phrase ambigue)", () => {
  const result = buildAnalyzeGoal("feature", "Ajouter un export CSV des rapports.");
  const lines = result.goal.split("\n");
  assert.equal(lines.length, 2);
  assert.ok(lines[0].startsWith("OBJECTIF UTILISATEUR :"));
  assert.ok(lines[1].startsWith("CONTEXTE DU TEMPLATE"));
});

test("buildAnalyzeGoal ne fait qu'ajouter un contexte indicatif, jamais une contrainte imposee", () => {
  const result = buildAnalyzeGoal("feature", "Ajouter un export CSV des rapports.");
  assert.ok(/indicatif/.test(result.goal));
  assert.ok(/suggestions/.test(result.goal));
  assert.ok(/adapte librement/i.test(result.goal));
});

// Regression : orchestrator/teamService.js:buildAnalyzePrompt enrobe TOUT le
// goal dans SES PROPRES guillemets (`Objectif global : "${goal}"`) — un goal
// contenant lui-meme des guillemets bruts (ex: template "bugfix") produirait
// un prompt final visuellement ambigu pour le planificateur LLM (guillemets
// imbriques). Verifie qu'aucun caractere " n'apparait jamais dans le goal
// compose, quel que soit le template.
test("buildAnalyzeGoal ne produit jamais de guillemets bruts (evite l'ambiguite une fois enrobe par buildAnalyzePrompt)", () => {
  for (const tpl of TEMPLATE_CATALOG) {
    const result = buildAnalyzeGoal(tpl.id, "Un objectif reel et precis pour ce template.");
    assert.ok(result.ok);
    assert.ok(!result.goal.includes('"'), `${tpl.id}: le goal compose contient un guillemet brut`);
  }
});

test("buildAnalyzeGoal exprime le workflow suggere via l'ordre de preferredRoles, sans dupliquer une donnee separee", () => {
  const result = buildAnalyzeGoal("bugfix", "Le bouton Login ne fonctionne plus.");
  assert.ok(result.goal.includes("developer -> qa"));
});

test("buildAnalyzeGoal n'est jamais declenche automatiquement : c'est une fonction pure sans effet de bord (aucun appel reseau/LLM, aucun etat mute)", () => {
  const before = JSON.stringify(TEMPLATE_CATALOG);
  buildAnalyzeGoal("qa-typo-should-not-exist", "objectif");
  buildAnalyzeGoal("tests", "Ajouter des tests d'integration pour le mode Team.");
  const after = JSON.stringify(TEMPLATE_CATALOG);
  assert.equal(before, after);
});
