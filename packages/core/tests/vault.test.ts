import { test } from "node:test";
import assert from "node:assert/strict";
import { vaultPromptLine } from "../src/vault.ts";

test("no vault mounted: no line", () => {
  assert.equal(vaultPromptLine({}, () => false), undefined);
});

test("vault mounted: neutral line", () => {
  assert.equal(vaultPromptLine({}, () => true), "Vault: /vault (shared notes volume; write only where your instructions say)");
});

test("vault mounted and writable: names the write paths", () => {
  assert.equal(
    vaultPromptLine({ VAULT_WRITABLE: "true" }, (p) => p === "/vault"),
    "Vault: /vault (shared notes volume; write only to Briefings/ and Roundtable/)",
  );
});
