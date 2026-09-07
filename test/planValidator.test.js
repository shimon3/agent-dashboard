const test = require("node:test");
const assert = require("node:assert/strict");
const {
  extractJsonObject,
  validateTeamProposal,
  validateReviewVerdict,
  validateTaskResult,
} = require("../orchestrator/planValidator");

const VALID_PROPOSAL = {
  complexity: "complex",
  reason: "Le projet a besoin d'un backend, d'un frontend et d'une revue.",
  agents: [
    { id: "a1", role: "architect", provider: "claude", objective: "Planifier" },
    { id: "a2", role: "backend", provider: "codex", objective: "API + DB" },
  ],
  tasks: [
    { id: "t1", title: "Concevoir le schema", assignedAgentId: "a1", dependencies: [], files: [] },
    { id: "t2", title: "Ecrire l'API", assignedAgentId: "a2", dependencies: ["t1"], files: ["server/api.js"] },
  ],
};

test("extractJsonObject retrouve l'objet englobant (pas un fragment imbrique) via le predicat de forme", () => {
  const noisy = `OpenAI Codex v0.152.1\n--------\n{"other": {"nested": true}}\nblah blah\ntokens used\n3981\n${JSON.stringify(VALID_PROPOSAL)}`;
  const hasComplexity = (o) => o && typeof o === "object" && "complexity" in o;
  const extracted = extractJsonObject(noisy, hasComplexity);
  assert.deepEqual(extracted, VALID_PROPOSAL);
});

test("extractJsonObject renvoie null si aucun JSON n'est exploitable", () => {
  assert.equal(extractJsonObject("juste du texte sans accolades"), null);
});

test("validateTeamProposal accepte une proposition valide", () => {
  const result = validateTeamProposal(JSON.stringify(VALID_PROPOSAL));
  assert.equal(result.ok, true);
  assert.equal(result.value.agents.length, 2);
  assert.equal(result.value.tasks.length, 2);
});

test("validateTeamProposal rejette un provider inconnu", () => {
  const bad = { ...VALID_PROPOSAL, agents: [{ id: "a1", role: "backend", provider: "gpt4" }] };
  const result = validateTeamProposal(JSON.stringify(bad));
  assert.equal(result.ok, false);
  assert.match(result.error, /Provider invalide/);
});

