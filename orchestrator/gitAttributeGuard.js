// Git's own attribute engine resolves precedence, patterns and macros. These
// plumbing/config queries do not materialize files or invoke attribute drivers.
const path = require("path");
const { runSecureGit } = require("./secureGit");

const FAILURE = { ok: false, safe: false, reason: "ATTRIBUTE_CHECK_FAILED" };
const TREE_ID = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/i;

function parseNullList(output) {
  if (!output) return [];
  if (!output.endsWith("\0")) return null;
  return output.slice(0, -1).split("\0");
}

function parseConfig(output) {
  const records = parseNullList(output);
  if (!records) return null;
  const config = new Map();
  for (const record of records) {
    const separator = record.indexOf("\n");
    if (separator < 1) return null;
    const key = record.slice(0, separator);
    const driverKey = /^(filter|diff|merge)\.(.+)\.([^.]+)$/i.exec(key);
    // Git folds section/variable names but preserves subsection case.
    // filter.FOO and filter.foo are distinct drivers.
    const canonical = driverKey
      ? `${driverKey[1].toLowerCase()}.${driverKey[2]}.${driverKey[3].toLowerCase()}`
      : key.toLowerCase();
    config.set(canonical, record.slice(separator + 1));
  }
  return config;
}

function executableDefinition(config, kind, driver) {
  const prefix = `${kind}.${driver}.`;
  const keys = kind === "filter" ? ["clean", "smudge", "process"]
    : kind === "diff" ? ["command", "textconv"] : ["driver"];
  return keys.some((key) => config.has(prefix + key));
}

function requiredFilter(config, driver) {
  const value = config.get(`filter.${driver}.required`);
  if (value === undefined) return false;
  if (/^(true|yes|on|1)$/i.test(value)) return true;
  if (/^(false|no|off|0)$/i.test(value)) return false;
  return null;
}

function classifyAttributes(output, config) {
  const fields = parseNullList(output);
  if (!fields || fields.length % 3 !== 0) return FAILURE;
  const details = [];
  for (let i = 0; i < fields.length; i += 3) {
    const [file, attribute, value] = fields.slice(i, i + 3);
    if (!file || !attribute || !value) return FAILURE;
    if (!["filter", "diff", "merge"].includes(attribute)) continue;
    if (value === "unspecified" || value === "unset") continue;
    // Boolean diff/merge attributes select built-in behavior; filter needs a
    // named driver. A bare/ambiguous filter is rejected conservatively.
    if (value === "set") {
      if (attribute === "filter") return FAILURE;
      continue;
    }
    if (!/^[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(value)) return FAILURE;
    if (attribute === "filter" && value.toLowerCase() === "lfs") {
      details.push({ path: file, attribute, driver: value, reason: "UNSUPPORTED_GIT_LFS_REQUIRED" });
      continue;
    }
    const required = attribute === "filter" ? requiredFilter(config, value) : false;
    if (required === null) return FAILURE;
    if (required || executableDefinition(config, attribute, value)) {
      details.push({ path: file, attribute, driver: value, reason: "UNSUPPORTED_EXECUTABLE_ATTRIBUTE" });
    }
  }
  if (details.length) {
    return { ok: true, safe: false, reason: details.some((d) => d.reason === "UNSUPPORTED_GIT_LFS_REQUIRED")
      ? "UNSUPPORTED_GIT_LFS_REQUIRED" : "UNSUPPORTED_EXECUTABLE_ATTRIBUTE", details };
  }
  return { ok: true, safe: true };
}

async function inspectGitExecutionAttributes({ projectDir, commitSha, paths, includeWorkingTreePaths = false,
  runGit = runSecureGit } = {}) {
  if (typeof projectDir !== "string" || !path.isAbsolute(projectDir) ||
      (commitSha !== undefined && !TREE_ID.test(commitSha)) ||
      typeof includeWorkingTreePaths !== "boolean" ||
      (paths !== undefined && (!Array.isArray(paths) || paths.some((p) => typeof p !== "string" || !p || p.includes("\0"))))) return FAILURE;

  // --source was added in Git 2.42. Unsupported versions fail this check;
  // there is intentionally no checkout or parser fallback.
  const worktreeListArgs = ["ls-files", "--cached", "--others", "--exclude-standard", "--full-name", "-z"];
  let checkedPaths = paths;
  if (!checkedPaths) {
    const primary = await runGit(commitSha
      ? ["ls-tree", "-r", "--name-only", "-z", commitSha] : worktreeListArgs, { cwd: projectDir, preserveStdout: true });
    if (primary.code !== 0) return FAILURE;
    checkedPaths = parseNullList(primary.stdout);
    if (!checkedPaths) return FAILURE;
    // Incoming .gitattributes can match files that exist only in main.
    // Cherry-pick must inspect those paths under the incoming tree as well.
    if (commitSha && includeWorkingTreePaths) {
      const current = await runGit(worktreeListArgs, { cwd: projectDir, preserveStdout: true });
      if (current.code !== 0) return FAILURE;
      const currentPaths = parseNullList(current.stdout);
      if (!currentPaths) return FAILURE;
      checkedPaths = [...new Set([...checkedPaths, ...currentPaths])];
    }
  }

  const configResult = await runGit(["config", "--null", "--list"], { cwd: projectDir, preserveStdout: true });
  if (configResult.code !== 0) return FAILURE;
  const config = parseConfig(configResult.stdout);
  if (!config) return FAILURE;
  // A new worktree changes gitdir and branch context. An includeIf that is
  // inactive here may enable a driver during worktree population. B2.1
  // cannot safely predict that future effective config, so refuse it.
  if ([...config.keys()].some((key) => key.startsWith("includeif.") && key.endsWith(".path"))) return FAILURE;
  if (!checkedPaths.length) return { ok: true, safe: true };

  const result = await runGit(["check-attr", ...(commitSha ? [`--source=${commitSha}`] : []),
    "-z", "--stdin", "--all"], { cwd: projectDir, input: checkedPaths.join("\0") + "\0", preserveStdout: true });
  if (result.code !== 0) return FAILURE;
  return classifyAttributes(result.stdout, config);
}

module.exports = { inspectGitExecutionAttributes };
