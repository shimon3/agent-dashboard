// orchestrator/conversations.js — Historique des conversations (Etape 1 du
// plan "conversation history"). Module PUR, meme discipline que
// orchestrator/projectMilestones.js : aucun acces disque, `now` toujours
// injecte par l'appelant. Ne stocke QUE les metadonnees d'une conversation
// (id/projectId/agent/titre/horodatages/turnCount) — le transcript complet
// (turns[]) vit dans un fichier separe, voir orchestrator/conversationStore.js
// (raison : la taille d'un transcript n'a rien a voir avec celle d'un
// enregistrement projectMilestones/decision, voir l'audit de conception).
//
// Categorie de contenu STRICTEMENT DISTINCTE de projectMilestones[] et des
// runtime events de decisions.js : ne partage aucun mecanisme avec eux, n'est
// jamais lu par eventAttribution.js/decisionsRetention.js/getProjectTimeline.

const crypto = require("crypto");

const PROJECT_ID_FORMAT = /^[0-9a-f]{16}$/i;
const AGENTS = new Set(["claude", "codex"]);
const TITLE_MAX_LENGTH = 80;

function isIsoString(value) {
  return typeof value === "string" && !Number.isNaN(Date.parse(value));
}

// Titre derive du premier message utilisateur, jamais invente autrement —
// tronque proprement (jamais au milieu d'un caractere multi-octet, String
// slice de JS travaille deja en unites UTF-16, suffisant ici) et les sauts de
// ligne sont collapses en espace pour rester lisible sur une seule ligne
// d'UI (meme traitement que escapeMarkdownCell dans
// scripts/renderProjectTimelineMarkdown.js pour une raison similaire).
function deriveTitle(text) {
  const collapsed = String(text).replace(/\s+/g, " ").trim();
  if (!collapsed) return null;
  return collapsed.length > TITLE_MAX_LENGTH ? `${collapsed.slice(0, TITLE_MAX_LENGTH - 1)}…` : collapsed;
}

// Valide la FORME COMPLETE d'un enregistrement conversations[] deja construit
// — utilise en defense en profondeur a la lecture (fichier d'etat modifie a
// la main), meme role que projectMilestones.validateMilestone.
function validateConversation(candidate) {
  if (!candidate || typeof candidate !== "object" || Array.isArray(candidate)) {
    return { ok: false, code: "CONVERSATION_NOT_AN_OBJECT", message: "Une conversation doit etre un objet." };
  }
  if (typeof candidate.id !== "string" || !candidate.id) {
    return { ok: false, code: "CONVERSATION_FIELD_REQUIRED", message: "Champ requis manquant ou vide : id." };
  }
  if (typeof candidate.projectId !== "string" || !PROJECT_ID_FORMAT.test(candidate.projectId)) {
    return { ok: false, code: "CONVERSATION_INVALID_PROJECT_ID", message: "projectId doit etre 16 caracteres hexadecimaux." };
  }
  if (!AGENTS.has(candidate.agent)) {
    return { ok: false, code: "CONVERSATION_INVALID_AGENT", message: `agent doit etre l'un de : ${[...AGENTS].join(", ")}.` };
  }
  if (candidate.title !== null && typeof candidate.title !== "string") {
    return { ok: false, code: "CONVERSATION_INVALID_TITLE", message: "title doit etre une chaine ou null." };
  }
  if (!isIsoString(candidate.createdAt)) {
    return { ok: false, code: "CONVERSATION_INVALID_CREATED_AT", message: "createdAt doit etre une chaine ISO valide." };
  }
  if (!isIsoString(candidate.updatedAt)) {
    return { ok: false, code: "CONVERSATION_INVALID_UPDATED_AT", message: "updatedAt doit etre une chaine ISO valide." };
  }
  if (!Number.isInteger(candidate.turnCount) || candidate.turnCount < 0) {
    return { ok: false, code: "CONVERSATION_INVALID_TURN_COUNT", message: "turnCount doit etre un entier >= 0." };
  }
  // Historique des conversations, Etape 2 : identifiant de session CLI
  // associe, ou null tant qu'aucun n'est connu/verifie. Un CHAMP present ET
  // non null n'est JAMAIS pris comme preuve de validite ici — cette fonction
  // ne verifie que la FORME, jamais l'existence reelle sur disque (voir
  // orchestrator/sessionIds.js:verifyClaudeSessionExists/
  // verifyCodexSessionExists, appelees uniquement au moment d'une reprise
  // explicite, jamais ici).
  if (candidate.claudeSessionId !== null && (typeof candidate.claudeSessionId !== "string" || !candidate.claudeSessionId)) {
    return { ok: false, code: "CONVERSATION_INVALID_CLAUDE_SESSION_ID", message: "claudeSessionId doit etre une chaine non vide ou null." };
  }
  if (candidate.codexSessionId !== null && (typeof candidate.codexSessionId !== "string" || !candidate.codexSessionId)) {
    return { ok: false, code: "CONVERSATION_INVALID_CODEX_SESSION_ID", message: "codexSessionId doit etre une chaine non vide ou null." };
  }
  return { ok: true };
}

