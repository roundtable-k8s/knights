import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, lutimesSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Writable } from "node:stream";
import { setLogStream } from "../src/logger.js";
import { holdScratchPath, pruneScratch, scratchMaxAgeMs, scratchRoot, startScratchPruner } from "../src/scratch.js";

const DAY = 24 * 3600 * 1000;
function age(p: string, ms: number): void {
  const t = new Date(Date.now() - ms);
  utimesSync(p, t, t);
}
function fixture() {
  const base = mkdtempSync(join(tmpdir(), "ck-scratch-"));
  const root = join(base, "scratch");
  mkdirSync(root);
  return { base, root };
}

test("prune removes old entries, keeps fresh ones, counts bytes", async () => {
  const { base, root } = fixture();
  mkdirSync(join(root, "old"));
  writeFileSync(join(root, "old", "f"), "12345");
  age(join(root, "old"), 2 * DAY);
  writeFileSync(join(root, "oldfile"), "abc");
  age(join(root, "oldfile"), 2 * DAY);
  mkdirSync(join(root, "fresh"));
  const r = await pruneScratch(root, DAY);
  assert.equal(r.entries, 2);
  assert.equal(r.bytes >= 8, true);
  assert.equal(existsSync(join(root, "old")), false);
  assert.equal(existsSync(join(root, "oldfile")), false);
  assert.equal(existsSync(join(root, "fresh")), true);
  rmSync(base, { recursive: true, force: true });
});

test("prune keeps a running task's directory", async () => {
  const { base, root } = fixture();
  mkdirSync(join(root, "active", "sub"), { recursive: true });
  age(join(root, "active"), 3 * DAY);
  const release = holdScratchPath(join(root, "active", "sub"));
  await pruneScratch(root, DAY);
  assert.equal(existsSync(join(root, "active")), true);
  release();
  await pruneScratch(root, DAY);
  assert.equal(existsSync(join(root, "active")), false);
  rmSync(base, { recursive: true, force: true });
});

test("prune never follows a symlink out of the root", async () => {
  const { base, root } = fixture();
  const outside = join(base, "outside");
  mkdirSync(outside);
  writeFileSync(join(outside, "keep"), "x");
  mkdirSync(join(root, "d"));
  symlinkSync(outside, join(root, "d", "link"));
  symlinkSync(outside, join(root, "toplink"));
  age(join(root, "d"), 3 * DAY);
  const t = new Date(Date.now() - 3 * DAY);
  lutimesSync(join(root, "toplink"), t, t);
  const r = await pruneScratch(root, DAY);
  assert.equal(r.entries, 2);
  assert.equal(existsSync(join(outside, "keep")), true);
  assert.equal(existsSync(join(root, "toplink")), false);
  rmSync(base, { recursive: true, force: true });
});

test("0 disables pruning", async () => {
  const { base, root } = fixture();
  mkdirSync(join(root, "old"));
  age(join(root, "old"), 9 * DAY);
  assert.equal(scratchMaxAgeMs({ KNIGHT_SCRATCH_MAX_AGE_HOURS: "0" }), 0);
  assert.equal((await pruneScratch(root, 0)).entries, 0);
  const p = startScratchPruner({ KNIGHT_SCRATCH_DIR: root, KNIGHT_SCRATCH_MAX_AGE_HOURS: "0" });
  assert.equal((await p.initial).entries, 0);
  assert.equal(existsSync(join(root, "old")), true);
  rmSync(base, { recursive: true, force: true });
});

test("pruner removes old entries at start-up", async () => {
  const { base, root } = fixture();
  mkdirSync(join(root, "old"));
  age(join(root, "old"), 2 * DAY);
  const p = startScratchPruner({ KNIGHT_SCRATCH_DIR: root });
  assert.equal((await p.initial).entries, 1);
  p.stop();
  rmSync(base, { recursive: true, force: true });
});

test("scratchRoot defaults, honours TMPDIR under the data dir, refuses the data root", () => {
  assert.equal(scratchRoot({}), "/data/scratch");
  assert.equal(scratchRoot({ KNIGHT_DATA_DIR: "/d", TMPDIR: "/d/tmp" }), "/d/tmp");
  assert.equal(scratchRoot({ KNIGHT_DATA_DIR: "/d", TMPDIR: "/tmp" }), "/d/scratch");
  assert.equal(scratchRoot({ KNIGHT_DATA_DIR: "/d", KNIGHT_SCRATCH_DIR: "/d" }), null);
  assert.equal(scratchRoot({ KNIGHT_SCRATCH_DIR: "/" }), null);
  assert.equal(scratchMaxAgeMs({}), DAY);
  assert.equal(scratchMaxAgeMs({ KNIGHT_SCRATCH_MAX_AGE_HOURS: "x" }), DAY);
});

