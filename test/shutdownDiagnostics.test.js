// test/shutdownDiagnostics.test.js — SHUTDOWN-P1 : module production reel
// (orchestrator/shutdownDiagnostics.js), jamais un miroir. Purement
// unitaire, aucun processus, aucun Electron, aucun agent.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const { recordUnresolvedShutdown, consumePendingShutdownWarning } = require("../orchestrator/shutdownDiagnostics");

function tempFile() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "shutdown-diag-"));
  return path.join(dir, "last-shutdown.json");
}

test("recordUnresolvedShutdown ecrit un marqueur minimal, lisible par consumePendingShutdownWarning", () => {
  const file = tempFile();
  const now = () => 1700000000000;
  recordUnresolvedShutdown({ reasonCode: "deadline_exceeded", unresolvedProviders: [], deadlineMs: 5000, elapsedMs: 5049, file, now });
  const marker = consumePendingShutdownWarning({ file });
  assert.ok(marker, "le marqueur doit etre lisible juste apres ecriture");
  assert.equal(marker.reasonCode, "deadline_exceeded");
  assert.deepEqual(marker.unresolvedProviders, []);
  assert.equal(marker.deadlineMs, 5000);
  assert.equal(marker.elapsedMs, 5049);
  assert.equal(marker.at, new Date(1700000000000).toISOString());
  assert.equal(marker.schemaVersion, 1);
});

test("recordUnresolvedShutdown avec unresolvedProviders les transmet fidelement (cas unresolved_ownership)", () => {
  const file = tempFile();
  recordUnresolvedShutdown({ reasonCode: "unresolved_ownership", unresolvedProviders: ["claude", "codex"], deadlineMs: 5000, elapsedMs: 4200, file });
  const marker = consumePendingShutdownWarning({ file });
  assert.deepEqual(marker.unresolvedProviders, ["claude", "codex"]);
  assert.equal(marker.reasonCode, "unresolved_ownership");
});

test("consumePendingShutdownWarning : aucun fichier -> null, jamais d'exception", () => {
  const file = tempFile(); // jamais ecrit
  assert.equal(consumePendingShutdownWarning({ file }), null);
});

test("consumePendingShutdownWarning : JSON corrompu -> null, jamais d'exception, et le fichier est tout de meme efface", () => {
  const file = tempFile();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, "{ ceci n'est pas du JSON valide", "utf8");
  assert.equal(consumePendingShutdownWarning({ file }), null);
  assert.equal(fs.existsSync(file), false, "un marqueur corrompu ne doit jamais rester lisible indefiniment");
});

test("consumePendingShutdownWarning : forme inattendue (unresolvedProviders absent) -> null", () => {
  const file = tempFile();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ schemaVersion: 1, reasonCode: "x" }), "utf8");
  assert.equal(consumePendingShutdownWarning({ file }), null);
});

test("consomme UNE SEULE fois : un second appel immediat renvoie null, jamais le meme avertissement repete", () => {
  const file = tempFile();
  recordUnresolvedShutdown({ reasonCode: "deadline_exceeded", unresolvedProviders: [], deadlineMs: 5000, elapsedMs: 5049, file });
  const first = consumePendingShutdownWarning({ file });
  assert.ok(first);
  const second = consumePendingShutdownWarning({ file });
  assert.equal(second, null, "le marqueur ne doit jamais etre represente a un appel ulterieur");
  assert.equal(fs.existsSync(file), false);
});

test("ecriture atomique : aucun fichier .tmp-* residuel apres recordUnresolvedShutdown", () => {
  const file = tempFile();
  recordUnresolvedShutdown({ reasonCode: "deadline_exceeded", unresolvedProviders: [], deadlineMs: 5000, elapsedMs: 1, file });
  const dir = path.dirname(file);
  const residual = fs.readdirSync(dir).filter((f) => f.startsWith(".") && f.includes(".tmp-"));
  assert.deepEqual(residual, []);
});

// --- Garde anti-regression : forme deliberement minimale, jamais de champ
// sensible (PID, ownershipId, chemin de projet, contenu de prompt) --------
test("le marqueur ne contient JAMAIS de champ sensible non prevu (pid/ownershipId/projectDir/prompt)", () => {
  const file = tempFile();
  recordUnresolvedShutdown({
    reasonCode: "unresolved_ownership",
    unresolvedProviders: ["codex"],
    deadlineMs: 5000,
    elapsedMs: 123,
    file,
    // Un appelant pourrait un jour passer ces champs par erreur en
    // elargissant l'objet payload — recordUnresolvedShutdown ne doit JAMAIS
    // les reprendre dans le marqueur ecrit (seule une whitelist de champs
    // explicites est serialisee).
    pid: 1234,
    ownershipId: "should-never-appear",
    projectDir: "C:\\Users\\samue\\Documents\\secret-project",
    promptContent: "contenu utilisateur confidentiel",
  });
  const marker = consumePendingShutdownWarning({ file });
  assert.deepEqual(
    Object.keys(marker).sort(),
    ["at", "deadlineMs", "elapsedMs", "reasonCode", "schemaVersion", "unresolvedProviders"].sort()
  );
  const raw = JSON.stringify(marker);
  assert.doesNotMatch(raw, /secret-project|confidentiel|should-never-appear|1234/);
});

