# Contributing to Vela

Bug reports, fixes, and focused features are welcome.

## Setup & Checks

Requires [Bun](https://bun.sh) 1.4+ and Node.js 22.18+:

```bash
bun install
bun run test
bun run typecheck
bun run lint
bun run quality
bun run smoke:consumer
```

If you change public exports, run `bun run api:update` and commit `packages/vela/api/public-api.txt`.

## Conventions

- All code, comments, messages, tests, and docs are in English.
- `packages/vela/src/` targets Node ≥ 22.18 and Bun (`node:` / Web APIs, explicit `.ts` relative imports).
- Update `docs/` and `CHANGELOG.md` (`## [Unreleased]`) for user- or model-visible changes.
- See [LICENSE](LICENSE) and [docs/sdk.md](docs/sdk.md#api-stability).
