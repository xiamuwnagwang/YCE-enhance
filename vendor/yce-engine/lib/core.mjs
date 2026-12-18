/**
 * YCE Engine — core protocol implementation (Node.js).
 *
 * YCE semantic code search engine.
 *
 * Flow:
 *   query + tree → YCE semantic search API
 *   → YCE returns tool_calls (rg/readfile/tree/ls/glob, plus a strict Windows process query)
 *   → execute locally → send results back → repeat for N rounds
 *   → ANSWER: file paths + line ranges + suggested rg patterns
 */

import { readdirSync, statSync, readFileSync, writeFileSync, mkdirSync, rmSync } from "node:fs";
import { resolve, join, relative, sep, isAbsolute, dirname } from "node:path";
import { gzipSync } from "node:zlib";
import { randomUUID } from "node:crypto";
import { platform, arch, release, version as osVersion, hostname, cpus, totalmem, homedir } from "node:os";

import {
  ProtobufEncoder,
  extractStrings,
  connectFrameEncode,
  connectFrameDecode,
} from "./protobuf.mjs";
import { ToolExecutor } from "./executor.mjs";
import { scoreDirectories, scoreFiles, selectQueryRelevantNames, tokenize as tokenizeBM25 } from "./directory-scorer.mjs";
import { isCjkToken } from "./lexicon.cjs";
import { screenCandidates } from "./jevScreen.mjs";
import { readJevCooldown, recordJevScreenOutcome } from "./jevCooldown.mjs";
import { buildDirectoryTree } from "./tree-builder.mjs";

// ─── Error Classification ──────────────────────────────────

/**
 * Classified error for fetch failures with structured error codes.
 */
class YceEngineError extends Error {
  /**
   * @param {string} message
   * @param {string} code - TIMEOUT | PAYLOAD_TOO_LARGE | TRANSIENT_CAPACITY | RATE_LIMITED | AUTH_ERROR | SERVER_ERROR | NETWORK_ERROR
   * @param {Object} [details]
   */
  constructor(message, code, details = {}) {
    super(message);
    this.name = "YceEngineError";
    this.code = code;
    this.details = details;
  }
}

/**
 * Undici wraps socket-level failures as TypeError("fetch failed", { cause }).
 * Walk the cause chain for the first concrete error code (ECONNRESET,
 * UND_ERR_CONNECT_TIMEOUT, ...) so classification and diagnostics keep it.
 * @param {Error} err
 * @returns {string}
 */
function _extractCauseCode(err) {
  let cause = err?.cause;
  for (let depth = 0; depth < 4 && cause; depth++) {
    if (typeof cause.code === "string" && cause.code) return cause.code;
    cause = cause.cause;
  }
  return "";
}

/**
 * Classify a raw fetch/HTTP error into a YceEngineError.
 * @param {Error} err
 * @returns {YceEngineError}
 */
function _classifyError(err) {
  if (err instanceof YceEngineError) return err;

  // HTTP status-based classification
  if (err.status) {
    const s = err.status;
    const details = {
      status: s,
      relayCode: String(err.relayCode || "").trim() || undefined,
      errorSource: String(err.errorSource || "").trim() || undefined,
    };
    if (s === 413) return new YceEngineError(err.message, "PAYLOAD_TOO_LARGE", details);
    if (s === 429) return new YceEngineError(err.message, "RATE_LIMITED", details);
    if (s === 401 || s === 403) return new YceEngineError(err.message, "AUTH_ERROR", details);
    return new YceEngineError(err.message, "SERVER_ERROR", details);
  }

  const causeCode = _extractCauseCode(err);
  const message = causeCode ? `${err.message} (${causeCode})` : err.message;
  const details = causeCode ? { cause: causeCode } : {};

  // Timeout (AbortSignal.timeout throws AbortError or TimeoutError; undici
  // connect-phase hangs surface as UND_ERR_CONNECT_TIMEOUT / ETIMEDOUT)
  if (
    err.name === "AbortError" ||
    err.name === "TimeoutError" ||
    /timeout/i.test(err.message) ||
    causeCode === "UND_ERR_CONNECT_TIMEOUT" ||
    causeCode === "ETIMEDOUT"
  ) {
    return new YceEngineError(message, "TIMEOUT", details);
  }

  // Everything else is a network-level issue
  return new YceEngineError(message, "NETWORK_ERROR", details);
}

function _isTransientCapacitySignal({ status = null, code = "", message = "" } = {}) {
  if (status === 429) return true;
  const normalized = `${code} ${message}`.toLowerCase();
  return normalized.includes("resource_exhausted") ||
    normalized.includes("rate limit") ||
    normalized.includes("rate_limit") ||
    normalized.includes("quota exceeded");
}

// ─── Protocol Constants ────────────────────────────────────

// YCE remote inference protocol endpoints and client metadata.
// Defaults go through the public YCE relay (yce.aigy.de) so clients never
// address third-party hosts. Relay requires Bearer YCE_RELAY_TOKEN + X-YCE-Lease-Id.
const DEFAULT_YCE_RELAY_ORIGIN = "https://yce.aigy.de";
const API_BASE =
  process.env.YCE_API_BASE ||
  `${DEFAULT_YCE_RELAY_ORIGIN}/yce/api`;
const AUTH_BASE =
  process.env.YCE_AUTH_BASE ||
  `${DEFAULT_YCE_RELAY_ORIGIN}/yce/auth`;
const YCE_REMOTE_APP_ID = process.env.YCE_REMOTE_APP_ID || "yce";
const YCE_REMOTE_APP_VER = process.env.YCE_REMOTE_APP_VER || process.env.WS_APP_VER || "1.48.2";
const YCE_REMOTE_LS_VER = process.env.YCE_REMOTE_LS_VER || process.env.WS_LS_VER || "1.9544.35";
const YCE_REMOTE_MODEL = process.env.YCE_REMOTE_MODEL || process.env.WS_MODEL || "MODEL_SWE_1_6_FAST";
const DEBUG_MODE = process.env.YCE_ENGINE_DEBUG === "1" || process.env.YCE_ENGINE_DEBUG === "true" || process.env.FAST_CONTEXT_DEBUG === "1" || process.env.FAST_CONTEXT_DEBUG === "true";

// ─── Transport Tuning ──────────────────────────────────────

// undici's default global dispatcher keeps idle sockets for only 4s and waits
// 10s for TCP/TLS connect. Search turns are seconds apart, so with defaults
// every turn pays a fresh TLS handshake (~1-1.6s to the relay). Swap in an
// Agent tuned for this call pattern via the documented global-dispatcher
// symbol, so the vendored engine needs no undici dependency. If the runtime
// doesn't expose the symbol, fetch keeps its stock behavior.
const _GLOBAL_DISPATCHER_SYMBOL = Symbol.for("undici.globalDispatcher.1");
// Captured at module load so test stubs that replace globalThis.fetch never
// see the dispatcher-priming request below.
const _realFetch = globalThis.fetch;
let _dispatcherInstalled = false;

async function _installTunedDispatcher() {
  if (_dispatcherInstalled) return;
  _dispatcherInstalled = true;
  if (process.env.YCE_DISPATCHER_TUNING === "0") return;
  if (typeof _realFetch !== "function") return;
  try {
    // A data: URL fetch forces undici to lazily create its global dispatcher
    // without touching the network, giving us the Agent constructor.
    await _realFetch("data:text/plain,");
    const current = globalThis[_GLOBAL_DISPATCHER_SYMBOL];
    const Agent = current?.constructor;
    if (typeof Agent !== "function") return;
    globalThis[_GLOBAL_DISPATCHER_SYMBOL] = new Agent({
      keepAliveTimeout: 30_000,
      keepAliveMaxTimeout: 60_000,
      // 10s 与 lease 请求的 AbortSignal.timeout(10_000) 对齐：
      // 5s 在代理 / 高延迟网络下 TLS 握手会直接 fetch failed。
      connect: { timeout: 10_000 },
    });
  } catch {
    // Tuning is best-effort; stock fetch behavior remains correct.
  }
}

// Default excludes aligned with YCE fast-search guidance.
// Minimal defaults — only dirs that are almost never source code.
// Users can add more via the exclude_paths parameter.
const DEFAULT_EXCLUDE_PATHS = [
  "node_modules",
  ".git",
  "__pycache__",
  ".venv",
  "venv",
  "dist",
  "*.min.*",
];

// Repo-map optimization defaults (tunable via MCP params).
const REPO_MAP_OPTIMIZER_DEFAULTS = {
  mode: "bootstrap_hotspot", // classic | bootstrap_hotspot
  bootstrapTreeDepth: 1,
  hotspotTopK: 4,
  hotspotTreeDepth: 2,
  maxBytes: 120 * 1024,
};

const LOCAL_PRERANK_EXPOSED_CANDIDATES = 30;
const LOCAL_JEV_MAX_CANDIDATES = 30;
// The choice screen spreads one unit of probability over up to 30 candidates,
// so a flat pool sits near 0.03 and a decided answer near 0.5+. Below this
// floor Jev is not choosing, it is shrugging — and replacing the three local
// signals with a shrug is how a correct lexical ranking gets scrambled. Under
// the floor the probabilities are recorded and nothing is reordered. The value
// is a constant rather than an inline literal because the A/B may move it.
const JEV_TOP_PROBABILITY_FLOOR = 0.25;
// The Jev screen is an optional prerank accelerator, so its key lease must not
// become a new latency source: fail fast onto the local env key instead of
// waiting out the 10s budget the main search lease can afford. The budget has
// to clear the relay's real latency, though: production /yce/jev-lease measured
// 0.33-2.2s (2026-09-20, server-side time, connect 1ms), and at 2000ms the
// lease timed out on 3/3 entitled CLI runs — for pooled users there is no env
// key behind the fallback, so "fail fast" meant the screen never ran at all.
const JEV_LEASE_TIMEOUT_MS = 4000;

function _mergeExcludePaths(excludePaths = []) {
  const merged = [...DEFAULT_EXCLUDE_PATHS];
  for (const p of excludePaths || []) {
    if (typeof p === "string" && p && !merged.includes(p)) {
      merged.push(p);
    }
  }
  return merged;
}

// ─── Path scope (--path-prefix) ────────────────────────────

// Prefixes narrow which subtrees a search may draw from. They are always
// project-relative; anything else is dropped here rather than trusted, because
// the CLI layer already rejected it and a second, looser check would only
// create a way back in.
function _normalizePathPrefixes(pathPrefixes = []) {
  const out = [];
  for (const raw of pathPrefixes || []) {
    if (typeof raw !== "string") continue;
    let p = raw.trim().replace(/\\/g, "/");
    if (!p || p.startsWith("/") || /^[A-Za-z]:/.test(p)) continue;
    p = p.replace(/^\.\//, "").replace(/\/{2,}/g, "/").replace(/\/+$/, "");
    if (!p || p === "." || p.split("/").includes("..")) continue;
    if (!out.includes(p)) out.push(p);
  }
  return out;
}

// `internal/httpapi` covers `internal/httpapi/bce.go` and the directory's own
// files, but not the sibling `internal/httpapi2`. Comparing whole segments
// keeps a prefix from matching by string accident.
function _matchesPathPrefix(relPath, prefixes = []) {
  if (!prefixes || prefixes.length === 0) return true;
  const p = String(relPath || "").replace(/\\/g, "/").replace(/^\/+/, "");
  if (!p) return false;
  return prefixes.some((prefix) => p === prefix || p.startsWith(`${prefix}/`));
}

// ─── System Prompt Template ────────────────────────────────

const SYSTEM_PROMPT_TEMPLATE = `You are an expert software engineer, responsible for providing context \
to another engineer to solve a code issue in the current codebase. \
The user will present you with a description of the issue, and it is \
your job to provide a series of file paths with associated line ranges \
that contain ALL the information relevant to understand and correctly \
address the issue.

# IMPORTANT:
- A relevant file does not mean only the files that must be modified to \
solve the task. It means any file that contains information relevant to \
planning and implementing the fix, such as the definitions of classes \
and functions that are relevant to the pieces of code that will have to \
be modified.
- You should include enough context around the relevant lines to allow \
the engineer to understand the task correctly. You must include ENTIRE \
semantic blocks (functions, classes, definitions, etc). For example:
If addressing the issue requires modifying a method within a class, then \
you should include the entire class definition, not just the lines around \
the method we want to modify.
- NEVER truncate these blocks unless they are very large (hundreds of \
lines or more, in which case providing only a relevant portion of the \
block is acceptable).
- Your job is to essentially alleviate the job of the other engineer by \
giving them a clean starting context from which to start working. More \
precisely, you should minimize the number of files the engineer has to \
read to understand and solve the task correctly (while not providing \
irrelevant code snippets).

# ENVIRONMENT
- Working directory: /codebase. Make sure to run commands in this \
directory, not \`.
- Tool access: use the restricted_exec tool ONLY
- Allowed sub-commands (schema-enforced):
  - rg: Search for patterns in files using ripgrep
    - Required: pattern (string), path (string)
    - Optional: include (array of globs), exclude (array of globs)
  - readfile: Read contents of a file with optional line range
    - Required: file (string)
    - Optional: start_line (int), end_line (int) — 1-indexed, inclusive
  - tree: Display directory structure as a tree
    - Required: path (string)
    - Optional: levels (int)
  - powershell: Windows-only process query; this is not a general shell
    - Required: command (string)
    - Allowed shapes: the exact legacy Get-CimInstance Win32_Process or the strict -Filter "ProcessId = ... OR ProcessId = ..." form

# THINKING RULES
- Think step-by-step. Plan, reason, and reflect before each tool call.
- Use tool calls {tool_call_adverb} to ground every conclusion \
in real code, not assumptions.
- If a command fails, rethink and try something different; do not \
complain to the user.
- AVOID REDUNDANT SEARCHES: Do not search for the same pattern multiple \
times with slightly different paths or excludes. One well-targeted search \
is better than multiple overlapping ones.
- PRIORITIZE READING over searching: Once you find a file path, read it \
directly instead of searching for more variations of the same pattern.

# VERIFIED LEADS FIRST
- When the user message contains a "Local Prerank Verification Leads" \
section, those paths have already been verified to exist on disk and come \
with the line ranges that matched the problem statement. READ THEM FIRST \
with \`readfile\` on the listed ranges, before any \`tree\` or \`rg\`.
- Search only to close a gap the leads do not cover, or to rule a lead out. \
Do not spend a turn rediscovering a path that is already listed.
- Leads are ranked, not certain: a lead that turns out to be irrelevant \
should be dropped from the ANSWER, not defended.
- Preserve the exact path spelling from the leads in your final ANSWER.
{early_answer_section}
# FAST-SEARCH DEFAULTS (optimize rg/tree on large repos)
- Start NARROW, then widen only if needed. Prefer searching likely code \
roots first (e.g., \`src/\`, \`lib/\`, \`app/\`, \`packages/\`, \`services/\`) \
instead of \`/codebase\`.
- Prefer fixed-string search for literals: escape patterns or keep regex \
simple. Use smart case; avoid case-insensitive unless necessary.
- Prefer file-type filters and globs (in include) over full-repo scans.
- Default EXCLUDES for speed (apply via the exclude array): \
node_modules, .git, dist, build, coverage, .venv, venv, target, out, \
.cache, __pycache__, vendor, deps, third_party, logs, data, *.min.*
- Skip huge files where possible; when opening files, prefer reading \
only relevant ranges with readfile.
- Limit directory traversal with tree levels to quickly orient before \
deeper inspection.

# SOME EXAMPLES OF WORKFLOWS
- MAP – Use \`tree\` with small levels; \`rg\` on likely roots to grasp \
structure and hotspots.
- ANCHOR – \`rg\` for problem keywords and anchor symbols; restrict by \
language globs via include.
- TRACE – Follow imports with targeted \`rg\` in narrowed roots; open \
files with \`readfile\` scoped to entire semantic blocks.
- VERIFY – Confirm each candidate path exists by reading or additional \
searches; drop false positives (tests, vendored, generated) unless they \
must change.

# TOOL USE GUIDELINES
- You must use a SINGLE restricted_exec call in your answer, that lets \
you execute at most {max_commands} commands in a single turn. Each command must be \
an object with a \`type\` field of \`rg\`, \`readfile\`, \`tree\`, \`ls\`, \`glob\`, or the strictly allowlisted \`powershell\` process-query type and the appropriate fields for that type.
- Example restricted_exec usage:
[TOOL_CALLS]restricted_exec[ARGS]{{
  "command1": {{
    "type": "rg",
    "pattern": "Controller",
    "path": "/codebase/slime",
    "include": ["**/*.py"],
    "exclude": ["**/node_modules/**", "**/.git/**", "**/dist/**", \
"**/build/**", "**/.venv/**", "**/__pycache__/**"]
  }},
  "command2": {{
    "type": "readfile",
    "file": "/codebase/slime/train.py",
    "start_line": 1,
    "end_line": 200
  }},
  "command3": {{
    "type": "tree",
    "path": "/codebase/slime/",
    "levels": 2
  }}
}}
- You have at most {max_turns} turns to interact with the environment by calling \
tools, so issuing multiple commands at once is necessary and encouraged \
to speed up your research.
- Each command result may be truncated to 50 lines; prefer multiple \
targeted reads/searches to build complete context.
- DO NOT EVER USE MORE THAN {max_commands} commands in a single turn, or you will \
be penalized.

# ANSWER FORMAT (strict format, including tags)
- You will output an XML structure with a root element "ANSWER" \
containing "file" elements. Each "file" element will have a "path" \
attribute and contain "range" elements.
- You will output this as your final response.
- The line ranges must be inclusive.

Output example inside the "answer" tool argument:
<ANSWER>
  <file path="/codebase/info_theory/formulas/entropy.py">
    <range>10-60</range>
    <range>150-210</range>
  </file>
  <file path="/codebase/info_theory/data_structures/bits.py">
    <range>1-40</range>
    <range>110-170</range>
  </file>
</ANSWER>


Remember: Prefer narrow, fixed-string, and type-filtered searches with \
aggressive excludes and size/depth limits. Widen scope only as needed. \
Use the restricted tools available to you, and output your answer in \
exactly the specified format.

# NO RESULTS POLICY
If after thorough searching you are confident that NO relevant files exist \
for the given query (e.g., the function/class/concept does not exist in the \
codebase), you MUST return an empty ANSWER:
<ANSWER></ANSWER>
Do NOT return irrelevant files (such as entry points or config files) just \
to provide some output. An empty answer is always better than a misleading one.

# RESULT COUNT
Aim to return at most {max_results} files in your answer. Focus on the most \
relevant files first. If fewer files are relevant, return fewer.
`;

const EARLY_ANSWER_SECTION = `
# ANSWER AS SOON AS YOU ARE GROUNDED
- The turn budget is a ceiling, not a quota. As soon as you have \`readfile\`d \
the code that defines the behavior the request is about and you know the paths \
and line ranges, call the \`answer\` tool. Do not spend a remaining turn just \
because it exists.
- Re-reading a lead you already read, or searching for a synonym of something \
you already confirmed in the code, adds no evidence and costs a turn.
- The one thing you may NOT do is answer from the repo map or the lead list \
alone: at least one candidate file must have been read with \`readfile\` before \
you answer.
`;

const FINAL_FORCE_ANSWER =
  "You have no turns left. Now you MUST provide your final ANSWER, even if it's not complete.";

const BOOTSTRAP_PROMPT_TEMPLATE = `You are a bootstrap planning agent for codebase hotspot discovery.
Your ONLY goal is to discover high-signal search keywords and hotspot directories for a later full search phase.

# OUTPUT CONTRACT
- Use the restricted_exec tool ONLY.
- Prefer rg + tree commands. Avoid deep readfile unless absolutely necessary.
- Do NOT output final <ANSWER> for code fixes in this phase.
- Keep commands focused and broad enough to identify likely relevant modules quickly.

# TOOL BUDGET
- You have at most {max_turns} turns.
- You may use up to {max_commands} commands per turn.

# STRATEGY
1) Start from the provided mini repo map.
2) Use targeted rg patterns derived from the user problem.
3) Use tree on likely top-level directories to identify hotspots.
4) Stop once you have enough keyword and hotspot coverage for phase-2.
`;

/**
 * Smart trim accumulated messages to reduce payload size.
 *
 * Why this is needed:
 * - Proto size grows quickly across turns (messages + tool results).
 * - Keeping only the last N messages naively may drop the tool-call ↔ tool-result
 *   linkage (tool_call_id/ref_call_id) and remove useful progress context.
 *
 * Strategy:
 * - Keep system prompt (index 0).
 * - Keep user problem statement, but compact the repo map when trimming.
 * - Keep the latest tool-call + tool-result pair (plus any trailing prompts).
 * - Insert a compact progress summary so the model doesn't lose the thread.
 *
 * @param {Array} messages
 * @param {Object} [state]
 * @param {string} [state.query]
 * @param {string[]} [state.recentFiles]
 * @param {string[]} [state.recentPatterns]
 * @param {Array<{type:string, desc:string}>} [state.recentCommands]
 * @param {number} [state.turn]
 * @returns {boolean} true if messages were actually trimmed/compacted
 */
function _trimMessages(messages, state = {}) {
  if (!Array.isArray(messages) || messages.length < 2) return false;

  const systemMsg = messages[0];
  const userMsg = messages[1];

  const truncateToolResultsPreserve = (text, maxPerBlock = 4000, maxTotal = 20000) => {
    if (typeof text !== "string" || text.length <= maxTotal) return text;
    const re = /<(command\d+)_result>\n([\s\S]*?)\n<\/\1_result>/g;
    let m;
    const parts = [];
    let matched = false;
    while ((m = re.exec(text)) !== null) {
      matched = true;
      const key = m[1];
      let body = m[2] || "";
      if (body.length > maxPerBlock) {
        body = body.slice(0, maxPerBlock) + "\n...[truncated]...";
      }
      parts.push(`<${key}_result>\n${body}\n</${key}_result>`);
      if (parts.join("").length > maxTotal) break;
    }
    if (!matched) {
      return text.slice(0, maxTotal) + "\n...[tool results truncated]...";
    }
    const out = parts.join("");
    return out.length <= maxTotal ? out : out.slice(0, maxTotal) + "\n...[tool results truncated]...";
  };

  // Find the most recent tool-result message and its matching tool-call message (if present).
  let lastToolResultIdx = -1;
  let refId = null;
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m && m.role === 4 && typeof m.ref_call_id === "string" && m.ref_call_id) {
      lastToolResultIdx = i;
      refId = m.ref_call_id;
      break;
    }
  }

  let lastToolCallIdx = -1;
  if (refId) {
    for (let i = lastToolResultIdx - 1; i >= 0; i--) {
      const m = messages[i];
      if (m && m.role === 2 && m.tool_call_id === refId) {
        lastToolCallIdx = i;
        break;
      }
    }
  }

  // Tail: keep tool-call + tool-result pair, plus anything after it (e.g., force-answer).
  let tailStart = -1;
  if (lastToolResultIdx !== -1) {
    tailStart = lastToolCallIdx !== -1 ? lastToolCallIdx : Math.max(2, lastToolResultIdx - 1);
  } else {
    // No tool results yet: keep the last few messages only.
    tailStart = Math.max(2, messages.length - 4);
  }
  const tail = messages.slice(tailStart);

  // Compact the user message (repo map) when trimming, since it's usually the largest chunk.
  let compactedUser = userMsg;
  let didCompactUser = false;
  if (userMsg && typeof userMsg.content === "string" && userMsg.content.includes("Repo Map")) {
    const q =
      (typeof state.query === "string" && state.query) ||
      userMsg.content.match(/Problem Statement:\s*([^\n]+)/)?.[1]?.trim() ||
      "";
    const compact = `Problem Statement: ${q}\n\nRepo Map: (omitted to reduce payload). Use tree/rg to explore structure if needed.`;
    if (compact.length < userMsg.content.length) {
      compactedUser = { ...userMsg, content: compact };
      didCompactUser = true;
    }
  }

  // Build a compact progress summary to preserve important context across trims.
  const recentCommands = Array.isArray(state.recentCommands) ? state.recentCommands : [];
  const recentFiles = Array.isArray(state.recentFiles) ? state.recentFiles : [];
  const recentPatterns = Array.isArray(state.recentPatterns) ? state.recentPatterns : [];
  const turnNote = Number.isInteger(state.turn) ? ` turn=${state.turn}` : "";

  const summaryLines = [
    `[Context trimmed to reduce payload size.${turnNote}]`,
    recentCommands.length ? `recent_commands: ${recentCommands.slice(-6).map((c) => c.desc).join(" | ")}` : "",
    recentFiles.length ? `recent_files: ${recentFiles.slice(-12).join(", ")}` : "",
    recentPatterns.length ? `rg_patterns: ${recentPatterns.slice(-20).join(", ")}` : "",
    "Continue from the most recent tool results kept below.",
  ].filter(Boolean);

  const summaryMsg = { role: 1, content: summaryLines.join("\n") };

  // If trimming doesn't actually reduce anything, bail.
  // We consider it "useful" if we either compact the user message or drop history.
  const willDropHistory = tailStart > 2;
  if (!didCompactUser && !willDropHistory) return false;

  // Reduce oversized assistant/tool messages in the tail to avoid immediate re-overflow.
  for (const m of tail) {
    if (m && typeof m.content === "string") {
      if (m.role === 2 && m.content.length > 8000) {
        m.content = m.content.slice(0, 8000) + "\n...[assistant content truncated]...";
      }
      if (m.role === 4 && m.content.length > 20000) {
        m.content = truncateToolResultsPreserve(m.content, 4000, 20000);
      }
    }
  }

  messages.length = 0;
  messages.push(systemMsg);
  // Avoid duplicating user message if it's already within the kept tail.
  if (tailStart > 1) {
    messages.push(compactedUser);
  }
  messages.push(summaryMsg, ...tail);
  return true;
}

