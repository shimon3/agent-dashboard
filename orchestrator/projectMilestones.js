// orchestrator/projectMilestones.js — HIST-V2A : fondation persistante et
// PURE pour projectMilestones[] (jalons historiques/du projet — creation,
// grandes etapes, SEC-P0.x, Workspace History V1A-D, etc. — voir HIST-V2
// FINAL DESIGN FIX2). Categorie de contenu STRICTEMENT DISTINCTE des
// runtime events de decisions.js (runs/tasks/decisions/human reviews) : ne
// doit JAMAIS y etre injectee, ne partage aucun mecanisme avec elle.
//
// Module PUR, meme discipline que orchestrator/eventAttribution.js,
// orchestrator/timelineCursor.js et orchestrator/decisionsRetention.js :
// aucun acces disque, aucune horloge lue ici (`now` est TOUJOURS injecte par
// l'appelant), aucune dependance a decisions.js/eventAttribution.js/
// teamService.js. Une regex "projectId 16 hex" propre est definie ici
// (jamais importee de teamService.js, qui garde la sienne privee) — meme
// duplication volontaire que le reste de ces modules independants.
//
// projectMilestones[] est un contenu d'AFFICHAGE/HISTORIQUE UNIQUEMENT :
// jamais une autorite d'execution, jamais lu par decisionsRetention.js/
// eventAttribution.js/orchestrator/teamService.js:getProjectTimeline (V1C),
// jamais une forme candidate pour orchestrator/stateValidator.js (reserve
// aux formes critiques pour la securite d'execution : projects/runs/tasks/
// agents/worktrees) — voir HIST-V2 FINAL DESIGN FIX2 section 7.

const crypto = require("crypto");

const PROJECT_ID_FORMAT = /^[0-9a-f]{16}$/i;

// HIST-V2 FIX2 : identite logique STABLE d'un jalon importe, choisie a la
// main dans docs/history/PROJECT_TIMELINE.json (champ `id` de CE fichier,
// nomme `sourceEntryId` une fois porte dans projectMilestones[]) — jamais
// derivee de commit/titre/date/position dans le tableau. Voir la revue
// FIX1->FIX2 : un ordinal positionnel etait fragile face a un simple
// reordonnancement du fichier source, une correction de titre, etc.
const SOURCE_ENTRY_ID_FORMAT = /^[a-z0-9]+(-[a-z0-9]+)*$/;
const SOURCE_ENTRY_ID_MIN_LENGTH = 3;
const SOURCE_ENTRY_ID_MAX_LENGTH = 80;

const VALID_SOURCES = new Set(["import:PROJECT_TIMELINE", "manual"]);

// Champs de CONTENU (jamais les champs d'IDENTITE/bookkeeping) compares par
// upsertMilestones pour decider si un reimport est un no-op semantique ou
// une vraie mise a jour — voir HIST-V2 FINAL DESIGN FIX2 : corriger un de
// ces champs ne doit jamais changer `id`, mais DOIT mettre a jour `updatedAt`.
const CONTENT_FIELDS = ["date", "time", "category", "title", "commit", "description", "status"];

function isIsoDate(value) {
  return typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value);
}

// Rejet explicite, jamais une troncature/correction silencieuse — meme
// discipline que teamService.getProjectTimeline pour limit/cursor/since/
// until, ou que timelineCursor.encodeCursor pour un id vide.
function validateSourceEntryId(sourceEntryId) {
  if (typeof sourceEntryId !== "string" || !sourceEntryId) {
    return { ok: false, code: "SOURCE_ENTRY_ID_REQUIRED", message: "sourceEntryId doit etre une chaine non vide." };
  }
  if (sourceEntryId.length < SOURCE_ENTRY_ID_MIN_LENGTH || sourceEntryId.length > SOURCE_ENTRY_ID_MAX_LENGTH) {
    return {
      ok: false,
      code: "SOURCE_ENTRY_ID_LENGTH",
      message: `sourceEntryId doit faire entre ${SOURCE_ENTRY_ID_MIN_LENGTH} et ${SOURCE_ENTRY_ID_MAX_LENGTH} caracteres.`,
    };
  }
  if (!SOURCE_ENTRY_ID_FORMAT.test(sourceEntryId)) {
    return {
      ok: false,
      code: "SOURCE_ENTRY_ID_FORMAT",
      message: "sourceEntryId doit etre en kebab-case minuscule : ^[a-z0-9]+(-[a-z0-9]+)*$.",
    };
  }
  return { ok: true };
}

