import { strict as assert } from "node:assert";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, it } from "node:test";

// The mise environment baked into the runtime images (knights#380): mise only
// runs tasks, it never resolves or installs tools, and trusts the task dirs.
const EXPECTED: Record<string, string> = {
  MISE_OFFLINE: "1",
  MISE_TASK_RUN_AUTO_INSTALL: "0",
  MISE_NOT_FOUND_AUTO_INSTALL: "0",
  MISE_EXEC_AUTO_INSTALL: "0",
  MISE_AUTO_INSTALL: "0",
  MISE_LOG_LEVEL: "error",
  MISE_TRUSTED_CONFIG_PATHS: "/data/work:/shared",
};

describe("knight image mise environment", () => {
  for (const pkg of ["claude-knight", "pi-knight"]) {
    it(`${pkg}: final-stage ENV makes mise an offline task runner`, () => {
      const src = readFileSync(resolve(import.meta.dirname, "..", "..", pkg, "Dockerfile"), "utf8");
      const final = src.slice(src.lastIndexOf("\nFROM "));
      const env = new Map<string, string>();
      for (const m of final.matchAll(/^ENV ((?:.*\\\n)*.*)$/gm)) {
        for (const kv of m[1]!.replace(/\\\n/g, " ").trim().split(/\s+/)) {
          const i = kv.indexOf("=");
          env.set(kv.slice(0, i), kv.slice(i + 1));
        }
      }
      for (const [k, v] of Object.entries(EXPECTED)) assert.equal(env.get(k), v, `${pkg}: ${k}`);
      assert.match(src, /ARG MISE_VERSION=v\d/, `${pkg}: mise stays pinned in the image`);
    });

    it(`${pkg}: TOOLS.md says mise runs tasks but does not install`, () => {
      const doc = readFileSync(resolve(import.meta.dirname, "..", "..", pkg, "defaults", "TOOLS.md"), "utf8");
      assert.match(doc, /task runner only/);
      assert.match(doc, /spec\.tools\.nix/);
    });
  }
});