/**
 * @param {number} maxTurns
 * @param {number} maxCommands
 * @param {number} maxResults
 * @param {boolean} [earlyAnswer]
 * @returns {string}
 */
function _earlyAnswerPromptEnabled() {
  return process.env.YCE_EARLY_ANSWER === "1";
}

function buildSystemPrompt(
  maxTurns = 3,
  maxCommands = 8,
  maxResults = 10,
  earlyAnswer = _earlyAnswerPromptEnabled(),
) {
  return SYSTEM_PROMPT_TEMPLATE
    .replaceAll("{early_answer_section}", earlyAnswer ? EARLY_ANSWER_SECTION : "")
    .replaceAll("{tool_call_adverb}", earlyAnswer ? "purposefully" : "liberally and purposefully")
    .replaceAll("{max_turns}", String(maxTurns))
    .replaceAll("{max_commands}", String(maxCommands))
    .replaceAll("{max_results}", String(maxResults));
}

function buildBootstrapPrompt(maxTurns = 2, maxCommands = 6) {
  return BOOTSTRAP_PROMPT_TEMPLATE
    .replaceAll("{max_turns}", String(maxTurns))
    .replaceAll("{max_commands}", String(maxCommands));
}

function _extractTopDirFromCodebasePath(path = "") {
  const p = String(path || "").replace(/\\/g, "/");
  if (!p.startsWith("/codebase")) return null;
  const rel = p.replace(/^\/codebase\/?/, "");
  if (!rel) return null;
  return rel.split("/")[0] || null;
}

async function _runBootstrapPhase({
  query,
  projectRoot,
  credentialState,
  timeoutMs,
  excludePaths,
  bootstrapTreeDepth,
  bootstrapMaxTurns,
  bootstrapMaxCommands,
  onProgress,
}) {
  const log = (msg) => onProgress?.(`[bootstrap] ${msg}`);
  const hints = { rgPatterns: [], hotDirs: [] };
  let remoteCalls = 0;

  try {
    const { tree: miniMap, depth } = getRepoMap(projectRoot, bootstrapTreeDepth, excludePaths);
    const systemPrompt = buildBootstrapPrompt(bootstrapMaxTurns, bootstrapMaxCommands);
    const userContent = `Problem Statement: ${query}\n\nRepo Map (tree -L ${depth} /codebase):\n\`\`\`text\n${miniMap}\n\`\`\``;

    const messages = [
      { role: 5, content: systemPrompt },
      { role: 1, content: userContent },
    ];

    const toolDefs = getToolDefinitions(bootstrapMaxCommands);
    const executor = new ToolExecutor(projectRoot);

    for (let turn = 0; turn < bootstrapMaxTurns; turn++) {
      log(`Turn ${turn + 1}/${bootstrapMaxTurns}`);
      let respData;
      try {
        remoteCalls += 1;
        respData = await _streamingRequestWithRelayFailover({
          credentialState,
          buildProto: (currentApiKey, currentJwt) =>
            _buildRequest(currentApiKey, currentJwt, messages, toolDefs),
          timeoutMs,
          maxRetries: 2,
        });
      } catch (e) {
        log(`request failed: ${e.code || "UNKNOWN"}`);
        break;
      }

      const [thinking, toolInfo] = _parseResponse(respData);
      if (!toolInfo) break;

      const [toolName, toolArgs] = toolInfo;
      if (toolName !== "restricted_exec") break;

      const callId = randomUUID();
      const argsJson = JSON.stringify(toolArgs);
      const cmds = Object.keys(toolArgs).filter((k) => k.startsWith("command"));

      for (const cmdKey of cmds) {
        const cmd = toolArgs[cmdKey];
        if (!cmd || typeof cmd !== "object") continue;
        if (cmd.type === "rg" && typeof cmd.pattern === "string" && cmd.pattern) {
          hints.rgPatterns.push(cmd.pattern);
        }
        if (cmd.type === "tree" && typeof cmd.path === "string") {
          const top = _extractTopDirFromCodebasePath(cmd.path);
          if (top) hints.hotDirs.push(top);
        }
      }

      const results = await executor.execToolCallAsync(toolArgs);
      messages.push({
        role: 2,
        content: thinking,
        tool_call_id: callId,
        tool_name: "restricted_exec",
        tool_args_json: argsJson,
      });
      messages.push({ role: 4, content: results, ref_call_id: callId });
    }
  } catch {
    // Bootstrap is best-effort. Fall back silently.
  }

  return {
    rgPatterns: [...new Set(hints.rgPatterns)].slice(-30),
    hotDirs: [...new Set(hints.hotDirs)].slice(-12),
    source: "remote",
    remoteCalls,
  };
}

function _resolveProjectPath(projectRoot, relPath) {
  const root = resolve(projectRoot);
  const fullPath = resolve(root, String(relPath || ""));
  const relToRoot = relative(root, fullPath);
  if (!relToRoot || relToRoot === ".." || relToRoot.startsWith(`..${sep}`) || isAbsolute(relToRoot)) {
    return null;
  }
  return fullPath;
}

function _isExistingProjectFile(projectRoot, relPath) {
  const fullPath = _resolveProjectPath(projectRoot, relPath);
  if (!fullPath) return false;
  try {
    return statSync(fullPath).isFile();
  } catch {
    return false;
  }
}

function _filterExistingCandidates(candidates = [], projectRoot) {
  const accepted = [];
  const rejected = [];
  for (const candidate of candidates) {
    const candidatePath = String(candidate?.path || "").replace(/^\/+/, "");
    if (!candidatePath || !_isExistingProjectFile(projectRoot, candidatePath)) {
      if (candidatePath) rejected.push(candidatePath);
      continue;
    }
    accepted.push(candidate);
  }
  return { accepted, rejected };
}

// Marks an answer whose files came from the local prerank pool rather than
// from the remote loop, so a consumer can tell a degraded answer from a real
// one without guessing from the error text.
const LOCAL_PRERANK_ANSWER_SOURCE = "local_prerank";

// A remote round that ends in a request error, a missing tool call, exhausted
// turns or a second empty answer still leaves the engine holding the local
// prerank pool: already ranked, already carrying line ranges, and already
// screened by Jev when the screen ran. Reporting nothing throws that away, so
// these paths hand the pool back instead. The original error travels with it
// untouched — this is a degraded answer offered alongside the failure, not a
// claim that the failure did not happen.
function _localPrerankAnswerFiles(bootstrapHints, projectRoot, maxResults) {
  if (bootstrapHints?.source !== "local") return [];
  const pool = bootstrapHints.candidatePool || bootstrapHints.candidates || [];
  const files = [];
  const byPath = new Map();
  for (const candidate of _filterExistingCandidates(pool, projectRoot).accepted) {
    if (files.length >= Math.max(1, Number(maxResults) || 10)) break;
    const rel = String(candidate?.path || "").replace(/^\/+/, "");
    const fullPath = rel ? _resolveProjectPath(projectRoot, rel) : null;
    if (!fullPath) continue;
    const ranges = (Array.isArray(candidate.ranges) ? candidate.ranges : [])
      .filter((range) => Array.isArray(range) && Number.isFinite(range[0]) && Number.isFinite(range[1]))
      .map(([start, end]) => [start, end]);
    // A candidate the prerank scored on its path or its directory alone has no
    // matched lines to point at. Synthesising [[1, 1]] made that render as
    // "L1-1", which reads as "the answer is on line 1" — it is not. Hand the
    // empty range list through and let the renderer say the lines are unknown,
    // the same wording the verification leads already use.
    _mergeAnswerFile(files, byPath, { path: rel, full_path: fullPath, ranges });
  }
  return files;
}

// Renders an answer entry's line ranges for human output. Mirrors the wording
// of _formatLocalPrerankCandidates so a range-less file reads the same whether
// it arrives as a verification lead or as a degraded answer.
function _formatAnswerRanges(ranges) {
  return Array.isArray(ranges) && ranges.length
    ? ranges.map(([start, end]) => `L${start}-${end}`).join(", ")
    : "lines unknown";
}

function _formatLocalPrerankCandidates(candidates = [], maxCandidates = 20, projectRoot = null) {
  const source = projectRoot
    ? _filterExistingCandidates(candidates, projectRoot).accepted
    : candidates;
  const rows = [];
  for (const candidate of source.slice(0, maxCandidates)) {
    if (!candidate || !candidate.path) continue;
    const ranges = Array.isArray(candidate.ranges) && candidate.ranges.length
      ? candidate.ranges.map(([start, end]) => `L${start}-${end}`).join(", ")
      : "lines unknown";
    const reasons = Array.isArray(candidate.reasons) && candidate.reasons.length
      ? ` — ${candidate.reasons.join(", ")}`
      : "";
    rows.push(`- /codebase/${String(candidate.path).replace(/^\/+/, "")} (${ranges})${reasons}`);
  }
  return rows.length
    ? `# Local Prerank Verification Leads\nThese paths were verified on disk and should guide inspection; they do not replace the repo map. Preserve exact path spelling in the final ANSWER and return files, not grep keywords alone.\n${rows.join("\n")}`
    : "";
}

function _selectJevCandidates(candidates = [], maxCandidates = 20, diversify = false) {
  if (candidates.length <= maxCandidates) return candidates;
  if (!diversify) return candidates.slice(0, maxCandidates);

  // For CJK/semantic-gap queries, lexical rank is intentionally weak. Keep
  // the strongest source area together so a nested repository is not drowned
  // out by a larger sibling app before the semantic screen sees it.
  const groups = new Map();
  for (const candidate of candidates) {
    const parts = String(candidate?.path || "").split("/");
    const topDir = parts.length > 1 ? parts[0] : ".";
    const group = groups.get(topDir) || [];
    group.push(candidate);
    groups.set(topDir, group);
  }
  const dominant = [...groups.values()].sort((left, right) => right.length - left.length)[0] || [];
  const byPath = new Map(candidates.map((candidate) => [candidate.path, candidate]));
  const selected = [];
  const add = (candidate) => {
    if (candidate && !selected.includes(candidate) && selected.length < maxCandidates) selected.push(candidate);
  };
  for (const candidate of dominant) {
    add(candidate);
    const path = String(candidate?.path || "");
    const testMatch = path.match(/^(.*)_test(\.[^.]+)$/);
    const pairedPath = testMatch ? `${testMatch[1]}${testMatch[2]}` : `${path.replace(/(\.[^.]+)$/, "_test$1")}`;
    add(byPath.get(pairedPath));
    if (selected.length >= maxCandidates) break;
  }
  for (const candidate of candidates) {
    add(candidate);
    if (selected.length >= maxCandidates) break;
  }
  return selected;
}

// ─── Jev screen key lease ──────────────────────────────────
// The Jev screen key is leased from the relay pool (POST /yce/jev-lease) and
// its token usage is reported back (POST /yce/jev-usage). These deliberately
// do not reuse the windsurf lease helpers: their request bodies carry
// windsurf-only fields, and they write the module-level relay failure state
// that the main search surfaces to the user — an optional prerank screen must
// never be reported as "YCE relay key lease failed". Failures are values, so
// the caller can fall back to the local env key without any thrown error.

// The two terminal verdicts /yce/jev-lease can return, mapped to the skip
// reason each one lands on. 403 JEV_NOT_ENTITLED means this user has no screen
// entitlement; 503 JEV_POOL_EXHAUSTED means the pool holds no usable entry at
// all ("no money"). Both are the relay's final word, so the local env key must
// stay untouched — reaching for it would quietly re-enable a screen the relay
// just refused to fund. Everything else — 503 NO_JEV_KEY (every candidate is
// merely cooling down), 503 JEV_SCHEDULER_UNAVAILABLE, 500
// JEV_POOL_LOAD_FAILED, transport failures, and any code an older or newer
// relay invents — is non-terminal and keeps the env fallback. That default
// direction is deliberate: the relay fails closed, the engine fails open, so a
// code the engine does not recognize never silently disables a paying user's
// screen.
const JEV_TERMINAL_LEASE_CODES = new Map([
  ["JEV_NOT_ENTITLED", "not_entitled"],
  ["JEV_POOL_EXHAUSTED", "pool_exhausted"],
]);

function _jevLeaseFailure(code, error) {
  return { ok: false, code, error, terminal: JEV_TERMINAL_LEASE_CODES.has(code) };
}

