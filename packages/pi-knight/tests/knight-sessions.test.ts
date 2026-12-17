import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, existsSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { INVALID_SESSION_MODES, SESSION_MODE_CASES } from "@roundtable/knight-core";
import { executeTask, findSession, workspaceName, __setSessionFactoryForTests, __setTaskModelResolverForTests, __slotKeysForTests } from "../src/knight.ts";
import { loadConfig, type KnightConfig } from "../src/config.ts";

// Minimal fake AgentSession: records prompts as messages so we can see what each
// session accumulated.
function fakeSession(id: number, disposed: number[]) {
  const messages: { role: string; content: string }[] = [];
  return {
    id,
    messages,
    dispose: () => void disposed.push(id),
    abort: () => {},
    sessionManager: { getSessionFile: () => `/nonexistent/s${id}.jsonl` },
    model: { id: "default" } as any,
    modelLog: [] as string[],
    async setModel(m: any) {
      this.modelLog.push(m.id);
      this.model = m;
    },
    getSessionStats: () => ({
      sessionId: `s${id}`,
      totalMessages: messages.length,
      cost: 0,
      toolCalls: 0,
      tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    }),
    getLastAssistantText: () => messages.filter((m) => m.role === "assistant").at(-1)?.content,
    prompt: async (t: string) => {
      messages.push({ role: "user", content: t });
      messages.push({ role: "assistant", content: `done: ${t}` });
    },
  };
}

// Tests must never touch /data.
process.env.KNIGHT_WORK_ROOT = mkdtempSync(join(tmpdir(), "pk-work-"));
process.env.KNIGHT_DATA_DIR = mkdtempSync(join(tmpdir(), "pk-data-"));
const config = { knightName: "t", knightModel: "x/y", sessionRetentionMaxFiles: 0, sessionRetentionDays: 0 } as unknown as KnightConfig;

function setup() {
  const created: ReturnType<typeof fakeSession>[] = [];
  const disposed: number[] = [];
  __setSessionFactoryForTests(async () => {
    const s = fakeSession(created.length + 1, disposed);
    created.push(s);
    return s as any;
  });
  return { created, disposed };
}

test("executeTask: two runId-less tasks do not share messages (#53)", async () => {
  const { created, disposed } = setup();
  await executeTask("first", config);
  await executeTask("second", config);
  assert.equal(created.length, 2);
  assert.deepEqual(disposed, [], "idle sessions stay until LRU eviction");
  assert.deepEqual(created[0]!.messages.map((m) => m.content), ["first", "done: first"]);
  assert.deepEqual(created[1]!.messages.map((m) => m.content), ["second", "done: second"]);
  __setSessionFactoryForTests(null);
});

test("executeTask: same runId shares a session, a different runId does not", async () => {
  const { created } = setup();
  await executeTask("a1", config, undefined, "run-a");
  await executeTask("a2", config, undefined, "run-a");
  assert.equal(created.length, 1);
  assert.equal(created[0]!.messages.length, 4);
  await executeTask("b1", config, undefined, "run-b");
  assert.equal(created.length, 2);
  // A run-less task after a run must not join that run's session.
  await executeTask("adhoc", config);
  assert.equal(created.length, 3);
  assert.deepEqual(created[2]!.messages.map((m) => m.content), ["adhoc", "done: adhoc"]);
  __setSessionFactoryForTests(null);
});

test("executeTask: per-task model is applied for that task, then the default is restored", async () => {
  const { created } = setup();
  __setTaskModelResolverForTests(async (m) => ({ model: { id: m } as any }));
  const r1 = await executeTask("a1", config, undefined, "run-m", "tm1", { model: "anthropic/claude-opus-4-5" });
  assert.equal(r1.model, "anthropic/claude-opus-4-5");
  assert.deepEqual(created[0]!.modelLog, ["anthropic/claude-opus-4-5", "default"]);
  assert.equal(created[0]!.model.id, "default");
  // Next step of the same run: no override, same session, knight default reported.
  const r2 = await executeTask("a2", config, undefined, "run-m", "tm2");
  assert.equal(r2.model, "x/y");
  assert.equal(created.length, 1);
  assert.deepEqual(created[0]!.modelLog, ["anthropic/claude-opus-4-5", "default"]);
  __setTaskModelResolverForTests(null);
  __setSessionFactoryForTests(null);
});

