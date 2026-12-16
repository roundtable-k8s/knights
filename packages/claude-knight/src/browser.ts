/**
 * Browser tools for the headless Chrome sidecar the operator adds when a Knight
 * sets spec.capabilities.browser (it also sets BROWSER_ENABLED=true and
 * BROWSER_CDP_URL). Same tool set as pi-knight's tools/browser.ts, driving the
 * agent-browser CLI (compact accessibility trees with @e refs), exposed through
 * the in-process "roundtable" MCP server as mcp__roundtable__browser_*.
 *
 * Difference from pi-knight: screenshots come back as an image Claude can see,
 * not just a file path. Both runtimes run agent-browser through the core
 * argv-based runner (no shell).
 */
import { mkdirSync, readFileSync, statSync } from "node:fs";
import { dirname } from "node:path";
import { tool } from "@anthropic-ai/claude-agent-sdk";
import { z } from "zod";
import { log, browserEnabled, runBrowser } from "@roundtable/knight-core";

const MAX_IMAGE_BYTES = 4_500_000;

type Content = Array<{ type: "text"; text: string } | { type: "image"; data: string; mimeType: string }>;
const text = (t: string, isError = false) => ({ content: [{ type: "text" as const, text: t }] as Content, ...(isError ? { isError: true } : {}) });

/**
 * Intentional asymmetry with pi-knight: this guard checks BROWSER_ENABLED only and lets
 * runBrowser's connect error surface at call time (returned as an error result), whereas
 * pi-knight pre-flights provisioning (CDP endpoint or Chrome binary). Kept deliberately.
 * The tool surface itself is contracted in core's BROWSER_TOOL_CONTRACT and checked by
 * tests/browser-contract.test.ts.
 */
async function guarded(name: string, fn: () => Promise<{ content: Content; isError?: boolean }>) {
  if (!browserEnabled()) {
    return text("Browser capability not enabled. Set spec.capabilities.browser: true in the Knight CR.", true);
  }
  try {
    return await fn();
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    log.warn("browser tool failed", { tool: name, error: msg.slice(0, 500) });
    return text(`Error: ${msg}`, true);
  }
}

const ref = z.string().describe("Element ref from browser_snapshot (e.g. @e5) or a CSS selector");

/** The argument shape of each browser tool; the registrations below and the BrowserArgs type both derive from it. */
export const browserShapes = {
  browser_open: { url: z.string().describe("URL to navigate to") },
  browser_snapshot: {},
  browser_click: { ref },
  browser_fill: { ref, text: z.string().describe("Text to fill") },
  browser_get_text: { ref },
  browser_screenshot: {
    path: z.string().optional().describe("Where to save the PNG"),
    full: z.boolean().optional().describe("Capture the full scrollable page"),
  },
  browser_eval: { js: z.string().describe("JavaScript to evaluate in the page context") },
  browser_close: {},
};

/** Parsed arguments of each browser tool, so a schema change fails typecheck wherever a caller relies on the old shape. */
export type BrowserArgs = {
  [K in keyof typeof browserShapes]: keyof (typeof browserShapes)[K] extends never ? Record<string, never> : z.infer<z.ZodObject<(typeof browserShapes)[K]>>;
};

export const browserTools = [
  tool(
    "browser_open",
    "Navigate the headless browser to a URL. Use for JS-rendered pages, SPAs, logins and forms, or when WebFetch/curl is not enough. Then call browser_snapshot to see the page.",
    browserShapes.browser_open,
    ({ url }) => guarded("open", async () => text((await runBrowser(["open", url], 60_000)) || `Navigated to ${url}`)),
  ),
  tool(
    "browser_snapshot",
    "Accessibility tree of the current page with element refs (@e1, @e2, …) for browser_click/browser_fill. Far cheaper than raw HTML.",
    browserShapes.browser_snapshot,
    () => guarded("snapshot", async () => text(await runBrowser(["snapshot"], 20_000))),
  ),
  tool(
    "browser_click",
    "Click an element by ref (from browser_snapshot) or CSS selector.",
    browserShapes.browser_click,
    ({ ref: r }) => guarded("click", async () => text((await runBrowser(["click", r])) || `Clicked ${r}`)),
  ),
  tool(
    "browser_fill",
    "Clear an input and type text into it.",
    browserShapes.browser_fill,
    ({ ref: r, text: t }) => guarded("fill", async () => text((await runBrowser(["fill", r, t])) || `Filled ${r}`)),
  ),
  tool(
    "browser_get_text",
    "Text content of one element.",
    browserShapes.browser_get_text,
    ({ ref: r }) => guarded("get_text", async () => text(await runBrowser(["get", "text", r]))),
  ),
  tool(
    "browser_screenshot",
    "Screenshot the current page. Returns the image so you can look at it, and saves it to `path` (default /data/scratch/screenshots/<timestamp>.png).",
    browserShapes.browser_screenshot,
    ({ path, full }) =>
      guarded("screenshot", async () => {
        const file = path ?? `/data/scratch/screenshots/${new Date().toISOString().replace(/[:.]/g, "-")}.png`;
        mkdirSync(dirname(file), { recursive: true });
        await runBrowser(["screenshot", ...(full ? ["--full"] : []), file], 30_000);
        const size = statSync(file).size;
        if (size > MAX_IMAGE_BYTES) return text(`Screenshot saved to ${file} (${size} bytes — too large to return inline; Read it or crop).`);
        return {
          content: [
            { type: "image", data: readFileSync(file).toString("base64"), mimeType: "image/png" },
            { type: "text", text: `Saved to ${file}` },
          ],
        };
      }),
  ),
  tool(
    "browser_eval",
    "Evaluate JavaScript in the page and return the result.",
    browserShapes.browser_eval,
    ({ js }) => guarded("eval", async () => text(await runBrowser(["eval", "-b", Buffer.from(js).toString("base64")]))),
  ),
  tool(
    "browser_close",
    "Close the page and free browser resources when done.",
    browserShapes.browser_close,
    () => guarded("close", async () => text((await runBrowser(["close"])) || "Browser closed")),
  ),
];

export const BROWSER_TOOL_IDS = browserTools.map((t) => `mcp__roundtable__${t.name}`);
