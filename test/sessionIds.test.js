// Aucun test ici n'invoque reellement `claude` ou `codex` : `probe` et les
// dependances IO de discoverCodexSessionId sont toujours des mocks.
const test = require("node:test");
const assert = require("node:assert/strict");
const {
  detectCapabilities,
  clearCapabilityCache,
  issueClaudeSessionId,
  discoverCodexSessionId,
  verifyClaudeSessionExists,
  verifyCodexSessionExists,
} = require("../orchestrator/sessionIds");

test.beforeEach(() => clearCapabilityCache());

const CLAUDE_HELP_WITH_SESSION_ID = `
-c, --continue                        Continue the most recent conversation
-r, --resume [value]                  Resume a conversation by session ID
--session-id <uuid>                   Use a specific session ID
`;

const CLAUDE_HELP_WITHOUT_SESSION_ID = `
-c, --continue                        Continue the most recent conversation
-r, --resume [value]                  Resume a conversation by session ID
`;

const CODEX_HELP_WITH_SESSION_ID = `
codex exec resume [OPTIONS] [SESSION_ID] [PROMPT]
  [SESSION_ID]  Conversation/session id (UUID) or thread name.
  --last        Resume the most recent recorded session
`;

test("detectCapabilities detecte --session-id/--resume dans l'aide Claude reelle", async () => {
  const probe = async () => ({ code: 0, output: CLAUDE_HELP_WITH_SESSION_ID });
  const caps = await detectCapabilities("claude", probe);
  assert.equal(caps.sessionById, true);
});

test("detectCapabilities retombe sur false si le flag n'existe pas (vieille version)", async () => {
  const probe = async () => ({ code: 0, output: CLAUDE_HELP_WITHOUT_SESSION_ID });
  const caps = await detectCapabilities("claude", probe);
  assert.equal(caps.sessionById, false);
});

test("detectCapabilities detecte SESSION_ID dans l'aide de codex exec resume", async () => {
  const probe = async () => ({ code: 0, output: CODEX_HELP_WITH_SESSION_ID });
  const caps = await detectCapabilities("codex", probe);
  assert.equal(caps.sessionById, true);
});

test("detectCapabilities ne plante pas si la sonde echoue (CLI introuvable)", async () => {
  const probe = async () => {
    throw new Error("commande introuvable");
  };
  const caps = await detectCapabilities("claude", probe);
  assert.equal(caps.sessionById, false);
});

test("detectCapabilities met le resultat en cache : la sonde n'est appelee qu'une fois", async () => {
  let calls = 0;
  const probe = async () => {
    calls++;
    return { code: 0, output: CLAUDE_HELP_WITH_SESSION_ID };
  };
  await detectCapabilities("claude", probe);
  await detectCapabilities("claude", probe);
  await detectCapabilities("claude", probe);
  assert.equal(calls, 1);
});

test("clearCapabilityCache force une nouvelle sonde au prochain appel", async () => {
  let calls = 0;
  const probe = async () => {
    calls++;
    return { code: 0, output: CLAUDE_HELP_WITH_SESSION_ID };
  };
  await detectCapabilities("claude", probe);
  clearCapabilityCache();
  await detectCapabilities("claude", probe);
  assert.equal(calls, 2);
});

test("issueClaudeSessionId renvoie des uuid distincts a chaque appel", () => {
  const a = issueClaudeSessionId();
  const b = issueClaudeSessionId();
  assert.notEqual(a, b);
  assert.match(a, /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i);
});

function metaLine(sessionId, cwd) {
  return JSON.stringify({ type: "session_meta", payload: { session_id: sessionId, cwd } }) + "\n...reste du fichier...";
}

test("discoverCodexSessionId trouve la session dont le cwd correspond exactement au projet", () => {
  const files = {
    "/sessions/a.jsonl": { content: metaLine("id-a", "C:\\projets\\autre"), mtime: 100 },
    "/sessions/b.jsonl": { content: metaLine("id-b", "C:\\projets\\mon-app"), mtime: 200 },
  };
  const found = discoverCodexSessionId("C:\\projets\\mon-app", {
    listSessionFiles: () => Object.keys(files),
    readFile: (f) => files[f].content,
    statFile: (f) => ({ mtimeMs: files[f].mtime }),
  });
  assert.equal(found, "id-b");
});

