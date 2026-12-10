import { taskResultFields, transientFailure, type ParsedTask, type TaskResult as ResultPayload } from "@roundtable/knight-core";
import type { TaskResult } from "./knight.js";
import { refusalCode } from "./result-extraction.js";

/** TaskResult for a task that threw out of executeTask, so it publishes the same shape as an in-band failure. */
export function failedTaskResult(errMsg: string, model: string): TaskResult {
  const refused = refusalCode(errMsg);
  const transient = refused ? undefined : transientFailure(errMsg);
  return {
    result: `Task failed: ${errMsg}`,
    success: false,
    error: errMsg,
    cost: 0,
    tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    model,
    toolCalls: 0,
    turns: 0,
    ...(refused ? { refused } : {}),
    ...(transient ? { transient } : {}),
  };
}

/**
 * Build the NATS task-result payload from an executeTask result. Optional fields
 * (error, prs, verdict, refused) are only present when set, so the published shape
 * stays additive. Pure so tests can assert nothing is dropped on the way out (#79).
 */
export function buildResultPayload(
  result: TaskResult,
  meta: { taskId: string; knight: string; durationMs: number; timestamp?: string; parsed?: ParsedTask },
): ResultPayload {
  return {
    task_id: meta.taskId,
    knight: meta.knight,
    success: result.success,
    result: result.result,
    ...(result.error ? { error: result.error } : {}),
    duration_ms: meta.durationMs,
    cost: result.cost,
    ...(result.billing ? { billing: result.billing } : {}),
    tokens: result.tokens,
    model: result.model,
    tool_calls: result.toolCalls,
    turns: result.turns,
    runtime: "pi-knight",
    ...(result.prs ? { prs: result.prs } : {}),
    ...(result.verdict ? { verdict: result.verdict } : {}),
    ...(result.artifacts?.length ? { artifacts: result.artifacts } : {}),
    ...(result.refused ? { refused: result.refused } : {}),
    ...(result.transient ? result.transient : {}),
    ...taskResultFields(meta.parsed, result.success),
    timestamp: meta.timestamp ?? new Date().toISOString(),
  };
}