// computeImportedId/computeManualId : contrat de PROGRAMMATION — l'appelant
// doit deja fournir des valeurs valides (voir validateImportBatch/
// validateMilestone pour valider une donnee EXTERNE non fiable AVANT
// d'arriver ici). Un appel avec des arguments mal formes est un defaut de
// l'appelant, jamais une donnee a tolerer — meme convention que
// timelineCursor.encodeCursor.
function computeImportedId(projectId, sourceEntryId) {
  if (typeof projectId !== "string" || !PROJECT_ID_FORMAT.test(projectId)) {
    throw new Error("projectMilestones.computeImportedId: projectId invalide (16 caracteres hexadecimaux attendus).");
  }
  const check = validateSourceEntryId(sourceEntryId);
  if (!check.ok) {
    throw new Error(`projectMilestones.computeImportedId: ${check.message}`);
  }
  const digest = crypto.createHash("sha256").update(`${projectId}:${sourceEntryId}`).digest("hex").slice(0, 16);
  return `imp_${digest}`;
}

// Jamais rejouee (un ajout manuel n'est jamais "reimporte") : l'aleatoire
// est donc correct ici, meme choix que decisions.logEvent pour son `id`.
function computeManualId() {
  return `man_${crypto.randomUUID()}`;
}

// Valide la FORME COMPLETE d'un enregistrement projectMilestones[] deja
// construit (id/source/sourceEntryId coherents entre eux) — utilisee en
// defense en profondeur par createManualMilestone et par tout futur
// consommateur qui voudrait revalider un enregistrement deja persiste.
// Rejet explicite avec un code identifiable, jamais une correction
// silencieuse d'un champ mal forme.
function validateMilestone(candidate) {
  if (!candidate || typeof candidate !== "object" || Array.isArray(candidate)) {
    return { ok: false, code: "MILESTONE_NOT_AN_OBJECT", message: "Un milestone doit etre un objet." };
  }
  for (const field of ["id", "projectId", "date", "category", "title", "description", "status", "source"]) {
    if (typeof candidate[field] !== "string" || !candidate[field]) {
      return { ok: false, code: "MILESTONE_FIELD_REQUIRED", message: `Champ requis manquant ou vide : ${field}.` };
    }
  }
  if (!PROJECT_ID_FORMAT.test(candidate.projectId)) {
    return { ok: false, code: "MILESTONE_INVALID_PROJECT_ID", message: "projectId doit etre 16 caracteres hexadecimaux." };
  }
  if (!isIsoDate(candidate.date)) {
    return { ok: false, code: "MILESTONE_INVALID_DATE", message: "date doit etre au format YYYY-MM-DD." };
  }
  if (candidate.time !== null && typeof candidate.time !== "string") {
    return { ok: false, code: "MILESTONE_INVALID_TIME", message: "time doit etre une chaine ou null." };
  }
  if (candidate.commit !== null && typeof candidate.commit !== "string") {
    return { ok: false, code: "MILESTONE_INVALID_COMMIT", message: "commit doit etre une chaine ou null." };
  }
  if (!VALID_SOURCES.has(candidate.source)) {
    return { ok: false, code: "MILESTONE_INVALID_SOURCE", message: `source doit etre l'un de : ${[...VALID_SOURCES].join(", ")}.` };
  }
  if (candidate.source === "import:PROJECT_TIMELINE") {
    const check = validateSourceEntryId(candidate.sourceEntryId);
    if (!check.ok) return check;
    if (candidate.id !== computeImportedId(candidate.projectId, candidate.sourceEntryId)) {
      return { ok: false, code: "MILESTONE_ID_MISMATCH", message: "id ne correspond pas a imp_ + sha256(projectId:sourceEntryId)." };
    }
  } else {
    // source === "manual"
    if (candidate.sourceEntryId !== null) {
      return { ok: false, code: "MILESTONE_MANUAL_SOURCE_ENTRY_ID", message: "sourceEntryId doit etre null pour source=manual." };
    }
    if (!candidate.id.startsWith("man_")) {
      return { ok: false, code: "MILESTONE_MANUAL_ID_FORMAT", message: "id d'un milestone manuel doit commencer par man_." };
    }
  }
  if (typeof candidate.createdAt !== "string" || !candidate.createdAt) {
    return { ok: false, code: "MILESTONE_INVALID_CREATED_AT", message: "createdAt doit etre une chaine ISO non vide." };
  }
  if (candidate.updatedAt !== null && typeof candidate.updatedAt !== "string") {
    return { ok: false, code: "MILESTONE_INVALID_UPDATED_AT", message: "updatedAt doit etre une chaine ISO ou null." };
  }
  return { ok: true };
}

