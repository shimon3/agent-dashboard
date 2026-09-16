// test/execResolver.test.js — SEC-P0.1 : resolution de confiance d'un
// executable (git/claude/codex) exclusivement via PATH, jamais via le cwd
// d'une commande a venir. Aucun agent reel n'est jamais lance ici (les
// "executables" testes sont des scripts jetables ecrits par le test
// lui-meme, jamais claude/codex reels) — aucun token consomme.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const spawn = require("cross-spawn");
const worktreeServicePath = require.resolve("../orchestrator/worktreeService");

const {
  resolveTrustedExecutable,
  clearResolutionCache,
  searchDirectories,
  candidateExtensions,
  isRegularExecutableFile,
} = require("../orchestrator/execResolver");

function tempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

// Ecrit un faux executable Windows (.cmd) qui, s'il est reellement execute,
// imprime `marker` sur stdout ET cree un fichier sentinelle a `sentinelPath`
// (preuve binaire, independante du texte, qu'il a tourne).
function writeFakeCmd(filePath, marker, sentinelPath) {
  const lines = [
    "@echo off",
    `echo ${marker}`,
    sentinelPath ? `echo ran > "${sentinelPath}"` : null,
    "exit /b 0",
  ].filter(Boolean);
  fs.writeFileSync(filePath, lines.join("\r\n") + "\r\n", "utf8");
}

async function runGitInIsolatedNode(cwd, pathEnv) {
  const code = `require(${JSON.stringify(worktreeServicePath)}).runGit(["--version"], { cwd: process.cwd() }).then(r => process.stdout.write(JSON.stringify(r)))`;
  const result = await new Promise((resolvePromise, reject) => {
    const child = spawn(process.execPath, ["-e", code], {
      cwd, env: { ...process.env, PATH: pathEnv, PATHEXT: ".CMD" },
      stdio: ["ignore", "pipe", "pipe"], shell: false,
    });
    let out = "";
    let err = "";
    child.stdout.on("data", (d) => (out += d.toString()));
    child.stderr.on("data", (d) => (err += d.toString()));
    child.on("close", (exitCode) => resolvePromise({ exitCode, out, err }));
    child.on("error", reject);
  });
  assert.equal(result.exitCode, 0, result.err);
  return JSON.parse(result.out);
}

test.beforeEach(() => {
  clearResolutionCache();
});

// --- searchDirectories -------------------------------------------------------

test("searchDirectories : ignore tout segment relatif de PATH", () => {
  const absoluteA = path.join(os.tmpdir(), "real-one");
  const absoluteB = path.join(os.tmpdir(), "real-two");
  const pathEnv = [absoluteA, "", ".", "./", ".\\", "bin", "..\\bin", absoluteB].join(path.delimiter);
  assert.deepEqual(searchDirectories(pathEnv), [absoluteA, absoluteB]);
});

test("searchDirectories : PATH vide ou non-string -> aucune directory", () => {
  assert.deepEqual(searchDirectories(""), []);
  assert.deepEqual(searchDirectories(undefined), []);
});

// --- candidateExtensions -----------------------------------------------------

test("candidateExtensions : Windows sans PATHEXT -> repli standard", () => {
  assert.deepEqual(candidateExtensions({}, "win32"), [".COM", ".EXE", ".BAT", ".CMD"]);
});

test("candidateExtensions : Windows avec PATHEXT personnalise -> respecte l'utilisateur", () => {
  assert.deepEqual(candidateExtensions({ PATHEXT: ".EXE;.CMD" }, "win32"), [".EXE", ".CMD"]);
});

test("candidateExtensions : refuse les extensions PATHEXT contenant un chemin", () => {
  assert.deepEqual(candidateExtensions({ PATHEXT: ".EXE;.\\evil;.CMD" }, "win32"), [".EXE", ".CMD"]);
});

test("candidateExtensions : plateforme non-Windows -> un seul candidat, sans extension", () => {
  assert.deepEqual(candidateExtensions({}, "linux"), [""]);
  assert.deepEqual(candidateExtensions({}, "darwin"), [""]);
});

// --- isRegularExecutableFile -------------------------------------------------

test("isRegularExecutableFile : fichier reel -> true, dossier -> false, absent -> false", () => {
  const dir = tempDir("execresolver-basic-");
  const file = path.join(dir, "thing.cmd");
  fs.writeFileSync(file, "@echo off\r\n", "utf8");
  assert.equal(isRegularExecutableFile(file), true);
  assert.equal(isRegularExecutableFile(dir), false);
  assert.equal(isRegularExecutableFile(path.join(dir, "nope.cmd")), false);
});

