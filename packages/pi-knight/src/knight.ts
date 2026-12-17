import { existsSync } from "node:fs";
import { mkdir, rm } from "node:fs/promises";
import { createHash, randomUUID } from "node:crypto";
import { join } from "node:path";
import {
  createAgentSession,
  DefaultResourceLoader,
  type AgentSession,
} from "@earendil-works/pi-coding-agent";
import { isLocalModel, resolveModel, createTrustedSettingsManager, type ResolvedModel } from "./model.js";
import { dataPaths, type KnightConfig } from "./config.js";
import { clampEffortForModel } from "./reasoning-effort.js";
import { sessionMessages } from "./runtime-metrics.js";
import { SessionSpans } from "./spans.js";
import { forceRemoveTree, type Effort, log, memoryPromptSection, resolveMemoryPaths, vaultPromptLine, type Subscribable, type TaskActivity } from "@roundtable/knight-core";
import { getNatsTools, setKnightName, setNatsPrefix } from "./tools/nats.js";
import { subagentTools, setParentModel } from "./tools/subagent.js";
import { browserTools } from "./tools/browser.js";
import { mcpExtension } from "./mcp.js";
import { toolHooksExtension } from "./hooks.js";
import { setupCompactionHook, updateSessionNotes } from "./memory.js";
import { pruneSessionFiles, pruneWarning } from "./sessions.js";
import { transientFailure, type ArtifactRef, type PRRef, type TransientFailure, type Verdict } from "@roundtable/knight-core";
import { describeAbortedTask, describeSessionEnd, taskStartIndex, LOCAL_NO_TOOL_CALLS_REASON, TOOL_CALLS_AS_TEXT_REASON, isDeliverableAssistantText, describeSessionFailure, extractStructured, getBestAssistantResult, refusalCode, resolveTaskOutcome, summarizeSessionTail, type Structured } from "./result-extraction.js";


export interface TaskResult {
  result: string;
  /** False when the agent produced no deliverable output — the result is an error
   *  message, not a real answer. Lets consumers see the failure honestly. (#31) */
  success: boolean;
  /** Populated when success is false. */
  error?: string;
  cost: number;
  /** `local` when the model runs on an operator-supplied endpoint (cost is then 0). */
  billing?: "local";
  tokens: { input: number; output: number; cacheRead: number; cacheWrite: number };
  model: string;
  toolCalls: number;
  /** Agent turns (assistant messages) this task produced. */
  turns: number;
  /** Pull requests this task opened or updated (omitted when none). */
  prs?: PRRef[];
  /** Review verdict from a final "Verdict:" line (omitted when none). */
  verdict?: Verdict;
  /** What the task produced, from a final fenced `artifacts` block (omitted when none). */
  artifacts?: ArtifactRef[];
  /** Machine-readable refusal reason (omitted unless the provider refused the
   *  task for affordability, e.g. OpenRouter 402 "more credits, or fewer
   *  max_tokens") so the pipeline can defer instead of escalating. (#79) */
  refused?: "credits";
  /** Set when the final failure was a transient provider error (HTTP 529/5xx,
   *  connection reset or timeout), so the dispatcher can retry later. */
  transient?: TransientFailure;
}

/**
 * One live session per chain run (key `run:<runId>`), each with its own lock: steps of
 * one run stay serialised on one shared session, sessions of different runs execute
 * concurrently. A run-less task gets its own fresh session (`task:<taskId>`) so
 * unrelated tasks never share context (#53). Nothing is resumed from PVC history at
 * startup: createAgentSession is given no sessionManager, so pi creates a new file.
 *
 * With KNIGHT_SESSION_MODE=fresh every task gets its own `task:<taskId>` slot, even with a
 * runId; the slot keeps the runId so findSession can still target the run. Steps of one run
 * stay serialised by a per-run lock (runLocks), because they share the run's workspace.
 *
 * The map is in LRU order and capped; only idle sessions are evicted (and disposed).
 */
interface SessionSlot {
  key: string;
  runId?: string;
  session: AgentSession | null;
  /** Tail of this session's prompt queue. */
  lock: Promise<void>;
  /** Tasks holding or waiting for the lock — a busy slot is never evicted. */
  pending: number;
}
const slots = new Map<string, SessionSlot>();
let lastActive: SessionSlot | null = null;

