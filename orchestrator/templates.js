// orchestrator/templates.js — catalogue des templates "Equipe" (V1).
//
// Un template n'est JAMAIS une proposition d'equipe : c'est uniquement une
// INTENTION (roles suggeres a titre indicatif) qui aide l'utilisateur a
// formuler un objectif, puis le VRAI pipeline existant (POST /api/team/
// analyze -> planValidator.validateTeamProposal -> POST /api/team/start,
// voir teamService.js) reste seul responsable de produire et valider une
// proposition reelle. Ce module ne contient donc :
//   - aucune tache, aucun fichier, aucune permission, aucun provider ;
//   - aucun appel LLM, aucun etat, aucune persistance (rien a charger/
//     sauvegarder : les 6 templates ci-dessous sont livres avec l'app).
//
// preferredRoles ne reference QUE des roles reellement supportes par
// agentModel.ROLE_PERMISSIONS (voir validateCatalog plus bas, executee par
// les tests) : jamais un role invente (ex. pas de "documentation-agent",
// cf. le diagnostic — aucun tel role n'existe dans le modele reel).
const agentModel = require("./agentModel");

const TEMPLATE_CATALOG = [
  {
    id: "feature",
    icon: "rocket",
    nameKey: "templates.catalog.feature.name",
    descriptionKey: "templates.catalog.feature.description",
    suggestedGoalKey: "templates.catalog.feature.suggestedGoal",
    workflowKey: "templates.catalog.feature.workflow",
    preferredRoles: ["architect", "developer", "qa"],
  },
  {
    id: "bugfix",
    icon: "bug",
    nameKey: "templates.catalog.bugfix.name",
    descriptionKey: "templates.catalog.bugfix.description",
    suggestedGoalKey: "templates.catalog.bugfix.suggestedGoal",
    workflowKey: "templates.catalog.bugfix.workflow",
    preferredRoles: ["developer", "qa"],
  },
  {
    id: "security",
    icon: "shield",
    nameKey: "templates.catalog.security.name",
    descriptionKey: "templates.catalog.security.description",
    suggestedGoalKey: "templates.catalog.security.suggestedGoal",
    workflowKey: "templates.catalog.security.workflow",
    preferredRoles: ["security-reviewer", "developer", "qa"],
  },
  {
    id: "refactor",
    icon: "refresh-cw",
    nameKey: "templates.catalog.refactor.name",
    descriptionKey: "templates.catalog.refactor.description",
    suggestedGoalKey: "templates.catalog.refactor.suggestedGoal",
    workflowKey: "templates.catalog.refactor.workflow",
    preferredRoles: ["architect", "developer", "qa"],
  },
  {
    id: "tests",
    icon: "flask",
    nameKey: "templates.catalog.tests.name",
    descriptionKey: "templates.catalog.tests.description",
    suggestedGoalKey: "templates.catalog.tests.suggestedGoal",
    workflowKey: "templates.catalog.tests.workflow",
    preferredRoles: ["qa"],
  },
  {
    id: "docs",
    icon: "book",
    nameKey: "templates.catalog.docs.name",
    descriptionKey: "templates.catalog.docs.description",
    suggestedGoalKey: "templates.catalog.docs.suggestedGoal",
    workflowKey: "templates.catalog.docs.workflow",
    // Aucun role "documentation" n'existe dans agentModel.ROLE_PERMISSIONS —
    // "developer" est le role reel le plus proche (creation/modification de
    // fichiers texte), jamais un role fictif.
    preferredRoles: ["developer"],
  },
];

function getTemplateCatalog() {
  return TEMPLATE_CATALOG;
}

function getTemplateById(id) {
  return TEMPLATE_CATALOG.find((tpl) => tpl.id === id) || null;
}

// Objectif utilisateur obligatoire (regle explicite : jamais de lancement
// avec un objectif vide) — validation minimale et volontairement simple :
// determiner si un objectif est "assez precis" est un jugement humain que ce
// module ne pretend pas arbitrer, seule l'absence totale d'objectif est
// rejetee ici.
function validateGoal(goal) {
  if (typeof goal !== "string" || !goal.trim()) {
    return { ok: false, code: "EMPTY_GOAL" };
  }
  return { ok: true, goal: goal.trim() };
}

// Compose l'objectif REELLEMENT envoye a POST /api/team/analyze (voir
// teamService.analyze -> buildAnalyzePrompt, dont le prompt reste toujours
// en francais independamment de la langue d'interface active — meme
// convention ici, aucune dependance a i18n.js, et buildAnalyzePrompt enrobe
// integralement ce texte dans SES PROPRES guillemets : `Objectif global :
// "${goal}"` — donc jamais de guillemets bruts ici, qui rendraient le
// prompt final ambigu a lire). L'objectif de l'utilisateur reste PREMIER,
// VERBATIM et clairement etiquete (jamais reformule ni fusionne avec le
// contexte du template) ; le contexte du template n'est qu'un rappel
// indicatif sur une ligne separee, jamais une contrainte imposee au
// planificateur (voir TEMPLATE_CATALOG plus haut : "a titre indicatif").
// Le "workflow suggere" n'est PAS un champ separe : il se deduit de l'ORDRE
// de preferredRoles (deja significatif, voir TEMPLATE_CATALOG), evite de
// dupliquer une donnee. Retourne { ok:false, code } si le template est
// inconnu ou l'objectif vide — jamais de chaine partielle silencieuse.
function buildAnalyzeGoal(templateId, goal) {
  const template = getTemplateById(templateId);
  if (!template) return { ok: false, code: "UNKNOWN_TEMPLATE" };
  const validated = validateGoal(goal);
  if (!validated.ok) return validated;
  const composed = [
    `OBJECTIF UTILISATEUR : ${validated.goal}`,
    `CONTEXTE DU TEMPLATE (indicatif, non contraignant) : type=${template.id}, roles suggeres dans l'ordre indicatif=${template.preferredRoles.join(
      " -> "
    )}. Ce ne sont que des suggestions : adapte librement selon les besoins reels du projet.`,
  ].join("\n");
  return { ok: true, goal: composed, templateId: template.id };
}

// Validation structurelle du catalogue lui-meme (ids uniques, roles reels) —
// appelee par les tests, jamais par le chemin d'execution normal (le
// catalogue est un fichier source fixe, pas une entree utilisateur).
function validateCatalog() {
  const errors = [];
  const ids = new Set();
  const validRoles = new Set(Object.keys(agentModel.ROLE_PERMISSIONS));
  for (const tpl of TEMPLATE_CATALOG) {
    if (!tpl.id || typeof tpl.id !== "string") errors.push("template sans id valide");
    if (ids.has(tpl.id)) errors.push(`id de template duplique: ${tpl.id}`);
    ids.add(tpl.id);
    if (!Array.isArray(tpl.preferredRoles) || tpl.preferredRoles.length === 0) {
      errors.push(`${tpl.id}: preferredRoles manquant`);
    } else {
      for (const role of tpl.preferredRoles) {
        if (!validRoles.has(role)) errors.push(`${tpl.id}: role inconnu "${role}"`);
      }
    }
    for (const field of ["icon", "nameKey", "descriptionKey", "suggestedGoalKey", "workflowKey"]) {
      if (!tpl[field] || typeof tpl[field] !== "string") errors.push(`${tpl.id}: champ "${field}" manquant`);
    }
  }
  return { ok: errors.length === 0, errors };
}

module.exports = {
  TEMPLATE_CATALOG,
  getTemplateCatalog,
  getTemplateById,
  validateCatalog,
  validateGoal,
  buildAnalyzeGoal,
};
