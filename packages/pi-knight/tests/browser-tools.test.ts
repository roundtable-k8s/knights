import { test, afterEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setBrowserExec } from "@roundtable/knight-core";
import { browserTools } from "../src/tools/browser.js";

const byName = (n: string) => browserTools.find((t) => t.name === n)!;
const run = (n: string, p: any): Promise<any> => (byName(n).execute as any)("id", p);
const calls: string[][] = [];
const nasty = `"; touch /tmp/x; $(id) \`id\``;

/** Enable the browser with a (fake) pre-provisioned Chrome, so tools don't refuse on the missing-Chrome check. */
function enableBrowser(): void {
  process.env.BROWSER_ENABLED = "true";
  process.env.PUPPETEER_EXECUTABLE_PATH = "/usr/bin/chromium";
}

function fake(out = "") {
  calls.length = 0;
  setBrowserExec(async (_b, args) => {
    calls.push(args);
    // Mimic agent-browser writing the PNG to the path it is given (last argv element).
    if (args[0] === "screenshot") {
      writeFileSync(args[args.length - 1]!, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
      return "";
    }
    return out;
  });
}

afterEach(() => {
  setBrowserExec(null);
  delete process.env.BROWSER_ENABLED;
  delete process.env.BROWSER_CDP_URL;
  delete process.env.KNIGHT_SCRATCH_DIR;
  for (const v of ["AGENT_BROWSER_CHROME_PATH", "PUPPETEER_EXECUTABLE_PATH", "CHROME_EXECUTABLE_PATH", "CHROME_PATH", "CHROME_BIN", "GOOGLE_CHROME_BIN"]) {
    delete process.env[v];
  }
});

test("every tool says the capability is off when BROWSER_ENABLED is unset", async () => {
  fake();
  const params: Record<string, any> = {
    browser_open: { url: "u" }, browser_click: { ref: "r" }, browser_fill: { ref: "r", text: "t" },
    browser_get_text: { ref: "r" }, browser_eval: { js: "1" },
  };
  for (const t of browserTools) {
    const r = await run(t.name, params[t.name] ?? {});
    assert.match(r.content[0].text, /Browser capability not enabled/);
  }
  assert.equal(calls.length, 0);
});

test("tools refuse with a clear message when no browser is provisioned", async () => {
  process.env.BROWSER_ENABLED = "true"; // enabled, but neither BROWSER_CDP_URL nor CHROME_* set
  fake();
  for (const t of browserTools) {
    const r = await run(t.name, { url: "u", ref: "r", text: "t", js: "1" });
    assert.match(r.content[0].text, /no browser is provisioned/);
    assert.match(r.content[0].text, /BROWSER_CDP_URL/);
    assert.match(r.content[0].text, /PUPPETEER_EXECUTABLE_PATH/);
  }
  assert.equal(calls.length, 0, "agent-browser is never invoked, so no runtime Chrome download is attempted");
});

test("a configured CDP endpoint provisions the browser without a local Chrome binary", async () => {
  process.env.BROWSER_ENABLED = "true";
  process.env.BROWSER_CDP_URL = "http://cdp:9"; // sidecar over CDP, no PUPPETEER_EXECUTABLE_PATH / CHROME_*
  fake("out");
  const r = await run("browser_open", { url: "u" });
  assert.doesNotMatch(r.content[0].text, /no browser is provisioned/);
  assert.deepEqual(calls[0], ["connect", "http://cdp:9"]);
  assert.deepEqual(calls[1], ["open", "u"]);
});

test("tools pass argv arrays, hostile text stays one element", async () => {
  enableBrowser();
  process.env.BROWSER_CDP_URL = "http://cdp:9";
  fake("out");
  await run("browser_open", { url: nasty });
  assert.deepEqual(calls[0], ["connect", "http://cdp:9"]);
  assert.deepEqual(calls[1], ["open", nasty]);
  await run("browser_click", { ref: nasty });
  assert.deepEqual(calls.at(-1), ["click", nasty]);
  await run("browser_fill", { ref: nasty, text: nasty });
  assert.deepEqual(calls.at(-1), ["fill", nasty, nasty]);
  await run("browser_get_text", { ref: nasty });
  assert.deepEqual(calls.at(-1), ["get", "text", nasty]);
  await run("browser_eval", { js: nasty });
  assert.deepEqual(calls.at(-1), ["eval", "-b", Buffer.from(nasty).toString("base64")]);
  await run("browser_snapshot", {});
  assert.deepEqual(calls.at(-1), ["snapshot"]);
  await run("browser_close", {});
  assert.deepEqual(calls.at(-1), ["close"]);
});

test("empty output keeps the default messages", async () => {
  enableBrowser();
  fake("");
  assert.equal((await run("browser_open", { url: "http://a" })).content[0].text, "Navigated to http://a");
  assert.equal((await run("browser_close", {})).content[0].text, "Browser closed");
});

test("screenshot returns the PNG inline and passes the path as one argv element", async () => {
  enableBrowser();
  fake();
  const path = join(mkdtempSync(join(tmpdir(), "pk-shot-")), "shot.png");
  const r = await run("browser_screenshot", { path, full: true });
  assert.deepEqual(calls.at(-1), ["screenshot", "--full", path]);
  assert.equal(r.content[0].type, "image");
  assert.equal(r.content[0].mimeType, "image/png");
  assert.equal(Buffer.from(r.content[0].data, "base64")[0], 0x89);
  assert.equal(r.content[1].text, `Saved to ${path}`);
});

test("screenshot without a path saves under the scratch root", async () => {
  enableBrowser();
  const dir = mkdtempSync(join(tmpdir(), "pk-scratch-"));
  const savedScratch = process.env.KNIGHT_SCRATCH_DIR;
  process.env.KNIGHT_SCRATCH_DIR = dir;
  fake();
  try {
    const r = await run("browser_screenshot", {});
    const argv = calls.at(-1)!;
    assert.equal(argv[0], "screenshot");
    assert.match(argv[1]!, /\.png$/);
    assert.ok(argv[1]!.startsWith(dir), "default path is under the scratch root");
    assert.equal(r.content[0].type, "image");
  } finally {
    if (savedScratch === undefined) delete process.env.KNIGHT_SCRATCH_DIR; else process.env.KNIGHT_SCRATCH_DIR = savedScratch;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("screenshot without a path resolves a relative KNIGHT_DATA_DIR to an absolute path", async () => {
  enableBrowser();
  const relDir = `pk-rel-data-${process.pid}-${Date.now()}`;
  const saved = { data: process.env.KNIGHT_DATA_DIR, scratch: process.env.KNIGHT_SCRATCH_DIR };
  process.env.KNIGHT_DATA_DIR = relDir;
  process.env.KNIGHT_SCRATCH_DIR = "/"; // unsafe root, so scratchRoot() returns null
  fake();
  try {
    const r = await run("browser_screenshot", {});
    const argv = calls.at(-1)!;
    assert.equal(argv[0], "screenshot");
    assert.ok(resolve(argv[1]!) === argv[1], "default path is absolute");
    assert.match(argv[1]!, /\.png$/);
    assert.ok(argv[1]!.startsWith(resolve(relDir, "scratch", "screenshots") + "/"), `default path is under ${resolve(relDir)}/scratch`);
    assert.equal(r.content[0].type, "image");
  } finally {
    if (saved.data === undefined) delete process.env.KNIGHT_DATA_DIR; else process.env.KNIGHT_DATA_DIR = saved.data;
    if (saved.scratch === undefined) delete process.env.KNIGHT_SCRATCH_DIR; else process.env.KNIGHT_SCRATCH_DIR = saved.scratch;
    rmSync(resolve(relDir), { recursive: true, force: true });
  }
});

test("screenshot without a path falls back under KNIGHT_DATA_DIR when the scratch root is disabled", async () => {
  enableBrowser();
  const dataDir = mkdtempSync(join(tmpdir(), "pk-data-"));
  const saved = { data: process.env.KNIGHT_DATA_DIR, scratch: process.env.KNIGHT_SCRATCH_DIR };
  process.env.KNIGHT_DATA_DIR = dataDir;
  process.env.KNIGHT_SCRATCH_DIR = "/"; // unsafe root, so scratchRoot() returns null
  fake();
  try {
    const r = await run("browser_screenshot", {});
    const argv = calls.at(-1)!;
    assert.equal(argv[0], "screenshot");
    assert.match(argv[1]!, /\.png$/);
    assert.ok(argv[1]!.startsWith(join(dataDir, "scratch", "screenshots") + "/"), `default path is under ${dataDir}/scratch`);
    assert.equal(r.content[0].type, "image");
  } finally {
    if (saved.data === undefined) delete process.env.KNIGHT_DATA_DIR; else process.env.KNIGHT_DATA_DIR = saved.data;
    if (saved.scratch === undefined) delete process.env.KNIGHT_SCRATCH_DIR; else process.env.KNIGHT_SCRATCH_DIR = saved.scratch;
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test("a failing command rejects so the SDK records a tool error", async () => {
  enableBrowser();
  setBrowserExec(async (_b, a) => { if (a[0] === "connect") return ""; throw new Error("bad"); });
  await assert.rejects(run("browser_close", {}), /bad/);
  await assert.rejects(run("browser_click", { ref: "@e1" }), /bad/);
});

test("an unreachable sidecar is named in the rejection", async () => {
  enableBrowser();
  process.env.BROWSER_CDP_URL = "http://cdp:9";
  setBrowserExec(async (_b, a) => { if (a[0] === "connect") throw new Error("refused"); throw new Error("no daemon"); });
  await assert.rejects(run("browser_snapshot", {}), /could not connect to the browser at http:\/\/cdp:9; is the browser sidecar running\?\)$/);
});
