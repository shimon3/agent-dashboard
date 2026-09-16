const test = require("node:test");
const assert = require("node:assert/strict");
const { createLocalAuth, parseCookies, safeAuthEvent } = require("../orchestrator/localAuth");

function clock() {
  let value = 1000;
  return { now: () => value, advance: (ms) => { value += ms; } };
}

test("session ids are random, server-side, cookie HttpOnly/SameSite", () => {
  const c = clock();
  const auth = createLocalAuth({ host: "localhost:4173", origin: "http://localhost:4173", now: c.now });
  const first = auth.createSession();
  const second = auth.createSession();
  assert.notEqual(first.id, second.id);
  assert.equal(auth.validateSession(first.id).id, first.id);
  assert.match(first.cookie, /HttpOnly/);
  assert.match(first.cookie, /SameSite=Strict/);
  assert.match(first.cookie, /Path=\//);
  assert.equal(parseCookies(`${first.cookie}; other=value`)["agent_dashboard_session"], first.id);
  auth.invalidateSession(first.id);
  assert.equal(auth.validateSession(first.id), null);
});

test("sessions expire and a new auth store invalidates old sessions", () => {
  const c = clock();
  const auth = createLocalAuth({ host: "localhost:4173", origin: "http://localhost:4173", now: c.now });
  const session = auth.createSession();
  c.advance(auth.constants.SESSION_TTL_MS + 1);
  assert.equal(auth.validateSession(session.id), null);
  const fresh = auth.createSession();
  const restarted = createLocalAuth({ host: "localhost:4173", origin: "http://localhost:4173", now: c.now });
  assert.equal(restarted.validateSession(fresh.id), null);
});

test("bootstrap is one-time, expires, and rate-limits invalid attempts", () => {
  const c = clock();
  const auth = createLocalAuth({ host: "localhost:4173", origin: "http://localhost:4173", now: c.now });
  const code = auth.createBootstrap();
  const success = auth.consumeBootstrap(code, "browser", "client-a");
  assert.equal(success.ok, true);
  assert.equal(auth.consumeBootstrap(code, "browser", "client-a").ok, false);
  const expired = auth.createBootstrap();
  c.advance(auth.constants.BOOTSTRAP_TTL_MS + 1);
  assert.equal(auth.consumeBootstrap(expired, "browser", "client-b").code, "BOOTSTRAP_EXPIRED");
  for (let i = 0; i < auth.constants.MAX_BOOTSTRAP_ATTEMPTS; i++) auth.consumeBootstrap("wrong", "browser", "client-c");
  assert.equal(auth.consumeBootstrap("wrong", "browser", "client-c").code, "BOOTSTRAP_RATE_LIMITED");
});

test("host/origin policies fail closed and auth events never carry raw output", () => {
  const auth = createLocalAuth({ host: "localhost:4173", origin: "http://localhost:4173" });
  assert.equal(auth.validateHost("localhost:4173"), true);
  assert.equal(auth.validateHost("127.0.0.1:4173"), false);
  assert.equal(auth.validateOrigin("http://localhost:4173", { required: true }), true);
  assert.equal(auth.validateOrigin(undefined, { required: true }), false);
  assert.equal(auth.validateOrigin("null", { required: true }), false);
  const event = safeAuthEvent("claude", "failed", "TEST_SECRET_DO_NOT_EXPOSE_12345");
  assert.equal(JSON.stringify(event).includes("TEST_SECRET_DO_NOT_EXPOSE_12345"), false);
  assert.deepEqual(safeAuthEvent("claude", "authenticated"), { type: "auth-status", agent: "claude", status: "authenticated" });
});
