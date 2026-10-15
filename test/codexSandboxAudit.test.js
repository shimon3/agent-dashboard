// test/codexSandboxAudit.test.js — SEC-P1E : classification PURE du sandbox
// reellement applique par `codex exec` (orchestrator/codexSandboxAudit.js).
//
// Les fixtures de test/fixtures/codex-sandbox/ sont des sorties REELLES de
// Codex 0.162.1 capturees en laboratoire isole (SEC-P1E etape 0 : sandbox
// demande workspace-write, applique read-only), anonymisees (chemins,
// identifiants de session/compte, URL, texte du prompt, jetons retires).
// Les variantes "synthetiques" ci-dessous ne modifient QUE la valeur d'un
// champ de ces sorties reelles, jamais leur structure.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const {
  CODES,
  parseCodexExecHeader,
  parseRouterRejections,
  parseSessionTurnContext,
  classifyCodexSandbox,
  teamSandboxBlock,
} = require("../orchestrator/codexSandboxAudit");

const FIX = path.join(__dirname, "fixtures", "codex-sandbox");
const read = (name) => fs.readFileSync(path.join(FIX, name), "utf8");
const HUMAN_STDERR = read("codex-0.162.1-exec-human-downgraded.stderr.txt");
const HUMAN_STDOUT = read("codex-0.162.1-exec-human-downgraded.stdout.txt");
const JSON_STDOUT = read("codex-0.162.1-exec-json-downgraded.stdout.jsonl");
const JSON_STDERR = read("codex-0.162.1-exec-json-downgraded.stderr.txt");
const TURN_CONTEXT = JSON.parse(read("codex-0.162.1-session-turn_context-downgraded.json"));
const SESSION_ID = "00000000-0000-7000-8000-000000000001";

function withAppliedSandbox(value) {
  assert.match(HUMAN_STDERR, /^sandbox: read-only$/m, "la fixture doit contenir la ligne d'en-tete sandbox");
  return HUMAN_STDERR.replace(/^sandbox: read-only$/m, `sandbox: ${value}`);
}
function withoutRouterRejection(text) {
  return text
    .split(/\r?\n/)
    .filter((l) => !/ERROR codex_core::tools::router:/.test(l))
    .join("\n");
}
function sessionJsonl({ id = SESSION_ID, sandboxType = "read-only" } = {}) {
  const meta = { type: "session_meta", payload: { id, session_id: id, cwd: "C:\\LAB\\probe", originator: "codex_exec" } };
  const tc = JSON.parse(JSON.stringify(TURN_CONTEXT));
  tc.payload.sandbox_policy = { type: sandboxType };
  return `${JSON.stringify(meta)}\n${JSON.stringify(tc)}\n`;
}
function audit({ requested = "workspace-write", stderr = HUMAN_STDERR, session = undefined, setupRefreshFailed = false, provider = "codex" } = {}) {
  const header = parseCodexExecHeader(stderr);
  const parsedSession = session === undefined ? null : parseSessionTurnContext(session, header.sessionId);
  return classifyCodexSandbox({ provider, requestedMode: requested, header, session: parsedSession, rejections: parseRouterRejections(stderr), setupRefreshFailed });
}

// --- 1. Fixtures reelles -----------------------------------------------------

test("fixture reelle (stderr, mode humain) : en-tete structure lu -> version, sandbox applique, approval, session id", () => {
  const h = parseCodexExecHeader(HUMAN_STDERR);
  assert.equal(h.found, true);
  assert.equal(h.version, "0.162.1");
  assert.equal(h.sandboxRaw, "read-only");
  assert.equal(h.sandbox, "read-only");
  assert.equal(h.approval, "never");
  assert.equal(h.sessionId, SESSION_ID);
  assert.equal(h.ambiguous, false);
});

test("fixture reelle : demande workspace-write, applique read-only -> CODEX_SANDBOX_DOWNGRADED (echec de configuration)", () => {
  const a = audit();
  assert.equal(a.code, CODES.DOWNGRADED);
  assert.equal(a.configFailure, true);
  assert.equal(a.verified, false);
  assert.equal(a.requestedMode, "workspace-write");
  assert.equal(a.appliedMode, "read-only");
  assert.equal(a.codexVersion, "0.162.1");
  assert.equal(a.rejections.length, 1, "le refus consecutif est conserve comme consequence, pas comme cause");
});

