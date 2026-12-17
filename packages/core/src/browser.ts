/**
 * One argv-based runner for the agent-browser CLI, shared by pi-knight and
 * claude-knight. Arguments are passed as an argv array to execFile (no shell),
 * so model- or page-supplied text can never be interpreted as commands.
 */
import { execFile } from "node:child_process";

export function browserEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env["BROWSER_ENABLED"] === "true";
}

/**
 * Env vars, in priority order, that may point at a pre-provisioned Chrome/Chromium
 * binary. agent-browser is Puppeteer-based: with none of these set and no cached
 * browser, it tries to DOWNLOAD Chrome-for-Testing from googlechromelabs.github.io at
 * runtime — which a knight under default-deny egress cannot reach, so no session ever
 * starts. Chrome must therefore be baked into the image/sidecar (image side, not this
 * repo) and one of these pointed at it.
 */
export const CHROME_PATH_ENV_VARS = [
  "AGENT_BROWSER_CHROME_PATH",
  "PUPPETEER_EXECUTABLE_PATH",
  "CHROME_EXECUTABLE_PATH",
  "CHROME_PATH",
  "CHROME_BIN",
  "GOOGLE_CHROME_BIN",
] as const;

/** Path to a pre-provisioned Chrome/Chromium binary from the environment, or undefined when none is set. */
export function chromeExecutable(env: NodeJS.ProcessEnv = process.env): string | undefined {
  for (const name of CHROME_PATH_ENV_VARS) {
    const value = env[name]?.trim();
    if (value) return value;
  }
  return undefined;
}

/**
 * True when an operator-set CDP endpoint (BROWSER_CDP_URL) points at a running Chrome — a
 * headless-shell sidecar in the same pod, the standard browser deployment. runBrowser
 * attaches to it with `agent-browser connect`, which needs no local Chrome binary: the
 * CHROME_PATH_ENV_VARS only matter if agent-browser is ever asked to launch its own Chrome.
 * So a configured CDP endpoint is a valid browser provision on its own.
 */
export function browserCdpConfigured(env: NodeJS.ProcessEnv = process.env): boolean {
  return !!env["BROWSER_CDP_URL"]?.trim();
}

const CDP_URL = () => process.env["BROWSER_CDP_URL"] || "http://localhost:9222";
const BIN = () => process.env["AGENT_BROWSER_BIN"] || "agent-browser";
export const BROWSER_MAX_OUTPUT = 100_000;

export type ExecFn = (bin: string, args: string[], timeoutMs: number) => Promise<string>;

/**
 * Child environment for agent-browser. When a Chrome binary is configured, its path is
 * mirrored onto the Puppeteer/Chrome vars agent-browser reads, so a single operator-set
 * variable is honoured and the runtime never falls back to downloading Chrome.
 */
function browserChildEnv(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const chrome = chromeExecutable(env);
  if (!chrome) return env;
  return { ...env, PUPPETEER_EXECUTABLE_PATH: chrome, CHROME_PATH: chrome, CHROME_BIN: chrome };
}

const defaultExec: ExecFn = (bin, args, timeoutMs) =>
  new Promise((resolve, reject) => {
    execFile(
      bin,
      args,
      { timeout: timeoutMs, encoding: "utf8", maxBuffer: 20 * 1024 * 1024, env: browserChildEnv() },
      (err, stdout, stderr) => {
        if (err) reject(new Error((stderr || stdout || err.message).trim()));
        else resolve(stdout.trim());
      },
    );
  });

let exec: ExecFn = defaultExec;
/** Test hook. */
export function setBrowserExec(fn: ExecFn | null): void {
  exec = fn ?? defaultExec;
}

/** Reconnect first: the agent-browser daemon can die between calls; connect is idempotent. */
export async function runBrowser(args: string[], timeoutMs = 30_000): Promise<string> {
  let connectFailed = false;
  try {
    await exec(BIN(), ["connect", CDP_URL()], 10_000);
  } catch {
    // best effort — the command may still work through an existing daemon
    connectFailed = true;
  }
  let out: string;
  try {
    out = await exec(BIN(), args, timeoutMs);
  } catch (err) {
    if (!connectFailed) throw err;
    const msg = err instanceof Error ? err.message : String(err);
    throw new Error(
      `${msg} (could not connect to the browser at ${CDP_URL()}; is the browser sidecar running?)`,
      { cause: err },
    );
  }
  return out.length > BROWSER_MAX_OUTPUT
    ? `${out.slice(0, BROWSER_MAX_OUTPUT)}\n…[truncated ${out.length - BROWSER_MAX_OUTPUT} chars]`
    : out;
}
