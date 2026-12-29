# Contributing to Vela

Bug reports, fixes, and focused features are welcome.

## Setup & Checks

Requires [Bun](https://bun.sh) 1.4+ and Node.js 22.18+:

```bash
bun install --frozen-lockfile
node apps/desktop/node_modules/electron/install.js
bun run test
bun run typecheck
bun run lint
bun run quality
bun run smoke:consumer
```

Run repository tests from the checkout root with `bun run test`. This runs Core, CLI, Desktop and offline eval tests with four workers. Install Electron once before going offline. Desktop tests build the SDK when needed. Use `bun run test:core`, `test:cli`, `test:unit`, `test:e2e` or `desktop:check` for narrower checks. Each invocation gets a private home, daemon state and temporary directory. Cleanup failures fail the run.

For a single test, run `bun run test --timeout 10000 ./test/unit/managed-run.test.ts -t 'closed SQLite'`. Open the repository root in VS Code and run the **Vela: Test current file** task. In another IDE, use the repository root as the working directory, executable `bun` and arguments `run test "${file}"`. Append `-t` and the test name pattern for a filtered run. Bun's built-in test action can invoke bare `bun test` directly. The preload stops it before the test module runs and prints the managed file command. Bun reads `bunfig.toml` from its working directory. Bare runs are guarded at the root, `packages/vela` and `apps/desktop`. From a nested test directory, use the root task because Bun does not search parent directories for this setting.

`bun run verify:journeys` runs offline journeys. Set `VELA_EVIDENCE_ROOT` to an absolute output directory to keep the logs. `bun run smoke:consumer` installs the packed package in temporary Node and Bun projects and requires registry access.

Only run external checks with explicit authorization. For `bun run test:live`, opt into model calls with `VELA_LIVE=1`, `OPENAI_API_KEY` and `OPENAI_API_MODEL_NAME` or into Lark with `VELA_LARK_HOST_LIVE=1`, `VELA_LARK_TEST_CHAT_ID`, `LARK_APP_ID` and `LARK_APP_SECRET`. For eval, supply `OPENAI_KEY` and an explicit estimate limit, for example `bun --no-env-file scripts/eval/run.ts --only C1 --runs 1 --max-cost-usd 1`. The runner checks estimated usage between attempts. Eval reports stay in `.vela-eval/`.

If you change public exports, run `bun run api:update` and commit `packages/vela/api/public-api.txt`.

## Releases

Cut releases from a clean `main` synced with `origin/main`. Each command updates its version and changelog, runs checks, and pushes the release commit and annotated tag together. Use `minor`, `major`, or an explicit version such as `1.0.0-rc.1` in place of `patch` when appropriate.

| Command | Tag | Release notes | Distribution |
| --- | --- | --- | --- |
| `bun run release patch` | `vX.Y.Z` | `CHANGELOG.md` | `@glows777/vela` on npm, including the SDK and the `vela` command |
| `bun run release desktop patch` | `desktop-vX.Y.Z` | `apps/desktop/CHANGELOG.md` | macOS arm64 disk image and Linux x64 archive on GitHub Releases |

Add entries under `[Unreleased]` in each affected changelog. The npm release runs both Core and CLI checks before publishing through the existing `release.yml` trusted publisher. `bun run release core patch` is an alias for `bun run release patch`. Desktop bundles the runtime from its tagged commit and publishes both downloads after verifying them on macOS and Ubuntu. Retry an existing tag through **Release npm (SDK and CLI)** or **Release Desktop** in GitHub Actions.

## Component CI

In GitHub Actions, choose **CI Core**, **CI CLI**, **CI Desktop**, **CI Docs**, or **CI macOS** and select **Run workflow** to check that component alone. Pull requests select Linux-first checks by changed paths (draft PRs run fast lint/static checks and defer full test matrices until marked ready for review). Every push to `main` and pull requests that change the runner run **CI Full Offline**: six standard Ubuntu runners each run `bun run test --shard=i/6` with one isolated worker and identical timing weights (auto-calibrated from cached JUnit timings with `FILE_WEIGHTS` fallback). The gate compares the six JUnit reports with the checkout's offline file list, counts skips, and rejects missing or duplicate files, failures, stale evidence and leaks. The time from the first managed invocation through the last cleanup must be strictly below 180 seconds, including any delay between starts. **CI macOS** runs macOS packaging, signing, and runner recovery checks nightly, on manual dispatch, and on PRs touching macOS-specific paths; npm releases also run Core and CLI macOS checks via `release.yml`.

### Required integrations

**CI Required Integrations** runs on every PR (and on manual dispatch). `scripts/required-suites.ts` lists the exact Docker integration cases. PRs compare the base SHA to the tested merge commit with renames expanded. Docker implementation changes and shared Core runtime, protocol, build, or test infrastructure changes select the [real image tests](docs/docker.md#real-image-tests). Isolated changes under `apps/desktop/`, `apps/mobile/`, `packages/vela/src/cli/`, `docs/`, or unit tests yield `not-required` without building Docker images. Manual runs without `VELA_TEST_BASE` run the full Docker suite.

To reproduce on an isolated Linux runner, follow `.github/workflows/ci-required.yml`. Set `VELA_TEST_BASE` to the PR base SHA for selection or leave it unset for full coverage. Use a fresh absolute output path for each run. Run `bun scripts/test-required.ts docker "$dir"` with the local images (`VELA_TEST_DOCKER_IMAGE` and `VELA_TEST_DOCKER_VOLUME_IMAGE`), then `bun scripts/test-required.ts check "$dir"` to verify the report. Missing evidence, mandatory skips, failures and cleanup errors block the job. Inspect the `integrations` artifact for the tested SHA, case names and status.

## Conventions

- All code, comments, messages, tests, and docs are in English.
- `packages/vela/src/` targets Node ≥ 22.18 and Bun (`node:` / Web APIs, explicit `.ts` relative imports).
- Update `docs/` and `CHANGELOG.md` (`## [Unreleased]`) for user- or model-visible changes.
- See [LICENSE](LICENSE) and [docs/sdk.md](docs/sdk.md#api-stability).