test("executeTask: unresolvable per-task model rejects without prompting or wedging the lock", async () => {
  const { created } = setup();
  __setTaskModelResolverForTests(async (m) => {
    throw new Error(`Unknown model "${m}"`);
  });
  await assert.rejects(executeTask("x", config, undefined, undefined, "tm3", { model: "nope/nope" }), /Unknown model "nope\/nope"/);
  assert.equal(created.length, 0);
  __setTaskModelResolverForTests(null);
  const ok = await executeTask("y", config);
  assert.equal(ok.success, true);
  __setSessionFactoryForTests(null);
});

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// A session whose prompt takes a while, logging start/end and the cwd it was created with.
function slowSetup(log: string[]) {
  const cwds: string[] = [];
  const created: any[] = [];
  __setSessionFactoryForTests(async (_c, cwd) => {
    const s: any = fakeSession(created.length + 1, []);
    cwds.push(cwd);
    s.prompt = async (t: string) => {
      log.push(`start ${t}`);
      s.messages.push({ role: "user", content: t });
      assert.ok(existsSync(cwd), "workspace exists while prompting");
      await sleep(60);
      s.messages.push({ role: "assistant", content: `done: ${t}` });
      log.push(`end ${t}`);
    };
    created.push(s);
    return s;
  });
  return { cwds, created };
}

test("executeTask: tasks of different runs overlap in time, with separate sessions", async () => {
  const log: string[] = [];
  const { created, cwds } = slowSetup(log);
  await Promise.all([
    executeTask("a", config, undefined, "run-a", "t1"),
    executeTask("b", config, undefined, "run-b", "t2"),
    executeTask("c", config, undefined, undefined, "t3"),
  ]);
  assert.deepEqual(log.slice(0, 3).sort(), ["start a", "start b", "start c"]);
  assert.equal(created.length, 3);
  for (const s of created) assert.equal(s.messages.length, 2, "no message sharing");
  assert.equal(new Set(cwds).size, 3);
  assert.deepEqual(
    cwds.map((d) => d.split("/").pop()).sort(),
    [workspaceName("run-a", "t1"), workspaceName("run-b", "t2"), workspaceName(undefined, "t3")].sort(),
  );
  for (const d of cwds) assert.ok(!existsSync(d), "workspace removed after the task");
  __setSessionFactoryForTests(null);
});

test("executeTask: steps of the same run serialise on one session", async () => {
  // Gate-driven, not timing-driven: step 2 must not start until step 1 is released.
  const log: string[] = [];
  let release1!: () => void;
  const gate1 = new Promise<void>((r) => (release1 = r));
  let started1!: () => void;
  const started1P = new Promise<void>((r) => (started1 = r));
  const created: any[] = [];
  __setSessionFactoryForTests(async (_c, cwd) => {
    const s: any = fakeSession(created.length + 1, []);
    s.prompt = async (t: string) => {
      log.push(`start ${t}`);
      s.messages.push({ role: "user", content: t });
      assert.ok(existsSync(cwd), "workspace exists while prompting");
      if (t === "s1") {
        started1();
        await gate1;
      }
      s.messages.push({ role: "assistant", content: `done: ${t}` });
      log.push(`end ${t}`);
    };
    created.push(s);
    return s;
  });
  const p1 = executeTask("s1", config, undefined, "run-x", "t1");
  const p2 = executeTask("s2", config, undefined, "run-x", "t2");
  await started1P;
  // Let any (wrongly) unserialised step 2 run before we check it hasn't.
  for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r));
  assert.deepEqual(log, ["start s1"], "s2 is queued while s1 is in flight");
  release1();
  await Promise.all([p1, p2]);
  assert.deepEqual(log, ["start s1", "end s1", "start s2", "end s2"]);
  assert.equal(created.length, 1, "one session created despite the concurrent start");
  assert.equal(created[0].messages.length, 4);
  __setSessionFactoryForTests(null);
});

test("executeTask: a run-less taskId never shares a workspace with a run of the same id", async () => {
  const log: string[] = [];
  const { cwds } = slowSetup(log);
  await Promise.all([
    executeTask("a", config, undefined, "same", "t1"),
    executeTask("b", config, undefined, undefined, "same"),
  ]);
  assert.equal(new Set(cwds).size, 2);
  assert.match(workspaceName("same", "x"), /^run-same-[0-9a-f]{8}$/);
  assert.match(workspaceName(undefined, "same"), /^task-same-[0-9a-f]{8}$/);
  assert.notEqual(workspaceName("same", "x"), workspaceName(undefined, "same"));
  __setSessionFactoryForTests(null);
});

