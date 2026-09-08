// orchestrator/planValidator.js — ne fait JAMAIS confiance a un JSON genere
// par un LLM. Deux couches : extraction tolerante du JSON depuis un texte
// bruyant (extractJsonObject), puis validation stricte des valeurs (enums,
// whitelist de permissions, dependances = ids reels sans cycle, plafond
// d'agents). Le scan d'extraction est une nouvelle copie du meme algorithme
// que tryParseSubtasks dans server.js (comptage d'accolades, en repartant de
// la derniere ouvrante vers la premiere) — dupliquee plutot qu'extraite de
// server.js pour ne prendre AUCUN risque de regression sur le mode
// maitre/esclave existant, qui reste intouche.

const path = require("path");
const { PROVIDERS, sanitizePermissions, resolveRoleAlias } = require("./agentModel");
const { detectCycle, TASK_TYPES } = require("./taskManager");

const MAX_AGENTS_DEFAULT = 5;
const MAX_CRITERIA_PER_TASK = 15;

function isNonEmptyString(v) {
  return typeof v === "string" && v.trim().length > 0;
}

// Cherche un objet JSON exploitable dans un texte, en comptant les accolades
// (pas juste "premiere { ... derniere }") : un CLI peut journaliser un long
// deroule (bannieres, diffs, commandes) avant sa reponse finale, qui peut
// contenir ses propres accolades sans rapport avec le JSON demande.
//
// IMPORTANT : un objet JSON.parse-able avec succes peut tres bien etre un
// sous-objet IMBRIQUE dans la vraie reponse (ex: un agent ou une tache pris
// isolement, a l'interieur du plan complet) — un simple "premier parse qui
// reussit" attraperait ce fragment au lieu du plan entier. Le `predicate`
// (obligatoire pour un usage fiable) verifie la FORME attendue de l'objet
// (ex: "a bien une cle complexity") pour ignorer ces fragments et continuer
// a remonter jusqu'a l'objet englobant qui a vraiment cette forme.
function extractJsonObject(text, predicate) {
  const full = text || "";
  const matches = typeof predicate === "function" ? predicate : () => true;
  const starts = [];
  for (let i = 0; i < full.length; i++) if (full[i] === "{") starts.push(i);
  for (let s = starts.length - 1; s >= 0; s--) {
    const start = starts[s];
    let depth = 0;
    for (let i = start; i < full.length; i++) {
      if (full[i] === "{") depth++;
      else if (full[i] === "}") {
        depth--;
        if (depth === 0) {
          try {
            const parsed = JSON.parse(full.slice(start, i + 1));
            if (matches(parsed)) return parsed;
          } catch {
            // accolade fermante trouvee mais contenu invalide : on essaie
            // l'accolade ouvrante precedente.
          }
          break;
        }
      }
    }
  }
  return null;
}

