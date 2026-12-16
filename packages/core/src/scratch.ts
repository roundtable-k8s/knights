import { lstat, readdir } from "node:fs/promises";
import { isAbsolute, join, resolve, sep } from "node:path";
import { forceRemoveTree } from "./workdirs.js";
import { log } from "./logger.js";

const HOUR_MS = 3600 * 1000;
const DEFAULT_MAX_AGE_HOURS = 24;

/**
 * Directories that hold real data and must never be pruned: the work root, the sessions
 * root, the memory directory (KNIGHT_MEMORY_DIR and <data>/memory) and <data>/session-notes.
 */
function protectedDirs(env: NodeJS.ProcessEnv, dataDir: string): string[] {
  const dirs = [
    env["KNIGHT_WORK_ROOT"] || join(dataDir, "work"),
    env["KNIGHT_SESSIONS_ROOT"] || join(dataDir, "sessions"),
    join(dataDir, "memory"),
    join(dataDir, "session-notes"),
  ];
  if (env["KNIGHT_MEMORY_DIR"]) dirs.push(env["KNIGHT_MEMORY_DIR"]);
  return dirs.map((d) => resolve(d));
}

/**
 * A root is refused when it is "/", the data root, or equal to or an ancestor of a protected
 * directory. A root inside a protected directory (for example <work>/<task>/.tmp) is allowed.
 */
function isSafeRoot(root: string, dataDir: string, env: NodeJS.ProcessEnv): boolean {
  if (!isAbsolute(root) || root === sep || root === dataDir) return false;
  return !protectedDirs(env, dataDir).some((p) => p === root || p.startsWith(root + sep));
}

/**
 * Scratch root: KNIGHT_SCRATCH_DIR, else TMPDIR when it lives under the data root and is safe,
 * else <KNIGHT_DATA_DIR|/data>/scratch. Returns null (pruning disabled) when the chosen root is
 * "/", the data root, or equal to or an ancestor of the work, sessions or memory directories.
 * An unsafe TMPDIR falls back to <data>/scratch; an unsafe KNIGHT_SCRATCH_DIR disables pruning.
 */
export function scratchRoot(env: NodeJS.ProcessEnv = process.env): string | null {
  const dataDir = resolve(env["KNIGHT_DATA_DIR"] || "/data");
  const explicit = env["KNIGHT_SCRATCH_DIR"];
  if (explicit) {
    const root = resolve(explicit);
    return isSafeRoot(root, dataDir, env) ? root : null;
  }
  const tmp = env["TMPDIR"] ? resolve(env["TMPDIR"]) : "";
  if (tmp.startsWith(dataDir + sep) && isSafeRoot(tmp, dataDir, env)) return tmp;
  const fallback = join(dataDir, "scratch");
  return isSafeRoot(fallback, dataDir, env) ? fallback : null;
}

/** KNIGHT_SCRATCH_MAX_AGE_HOURS in ms; default 24 h, 0 disables (returns 0), invalid falls back to the default. */
export function scratchMaxAgeMs(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env["KNIGHT_SCRATCH_MAX_AGE_HOURS"];
  if (raw === undefined || raw.trim() === "") return DEFAULT_MAX_AGE_HOURS * HOUR_MS;
  const h = Number(raw);
  return Number.isFinite(h) && h >= 0 ? h * HOUR_MS : DEFAULT_MAX_AGE_HOURS * HOUR_MS;
}

const activePaths = new Set<string>();

/** Mark a path under the scratch root as owned by a running task; the prune skips it. Returns the release. */
export function holdScratchPath(path: string): () => void {
  const p = resolve(path);
  activePaths.add(p);
  return () => void activePaths.delete(p);
}

function isHeld(entry: string): boolean {
  for (const p of activePaths) if (p === entry || p.startsWith(entry + sep)) return true;
  return false;
}

export interface PruneResult {
  entries: number;
  bytes: number;
}

async function sizeOf(path: string): Promise<number> {
  let st;
  try {
    st = await lstat(path);
  } catch {
    return 0;
  }
  if (!st.isDirectory()) return st.size;
  let total = 0;
  let names: string[] = [];
  try {
    names = await readdir(path);
  } catch {
    /* unreadable: count what we can */
  }
  for (const n of names) total += await sizeOf(join(path, n));
  return total;
}

/**
 * Remove entries directly under `root` whose mtime is older than maxAgeMs and that no
 * running task holds. Symlinks are unlinked, never followed; nothing outside `root` is touched.
 * maxAgeMs <= 0 disables pruning.
 */
export async function pruneScratch(root: string, maxAgeMs: number, now = Date.now()): Promise<PruneResult> {
  const result: PruneResult = { entries: 0, bytes: 0 };
  if (!(maxAgeMs > 0)) return result;
  let names: string[];
  try {
    names = await readdir(root);
  } catch {
    return result;
  }
  for (const name of names) {
    const entry = join(root, name);
    if (isHeld(entry)) continue;
    try {
      const st = await lstat(entry);
      if (now - st.mtimeMs < maxAgeMs) continue;
      const bytes = await sizeOf(entry);
      await forceRemoveTree(entry);
      result.entries++;
      result.bytes += bytes;
    } catch (e) {
      log.warn("Could not prune scratch entry", { entry, error: String(e) });
    }
  }
  return result;
}

export interface ScratchPruner {
  /** Resolves when the start-up prune has finished (never rejects). */
  initial: Promise<PruneResult>;
  stop: () => void;
}

/** Prune the scratch root now and then hourly. Logs one line per prune; no-op when disabled. */
export function startScratchPruner(env: NodeJS.ProcessEnv = process.env, onPrune?: (r: PruneResult) => void): ScratchPruner {
  const root = scratchRoot(env);
  const maxAgeMs = scratchMaxAgeMs(env);
  const empty: PruneResult = { entries: 0, bytes: 0 };
  if (!root || maxAgeMs <= 0) {
    const requested = env["KNIGHT_SCRATCH_DIR"] || env["TMPDIR"] || undefined;
    log.info("Scratch pruning disabled", { root, ...(root ? {} : { refusedRoot: requested }), maxAgeHours: maxAgeMs / HOUR_MS });
    return { initial: Promise.resolve(empty), stop: () => {} };
  }
  let running = false;
  const run = async (): Promise<PruneResult> => {
    if (running) return empty;
    running = true;
    try {
      const r = await pruneScratch(root, maxAgeMs);
      log.info("Pruned scratch", { root, entries: r.entries, bytes: r.bytes, maxAgeHours: maxAgeMs / HOUR_MS });
      onPrune?.(r);
      return r;
    } catch (e) {
      log.warn("Scratch prune failed", { root, error: String(e) });
      return empty;
    } finally {
      running = false;
    }
  };
  const initial = run();
  const timer = setInterval(() => void run(), HOUR_MS);
  timer.unref();
  return { initial, stop: () => clearInterval(timer) };
}