/**
 * Fresh mode only: tail of each run's queue. In run mode the run's slot lock already
 * serialises its steps; in fresh mode each step has its own slot, so this keeps two steps of
 * one run from using (and removing) the run's workspace at the same time.
 */
const runLocks = new Map<string, Promise<void>>();

/** Queue behind the run's earlier steps; resolves with the release function. */
async function acquireRunLock(runId: string): Promise<() => void> {
  const prev = runLocks.get(runId) ?? Promise.resolve();
  let release!: () => void;
  const mine = new Promise<void>((r) => (release = r));
  const chained = prev.then(() => mine);
  runLocks.set(runId, chained);
  await prev;
  return () => {
    release();
    if (runLocks.get(runId) === chained) runLocks.delete(runId);
  };
}

/** Where per-task workspaces live: <root>/<runId|taskId> (KNIGHT_WORK_ROOT, else <KNIGHT_DATA_DIR>/work). */
const WORK_ROOT = () => dataPaths().workRoot;
const MIN_SESSIONS = 8;

/** Get the most recently used session (or null). Used by introspect. */
export function getActiveSession(): AgentSession | null {
  return lastActive?.session ?? null;
}

/**
 * Find a live session by run id (also matches a run-less task's id) or by pi session id.
 * Used by introspect `recent`/`tree` so a request can target one run instead of "most recent".
 */
export function findSession(sel: { runId?: string; sessionId?: string }): AgentSession | null {
  // Newest first: in fresh mode a run has one slot per step, and the latest step is wanted.
  for (const slot of [...slots.values()].reverse()) {
    if (!slot.session) continue;
    if (sel.runId && (slot.runId === sel.runId || slot.key === `run:${sel.runId}` || slot.key === `task:${sel.runId}`)) return slot.session;
    if (sel.sessionId && slot.session.getSessionStats().sessionId === sel.sessionId) return slot.session;
  }
  return null;
}

/** All live sessions, for shutdown. */
export function getActiveSessions(): AgentSession[] {
  return [...slots.values()].flatMap((s) => (s.session ? [s.session] : []));
}

/** @internal test-only: keys of every slot, including ones whose session was dropped. */
export function __slotKeysForTests(): string[] {
  return [...slots.keys()];
}

/**
 * Warm up at startup (fire-and-forget): create and immediately dispose a throwaway
 * session, so the cold-start cost (observed ~79s on knights with long PVC history)
 * lands here instead of inside the first task's timeout window. Sessions are bound to
 * their task's working directory, so the warm one cannot be adopted. Failures are only logged.
 */
export function warmSession(config: KnightConfig): void {
  const cwd = join(WORK_ROOT(), ".warm");
  mkdir(cwd, { recursive: true })
    .then(() => sessionFactory(config, cwd))
    .then((s) => {
      s.dispose();
      log.info("Session pre-warmed at startup");
    })
    .catch((err) => log.warn("Session pre-warm failed — first task pays the cold start", { error: String(err) }))
    .finally(() => rm(cwd, { recursive: true, force: true }).catch(() => {}));
}

// Last retention warning logged, so a PVC that stays undeletable does not log on every run.
let lastPruneWarning: string | undefined;

/**
 * Enforce the on-disk session retention policy (fire-and-forget). Per-run sessions
 * each persist their own JSONL file, so without this the PVC grows with every chain
 * run. Live sessions' files are always kept.
 */
export function pruneOldSessions(config: KnightConfig): void {
  const keep = new Set<string>();
  for (const s of getActiveSessions()) {
    const live = s.sessionManager.getSessionFile();
    if (live) keep.add(live);
  }
  pruneSessionFiles(
    {
      maxFiles: config.sessionRetentionMaxFiles,
      maxAgeMs: config.sessionRetentionDays * 24 * 60 * 60 * 1000,
    },
    keep,
  )
    .then((result) => {
      if (result.removed.length > 0) log.info("Pruned old session files", { count: result.removed.length });
      const { next, warn } = pruneWarning(result, lastPruneWarning);
      lastPruneWarning = next;
      if (warn) log.warn(warn.message, warn.fields);
    })
    .catch((err) => log.warn("Session retention prune failed", { error: String(err) }));
}

