# Running a knight on a local model

A pi-knight can run on a model served inside the cluster (an Ollama pool, vLLM, LiteLLM or any
OpenAI-compatible endpoint). No hosted-provider key is needed. Cost is reported as `0` with
`billing: "local"`.

## How the endpoint is named and configured

pi-knight uses the SDK's own mechanisms; there is no second one.

| What | How |
|------|-----|
| Model | `spec.model` / `KNIGHT_MODEL` = `<prefix>/<name>`. Use `local/<name>` for any OpenAI-compatible server (for example `local/qwen3.8-27b` on llama.cpp's `llama-server`); `ollama/<tag>` (for example `ollama/qwen3:14b`) is an alias that behaves the same. The prefix is only a "local endpoint" marker: the name sent to the server is exactly what follows the first `/`. Any other provider name that is not in the SDK catalogue or `models.json` is also treated as an OpenAI-compatible endpoint. |
| Base URL | `KNIGHT_MODEL_BASE_URL`, else `OPENAI_BASE_URL`, else `OPENAI_API_BASE`. The `ollama` provider defaults to `http://localhost:11434/v1`, `local` to `http://localhost:8080/v1` (llama-server's default port). The URL must end in `/v1`. |
| Several models or exact limits | A `models.json` catalogue (the models path: `MODELS_JSON_PATH`, default `$KNIGHT_DATA_DIR/models.json`) instead of env. |
| API key | None needed for `http://` endpoints; a placeholder is set when no auth exists for the provider. A keyless `models.json` provider on an `https://` URL is refused (see below). |

Optional tuning (all per knight, from env):

| Variable | Default | Purpose |
|----------|---------|---------|
| `MODEL_REQUEST_TIMEOUT_MS` | `600000` | HTTP timeout for a model call. Raise it for slow first tokens (cold model load, big prompts). |
| `MODEL_CONTEXT_WINDOW` | `131072` | Context-size hint. Set it to what the server really serves; Ollama's `num_ctx` / `OLLAMA_CONTEXT_LENGTH` must be at least this, or prompts are silently truncated (the boot preflight warns). |
| `MODEL_MAX_TOKENS` | `32768` | Output cap per request. |
| `MODEL_REASONING` | `false` | `true` for reasoning models such as gpt-oss. |
| `TASK_TIMEOUT_MS` | `1800000` | Whole-task timeout. Keep it above the request timeout. |

At start-up the knight probes `<base URL>/models` and fails fast, retrying with back-off, if
the endpoint is unreachable. If the model is not in the list it logs a warning naming the model
and listing what the server offers.

Only OpenAI-compatible calls (`/v1/models`, `/v1/chat/completions`) are made, so any compatible
server works. The one Ollama-only extra, the `/api/ps` / `/api/show` check that `num_ctx` covers
`MODEL_CONTEXT_WINDOW`, runs only against Ollama (port 11434 or the `ollama/` prefix) and is
skipped when `/v1/models` reports another server (`owned_by` of `llamacpp`, `vllm`, ...). If
those endpoints are absent on an Ollama the probe continues without them. On llama.cpp the context size
is fixed per model by the server, so set `MODEL_CONTEXT_WINDOW` to it; reasoning arrives in
`reasoning_content`, so set `MODEL_REASONING=true` for reasoning models.

**Keyless `models.json` providers on `https://` URLs are refused.** A hosted-looking model
(a `models.json` entry whose base URL starts with `https://`) with no credentials fails at
start-up with `MissingCredentialsError`, because the dummy key is only set for local endpoints.
For an internal endpoint that is served over `https://` and needs no key, give the provider a
placeholder `apiKey` in `models.json` (for example `"apiKey": "none"`). Auth then counts as
configured and the request goes out unchanged. Plain `http://` endpoints need no placeholder.

## Example Knight

Under isolation a knight reaches an in-cluster model server only through
`spec.egress.allowedServices` (roundtable-k8s/roundtable#517).

```yaml
apiVersion: ai.roundtable.io/v1alpha1
kind: Knight
metadata:
  name: scribe-local
spec:
  model: ollama/qwen3:14b
  egress:
    allowedServices:
      - name: ollama-pool
        namespace: ai
        ports: [11434]
  env:
    - name: KNIGHT_MODEL_BASE_URL
      value: http://ollama-pool.ai.svc.cluster.local:11434/v1
    - name: MODEL_CONTEXT_WINDOW
      value: "32768"
    - name: MODEL_REQUEST_TIMEOUT_MS
      value: "1200000"
  # No OPENROUTER_API_KEY / ANTHROPIC_API_KEY secret is mounted.
```

## Example: llama.cpp (`llama-server`)

```yaml
spec:
  model: local/qwen3.8-27b        # the server's preset name, sent unchanged
  egress:
    allowedServices:
      - name: llama-cpp
        namespace: ai
        ports: [8080]
  env:
    - name: KNIGHT_MODEL_BASE_URL
      value: http://llama-cpp.ai.svc.cluster.local:8080/v1
    - name: MODEL_CONTEXT_WINDOW
      value: "65536"              # what llama-server serves for this model
```

## Reasoning effort

Some chat templates accept only some effort levels. Qwen4 on llama.cpp takes `low`, `high` and
`xhigh`; `minimal` or `medium` is answered with HTTP 400. At boot the preflight asks
`GET <server root>/props?model=<id>` (the server root is the base URL without `/v1`) and keeps
`chat_template_caps.reasoning_effort_levels`. A thinking level that is not in that list is
clamped to the next lower supported level, or to the lowest supported one (`medium` and `minimal`
become `low`, `max` becomes `xhigh`), and one warning is logged with the requested level, the level
sent and the model. This covers `KNIGHT_THINKING` / `KNIGHT_EFFORT`, a task's `effort` and a
sub-agent's `thinking`. `off` is never changed. A server without `/props` (Ollama, vLLM, a 404, a
reply with no `chat_template_caps`), or one that is not reachable at `/props` from the knight, leaves
levels unchanged. Only the endpoint preflighted at boot is known: a per-task model override on
another endpoint is not clamped.

For a local model pi-knight registers the model with `supportsReasoningEffort: false`, so the SDK
sends no `reasoning_effort` and no `enable_thinking` for any level, `off` included. The conflict
`enable_thinking=false` with a default `reasoning_effort` therefore cannot come from pi-knight.


## Live test tier

`packages/pi-knight/tests/local-endpoint.live.test.ts` runs the local-model path against a real
OpenAI-compatible server instead of a stub: a plain task (result carries `model`, `billing: "local"`,
`cost: 0`), one structured tool call, the start-up probe for a served and an unserved model name, and the
per-task model override (a one-model server can only be asked for the model it already serves). It needs two variables:

- `KNIGHT_TEST_LOCAL_MODEL_URL`: the endpoint, ending in `/v1`
- `KNIGHT_TEST_LOCAL_MODEL`: a model name the server already serves (see `GET <url>/models`)

Run it with `npm run test:live` from the repo root. With either variable unset the tests are
reported as skipped under `npm test`, and CI never runs them; `npm run test:live` itself exits 1 in
that case so an all-skipped run cannot pass for a live one. The tier only runs inference
and read-only calls; it never pulls, creates or deletes a model. It sends a few short prompts with
a 512-token output cap and a hard per-test timeout, because the server is shared.


## What works, and what does not

pi-knight is a tool-using agent: every useful task needs structured OpenAI `tool_calls`.

| Model family | Tool use through Ollama `/v1` |
|--------------|-------------------------------|
| Qwen 2.5 / Qwen 3, Llama 3.1+, Mistral, gpt-oss | Generally works. |
| Gemma (see #27), small or base models, models without a tool template | Often does not. The model prints the call as text, or answers without calling anything. |

Treat the table as a starting point and test your model with a small tool-using task first.
A model that cannot call tools can still answer plain prompts, but pi-knight reports a
failure rather than a success with no work done:

- the model wrote tool calls as plain text: `Model returned tool calls as plain text instead of structured tool_calls, so no tool ran. ...`
- a local model produced nothing and made no tool call: `Local model produced no output and made no tool calls. It may not support tool calling ...`

Both give `success: false` and set `error`.

## Telling which model answered

The task result carries `model` (the model that ran, for example `ollama/qwen3:14b`),
`billing: "local"`, `cost: 0` and token counts. The same `billing` label is on the
`roundtable_knight_llm_cost_usd_total` metric.

## Per-task model override

A chain step's `model:` override works on a local-endpoint knight: `local/<name>` (or `ollama/<tag>`) runs on
that model at the same endpoint, and the result's `model` field says so. The model must already
be served by the server. pi-knight checks it against `<base URL>/models` (a trailing
`:latest` is ignored) and fails the task at once, naming the missing tag, if it is not
listed, or if the endpoint does not answer with a model list (for example it returns an
HTTP error). An empty list, or a body with no `data` array, cannot disprove the tag, so the
task runs unchecked. The probe sends no API key, so an endpoint that requires one for
`/models` rejects every override. A hosted `provider/model` override still goes through
the catalogue.

## Not covered

Routing between local and hosted models per task (beyond the override above), deploying or sizing the model server, and
claude-knight (it runs the Claude Code CLI).