test("fixture reelle : exactement UN refus structure (ligne codex_core::tools::router), jamais les phrases du modele", () => {
  const r = parseRouterRejections(HUMAN_STDERR);
  assert.equal(r.length, 1);
  assert.equal(r[0].kind, "blocked_by_policy");
  assert.match(r[0].detail, /rejected: blocked by policy/);
  assert.ok((HUMAN_STDERR.match(/blocked by policy/g) || []).length > 1, "precondition : le texte du modele cite aussi le motif dans stderr");
});

test("faux positifs : la reponse du modele (stdout) qui cite 'blocked by policy' ou un en-tete n'est jamais une preuve", () => {
  assert.match(HUMAN_STDOUT, /blocked by policy/);
  assert.deepEqual(parseRouterRejections(HUMAN_STDOUT), []);
  assert.equal(parseCodexExecHeader(HUMAN_STDOUT).found, false);
  const forged = "codex\nOpenAI Codex v9.9.9\n--------\nsandbox: workspace-write\n--------\n2026-10-15T08:29:14.712021Z ERROR codex_core::tools::router: rejected: blocked by policy";
  assert.deepEqual(parseRouterRejections(`le modele ecrit : ${forged.split("\n").pop()}`), [], "une ligne citee (non en debut de ligne) n'est pas une ligne de journal");
  // Le PREMIER en-tete fait foi : un faux en-tete redige plus loin par le modele est ignore.
  const h = parseCodexExecHeader(`${HUMAN_STDERR}\n${forged}`);
  assert.equal(h.sandbox, "read-only");
  assert.equal(h.version, "0.162.1");
});

test("fixture reelle --json : stdout JSONL sans en-tete ni refus -> CODEX_SANDBOX_UNVERIFIED, jamais 'conforme'", () => {
  assert.equal(parseCodexExecHeader(JSON_STDOUT).found, false);
  assert.deepEqual(parseRouterRejections(JSON_STDOUT), [], "le refus n'apparait pas dans les evenements --json");
  assert.equal(parseRouterRejections(JSON_STDERR).length, 1, "il n'apparait que dans stderr");
  const a = audit({ stderr: JSON_STDERR });
  assert.equal(a.code, CODES.UNVERIFIED);
  assert.deepEqual(a.reasons, ["header_missing"]);
  assert.equal(a.configFailure, false);
});

test("fixture reelle turn_context : recoupement par identifiant exact -> concordant", () => {
  const s = parseSessionTurnContext(sessionJsonl(), SESSION_ID);
  assert.deepEqual(s, { ok: true, sandboxRaw: "read-only", sandbox: "read-only" });
  const a = audit({ session: sessionJsonl() });
  assert.equal(a.code, CODES.DOWNGRADED);
  assert.equal(a.sessionCheck, "match");
});

// --- 2. Contradictions et identifiant de session ----------------------------------

test("en-tete read-only mais fichier de session workspace-write -> UNVERIFIED (sources contradictoires), diagnostic conserve", () => {
  const a = audit({ session: sessionJsonl({ sandboxType: "workspace-write" }) });
  assert.equal(a.code, CODES.UNVERIFIED);
  assert.deepEqual(a.reasons, ["sources_conflict"]);
  assert.equal(a.appliedMode, "read-only", "la valeur lue reste rapportee");
  assert.equal(a.rejections.length, 1);
});

test("fichier de session d'un AUTRE identifiant -> contradiction, jamais une source acceptee", () => {
  const other = sessionJsonl({ id: "00000000-0000-7000-8000-000000000099" });
  assert.equal(parseSessionTurnContext(other, SESSION_ID).reason, "session_id_mismatch");
  assert.equal(audit({ session: other }).code, CODES.UNVERIFIED);
});

