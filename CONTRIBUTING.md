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

## Releases

Cut releases from a clean `main` synced with `origin/main`. Each command updates its version and changelog, runs checks, and pushes the release commit and annotated tag together. Use `minor`, `major`, or an explicit version such as `1.0.0-rc.1` in place of `patch` when appropriate.

| Command | Tag | Release notes | Distribution |
| --- | --- | --- | --- |
| `bun run release patch` | `vX.Y.Z` | `CHANGELOG.md` | `@glows777/vela` on npm, including the SDK and the `vela` command |
| `bun run release desktop patch` | `desktop-vX.Y.Z` | `apps/desktop/CHANGELOG.md` | macOS arm64 disk image and Linux x64 archive on GitHub Releases |

Add entries under `[Unreleased]` in each affected changelog. The npm release runs both Core and CLI checks before publishing through the existing `release.yml` trusted publisher. `bun run release core patch` is an alias for `bun run release patch`. Desktop bundles the runtime from its tagged commit and publishes both downloads after verifying them on macOS and Ubuntu. Retry an existing tag through **Release npm (SDK and CLI)** or **Release Desktop** in GitHub Actions.

## Component CI

In GitHub Actions, choose **CI Core**, **CI CLI**, or **CI Desktop** and select **Run workflow** to check that component alone. Pull requests and pushes to `main` select workflows by changed paths. Terminal UI changes run CLI CI, Electron app changes run Desktop CI, and shared runtime or lockfile changes run all affected consumers.

## Conventions

- All code, comments, messages, tests, and docs are in English.
- `packages/vela/src/` targets Node ≥ 22.18 and Bun (`node:` / Web APIs, explicit `.ts` relative imports).
- Update `docs/` and `CHANGELOG.md` (`## [Unreleased]`) for user- or model-visible changes.
- See [LICENSE](LICENSE) and [docs/sdk.md](docs/sdk.md#api-stability).
