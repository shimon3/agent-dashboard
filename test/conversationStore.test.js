// test/conversationStore.test.js — historique des conversations (Etape 1) :
// I/O reelle du transcript d'une conversation (orchestrator/conversationStore.js).
// Meme discipline que test/persistence.test.js pour l'ecriture atomique et le
// traitement des fichiers corrompus, appliquee ici a un fichier PAR
// conversation plutot qu'a l'etat Equipe entier (voir l'entete du module
// pour la raison de cette separation).

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");

const conversationStore = require("../orchestrator/conversationStore");

function tempDir(prefix = "conv-store-") {
  return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
}

function tempFile(dir, name = "conv.json") {
  return path.join(dir, name);
}

test("conversationFilePath : construit <dir>/<projectId>/<conversationId>.json", () => {
  const p = conversationStore.conversationFilePath("/base", "abc0123456789abc", "conv-1");
  assert.equal(p, path.join("/base", "abc0123456789abc", "conv-1.json"));
});

test("loadTranscript : fichier absent -> transcript vide, recovered:false, jamais une exception", () => {
  const dir = tempDir();
  const result = conversationStore.loadTranscript(tempFile(dir, "jamais-cree.json"));
  assert.deepEqual(result, { turns: [], recovered: false, corruptPath: null });
});

test("saveTranscript puis loadTranscript : aller-retour fidele", () => {
  const dir = tempDir();
  const file = tempFile(dir);
  const turns = [
    { role: "user", text: "salut", time: 1000 },
    { role: "agent", text: "bonjour", time: 2000 },
  ];
  conversationStore.saveTranscript(turns, file);
  const result = conversationStore.loadTranscript(file);
  assert.deepEqual(result, { turns, recovered: false, corruptPath: null });
});

test("saveTranscript : ecriture atomique, aucun fichier temporaire residuel", () => {
  const dir = tempDir();
  const file = tempFile(dir);
  conversationStore.saveTranscript([{ role: "user", text: "x", time: 1 }], file);
  const leftovers = fs.readdirSync(dir).filter((f) => f.includes(".tmp-"));
  assert.deepEqual(leftovers, []);
});

test("saveTranscript : cree le dossier parent (projectId) s'il n'existe pas encore", () => {
  const dir = tempDir();
  const file = path.join(dir, "un-nouveau-projet-id", "conv-1.json");
  conversationStore.saveTranscript([], file);
  assert.ok(fs.existsSync(file));
});

test("loadTranscript : JSON invalide -> mis en quarantaine (.corrupt-<timestamp>), transcript vide, recovered:true", () => {
  const dir = tempDir();
  const file = tempFile(dir);
  fs.writeFileSync(file, "{ceci n'est pas du JSON", "utf8");
  const result = conversationStore.loadTranscript(file);
  assert.deepEqual(result.turns, []);
  assert.equal(result.recovered, true);
  assert.ok(result.corruptPath);
  assert.ok(fs.existsSync(result.corruptPath), "le fichier corrompu doit avoir ete deplace, pas supprime");
  assert.equal(fs.existsSync(file), false, "le fichier original ne doit plus exister a son emplacement d'origine");
});

test("loadTranscript : JSON valide mais forme inattendue (turns absent/pas un tableau) -> quarantaine", () => {
  const dir = tempDir();
  const file = tempFile(dir);
  fs.writeFileSync(file, JSON.stringify({ turns: "pas-un-tableau" }), "utf8");
  const result = conversationStore.loadTranscript(file);
  assert.deepEqual(result.turns, []);
  assert.equal(result.recovered, true);
  assert.ok(fs.existsSync(result.corruptPath));
});

test("loadTranscript : un tableau JSON nu (pas {turns:[...]}) -> quarantaine, jamais interprete comme les tours eux-memes", () => {
  const dir = tempDir();
  const file = tempFile(dir);
  fs.writeFileSync(file, JSON.stringify([{ role: "user", text: "x", time: 1 }]), "utf8");
  const result = conversationStore.loadTranscript(file);
  assert.equal(result.recovered, true);
});

test("saveTranscript ecrase correctement un transcript deja quarantaine precedemment (nouveau fichier propre)", () => {
  const dir = tempDir();
  const file = tempFile(dir);
  fs.writeFileSync(file, "invalide", "utf8");
  conversationStore.loadTranscript(file); // quarantaine le fichier corrompu
  conversationStore.saveTranscript([{ role: "user", text: "reprise propre", time: 1 }], file);
  const result = conversationStore.loadTranscript(file);
  assert.deepEqual(result, { turns: [{ role: "user", text: "reprise propre", time: 1 }], recovered: false, corruptPath: null });
});
