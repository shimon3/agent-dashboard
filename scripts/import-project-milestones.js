#!/usr/bin/env node
// scripts/import-project-milestones.js — HIST-V2C : outil one-shot,
// invoque explicitement par un operateur (jamais automatique au demarrage de
// l'app, voir HIST-V2C DESIGN FIX1 section 7 Option B). Importe
// docs/history/PROJECT_TIMELINE.json (source canonique versionnee) dans
// state.projectMilestones[] pour UN projet cible explicite, puis regenere
// docs/history/PROJECT_TIMELINE.md comme simple projection.
//
// Reutilise EXCLUSIVEMENT les primitives deja existantes :
//  - orchestrator/projectMilestones.js:importMilestones/validateImportBatch
//    (identite/upsert -- AUCUN deuxieme algorithme ici) ;
//  - orchestrator/projectRegistry.js:isProjectKnown/findProject (autorite de
//    "projet connu", jamais projectMilestones[] lui-meme) ;
//  - orchestrator/projectContext.js:computeProjectId (meme formule que
//    partout ailleurs, jamais reimplementee) ;
//  - orchestrator/persistence.js:loadState/saveState (ecriture atomique deja
//    garantie, jamais reimplementee) ;
//  - scripts/renderProjectTimelineMarkdown.js (projection pure).
//
// Politique : UPSERT-ONLY, jamais de suppression (voir DESIGN FIX1 section
// 5) -- une entree disparue du JSON canonique laisse son enregistrement
// operationnel existant intact. Les milestones source:"manual" ne sont
// jamais touches (importMilestones() ne les voit jamais : ils ne partagent
// aucun sourceEntryId avec le sous-ensemble importe, voir
// orchestrator/projectMilestones.js).
//
// PAS DE FAUSSE ATOMICITE MULTI-FICHIERS : l'etat et le Markdown sont deux
// fichiers distincts, ecrits l'un apres l'autre. Tout est CALCULE (valide +
// resolu + le resultat complet de l'import + le Markdown complet) avant la
// PREMIERE ecriture reelle. Si l'ecriture du Markdown echoue apres que
// l'etat a deja ete ecrit avec succes, ce script le dit explicitement et ne
// pretend jamais qu'aucune modification n'a eu lieu.

const fs = require("fs");
const path = require("path");

const persistence = require("../orchestrator/persistence");
const projectContext = require("../orchestrator/projectContext");
const projectRegistry = require("../orchestrator/projectRegistry");
const projectMilestones = require("../orchestrator/projectMilestones");
const { renderProjectTimelineMarkdown } = require("./renderProjectTimelineMarkdown");

const EXPECTED_ENTRY_COUNT = 47;
const GIT_CONFIRMED_STATUS = "CONFIRMÉ PAR GIT";
const COMMIT_FORMAT = /^[0-9a-f]{7,40}$/;

// --- Validation SPECIFIQUE a ce dataset canonique, EN PLUS des primitives
// generiques de projectMilestones.js (jamais une reimplementation de ce que
// celles-ci verifient deja : sourceEntryId/format/longueur/unicite/shape/
// dates restent EXCLUSIVEMENT la responsabilite de validateImportBatch). ---
function validateCanonicalDataset(rawEntries) {
  if (!Array.isArray(rawEntries)) {
    return { ok: false, errors: [{ index: null, code: "DATASET_NOT_AN_ARRAY", message: "Le dataset canonique doit etre un tableau." }] };
  }

  const errors = [];
  if (rawEntries.length !== EXPECTED_ENTRY_COUNT) {
    errors.push({
      index: null,
      code: "DATASET_WRONG_COUNT",
      message: `Le dataset canonique doit contenir exactement ${EXPECTED_ENTRY_COUNT} entrees (trouve : ${rawEntries.length}).`,
    });
  }

  // Contrat commit/status : une entree "CONFIRMÉ PAR GIT" doit porter un
  // commit reel plausible -- jamais verifie par validateImportBatch, qui
  // reste agnostique du vocabulaire de statut (voir DESIGN FIX1 section 4).
  rawEntries.forEach((entry, index) => {
    if (!entry || typeof entry !== "object") return; // deja signale par validateImportBatch plus bas
    if (entry.status === GIT_CONFIRMED_STATUS && (typeof entry.commit !== "string" || !COMMIT_FORMAT.test(entry.commit))) {
      errors.push({
        index,
        code: "DATASET_INVALID_COMMIT_FOR_STATUS",
        message: `Entree ${index}${entry.id ? ` (${entry.id})` : ""} : status "${GIT_CONFIRMED_STATUS}" exige un commit valide (^[0-9a-f]{7,40}$).`,
      });
    }
  });

  const batchCheck = projectMilestones.validateImportBatch(rawEntries);
  if (!batchCheck.ok) errors.push(...batchCheck.errors);

  return errors.length ? { ok: false, errors } : { ok: true, errors: [] };
}

// --- Resolution du projet cible : --dir -> realpath -> computeProjectId --
// JAMAIS devine depuis un nom de dossier, jamais une constante en dur.
function resolveTargetProjectId(dir) {
  const realDir = fs.realpathSync(dir);
  return projectContext.computeProjectId(realDir);
}