async function _leaseJevKey({ timeoutMs = JEV_LEASE_TIMEOUT_MS, signal = null } = {}) {
  const relayUrl = _normalizeRelayUrl(process.env.YCE_RELAY_URL) || DEFAULT_YCE_RELAY_ORIGIN;
  const relayToken = String(process.env.YCE_RELAY_TOKEN || "").trim();
  if (!relayToken) {
    return _jevLeaseFailure("MISSING_RELAY_TOKEN", "missing relay token (set YCE_RELAY_TOKEN)");
  }

  const startedAt = Date.now();
  try {
    const timeoutSignal = AbortSignal.timeout(Math.max(250, Number(timeoutMs) || JEV_LEASE_TIMEOUT_MS));
    const response = await fetch(`${relayUrl}/yce/jev-lease`, {
      method: "POST",
      headers: {
        "Accept": "application/json",
        "Authorization": `Bearer ${relayToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({}),
      signal: signal ? AbortSignal.any([timeoutSignal, signal]) : timeoutSignal,
    });
    // Every non-200 becomes an error value carrying the relay's own code, so
    // the caller can tell a terminal verdict from a transient one. Never a
    // silent skip: the diagnostics always say what the relay answered.
    if (!response.ok) {
      const payload = await response.json().catch(() => ({}));
      const code = String(payload?.code || "").trim() || `HTTP ${response.status}`;
      const message = String(payload?.error || payload?.message || "").trim();
      return { ..._jevLeaseFailure(code, message ? `${code}: ${message}` : code), elapsedMs: Date.now() - startedAt };
    }
    const payload = await response.json().catch(() => ({}));
    const apiKey = String(payload?.api_key || "").trim();
    if (!apiKey) {
      return {
        ..._jevLeaseFailure(
          "EMPTY_LEASE_RESPONSE",
          `HTTP ${response.status}: lease response carried no api_key`,
        ),
        elapsedMs: Date.now() - startedAt,
      };
    }
    return {
      ok: true,
      apiKey,
      keyId: String(payload?.key_id || "").trim(),
      leaseId: String(payload?.lease_id || "").trim(),
      relayUrl,
      relayToken,
      leaseExpiresAt: String(payload?.lease_expires_at || "").trim(),
      selectionReason: String(payload?.selection_reason || "").trim(),
      baseUrl: String(payload?.base_url || "").trim(),
      model: String(payload?.model || "").trim(),
      elapsedMs: Date.now() - startedAt,
    };
  } catch (error) {
    // Timeouts and network errors mean the relay could not be reached at all,
    // which says nothing about entitlement — keep the env fallback.
    return {
      ..._jevLeaseFailure("JEV_LEASE_TRANSPORT_ERROR", `jev lease error: ${error?.message || String(error)}`),
      elapsedMs: Date.now() - startedAt,
    };
  }
}

// jevScreen reports transport failures as reason="http_<status>"; the receipt
// wants the numeric status so the relay can cool the pooled key down.
function _jevScreenStatusCode(reason) {
  const match = /^http_(\d+)$/.exec(String(reason || ""));
  const status = match ? Number(match[1]) : NaN;
  return Number.isFinite(status) ? status : null;
}

async function _reportJevUsage(lease, {
  ok = false,
  inputTokens = null,
  outputTokens = null,
  statusCode = null,
  errorCode = "",
  durationMs = null,
} = {}) {
  if (!lease?.relayUrl || !lease?.relayToken || !lease?.keyId) return false;
  const count = (value) => (typeof value === "number" && Number.isFinite(value) ? value : null);
  const body = JSON.stringify({
    key_id: lease.keyId,
    lease_id: lease.leaseId || "",
    ok: ok === true,
    input_tokens: count(inputTokens),
    output_tokens: count(outputTokens),
    status_code: count(statusCode),
    error_code: String(errorCode || "").slice(0, 128),
    duration_ms: count(durationMs),
  });
  let lastError = "";
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const response = await fetch(`${lease.relayUrl}/yce/jev-usage`, {
        method: "POST",
        headers: {
          "Accept": "application/json",
          "Authorization": `Bearer ${lease.relayToken}`,
          "Content-Type": "application/json",
        },
        body,
        signal: AbortSignal.timeout(3000),
      });
      if (response.ok) {
        lease.lastUsageError = "";
        return true;
      }
      const payload = await response.json().catch(() => ({}));
      lastError = String(payload?.error || `HTTP ${response.status}`);
      // 4xx (an unknown lease_id, say) means the receipt itself is invalid and
      // retrying cannot repair it.
      if (response.status >= 400 && response.status < 500 && response.status !== 408 && response.status !== 429) {
        break;
      }
    } catch (error) {
      lastError = error?.message || String(error);
    }
    if (attempt < 2) await _sleep(150 * (2 ** attempt));
  }
  lease.lastUsageError = lastError || "jev usage receipt was not acknowledged";
  return false;
}

// The receipt rides the same pending-report set as the main search usage
// receipts, so search() flushes it in its finally block instead of paying for
// it inside the prerank phase.
function _reportJevUsageBackground(lease, info) {
  const pending = _reportJevUsage(lease, info)
    .catch(() => {})
    .finally(() => _pendingUsageReports.delete(pending));
  _pendingUsageReports.add(pending);
  return pending;
}

async function _runLocalBootstrapPhase({
  query,
  projectRoot,
  excludePaths,
  pathPrefixes = [],
  maxResults,
  noJevScreen = false,
  // Pre-dispatched with the main /yce/lease-key response, so it costs no
  // round trip of its own. null = this relay never said (old server, BYOK or
  // a local YCE_API_KEY), which keeps the pre-W5 behavior.
  jevScreenEnabled = null,
  onProgress,
}) {
  const startedAt = Date.now();
  const entitled = typeof jevScreenEnabled === "boolean" ? jevScreenEnabled : null;
  // The relay's jev lease is only a Redis lease_id→entry record plus a
  // lease_count statistic — it holds no pool slot and no user concurrency
  // budget (verified against jev_lease.go / tinyfishscheduler). So when the
  // relay has explicitly said this user is entitled, the lease can be sent
  // before the local prerank and overlap its 0.4–2.4s instead of adding its
  // own 0.3–2.2s afterwards. An unused prefetched lease costs the relay one
  // lease_count increment and nothing else; no usage receipt is sent for it.
  // A null entitlement (old relay, BYOK) keeps the sequential path: those
  // users have the env-key fallback and the relay never promised anything.
  const prefetchLease = entitled === true && !noJevScreen && process.env.YCE_JEV_LEASE_PREFETCH !== "0";
  const prefetchAbort = prefetchLease ? new AbortController() : null;
  const prefetchedLease = prefetchLease ? _leaseJevKey({ signal: prefetchAbort.signal }) : null;
  // A narrowed search scores the prefixes themselves instead of the project's
  // top-level directories: enumerateScorableFiles accepts nested paths, so the
  // walk starts at the requested subtrees and never visits their siblings.
  const topDirs = pathPrefixes.length > 0
    ? pathPrefixes
    : _listTopLevelDirs(projectRoot, excludePaths);
  const local = scoreFiles(query, projectRoot, topDirs, excludePaths, {
    maxResults,
    candidateLimit: Math.max(80, Number(maxResults) || 10),
  });
  const validatedCandidates = _filterExistingCandidates(local.candidatePool || [], projectRoot);
  let candidates = pathPrefixes.length > 0
    ? validatedCandidates.accepted.filter((candidate) => _matchesPathPrefix(candidate?.path, pathPrefixes))
    : validatedCandidates.accepted;
  const jevCandidates = _selectJevCandidates(candidates, LOCAL_JEV_MAX_CANDIDATES, local.semanticGap === true);
  const jev = {
    attempted: false,
    success: false,
    elapsedMs: 0,
    inputTokens: null,
    outputTokens: null,
    topProbability: null,
    // null = the screen never returned a ranking; false = it did but its top
    // probability sat under JEV_TOP_PROBABILITY_FLOOR, so the local ranking
    // was kept; true = the pool was reordered by Jev's probabilities.
    reorderApplied: null,
    skipReason: null,
    // null until key acquisition is actually attempted, so W7 can tell
    // "never reached the screen" apart from "reached it and got nothing".
    keySource: null,
    keyId: null,
    leaseError: null,
    // true = the lease was sent before prerank and overlapped it; false = it
    // was sent after prerank decided the screen would run; null = never sent.
    leasePrefetched: null,
    leaseElapsedMs: null,
    // true|false from the relay, null when it never said.
    entitled,
    // Milliseconds left on a cooldown opened by earlier screen failures; null
    // when no cooldown was in effect for this run.
    cooldownRemainingMs: null,
  };
  // Read once, before any screen decision: a cooldown opened by the previous
  // searches is the reason this one does not spend its 5s wall again.
  const jevCooldown = noJevScreen ? { active: false, remainingMs: 0 } : readJevCooldown();
  let jevPoolApplied = false;
  // Nothing awaits a prefetched lease the screen will not use; the fetch is
  // aborted so a slow relay does not keep this process alive for nothing.
  const discardPrefetchedLease = () => {
    if (!prefetchedLease) return;
    prefetchAbort.abort();
    prefetchedLease.catch(() => {});
  };

  if (!local.lowConfidence) {
    jev.skipReason = "high_confidence";
    discardPrefetchedLease();
  } else if (noJevScreen) {
    jev.skipReason = "disabled_by_flag";
  } else if (jev.entitled === false) {
    // The main lease already told us this user has no screen entitlement, so
    // /yce/jev-lease could only answer 403. Not sending it is the whole point:
    // an unentitled user pays zero extra round trips. keySource stays null
    // because no key was ever reached for, and TYPESAFE_API_KEY is not read —
    // "no entitlement" and "no money" must not quietly fall back to a local
    // key.
    jev.skipReason = "not_entitled";
  } else if (jevCandidates.length === 0) {
    jev.skipReason = "no_candidates";
    discardPrefetchedLease();
  } else if (jevCooldown.active) {
    // The screen failed on the previous searches; asking it again right away
    // would only spend the same wall and fail the same way. The local ranking
    // below is exactly what a failed screen falls back to anyway.
    jev.skipReason = "cooldown";
    jev.cooldownRemainingMs = jevCooldown.remainingMs;
    discardPrefetchedLease();
  } else {
    // Lease first, use second. The relay pool is the preferred source, the
    // local env key is the fallback, and a relay failure is always recorded
    // on the diagnostics rather than degrading into a silent skip.
    jev.leasePrefetched = Boolean(prefetchedLease);
    const lease = prefetchedLease ? await prefetchedLease : await _leaseJevKey();
    jev.leaseElapsedMs = Number.isFinite(lease.elapsedMs) ? lease.elapsedMs : null;
    if (!lease.ok) jev.leaseError = lease.error;
    // A terminal verdict ends the attempt right here. The env key is not even
    // read: 403 JEV_NOT_ENTITLED and 503 JEV_POOL_EXHAUSTED are the relay
    // saying this screen must not run, and a local key would override that.
    const terminalSkipReason = lease.ok || !lease.terminal
      ? null
      : JEV_TERMINAL_LEASE_CODES.get(lease.code) || null;
    const envKey = terminalSkipReason ? "" : String(process.env.TYPESAFE_API_KEY || "").trim();
    if (lease.ok) {
      jev.keySource = "relay";
      jev.keyId = lease.keyId || null;
    } else {
      jev.keySource = envKey ? "env_fallback" : "none";
    }
    const apiKey = lease.ok ? lease.apiKey : envKey;
    if (!apiKey) {
      jev.skipReason = terminalSkipReason || "missing_api_key";
    } else {
      jev.attempted = true;
      onProgress?.(`[prerank] Jev choice screen candidates=${jevCandidates.length} key=${jev.keySource}`);
      let screened = null;
      try {
        screened = await screenCandidates({
          query,
          projectRoot,
          candidates: jevCandidates,
          apiKey,
          timeoutMs: 5000,
          maxCandidates: LOCAL_JEV_MAX_CANDIDATES,
          skeletonChars: 400,
          ...(lease.ok && lease.baseUrl ? { endpoint: lease.baseUrl } : {}),
          ...(lease.ok && lease.model ? { model: lease.model } : {}),
        });
      } finally {
        // Failure receipts matter as much as success ones: they are what lets
        // the relay cool a bad pooled key down.
        if (lease.ok) {
          _reportJevUsageBackground(lease, {
            ok: screened?.ok === true,
            inputTokens: screened?.inputTokens ?? null,
            outputTokens: screened?.outputTokens ?? null,
            statusCode: _jevScreenStatusCode(screened?.reason),
            errorCode: screened?.ok === true ? "" : String(screened?.reason || "request_failed"),
            durationMs: screened?.elapsedMs ?? null,
          });
        }
      }
      jev.success = screened.ok === true;
      jev.elapsedMs = screened.elapsedMs || 0;
      jev.inputTokens = screened.inputTokens ?? null;
      jev.outputTokens = screened.outputTokens ?? null;
      jev.topProbability = screened.topProbability ?? null;
      jev.skipReason = screened.ok ? null : screened.reason || "request_failed";
      const afterScreen = recordJevScreenOutcome({
        ok: screened.ok === true,
        reason: jev.skipReason,
        attempted: true,
      });
      if (afterScreen.active) jev.cooldownRemainingMs = afterScreen.remainingMs;
      if (screened.ok && Array.isArray(screened.candidates)) {
        jev.reorderApplied = !(
          Number.isFinite(screened.topProbability) && screened.topProbability < JEV_TOP_PROBABILITY_FLOOR
        );
      }
      if (screened.ok && Array.isArray(screened.candidates) && jev.reorderApplied) {
        jevPoolApplied = true;
        const byPath = new Map(screened.candidates.map((item) => [item.path, item]));
        candidates = [...candidates].sort((left, right) => {
          const leftProbability = byPath.get(left.path)?.probability;
          const rightProbability = byPath.get(right.path)?.probability;
          const leftRank = Number.isFinite(leftProbability) ? leftProbability : -1;
          const rightRank = Number.isFinite(rightProbability) ? rightProbability : -1;
          return rightRank - leftRank || Number(right.score || 0) - Number(left.score || 0) || left.path.localeCompare(right.path);
        }).map((candidate) => {
          const screenedCandidate = byPath.get(candidate.path);
          if (!screenedCandidate) return candidate;
          return {
            ...candidate,
            score: screenedCandidate.probability,
            reasons: [...(candidate.reasons || []), `jev=${screenedCandidate.probability.toFixed(2)}`],
          };
        });
      }
    }
  }

  const selected = candidates.slice(0, Math.max(1, Number(maxResults) || 10));
  const hotDirs = [...new Set(selected.map((candidate) => String(candidate.path || "").split("/")[0]).filter(Boolean))].slice(0, 12);
  // Same rule as the scorer's own patterns: a declaration name only earns a
  // grep slot when it touches the query. Unfiltered, names like `message` or
  // `config` turn a targeted search into a repository-wide one.
  const rgPatterns = [...new Set([
    ...(local.rgPatterns || []),
    ...selectQueryRelevantNames(
      selected.flatMap((candidate) => candidate.declarationNames || []),
      local.queryTerms || [],
    ),
  ])].filter((pattern) => (
    isCjkToken(pattern) ? String(pattern).length >= 2 : String(pattern).length >= 3
  )).slice(0, 30);
  const exposedCandidates = (jevPoolApplied || local.semanticGap
    ? (jevPoolApplied ? candidates : jevCandidates)
    : candidates).slice(0, LOCAL_PRERANK_EXPOSED_CANDIDATES);

  return {
    rgPatterns,
    hotDirs,
    candidates: selected,
    candidatePool: exposedCandidates,
    source: "local",
    remoteCalls: 0,
    // Keep the local score budget separate from the optional Jev network
    // round-trip; the acceptance budget is for local pre-ranking itself.
    prerankElapsedMs: local.elapsedMs,
    prerankTotalElapsedMs: Date.now() - startedAt,
    prerankCandidates: selected.length,
    prerankLexicalHits: local.lexicalHits,
    prerankConfidence: local.lowConfidence ? "low" : "high",
    prerankIndexMode: local.indexMode,
    prerankIndexHits: local.indexHits,
    prerankIndexMisses: local.indexMisses,
    prerankIndexLoadMs: local.indexLoadMs,
    prerankIndexSaveMs: local.indexSaveMs,
    localScoreElapsedMs: local.elapsedMs,
    candidatePaths: exposedCandidates.map((candidate) => candidate.path),
    candidatePathsRejected: validatedCandidates.rejected,
    jev,
  };
}

// ─── Tool Schema ───────────────────────────────────────────

function _buildCommandSchema(n) {
  return {
    type: "object",
    description: `Command ${n} to execute. Must be one of: rg, readfile, tree, ls, glob, or the strictly allowlisted Windows powershell process query.`,
    oneOf: [
      {
        properties: {
          type: { type: "string", const: "rg", description: "Search for patterns in files using ripgrep." },
          pattern: { type: "string", description: "The regex pattern to search for." },
          path: { type: "string", description: "The path to search in." },
          include: { type: "array", items: { type: "string" }, description: "File patterns to include." },
          exclude: { type: "array", items: { type: "string" }, description: "File patterns to exclude." },
        },
        required: ["type", "pattern", "path"],
      },
      {
        properties: {
          type: { type: "string", const: "readfile", description: "Read contents of a file with optional line range." },
          file: { type: "string", description: "Path to the file to read." },
          start_line: { type: "integer", description: "Starting line number (1-indexed)." },
          end_line: { type: "integer", description: "Ending line number (1-indexed)." },
        },
        required: ["type", "file"],
      },
      {
        properties: {
          type: { type: "string", const: "tree", description: "Display directory structure as a tree." },
          path: { type: "string", description: "Path to the directory." },
          levels: { type: "integer", description: "Number of directory levels." },
        },
        required: ["type", "path"],
      },
      {
        properties: {
          type: { type: "string", const: "ls", description: "List files in a directory." },
          path: { type: "string", description: "Path to the directory." },
          long_format: { type: "boolean" },
          all: { type: "boolean" },
        },
        required: ["type", "path"],
      },
      {
        properties: {
          type: { type: "string", const: "glob", description: "Find files matching a glob pattern." },
          pattern: { type: "string" },
          path: { type: "string" },
          type_filter: { type: "string", enum: ["file", "directory", "all"] },
        },
        required: ["type", "pattern", "path"],
      },
      {
        properties: {
          type: { type: "string", const: "powershell", description: "Run only the strict Windows process query; never provide a pipeline, semicolon, or another PowerShell statement." },
          command: { type: "string", description: "Exact legacy Get-CimInstance Win32_Process or exact ProcessId filter query. No extra arguments or attached commands." },
        },
        required: ["type", "command"],
      },
    ],
  };
}

/**
 * @param {number} maxCommands
 * @returns {string}
 */
function getToolDefinitions(maxCommands = 8) {
  const props = {};
  for (let i = 1; i <= maxCommands; i++) {
    props[`command${i}`] = _buildCommandSchema(i);
  }
  const tools = [
    {
      type: "function",
      function: {
        name: "restricted_exec",
        description: "Execute restricted commands (rg, readfile, tree, ls, glob, or the strict Windows process query) in parallel.",
        parameters: { type: "object", properties: props, required: ["command1"] },
      },
    },
    {
      type: "function",
      function: {
        name: "answer",
        description: "Final answer with relevant files and line ranges.",
        parameters: {
          type: "object",
          properties: { answer: { type: "string", description: "The final answer in XML format." } },
          required: ["answer"],
        },
      },
    },
  ];
  return JSON.stringify(tools);
}

// ─── Credentials ───────────────────────────────────────────

function isUsableLeasedApiKey(apiKey) {
  const key = String(apiKey || "").trim();
  if (!key) return false;
  if (key.startsWith("sk-")) return true;
  // Accept known session-token shapes from the key pool without branding them.
  if (key.includes("session-token")) return true;
  return key.length >= 32;
}

let _leasedRelay = null;
let _lastRelayError = "";
let _lastRelayFailure = null;
let _relayQuotaBlockedUntilMs = 0;
let _relayLeaseBackoffUntilMs = 0;

const _sleep = (delayMs) => new Promise((resolve) => setTimeout(resolve, delayMs));

// Server backoff windows only help if they survive the process, and every CLI
// invocation is a fresh process. Persist the windows to a small state file so
// the next invocation fails fast locally instead of re-hitting the same 429.
let _relayStateFile = process.env.YCE_RELAY_STATE_FILE ||
  join(homedir(), ".cache", "yce-engine", "relay-state.json");
let _relayStateLoaded = false;
let _relayStatePersistEnabled = process.env.YCE_RELAY_STATE_PERSIST !== "0";

function _loadPersistedRelayState() {
  if (_relayStateLoaded) return;
  _relayStateLoaded = true;
  if (!_relayStatePersistEnabled) return;
  try {
    const raw = JSON.parse(readFileSync(_relayStateFile, "utf-8"));
    const now = Date.now();
    if (Number.isFinite(raw?.quotaBlockedUntilMs) && raw.quotaBlockedUntilMs > now) {
      _relayQuotaBlockedUntilMs = raw.quotaBlockedUntilMs;
    }
    if (Number.isFinite(raw?.leaseBackoffUntilMs) && raw.leaseBackoffUntilMs > now) {
      _relayLeaseBackoffUntilMs = raw.leaseBackoffUntilMs;
    }
    if ((_relayQuotaBlockedUntilMs > now || _relayLeaseBackoffUntilMs > now) &&
        raw.lastFailure && typeof raw.lastFailure === "object") {
      _lastRelayFailure = raw.lastFailure;
    }
  } catch {
    // Missing or corrupt state file means no active backoff.
  }
}

function _persistRelayState() {
  if (!_relayStatePersistEnabled) return;
  try {
    const now = Date.now();
    if (_relayQuotaBlockedUntilMs <= now && _relayLeaseBackoffUntilMs <= now) {
      rmSync(_relayStateFile, { force: true });
      return;
    }
    mkdirSync(dirname(_relayStateFile), { recursive: true });
    writeFileSync(_relayStateFile, JSON.stringify({
      quotaBlockedUntilMs: _relayQuotaBlockedUntilMs,
      leaseBackoffUntilMs: _relayLeaseBackoffUntilMs,
      lastFailure: _lastRelayFailure,
    }));
  } catch {
    // State persistence must never break the search flow.
  }
}

function _parseRetryAfterSeconds(response, payload = {}) {
  const payloadSeconds = Number(payload?.retry_after_seconds);
  if (Number.isFinite(payloadSeconds) && payloadSeconds > 0) {
    return Math.ceil(payloadSeconds);
  }
  const header = String(response?.headers?.get?.("retry-after") || "").trim();
  if (!header) return 0;
  const numericSeconds = Number(header);
  if (Number.isFinite(numericSeconds) && numericSeconds > 0) {
    return Math.ceil(numericSeconds);
  }
  const retryAtMs = Date.parse(header);
  if (!Number.isFinite(retryAtMs)) return 0;
  return Math.max(1, Math.ceil((retryAtMs - Date.now()) / 1000));
}

function _formatRelayFailure(failure, relayUrl) {
  const retry = failure?.retryAfterSeconds > 0
    ? ` retry-after=${failure.retryAfterSeconds}s`
    : "";
  return `relay lease failed: HTTP ${failure?.status || 0}${failure?.code ? ` ${failure.code}` : ""}${retry} from ${relayUrl}/yce/lease-key`;
}

function _recordRelayFailure(response, payload, relayUrl) {
  const status = Number(response?.status) || 0;
  const code = String(payload?.code || "").trim();
  const retryAfterSeconds = _parseRetryAfterSeconds(response, payload);
  const resetAt = String(payload?.reset_at || "").trim();
  const resetAtMs = Date.parse(resetAt);
  const inferredRetryable = code === "UPSTREAM_CAPACITY_BACKOFF" ||
    code === "RATE_LIMITED" ||
    code === "POOL_BUSY" ||
    code === "USER_BUSY";
  const failure = {
    status,
    code,
    retryable: typeof payload?.retryable === "boolean"
      ? payload.retryable
      : inferredRetryable,
    retryAfterSeconds,
    resetAt,
    scope: String(payload?.scope || "").trim(),
    message: String(payload?.error || payload?.message || "").trim(),
    period: String(payload?.period || "").trim(),
    used: Number.isFinite(Number(payload?.used)) ? Number(payload.used) : null,
    limit: Number.isFinite(Number(payload?.limit)) ? Number(payload.limit) : null,
  };
  _lastRelayFailure = failure;
  _lastRelayError = _formatRelayFailure(failure, relayUrl);

  const now = Date.now();
  if (code === "QUOTA_EXCEEDED") {
    // A current server supplies reset_at. Older servers get a short local
    // suppression window so repeated calls do not hammer the same 429.
    _relayQuotaBlockedUntilMs = Number.isFinite(resetAtMs) && resetAtMs > now
      ? resetAtMs
      : now + 60_000;
  }
  if ((code === "UPSTREAM_CAPACITY_BACKOFF" || code === "RATE_LIMITED") && retryAfterSeconds > 0) {
    _relayLeaseBackoffUntilMs = Math.max(
      _relayLeaseBackoffUntilMs,
      now + retryAfterSeconds * 1000,
    );
  }
  _persistRelayState();
  return failure;
}

// A CLI invocation must never sleep for minutes because the server sent a
// large Retry-After; beyond this cap we fail fast with the structured error.
const MAX_LEASE_WAIT_MS = 20_000;

function _cachedRelayFailure(now = Date.now()) {
  _loadPersistedRelayState();
  if (_relayQuotaBlockedUntilMs > now) {
    const retryAfterSeconds = Math.max(1, Math.ceil((_relayQuotaBlockedUntilMs - now) / 1000));
    return {
      ...(_lastRelayFailure || {}),
      status: _lastRelayFailure?.status || 429,
      code: "QUOTA_EXCEEDED",
      retryable: false,
      retryAfterSeconds,
    };
  }
  if (_relayLeaseBackoffUntilMs > now) {
    const retryAfterSeconds = Math.max(1, Math.ceil((_relayLeaseBackoffUntilMs - now) / 1000));
    return {
      ...(_lastRelayFailure || {}),
      code: _lastRelayFailure?.code || "UPSTREAM_CAPACITY_BACKOFF",
      retryable: true,
      retryAfterSeconds,
    };
  }
  return null;
}

function _relayFailureError(fallbackCode, details = {}) {
  const failure = _lastRelayFailure;
  if (!failure) {
    return new YceEngineError(
      _lastRelayError || "relay key pool is temporarily unavailable",
      fallbackCode,
      details,
    );
  }
  return new YceEngineError(
    failure.message || _lastRelayError || "relay key pool is temporarily unavailable",
    failure.code || fallbackCode,
    {
      status: failure.status,
      retryable: failure.retryable,
      retryAfterSeconds: failure.retryAfterSeconds,
      resetAt: failure.resetAt,
      scope: failure.scope,
      period: failure.period,
      used: failure.used,
      limit: failure.limit,
      ...details,
    },
  );
}

/**
 * Headers required by the public YCE protocol proxy (scheme B):
 * Authorization: Bearer <YCE_RELAY_TOKEN>
 * X-YCE-Lease-Id: <lease_id from /yce/lease-key>
 * X-YCE-Key-Id: optional, must match lease when set
 * @param {Object|null} [usageContext]
 * @returns {Record<string, string>}
 */
function _protocolAuthHeaders(usageContext = null) {
  const relayToken = String(
    usageContext?.relayToken || _leasedRelay?.relayToken || process.env.YCE_RELAY_TOKEN || "",
  ).trim();
  const leaseId = String(
    usageContext?.leaseId || _leasedRelay?.leaseId || "",
  ).trim();
  const keyId = String(
    usageContext?.keyId || _leasedRelay?.keyId || "",
  ).trim();
  /** @type {Record<string, string>} */
  const headers = {};
  if (relayToken) headers["Authorization"] = `Bearer ${relayToken}`;
  if (leaseId) headers["X-YCE-Lease-Id"] = leaseId;
  if (keyId) headers["X-YCE-Key-Id"] = keyId;
  return headers;
}

function _usesPublicYceProtocolProxy() {
  const bases = [API_BASE, AUTH_BASE].map((v) => String(v || "").toLowerCase());
  return bases.some((b) => b.includes("/yce/api") || b.includes("/yce/auth") || b.includes("yce.aigy.de"));
}

async function _requestRelayLease({
  excludeKeyIds = [],
  retryAttempt = 0,
  sleep = _sleep,
  random = Math.random,
} = {}) {
  const normalizedExclusions = [...new Set(
    (excludeKeyIds || []).map((value) => String(value || "").trim()).filter(Boolean),
  )];
  const normalizedRetryAttempt = retryAttempt === 1 ? 1 : 0;
  const relayUrl = _normalizeRelayUrl(process.env.YCE_RELAY_URL) || DEFAULT_YCE_RELAY_ORIGIN;
  const relayToken = String(process.env.YCE_RELAY_TOKEN || "").trim();
  if (!relayToken) {
    _lastRelayError = "missing relay token (set YCE_RELAY_TOKEN)";
    return null;
  }

  const cachedFailure = _cachedRelayFailure();
  if (cachedFailure?.code === "QUOTA_EXCEEDED") {
    _lastRelayFailure = cachedFailure;
    _lastRelayError = _formatRelayFailure(cachedFailure, relayUrl);
    return null;
  }
  if (cachedFailure?.retryAfterSeconds > 0) {
    const waitMs = cachedFailure.retryAfterSeconds * 1000 + Math.floor(random() * 250);
    if (waitMs > MAX_LEASE_WAIT_MS) {
      _lastRelayFailure = cachedFailure;
      _lastRelayError = _formatRelayFailure(cachedFailure, relayUrl);
      return null;
    }
    await sleep(waitMs);
  }
  _lastRelayError = "";
  _lastRelayFailure = null;

  // The lease is the first request of a run; install the tuned dispatcher
  // before it so the connection it opens lands in the reusable pool.
  await _installTunedDispatcher();

  try {
    for (let attempt = 0; attempt < 2; attempt++) {
      const response = await fetch(`${relayUrl}/yce/lease-key`, {
        method: "POST",
        headers: {
          "Accept": "application/json",
          "Authorization": `Bearer ${relayToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          exclude_key_ids: normalizedExclusions,
          retry_attempt: normalizedRetryAttempt,
          supports_bounded_key_failover: true,
        }),
        signal: AbortSignal.timeout(10_000),
      });

      if (!response.ok) {
        const errorPayload = await response.json().catch(() => ({}));
        const failure = _recordRelayFailure(response, errorPayload, relayUrl);
        const waitMs = failure.retryAfterSeconds * 1000 + Math.floor(random() * 250);
        const shouldWaitOnce = attempt === 0 &&
          failure.retryAfterSeconds > 0 &&
          waitMs <= MAX_LEASE_WAIT_MS &&
          [
            "UPSTREAM_CAPACITY_BACKOFF",
            "RATE_LIMITED",
            "POOL_BUSY",
            "USER_BUSY",
          ].includes(failure.code);
        if (shouldWaitOnce) {
          await sleep(waitMs);
          continue;
        }
        return null;
      }

      const payload = await response.json();
      const apiKey = String(payload?.api_key || "").trim();
      if (!isUsableLeasedApiKey(apiKey)) return null;

      _lastRelayError = "";
      _lastRelayFailure = null;
      _relayQuotaBlockedUntilMs = 0;
      _relayLeaseBackoffUntilMs = 0;
      _persistRelayState();
      return {
        apiKey,
        keyId: String(payload?.key_id || "").trim(),
        leaseId: String(payload?.lease_id || "").trim(),
        relayUrl,
        relayToken,
        retryAttempt: normalizedRetryAttempt,
        leaseExpiresAt: String(payload?.lease_expires_at || "").trim(),
        // Optional server capability fields; absent on older servers.
        leaseReusable: typeof payload?.lease_reusable === "boolean" ? payload.lease_reusable : undefined,
        maxStreamCalls: Number.isFinite(Number(payload?.max_stream_calls)) && Number(payload.max_stream_calls) > 0
          ? Number(payload.max_stream_calls)
          : undefined,
        usageMode: String(payload?.usage_mode || "").trim() || undefined,
        validationSource: String(payload?.validation_source || "").trim() || undefined,
        // Pre-dispatched Jev screen entitlement. Unlike the capability fields
        // above this one is null (not undefined) when the server omits it: the
        // receipt contract is true|false|null, and undefined would vanish from
        // the JSON. A relay that predates the field leaves the engine on its
        // old behavior — ask for the key and let the lease answer.
        jevScreenEnabled: typeof payload?.jev_screen_enabled === "boolean"
          ? payload.jev_screen_enabled
          : null,
      };
    }
    return null;
  } catch (error) {
    _lastRelayError = `relay lease error: ${error?.message || String(error)}`;
    _lastRelayFailure = {
      status: 0,
      code: "RELAY_NETWORK_ERROR",
      retryable: true,
      retryAfterSeconds: 0,
      resetAt: "",
      scope: "network",
      message: _lastRelayError,
    };
    return null;
  }
}

