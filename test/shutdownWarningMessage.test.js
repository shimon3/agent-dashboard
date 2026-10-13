// test/shutdownWarningMessage.test.js — SHUTDOWN-P1 : verifie le texte reel
// affiche a l'utilisateur (main.js::formatShutdownWarningMessage) et
// l'ordonnancement structurel (le marqueur est consomme AVANT tout le reste
// du demarrage, dans main.js ET dans server.js).
//
// main.js require() le module "electron", indisponible dans node:test (voir
// test/stopAllShutdown.test.js, en-tete) : meme methode que
// test/authStatusMapping.test.js/test/sandboxWarningUi.test.js — extraction
// brace-balancee de la fonction REELLE depuis le texte source (jamais une
// reimplementation separee), executee dans un sandbox minimal sans electron.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const vm = require("vm");
const { recordUnresolvedShutdown, consumePendingShutdownWarning } = require("../orchestrator/shutdownDiagnostics");

const mainJsPath = path.join(__dirname, "..", "main.js");
const mainJsSource = fs.readFileSync(mainJsPath, "utf8");
const serverJsPath = path.join(__dirname, "..", "server.js");
const serverJsSource = fs.readFileSync(serverJsPath, "utf8");

function extractFunctionSource(source, signature) {
  const start = source.indexOf(signature);
  assert.ok(start >= 0, `signature "${signature}" introuvable`);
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
  assert.ok(depth === 0, "accolade fermante introuvable (extraction cassee)");
  return source.slice(start, i + 1);
}

const formatSource = extractFunctionSource(mainJsSource, "function formatShutdownWarningMessage(marker) {");
const sandbox = {};
vm.createContext(sandbox);
vm.runInContext(formatSource, sandbox);

test("reasonCode deadline_exceeded -> message generique, jamais le tag interne, jamais de providers inventes", () => {
  const msg = sandbox.formatShutdownWarningMessage({ reasonCode: "deadline_exceeded", unresolvedProviders: [] });
  assert.doesNotMatch(msg, /deadline_exceeded/, "le tag interne ne doit jamais apparaitre dans le texte utilisateur");
  assert.match(msg, /délai de sécurité/);
  assert.match(msg, /Gestionnaire des tâches/);
});

test("reasonCode stopAllChildren_error -> message generique, jamais le tag interne", () => {
  const msg = sandbox.formatShutdownWarningMessage({ reasonCode: "stopAllChildren_error", unresolvedProviders: [] });
  assert.doesNotMatch(msg, /stopAllChildren_error/);
  assert.match(msg, /erreur/);
});

test("reasonCode unresolved_ownership avec providers -> les nomme explicitement", () => {
  const msg = sandbox.formatShutdownWarningMessage({ reasonCode: "unresolved_ownership", unresolvedProviders: ["claude", "codex"] });
  assert.match(msg, /claude, codex/);
  assert.doesNotMatch(msg, /unresolved_ownership/);
});

test("reasonCode unresolved_ownership SANS providers (defensif) -> retombe sur le message generique, jamais une liste vide affichee", () => {
  const msg = sandbox.formatShutdownWarningMessage({ reasonCode: "unresolved_ownership", unresolvedProviders: [] });
  assert.doesNotMatch(msg, /: \s*\./, "ne doit jamais afficher une liste de providers vide");
});

// --- Ordonnancement structurel (CORRIGE apres revue, defaut non bloquant
// #2) : consomme SEULEMENT apres succes confirme de serverReady, jamais
// avant, jamais sur une branche d'echec ------------------------------------

test("main.js : consumePendingShutdownWarning() est appele APRES serverReady.then(, jamais avant require(\"./server\"), jamais dans le .catch()", () => {
  const idxRequireServer = mainJsSource.indexOf('localServer = require("./server")');
  const idxThen = mainJsSource.indexOf("localServer.serverReady.then(async () => {");
  const idxConsume = mainJsSource.indexOf("shutdownDiagnostics.consumePendingShutdownWarning(");
  const idxCreateWindow = mainJsSource.indexOf("await createWindow(port);");
  const idxCatch = mainJsSource.indexOf('dialog.showErrorBox("Agent Dashboard", "Impossible de démarrer la session locale sécurisée.")');
  assert.ok(
    idxRequireServer >= 0 && idxThen >= 0 && idxConsume >= 0 && idxCreateWindow >= 0 && idxCatch >= 0,
    "tous les points de reference doivent exister dans main.js"
  );
  assert.ok(idxRequireServer < idxThen, "require(\"./server\") doit precede le branchement sur serverReady");
  assert.ok(idxThen < idxConsume, "la consommation ne doit JAMAIS preceder le succes confirme de serverReady (defaut non bloquant #2)");
  assert.ok(idxConsume < idxCreateWindow, "la consommation doit rester visible AVANT l'ouverture de la fenetre");
  assert.ok(idxConsume < idxCatch, "la consommation doit se trouver dans la branche de SUCCES, jamais dans le .catch() d'echec de demarrage");
});