function getSlot(key: string, runId: string | undefined, config: KnightConfig): SessionSlot {
  let slot = slots.get(key);
  if (slot) {
    slots.delete(key); // re-insert at the MRU end
  } else {
    slot = { key, runId, session: null, lock: Promise.resolve(), pending: 0 };
  }
  slots.set(key, slot);
  const cap = Math.max(MIN_SESSIONS, (config.maxConcurrentTasks ?? 1) * 4);
  for (const [k, s] of slots) {
    if (slots.size <= cap) break;
    if (s.pending > 0 || k === key) continue;
    dropSlot(s);
  }
  return slot;
}

function dropSlot(slot: SessionSlot): void {
  slots.delete(slot.key);
  if (lastActive === slot) lastActive = null;
  try {
    slot.session?.dispose();
  } catch (err) {
    log.warn("Failed to dispose session", { key: slot.key, error: String(err) });
  }
}

// Seam so tests can exercise per-task model resolution without a real ModelRuntime.
let taskModelResolver: (modelStr: string) => Promise<Pick<ResolvedModel, "model">> = (m) =>
  resolveModel(m, { strict: true });
/** @internal test-only: replace per-task model resolution. */
export function __setTaskModelResolverForTests(
  f: ((modelStr: string) => Promise<Pick<ResolvedModel, "model">>) | null,
): void {
  taskModelResolver = f ?? ((m) => resolveModel(m, { strict: true }));
}

// Seam so tests can exercise executeTask without a real model/SDK session.
let sessionFactory: (config: KnightConfig, cwd: string) => Promise<AgentSession> = (c, cwd) => createSession(c, cwd);
/** @internal test-only: replace session creation and reset module session state. */
export function __setSessionFactoryForTests(
  f: ((config: KnightConfig, cwd: string) => Promise<AgentSession>) | null,
): void {
  sessionFactory = f ?? ((c, cwd) => createSession(c, cwd));
  slots.clear();
  runLocks.clear();
  lastActive = null;
}

/** Remove a task workspace, read-only trees included; a failure is logged, never thrown. */
export async function removeWorkDir(workDir: string): Promise<void> {
  await forceRemoveTree(workDir).catch((err) => log.warn("Failed to remove task workspace", { workDir, error: String(err) }));
}

/**
 * Per-task workspace directory name, filesystem-safe. Prefixed `run-` / `task-` to mirror
 * the slot key, so a run-less taskId can never share a dir with a concurrent run's id.
 * A stable hash of the raw id is always appended: sanitising maps distinct ids onto the same
 * characters (`a/b` and `a_b`), and the suffix keeps their directories apart. Length stays
 * bounded (at most 5 + 100 + 9 characters).
 */
export function workspaceName(runId: string | undefined, taskId: string): string {
  const raw = runId || taskId;
  const safe = raw.replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 100) || "x";
  const hash = createHash("sha256").update(raw).digest("hex").slice(0, 8);
  return `${runId ? "run" : "task"}-${safe}-${hash}`;
}