function isPlainObject(v) {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

// Garde structurelle anti path-traversal, AVANT meme de connaitre projectDir
// (la resolution complete refaite au moment de la reservation reelle, voir
// fileLocks.resolveInsideProject) : rejette tout chemin absolu ou contenant
// un segment "..".
function looksLikeSafeRelativePath(f) {
  if (!isNonEmptyString(f)) return false;
  if (path.isAbsolute(f)) return false;
  if (f.split(/[\\/]/).includes("..")) return false;
  return true;
}

// QA Guard 2 — acceptance criteria d'une tache verify/command, poses par le
// PLANNER (jamais par le QA lui-meme, voir le diagnostic) : chaque critere a
// un id stable et une description libre, jamais interpretee. Absent ou vide
// : valide, liste vide — c'est le seul levier de compatibilite retro (une
// tache sans acceptanceCriteria n'est jamais soumise a la couverture QA
// Guard 2, voir teamService.executeTask). Meme politique stricte que le
// reste du fichier : un id duplique ou une entree malformee rejette TOUTE la
// proposition plutot que de laisser passer une liste a moitie exploitable.
function validateAcceptanceCriteria(rawCriteria, { maxCriteria = MAX_CRITERIA_PER_TASK } = {}) {
  if (!Array.isArray(rawCriteria) || !rawCriteria.length) return { ok: true, value: [] };
  if (rawCriteria.length > maxCriteria) {
    return { ok: false, error: `Trop d'acceptance criteria proposes (${rawCriteria.length} > ${maxCriteria}).` };
  }
  const seenIds = new Set();
  const criteria = [];
  for (const raw of rawCriteria) {
    if (!isPlainObject(raw)) return { ok: false, error: "Un acceptance criterion doit etre un objet." };
    const id = isNonEmptyString(raw.id) ? raw.id.trim() : null;
    if (!id || seenIds.has(id)) {
      return { ok: false, error: `Id d'acceptance criterion invalide ou duplique: ${JSON.stringify(raw.id)}` };
    }
    const description = isNonEmptyString(raw.description) ? raw.description.trim() : null;
    if (!description) return { ok: false, error: `description manquante pour l'acceptance criterion ${id}` };
    seenIds.add(id);
    criteria.push({ id, description });
  }
  return { ok: true, value: criteria };
}

function validateTeamProposal(rawText, { maxAgents = MAX_AGENTS_DEFAULT } = {}) {
  const obj = extractJsonObject(
    rawText,
    (o) => isPlainObject(o) && "complexity" in o && Array.isArray(o.agents)
  );
  if (!obj) {
    return { ok: false, error: "Aucun JSON exploitable dans la reponse du LLM." };
  }

  const complexity = obj.complexity === "simple" || obj.complexity === "complex" ? obj.complexity : null;
  if (!complexity) {
    return { ok: false, error: `complexity invalide ou manquante: ${JSON.stringify(obj.complexity)}` };
  }

  if (!Array.isArray(obj.agents) || !obj.agents.length) {
    return { ok: false, error: "Aucun agent propose." };
  }
  if (obj.agents.length > maxAgents) {
    return { ok: false, error: `Trop d'agents proposes (${obj.agents.length} > ${maxAgents}).` };
  }

  // Premiere passe : forme de chaque agent (id/role/provider valides), SANS
  // encore calculer ses permissions — on ne sait pas encore si une de ses
  // taches a reellement besoin d'ecrire (voir la normalisation de role plus
  // bas, apres avoir lu les taches).
  const agentIds = new Set();
  const rawAgents = [];
  for (const raw of obj.agents) {
    const id = isNonEmptyString(raw?.id) ? raw.id.trim() : null;
    const role = isNonEmptyString(raw?.role) ? raw.role.trim() : null;
    const provider = raw?.provider;
    if (!id || agentIds.has(id)) {
      return { ok: false, error: `Id d'agent invalide ou duplique: ${JSON.stringify(raw?.id)}` };
    }
    if (!role) return { ok: false, error: `Role d'agent manquant pour ${id}` };
    if (!PROVIDERS.includes(provider)) {
      return { ok: false, error: `Provider invalide pour l'agent ${id}: ${JSON.stringify(provider)}` };
    }
    agentIds.add(id);
    rawAgents.push({
      id,
      role,
      name: isNonEmptyString(raw?.name) ? raw.name.trim() : role,
      provider,
      objective: isNonEmptyString(raw?.objective) ? raw.objective.trim() : "",
      requestedPermissions: raw?.permissions,
    });
  }

  if (!Array.isArray(obj.tasks) || !obj.tasks.length) {
    return { ok: false, error: "Aucune tache proposee." };
  }

  const taskIds = new Set();
  const tasks = [];
  for (const raw of obj.tasks) {
    const id = isNonEmptyString(raw?.id) ? raw.id.trim() : null;
    const title = isNonEmptyString(raw?.title) ? raw.title.trim() : null;
    if (!id || taskIds.has(id)) {
      return { ok: false, error: `Id de tache invalide ou duplique: ${JSON.stringify(raw?.id)}` };
    }
    if (!title) return { ok: false, error: `Titre manquant pour la tache ${id}` };
    if (!isNonEmptyString(raw?.assignedAgentId) || !agentIds.has(raw.assignedAgentId)) {
      return { ok: false, error: `assignedAgentId invalide pour la tache ${id}: ${JSON.stringify(raw?.assignedAgentId)}` };
    }
    const dependencies = Array.isArray(raw?.dependencies) ? raw.dependencies.filter(isNonEmptyString) : [];
    const rawFiles = Array.isArray(raw?.files) ? raw.files : [];
    for (const f of rawFiles) {
      if (!looksLikeSafeRelativePath(f)) {
        return { ok: false, error: `Chemin de fichier suspect dans la tache ${id}: ${JSON.stringify(f)}` };
      }
    }
    // taskType ABSENT (plan plus ancien) est accepte tel quel (null) : le
    // repli prudent et deterministe (normalizeTaskType, base sur
    // files.length) est applique plus tard, a la creation reelle de la
    // tache (voir teamService.start -> taskManager.createTask). Un taskType
    // present mais qui n'est PAS une valeur reconnue est en revanche une
    // vraie erreur de plan, rejetee ici comme le reste des enums.
    const taskType = isNonEmptyString(raw?.taskType) ? raw.taskType.trim() : null;
    if (taskType !== null && !TASK_TYPES.includes(taskType)) {
      return { ok: false, error: `taskType invalide pour la tache ${id}: ${JSON.stringify(raw?.taskType)}` };
    }
    // QA Guard 2 : acceptanceCriteria ABSENT (plan plus ancien, ou tache qui
    // n'en a simplement pas besoin) reste [] — aucune couverture exigee pour
    // cette tache, comportement identique a avant l'introduction du champ.
    const criteriaResult = validateAcceptanceCriteria(raw?.acceptanceCriteria);
    if (!criteriaResult.ok) return { ok: false, error: `Tache ${id} : ${criteriaResult.error}` };
    taskIds.add(id);
    tasks.push({
      id,
      title,
      description: isNonEmptyString(raw?.description) ? raw.description.trim() : "",
      assignedAgentId: raw.assignedAgentId,
      taskType,
      dependencies,
      files: rawFiles,
      acceptanceCriteria: criteriaResult.value,
    });
  }

  for (const t of tasks) {
    for (const dep of t.dependencies) {
      if (!taskIds.has(dep)) {
        return { ok: false, error: `Dependance inconnue: la tache ${t.id} depend de ${dep} qui n'existe pas.` };
      }
    }
  }

  const cycle = detectCycle(tasks.map((t) => ({ id: t.id, dependencies: t.dependencies })));
  if (cycle) {
    return { ok: false, error: `Cycle de dependances detecte: ${cycle.join(" -> ")}` };
  }

  // Deux taches assignees a des agents DIFFERENTS ne doivent jamais
  // revendiquer le meme fichier : meme avec des dependances correctes,
  // rien ne garantit qu'elles ne finiront pas par tourner "en meme temps"
  // du point de vue du dispositif de verrouillage (fileLocks.js accepte deja
  // la reservation par la MEME tache/agent, mais deux agents differents sur
  // le meme fichier est un vrai risque de conflit d'ecriture a rejeter au
  // moment du plan, pas seulement au moment de l'execution.
  const fileOwner = new Map(); // fichier -> assignedAgentId
  for (const t of tasks) {
    for (const f of t.files) {
      const owner = fileOwner.get(f);
      if (owner && owner !== t.assignedAgentId) {
        return {
          ok: false,
          error: `Fichier revendique par deux agents differents: ${f} (${owner} et ${t.assignedAgentId})`,
        };
      }
      fileOwner.set(f, t.assignedAgentId);
    }
  }

  // Deuxieme passe : normalise le role de chaque agent MAINTENANT qu'on sait
  // quelles taches lui sont reellement assignees. Un role "alias" generique
  // (generalist, software-engineer...) n'est promu vers son role canonique
  // (ex: "developer") QUE si au moins une de ses taches a des fichiers a
  // produire — sinon il reste tel quel et retombe sur Read via
  // sanitizePermissions, comme n'importe quel role non reconnu. Ca empeche
  // un planificateur d'obtenir de l'ecriture juste en choisissant un nom de
  // role vague, sans qu'aucune tache n'en ait reellement besoin ; et ca evite
  // qu'un role invente qui a vraiment besoin d'ecrire retombe silencieusement
  // sur Read seul (le bug observe en pratique : un agent "generalist" charge
  // de creer un fichier, mais sans la permission de le faire).
  const agents = rawAgents.map((raw) => {
    const needsWrite = tasks.some((t) => t.assignedAgentId === raw.id && t.files.length > 0);
    const alias = resolveRoleAlias(raw.role);
    const effectiveRole = alias !== raw.role && needsWrite ? alias : raw.role;
    return {
      id: raw.id,
      role: effectiveRole,
      name: raw.name,
      provider: raw.provider,
      objective: raw.objective,
      permissions: sanitizePermissions(raw.requestedPermissions, effectiveRole),
    };
  });

  return {
    ok: true,
    value: {
      complexity,
      reason: isNonEmptyString(obj.reason) ? obj.reason.trim() : "",
      agents,
      tasks,
    },
  };
}

// Verdict d'une revue (Agent B review Agent A) — schema minimal pour le
// modele de donnees P0 ; le cablage reel de la boucle de revue est P1, mais
// le validateur est pret et teste des maintenant.
function validateReviewVerdict(rawText) {
  const obj = extractJsonObject(rawText, (o) => isPlainObject(o) && "verdict" in o);
  if (!obj) {
    return { ok: false, error: "Aucun JSON exploitable dans la reponse du reviewer." };
  }
  const verdict = obj.verdict === "approved" || obj.verdict === "changes_requested" ? obj.verdict : null;
  if (!verdict) {
    return { ok: false, error: `verdict invalide ou manquant: ${JSON.stringify(obj.verdict)}` };
  }
  return {
    ok: true,
    value: {
      verdict,
      comments: isNonEmptyString(obj.comments) ? obj.comments.trim() : "",
    },
  };
}

const TASK_RESULT_VERDICTS = ["passed", "failed", "blocked"];
const ISSUE_SEVERITIES = ["low", "medium", "high", "critical"];

// Valide le tableau optionnel "issues" d'un taskResult (verdict "failed") —
// voir le plan P1.1. Absent ou vide : valide, liste vide (retro-compatible
// avec le format taskResult deja en prod, sans issues). Present : CHAQUE
// issue doit avoir un id unique et une description ; ses fichiers sont
// revalides avec la MEME garde anti path-traversal que la proposition
// d'equipe initiale. "severity" est une priorite indicative (repli sur
// "medium" si absente/hors enum, jamais un motif de rejet) ; "category"
// est une chaine libre, jamais interpretee par du pattern-matching. Toute
// issue malformee rejette la validation ENTIERE (meme politique stricte
// que le reste du fichier) : mieux vaut traiter tout le taskResult comme
// inexploitable que de laisser passer un chemin suspect ou une correction
// fantome batie sur une donnee a moitie valide.
function validateIssues(rawIssues) {
  if (!Array.isArray(rawIssues) || !rawIssues.length) return { ok: true, value: [] };
  const seenIds = new Set();
  const issues = [];
  for (const raw of rawIssues) {
    if (!isPlainObject(raw)) return { ok: false, error: "Une issue doit etre un objet." };
    const id = isNonEmptyString(raw.id) ? raw.id.trim() : null;
    if (!id || seenIds.has(id)) {
      return { ok: false, error: `Id d'issue invalide ou duplique: ${JSON.stringify(raw.id)}` };
    }
    const description = isNonEmptyString(raw.description) ? raw.description.trim() : null;
    if (!description) return { ok: false, error: `description manquante pour l'issue ${id}` };
    const rawFiles = Array.isArray(raw.files) ? raw.files : [];
    for (const f of rawFiles) {
      if (!looksLikeSafeRelativePath(f)) {
        return { ok: false, error: `Chemin de fichier suspect dans l'issue ${id}: ${JSON.stringify(f)}` };
      }
    }
    seenIds.add(id);
    issues.push({
      id,
      severity: ISSUE_SEVERITIES.includes(raw.severity) ? raw.severity : "medium",
      category: isNonEmptyString(raw.category) ? raw.category.trim() : "general",
      description,
      files: rawFiles,
    });
  }
  return { ok: true, value: issues };
}

// QA Guard 2 — resultats structures du QA pour chaque acceptance criterion
// pose par le planner (voir validateAcceptanceCriteria). Validation PUREMENT
// structurelle ici : forme de chaque entree, id unique, statut dans l'enum —
// jamais la comparaison avec les criteres REELLEMENT attendus par la tache
// (ca, c'est une decision de couverture, propre a teamService.executeTask,
// pas a ce validateur generique). Absent ou vide : valide, liste vide (une
// tache sans acceptanceCriteria n'en a simplement pas besoin). Un
// criterionId duplique ou une entree malformee rejette tout le taskResult —
// meme politique stricte que pour "issues" ci-dessus.
function validateCriterionResults(rawResults) {
  if (!Array.isArray(rawResults) || !rawResults.length) return { ok: true, value: [] };
  const seenIds = new Set();
  const results = [];
  for (const raw of rawResults) {
    if (!isPlainObject(raw)) return { ok: false, error: "Un criterionResult doit etre un objet." };
    const criterionId = isNonEmptyString(raw.criterionId) ? raw.criterionId.trim() : null;
    if (!criterionId || seenIds.has(criterionId)) {
      return { ok: false, error: `criterionId invalide ou duplique dans criterionResults: ${JSON.stringify(raw.criterionId)}` };
    }
    const status = TASK_RESULT_VERDICTS.includes(raw.status) ? raw.status : null;
    if (!status) {
      return { ok: false, error: `status invalide ou manquant pour le criterionResult ${criterionId}: ${JSON.stringify(raw.status)}` };
    }
    seenIds.add(criterionId);
    results.push({
      criterionId,
      status,
      details: isNonEmptyString(raw.details) ? raw.details.trim() : "",
    });
  }
  return { ok: true, value: results };
}

// Verdict FONCTIONNEL d'une tache verify/command — distinct du succes
// TECHNIQUE du processus CLI (exitCode). Un exitCode 0 dit seulement "le CLI
// n'a pas plante", pas "la verification a reussi" : un agent QA peut tres
// bien conclure "echec" en prose tout en repondant normalement. On exige
// donc ce bloc JSON structure plutot que de chercher des mots ("echec",
// "success"...) dans du texte libre, ce qui serait fragile et manipulable.
// Si aucun bloc exploitable n'est trouve, l'appelant (teamService) ne doit
// JAMAIS declarer la tache reussie par defaut.
function validateTaskResult(rawText) {
  const obj = extractJsonObject(rawText, (o) => isPlainObject(o) && isPlainObject(o.taskResult));
  if (!obj) {
    return { ok: false, error: "Aucun bloc taskResult structure et exploitable dans la reponse." };
  }
  const taskResult = obj.taskResult;
  const verdict = TASK_RESULT_VERDICTS.includes(taskResult.verdict) ? taskResult.verdict : null;
  if (!verdict) {
    return { ok: false, error: `verdict invalide ou manquant dans taskResult: ${JSON.stringify(taskResult.verdict)}` };
  }
  const issuesResult = validateIssues(taskResult.issues);
  if (!issuesResult.ok) return issuesResult;
  const criterionResultsResult = validateCriterionResults(taskResult.criterionResults);
  if (!criterionResultsResult.ok) return criterionResultsResult;
  return {
    ok: true,
    value: {
      verdict,
      summary: isNonEmptyString(taskResult.summary) ? taskResult.summary.trim() : "",
      checks: Array.isArray(taskResult.checks) ? taskResult.checks : [],
      issues: issuesResult.value,
      criterionResults: criterionResultsResult.value,
    },
  };
}

module.exports = {
  MAX_AGENTS_DEFAULT,
  MAX_CRITERIA_PER_TASK,
  TASK_RESULT_VERDICTS,
  ISSUE_SEVERITIES,
  extractJsonObject,
  looksLikeSafeRelativePath,
  validateTeamProposal,
  validateReviewVerdict,
  validateTaskResult,
  validateAcceptanceCriteria,
  validateCriterionResults,
};