// Valide une entree BRUTE de docs/history/PROJECT_TIMELINE.json (avant
// construction du milestone complet). `entry.id` ici designe le
// sourceEntryId du fichier source — jamais confondu avec le `id` final du
// milestone construit (voir buildMilestonesFromImportBatch).
function validateRawImportEntry(entry, index) {
  if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
    return { ok: false, index, code: "ENTRY_NOT_AN_OBJECT", message: "Chaque entree du batch doit etre un objet." };
  }
  const sourceEntryIdCheck = validateSourceEntryId(entry.id);
  if (!sourceEntryIdCheck.ok) return { ok: false, index, code: sourceEntryIdCheck.code, message: sourceEntryIdCheck.message };
  if (!isIsoDate(entry.date)) {
    return { ok: false, index, code: "ENTRY_INVALID_DATE", message: "date doit etre au format YYYY-MM-DD." };
  }
  if (entry.time !== null && entry.time !== undefined && typeof entry.time !== "string") {
    return { ok: false, index, code: "ENTRY_INVALID_TIME", message: "time doit etre une chaine, null ou absent." };
  }
  if (entry.commit !== null && entry.commit !== undefined && typeof entry.commit !== "string") {
    return { ok: false, index, code: "ENTRY_INVALID_COMMIT", message: "commit doit etre une chaine, null ou absent." };
  }
  for (const field of ["category", "title", "description", "status"]) {
    if (typeof entry[field] !== "string" || !entry[field]) {
      return { ok: false, index, code: "ENTRY_FIELD_REQUIRED", message: `Champ requis manquant ou vide : ${field}.` };
    }
  }
  return { ok: true, index };
}

// Valide un batch ENTIER d'entrees brutes AVANT toute construction/mutation
// — jamais une validation qui s'arrete a la premiere erreur : TOUTES les
// erreurs sont collectees (une seule passe suffit pour corriger le fichier
// source). Detecte aussi les sourceEntryId DUPLIQUES dans le batch — jamais
// tolere, meme si chaque entree est individuellement valide (voir HIST-V2
// FINAL DESIGN FIX2 : "deux entrees du meme batch avec le meme
// sourceEntryId -> rejet du batch entier").
function validateImportBatch(rawEntries) {
  if (!Array.isArray(rawEntries)) {
    return { ok: false, errors: [{ index: null, code: "BATCH_NOT_AN_ARRAY", message: "Le batch d'import doit etre un tableau." }] };
  }
  const errors = [];
  const seen = new Map(); // sourceEntryId -> premier index vu
  rawEntries.forEach((entry, index) => {
    const check = validateRawImportEntry(entry, index);
    if (!check.ok) {
      errors.push(check);
      return;
    }
    if (seen.has(entry.id)) {
      errors.push({
        index,
        code: "DUPLICATE_SOURCE_ENTRY_ID",
        message: `sourceEntryId "${entry.id}" deja utilise a l'index ${seen.get(entry.id)}.`,
      });
    } else {
      seen.set(entry.id, index);
    }
  });
  return errors.length ? { ok: false, errors } : { ok: true, errors: [] };
}

