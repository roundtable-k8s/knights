/**
 * The session-mode contract: the cases both runtimes must get right for KNIGHT_SESSION_MODE.
 * Each runtime's tests run two tasks per case and assert whether the second one continued the
 * first one's session, so a runtime that drifts from the other fails CI.
 */
import type { SessionMode } from "./config.js";

export interface SessionModeCase {
  name: string;
  /** KNIGHT_SESSION_MODE for the case; undefined means unset. */
  mode: SessionMode | undefined;
  /** The runId of each of the two tasks (undefined: a run-less task). */
  runIds: readonly [string | undefined, string | undefined];
  /** Whether the second task continues the first task's session. */
  shared: boolean;
}

export const SESSION_MODE_CASES: readonly SessionModeCase[] = [
  { name: "unset: two tasks of one run share a session", mode: undefined, runIds: ["run-1", "run-1"], shared: true },
  { name: "run: two tasks of one run share a session", mode: "run", runIds: ["run-1", "run-1"], shared: true },
  { name: "fresh: two tasks of one run get their own sessions", mode: "fresh", runIds: ["run-1", "run-1"], shared: false },
  { name: "run: tasks of different runs do not share", mode: "run", runIds: ["run-1", "run-2"], shared: false },
  { name: "run: a task without a runId is always fresh", mode: "run", runIds: [undefined, undefined], shared: false },
  { name: "fresh: a task without a runId is always fresh", mode: "fresh", runIds: [undefined, undefined], shared: false },
];

/** Values KNIGHT_SESSION_MODE must refuse at start-up. */
export const INVALID_SESSION_MODES: readonly string[] = ["session", "fresh-ish", "per-task"];
