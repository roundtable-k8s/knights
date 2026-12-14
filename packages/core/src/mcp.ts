/**
 * Shared MCP server-config loading for both knight runtimes.
 *
 * The Round Table operator renders a Knight's `spec.mcpServers` into the
 * `MCP_SERVERS_JSON` env var (and a knight may also ship a `/config/mcp.json`
 * ConfigMap). Both use the `mcpServers` shape every MCP client understands:
 *
 *   { "mcpServers": { "<name>": { "url": "…", "headers": { … } } } }
 *
 * or a bare `{ "<name>": { … } }` map. This module parses and merges those
 * sources into one name → raw-config map, independent of how a given runtime
 * then interprets each entry (claude-knight hands them to the Claude Agent SDK;
 * pi-knight hands them to pi's MCP extension). Keeping the parse/merge/reserved
 * logic here means the two runtimes read the operator's config identically.
 */

/** One JSON source of MCP server definitions. */
export interface McpSource {
  /** Label for diagnostics (a file path, or "MCP_SERVERS_JSON"). */
  source: string;
  /** Raw JSON text. */
  raw: string;
}

/** A source that could not be used, with why. */
export interface McpMergeWarning {
  source: string;
  message: string;
}

export interface McpMergeResult {
  /** Server name → raw config object. Each runtime types the config itself. */
  servers: Record<string, Record<string, unknown>>;
  warnings: McpMergeWarning[];
}

/** The built-in "roundtable" server (the in-process NATS tools) is reserved. */
export const RESERVED_MCP_SERVER_NAMES = ["roundtable"] as const;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Merge MCP server definitions from one or more JSON sources. Later sources win
 * on name collisions (so env overrides a ConfigMap file). Each source may be the
 * `.mcp.json` shape (`{ "mcpServers": { … } }`) or a bare `{ name: config }` map.
 * Reserved names (default: {@link RESERVED_MCP_SERVER_NAMES}) are dropped so a CR
 * can never shadow the built-in tools server. Unparseable or non-object sources
 * are skipped and reported in `warnings` rather than throwing.
 */
export function mergeMcpServers(
  sources: McpSource[],
  opts: { reservedNames?: readonly string[] } = {},
): McpMergeResult {
  const reserved = opts.reservedNames ?? RESERVED_MCP_SERVER_NAMES;
  const servers: Record<string, Record<string, unknown>> = {};
  const warnings: McpMergeWarning[] = [];

  for (const { source, raw } of sources) {
    if (!raw || !raw.trim()) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch (err) {
      warnings.push({ source, message: `ignoring unparseable MCP config: ${String(err)}` });
      continue;
    }
    // Accept the .mcp.json shape or a bare map.
    const map = isPlainObject(parsed) && isPlainObject(parsed.mcpServers) ? parsed.mcpServers : parsed;
    if (!isPlainObject(map)) {
      warnings.push({ source, message: "ignoring MCP config that is not an object" });
      continue;
    }
    for (const [name, config] of Object.entries(map)) {
      if (!isPlainObject(config)) {
        warnings.push({ source, message: `ignoring MCP server "${name}": config is not an object` });
        continue;
      }
      servers[name] = config;
    }
  }

  for (const name of reserved) delete servers[name];
  return { servers, warnings };
}
