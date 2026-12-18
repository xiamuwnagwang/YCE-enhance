const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawn } = require("child_process");
const { runLocalFastSearch } = require("./localFastSearch");
const {
  buildCodeContext,
  buildRelatedSymbols,
  DEFAULT_CODE_CONTEXT_MAX_TOKENS,
} = require("./codeContext");

const ROOT_DIR = path.resolve(__dirname, "..", "..");
function expandHomePath(inputPath) {
  if (typeof inputPath !== "string") {
    return inputPath;
  }
  if (inputPath === "~") {
    return os.homedir();
  }
  if (inputPath.startsWith("~/")) {
    return path.join(os.homedir(), inputPath.slice(2));
  }
  return inputPath;
}

function resolveConfigPath(inputPath) {
  const expanded = expandHomePath(inputPath);
  if (typeof expanded !== "string" || expanded.trim().length === 0) {
    return expanded;
  }
  if (path.isAbsolute(expanded)) {
    return path.normalize(expanded);
  }
  return path.resolve(ROOT_DIR, expanded);
}

function resolvePromptEnhanceScript(configuredValue) {
  const configuredPath = resolveConfigPath(configuredValue || DEFAULTS.promptEnhanceScript);
  return configuredPath;
}

const DEFAULTS = {
  promptEnhanceScript: "./scripts/prompt-enhance.js",
  promptEnhanceMode: "agent",
  promptEnhanceEnableSearch: true,
  yceEngineScript: "./vendor/yce-engine/yce-engine.mjs",
  yceEngineMaxResults: 10,
  yceEngineMaxTurns: 3,
  yceEngineMaxCommands: 8,
  yceEngineTreeDepth: 0,
  yceEngineExcludePaths: [],
  yceEngineRepoMapMode: "bootstrap_hotspot",
  yceEngineBootstrapEnabled: true,
  yceEngineBootstrapTreeDepth: 1,
  yceEngineHotspotTopK: 4,
  yceEngineHotspotTreeDepth: 2,
  yceEngineHotspotMaxBytes: 120 * 1024,
  yceEngineBootstrapMaxTurns: 2,
  yceEngineBootstrapMaxCommands: 6,
  yceEngineBootstrapMode: "local",
  yceJevScreenEnabled: true,
  yceCodeContextEnabled: true,
  yceCodeContextMaxTokens: DEFAULT_CODE_CONTEXT_MAX_TOKENS,
  yceRelayUrl: "https://yce.aigy.de",
  yceSearchCacheEnabled: true,
  yceSearchCacheTtlMs: 21600000,
  defaultMode: "auto",
  timeoutEnhanceMs: 300000,
  timeoutAutoEnhanceMs: 60000,
  timeoutSearchMs: 180000,
  // relay 的联网检索墙在 agent 意图下最长 215s（检索段 100s + agent 预留 90s + 进程开销 5s），
  // 客户端必须比它宽，否则用户拿到的是客户端超时而不是检索结果。普通检索仍在十来秒内返回。
  timeoutNetworkMs: 240000,
  // Relay 侧 y-plan 默认服务端超时为 480s，客户端跟随该预算。
  timeoutPlanMs: 480000,
  // Y-Plan 规划能力默认开启；用户可通过 .env / 安装脚本关闭。
  enablePlan: true,
};

const PLAN_DISABLED_MESSAGE =
  "Y-Plan 规划能力已关闭。请在 .env 设置 YCE_ENABLE_PLAN=true，或运行安装脚本 --setup --enable-plan true。";

