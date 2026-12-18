import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { readJevCooldown, recordJevScreenOutcome, resolveJevCooldownPath } from "../lib/jevCooldown.mjs";

function tempEnv() {
  const dir = mkdtempSync(join(tmpdir(), "yce-jev-cooldown-"));
  return {
    dir,
    env: {
      YCE_JEV_COOLDOWN_FILE: join(dir, "jev-cooldown.json"),
      YCE_JEV_COOLDOWN_FAILURES: "2",
      YCE_JEV_COOLDOWN_SECONDS: "60",
    },
  };
}

test("a fresh project has no cooldown", () => {
  const { dir, env } = tempEnv();
  try {
    assert.equal(readJevCooldown(Date.now(), env).active, false);
    assert.equal(resolveJevCooldownPath(env), env.YCE_JEV_COOLDOWN_FILE);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("two consecutive coolable failures open the window", () => {
  const { dir, env } = tempEnv();
  try {
    const now = 1_000_000;
    const first = recordJevScreenOutcome({ ok: false, reason: "timeout" }, now, env);
    assert.equal(first.active, false, "one failure is not enough");
    assert.equal(first.consecutiveFailures, 1);

    const second = recordJevScreenOutcome({ ok: false, reason: "timeout" }, now + 1000, env);
    assert.equal(second.active, true);
    assert.ok(second.remainingMs > 0);

    const read = readJevCooldown(now + 2000, env);
    assert.equal(read.active, true);
    assert.ok(read.remainingMs > 0 && read.remainingMs <= 60_000);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a success clears the counter", () => {
  const { dir, env } = tempEnv();
  try {
    recordJevScreenOutcome({ ok: false, reason: "request_failed" }, 1000, env);
    recordJevScreenOutcome({ ok: true }, 2000, env);
    const state = JSON.parse(readFileSync(env.YCE_JEV_COOLDOWN_FILE, "utf8"));
    assert.equal(state.consecutiveFailures, 0);
    assert.equal(state.cooldownUntil, 0);
    assert.equal(readJevCooldown(3000, env).active, false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("skips before the request do not count as screen failures", () => {
  const { dir, env } = tempEnv();
  try {
    recordJevScreenOutcome({ ok: false, reason: "missing_api_key", attempted: false }, 1000, env);
    recordJevScreenOutcome({ ok: false, reason: "no_candidates", attempted: false }, 2000, env);
    assert.equal(readJevCooldown(3000, env).active, false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("http 5xx cools down but a 4xx does not", () => {
  const { dir, env } = tempEnv();
  try {
    recordJevScreenOutcome({ ok: false, reason: "http_401" }, 1000, env);
    recordJevScreenOutcome({ ok: false, reason: "http_401" }, 1500, env);
    assert.equal(readJevCooldown(2000, env).active, false);

    recordJevScreenOutcome({ ok: false, reason: "http_503" }, 3000, env);
    recordJevScreenOutcome({ ok: false, reason: "http_503" }, 3500, env);
    assert.equal(readJevCooldown(4000, env).active, true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the window expires on its own", () => {
  const { dir, env } = tempEnv();
  try {
    const now = 1_000_000;
    recordJevScreenOutcome({ ok: false, reason: "timeout" }, now, env);
    recordJevScreenOutcome({ ok: false, reason: "timeout" }, now, env);
    assert.equal(readJevCooldown(now + 59_000, env).active, true);
    assert.equal(readJevCooldown(now + 61_000, env).active, false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("YCE_JEV_COOLDOWN=0 disables the counter", () => {
  const { dir, env } = tempEnv();
  try {
    const disabled = { ...env, YCE_JEV_COOLDOWN: "0" };
    recordJevScreenOutcome({ ok: false, reason: "timeout" }, 1000, disabled);
    recordJevScreenOutcome({ ok: false, reason: "timeout" }, 2000, disabled);
    const state = readJevCooldown(3000, disabled);
    assert.equal(state.active, false);
    assert.equal(state.disabled, true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
