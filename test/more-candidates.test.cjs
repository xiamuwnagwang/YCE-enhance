const test = require("node:test");
const assert = require("node:assert/strict");
const { mkdtempSync, mkdirSync, rmSync, writeFileSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { join } = require("node:path");

const { buildCodeContext, MORE_CANDIDATES_MAX } = require("../scripts/lib/codeContext");
const { serializeForStdout } = require("../scripts/lib/utils");

function makeProject() {
  const root = mkdtempSync(join(tmpdir(), "yce-more-candidates-"));
  mkdirSync(join(root, "src"), { recursive: true });
  const body = Array.from({ length: 80 }, (_, index) => `const line${index + 1} = ${index + 1};`);
  body.splice(20, 0, "function decorateAnswer(payload) {");
  writeFileSync(join(root, "src", "big.js"), `${body.join("\n")}\n`);
  writeFileSync(
    join(root, "src", "second.js"),
    ["function secondStage(input) {", "  return input;", "}", ""].join("\n"),
  );
  return root;
}

test("more candidates report the segments cut by the budget", (t) => {
  const root = makeProject();
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const result = buildCodeContext(
    {
      files: [
        { path: "src/big.js", ranges: [[1, 80]] },
        { path: "src/second.js", ranges: [[1, 3]] },
      ],
    },
    { budgetTokens: 40, projectRoot: root },
  );

  assert.ok(result, "a budgeted result is still produced");
  const bodies = result.files.filter((file) => typeof file.content === "string");
  assert.equal(bodies.length, 1, "only the first segment gets a body");
  assert.ok(Array.isArray(result.moreCandidates) && result.moreCandidates.length > 0, "cut segments are reported");

  const cut = result.moreCandidates.find((candidate) => candidate.path === "src/second.js");
  assert.ok(cut, "the untouched file is reported as a lead");
  assert.equal(cut.reason, "budget");
  assert.equal(cut.startLine, 1);
  assert.equal(cut.endLine, 3);
});

test("a truncated first segment reports only its unread tail", (t) => {
  const root = makeProject();
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const result = buildCodeContext(
    { files: [{ path: "src/big.js", ranges: [[1, 80]] }] },
    { budgetTokens: 30, projectRoot: root },
  );

  const body = result.files.find((file) => typeof file.content === "string");
  assert.ok(body, "the first segment keeps a complete prefix");
  assert.ok(body.endLine < 80, "the range shrinks to what actually fit");

  const tail = result.moreCandidates.find(
    (candidate) => candidate.path === "src/big.js" && candidate.startLine === body.endLine + 1,
  );
  assert.ok(tail, "the unread tail is reported");
  assert.equal(tail.endLine, 80);
});

test("leads carry the enclosing declaration when one is nearby", (t) => {
  const root = makeProject();
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const result = buildCodeContext(
    {
      files: [
        { path: "src/big.js", ranges: [[1, 5]] },
        { path: "src/big.js", ranges: [[40, 45]] },
      ],
    },
    { budgetTokens: 20, projectRoot: root },
  );

  const cut = result.moreCandidates.find((candidate) => candidate.startLine === 40);
  assert.ok(cut, "the second segment is a lead");
  assert.equal(cut.symbol, "decorateAnswer");
});

test("leads are capped so the list cannot grow the output", (t) => {
  const root = mkdtempSync(join(tmpdir(), "yce-more-candidates-cap-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const files = [];
  for (let index = 0; index < MORE_CANDIDATES_MAX + 10; index += 1) {
    const name = `f${String(index).padStart(3, "0")}.js`;
    writeFileSync(join(root, name), "const value = 1;\n");
    files.push({ path: name, ranges: [[1, 1]] });
  }

  const result = buildCodeContext({ files }, { budgetTokens: 5, projectRoot: root });
  assert.equal(result.moreCandidates.length, MORE_CANDIDATES_MAX);
});

test("no leads when everything fits the budget", (t) => {
  const root = makeProject();
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const result = buildCodeContext(
    { files: [{ path: "src/second.js", ranges: [[1, 3]] }] },
    { budgetTokens: 6400, projectRoot: root },
  );
  assert.deepEqual(result.moreCandidates, []);
});

test("the XML surfaces leads and the reading notes", () => {
  const payload = {
    success: true,
    mode: "search",
    resolved_action: "search",
    original_query: "where is the answer decorated",
    cwd: "/tmp/project",
    enhance: null,
    search: {
      executed: true,
      success: true,
      result_present: true,
      empty_result: false,
      query: "where is the answer decorated",
      raw_stdout: "Found 2 relevant files.",
      code_context: {
        budgetTokens: 100,
        usedTokens: 40,
        files: [{ path: "src/big.js", startLine: 1, endLine: 20, content: "const a = 1;\n" }],
        moreCandidates: [
          { path: "src/second.js", startLine: 1, endLine: 3, reason: "budget", symbol: "secondStage" },
        ],
      },
      diagnostics: {
        prerank_confidence: "low",
        jev_screen_skip_reason: "cooldown",
      },
      stderr_summary: [],
    },
    network_search: null,
    plan: null,
    task_context: null,
    errors: [],
    meta: { durations_ms: { enhance: 0, search: 1, network: 0, plan: 0, total: 1 } },
  };

  const xml = serializeForStdout(payload, true);

  assert.match(xml, /<more-candidates note="[^"]+">/);
  assert.match(xml, /<candidate path="src\/second.js" start-line="1" end-line="3" reason="budget" symbol="secondStage"\/>/);
  assert.match(xml, /<notes>/);
  assert.match(xml, /local prerank was not confident/);
  assert.match(xml, /cooling down after repeated failures/);
  assert.doesNotMatch(xml, /no primary result/);
});

test("an empty result explains itself in the notes", () => {
  const payload = {
    success: true,
    mode: "search",
    resolved_action: "search",
    original_query: "nothing here",
    cwd: "/tmp/project",
    enhance: null,
    search: {
      executed: true,
      success: true,
      result_present: false,
      empty_result: true,
      query: "nothing here",
      raw_stdout: null,
      diagnostics: { answer_source: "local_prerank", cache_hit: true },
      stderr_summary: [],
    },
    network_search: null,
    plan: null,
    task_context: null,
    errors: [],
    meta: { durations_ms: { enhance: 0, search: 1, network: 0, plan: 0, total: 1 } },
  };

  const xml = serializeForStdout(payload, true);
  assert.match(xml, /no primary result/);
  assert.match(xml, /local prerank fallback/);
  assert.match(xml, /served from the search cache/);
});
