# Agent guide

Instructions for coding agents working in this repo. See [README.md](README.md) for the layout.

## Commands

Run from the repo root:

```bash
npm ci
npm run build
npm run typecheck
npm test
npm run lint
npm test --workspace packages/pi-knight   # one package
```

## Rules

- Work in one package unless the task says otherwise.
- Shared code goes in `packages/core`.
- The root `build` script lists its workspaces by hand (`--workspace=pi-knight --workspace=claude-knight`). A new `packages/*` package is skipped by `npm run build` until it is added there.
- Run typecheck, test and lint before pushing.
- A change to local-model behaviour (pi-knight's Ollama / OpenAI-compatible path) should show a `npm run test:live` run in its pull request when the author can reach an endpoint (`KNIGHT_TEST_LOCAL_MODEL_URL`, `KNIGHT_TEST_LOCAL_MODEL`; see `packages/pi-knight/docs/LOCAL-MODELS.md`).
- Use conventional commits (`feat:`, `fix:`, `chore:`, `docs:`, `test:`).
- Never add AI attribution lines (for example "Co-Authored-By" or "Generated with" footers) to commits or PRs.