test("workspaceName: ids that sanitise to the same characters get different directories", () => {
  assert.notEqual(workspaceName("a/b", "x"), workspaceName("a_b", "x"));
  assert.notEqual(workspaceName("a b", "x"), workspaceName("a_b", "x"));
  assert.notEqual(workspaceName(undefined, "a/b"), workspaceName(undefined, "a_b"));
});

test("workspaceName: the same id always maps to the same directory", () => {
  assert.equal(workspaceName("a/b", "x"), workspaceName("a/b", "y"));
  assert.equal(workspaceName(undefined, "t/1"), workspaceName(undefined, "t/1"));
});

test("workspaceName: length stays bounded and names are filesystem-safe", () => {
  const long = workspaceName("r".repeat(1000) + "/", "x");
  assert.ok(long.length <= 120, `length ${long.length}`);
  assert.match(long, /^run-r{100}-[0-9a-f]{8}$/);
  assert.match(workspaceName("../../etc/passwd", "x"), /^run-\.\._\.\._etc_passwd-[0-9a-f]{8}$/);
  assert.match(workspaceName(undefined, "é"), /^task-_-[0-9a-f]{8}$/);
  assert.match(workspaceName("", ""), /^task-x-[0-9a-f]{8}$/);
});

test("executeTask: a failed session creation does not wedge the run", async () => {
  let n = 0;
  __setSessionFactoryForTests(async () => {
    if (n++ === 0) throw new Error("boom");
    return fakeSession(1, []) as any;
  });
  await assert.rejects(executeTask("a", config, undefined, "run-f", "t1"), /boom/);
  const r = await executeTask("b", config, undefined, "run-f", "t2");
  assert.equal(r.success, true);
  __setSessionFactoryForTests(null);
});

test("executeTask: a failed session creation removes its workspace before a queued step starts", async () => {
  let n = 0;
  let staleSeenByNext: boolean | undefined;
  __setSessionFactoryForTests(async (_cfg, cwd) => {
    if (n++ === 0) {
      // Leave a file behind, then fail: the successor must not inherit it.
      writeFileSync(join(cwd, "stale"), "x");
      throw new Error("boom");
    }
    staleSeenByNext = existsSync(join(cwd, "stale"));
    return fakeSession(1, []) as any;
  });
  const first = executeTask("a", config, undefined, "run-q", "t1");
  const second = executeTask("b", config, undefined, "run-q", "t2");
  await assert.rejects(first, /boom/);
  assert.equal((await second).success, true);
  assert.equal(staleSeenByNext, false, "queued step got a fresh workspace");
  __setSessionFactoryForTests(null);
});

test("executeTask: per-task model applies on the run's own session, under its lock, inside its workspace", async () => {
  const log: string[] = [];
  const { created, cwds } = slowSetup(log);
  __setTaskModelResolverForTests(async (m) => ({ model: { id: m } as any }));
  const [a1, a2, b] = await Promise.all([
    executeTask("a1", config, undefined, "run-a", "t1", { model: "m/opus" }),
    executeTask("a2", config, undefined, "run-a", "t2"),
    executeTask("b1", config, undefined, "run-b", "t3", { model: "m/haiku" }),
  ]);
  assert.equal(created.length, 2);
  assert.equal(a1.model, "m/opus");
  assert.equal(a2.model, "x/y", "next step of run-a runs on the knight default");
  assert.equal(b.model, "m/haiku");
  // Which run's session is created first depends on async mkdir completion across the two
  // runs, so identify each session by the workspace it was created in, never by index.
  const sessionIn = (ws: string) => {
    const i = cwds.findIndex((d) => d.endsWith(`/${ws}`));
    assert.ok(i >= 0, `a session was created in ${ws}`);
    return created[i];
  };
  // each session saw only its own switch + restore, in that session's workspace
  assert.deepEqual(sessionIn(workspaceName("run-a", "t1")).modelLog, ["m/opus", "default"]);
  assert.deepEqual(sessionIn(workspaceName("run-b", "t3")).modelLog, ["m/haiku", "default"]);
  // run-a steps stayed serialised even though the model switched around them
  assert.deepEqual(log.filter((l) => l.endsWith("a1") || l.endsWith("a2")), ["start a1", "end a1", "start a2", "end a2"]);
  __setTaskModelResolverForTests(null);
  __setSessionFactoryForTests(null);
});

