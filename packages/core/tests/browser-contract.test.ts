import { test } from "node:test";
import assert from "node:assert/strict";
import { BROWSER_TOOL_CONTRACT, BROWSER_TOOL_NAMES, sampleBrowserArgs } from "../src/browser-contract.js";

test("every browser tool name has the browser_ prefix and is snake_case", () => {
  for (const spec of BROWSER_TOOL_CONTRACT) {
    assert.match(spec.name, /^browser_[a-z_]+$/, `bad tool name: ${spec.name}`);
  }
});

test("browser tool names are unique", () => {
  const names = BROWSER_TOOL_CONTRACT.map((t) => t.name);
  assert.deepEqual([...new Set(names)], names);
});

test("BROWSER_TOOL_NAMES lists the contract names in order", () => {
  assert.deepEqual([...BROWSER_TOOL_NAMES], BROWSER_TOOL_CONTRACT.map((t) => t.name));
});

test("param keys are unique within each browser tool", () => {
  for (const spec of BROWSER_TOOL_CONTRACT) {
    const keys = spec.params.map((p) => p.key);
    assert.deepEqual([...new Set(keys)], keys, `duplicate param in ${spec.name}`);
  }
});

test("argv for every browser tool is a non-empty string array with no 'undefined' element", () => {
  for (const spec of BROWSER_TOOL_CONTRACT) {
    const argv = spec.argv(sampleBrowserArgs(spec));
    assert.ok(Array.isArray(argv) && argv.length > 0, `empty argv for ${spec.name}`);
    for (const part of argv) {
      assert.equal(typeof part, "string", `non-string argv element in ${spec.name}`);
      assert.notEqual(part, "undefined", `undefined leaked into argv of ${spec.name}`);
    }
  }
});
