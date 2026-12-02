// Live tier: runs against a real OpenAI-compatible local-model server (e.g. Ollama) and only
// when KNIGHT_TEST_LOCAL_MODEL_URL (ending in /v1) and KNIGHT_TEST_LOCAL_MODEL (an already
// pulled tag) are both set. Otherwise every test is reported as skipped. It only does inference
// and read-only calls: it never pulls, creates or deletes a model. See docs/LOCAL-MODELS.md.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const URL_ = process.env.KNIGHT_TEST_LOCAL_MODEL_URL;
const TAG = process.env.KNIGHT_TEST_LOCAL_MODEL;
const live = Boolean(URL_ && TAG);
const skip = live ? false : "set KNIGHT_TEST_LOCAL_MODEL_URL and KNIGHT_TEST_LOCAL_MODEL to run the live tier";
const TIMEOUT = 180_000; // hard cap per test; the server is shared and handles one request at a time

if (live) {
  process.env.KNIGHT_MODEL_BASE_URL = URL_;
  process.env.KNIGHT_WORK_ROOT = mkdtempSync(join(tmpdir(), "live-work-"));
  process.env.KNIGHT_DATA_DIR = mkdtempSync(join(tmpdir(), "live-data-"));
  process.env.MODEL_MAX_TOKENS = "512"; // low output cap
  for (const k of ["ANTHROPIC_API_KEY", "ANTHROPIC_OAUTH_TOKEN", "OPENROUTER_API_KEY", "OPENAI_API_KEY"]) delete process.env[k];
}

// Dynamic imports so the module graph is untouched when the tier is skipped.
async function loadKnight() {
  const { loadConfig } = await import("../src/config.ts");
  const knight = await import("../src/knight.ts");
  const config = loadConfig({
    KNIGHT_NAME: "live",
    SUBSCRIBE_TOPICS: "live.>",
    KNIGHT_MODEL: `ollama/${TAG}`,
    MODEL_REQUEST_TIMEOUT_MS: String(TIMEOUT),
    MODEL_MAX_TOKENS: "512",
  } as NodeJS.ProcessEnv);
  return { ...knight, config };
}

test("live: a task on the configured model completes with local billing", { skip, timeout: TIMEOUT }, async () => {
  const { executeTask, config } = await loadKnight();
  const r = await executeTask("Reply with the single word: pong", config);
  assert.equal(r.success, true, r.error);
  // r.model is the model the task asked for, not proof of which one answered.
  assert.equal(r.model.includes(TAG!), true, `model ${r.model}`);
  assert.equal(r.billing, "local");
  assert.equal(r.cost, 0);
});

test("live: a task needing one tool call makes a structured call and uses the result", { skip, timeout: TIMEOUT }, async () => {
  const { executeTask, config } = await loadKnight();
  const file = join(mkdtempSync(join(tmpdir(), "live-file-")), "fixed.txt");
  writeFileSync(file, "LIVE-TIER-7731");
  const r = await executeTask(`Use the read tool to read ${file} and reply with its exact contents.`, config);
  assert.equal(r.success, true, r.error);
  assert.ok(r.toolCalls >= 1, "a structured tool call ran");
  assert.match(r.result, /LIVE-TIER-7731/);
});

// Run the probe with the logger captured, so the test sees the "model not found" warning.
async function probeWarnings(modelTag: string): Promise<string[]> {
  const { setLogStream } = await import("@roundtable/knight-core");
  const { resolveModel } = await import("../src/model.ts");
  const { preflightModel } = await import("../src/preflight.ts");
  const lines: string[] = [];
  setLogStream({ write: (c: string | Uint8Array) => (lines.push(String(c)), true) } as unknown as NodeJS.WritableStream);
  try {
    const { model } = await resolveModel(`ollama/${modelTag}`);
    await preflightModel(model);
  } finally {
    setLogStream(process.stdout);
  }
  return lines.map((l) => JSON.parse(l)).filter((e) => e.level === "warn").map((e) => String(e.msg) + " " + JSON.stringify(e));
}

test("live: the start-up probe does not warn for a pulled model", { skip, timeout: 30_000 }, async () => {
  const warnings = await probeWarnings(TAG!);
  assert.equal(warnings.some((w) => /not found at endpoint/.test(w)), false, warnings.join("\n"));
});

test("live: the start-up probe warns and names a model that is not pulled", { skip, timeout: 30_000 }, async () => {
  const warnings = await probeWarnings("live-tier-not-pulled:0b");
  assert.equal(warnings.some((w) => /not found at endpoint/.test(w) && /live-tier-not-pulled/.test(w)), true, warnings.join("\n"));
});

test("live: a model that is not pulled fails and the error names the tag", { skip, timeout: TIMEOUT }, async () => {
  const { executeTask, config } = await loadKnight();
  const missing = "live-tier-not-pulled:0b";
  // The server's error text is unverified: accept a failed result or a thrown error, as long as it names the tag.
  let text: string;
  try {
    const r = await executeTask("Reply with the single word: pong", { ...config, knightModel: `ollama/${missing}` });
    assert.equal(r.success, false);
    text = `${r.error ?? ""} ${r.result}`;
  } catch (e) {
    text = String((e as Error)?.message ?? e);
  }
  assert.match(text, /live-tier-not-pulled/);
});

// Per-task model override (#382): the real server rejects it today. `todo` keeps it reported
// without failing the tier until #382 lands; drop `todo` in that change.
test("live: a per-task model override runs on the overriding model", { skip, todo: "#382", timeout: TIMEOUT }, async () => {
  const { executeTask, config } = await loadKnight();
  const r = await executeTask("Reply with the single word: pong", config, undefined, undefined, undefined, { model: `ollama/${TAG}` });
  assert.equal(r.success, true, r.error);
  assert.equal(r.model.includes(TAG!), true, `model ${r.model}`);
  assert.equal(r.billing, "local");
});
