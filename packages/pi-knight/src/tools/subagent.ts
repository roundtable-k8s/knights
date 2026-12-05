/**
 * Sub-agent spawning tool for Pi SDK agent sessions.
 *
 * Allows a knight to spin up a temporary focused agent within
 * the same process — no K8s overhead, no NATS round-trip.
 * The sub-agent executes, returns its result, and gets GC'd.
 */
import { Type } from "typebox";
import type { AgentToolResult } from "@earendil-works/pi-agent-core";
import { createAgentSession, DefaultResourceLoader, defineTool, type AgentSession } from "@earendil-works/pi-coding-agent";
import { clampEffortForModel } from "../reasoning-effort.js";
import type { ThinkingLevel } from "@earendil-works/pi-agent-core";
import { isLocalModel, resolveModel, createTrustedSettingsManager } from "../model.js";
import { dataPaths } from "../config.js";
import { log } from "@roundtable/knight-core";
import * as metrics from "../runtime-metrics.js";

const SpawnParams = Type.Object({
  task: Type.String({ description: "Task for the sub-agent to execute" }),
  system_prompt: Type.Optional(
    Type.String({ description: "Custom system prompt focusing the sub-agent's role (default: general-purpose)" }),
  ),
  model: Type.Optional(
    Type.String({ description: "Model override as provider/model (default: same as parent knight)" }),
  ),
  thinking: Type.Optional(
    Type.String({ description: "Thinking level: off, minimal, low, medium, high (default: off)" }),
  ),
});

function textResult(text: string): AgentToolResult<void> {
  return { content: [{ type: "text", text }], details: undefined };
}

type SubagentStats = { cost: number; tokens: { input: number; output: number; cacheRead: number; cacheWrite: number } };

/**
 * Attribute sub-agent spend to the parent knight so chains aren't invisible in fleet
 * metrics. The sub-session is fresh per spawn, so its absolute stats ARE this spawn's
 * total (no diff needed). Clamp finite/non-negative — same guard as the parent task
 * accounting — to stay safe with routing/custom models.
 */
export function recordSubagentUsage(modelStr: string, stats: SubagentStats, local: boolean): void {
  const finite = (n: number) => (Number.isFinite(n) ? Math.max(0, n) : 0);
  metrics.llmCost.labels(modelStr, local ? "local" : metrics.BILLING).inc(local ? 0 : finite(stats.cost));
  metrics.recordTokens(modelStr, {
    input: finite(stats.tokens.input),
    output: finite(stats.tokens.output),
    cacheRead: finite(stats.tokens.cacheRead),
    cacheWrite: finite(stats.tokens.cacheWrite),
  });
}

/** Parent knight's model — overwritten via setParentModel() during session init */
let parentModel: string = "openrouter/deepseek/deepseek-v3.2";

export function setParentModel(model: string): void {
  parentModel = model;
}

type SubagentSession = { session: AgentSession; local: boolean };
type SubagentSessionFactory = (modelStr: string, thinkingLevel: ThinkingLevel, systemPrompt: string) => Promise<SubagentSession>;

/** Resolve the model and create a fresh, ephemeral sub-agent session. */
const createSubagentSession: SubagentSessionFactory = async (modelStr, requestedLevel, systemPrompt) => {
  // Shared resolution — same model/auth handling as the parent knight.
  const { model, modelRuntime } = await resolveModel(modelStr);
  const thinkingLevel = clampEffortForModel(model, requestedLevel);

  const { dataDir } = dataPaths();
  const settingsManager = createTrustedSettingsManager(dataDir, dataDir);
  const resourceLoader = new DefaultResourceLoader({
    cwd: dataDir,
    agentDir: dataDir,
    settingsManager,
    noExtensions: true,
    noThemes: true,
    noPromptTemplates: true,
    noSkills: true, // Sub-agents are focused — no skill discovery overhead
    systemPrompt,
  });
  await resourceLoader.reload();

  const { session } = await createAgentSession({
    model,
    thinkingLevel,
    cwd: dataDir,
    agentDir: dataDir,
    modelRuntime,
    settingsManager,
    resourceLoader,
  });
  return { session, local: isLocalModel(model) };
};

