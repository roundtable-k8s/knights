/**
 * Reasoning-effort clamping for local models.
 *
 * Some chat templates accept only a subset of the effort levels (Qwen4 on llama.cpp:
 * low, high, xhigh) and answer any other level with HTTP 400. llama.cpp advertises the
 * accepted levels on `GET /props?model=<id>`; preflight records them here and every place
 * that hands a thinking level to the model clamps it first.
 */
import type { ThinkingLevel } from "@earendil-works/pi-agent-core";
import { log } from "@roundtable/knight-core";

/** Effort levels in ascending order. `off` is not an effort and is never clamped. */
const ORDER: readonly ThinkingLevel[] = ["minimal", "low", "medium", "high", "xhigh", "max"];

const supportedByModel = new Map<string, ThinkingLevel[]>();

function key(model: { baseUrl?: string; id: string }): string {
  return `${(model.baseUrl ?? "").replace(/\/$/, "")}\u0000${model.id}`;
}

/** Keep the known effort levels of a server-reported list, in ascending order. */
function knownLevels(levels: unknown): ThinkingLevel[] {
  if (!Array.isArray(levels)) return [];
  return ORDER.filter((l) => levels.includes(l));
}

/** Record (or, for an empty/unusable list, forget) the levels a model's chat template accepts. */
export function setSupportedEfforts(model: { baseUrl?: string; id: string }, levels: unknown): void {
  const known = knownLevels(levels);
  if (known.length === 0) supportedByModel.delete(key(model));
  else supportedByModel.set(key(model), known);
}

/** The recorded levels for a model, or undefined when unknown (no clamping then). */
export function supportedEfforts(model: { baseUrl?: string; id: string }): readonly ThinkingLevel[] | undefined {
  return supportedByModel.get(key(model));
}

/**
 * The requested level if supported; `off` unchanged; otherwise the nearest supported level:
 * the next lower one, else the lowest supported. An empty list or an unknown level leaves the
 * request as it is.
 */
export function clampEffort(requested: ThinkingLevel, supported: readonly string[] | undefined): ThinkingLevel {
  if (requested === "off" || !supported) return requested;
  const levels = ORDER.filter((l) => supported.includes(l));
  if (levels.length === 0 || levels.includes(requested)) return requested;
  const idx = ORDER.indexOf(requested);
  if (idx === -1) return requested;
  for (let i = idx - 1; i >= 0; i--) {
    if (levels.includes(ORDER[i]!)) return ORDER[i]!;
  }
  return levels[0]!;
}

/** Clamp a level for a model, logging one warning when it changes. */
export function clampEffortForModel(
  model: { baseUrl?: string; id: string; provider?: string } | undefined,
  requested: ThinkingLevel,
): ThinkingLevel {
  if (!model) return requested;
  const sent = clampEffort(requested, supportedEfforts(model));
  if (sent !== requested) {
    log.warn("Reasoning effort not supported by the model's chat template; using the nearest supported level", {
      requested,
      sent,
      model: model.id,
      supported: supportedEfforts(model),
    });
  }
  return sent;
}
