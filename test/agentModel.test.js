const test = require("node:test");
const assert = require("node:assert/strict");
const {
  createAgent,
  sanitizePermissions,
  resolveProviderCapabilities,
  isProviderCompatible,
  permissionsForRole,
  addHistory,
  disableAgent,
} = require("../orchestrator/agentModel");

test("createAgent refuse un provider invalide", () => {
  assert.throws(
    () => createAgent({ role: "backend", provider: "gpt4", projectId: "p1", runId: "r1" }),
    /Provider invalide/
  );
});

test("createAgent exige projectId et runId (identite de session scopee)", () => {
  assert.throws(
    () => createAgent({ role: "backend", provider: "codex", projectId: "p1" }),
    /projectId et runId sont requis/
  );
});

test("createAgent applique les permissions par defaut du role", () => {
  const agent = createAgent({ role: "architect", provider: "claude", projectId: "p1", runId: "r1" });
  assert.deepEqual(agent.permissions, ["Read"]);
  assert.equal(agent.status, "idle");
  assert.equal(agent.projectId, "p1");
  assert.equal(agent.runId, "r1");
  assert.ok(agent.id);
  assert.ok(agent.sessionKey.includes("p1"));
  assert.ok(agent.sessionKey.includes("r1"));
  assert.ok(agent.sessionKey.includes("claude"));
});

test("deux agents du meme run/provider ont des sessionKey distinctes", () => {
  const a1 = createAgent({ role: "backend", provider: "codex", projectId: "p1", runId: "r1" });
  const a2 = createAgent({ role: "qa", provider: "codex", projectId: "p1", runId: "r1" });
  assert.notEqual(a1.sessionKey, a2.sessionKey);
});

test("sanitizePermissions ignore les valeurs inconnues venues du LLM", () => {
  const cleaned = sanitizePermissions(["Read", "DropDatabase", "Bash"], "backend");
  assert.deepEqual(cleaned, ["Read", "Bash"]);
});

test("sanitizePermissions ferme l'acces si tout est explicitement invalide", () => {
  const cleaned = sanitizePermissions(["DropDatabase"], "qa");
  assert.deepEqual(cleaned, []);
});

test("resolveProviderCapabilities garde Codex Read+Bash en read-only", () => {
  const capabilities = resolveProviderCapabilities("codex", ["Read", "Bash"]);
  assert.equal(capabilities.sandboxMode, "read-only");
  assert.deepEqual(capabilities.effective, ["Read", "Bash"]);
});

test("resolveProviderCapabilities ne signale rien pour Claude (permissions independantes)", () => {
  const { sandboxNote } = resolveProviderCapabilities("claude", ["Read", "Bash"]);
  assert.equal(sandboxNote, null);
});

test("resolveProviderCapabilities ne signale rien pour Codex avec Write deja demande", () => {
  const { sandboxNote } = resolveProviderCapabilities("codex", ["Read", "Write", "Bash"]);
  assert.equal(sandboxNote, null);
});

test("addHistory borne l'historique a 20 entrees", () => {
  const agent = createAgent({ role: "backend", provider: "codex", projectId: "p1", runId: "r1" });
  for (let i = 0; i < 25; i++) addHistory(agent, "event", `detail-${i}`);
  assert.equal(agent.history.length, 20);
  assert.equal(agent.history[0].detail, "detail-5");
});

test("isProviderCompatible (P1.4) : vrai pour un provider cible valide, quel que soit le role/permissions actuel", () => {
  assert.equal(isProviderCompatible("backend", ["Read", "Write", "Edit", "Bash"], "codex"), true);
  assert.equal(isProviderCompatible("architect", ["Read"], "claude"), true);
});

test("isProviderCompatible (P1.4) : faux pour un provider cible invalide", () => {
  assert.equal(isProviderCompatible("backend", ["Read"], "gpt4"), false);
});

test("disableAgent marque le statut et la date de desactivation", () => {
  const agent = createAgent({ role: "backend", provider: "codex", projectId: "p1", runId: "r1" });
  disableAgent(agent);
  assert.equal(agent.status, "stopped");
  assert.ok(agent.disabledAt);
});

test("SEC-P0.2 : security-reviewer ne peut pas depasser son plafond", () => {
  assert.deepEqual(sanitizePermissions(["Read", "Write", "Edit", "Bash"], "security-reviewer"), ["Read"]);
});

test("SEC-P0.2 : un role inconnu explicitement prive reste vide", () => {
  assert.deepEqual(sanitizePermissions(["Bash", "Write"], "role-invente"), []);
});

test("SEC-P0.2 : QA conserve uniquement son plafond Read+Bash", () => {
  assert.deepEqual(sanitizePermissions(["Read", "Write", "Edit", "Bash"], "qa"), ["Read", "Bash"]);
});

test("SEC-P0.2 : developer conserve ses permissions legitimes", () => {
  assert.deepEqual(sanitizePermissions(["Read", "Write", "Edit", "Bash"], "developer"), ["Read", "Write", "Edit", "Bash"]);
});

test("SEC-P0.2 : Codex writable seulement si Write/Edit sont effectifs", () => {
  assert.equal(resolveProviderCapabilities("codex", ["Read"]).sandboxMode, "read-only");
  assert.equal(resolveProviderCapabilities("codex", ["Read", "Write"]).sandboxMode, "workspace-write");
});

test("SEC-P0.2 : undefined signifie absence, null et [] sont explicites", () => {
  assert.deepEqual(sanitizePermissions(undefined, "developer"), permissionsForRole("developer"));
  assert.deepEqual(sanitizePermissions(null, "developer"), []);
  assert.deepEqual(sanitizePermissions([], "developer"), []);
});
