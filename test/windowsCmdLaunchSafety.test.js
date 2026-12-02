// test/windowsCmdLaunchSafety.test.js — SEC-P0.7 CRITICAL FIX : "Codex .cmd
// injection" (audit SEC-P0.7 final review). Exerce DIRECTEMENT le mecanisme
// natif (orchestrator/windowsJobLauncher.cs via orchestrator/processTree.js)
// avec de vrais processus Windows — jamais un exploit reel execute : chaque
// test qui manipule du contenu "dangereux" (metacaracteres cmd.exe) le fait
// soit comme DONNEE livree via stdin (jamais interpretee par un shell), soit
// comme preuve qu'une cible .cmd reelle REFUSE de demarrer plutot que
// d'executer quoi que ce soit. Aucun calc.exe, aucune commande injectee
// n'est jamais reellement executee par ce fichier.
//
// Convention identique a test/processTree.test.js : Windows uniquement (Job
// Object), vrais processus verifies par leur vivacite/sortie REELLE.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");

const processTree = require("../orchestrator/processTree");

const IS_WINDOWS = process.platform === "win32";
const skipReason = "SEC-P0.7 CRITICAL FIX cible exclusivement le lanceur natif Windows ; suite sautee sur une autre plateforme.";

function isAlive(pid) {
  if (typeof pid !== "number" || !Number.isFinite(pid)) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitUntil(fn, { timeoutMs = 5000, intervalMs = 50 } = {}) {
  const deadline = Date.now() + timeoutMs;
  // eslint-disable-next-line no-constant-condition
  while (true) {
    if (await fn()) return true;
    if (Date.now() >= deadline) return false;
    // eslint-disable-next-line no-await-in-loop
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
}

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "cmd-launch-safety-"));
}

let trackedThisTest = [];
function track(spawned) {
  trackedThisTest.push(spawned.ownershipId);
  return spawned;
}

test.beforeEach(() => {
  trackedThisTest = [];
});

test.afterEach(async () => {
  for (const ownershipId of trackedThisTest) {
    const state = processTree.getOwnershipState(ownershipId);
    if (!state) continue;
    if (state.state === "ownership_lost") continue;
    // eslint-disable-next-line no-await-in-loop
    const cleanup = await processTree.stopTracked(ownershipId);
    assert.equal(cleanup.ok, true, `afterEach: stopTracked doit confirmer le cleanup de ${ownershipId}: ${JSON.stringify(cleanup)}`);
  }
  trackedThisTest = [];
});

// --- A. Livraison stdin bout-en-bout : contenu dangereux + Unicode arrive
//        OCTET/CARACTERE POUR CARACTERE via stdinFilePath, jamais via argv --

test(
  "A. stdinFilePath : contenu dangereux (&|^%<>CRLF) + Unicode livre exactement via stdin, jamais interprete",
  { skip: IS_WINDOWS ? false : skipReason },
  async () => {
    const dir = tempDir();
    // Toutes les classes de caracteres demandees par l'audit : separateurs de
    // commande cmd.exe, expansion %VAR%/!VAR!, redirection, parentheses,
    // guillemets, CR/LF, Hebreu, francais accentue.
    const dangerousContent =
      "ligne1 & calc.exe & echo injected\n" +
      "pipe | type C:\\Windows\\System32\\drivers\\etc\\hosts\n" +
      "caret ^ escape attempt\n" +
      "percent %PATH% and %USERPROFILE%\n" +
      "delayed !VAR! expansion\n" +
      "redirection < input > output\n" +
      "parens (a) (b)\n" +
      'quotes "embedded" and \'single\'\n' +
      "CRLF-mix\r\nsecond-line\r\nthird\n" +
      "Unicode : café ☃ עברית texte français accentué à Noël\n";

    const inputPath = path.join(dir, "stdin-input.txt");
    fs.writeFileSync(inputPath, dangerousContent, "utf8");
    const outputPath = path.join(dir, "stdin-output.txt");

    // Script Node harmless : lit ENTIEREMENT stdin, l'ecrit tel quel dans un
    // fichier — ne shell-out jamais, ne fait la moindre execution de
    // commande. Preuve que le contenu arrive comme DONNEE consommee par
    // l'application cible, jamais reinterprete par un interprete de
        // commandes intermediaire.
    const readerScript =
      "const fs=require('fs');let d='';process.stdin.setEncoding('utf8');" +
      "process.stdin.on('data',c=>{d+=c;});" +
      "process.stdin.on('end',()=>{fs.writeFileSync(process.argv[1],d,'utf8');});";

    const spawned = track(
      await processTree.spawnTracked(process.execPath, ["-e", readerScript, outputPath], { stdinFilePath: inputPath })
    );
    assert.equal(typeof spawned.ownershipId, "string");
    assert.equal(isAlive(spawned.rootPid), true, "le lecteur stdin doit reellement demarrer, trackee par le Job");

    const wrote = await waitUntil(() => fs.existsSync(outputPath), { timeoutMs: 5000 });
    assert.equal(wrote, true, "le processus trackee doit avoir lu stdin jusqu'a EOF et ecrit le fichier de sortie");

    const received = fs.readFileSync(outputPath, "utf8");
    assert.equal(received, dangerousContent, "le contenu recu par le processus doit etre IDENTIQUE octet/caractere pour caractere au contenu source — jamais tronque/reinterprete");

    // Convergence normale : le processus s'est deja termine de lui-meme
    // (fin de stdin -> fin de script) ; stopTracked doit rester idempotent.
    const stopped = await processTree.stopTracked(spawned.ownershipId);
    assert.equal(stopped.ok, true, JSON.stringify(stopped));
    assert.equal(isAlive(spawned.rootPid), false);
  }
);