// Cree une conversation VIDE (turnCount: 0, title: null tant qu'aucun message
// utilisateur n'a encore ete ajoute — voir appendTurnMeta). L'id est
// aleatoire (jamais rejouable, comme projectMilestones.computeManualId) : une
// conversation n'est jamais "reimportee", contrairement a un jalon Timeline.
function createConversation({ projectId, agent }, now) {
  if (typeof projectId !== "string" || !PROJECT_ID_FORMAT.test(projectId)) {
    throw new Error("conversations.createConversation: projectId invalide (16 caracteres hexadecimaux attendus).");
  }
  if (!AGENTS.has(agent)) {
    throw new Error(`conversations.createConversation: agent invalide (${[...AGENTS].join("/")} attendu).`);
  }
  const conversation = {
    id: crypto.randomUUID(),
    projectId,
    agent,
    title: null,
    createdAt: now,
    updatedAt: now,
    turnCount: 0,
    // Etape 2 : jamais assigne ici (module PUR, aucune connaissance des
    // capacites CLI) — voir orchestrator/teamService.js:createConversation,
    // seul endroit qui appelle sessionIds.issueClaudeSessionId() juste apres
    // cet appel pour un agent "claude".
    claudeSessionId: null,
    codexSessionId: null,
  };
  const check = validateConversation(conversation);
  if (!check.ok) throw new Error(`conversations.createConversation: ${check.message}`);
  return conversation;
}

// Rattache (ou remplace) l'identifiant de session CLI d'UNE conversation —
// jamais de mutation en place (nouvel objet, meme discipline que
// appendTurnMeta). `agent` doit correspondre a UN des deux champs connus ;
// un agent invalide est un defaut de l'appelant (jamais tolere en silence,
// meme convention que computeImportedId/createConversation ci-dessus).
function attachSessionId(conversation, agent, sessionId) {
  if (!AGENTS.has(agent)) {
    throw new Error(`conversations.attachSessionId: agent invalide (${[...AGENTS].join("/")} attendu).`);
  }
  if (typeof sessionId !== "string" || !sessionId) {
    throw new Error("conversations.attachSessionId: sessionId doit etre une chaine non vide.");
  }
  return agent === "claude"
    ? { ...conversation, claudeSessionId: sessionId }
    : { ...conversation, codexSessionId: sessionId };
}

// Valide la forme d'UN tour de transcript — meme shape que server.js:chatHistory
// aujourd'hui ({role, text, time}), jamais reinventee : role user/agent,
// text non vide, time un entier (Date.now(), pas une chaine ISO — coherence
// avec le format deja utilise et deja teste par test/chatRoute.test.js).
function validateTurn(turn) {
  if (!turn || typeof turn !== "object" || Array.isArray(turn)) {
    return { ok: false, code: "TURN_NOT_AN_OBJECT", message: "Un tour doit etre un objet." };
  }
  if (turn.role !== "user" && turn.role !== "agent") {
    return { ok: false, code: "TURN_INVALID_ROLE", message: "role doit etre 'user' ou 'agent'." };
  }
  if (typeof turn.text !== "string" || !turn.text) {
    return { ok: false, code: "TURN_INVALID_TEXT", message: "text doit etre une chaine non vide." };
  }
  if (!Number.isInteger(turn.time)) {
    return { ok: false, code: "TURN_INVALID_TIME", message: "time doit etre un entier (Date.now())." };
  }
  return { ok: true };
}

// Renvoie une NOUVELLE conversation (jamais de mutation en place, meme
// discipline que projectMilestones.upsertMilestones) avec updatedAt/turnCount
// mis a jour, et title derive du premier tour "user" rencontre (jamais
// ecrase ensuite : un titre une fois pose reste stable, comme le titre d'une
// discussion classique dans n'importe quel client de chat).
function appendTurnMeta(conversation, turn, now) {
  const next = { ...conversation, updatedAt: now, turnCount: conversation.turnCount + 1 };
  if (next.title === null && turn.role === "user") next.title = deriveTitle(turn.text);
  return next;
}

// Lecture TOLERANTE (comme projectMilestones.filterByProjectId) : une
// conversation deja persistee mais mal formee est ignoree plutot que de
// faire planter tout l'affichage.
function filterByProjectId(conversations, projectId) {
  if (!Array.isArray(conversations)) return [];
  return conversations.filter((c) => c && typeof c === "object" && c.projectId === projectId);
}

// Plus recemment mise a jour d'abord ; tie-break explicite par `id` (ASC)
// quand deux conversations partagent exactement le meme updatedAt — meme
// discipline deterministe que projectMilestones.sortMilestones, jamais un
// repli implicite sur l'ordre physique du tableau.
function sortByUpdatedAtDesc(conversations) {
  if (!Array.isArray(conversations)) return [];
  return conversations.slice().sort((a, b) => {
    const keyA = typeof a.updatedAt === "string" ? a.updatedAt : "";
    const keyB = typeof b.updatedAt === "string" ? b.updatedAt : "";
    if (keyA > keyB) return -1;
    if (keyA < keyB) return 1;
    const idA = typeof a.id === "string" ? a.id : "";
    const idB = typeof b.id === "string" ? b.id : "";
    if (idA < idB) return -1;
    if (idA > idB) return 1;
    return 0;
  });
}

module.exports = {
  PROJECT_ID_FORMAT,
  AGENTS,
  validateConversation,
  validateTurn,
  createConversation,
  appendTurnMeta,
  attachSessionId,
  deriveTitle,
  filterByProjectId,
  sortByUpdatedAtDesc,
};
