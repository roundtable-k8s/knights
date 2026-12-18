import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { VAULT_WRITE_PATHS, vaultPromptLine } from "../src/vault.ts";

const hasVault = (p: string) => p === "/vault";

test("no vault mounted: no line", () => {
  assert.equal(vaultPromptLine({}, () => false), undefined);
  assert.equal(vaultPromptLine({ VAULT_WRITABLE: "false" }, () => false), undefined);
});

test("vault mounted: neutral line", () => {
  assert.equal(vaultPromptLine({}, () => true), "Vault: /vault (shared notes volume; write only where your instructions say)");
});

test("vault mounted and writable: names the write paths", () => {
  assert.equal(
    vaultPromptLine({ VAULT_WRITABLE: "true" }, hasVault),
    "Vault: /vault (shared notes volume; write only to Briefings/ and Roundtable/)",
  );
});

test("vault mounted but the start-up write check failed: says read-only, names no write folder", () => {
  const line = vaultPromptLine({ VAULT_WRITABLE: "false" }, hasVault);
  assert.equal(line, "Vault: /vault (shared notes volume; read-only here: the start-up write check failed)");
  assert.match(line ?? "", /read-only here/);
  assert.doesNotMatch(line ?? "", /Briefings|Roundtable/);
});

test("entrypoint write-check folder lists match VAULT_WRITE_PATHS", () => {
  const scripts = [
    "../../pi-knight/scripts/entrypoint.sh",
    "../../claude-knight/scripts/entrypoint.sh",
  ];
  const expected = [...VAULT_WRITE_PATHS];
  for (const rel of scripts) {
    const src = readFileSync(fileURLToPath(new URL(rel, import.meta.url)), "utf8");
    const match = /^\s*for wpath in ([^;\n]+);\s*do/m.exec(src);
    assert.ok(match, `${rel}: no "for wpath in …; do" loop found`);
    const folders = (match[1] ?? "").trim().split(/\s+/).map((f) => `${f}/`);
    assert.deepEqual(folders, expected, `${rel}: folder list differs from VAULT_WRITE_PATHS`);
  }
});
