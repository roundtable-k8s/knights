import { test } from "node:test";
import assert from "node:assert/strict";
import { mergeMcpServers, RESERVED_MCP_SERVER_NAMES } from "../src/mcp.js";

test("parses a bare name→config map", () => {
  const { servers, warnings } = mergeMcpServers([
    { source: "env", raw: JSON.stringify({ cve: { url: "http://cve/mcp" } }) },
  ]);
  assert.deepEqual(warnings, []);
  assert.deepEqual(servers.cve, { url: "http://cve/mcp" });
});

test("accepts the .mcp.json shape with a top-level mcpServers key", () => {
  const { servers } = mergeMcpServers([
    { source: "file", raw: JSON.stringify({ mcpServers: { vault: { url: "http://vault/mcp" } } }) },
  ]);
  assert.deepEqual(servers.vault, { url: "http://vault/mcp" });
});

test("later sources win on name collisions (env over file)", () => {
  const { servers } = mergeMcpServers([
    { source: "file", raw: JSON.stringify({ mcpServers: { vault: { url: "http://from-file" } } }) },
    { source: "env", raw: JSON.stringify({ vault: { url: "http://from-env" } }) },
  ]);
  assert.equal((servers.vault as { url: string }).url, "http://from-env");
});

test("drops the reserved roundtable server name", () => {
  const { servers } = mergeMcpServers([
    { source: "env", raw: JSON.stringify({ roundtable: { url: "http://x" }, cve: { url: "http://cve" } }) },
  ]);
  assert.ok(!("roundtable" in servers));
  assert.ok("cve" in servers);
  assert.deepEqual([...RESERVED_MCP_SERVER_NAMES], ["roundtable"]);
});

test("reserved names are configurable", () => {
  const { servers } = mergeMcpServers(
    [{ source: "env", raw: JSON.stringify({ keep: { url: "http://k" }, drop: { url: "http://d" } }) }],
    { reservedNames: ["drop"] },
  );
  assert.ok("keep" in servers);
  assert.ok(!("drop" in servers));
});

test("skips unparseable JSON with a warning, keeping other sources", () => {
  const { servers, warnings } = mergeMcpServers([
    { source: "file", raw: "{not json" },
    { source: "env", raw: JSON.stringify({ cve: { url: "http://cve" } }) },
  ]);
  assert.equal(warnings.length, 1);
  assert.equal(warnings[0]?.source, "file");
  assert.ok("cve" in servers);
});

test("skips a non-object config with a warning", () => {
  const { servers, warnings } = mergeMcpServers([{ source: "env", raw: JSON.stringify([1, 2, 3]) }]);
  assert.deepEqual(servers, {});
  assert.equal(warnings.length, 1);
});

test("skips a server entry whose config is not an object", () => {
  const { servers, warnings } = mergeMcpServers([
    { source: "env", raw: JSON.stringify({ good: { url: "http://g" }, bad: "nope" }) },
  ]);
  assert.ok("good" in servers);
  assert.ok(!("bad" in servers));
  assert.equal(warnings.length, 1);
});

test("ignores empty and whitespace-only sources", () => {
  const { servers, warnings } = mergeMcpServers([
    { source: "a", raw: "" },
    { source: "b", raw: "   " },
  ]);
  assert.deepEqual(servers, {});
  assert.deepEqual(warnings, []);
});
