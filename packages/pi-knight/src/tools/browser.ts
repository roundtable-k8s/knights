/**
 * Browser automation tools for Pi SDK agent sessions.
 *
 * Uses agent-browser CLI for token-efficient browser interaction.
 * agent-browser returns structured accessibility trees with refs (@e1, @e2)
 * that are 90% more token-efficient than raw CDP/DOM dumps.
 *
 * Connects to headless Chrome sidecar via BROWSER_CDP_URL.
 * Requires BROWSER_ENABLED=true (set by operator when spec.capabilities.browser is true).
 *
 * agent-browser runs through the shared argv-based core runner (no shell), and
 * browser_screenshot returns the PNG inline so the model can see the page
 * (parity with claude-knight). A failing command rejects so the SDK records a
 * tool error.
 *
 * The runner attaches to Chrome with `agent-browser connect $BROWSER_CDP_URL` (a
 * headless-shell sidecar in the same pod — the standard deployment), which needs no
 * local Chrome binary. agent-browser only tries to DOWNLOAD Chrome-for-Testing — which a
 * default-deny-egress knight cannot reach — if it is asked to launch its own Chrome with
 * none provisioned. So the tools are ready when EITHER a CDP endpoint is configured
 * (BROWSER_CDP_URL) OR a pre-provisioned binary is pointed at by PUPPETEER_EXECUTABLE_PATH /
 * CHROME_PATH / CHROME_BIN; they refuse up front with a clear message only when neither is.
 */

import { mkdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { Type } from "typebox";
import { defineTool } from "@earendil-works/pi-coding-agent";
import { browserCdpConfigured, browserEnabled, chromeExecutable, runBrowser, scratchRoot } from "@roundtable/knight-core";
import type { AgentToolResult } from "@earendil-works/pi-agent-core";

const BROWSER_DISABLED_MSG =
  "Browser capability not enabled. Set spec.capabilities.browser: true in Knight CR.";

const BROWSER_UNPROVISIONED_MSG =
  "Browser capability is enabled but no browser is provisioned. agent-browser must not download " +
  "Chrome at runtime (the knight's egress is default-deny), so provide one of: a headless-shell " +
  "sidecar reached over CDP (set BROWSER_CDP_URL — the standard deployment), or a Chrome binary " +
  "baked into the image with PUPPETEER_EXECUTABLE_PATH / CHROME_PATH / CHROME_BIN pointed at it.";

/**
 * The tool surface (names, param keys, argv) is contracted in core's
 * BROWSER_TOOL_CONTRACT and checked by tests/browser-contract.test.ts.
 *
 * Intentional asymmetry with claude-knight: pi-knight pre-flights provisioning
 * (CDP endpoint or Chrome binary) and refuses up front with an actionable message;
 * claude-knight gates on BROWSER_ENABLED alone and surfaces the connect error at
 * call time. Both are kept deliberately — this guard is not part of the contract.
 *
 * Why the browser is unavailable, or undefined when it is ready. A configured CDP endpoint
 * (the sidecar the runner connects to) or a local binary each counts as provisioned; only when
 * neither is set do the tools refuse up front, so a misconfigured knight gets a clear, actionable
 * message instead of agent-browser hanging on a blocked Chrome-for-Testing download.
 */
function browserUnavailable(): string | undefined {
  if (!browserEnabled()) return BROWSER_DISABLED_MSG;
  if (!browserCdpConfigured() && !chromeExecutable()) return BROWSER_UNPROVISIONED_MSG;
  return undefined;
}

/** Screenshots above this size are saved but not inlined — too large to return to the model. */
const MAX_IMAGE_BYTES = 4_500_000;

type ToolResult = AgentToolResult<void>;

function reply(content: ToolResult["content"]): ToolResult {
  return { content, details: undefined };
}

function textResult(text: string): ToolResult {
  return reply([{ type: "text", text }]);
}

/** Default screenshot path under the knight's scratch root (pruned on a schedule). */
function defaultScreenshotPath(): string {
  const root = scratchRoot() ?? resolve(process.env["KNIGHT_DATA_DIR"] || "/data", "scratch");
  return join(root, "screenshots", `${new Date().toISOString().replace(/[:.]/g, "-")}.png`);
}

// --- Tool Definitions ---

const OpenParams = Type.Object({
  url: Type.String({ description: "URL to navigate to" }),
});

export const browserOpenTool = defineTool({
  name: "browser_open",
  label: "Browser Open",
  description: "Navigate the browser to a URL. Use for JS-rendered pages, SPAs, form interaction, or when curl is insufficient.",
  parameters: OpenParams,
  async execute(_id, params) {
    const off = browserUnavailable();
    if (off) return textResult(off);
    return textResult(await runBrowser(["open", params.url]) || `Navigated to ${params.url}`);
  },
});

export const browserSnapshotTool = defineTool({
  name: "browser_snapshot",
  label: "Browser Snapshot",
  description:
    "Get the accessibility tree of the current page with element refs (@e1, @e2, etc). Use refs to interact via browser_click, browser_fill. Token-efficient alternative to reading raw HTML.",
  parameters: Type.Object({}),
  async execute() {
    const off = browserUnavailable();
    if (off) return textResult(off);
    return textResult(await runBrowser(["snapshot"], 15000));
  },
});

const RefParams = Type.Object({
  ref: Type.String({ description: "Element ref from snapshot (e.g. @e2) or CSS selector" }),
});

export const browserClickTool = defineTool({
  name: "browser_click",
  label: "Browser Click",
  description: "Click an element by ref (from snapshot, e.g. @e5) or CSS selector.",
  parameters: RefParams,
  async execute(_id, params) {
    const off = browserUnavailable();
    if (off) return textResult(off);
    return textResult(await runBrowser(["click", params.ref]) || `Clicked ${params.ref}`);
  },
});

const FillParams = Type.Object({
  ref: Type.String({ description: "Element ref from snapshot or CSS selector" }),
  text: Type.String({ description: "Text to fill" }),
});

export const browserFillTool = defineTool({
  name: "browser_fill",
  label: "Browser Fill",
  description: "Clear and fill an input element with text. Uses ref from snapshot.",
  parameters: FillParams,
  async execute(_id, params) {
    const off = browserUnavailable();
    if (off) return textResult(off);
    return textResult(await runBrowser(["fill", params.ref, params.text]) || `Filled ${params.ref}`);
  },
});

export const browserGetTextTool = defineTool({
  name: "browser_get_text",
  label: "Browser Get Text",
  description: "Get text content from a specific element.",
  parameters: RefParams,
  async execute(_id, params) {
    const off = browserUnavailable();
    if (off) return textResult(off);
    return textResult(await runBrowser(["get", "text", params.ref]));
  },
});

export const browserScreenshotTool = defineTool({
  name: "browser_screenshot",
  label: "Browser Screenshot",
  description:
    "Screenshot the current page. Returns the image so you can look at it, and saves it to `path` (default <scratch>/screenshots/<timestamp>.png).",
  parameters: Type.Object({
    path: Type.Optional(Type.String({ description: "Where to save the PNG" })),
    full: Type.Optional(Type.Boolean({ description: "Capture the full scrollable page" })),
  }),
  async execute(_id, params) {
    const off = browserUnavailable();
    if (off) return textResult(off);
    const file = params.path ?? defaultScreenshotPath();
    mkdirSync(dirname(file), { recursive: true });
    await runBrowser(["screenshot", ...(params.full ? ["--full"] : []), file], 30000);
    const size = statSync(file).size;
    if (size > MAX_IMAGE_BYTES) {
      return textResult(`Screenshot saved to ${file} (${size} bytes — too large to return inline; read it or crop).`);
    }
    return reply([
      { type: "image", data: readFileSync(file).toString("base64"), mimeType: "image/png" },
      { type: "text", text: `Saved to ${file}` },
    ]);
  },
});

const EvalParams = Type.Object({
  js: Type.String({ description: "JavaScript to evaluate in page context" }),
});

export const browserEvalTool = defineTool({
  name: "browser_eval",
  label: "Browser Eval",
  description: "Evaluate JavaScript in the browser page context.",
  parameters: EvalParams,
  async execute(_id, params) {
    const off = browserUnavailable();
    if (off) return textResult(off);
    const b64 = Buffer.from(params.js).toString("base64");
    return textResult(await runBrowser(["eval", "-b", b64], 30000));
  },
});

export const browserCloseTool = defineTool({
  name: "browser_close",
  label: "Browser Close",
  description: "Close the browser page and free resources.",
  parameters: Type.Object({}),
  async execute() {
    const off = browserUnavailable();
    if (off) return textResult(off);
    return textResult(await runBrowser(["close"]) || "Browser closed");
  },
});

/**
 * All browser tools — conditionally registered when BROWSER_ENABLED=true.
 * Uses agent-browser CLI for token-efficient accessibility tree interaction.
 */
export const browserTools = [
  browserOpenTool, browserSnapshotTool, browserClickTool, browserFillTool,
  browserGetTextTool, browserScreenshotTool, browserEvalTool, browserCloseTool,
];