test(
  "F. stdinFilePath : un prompt long ne consomme plus le budget de ligne de commande",
  { skip: IS_WINDOWS ? false : skipReason },
  async () => {
    const dir = tempDir();
    // Bien plus long que ce qu'un argument de ligne de commande raisonnable
    // tolererait avant d'approcher les limites Windows (voir
    // getEncodedCommandSize) — ici il ne touche jamais du tout la ligne de
    // commande, seulement un fichier.
    const longContent = "Ceci est un prompt tres long. ".repeat(5000); // ~155 000 caracteres
    const inputPath = path.join(dir, "long-input.txt");
    fs.writeFileSync(inputPath, longContent, "utf8");
    const outputPath = path.join(dir, "long-output.txt");
    const readerScript =
      "const fs=require('fs');let d='';process.stdin.setEncoding('utf8');" +
      "process.stdin.on('data',c=>{d+=c;});" +
      "process.stdin.on('end',()=>{fs.writeFileSync(process.argv[1],d,'utf8');});";

    const spawned = track(
      await processTree.spawnTracked(process.execPath, ["-e", readerScript, outputPath], { stdinFilePath: inputPath })
    );
    const wrote = await waitUntil(() => fs.existsSync(outputPath), { timeoutMs: 8000 });
    assert.equal(wrote, true);
    assert.equal(fs.readFileSync(outputPath, "utf8"), longContent, "un prompt long doit arriver intact via stdin");
    await processTree.stopTracked(spawned.ownershipId);
  }
);

test(
  "G. stdin absent : le processus recoit EOF immediatement, jamais un pipe parent garde ouvert",
  { skip: IS_WINDOWS ? false : skipReason },
  async () => {
    const dir = tempDir();
    const outputPath = path.join(dir, "stdin-eof.txt");
    const readerScript =
      "const fs=require('fs');let d='';process.stdin.setEncoding('utf8');" +
      "process.stdin.on('data',c=>{d+=c;});" +
      "process.stdin.on('end',()=>{fs.writeFileSync(process.argv[1],`EOF:${d.length}`,'utf8');});";

    const spawned = track(
      await processTree.spawnTracked(process.execPath, ["-e", readerScript, outputPath], {})
    );
    const wrote = await waitUntil(() => fs.existsSync(outputPath), { timeoutMs: 5000 });
    assert.equal(wrote, true, "sans stdinFilePath, le parent doit fermer son writer et livrer EOF sans attendre");
    assert.equal(fs.readFileSync(outputPath, "utf8"), "EOF:0", "aucune donnee parasite ne doit etre injectee sur stdin");

    const stopped = await processTree.stopTracked(spawned.ownershipId);
    assert.equal(stopped.ok, true, JSON.stringify(stopped));
  }
);

// --- B. Fail-closed : argument dangereux vers une cible .cmd REELLE -------

test(
  "B. .cmd/.bat : un argument contenant un metacaractere cmd.exe est REFUSE avant tout demarrage, jamais execute",
  { skip: IS_WINDOWS ? false : skipReason },
  async () => {
    const dir = tempDir();
    const markerPath = path.join(dir, "ran.marker");
    // Ce .cmd, s'il etait UN JOUR reellement execute, laisserait une preuve
    // detectable (mais totalement inoffensive) — jamais un test qui devine
    // silencieusement l'absence d'execution.
    const cmdPath = path.join(dir, "marker.cmd");
    fs.writeFileSync(cmdPath, `@echo off\r\necho ran > "${markerPath}"\r\n`, "utf8");

    await assert.rejects(
      processTree.spawnTracked(cmdPath, ["safe", "danger&ous"], {}),
      (err) => {
        assert.equal(err.provenNotStarted, true, "un argument dangereux vers .cmd doit etre prouve NON demarre, jamais une simple erreur ambigue");
        assert.equal(err.reasonCode, processTree.REASON_CODES.NOT_STARTED);
        return true;
      }
    );

    // Delai court : meme si le refus etait contourne d'une facon ou d'une
    // autre, laisse une fenetre pour qu'un .cmd reellement lance ait le
    // temps d'ecrire son marqueur avant l'assertion.
    await new Promise((r) => setTimeout(r, 500));
    assert.equal(fs.existsSync(markerPath), false, "le .cmd ne doit JAMAIS avoir ete execute — aucune trace du marqueur");
  }
);