test("scratchRoot refuses a root that is or contains the work, sessions or memory directory", () => {
  const d = { KNIGHT_DATA_DIR: "/d" };
  assert.equal(scratchRoot({ ...d, KNIGHT_SCRATCH_DIR: "/d/work" }), null);
  assert.equal(scratchRoot({ ...d, KNIGHT_SCRATCH_DIR: "/d/sessions" }), null);
  assert.equal(scratchRoot({ ...d, KNIGHT_SCRATCH_DIR: "/d/memory" }), null);
  assert.equal(scratchRoot({ ...d, KNIGHT_SCRATCH_DIR: "/d/session-notes" }), null);
  assert.equal(scratchRoot({ ...d, KNIGHT_SCRATCH_DIR: "/d" }), null);
  assert.equal(scratchRoot({ ...d, KNIGHT_SCRATCH_DIR: "/" }), null);
  // an ancestor of a protected directory, even one outside the data root
  assert.equal(scratchRoot({ ...d, KNIGHT_WORK_ROOT: "/d/deep/work", KNIGHT_SCRATCH_DIR: "/d/deep" }), null);
  assert.equal(scratchRoot({ ...d, KNIGHT_SCRATCH_DIR: "/m" }), "/m");
  assert.equal(scratchRoot({ ...d, KNIGHT_SCRATCH_DIR: "/m", KNIGHT_MEMORY_DIR: "/m" }), null);
  assert.equal(scratchRoot({ ...d, KNIGHT_SCRATCH_DIR: "/m/x", KNIGHT_MEMORY_DIR: "/m" }), "/m/x");
  // explicit overrides of the protected dirs
  assert.equal(scratchRoot({ ...d, KNIGHT_WORK_ROOT: "/w", KNIGHT_SCRATCH_DIR: "/w" }), null);
  assert.equal(scratchRoot({ ...d, KNIGHT_SESSIONS_ROOT: "/s", KNIGHT_SCRATCH_DIR: "/s" }), null);
  assert.equal(scratchRoot({ ...d, KNIGHT_WORK_ROOT: "/w", KNIGHT_SCRATCH_DIR: "/d/work" }), "/d/work");
  // a root inside the work root (a task's temp dir) is allowed
  assert.equal(scratchRoot({ ...d, KNIGHT_SCRATCH_DIR: "/d/work/task/.tmp" }), "/d/work/task/.tmp");
});

test("scratchRoot falls back to <data>/scratch when TMPDIR is a protected directory", () => {
  assert.equal(scratchRoot({ KNIGHT_DATA_DIR: "/d", TMPDIR: "/d/work" }), "/d/scratch");
  assert.equal(scratchRoot({ KNIGHT_DATA_DIR: "/d", TMPDIR: "/d/sessions" }), "/d/scratch");
  assert.equal(scratchRoot({ KNIGHT_DATA_DIR: "/d", TMPDIR: "/d/memory" }), "/d/scratch");
  assert.equal(scratchRoot({ KNIGHT_DATA_DIR: "/d", TMPDIR: "/d/work/task/.tmp" }), "/d/work/task/.tmp");
  assert.equal(scratchRoot({ KNIGHT_DATA_DIR: "/d", TMPDIR: "/d/work", KNIGHT_SCRATCH_DIR: "/d/work" }), null);
});

test("scratchRoot defaults keep /data/scratch and /data/tmp", () => {
  assert.equal(scratchRoot({}), "/data/scratch");
  assert.equal(scratchRoot({ TMPDIR: "/data/tmp" }), "/data/tmp");
  assert.equal(scratchRoot({ TMPDIR: "/data/work" }), "/data/scratch");
});

test("disabled log line names the refused root", async () => {
  const lines: string[] = [];
  setLogStream(new Writable({ write(c, _e, cb) { lines.push(String(c)); cb(); } }));
  try {
    const p = startScratchPruner({ KNIGHT_DATA_DIR: "/d", KNIGHT_SCRATCH_DIR: "/d/sessions" });
    await p.initial;
    const entry = lines.map((l) => JSON.parse(l)).find((e) => e.msg === "Scratch pruning disabled");
    assert.equal(entry.root, null);
    assert.equal(entry.refusedRoot, "/d/sessions");
  } finally {
    setLogStream(process.stdout);
  }
});