test("discoverCodexSessionId isole deux projets : ne prend jamais la session d'un autre dossier", () => {
  const files = {
    "/sessions/a.jsonl": { content: metaLine("id-projet-b", "C:\\projets\\projet-b"), mtime: 500 },
  };
  const found = discoverCodexSessionId("C:\\projets\\projet-a", {
    listSessionFiles: () => Object.keys(files),
    readFile: (f) => files[f].content,
    statFile: (f) => ({ mtimeMs: files[f].mtime }),
  });
  assert.equal(found, null);
});

test("discoverCodexSessionId choisit la plus recente parmi plusieurs sessions du meme projet", () => {
  const files = {
    "/sessions/old.jsonl": { content: metaLine("id-old", "C:\\projets\\mon-app"), mtime: 100 },
    "/sessions/new.jsonl": { content: metaLine("id-new", "C:\\projets\\mon-app"), mtime: 300 },
  };
  const found = discoverCodexSessionId("C:\\projets\\mon-app", {
    listSessionFiles: () => Object.keys(files),
    readFile: (f) => files[f].content,
    statFile: (f) => ({ mtimeMs: files[f].mtime }),
  });
  assert.equal(found, "id-new");
});

test("discoverCodexSessionId ignore les fichiers anterieurs a `since`", () => {
  const files = {
    "/sessions/old.jsonl": { content: metaLine("id-old", "C:\\projets\\mon-app"), mtime: 100 },
  };
  const found = discoverCodexSessionId("C:\\projets\\mon-app", {
    since: 200,
    listSessionFiles: () => Object.keys(files),
    readFile: (f) => files[f].content,
    statFile: (f) => ({ mtimeMs: files[f].mtime }),
  });
  assert.equal(found, null);
});

test("discoverCodexSessionId tolere une premiere ligne illisible sans planter", () => {
  const files = {
    "/sessions/bad.jsonl": { content: "pas du json du tout", mtime: 100 },
  };
  const found = discoverCodexSessionId("C:\\projets\\mon-app", {
    listSessionFiles: () => Object.keys(files),
    readFile: (f) => files[f].content,
    statFile: (f) => ({ mtimeMs: files[f].mtime }),
  });
  assert.equal(found, null);
});

// --- Historique des conversations, Etape 2 : verification d'un id PRECIS --
// (jamais une decouverte "le plus recent depuis X") — utilisees uniquement
// au moment d'une reprise explicite, voir orchestrator/teamService.js:
// resumeConversation. Aucun test ici n'invoque reellement claude/codex : les
// dependances IO restent toujours des mocks, meme discipline que ci-dessus.

function claudeSessionLine(sessionId, cwd) {
  return JSON.stringify({ type: "user", sessionId, cwd }) + "\n";
}

test("verifyClaudeSessionExists : fichier <sessionId>.jsonl trouve avec un cwd correspondant -> true", () => {
  const files = {
    "/claude/proj-a/10975d0d-60e7-4a08-b883-40072fd243f8.jsonl":
      `{"type":"ai-title","aiTitle":"x"}\n${claudeSessionLine("10975d0d-60e7-4a08-b883-40072fd243f8", "C:\\\\projets\\\\mon-app")}`,
  };
  const found = verifyClaudeSessionExists("10975d0d-60e7-4a08-b883-40072fd243f8", "C:\\projets\\mon-app", {
    listSessionFiles: () => Object.keys(files),
    readFile: (f) => files[f],
  });
  assert.equal(found, true);
});

test("verifyClaudeSessionExists : le fichier existe mais SON cwd ne correspond jamais au projet demande -> false (isolation)", () => {
  const files = {
    "/claude/proj-a/10975d0d-60e7-4a08-b883-40072fd243f8.jsonl": claudeSessionLine(
      "10975d0d-60e7-4a08-b883-40072fd243f8",
      "C:\\projets\\un-AUTRE-projet"
    ),
  };
  const found = verifyClaudeSessionExists("10975d0d-60e7-4a08-b883-40072fd243f8", "C:\\projets\\mon-app", {
    listSessionFiles: () => Object.keys(files),
    readFile: (f) => files[f],
  });
  assert.equal(found, false);
});

test("verifyClaudeSessionExists : aucun fichier nomme d'apres cet id -> false, jamais une exception", () => {
  const files = {
    "/claude/proj-a/un-autre-id.jsonl": claudeSessionLine("un-autre-id", "C:\\projets\\mon-app"),
  };
  const found = verifyClaudeSessionExists("id-jamais-vu", "C:\\projets\\mon-app", {
    listSessionFiles: () => Object.keys(files),
    readFile: (f) => files[f],
  });
  assert.equal(found, false);
});