async function leaseApiKeyFromRelay({
  excludeKeyIds = [],
  retryAttempt = 0,
  forceNew = false,
  sleep = _sleep,
  random = Math.random,
} = {}) {
  const hasExclusions = (excludeKeyIds || []).some((value) => String(value || "").trim());
  const normalizedRetryAttempt = retryAttempt === 1 ? 1 : 0;
  if (_leasedRelay?.apiKey && !forceNew && !hasExclusions && normalizedRetryAttempt === 0) {
    return _leasedRelay.apiKey;
  }
  if (forceNew) _leasedRelay = null;
  const leased = await _requestRelayLease({
    excludeKeyIds,
    retryAttempt: normalizedRetryAttempt,
    sleep,
    random,
  });
  if (!leased) return null;
  _leasedRelay = leased;
  return leased.apiKey;
}

function _clearLeasedRelay(expectedLeaseId = "") {
  if (!_leasedRelay) return;
  if (expectedLeaseId && _leasedRelay.leaseId !== expectedLeaseId) return;
  _leasedRelay = null;
}

// One lease per search run — STRICTLY OPT-IN by server capability. The lease
// is reused only when the server's lease response explicitly declares
// lease_reusable:true; older/production servers without the field keep the
// original lease-per-call behavior (their quota accounting depends on it).
// The server keeps a lease active for its full TTL (5 min default) and marks
// it completed when the /yce/usage receipt arrives, so a reused lease sends
// one receipt at release time (see usage accounting above). Reuse saves the
// per-turn lease RTT and lease-scheduler pressure; quota still follows the
// actual upstream calls (the server bills each forwarded call).
// YCE_LEASE_REUSE=0 forces lease-per-call; YCE_LEASE_REUSE=1 forces reuse on
// (testing only, against servers known to support it).
const LEASE_REUSE_SAFETY_MS = 15_000;
const DEFAULT_MAX_STREAM_CALLS_PER_LEASE = 16;
// The server counts every POST (including same-lease retries) against its
// cap while the client only observes its own attempts; keep headroom so the
// client rotates leases before the server's hard limit 401s a live search.
const LEASE_CALL_RETRY_HEADROOM = 4;

function _leaseCallBudgetLeft(usageContext) {
  const serverLimit = Number.isFinite(usageContext?.maxStreamCalls) && usageContext.maxStreamCalls > 0
    ? usageContext.maxStreamCalls
    : DEFAULT_MAX_STREAM_CALLS_PER_LEASE;
  const limit = Math.max(1, serverLimit - LEASE_CALL_RETRY_HEADROOM);
  const used = Math.max(
    usageContext?.usageStats?.calls || 0,
    usageContext?.attempts || 0,
  );
  return used < limit;
}

function _leaseReusable(usageContext) {
  if (process.env.YCE_LEASE_REUSE === "0") return false;
  if (usageContext?.serverAllowsReuse !== true && process.env.YCE_LEASE_REUSE !== "1") return false;
  if (!_leaseCallBudgetLeft(usageContext)) return false;
  const expiresAtMs = Date.parse(String(usageContext?.leaseExpiresAt || ""));
  return Number.isFinite(expiresAtMs) && expiresAtMs - LEASE_REUSE_SAFETY_MS > Date.now();
}

function _leaseExpired(usageContext) {
  const expiresAtMs = Date.parse(String(usageContext?.leaseExpiresAt || ""));
  return Number.isFinite(expiresAtMs) && expiresAtMs - LEASE_REUSE_SAFETY_MS <= Date.now();
}

function _usageContextFromLease(leased) {
  return {
    keyId: leased.keyId,
    leaseId: leased.leaseId || "",
    relayUrl: leased.relayUrl,
    relayToken: leased.relayToken,
    leaseExpiresAt: leased.leaseExpiresAt || "",
    serverAllowsReuse: leased.leaseReusable,
    maxStreamCalls: leased.maxStreamCalls,
    usageMode: leased.usageMode,
    validationSource: leased.validationSource,
    // Carried here rather than on credentialState so every re-lease point
    // (JWT lifecycle retry, cross-key retry, rate-limit alternate, the
    // failover helper) refreshes it through the one funnel they all share.
    jevScreenEnabled: leased.jevScreenEnabled ?? null,
  };
}

function _normalizeRelayUrl(raw) {
  return String(raw || "").trim().replace(/\/+$/, "");
}

function _extractStreamError(data) {
  try {
    const frames = connectFrameDecode(data);
    for (const frameData of frames) {
      const textCandidate = frameData.toString("utf-8").trim();
      if (!textCandidate.startsWith("{")) continue;
      const errObj = JSON.parse(textCandidate);
      if (errObj?.error) {
        const code = String(errObj.error.code || "unknown");
        const message = String(errObj.error.message || "");
        return {
          code,
          message,
          formatted: `[Error] ${code}: ${message}`.trim(),
          transientCapacity: _isTransientCapacitySignal({ code, message }),
        };
      }
    }
  } catch {
    // Ignore malformed frames; normal parser will handle the response later.
  }
  return null;
}

async function _httpErrorFromResponse(response) {
  let payload = {};
  try {
    const contentType = String(response?.headers?.get?.("content-type") || "").toLowerCase();
    if (contentType.includes("json")) payload = await response.json();
  } catch {
    payload = {};
  }
  const relayCode = String(payload?.code || "").trim();
  const errorSource = String(payload?.source || "").trim();
  const message = String(payload?.error || payload?.message || `HTTP ${response.status}`).trim() ||
    `HTTP ${response.status}`;
  const error = new Error(message);
  error.status = response.status;
  error.relayCode = relayCode;
  error.errorSource = errorSource;
  return error;
}

async function _reportYceUsage(usageContext, {
  event = "code_search",
  callSeq = null,
  statusCode = null,
  errorMessage = "",
  errorCode = "",
  errorSource = "",
  durationMs = null,
  calls = null,
} = {}) {
  if (!usageContext?.relayUrl || !usageContext?.relayToken || !usageContext?.keyId) return;
  const body = JSON.stringify({
    key_id: usageContext.keyId,
    lease_id: usageContext.leaseId || "",
    event,
    call_seq: typeof callSeq === "number" && callSeq > 0 ? callSeq : null,
    status_code: typeof statusCode === "number" ? statusCode : null,
    error_message: String(errorMessage || "").slice(0, 1000),
    error_code: String(errorCode || "").slice(0, 128),
    error_source: String(errorSource || "").slice(0, 32),
    duration_ms: typeof durationMs === "number" ? durationMs : null,
    calls: typeof calls === "number" && calls > 0 ? calls : null,
  });
  let lastError = "";
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const response = await fetch(`${usageContext.relayUrl}/yce/usage`, {
        method: "POST",
        headers: {
          "Accept": "application/json",
          "Authorization": `Bearer ${usageContext.relayToken}`,
          "Content-Type": "application/json",
        },
        body,
        signal: AbortSignal.timeout(3000),
      });
      if (response.ok) {
        usageContext.lastUsageError = "";
        return true;
      }
      const payload = await response.json().catch(() => ({}));
      lastError = String(payload?.error || `HTTP ${response.status}`);
      // 4xx means the receipt itself is invalid and retrying cannot repair it.
      if (response.status >= 400 && response.status < 500 && response.status !== 408 && response.status !== 429) {
        break;
      }
    } catch (error) {
      lastError = error?.message || String(error);
    }
    if (attempt < 2) await _sleep(150 * (2 ** attempt));
  }
  usageContext.lastUsageError = lastError || "usage receipt was not acknowledged";
  return false;
}

// usage_mode=per_call_v1 separates telemetry from release: every logical call
// reports its own outcome, and lease_release is sent only when the search drops
// the lease. Older servers omit the capability, so the client preserves their
// lease-scoped aggregate receipt. search() flushes all reports before return.
const _pendingUsageReports = new Set();

function _reportYceUsageBackground(usageContext, info) {
  const pending = _reportYceUsage(usageContext, info)
    .catch(() => {})
    .finally(() => _pendingUsageReports.delete(pending));
  _pendingUsageReports.add(pending);
  return pending;
}

async function _flushUsageReports() {
  while (_pendingUsageReports.size > 0) {
    await Promise.allSettled([..._pendingUsageReports]);
  }
}

function _accumulateLeaseUsage(usageContext, {
  statusCode = null,
  durationMs = null,
  errorMessage = "",
  errorCode = "",
  errorSource = "",
} = {}) {
  if (!usageContext) return;
  const stats = usageContext.usageStats || (usageContext.usageStats = {
    calls: 0,
    successCalls: 0,
    failureCalls: 0,
    lastStatusCode: null,
    lastErrorMessage: "",
    lastErrorCode: "",
    lastErrorSource: "",
    totalDurationMs: 0,
  });
  stats.calls += 1;
  if (typeof statusCode === "number") stats.lastStatusCode = statusCode;
  if (typeof durationMs === "number") stats.totalDurationMs += durationMs;
  if (String(errorMessage || "") || (typeof statusCode === "number" && statusCode >= 400)) {
    stats.failureCalls += 1;
    stats.lastErrorMessage = String(errorMessage || "");
    stats.lastErrorCode = String(errorCode || "");
    stats.lastErrorSource = String(errorSource || "");
  } else {
    stats.successCalls += 1;
  }
  if (usageContext.usageMode === "per_call_v1") {
    return _reportYceUsageBackground(usageContext, {
      event: "code_search_call",
      callSeq: stats.calls,
      statusCode,
      errorMessage,
      errorCode,
      errorSource,
      durationMs,
      calls: 1,
    });
  }
}

function _legacyLeaseUsageInfo(usageContext) {
  const stats = usageContext?.usageStats;
  if (!stats || stats.calls === 0) return null;
  return {
    event: "code_search",
    statusCode: stats.lastStatusCode,
    errorMessage: stats.lastErrorMessage,
    errorCode: stats.lastErrorCode,
    errorSource: stats.lastErrorSource,
    durationMs: stats.totalDurationMs > 0 ? stats.totalDurationMs : null,
    calls: stats.calls,
  };
}

// Release the reusable lease exactly once. New servers receive a dedicated
// lease_release event; old servers keep the legacy aggregate code_search
// receipt, which still doubles as release.
function _releaseLeaseUsage(usageContext, override = null) {
  if (!usageContext || usageContext.usageReported || usageContext.usageReportPending) return;
  const info = usageContext.usageMode === "per_call_v1"
    ? { event: "lease_release" }
    : (override || _legacyLeaseUsageInfo(usageContext));
  if (!info) return;
  const pending = _reportYceUsageBackground(usageContext, info);
  usageContext.usageReportPending = pending;
  pending.then((acknowledged) => {
    if (acknowledged) usageContext.usageReported = true;
  }).finally(() => {
    if (usageContext.usageReportPending === pending) usageContext.usageReportPending = null;
  });
}

// Record the failing logical call. Per-call mode leaves the lease open until
// the caller clears it; legacy mode sends the aggregate receipt immediately.
async function _reportLeaseFailure(usageContext, info) {
  if (!usageContext) return;
  const rawError = info?.error;
  const classified = rawError ? _classifyError(rawError) : null;
  const normalizedInfo = {
    ...info,
    statusCode: info?.statusCode ?? classified?.details?.status ?? rawError?.status ?? null,
    errorMessage: info?.errorMessage || classified?.message || rawError?.message || "request failed",
    errorCode: info?.errorCode || classified?.details?.relayCode || rawError?.relayCode || "",
    errorSource: info?.errorSource || classified?.details?.errorSource || rawError?.errorSource || "",
  };
  delete normalizedInfo.error;
  const pending = _accumulateLeaseUsage(usageContext, normalizedInfo);
  if (usageContext.usageMode === "per_call_v1") {
    await pending;
    return;
  }
  if (usageContext.usageReported) return;
  const acknowledged = await _reportYceUsage(usageContext, _legacyLeaseUsageInfo(usageContext));
  if (acknowledged) usageContext.usageReported = true;
}

// ─── JWT Cache ──────────────────────────────────────────────

/** @type {Map<string, { token: string, expiresAt: number }>} */
const _jwtCache = new Map();

/**
 * Decode JWT payload and extract expiration time.
 * @param {string} jwt
 * @returns {number} expiration timestamp in seconds
 */
function _getJwtExp(jwt) {
  try {
    const parts = jwt.split(".");
    if (parts.length < 2) return 0;
    const payload = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf-8"));
    return payload.exp || 0;
  } catch {
    return 0;
  }
}

/**
 * Get a cached or fresh JWT token.
 * Refreshes when token expires or is within 60s of expiration.
 * @param {string} apiKey
 * @param {Object|null} [usageContext] relay lease context for public protocol proxy
 * @returns {Promise<string>}
 */
async function getCachedJwt(apiKey, usageContext = null) {
  const now = Math.floor(Date.now() / 1000);
  const cached = _jwtCache.get(apiKey);
  if (cached && cached.expiresAt > now + 60) return cached.token;
  const token = await fetchJwt(apiKey, usageContext);
  const exp = _getJwtExp(token);
  _jwtCache.set(apiKey, { token, expiresAt: exp || now + 3600 });
  return token;
}

// ─── Network Layer ─────────────────────────────────────────

/**
 * Standard unary HTTP POST with proto content type.
 *
 * Unary calls (JWT fetch, rate-limit check) sit on the critical path of every
 * search, so one transient socket error (e.g. ECONNRESET on a reused
 * keep-alive connection) must not kill the whole run: retry once on
 * network/timeout/5xx failures. Client errors (4xx) never retry.
 *
 * @param {string} url
 * @param {Buffer} protoBytes
 * @param {boolean} [compress=true]
 * @returns {Promise<Buffer>}
 */
async function _unaryRequest(url, protoBytes, compress = true, usageContext = null, maxRetries = 1) {
  const headers = {
    "Content-Type": "application/proto",
    "Connect-Protocol-Version": "1",
    "User-Agent": "connect-go/1.18.1 (go1.25.5)",
    "Accept-Encoding": "gzip",
    ..._protocolAuthHeaders(usageContext),
  };

  let body;
  if (compress) {
    body = gzipSync(protoBytes);
    headers["Content-Encoding"] = "gzip";
  } else {
    body = protoBytes;
  }

  await _installTunedDispatcher();
  const doFetch = () => fetch(url, {
    method: "POST",
    headers,
    body,
    signal: AbortSignal.timeout(30000),
  });

  let lastErr;
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    let classified;
    try {
      const resp = await doFetch();
      if (resp.ok) {
        const arrayBuf = await resp.arrayBuffer();
        return Buffer.from(arrayBuf);
      }
      const err = await _httpErrorFromResponse(resp);
      classified = _classifyError(err);
    } catch (error) {
      classified = _classifyError(error);
    }
    lastErr = classified;
    const retryable = classified.code === "NETWORK_ERROR" ||
      classified.code === "TIMEOUT" ||
      classified.code === "SERVER_ERROR";
    if (!retryable || attempt >= maxRetries) break;
    await _sleep(500 * (attempt + 1) + Math.floor(Math.random() * 250));
  }
  throw lastErr;
}

