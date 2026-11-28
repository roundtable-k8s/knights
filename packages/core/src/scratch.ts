import { lstat, readdir } from "node:fs/promises";
import { isAbsolute, join, resolve, sep } from "node:path";
import { forceRemoveTree } from "./workdirs.js";
import { log } from "./logger.js";

const HOUR_MS = 3600 * 1000;
const DEFAULT_MAX_AGE_HOURS = 24;

/**
 * Scratch root: KNIGHT_SCRATCH_DIR, else TMPDIR when it lives under the data root,
 * else <KNIGHT_DATA_DIR|/data>/scratch. The data root itself and "/" are refused
 * (returns null), so a misconfigured TMPDIR can never make pruning reach real data.
 */
export function scratchRoot(env: NodeJS.ProcessEnv = process.env): string | null {
  const dataDir = resolve(env["KNIGHT_DATA_DIR"] || "/data");
  const tmp = env["TMPDIR"] ? resolve(env["TMPDIR"]) : "";
  const root = resolve(env["KNIGHT_SCRATCH_DIR"] || (tmp.startsWith(dataDir + sep) ? tmp : join(dataDir, "scratch")));
  if (!isAbsolute(root) || root === sep || root === dataDir) return null;
  return root;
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
    log.info("Scratch pruning disabled", { root, maxAgeHours: maxAgeMs / HOUR_MS });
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