// Construit les enregistrements COMPLETS a partir d'un batch de raw entries.
// HIST-V2A-FIX1 : fait respecter son PROPRE contrat plutot que de se fier
// aveuglement a l'appelant — revalide CHAQUE entree via validateRawImportEntry
// (reutilisee telle quelle, jamais une deuxieme logique de validation) et
// leve une exception EXPLICITE des la premiere entree invalide, AVANT toute
// construction pour cette entree. `Array.prototype.map` qui leve dans son
// callback ne renvoie JAMAIS de tableau partiel a l'appelant (l'exception se
// propage avant tout `return`) : aucune mutation partielle possible, aucun
// champ `undefined` ne peut plus s'infiltrer dans un milestone construit ici
// — meme en cas d'appel DIRECT de cette fonction, en contournant
// importMilestones()/validateImportBatch() (voir revue independante
// HIST-V2A, finding non-bloquant #2).
//
// N'AFFECTE PAS le comportement de importMilestones() : celui-ci appelle
// deja validateImportBatch() AVANT buildMilestonesFromImportBatch() (voir
// plus bas) — a ce stade le batch est deja garanti valide, donc cette
// revalidation y est toujours un no-op strict, jamais atteinte en pratique
// par ce chemin. Elle ne ferme le trou QUE pour un appel direct de cette
// fonction. `now` reste TOUJOURS injecte par l'appelant (jamais Date.now()
// lu ici — module pur, meme discipline que decisionsRetention.js/
// eventAttribution.js).
function buildMilestonesFromImportBatch(rawEntries, projectId, now) {
  return rawEntries.map((entry, index) => {
    const check = validateRawImportEntry(entry, index);
    if (!check.ok) {
      throw new Error(`projectMilestones.buildMilestonesFromImportBatch: entree ${index} invalide (${check.code}) : ${check.message}`);
    }
    return {
      id: computeImportedId(projectId, entry.id),
      sourceEntryId: entry.id,
      projectId,
      date: entry.date,
      time: entry.time === undefined ? null : entry.time,
      category: entry.category,
      title: entry.title,
      commit: entry.commit === undefined ? null : entry.commit,
      description: entry.description,
      status: entry.status,
      source: "import:PROJECT_TIMELINE",
      createdAt: now,
      updatedAt: null,
    };
  });
}

// Construit un milestone MANUEL — le modele le permet des V2A (voir HIST-V2
// FINAL DESIGN FIX2 section 3), mais AUCUNE route/UI n'appelle ceci en V2A :
// fondation uniquement.
function createManualMilestone(fields, now) {
  const milestone = {
    id: computeManualId(),
    sourceEntryId: null,
    projectId: fields.projectId,
    date: fields.date,
    time: fields.time === undefined ? null : fields.time,
    category: fields.category,
    title: fields.title,
    commit: fields.commit === undefined ? null : fields.commit,
    description: fields.description,
    status: fields.status,
    source: "manual",
    createdAt: now,
    updatedAt: null,
  };
  const check = validateMilestone(milestone);
  if (!check.ok) {
    throw new Error(`projectMilestones.createManualMilestone: ${check.message}`);
  }
  return milestone;
}

function milestoneContentEquals(a, b) {
  return CONTENT_FIELDS.every((field) => a[field] === b[field]);
}

// Upsert PUR par id : ne mute JAMAIS `existingMilestones`, renvoie toujours
// un NOUVEAU tableau. createdAt est TOUJOURS conserve depuis l'enregistrement
// existant ; updatedAt n'est touche QUE si le contenu a reellement change —
// un reimport identique est un no-op semantique complet (ni createdAt ni
// updatedAt ne bougent), voir HIST-V2 FINAL DESIGN FIX2.
function upsertMilestones(existingMilestones, incomingMilestones, now) {
  const byId = new Map((Array.isArray(existingMilestones) ? existingMilestones : []).map((m) => [m.id, m]));
  const created = [];
  const updated = [];
  const unchanged = [];

  for (const incoming of incomingMilestones) {
    const existing = byId.get(incoming.id);
    if (!existing) {
      byId.set(incoming.id, incoming);
      created.push(incoming.id);
      continue;
    }
    if (milestoneContentEquals(existing, incoming)) {
      unchanged.push(incoming.id);
      continue;
    }
    byId.set(incoming.id, { ...existing, ...incoming, createdAt: existing.createdAt, updatedAt: now });
    updated.push(incoming.id);
  }

  return { milestones: Array.from(byId.values()), created, updated, unchanged };
}

// Point d'entree COMPOSE pour un import complet : valide la TOTALITE du
// batch avant toute construction/mutation — aucune mutation partielle si UNE
// seule entree est invalide ou si un sourceEntryId est duplique dans le
// batch (voir HIST-V2 FINAL DESIGN FIX2 section 5).
function importMilestones(existingMilestones, projectId, rawEntries, now) {
  if (typeof projectId !== "string" || !PROJECT_ID_FORMAT.test(projectId)) {
    return { ok: false, errors: [{ index: null, code: "INVALID_PROJECT_ID", message: "projectId doit etre 16 caracteres hexadecimaux." }] };
  }
  const validation = validateImportBatch(rawEntries);
  if (!validation.ok) return validation;

  const incoming = buildMilestonesFromImportBatch(rawEntries, projectId, now);
  const result = upsertMilestones(existingMilestones, incoming, now);
  return { ok: true, ...result };
}

