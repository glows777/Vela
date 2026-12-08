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
| `bun run release core patch` | `vX.Y.Z` | `CHANGELOG.md` | `@glows777/vela` SDK on npm |
| `bun run release cli patch` | `cli-vX.Y.Z` | `apps/cli/CHANGELOG.md` | `@glows777/vela-cli` terminal agent and daemon on npm |
| `bun run release desktop patch` | `desktop-vX.Y.Z` | `apps/desktop/CHANGELOG.md` | macOS arm64 disk image and Linux x64 archive on GitHub Releases |

Add entries under `[Unreleased]` in each affected changelog. CLI and Desktop include the runtime from their tagged commit. `bun run release patch` remains an alias for Core. Retry an existing tag in GitHub Actions through **Release Core**, **Release CLI**, or **Release Desktop**. Core and CLI use npm trusted publishing and the `npm-publish` environment. For the CLI package, authorize its calling workflow `release-cli.yml` on npm before automated publication.

## Component CI

In GitHub Actions, choose **CI Core**, **CI CLI**, or **CI Desktop** and select **Run workflow** to check that component alone. Pull requests and pushes to `main` select workflows by changed paths. Terminal UI changes run CLI CI, Electron app changes run Desktop CI, and shared runtime or lockfile changes run all affected consumers. A release tag checks its selected component.

## Conventions

- All code, comments, messages, tests, and docs are in English.
- `packages/vela/src/` targets Node ≥ 22.18 and Bun (`node:` / Web APIs, explicit `.ts` relative imports).
- Update `docs/` and `CHANGELOG.md` (`## [Unreleased]`) for user- or model-visible changes.
- See [LICENSE](LICENSE) and [docs/sdk.md](docs/sdk.md#api-stability).
