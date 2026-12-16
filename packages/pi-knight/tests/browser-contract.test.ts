import { test, afterEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BROWSER_TOOL_CONTRACT, sampleBrowserArgs, setBrowserExec } from "@roundtable/knight-core";
import { browserTools } from "../src/tools/browser.js";

afterEach(() => {
  setBrowserExec(null);
  delete process.env.BROWSER_ENABLED;
  delete process.env.PUPPETEER_EXECUTABLE_PATH;
});

test("pi-knight browser tools expose exactly the core contract's names", () => {
  assert.deepEqual(browserTools.map((t) => t.name).sort(), BROWSER_TOOL_CONTRACT.map((s) => s.name).sort());
});

for (const spec of BROWSER_TOOL_CONTRACT) {
  const tool = () => browserTools.find((t) => t.name === spec.name)!;

  test(`pi-knight ${spec.name} params match the contract`, () => {
    const schema = tool().parameters as { properties?: Record<string, unknown>; required?: string[] };
    assert.deepEqual(Object.keys(schema.properties ?? {}).sort(), spec.params.map((p) => p.key).sort());
    assert.deepEqual([...(schema.required ?? [])].sort(), spec.params.filter((p) => p.required).map((p) => p.key).sort());
  });

  test(`pi-knight ${spec.name} runs the contract's argv`, async () => {
    process.env.BROWSER_ENABLED = "true";
    process.env.PUPPETEER_EXECUTABLE_PATH = "/usr/bin/chromium";
    const args = sampleBrowserArgs(spec, join(mkdtempSync(join(tmpdir(), "pk-contract-")), "shot.png"));
    const calls: string[][] = [];
    setBrowserExec(async (_b, argv) => {
      calls.push(argv);
      if (argv[0] === "screenshot") writeFileSync(argv[argv.length - 1]!, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
      return "";
    });
    await (tool().execute as any)("id", args);
    assert.deepEqual(calls.at(-1), spec.argv(args)); // the runner may `connect` first
  });
}