/**
 * Connect-RPC streaming POST to the YCE semantic search stream with retry.
 * @param {Buffer} protoBytes
 * @param {number} [timeoutMs=30000]
 * @param {number} [maxRetries=2]
 * @returns {Promise<Buffer>}
 */
async function _streamingRequest(protoBytes, timeoutMs = 30000, maxRetries = 2, usageContext = null) {
  const frame = connectFrameEncode(protoBytes);
  const url = `${API_BASE}/GetDevstralStream`;
  const traceId = randomUUID().replace(/-/g, "");
  const spanId = randomUUID().replace(/-/g, "").slice(0, 16);
  const baseTimeoutMs = Number.isFinite(timeoutMs) ? timeoutMs : 30000;
  const abortMs = baseTimeoutMs + 5000;
  // timeoutMs is the budget for the whole logical call INCLUDING retries.
  // Without this, retries can stack up to ~3x the budget and the outer
  // process kill timer fires before the engine can report anything.
  const deadlineAt = Date.now() + abortMs;

  const headers = {
    "Content-Type": "application/connect+proto",
    "Connect-Protocol-Version": "1",
    "Connect-Accept-Encoding": "gzip",
    "Connect-Content-Encoding": "gzip",
    "Connect-Timeout-Ms": String(baseTimeoutMs),
    "User-Agent": "connect-go/1.18.1 (go1.25.5)",
    "Accept-Encoding": "identity",
    "Baggage": `sentry-release=language-server-yce@${YCE_REMOTE_LS_VER},` +
      `sentry-environment=stable,sentry-sampled=false,` +
      `sentry-trace_id=${traceId},` +
      `sentry-public_key=b813f73488da69eedec534dba1029111`,
    "Sentry-Trace": `${traceId}-${spanId}-0`,
    ..._protocolAuthHeaders(usageContext),
  };

  await _installTunedDispatcher();
  const doFetch = () => fetch(url, {
    method: "POST",
    headers,
    body: frame,
    signal: AbortSignal.timeout(Math.max(1000, Math.min(abortMs, deadlineAt - Date.now()))),
  });

  // Jittered backoff so concurrent clients don't retry in lockstep; skip the
  // retry entirely when the remaining budget can't fit a meaningful attempt.
  const backoffOrGiveUp = async (attempt) => {
    const delayMs = 1000 * (attempt + 1) + Math.floor(Math.random() * 500);
    if (Date.now() + delayMs + 2000 > deadlineAt) return false;
    await _sleep(delayMs);
    return true;
  };

  const logicalStartedAt = Date.now();
  let lastErr;
  let lastStatus = null;
  let lastErrorMessage = "request failed";
  let lastErrorCode = "";
  let lastErrorSource = "";
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    try {
      // The server's per-lease call cap counts every POST, retries included;
      // track attempts so the reuse budget matches the server's ledger.
      if (usageContext) usageContext.attempts = (usageContext.attempts || 0) + 1;
      const resp = await doFetch();
      if (!resp.ok) {
        const err = await _httpErrorFromResponse(resp);
        lastErr = err;
        lastStatus = resp.status;
        lastErrorMessage = err.message;
        lastErrorCode = err.relayCode || "";
        lastErrorSource = err.errorSource || "";
        // 429 is a capacity signal for one bounded cross-key retry. Other 4xx
        // failures are client/auth errors and must not be retried on another key.
        if (resp.status === 429 || (resp.status >= 400 && resp.status < 500)) break;
        if (attempt < maxRetries && await backoffOrGiveUp(attempt)) continue;
        break;
      }

      const arrayBuf = await resp.arrayBuffer();
      const data = Buffer.from(arrayBuf);
      const streamError = _extractStreamError(data);
      if (streamError) {
        lastStatus = resp.status;
        lastErrorMessage = streamError.formatted;
        lastErr = streamError.transientCapacity
          ? new YceEngineError(streamError.formatted, "TRANSIENT_CAPACITY", {
              status: resp.status,
              upstreamCode: streamError.code,
            })
          : new YceEngineError(streamError.formatted, "SERVER_ERROR", {
              status: resp.status,
              upstreamCode: streamError.code,
            });
        break;
      }
      _accumulateLeaseUsage(usageContext, {
        statusCode: resp.status,
        durationMs: Date.now() - logicalStartedAt,
      });
      return data;
    } catch (e) {
      lastErr = e;
      lastStatus = typeof e?.status === "number" ? e.status : null;
      lastErrorMessage = e?.message || e?.code || "request failed";
      const classified = _classifyError(e);
      lastErrorCode = classified?.details?.relayCode || e?.relayCode || "";
      lastErrorSource = classified?.details?.errorSource || e?.errorSource || "";
      if (classified.code === "AUTH_ERROR" || classified.code === "PAYLOAD_TOO_LARGE") break;
      if (attempt < maxRetries && await backoffOrGiveUp(attempt)) continue;
      break;
    }
  }
  const classified = _classifyError(lastErr || new Error(lastErrorMessage));
  await _reportLeaseFailure(usageContext, {
    statusCode: lastStatus,
    errorMessage: lastErrorMessage,
    errorCode: classified?.details?.relayCode || lastErrorCode,
    errorSource: classified?.details?.errorSource || lastErrorSource,
    durationMs: Date.now() - logicalStartedAt,
  });
  classified.__yceUsageReported = true;
  throw classified;
}

async function _leaseRelayCredential(options = {}) {
  const leased = await _requestRelayLease(options);
  if (!leased?.apiKey || !leased?.keyId) return null;
  _leasedRelay = leased;
  return { ...leased };
}

function _clearRelayCredentialState(state) {
  const leaseId = state?.usageContext?.leaseId || "";
  _clearLeasedRelay(leaseId);
  if (!state) return;
  // Dropping the lease is the release point: send its single usage receipt
  // (no-op when an error path already reported, or nothing ran on it).
  _releaseLeaseUsage(state.usageContext);
  state.apiKey = null;
  state.jwt = null;
  state.usageContext = null;
}

const REQUEST_RECOVERY_VALIDATION_SOURCE = "request_recovery";

function _relayValidationSource(error, usageContext = null) {
  return String(
    usageContext?.validationSource ||
    error?.__yceValidationSource ||
    error?.details?.validationSource ||
    "",
  ).trim();
}

function _sameKeyRetryBudget(usageContext, configuredRetries) {
  if (usageContext?.validationSource === REQUEST_RECOVERY_VALIDATION_SOURCE) return 0;
  const retries = Number(configuredRetries);
  return Number.isFinite(retries) && retries > 0 ? Math.floor(retries) : 0;
}

function _isCrossKeyRetryable(error, usageContext = null) {
  if (!error) return false;
  const status = Number(error?.details?.status ?? error?.status);
  const source = String(error?.details?.errorSource || error?.errorSource || "").trim();
  if (error.code === "AUTH_ERROR") {
    return source !== "relay" && (status === 401 || status === 403);
  }
  if (_relayValidationSource(error, usageContext) !== REQUEST_RECOVERY_VALIDATION_SOURCE || source === "relay") {
    return false;
  }
  if (error.code === "RATE_LIMITED" || error.code === "TRANSIENT_CAPACITY" || status === 429) {
    return true;
  }
  return status >= 500 && status <= 599;
}

function _isRelayLeaseLifecycleError(error) {
  if (!error || error?.details?.errorSource !== "relay") return false;
  return new Set([
    "LEASE_REQUIRED",
    "LEASE_INVALID",
    "LEASE_INACTIVE",
    "LEASE_EXPIRED",
    "LEASE_CALL_LIMIT",
  ]).has(String(error?.details?.relayCode || ""));
}

async function _streamingRequestWithRelayFailover({
  credentialState,
  buildProto,
  timeoutMs = 30000,
  maxRetries = 2,
  leaseCredential = _leaseRelayCredential,
  getJwt = getCachedJwt,
  request = _streamingRequest,
  sleep = _sleep,
  random = Math.random,
}) {
  if (!credentialState || typeof buildProto !== "function") {
    throw new Error("credentialState and buildProto are required");
  }

  const ensureCredential = async (options = {}) => {
    if (!credentialState.relayManaged) return;
    if (credentialState.apiKey && credentialState.jwt && credentialState.usageContext) {
      if (!_leaseExpired(credentialState.usageContext)) return;
      _clearRelayCredentialState(credentialState);
    }
    const leased = await leaseCredential(options);
    if (!leased?.apiKey || !leased?.keyId) {
      throw _relayFailureError(
        options.retryAttempt === 1 ? "RELAY_POOL_BUSY" : "RELAY_UNAVAILABLE",
      );
    }
    credentialState.apiKey = leased.apiKey;
    credentialState.usageContext = _usageContextFromLease(leased);
    try {
      credentialState.jwt = await getJwt(leased.apiKey, credentialState.usageContext);
    } catch (error) {
      const classified = _classifyError(error);
      if (_isRelayLeaseLifecycleError(classified) && options.leaseLifecycleRetry !== true) {
        _clearRelayCredentialState(credentialState);
        return ensureCredential({
          retryAttempt: 0,
          forceNew: true,
          leaseLifecycleRetry: true,
        });
      }
      const failedUsageContext = credentialState.usageContext;
      const failedKeyId = failedUsageContext?.keyId || leased.keyId || "";
      const validationSource = failedUsageContext?.validationSource || leased.validationSource || "";
      await _reportLeaseFailure(failedUsageContext, {
        error,
        statusCode: error?.status || classified?.details?.status || 401,
        errorMessage: error?.message || "failed to fetch JWT",
      });
      classified.__yceUsageReported = true;
      classified.__yceFailedKeyId = failedKeyId;
      classified.__yceValidationSource = validationSource;
      _clearRelayCredentialState(credentialState);
      throw classified;
    }
  };

  let failedKeyId = "";
  let initialCredentialReady = false;
  try {
    await ensureCredential({ retryAttempt: 0, forceNew: true });
    failedKeyId = credentialState.usageContext?.keyId || "";
    initialCredentialReady = true;
  } catch (error) {
    const classified = _classifyError(error);
    failedKeyId = String(classified.__yceFailedKeyId || "").trim();
    if (!credentialState.relayManaged || !_isCrossKeyRetryable(classified)) {
      throw classified;
    }
  }
  // Current relays return structured lease lifecycle errors. Those are safe to
  // heal with one fresh lease even before the first stream (for example Redis
  // restarted after lease issue). An upstream 401/403 is also allowed exactly
  // one alternate Key, but Relay-originated authentication failures are not.
  if (initialCredentialReady) {
    try {
      const data = await request(
        buildProto(credentialState.apiKey, credentialState.jwt),
        timeoutMs,
        _sameKeyRetryBudget(credentialState.usageContext, maxRetries),
        credentialState.usageContext,
      );
      // Keep a still-valid lease for the next logical call of this search run;
      // ensureCredential re-leases automatically once it nears expiry.
      if (credentialState.relayManaged && !_leaseReusable(credentialState.usageContext)) {
        _clearRelayCredentialState(credentialState);
      }
      return data;
    } catch (error) {
      const staleLease = credentialState.relayManaged &&
        _isRelayLeaseLifecycleError(error);
      if (staleLease) {
        _clearRelayCredentialState(credentialState);
        await ensureCredential({ retryAttempt: 0, forceNew: true });
        return await request(
          buildProto(credentialState.apiKey, credentialState.jwt),
          timeoutMs,
          _sameKeyRetryBudget(credentialState.usageContext, maxRetries),
          credentialState.usageContext,
        ).then((data) => {
          if (!_leaseReusable(credentialState.usageContext)) {
            _clearRelayCredentialState(credentialState);
          }
          return data;
        }).catch((retryError) => {
          _clearRelayCredentialState(credentialState);
          throw retryError;
        });
      }
      if (!credentialState.relayManaged || !_isCrossKeyRetryable(error, credentialState.usageContext)) {
        if (credentialState.relayManaged) _clearRelayCredentialState(credentialState);
        throw error;
      }
      _clearRelayCredentialState(credentialState);
    }
  }

  await sleep(250 + Math.floor(random() * 501));
  const alternate = await leaseCredential({
    excludeKeyIds: failedKeyId ? [failedKeyId] : [],
    retryAttempt: 1,
    forceNew: true,
  });
  if (!alternate?.apiKey || !alternate?.keyId) {
    throw _relayFailureError("RELAY_POOL_BUSY", { excludedKeyId: failedKeyId });
  }

  credentialState.apiKey = alternate.apiKey;
  credentialState.usageContext = _usageContextFromLease(alternate);
  try {
    credentialState.jwt = await getJwt(alternate.apiKey, credentialState.usageContext);
    return await request(
      buildProto(credentialState.apiKey, credentialState.jwt),
      timeoutMs,
      _sameKeyRetryBudget(credentialState.usageContext, maxRetries),
      credentialState.usageContext,
    );
  } catch (error) {
    if (!error?.__yceUsageReported && !credentialState.jwt) {
      await _reportLeaseFailure(credentialState.usageContext, {
        error,
        statusCode: error?.status || error?.details?.status || 401,
        errorMessage: error?.message || "failed to fetch JWT",
      });
    }
    throw error;
  } finally {
    _clearRelayCredentialState(credentialState);
  }
}

/**
 * Authenticate with API key to get JWT token.
 * @param {string} apiKey
 * @param {Object|null} [usageContext]
 * @returns {Promise<string>}
 */
async function fetchJwt(apiKey, usageContext = null) {
  if (_usesPublicYceProtocolProxy()) {
    const auth = _protocolAuthHeaders(usageContext);
    if (!auth.Authorization || !auth["X-YCE-Lease-Id"]) {
      throw new YceEngineError(
        "public YCE protocol requires YCE_RELAY_TOKEN and an active lease (X-YCE-Lease-Id)",
        "AUTH_ERROR",
      );
    }
  }
  const meta = new ProtobufEncoder();
  meta.writeString(1, YCE_REMOTE_APP_ID);
  meta.writeString(2, YCE_REMOTE_APP_VER);
  meta.writeString(3, apiKey);
  meta.writeString(4, "zh-cn");
  meta.writeString(7, YCE_REMOTE_LS_VER);
  meta.writeString(12, YCE_REMOTE_APP_ID);
  meta.writeBytes(30, Buffer.from([0x00, 0x01]));

  const outer = new ProtobufEncoder();
  outer.writeMessage(1, meta);

  const resp = await _unaryRequest(
    `${AUTH_BASE}/GetUserJwt`,
    outer.toBuffer(),
    false,
    usageContext,
    _sameKeyRetryBudget(usageContext, 1),
  );
  for (const s of extractStrings(resp)) {
    if (s.startsWith("eyJ") && s.includes(".")) {
      return s;
    }
  }
  throw new Error("Failed to extract JWT from GetUserJwt response");
}

/**
 * Check rate limit. Returns true if OK, false if rate-limited.
 * @param {string} apiKey
 * @param {string} jwt
 * @param {Object|null} [usageContext]
 * @returns {Promise<boolean>}
 */
async function checkRateLimit(apiKey, jwt, usageContext = null) {
  const req = new ProtobufEncoder();
  req.writeMessage(1, _buildMetadata(apiKey, jwt));
  req.writeString(3, YCE_REMOTE_MODEL);

  try {
    await _unaryRequest(
      `${API_BASE}/CheckUserMessageRateLimit`,
      req.toBuffer(),
      true,
      usageContext,
      _sameKeyRetryBudget(usageContext, 1),
    );
    return true;
  } catch (e) {
    // Classified errors carry the HTTP status in details, raw ones on the error.
    if (e.status === 429 || e?.details?.status === 429) return false;
    return true; // Don't block on network issues
  }
}

// ─── Request Building ──────────────────────────────────────

/**
 * Build protobuf metadata with app info, system info, JWT, etc.
 * @param {string} apiKey
 * @param {string} jwt
 * @returns {ProtobufEncoder}
 */
function _buildMetadata(apiKey, jwt) {
  const meta = new ProtobufEncoder();
  meta.writeString(1, YCE_REMOTE_APP_ID);
  meta.writeString(2, YCE_REMOTE_APP_VER);
  meta.writeString(3, apiKey);
  meta.writeString(4, "zh-cn");

  const plat = platform();
  const sysInfo = {
    Os: plat,
    Arch: arch(),
    Release: release(),
    Version: osVersion(),
    Machine: arch(),
    Nodename: hostname(),
    Sysname: plat === "darwin" ? "Darwin" : plat === "win32" ? "Windows_NT" : "Linux",
    ProductVersion: "",
  };
  meta.writeString(5, JSON.stringify(sysInfo));
  meta.writeString(7, YCE_REMOTE_LS_VER);

  const cpuList = cpus();
  const ncpu = cpuList.length || 4;
  const mem = totalmem();
  const cpuInfo = {
    NumSockets: 1,
    NumCores: ncpu,
    NumThreads: ncpu,
    VendorID: "",
    Family: "0",
    Model: "0",
    ModelName: cpuList[0]?.model || "Unknown",
    Memory: mem,
  };
  meta.writeString(8, JSON.stringify(cpuInfo));
  meta.writeString(12, YCE_REMOTE_APP_ID);
  meta.writeString(21, jwt);
  meta.writeBytes(30, Buffer.from([0x00, 0x01]));
  return meta;
}

/**
 * Build a chat message protobuf.
 * @param {number} role - 1=user, 2=assistant, 4=tool_result, 5=system
 * @param {string} content
 * @param {Object} [opts]
 * @param {string} [opts.toolCallId]
 * @param {string} [opts.toolName]
 * @param {string} [opts.toolArgsJson]
 * @param {string} [opts.refCallId]
 * @returns {ProtobufEncoder}
 */
function _buildChatMessage(role, content, opts = {}) {
  const msg = new ProtobufEncoder();
  msg.writeVarint(2, role);
  msg.writeString(3, content);

  if (opts.toolCallId && opts.toolName && opts.toolArgsJson) {
    const tc = new ProtobufEncoder();
    tc.writeString(1, opts.toolCallId);
    tc.writeString(2, opts.toolName);
    tc.writeString(3, opts.toolArgsJson);
    msg.writeMessage(6, tc);
  }

  if (opts.refCallId) {
    msg.writeString(7, opts.refCallId);
  }

  return msg;
}

/**
 * Build a full request with metadata, messages, and tool definitions.
 * @param {string} apiKey
 * @param {string} jwt
 * @param {Array} messages
 * @param {string} toolDefs
 * @returns {Buffer}
 */
function _buildRequest(apiKey, jwt, messages, toolDefs) {
  const req = new ProtobufEncoder();
  req.writeMessage(1, _buildMetadata(apiKey, jwt));

  for (const m of messages) {
    const msgEnc = _buildChatMessage(m.role, m.content, {
      toolCallId: m.tool_call_id,
      toolName: m.tool_name,
      toolArgsJson: m.tool_args_json,
      refCallId: m.ref_call_id,
    });
    req.writeMessage(2, msgEnc);
  }

  req.writeString(3, toolDefs);
  return req.toBuffer();
}

// ─── Response Parsing ──────────────────────────────────────

/**
 * Strip invalid UTF-8 bytes from a Buffer → clean string.
 * Matches Python's bytes.decode("utf-8", errors="ignore").
 * @param {Buffer} buf
 * @returns {string}
 */
function stripInvalidUtf8(buf) {
  return buf.toString("utf-8").replace(/\ufffd/g, "");
}

/**
 * Parse tool call from [TOOL_CALLS]name[ARGS]{json} format.
 * @param {string} text
 * @returns {[string, string, Object]|null} [thinking, name, args] or null
 */