test("validateTeamProposal plafonne le nombre d'agents", () => {
  const many = {
    ...VALID_PROPOSAL,
    agents: Array.from({ length: 6 }, (_, i) => ({ id: `a${i}`, role: "backend", provider: "codex" })),
  };
  const result = validateTeamProposal(JSON.stringify(many), { maxAgents: 5 });
  assert.equal(result.ok, false);
  assert.match(result.error, /Trop d'agents/);
});

test("validateTeamProposal rejette une dependance vers une tache inexistante", () => {
  const bad = {
    ...VALID_PROPOSAL,
    tasks: [{ id: "t1", title: "T1", assignedAgentId: "a1", dependencies: ["fantome"], files: [] }],
  };
  const result = validateTeamProposal(JSON.stringify(bad));
  assert.equal(result.ok, false);
  assert.match(result.error, /inconnue/);
});

test("validateTeamProposal rejette un cycle de dependances", () => {
  const bad = {
    ...VALID_PROPOSAL,
    tasks: [
      { id: "t1", title: "T1", assignedAgentId: "a1", dependencies: ["t2"], files: [] },
      { id: "t2", title: "T2", assignedAgentId: "a2", dependencies: ["t1"], files: [] },
    ],
  };
  const result = validateTeamProposal(JSON.stringify(bad));
  assert.equal(result.ok, false);
  assert.match(result.error, /Cycle/);
});

test("validateTeamProposal rejette un chemin de fichier suspect (path traversal)", () => {
  const bad = {
    ...VALID_PROPOSAL,
    tasks: [{ id: "t1", title: "T1", assignedAgentId: "a1", dependencies: [], files: ["../../etc/passwd"] }],
  };
  const result = validateTeamProposal(JSON.stringify(bad));
  assert.equal(result.ok, false);
  assert.match(result.error, /suspect/);
});

test("validateTeamProposal rejette un chemin de fichier absolu", () => {
  const bad = {
    ...VALID_PROPOSAL,
    tasks: [{ id: "t1", title: "T1", assignedAgentId: "a1", dependencies: [], files: ["C:\\Windows\\System32\\evil.dll"] }],
  };
  const result = validateTeamProposal(JSON.stringify(bad));
  assert.equal(result.ok, false);
  assert.match(result.error, /suspect/);
});

test("validateTeamProposal rejette un fichier revendique par deux agents differents", () => {
  const bad = {
    ...VALID_PROPOSAL,
    tasks: [
      { id: "t1", title: "T1", assignedAgentId: "a1", dependencies: [], files: ["server/api.js"] },
      { id: "t2", title: "T2", assignedAgentId: "a2", dependencies: [], files: ["server/api.js"] },
    ],
  };
  const result = validateTeamProposal(JSON.stringify(bad));
  assert.equal(result.ok, false);
  assert.match(result.error, /revendique par deux agents/);
});

test("validateTeamProposal accepte que le MEME agent reutilise un fichier sur deux de ses taches", () => {
  const ok = {
    ...VALID_PROPOSAL,
    tasks: [
      { id: "t1", title: "T1", assignedAgentId: "a1", dependencies: [], files: ["server/api.js"] },
      { id: "t2", title: "T2", assignedAgentId: "a1", dependencies: ["t1"], files: ["server/api.js"] },
    ],
  };
  const result = validateTeamProposal(JSON.stringify(ok));
  assert.equal(result.ok, true);
});

test("validateTeamProposal rejette assignedAgentId qui ne reference aucun agent propose", () => {
  const bad = {
    ...VALID_PROPOSAL,
    tasks: [{ id: "t1", title: "T1", assignedAgentId: "fantome", dependencies: [], files: [] }],
  };
  const result = validateTeamProposal(JSON.stringify(bad));
  assert.equal(result.ok, false);
  assert.match(result.error, /assignedAgentId invalide/);
});

test("validateTeamProposal normalise un role alias (generalist) vers developer QUAND sa tache doit ecrire", () => {
  const proposal = {
    complexity: "simple",
    agents: [{ id: "a1", role: "generalist", provider: "claude" }],
    tasks: [{ id: "t1", title: "Creer un fichier", assignedAgentId: "a1", dependencies: [], files: ["out.txt"] }],
  };
  const result = validateTeamProposal(JSON.stringify(proposal));
  assert.equal(result.ok, true);
  assert.equal(result.value.agents[0].role, "developer");
  assert.ok(result.value.agents[0].permissions.includes("Write"));
});

test("validateTeamProposal NE normalise PAS generalist si aucune de ses taches n'ecrit (reste Read seul)", () => {
  const proposal = {
    complexity: "simple",
    agents: [{ id: "a1", role: "generalist", provider: "claude" }],
    tasks: [{ id: "t1", title: "Analyser le code existant", assignedAgentId: "a1", dependencies: [], files: [] }],
  };
  const result = validateTeamProposal(JSON.stringify(proposal));
  assert.equal(result.ok, true);
  assert.equal(result.value.agents[0].role, "generalist"); // pas promu, pas de besoin d'ecriture
  assert.deepEqual(result.value.agents[0].permissions, ["Read"]);
});

test("validateTeamProposal ne rend jamais un role specialise inconnu automatiquement writable", () => {
  const proposal = {
    complexity: "simple",
    agents: [{ id: "a1", role: "postgresql-specialist", provider: "codex" }],
    tasks: [{ id: "t1", title: "Migrer le schema", assignedAgentId: "a1", dependencies: [], files: ["schema.sql"] }],
  };
  const result = validateTeamProposal(JSON.stringify(proposal));
  assert.equal(result.ok, true);
  assert.equal(result.value.agents[0].role, "postgresql-specialist"); // pas un alias connu : jamais promu
  assert.deepEqual(result.value.agents[0].permissions, ["Read"]);
});

test("validateTeamProposal accepte un taskType explicite valide (verify) et le preserve", () => {
  const proposal = {
    ...VALID_PROPOSAL,
    tasks: [{ id: "t1", title: "Verifie le build", assignedAgentId: "a1", taskType: "verify", dependencies: [], files: [] }],
  };
  const result = validateTeamProposal(JSON.stringify(proposal));
  assert.equal(result.ok, true);
  assert.equal(result.value.tasks[0].taskType, "verify");
});

test("validateTeamProposal rejette un taskType explicite qui n'est pas une valeur reconnue", () => {
  const proposal = {
    ...VALID_PROPOSAL,
    tasks: [{ id: "t1", title: "T1", assignedAgentId: "a1", taskType: "delete", dependencies: [], files: [] }],
  };
  const result = validateTeamProposal(JSON.stringify(proposal));
  assert.equal(result.ok, false);
  assert.match(result.error, /taskType invalide/);
});

test("validateTeamProposal accepte l'absence de taskType (plan ancien) : reste null, sans erreur", () => {
  const proposal = {
    ...VALID_PROPOSAL,
    tasks: [{ id: "t1", title: "T1", assignedAgentId: "a1", dependencies: [], files: [] }],
  };
  const result = validateTeamProposal(JSON.stringify(proposal));
  assert.equal(result.ok, true);
  assert.equal(result.value.tasks[0].taskType, null); // le repli est applique plus tard, a la creation reelle
});

test("validateTeamProposal renvoie une erreur si aucun JSON n'est trouve", () => {
  const result = validateTeamProposal("le LLM a juste raconte sa vie sans JSON");
  assert.equal(result.ok, false);
});

test("validateTaskResult extrait un verdict structure valide, meme noye dans du texte libre", () => {
  const output = [
    "Voici mon analyse detaillee du build...",
    "Plusieurs choses semblent correctes mais j'ai trouve un probleme.",
    '{"taskResult":{"verdict":"failed","summary":"Le build echoue sur une erreur de syntaxe.","checks":[{"label":"build","passed":false}]}}',
  ].join("\n");
  const result = validateTaskResult(output);
  assert.equal(result.ok, true);
  assert.equal(result.value.verdict, "failed");
  assert.equal(result.value.summary, "Le build echoue sur une erreur de syntaxe.");
  assert.equal(result.value.checks.length, 1);
});

test("validateTaskResult ignore un mot 'failed' dans le texte libre si le verdict structure est 'passed'", () => {
  const output = [
    "J'ai corrige un bug qui provoquait un failed sur l'ancienne version.",
    '{"taskResult":{"verdict":"passed","summary":"Tout est en ordre maintenant.","checks":[]}}',
  ].join("\n");
  const result = validateTaskResult(output);
  assert.equal(result.ok, true);
  assert.equal(result.value.verdict, "passed"); // jamais une recherche naive de mots dans le texte
});

test("validateTaskResult rejette un verdict qui n'est pas dans l'enum", () => {
  const result = validateTaskResult('{"taskResult":{"verdict":"maybe","summary":"..."}}');
  assert.equal(result.ok, false);
});

test("validateTaskResult echoue sans bloc taskResult exploitable", () => {
  assert.equal(validateTaskResult("Tout va bien, succes total !").ok, false);
  assert.equal(validateTaskResult('{"other":"objet sans rapport"}').ok, false);
  assert.equal(validateTaskResult("{ pas du json valide du tout").ok, false);
});

test("validateReviewVerdict accepte approved/changes_requested et rejette le reste", () => {
  assert.equal(validateReviewVerdict('{"verdict":"approved","comments":"ok"}').ok, true);
  assert.equal(validateReviewVerdict('{"verdict":"changes_requested"}').ok, true);
  assert.equal(validateReviewVerdict('{"verdict":"maybe"}').ok, false);
  assert.equal(validateReviewVerdict("pas de json").ok, false);
});
