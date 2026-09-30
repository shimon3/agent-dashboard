// test/teamServiceConversations.test.js — historique des conversations
// (Etape 1) : orchestrator/teamService.js — createConversation/
// getProjectConversations/getConversation/appendConversationTurn. Meme
// convention que test/teamServiceMilestones.test.js : stateFile ET
// conversationsDir temporaires dedies, jamais le vrai
// ~/.agent-dashboard/*, seedStateFile() pour construire directement
// projects/runs/conversations sans passer par un vrai appel CLI.
//
// `runOnce` est stubbe pour LEVER une exception s'il est jamais appele : les
// quatre operations testees ici ne doivent JAMAIS demarrer d'agent (voir
// l'exigence explicite du plan Etape 1 — reouvrir une conversation affiche
// son transcript sans jamais relancer de CLI).

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");

const { createTeamService } = require("../orchestrator/teamService");
const persistence = require("../orchestrator/persistence");
const decisions = require("../orchestrator/decisions");
const fileLocks = require("../orchestrator/fileLocks");
const conversationStore = require("../orchestrator/conversationStore");
const projectContext = require("../orchestrator/projectContext");

const PROJECT_UNKNOWN = "d".repeat(16);

function tempDir(prefix = "conv-ts-") {
  return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
}

function tempStateFile() {
  return path.join(os.tmpdir(), `conv-ts-state-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.json`);
}

function seedStateFile(overrides = {}) {
  const stateFile = tempStateFile();
  persistence.saveState({ ...persistence.defaultState(), ...overrides }, stateFile);
  return stateFile;
}

function baseDeps(overrides = {}) {
  return {
    getProjectDir: () => overrides.projectDir || tempDir(),
    detectAuthError: () => null,
    checkClaudeAuth: async () => ({ connected: true }),
    checkCodexAuth: async () => ({ connected: true }),
    busy: { claude: false, codex: false },
    stopRequested: { claude: false, codex: false },
    broadcast: () => {},
    logDebug: () => {},
    stateFile: overrides.stateFile || seedStateFile(),
    conversationsDir: overrides.conversationsDir || tempDir("conv-ts-store-"),
    // Etape 2 : jamais le vrai ~/.claude/~/.codex de la machine qui execute
    // la suite (meme principe que conversationsDir ci-dessus).
    claudeSessionsDir: overrides.claudeSessionsDir || tempDir("conv-ts-claude-sessions-"),
    codexSessionsDir: overrides.codexSessionsDir || tempDir("conv-ts-codex-sessions-"),
    dispatcherRetryIntervalMs: 10,
    runOnce: () => {
      throw new Error("runOnce ne doit JAMAIS etre appele par le chemin conversations (Etape 1/2).");
    },
    ...overrides,
  };
}

