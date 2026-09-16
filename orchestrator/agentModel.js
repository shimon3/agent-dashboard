// orchestrator/agentModel.js — modele Agent, separe du provider (voir plan
// C:\Users\samue\.claude\plans\magical-wobbling-cray.md). Un agent est un
// role logique ("Backend Developer", "Security Reviewer"...) qui utilise un
// provider CLI (claude ou codex) ; plusieurs agents peuvent partager le meme
// provider (voir dispatcher.js pour la concurrence reelle des processus).

const crypto = require("crypto");

const PROVIDERS = ["claude", "codex"];

const ALL_PERMISSIONS = ["Read", "Write", "Edit", "Bash"];

// Permissions par defaut par role : jamais Bash+Write pour tout le monde.
// Un role invente par le LLM et non reconnu retombe sur le plus restrictif.
const DEFAULT_PERMISSIONS = ["Read"];
const ROLE_PERMISSIONS = {
  architect: ["Read"],
  "security-reviewer": ["Read"],
  reviewer: ["Read"],
  backend: ["Read", "Write", "Edit", "Bash"],
  frontend: ["Read", "Write", "Edit", "Bash"],
  developer: ["Read", "Write", "Edit", "Bash"],
  devops: ["Read", "Write", "Edit", "Bash"],
  qa: ["Read", "Bash"],
};

const AGENT_STATUSES = ["idle", "working", "waiting", "paused", "stopped", "done", "error"];

const MAX_HISTORY = 20;

// Alias connus vers un role SUPPORTE (jamais l'inverse) : un planificateur
// LLM invente parfois un nom de role generique ("generalist",
// "software-engineer"...) au lieu d'un des roles suggeres dans le prompt.
// Sans normalisation, ce nom tombe dans le trou "role inconnu" et retombe
// silencieusement sur Read seul (securite de dernier recours) — meme quand
// la tache associee a clairement besoin d'ecrire. La normalisation ne
// s'applique QUE quand l'appelant confirme que le besoin d'ecriture est
// reel (voir planValidator.validateTeamProposal) ; sans cette confirmation,
// le role reste tel quel et retombe donc sur Read, comme avant. Un role
// vraiment specialise et inconnu (ex: "postgresql-specialist") n'est PAS
// dans cette liste et n'est donc jamais rendu automatiquement writable.
const ROLE_ALIASES = {
  generalist: "developer",
  "general-purpose": "developer",
  "software-engineer": "developer",
  "software engineer": "developer",
  engineer: "developer",
  programmer: "developer",
  coder: "developer",
  implementer: "developer",
};

function isValidProvider(provider) {
  return PROVIDERS.includes(provider);
}

// Renvoie le role canonique correspondant a un alias connu, ou le role
// fourni tel quel si ce n'est pas un alias reconnu.
function resolveRoleAlias(role) {
  if (typeof role !== "string" || !role.trim()) return role;
  return ROLE_ALIASES[role.trim().toLowerCase()] || role;
}

function permissionsForRole(role) {
  return ROLE_PERMISSIONS[role] || DEFAULT_PERMISSIONS;
}

// Ne fait jamais confiance a une liste de permissions venue du LLM : ne garde
// que les valeurs reconnues, et retombe sur les permissions par defaut du
// role si la liste fournie est vide ou entierement invalide.
function sanitizePermissions(requested, role) {
  const ceiling = permissionsForRole(role);
  if (requested === undefined) return [...ceiling];
  if (!Array.isArray(requested)) return [];
  const cleaned = requested.filter((p) => ALL_PERMISSIONS.includes(p));
  return cleaned.filter((p) => ceiling.includes(p));
}

// Codex n'expose que 2 niveaux de sandbox (read-only / workspace-write), pas
// une permission par outil comme Claude (--allowedTools). Un role "Read,Bash"
// (ex: QA qui lance des tests sans etre cense ecrire) bascule quand meme en
// workspace-write des que Bash est demande, car les commandes de test/build
// ecrivent souvent des artefacts (cache, coverage) meme sans intention
// d'edition — c'est une limite reelle du CLI, pas une permission qu'on
// accorderait en plus de notre propre initiative. L'UI (voir app.js) doit
// afficher cette note plutot que de pretendre que "Read+Bash uniquement" est
// applique tel quel pour Codex.
function resolveProviderCapabilities(provider, permissions) {
  const effective = Array.isArray(permissions)
    ? [...new Set(permissions.filter((p) => ALL_PERMISSIONS.includes(p)))]
    : [];
  if (provider === "codex") {
    const needsWrite = effective.includes("Write") || effective.includes("Edit");
    return {
      effective,
      sandboxMode: needsWrite ? "workspace-write" : "read-only",
      sandboxNote: null,
    };
  }
  if (provider === "claude") return { effective, sandboxMode: null, sandboxNote: null };
  return { effective, sandboxMode: null, sandboxNote: null, compatible: false };
}

// P1.4 (failover) : les permissions viennent du ROLE, jamais du provider
// (voir ROLE_PERMISSIONS ci-dessus) — aujourd'hui aucune combinaison
// role/permissions n'est donc reellement incompatible avec un provider
// donne, juste une nuance de bac a sable (resolveProviderCapabilities,
// deja geree ailleurs, jamais bloquante). Cette fonction existe comme point
// d'extension nomme pour un futur role qui exigerait une capacite propre a
// un seul provider — pas parce qu'un tel cas existe deja.
function isProviderCompatible(role, permissions, targetProvider) {
  if (!isValidProvider(targetProvider)) return false;
  const ceiling = permissionsForRole(role);
  const effective = sanitizePermissions(permissions, role).filter((p) => ceiling.includes(p));
  const capabilities = resolveProviderCapabilities(targetProvider, effective);
  return capabilities.compatible !== false;
}

function createAgent({ name, role, provider, objective, permissions, projectId, runId, parentAgentId = null }) {
  if (!isValidProvider(provider)) {
    throw new Error(`Provider invalide: ${provider}`);
  }
  if (!role || typeof role !== "string") {
    throw new Error("Le role de l'agent est requis.");
  }
  if (!projectId || !runId) {
    throw new Error("projectId et runId sont requis : l'identite de session d'un agent en depend.");
  }
  return {
    id: crypto.randomUUID(),
    name: name || role,
    role,
    provider,
    objective: objective || "",
    permissions: sanitizePermissions(permissions, role),
    status: "idle",
    currentTaskId: null,
    parentAgentId,
    projectId,
    runId,
    // sessionKey identifie de facon unique la lignee de session CLI de cet
    // agent (voir sessionIds.js, M2) : deux runs ou deux projets ne doivent
    // jamais pouvoir reprendre la meme session par accident.
    sessionKey: `${projectId}::${runId}::${provider}::${crypto.randomUUID()}`,
    sessionId: null,
    sessionStarted: false,
    createdAt: new Date().toISOString(),
    disabledAt: null,
    history: [],
  };
}

function addHistory(agent, event, detail) {
  agent.history.push({ time: Date.now(), event, detail: detail || "" });
  if (agent.history.length > MAX_HISTORY) agent.history.shift();
  return agent;
}

function disableAgent(agent) {
  agent.status = "stopped";
  agent.disabledAt = new Date().toISOString();
  return agent;
}

module.exports = {
  PROVIDERS,
  ALL_PERMISSIONS,
  ROLE_PERMISSIONS,
  ROLE_ALIASES,
  AGENT_STATUSES,
  isValidProvider,
  resolveRoleAlias,
  permissionsForRole,
  sanitizePermissions,
  resolveProviderCapabilities,
  isProviderCompatible,
  createAgent,
  addHistory,
  disableAgent,
};
