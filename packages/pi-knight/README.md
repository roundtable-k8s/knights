# Pi-Knight 🛡️

> This package now lives in the [roundtable-k8s/knights](https://github.com/roundtable-k8s/knights) monorepo under `packages/`.

> Universal base agent runtime for the Knights of the Round Table, built on [Pi SDK](https://github.com/earendil-works/pi-mono).

## What Is This?

Pi-Knight is a Kubernetes-native AI agent runtime that turns a single Docker image into any specialized agent. Each knight runs the same image — personality, capabilities, and model selection are all configuration.

Built on the same Pi SDK that powers [OpenClaw](https://github.com/openclaw/openclaw).

## Architecture

```
Pi-Knight Pod (Kubernetes)
├── pi-knight          → Agent runtime (Pi SDK + NATS + custom tools)
├── git-sync[-<name>]  → One per arsenal repo (spec.arsenal + spec.arsenals) → /arsenal/<name>
├── skill-filter       → Merges the arsenals into /skills/<category>/<skill> for spec.skills
└── chrome (optional)  → Headless browser for research tasks
```

**Communication:** NATS JetStream (async, durable, auditable)  
**Skills:** agentskills.io format, filtered per knight by category (`spec.skills`) in the operator's skill-filter sidecar  
**Models:** Any LLM via `pi-ai` — Claude, GPT, Gemini, Ollama, etc.  
**Observability:** Structured JSON logs, Prometheus metrics, cost tracking

For provider experiments, the runtime can optionally write
`/data/models.json` from `PI_MODELS_JSON` or `PI_MODELS_JSON_B64`
at startup, which makes native-provider canaries possible without a custom image.

## Documentation

| Doc | Description |
|-----|-------------|
| [Architecture](docs/ARCHITECTURE.md) | System design, layer map, pod structure |
| [NATS](docs/NATS.md) | Message format, streams, consumer config |
| [Observability](docs/OBSERVABILITY.md) | Logging, metrics, health checks, alerting |
| [Skills](docs/SKILLS.md) | Skill system, arsenal bridge, tool policies |
| [Configuration](docs/CONFIGURATION.md) | Per-knight config, model selection, env vars |
| [Local models](docs/LOCAL-MODELS.md) | Running a knight on Ollama or any OpenAI-compatible endpoint |
| [Security](docs/SECURITY.md) | Isolation model, threat model, OWASP LLM mitigations |

## Quick Start

```bash
# Install dependencies
npm install

# Set API key — the default model routes through OpenRouter
export OPENROUTER_API_KEY=sk-or-...
# For a native-provider model instead, set its key + KNIGHT_MODEL:
#   export ANTHROPIC_API_KEY=sk-ant-... && export KNIGHT_MODEL=anthropic/claude-sonnet-4.6

# Run locally (requires NATS)
npm run dev
```

### Pinned toolchain (Nix)

`flake.nix` pins nixpkgs and provides the same Node 26, npm, git, gh and jq
that CI and the knight tools image use:

```bash
nix develop                          # shell with node/npm/git/gh/jq on PATH
nix build .#knight-tools             # buildEnv of the same tools (result/bin)
nix flake check                      # knight-tools has every tool and node 26
```

Inside `nix develop`, the CI steps are `npm ci`, `npx tsc --noEmit`, `npm test`
and `npm run build`.

## Knights

| Knight | Domain | Skills |
|--------|--------|--------|
| Galahad | Security & Threat Intel | security |
| Percival | Finance & Tax | finance |
| Lancelot | Career & Professional | career |
| Tristan | Infrastructure & HomeLab | infra |
| Bedivere | Household & Life Admin | home |
| Kay | Research & Entertainment | research, intel |
| Patsy | Vault Curator | vault |

The model is per-knight configuration via `KNIGHT_MODEL`; the fleet default is
`openrouter/deepseek/deepseek-v3.2`. See [Configuration](docs/CONFIGURATION.md).

## Why Pi?

Pi-Knight uses Pi's SDK directly — native API calls, no CLI subprocess, no provider lock-in:
- **Direct LLM access** — native API calls, no subprocess spawning
- **Multi-provider** — any model via `pi-ai` (OpenRouter, Anthropic, OpenAI, Gemini, Ollama, …)
- **Built-in skill system** — sessions, compaction, extensions
- **Small footprint** — just the packages
- **Hackable** — TypeScript, well-documented

## License

Apache-2.0 (see [LICENSE](../../LICENSE))

## Sessions

`KNIGHT_SESSION_MODE` (shared with claude-knight, parsed in `packages/core`) decides how tasks map onto
pi sessions:

- `run` (default): the steps of one chain run (`runId`) are prompts on one session and see each other's
  messages. Context grows with every step until pi auto-compacts, but the provider prompt cache stays warm.
- `fresh`: every task gets its own session, even with a `runId`, so a step starts with only what its
  prompt hands it. Use it for long chains that already pass step outputs through templates. Follow-up
  tasks sent with an earlier `runId` no longer continue that run's conversation either.

A task without a `runId` always gets a fresh session. In both modes the steps of one run execute one
at a time, since they share the run's workspace directory; different runs execute concurrently. The value
is trimmed and case-insensitive; anything other than `run` or `fresh` stops start-up. It does not touch
long-term memory or session notes on the data volume, only the conversation.

## Draining on rollout

On `SIGTERM` the knight stops fetching new tasks, `/ready` returns 503 (`"status": "draining"`) so the pod
leaves Service endpoints, and in-flight tasks keep heartbeating until they publish their result and ack.
It then exits. The wait is bounded by `DRAIN_TIMEOUT_MS` (default `TASK_TIMEOUT_MS` + 60s - 20s, i.e. 20s inside the
operator's `terminationGracePeriodSeconds` so an aborted task can still publish); the kubelet SIGKILLs after the pod grace period regardless.

A `SIGTERM` during start-up (before the knight logs it is ready) does not wait for anything: the
entrypoint exits at once if it is still in its start-up phases, and the runtime, once running, closes
what it has opened and exits 0 without subscribing, so it never takes a task it would lose at the end
of the grace period.

A task can set its own `timeoutMs` (`timeout_ms` in the NATS metadata), which overrides `TASK_TIMEOUT_MS` for that task only. A task whose override is longer than `DRAIN_TIMEOUT_MS` is cut off at the drain deadline, not left to finish: the knight aborts it and gives it a short grace period to publish a failure result. The default `DRAIN_TIMEOUT_MS` is `TASK_TIMEOUT_MS` + 60s - 20s, so that grace period ends before the kubelet SIGKILL at the pod grace period.

The task prompt ends with a note giving the task time limit and its UTC stop time (from the task `timeoutMs` or `TASK_TIMEOUT_MS`); set `KNIGHT_TASK_LIMIT_NOTE=off` to leave prompts unchanged.

## Artifacts

End the answer with a fenced block tagged `artifacts` holding a JSON array to publish what the task produced as the result's `artifacts` field (next to `prs` and `verdict`; the last block wins, successful results only):

````
```artifacts
[{"name": "Daily briefing", "kind": "report", "url": "https://example.com/b/1"}, {"name": "Notes", "path": "notes/today.md"}]
```
````

Each entry needs a `name` and a `url` (http/https) or a workspace-relative `path`; invalid entries are dropped, at most 20 are kept. See `packages/core/contract/README.md`.