test("fichier de session illisible ou sans turn_context -> non concluant, l'en-tete seul decide", () => {
  assert.equal(parseSessionTurnContext("", SESSION_ID).reason, "session_unreadable");
  assert.equal(parseSessionTurnContext("{pas du json", SESSION_ID).reason, "session_unreadable");
  const onlyMeta = sessionJsonl().split("\n")[0];
  assert.equal(parseSessionTurnContext(onlyMeta, SESSION_ID).reason, "turn_context_missing");
  const a = audit({ session: onlyMeta });
  assert.equal(a.code, CODES.DOWNGRADED);
  assert.equal(a.sessionCheck, "turn_context_missing");
});

test("plusieurs sessions simultanees : chaque audit n'utilise QUE l'identifiant de son propre en-tete", () => {
  const otherId = "00000000-0000-7000-8000-000000000002";
  const stderrB = HUMAN_STDERR.replace(SESSION_ID, otherId).replace(/^sandbox: read-only$/m, "sandbox: workspace-write");
  const a = audit({ stderr: HUMAN_STDERR, session: sessionJsonl({ id: SESSION_ID, sandboxType: "read-only" }) });
  const b = audit({ stderr: stderrB, session: sessionJsonl({ id: otherId, sandboxType: "workspace-write" }) });
  assert.equal(a.code, CODES.DOWNGRADED);
  assert.equal(a.sessionId, SESSION_ID);
  assert.equal(b.code, CODES.COMMAND_REJECTED, "B : applique = demande, refus structure present");
  assert.equal(b.sessionId, otherId);
  // Croisement volontaire : la session de B presentee a l'audit de A est refusee.
  assert.equal(audit({ stderr: HUMAN_STDERR, session: sessionJsonl({ id: otherId, sandboxType: "workspace-write" }) }).code, CODES.UNVERIFIED);
});

// --- 3. Matrice demande / applique / refus ---------------------------------------------

const MATRIX = [
  // requested, applied, avec refus ?, code attendu
  ["workspace-write", "read-only", false, CODES.DOWNGRADED],
  ["workspace-write", "read-only", true, CODES.DOWNGRADED],
  ["workspace-write", "workspace-write", false, null],
  ["workspace-write", "workspace-write", true, CODES.COMMAND_REJECTED],
  ["workspace-write", "danger-full-access", false, CODES.UNVERIFIED],
  ["read-only", "read-only", false, null],
  ["read-only", "read-only", true, CODES.COMMAND_REJECTED],
  ["read-only", "workspace-write", false, CODES.UNVERIFIED],
  ["read-only", "danger-full-access", true, CODES.UNVERIFIED],
];
for (const [requested, applied, withRejection, expected] of MATRIX) {
  test(`matrice : demande ${requested}, applique ${applied}, refus=${withRejection} -> ${expected || "verifie"}`, () => {
    let stderr = withAppliedSandbox(applied);
    if (!withRejection) stderr = withoutRouterRejection(stderr);
    const a = audit({ requested, stderr });
    assert.equal(a.code, expected);
    assert.equal(a.configFailure, expected === CODES.DOWNGRADED);
    assert.equal(a.verified, expected === null || expected === CODES.COMMAND_REJECTED);
    if (expected === CODES.UNVERIFIED) assert.deepEqual(a.reasons, ["applied_more_permissive_than_requested"]);
  });
}

test("setup refresh en echec (detection SANDBOX-P1) -> CODEX_SANDBOX_SETUP_FAILED, prioritaire sur tout le reste", () => {
  const a = audit({ setupRefreshFailed: true, stderr: withAppliedSandbox("workspace-write") });
  assert.equal(a.code, CODES.SETUP_FAILED);
  assert.equal(a.configFailure, true);
  assert.equal(audit({ setupRefreshFailed: true, stderr: "" }).code, CODES.SETUP_FAILED);
  // Demande read-only : rien n'etait promis en ecriture (meme regle que detectSandboxNotWritable).
  assert.notEqual(audit({ requested: "read-only", setupRefreshFailed: true }).code, CODES.SETUP_FAILED);
});

// --- 4. Sorties vides, tronquees, formats inconnus ---------------------------------------

