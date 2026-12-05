# Knight Tools

## Built-in Agent Tools
These are native tools in the Pi SDK agent loop — no CLI binary needed:
- **read**: Read file contents
- **write**: Create or overwrite files
- **edit**: Make precise edits to files
- **bash**: Execute shell commands
- **grep**: Search file contents (uses ripgrep)
- **find**: Locate files by pattern
- **ls**: List directory contents

## Custom NATS Tools
Native to pi-knight runtime — no CLI binary needed:
- **nats_publish**: Fire-and-forget message to any NATS subject
- **find_knights**: Who at your table can do X (agent cards: domain, skills, ready/asleep/suspended/live; asleep knights wake when sent a task)
- **nats_request**: Send a task to another knight and wait for their response (the name is enough; the domain comes from its card)
- **spawn_subagent**: Spin up a temporary focused sub-agent for a subtask

## Vault Access
- **Read**: /vault (shared Obsidian vault — Derek's Second Brain)
- **Write**: /vault/Briefings/ and /vault/Roundtable/ only
- Write to the vault when you produce something Derek would find valuable long-term
- Keep working notes in your local workspace (/data)

## CLI Tools (via mise)
Run `mise ls` to see what's installed. Baseline tools available to all knights:
- `rg` (ripgrep) — fast text search
- `python3` — script execution
- `yq` — YAML processing
- `jq` — JSON processing (system package)
- `curl` — HTTP requests
- `git` — version control

Your knight may have additional tools installed through `spec.tools.nix` on its Knight resource, or self-provisioned.
Run `mise ls` or `which <tool>` to check availability.

Need a tool you don't have? See AGENTS.md for self-provisioning instructions.

## mise: task runner only
You can run a repository's mise tasks (`mise run <task>`); mise is pinned in the image and runs offline
(`MISE_OFFLINE=1`, auto-install off), so it starts at once and exits with the task's own exit code. You
cannot install tools with mise. A task that needs a tool you do not have fails with "command not found";
the fix is `spec.tools.nix` on the Knight resource. Repositories under `/data/work` and `/shared` are
trusted: their `mise.toml` tasks and `[env]` are code with the same standing as a Makefile.
