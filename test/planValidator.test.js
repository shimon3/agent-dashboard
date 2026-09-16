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

test("SEC-P0.2 : le planner ne peut pas depasser le plafond security-reviewer", () => {
  const proposal = {
    complexity: "simple",
    agents: [{ id: "a1", role: "security-reviewer", provider: "claude", permissions: ["Read", "Write", "Edit", "Bash"] }],
    tasks: [{ id: "t1", title: "Revue", assignedAgentId: "a1", dependencies: [], files: [] }],
  };
  const result = validateTeamProposal(JSON.stringify(proposal));
  assert.equal(result.ok, true);
  assert.deepEqual(result.value.agents[0].permissions, ["Read"]);
});

test("SEC-P0.2 : un role inconnu explicite sans permission effective est vide", () => {
  const proposal = {
    complexity: "simple",
    agents: [{ id: "a1", role: "invented-role", provider: "codex", permissions: ["Bash", "Write"] }],
    tasks: [{ id: "t1", title: "Analyse", assignedAgentId: "a1", dependencies: [], files: [] }],
  };
  const result = validateTeamProposal(JSON.stringify(proposal));
  assert.equal(result.ok, true);
  assert.deepEqual(result.value.agents[0].permissions, []);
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

test("validateTaskResult accepte et preserve un tableau issues[] valide", () => {
  const raw = JSON.stringify({
    taskResult: {
      verdict: "failed",
      summary: "2 problemes d'integration detectes.",
      issues: [
        {
          id: "issue-1",
          severity: "high",
          category: "integration",
          description: "Frontend sends description but backend requires label",
          files: ["public/js/app.js", "routes/expenses.js"],
        },
      ],
      checks: [],
    },
  });
  const result = validateTaskResult(raw);
  assert.equal(result.ok, true);
  assert.equal(result.value.issues.length, 1);
  assert.equal(result.value.issues[0].id, "issue-1");
  assert.equal(result.value.issues[0].severity, "high");
  assert.deepEqual(result.value.issues[0].files, ["public/js/app.js", "routes/expenses.js"]);
});

test("validateTaskResult rejette TOUT le bloc si une issue contient un chemin suspect", () => {
  const raw = JSON.stringify({
    taskResult: {
      verdict: "failed",
      issues: [{ id: "issue-1", description: "probleme", files: ["../../etc/passwd"] }],
    },
  });
  const result = validateTaskResult(raw);
  assert.equal(result.ok, false);
  assert.match(result.error, /suspect/);
});

test("validateTaskResult reste retro-compatible : issues absent => liste vide, pas d'erreur", () => {
  const result = validateTaskResult('{"taskResult":{"verdict":"failed","summary":"echec, sans issues structurees."}}');
  assert.equal(result.ok, true);
  assert.deepEqual(result.value.issues, []);
});

test("validateTaskResult retombe sur severity=medium et category=general si absents/invalides", () => {
  const raw = JSON.stringify({
    taskResult: { verdict: "failed", issues: [{ id: "i1", description: "probleme", severity: "n-importe-quoi" }] },
  });
  const result = validateTaskResult(raw);
  assert.equal(result.ok, true);
  assert.equal(result.value.issues[0].severity, "medium");
  assert.equal(result.value.issues[0].category, "general");
});

// --- QA Guard 2 : acceptanceCriteria (plan) / criterionResults (taskResult) ---

test("validateTeamProposal accepte et preserve acceptanceCriteria[] valide sur une tache", () => {
  const proposal = {
    ...VALID_PROPOSAL,
    tasks: [
      ...VALID_PROPOSAL.tasks,
      {
        id: "t3",
        title: "QA finale",
        assignedAgentId: "a1",
        dependencies: ["t2"],
        files: [],
        taskType: "verify",
        acceptanceCriteria: [
          { id: "ac-1", description: "Backend REST /api/tasks works" },
          { id: "ac-5", description: "Frontend accessible through application server" },
        ],
      },
    ],
  };
  const result = validateTeamProposal(JSON.stringify(proposal));
  assert.equal(result.ok, true);
  const qaTask = result.value.tasks.find((t) => t.id === "t3");
  assert.equal(qaTask.acceptanceCriteria.length, 2);
  assert.equal(qaTask.acceptanceCriteria[0].id, "ac-1");
  assert.equal(qaTask.acceptanceCriteria[1].description, "Frontend accessible through application server");
});

test("validateTeamProposal reste retro-compatible : acceptanceCriteria absent => liste vide, pas d'erreur", () => {
  const result = validateTeamProposal(JSON.stringify(VALID_PROPOSAL));
  assert.equal(result.ok, true);
  for (const t of result.value.tasks) assert.deepEqual(t.acceptanceCriteria, []);
});

test("validateTeamProposal rejette un id d'acceptance criterion duplique", () => {
  const proposal = {
    ...VALID_PROPOSAL,
    tasks: [
      {
        ...VALID_PROPOSAL.tasks[0],
        acceptanceCriteria: [
          { id: "ac-1", description: "premier" },
          { id: "ac-1", description: "duplique" },
        ],
      },
      VALID_PROPOSAL.tasks[1],
    ],
  };
  const result = validateTeamProposal(JSON.stringify(proposal));
  assert.equal(result.ok, false);
  assert.match(result.error, /duplique/);
});

test("validateTeamProposal rejette un acceptance criterion sans description", () => {
  const proposal = {
    ...VALID_PROPOSAL,
    tasks: [
      { ...VALID_PROPOSAL.tasks[0], acceptanceCriteria: [{ id: "ac-1" }] },
      VALID_PROPOSAL.tasks[1],
    ],
  };
  const result = validateTeamProposal(JSON.stringify(proposal));
  assert.equal(result.ok, false);
  assert.match(result.error, /description manquante/);
});

test("validateTaskResult accepte et preserve criterionResults[] valide", () => {
  const raw = JSON.stringify({
    taskResult: {
      verdict: "failed",
      criterionResults: [
        { criterionId: "ac-1", status: "passed", details: "GET /api/tasks returned 200" },
        { criterionId: "ac-5", status: "failed", details: "GET / returned 404" },
      ],
    },
  });
  const result = validateTaskResult(raw);
  assert.equal(result.ok, true);
  assert.equal(result.value.criterionResults.length, 2);
  assert.equal(result.value.criterionResults[1].status, "failed");
});

test("validateTaskResult reste retro-compatible : criterionResults absent => liste vide, pas d'erreur", () => {
  const result = validateTaskResult('{"taskResult":{"verdict":"passed","summary":"ok."}}');
  assert.equal(result.ok, true);
  assert.deepEqual(result.value.criterionResults, []);
});

test("validateTaskResult rejette TOUT le bloc si un criterionResult a un criterionId duplique", () => {
  const raw = JSON.stringify({
    taskResult: {
      verdict: "passed",
      criterionResults: [
        { criterionId: "ac-1", status: "passed" },
        { criterionId: "ac-1", status: "failed" },
      ],
    },
  });
  const result = validateTaskResult(raw);
  assert.equal(result.ok, false);
  assert.match(result.error, /duplique/);
});

test("validateTaskResult rejette TOUT le bloc si un criterionResult a un status hors enum", () => {
  const raw = JSON.stringify({
    taskResult: { verdict: "passed", criterionResults: [{ criterionId: "ac-1", status: "maybe" }] },
  });
  const result = validateTaskResult(raw);
  assert.equal(result.ok, false);
  assert.match(result.error, /status invalide/);
});

test("validateReviewVerdict accepte approved/changes_requested et rejette le reste", () => {
  assert.equal(validateReviewVerdict('{"verdict":"approved","comments":"ok"}').ok, true);
  assert.equal(validateReviewVerdict('{"verdict":"changes_requested"}').ok, true);
  assert.equal(validateReviewVerdict('{"verdict":"maybe"}').ok, false);
  assert.equal(validateReviewVerdict("pas de json").ok, false);
});
