// orchestrator/codexSandboxAudit.js — SEC-P1E : classification PURE du
// sandbox REELLEMENT applique par `codex exec`, compare a celui demande par
// Agent Dashboard (voir agentModel.resolveProviderCapabilities et
// server.js:AGENT_COMMANDS.codex). Aucun IO ici : uniquement du texte deja
// capture pour CE processus (stderr) et, optionnellement, le contenu d'UN
// fichier de session lu par son identifiant EXACT (voir
// sessionIds.findCodexSessionFileById).
//
// Sources retenues (validees en laboratoire SEC-P1E, Codex 0.162.1, voir
// test/fixtures/codex-sandbox/) :
//   1. l'en-tete STRUCTURE que `codex exec` (mode non-JSON, celui d'Agent
//      Dashboard) ecrit sur stderr avant toute sortie du modele :
//        OpenAI Codex v<version>
//        --------
//        ...
//        approval: <politique>
//        sandbox: <mode applique>
//        session id: <uuid>
//        --------
//   2. les lignes de journal STRUCTUREES
//        <horodatage ISO>Z ERROR codex_core::tools::router: ... rejected: blocked by policy ...
//   3. (recoupement optionnel) turn_context.sandbox_policy.type du fichier
//      de session dont l'identifiant correspond EXACTEMENT a l'en-tete.
//
// Jamais une preuve : le texte redige par le modele (stdout, blocs "codex"
// de stderr, reponses JSON), qui peut citer "blocked by policy" ou un mode de
// sandbox librement. Jamais une hypothese favorable : un mode non reconnu,
// un en-tete absent/tronque/ambigu ou des sources contradictoires donnent
// CODEX_SANDBOX_UNVERIFIED, jamais "le sandbox demande a ete applique".
// Aucune fonction ici ne modifie, n'eleve ni ne contourne quoi que ce soit.

const CODES = Object.freeze({
  SETUP_FAILED: "CODEX_SANDBOX_SETUP_FAILED",
  DOWNGRADED: "CODEX_SANDBOX_DOWNGRADED",
  UNVERIFIED: "CODEX_SANDBOX_UNVERIFIED",
  COMMAND_REJECTED: "CODEX_COMMAND_REJECTED",
});

// Seules valeurs reconnues : les valeurs exactes de `codex exec --sandbox`
// (verifiees via `codex exec --help`, 0.162.1). Toute autre forme (suffixe,
// casse differente, nouvelle valeur) -> non reconnue -> UNVERIFIED.
const SANDBOX_STRICTNESS = Object.freeze({ "read-only": 0, "workspace-write": 1, "danger-full-access": 2 });

const HEADER_BANNER = /^OpenAI Codex v(\S+)\s*$/;
const HEADER_SEPARATOR = /^-{4,}\s*$/;
const HEADER_FIELD = /^([a-z][a-z ]*[a-z]):[ \t]?(.*)$/;
const HEADER_MAX_FIELDS = 40;
const SESSION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ROUTER_LINE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z\s+ERROR\s+codex_core::tools::router:\s(.*)$/;
const BLOCKED_BY_POLICY = "rejected: blocked by policy";

function splitLines(text) {
  return typeof text === "string" && text ? text.split(/\r?\n/) : [];
}

function knownSandboxMode(value) {
  return typeof value === "string" && Object.prototype.hasOwnProperty.call(SANDBOX_STRICTNESS, value) ? value : null;
}

// En-tete de `codex exec` : le PREMIER bloc "OpenAI Codex v..." suivi d'un
// separateur, jusqu'au separateur suivant. Il precede toute sortie du modele
// (une mention ulterieure dans le texte du modele n'est donc jamais lue).
function parseCodexExecHeader(stderrText) {
  const lines = splitLines(stderrText);
  const start = lines.findIndex((l) => HEADER_BANNER.test(l));
  if (start < 0 || !HEADER_SEPARATOR.test(lines[start + 1] || "")) {
    return { found: false, reason: "header_missing" };
  }
  const version = HEADER_BANNER.exec(lines[start])[1];
  const fields = {};
  const duplicates = new Set();
  let closed = false;
  for (let i = start + 2; i < lines.length && i < start + 2 + HEADER_MAX_FIELDS; i++) {
    if (HEADER_SEPARATOR.test(lines[i])) {
      closed = true;
      break;
    }
    const m = HEADER_FIELD.exec(lines[i]);
    if (!m) continue;
    const key = m[1];
    if (Object.prototype.hasOwnProperty.call(fields, key)) duplicates.add(key);
    fields[key] = m[2].trim();
  }
  if (!closed) return { found: false, reason: "header_truncated", version };
  const ambiguous = duplicates.has("sandbox") || duplicates.has("session id");
  const sandboxRaw = Object.prototype.hasOwnProperty.call(fields, "sandbox") ? fields.sandbox : null;
  const sessionRaw = fields["session id"] || null;
  return {
    found: true,
    version,
    ambiguous,
    sandboxRaw,
    sandbox: ambiguous ? null : knownSandboxMode(sandboxRaw),
    approval: fields.approval || null,
    sessionId: !ambiguous && sessionRaw && SESSION_ID.test(sessionRaw) ? sessionRaw.toLowerCase() : null,
  };
}

