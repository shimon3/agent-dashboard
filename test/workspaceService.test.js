const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const {
  normalizeProjectPath,
  projectNameFromPath,
  validateProjectPath,
  defaultState,
  sanitizeState,
  loadState,
  saveState,
  withRecentProject,
  isProjectSwitchBlocked,
  MAX_RECENT_PROJECTS,
} = require("../orchestrator/workspaceService");

// Jamais le vrai ~/.agent-dashboard/workspace-state.json dans les tests : un
// fichier temporaire dedie par test, nettoye juste apres (meme convention
// que test/persistence.test.js).
function tempFile() {
  return path.join(os.tmpdir(), `agent-dashboard-workspace-test-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.json`);
}
function cleanupFile(file) {
  try { fs.unlinkSync(file); } catch {}
}
function tempDir(name) {
  const dir = path.join(os.tmpdir(), `agent-dashboard-workspace-test-dir-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}-${name}`);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}
function cleanupDir(dir) {
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
}

// --- validateProjectPath -----------------------------------------------------

test("validateProjectPath accepte un dossier reel et renvoie son chemin resolu", () => {
  const dir = tempDir("valid");
  try {
    const result = validateProjectPath(dir);
    assert.equal(result.ok, true);
    assert.equal(result.path, path.resolve(dir));
  } finally {
    cleanupDir(dir);
  }
});

test("validateProjectPath refuse une entree vide/non-string", () => {
  assert.equal(validateProjectPath("").ok, false);
  assert.equal(validateProjectPath("   ").ok, false);
  assert.equal(validateProjectPath(undefined).ok, false);
  assert.equal(validateProjectPath(null).ok, false);
  assert.equal(validateProjectPath(42).ok, false);
  assert.equal(validateProjectPath("").code, "INVALID_PATH");
});

test("validateProjectPath refuse un chemin relatif", () => {
  const result = validateProjectPath("./mon-projet");
  assert.equal(result.ok, false);
  assert.equal(result.code, "PATH_NOT_ABSOLUTE");
});

test("validateProjectPath refuse un chemin qui n'existe pas", () => {
  const missing = path.join(os.tmpdir(), `agent-dashboard-does-not-exist-${Date.now()}`);
  const result = validateProjectPath(missing);
  assert.equal(result.ok, false);
  assert.equal(result.code, "NOT_FOUND");
});

test("validateProjectPath refuse un chemin qui pointe vers un fichier, pas un dossier", () => {
  const dir = tempDir("file-not-dir");
  const file = path.join(dir, "fichier.txt");
  fs.writeFileSync(file, "contenu");
  try {
    const result = validateProjectPath(file);
    assert.equal(result.ok, false);
    assert.equal(result.code, "NOT_A_DIRECTORY");
  } finally {
    cleanupDir(dir);
  }
});

// --- normalizeProjectPath / projectNameFromPath -----------------------------

test("normalizeProjectPath traite un chemin avec ou sans separateur final comme identique", () => {
  const withSlash = path.join("C:", "Projects", "kidsplayv2") + path.sep;
  const withoutSlash = path.join("C:", "Projects", "kidsplayv2");
  assert.equal(normalizeProjectPath(withSlash), normalizeProjectPath(withoutSlash));
});

test("projectNameFromPath derive le nom du dernier segment reel du chemin", () => {
  const dir = path.join("C:", "Projects", "kidsplayv2");
  assert.equal(projectNameFromPath(dir), "kidsplayv2");
});

// --- withRecentProject (liste recente, deduplication, plafond) -------------

test("withRecentProject ajoute une nouvelle entree en tete", () => {
  const state = withRecentProject(defaultState(), "/tmp/projet-a", 1000);
  assert.equal(state.activeProjectPath, "/tmp/projet-a");
  assert.equal(state.recentProjects.length, 1);
  assert.equal(state.recentProjects[0].path, "/tmp/projet-a");
  assert.equal(state.recentProjects[0].lastOpenedAt, 1000);
});

test("withRecentProject deplace un projet deja present en tete au lieu de le dupliquer", () => {
  let state = defaultState();
  state = withRecentProject(state, "/tmp/a", 1000);
  state = withRecentProject(state, "/tmp/b", 2000);
  state = withRecentProject(state, "/tmp/a", 3000);
  assert.equal(state.recentProjects.length, 2);
  assert.equal(state.recentProjects[0].path, "/tmp/a");
  assert.equal(state.recentProjects[0].lastOpenedAt, 3000);
  assert.equal(state.recentProjects[1].path, "/tmp/b");
});

test("withRecentProject deduplique apres normalisation (separateur final different)", () => {
  let state = defaultState();
  state = withRecentProject(state, "C:\\Projects\\a", 1000);
  state = withRecentProject(state, "C:\\Projects\\a\\", 2000);
  assert.equal(state.recentProjects.length, 1);
  assert.equal(state.recentProjects[0].lastOpenedAt, 2000);
});

test(`withRecentProject plafonne a ${MAX_RECENT_PROJECTS} entrees`, () => {
  let state = defaultState();
  for (let i = 0; i < MAX_RECENT_PROJECTS + 3; i++) {
    state = withRecentProject(state, `/tmp/projet-${i}`, 1000 + i);
  }
  assert.equal(state.recentProjects.length, MAX_RECENT_PROJECTS);
  // Les plus anciens (projet-0, projet-1, projet-2) doivent avoir ete evinces.
  assert.equal(state.recentProjects.some((p) => p.path === "/tmp/projet-0"), false);
  assert.equal(state.recentProjects[0].path, `/tmp/projet-${MAX_RECENT_PROJECTS + 2}`);
});