test("executeTask: a failed model restore drops the run's session and slot; the next step gets a fresh one on the default", async () => {
  setup();
  __setTaskModelResolverForTests(async (m) => ({ model: { id: m } as any }));
  // Every session's restore to the knight default fails.
  const disposed: number[] = [];
  const sessions: ReturnType<typeof fakeSession>[] = [];
  __setSessionFactoryForTests(async () => {
    const s = fakeSession(sessions.length + 1, disposed);
    const realSet = s.setModel.bind(s);
    s.setModel = async function (m: any) {
      if (m.id === "default") throw new Error("restore boom");
      return realSet(m);
    };
    sessions.push(s);
    return s as any;
  });
  const a = await executeTask("b1", config, undefined, "run-rf2", "rf2", { model: "m/opus" });
  assert.equal(a.success, true, "the task itself still succeeds");
  assert.deepEqual(disposed, [1], "the stuck session is disposed");
  assert.equal(__slotKeysForTests().includes("run:run-rf2"), false, "no later step is waiting, so the slot is gone");
  const b = await executeTask("b2", config, undefined, "run-rf2", "rf3");
  assert.equal(sessions.length, 2, "next step of the run created a new session");
  assert.equal(sessions[1]!.model.id, "default", "on the knight default");
  assert.deepEqual(sessions[1]!.messages.map((m) => m.content), ["b2", "done: b2"]);
  assert.equal(b.model, "x/y");
  __setTaskModelResolverForTests(null);
  __setSessionFactoryForTests(null);
});

test("executeTask: a stale session is disposed once when reading the result throws before the structured read", async () => {
  setup();
  __setTaskModelResolverForTests(async (m) => ({ model: { id: m } as any }));
  const disposed: number[] = [];
  __setSessionFactoryForTests(async () => {
    const s = fakeSession(1, disposed);
    s.setModel = async function (m: any) {
      if (m.id === "default") throw new Error("restore boom");
      this.model = m;
    };
    // Call 1 is the pre-task snapshot, call 2 the post-task diff: the read after the lock is released.
    let calls = 0;
    const realStats = s.getSessionStats;
    s.getSessionStats = () => {
      if (++calls === 2) throw new Error("stats boom");
      return realStats();
    };
    return s as any;
  });
  await assert.rejects(executeTask("c2", config, undefined, "run-rf5", "rf5", { model: "m/opus" }), /stats boom/);
  assert.deepEqual(disposed, [1], "disposed exactly once after the throw");
  assert.equal(__slotKeysForTests().includes("run:run-rf5"), false, "the slot is gone");
  __setTaskModelResolverForTests(null);
  __setSessionFactoryForTests(null);
});

test("executeTask: a stale session is disposed exactly once even when reading the task's messages throws", async () => {
  setup();
  __setTaskModelResolverForTests(async (m) => ({ model: { id: m } as any }));
  const disposed: number[] = [];
  __setSessionFactoryForTests(async () => {
    const s = fakeSession(1, disposed);
    s.setModel = async function (m: any) {
      if (m.id === "default") throw new Error("restore boom");
      this.model = m;
    };
    const realPrompt = s.prompt;
    s.prompt = async (t: string) => {
      await realPrompt(t);
      // Only the structured-result read after the prompt uses slice(); make it throw.
      (s.messages as unknown as { slice: unknown }).slice = () => { throw new Error("read boom"); };
    };
    return s as any;
  });
  await assert.rejects(executeTask("c1", config, undefined, "run-rf4", "rf4", { model: "m/opus" }), /read boom/);
  assert.deepEqual(disposed, [1], "disposed once, not skipped and not twice");
  __setTaskModelResolverForTests(null);
  __setSessionFactoryForTests(null);
});

test("executeTask: TaskResult.model reports the resolved provider/id, not the requested alias", async () => {
  setup();
  __setTaskModelResolverForTests(async () => ({ model: { provider: "anthropic", id: "claude-opus-4-5-20251101" } as any }));
  const r = await executeTask("t", config, undefined, "run-alias", "al1", { model: "opus" });
  assert.equal(r.model, "anthropic/claude-opus-4-5-20251101");
  __setTaskModelResolverForTests(null);
  __setSessionFactoryForTests(null);
});