// Refus STRUCTURES uniquement (ligne de journal horodatee du routeur
// d'outils). Le detail est tronque : il sert au diagnostic, jamais a une
// decision.
function parseRouterRejections(stderrText) {
  const rejections = [];
  for (const line of splitLines(stderrText)) {
    const m = ROUTER_LINE.exec(line);
    if (m && m[1].includes(BLOCKED_BY_POLICY)) {
      rejections.push({ kind: "blocked_by_policy", detail: m[1].slice(0, 300) });
    }
  }
  return rejections;
}

// Recoupement : `jsonlText` est le contenu d'UN fichier deja selectionne par
// identifiant exact. On reverifie quand meme l'identifiant de la premiere
// ligne (session_meta) : un fichier dont l'identifiant differe est une
// contradiction, jamais une source acceptee.
function parseSessionTurnContext(jsonlText, expectedSessionId) {
  const lines = splitLines(jsonlText).filter((l) => l.trim());
  if (!lines.length) return { ok: false, reason: "session_unreadable" };
  let meta;
  try {
    meta = JSON.parse(lines[0]);
  } catch {
    return { ok: false, reason: "session_unreadable" };
  }
  const metaId = meta && meta.type === "session_meta" && meta.payload ? meta.payload.id || meta.payload.session_id : null;
  if (!metaId || String(metaId).toLowerCase() !== String(expectedSessionId || "").toLowerCase()) {
    return { ok: false, reason: "session_id_mismatch" };
  }
  for (const line of lines.slice(1)) {
    let entry;
    try {
      entry = JSON.parse(line);
    } catch {
      continue;
    }
    if (entry && entry.type === "turn_context" && entry.payload) {
      const policy = entry.payload.sandbox_policy;
      const raw = policy && typeof policy.type === "string" ? policy.type : null;
      return { ok: true, sandboxRaw: raw, sandbox: knownSandboxMode(raw) };
    }
  }
  return { ok: false, reason: "turn_context_missing" };
}

// requestedMode : le mode demande par Agent Dashboard pour CET appel.
// header/session/rejections : sorties des fonctions ci-dessus (session peut
// etre null : non verifiee). setupRefreshFailed : resultat de la detection
// SANDBOX-P1 existante (server.js:detectSandboxNotWritable).
function classifyCodexSandbox({ provider, requestedMode, header, session = null, rejections = [], setupRefreshFailed = false }) {
  if (provider !== "codex" || !knownSandboxMode(requestedMode)) {
    return { applicable: false, code: null, configFailure: false, verified: false };
  }
  const base = {
    applicable: true,
    requestedMode,
    appliedMode: header && header.found ? header.sandbox : null,
    appliedRaw: header && header.found ? header.sandboxRaw : null,
    codexVersion: header ? header.version || null : null,
    sessionId: header && header.found ? header.sessionId : null,
    sessionCheck: session ? (session.ok ? "match" : session.reason) : "not_checked",
    rejections: Array.isArray(rejections) ? rejections : [],
    reasons: [],
  };
  const result = (code, extra = {}) => ({
    ...base,
    code,
    configFailure: code === CODES.SETUP_FAILED || code === CODES.DOWNGRADED,
    verified: code === null || code === CODES.COMMAND_REJECTED,
    ...extra,
  });

  if (setupRefreshFailed && requestedMode === "workspace-write") return result(CODES.SETUP_FAILED, { reasons: ["setup_refresh_failed"] });
  if (!header || !header.found) return result(CODES.UNVERIFIED, { reasons: [header ? header.reason : "header_missing"] });
  if (header.ambiguous) return result(CODES.UNVERIFIED, { reasons: ["header_ambiguous"] });
  if (!header.sandbox) return result(CODES.UNVERIFIED, { reasons: ["unknown_sandbox_mode"] });
  if (session && (session.reason === "session_id_mismatch" || (session.ok && session.sandbox !== header.sandbox))) {
    return result(CODES.UNVERIFIED, { reasons: ["sources_conflict"] });
  }

  const applied = SANDBOX_STRICTNESS[header.sandbox];
  const requested = SANDBOX_STRICTNESS[requestedMode];
  if (applied < requested) return result(CODES.DOWNGRADED, { reasons: ["applied_stricter_than_requested"] });
  // Plus permissif que demande : jamais presente comme conforme.
  if (applied > requested) return result(CODES.UNVERIFIED, { reasons: ["applied_more_permissive_than_requested"] });
  if (base.rejections.length) return result(CODES.COMMAND_REJECTED, { reasons: ["command_rejected_by_policy"] });
  return result(null);
}

// Mode Equipe : bloque UNIQUEMENT quand les preuves etablissent que
// l'operation demandee n'a pas pu disposer de ses permissions — echec de
// configuration (setup, downgrade), ou verdict de verification pris alors
// que le sandbox est non verifie ET que des commandes ont ete refusees (un
// verdict positif ne doit jamais masquer cela). Une simple absence de
// metadonnees ne bloque jamais.
function teamSandboxBlock(audit, { isVerificationTask } = {}) {
  if (!audit || !audit.applicable) return null;
  if (audit.configFailure) return { code: audit.code };
  if (audit.code === CODES.UNVERIFIED && isVerificationTask && audit.rejections.length) return { code: audit.code };
  return null;
}

module.exports = {
  CODES,
  SANDBOX_STRICTNESS,
  parseCodexExecHeader,
  parseRouterRejections,
  parseSessionTurnContext,
  classifyCodexSandbox,
  teamSandboxBlock,
};