// --- sanitizeState / loadState / saveState ----------------------------------

test("sanitizeState assainit un etat malforme sans planter", () => {
  assert.deepEqual(sanitizeState(null), defaultState());
  assert.deepEqual(sanitizeState("texte"), defaultState());
  assert.deepEqual(sanitizeState([1, 2, 3]), defaultState());
  assert.deepEqual(sanitizeState({ activeProjectPath: 42, recentProjects: "oups" }), defaultState());
});

test("sanitizeState filtre les entrees recentProjects mal formees et plafonne", () => {
  const parsed = {
    activeProjectPath: "/tmp/a",
    recentProjects: [
      { path: "/tmp/a", lastOpenedAt: 1 },
      { path: 42, lastOpenedAt: 2 }, // path invalide -> rejete
      { path: "/tmp/b" }, // lastOpenedAt manquant -> rejete
      { path: "/tmp/c", lastOpenedAt: 3 },
    ],
  };
  const sanitized = sanitizeState(parsed);
  assert.equal(sanitized.activeProjectPath, "/tmp/a");
  assert.deepEqual(sanitized.recentProjects.map((p) => p.path), ["/tmp/a", "/tmp/c"]);
});

test("saveState puis loadState fait un aller-retour fidele", () => {
  const file = tempFile();
  try {
    const state = withRecentProject(defaultState(), "/tmp/projet-x", 12345);
    saveState(state, file);
    const loaded = loadState(file);
    assert.deepEqual(loaded, state);
  } finally {
    cleanupFile(file);
  }
});

// saveState delegue a persistence.saveState (fichier temporaire + rename
// atomique, voir orchestrator/persistence.js) plutot que d'ecrire
// directement : verifie que la delegation fonctionne reellement (aucun
// fichier .tmp-* residuel apres l'appel — le rename a bien eu lieu) et
// qu'un fichier existant reste intact si un crash survient entre l'ecriture
// du temporaire et le rename (meme garantie que orchestrator-state.json).
test("saveState ecrit de facon atomique : aucun fichier temporaire residuel apres l'appel", () => {
  const file = tempFile();
  try {
    saveState(withRecentProject(defaultState(), "/tmp/projet-y", 999), file);
    const dir = path.dirname(file);
    const leftoverTmp = fs.readdirSync(dir).filter((f) => f.startsWith(`.${path.basename(file)}.tmp-`));
    assert.deepEqual(leftoverTmp, []);
    assert.equal(fs.existsSync(file), true);
  } finally {
    cleanupFile(file);
  }
});

test("un crash simule entre l'ecriture du temporaire et le rename ne corrompt jamais workspace-state.json", () => {
  const file = tempFile();
  try {
    saveState(withRecentProject(defaultState(), "/tmp/projet-avant", 1), file);
    const dir = path.dirname(file);
    const abortedTmp = path.join(dir, `.${path.basename(file)}.tmp-simulated`);
    fs.writeFileSync(abortedTmp, "{ incomplet", "utf8");

    const loaded = loadState(file);
    assert.deepEqual(loaded.recentProjects.map((p) => p.path), ["/tmp/projet-avant"]); // l'ancien contenu est toujours intact
  } finally {
    cleanupFile(file);
    try { fs.unlinkSync(path.join(path.dirname(file), `.${path.basename(file)}.tmp-simulated`)); } catch {}
  }
});

test("loadState sur un fichier absent renvoie l'etat par defaut sans planter", () => {
  const file = tempFile();
  const loaded = loadState(file);
  assert.deepEqual(loaded, defaultState());
});

test("loadState sur un JSON invalide renvoie l'etat par defaut sans planter", () => {
  const file = tempFile();
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, "{ ceci n'est pas du json valide", "utf8");
    const loaded = loadState(file);
    assert.deepEqual(loaded, defaultState());
  } finally {
    cleanupFile(file);
  }
});

// --- isProjectSwitchBlocked (protection run actif) --------------------------

test("isProjectSwitchBlocked bloque quand le run courant est planning ou executing", () => {
  assert.equal(isProjectSwitchBlocked({ status: "planning" }), true);
  assert.equal(isProjectSwitchBlocked({ status: "executing" }), true);
});

test("isProjectSwitchBlocked laisse passer un run termine/en echec/en revue humaine ou absent", () => {
  assert.equal(isProjectSwitchBlocked({ status: "done" }), false);
  assert.equal(isProjectSwitchBlocked({ status: "failed" }), false);
  assert.equal(isProjectSwitchBlocked({ status: "needs_human_review" }), false);
  assert.equal(isProjectSwitchBlocked(null), false);
  assert.equal(isProjectSwitchBlocked(undefined), false);
});

test("isProjectSwitchBlocked respecte une liste de statuts actifs personnalisee (jamais une regle inventee en dur)", () => {
  assert.equal(isProjectSwitchBlocked({ status: "custom-active" }, ["custom-active"]), true);
  assert.equal(isProjectSwitchBlocked({ status: "planning" }, ["custom-active"]), false);
});
