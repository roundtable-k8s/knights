import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { buildKnightMcpConfig, mcpExtension, DEFAULT_MCP_CONFIG_DIR } from "../src/mcp.js";
import type { LoadedMcpConfig } from "@earendil-works/pi-coding-agent";

/** A configDir that holds no mcp.json, so only MCP_SERVERS_JSON is read. */
const NO_FILE_DIR = join(tmpdir(), "pi-knight-mcp-absent");

/** Config of the n-th server as a plain record, asserting it exists. */
function serverConfig(loaded: LoadedMcpConfig | null, i = 0): Record<string, unknown> {
  assert.ok(loaded, "expected a loaded MCP config");
  const entry = loaded.servers[i];
  assert.ok(entry, `expected server at index ${i}`);
  return entry.config as unknown as Record<string, unknown>;
}

test("returns null when no servers are configured", () => {
  assert.equal(buildKnightMcpConfig({ configDir: NO_FILE_DIR }), null);
  assert.equal(mcpExtension({ configDir: NO_FILE_DIR }), null);
});

test("builds one entry per server from MCP_SERVERS_JSON", () => {
  const loaded = buildKnightMcpConfig({
    configDir: NO_FILE_DIR,
    mcpServersJson: JSON.stringify({ cve: { url: "http://cve/mcp" }, "web-fetch": { url: "http://fetch/mcp" } }),
  });
  assert.ok(loaded);
  assert.equal(loaded.servers.length, 2);
  assert.deepEqual(loaded.servers.map((s) => s.name).sort(), ["cve", "web-fetch"]);
  assert.equal(loaded.autoEnableCodemode, false);
});

test("defaults exposure to direct so the model sees the tools", () => {
  const loaded = buildKnightMcpConfig({
    configDir: NO_FILE_DIR,
    mcpServersJson: JSON.stringify({ cve: { url: "http://cve/mcp" } }),
  });
  assert.equal(serverConfig(loaded).exposure, "direct");
});

test("respects an explicit per-server exposure", () => {
  const loaded = buildKnightMcpConfig({
    configDir: NO_FILE_DIR,
    mcpServersJson: JSON.stringify({ cve: { url: "http://cve/mcp", exposure: "codemode" } }),
  });
  assert.equal(serverConfig(loaded).exposure, "codemode");
});

test("drops the Anthropic-style `type` discriminator but keeps url and headers", () => {
  const loaded = buildKnightMcpConfig({
    configDir: NO_FILE_DIR,
    mcpServersJson: JSON.stringify({
      vault: { type: "http", url: "http://vault/mcp", headers: { Authorization: "Bearer t0ken" } },
    }),
  });
  const cfg = serverConfig(loaded);
  assert.ok(!("type" in cfg), "type should be dropped");
  assert.equal(cfg.url, "http://vault/mcp");
  assert.deepEqual(cfg.headers, { Authorization: "Bearer t0ken" });
});

test("drops the reserved roundtable server name", () => {
  const loaded = buildKnightMcpConfig({
    configDir: NO_FILE_DIR,
    mcpServersJson: JSON.stringify({ roundtable: { url: "http://x" }, cve: { url: "http://cve" } }),
  });
  assert.ok(loaded);
  assert.equal(loaded.servers.length, 1);
  assert.equal(loaded.servers[0]?.name, "cve");
});

test("reads /config/mcp.json and lets MCP_SERVERS_JSON win", () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-knight-mcp-"));
  try {
    writeFileSync(
      join(dir, "mcp.json"),
      JSON.stringify({ mcpServers: { vault: { url: "http://from-file" }, files: { command: "mcp-files" } } }),
    );
    const loaded = buildKnightMcpConfig({
      configDir: dir,
      mcpServersJson: JSON.stringify({ vault: { url: "http://from-env" } }),
    });
    assert.ok(loaded);
    const byName = Object.fromEntries(
      loaded.servers.map((s) => [s.name, s.config as unknown as Record<string, unknown>]),
    );
    assert.equal(byName.vault?.url, "http://from-env", "env overrides the file");
    assert.equal(byName.files?.command, "mcp-files", "file-only server is kept");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("mcpExtension returns a hidden inline extension named knight-mcp", () => {
  const ext = mcpExtension({
    configDir: NO_FILE_DIR,
    mcpServersJson: JSON.stringify({ cve: { url: "http://cve/mcp" } }),
  });
  assert.ok(ext && typeof ext === "object" && "factory" in ext);
  assert.equal(ext.name, "knight-mcp");
  assert.equal(ext.hidden, true);
  assert.equal(typeof ext.factory, "function");
});

test("DEFAULT_MCP_CONFIG_DIR is /config", () => {
  assert.equal(DEFAULT_MCP_CONFIG_DIR, "/config");
});