let sessionFactory: SubagentSessionFactory = createSubagentSession;

/** Test seam: replace session creation (null restores the real factory). */
export function __setSubagentSessionFactoryForTests(f: SubagentSessionFactory | null): void {
  sessionFactory = f ?? createSubagentSession;
}

export const spawnSubagentTool = defineTool({
  name: "spawn_subagent",
  label: "Spawn Sub-Agent",
  description:
    "Spawn a temporary focused agent to handle a subtask. The sub-agent runs in-process (instant, no K8s overhead), executes the task with its own context, and returns the result. Use for focused research, analysis, or data extraction that benefits from a clean context window.",
  promptSnippet: "Spawn an in-process sub-agent for focused subtasks with a clean context window (no K8s overhead)",
  promptGuidelines: [
    "Use sub-agents for tasks that benefit from a clean context — focused analysis, data extraction, or research",
    "Prefer nats_request over spawn_subagent when the task matches another knight's domain expertise",
    "Sub-agents have no memory of your session — provide all necessary context in the task description",
  ],
  parameters: SpawnParams,
  async execute(_toolCallId, params, signal, onUpdate, _ctx) {
    const modelStr = params.model ?? parentModel;
    const thinkingLevel = (params.thinking ?? "off") as ThinkingLevel;

    const systemPrompt = params.system_prompt ?? "You are a focused sub-agent. Complete the task thoroughly and concisely.";

    log.info("Spawning sub-agent", {
      model: modelStr,
      thinking: thinkingLevel,
      taskLength: params.task.length,
    });

    const startTime = Date.now();
    let session: AgentSession | undefined;
    let local = false;
    let usageRecorded = false;

    // Abort before the session exists is handled by the checks below; this listener
    // covers aborts during prompt(). Removed in finally so a long-lived signal doesn't
    // accumulate one listener per spawn.
    const onAbort = () => {
      void session?.abort().catch((err: unknown) => log.warn("Sub-agent abort failed", { error: String(err) }));
    };
    signal?.addEventListener("abort", onAbort, { once: true });

    onUpdate?.(textResult(`Spawning sub-agent (${modelStr})…`));

    try {
      if (signal?.aborted) return textResult("Sub-agent aborted");

      ({ session, local } = await sessionFactory(modelStr, thinkingLevel, systemPrompt));

      // An abort during model resolution or session creation never reaches onAbort.
      if (signal?.aborted) return textResult("Sub-agent aborted");

      onUpdate?.(textResult(`Sub-agent running…`));
      await session.prompt(params.task);

      const resultText = session.getLastAssistantText() ?? "[No output from sub-agent]";
      const stats = session.getSessionStats();
      const durationMs = Date.now() - startTime;

      recordSubagentUsage(modelStr, stats, local);
      usageRecorded = true;

      log.info("Sub-agent completed", {
        durationMs,
        cost: stats.cost,
        tokens: { input: stats.tokens.input, output: stats.tokens.output, cacheRead: stats.tokens.cacheRead, cacheWrite: stats.tokens.cacheWrite },
        toolCalls: stats.toolCalls,
      });

      return textResult(
        `Sub-agent result (${Math.round(durationMs / 1000)}s, $${stats.cost.toFixed(4)}, ${stats.toolCalls} tool calls):\n\n${resultText}`,
      );
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      log.error("Sub-agent failed", { error: msg });
      return textResult(`Sub-agent error: ${msg}`);
    } finally {
      signal?.removeEventListener("abort", onAbort);
      // Failed or aborted sub-agents still spent tokens: record what the session saw.
      if (session && !usageRecorded) {
        try {
          recordSubagentUsage(modelStr, session.getSessionStats(), local);
        } catch (err: unknown) {
          log.warn("Failed to record sub-agent usage", { error: String(err) });
        }
      }
      // Dispose the ephemeral sub-session so it doesn't leak (each spawn creates a fresh
      // session). dispose() also aborts any in-flight work if we exit via error/abort.
      session?.dispose();
    }
  },
});

export const subagentTools = [spawnSubagentTool];