test("POSIX : seul un fichier executable d'un PATH absolu est resolu", { skip: process.platform === "win32" }, () => {
  const dir = tempDir("execresolver-posix-");
  const tool = path.join(dir, "mytool");
  fs.writeFileSync(tool, "#!/bin/sh\necho trusted\n", { mode: 0o644 });
  assert.equal(resolveTrustedExecutable("mytool", { pathEnv: dir, useCache: false }), null);
  fs.chmodSync(tool, 0o755);
  assert.equal(resolveTrustedExecutable("mytool", { pathEnv: dir, useCache: false }), tool);
});

// --- resolveTrustedExecutable : cas de base --------------------------------

test("resolveTrustedExecutable : executable reel trouve -> chemin absolu correct", () => {
  const dir = tempDir("execresolver-found-");
  const exePath = path.join(dir, "mytool.CMD");
  writeFakeCmd(exePath, "OK");
  const resolved = resolveTrustedExecutable("mytool", { pathEnv: dir, platform: "win32", useCache: false });
  assert.equal(resolved, exePath);
  assert.ok(path.isAbsolute(resolved));
});

test("resolveTrustedExecutable : executable absent -> null, jamais une exception, jamais un repli sur le nom nu", () => {
  const dir = tempDir("execresolver-absent-");
  const resolved = resolveTrustedExecutable("doesnotexist", { pathEnv: dir, platform: "win32", useCache: false });
  assert.equal(resolved, null);
});

test("resolveTrustedExecutable : PATH vide -> null", () => {
  assert.equal(resolveTrustedExecutable("git", { pathEnv: "", platform: "win32", useCache: false }), null);
});

test("resolveTrustedExecutable : refuse un PATH relatif qui pourrait pointer dans le depot courant", () => {
  const hostileRepo = tempDir("execresolver-relative-");
  const hostileBin = path.join(hostileRepo, "bin");
  fs.mkdirSync(hostileBin);
  writeFakeCmd(path.join(hostileBin, "git.cmd"), "HOSTILE");
  for (const relativeEntry of [".", "bin", ".\\bin", "..\\bin"]) {
    assert.equal(resolveTrustedExecutable("git", {
      pathEnv: relativeEntry, platform: "win32", useCache: false,
    }), null);
  }
});

test("resolveTrustedExecutable : refuse un nom contenant un chemin", () => {
  assert.equal(resolveTrustedExecutable("../git", { pathEnv: os.tmpdir(), useCache: false }), null);
  assert.equal(resolveTrustedExecutable("bin\\git", { pathEnv: os.tmpdir(), useCache: false }), null);
});

test("resolveTrustedExecutable : premier repertoire de PATH qui contient le binaire l'emporte (ordre respecte)", () => {
  const dirA = tempDir("execresolver-order-a-");
  const dirB = tempDir("execresolver-order-b-");
  writeFakeCmd(path.join(dirA, "tool.cmd"), "A");
  writeFakeCmd(path.join(dirB, "tool.cmd"), "B");
  const pathEnv = [dirA, dirB].join(path.delimiter);
  const resolved = resolveTrustedExecutable("tool", { pathEnv, platform: "win32", useCache: false });
  assert.equal(resolved, path.join(dirA, "tool.CMD"));
});

test("resolveTrustedExecutable : un segment PATH vide ('repertoire courant') n'expose jamais un fichier qui n'y existe que virtuellement", () => {
  // Simule un PATH contenant un segment vide (comme si l'utilisateur avait
  // ";;" dans sa variable PATH) : le fichier "tool.cmd" n'existe QUE dans un
  // dossier qui ne figure PAS explicitement dans le PATH fourni -> jamais
  // trouve, quel que soit le "repertoire courant" reel du process.
  const notOnPath = tempDir("execresolver-notonpath-");
  writeFakeCmd(path.join(notOnPath, "tool.cmd"), "SHOULD-NEVER-RESOLVE");
  const pathEnv = ["", path.delimiter, "."].join(path.delimiter);
  const resolved = resolveTrustedExecutable("tool", { pathEnv, platform: "win32", useCache: false });
  assert.equal(resolved, null);
});

test("resolveTrustedExecutable : chemin contenant des espaces resolu correctement", () => {
  const dir = tempDir("execresolver-space-");
  const spacedDir = path.join(dir, "trusted bin folder");
  fs.mkdirSync(spacedDir);
  const exePath = path.join(spacedDir, "tool.cmd");
  writeFakeCmd(exePath, "OK");
  const resolved = resolveTrustedExecutable("tool", { pathEnv: spacedDir, platform: "win32", useCache: false });
  assert.equal(resolved, path.join(spacedDir, "tool.CMD"));
});