test("server.js : consumePendingShutdownWarning() est appele via serverReady.then(, jamais inconditionnellement au niveau du bloc entry-point", () => {
  const idxGuard = serverJsSource.indexOf("if (require.main === module) {");
  assert.ok(idxGuard >= 0, "le bloc entry-point doit exister");
  const after = serverJsSource.slice(idxGuard);
  const idxWire = after.indexOf("wireWebShutdownSignals();");
  // Recherche en deux temps (plutot qu'une chaine unique incluant le saut
  // de ligne litteral) : robuste a CRLF/LF, ce fichier utilisant CRLF.
  const idxServerReady = after.indexOf("serverReady", idxWire + 1);
  const idxServerReadyThen = idxServerReady >= 0 ? after.indexOf(".then(() => {", idxServerReady) : -1;
  const idxConsume = after.indexOf("shutdownDiagnostics.consumePendingShutdownWarning(");
  const idxCatchComment = after.indexOf(".catch(() => {");
  assert.ok(
    idxWire >= 0 && idxServerReadyThen >= 0 && idxConsume >= 0 && idxCatchComment >= 0,
    "tous les points de reference doivent exister dans le bloc entry-point de server.js"
  );
  assert.ok(idxServerReadyThen < idxConsume, "la consommation doit etre chainee a l'interieur de serverReady.then(, jamais avant/inconditionnellement");
  assert.ok(idxConsume < idxCatchComment, "la consommation doit se trouver dans le .then() de succes, jamais dans le .catch() d'echec");
});

// --- 5. Chaine complete : fermeture non confirmee -> ecriture -> lecture ->
// consommation -> affichage du diagnostic (CORRECTIF REVUE, point 3.5) ----

test("5. chaine complete : record -> consume -> format produit le texte reel affiche a l'utilisateur, sans perte d'information", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "shutdown-chain-"));
  const file = path.join(dir, "last-shutdown.json");

  // Etape 1 : une fermeture non confirmee (ici "unresolved_ownership" pour
  // codex) ecrit reellement le marqueur, exactement comme
  // shutdownCoordinator.js le ferait sur cette branche.
  recordUnresolvedShutdown({ reasonCode: "unresolved_ownership", unresolvedProviders: ["codex"], deadlineMs: 5000, elapsedMs: 4321, file });
  assert.equal(fs.existsSync(file), true, "le marqueur doit reellement exister sur disque apres l'ecriture");

  // Etape 2 : le PROCHAIN lancement le consomme (lit + efface en une fois).
  const marker = consumePendingShutdownWarning({ file });
  assert.ok(marker, "la consommation doit retourner le contenu reellement ecrit");
  assert.equal(fs.existsSync(file), false, "le fichier doit avoir disparu apres consommation (jamais revu ensuite)");

  // Etape 3 : le texte REEL affiche a l'utilisateur (fonction extraite de
  // main.js, jamais reimplementee) doit refleter fidelement ce marqueur.
  const msg = sandbox.formatShutdownWarningMessage(marker);
  assert.match(msg, /codex/, "le provider reellement concerne doit apparaitre dans le texte final");
  assert.doesNotMatch(msg, /unresolved_ownership/, "le tag interne ne doit jamais fuiter jusqu'au texte utilisateur");

  // Etape 4 (non-repetition) : un second lancement ne doit plus rien
  // trouver -- la chaine complete ne doit jamais se repeter.
  assert.equal(consumePendingShutdownWarning({ file }), null);
});

test("server.js/main.js : persistShutdownDiagnostic est bien cable sur les DEUX coordinateurs (Electron et web/CLI)", () => {
  const countInMain = (mainJsSource.match(/persistShutdownDiagnostic:/g) || []).length;
  const countInServer = (serverJsSource.match(/persistShutdownDiagnostic:/g) || []).length;
  assert.equal(countInMain, 1, "main.js doit cabler persistShutdownDiagnostic exactement une fois");
  assert.equal(countInServer, 1, "server.js (coordinateur web/CLI) doit cabler persistShutdownDiagnostic exactement une fois");
});
