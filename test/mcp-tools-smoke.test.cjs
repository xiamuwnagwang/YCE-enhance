const test = require("node:test");
const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const { existsSync } = require("node:fs");
const { join, resolve } = require("node:path");

const repoRoot = resolve(__dirname, "..");
const serverPath = join(repoRoot, "mcp", "src", "index.mjs");
const sdkInstalled = existsSync(join(repoRoot, "mcp", "node_modules", "@modelcontextprotocol", "sdk"));

/**
 * Speaks the stdio protocol the way a host does: initialize, then ask for the
 * tool list. Asserting on the schema here is the only check that the tools a
 * host actually receives carry the parameters and guidance this repo added —
 * the CLI tests cannot see the MCP surface at all.
 */
function listTools(timeoutMs = 20000) {
  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(process.execPath, [serverPath], {
      cwd: repoRoot,
      stdio: ["pipe", "pipe", "pipe"],
    });

    let buffer = "";
    let settled = false;
    const finish = (error, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.kill();
      if (error) rejectPromise(error);
      else resolvePromise(value);
    };
    const timer = setTimeout(() => finish(new Error("tools/list did not answer in time")), timeoutMs);

    child.stdout.on("data", (chunk) => {
      buffer += chunk.toString("utf8");
      for (const line of buffer.split("\n")) {
        if (!line.trim()) continue;
        let message;
        try {
          message = JSON.parse(line);
        } catch {
          continue;
        }
        if (message.id === 2 && message.result && Array.isArray(message.result.tools)) {
          finish(null, message.result.tools);
        }
      }
    });
    child.on("error", (error) => finish(error));

    child.stdin.write(`${JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2024-11-05",
        capabilities: {},
        clientInfo: { name: "yce-smoke", version: "1" },
      },
    })}\n`);
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`);
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" })}\n`);
  });
}

test("the MCP server lists its tools and the search tool carries the new scope parameter", { skip: !sdkInstalled && "mcp dependencies are not installed" }, async () => {
  const tools = await listTools();
  const names = tools.map((tool) => tool.name);
  for (const expected of ["yce_search", "yce_enhance", "yce_network_search", "yce_plan", "yce_task", "yce_read_result"]) {
    assert.ok(names.includes(expected), `${expected} must be exposed`);
  }

  const search = tools.find((tool) => tool.name === "yce_search");
  const properties = search.inputSchema.properties;
  assert.ok(properties.path_prefix, "yce_search must accept path_prefix");
  assert.match(properties.path_prefix.description, /正向收窄/);
  assert.match(properties.path_prefix.description, /相对/);
});

test("the search tool description teaches query writing and result reading", { skip: !sdkInstalled && "mcp dependencies are not installed" }, async () => {
  const tools = await listTools();
  const search = tools.find((tool) => tool.name === "yce_search");
  const description = search.description;

  assert.match(description, /查询写法/, "how to phrase a query must be visible to a host");
  assert.match(description, /描述行为而不是标识符/);
  assert.match(description, /30 个词/, "the length guidance must survive");
  assert.match(description, /<notes>/, "the reading notes must be advertised");
  assert.match(description, /<more-candidates>/, "the candidate leads must be advertised");
});