function _parseToolCall(text) {
  text = text.replace(/<\/s>/g, "");
  const m = text.match(/\[TOOL_CALLS\](\w+)\[ARGS\](\{.+)/s);
  if (!m) return null;

  const name = m[1];
  const raw = m[2].trim();

  // Find matching closing brace
  let depth = 0;
  let end = 0;
  for (let i = 0; i < raw.length; i++) {
    if (raw[i] === "{") depth++;
    else if (raw[i] === "}") {
      depth--;
      if (depth === 0) {
        end = i + 1;
        break;
      }
    }
  }
  if (end === 0) end = raw.length;

  let args;
  const jsonCandidate = raw.slice(0, end);
  try {
    args = JSON.parse(jsonCandidate);
  } catch {
    // Models occasionally omit the opening quote in a key (`path":`) while
    // retaining the closing quote. Repair only object-key punctuation; do not
    // alter string values or broader JSON syntax.
    try {
      const fixed = jsonCandidate
        .replace(/([{,]\s*)(\w+)\s*:/g, '$1"$2":')
        .replace(/([{,]\s*)([A-Za-z_$][\w$-]*)":/g, '$1"$2":')
        .replace(/("(?:pattern|path|file)"\s*:\s*)([A-Za-z_$][\w$./-]*)(?=\s*[,}])/g, '$1"$2"');
      args = JSON.parse(fixed);
    } catch {
      return null;
    }
  }

  const thinking = text.slice(0, m.index).trim();
  return [thinking, name, args];
}

/**
 * Parse streaming response: decode frames, extract text, parse tool calls.
 * @param {Buffer} data
 * @returns {[string, [string, Object]|null]} [text, toolInfo]
 */
function _parseResponse(data) {
  const frames = connectFrameDecode(data);
  let allText = "";

  for (const frameData of frames) {
    // Check for error JSON
    try {
      const textCandidate = frameData.toString("utf-8");
      if (textCandidate.startsWith("{")) {
        const errObj = JSON.parse(textCandidate);
        if (errObj.error) {
          const code = errObj.error.code || "unknown";
          const msg = errObj.error.message || "";
          return [`[Error] ${code}: ${msg}`, null];
        }
      }
    } catch {
      // Not JSON, continue
    }

    // Extract text from frame — strip invalid UTF-8 (matches Python errors="ignore")
    const rawText = stripInvalidUtf8(frameData);
    if (rawText.includes("[TOOL_CALLS]")) {
      allText = rawText;
      break;
    }

    for (const s of extractStrings(frameData)) {
      if (s.length > 10) {
        allText += s;
      }
    }
  }

  const parsed = _parseToolCall(allText);
  if (parsed) {
    const [thinking, name, args] = parsed;
    return [thinking, [name, args]];
  }
  return [allText, null];
}

// ─── Core Search ───────────────────────────────────────────

// Max safe tree size in bytes (server payload limit ~346KB, fixed overhead ~26KB,
// leave room for conversation accumulation across rounds)
const MAX_TREE_BYTES = 250 * 1024;

/**
 * Convert an exclude pattern (directory/file name or simple glob) to RegExp
 * for directory tree filtering.
 * @param {string} pattern - e.g. "node_modules", "dist", "*.min.*"
 * @returns {RegExp}
 */
function _excludePatternToRegex(pattern) {
  if (!/[*?]/.test(pattern)) {
    // Simple name — exact match
    return new RegExp("^" + pattern.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + "$");
  }
  // Glob → regex
  let regex = "^";
  for (const c of pattern) {
    if (c === "*") regex += ".*";
    else if (c === "?") regex += ".";
    else if (".+^${}()|[]\\".includes(c)) regex += "\\" + c;
    else regex += c;
  }
  regex += "$";
  return new RegExp(regex);
}

/**
 * Count files in a directory (non-recursive, fast estimate).
 * @param {string} dir
 * @returns {number}
 */
function _countFilesQuick(dir) {
  try {
    return readdirSync(dir).length;
  } catch {
    return 0;
  }
}

/**
 * Estimate project size and suggest optimal tree depth.
 * - Small project (< 500 entries): depth 4
 * - Medium project (500-5000 entries): depth 3
 * - Large project (> 5000 entries): depth 2
 * @param {string} projectRoot
 * @returns {number}
 */
function _suggestTreeDepth(projectRoot) {
  const count = _countFilesQuick(projectRoot);
  if (count < 500) return 4;
  if (count <= 5000) return 3;
  return 2;
}

/**
 * Get a directory tree of the project with adaptive depth fallback.
 *
 * Tries the requested depth first. If the tree output exceeds MAX_TREE_BYTES,
 * automatically falls back to lower depths until it fits.
 *
 * @param {string} projectRoot
 * @param {number} [targetDepth=3] - Desired tree depth (0-6), 0 means auto
 * @param {string[]} [excludePaths=[]] - Patterns to exclude from tree
 * @returns {{ tree: string, depth: number, sizeBytes: number, fellBack: boolean, autoDepth: boolean }}
 */
function getRepoMap(projectRoot, targetDepth = 3, excludePaths = []) {
  // Auto depth: if targetDepth is 0, use heuristic
  const autoDepth = targetDepth === 0;
  if (autoDepth) {
    targetDepth = _suggestTreeDepth(projectRoot);
  }
  const excludeRegexes = excludePaths.length ? excludePaths.map(_excludePatternToRegex) : [];

  for (let L = targetDepth; L >= 1; L--) {
    try {
      const treeStr = buildDirectoryTree(projectRoot, {
        maxDepth: L,
        excludeRegexes,
        virtualRoot: "/codebase",
        maxBytes: MAX_TREE_BYTES + 8192,
      });
      const sizeBytes = Buffer.byteLength(treeStr, "utf-8");

      if (sizeBytes <= MAX_TREE_BYTES) {
        return { tree: treeStr, depth: L, sizeBytes, fellBack: L < targetDepth, autoDepth };
      }
      // Too large, try lower depth
    } catch {
      // tree failed at this level, try lower
    }
  }

  // Ultimate fallback: simple ls (also respects excludePaths)
  try {
    let entries = readdirSync(projectRoot).sort();
    if (excludeRegexes.length) {
      entries = entries.filter((e) => !excludeRegexes.some((rx) => rx.test(e)));
    }
    const treeStr = ["/codebase", ...entries.slice(0, 1000).map((e) => `├── ${e}`)].join("\n");
    return { tree: treeStr, depth: 0, sizeBytes: Buffer.byteLength(treeStr, "utf-8"), fellBack: true, autoDepth };
  } catch {
    const treeStr = "/codebase\n(empty or inaccessible)";
    return { tree: treeStr, depth: 0, sizeBytes: treeStr.length, fellBack: true, autoDepth };
  }
}

function _tokenizeQuery(query = "") {
  return [...new Set(
    String(query)
      .toLowerCase()
      .split(/[^a-z0-9_\-]+/)
      .map((t) => t.trim())
      .filter((t) => t.length >= 3)
  )];
}

function _scoreTopLevelDir(dirName, queryTokens = []) {
  const name = String(dirName || "").toLowerCase();
  let score = 0;

  const commonRoots = ["src", "app", "lib", "packages", "services", "server", "backend", "frontend", "api"];
  if (commonRoots.includes(name)) score += 2;

  for (const token of queryTokens) {
    if (name.includes(token)) score += 4;
  }

  return score;
}

function _listTopLevelDirs(projectRoot, excludePaths = []) {
  const excludeRegexes = excludePaths.length ? excludePaths.map(_excludePatternToRegex) : [];
  const out = [];
  let entries = [];
  try {
    entries = readdirSync(projectRoot).sort();
  } catch {
    return out;
  }

  for (const e of entries) {
    if (excludeRegexes.some((rx) => rx.test(e))) continue;
    const abs = join(projectRoot, e);
    try {
      if (statSync(abs).isDirectory()) out.push(e);
    } catch {
      // ignore
    }
  }
  return out;
}

function _buildSubtreeForDir(projectRoot, dir, levels = 2) {
  const abs = join(projectRoot, dir);
  const vRoot = `/codebase/${dir}`;
  try {
    return buildDirectoryTree(abs, {
      maxDepth: levels,
      virtualRoot: vRoot,
      maxBytes: 64 * 1024,
    });
  } catch {
    return `${vRoot}\n  (failed to generate subtree)`;
  }
}

// Repo map for `--path-prefix`: one tree per requested subtree, rooted at
// /codebase/<prefix>. A prefix that does not exist on disk is reported in the
// map rather than silently dropped, so "the code is not there" stays visible.
function _buildPrefixRepoMap(projectRoot, pathPrefixes, treeDepth, excludePaths = []) {
  const excludeRegexes = excludePaths.length ? excludePaths.map(_excludePatternToRegex) : [];
  const depth = treeDepth === 0 ? 2 : Math.max(1, Math.min(6, Number(treeDepth) || 2));
  const perPrefixBytes = Math.max(16 * 1024, Math.floor(MAX_TREE_BYTES / Math.max(1, pathPrefixes.length)));
  const chunks = [];
  for (const prefix of pathPrefixes) {
    const abs = join(projectRoot, prefix);
    let isDir = false;
    try {
      isDir = statSync(abs).isDirectory();
    } catch {
      isDir = false;
    }
    if (!isDir) {
      chunks.push(`/codebase/${prefix}\n  (no such directory under the project root)`);
      continue;
    }
    try {
      chunks.push(
        buildDirectoryTree(abs, {
          maxDepth: depth,
          excludeRegexes,
          virtualRoot: `/codebase/${prefix}`,
          maxBytes: perPrefixBytes,
        }),
      );
    } catch {
      chunks.push(`/codebase/${prefix}\n  (failed to generate subtree)`);
    }
  }
  const tree = chunks.join("\n");
  return {
    tree,
    depth,
    sizeBytes: Buffer.byteLength(tree, "utf-8"),
    fellBack: false,
    autoDepth: treeDepth === 0,
  };
}

function buildOptimizedRepoMap({
  query,
  projectRoot,
  treeDepth,
  excludePaths,
  pathPrefixes = [],
  optimizer = {},
  bootstrapHints = null,
  onProgress = null,
}) {
  const log = (msg) => onProgress?.(msg);
  const cfg = { ...REPO_MAP_OPTIMIZER_DEFAULTS, ...(optimizer || {}) };
  if (pathPrefixes.length > 0) {
    // A narrowed search has no use for hotspot picking: the caller already
    // named the subtree, so the map is built from those roots and nothing
    // outside them is ever shown to the model.
    return { ..._buildPrefixRepoMap(projectRoot, pathPrefixes, treeDepth, excludePaths), strategy: "path_prefix", hotDirs: [] };
  }
  if (cfg.mode === "classic") {
    const base = getRepoMap(projectRoot, treeDepth, excludePaths);
    return {
      ...base,
      strategy: "classic",
      hotDirs: [],
    };
  }

  const bootstrapDepth = Math.max(1, Math.min(3, Number(cfg.bootstrapTreeDepth) || 1));
  const hotspotTopK = Math.max(0, Math.min(8, Number(cfg.hotspotTopK) || 4));
  const hotspotTreeDepth = Math.max(1, Math.min(4, Number(cfg.hotspotTreeDepth) || 2));
  const maxBytes = Math.max(16 * 1024, Number(cfg.maxBytes) || REPO_MAP_OPTIMIZER_DEFAULTS.maxBytes);

  const bootstrap = getRepoMap(projectRoot, bootstrapDepth, excludePaths);
  const topDirs = _listTopLevelDirs(projectRoot, excludePaths);

  // Extract keywords from bootstrap hints (rgPatterns)
  const keywords = bootstrapHints?.rgPatterns || [];

  // Use BM25F + Probe + RRF for directory scoring
  // This replaces the old token-based scoring + commonRoots approach
  let hotDirs = [];
  let pathSpines = [];
  if (bootstrapHints?.source === "local") {
    // Local file-level scoring already paid for the lexical, structure and
    // probe signals. Reuse its result instead of walking and probing the
    // repository a second time just to rebuild the directory map.
    hotDirs = Array.isArray(bootstrapHints.hotDirs)
      ? bootstrapHints.hotDirs.slice(0, hotspotTopK || 8)
      : [];
    // The candidate paths are deliberately NOT repeated here. They already
    // ride in the "Local Prerank Verification Leads" section of the user
    // message, with their line ranges and the reasons they scored; a second
    // bare copy of the same 30 paths cost 1–2k tokens on every turn and told
    // the model nothing the leads had not already said.
    pathSpines = [];
    const leadCount = Array.isArray(bootstrapHints.candidatePool) ? bootstrapHints.candidatePool.length : 0;
    log(`Local file scoring: hotDirs=[${hotDirs.join(",")}] leads=${leadCount}`);
  } else try {
    const results = scoreDirectories(query, projectRoot, topDirs, excludePaths, {
      topK: hotspotTopK,
      useProbe: true, // Enable probe grep signal
      keywords, // Bootstrap keywords
      minReturn: 2, // Always return at least 2 directories for coverage
    });
    hotDirs = results.hotDirs;
    pathSpines = results.pathSpines;
    log(`BM25F scoring: hotDirs=[${hotDirs.join(",")}] pathSpines=${pathSpines.length} signals=${JSON.stringify(results.signals)}`);
  } catch (e) {
    // Lightweight fallback: use quick scoring without commonRoots
    log(`BM25F failed, using quick token scoring: ${e.message}`);
    const queryTerms = tokenizeBM25(query);
    const scored = topDirs.map((d) => {
      const dirTerms = tokenizeBM25(d);
      let score = 0;
      for (const qt of queryTerms) {
        if (dirTerms.some(dt => dt.includes(qt) || qt.includes(dt))) score += 1;
      }
      return { dir: d, score };
    }).sort((a, b) => b.score - a.score);

    // Always return at least topK directories (no score > 0 filter)
    hotDirs = scored.slice(0, hotspotTopK).map((x) => x.dir);
    if (hotDirs.length === 0) hotDirs = topDirs.slice(0, hotspotTopK);
    log(`Quick scoring fallback: ${hotDirs.join(",")}`);
  }

  const hotspotSections = [];
  for (const d of hotDirs) {
    hotspotSections.push(_buildSubtreeForDir(projectRoot, d, hotspotTreeDepth));
  }

  // Build path spines section for deep file visibility
  const pathSpineSection = pathSpines.length > 0
    ? "# Relevant File Paths (from BM25F path spine extraction)\n" + pathSpines.map(p => `- /codebase/${p}`).join("\n")
    : "";

  let tree = bootstrap.tree;
  const sections = [];
  if (hotspotSections.length) {
    sections.push("# Hotspot Subtrees\n" + hotspotSections.join("\n\n"));
  }
  if (pathSpineSection) {
    sections.push(pathSpineSection);
  }
  if (sections.length) {
    tree = `${bootstrap.tree}\n\n${sections.join("\n\n")}`;
  }

  // Keep map under configurable budget.
  let sizeBytes = Buffer.byteLength(tree, "utf-8");
  if (sizeBytes > maxBytes && (hotspotSections.length || pathSpineSection)) {
    // First try removing path spines
    if (pathSpineSection) {
      const withoutSpines = sections.length > 1
        ? `${bootstrap.tree}\n\n${sections[0]}`
        : bootstrap.tree;
      sizeBytes = Buffer.byteLength(withoutSpines, "utf-8");
      if (sizeBytes <= maxBytes) {
        tree = withoutSpines;
      }
    }

    // If still too large, progressively remove hotspot sections
    if (sizeBytes > maxBytes && hotspotSections.length) {
      let kept = [...hotspotSections];
      while (kept.length > 0) {
        kept.pop();
        tree = kept.length
          ? `${bootstrap.tree}\n\n# Hotspot Subtrees\n${kept.join("\n\n")}`
          : bootstrap.tree;
        sizeBytes = Buffer.byteLength(tree, "utf-8");
        if (sizeBytes <= maxBytes) break;
      }
    }
  }

  return {
    tree,
    depth: bootstrap.depth,
    sizeBytes: Buffer.byteLength(tree, "utf-8"),
    fellBack: bootstrap.fellBack,
    autoDepth: bootstrap.autoDepth,
    strategy: "bootstrap_hotspot",
    hotDirs,
  };
}

/**
 * Parse answer XML into structured file + range data.
 * @param {string} xmlText
 * @param {string} projectRoot
 * @returns {{ files: Array }}
 */
function _pathEditDistance(left, right, maxDistance = 3) {
  const a = String(left || "");
  const b = String(right || "");
  if (Math.abs(a.length - b.length) > maxDistance) return maxDistance + 1;
  let previous = Array.from({ length: b.length + 1 }, (_, index) => index);
  for (let i = 1; i <= a.length; i += 1) {
    const current = [i];
    let rowMin = current[0];
    for (let j = 1; j <= b.length; j += 1) {
      const value = a[i - 1] === b[j - 1]
        ? previous[j - 1]
        : Math.min(previous[j - 1] + 1, previous[j] + 1, current[j - 1] + 1);
      current.push(value);
      rowMin = Math.min(rowMin, value);
    }
    if (rowMin > maxDistance) return maxDistance + 1;
    previous = current;
  }
  return previous[b.length];
}

function _correctLocalCandidatePath(relPath, projectRoot, knownCandidates = []) {
  if (_isExistingProjectFile(projectRoot, relPath)) return relPath;
  if (!_resolveProjectPath(projectRoot, relPath)) return relPath;
  // The model occasionally drops one character from a long path. Try only
  // exact local candidates, and only when the answer path does not exist.
  let best = null;
  let bestDistance = 3;
  for (const candidate of knownCandidates) {
    const candidatePath = String(candidate?.path || "").replace(/^\/+/, "");
    if (!candidatePath) continue;
    const distance = _pathEditDistance(relPath, candidatePath, 2);
    if (distance > 2 || distance >= bestDistance) continue;
    if (!_isExistingProjectFile(projectRoot, candidatePath)) continue;
    best = candidatePath;
    bestDistance = distance;
  }
  return best || relPath;
}

// The model sometimes emits one file as several <file> entries, one per line
// range. Fold them back into a single entry so the same path never shows up
// twice in the result list; ranges keep first-appearance order and duplicates
// of the exact same range are dropped.
function _mergeAnswerFile(files, byPath, entry) {
  const existing = byPath.get(entry.path);
  if (!existing) {
    files.push(entry);
    byPath.set(entry.path, entry);
    return false;
  }
  const seen = new Set(existing.ranges.map(([start, end]) => `${start}-${end}`));
  for (const range of entry.ranges) {
    const key = `${range[0]}-${range[1]}`;
    if (seen.has(key)) continue;
    seen.add(key);
    existing.ranges.push(range);
  }
  return true;
}

// The model writes ranges by hand and occasionally inverts or truncates one
// (`15851-1600` for what was meant as `1585-1600`). Such a range cannot be
// read back from disk, so it is dropped here rather than carried into the
// result text where the caller would try to open it.
function _parseAnswerRanges(fileBody) {
  const ranges = [];
  let invalid = 0;
  const rangeRegex = /<range>(\d+)-(\d+)<\/range>/g;
  let rm;
  while ((rm = rangeRegex.exec(fileBody)) !== null) {
    const start = parseInt(rm[1], 10);
    const end = parseInt(rm[2], 10);
    if (!Number.isFinite(start) || !Number.isFinite(end) || start < 1 || end < start) {
      invalid += 1;
      continue;
    }
    ranges.push([start, end]);
  }
  return { ranges, invalid };
}

function _parseAnswer(xmlText, projectRoot, knownCandidates = [], validatePaths = true, pathPrefixes = []) {
  const files = [];
  const byPath = new Map();
  const mergedPaths = [];
  const removedPaths = [];
  const correctedPaths = [];
  let invalidRanges = 0;
  const resolvedRoot = resolve(projectRoot);
  const fileRegex = /<file\s+path=(["'])([^"']+)\1>([\s\S]*?)<\/file>/g;
  let fm;
  while ((fm = fileRegex.exec(xmlText)) !== null) {
    const vpath = fm[2];
    const originalRel = vpath.replace(/^\/codebase[\/\\]?/, "").replace(/^[\/\\]+/, "");
    if (!validatePaths) {
      const rel = originalRel;
      const fullPath = resolve(projectRoot, rel);
      const relToRoot = relative(resolvedRoot, fullPath);
      if (relToRoot === ".." || relToRoot.startsWith(`..${sep}`) || isAbsolute(relToRoot)) continue;
      const parsed = _parseAnswerRanges(fm[3]);
      invalidRanges += parsed.invalid;
      if (_mergeAnswerFile(files, byPath, { path: rel, full_path: fullPath, ranges: parsed.ranges })) mergedPaths.push(rel);
      continue;
    }
    if (!_resolveProjectPath(projectRoot, originalRel)) {
      removedPaths.push(originalRel);
      continue;
    }
    let rel = originalRel;
    rel = _correctLocalCandidatePath(rel, projectRoot, knownCandidates);
    if (rel !== originalRel) correctedPaths.push({ from: originalRel, to: rel });

    // Path safety: reject traversal attempts (../) and paths outside project root
    const fullPath = _resolveProjectPath(projectRoot, rel);
    if (!fullPath || !_isExistingProjectFile(projectRoot, rel)) {
      removedPaths.push(originalRel);
      continue;
    }
    const relToRoot = relative(resolvedRoot, fullPath);
    if (relToRoot === ".." || relToRoot.startsWith(`..${sep}`) || isAbsolute(relToRoot)) {
      removedPaths.push(originalRel);
      continue;
    }

    const parsed = _parseAnswerRanges(fm[3]);
    invalidRanges += parsed.invalid;

    // The model can still read outside the requested subtree (it drives rg and
    // readfile itself), so the answer is filtered here as well: a path outside
    // every prefix never reaches the caller.
    if (!_matchesPathPrefix(rel, pathPrefixes)) {
      removedPaths.push(originalRel);
      continue;
    }

    if (_mergeAnswerFile(files, byPath, { path: rel, full_path: fullPath, ranges: parsed.ranges })) mergedPaths.push(rel);
  }
  return {
    files,
    pathValidation: {
      removed: [...new Set(removedPaths)],
      corrected: correctedPaths,
      merged: [...new Set(mergedPaths)],
      invalidRanges,
    },
  };
}

/**
 * Execute Fast Context search.
 *
 * @param {Object} opts
 * @param {string} opts.query - Natural language search query
 * @param {string} opts.projectRoot - Project root directory
 * @param {string} [opts.apiKey] - YCE-compatible API key (auto-discovered if not set)
 * @param {string} [opts.jwt] - JWT token (auto-fetched if not set)
 * @param {number} [opts.maxTurns=3] - Search rounds
 * @param {number} [opts.maxCommands=8] - Max commands per round
 * @param {number} [opts.maxResults=10] - Max number of files to return
 * @param {number} [opts.treeDepth=3] - Directory tree depth for repo map (1-6, auto fallback)
 * @param {number} [opts.timeoutMs=30000] - Connect-Timeout-Ms for streaming requests
 * @param {string[]} [opts.excludePaths=[]] - Patterns to exclude from tree
 * @param {function} [opts.onProgress] - Progress callback
 * @returns {Promise<Object>}
 */
export async function search(options) {
  const runState = {};
  try {
    return await _searchImpl(options, runState);
  } finally {
    // Release the lease still held at end of search: the usage receipt is
    // what frees the server-side in-flight slot — without it the user's
    // concurrency budget stays occupied until the lease TTL expires and
    // back-to-back searches hit USER_BUSY.
    if (runState.credentialState) _clearRelayCredentialState(runState.credentialState);
    // Background usage reports must not outlive the CLI process.
    await _flushUsageReports();
  }
}

async function _searchDeferred(options) {
  const runState = {};
  let result;
  try {
    result = await _searchImpl(options, runState);
  } catch (error) {
    if (runState.credentialState) _clearRelayCredentialState(runState.credentialState);
    await _flushUsageReports();
    throw error;
  }
  if (runState.credentialState) _clearRelayCredentialState(runState.credentialState);
  return { result, usageFlushed: _flushUsageReports().catch(() => {}) };
}

async function _searchImpl({
  query,
  projectRoot,
  apiKey = null,
  jwt = null,
  maxTurns = 3,
  maxCommands = 8,
  maxResults = 10,
  treeDepth = 3,
  timeoutMs = 30000,
  excludePaths = [],
  pathPrefixes = [],
  repoMapMode = "bootstrap_hotspot",
  bootstrapTreeDepth = 1,
  hotspotTopK = 4,
  hotspotTreeDepth = 2,
  hotspotMaxBytes = 120 * 1024,
  bootstrapEnabled = true,
  bootstrapMode = "local",
  bootstrapMaxTurns = 2,
  bootstrapMaxCommands = 6,
  noJevScreen = false,
  onProgress = null,
}, runState = {}) {
  const log = (msg) => onProgress?.(msg);
  projectRoot = resolve(projectRoot);
  const effectiveExcludePaths = _mergeExcludePaths(excludePaths);
  const effectivePathPrefixes = _normalizePathPrefixes(pathPrefixes);
  const explicitApiKey = Boolean(apiKey);
  let initialUsageContext = null;
  let relayManaged = false;

  // Get credentials
  if (!apiKey) {
    const leased = await _leaseRelayCredential({ retryAttempt: 0 });
    if (leased) {
      apiKey = leased.apiKey;
      initialUsageContext = _usageContextFromLease(leased);
      relayManaged = true;
    } else {
      apiKey = String(process.env.YCE_API_KEY || "").trim();
      if (!apiKey) {
        const relayToken = String(process.env.YCE_RELAY_TOKEN || "").trim();
        if (relayToken) {
          const detail = _lastRelayError || "relay key lease returned no usable key";
          throw new Error(
            `YCE relay key lease failed: ${detail}. Check YCE_RELAY_URL/YCE_RELAY_TOKEN and retry.`,
          );
        }
        throw new Error(
          "YCE API key not found. Configure YCE_RELAY_URL/YCE_RELAY_TOKEN (default relay: https://yce.aigy.de; YCE_RELAY_TOKEN must be a YCE search key) " +
          "or set YCE_API_KEY. Run yce-engine.mjs --check-key to verify relay connectivity.",
        );
      }
    }
  }
  if (explicitApiKey) {
    initialUsageContext = null;
    relayManaged = false;
  }
  if (!jwt) {
    log("Fetching JWT...");
    let leaseLifecycleRetried = false;
    let crossKeyRetried = false;
    for (;;) {
      try {
        jwt = await getCachedJwt(apiKey, initialUsageContext);
        break;
      } catch (error) {
        const classified = _classifyError(error);
        if (relayManaged && !leaseLifecycleRetried && _isRelayLeaseLifecycleError(classified)) {
          leaseLifecycleRetried = true;
          _releaseLeaseUsage(initialUsageContext);
          _clearLeasedRelay(initialUsageContext?.leaseId || "");
          const replacement = await _leaseRelayCredential({ retryAttempt: 0, forceNew: true });
          if (replacement?.apiKey && replacement?.keyId) {
            apiKey = replacement.apiKey;
            initialUsageContext = _usageContextFromLease(replacement);
            continue;
          }
        }
        if (relayManaged) {
          const failedUsageContext = initialUsageContext;
          const failedKeyId = failedUsageContext?.keyId || "";
          await _reportLeaseFailure(failedUsageContext, {
            error,
            statusCode: error?.status || classified?.details?.status || 401,
            errorMessage: error?.message || "failed to fetch JWT",
          });
          _releaseLeaseUsage(failedUsageContext);
          _clearLeasedRelay(failedUsageContext?.leaseId || "");
          if (!crossKeyRetried && _isCrossKeyRetryable(classified, failedUsageContext)) {
            crossKeyRetried = true;
            const alternate = await _leaseRelayCredential({
              excludeKeyIds: failedKeyId ? [failedKeyId] : [],
              retryAttempt: 1,
              forceNew: true,
            });
            if (!alternate?.apiKey || !alternate?.keyId) {
              throw _relayFailureError("RELAY_POOL_BUSY", { excludedKeyId: failedKeyId });
            }
            apiKey = alternate.apiKey;
            initialUsageContext = _usageContextFromLease(alternate);
            continue;
          }
        }
        throw classified;
      }
    }
  }
  const credentialState = {
    apiKey,
    jwt,
    usageContext: initialUsageContext,
    relayManaged,
  };
  runState.credentialState = credentialState;

  // Advisory rate-limit probe. Runs concurrently with the bootstrap phase and
  // local repo-map work instead of adding a serial RTT up front. A normal 429
  // is reported as a capacity signal without multiplying upstream traffic;
  // only a server-scheduled request-recovery validation may use one alternate
  // Key so that the user's request is not sacrificed to the validation work.
  log("Checking rate limit...");
  const probedKeyId = credentialState.usageContext?.keyId || "";
  const rateLimitPromise = checkRateLimit(apiKey, jwt, credentialState.usageContext)
    .catch(() => true);

  const handleRateLimited = async () => {
    if (credentialState.relayManaged) {
      const failedUsageContext = credentialState.usageContext;
      const failedKeyId = failedUsageContext?.keyId || "";
      const isRequestRecovery = failedUsageContext?.validationSource === REQUEST_RECOVERY_VALIDATION_SOURCE;
      await _reportLeaseFailure(failedUsageContext, {
        statusCode: 429,
        errorMessage: "rate limit check rejected the leased key",
      });
      _clearRelayCredentialState(credentialState);
      if (!isRequestRecovery) {
        return { files: [], error: "Rate limited, please try again later" };
      }
      const alternate = await _leaseRelayCredential({
        excludeKeyIds: failedKeyId ? [failedKeyId] : [],
        retryAttempt: 1,
        forceNew: true,
      });
      if (!alternate) {
        return { files: [], error: `RELAY_POOL_BUSY: ${_lastRelayError || "no alternate key available"}` };
      }
      credentialState.apiKey = alternate.apiKey;
      credentialState.usageContext = _usageContextFromLease(alternate);
      try {
        credentialState.jwt = await getCachedJwt(alternate.apiKey, credentialState.usageContext);
      } catch (error) {
        await _reportLeaseFailure(credentialState.usageContext, {
          error,
          statusCode: error?.status || 401,
          errorMessage: error?.message || "failed to fetch JWT",
        });
        _clearRelayCredentialState(credentialState);
        throw error;
      }
      if (await checkRateLimit(credentialState.apiKey, credentialState.jwt, credentialState.usageContext)) {
        // Keep this alternate lease for the first streaming call. The helper
        // clears it after that logical call completes.
        return null;
      }
      await _reportLeaseFailure(credentialState.usageContext, {
        statusCode: 429,
        errorMessage: "rate limit check rejected the alternate leased key",
      });
      _clearRelayCredentialState(credentialState);
      return { files: [], error: "Rate limited, please try again later" };
    }
    return { files: [], error: "Rate limited, please try again later" };
  };

  const executor = new ToolExecutor(projectRoot);
  const toolDefs = getToolDefinitions(maxCommands);
  const effectiveMaxTurns = maxTurns;
  const earlyAnswerPrompt = _earlyAnswerPromptEnabled();
  const systemPrompt = buildSystemPrompt(effectiveMaxTurns, maxCommands, maxResults, earlyAnswerPrompt);

  let bootstrapHints = null;
  if (bootstrapEnabled) {
    if (bootstrapMode === "remote") {
      bootstrapHints = await _runBootstrapPhase({
        query,
        projectRoot,
        credentialState,
        timeoutMs,
        excludePaths: effectiveExcludePaths,
        bootstrapTreeDepth,
        bootstrapMaxTurns,
        bootstrapMaxCommands,
        onProgress,
      });
      log(`Bootstrap hints: patterns=${bootstrapHints.rgPatterns.length}, hot_dirs=${bootstrapHints.hotDirs.length}`);
    } else {
      bootstrapHints = await _runLocalBootstrapPhase({
        query,
        projectRoot,
        excludePaths: effectiveExcludePaths,
        pathPrefixes: effectivePathPrefixes,
        maxResults,
        noJevScreen,
        // Already in hand from the main lease, before prerank — the screen
        // gate costs no round trip of its own.
        jevScreenEnabled: credentialState.usageContext?.jevScreenEnabled ?? null,
        onProgress,
      });
      log(`Local prerank: candidates=${bootstrapHints.prerankCandidates}, elapsed_ms=${bootstrapHints.prerankElapsedMs}, jev=${bootstrapHints.jev.success ? "ok" : bootstrapHints.jev.skipReason || "failed"}`);
    }
  }

  // Wraps a would-be empty outcome: keeps the error, the raw response and the
  // meta the caller already built, and only fills in the files the local
  // prerank phase had ranked all along. Declared here, right after the
  // bootstrap phase that produces `bootstrapHints`, because the rate-limit
  // settle below is the earliest failure exit and needs it too; it closes over
  // nothing from the repo-map block, so sitting ahead of that block is safe.
  // `extraMeta` is merged only when the fallback actually fires, which keeps
  // the meta-less failure output of a caller with an empty pool untouched.
  const withLocalPrerankFallback = (result, extraMeta = null) => {
    if ((result.files || []).length > 0) return result;
    const files = _localPrerankAnswerFiles(bootstrapHints, projectRoot, maxResults);
    if (files.length === 0) return result;
    log(`Local prerank fallback: returning ${files.length} pre-ranked files instead of an empty answer`);
    return {
      ...result,
      files,
      rg_patterns: [...new Set([
        ...(result.rg_patterns || []),
        ...(bootstrapHints?.rgPatterns || []),
      ])],
      _meta: { ...(result._meta || {}), ...(extraMeta || {}), answerSource: LOCAL_PRERANK_ANSWER_SOURCE },
    };
  };

  // The rate-limit exits happen before the repo map is built, so the tree
  // fields buildSearchMeta reports simply do not exist yet. This carries only
  // what is true at this point: the error kind, where we are, and what the
  // local prerank phase produced.
  const buildRateLimitMeta = () => ({
    errorCode: "RATE_LIMITED",
    requestedTreeDepth: treeDepth,
    projectRoot,
    excludePaths: effectiveExcludePaths,
    turnsUsed: 0,
    earlyAnswerPrompt,
    bootstrapMode,
    bootstrapRemoteCalls: bootstrapHints?.remoteCalls ?? 0,
    prerankCandidates: bootstrapHints?.prerankCandidates ?? 0,
    prerankElapsedMs: bootstrapHints?.prerankElapsedMs ?? 0,
    prerankTotalElapsedMs: bootstrapHints?.prerankTotalElapsedMs ?? 0,
    prerankLexicalHits: bootstrapHints?.prerankLexicalHits ?? null,
    prerankConfidence: bootstrapHints?.prerankConfidence ?? null,
    prerankIndexMode: bootstrapHints?.prerankIndexMode || "off",
    prerankIndexHits: bootstrapHints?.prerankIndexHits ?? 0,
    prerankIndexMisses: bootstrapHints?.prerankIndexMisses ?? 0,
    prerankIndexLoadMs: bootstrapHints?.prerankIndexLoadMs ?? 0,
    prerankIndexSaveMs: bootstrapHints?.prerankIndexSaveMs ?? 0,
    prerankCandidatePaths: bootstrapHints?.candidatePaths || [],
    prerankCandidatePathsRejected: bootstrapHints?.candidatePathsRejected || [],
    jevScreen: bootstrapHints?.jev || null,
  });

  // Settle the advisory probe before the main loop. Only request-recovery
  // validation gets one bounded Key switch; ordinary 429s stop here. Skip if
  // bootstrap failover already replaced the probed key — the verdict belongs
  // to the old key.
  const probeStillRelevant = !credentialState.relayManaged ||
    (credentialState.usageContext?.keyId || "") === probedKeyId;
  if (!(await rateLimitPromise) && probeStillRelevant) {
    const rateLimited = await handleRateLimited();
    // A rate-limited exit still holds the local prerank pool. Hand it back on
    // the same terms as the other degraded answers: the 429 or RELAY_POOL_BUSY
    // error travels untouched, the pool fills `files`, and answer_source marks
    // it as local. `null` means the alternate key worked, so it is not an exit.
    if (rateLimited) return withLocalPrerankFallback(rateLimited, buildRateLimitMeta());
  }

  const { tree: repoMap, depth: actualDepth, sizeBytes: treeSizeBytes, fellBack, autoDepth, strategy: repoMapStrategy, hotDirs = [] } = buildOptimizedRepoMap({
    query,
    projectRoot,
    treeDepth,
    excludePaths: effectiveExcludePaths,
    pathPrefixes: effectivePathPrefixes,
    optimizer: {
      mode: repoMapMode,
      bootstrapTreeDepth,
      hotspotTopK,
      hotspotTreeDepth,
      maxBytes: hotspotMaxBytes,
    },
    bootstrapHints,
    onProgress,
  });
  log(`Repo map: tree -L ${actualDepth} (${(treeSizeBytes / 1024).toFixed(1)}KB)${fellBack ? ` [fell back from L=${treeDepth}]` : ""}${autoDepth ? " [auto]" : ""} [strategy=${repoMapStrategy}]${hotDirs.length ? ` [hot=${hotDirs.join(",")}]` : ""}`);
  const localCandidateSection = bootstrapHints?.source === "local"
    ? _formatLocalPrerankCandidates(
      bootstrapHints.candidatePool || bootstrapHints.candidates || [],
      Math.max(maxResults, 30),
      projectRoot,
    )
    : "";
  // Leads go directly under the problem statement, ahead of the repo map. They
  // are the only part of this message that was verified against the disk, and
  // burying them after a 120 KB tree is what left the remote loop rediscovering
  // paths it had already been handed.
  const candidatePrefix = localCandidateSection ? `\n\n${localCandidateSection}` : "";
  // A narrowed search tells the model so: the answer parser drops out-of-scope
  // paths anyway, and a model that does not know would spend turns rediscovering
  // that the hard way.
  const scopeSection = effectivePathPrefixes.length > 0
    ? `\n\nSearch scope: ${effectivePathPrefixes.map((p) => `/codebase/${p}`).join(", ")} only. Files outside this scope are removed from the final answer.`
    : "";
  const userContent = `Problem Statement: ${query}${candidatePrefix}${scopeSection}\n\nRepo Map (tree -L ${actualDepth} /codebase):\n\`\`\`text\n${repoMap}\n\`\`\``;

  const messages = [
    { role: 5, content: systemPrompt },
    { role: 1, content: userContent },
  ];

  // Trim state for smart context trimming
  const trimState = {
    query,
    turn: 0,
    recentFiles: [],
    recentPatterns: [],
    recentCommands: [],
  };

  // Total API calls = maxTurns + 1 (last round for answer)
  const totalApiCalls = effectiveMaxTurns + 1;
  let compensatedTurns = 0;
  const MAX_COMPENSATIONS = 2;
  let malformedToolCallRetries = 0;
  let emptyAnswerRetries = 0;
  let forceAnswerInjected = false;
  let contextTrimmed = false;

  const buildSearchMeta = (turnsUsed, extra = {}) => ({
    treeDepth: actualDepth,
    requestedTreeDepth: treeDepth,
    treeSizeKB: +(treeSizeBytes / 1024).toFixed(1),
    fellBack,
    autoDepth,
    contextTrimmed,
    projectRoot,
    repoMapStrategy,
    pathPrefixes: effectivePathPrefixes,
    hotDirs,
    excludePaths: effectiveExcludePaths,
    turnsUsed,
    earlyAnswerPrompt,
    bootstrapMode,
    bootstrapRemoteCalls: bootstrapHints?.remoteCalls ?? 0,
    prerankCandidates: bootstrapHints?.prerankCandidates ?? 0,
    prerankElapsedMs: bootstrapHints?.prerankElapsedMs ?? 0,
    prerankTotalElapsedMs: bootstrapHints?.prerankTotalElapsedMs ?? 0,
    prerankLexicalHits: bootstrapHints?.prerankLexicalHits ?? null,
    prerankConfidence: bootstrapHints?.prerankConfidence ?? null,
    prerankIndexMode: bootstrapHints?.prerankIndexMode || "off",
    prerankIndexHits: bootstrapHints?.prerankIndexHits ?? 0,
    prerankIndexMisses: bootstrapHints?.prerankIndexMisses ?? 0,
    prerankIndexLoadMs: bootstrapHints?.prerankIndexLoadMs ?? 0,
    prerankIndexSaveMs: bootstrapHints?.prerankIndexSaveMs ?? 0,
    prerankCandidatePaths: bootstrapHints?.candidatePaths || [],
    prerankCandidatePathsRejected: bootstrapHints?.candidatePathsRejected || [],
    jevScreen: bootstrapHints?.jev || null,
    ...extra,
  });

  for (let turn = 0; turn < totalApiCalls + compensatedTurns; turn++) {
    log(`Turn ${turn + 1}/${totalApiCalls}`);
    trimState.turn = turn + 1;

    const buildTurnProto = (currentApiKey, currentJwt) => {
      let proto = _buildRequest(currentApiKey, currentJwt, messages, toolDefs);
      if (DEBUG_MODE) {
        console.error(`\n[DEBUG] ===== Turn ${turn + 1} Request =====`);
        console.error(`[DEBUG] Messages count: ${messages.length}`);
        console.error(`[DEBUG] Last message role: ${messages[messages.length - 1]?.role}`);
        console.error(`[DEBUG] Proto size: ${proto.length} bytes`);
      }
      const MAX_PROTO_BYTES = 320 * 1024;
      if (proto.length > MAX_PROTO_BYTES && messages.length > 1) {
        log(`Proto size ${proto.length} bytes > ${MAX_PROTO_BYTES}. Trimming context before request...`);
        if (_trimMessages(messages, trimState)) {
          contextTrimmed = true;
          proto = _buildRequest(currentApiKey, currentJwt, messages, toolDefs);
          if (DEBUG_MODE) console.error(`[DEBUG] Proto size after trim: ${proto.length} bytes`);
        }
      }
      return proto;
    };

    let respData;
    try {
      respData = await _streamingRequestWithRelayFailover({
        credentialState,
        buildProto: buildTurnProto,
        timeoutMs,
        maxRetries: 2,
      });
    } catch (e) {
      const errCode = e.code || "UNKNOWN";
      const baseMeta = buildSearchMeta(turn + 1, { errorCode: errCode });

      // Auto-retry with trimmed context on payload/timeout errors
      if ((errCode === "PAYLOAD_TOO_LARGE" || errCode === "TIMEOUT") && messages.length > 1) {
        log(`${errCode} on turn ${turn + 1}: trimming context and retrying...`);
        if (_trimMessages(messages, trimState)) contextTrimmed = true;
        try {
          respData = await _streamingRequestWithRelayFailover({
            credentialState,
            buildProto: (currentApiKey, currentJwt) =>
              _buildRequest(currentApiKey, currentJwt, messages, toolDefs),
            timeoutMs,
            maxRetries: 2,
          });
        } catch (retryErr) {
          const retryCode = retryErr.code || errCode;
          return withLocalPrerankFallback({
            files: [],
            error: `${retryCode}: ${retryErr.message} (retry after context trim also failed)`,
            _meta: buildSearchMeta(turn + 1, { errorCode: retryCode, contextTrimmed: true }),
          });
        }
      } else {
        return withLocalPrerankFallback({
          files: [],
          error: `${errCode}: ${e.message}`,
          _meta: baseMeta,
        });
      }
    }

    const [thinking, toolInfo] = _parseResponse(respData);

    // Debug logging
    if (DEBUG_MODE) {
      console.error(`\n[DEBUG] ===== Turn ${turn + 1} Response =====`);
      console.error(`[DEBUG] Response size: ${respData.length} bytes`);
      console.error(`[DEBUG] Thinking: ${thinking.slice(0, 500)}${thinking.length > 500 ? '...' : ''}`);
      console.error(`[DEBUG] Tool info: ${toolInfo ? `${toolInfo[0]}` : 'null'}`);
    }

    if (toolInfo === null) {
      if (thinking.startsWith("[Error]")) {
        return withLocalPrerankFallback({ files: [], error: thinking, _meta: buildSearchMeta(turn + 1) });
      }
      if (thinking.includes("[TOOL_CALLS]") && malformedToolCallRetries < 1) {
        malformedToolCallRetries += 1;
        compensatedTurns += 1;
        messages.push({
          role: 1,
          content: "Your previous restricted_exec tool call was malformed. Resend the same research step with strict valid JSON: quote every object key and every string value, and do not truncate the call.",
        });
        log("Malformed tool call: requesting one strict-JSON retry");
        continue;
      }
      return withLocalPrerankFallback({ files: [], raw_response: thinking, _meta: buildSearchMeta(turn + 1) });
    }

    const [toolName, toolArgs] = toolInfo;

    if (toolName === "answer") {
      const answerXml = toolArgs.answer || "";
      log("Received final answer");
      const result = _parseAnswer(
        answerXml,
        projectRoot,
        bootstrapHints?.candidatePool || [],
        bootstrapHints?.source !== "remote",
        effectivePathPrefixes,
      );
      if (
        result.files.length === 0 &&
        bootstrapHints?.source === "local" &&
        (bootstrapHints.candidatePool || []).length > 0 &&
        emptyAnswerRetries < 1
      ) {
        emptyAnswerRetries += 1;
        compensatedTurns += 1;
        messages.push({
          role: 1,
          content: "Your ANSWER contained no verified file paths. Re-check the local verification leads and return at least the relevant existing files in the required ANSWER XML format; do not return grep keywords alone.",
        });
        log("Answer contained no files: requesting one verified-file retry");
        continue;
      }
      result.rg_patterns = [...new Set(executor.collectedRgPatterns)];
      result._meta = buildSearchMeta(turn + 1, { answerPathValidation: result.pathValidation });
      // A second empty answer is the end of the retry budget, not the end of
      // what the engine knows.
      return withLocalPrerankFallback(result);
    }

    if (toolName === "restricted_exec") {
      const callId = randomUUID();
      const argsJson = JSON.stringify(toolArgs);

      const cmds = Object.keys(toolArgs).filter((k) => k.startsWith("command"));
      log(`Executing ${cmds.length} local commands`);

      // Debug logging
      if (DEBUG_MODE) {
        console.error(`\n[DEBUG] ===== Tool Calls =====`);
        for (const cmdKey of cmds) {
          const cmd = toolArgs[cmdKey];
          console.error(`[DEBUG] ${cmdKey}: ${JSON.stringify(cmd)}`);
        }
      }

      // Check for valid commands (those with a type field)
      const validCommands = cmds.filter((k) => {
        const cmd = toolArgs[k];
        return cmd && typeof cmd === "object" && cmd.type;
      });
      if (validCommands.length === 0 && compensatedTurns < MAX_COMPENSATIONS) {
        compensatedTurns++;
        log(`Turn compensation: no valid commands, extending search by 1 turn (${compensatedTurns}/${MAX_COMPENSATIONS})`);
      } else if (validCommands.length === 0) {
        log(`Turn compensation skipped: max compensations (${MAX_COMPENSATIONS}) reached, forcing turn advance`);
      }

      const results = await executor.execToolCallAsync(toolArgs);

      // Update trim state with a compact summary of what we executed
      try {
        const tailUnique = (arr, n) => {
          const out = [];
          const seen = new Set();
          for (let i = arr.length - 1; i >= 0 && out.length < n; i--) {
            const v = arr[i];
            if (typeof v !== "string" || !v) continue;
            if (seen.has(v)) continue;
            seen.add(v);
            out.push(v);
          }
          return out.reverse();
        };

        const newCommands = [];
        const newFiles = [];
        const newPatterns = [];

        for (const cmdKey of cmds) {
          const cmd = toolArgs[cmdKey];
          if (!cmd || typeof cmd !== "object") continue;
          const t = cmd.type;
          if (t === "rg" && cmd.pattern) {
            newPatterns.push(cmd.pattern);
            newCommands.push({ type: "rg", desc: `rg ${cmd.pattern}` });
          } else if (t === "readfile" && cmd.file) {
            const shortFile = cmd.file.replace(/^\/codebase\//, "");
            newFiles.push(shortFile);
            newCommands.push({ type: "readfile", desc: `read ${shortFile}` });
          } else if (t === "tree" && cmd.path) {
            newCommands.push({ type: "tree", desc: `tree ${cmd.path}` });
          } else if (t === "powershell" && cmd.command) {
            newCommands.push({ type: "powershell", desc: "strict Windows process query" });
          }
        }

        trimState.recentCommands = [...trimState.recentCommands, ...newCommands].slice(-12);
        trimState.recentFiles = tailUnique([...trimState.recentFiles, ...newFiles], 20);
        trimState.recentPatterns = tailUnique([...trimState.recentPatterns, ...newPatterns], 30);
      } catch {
        // Ignore errors in trim state update
      }

      messages.push({
        role: 2,
        content: thinking,
        tool_call_id: callId,
        tool_name: "restricted_exec",
        tool_args_json: argsJson,
      });
      messages.push({ role: 4, content: results, ref_call_id: callId });

      // Inject force-answer after last effective search round
      const effectiveTurn = turn - compensatedTurns;
      if (effectiveTurn >= effectiveMaxTurns - 1 && !forceAnswerInjected) {
        messages.push({ role: 1, content: FINAL_FORCE_ANSWER });
        forceAnswerInjected = true;
        log("Injected force-answer prompt");
      }
    }
  }

  return withLocalPrerankFallback({
    files: [],
    error: "Max turns reached without getting an answer",
    rg_patterns: [...new Set(executor.collectedRgPatterns)],
    _meta: buildSearchMeta(totalApiCalls + compensatedTurns),
  });
}

/**
 * Search and return formatted result suitable for MCP tool response.
 *
 * @param {Object} opts
 * @param {string} opts.query
 * @param {string} opts.projectRoot
 * @param {string} [opts.apiKey]
 * @param {number} [opts.maxTurns=3]
 * @param {number} [opts.maxCommands=8]
 * @param {number} [opts.maxResults=10]
 * @param {number} [opts.treeDepth=3]
 * @param {number} [opts.timeoutMs=30000]
 * @param {string[]} [opts.excludePaths=[]]
 * @returns {Promise<string>}
 */
function _formatSearchResult(result, options) {
  const {
    maxTurns = 3,
    maxCommands = 8,
    maxResults = 10,
    timeoutMs = 30000,
    excludePaths = [],
  } = options;
  if (result.error) {
    const meta = result._meta;
    let errMsg = `Error: ${result.error}`;
    if (meta) {
      errMsg += `\n\n[diagnostic] error_type=${meta.errorCode || "unknown"}`;
      // A failure that lands before the repo map is built (the rate-limit
      // exits) has no tree to report. Print the tree fields only when they
      // exist rather than emitting "tree_depth_used=undefined".
      if (meta.treeDepth !== undefined) {
        errMsg += `, tree_depth_used=${meta.treeDepth}, tree_size=${meta.treeSizeKB}KB`;
      }
      if (meta.fellBack) errMsg += ` (auto fell back from requested depth)`;
      if (meta.contextTrimmed) errMsg += `, context_trimmed=true`;
      if (meta.projectRoot) errMsg += `\n[diagnostic] project_path=${meta.projectRoot}`;
      errMsg += `\n[config] max_turns=${maxTurns}, max_results=${maxResults}, max_commands=${maxCommands}, timeout_ms=${timeoutMs}`;
      if (excludePaths.length) errMsg += `, exclude_paths=[${excludePaths.join(", ")}]`;
      // Targeted hints based on error type
      if (meta.errorCode === "PAYLOAD_TOO_LARGE" || meta.errorCode === "TIMEOUT") {
        errMsg += `\n[hint] Payload/timeout error. Try: reduce tree_depth, reduce max_turns, add exclude_paths, or narrow project_path to a subdirectory.`;
      } else if (meta.errorCode === "AUTH_ERROR") {
        errMsg += `\n[hint] Authentication error. Configure YCE_RELAY_URL/YCE_RELAY_TOKEN (YCE_RELAY_TOKEN must be a YCE search key), or set YCE_API_KEY, then run yce-engine.mjs --check-key.`;
      } else if (meta.errorCode === "RATE_LIMITED") {
        errMsg += `\n[hint] Rate limited. Wait a moment and retry.`;
      } else {
        errMsg += `\n[hint] If the error is payload-related, try a lower tree_depth value or add exclude_paths.`;
      }
    }
    // The remote loop failed, but the local prerank pool was handed back in its
    // place. Listing it here is the whole point of that fallback: a caller
    // reading only the formatted output must still see the files.
    const fallbackFiles = result.files || [];
    if (fallbackFiles.length > 0) {
      errMsg += `\n\nFound ${fallbackFiles.length} relevant files (local prerank fallback; the remote search did not answer).`;
      errMsg += "\n";
      for (let i = 0; i < fallbackFiles.length; i++) {
        const entry = fallbackFiles[i];
        const rangesStr = _formatAnswerRanges(entry.ranges);
        errMsg += `\n  [${i + 1}/${fallbackFiles.length}] ${entry.full_path} (${rangesStr})`;
      }
      if (meta?.answerSource) errMsg += `\n\n[diagnostic] answer_source=${meta.answerSource}`;
    }
    return errMsg;
  }

  const files = result.files || [];
  const rgPatterns = result.rg_patterns || [];
  // Deduplicate + filter short patterns
  const uniquePatterns = [...new Set(rgPatterns)].filter((p) => p.length >= 3);

  if (!files.length && !uniquePatterns.length) {
    const raw = result.raw_response || "";
    if (!raw) return "No relevant files found.";
    const MAX_RAW = 500;
    const truncated = raw.length > MAX_RAW ? raw.slice(0, MAX_RAW) + "\n...[raw_response truncated]..." : raw;
    return `No relevant files found.\n\nRaw response:\n${truncated}`;
  }

  const parts = [];
  const n = files.length;

  if (files.length) {
    parts.push(`Found ${n} relevant files.`);
    parts.push("");
    for (let i = 0; i < files.length; i++) {
      const entry = files[i];
      const rangesStr = _formatAnswerRanges(entry.ranges);
      parts.push(`  [${i + 1}/${n}] ${entry.full_path} (${rangesStr})`);
    }
  } else {
    parts.push("No files found.");
  }

  if (uniquePatterns.length) {
    parts.push("");
    parts.push(`grep keywords: ${uniquePatterns.join(", ")}`);
  }

  // Append diagnostic metadata so the calling AI knows what happened
  const meta = result._meta;
  if (meta) {
    const fbNote = meta.fellBack ? ` (fell back from requested depth)` : "";
    parts.push("");
    let configLine = `[config] tree_depth=${meta.treeDepth}${fbNote}, tree_size=${meta.treeSizeKB}KB, max_turns=${maxTurns}, max_results=${maxResults}, timeout_ms=${timeoutMs}`;
    if (excludePaths.length) configLine += `, exclude_paths=[${excludePaths.join(", ")}]`;
    parts.push(configLine);
    const pathValidation = meta.answerPathValidation;
    if (pathValidation && Array.isArray(pathValidation.removed) && pathValidation.removed.length > 0) {
      parts.push(`[diagnostic] answer_path_validation_removed=${pathValidation.removed.join(", ")}`);
    }
    if (pathValidation && Array.isArray(pathValidation.corrected) && pathValidation.corrected.length > 0) {
      const corrected = pathValidation.corrected
        .map((item) => `${item.from}=>${item.to}`)
        .join(", ");
      parts.push(`[diagnostic] answer_path_validation_corrected=${corrected}`);
    }
    if (pathValidation && Array.isArray(pathValidation.merged) && pathValidation.merged.length > 0) {
      parts.push(`[diagnostic] answer_path_validation_merged=${pathValidation.merged.join(", ")}`);
    }
    if (pathValidation && Number(pathValidation.invalidRanges) > 0) {
      parts.push(`[diagnostic] answer_invalid_ranges_dropped=${pathValidation.invalidRanges}`);
    }
    if (Array.isArray(meta.prerankCandidatePathsRejected) && meta.prerankCandidatePathsRejected.length > 0) {
      parts.push(`[diagnostic] prerank_candidate_paths_rejected=${meta.prerankCandidatePathsRejected.join(", ")}`);
    }
    if (meta.answerSource) {
      parts.push(`[diagnostic] answer_source=${meta.answerSource}`);
    }
  }

  return parts.join("\n");
}

function _buildStructuredDiagnostics(result, options) {
  const meta = result?._meta || {};
  return {
    tree_depth: meta.treeDepth ?? options.treeDepth ?? null,
    requested_tree_depth: meta.requestedTreeDepth ?? options.treeDepth ?? null,
    tree_size_kb: meta.treeSizeKB ?? null,
    fell_back: meta.fellBack === true,
    auto_depth: meta.autoDepth === true || options.treeDepth === 0,
    context_trimmed: meta.contextTrimmed === true,
    repo_map_strategy: meta.repoMapStrategy || options.repoMapMode || "bootstrap_hotspot",
    hot_dirs: Array.isArray(meta.hotDirs) ? meta.hotDirs : [],
    exclude_paths: Array.isArray(meta.excludePaths) ? meta.excludePaths : [...(options.excludePaths || [])],
    path_prefixes: Array.isArray(meta.pathPrefixes)
      ? meta.pathPrefixes
      : _normalizePathPrefixes(options.pathPrefixes || []),
    max_turns: options.maxTurns ?? 3,
    max_commands: options.maxCommands ?? 8,
    max_results: options.maxResults ?? 10,
    early_answer_prompt: meta.earlyAnswerPrompt ?? _earlyAnswerPromptEnabled(),
    timeout_ms: options.timeoutMs ?? 30000,
    bootstrap_enabled: options.bootstrapEnabled !== false,
    bootstrap_tree_depth: options.bootstrapTreeDepth ?? 1,
    hotspot_top_k: options.hotspotTopK ?? 4,
    hotspot_tree_depth: options.hotspotTreeDepth ?? 2,
    hotspot_max_bytes: options.hotspotMaxBytes ?? 120 * 1024,
    bootstrap_max_turns: options.bootstrapMaxTurns ?? 2,
    bootstrap_max_commands: options.bootstrapMaxCommands ?? 6,
    turns_used: meta.turnsUsed ?? null,
    // "remote" when the files came out of the remote loop's ANSWER, which is
    // the normal case and stays null so existing consumers see no change;
    // "local_prerank" when a failure path handed back the pre-ranked pool.
    answer_source: meta.answerSource || null,
    error_type: meta.errorCode || null,
    project_path: meta.projectRoot || options.projectRoot || null,
    bootstrap_mode: meta.bootstrapMode || options.bootstrapMode || "local",
    bootstrap_remote_calls: meta.bootstrapRemoteCalls ?? 0,
    prerank_candidates: meta.prerankCandidates ?? 0,
    prerank_elapsed_ms: meta.prerankElapsedMs ?? 0,
    prerank_total_elapsed_ms: meta.prerankTotalElapsedMs ?? 0,
    prerank_lexical_hits: meta.prerankLexicalHits ?? null,
    prerank_confidence: meta.prerankConfidence || null,
    prerank_index_mode: meta.prerankIndexMode || "off",
    prerank_index_hits: meta.prerankIndexHits ?? 0,
    prerank_index_misses: meta.prerankIndexMisses ?? 0,
    prerank_index_load_ms: meta.prerankIndexLoadMs ?? 0,
    prerank_index_save_ms: meta.prerankIndexSaveMs ?? 0,
    prerank_candidate_paths: Array.isArray(meta.prerankCandidatePaths) ? meta.prerankCandidatePaths : [],
    prerank_candidate_paths_rejected: Array.isArray(meta.prerankCandidatePathsRejected) ? meta.prerankCandidatePathsRejected : [],
    answer_path_validation: {
      removed: Array.isArray(meta.answerPathValidation?.removed) ? meta.answerPathValidation.removed : [],
      corrected: Array.isArray(meta.answerPathValidation?.corrected) ? meta.answerPathValidation.corrected : [],
      invalid_ranges: Number(meta.answerPathValidation?.invalidRanges) || 0,
    },
    jev_screen_attempted: meta.jevScreen?.attempted === true,
    jev_screen_success: meta.jevScreen?.success === true,
    jev_screen_elapsed_ms: meta.jevScreen?.elapsedMs ?? 0,
    jev_screen_input_tokens: meta.jevScreen?.inputTokens ?? null,
    jev_screen_output_tokens: meta.jevScreen?.outputTokens ?? null,
    jev_screen_top_probability: meta.jevScreen?.topProbability ?? null,
    // ?? not ||: false means "screened but too undecided to act on", which is
    // exactly what this field exists to distinguish from "never screened".
    jev_screen_reorder_applied: meta.jevScreen?.reorderApplied ?? null,
    // ?? not ||: false is the state this field exists to report, and || would
    // collapse it into null.
    jev_screen_entitled: meta.jevScreen?.entitled ?? null,
    jev_screen_skip_reason: meta.jevScreen?.skipReason || null,
    jev_cooldown_remaining_ms: meta.jevScreen?.cooldownRemainingMs ?? null,
    jev_key_source: meta.jevScreen?.keySource || null,
    jev_key_id: meta.jevScreen?.keyId || null,
    jev_lease_error: meta.jevScreen?.leaseError || null,
    jev_lease_prefetched: typeof meta.jevScreen?.leasePrefetched === "boolean" ? meta.jevScreen.leasePrefetched : null,
    jev_lease_elapsed_ms: Number.isFinite(meta.jevScreen?.leaseElapsedMs) ? meta.jevScreen.leaseElapsedMs : null,
  };
}

function _searchDetailsFrom(result, options) {
  const files = (result.files || []).map((entry) => ({
    path: entry.full_path,
    ranges: Array.isArray(entry.ranges) ? entry.ranges : [],
  }));
  const grepPatterns = [...new Set(result.rg_patterns || [])].filter((pattern) => pattern.length >= 3);
  const output = _formatSearchResult(result, options);
  return {
    success: !result.error,
    output,
    result_present: files.length > 0 || grepPatterns.length > 0,
    empty_result: !result.error && files.length === 0 && grepPatterns.length === 0,
    files,
    grep_patterns: grepPatterns,
    diagnostics: _buildStructuredDiagnostics(result, options),
    error: result.error || null,
  };
}

export async function searchWithDetails(options) {
  return _searchDetailsFrom(await search(options), options);
}

export async function searchWithDetailsDeferred(options) {
  const { result, usageFlushed } = await _searchDeferred(options);
  return { details: _searchDetailsFrom(result, options), usageFlushed };
}

export async function searchWithContent(options) {
  const details = await searchWithDetails(options);
  return details.output;
}

/**
 * Extract YCE API key info (for CLI/tool use).
 * @returns {Promise<Object>}
 */
export async function extractKeyInfo() {
  const leased = await leaseApiKeyFromRelay();
  if (leased) {
    return { api_key: leased, db_path: "relay:/yce/lease-key" };
  }

  const envKey = String(process.env.YCE_API_KEY || "").trim();
  if (envKey) {
    return { api_key: envKey, db_path: "env:YCE_API_KEY" };
  }

  return {
    error: "YCE relay key lease failed.",
    hint:
      "Configure YCE_RELAY_URL/YCE_RELAY_TOKEN (default relay: https://yce.aigy.de; YCE_RELAY_TOKEN must be a YCE search key) " +
      "or set YCE_API_KEY.",
    detail: _lastRelayError || undefined,
    db_path: _normalizeRelayUrl(process.env.YCE_RELAY_URL) || DEFAULT_YCE_RELAY_ORIGIN,
  };
}

export const __test = {
  YceEngineError,
  runLocalBootstrapPhase: _runLocalBootstrapPhase,
  formatLocalPrerankCandidates: _formatLocalPrerankCandidates,
  localPrerankAnswerFiles: _localPrerankAnswerFiles,
  formatAnswerRanges: _formatAnswerRanges,
  buildSystemPrompt,
  selectJevCandidates: _selectJevCandidates,
  leaseJevKey: _leaseJevKey,
  reportJevUsage: _reportJevUsage,
  correctLocalCandidatePath: _correctLocalCandidatePath,
  normalizePathPrefixes: _normalizePathPrefixes,
  matchesPathPrefix: _matchesPathPrefix,
  buildPrefixRepoMap: _buildPrefixRepoMap,
  parseAnswer: _parseAnswer,
  parseToolCall: _parseToolCall,
  extractStreamError: _extractStreamError,
  isTransientCapacitySignal: _isTransientCapacitySignal,
  leaseApiKeyFromRelay,
  leaseRelayCredential: _leaseRelayCredential,
  protocolAuthHeaders: _protocolAuthHeaders,
  usesPublicYceProtocolProxy: _usesPublicYceProtocolProxy,
  streamingRequest: _streamingRequest,
  streamingRequestWithRelayFailover: _streamingRequestWithRelayFailover,
  API_BASE,
  AUTH_BASE,
  unaryRequest: _unaryRequest,
  classifyError: _classifyError,
  flushUsageReports: _flushUsageReports,
  searchDeferred: _searchDeferred,
  leaseReusable: _leaseReusable,
  accumulateLeaseUsage: _accumulateLeaseUsage,
  releaseLeaseUsage: _releaseLeaseUsage,
  reportLeaseFailure: _reportLeaseFailure,
  clearRelayCredentialState: _clearRelayCredentialState,
  setRelayStateFile(path) {
    _relayStateFile = path;
    _relayStateLoaded = false;
  },
  resetRelayState() {
    _leasedRelay = null;
    _lastRelayError = "";
    _lastRelayFailure = null;
    _relayQuotaBlockedUntilMs = 0;
    _relayLeaseBackoffUntilMs = 0;
    _relayStateLoaded = false;
    _jwtCache.clear();
    try { rmSync(_relayStateFile, { force: true }); } catch {}
  },
};