function parseEnvFile(filePath) {
  if (!fs.existsSync(filePath)) {
    return {};
  }

  const content = fs.readFileSync(filePath, "utf8");
  const result = {};
  for (const line of content.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) {
      continue;
    }
    const match = trimmed.match(/^([A-Z0-9_]+)\s*=\s*(.*)$/i);
    if (!match) {
      continue;
    }
    const [, key, rawValue] = match;
    result[key] = rawValue.replace(/^['"]|['"]$/g, "").trim();
  }
  return result;
}

function toPositiveInt(value, fallback) {
  const parsed = Number.parseInt(value, 10);
  if (Number.isFinite(parsed) && parsed > 0) {
    return parsed;
  }
  return fallback;
}

function toOptionalPositiveInt(value, fallback = null) {
  if (value === null || value === undefined || String(value).trim() === "") {
    return fallback;
  }
  return toPositiveInt(value, fallback);
}

function toBoundedInt(value, { name, min, max, fallback }) {
  if (value === null || value === undefined || String(value).trim() === "") {
    return fallback;
  }
  const normalized = String(value).trim();
  const parsed = Number(normalized);
  if (!/^\d+$/.test(normalized) || !Number.isSafeInteger(parsed) || parsed < min || parsed > max) {
    throw new RangeError(`${name} must be an integer between ${min} and ${max}.`);
  }
  return parsed;
}

function toBoundedIntOrFallback(value, fallback, min, max) {
  try {
    return toBoundedInt(value, { name: "value", min, max, fallback });
  } catch {
    return fallback;
  }
}

function normalizeExcludePaths(value) {
  const values = Array.isArray(value) ? value : value === undefined || value === null ? [] : [value];
  return [...new Set(values.flatMap((item) => String(item).split(","))
    .map((item) => item.trim())
    .filter(Boolean))];
}

function toBoolean(value, fallback = false) {
  if (typeof value === "boolean") {
    return value;
  }

  if (typeof value === "string") {
    const normalized = value.trim().toLowerCase();
    if (["1", "true", "yes", "on"].includes(normalized)) {
      return true;
    }
    if (["0", "false", "no", "off"].includes(normalized)) {
      return false;
    }
  }

  return fallback;
}

function hasOwn(object, key) {
  return Object.prototype.hasOwnProperty.call(object, key);
}

function buildPromptEnhanceEnv(merged) {
  const childEnv = {};

  if (hasOwn(merged, "YCE_PROMPT_ENHANCE_MODE") && isNonEmptyString(merged.YCE_PROMPT_ENHANCE_MODE)) {
    const enhanceMode = String(merged.YCE_PROMPT_ENHANCE_MODE).trim();
    if (enhanceMode) {
      childEnv.YCE_PROMPT_ENHANCE_MODE = enhanceMode;
    }
  }

  if (hasOwn(merged, "YCE_PROMPT_ENHANCE_ENABLE_SEARCH") && isNonEmptyString(merged.YCE_PROMPT_ENHANCE_ENABLE_SEARCH)) {
    childEnv.YCE_PROMPT_ENHANCE_ENABLE_SEARCH = toBoolean(
      merged.YCE_PROMPT_ENHANCE_ENABLE_SEARCH,
      DEFAULTS.promptEnhanceEnableSearch
    )
      ? "true"
      : "false";
  }

  if (hasOwn(merged, "YCE_RELAY_URL") && isNonEmptyString(merged.YCE_RELAY_URL)) {
    childEnv.YCE_RELAY_URL = String(merged.YCE_RELAY_URL).trim();
  }

  if (hasOwn(merged, "YCE_RELAY_TOKEN") && isNonEmptyString(merged.YCE_RELAY_TOKEN)) {
    childEnv.YCE_RELAY_TOKEN = String(merged.YCE_RELAY_TOKEN).trim();
  }

  return childEnv;
}

function buildCustomProvider(merged, prefix) {
  const read = (key) =>
    hasOwn(merged, key) && isNonEmptyString(merged[key]) ? String(merged[key]).trim() : "";
  const provider = read(`${prefix}_PROVIDER`);
  const baseUrl = read(`${prefix}_BASE_URL`);
  const token = read(`${prefix}_TOKEN`);
  const model = read(`${prefix}_MODEL`);
  if (!provider && !baseUrl && !token && !model) {
    return null;
  }
  const config = { provider, baseUrl, token, model };
  const temperature = Number(read(`${prefix}_TEMPERATURE`));
  if (Number.isFinite(temperature)) {
    config.temperature = temperature;
  }
  if (read(`${prefix}_FORCE_STREAM`) === "true") {
    config.forceStream = true;
  }
  return config;
}

function buildYPlanCustomProvider(merged) {
  return buildCustomProvider(merged, "YCE_YPLAN");
}

function buildEnhanceCustomProvider(merged) {
  return buildCustomProvider(merged, "YCE_ENHANCE");
}

function buildYceEngineEnv(merged) {
  const childEnv = {};
  const relayUrl =
    (hasOwn(merged, "YCE_RELAY_URL") && isNonEmptyString(merged.YCE_RELAY_URL)
      ? String(merged.YCE_RELAY_URL).trim()
      : "") || DEFAULTS.yceRelayUrl;
  const relayToken =
    hasOwn(merged, "YCE_RELAY_TOKEN") && isNonEmptyString(merged.YCE_RELAY_TOKEN)
      ? String(merged.YCE_RELAY_TOKEN).trim()
      : "";

  if (relayUrl) childEnv.YCE_RELAY_URL = relayUrl;
  if (relayToken) childEnv.YCE_RELAY_TOKEN = relayToken;

  const passthroughKeys = [
    "YCE_API_KEY",
    "YCE_LOCAL_FALLBACK",
    "TYPESAFE_API_KEY",
    "YCE_PRERANK_CJK",
    "YCE_PRERANK_INDEX",
    "YCE_PRERANK_INDEX_DIR",
    "YCE_DEFER_USAGE_FLUSH",
    "YCE_EARLY_ANSWER",
  ];

  for (const key of passthroughKeys) {
    if (hasOwn(merged, key) && isNonEmptyString(merged[key])) {
      childEnv[key] = String(merged[key]).trim();
    }
  }

  // Normalized so the search-cache layer always sees resolved values,
  // regardless of whether the caller set YCE_SEARCH_CACHE at all.
  childEnv.YCE_SEARCH_CACHE = toBoolean(merged.YCE_SEARCH_CACHE, DEFAULTS.yceSearchCacheEnabled)
    ? "true"
    : "off";
  childEnv.YCE_SEARCH_CACHE_TTL_MS = String(
    toPositiveInt(merged.YCE_SEARCH_CACHE_TTL_MS, DEFAULTS.yceSearchCacheTtlMs),
  );
  if (hasOwn(merged, "YCE_SEARCH_CACHE_DIR") && isNonEmptyString(merged.YCE_SEARCH_CACHE_DIR)) {
    childEnv.YCE_SEARCH_CACHE_DIR = String(merged.YCE_SEARCH_CACHE_DIR).trim();
  }

  return childEnv;
}

function loadRuntimeConfig() {
  const envFile = parseEnvFile(path.join(ROOT_DIR, ".env"));
  const merged = { ...envFile, ...process.env };
  const relayToken = isNonEmptyString(merged.YCE_RELAY_TOKEN)
    ? String(merged.YCE_RELAY_TOKEN).trim()
    : "";
  return {
    rootDir: ROOT_DIR,
    promptEnhanceScript: resolvePromptEnhanceScript(merged.YCE_PROMPT_ENHANCE_SCRIPT),
    yceEngineScript: resolveConfigPath(merged.YCE_ENGINE_SCRIPT || merged.YCE_FAST_CONTEXT_SCRIPT || DEFAULTS.yceEngineScript),
    yceEngineMaxResults: toPositiveInt(merged.YCE_ENGINE_MAX_RESULTS || merged.YCE_FAST_CONTEXT_MAX_RESULTS, DEFAULTS.yceEngineMaxResults),
    yceEngineMaxTurns: toPositiveInt(merged.YCE_ENGINE_MAX_TURNS || merged.YCE_FAST_CONTEXT_MAX_TURNS, DEFAULTS.yceEngineMaxTurns),
    yceEngineMaxCommands: toBoundedIntOrFallback(merged.YCE_ENGINE_MAX_COMMANDS, DEFAULTS.yceEngineMaxCommands, 1, 20),
    yceEngineTreeDepth: toBoundedIntOrFallback(merged.YCE_ENGINE_TREE_DEPTH, DEFAULTS.yceEngineTreeDepth, 0, 6),
    yceEngineExcludePaths: normalizeExcludePaths(merged.YCE_ENGINE_EXCLUDE_PATHS || DEFAULTS.yceEngineExcludePaths),
    yceEngineRepoMapMode: ["classic", "bootstrap_hotspot"].includes(merged.YCE_ENGINE_REPO_MAP_MODE)
      ? merged.YCE_ENGINE_REPO_MAP_MODE
      : DEFAULTS.yceEngineRepoMapMode,
    yceEngineBootstrapEnabled: toBoolean(merged.YCE_ENGINE_BOOTSTRAP_ENABLED, DEFAULTS.yceEngineBootstrapEnabled),
    yceEngineBootstrapTreeDepth: toBoundedIntOrFallback(merged.YCE_ENGINE_BOOTSTRAP_TREE_DEPTH, DEFAULTS.yceEngineBootstrapTreeDepth, 1, 3),
    yceEngineHotspotTopK: toBoundedIntOrFallback(merged.YCE_ENGINE_HOTSPOT_TOP_K, DEFAULTS.yceEngineHotspotTopK, 0, 8),
    yceEngineHotspotTreeDepth: toBoundedIntOrFallback(merged.YCE_ENGINE_HOTSPOT_TREE_DEPTH, DEFAULTS.yceEngineHotspotTreeDepth, 1, 4),
    yceEngineHotspotMaxBytes: toBoundedIntOrFallback(merged.YCE_ENGINE_HOTSPOT_MAX_BYTES, DEFAULTS.yceEngineHotspotMaxBytes, 16 * 1024, 250 * 1024),
    yceEngineBootstrapMaxTurns: toBoundedIntOrFallback(merged.YCE_ENGINE_BOOTSTRAP_MAX_TURNS, DEFAULTS.yceEngineBootstrapMaxTurns, 1, 5),
    yceEngineBootstrapMaxCommands: toBoundedIntOrFallback(merged.YCE_ENGINE_BOOTSTRAP_MAX_COMMANDS, DEFAULTS.yceEngineBootstrapMaxCommands, 1, 20),
    yceEngineBootstrapMode: ["local", "remote"].includes(String(merged.YCE_ENGINE_BOOTSTRAP_MODE || "").trim().toLowerCase())
      ? String(merged.YCE_ENGINE_BOOTSTRAP_MODE).trim().toLowerCase()
      : DEFAULTS.yceEngineBootstrapMode,
    yceJevScreenEnabled: toBoolean(merged.YCE_JEV_SCREEN, DEFAULTS.yceJevScreenEnabled),
    yceCodeContextEnabled: toBoolean(merged.YCE_CODE_CONTEXT, DEFAULTS.yceCodeContextEnabled),
    yceCodeContextMaxTokens: toPositiveInt(merged.YCE_CODE_CONTEXT_MAX_TOKENS, DEFAULTS.yceCodeContextMaxTokens),
    promptEnhanceEnv: buildPromptEnhanceEnv(merged),
    yceEngineEnv: buildYceEngineEnv(merged),
    yceRelayUrl:
      (isNonEmptyString(merged.YCE_RELAY_URL)
        ? String(merged.YCE_RELAY_URL).trim()
        : "") || DEFAULTS.yceRelayUrl,
    yceSearchCacheEnabled: toBoolean(merged.YCE_SEARCH_CACHE, DEFAULTS.yceSearchCacheEnabled),
    yceSearchCacheTtlMs: toPositiveInt(merged.YCE_SEARCH_CACHE_TTL_MS, DEFAULTS.yceSearchCacheTtlMs),
    yceRelayToken: isNonEmptyString(merged.YCE_RELAY_TOKEN)
      ? String(merged.YCE_RELAY_TOKEN).trim()
      : "",
    hasPromptEnhanceToken: Boolean(relayToken),
    defaultMode: merged.YCE_DEFAULT_MODE || DEFAULTS.defaultMode,
    timeoutEnhanceMs: toPositiveInt(merged.YCE_TIMEOUT_ENHANCE_MS, DEFAULTS.timeoutEnhanceMs),
    timeoutAutoEnhanceMs: toPositiveInt(merged.YCE_TIMEOUT_AUTO_ENHANCE_MS, DEFAULTS.timeoutAutoEnhanceMs),
    timeoutSearchMs: toPositiveInt(merged.YCE_TIMEOUT_SEARCH_MS, DEFAULTS.timeoutSearchMs),
    timeoutNetworkMs: toPositiveInt(
      merged.YCE_TIMEOUT_NETWORK_MS,
      DEFAULTS.timeoutNetworkMs,
    ),
    timeoutPlanMs: toPositiveInt(merged.YCE_TIMEOUT_PLAN_MS, DEFAULTS.timeoutPlanMs),
    enablePlan: toBoolean(merged.YCE_ENABLE_PLAN, DEFAULTS.enablePlan),
    yPlanCustomProvider: buildYPlanCustomProvider(merged),
    enhanceCustomProvider: buildEnhanceCustomProvider(merged),
    yPlanBackend: isNonEmptyString(merged.YCE_YPLAN_BACKEND)
      ? String(merged.YCE_YPLAN_BACKEND).trim()
      : "relay",
    enhanceBackend: isNonEmptyString(merged.YCE_ENHANCE_BACKEND)
      ? String(merged.YCE_ENHANCE_BACKEND).trim()
      : "relay",
    yPlanCli: isNonEmptyString(merged.YCE_YPLAN_CLI)
      ? String(merged.YCE_YPLAN_CLI).trim()
      : "",
    yPlanConfig: isNonEmptyString(merged.YCE_YPLAN_CONFIG)
      ? String(merged.YCE_YPLAN_CONFIG).trim()
      : "",
    yPlanSkillRoot: isNonEmptyString(merged.YCE_YPLAN_SKILL_ROOT)
      ? String(merged.YCE_YPLAN_SKILL_ROOT).trim()
      : "",
  };
}

function parseArgs(argv) {
  const result = { _: [] };
  let index = 0;

  while (index < argv.length) {
    const arg = argv[index];
    if (!arg.startsWith("--")) {
      result._.push(arg);
      index += 1;
      continue;
    }

    const key = arg.slice(2);
    const next = argv[index + 1];
    if (next && !next.startsWith("--")) {
      if (key === "exclude" || key === "accept") {
        result[key] = [...(Array.isArray(result[key]) ? result[key] : []), next];
      } else {
        result[key] = next;
      }
      index += 2;
    } else {
      result[key] = true;
      index += 1;
    }
  }

  return result;
}

function isNonEmptyString(value) {
  return typeof value === "string" && value.trim().length > 0;
}

function normalizeQuery(args) {
  return args._.join(" ").trim();
}

function ensureAbsolutePath(inputPath) {
  if (!isNonEmptyString(inputPath)) {
    return inputPath;
  }
  if (path.isAbsolute(inputPath)) {
    return path.normalize(inputPath);
  }
  return path.resolve(process.cwd(), inputPath);
}

function fileExists(targetPath) {
  return isNonEmptyString(targetPath) && fs.existsSync(targetPath);
}

function isDirectory(targetPath) {
  try {
    return fs.statSync(targetPath).isDirectory();
  } catch {
    return false;
  }
}

function summarizeText(text, limit = 20) {
  if (!isNonEmptyString(text)) {
    return [];
  }
  return text
    .replace(/\u001b\[[0-9;]*m/g, "")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .slice(0, limit);
}

function extractEnhancedBlock(rawStdout) {
  if (!isNonEmptyString(rawStdout)) {
    return null;
  }
  const match = rawStdout.match(/<enhanced>\s*([\s\S]*?)\s*<\/enhanced>/i);
  return match ? match[1].trim() : null;
}

/**
 * 解析增强脚本 stdout 中的 <task-plan> 任务锚点块（JSON：{goal, stages}）。
 * 块缺省或 JSON 无效时返回 null，不影响增强主结果。
 */
function extractTaskPlanBlock(rawStdout) {
  if (!isNonEmptyString(rawStdout)) {
    return null;
  }
  const match = rawStdout.match(/<task-plan>\s*([\s\S]*?)\s*<\/task-plan>/i);
  if (!match) {
    return null;
  }
  try {
    const parsed = JSON.parse(match[1]);
    if (!parsed || typeof parsed.goal !== "string" || !parsed.goal.trim()) {
      return null;
    }
    return {
      goal: parsed.goal.trim(),
      stages: Array.isArray(parsed.stages) ? parsed.stages : [],
    };
  } catch {
    return null;
  }
}

function parseEnhancedContent(content) {
  const text = isNonEmptyString(content) ? content.trim() : "";
  if (!text) {
    return { recommendedSkills: [], prompt: null };
  }

  const recommendedSkills = [];
  let prompt = text;

  const promptMarker = /增强提示词正文[：:]/;
  const promptMatch = text.match(promptMarker);
  if (promptMatch) {
    const markerIndex = promptMatch.index;
    const before = text.slice(0, markerIndex).trim();
    const after = text.slice(markerIndex + promptMatch[0].length).trim();
    prompt = after || null;

    for (const line of before.split(/\r?\n/)) {
      const skillMatch = line.trim().match(/^\-\s*([^：:]+)[：:]/);
      if (skillMatch) {
        recommendedSkills.push(skillMatch[1].trim());
      }
    }
  } else {
    const lines = text.split(/\r?\n/);
    const promptLines = [];
    let inRecommendation = false;
    for (const rawLine of lines) {
      const line = rawLine.trim();
      if (!line) {
        if (!inRecommendation) {
          promptLines.push(rawLine);
        }
        continue;
      }
      if (/^推荐技能[：:]?/.test(line)) {
        inRecommendation = true;
        continue;
      }
      if (inRecommendation) {
        const skillMatch = line.match(/^\-\s*([^：:]+)[：:]/);
        if (skillMatch) {
          recommendedSkills.push(skillMatch[1].trim());
          continue;
        }
        inRecommendation = false;
      }
      promptLines.push(rawLine);
    }
    prompt = promptLines.join("\n").trim() || null;
  }

  return {
    recommendedSkills: [...new Set(recommendedSkills)],
    prompt,
  };
}

const SEARCH_QUERY_STOP_PATTERNS = [
  /^#{1,6}\s+/,
  /^(期望输出规范|格式要求|结构约束|负向约束|必选字段|可选字段)\s*[：:]?$/i,
  /^(输出格式|语言|长度约束)\s*[：:].*$/i,
];

function normalizeSearchQuery(query, options = {}) {
  const text = isNonEmptyString(query) ? String(query).replace(/\r\n?/g, "\n").trim() : "";
  if (!text) {
    return "";
  }

  const {
    maxLength = 360,
    preserveSimpleQuery = true,
  } = options;

  if (preserveSimpleQuery && text.length <= maxLength && !text.includes("\n") && !/^\s*-/.test(text)) {
    return text;
  }

  const collected = [];
  for (const rawLine of text.split("\n")) {
    const trimmed = rawLine.trim();
    if (!trimmed) {
      continue;
    }
    if (/^```/.test(trimmed) || /^[-*_]{3,}$/.test(trimmed)) {
      continue;
    }
    if (SEARCH_QUERY_STOP_PATTERNS.some((pattern) => pattern.test(trimmed))) {
      if (collected.length > 0) {
        break;
      }
      continue;
    }

    let normalized = trimmed
      .replace(/^\d+[.)、]\s+/, "")
      .replace(/^[-*+]\s+/, "")
      .replace(/\*\*(.*?)\*\*/g, "$1")
      .replace(/`([^`]+)`/g, "$1")
      .trim();

    if (!normalized) {
      continue;
    }

    collected.push(normalized);
    if (collected.join(" ").length >= maxLength) {
      break;
    }
  }

  const candidate = (collected.length > 0 ? collected.join(" ") : text)
    .replace(/\s+/g, " ")
    .replace(/^[-–—_\s]+/, "")
    .trim();

  if (!candidate) {
    return text;
  }

  if (candidate.length <= maxLength) {
    return candidate;
  }

  return candidate.slice(0, maxLength).trim();
}

function nowIso() {
  return new Date().toISOString();
}

function buildError(source, code, message, extra = {}) {
  return { source, code, message, ...extra };
}

const LOCAL_SEARCH_SKIP_DIRS = new Set([
  ".git",
  ".next",
  ".turbo",
  ".vercel",
  "build",
  "coverage",
  "dist",
  "node_modules",
  "vendor",
]);

const LOCAL_SEARCH_TEXT_EXTENSIONS = new Set([
  ".c",
  ".cc",
  ".cjs",
  ".conf",
  ".config",
  ".cpp",
  ".css",
  ".env",
  ".example",
  ".go",
  ".h",
  ".hpp",
  ".html",
  ".java",
  ".js",
  ".json",
  ".jsx",
  ".md",
  ".mjs",
  ".php",
  ".ps1",
  ".py",
  ".rb",
  ".rs",
  ".sh",
  ".sql",
  ".svelte",
  ".toml",
  ".ts",
  ".tsx",
  ".txt",
  ".vue",
  ".xml",
  ".yaml",
  ".yml",
]);

const LOCAL_SEARCH_STOP_WORDS = new Set([
  "and",
  "the",
  "for",
  "with",
  "where",
  "what",
  "how",
  "this",
  "that",
  "在哪里",
  "哪里",
  "逻辑",
  "代码",
  "文件",
  "定位",
  "修复",
  "当前",
]);

function localSearchTokens(query) {
  const normalized = String(query || "")
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .toLowerCase();
  const rawTokens = normalized.match(/[a-z0-9_.$/-]{3,}|[\u4e00-\u9fa5]{2,}/g) || [];
  const tokens = [];
  for (const token of rawTokens) {
    const clean = token.replace(/^[-_.$/]+|[-_.$/]+$/g, "");
    if (!clean || LOCAL_SEARCH_STOP_WORDS.has(clean)) {
      continue;
    }
    tokens.push(clean);
  }
  return [...new Set(tokens)];
}

function isLocalSearchTextFile(filePath) {
  const base = path.basename(filePath);
  const ext = path.extname(base).toLowerCase();
  if (LOCAL_SEARCH_TEXT_EXTENSIONS.has(ext)) {
    return true;
  }
  return /(^|\.)(env|gitignore|dockerignore|npmrc|yarnrc|prettierrc|eslintrc|babelrc)$/i.test(base);
}

function collectLocalSearchFiles(rootDir, options = {}) {
  const {
    maxFiles = 5000,
    maxDepth = 8,
  } = options;
  const files = [];

  function walk(dir, depth) {
    if (files.length >= maxFiles || depth > maxDepth) {
      return;
    }

    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }

    for (const entry of entries) {
      if (files.length >= maxFiles) {
        break;
      }
      if (entry.name === ".env") {
        continue;
      }
      if (entry.name.startsWith(".") && ![".env", ".env.example", ".gitignore"].includes(entry.name)) {
        continue;
      }
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (!LOCAL_SEARCH_SKIP_DIRS.has(entry.name)) {
          walk(fullPath, depth + 1);
        }
        continue;
      }
      if (entry.isFile() && isLocalSearchTextFile(fullPath)) {
        files.push(fullPath);
      }
    }
  }

  walk(rootDir, 0);
  return files;
}

function findLineRanges(lines, tokens) {
  const ranges = [];
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index].toLowerCase();
    if (!tokens.some((token) => line.includes(token))) {
      continue;
    }

    const lineNo = index + 1;
    const previous = ranges[ranges.length - 1];
    if (previous && lineNo <= previous.end + 6) {
      previous.end = lineNo;
    } else {
      ranges.push({ start: lineNo, end: lineNo });
    }
    if (ranges.length >= 3) {
      break;
    }
  }
  return ranges.map((range) => (range.start === range.end ? `L${range.start}` : `L${range.start}-${range.end}`));
}

