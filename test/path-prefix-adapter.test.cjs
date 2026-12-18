const test = require("node:test");
const assert = require("node:assert/strict");
const { mkdtempSync, rmSync, writeFileSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { join } = require("node:path");

const { runYceEngineSearch } = require("../scripts/lib/adapters/yceEngineSearch");

/**
 * A stand-in engine that records the argv it was handed and answers with the
 * same structured payload the real one prints. This is the only way to prove
 * the adapter actually forwards a flag: reading its source shows the intent,
 * this shows the child process really received it.
 */
const FAKE_ENGINE = `
const argv = process.argv.slice(2);
console.log(JSON.stringify({
  success: true,
  output: "Found 1 relevant files.",
  result_present: true,
  empty_result: false,
  files: [{ path: "kept/file.js", ranges: [[1, 4]] }],
  grep_patterns: [],
  diagnostics: { argv },
}));
`;

function makeFake() {
  const dir = mkdtempSync(join(tmpdir(), "yce-adapter-prefix-"));
  const scriptPath = join(dir, "fake-engine.mjs");
  writeFileSync(scriptPath, FAKE_ENGINE);
  return { dir, scriptPath };
}

function quietEnv() {
  return {
    YCE_SEARCH_CACHE: "off",
    YCE_DEFER_USAGE_FLUSH: "0",
    YCE_AUTO_SELF_UPDATE: "0",
  };
}

test("the adapter forwards --path-prefix to the engine process", async (t) => {
  const { dir, scriptPath } = makeFake();
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const outcome = await runYceEngineSearch({
    query: "where is the handler",
    cwd: dir,
    scriptPath,
    timeoutMs: 30000,
    maxResults: 3,
    excludePaths: ["node_modules"],
    pathPrefixes: ["internal/httpapi", "ui/src"],
    env: quietEnv(),
  });

  assert.equal(outcome.error, null);
  assert.equal(outcome.search.result_present, true);

  const argv = outcome.search.diagnostics.argv;
  assert.ok(Array.isArray(argv), "the fake engine reports its argv");

  const pairs = [];
  for (let index = 0; index < argv.length; index += 1) {
    if (argv[index] === "--path-prefix") pairs.push(argv[index + 1]);
  }
  assert.deepEqual(pairs, ["internal/httpapi", "ui/src"]);
  assert.ok(!argv.includes("/abs/dir"), "no invented prefix is sent");
});

test("without prefixes no --path-prefix flag is sent", async (t) => {
  const { dir, scriptPath } = makeFake();
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const outcome = await runYceEngineSearch({
    query: "where is the handler",
    cwd: dir,
    scriptPath,
    timeoutMs: 30000,
    env: quietEnv(),
  });

  const argv = outcome.search.diagnostics.argv;
  assert.equal(argv.includes("--path-prefix"), false);
});

test("the cache key separates searches with different prefixes", async (t) => {
  const { dir, scriptPath } = makeFake();
  // The cache lives outside the project on purpose: writing it inside would
  // change the workspace fingerprint between runs and every call would miss.
  const cacheDir = mkdtempSync(join(tmpdir(), "yce-adapter-prefix-cache-"));
  t.after(() => {
    rmSync(dir, { recursive: true, force: true });
    rmSync(cacheDir, { recursive: true, force: true });
  });

  const env = { ...quietEnv(), YCE_SEARCH_CACHE: "on", YCE_SEARCH_CACHE_DIR: cacheDir };

  const first = await runYceEngineSearch({
    query: "where is the handler",
    cwd: dir,
    scriptPath,
    timeoutMs: 30000,
    pathPrefixes: ["internal/httpapi"],
    env,
  });
  assert.equal(first.search.diagnostics.cache_hit, false, "first run is a miss");

  const second = await runYceEngineSearch({
    query: "where is the handler",
    cwd: dir,
    scriptPath,
    timeoutMs: 30000,
    pathPrefixes: ["internal/httpapi"],
    env,
  });
  assert.equal(second.search.diagnostics.cache_hit, true, "same scope hits its own entry");

  const other = await runYceEngineSearch({
    query: "where is the handler",
    cwd: dir,
    scriptPath,
    timeoutMs: 30000,
    pathPrefixes: ["ui/src"],
    env,
  });
  assert.equal(other.search.diagnostics.cache_hit, false, "a different scope must not reuse the entry");
});