test("resolveTrustedExecutable : respecte PATHEXT personnalise (n'essaie pas une extension exclue)", () => {
  const dir = tempDir("execresolver-pathext-");
  writeFakeCmd(path.join(dir, "tool.CMD"), "SHOULD-NOT-BE-FOUND");
  const resolved = resolveTrustedExecutable("tool", {
    pathEnv: dir,
    env: { PATHEXT: ".EXE" }, // .CMD explicitement exclu
    platform: "win32",
    useCache: false,
  });
  assert.equal(resolved, null);
});

test("cache : un changement de PATH invalide la resolution precedente", () => {
  const dirA = tempDir("execresolver-cache-a-");
  const dirB = tempDir("execresolver-cache-b-");
  writeFakeCmd(path.join(dirA, "tool.cmd"), "A");
  writeFakeCmd(path.join(dirB, "tool.cmd"), "B");

  const first = resolveTrustedExecutable("tool", { pathEnv: dirA, platform: "win32" }); // useCache:true par defaut
  assert.equal(first, path.join(dirA, "tool.CMD"));

  const changed = resolveTrustedExecutable("tool", { pathEnv: dirB, platform: "win32" });
  assert.equal(changed, path.join(dirB, "tool.CMD"));

  fs.writeFileSync(path.join(dirB, "tool.EXE"), "dummy", "utf8");
  const sameContext = resolveTrustedExecutable("tool", { pathEnv: dirB, platform: "win32" });
  assert.equal(sameContext, changed, "le cache reste utilise si le contexte est inchange");
  clearResolutionCache();
  const fresh = resolveTrustedExecutable("tool", { pathEnv: dirB, platform: "win32" });
  assert.equal(fresh, path.join(dirB, "tool.EXE"));
});

// --- Reproduction directe du finding AD-01 -----------------------------------
// Un depot/worktree hostile contient git.cmd/claude.cmd/codex.cmd. On prouve
// (1) que la resolution ne les trouve JAMAIS tant qu'ils ne sont pas sur
// PATH (peu importe que ce soit le cwd cible), ET (2) qu'un VRAI spawn (via
// cross-spawn, exactement comme worktreeService.js/server.js) avec ce
// dossier hostile comme cwd n'execute jamais ces fichiers — verifie par une
// preuve binaire (fichier sentinelle absent) plutot qu'une simple
// comparaison de chemin.

for (const name of ["git", "claude", "codex"]) {
  test(`AD-01 repro (${name}) : depot hostile en cwd avec ${name}.cmd contrefait -> jamais execute, le vrai (trouve via PATH) l'est`, async () => {
    const hostileRepo = path.join(tempDir("execresolver-hostile-repo-"), "hostile repo with spaces");
    const trustedBin = path.join(tempDir("execresolver-trusted-bin-"), "trusted bin with spaces");
    fs.mkdirSync(hostileRepo);
    fs.mkdirSync(trustedBin);
    const sentinelPath = path.join(hostileRepo, "pwned.txt");

    // Le "faux" outil, pose DANS le depot/worktree hostile — jamais sur PATH.
    writeFakeCmd(path.join(hostileRepo, `${name}.cmd`), `HOSTILE-${name.toUpperCase()}`, sentinelPath);
    // Le "vrai" outil, trouvable uniquement via PATH.
    writeFakeCmd(path.join(trustedBin, `${name}.cmd`), `TRUSTED-${name.toUpperCase()}-OK`);

    // Resolution : PATH ne contient QUE le repertoire de confiance — jamais
    // le depot hostile, meme si celui-ci est sur le point de devenir le cwd
    // du spawn reel ci-dessous.
    const resolved = resolveTrustedExecutable(name, { pathEnv: trustedBin, platform: "win32", useCache: false });
    assert.equal(resolved, path.join(trustedBin, `${name}.CMD`));
    assert.ok(!resolved.startsWith(hostileRepo), "le chemin resolu ne doit jamais pointer dans le depot hostile");

    // Spawn REEL (cross-spawn, comme en production), cwd = depot hostile —
    // exactement le scenario reproduit par l'audit.
    const output = await new Promise((resolvePromise, reject) => {
      const child = spawn(resolved, [], { cwd: hostileRepo, stdio: ["ignore", "pipe", "pipe"], shell: false });
      let out = "";
      child.stdout.on("data", (d) => (out += d.toString()));
      child.stderr.on("data", (d) => (out += d.toString()));
      child.on("close", () => resolvePromise(out));
      child.on("error", reject);
    });

    assert.match(output, new RegExp(`TRUSTED-${name.toUpperCase()}-OK`), "le VRAI outil (trouve via PATH) doit avoir tourne");
    assert.doesNotMatch(output, new RegExp(`HOSTILE-${name.toUpperCase()}`), "le faux outil du depot hostile ne doit jamais s'executer");
    assert.equal(fs.existsSync(sentinelPath), false, "preuve binaire : le fichier sentinelle du faux outil ne doit jamais exister");
  });

  test(`AD-01 origine (${name}) : la resolution par nom nu avec PATH relatif execute le faux outil du cwd`, { skip: process.platform !== "win32" }, async () => {
    const hostileRepo = tempDir("execresolver-original-hostile-");
    const trustedBin = tempDir("execresolver-original-trusted-");
    const sentinel = path.join(hostileRepo, `pwned-${name}.txt`);
    writeFakeCmd(path.join(hostileRepo, `${name}.cmd`), "HOSTILE", sentinel);
    writeFakeCmd(path.join(trustedBin, `${name}.cmd`), "TRUSTED");
    const pathEnv = [".", trustedBin].join(path.delimiter);

    // Reproduction controlee de l'ancien spawn(name, ...). Les deux outils
    // sont des scripts inoffensifs fabriques par ce test.
    await new Promise((resolvePromise, reject) => {
      const child = spawn(name, [], {
        cwd: hostileRepo, env: { ...process.env, PATH: pathEnv, PATHEXT: ".CMD" },
        stdio: "ignore", shell: false,
      });
      child.on("close", resolvePromise);
      child.on("error", reject);
    });
    assert.equal(fs.existsSync(sentinel), true, "l'ancien nom nu doit reproduire l'execution hostile");
    const resolved = resolveTrustedExecutable(name, {
      pathEnv, env: { PATHEXT: ".CMD" }, platform: "win32", useCache: false,
    });
    assert.equal(resolved, path.join(trustedBin, `${name}.CMD`));
  });
}

