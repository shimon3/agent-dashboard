// Aucun test ici n'invoque reellement `claude` ou `codex` : `probe` et les
// dependances IO de discoverCodexSessionId sont toujours des mocks.
const test = require("node:test");
const assert = require("node:assert/strict");
const {
  detectCapabilities,
  clearCapabilityCache,
  issueClaudeSessionId,
  discoverCodexSessionId,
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
