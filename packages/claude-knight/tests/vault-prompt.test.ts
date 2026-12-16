import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { buildPreamble } from "../src/prompt.js";
import { loadConfig } from "../src/config.js";

const cfg = loadConfig({ KNIGHT_NAME: "Kay", SUBSCRIBE_TOPICS: "x" });
const owner = /derek/i;

test("no vault: preamble has no vault text", () => {
  assert.doesNotMatch(buildPreamble(cfg, undefined, () => false), /vault/i);
});

test("vault mounted: preamble has a neutral Vault line", () => {
  const p = buildPreamble(cfg, undefined, (path) => path === "/vault");
  assert.match(p, /^Vault: \/vault \(shared notes volume; /m);
  assert.doesNotMatch(p, owner);
});

test("defaults do not name the owner", () => {
  for (const f of ["AGENTS.md", "TOOLS.md"]) {
    assert.doesNotMatch(readFileSync(new URL(`../defaults/${f}`, import.meta.url), "utf8"), owner, f);
  }
});
