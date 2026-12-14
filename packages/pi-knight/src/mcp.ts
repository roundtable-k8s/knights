/**
 * External MCP servers for pi-knight — parity with claude-knight's `spec.mcpServers`.
 *
 * The Round Table operator renders a Knight's `spec.mcpServers` into `MCP_SERVERS_JSON`
 * (and a knight may ship a `/config/mcp.json` ConfigMap). claude-knight hands that config
 * to the Claude Agent SDK, which connects the servers and exposes their tools. pi-knight
 * reaches the same end through pi's own native MCP integration (`createMcpExtension` from
 * `@earendil-works/pi-coding-agent`, backed by `@earendil-works/pi-mcp`): we parse and
 * merge the config here (shared with claude-knight via `@roundtable/knight-core`'s
 * `mergeMcpServers`) and feed it to the extension as its `loadConfig`.
 *
 * Each server's tools are registered as `mcp__<server>__<tool>` and, with `direct`
 * exposure, declared to the model like any built-in tool. HTTP servers carry their
 * `headers` straight to the streamable-HTTP transport, so a bearer token the operator
 * rendered from `headersFrom` reaches the server. The in-process `roundtable` NATS-tools
 * server name is reserved and dropped (see `mergeMcpServers`).
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
  createMcpExtension,
  type InlineExtension,
  type LoadedMcpConfig,
  type McpExposure,
  type McpServerConfig,
  type McpServerEntry,
} from "@earendil-works/pi-coding-agent";
import { mergeMcpServers, log, type Env, type McpSource } from "@roundtable/knight-core";

/** Default directory for the optional `mcp.json` ConfigMap (KNIGHT_CONFIG_DIR). */
export const DEFAULT_MCP_CONFIG_DIR = "/config";

/**
 * Transport fields that pi infers from `url`/`command`, so a `type` discriminator (the
 * Anthropic/Claude-SDK shape claude-knight's `MCP_SERVERS_JSON` carries) is redundant and
 * dropped, letting both runtimes consume the very same config.
 */
function normalizeServerConfig(raw: Record<string, unknown>): McpServerConfig {
  const { type: _type, ...rest } = raw;
  // Default exposure to `direct` so the model sees the tools, matching how claude-knight's
  // MCP tools are plain tools. A config that sets its own exposure is left untouched.
  if (rest["exposure"] === undefined) rest["exposure"] = "direct" satisfies McpExposure;
  return rest as unknown as McpServerConfig;
}

export interface McpConfigOptions {
  /** Raw `MCP_SERVERS_JSON` env value (the operator-rendered config). */
  mcpServersJson?: string;
  /** Directory holding the optional `mcp.json` ConfigMap. */
  configDir?: string;
  env?: Env;
}

/** The MCP config sources, file first then env (env wins), each as raw JSON text. */
function readMcpSources(opts: McpConfigOptions): McpSource[] {
  const sources: McpSource[] = [];
  const file = join(opts.configDir ?? DEFAULT_MCP_CONFIG_DIR, "mcp.json");
  if (existsSync(file)) {
    try {
      sources.push({ source: file, raw: readFileSync(file, "utf8") });
    } catch (err) {
      log.warn("Could not read MCP config file", { source: file, error: String(err) });
    }
  }
  if (opts.mcpServersJson) sources.push({ source: "MCP_SERVERS_JSON", raw: opts.mcpServersJson });
  return sources;
}

/**
 * Build the pi MCP configuration from the operator-rendered sources, or `null` when no
 * external servers are configured (so the caller skips wiring the extension entirely).
 */
export function buildKnightMcpConfig(opts: McpConfigOptions): LoadedMcpConfig | null {
  const { servers, warnings } = mergeMcpServers(readMcpSources(opts));
  for (const w of warnings) log.warn("Ignoring MCP config", { source: w.source, reason: w.message });

  const entries: McpServerEntry[] = Object.entries(servers).map(([name, config]) => ({
    name,
    config: normalizeServerConfig(config),
    source: "MCP_SERVERS_JSON",
    scope: "extension",
  }));
  if (entries.length === 0) return null;

  log.info("Loaded external MCP servers", { count: entries.length, names: entries.map((e) => e.name) });
  return {
    servers: entries,
    // Tools are exposed `direct`, so codemode is not needed to reach them.
    autoEnableCodemode: false,
    errors: [],
  };
}

/**
 * The inline-extension entry to add to `DefaultResourceLoader.extensionFactories`, or `null`
 * when no external MCP servers are configured. Captures the loaded config in a closure so the
 * extension's per-session `loadConfig` returns it without re-reading the environment.
 */
export function mcpExtension(opts: McpConfigOptions): InlineExtension | null {
  const loaded = buildKnightMcpConfig(opts);
  if (!loaded) return null;
  return {
    name: "knight-mcp",
    factory: createMcpExtension({ loadConfig: () => loaded }),
    hidden: true,
  };
}