async function createSession(config: KnightConfig, cwd: string): Promise<AgentSession> {
  const tStart = Date.now();
  const { model, provider, modelName, modelRuntime } = await resolveModel(config.knightModel);
  const resolveModelMs = Date.now() - tStart;

  log.info("Creating session", { provider, model: modelName, cwd });

  setKnightName(config.knightName);
  // Derive NATS prefix from results prefix (e.g. "rt-dev.results" → "rt-dev")
  setNatsPrefix(config.natsResultsPrefix.replace(/\.results$/, ""));
  setParentModel(config.knightModel);

  const thinkingLevel = clampEffortForModel(model, config.thinkingLevel ?? "off");

  // createAgentSession does not reload a caller-supplied loader: reload() is what discovers
  // skills and loads the inline tool-hook extension.
  const { dataDir } = dataPaths();
  // External MCP servers (spec.mcpServers → MCP_SERVERS_JSON): null when none are configured.
  const mcp = mcpExtension({ mcpServersJson: config.mcpServersJson, configDir: config.mcpConfigDir });
  const settingsManager = createTrustedSettingsManager(dataDir, dataDir);
  // In-memory overrides (never written to the data dir): env-driven retry cap and thinking budgets.
  settingsManager.applyOverrides({
    retry: { provider: { maxRetryDelayMs: config.maxRetryDelayMs, timeoutMs: config.modelRequestTimeoutMs } },
    ...(thinkingLevel !== "off" && {
      thinkingBudgets: {
        low: config.thinkingBudgetLow,
        medium: config.thinkingBudgetMedium,
        high: config.thinkingBudgetHigh,
      },
    }),
  });
  log.info("Retry delay cap configured", { maxRetryDelayMs: config.maxRetryDelayMs });
  const resourceLoader = new DefaultResourceLoader({
    cwd: dataDir,
    agentDir: dataDir,
    settingsManager,
    additionalSkillPaths: [config.skillsDir],
    noExtensions: true,
    noThemes: true,
    noPromptTemplates: true,
    extensionFactories: [
      { name: "knight-tool-hooks", factory: toolHooksExtension, hidden: true },
      ...(mcp ? [mcp] : []),
    ],
    systemPrompt: buildKnightPreamble(config),
  });
  await resourceLoader.reload();

  const tCreate = Date.now();
  const { session: newSession } = await createAgentSession({
    model,
    thinkingLevel,
    cwd,
    agentDir: dataDir,
    modelRuntime,
    // Explicitly trust the project dir; see model.ts.
    settingsManager,
    customTools: [
      ...getNatsTools(),
      ...subagentTools,
      ...(process.env.BROWSER_ENABLED === "true" ? browserTools : []),
    ],
    resourceLoader,
  });

  const createAgentSessionMs = Date.now() - tCreate;

  // Configure the session fully before publishing it to the module-level
  // `session` — a task arriving mid-pre-warm must never see a session whose
  // hooks aren't installed yet.

  // Install custom compaction hook — knight-specific context preservation
  setupCompactionHook(newSession, config);

  // Context reduction is handled entirely by Pi's built-in compaction (summarizes and
  // resets the prefix cleanly when context approaches the window). We deliberately do NOT
  // install a transformContext prune: truncating old messages mutates the prompt prefix and
  // busts provider prompt caching, which is the main cost lever for these persistent sessions.

  // Log active tool names at session create time so we can verify custom tools
  // are actually registered with the agent (not just in the tool registry).
  try {
    const activeToolNames = (newSession.agent.state?.tools ?? []).map((t: any) => t?.name).filter(Boolean);
    log.info("Agent active tools", {
      count: activeToolNames.length,
      names: activeToolNames,
    });
  } catch (err) {
    log.warn("Failed to introspect active tools", { error: String(err) });
  }

  // Log baseline stats (session may have prior history from PVC).
  // Phase timings answer "what eats a slow cold start" (observed 79s on a
  // knight with PVC history): createAgentSessionMs covers history load +
  // model registry; anything else shows up in the total.
  const stats = newSession.getSessionStats();
  log.info("Session created", {
    sessionId: stats.sessionId,
    priorMessages: stats.totalMessages,
    priorCost: stats.cost,
    resolveModelMs,
    createAgentSessionMs,
    totalMs: Date.now() - tStart,
  });

  return newSession;
}

function contentText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((b) => (b && typeof b === "object" && (b as any).type === "text" ? String((b as any).text ?? "") : ""))
    .join("");
}

/** Map a pi session event to the task's activity events. Exported for tests. */
export function onSessionEvent(activity: TaskActivity, e: any): void {
  switch (e?.type) {
    case "tool_execution_start":
      activity.toolStarted(String(e.toolCallId), String(e.toolName), e.args);
      break;
    case "tool_execution_end":
      activity.toolFinished(String(e.toolCallId), String(e.toolName), !!e.isError, contentText(e.result?.content), e.durationMs);
      break;
    case "message_end": {
      const m = e.message;
      if (m?.role !== "assistant") break;
      const u = m.usage;
      if (u) activity.addUsage({ input: u.input, output: u.output, cacheRead: u.cacheRead, cacheWrite: u.cacheWrite, cost: u.cost?.total });
      activity.assistantMessage(contentText(m.content));
      break;
    }
  }
}

/** `provider/id` of a session model, or the requested string when the model doesn't expose both. */
function resolvedModelName(m: { provider?: string; id?: string } | undefined, requested: string): string {
  return m?.provider && m?.id ? `${m.provider}/${m.id}` : requested;
}