// --- Coeur PUR : calcule TOUT (validation, autorite projet, upsert,
// Markdown) sans jamais toucher au disque lui-meme. `now` est TOUJOURS
// injecte par l'appelant (meme discipline que projectMilestones.js) --------
function computeImportPlan({ rawEntries, projectId, state, now }) {
  const datasetCheck = validateCanonicalDataset(rawEntries);
  if (!datasetCheck.ok) return { ok: false, stage: "dataset_validation", errors: datasetCheck.errors };

  if (!projectRegistry.isProjectKnown(state, projectId)) {
    return {
      ok: false,
      stage: "project_unknown",
      errors: [
        {
          index: null,
          code: "PROJECT_UNKNOWN",
          message: `Le projet ${projectId} n'est connu ni via state.projects[] ni via state.runs[] -- import refuse (voir DESIGN FIX1 section 1).`,
        },
      ],
    };
  }

  const importResult = projectMilestones.importMilestones(state.projectMilestones, projectId, rawEntries, now);
  if (!importResult.ok) return { ok: false, stage: "import", errors: importResult.errors };

  const knownViaRegistry = !!projectRegistry.findProject(state.projects, projectId);
  const markdown = renderProjectTimelineMarkdown(rawEntries);

  return {
    ok: true,
    projectId,
    knownViaRegistry,
    milestones: importResult.milestones,
    created: importResult.created,
    updated: importResult.updated,
    unchanged: importResult.unchanged,
    markdown,
  };
}

// --- CLI mince : lit les VRAIS fichiers, appelle le coeur pur ci-dessus,
// ecrit seulement si tout a reussi. -----------------------------------------
function parseArgs(argv) {
  const args = { dir: process.cwd(), jsonPath: null, stateFile: null, mdPath: null };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--dir") args.dir = argv[++i];
    else if (argv[i] === "--json-path") args.jsonPath = argv[++i];
    else if (argv[i] === "--state-file") args.stateFile = argv[++i];
    else if (argv[i] === "--md-path") args.mdPath = argv[++i];
  }
  return args;
}

function main(argv = process.argv.slice(2)) {
  const args = parseArgs(argv);
  const jsonPath = args.jsonPath || path.join(__dirname, "..", "docs", "history", "PROJECT_TIMELINE.json");
  const mdPath = args.mdPath || path.join(__dirname, "..", "docs", "history", "PROJECT_TIMELINE.md");
  const stateFile = args.stateFile || persistence.DEFAULT_STATE_FILE;

  let rawEntries;
  try {
    rawEntries = JSON.parse(fs.readFileSync(jsonPath, "utf8"));
  } catch (err) {
    console.error(`Impossible de lire/parser ${jsonPath} : ${err.message}`);
    process.exitCode = 1;
    return;
  }

  let projectId;
  try {
    projectId = resolveTargetProjectId(args.dir);
  } catch (err) {
    console.error(`Impossible de resoudre le dossier cible "${args.dir}" : ${err.message}`);
    process.exitCode = 1;
    return;
  }

  const { state } = persistence.loadState(stateFile);
  const now = new Date().toISOString();

  const plan = computeImportPlan({ rawEntries, projectId, state, now });
  if (!plan.ok) {
    console.error(`Import refuse (etape : ${plan.stage}). Aucune ecriture effectuee.`);
    for (const e of plan.errors) {
      console.error(`  - [${e.code}]${e.index !== null && e.index !== undefined ? ` entree ${e.index}` : ""} : ${e.message}`);
    }
    process.exitCode = 1;
    return;
  }

  if (!plan.knownViaRegistry) {
    console.warn(
      `Avertissement : ${projectId} n'est pas encore dans state.projects[] (connu uniquement via un run existant). ` +
        "Les milestones importes resteront invisibles via GET /api/projects/:projectId/milestones tant que ce projet " +
        "n'apparait pas au registre (voir orchestrator/teamService.js:isKnownProject)."
    );
  }

  const newState = { ...state, projectMilestones: plan.milestones };
  try {
    persistence.saveState(newState, stateFile);
  } catch (err) {
    console.error(`Etat NON ecrit (echec avant toute mutation) : ${err.message}`);
    process.exitCode = 1;
    return;
  }

  try {
    const tmpPath = path.join(path.dirname(mdPath), `.${path.basename(mdPath)}.tmp-${process.pid}-${Date.now()}`);
    fs.writeFileSync(tmpPath, plan.markdown, "utf8");
    fs.renameSync(tmpPath, mdPath);
  } catch (err) {
    console.error(
      `ATTENTION : l'etat a DEJA ete ecrit avec succes (${stateFile}), mais l'ecriture du Markdown a ensuite echoue : ${err.message}. ` +
        "Ceci n'est PAS une operation atomique multi-fichiers -- l'etat reste modifie malgre cet echec."
    );
    process.exitCode = 1;
    return;
  }

  console.log(
    `Import termine pour ${projectId} : ${plan.created.length} crees, ${plan.updated.length} mis a jour, ${plan.unchanged.length} inchanges.`
  );
  console.log(`Etat ecrit : ${stateFile}`);
  console.log(`Markdown ecrit : ${mdPath}`);
}

if (require.main === module) {
  main();
}

module.exports = {
  EXPECTED_ENTRY_COUNT,
  GIT_CONFIRMED_STATUS,
  COMMIT_FORMAT,
  validateCanonicalDataset,
  resolveTargetProjectId,
  computeImportPlan,
  parseArgs,
  main,
};