function scriptedSession(id: number, scripts: Array<(m: any[]) => void>) {
  const s = fakeSession(id, []) as any;
  s.messages = [] as any[];
  s.getSessionStats = () => ({ sessionId: `s${id}`, totalMessages: s.messages.length, cost: 0, toolCalls: 0, tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } });
  s.getLastAssistantText = () => undefined;
  s.prompt = async () => scripts.shift()!(s.messages);
  return s;
}
const say = (text: string) => (m: any[]) => m.push({ role: "assistant", content: [{ type: "text", text }], stopReason: "stop" });
const fail = (m: any[]) => m.push({ role: "assistant", content: [], stopReason: "error", errorMessage: "boom" });

test("executeTask: a chain step with no text of its own does not publish the previous step's text", async () => {
  __setSessionFactoryForTests(async () => scriptedSession(1, [say("one"), fail]));
  const r1 = await executeTask("s1", config, undefined, "run-leak");
  const r2 = await executeTask("s2", config, undefined, "run-leak");
  assert.equal(r1.result, "one");
  assert.equal(r1.success, true);
  assert.equal(r2.success, false);
  assert.equal(r2.result, "LLM call failed: boom");
  __setSessionFactoryForTests(null);
});

test("executeTask: two normal steps each return their own text", async () => {
  __setSessionFactoryForTests(async () => scriptedSession(1, [say("one"), say("two")]));
  assert.equal((await executeTask("s1", config, undefined, "run-ok")).result, "one");
  assert.equal((await executeTask("s2", config, undefined, "run-ok")).result, "two");
  __setSessionFactoryForTests(null);
});

test("executeTask: ABORTED_TASK_IS_FAILURE turns an errored task with narration into a failure", async () => {
  const script = (m: any[]) => { say("partial")(m); fail(m); };
  __setSessionFactoryForTests(async () => scriptedSession(1, [script, script]));
  const off = await executeTask("a", config);
  assert.equal(off.success, true);
  assert.equal(off.result, "partial");
  process.env.ABORTED_TASK_IS_FAILURE = "true";
  try {
    const on = await executeTask("b", config);
    assert.equal(on.success, false);
    assert.equal(on.result, "LLM call failed: boom. Partial output: partial");
  } finally {
    delete process.env.ABORTED_TASK_IS_FAILURE;
    __setSessionFactoryForTests(null);
  }
});

test("executeTask: a step whose auto-compaction shrinks the messages still succeeds with its answer", async () => {
  const s = scriptedSession(1, [say("one")]) as any;
  for (let i = 0; i < 20; i++) s.messages.push({ role: "user", content: `old ${i}` });
  s.prompt = async () => {
    // compaction replaces the array with a summary plus a few recent messages
    s.messages = [{ role: "user", content: "summary" }, { role: "user", content: "recent" }];
    s.messages.push({ role: "assistant", content: [{ type: "text", text: "final" }], stopReason: "stop" });
  };
  __setSessionFactoryForTests(async () => s);
  const r = await executeTask("s", config, undefined, "run-compact");
  assert.equal(r.success, true);
  assert.equal(r.result, "final");
  __setSessionFactoryForTests(null);
});

test("executeTask: a rejecting session.abort() on the abort signal is not an unhandled rejection", async () => {
  const unhandled: unknown[] = [];
  const onUnhandled = (e: unknown) => void unhandled.push(e);
  process.on("unhandledRejection", onUnhandled);
  let abortCalls = 0;
  __setSessionFactoryForTests(async () => {
    const s: any = fakeSession(1, []);
    s.abort = async () => {
      abortCalls++;
      throw new Error("session disposed");
    };
    s.prompt = async (t: string) => {
      s.messages.push({ role: "user", content: t });
      ac.abort();
      for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r));
      s.messages.push({ role: "assistant", content: "done" });
    };
    return s;
  });
  const ac = new AbortController();
  try {
    await executeTask("x", config, ac.signal);
    for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r));
  } finally {
    process.off("unhandledRejection", onUnhandled);
    __setSessionFactoryForTests(null);
  }
  assert.equal(abortCalls, 1);
  assert.deepEqual(unhandled, []);
});

