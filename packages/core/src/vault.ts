import { existsSync } from "node:fs";

export const VAULT_DIR = "/vault";

/** Subpaths of the vault that the entrypoint's write check probes (VAULT_WRITABLE). */
export const VAULT_WRITE_PATHS = ["Briefings/", "Roundtable/"] as const;

/**
 * The `Vault:` line for the runtime_context block, or `undefined` when no vault is mounted
 * (so a knight without one gets no vault text in its prompt). `exists` is injectable for tests.
 * The writable subpaths are named only when the entrypoint verified them (`VAULT_WRITABLE=true`).
 */
export function vaultPromptLine(
  env: NodeJS.ProcessEnv = process.env,
  exists: (path: string) => boolean = existsSync,
): string | undefined {
  if (!exists(VAULT_DIR)) return undefined;
  const where =
    env.VAULT_WRITABLE === "true"
      ? `write only to ${VAULT_WRITE_PATHS.join(" and ")}`
      : "write only where your instructions say";
  return `Vault: ${VAULT_DIR} (shared notes volume; ${where})`;
}
