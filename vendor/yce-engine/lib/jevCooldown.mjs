// The optional Jev screen gets a 5s wall. When that wall (or the relay behind
// it) fails repeatedly, every following search keeps paying the same 5s before
// falling back to the local ranking. This module remembers the failures across
// runs and skips the screen for a while after a run of them, so a bad screen
// costs one or two timeouts instead of one per search.
//
// It never changes what a search returns: the local prerank ranking is what
// runs whenever the screen is skipped, which is also what runs on a screen
// failure today. The only visible difference is the skip reason.

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

export const DEFAULT_JEV_COOLDOWN_MS = 5 * 60 * 1000;
export const DEFAULT_JEV_COOLDOWN_FAILURES = 2;

// Only reasons that say "the screen itself is not answering right now" earn a
// cooldown. Missing keys, missing entitlement and a high-confidence skip are
// configuration or ranking facts; cooling those down would hide them.
const COOLABLE_REASONS = new Set(["timeout", "request_failed", "fetch_unavailable"]);

const DISABLED_VALUES = new Set(["0", "false", "off", "no"]);

function isDisabled(value) {
  return DISABLED_VALUES.has(String(value ?? "").trim().toLowerCase());
}

function readPositiveInt(value, fallback) {
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : fallback;
}

export function resolveJevCooldownPath(env = process.env) {
  const configured = String(env?.YCE_JEV_COOLDOWN_FILE || "").trim();
  if (configured) return configured;
  const cacheDir = String(env?.YCE_PRERANK_INDEX_DIR || "").trim()
    ? dirname(String(env.YCE_PRERANK_INDEX_DIR).trim())
    : join(homedir(), ".cache", "yce-engine");
  return join(cacheDir, "jev-cooldown.json");
}

function cooldownSettings(env = process.env) {
  return {
    disabled: isDisabled(env?.YCE_JEV_COOLDOWN),
    cooldownMs: readPositiveInt(env?.YCE_JEV_COOLDOWN_SECONDS, 0) > 0
      ? readPositiveInt(env?.YCE_JEV_COOLDOWN_SECONDS, 0) * 1000
      : DEFAULT_JEV_COOLDOWN_MS,
    threshold: readPositiveInt(env?.YCE_JEV_COOLDOWN_FAILURES, DEFAULT_JEV_COOLDOWN_FAILURES),
  };
}

function readState(filePath) {
  try {
    if (!existsSync(filePath)) return { consecutiveFailures: 0, cooldownUntil: 0 };
    const parsed = JSON.parse(readFileSync(filePath, "utf8"));
    return {
      consecutiveFailures: Number.isSafeInteger(parsed?.consecutiveFailures) && parsed.consecutiveFailures > 0
        ? parsed.consecutiveFailures
        : 0,
      cooldownUntil: Number.isFinite(parsed?.cooldownUntil) && parsed.cooldownUntil > 0
        ? parsed.cooldownUntil
        : 0,
    };
  } catch {
    // A corrupt counter is not worth failing a search over.
    return { consecutiveFailures: 0, cooldownUntil: 0 };
  }
}

function writeState(filePath, state) {
  try {
    mkdirSync(dirname(filePath), { recursive: true });
    const staging = `${filePath}.${process.pid}.tmp`;
    writeFileSync(staging, JSON.stringify(state), { mode: 0o600 });
    renameSync(staging, filePath);
  } catch {
    // Persisting the counter is best effort; losing it costs one extra timeout.
  }
}

/**
 * @returns {{active: boolean, remainingMs: number, consecutiveFailures: number, disabled: boolean}}
 */
export function readJevCooldown(now = Date.now(), env = process.env) {
  const settings = cooldownSettings(env);
  if (settings.disabled) {
    return { active: false, remainingMs: 0, consecutiveFailures: 0, disabled: true };
  }
  const state = readState(resolveJevCooldownPath(env));
  const remainingMs = state.cooldownUntil > now ? state.cooldownUntil - now : 0;
  return {
    active: remainingMs > 0,
    remainingMs,
    consecutiveFailures: state.consecutiveFailures,
    disabled: false,
  };
}

/**
 * Fold one screen outcome into the counter. A success clears everything; a
 * coolable failure either increments the counter or, at the threshold and
 * while the screen was actually attempted, opens the cooldown window.
 *
 * `attempted` matters: a skip before the request (no key, no candidates) says
 * nothing about whether the screen answers.
 */
export function recordJevScreenOutcome({ ok, reason, attempted = true } = {}, now = Date.now(), env = process.env) {
  const settings = cooldownSettings(env);
  if (settings.disabled) return readJevCooldown(now, env);

  const filePath = resolveJevCooldownPath(env);
  const previous = readState(filePath);

  if (ok === true) {
    writeState(filePath, { consecutiveFailures: 0, cooldownUntil: 0 });
    return { active: false, remainingMs: 0, consecutiveFailures: 0, disabled: false };
  }

  const coolable = attempted === true
    && (COOLABLE_REASONS.has(String(reason || "")) || /^http_5\d\d$/.test(String(reason || "")));
  if (!coolable) {
    return {
      active: previous.cooldownUntil > now,
      remainingMs: previous.cooldownUntil > now ? previous.cooldownUntil - now : 0,
      consecutiveFailures: previous.consecutiveFailures,
      disabled: false,
    };
  }

  const consecutiveFailures = previous.consecutiveFailures + 1;
  const opensCooldown = consecutiveFailures >= settings.threshold;
  const next = {
    consecutiveFailures,
    cooldownUntil: opensCooldown ? now + settings.cooldownMs : previous.cooldownUntil,
  };
  // Once the window opens, restart the count: the next run of failures after
  // the cooldown expires should again take a full threshold to re-open it.
  if (opensCooldown) next.consecutiveFailures = 0;
  writeState(filePath, next);

  return {
    active: next.cooldownUntil > now,
    remainingMs: next.cooldownUntil > now ? next.cooldownUntil - now : 0,
    consecutiveFailures: next.consecutiveFailures,
    disabled: false,
  };
}