// --- CORRECTIF REVUE (defaut non bloquant #1) : gestion des erreurs de
// consommation (renommage/suppression), avec fs INJECTE pour des erreurs
// deterministes — jamais une dependance a un comportement ACL Windows reel
// qui pourrait varier selon la machine. -------------------------------------

function makeFaultyFs(overrides) {
  return {
    readFileSync: fs.readFileSync,
    renameSync: fs.renameSync,
    unlinkSync: fs.unlinkSync,
    ...overrides,
  };
}
function eperm(code = "EPERM") {
  const err = new Error(`${code}: simulated by test`);
  err.code = code;
  return err;
}

test("1. echec de renommage (EPERM/EACCES simule) mais repli par suppression directe REUSSIT -> marqueur retourne, aucune erreur persistante journalisee", () => {
  const file = tempFile();
  recordUnresolvedShutdown({ reasonCode: "deadline_exceeded", unresolvedProviders: [], deadlineMs: 5000, elapsedMs: 1, file });
  const logs = [];
  const fsImpl = makeFaultyFs({
    renameSync: () => { throw eperm("EACCES"); },
    // unlinkSync reel (non surcharge) : le repli doit reellement supprimer
    // le fichier sur disque.
  });
  const marker = consumePendingShutdownWarning({ file, fsImpl, logDebug: (level, msg) => logs.push({ level, msg }) });
  assert.ok(marker, "le contenu doit etre retourne malgre l'echec du renommage");
  assert.equal(fs.existsSync(file), false, "le repli par suppression directe doit avoir reellement supprime le fichier");
  assert.ok(!logs.some((l) => /impossible de consommer definitivement/.test(l.msg)), "aucune erreur persistante ne doit etre journalisee quand le repli reussit");
});

test("2. renommage ET suppression directe echouent tous les deux (persistant) -> marqueur quand meme retourne (pas perdu), mais JAMAIS presente comme consomme, et journalise honnetement", () => {
  const file = tempFile();
  recordUnresolvedShutdown({ reasonCode: "unresolved_ownership", unresolvedProviders: ["codex"], deadlineMs: 5000, elapsedMs: 1, file });
  const logs = [];
  const fsImpl = makeFaultyFs({
    renameSync: () => { throw eperm("EPERM"); },
    unlinkSync: () => { throw eperm("EPERM"); },
  });
  const marker = consumePendingShutdownWarning({ file, fsImpl, logDebug: (level, msg) => logs.push({ level, msg }) });
  assert.ok(marker, "l'avertissement DE CETTE FOIS ne doit jamais etre perdu, meme si la consommation echoue completement");
  assert.equal(marker.reasonCode, "unresolved_ownership");
  // Le fichier REEL (jamais touche par le fsImpl entierement factice
  // ci-dessus) doit etre toujours present sur disque : la suppression a
  // echoue, ce n'est jamais presente comme une reussite.
  assert.equal(fs.existsSync(file), true, "le fichier doit rester present : jamais une suppression echouee presentee comme reussie");
  assert.ok(logs.some((l) => l.level === "error" && /impossible de consommer definitivement/.test(l.msg)), "l'echec persistant doit etre journalise honnetement");
});

test("3. fichier absent (ENOENT) -> null, AUCUN log (cas normal silencieux, distinct du cas 4)", () => {
  const file = tempFile(); // jamais ecrit
  const logs = [];
  const marker = consumePendingShutdownWarning({ file, logDebug: (level, msg) => logs.push({ level, msg }) });
  assert.equal(marker, null);
  assert.deepEqual(logs, [], "ENOENT est silencieux : c'est le cas normal (aucun arret non confirme), jamais un log d'erreur");
});

test("4. erreur de lecture DISTINCTE d'un fichier absent (ex: EISDIR reel - un dossier existe a la place du fichier) -> null MAIS journalisee, jamais confondue avec ENOENT", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "shutdown-diag-isdir-"));
  const fakeFile = path.join(dir, "last-shutdown.json");
  fs.mkdirSync(fakeFile); // un VRAI dossier a ce chemin -> readFileSync leve EISDIR, jamais ENOENT
  const logs = [];
  const marker = consumePendingShutdownWarning({ file: fakeFile, logDebug: (level, msg) => logs.push({ level, msg }) });
  assert.equal(marker, null);
  assert.equal(logs.length, 1, "une erreur de lecture non-ENOENT doit etre journalisee exactement une fois, contrairement au cas 3");
  assert.equal(logs[0].level, "error");
  assert.match(logs[0].msg, /lecture du marqueur de fermeture impossible/);
});
