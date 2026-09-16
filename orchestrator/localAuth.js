const crypto = require("crypto");

const SESSION_COOKIE = "agent_dashboard_session";
const SESSION_TTL_MS = 8 * 60 * 60 * 1000;
const BOOTSTRAP_TTL_MS = 5 * 60 * 1000;
const MAX_BOOTSTRAP_ATTEMPTS = 5;

function safeEqualText(a, b) {
  const left = Buffer.from(String(a));
  const right = Buffer.from(String(b));
  return left.length === right.length && crypto.timingSafeEqual(left, right);
}

function parseCookies(header) {
  const result = Object.create(null);
  if (typeof header !== "string") return result;
  for (const part of header.split(";")) {
    const index = part.indexOf("=");
    if (index < 0) continue;
    const key = part.slice(0, index).trim();
    const value = part.slice(index + 1).trim();
    if (key) result[key] = decodeURIComponent(value);
  }
  return result;
}

function serializeSessionCookie(sessionId, maxAgeSeconds = Math.floor(SESSION_TTL_MS / 1000)) {
  return `${SESSION_COOKIE}=${encodeURIComponent(sessionId)}; Max-Age=${maxAgeSeconds}; Path=/; HttpOnly; SameSite=Strict`;
}

function safeAuthEvent(provider, status, category) {
  const allowedStatuses = new Set(["started", "waiting-for-user", "authenticated", "failed", "timeout"]);
  const event = { type: "auth-status", agent: provider, status: allowedStatuses.has(status) ? status : "failed" };
  if (event.status === "failed" && typeof category === "string" && /^[a-z0-9_:-]{1,64}$/.test(category)) event.category = category;
  return event;
}

function createLocalAuth({ host, origin, now = () => Date.now() }) {
  const sessions = new Map();
  const bootstraps = new Map();
  const failedAttempts = new Map();

  function createSession(clientType = "browser") {
    const id = crypto.randomBytes(32).toString("hex");
    const createdAt = now();
    const expiresAt = createdAt + SESSION_TTL_MS;
    sessions.set(id, { clientType, createdAt, expiresAt });
    return { id, cookie: serializeSessionCookie(id), expiresAt };
  }

  function validateSession(id) {
    if (typeof id !== "string" || !id) return null;
    const record = sessions.get(id);
    if (!record) return null;
    if (record.expiresAt <= now()) {
      sessions.delete(id);
      return null;
    }
    return { id, ...record };
  }

  function invalidateSession(id) {
    sessions.delete(id);
  }

  function createBootstrap() {
    const code = crypto.randomBytes(32).toString("base64url");
    bootstraps.set(code, { createdAt: now(), expiresAt: now() + BOOTSTRAP_TTL_MS, attempts: 0 });
    return code;
  }

  function consumeBootstrap(candidate, clientType = "browser", clientKey = "default") {
    const failures = failedAttempts.get(clientKey) || 0;
    if (failures >= MAX_BOOTSTRAP_ATTEMPTS) return { ok: false, code: "BOOTSTRAP_RATE_LIMITED" };
    if (typeof candidate !== "string" || !candidate) {
      failedAttempts.set(clientKey, failures + 1);
      return { ok: false, code: "BOOTSTRAP_INVALID" };
    }
    const record = [...bootstraps.entries()].find(([stored]) => safeEqualText(stored, candidate));
    if (!record) {
      failedAttempts.set(clientKey, failures + 1);
      return { ok: false, code: failures + 1 >= MAX_BOOTSTRAP_ATTEMPTS ? "BOOTSTRAP_RATE_LIMITED" : "BOOTSTRAP_INVALID" };
    }
    const [stored, state] = record;
    if (state.expiresAt <= now()) {
      bootstraps.delete(stored);
      return { ok: false, code: "BOOTSTRAP_EXPIRED" };
    }
    state.attempts += 1;
    if (state.attempts > MAX_BOOTSTRAP_ATTEMPTS) {
      bootstraps.delete(stored);
      return { ok: false, code: "BOOTSTRAP_RATE_LIMITED" };
    }
    bootstraps.delete(stored);
    failedAttempts.delete(clientKey);
    return { ok: true, ...createSession(clientType) };
  }

  function validateHost(reqHost) {
    return typeof reqHost === "string" && reqHost.toLowerCase() === host.toLowerCase();
  }

  function validateOrigin(reqOrigin, { required = true } = {}) {
    if (reqOrigin == null || reqOrigin === "") return !required;
    return reqOrigin === origin;
  }

  function authenticateRequest(req) {
    const cookies = parseCookies(req.headers?.cookie);
    return validateSession(cookies[SESSION_COOKIE]);
  }

  function clear() {
    sessions.clear();
    bootstraps.clear();
    failedAttempts.clear();
  }

  return {
    host,
    origin,
    sessions,
    bootstraps,
    createSession,
    validateSession,
    invalidateSession,
    createBootstrap,
    consumeBootstrap,
    authenticateRequest,
    validateHost,
    validateOrigin,
    serializeSessionCookie,
    clear,
    constants: { SESSION_COOKIE, SESSION_TTL_MS, BOOTSTRAP_TTL_MS, MAX_BOOTSTRAP_ATTEMPTS },
  };
}

module.exports = { createLocalAuth, parseCookies, serializeSessionCookie, safeAuthEvent, SESSION_COOKIE };