test("executeTask: per-task effort sets the thinking level for that task, then restores it", async () => {
  const { created } = setup();
  __setSessionFactoryForTests(async () => {
    const s = fakeSession(created.length + 1, []) as any;
    s.thinkingLevel = "off";
    s.levels = [] as string[];
    s.setThinkingLevel = function (l: string) { this.levels.push(l); this.thinkingLevel = l; };
    const prompt = s.prompt;
    s.prompt = async function (t: string) { this.during = this.thinkingLevel; return prompt(t); };
    created.push(s);
    return s;
  });
  await executeTask("t", config, undefined, "run-e", "te1", { effort: "high" });
  const s = created.at(-1) as any;
  assert.equal(s.during, "high");
  assert.deepEqual(s.levels, ["high", "off"]);
  await executeTask("t2", config, undefined, "run-e", "te2");
  assert.equal(s.during, "off");
  assert.deepEqual(s.levels, ["high", "off"]);
  __setSessionFactoryForTests(null);
});

// ── KNIGHT_SESSION_MODE (core's session-mode contract, shared with claude-knight) ──

const withMode = (mode: "run" | "fresh" | undefined) => ({ ...config, ...(mode ? { sessionMode: mode } : {}) }) as KnightConfig;

for (const c of SESSION_MODE_CASES) {
  test(`session mode contract: ${c.name}`, async () => {
    const { created } = setup();
    const cfg = withMode(c.mode);
    await executeTask("first", cfg, undefined, c.runIds[0], "c1");
    await executeTask("second", cfg, undefined, c.runIds[1], "c2");
    assert.equal(created.length, c.shared ? 1 : 2);
    const last = created.at(-1)!.messages.map((m) => m.content);
    assert.equal(last.includes("first"), c.shared, "the second task sees the first one's messages only when shared");
    __setSessionFactoryForTests(null);
  });
}

test("session mode contract: pi-knight refuses an unknown KNIGHT_SESSION_MODE", () => {
  const env = { KNIGHT_NAME: "k", SUBSCRIBE_TOPICS: "a.b" };
  assert.equal(loadConfig(env).sessionMode, "run");
  assert.equal(loadConfig({ ...env, KNIGHT_SESSION_MODE: "Fresh" }).sessionMode, "fresh");
  for (const v of INVALID_SESSION_MODES) assert.throws(() => loadConfig({ ...env, KNIGHT_SESSION_MODE: v }), /KNIGHT_SESSION_MODE/);
});

test("fresh mode: parallel steps of one run serialise, so neither removes the other's workspace", async () => {
  const log: string[] = [];
  const { created, cwds } = slowSetup(log);
  const cfg = withMode("fresh");
  await Promise.all([
    executeTask("p1", cfg, undefined, "run-par", "t1"),
    executeTask("p2", cfg, undefined, "run-par", "t2"),
  ]);
  // slowSetup asserts the workspace exists while each step prompts.
  assert.deepEqual(log, ["start p1", "end p1", "start p2", "end p2"]);
  assert.equal(created.length, 2);
  assert.equal(cwds[0], cwds[1], "both steps use the run's workspace");
  assert.ok(!existsSync(cwds[0]!));
  // Different runs still overlap.
  log.length = 0;
  await Promise.all([executeTask("x", cfg, undefined, "run-x", "t3"), executeTask("y", cfg, undefined, "run-y", "t4")]);
  assert.deepEqual(log.slice(0, 2).sort(), ["start x", "start y"]);
  __setSessionFactoryForTests(null);
});

test("fresh mode: findSession by runId returns the run's most recent live session", async () => {
  const { created } = setup();
  const cfg = withMode("fresh");
  await executeTask("one", cfg, undefined, "run-f", "f1");
  await executeTask("other", cfg, undefined, "run-g", "g1");
  await executeTask("two", cfg, undefined, "run-f", "f2");
  assert.equal(findSession({ runId: "run-f" }), created[2] as any);
  assert.equal(findSession({ runId: "run-g" }), created[1] as any);
  assert.equal(findSession({ runId: "f1" }), created[0] as any, "a step's own task id still finds its session");
  assert.equal(findSession({ runId: "nope" }), null);
  __setSessionFactoryForTests(null);
});

test("fresh mode: finished sessions stay bounded by the slot cap and are disposed", async () => {
  const { created, disposed } = setup();
  const cfg = withMode("fresh");
  for (let i = 0; i < 12; i++) await executeTask(`s${i}`, cfg, undefined, "run-cap", `cap${i}`);
  assert.equal(created.length, 12);
  assert.equal(__slotKeysForTests().length, 8, "the cap (MIN_SESSIONS) holds");
  assert.deepEqual(disposed, [1, 2, 3, 4], "the oldest idle sessions are disposed");
  __setSessionFactoryForTests(null);
});
