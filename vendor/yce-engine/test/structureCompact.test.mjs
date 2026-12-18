import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { scoreFiles } from "../lib/directory-scorer.mjs";

/**
 * A compound file name has to answer the spelling a query actually uses.
 * `yce-ignore.mjs` contains neither `yceignore` nor a space, so the literal
 * path comparison misses it; the structure score strips `-` and `_` before
 * comparing. This test pins that: the file's structure score is above zero for
 * a query whose only meaningful term is the joined spelling, and the probe and
 * BM25 legs cannot be the reason (the term appears in neither the content nor
 * the tokenized path).
 */
function makeProject() {
  const root = mkdtempSync(join(tmpdir(), "yce-structure-compact-"));
  mkdirSync(join(root, "lib"), { recursive: true });
  writeFileSync(join(root, "lib", "yce-ignore.mjs"), "export const DEFAULT_PATTERNS = [];\n");
  writeFileSync(join(root, "lib", "unrelated.mjs"), "export const OTHER = 1;\n");
  return root;
}

function structureScoreOf(pool, suffix) {
  const entry = pool.find((candidate) => String(candidate.path).endsWith(suffix));
  if (!entry) return null;
  const reason = (entry.reasons || []).find((item) => String(item).startsWith("structure="));
  return reason ? Number(String(reason).split("=")[1]) : 0;
}

test("a joined spelling in the query reaches a hyphenated file name", (t) => {
  const root = makeProject();
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const scored = scoreFiles("yceignore", root, ["lib"], [], { maxResults: 5, candidateLimit: 20 });
  const score = structureScoreOf(scored.candidatePool, "yce-ignore.mjs");

  assert.ok(score !== null, "the hyphenated file is a candidate");
  assert.ok(score > 0, `the compact path match must score, got ${score}`);
});

test("an unrelated file does not pick up the compact path match", (t) => {
  const root = makeProject();
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const scored = scoreFiles("yceignore", root, ["lib"], [], { maxResults: 5, candidateLimit: 20 });
  const score = structureScoreOf(scored.candidatePool, "unrelated.mjs");
  // Zero evidence on every leg means it never enters the fused pool at all;
  // either way it must not have picked up structure credit from the term.
  assert.ok(score === null || score === 0, `unexpected structure credit: ${score}`);
});