function localRangeToPair(range) {
  if (Array.isArray(range) && range.length >= 2) {
    return [Number(range[0]), Number(range[1])];
  }
  if (range && typeof range === "object") {
    return [Number(range.start), Number(range.end)];
  }
  const match = String(range || "").match(/^L(\d+)(?:-(\d+))?$/);
  if (!match) return null;
  return [Number(match[1]), Number(match[2] || match[1])];
}

function runLocalSearch({
  query,
  cwd,
  maxResults = 10,
  codeContextEnabled = true,
  codeContextMaxTokens = DEFAULT_CODE_CONTEXT_MAX_TOKENS,
}) {
  const result = {
    executed: true,
    success: true,
    query,
    raw_stdout: null,
    result_present: false,
    empty_result: false,
    files: [],
    exit_code: 0,
    stderr_summary: ["local fallback search"],
  };

  const attachCodeContext = () => {
    if (!codeContextEnabled || result.files.length === 0) return;
    result.code_context = buildCodeContext(
      { files: result.files },
      { budgetTokens: codeContextMaxTokens, projectRoot: cwd },
    );
  };

  const fast = runLocalFastSearch({ query, cwd, maxResults });
  if (fast.resultPresent) {
    result.result_present = true;
    result.raw_stdout = fast.output;
    result.stderr_summary = fast.diagnostics;
    result.files = Array.isArray(fast.files) ? fast.files : [];
    attachCodeContext();
    return { search: result, error: null };
  }

  const tokens = localSearchTokens(query);
  if (tokens.length === 0 || !isDirectory(cwd)) {
    result.empty_result = true;
    result.raw_stdout = fast.output || "No relevant files found by local fallback.";
    result.stderr_summary = fast.diagnostics && fast.diagnostics.length ? fast.diagnostics : result.stderr_summary;
    return { search: result, error: buildError("local-search", "EMPTY_RESULT", "Local fallback search returned no results.") };
  }

  const files = collectLocalSearchFiles(cwd);
  const matches = [];
  for (const filePath of files) {
    let content;
    try {
      content = fs.readFileSync(filePath, "utf8");
    } catch {
      continue;
    }

    const lowerPath = filePath.toLowerCase();
    const lowerContent = content.toLowerCase();
    let score = 0;
    let hitCount = 0;
    for (const token of tokens) {
      const inPath = lowerPath.includes(token);
      const inContent = lowerContent.includes(token);
      if (inPath) score += 8;
      if (inContent) {
        score += token.length >= 8 ? 6 : 3;
        hitCount += 1;
      }
    }

    if (score <= 0) {
      continue;
    }

    const lines = content.split(/\r?\n/);
    matches.push({
      filePath,
      relativePath: path.relative(cwd, filePath),
      score: score + hitCount,
      ranges: findLineRanges(lines, tokens),
    });
  }

  matches.sort((a, b) => b.score - a.score || a.relativePath.localeCompare(b.relativePath));
  const picked = matches.slice(0, Math.max(1, maxResults || 10));

  if (picked.length === 0) {
    result.empty_result = true;
    result.raw_stdout = fast.output || "No relevant files found by local fallback.";
    result.stderr_summary = fast.diagnostics && fast.diagnostics.length ? fast.diagnostics : result.stderr_summary;
    return { search: result, error: buildError("local-search", "EMPTY_RESULT", "Local fallback search returned no results.") };
  }

  result.result_present = true;
  result.files = picked.map((item) => ({
    path: item.filePath,
    ranges: item.ranges.map(localRangeToPair).filter(Boolean),
  }));
  result.raw_stdout = [
    `Found ${picked.length} relevant files by local fallback.`,
    "",
    ...picked.map((item, index) => {
      const rangeText = item.ranges.length > 0 ? ` (${item.ranges.join(", ")})` : "";
      return `  [${index + 1}/${picked.length}] ${item.filePath}${rangeText}`;
    }),
    "",
    `local fallback tokens: ${tokens.join(", ")}`,
  ].join("\n");

  attachCodeContext();
  return { search: result, error: null };
}