// Lecture TOLERANTE (contrairement a la construction/validation d'import,
// strictement fail-closed) : une entree deja persistee mais mal formee (ex.
// fichier d'etat modifie a la main) est ignoree plutot que de faire planter
// tout l'affichage — meme principe que teamService.getProjects(), qui reste
// defensif en lecture. Ne mute jamais le tableau recu.
function filterByProjectId(milestones, projectId) {
  if (!Array.isArray(milestones)) return [];
  return milestones.filter((m) => m && typeof m === "object" && m.projectId === projectId);
}

// Cle de tri CHRONOLOGIQUE par date+time — autorite INDEPENDANTE et
// distincte de l'ordre physique du tableau qui fait foi pour V1C (voir
// orchestrator/teamService.getProjectTimeline : jamais un .sort(time) sur
// les runtime events). Une date/time manquante ou mal formee ne fait jamais
// planter le tri : repli sur une chaine vide (triee en premier), jamais une
// exception qui interromprait tout l'affichage pour une seule entree
// suspecte.
function milestoneSortKey(m) {
  const date = typeof m.date === "string" ? m.date : "";
  const time = typeof m.time === "string" ? m.time : "";
  return `${date}T${time}`;
}

// HIST-V2B : tie-break EXPLICITE par `id` (ASC) quand deux milestones
// partagent exactement la meme cle date+time — jamais un repli implicite sur
// le tri stable du moteur JS, qui ferait dependre le resultat de l'ORDRE
// PHYSIQUE d'insertion dans le tableau recu (lui-meme un artefact de
// l'historique des appels upsertMilestones, jamais une propriete du contenu
// des milestones eux-memes). `id` est deterministe et derive UNIQUEMENT du
// contenu (projectId+sourceEntryId pour un import, voir computeImportedId) —
// deux reconstructions independantes du MEME ensemble de milestones, meme
// arrivees dans un ordre d'insertion different, produisent donc TOUJOURS le
// meme resultat trie (voir HIST-V2B FINAL DESIGN section 2). Un `id`
// manquant/mal type ne fait jamais planter le tri : repli sur une chaine
// vide, meme discipline que milestoneSortKey ci-dessus.
function sortMilestones(milestones) {
  if (!Array.isArray(milestones)) return [];
  return milestones.slice().sort((a, b) => {
    const keyA = milestoneSortKey(a);
    const keyB = milestoneSortKey(b);
    if (keyA < keyB) return -1;
    if (keyA > keyB) return 1;
    const idA = typeof a.id === "string" ? a.id : "";
    const idB = typeof b.id === "string" ? b.id : "";
    if (idA < idB) return -1;
    if (idA > idB) return 1;
    return 0;
  });
}

// Dedoublonnage DEFENSIF en lecture (jamais cense se produire si
// upsertMilestones reste le seul chemin d'ecriture, mais protege contre un
// fichier d'etat modifie a la main) — conserve la DERNIERE occurrence par
// id, ordre des id survivants sinon preserve.
function dedupeMilestonesById(milestones) {
  if (!Array.isArray(milestones)) return [];
  const byId = new Map();
  for (const m of milestones) {
    if (m && typeof m === "object" && typeof m.id === "string" && m.id) byId.set(m.id, m);
  }
  return Array.from(byId.values());
}

module.exports = {
  PROJECT_ID_FORMAT,
  SOURCE_ENTRY_ID_FORMAT,
  SOURCE_ENTRY_ID_MIN_LENGTH,
  SOURCE_ENTRY_ID_MAX_LENGTH,
  VALID_SOURCES,
  validateSourceEntryId,
  computeImportedId,
  computeManualId,
  validateMilestone,
  validateImportBatch,
  buildMilestonesFromImportBatch,
  createManualMilestone,
  upsertMilestones,
  importMilestones,
  filterByProjectId,
  sortMilestones,
  dedupeMilestonesById,
};
