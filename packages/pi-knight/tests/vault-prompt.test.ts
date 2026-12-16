import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildKnightPreamble } from "../src/knight.ts";
import { loadConfig } from "../src/config.ts";

process.env["KNIGHT_DATA_DIR"] = mkdtempSync(join(tmpdir(), "pk-notes-prompt-"));
const cfg = loadConfig({ KNIGHT_NAME: "Kay", SUBSCRIBE_TOPICS: "x" });
const owner = /derek/i;

test("no vault: preamble has no vault text", () => {
  const p = buildKnightPreamble(cfg, () => false);
  assert.doesNotMatch(p, /vault/i);
});

test("vault mounted: preamble has a neutral Vault line", () => {
  const p = buildKnightPreamble(cfg, (path) => path === "/vault");
  assert.match(p, /^Vault: \/vault \(shared notes volume; /m);
  assert.doesNotMatch(p, owner);
});

test("defaults do not name the owner", () => {
  for (const f of ["AGENTS.md", "TOOLS.md"]) {
    assert.doesNotMatch(readFileSync(new URL(`../defaults/${f}`, import.meta.url), "utf8"), owner, f);
  }
});