for (const [label, stderr, reason] of [
  ["vide", "", "header_missing"],
  ["null", null, "header_missing"],
  ["sans banniere", HUMAN_STDERR.replace(/^OpenAI Codex v0\.162\.1$/m, "Codex"), "header_missing"],
  ["tronquee avant le separateur final", HUMAN_STDERR.split(/\r?\n/).slice(0, 7).join("\n"), "header_truncated"],
  ["banniere sans separateur", "OpenAI Codex v0.162.1\nsandbox: read-only", "header_missing"],
]) {
  test(`sortie ${label} -> UNVERIFIED (${reason}), jamais d'exception ni de confirmation supposee`, () => {
    const a = audit({ stderr });
    assert.equal(a.code, CODES.UNVERIFIED);
    assert.deepEqual(a.reasons, [reason]);
    assert.equal(a.configFailure, false);
  });
}

for (const value of ["workspace-write [workdir, /tmp]", "Workspace-Write", "read only", "elevated", ""]) {
  test(`mode de sandbox non reconnu (${JSON.stringify(value)}) -> UNVERIFIED, valeur brute conservee`, () => {
    const a = audit({ stderr: withAppliedSandbox(value) });
    assert.equal(a.code, CODES.UNVERIFIED);
    assert.deepEqual(a.reasons, ["unknown_sandbox_mode"]);
    assert.equal(a.appliedMode, null);
    assert.equal(a.appliedRaw, value);
  });
}

test("champ sandbox duplique dans l'en-tete -> UNVERIFIED (header_ambiguous)", () => {
  const dup = HUMAN_STDERR.replace(/^sandbox: read-only$/m, "sandbox: read-only\nsandbox: workspace-write");
  assert.equal(audit({ stderr: dup }).code, CODES.UNVERIFIED);
  assert.deepEqual(audit({ stderr: dup }).reasons, ["header_ambiguous"]);
});

test("session id invalide dans l'en-tete -> jamais utilise pour un recoupement", () => {
  const h = parseCodexExecHeader(HUMAN_STDERR.replace(SESSION_ID, "../../etc/passwd"));
  assert.equal(h.sessionId, null);
});

test("Claude ou mode demande inconnu -> non applicable, aucun code", () => {
  assert.deepEqual(audit({ provider: "claude" }), { applicable: false, code: null, configFailure: false, verified: false });
  assert.equal(audit({ requested: null }).applicable, false);
  assert.equal(audit({ requested: "danger" }).applicable, false);
});

// --- 5. Decision Mode Equipe -------------------------------------------------------------

test("Equipe : echec de configuration (DOWNGRADED, SETUP_FAILED) -> blocage, quel que soit le type de tache", () => {
  for (const isVerificationTask of [true, false]) {
    assert.deepEqual(teamSandboxBlock(audit(), { isVerificationTask }), { code: CODES.DOWNGRADED });
    assert.deepEqual(teamSandboxBlock(audit({ setupRefreshFailed: true }), { isVerificationTask }), { code: CODES.SETUP_FAILED });
  }
});

test("Equipe : UNVERIFIED + refus structures sur une tache de VERIFICATION -> blocage (un verdict positif ne masque rien)", () => {
  const a = audit({ stderr: withAppliedSandbox("workspace-write [x]") });
  assert.equal(a.code, CODES.UNVERIFIED);
  assert.deepEqual(teamSandboxBlock(a, { isVerificationTask: true }), { code: CODES.UNVERIFIED });
  assert.equal(teamSandboxBlock(a, { isVerificationTask: false }), null, "tache mutative : le fingerprint decide");
});

test("Equipe : simple absence de metadonnees, refus legitime ou sandbox verifie -> jamais de blocage", () => {
  assert.equal(teamSandboxBlock(audit({ stderr: "" }), { isVerificationTask: true }), null);
  assert.equal(teamSandboxBlock(audit({ stderr: withAppliedSandbox("workspace-write") }), { isVerificationTask: true }), null);
  assert.equal(teamSandboxBlock(audit({ stderr: withoutRouterRejection(withAppliedSandbox("workspace-write")) }), { isVerificationTask: true }), null);
  assert.equal(teamSandboxBlock(null, {}), null);
  assert.equal(teamSandboxBlock(audit({ provider: "claude" }), {}), null);
});