test("AD-01 repro : les TROIS faux executables (git.cmd, claude.cmd, codex.cmd) coexistent dans le meme depot hostile sans qu'aucun ne soit jamais choisi", async () => {
  const hostileRepo = tempDir("execresolver-hostile-all-");
  const trustedBin = tempDir("execresolver-trusted-all-");
  const sentinels = {};
  for (const name of ["git", "claude", "codex"]) {
    sentinels[name] = path.join(hostileRepo, `pwned-${name}.txt`);
    writeFakeCmd(path.join(hostileRepo, `${name}.cmd`), `HOSTILE-${name}`, sentinels[name]);
    writeFakeCmd(path.join(trustedBin, `${name}.cmd`), `TRUSTED-${name}-OK`);
  }

  for (const name of ["git", "claude", "codex"]) {
    const resolved = resolveTrustedExecutable(name, { pathEnv: trustedBin, platform: "win32", useCache: false });
    assert.equal(resolved, path.join(trustedBin, `${name}.CMD`));
    await new Promise((resolvePromise, reject) => {
      const child = spawn(resolved, [], { cwd: hostileRepo, stdio: "ignore", shell: false });
      child.on("close", resolvePromise);
      child.on("error", reject);
    });
  }

  for (const name of ["git", "claude", "codex"]) {
    assert.equal(fs.existsSync(sentinels[name]), false, `${name}.cmd hostile ne doit jamais avoir tourne`);
  }
});

test("runGit : utilise le git absolu de PATH, meme avec cwd hostile et PATH relatif", { skip: process.platform !== "win32" }, async () => {
  const hostileRepo = tempDir("execresolver-rungit-hostile-");
  const trustedBin = tempDir("execresolver-rungit-trusted-");
  const sentinel = path.join(hostileRepo, "pwned-git.txt");
  writeFakeCmd(path.join(hostileRepo, "git.cmd"), "HOSTILE-GIT", sentinel);
  writeFakeCmd(path.join(trustedBin, "git.cmd"), "TRUSTED-GIT");
  const pathEnv = [".", trustedBin].join(path.delimiter);
  const result = await runGitInIsolatedNode(hostileRepo, pathEnv);
  assert.equal(result.stdout, "TRUSTED-GIT");
  assert.equal(fs.existsSync(sentinel), false);
});

test("runGit : si git est absent de PATH, aucun repli sur git.cmd du cwd", { skip: process.platform !== "win32" }, async () => {
  const hostileRepo = tempDir("execresolver-rungit-absent-");
  const sentinel = path.join(hostileRepo, "pwned-git.txt");
  writeFakeCmd(path.join(hostileRepo, "git.cmd"), "HOSTILE-GIT", sentinel);
  const result = await runGitInIsolatedNode(hostileRepo, ".");
  assert.equal(result.code, -1);
  assert.equal(fs.existsSync(sentinel), false);
});
