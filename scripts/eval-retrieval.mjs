#!/usr/bin/env node
/**
 * Offline ruler for the retrieval legs that run without the relay.
 *
 * Why this exists: the local prerank (BM25 lexical + declaration/path structure
 * + probe grep, fused by RRF) decides which files the remote loop is even told
 * about, so a change to scoring, tokenizing or indexing can quietly make every
 * search worse. Without numbers the only way to judge such a change is how the
 * next few searches feel.
 *
 * What it measures: for each fixture case, where the first expected path lands
 * in the prerank candidate pool — hit@1, hit@k (k = the number of files a real
 * search would hand the model) and the reciprocal rank.
 *
 * What it deliberately does not measure: the remote agent loop, the Jev screen,
 * or <code-context> curation. Those need a relay and a model; a number produced
 * without them would be a guess wearing a percentage.
 *
 * Usage:
 *   node scripts/eval-retrieval.mjs
 *   node scripts/eval-retrieval.mjs --json --out .tmp/eval.json
 *   node scripts/eval-retrieval.mjs --compare .tmp/eval-baseline.json
 *   node scripts/eval-retrieval.mjs --cwd /path/to/other/repo --fixture my-cases.json
 */

import { readdirSync, readFileSync, statSync, writeFileSync, mkdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { scoreFiles } from "../vendor/yce-engine/lib/directory-scorer.mjs";

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const DEFAULT_ROOT = resolve(SCRIPT_DIR, "..");
const DEFAULT_FIXTURE = join(DEFAULT_ROOT, "test", "fixtures", "retrieval-eval.json");

function parseArgs(argv) {
  const opts = {
    cwd: DEFAULT_ROOT,
    fixture: DEFAULT_FIXTURE,
    k: 5,
    json: false,
    out: "",
    compare: "",
    minHitRate: null,
    quiet: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const next = () => {
      const value = argv[i + 1];
      if (value == null || value.startsWith("--")) throw new Error(`${arg} needs a value`);
      i += 1;
      return value;
    };
    switch (arg) {
      case "--cwd": opts.cwd = resolve(next()); break;
      case "--fixture": opts.fixture = resolve(next()); break;
      case "--k": opts.k = Number(next()); break;
      case "--out": opts.out = resolve(next()); break;
      case "--compare": opts.compare = resolve(next()); break;
      case "--min-hit-rate": opts.minHitRate = Number(next()); break;
      case "--json": opts.json = true; break;
      case "--quiet": opts.quiet = true; break;
      case "-h":
      case "--help":
        console.log(`Usage: node scripts/eval-retrieval.mjs [--cwd <dir>] [--fixture <file>] [--k <n>]
       [--json] [--out <file>] [--compare <baseline.json>] [--min-hit-rate <0..1>] [--quiet]`);
        process.exit(0);
        break;
      default:
        throw new Error(`Unknown argument: ${arg}`);
    }
  }
  if (!Number.isInteger(opts.k) || opts.k < 1 || opts.k > 30) {
    throw new Error(`--k must be an integer between 1 and 30, received: ${opts.k}`);
  }
  if (opts.minHitRate !== null && (!Number.isFinite(opts.minHitRate) || opts.minHitRate < 0 || opts.minHitRate > 1)) {
    throw new Error(`--min-hit-rate must be between 0 and 1, received: ${opts.minHitRate}`);
  }
  return opts;
}

// Mirrors the production top-level listing closely enough for scoring: visible
// directories only, no symlink chasing, no hidden entries.
function listTopDirs(root) {
  try {
    return readdirSync(root)
      .filter((entry) => !entry.startsWith("."))
      .filter((entry) => {
        try {
          return statSync(join(root, entry)).isDirectory();
        } catch {
          return false;
        }
      })
      .sort();
  } catch {
    return [];
  }
}

function normalizePath(value) {
  return String(value || "").replace(/\\/g, "/").replace(/^\.\//, "").replace(/^\/+/, "");
}

function loadFixture(filePath) {
  const parsed = JSON.parse(readFileSync(filePath, "utf8"));
  const cases = Array.isArray(parsed) ? parsed : parsed.cases;
  if (!Array.isArray(cases) || cases.length === 0) {
    throw new Error(`fixture has no cases: ${filePath}`);
  }
  return {
    name: parsed.name || "unnamed",
    cases: cases.map((entry, index) => {
      if (!entry || typeof entry.query !== "string" || !entry.query.trim()) {
        throw new Error(`fixture case ${index} has no query`);
      }
      const expect = Array.isArray(entry.expect) ? entry.expect : [entry.expect];
      const expected = expect.map(normalizePath).filter(Boolean);
      if (expected.length === 0) {
        throw new Error(`fixture case ${index} ("${entry.query}") has no expected paths`);
      }
      return { id: entry.id || `case-${index + 1}`, query: entry.query, expect: expected };
    }),
  };
}

function evaluateCase(entry, projectRoot, topDirs, k) {
  const startedAt = Date.now();
  const scored = scoreFiles(entry.query, projectRoot, topDirs, [], {
    maxResults: k,
    candidateLimit: Math.max(80, k * 8),
  });
  const elapsedMs = Date.now() - startedAt;
  const pool = Array.isArray(scored.candidatePool) ? scored.candidatePool : [];
  const paths = pool.map((candidate) => normalizePath(candidate?.path));

  let rank = null;
  let matched = null;
  for (let index = 0; index < paths.length; index += 1) {
    if (entry.expect.includes(paths[index])) {
      rank = index + 1;
      matched = paths[index];
      break;
    }
  }

  return {
    id: entry.id,
    query: entry.query,
    expect: entry.expect,
    matched,
    rank,
    hitAt1: rank === 1,
    hitAtK: rank !== null && rank <= k,
    reciprocalRank: rank === null ? 0 : 1 / rank,
    poolSize: paths.length,
    elapsedMs,
    lowConfidence: scored.lowConfidence === true,
    top5: paths.slice(0, 5),
  };
}

function summarize(results, k) {
  const total = results.length;
  const hitAt1 = results.filter((result) => result.hitAt1).length;
  const hitAtK = results.filter((result) => result.hitAtK).length;
  const mrr = results.reduce((sum, result) => sum + result.reciprocalRank, 0) / Math.max(1, total);
  return {
    total,
    k,
    hitAt1,
    hitAt1Rate: Number((hitAt1 / Math.max(1, total)).toFixed(4)),
    hitAtK,
    hitAtKRate: Number((hitAtK / Math.max(1, total)).toFixed(4)),
    mrr: Number(mrr.toFixed(4)),
    misses: results.filter((result) => !result.hitAtK).map((result) => result.id),
  };
}

function printTable(results, summary) {
  const pad = (value, width) => String(value).padEnd(width);
  console.log("");
  console.log(`${pad("case", 26)} ${pad("rank", 6)} ${pad("hit@1", 6)} ${pad(`hit@${summary.k}`, 6)} match`);
  for (const result of results) {
    console.log(
      `${pad(result.id, 26)} ${pad(result.rank ?? "-", 6)} ${pad(result.hitAt1 ? "yes" : "-", 6)} ${pad(result.hitAtK ? "yes" : "-", 6)} ${result.matched || "MISS"}`,
    );
  }
  console.log("");
  console.log(
    `hit@1 ${summary.hitAt1}/${summary.total} (${(summary.hitAt1Rate * 100).toFixed(1)}%)  `
    + `hit@${summary.k} ${summary.hitAtK}/${summary.total} (${(summary.hitAtKRate * 100).toFixed(1)}%)  `
    + `MRR ${summary.mrr}`,
  );
  if (summary.misses.length > 0) {
    console.log(`misses: ${summary.misses.join(", ")}`);
  }
}

function compareToBaseline(current, baselinePath) {
  let baseline;
  try {
    baseline = JSON.parse(readFileSync(baselinePath, "utf8"));
  } catch (error) {
    console.log(`\ncomparison skipped: cannot read ${baselinePath} (${error.message})`);
    return { ok: true, regressions: [] };
  }
  const before = baseline.summary || {};
  const after = current.summary;
  const delta = (key) => {
    const a = Number(after[key]);
    const b = Number(before[key]);
    if (!Number.isFinite(a) || !Number.isFinite(b)) return "n/a";
    const diff = Number((a - b).toFixed(4));
    return diff > 0 ? `+${diff}` : String(diff);
  };
  console.log("");
  console.log(`baseline: ${baseline.fixture || "unknown"} (k=${before.k ?? "?"})`);
  console.log(`hit@1 ${before.hitAt1Rate ?? "?"} -> ${after.hitAt1Rate} (${delta("hitAt1Rate")})`);
  console.log(`hit@k ${before.hitAtKRate ?? "?"} -> ${after.hitAtKRate} (${delta("hitAtKRate")})`);
  console.log(`MRR   ${before.mrr ?? "?"} -> ${after.mrr} (${delta("mrr")})`);

  const beforeById = new Map(
    (Array.isArray(baseline.results) ? baseline.results : []).map((result) => [result.id, result]),
  );
  const regressions = [];
  for (const result of current.results) {
    const previous = beforeById.get(result.id);
    if (!previous) continue;
    if (previous.hitAtK === true && result.hitAtK === false) {
      regressions.push(`${result.id}: hit -> miss`);
    } else if (Number.isFinite(previous.rank) && Number.isFinite(result.rank) && result.rank > previous.rank) {
      regressions.push(`${result.id}: rank ${previous.rank} -> ${result.rank}`);
    }
  }
  if (regressions.length > 0) {
    console.log(`regressions: ${regressions.join("; ")}`);
  } else {
    console.log("regressions: none");
  }
  return { ok: regressions.length === 0, regressions };
}

function main() {
  let opts;
  try {
    opts = parseArgs(process.argv.slice(2));
  } catch (error) {
    console.error(`Error: ${error.message}`);
    process.exit(2);
  }

  let fixture;
  try {
    fixture = loadFixture(opts.fixture);
  } catch (error) {
    console.error(`Error: ${error.message}`);
    process.exit(2);
  }

  const root = resolve(opts.cwd);
  const topDirs = listTopDirs(root);
  const results = fixture.cases.map((entry) => evaluateCase(entry, root, topDirs, opts.k));
  const summary = summarize(results, opts.k);

  const report = {
    generated_at: new Date().toISOString(),
    project_root: root,
    fixture: fixture.name,
    fixture_path: opts.fixture,
    index_mode: process.env.YCE_PRERANK_INDEX === "0" ? "off" : "on",
    summary,
    results,
  };

  if (!opts.quiet && !opts.json) printTable(results, summary);
  if (opts.json) console.log(JSON.stringify(report, null, 2));

  if (opts.out) {
    try {
      mkdirSync(dirname(opts.out), { recursive: true });
      writeFileSync(opts.out, `${JSON.stringify(report, null, 2)}\n`);
      if (!opts.json && !opts.quiet) console.log(`\nwrote ${opts.out}`);
    } catch (error) {
      console.error(`Error: cannot write ${opts.out}: ${error.message}`);
      process.exit(2);
    }
  }

  let failed = false;
  if (opts.compare) {
    const comparison = compareToBaseline(report, opts.compare);
    if (!comparison.ok) failed = true;
  }
  if (opts.minHitRate !== null && summary.hitAtKRate < opts.minHitRate) {
    console.error(
      `\nError: hit@${opts.k} ${summary.hitAtKRate} is below --min-hit-rate ${opts.minHitRate}`,
    );
    failed = true;
  }
  process.exit(failed ? 1 : 0);
}

main();