// Ecrit un VRAI fichier de session Claude minimal, au format reellement
// observe sur une installation (nom de fichier = sessionId.jsonl, au moins
// une ligne JSON portant "cwd") — voir orchestrator/sessionIds.js:
// verifyClaudeSessionExists.
function writeClaudeSessionFile(claudeSessionsDir, sessionId, cwd) {
  const dir = path.join(claudeSessionsDir, "some-encoded-project-folder");
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${sessionId}.jsonl`);
  fs.writeFileSync(file, `${JSON.stringify({ type: "ai-title", aiTitle: "x" })}\n${JSON.stringify({ type: "user", cwd })}\n`, "utf8");
  return file;
}

// Ecrit un VRAI fichier de session Codex minimal, au format reellement
// observe (chemin imbrique par date, premiere ligne "session_meta" avec
// payload.session_id/payload.cwd) — voir sessionIds.js:verifyCodexSessionExists.
function writeCodexSessionFile(codexSessionsDir, sessionId, cwd) {
  const dir = path.join(codexSessionsDir, "2026", "01", "01");
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `rollout-2026-01-01T00-00-00-${sessionId}.jsonl`);
  fs.writeFileSync(file, `${JSON.stringify({ type: "session_meta", payload: { session_id: sessionId, cwd } })}\n`, "utf8");
  return file;
}

function registryProject(displayName = "P") {
  const dir = tempDir();
  const projectId = projectContext.computeProjectId(dir);
  return {
    projectId,
    record: { projectId, path: dir, displayName, firstOpenedAt: "2026-01-01T00:00:00.000Z", lastOpenedAt: "2026-01-01T00:00:00.000Z" },
  };
}

test.beforeEach(() => {
  decisions.clearAll();
  fileLocks.clearAll();
});

// --- Autorite projet (meme garde que getProjectMilestones/getProjectTimeline) ---

test("createConversation : projectId malforme -> INVALID_PROJECT_ID", () => {
  const service = createTeamService(baseDeps({ stateFile: seedStateFile() }));
  service.init();
  assert.throws(() => service.createConversation({ projectId: "pas-un-id", agent: "claude" }), (err) => err.apiCode === "INVALID_PROJECT_ID");
});

test("createConversation : projet bien forme, inconnu partout -> PROJECT_NOT_FOUND", () => {
  const service = createTeamService(baseDeps({ stateFile: seedStateFile() }));
  service.init();
  assert.throws(() => service.createConversation({ projectId: PROJECT_UNKNOWN, agent: "claude" }), (err) => err.apiCode === "PROJECT_NOT_FOUND");
});

test("createConversation : agent invalide -> INVALID_AGENT", () => {
  const { record, projectId } = registryProject();
  const service = createTeamService(baseDeps({ stateFile: seedStateFile({ projects: [record] }) }));
  service.init();
  assert.throws(() => service.createConversation({ projectId, agent: "gpt5" }), (err) => err.apiCode === "INVALID_AGENT");
});

test("getProjectConversations/getConversation : projectId malforme/inconnu -> memes codes", () => {
  const service = createTeamService(baseDeps({ stateFile: seedStateFile() }));
  service.init();
  assert.throws(() => service.getProjectConversations("oups"), (err) => err.apiCode === "INVALID_PROJECT_ID");
  assert.throws(() => service.getProjectConversations(PROJECT_UNKNOWN), (err) => err.apiCode === "PROJECT_NOT_FOUND");
  assert.throws(() => service.getConversation("oups", "x"), (err) => err.apiCode === "INVALID_PROJECT_ID");
  assert.throws(() => service.getConversation(PROJECT_UNKNOWN, "x"), (err) => err.apiCode === "PROJECT_NOT_FOUND");
});

// --- Creation / liste --------------------------------------------------

test("createConversation puis getProjectConversations : la conversation cree apparait, metadonnees seules (jamais turns)", () => {
  const { record, projectId } = registryProject();
  const service = createTeamService(baseDeps({ stateFile: seedStateFile({ projects: [record] }) }));
  service.init();
  const created = service.createConversation({ projectId, agent: "claude" });
  assert.equal(created.projectId, projectId);
  assert.equal(created.agent, "claude");
  assert.equal(created.turnCount, 0);
  assert.equal("turns" in created, false);

  const result = service.getProjectConversations(projectId);
  assert.equal(result.conversations.length, 1);
  assert.equal(result.conversations[0].id, created.id);
  assert.equal("turns" in result.conversations[0], false);
});

test("getProjectConversations : projet connu, zero conversation -> liste vide", () => {
  const { record, projectId } = registryProject();
  const service = createTeamService(baseDeps({ stateFile: seedStateFile({ projects: [record] }) }));
  service.init();
  assert.deepEqual(service.getProjectConversations(projectId), { projectId, conversations: [] });
});

// --- Isolation stricte entre projets ------------------------------------

test("isolation A/B : une conversation creee pour A n'apparait JAMAIS dans la liste de B", () => {
  const a = registryProject("A");
  const b = registryProject("B");
  const service = createTeamService(baseDeps({ stateFile: seedStateFile({ projects: [a.record, b.record] }) }));
  service.init();
  service.createConversation({ projectId: a.projectId, agent: "claude" });

  assert.deepEqual(service.getProjectConversations(b.projectId), { projectId: b.projectId, conversations: [] });
  const resultA = service.getProjectConversations(a.projectId);
  assert.equal(resultA.conversations.length, 1);
});

test("isolation A/B : getConversation refuse un id existant mais demande via le MAUVAIS projectId (CONVERSATION_NOT_FOUND, jamais une fuite)", () => {
  const a = registryProject("A");
  const b = registryProject("B");
  const service = createTeamService(baseDeps({ stateFile: seedStateFile({ projects: [a.record, b.record] }) }));
  service.init();
  const created = service.createConversation({ projectId: a.projectId, agent: "claude" });

  assert.throws(() => service.getConversation(b.projectId, created.id), (err) => err.apiCode === "CONVERSATION_NOT_FOUND");
  const ok = service.getConversation(a.projectId, created.id);
  assert.equal(ok.conversation.id, created.id);
});

// --- Reouverture : jamais de demarrage d'agent, transcript vide au depart --

test("getConversation sur une conversation flambant neuve : transcript vide, {conversation, turns:[]}, jamais d'appel a runOnce", () => {
  const { record, projectId } = registryProject();
  const service = createTeamService(baseDeps({ stateFile: seedStateFile({ projects: [record] }) }));
  service.init();
  const created = service.createConversation({ projectId, agent: "claude" });
  const result = service.getConversation(projectId, created.id);
  assert.deepEqual(result.turns, []);
  assert.equal(result.conversation.id, created.id);
});

test("getConversation : id inconnu -> CONVERSATION_NOT_FOUND", () => {
  const { record, projectId } = registryProject();
  const service = createTeamService(baseDeps({ stateFile: seedStateFile({ projects: [record] }) }));
  service.init();
  assert.throws(() => service.getConversation(projectId, "id-invente"), (err) => err.apiCode === "CONVERSATION_NOT_FOUND");
});

// --- appendConversationTurn : persistance reelle, metadonnees mises a jour --

test("appendConversationTurn : le transcript persiste sur disque est relu integralement par getConversation", () => {
  const { record, projectId } = registryProject();
  const service = createTeamService(baseDeps({ stateFile: seedStateFile({ projects: [record] }) }));
  service.init();
  const created = service.createConversation({ projectId, agent: "claude" });

  const userTurn = { role: "user", text: "Explique-moi ce bug", time: 1000 };
  const agentTurn = { role: "agent", text: "Voici l'explication.", time: 2000 };
  const afterUser = service.appendConversationTurn({ projectId, conversationId: created.id, agent: "claude", turn: userTurn });
  assert.equal(afterUser.turnCount, 1);
  assert.equal(afterUser.title, "Explique-moi ce bug");

  const afterAgent = service.appendConversationTurn({ projectId, conversationId: created.id, agent: "claude", turn: agentTurn });
  assert.equal(afterAgent.turnCount, 2);
  assert.equal(afterAgent.title, "Explique-moi ce bug", "le titre reste celui du premier tour utilisateur");

  const reread = service.getConversation(projectId, created.id);
  assert.deepEqual(reread.turns, [userTurn, agentTurn]);
  assert.equal(reread.conversation.turnCount, 2);
});

test("appendConversationTurn : id de conversation inconnu -> CONVERSATION_NOT_FOUND", () => {
  const { record, projectId } = registryProject();
  const service = createTeamService(baseDeps({ stateFile: seedStateFile({ projects: [record] }) }));
  service.init();
  assert.throws(
    () => service.appendConversationTurn({ projectId, conversationId: "invente", agent: "claude", turn: { role: "user", text: "x", time: 1 } }),
    (err) => err.apiCode === "CONVERSATION_NOT_FOUND"
  );
});

test("appendConversationTurn : agent different de celui de la conversation -> CONVERSATION_AGENT_MISMATCH, transcript jamais touche", () => {
  const { record, projectId } = registryProject();
  const service = createTeamService(baseDeps({ stateFile: seedStateFile({ projects: [record] }) }));
  service.init();
  const created = service.createConversation({ projectId, agent: "claude" });
  assert.throws(
    () => service.appendConversationTurn({ projectId, conversationId: created.id, agent: "codex", turn: { role: "user", text: "x", time: 1 } }),
    (err) => err.apiCode === "CONVERSATION_AGENT_MISMATCH"
  );
  assert.deepEqual(service.getConversation(projectId, created.id).turns, []);
});

test("appendConversationTurn : tour invalide -> INVALID_TURN, transcript inchange", () => {
  const { record, projectId } = registryProject();
  const service = createTeamService(baseDeps({ stateFile: seedStateFile({ projects: [record] }) }));
  service.init();
  const created = service.createConversation({ projectId, agent: "claude" });
  assert.throws(
    () => service.appendConversationTurn({ projectId, conversationId: created.id, agent: "claude", turn: { role: "system", text: "x", time: 1 } }),
    (err) => err.apiCode === "INVALID_TURN"
  );
  assert.equal(service.getConversation(projectId, created.id).conversation.turnCount, 0);
});

// --- Correctif revue Etape 1 (defaut #2) : re-essai idempotent par turn.id ---

test("appendConversationTurn : un turn.id DEJA present dans le transcript est un no-op explicite, jamais un doublon", () => {
  const { record, projectId } = registryProject();
  const service = createTeamService(baseDeps({ stateFile: seedStateFile({ projects: [record] }) }));
  service.init();
  const created = service.createConversation({ projectId, agent: "claude" });
  const turn = { id: "turn-abc", role: "agent", text: "Reponse", time: 2000 };

  const first = service.appendConversationTurn({ projectId, conversationId: created.id, agent: "claude", turn });
  assert.equal(first.turnCount, 1);

  // Re-essai EXACT (meme id, meme contenu) -- simule un clic "Reessayer"
  // apres un echec, ou un double-appel reseau.
  const second = service.appendConversationTurn({ projectId, conversationId: created.id, agent: "claude", turn });
  assert.equal(second.turnCount, 1, "turnCount ne doit JAMAIS augmenter pour un turn.id deja present");
  assert.equal(second.updatedAt, first.updatedAt, "un no-op ne doit meme pas toucher updatedAt");

  const reread = service.getConversation(projectId, created.id);
  assert.deepEqual(reread.turns, [turn], "le transcript ne doit contenir qu'UNE seule copie du tour, jamais un doublon");
});

test("appendConversationTurn : un troisieme essai (id deja present deux fois) reste tout aussi un no-op (idempotence, pas juste une protection au premier re-essai)", () => {
  const { record, projectId } = registryProject();
  const service = createTeamService(baseDeps({ stateFile: seedStateFile({ projects: [record] }) }));
  service.init();
  const created = service.createConversation({ projectId, agent: "claude" });
  const turn = { id: "turn-abc", role: "agent", text: "Reponse", time: 2000 };

  for (let i = 0; i < 3; i++) {
    service.appendConversationTurn({ projectId, conversationId: created.id, agent: "claude", turn });
  }
  assert.deepEqual(service.getConversation(projectId, created.id).turns, [turn]);
});

test("appendConversationTurn : un tour SANS id (le tour utilisateur) n'est jamais concerne par la deduplication -- toujours ajoute", () => {
  const { record, projectId } = registryProject();
  const service = createTeamService(baseDeps({ stateFile: seedStateFile({ projects: [record] }) }));
  service.init();
  const created = service.createConversation({ projectId, agent: "claude" });
  const turnWithoutId = { role: "user", text: "salut", time: 1 };

  service.appendConversationTurn({ projectId, conversationId: created.id, agent: "claude", turn: turnWithoutId });
  service.appendConversationTurn({ projectId, conversationId: created.id, agent: "claude", turn: turnWithoutId });

  assert.equal(
    service.getConversation(projectId, created.id).turns.length,
    2,
    "deux tours sans id, meme contenu, doivent bien etre ajoutes deux fois -- la deduplication ne s'applique QU'a un id explicite"
  );
});

// --- Absence totale de demarrage d'agent --------------------------------
// runOnce (voir baseDeps ci-dessus) leve une exception s'il est jamais
// appele : aucune des assertions ci-dessus n'aurait pu reussir si l'une des
// quatre operations testees avait invoque runOnce en chemin. Test dedie,
// explicite, pour que cette garantie reste visible independamment des autres
// scenarios meme si l'un d'eux change plus tard.
test("aucune operation conversations (create/list/get/append) n'appelle jamais runOnce", () => {
  const { record, projectId } = registryProject();
  const service = createTeamService(baseDeps({ stateFile: seedStateFile({ projects: [record] }) }));
  service.init();
  assert.doesNotThrow(() => {
    const c = service.createConversation({ projectId, agent: "codex" });
    service.getProjectConversations(projectId);
    service.getConversation(projectId, c.id);
    service.appendConversationTurn({ projectId, conversationId: c.id, agent: "codex", turn: { role: "user", text: "salut", time: 1 } });
    service.getConversation(projectId, c.id);
  });
});

// --- Restart/persistence (vraie I/O disque) -----------------------------

test("restart/persistence : une instance FRAICHE (meme stateFile, meme conversationsDir) relit la conversation et son transcript depuis le disque", () => {
  const { record, projectId } = registryProject();
  const stateFile = seedStateFile({ projects: [record] });
  const conversationsDir = tempDir("conv-ts-store-");

  const serviceA = createTeamService(baseDeps({ stateFile, conversationsDir }));
  serviceA.init();
  const created = serviceA.createConversation({ projectId, agent: "claude" });
  serviceA.appendConversationTurn({ projectId, conversationId: created.id, agent: "claude", turn: { role: "user", text: "Premier message", time: 1000 } });
  serviceA.appendConversationTurn({ projectId, conversationId: created.id, agent: "claude", turn: { role: "agent", text: "Reponse", time: 2000 } });

  // Instance de lecture totalement FRAICHE, depuis les VRAIS fichiers sur disque.
  const serviceB = createTeamService(baseDeps({ stateFile, conversationsDir }));
  serviceB.init();
  const reread = serviceB.getConversation(projectId, created.id);
  assert.equal(reread.conversation.title, "Premier message");
  assert.equal(reread.conversation.turnCount, 2);
  assert.deepEqual(reread.turns, [
    { role: "user", text: "Premier message", time: 1000 },
    { role: "agent", text: "Reponse", time: 2000 },
  ]);

  const list = serviceB.getProjectConversations(projectId);
  assert.equal(list.conversations.length, 1);
  assert.equal(list.conversations[0].id, created.id);
});

test("restart/persistence : le transcript reste sur disque meme si conversationsDir differe (fichier direct via conversationStore)", () => {
  const { record, projectId } = registryProject();
  const conversationsDir = tempDir("conv-ts-store-");
  const stateFile = seedStateFile({ projects: [record] });
  const service = createTeamService(baseDeps({ stateFile, conversationsDir }));
  service.init();
  const created = service.createConversation({ projectId, agent: "claude" });
  service.appendConversationTurn({ projectId, conversationId: created.id, agent: "claude", turn: { role: "user", text: "x", time: 1 } });

  const file = conversationStore.conversationFilePath(conversationsDir, projectId, created.id);
  assert.ok(fs.existsSync(file), "le fichier transcript doit exister physiquement dans conversationsDir");
  const raw = JSON.parse(fs.readFileSync(file, "utf8"));
  assert.deepEqual(raw.turns, [{ role: "user", text: "x", time: 1 }]);
});

// =========================================================================
// Historique des conversations, Etape 2 : association a une session CLI
// verifiable + reprise EXPLICITE uniquement.
// =========================================================================

// --- Assignation a la creation (Claude) / jamais assignee d'avance (Codex) --

test("createConversation (claude) : assigne immediatement un claudeSessionId de forme UUID, jamais un id devine", () => {
  const { record, projectId } = registryProject();
  const service = createTeamService(baseDeps({ stateFile: seedStateFile({ projects: [record] }) }));
  service.init();
  const created = service.createConversation({ projectId, agent: "claude" });
  assert.match(created.claudeSessionId, /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i);
  assert.equal(created.codexSessionId, null);
});

test("createConversation (codex) : codexSessionId reste null a la creation (Codex n'assigne son id qu'apres coup)", () => {
  const { record, projectId } = registryProject();
  const service = createTeamService(baseDeps({ stateFile: seedStateFile({ projects: [record] }) }));
  service.init();
  const created = service.createConversation({ projectId, agent: "codex" });
  assert.equal(created.codexSessionId, null);
  assert.equal(created.claudeSessionId, null);
});

test("createConversation (claude) : deux conversations recoivent des claudeSessionId DIFFERENTS", () => {
  const { record, projectId } = registryProject();
  const service = createTeamService(baseDeps({ stateFile: seedStateFile({ projects: [record] }) }));
  service.init();
  const a = service.createConversation({ projectId, agent: "claude" });
  const b = service.createConversation({ projectId, agent: "claude" });
  assert.notEqual(a.claudeSessionId, b.claudeSessionId);
});

// --- resumeConversation : refus (validation/etat) -------------------------

test("resumeConversation : projectId malforme -> INVALID_PROJECT_ID", () => {
  const service = createTeamService(baseDeps({ stateFile: seedStateFile() }));
  service.init();
  assert.throws(() => service.resumeConversation({ projectId: "oups", conversationId: "x" }), (err) => err.apiCode === "INVALID_PROJECT_ID");
});

test("resumeConversation : projet inconnu -> PROJECT_NOT_FOUND", () => {
  const service = createTeamService(baseDeps({ stateFile: seedStateFile() }));
  service.init();
  assert.throws(
    () => service.resumeConversation({ projectId: PROJECT_UNKNOWN, conversationId: "x" }),
    (err) => err.apiCode === "PROJECT_NOT_FOUND"
  );
});

test("resumeConversation : conversationId inconnu -> CONVERSATION_NOT_FOUND", () => {
  const { record, projectId } = registryProject();
  const service = createTeamService(baseDeps({ stateFile: seedStateFile({ projects: [record] }) }));
  service.init();
  assert.throws(
    () => service.resumeConversation({ projectId, conversationId: "id-invente" }),
    (err) => err.apiCode === "CONVERSATION_NOT_FOUND"
  );
});

test("resumeConversation : isolation -- une conversation existante demandee via le MAUVAIS projectId -> CONVERSATION_NOT_FOUND, jamais une fuite", () => {
  const a = registryProject("A");
  const b = registryProject("B");
  const service = createTeamService(baseDeps({ stateFile: seedStateFile({ projects: [a.record, b.record] }) }));
  service.init();
  const created = service.createConversation({ projectId: a.projectId, agent: "claude" });
  assert.throws(
    () => service.resumeConversation({ projectId: b.projectId, conversationId: created.id }),
    (err) => err.apiCode === "CONVERSATION_NOT_FOUND"
  );
});

test("resumeConversation : projet connu UNIQUEMENT via runs[] (jamais enregistre) -> PROJECT_PATH_UNKNOWN, jamais un chemin devine", () => {
  const dir = tempDir();
  const projectId = projectContext.computeProjectId(dir);
  const stateFile = seedStateFile({ runs: [{ id: "r1", projectId, status: "done" }] });
  const service = createTeamService(baseDeps({ stateFile }));
  service.init();
  const created = service.createConversation({ projectId, agent: "claude" });
  assert.throws(
    () => service.resumeConversation({ projectId, conversationId: created.id }),
    (err) => err.apiCode === "PROJECT_PATH_UNKNOWN"
  );
});

test("resumeConversation : agent codex, aucun tour envoye -> codexSessionId toujours null -> SESSION_ID_MISSING", () => {
  const { record, projectId } = registryProject();
  const service = createTeamService(baseDeps({ stateFile: seedStateFile({ projects: [record] }) }));
  service.init();
  const created = service.createConversation({ projectId, agent: "codex" });
  assert.throws(
    () => service.resumeConversation({ projectId, conversationId: created.id }),
    (err) => err.apiCode === "SESSION_ID_MISSING"
  );
});

test("resumeConversation : claudeSessionId assigne mais AUCUN fichier de session reel -> SESSION_NOT_VERIFIABLE, jamais une confiance aveugle", () => {
  const { record, projectId } = registryProject();
  const service = createTeamService(baseDeps({ stateFile: seedStateFile({ projects: [record] }) }));
  service.init();
  const created = service.createConversation({ projectId, agent: "claude" });
  assert.ok(created.claudeSessionId, "precondition : un id EST assigne des la creation");
  assert.throws(
    () => service.resumeConversation({ projectId, conversationId: created.id }),
    (err) => err.apiCode === "SESSION_NOT_VERIFIABLE"
  );
});

test("resumeConversation : fichier de session Claude present mais pour un AUTRE cwd -> SESSION_NOT_VERIFIABLE (isolation projet)", () => {
  const { record, projectId } = registryProject();
  const claudeSessionsDir = tempDir("conv-ts-claude-sessions-");
  const service = createTeamService(baseDeps({ stateFile: seedStateFile({ projects: [record] }), claudeSessionsDir }));
  service.init();
  const created = service.createConversation({ projectId, agent: "claude" });
  writeClaudeSessionFile(claudeSessionsDir, created.claudeSessionId, "C:\\un\\autre\\projet\\entierement");
  assert.throws(
    () => service.resumeConversation({ projectId, conversationId: created.id }),
    (err) => err.apiCode === "SESSION_NOT_VERIFIABLE"
  );
});

// --- resumeConversation : succes -------------------------------------------

test("resumeConversation (claude) : fichier de session reel present pour le bon cwd -> succes, jamais d'appel a runOnce", () => {
  const { record, projectId } = registryProject();
  const claudeSessionsDir = tempDir("conv-ts-claude-sessions-");
  const service = createTeamService(baseDeps({ stateFile: seedStateFile({ projects: [record] }), claudeSessionsDir }));
  service.init();
  const created = service.createConversation({ projectId, agent: "claude" });
  writeClaudeSessionFile(claudeSessionsDir, created.claudeSessionId, record.path);

  const result = service.resumeConversation({ projectId, conversationId: created.id });
  assert.equal(result.agent, "claude");
  assert.equal(result.sessionId, created.claudeSessionId);
  assert.equal(result.conversation.id, created.id);
});

test("resumeConversation (codex) : id decouvert puis attache via appendConversationTurn, fichier reel present -> succes", () => {
  const { record, projectId } = registryProject();
  const codexSessionsDir = tempDir("conv-ts-codex-sessions-");
  const service = createTeamService(baseDeps({ stateFile: seedStateFile({ projects: [record] }), codexSessionsDir }));
  service.init();
  const created = service.createConversation({ projectId, agent: "codex" });

  // Simule ce que server.js fait apres le premier tour agent d'une
  // conversation Codex neuve : decouverte externe (sessionIds.discoverCodexSessionId,
  // deja testee independamment dans test/sessionIds.test.js), puis attache
  // via appendConversationTurn -- jamais une deuxieme voie d'ecriture.
  const discovered = "codex-session-decouverte";
  writeCodexSessionFile(codexSessionsDir, discovered, record.path);
  service.appendConversationTurn({
    projectId,
    conversationId: created.id,
    agent: "codex",
    turn: { id: "t1", role: "agent", text: "reponse", time: 1 },
    sessionId: discovered,
  });

  const result = service.resumeConversation({ projectId, conversationId: created.id });
  assert.equal(result.sessionId, discovered);
});

// --- Isolation : reprendre A ne touche jamais B ----------------------------

test("resumeConversation : reprendre A ne modifie/n'affecte JAMAIS les champs de session ou le transcript de B", () => {
  const { record, projectId } = registryProject();
  const claudeSessionsDir = tempDir("conv-ts-claude-sessions-");
  const service = createTeamService(baseDeps({ stateFile: seedStateFile({ projects: [record] }), claudeSessionsDir }));
  service.init();
  const a = service.createConversation({ projectId, agent: "claude" });
  const b = service.createConversation({ projectId, agent: "claude" });
  writeClaudeSessionFile(claudeSessionsDir, a.claudeSessionId, record.path);
  service.appendConversationTurn({ projectId, conversationId: b.id, agent: "claude", turn: { role: "user", text: "message de B", time: 1 } });

  const beforeB = service.getConversation(projectId, b.id);
  service.resumeConversation({ projectId, conversationId: a.id });
  const afterB = service.getConversation(projectId, b.id);

  assert.deepEqual(afterB, beforeB, "B doit rester structurellement identique apres une reprise de A");
});

// --- Persistance apres redemarrage -----------------------------------------

test("restart/persistence : claudeSessionId assigne a la creation survit a une instance FRAICHE", () => {
  const { record, projectId } = registryProject();
  const stateFile = seedStateFile({ projects: [record] });
  const claudeSessionsDir = tempDir("conv-ts-claude-sessions-");

  const serviceA = createTeamService(baseDeps({ stateFile, claudeSessionsDir }));
  serviceA.init();
  const created = serviceA.createConversation({ projectId, agent: "claude" });
  writeClaudeSessionFile(claudeSessionsDir, created.claudeSessionId, record.path);

  const serviceB = createTeamService(baseDeps({ stateFile, claudeSessionsDir }));
  serviceB.init();
  const reread = serviceB.getConversation(projectId, created.id);
  assert.equal(reread.conversation.claudeSessionId, created.claudeSessionId);

  // La reprise elle-meme doit aussi fonctionner depuis l'instance FRAICHE
  // (jamais une verification qui dependrait d'un etat en memoire perdu au
  // redemarrage).
  const resumed = serviceB.resumeConversation({ projectId, conversationId: created.id });
  assert.equal(resumed.sessionId, created.claudeSessionId);
});

test("restart/persistence : codexSessionId decouvert puis attache survit a une instance FRAICHE", () => {
  const { record, projectId } = registryProject();
  const stateFile = seedStateFile({ projects: [record] });
  const codexSessionsDir = tempDir("conv-ts-codex-sessions-");

  const serviceA = createTeamService(baseDeps({ stateFile, codexSessionsDir }));
  serviceA.init();
  const created = serviceA.createConversation({ projectId, agent: "codex" });
  writeCodexSessionFile(codexSessionsDir, "codex-session-persistee", record.path);
  serviceA.appendConversationTurn({
    projectId,
    conversationId: created.id,
    agent: "codex",
    turn: { id: "t1", role: "agent", text: "reponse", time: 1 },
    sessionId: "codex-session-persistee",
  });

  const serviceB = createTeamService(baseDeps({ stateFile, codexSessionsDir }));
  serviceB.init();
  const reread = serviceB.getConversation(projectId, created.id);
  assert.equal(reread.conversation.codexSessionId, "codex-session-persistee");
  const resumed = serviceB.resumeConversation({ projectId, conversationId: created.id });
  assert.equal(resumed.sessionId, "codex-session-persistee");
});