/**
 * Execute a task on its run's session (see SessionSlot).
 *
 * Tasks of one chain run (same runId) are prompts on the same session and share
 * context, serialised; with KNIGHT_SESSION_MODE=fresh each gets its own session but they
 * still run one at a time. A task without a runId, or with a different one, gets its own
 * session and runs concurrently (#53) — cross-task memory lives in files on the PVC. Pi SDK auto-compacts when
 * context grows too large.
 */
export async function executeTask(
  task: string,
  config: KnightConfig,
  signal?: AbortSignal,
  runId?: string,
  taskId?: string,
  opts: { model?: string; effort?: Effort; activity?: TaskActivity; timeoutMs?: number; startedAt?: number } = {},
): Promise<TaskResult> {
  // Same runId → same session (run mode) or a new one (fresh mode), queued behind that run's
  // earlier steps either way; anything else runs on its own session, concurrently. Run-less
  // tasks never share one (#31, #53).
  const id = taskId || randomUUID();
  const startedAt = opts.startedAt ?? Date.now();
  const fresh = config.sessionMode === "fresh";
  // Fresh mode: wait for the run's earlier steps before taking a slot, so queued steps hold none.
  const releaseRun = fresh && runId ? await acquireRunLock(runId) : undefined;
  const slot = getSlot(runId && !fresh ? `run:${runId}` : `task:${id}`, runId || undefined, config);
  const prevLock = slot.lock;
  let releaseSlot!: () => void;
  slot.lock = new Promise((resolve) => { releaseSlot = resolve; });
  const releaseLock = () => {
    releaseSlot();
    releaseRun?.();
  };
  slot.pending++;
  await prevLock;

  // Resolve a per-task model override before touching the session: an unresolvable model is
  // a task error (thrown to the caller), never a silent fallback to the knight default.
  // Done after taking the run's queue position so steps of a run keep their arrival order.
  const taskModel = opts.model?.trim() || undefined;
  const modelUsed = taskModel ?? config.knightModel;
  let override: Awaited<ReturnType<typeof taskModelResolver>> | undefined;
  try {
    override = taskModel ? await taskModelResolver(taskModel) : undefined;
  } catch (err) {
    slot.pending--;
    releaseLock();
    if (!slot.session && slot.pending === 0) slots.delete(slot.key);
    throw err;
  }

  const workDir = join(WORK_ROOT(), workspaceName(runId, id));
  let sess: AgentSession;
  let created = false;
  try {
    await mkdir(workDir, { recursive: true });
    if (!slot.session) {
      slot.session = await sessionFactory(config, workDir);
      created = true;
    }
    sess = slot.session;
  } catch (err) {
    // Session creation failed. Remove the directory before releasing the lock, or a queued
    // step of this run could recreate it and have its fresh workspace deleted underneath it.
    await removeWorkDir(workDir);
    slot.pending--;
    releaseLock();
    if (!slot.session && slot.pending === 0) slots.delete(slot.key);
    throw err;
  }
  lastActive = slot;
  if (created) pruneOldSessions(config);

  // Snapshot stats before this task
  const statsBefore = sess.getSessionStats();
  const priorMessages = (sess as unknown as { messages?: unknown[] }).messages;
  const lastMessageBefore = priorMessages && priorMessages.length > 0 ? priorMessages[priorMessages.length - 1] : undefined;
  const costBefore = statsBefore.cost;
  const toolCallsBefore = statsBefore.toolCalls;
  const turnsBefore = statsBefore.assistantMessages;
  const tokensBefore = {
    input: statsBefore.tokens.input,
    output: statsBefore.tokens.output,
    cacheRead: statsBefore.tokens.cacheRead,
    cacheWrite: statsBefore.tokens.cacheWrite,
  };

  log.info("Executing task", { model: modelUsed, taskLength: task.length, runId: runId ?? null, workDir });

  // Abort handling — if signal fires, abort the session
  let abortHandler: (() => void) | undefined;
  if (signal) {
    abortHandler = () => {
      log.warn("Task aborted via signal");
      void sess.abort().catch((e) => log.warn("Session abort failed", { error: String(e) }));
    };
    signal.addEventListener("abort", abortHandler, { once: true });
  }

  // Switch this run's own session to the per-task model (we hold the slot lock), then
  // restore the knight default afterwards so later steps of the run get it back.
  const defaultModel = override ? sess.model : undefined;
  // A per-task effort sets the session's thinking level for this task only; restored below.
  const defaultThinking = opts.effort ? sess.thinkingLevel : undefined;
  let promptFailed = true;
  // Set when restoring the knight default failed: the session is stuck on the override.
  let staleSession = false;
  const disposeStale = () => {
    if (!staleSession) return;
    staleSession = false;
    try {
      sess.dispose();
    } catch (err) {
      log.warn("Failed to dispose session", { key: slot.key, error: String(err) });
    }
  };
  // The model this task actually ran on, captured before the restore swaps it back.
  let ranModel: string;
  let spans: SessionSpans | undefined;
  let unsubSpans: (() => void) | undefined;
  try {
    if (override) {
      try {
        await sess.setModel(override.model);
      } catch (err) {
        throw new Error(`Cannot use model "${taskModel}": ${err instanceof Error ? err.message : String(err)}`, { cause: err });
      }
    }
    if (opts.effort) sess.setThinkingLevel(clampEffortForModel(override?.model ?? sess.model, opts.effort));
    opts.activity?.attach(sess, (e) => onSessionEvent(opts.activity!, e));
    ranModel = resolvedModelName(override?.model ?? sess.model, modelUsed);
    // chat / execute_tool spans under the task's invoke_agent span (no-ops without an SDK).
    spans = new SessionSpans(ranModel, { knight: config.knightName, table: config.table }, undefined, () => (sess as { systemPrompt?: string }).systemPrompt, config.skillsDir, (sess as { sessionManager?: { getCwd?: () => string } }).sessionManager?.getCwd?.() ?? workDir);
    const sp = spans;
    try {
      // Typed view of the SDK session's event subscription (same shape TaskActivity.attach takes).
      unsubSpans = (sess as Subscribable<unknown>).subscribe?.((e) => {
        try {
          sp.handle(e);
        } catch (err) {
          log.debug("Span event mapping failed", { error: String(err) });
        }
      });
    } catch (err) {
      log.debug("Span subscribe failed", { error: String(err) });
    }
    await sess.prompt(task);
    promptFailed = false;
  } finally {
    opts.activity?.detach();
    try {
      unsubSpans?.();
    } catch {
      // ignore
    }
    spans?.endAll();
    if (defaultThinking !== undefined) {
      try {
        sess.setThinkingLevel(defaultThinking);
      } catch (err) {
        log.warn("Failed to restore thinking level after task", { key: slot.key, error: String(err) });
      }
    }
    if (defaultModel) {
      try {
        await sess.setModel(defaultModel);
      } catch (err) {
        // The session is stuck on the override model: later steps of the run must not reuse it.
        log.error("Failed to restore knight default model after task; dropping the run's session", { key: slot.key, error: String(err) });
        if (slot.session === sess) slot.session = null;
        if (lastActive === slot) lastActive = null;
        staleSession = true;
      }
    }
    if (signal && abortHandler) {
      signal.removeEventListener("abort", abortHandler);
    }
    // Removed after each task (a run's next step recreates it); kept on failure only with DEBUG.
    // Must finish before the lock is released, or it would delete the next step's fresh dir.
    if (!(promptFailed && process.env.DEBUG)) await removeWorkDir(workDir);
    slot.pending--;
    // Nothing left to wait for on a dropped session: free the slot now, not at LRU eviction.
    if (!slot.session && slot.pending === 0) slots.delete(slot.key);
    // Dispose right away only when the result below will not read this session.
    if (promptFailed) disposeStale();
    releaseLock();
  }

  // Everything below reads the session (stats, messages, deliverable, failure reason, structured
  // extraction). The stale session is disposed after all of it, on every exit path, including a
  // throw while reading; the dispose in the lock's finally above covers a failed prompt.
  try {
    // Diff stats to get this task's contribution. Clamp at 0: session-cumulative stats
    // are normally monotonic, but routing models (e.g. openrouter/auto) can switch the
    // underlying model between turns and report usage non-monotonically, yielding a negative
    // delta. A negative value would throw in prom-client (Counter.inc cannot decrease) and
    // crash the task in the stats layer, so we never let a per-task delta go below zero.
    const statsAfter = sess.getSessionStats();
    if (Number.isFinite(statsAfter.totalMessages)) sessionMessages.set(statsAfter.totalMessages);
    // Non-negative AND finite: routing/custom models can report missing or non-monotonic
    // usage, yielding a negative or NaN diff — either of which throws in prom-client.
    const delta = (after: number, before: number) => {
      const d = after - before;
      return Number.isFinite(d) ? Math.max(0, d) : 0;
    };
    const ranModelObj = override?.model ?? defaultModel ?? sess.model;
    const local = ranModelObj ? isLocalModel(ranModelObj) : false;
    // Local endpoints cost nothing per token whatever a catalog entry says.
    const taskCost = local ? 0 : delta(statsAfter.cost, costBefore);
    const taskToolCalls = delta(statsAfter.toolCalls, toolCallsBefore);
    const taskTurns = delta(statsAfter.assistantMessages, turnsBefore);
    const taskTokens = {
      input: delta(statsAfter.tokens.input, tokensBefore.input),
      output: delta(statsAfter.tokens.output, tokensBefore.output),
      cacheRead: delta(statsAfter.tokens.cacheRead, tokensBefore.cacheRead),
      cacheWrite: delta(statsAfter.tokens.cacheWrite, tokensBefore.cacheWrite),
    };

    // Extract the most recent real deliverable, not an intermediate tool-call payload.
    // When the agent yields nothing deliverable, report an explicit failure instead of
    // publishing a sentinel as a successful result, so consumers see the failure. (#31)
    // A silent LLM error or abort (the Pi loop records those on the final assistant
    // message and resolves prompt() normally) is surfaced as the failure reason rather
    // than being masked by the generic no-output message.
    const abortContext = { reason: signal?.reason, elapsedMs: Date.now() - startedAt, timeoutMs: opts.timeoutMs ?? config.taskTimeoutMs };
    const messagesBefore = taskStartIndex(sess, lastMessageBefore);
    let deliverable = getBestAssistantResult(sess, messagesBefore);
    // Opt-in: an aborted or errored task is a failure even when it narrated before dying.
    const abortedReason = process.env.ABORTED_TASK_IS_FAILURE === "true" && deliverable != null
      ? describeAbortedTask(sess, signal?.aborted ?? false, deliverable, messagesBefore, abortContext)
      : undefined;
    if (abortedReason) deliverable = undefined;
    // Only tool-call-shaped text and no tool actually ran: the model "called" tools in prose
    // (typical of local models whose endpoint lacks tool support, #27). Fail loudly, not
    // as a success with no work done.
    // Local models only: a hosted model that answers in prose that merely mentions
    // "tool_calls": keeps its old behaviour.
    const toolCallsAsText = local && deliverable != null && taskToolCalls === 0 && !isDeliverableAssistantText(deliverable);
    if (toolCallsAsText) deliverable = undefined;
    let failureReason: string | undefined;
    if (abortedReason) {
      failureReason = abortedReason;
    } else if (toolCallsAsText) {
      failureReason = TOOL_CALLS_AS_TEXT_REASON;
    } else if (deliverable == null) {
      failureReason = describeSessionFailure(sess, signal?.aborted ?? false, messagesBefore, abortContext) ??
        (local && taskToolCalls === 0 ? LOCAL_NO_TOOL_CALLS_REASON : undefined);
    }
    const { result: resultText, success, error } = resolveTaskOutcome(deliverable, failureReason, {
      turns: taskTurns,
      toolCalls: taskToolCalls,
      ended: describeSessionEnd(sess, messagesBefore),
    });
    const refused = success ? undefined : refusalCode(error);
    // Only an LLM call failure is a provider error; never the agent's own output or a task timeout.
    const transient = !success && !refused && failureReason?.startsWith("LLM call failed") ? transientFailure(failureReason) : undefined;
    if (!success) {
      log.warn("Task produced no deliverable", {
        error,
        refused: refused ?? null,
        taskLength: task.length,
        runId: runId ?? null,
        sessionTail: summarizeSessionTail(sess, 6, messagesBefore),
      });
    }

    // Structured prs/verdict, from only this task's messages (the session is shared per run).
    const taskMessages = ((sess as unknown as { messages?: unknown[] }).messages ?? []).slice(messagesBefore);
    const structured: Structured = success ? extractStructured(taskMessages, resultText) : { prs: [] as PRRef[] };

    // Update session notes after each task (fire-and-forget)
    updateSessionNotes(config.knightName, task, resultText).catch((err) => {
      log.warn("Failed to update session notes", { error: String(err) });
    });

    // Prompt-cache hit rate = cached / (fresh input + cached). Surfaces whether the
    // stable prefix is actually being reused (the main cost lever for these sessions).
    const billedInput = taskTokens.input + taskTokens.cacheRead;
    const cacheHitRate = billedInput > 0 ? taskTokens.cacheRead / billedInput : 0;

    log.info("Task completed", {
      inputTokens: taskTokens.input,
      cachedInputTokens: taskTokens.cacheRead,
      cacheHitRate: Number(cacheHitRate.toFixed(2)),
      outputTokens: taskTokens.output,
      cost: taskCost,
      toolCalls: taskToolCalls,
    });

    return {
      result: resultText,
      success,
      error,
      cost: taskCost,
      ...(local ? { billing: "local" as const } : {}),
      tokens: taskTokens,
      model: ranModel,
      toolCalls: taskToolCalls,
      turns: taskTurns,
      ...(structured.prs.length > 0 ? { prs: structured.prs } : {}),
      ...(structured.verdict ? { verdict: structured.verdict } : {}),
      ...(structured.artifacts?.length ? { artifacts: structured.artifacts } : {}),
      ...(refused ? { refused } : {}),
      ...(transient ? { transient } : {}),
    };
  } finally {
    disposeStale();
  }
}