test("verifyClaudeSessionExists : sessionId vide/invalide -> false sans jamais parcourir le disque", () => {
  let listCalled = false;
  const found = verifyClaudeSessionExists("", "C:\\projets\\mon-app", {
    listSessionFiles: () => { listCalled = true; return []; },
    readFile: () => "",
  });
  assert.equal(found, false);
  assert.equal(listCalled, false, "aucune raison de parcourir le disque pour un id deja invalide");
});

test("verifyClaudeSessionExists : lecture qui echoue (fichier supprime entre listage et lecture) -> false, jamais une exception", () => {
  const files = { "/claude/proj-a/mon-id.jsonl": "contenu" };
  const found = verifyClaudeSessionExists("mon-id", "C:\\projets\\mon-app", {
    listSessionFiles: () => Object.keys(files),
    readFile: () => { throw new Error("ENOENT"); },
  });
  assert.equal(found, false);
});

test("verifyClaudeSessionExists : tolere des lignes JSON illisibles melangees a la vraie ligne cwd", () => {
  const files = {
    "/claude/proj-a/mon-id.jsonl": `pas du json\n${claudeSessionLine("mon-id", "C:\\projets\\mon-app")}encore pas du json`,
  };
  const found = verifyClaudeSessionExists("mon-id", "C:\\projets\\mon-app", {
    listSessionFiles: () => Object.keys(files),
    readFile: (f) => files[f],
  });
  assert.equal(found, true);
});

test("verifyCodexSessionExists : id et cwd correspondent exactement -> true", () => {
  const files = { "/sessions/a.jsonl": metaLine("id-a", "C:\\projets\\mon-app") };
  const found = verifyCodexSessionExists("id-a", "C:\\projets\\mon-app", {
    listSessionFiles: () => Object.keys(files),
    readFile: (f) => files[f],
  });
  assert.equal(found, true);
});

test("verifyCodexSessionExists : id trouve mais appartenant a un AUTRE projet -> false (isolation)", () => {
  const files = { "/sessions/a.jsonl": metaLine("id-a", "C:\\projets\\un-AUTRE-projet") };
  const found = verifyCodexSessionExists("id-a", "C:\\projets\\mon-app", {
    listSessionFiles: () => Object.keys(files),
    readFile: (f) => files[f],
  });
  assert.equal(found, false);
});

test("verifyCodexSessionExists : id jamais vu -> false", () => {
  const files = { "/sessions/a.jsonl": metaLine("id-different", "C:\\projets\\mon-app") };
  const found = verifyCodexSessionExists("id-jamais-vu", "C:\\projets\\mon-app", {
    listSessionFiles: () => Object.keys(files),
    readFile: (f) => files[f],
  });
  assert.equal(found, false);
});

test("verifyCodexSessionExists : sessionId vide -> false", () => {
  const found = verifyCodexSessionExists("", "C:\\projets\\mon-app", {
    listSessionFiles: () => [],
    readFile: () => "",
  });
  assert.equal(found, false);
});

test("verifyCodexSessionExists : premiere ligne illisible pour certains fichiers n'empeche pas de trouver le bon ailleurs", () => {
  const files = {
    "/sessions/bad.jsonl": "pas du json du tout",
    "/sessions/good.jsonl": metaLine("id-a", "C:\\projets\\mon-app"),
  };
  const found = verifyCodexSessionExists("id-a", "C:\\projets\\mon-app", {
    listSessionFiles: () => Object.keys(files),
    readFile: (f) => files[f],
  });
  assert.equal(found, true);
});

// --- SEC-P1E : CODEX_HOME et recherche par identifiant EXACT --------------------

const sessionIdsP1E = require("../orchestrator/sessionIds");
const pathP1E = require("node:path");
const osP1E = require("node:os");

function withCodexHome(value, fn) {
  const had = Object.prototype.hasOwnProperty.call(process.env, "CODEX_HOME");
  const previous = process.env.CODEX_HOME;
  if (value === undefined) delete process.env.CODEX_HOME;
  else process.env.CODEX_HOME = value;
  try {
    return fn();
  } finally {
    if (had) process.env.CODEX_HOME = previous;
    else delete process.env.CODEX_HOME;
  }
}

