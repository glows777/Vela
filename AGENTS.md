# Vela

Checks: `bun run test`, `bun run typecheck`, `bun run lint`, `bun run quality`, `bun run desktop:check`, `bun run api:update`.

- English only for all code, comments, messages, and docs.
- Fail loudly with actionable error messages; never swallow errors into silent defaults.
- Keep system prompts and tool definitions stable across turns for prompt caching; carry mutable runtime/per-turn facts in messages.
- Follow existing codebase and `pi` conventions; update `packages/vela/api/public-api.txt` and affected `docs/`/`CHANGELOG.md` entries when changing public or user-facing behavior.
- Never use GitHub `@` mentions (e.g. `@friday`) in issue/PR comments, and never use `<name>@users.noreply.github.com` emails for bot git authorship or `Co-authored-by` trailers.
