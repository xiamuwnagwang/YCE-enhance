#!/usr/bin/env node
/**
 * One entry point for everything that can be checked without a relay.
 *
 * Three things run, in this order:
 *   1. the skill-level suites (arguments, receipts, cache, adapters, tool surface)
 *   2. the engine suites (scoring, cooldown, path scope, protocol)
 *   3. the offline retrieval ruler, so a scoring change cannot pass unnoticed
 *
 * Two suites are skipped by default because they are broken or slow on a
 * clean v3.8.9 checkout as well, not because of anything this repo changed:
 *   - test/result-receipt.adversarial.test.cjs never finishes (measured >7 min
 *     on an untouched checkout)
 *   - vendor/yce-engine/test/jevLease.test.mjs ends two tests as
 *     `cancelledByParent` and exits non-zero on an untouched checkout
 * Pass --slow to include them anyway, which is what CI or a pre-release run
 * should do once those two are repaired.
 *
 * Usage:
 *   node scripts/test-suite.mjs            # default: fast, offline, exit 0 only if all pass
 *   node scripts/test-suite.mjs --slow     # also run the two known-broken suites
 *   node scripts/test-suite.mjs --no-eval  # skip the retrieval ruler
 */

import { readdirSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const SLOW_SKILL_SUITE = "result-receipt.adversarial.test.cjs";
const SLOW_ENGINE_SUITE = "jevLease.test.mjs";

function parseArgs(argv) {
  const opts = { slow: false, evalRuler: true, reporter: "" };
  for (const arg of argv) {
    if (arg === "--slow") opts.slow = true;
    else if (arg === "--no-eval") opts.evalRuler = false;
    else if (arg.startsWith("--reporter=")) opts.reporter = arg.slice("--reporter=".length);
    else if (arg === "-h" || arg === "--help") {
      console.log("Usage: node scripts/test-suite.mjs [--slow] [--no-eval] [--reporter=dot|spec|tap]");
      process.exit(0);
    } else {
      console.error(`Unknown argument: ${arg}`);
      process.exit(2);
    }
  }
  return opts;
}

function listTests(dir, suffix) {
  try {
    return readdirSync(join(ROOT, dir))
      .filter((name) => name.endsWith(suffix))
      .sort()
      .map((name) => join(dir, name));
  } catch {
    return [];
  }
}

function runNodeTest(files, label, reporter) {
  if (files.length === 0) {
    console.log(`${label}: no test files found`);
    return false;
  }
  const args = ["--test"];
  if (reporter) args.push(`--test-reporter=${reporter}`);
  args.push(...files);
  const result = spawnSync(process.execPath, args, {
    cwd: ROOT,
    stdio: "inherit",
    env: process.env,
  });
  return result.status === 0;
}

function runEvalRuler() {
  const result = spawnSync(process.execPath, [join(ROOT, "scripts", "eval-retrieval.mjs"), "--min-hit-rate", "0.8"], {
    cwd: ROOT,
    stdio: "inherit",
    env: process.env,
  });
  return result.status === 0;
}

function main() {
  const opts = parseArgs(process.argv.slice(2));

  const skillFiles = listTests("test", ".test.cjs")
    .filter((file) => opts.slow || !file.endsWith(SLOW_SKILL_SUITE));
  const engineFiles = listTests(join("vendor", "yce-engine", "test"), ".test.mjs")
    .filter((file) => opts.slow || !file.endsWith(SLOW_ENGINE_SUITE));

  const skipped = [];
  if (!opts.slow) skipped.push(SLOW_SKILL_SUITE, SLOW_ENGINE_SUITE);
  if (skipped.length > 0) {
    console.log(`Skipping known-broken-on-clean-checkout suites (pass --slow to include): ${skipped.join(", ")}`);
  }

  const results = [];
  results.push(["skill suites", runNodeTest(skillFiles, "skill suites", opts.reporter)]);
  results.push(["engine suites", runNodeTest(engineFiles, "engine suites", opts.reporter)]);
  if (opts.evalRuler) results.push(["retrieval ruler", runEvalRuler()]);

  const failed = results.filter(([, ok]) => !ok).map(([label]) => label);
  console.log("");
  for (const [label, ok] of results) console.log(`${ok ? "PASS" : "FAIL"}  ${label}`);
  if (failed.length > 0) {
    console.error(`\n${failed.length} group(s) failed: ${failed.join(", ")}`);
    process.exit(1);
  }
  console.log(`\nall ${results.length} group(s) passed`);
}

main();