test("SEC-P1E codexSessionsDir : CODEX_HOME defini -> <CODEX_HOME>/sessions ; absent ou vide -> ~/.codex/sessions", () => {
  const isolated = pathP1E.resolve("C:\\LAB\\codex-home");
  assert.equal(sessionIdsP1E.codexSessionsDir({ CODEX_HOME: isolated }), pathP1E.join(isolated, "sessions"));
  assert.equal(sessionIdsP1E.codexSessionsDir({ CODEX_HOME: `  ${isolated}  ` }), pathP1E.join(isolated, "sessions"));
  assert.equal(sessionIdsP1E.codexSessionsDir({}), pathP1E.join(osP1E.homedir(), ".codex", "sessions"));
  assert.equal(sessionIdsP1E.codexSessionsDir({ CODEX_HOME: "   " }), pathP1E.join(osP1E.homedir(), ".codex", "sessions"));
});

test("SEC-P1E : discoverCodexSessionId et verifyCodexSessionExists parcourent par defaut le CODEX_HOME effectif, jamais ~/.codex en dur", () => {
  const isolated = pathP1E.resolve("C:\\LAB\\codex-home-defaut");
  const seen = [];
  withCodexHome(isolated, () => {
    discoverCodexSessionId("C:\\projets\\app", { listSessionFiles: (dir) => (seen.push(dir), []) });
    verifyCodexSessionExists("id", "C:\\projets\\app", { listSessionFiles: (dir) => (seen.push(dir), []), readFile: () => "" });
  });
  assert.deepEqual(seen, [pathP1E.join(isolated, "sessions"), pathP1E.join(isolated, "sessions")]);
});

const P1E_ID = "00000000-0000-7000-8000-000000000001";
const P1E_OTHER = "00000000-0000-7000-8000-000000000002";

test("SEC-P1E findCodexSessionFileById : identifiant EXACT dans le nom rollout-*-<id>.jsonl, jamais par date ni approximation", () => {
  const files = [
    "S\\2026\\10\\15\\rollout-2026-10-15T11-29-08-" + P1E_ID + ".jsonl",
    "S\\2026\\10\\15\\rollout-2026-10-15T11-29-27-" + P1E_OTHER + ".jsonl",
    "S\\2026\\10\\15\\rollout-2026-10-15T11-30-00-" + P1E_ID + "0.jsonl",
    "S\\2026\\10\\15\\notes-" + P1E_ID + ".jsonl",
  ];
  const list = () => files;
  assert.equal(sessionIdsP1E.findCodexSessionFileById(P1E_ID, { sessionsDir: "S", listSessionFiles: list }), files[0]);
  assert.equal(sessionIdsP1E.findCodexSessionFileById(P1E_ID.toUpperCase(), { sessionsDir: "S", listSessionFiles: list }), files[0]);
  assert.equal(sessionIdsP1E.findCodexSessionFileById(P1E_OTHER, { sessionsDir: "S", listSessionFiles: list }), files[1]);
});

test("SEC-P1E findCodexSessionFileById : identifiant invalide, absent ou AMBIGU (deux fichiers) -> null, jamais un choix", () => {
  const dup = ["A\\rollout-1-" + P1E_ID + ".jsonl", "B\\rollout-2-" + P1E_ID + ".jsonl"];
  let listed = false;
  const list = () => ((listed = true), dup);
  assert.equal(sessionIdsP1E.findCodexSessionFileById(P1E_ID, { sessionsDir: "S", listSessionFiles: list }), null);
  listed = false;
  for (const bad of ["", null, 42, "../../etc/passwd", "*", "00000000-0000-7000-8000-00000000000"]) {
    assert.equal(sessionIdsP1E.findCodexSessionFileById(bad, { sessionsDir: "S", listSessionFiles: list }), null);
  }
  assert.equal(listed, false, "un identifiant invalide ne declenche jamais de parcours de dossier");
  assert.equal(sessionIdsP1E.findCodexSessionFileById(P1E_OTHER, { sessionsDir: "S", listSessionFiles: () => dup }), null);
});

test("SEC-P1E findCodexSessionFileById : par defaut, parcourt <CODEX_HOME>/sessions", () => {
  const isolated = pathP1E.resolve("C:\\LAB\\codex-home-find");
  let dirSeen = null;
  withCodexHome(isolated, () => sessionIdsP1E.findCodexSessionFileById(P1E_ID, { listSessionFiles: (dir) => ((dirSeen = dir), []) }));
  assert.equal(dirSeen, pathP1E.join(isolated, "sessions"));
});
