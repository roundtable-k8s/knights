import { test, afterEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { BROWSER_TOOL_CONTRACT, sampleBrowserArgs, setBrowserExec } from "@roundtable/knight-core";
import { browserTools, browserShapes } from "../src/browser.js";

afterEach(() => {
  setBrowserExec(null);
  delete process.env.BROWSER_ENABLED;
});

test("claude-knight browser tools expose exactly the core contract's names", () => {
  const expected = BROWSER_TOOL_CONTRACT.map((s) => s.name).sort();
  assert.deepEqual(browserTools.map((t) => t.name).sort(), expected);
  assert.deepEqual(Object.keys(browserShapes).sort(), expected);
});

for (const spec of BROWSER_TOOL_CONTRACT) {
  const shape = () => (browserShapes as Record<string, Record<string, z.ZodTypeAny>>)[spec.name]!;

  test(`claude-knight ${spec.name} params match the contract`, () => {
    assert.deepEqual(Object.keys(shape()).sort(), spec.params.map((p) => p.key).sort());
    for (const p of spec.params) {
      assert.equal(!shape()[p.key]!.safeParse(undefined).success, p.required, `${spec.name}.${p.key} required-ness`);
    }
  });

  test(`claude-knight ${spec.name} runs the contract's argv`, async () => {
    process.env.BROWSER_ENABLED = "true";
    const args = sampleBrowserArgs(spec, join(mkdtempSync(join(tmpdir(), "ck-contract-")), "shot.png"));
    const calls: string[][] = [];
    setBrowserExec(async (_b, argv) => {
      calls.push(argv);
      if (argv[0] === "screenshot") writeFileSync(argv[argv.length - 1]!, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
      return "";
    });
    const tool = browserTools.find((t) => t.name === spec.name)!;
    await (tool.handler as unknown as (a: unknown, e: unknown) => Promise<unknown>)(args, {});
    assert.deepEqual(calls.at(-1), spec.argv(args)); // the runner may `connect` first
  });
}
