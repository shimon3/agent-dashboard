const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");

const {
  JOB_ID_RE,
  MAX_JOB_BYTES,
  MAX_RESULT_BYTES,
  validateExchangeDir,
  validateJobId,
  getJobPaths,
  submitTextJob,
  readTextResult,
} = require("../orchestrator/vmRunnerBridge");

function tempDir(name) {
  const dir = path.join(
    os.tmpdir(),
    `agent-dashboard-vm-runner-test-${process.pid}-${Date.now()}-${Math.random()
      .toString(36)
      .slice(2, 8)}-${name}`
  );

  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function cleanupDir(dir) {
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch {}
}

function createExchange(name = "exchange") {
  const dir = tempDir(name);
  fs.mkdirSync(path.join(dir, "inbox"));
  fs.mkdirSync(path.join(dir, "outbox"));
  return dir;
}

// --- validateExchangeDir ----------------------------------------------------

test("validateExchangeDir accepte un dossier absolu existant", () => {
  const exchangeDir = createExchange("valid");

  try {
    const result = validateExchangeDir(exchangeDir);

    assert.equal(result.ok, true);
    assert.equal(result.path, path.resolve(exchangeDir));
  } finally {
    cleanupDir(exchangeDir);
  }
});

test("validateExchangeDir refuse une entree vide ou non-string", () => {
  assert.deepEqual(validateExchangeDir(""), {
    ok: false,
    code: "INVALID_EXCHANGE_DIR",
  });

  assert.equal(validateExchangeDir("   ").code, "INVALID_EXCHANGE_DIR");
  assert.equal(validateExchangeDir(undefined).code, "INVALID_EXCHANGE_DIR");
  assert.equal(validateExchangeDir(null).code, "INVALID_EXCHANGE_DIR");
  assert.equal(validateExchangeDir(42).code, "INVALID_EXCHANGE_DIR");
});

test("validateExchangeDir refuse un chemin relatif", () => {
  const result = validateExchangeDir("./Exchange");

  assert.equal(result.ok, false);
  assert.equal(result.code, "EXCHANGE_DIR_NOT_ABSOLUTE");
});

test("validateExchangeDir refuse un chemin inexistant", () => {
  const missing = path.join(
    os.tmpdir(),
    `agent-dashboard-vm-runner-missing-${Date.now()}-${Math.random()}`
  );

  const result = validateExchangeDir(missing);

  assert.equal(result.ok, false);
  assert.equal(result.code, "EXCHANGE_DIR_NOT_FOUND");
});

test("validateExchangeDir refuse un fichier a la place d'un dossier", () => {
  const dir = tempDir("not-directory");
  const file = path.join(dir, "exchange.txt");
  fs.writeFileSync(file, "test");

  try {
    const result = validateExchangeDir(file);

    assert.equal(result.ok, false);
    assert.equal(result.code, "EXCHANGE_DIR_NOT_DIRECTORY");
  } finally {
    cleanupDir(dir);
  }
});

// --- validateJobId ----------------------------------------------------------

test("validateJobId accepte uniquement les identifiants attendus", () => {
  assert.equal(validateJobId("005").ok, true);
  assert.equal(validateJobId("job_ABC-123").ok, true);
  assert.equal(JOB_ID_RE.test("abc_DEF-123"), true);
});

test("validateJobId bloque traversal, separateurs et identifiants invalides", () => {
  const invalid = [
    "",
    "../secret",
    "..\\secret",
    "a/b",
    "a\\b",
    "avec espace",
    ".",
    "..",
    "é",
    "a".repeat(65),
  ];

  for (const jobId of invalid) {
    const result = validateJobId(jobId);
    assert.equal(result.ok, false, `jobId aurait du etre refuse: ${jobId}`);
    assert.equal(result.code, "INVALID_JOB_ID");
  }

  assert.equal(validateJobId(null).code, "INVALID_JOB_ID");
  assert.equal(validateJobId(123).code, "INVALID_JOB_ID");
});

// --- getJobPaths ------------------------------------------------------------

test("getJobPaths construit les chemins uniquement sous inbox et outbox", () => {
  const exchangeDir = createExchange("paths");

  try {
    const result = getJobPaths(exchangeDir, "123");

    assert.equal(result.ok, true);
    assert.equal(result.inboxDir, path.join(exchangeDir, "inbox"));
    assert.equal(result.outboxDir, path.join(exchangeDir, "outbox"));
    assert.equal(result.jobPath, path.join(exchangeDir, "inbox", "job-123.txt"));
    assert.equal(
      result.resultPath,
      path.join(exchangeDir, "outbox", "result-123.txt")
    );
  } finally {
    cleanupDir(exchangeDir);
  }
});

// --- submitTextJob ----------------------------------------------------------

test("submitTextJob cree atomiquement un nouveau job dans inbox", () => {
  const exchangeDir = createExchange("submit");

  try {
    const result = submitTextJob({
      exchangeDir,
      jobId: "101",
      input: "HELLO_AGENT_POC",
    });

    assert.equal(result.ok, true);
    assert.equal(result.jobId, "101");

    const expectedPath = path.join(exchangeDir, "inbox", "job-101.txt");

    assert.equal(result.jobPath, expectedPath);
    assert.equal(fs.readFileSync(expectedPath, "utf8"), "HELLO_AGENT_POC");

    const inboxFiles = fs.readdirSync(path.join(exchangeDir, "inbox"));
    assert.deepEqual(inboxFiles, ["job-101.txt"]);
  } finally {
    cleanupDir(exchangeDir);
  }
});

test("submitTextJob refuse d'ecraser un job deja existant", () => {
  const exchangeDir = createExchange("duplicate-job");

  try {
    fs.writeFileSync(
      path.join(exchangeDir, "inbox", "job-102.txt"),
      "ORIGINAL"
    );

    const result = submitTextJob({
      exchangeDir,
      jobId: "102",
      input: "REPLACEMENT",
    });

    assert.equal(result.ok, false);
    assert.equal(result.code, "JOB_ALREADY_EXISTS");

    assert.equal(
      fs.readFileSync(
        path.join(exchangeDir, "inbox", "job-102.txt"),
        "utf8"
      ),
      "ORIGINAL"
    );
  } finally {
    cleanupDir(exchangeDir);
  }
});

test("submitTextJob refuse de reutiliser un job dont le resultat existe deja", () => {
  const exchangeDir = createExchange("duplicate-result");

  try {
    fs.writeFileSync(
      path.join(exchangeDir, "outbox", "result-103.txt"),
      "STATUS=PROCESSED"
    );

    const result = submitTextJob({
      exchangeDir,
      jobId: "103",
      input: "NEW_INPUT",
    });

    assert.equal(result.ok, false);
    assert.equal(result.code, "JOB_ALREADY_EXISTS");

    assert.equal(
      fs.existsSync(path.join(exchangeDir, "inbox", "job-103.txt")),
      false
    );
  } finally {
    cleanupDir(exchangeDir);
  }
});

test("submitTextJob applique la limite de taille en octets UTF-8", () => {
  const exchangeDir = createExchange("size");

  try {
    const accepted = submitTextJob({
      exchangeDir,
      jobId: "104",
      input: "a".repeat(MAX_JOB_BYTES),
    });

    assert.equal(accepted.ok, true);

    const rejected = submitTextJob({
      exchangeDir,
      jobId: "105",
      input: "a".repeat(MAX_JOB_BYTES + 1),
    });

    assert.equal(rejected.ok, false);
    assert.equal(rejected.code, "JOB_INPUT_TOO_LARGE");
  } finally {
    cleanupDir(exchangeDir);
  }
});

test("submitTextJob refuse une entree qui n'est pas une string", () => {
  const exchangeDir = createExchange("invalid-input");

  try {
    const result = submitTextJob({
      exchangeDir,
      jobId: "106",
      input: { command: "test" },
    });

    assert.equal(result.ok, false);
    assert.equal(result.code, "INVALID_JOB_INPUT");
  } finally {
    cleanupDir(exchangeDir);
  }
});

test("submitTextJob exige inbox et outbox", () => {
  const exchangeDir = tempDir("missing-folders");

  try {
    fs.mkdirSync(path.join(exchangeDir, "outbox"));

    const missingInbox = submitTextJob({
      exchangeDir,
      jobId: "107",
      input: "TEST",
    });

    assert.equal(missingInbox.ok, false);
    assert.equal(missingInbox.code, "INBOX_NOT_FOUND");

    fs.mkdirSync(path.join(exchangeDir, "inbox"));
    fs.rmSync(path.join(exchangeDir, "outbox"), {
      recursive: true,
      force: true,
    });

    const missingOutbox = submitTextJob({
      exchangeDir,
      jobId: "108",
      input: "TEST",
    });

    assert.equal(missingOutbox.ok, false);
    assert.equal(missingOutbox.code, "OUTBOX_NOT_FOUND");
  } finally {
    cleanupDir(exchangeDir);
  }
});

// --- readTextResult ---------------------------------------------------------

test("readTextResult renvoie RESULT_NOT_FOUND avant la reponse du runner", () => {
  const exchangeDir = createExchange("no-result");

  try {
    const result = readTextResult({
      exchangeDir,
      jobId: "201",
    });

    assert.equal(result.ok, false);
    assert.equal(result.code, "RESULT_NOT_FOUND");
  } finally {
    cleanupDir(exchangeDir);
  }
});

test("readTextResult lit uniquement le resultat correspondant au job", () => {
  const exchangeDir = createExchange("read-result");

  try {
    const content =
      "STATUS=PROCESSED\nJOB_ID=202\nINPUT=BRIDGE_TEST\n";

    const resultPath = path.join(
      exchangeDir,
      "outbox",
      "result-202.txt"
    );

    fs.writeFileSync(resultPath, content, "utf8");

    const result = readTextResult({
      exchangeDir,
      jobId: "202",
    });

    assert.equal(result.ok, true);
    assert.equal(result.jobId, "202");
    assert.equal(result.resultPath, resultPath);
    assert.equal(result.content, content);
  } finally {
    cleanupDir(exchangeDir);
  }
});

test("readTextResult refuse un resultat qui depasse la limite", () => {
  const exchangeDir = createExchange("large-result");

  try {
    fs.writeFileSync(
      path.join(exchangeDir, "outbox", "result-203.txt"),
      "x".repeat(MAX_RESULT_BYTES + 1),
      "utf8"
    );

    const result = readTextResult({ exchangeDir, jobId: "203" });

    assert.deepEqual(result, { ok: false, code: "RESULT_TOO_LARGE" });
  } finally {
    cleanupDir(exchangeDir);
  }
});
