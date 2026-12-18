import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { __test } from "../lib/core.mjs";

const { normalizePathPrefixes, matchesPathPrefix, buildPrefixRepoMap, parseAnswer } = __test;

function makeProject() {
  const root = mkdtempSync(join(tmpdir(), "yce-path-prefix-"));
  mkdirSync(join(root, "internal", "httpapi"), { recursive: true });
  mkdirSync(join(root, "internal", "httpapi2"), { recursive: true });
  mkdirSync(join(root, "ui", "src"), { recursive: true });
  writeFileSync(join(root, "internal", "httpapi", "bce.go"), "package httpapi\n");
  writeFileSync(join(root, "internal", "httpapi2", "other.go"), "package httpapi2\n");
  writeFileSync(join(root, "ui", "src", "app.tsx"), "export const App = () => null;\n");
  return root;
}

test("prefixes are normalized to project-relative paths", () => {
  assert.deepEqual(normalizePathPrefixes(["./internal/httpapi/", "ui/src"]), [
    "internal/httpapi",
    "ui/src",
  ]);
  assert.deepEqual(normalizePathPrefixes(["a//b"]), ["a/b"]);
  assert.deepEqual(normalizePathPrefixes([]), []);
  assert.deepEqual(normalizePathPrefixes(["", "  ", "."]), []);
});

test("absolute, drive-letter and traversal prefixes are rejected", () => {
  assert.deepEqual(normalizePathPrefixes(["/abs/dir"]), []);
  assert.deepEqual(normalizePathPrefixes(["C:/repo"]), []);
  assert.deepEqual(normalizePathPrefixes(["../outside"]), []);
  assert.deepEqual(normalizePathPrefixes(["internal/../../etc"]), []);
});

test("prefix matching respects whole path segments", () => {
  const prefixes = ["internal/httpapi"];
  assert.equal(matchesPathPrefix("internal/httpapi/bce.go", prefixes), true);
  assert.equal(matchesPathPrefix("internal/httpapi", prefixes), true);
  assert.equal(matchesPathPrefix("internal/httpapi2/other.go", prefixes), false);
  assert.equal(matchesPathPrefix("ui/src/app.tsx", prefixes), false);
  assert.equal(matchesPathPrefix("anything", []), true);
  assert.equal(matchesPathPrefix("", prefixes), false);
});

test("the repo map shows only the requested subtrees", (t) => {
  const root = makeProject();
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const map = buildPrefixRepoMap(root, ["internal/httpapi"], 2, []);
  assert.match(map.tree, /\/codebase\/internal\/httpapi/);
  assert.match(map.tree, /bce\.go/);
  assert.doesNotMatch(map.tree, /other\.go/);
  assert.doesNotMatch(map.tree, /app\.tsx/);
  assert.equal(map.autoDepth, false);
});

test("a prefix that does not exist is reported, not silently empty", (t) => {
  const root = makeProject();
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const map = buildPrefixRepoMap(root, ["missing/dir"], 2, []);
  assert.match(map.tree, /no such directory under the project root/);
});

test("the answer parser drops files outside the requested prefixes", (t) => {
  const root = makeProject();
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const answer = [
    "<answer>",
    '<file path="/codebase/internal/httpapi/bce.go"><![CDATA[1-2]]></file>',
    '<file path="/codebase/internal/httpapi2/other.go"><![CDATA[1-2]]></file>',
    '<file path="/codebase/ui/src/app.tsx"><![CDATA[1-2]]></file>',
    "</answer>",
  ].join("\n");

  const parsed = parseAnswer(answer, root, [], true, ["internal/httpapi"]);
  assert.deepEqual(parsed.files.map((file) => file.path), ["internal/httpapi/bce.go"]);
  assert.deepEqual(
    parsed.pathValidation.removed.sort(),
    ["internal/httpapi2/other.go", "ui/src/app.tsx"],
  );
});

test("without prefixes the answer parser keeps every valid path", (t) => {
  const root = makeProject();
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const answer = [
    "<answer>",
    '<file path="/codebase/internal/httpapi/bce.go"><![CDATA[1-2]]></file>',
    '<file path="/codebase/ui/src/app.tsx"><![CDATA[1-2]]></file>',
    "</answer>",
  ].join("\n");

  const parsed = parseAnswer(answer, root, [], true, []);
  assert.equal(parsed.files.length, 2);
});
