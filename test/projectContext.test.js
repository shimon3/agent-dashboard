const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { captureProjectContext, resolveRunProjectContext, resolveTaskProjectContext } = require("../orchestrator/projectContext");

test("project context uses a canonical root and deterministic project id", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "project-context-"));
  const captured = captureProjectContext(root + path.sep);
  assert.equal(captured.ok, true);
  assert.equal(captured.context.root, fs.realpathSync(root));
  assert.equal(resolveRunProjectContext({ projectContext: captured.context }).ok, true);
  assert.equal(captureProjectContext("relative-project").code, "PROJECT_CONTEXT_UNAVAILABLE");
  assert.equal(captureProjectContext(path.join(root, "missing")).code, "PROJECT_CONTEXT_UNAVAILABLE");
  assert.equal(resolveRunProjectContext({ projectContext: { root: captured.context.root, projectId: "wrong" } }).code, "PROJECT_CONTEXT_MISMATCH");
});

test("legacy or mismatched run context fails closed", () => {
  assert.equal(resolveRunProjectContext({ projectId: "legacy" }).code, "PROJECT_CONTEXT_UNAVAILABLE");
  assert.equal(resolveTaskProjectContext({ runId: "r1" }, { id: "r2", projectContext: {} }).code, "PROJECT_CONTEXT_MISMATCH");
});