test(
  "B2. .cmd/.bat : le CHEMIN RESOLU lui-meme contenant un metacaractere est aussi refuse",
  { skip: IS_WINDOWS ? false : skipReason },
  async () => {
    const dir = tempDir();
    // Nom de fichier .cmd contenant lui-meme un metacaractere — verifie que
    // la garde couvre `command`, pas seulement `args`.
    const dangerousCmdPath = path.join(dir, "danger&ous.cmd");
    fs.writeFileSync(dangerousCmdPath, "@echo off\r\necho should-never-run\r\n", "utf8");

    await assert.rejects(
      processTree.spawnTracked(dangerousCmdPath, ["safe"], {}),
      (err) => {
        assert.equal(err.provenNotStarted, true);
        return true;
      }
    );
  }
);

// --- C. Fonctionnement normal preserve : .cmd avec espaces/guillemets/Unicode

test(
  "C. .cmd/.bat : arguments SURS (espaces, guillemets, Unicode) atteignent toujours la cible intacts",
  { skip: IS_WINDOWS ? false : skipReason },
  async () => {
    const dir = tempDir();
    const echoScriptPath = path.join(dir, "echo-argv.js");
    const outputPath = path.join(dir, "argv-output.json");
    fs.writeFileSync(
      echoScriptPath,
      `require('fs').writeFileSync(${JSON.stringify(outputPath)}, JSON.stringify(process.argv.slice(2)), 'utf8');`,
      "utf8"
    );
    // Shim .cmd realiste (meme forme qu'un shim npm cmd-shim reel : forward
    // %* vers le vrai interprete) — c'est EXACTEMENT le chemin que
    // codex.cmd/claude.cmd empruntent en production.
    const cmdPath = path.join(dir, "echo-argv.cmd");
    fs.writeFileSync(cmdPath, `@echo off\r\n"${process.execPath}" "${echoScriptPath}" %*\r\n`, "utf8");

    const safeArgs = ["safe arg with spaces", 'has"a"quote', "café ☃ עברית français accentué"];
    const spawned = track(await processTree.spawnTracked(cmdPath, safeArgs, {}));
    const wrote = await waitUntil(() => fs.existsSync(outputPath), { timeoutMs: 5000 });
    assert.equal(wrote, true, "le shim .cmd doit demarrer normalement pour des arguments surs");
    const received = JSON.parse(fs.readFileSync(outputPath, "utf8"));
    assert.deepEqual(received, safeArgs, "les arguments surs doivent atteindre la cible EXACTEMENT tels quels apres le correctif");
    await processTree.stopTracked(spawned.ownershipId);
  }
);

// --- D. Cible .exe directe : comportement totalement inchange --------------

test(
  "D. cible .exe directe : AssertSafeForCmdWrapping n'est jamais consultee, comportement inchange",
  { skip: IS_WINDOWS ? false : skipReason },
  async () => {
    // Un argument contenant un metacaractere cmd.exe est parfaitement legal
    // pour une cible .exe directe (aucun cmd.exe intermediaire, argv standard
    // CreateProcess) : le refus fail-closed ne doit s'appliquer QU'a la
    // branche .cmd/.bat.
    const spawned = track(
      await processTree.spawnTracked(process.execPath, ["-e", "setInterval(() => {}, 1000)", "arg&with|special^chars"], {})
    );
    assert.equal(isAlive(spawned.rootPid), true, "une cible .exe directe ne doit jamais etre affectee par la garde .cmd/.bat");
    const stopped = await processTree.stopTracked(spawned.ownershipId);
    assert.equal(stopped.ok, true);
  }
);

// --- E. Chemin d'echec : source stdin absente/illisible --------------------

test(
  "E. stdinFilePath manquant : echec sur avant tout CreateProcessW, aucune racine cree",
  { skip: IS_WINDOWS ? false : skipReason },
  async () => {
    const dir = tempDir();
    const missingPath = path.join(dir, "does-not-exist.txt");
    await assert.rejects(
      processTree.spawnTracked(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdinFilePath: missingPath }),
      (err) => {
        assert.equal(err.provenNotStarted, true, "une source stdin manquante doit etre prouvee NON demarree, jamais une erreur ambigue");
        assert.equal(err.reasonCode, processTree.REASON_CODES.NOT_STARTED);
        return true;
      }
    );
  }
);

test(
  "E2. stdinFilePath non absolu : rejet immediat cote Node, aucun spawn tente",
  { skip: IS_WINDOWS ? false : skipReason },
  async () => {
    await assert.rejects(
      processTree.spawnTracked(process.execPath, ["-e", "1"], { stdinFilePath: "relative\\path.txt" }),
      (err) => {
        assert.equal(err.reasonCode, processTree.REASON_CODES.INVALID_COMMAND);
        assert.equal(err.provenNotStarted, true);
        return true;
      }
    );
  }
);
