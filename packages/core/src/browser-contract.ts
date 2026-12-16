/**
 * The browser-tool contract: the one place that enumerates the `browser_*` tool
 * surface both runtimes expose. pi-knight (TypeBox) and claude-knight (Zod) each
 * declare the tools in their own schema library; only the *surface* — tool names,
 * param keys, and the `runBrowser` argv each maps to — is contracted here. Each
 * runtime's tests assert its registry matches this list exactly, so renaming,
 * adding or removing a tool, or changing a param key, fails CI.
 */

/** Argument values a browser tool can receive. */
export type BrowserToolArgs = Record<string, string | boolean | undefined>;

export interface BrowserToolParam {
  key: string;
  required: boolean;
}

export interface BrowserToolSpec {
  name: string;
  params: readonly BrowserToolParam[];
  /** The argv passed to `runBrowser` for these args. */
  argv: (args: BrowserToolArgs) => string[];
}

const req = (key: string): BrowserToolParam => ({ key, required: true });
const opt = (key: string): BrowserToolParam => ({ key, required: false });

export const BROWSER_TOOL_CONTRACT: readonly BrowserToolSpec[] = [
  { name: "browser_open", params: [req("url")], argv: (a) => ["open", String(a["url"])] },
  { name: "browser_snapshot", params: [], argv: () => ["snapshot"] },
  { name: "browser_click", params: [req("ref")], argv: (a) => ["click", String(a["ref"])] },
  { name: "browser_fill", params: [req("ref"), req("text")], argv: (a) => ["fill", String(a["ref"]), String(a["text"])] },
  { name: "browser_get_text", params: [req("ref")], argv: (a) => ["get", "text", String(a["ref"])] },
  {
    name: "browser_screenshot",
    params: [opt("path"), opt("full")],
    argv: (a) => ["screenshot", ...(a["full"] ? ["--full"] : []), String(a["path"])],
  },
  { name: "browser_eval", params: [req("js")], argv: (a) => ["eval", "-b", Buffer.from(String(a["js"])).toString("base64")] },
  { name: "browser_close", params: [], argv: () => ["close"] },
];

/** Tool names in contract order. */
export const BROWSER_TOOL_NAMES: readonly string[] = BROWSER_TOOL_CONTRACT.map((t) => t.name);

/** Sample args for a tool: every param set, so the argv mapping can be exercised. */
export function sampleBrowserArgs(spec: BrowserToolSpec, path = "/tmp/shot.png"): BrowserToolArgs {
  const args: BrowserToolArgs = {};
  for (const p of spec.params) {
    args[p.key] = p.key === "full" ? true : p.key === "path" ? path : `${p.key}-value`;
  }
  return args;
}
