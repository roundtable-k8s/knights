import { existsSync } from "node:fs";

export const VAULT_DIR = "/vault";

/**
 * Subpaths of the vault that the entrypoint's write check probes (VAULT_WRITABLE).
 * Keep this list identical to the `for wpath in Briefings Roundtable` loop in
 * packages/pi-knight/scripts/entrypoint.sh and packages/claude-knight/scripts/entrypoint.sh
 * (a test in tests/vault.test.ts checks that they match).
 */
export const VAULT_WRITE_PATHS = ["Briefings/", "Roundtable/"] as const;

/**
 * The `Vault:` line for the runtime_context block, or `undefined` when no vault is mounted
 * (so a knight without one gets no vault text in its prompt). `exists` is injectable for tests.
 * The writable subpaths are named only when the entrypoint verified them (`VAULT_WRITABLE=true`).
 * When the entrypoint's write check failed (`VAULT_WRITABLE=false`) the line says the vault is
 * read-only, so the knight does not fall back to the seeded instructions' write folders.
 */
export function vaultPromptLine(
  env: NodeJS.ProcessEnv = process.env,
  exists: (path: string) => boolean = existsSync,
): string | undefined {
  if (!exists(VAULT_DIR)) return undefined;
  if (env.VAULT_WRITABLE === "false") {
    return `Vault: ${VAULT_DIR} (shared notes volume; read-only here: the start-up write check failed)`;
  }
  const where =
    env.VAULT_WRITABLE === "true"
      ? `write only to ${VAULT_WRITE_PATHS.join(" and ")}`
      : "write only where your instructions say";
  return `Vault: ${VAULT_DIR} (shared notes volume; ${where})`;
}