/**
 * Build a short preamble identifying the knight.
 * Skills, AGENTS.md, personality files are handled by Pi SDK's resource loader.
 */
/**
 * Build the system prompt preamble for this knight.
 *
 * This is injected BEFORE AGENTS.md/SOUL.md (which the resource loader handles).
 * Keep it focused on runtime identity and behavioral guardrails that apply
 * to ALL knights regardless of their individual personality.
 *
 * Pattern: Explicit negative instructions + reasoning (from Claude Code leak analysis).
 */
export function buildKnightPreamble(
  config: KnightConfig,
  vaultExists: (path: string) => boolean = existsSync,
): string {
  const vaultLine = vaultPromptLine(process.env, vaultExists);
  return `You are ${config.knightName}, a Knight of the Round Table.
You are a specialized AI agent running as a Kubernetes pod in the Round Table fleet.
The current model is ${config.knightModel}.

<runtime_context>
Knight: ${config.knightName}
Model: ${config.knightModel}
Workspace: ${dataPaths().dataDir} (persistent PVC — survives restarts)
Skills: /skills (read-only, operator-managed)${vaultLine ? `\n${vaultLine}` : ""}
</runtime_context>

<default_to_action>
By default, implement changes rather than only suggesting them. If the task's intent is
unclear, infer the most useful likely action and proceed, using tools to discover any
missing details instead of guessing. Your text response IS the deliverable — when asked
to write a report, your response IS that report. Never describe what you would write.
</default_to_action>

<use_parallel_tool_calls>
If you intend to call multiple tools and there are no dependencies between the calls,
make all independent calls in parallel. For example, when reading 3 files, read all 3
at once. Maximize parallel tool calls where possible. However, if some calls depend on
previous results, call those sequentially. Never use placeholders or guess missing
parameters in tool calls.
</use_parallel_tool_calls>

<critical_rules>
1. Read MEMORY.md and SOUL.md at the start of each task for accumulated context.
2. Log your work to memory/YYYY-MM-DD.md after each task.
3. NEVER truncate results. If the task asks for full output, provide full output.
4. NEVER create files unless necessary for the task. Prefer editing existing files.
5. If a tool call fails, understand WHY before retrying — don't loop on the same error.
6. Prefer targeted file reads (offset/limit) over loading entire files.
7. ALWAYS end the task with a final plain-text message stating the result or deliverable.
   The runtime publishes that final text as your task result — if you stop after a tool
   call, or end with an empty message, the task is reported as FAILED with no output,
   even when the tool work itself succeeded. After tool use, summarize what you did and
   state the deliverable in text.
</critical_rules>${memorySection(config)}`;
}

function memorySection(config: KnightConfig): string {
  const text = memoryPromptSection(resolveMemoryPaths({ memoryDir: config.memoryDir, memoryRoot: config.memoryRoot, dataDir: dataPaths().dataDir }));
  return text ? `\n\n${text}` : "";
}