const QUOTA_PATTERNS = [
  /quota\s*(exceed|exhaust|used\s*up|reach|over|run\s*out)/i,
  /(insufficient|out\s*of)\s*(credit|balance|quota|fund|token)/i,
  /no\s*(remaining\s*)?(credit|balance|quota|fund)/i,
  /rate\s*limit\s*exceed/i,
  /payment\s*required/i,
  /billing/i,
  /subscription\s*(expired|required)/i,
  /(余额|额度|配额|计费)\s*(不足|耗尽|用尽|用完|超(出|限)|已满)/,
  /(无|没有)(剩余)?(余额|额度|配额)/,
  /欠费/,
  /(请)?充值/,
  /\b40[23]\b.*(quota|credit|balance|payment|billing)/i,
  /\b429\b.*(quota|credit|rate)/i,
];

function detectQuotaError(text) {
  if (!text) return false;
  const s = String(text);
  return QUOTA_PATTERNS.some((re) => re.test(s));
}

function xmlEscapeText(value) {
  return String(value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

function xmlEscapeAttr(value) {
  return xmlEscapeText(value).replace(/"/g, "&quot;");
}

function xmlCdata(value) {
  return `<![CDATA[${String(value).replace(/]]>/g, "]]]]><![CDATA[>")}]]>`;
}

function serializeForStdout(payload, pretty = false) {
  const lines = [];
  const indent = (level) => (pretty ? "  ".repeat(level) : "");

  const pushLine = (level, text) => {
    lines.push(`${indent(level)}${text}`);
  };

  const pushTextTag = (level, tagName, value, options = {}) => {
    const { cdata = false, always = false } = options;
    if (value === null || value === undefined || value === "") {
      if (always) {
        pushLine(level, `<${tagName}/>`);
      }
      return;
    }
    const serialized = cdata ? xmlCdata(value) : xmlEscapeText(value);
    pushLine(level, `<${tagName}>${serialized}</${tagName}>`);
  };

  const pushStringList = (level, wrapperTag, itemTag, items) => {
    if (!Array.isArray(items) || items.length === 0) {
      return;
    }
    pushLine(level, `<${wrapperTag}>`);
    for (const item of items) {
      pushTextTag(level + 1, itemTag, item, { cdata: true });
    }
    pushLine(level, `</${wrapperTag}>`);
  };

  pushLine(0, `<?xml version="1.0" encoding="UTF-8"?>`);
  pushLine(0, `<yce>`);
  pushTextTag(1, "success", payload.success === true ? "true" : "false");
  pushTextTag(1, "mode", payload.mode, { always: true });
  pushTextTag(1, "resolved-action", payload.resolved_action, { always: true });
  pushTextTag(1, "original-query", payload.original_query, { cdata: true, always: true });
  pushTextTag(1, "cwd", payload.cwd, { cdata: true, always: true });

  const degradation = payload.meta && payload.meta.degradation ? payload.meta.degradation : null;
  if (degradation && degradation.active === true) {
    pushLine(1, `<degraded active="true">`);
    pushTextTag(2, "summary", degradation.summary, { cdata: true, always: true });
    pushTextTag(2, "failed-stage", degradation.failed_stage, { always: true });
    pushTextTag(2, "search-query-source", degradation.search_query_source, { always: true });
    pushTextTag(2, "fallback-query", degradation.fallback_query, { cdata: true, always: true });
    if (degradation.error) {
      const attrs = [];
      if (degradation.error.source) {
        attrs.push(`source="${xmlEscapeAttr(degradation.error.source)}"`);
      }
      if (degradation.error.code) {
        attrs.push(`code="${xmlEscapeAttr(degradation.error.code)}"`);
      }
      pushLine(
        2,
        `<error${attrs.length > 0 ? ` ${attrs.join(" ")}` : ""}>${xmlCdata(degradation.error.message || "")}</error>`
      );
    }
    pushLine(1, `</degraded>`);
  } else {
    pushLine(1, `<degraded active="false"/>`);
  }

  if (payload.enhance) {
    const attrs = [
      `executed="${xmlEscapeAttr(payload.enhance.executed === true ? "true" : "false")}"`,
      `success="${xmlEscapeAttr(payload.enhance.success === true ? "true" : "false")}"`,
      `used-history="${xmlEscapeAttr(payload.enhance.used_history === true ? "true" : "false")}"`,
    ].join(" ");
    pushLine(1, `<enhanced ${attrs}>`);
    pushTextTag(2, "prompt", payload.enhance.prompt, { cdata: true, always: true });
    pushTextTag(2, "backend", payload.enhance.backend || "relay");
    pushTextTag(2, "runtime", payload.enhance.runtime);
    pushStringList(2, "recommended-skills", "skill", payload.enhance.recommended_skills);
    if (payload.enhance.task_plan && payload.enhance.task_plan.goal) {
      pushTextTag(2, "task-plan", JSON.stringify(payload.enhance.task_plan), { cdata: true });
    }
    pushTextTag(2, "raw-stdout", payload.enhance.raw_stdout, { cdata: true });
    pushStringList(2, "stderr-summary", "line", payload.enhance.stderr_summary);

    if (payload.enhance.raw_events_summary) {
      const rawEvents = payload.enhance.raw_events_summary;
      const rawAttrs = [
        `captured="${xmlEscapeAttr(rawEvents.captured === true ? "true" : "false")}"`,
      ];
      if (rawEvents.event_count !== undefined) {
        rawAttrs.push(`event-count="${xmlEscapeAttr(String(rawEvents.event_count))}"`);
      }
      pushLine(2, `<raw-events ${rawAttrs.join(" ")}>`); 
      pushTextTag(3, "error", rawEvents.error, { cdata: true });
      pushStringList(3, "event-types", "event-type", rawEvents.event_types);
      if (Array.isArray(rawEvents.preview) && rawEvents.preview.length > 0) {
        pushLine(3, `<preview>`);
        for (const previewItem of rawEvents.preview) {
          const previewAttrs = previewItem && previewItem.event
            ? ` event="${xmlEscapeAttr(previewItem.event)}"`
            : "";
          pushLine(4, `<event${previewAttrs}>`);
          pushStringList(5, "keys", "key", previewItem && Array.isArray(previewItem.keys) ? previewItem.keys : []);
          pushLine(4, `</event>`);
        }
        pushLine(3, `</preview>`);
      }
      pushLine(2, `</raw-events>`);
    }

    pushLine(1, `</enhanced>`);
  } else {
    pushLine(1, `<enhanced/>`);
  }

  if (payload.search) {
    const attrs = [
      `executed="${xmlEscapeAttr(payload.search.executed === true ? "true" : "false")}"`,
      `success="${xmlEscapeAttr(payload.search.success === true ? "true" : "false")}"`,
      `result-present="${xmlEscapeAttr(payload.search.result_present === true ? "true" : "false")}"`,
      `empty-result="${xmlEscapeAttr(payload.search.empty_result === true ? "true" : "false")}"`,
    ];
    if (payload.search.exit_code !== null && payload.search.exit_code !== undefined) {
      attrs.push(`exit-code="${xmlEscapeAttr(String(payload.search.exit_code))}"`);
    }
    pushLine(1, `<search ${attrs.join(" ")}>`);
    pushTextTag(2, "query", payload.search.query, { cdata: true, always: true });
    pushTextTag(2, "result", payload.search.raw_stdout, { cdata: true, always: true });
    const codeContext = payload.search.code_context;
    let relatedSymbolsElapsedMs = null;
    if (codeContext && Array.isArray(codeContext.files) && codeContext.files.length > 0) {
      const budgetTokens = codeContext.budgetTokens ?? codeContext.budget_tokens ?? 0;
      const usedTokens = codeContext.usedTokens ?? codeContext.used_tokens ?? 0;
      pushLine(
        2,
        `<code-context budget-tokens="${xmlEscapeAttr(String(budgetTokens))}" used-tokens="${xmlEscapeAttr(String(usedTokens))}">`,
      );
      for (const file of codeContext.files) {
        if (!file || typeof file !== "object") continue;
        const filePath = file.path || file.filePath || "";
        const startLine = file.startLine ?? file.start_line;
        const endLine = file.endLine ?? file.end_line;
        const fileAttrs = [
          `path="${xmlEscapeAttr(String(filePath))}"`,
          `start-line="${xmlEscapeAttr(String(startLine ?? ""))}"`,
          `end-line="${xmlEscapeAttr(String(endLine ?? ""))}"`,
        ];
        if (file.content === undefined || file.content === null) {
          pushLine(3, `<file ${fileAttrs.join(" ")}/>`);
        } else {
          pushLine(3, `<file ${fileAttrs.join(" ")}>${xmlCdata(file.content)}</file>`);
        }
      }
      pushLine(2, `</code-context>`);

      const relatedSymbolsStartedAt = Date.now();
      const relatedSymbols = buildRelatedSymbols(codeContext, { projectRoot: payload.cwd });
      relatedSymbolsElapsedMs = Date.now() - relatedSymbolsStartedAt;
      if (relatedSymbols && Array.isArray(relatedSymbols.symbols) && relatedSymbols.symbols.length > 0) {
        pushLine(2, `<related-symbols>`);
        for (const symbol of relatedSymbols.symbols) {
          const symbolAttrs = [
            `name="${xmlEscapeAttr(String(symbol.name))}"`,
            `path="${xmlEscapeAttr(String(symbol.path))}"`,
            `line="${xmlEscapeAttr(String(symbol.line))}"`,
            `kind="${xmlEscapeAttr(String(symbol.kind))}"`,
          ];
          pushLine(3, `<symbol ${symbolAttrs.join(" ")}/>`);
        }
        pushLine(2, `</related-symbols>`);
      }
    }
    if (payload.search.diagnostics && typeof payload.search.diagnostics === "object") {
      const diagnostics = relatedSymbolsElapsedMs !== null
        ? { ...payload.search.diagnostics, related_symbols_elapsed_ms: relatedSymbolsElapsedMs }
        : payload.search.diagnostics;
      const scalarFields = [
        ["tree-depth", "tree_depth"],
        ["requested-tree-depth", "requested_tree_depth"],
        ["tree-size-kb", "tree_size_kb"],
        ["fell-back", "fell_back"],
        ["auto-depth", "auto_depth"],
        ["context-trimmed", "context_trimmed"],
        ["repo-map-strategy", "repo_map_strategy"],
        ["max-turns", "max_turns"],
        ["max-commands", "max_commands"],
        ["max-results", "max_results"],
        ["early-answer-prompt", "early_answer_prompt"],
        ["timeout-ms", "timeout_ms"],
        ["bootstrap-enabled", "bootstrap_enabled"],
        ["bootstrap-tree-depth", "bootstrap_tree_depth"],
        ["hotspot-top-k", "hotspot_top_k"],
        ["hotspot-tree-depth", "hotspot_tree_depth"],
        ["hotspot-max-bytes", "hotspot_max_bytes"],
        ["bootstrap-max-turns", "bootstrap_max_turns"],
        ["bootstrap-max-commands", "bootstrap_max_commands"],
        ["bootstrap-mode", "bootstrap_mode"],
        ["bootstrap-remote-calls", "bootstrap_remote_calls"],
        ["prerank-candidates", "prerank_candidates"],
        ["prerank-elapsed-ms", "prerank_elapsed_ms"],
        ["prerank-total-elapsed-ms", "prerank_total_elapsed_ms"],
        ["prerank-lexical-hits", "prerank_lexical_hits"],
        ["prerank-confidence", "prerank_confidence"],
        ["prerank-index-mode", "prerank_index_mode"],
        ["prerank-index-hits", "prerank_index_hits"],
        ["prerank-index-misses", "prerank_index_misses"],
        ["prerank-index-load-ms", "prerank_index_load_ms"],
        ["prerank-index-save-ms", "prerank_index_save_ms"],
        ["jev-screen-attempted", "jev_screen_attempted"],
        ["jev-screen-success", "jev_screen_success"],
        ["jev-screen-elapsed-ms", "jev_screen_elapsed_ms"],
        ["jev-screen-input-tokens", "jev_screen_input_tokens"],
        ["jev-screen-output-tokens", "jev_screen_output_tokens"],
        ["jev-screen-top-probability", "jev_screen_top_probability"],
        // false = screened, but the top probability sat under the floor, so
        // the local ranking was kept.
        ["jev-screen-reorder-applied", "jev_screen_reorder_applied"],
        ["jev-screen-skip-reason", "jev_screen_skip_reason"],
        ["jev-key-source", "jev_key_source"],
        ["jev-key-id", "jev_key_id"],
        ["jev-lease-error", "jev_lease_error"],
        // true = the lease overlapped the local prerank (entitled users only),
        // false = sent after prerank, null = never sent.
        ["jev-lease-prefetched", "jev_lease_prefetched"],
        ["jev-lease-elapsed-ms", "jev_lease_elapsed_ms"],
        ["jev-screen-entitled", "jev_screen_entitled"],
        // Set only on a cache hit, where every other jev-* field is stripped:
        // marks "this result carried jev diagnostics from an earlier run and
        // they were dropped" — it says nothing about whether that run screened.
        ["jev-screen-replayed", "jev_screen_replayed"],
        ["turns-used", "turns_used"],
        // Present only when the remote loop failed and the engine handed back
        // its local prerank pool instead of an empty answer.
        ["answer-source", "answer_source"],
        ["error-type", "error_type"],
        ["project-path", "project_path"],
        ["ignore-file", "ignore_file"],
        ["cache-hit", "cache_hit"],
        ["cache-age-ms", "cache_age_ms"],
        ["cache-fingerprint", "cache_fingerprint"],
        ["cache-fingerprint-ms", "cache_fingerprint_ms"],
        ["related-symbols-elapsed-ms", "related_symbols_elapsed_ms"],
        ["usage-flush-detached", "usage_flush_detached"],
      ];
      pushLine(2, `<diagnostics>`);
      for (const [tagName, key] of scalarFields) {
        pushTextTag(3, tagName, diagnostics[key]);
      }
      pushStringList(3, "hot-dirs", "hot-dir", diagnostics.hot_dirs);
      pushStringList(3, "prerank-candidate-paths", "prerank-candidate-path", diagnostics.prerank_candidate_paths);
      pushStringList(3, "exclude-paths", "exclude-path", diagnostics.exclude_paths);
      pushStringList(3, "ignore-patterns", "ignore-pattern", diagnostics.ignore_patterns);
      pushLine(2, `</diagnostics>`);
    }
    pushStringList(2, "stderr-summary", "line", payload.search.stderr_summary);
    pushLine(1, `</search>`);
  } else {
    pushLine(1, `<search/>`);
  }

  if (payload.network_search) {
    const network = payload.network_search;
    const attrs = [
      `executed="${xmlEscapeAttr(network.executed === true ? "true" : "false")}"`,
      `success="${xmlEscapeAttr(network.success === true ? "true" : "false")}"`,
      `result-present="${xmlEscapeAttr(network.result_present === true ? "true" : "false")}"`,
    ];
    pushLine(1, `<network-search ${attrs.join(" ")}>`);
    pushTextTag(2, "request-id", network.request_id, { always: true });
    pushTextTag(2, "query", network.query, { cdata: true, always: true });
    pushTextTag(2, "profile", network.profile, { always: true });
    pushTextTag(2, "status", network.status, { always: true });
    pushTextTag(
      2,
      "classification",
      network.classification == null
        ? null
        : JSON.stringify(network.classification),
      { cdata: true },
    );
    const pushObjectList = (level, wrapperTag, itemTag, items) => {
      if (!Array.isArray(items) || items.length === 0) return;
      pushLine(level, `<${wrapperTag}>`);
      for (const item of items) {
        pushTextTag(level + 1, itemTag, JSON.stringify(item), { cdata: true });
      }
      pushLine(level, `</${wrapperTag}>`);
    };
    pushObjectList(2, "evidence", "source", network.evidence);
    pushObjectList(2, "summaries", "summary", network.summaries);
    pushObjectList(2, "provider-runs", "provider-run", network.provider_runs);
    pushObjectList(2, "failures", "failure", network.failures);
    if (network.usage && typeof network.usage === "object") {
      pushLine(2, `<usage>`);
      for (const [key, value] of Object.entries(network.usage)) {
        const tagName = String(key).replace(/_/g, "-");
        pushTextTag(3, tagName, value);
      }
      pushLine(2, `</usage>`);
    }
    pushLine(1, `</network-search>`);
  } else {
    // Keep the element in the XML contract, but make it explicit that the
    // network stage was skipped rather than executed and returned no result.
    pushLine(
      1,
      `<network-search executed="false" success="false" result-present="false"/>`,
    );
  }

  if (payload.task_context && payload.task_context.card) {
    const card = payload.task_context.card;
    const createdNow = payload.task_context.created_now === true;
    pushLine(1, `<task-context present="true" created-now="${createdNow ? "true" : "false"}">`);
    pushTextTag(2, "id", card.id);
    pushTextTag(2, "goal", card.goal, { cdata: true });
    pushTextTag(2, "status", card.status);
    const stages = Array.isArray(card.stages) ? card.stages : [];
    if (stages.length > 0) {
      pushLine(2, `<stages>`);
      for (const stage of stages) {
        pushLine(
          3,
          `<stage n="${xmlEscapeAttr(String(stage.n))}" done="${stage.done === true ? "true" : "false"}">`,
        );
        pushTextTag(4, "title", stage.title || "", { cdata: true, always: true });
        pushStringList(4, "accept", "item", stage.accept);
        pushLine(3, `</stage>`);
      }
      pushLine(2, `</stages>`);
    }
    pushTextTag(
      2,
      "recite",
      createdNow
        ? `已自动建卡 ${card.id}。请把 goal 与阶段验收记入你的计划/todo；中途调用带 --task ${card.id}，压缩后第一步执行 task show。`
        : `当前活跃任务卡 ${card.id}。上下文若被压缩过，以本卡 goal 与验收为准；完成前执行 task done 对照验收。`,
      { cdata: true },
    );
    pushLine(1, `</task-context>`);
  } else {
    pushLine(1, `<task-context present="false"/>`);
  }

  if (payload.plan) {
    const planResult = payload.plan;
    const attrs = [
      `executed="${xmlEscapeAttr(planResult.executed === true ? "true" : "false")}"`,
      `success="${xmlEscapeAttr(planResult.success === true ? "true" : "false")}"`,
      `result-present="${xmlEscapeAttr(planResult.result_present === true ? "true" : "false")}"`,
    ];
    pushLine(1, `<y-plan ${attrs.join(" ")}>`);
    pushTextTag(2, "request-id", planResult.request_id, { always: true });
    pushTextTag(2, "task", planResult.task, { cdata: true, always: true });
    pushTextTag(2, "plan", planResult.plan, { cdata: true, always: true });
    pushTextTag(2, "saved-path", planResult.saved_path, { cdata: true });
    pushTextTag(2, "search-used", planResult.search_used === true ? "true" : "false");
    pushTextTag(2, "custom-model", planResult.custom_model === true ? "true" : "false");
    pushTextTag(2, "status", planResult.status, { always: true });
    pushTextTag(2, "backend", planResult.backend || "relay");
    pushTextTag(2, "runtime", planResult.runtime);
    pushTextTag(2, "run-dir", planResult.run_dir, { cdata: true });
    pushLine(1, `</y-plan>`);
  } else {
    pushLine(1, `<y-plan executed="false" success="false" result-present="false"/>`);
  }

  if (Array.isArray(payload.errors) && payload.errors.length > 0) {
    pushLine(1, `<errors>`);
    for (const error of payload.errors) {
      const attrs = [];
      if (error.source) {
        attrs.push(`source="${xmlEscapeAttr(error.source)}"`);
      }
      if (error.code) {
        attrs.push(`code="${xmlEscapeAttr(error.code)}"`);
      }
      pushLine(2, `<error${attrs.length > 0 ? ` ${attrs.join(" ")}` : ""}>${xmlCdata(error.message || "")}</error>`);
    }
    pushLine(1, `</errors>`);
  } else {
    pushLine(1, `<errors/>`);
  }

  if (payload.meta) {
    pushLine(1, `<meta>`);
    if (payload.meta.durations_ms) {
      pushLine(2, `<durations-ms>`);
      pushTextTag(3, "enhance", payload.meta.durations_ms.enhance ?? 0);
      pushTextTag(3, "search", payload.meta.durations_ms.search ?? 0);
      pushTextTag(3, "network", payload.meta.durations_ms.network ?? 0);
      pushTextTag(3, "plan", payload.meta.durations_ms.plan ?? 0);
      pushTextTag(3, "total", payload.meta.durations_ms.total ?? 0);
      pushLine(2, `</durations-ms>`);
    }

    if (payload.meta.dependency_paths) {
      pushLine(2, `<dependency-paths>`);
      pushTextTag(3, "prompt-enhance-script", payload.meta.dependency_paths.prompt_enhance_script, { cdata: true, always: true });
      pushTextTag(3, "yce-engine-script", payload.meta.dependency_paths.yce_engine_script, { cdata: true, always: true });
      pushLine(2, `</dependency-paths>`);
    }

    pushTextTag(2, "timestamp", payload.meta.timestamp, { always: true });
    pushLine(1, `</meta>`);
  } else {
    pushLine(1, `<meta/>`);
  }

  pushLine(0, `</yce>`);
  return pretty ? lines.join("\n") : lines.join("");
}

function completeJsonLine(buffer) {
  if (!buffer.startsWith("{")) return null;
  const end = buffer.indexOf("\n");
  if (end < 0) return null;
  const line = buffer.slice(0, end);
  try {
    const parsed = JSON.parse(line);
    if (!parsed || typeof parsed !== "object") return null;
  } catch {
    return null;
  }
  return line;
}

// Node's fetch() ignores HTTP_PROXY/HTTPS_PROXY unless --use-env-proxy was
// present at startup (assigning NODE_USE_ENV_PROXY at runtime has no effect),
// so without it every relay call dials the relay origin directly. On a slow or
// flaky direct route that is what pushes the relay key lease past its 10s abort
// and surfaces as "relay key lease failed". Node reads HTTP(S)_PROXY but not
// ALL_PROXY, so mirror an http(s) ALL_PROXY (curl-style, common under WSL) onto
// the two variables it does read.
const ENV_PROXY_FLAG = "--use-env-proxy";
const ENV_PROXY_OPT_OUT = "YCE_USE_ENV_PROXY";
const ENV_PROXY_REEXEC_MARKER = "YCE_ENV_PROXY_REEXEC";
const PROXY_ENV_KEYS = ["HTTP_PROXY", "http_proxy", "HTTPS_PROXY", "https_proxy"];
const ALL_PROXY_KEYS = ["ALL_PROXY", "all_proxy"];

function readFirstNonEmpty(env, keys) {
  for (const key of keys) {
    if (isNonEmptyString(env?.[key])) return String(env[key]).trim();
  }
  return "";
}

function isHttpProxyUrl(value) {
  return /^https?:\/\//i.test(String(value || "").trim());
}

function nodeSupportsEnvProxy(version) {
  if (version === undefined && process.allowedNodeEnvironmentFlags?.has) {
    return process.allowedNodeEnvironmentFlags.has(ENV_PROXY_FLAG);
  }
  const m = /^v?(\d+)(?:\.(\d+))?/.exec(String(version ?? process.versions.node).trim());
  const [major, minor] = m ? [Number(m[1]), Number(m[2] || 0)] : [0, 0];
  return major > 24 || (major === 24 && minor >= 5) || (major === 22 && minor >= 21);
}

function proxyEnvPresent(env) {
  if (PROXY_ENV_KEYS.some((key) => isNonEmptyString(env?.[key]))) return true;
  return isHttpProxyUrl(readFirstNonEmpty(env, ALL_PROXY_KEYS));
}

function mirrorAllProxyToSpecific(env) {
  const merged = { ...env };
  const allProxy = readFirstNonEmpty(merged, ALL_PROXY_KEYS);
  // socks:// is deliberately left alone: Node's built-in proxy support handles
  // http(s) URLs only, so promoting a socks value would break a route that
  // currently works by going direct.
  if (!isHttpProxyUrl(allProxy)) return merged;
  if (!isNonEmptyString(merged.HTTPS_PROXY) && !isNonEmptyString(merged.https_proxy)) {
    merged.HTTPS_PROXY = allProxy;
  }
  if (!isNonEmptyString(merged.HTTP_PROXY) && !isNonEmptyString(merged.http_proxy)) {
    merged.HTTP_PROXY = allProxy;
  }
  return merged;
}

// Returns the env a node child should inherit plus whether NODE_OPTIONS was
// just given the proxy flag. The flag has to exist before startup, so a caller
// that is itself the top-level process (the CLI) re-execs when `applied` is
// true; children pick it up through NODE_OPTIONS instead.
let dotEnvProxyCache;
const DOTENV_PROXY_KEYS = [...PROXY_ENV_KEYS, ...ALL_PROXY_KEYS];

// 由 GUI 拉起的 MCP（Claude Desktop 之类）不会继承 shell 里的代理变量，进程环境里
// 一条代理都没有，整条链路只能直连。skill 的 .env 是这种情况下唯一可配置的落点：
// 只挑代理键回退，其余键不灌进子进程，避免顺手改掉 CLI 的配置来源。
function dotEnvProxyEnv() {
  if (dotEnvProxyCache !== undefined) return dotEnvProxyCache;
  const proxyEnv = {};
  try {
    const parsed = parseEnvFile(path.join(ROOT_DIR, ".env"));
    for (const key of DOTENV_PROXY_KEYS) {
      if (isNonEmptyString(parsed?.[key])) proxyEnv[key] = String(parsed[key]).trim();
    }
  } catch {
    // .env 缺失或不可读：没有可回退的代理配置，保持原样直连。
  }
  dotEnvProxyCache = proxyEnv;
  return dotEnvProxyCache;
}

function envProxySourceEnv(sourceEnv = process.env) {
  const env = { ...(sourceEnv || {}) };
  for (const [key, value] of Object.entries(dotEnvProxyEnv())) {
    if (!isNonEmptyString(env[key])) env[key] = value;
  }
  return env;
}

function withNodeEnvProxy(sourceEnv) {
  const env = mirrorAllProxyToSpecific(envProxySourceEnv(sourceEnv));
  if (hasOwn(env, ENV_PROXY_OPT_OUT) && !toBoolean(env[ENV_PROXY_OPT_OUT], true)) {
    return { env, applied: false };
  }
  if (env[ENV_PROXY_REEXEC_MARKER] === "1") return { env, applied: false };
  if (!nodeSupportsEnvProxy() || !proxyEnvPresent(env)) return { env, applied: false };

  const nodeOptions = String(env.NODE_OPTIONS || "").trim();
  if (nodeOptions.split(/\s+/).includes(ENV_PROXY_FLAG) || String(env.NODE_USE_ENV_PROXY || "").trim() === "1") return { env, applied: false };

  env.NODE_OPTIONS = nodeOptions ? `${ENV_PROXY_FLAG} ${nodeOptions}` : ENV_PROXY_FLAG;
  env[ENV_PROXY_REEXEC_MARKER] = "1";
  return { env, applied: true };
}

function runCommand(command, args, options = {}) {
  const { cwd, timeoutMs, env, resolveOnJsonLine = false } = options;

  const { env: childEnv, applied: envProxyApplied } = withNodeEnvProxy(
    env ? { ...process.env, ...env } : process.env
  );
  // The flag is only safe on an interpreter that understands it, so when it is
  // present route a bare "node" through process.execPath (this node, known to
  // support it) rather than letting PATH pick a possibly older release that
  // would die on an unknown option. The engine keeps its own argv.
  const spawnCommand = (envProxyApplied || String(childEnv.NODE_OPTIONS || "").trim().split(/\s+/).includes(ENV_PROXY_FLAG)) && command === "node" ? process.execPath : command;

  return new Promise((resolve) => {
    const child = spawn(spawnCommand, args, {
      cwd,
      env: childEnv,
      stdio: ["ignore", "pipe", "pipe"],
    });

    let stdout = "";
    let stderr = "";
    let settled = false;
    let timedOut = false;

    const timer = timeoutMs
      ? setTimeout(() => {
          timedOut = true;
          child.kill("SIGTERM");
          setTimeout(() => child.kill("SIGKILL"), 2000).unref();
        }, timeoutMs)
      : null;

    const onStdout = (chunk) => {
      stdout += chunk.toString();
      if (!resolveOnJsonLine || settled) return;
      const line = completeJsonLine(stdout);
      if (line === null) return;
      settled = true;
      if (timer) clearTimeout(timer);
      child.stdout.removeListener("data", onStdout);
      child.stderr.removeListener("data", onStderr);
      child.stdout.resume();
      child.stderr.resume();
      child.stdout.unref?.();
      child.stderr.unref?.();
      child.unref();
      resolve({
        ok: true,
        stdout: line,
        stderr,
        exitCode: null,
        timedOut: false,
        signal: null,
        spawnError: null,
        detached: true,
      });
    };

    const onStderr = (chunk) => { stderr += chunk.toString(); };
    child.stdout.on("data", onStdout);
    child.stderr.on("data", onStderr);

    child.on("error", (error) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolve({
        ok: false,
        stdout,
        stderr: stderr || error.message,
        exitCode: null,
        timedOut,
        signal: null,
        spawnError: error,
        detached: false,
      });
    });

    child.on("close", (code, signal) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolve({
        ok: code === 0,
        stdout,
        stderr,
        exitCode: code,
        timedOut,
        signal,
        spawnError: null,
        detached: false,
      });
    });
  });
}

module.exports = {
  ROOT_DIR,
  buildError,
  detectQuotaError,
  ensureAbsolutePath,
  expandHomePath,
  extractEnhancedBlock,
  extractTaskPlanBlock,
  fileExists,
  isDirectory,
  isNonEmptyString,
  loadRuntimeConfig,
  normalizeSearchQuery,
  normalizeQuery,
  nowIso,
  parseArgs,
  parseEnhancedContent,
  resolveConfigPath,
  resolvePromptEnhanceScript,
  runLocalSearch,
  runCommand,
  serializeForStdout,
  summarizeText,
  toBoolean,
  toBoundedInt,
  normalizeExcludePaths,
  toPositiveInt,
  nodeSupportsEnvProxy,
  withNodeEnvProxy,
  envProxySourceEnv,
  PLAN_DISABLED_MESSAGE,
};
