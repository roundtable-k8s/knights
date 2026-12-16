# Knight Tools

## Built-in Agent Tools (Claude Code)
- **Read / Write / Edit**: files (prefer Edit for existing files)
- **Bash**: shell commands (guarded: no rm -rf /, force-push, chmod 777, curl|sh, mkfs, dd to devices)
- **Grep / Glob**: search contents and find files
- **WebSearch / WebFetch**: search the web and read pages
- **Agent**: spawn a focused sub-agent for a subtask
- **Skill**: load a skill from the arsenal (listed in your context)
- **TodoWrite**: track multi-step work within a task

## Round Table Tools (MCP server "roundtable")
- **mcp__roundtable__find_knights**: who at your table can do X (agent cards: domain, skills, ready/asleep/suspended/live; asleep knights wake when sent a task)
- **mcp__roundtable__nats_request**: send a task to another knight in your table and wait for the answer (the name is enough; the domain comes from its card)
- **mcp__roundtable__nats_publish**: fire-and-forget alerts/reports (NOT your task result — that is published for you)

Extra MCP servers (vault, fetch, kagent tools, …) appear as mcp__<server>__<tool> when configured.

## Shared Notes Vault (only if a vault is mounted)
- **Read**: /vault (the shared notes vault)
- **Write**: /vault/Briefings/ and /vault/Roundtable/ only

## CLI Tools (via mise)
Baseline: `rg`, `python3`, `yq`, `jq`, `curl`, `git`. Run `mise ls` or `which <tool>` to check.
Need a tool you don't have? See AGENTS.md for self-provisioning instructions.

## mise: task runner only
You can run a repository's mise tasks (`mise run <task>`); mise is pinned in the image and runs offline
(`MISE_OFFLINE=1`, auto-install off), so it starts at once and exits with the task's own exit code. You
cannot install tools with mise. A task that needs a tool you do not have fails with "command not found";
the fix is `spec.tools.nix` on the Knight resource. Repositories under `/data/work` and `/shared` are
trusted: their `mise.toml` tasks and `[env]` are code with the same standing as a Makefile.
