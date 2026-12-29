# Vela

Checks: `bun run test`, `bun run typecheck`, `bun run lint`, `bun run quality`, `bun run desktop:check`, `bun run api:update`.

- English only for all code, comments, messages, and docs.
- Fail loudly with actionable error messages; never swallow errors into silent defaults.
- Keep system prompts and tool definitions stable across turns for prompt caching; carry mutable runtime/per-turn facts in messages.
- Follow existing codebase and `pi` conventions; update `packages/vela/api/public-api.txt` and affected `docs/`/`CHANGELOG.md` entries when changing public or user-facing behavior.
- Never use GitHub `@` mentions (e.g. `@friday`) in issue/PR comments, and never use `<name>@users.noreply.github.com` emails for bot git authorship or `Co-authored-by` trailers.

## Testing

- Cover concrete gaps. Prefer extending an existing test. When skipping a new test, cite existing coverage, explain why the refactor preserves behavior, or identify the type guarantee.
- Name test files by domain module (never by PR slice, wave, review round, or issue number), keep new test files ≤ 1,200 lines, and assert exported behavior or rendered/runtime outcomes instead of grepping `src/` text or duplicating `quality` / `check:static` guardrails.
- Test caller-visible behavior through the cheapest reliable path. Stub external I/O, exercise the actual logic, and derive expected results independently.
- Every bug fix needs regression evidence. Show the same check failing for the intended reason before the fix and passing afterward. Report verification gaps.
- Wait for observable outcomes with a deadline. Isolate and release test-owned resources. Fail on leaks or cleanup errors.
