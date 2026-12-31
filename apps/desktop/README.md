# Run Vela Desktop

Electron desktop app running **single-core Projects (`ProjectRuntime`) + multi-machine Herdr client (`HerdrRuntime`)** over `herdr-core`'s framed OpenRPC socket, with zero `vela daemon` child processes on cold start. See the [Vela Desktop user guide](../../docs/desktop.md) for the full feature overview.

Released macOS and Linux apps include the [terminal CLI](../../docs/cli.md#run-the-cli-from-desktop). Choose **Settings → Integrations → Command line** to install or remove its optional launcher.

Open **Changes** in `<HerdrChatDrawer />` (available on standalone Herdr agents and fullscreen Project Threads via `⤢`) to review local or remote SSH Git diffs and `[ Working | Branch ]` worktree changes.

```sh
bun install --frozen-lockfile
node apps/desktop/node_modules/electron/install.js
bun run desktop:dev
bun run desktop:check
bun run desktop:verify
bun run desktop:package
```

`bun run desktop:check` includes the draft tests and macOS update tests. `bun run desktop:verify` and `bun run desktop:verify --packaged apps/desktop/out/Vela-darwin-arm64/Vela.app` use private temporary profiles. Set `VELA_DESKTOP_EVIDENCE` to an absolute output directory to retain screenshots and results after cleanup.

Development, `bun run desktop:preview` and double-clicking a locally packaged app all select [Vela Dev](../../docs/cli.md#development-and-verification). The release job sets `VELA_DESKTOP_RELEASE=1` for Forge packaging. Forge start ignores it. Development packages have a separate macOS bundle ID and cannot install a launcher over the released CLI.

For a focused macOS isolation check, build the local package and run `bun apps/desktop/scripts/verify-isolation.ts apps/desktop/out/Vela-darwin-arm64/Vela.app /path/to/unpacked/npm/package`. Use a trusted unpacked 0.12.x Vela release. The script copies its code into a temporary fixture, uses the checkout's dependencies and runs a faux background job alongside Dev and two Test apps. It also checks linked worktrees, rebuilds, reconnect and schema upgrades. Verification passes `VELA_TEST_ROOT` to its child processes with a disposable HOME and `VELA_DIR` inside the root. Keep that variable local to the test process.

### Reading conversations and appearance

Choose **Appearance** in the sidebar footer or **Settings → Appearance** to switch between **Auto**, **Light**, and **Dark** modes (with **High contrast** and **Reduce motion** in **Settings → General → Accessibility**), six Light/Dark palettes (**Mono**, **Vela**, **Soft Dark**, **Linen**, **Pacific**, **Dusk**), custom **OKLCH** accent colors (with WCAG AA contrast enforcement), and **Chat text size**. Small, Default, Large, and XL use 12, 14, 16, and 18 pixels respectively, scaling chat prose, thinking blocks, tool outputs, `<hc>` sub-agent cards, and embedded `@xterm/xterm` terminals together. Window zoom (`⌘=` / `⌘-` / `⌘0`) persists across restarts in `desktop-preferences.json`.

Desktop ships [Geist](https://www.npmjs.com/package/@fontsource-variable/geist/v/5.3.1) and [Geist Mono](https://www.npmjs.com/package/@fontsource-variable/geist-mono/v/5.3.1) under the [SIL Open Font License](src/assets/fonts/Geist-LICENSE.txt). Both files are the unmodified `files/*-latin-wght-normal.woff2` subsets. Chinese and Japanese text uses local system fonts.

### Projects and Herdr agents

Vela Desktop organizes the sidebar around single-core **Projects** (`ProjectRuntime`, `~/.vela/projects/<slug>/`) and **Agents** (multi-machine local and remote SSH coding agents over `herdr-core`).

- **Projects:** Each project occupies one row in the left sidebar and opens with a center Main Coordinator conversation plus a right `440px` floating `Overview` card (`Threads`, `Library`, `Routines`). Open **Project Settings (`⚙`)** to configure `General` (Name, Goal, Coordinator & Default Thread engines, Project-to-Project messaging, Archive/Delete), `Memory` (`instructions.md` + Auto memory), and `Repositories` (local & SSH repos, `.vela/worktree-setup.sh`, auto-sleep).
- **Search (`⌘K` / `Ctrl+K`):** Press **Cmd+K** on macOS or **Ctrl+K** on Linux and Windows to jump across Projects, Project Threads, standalone Herdr Agents, cross-host `In Agent Chats` transcript search, and inline settings toggles.
- **Herdr client:** Connects to `herdr-core` via standard socket discovery with async login-shell fallback (override or disable with `VELA_HERDR_SOCKET=off` in tests and packaging). Supports structured GUI chat for Claude Code, Codex, `pi`, Antigravity (`agy`), and local/remote Vela CLI (reading `vela.db` read-only with zero `vela daemon`), real-time streaming across all five engines, native Model/Effort/Mode switching, `/btw` Side Chat across all five engines, Context Usage Ring, `/` commands & Skills, local and remote SSH Git worktrees (`GitWorktreeService`), sidebar sorting (`By space` / `By recent` / `By status` / `By name`), Space context menus, remote machine management in **Settings → Devices & Mobile**, turn-completion notifications with muting and Bark/Lark webhooks in **Settings → Notifications**, `⌘F` in-chat find, `⌥⌘]` jump-to-attention, multi-pane `[ 1 | 2 ]` switching, `[ Chat | Terminal ]` (`⌘J`) with Space **Terminals** sub-tabs, local/remote **Changes** diffs, and read-only finished-terminal inspection/removal.

Run `bun run --cwd apps/desktop verify:surfaces` to verify single-core Projects v3, Library, 3-Tab Project Settings, Settings → Agents & Models direct config, and live Herdr terminal surfaces with zero `vela daemon` processes.

To exercise the packaged CLI and launcher with a disposable home, stripped PATH and mock model, run `bun apps/desktop/scripts/verify-terminal.ts apps/desktop/out/Vela-darwin-arm64/Vela.app` from the repository root. On Linux, pass the extracted `apps/desktop/out/Vela-linux-x64` directory. Use a writable, permanent app location and a graphical session.

## Signed Desktop releases

Each `desktop-vVERSION` release carries `desktop-update.json`. The public releases list supplies candidate tags only. Desktop selects the highest newer version on its channel and checks the signature, tag, channel and exact platform layout. A cached highest verified version can reject a stale index or manifest. A missing or invalid manifest fails the check. Retry the check after the release is available.

The envelope contains a UTF-8 JSON string `payload` and a base64 Ed25519 `signature` over its exact bytes. Schema 1 signs the Desktop version, channel, required bundled Core version and daemon protocol, plus the platform, architecture, format, version-specific GitHub download URL, byte length and SHA-256 of each asset. Verify the archive against this metadata before extraction. The two required release archives (used for both first-time installation and in-app updates) contain `Vela.app/` on Apple Silicon and `Vela-linux-x64/` on Linux; the macOS `.dmg` installer is optional and verified whenever included.

### Release owner setup

Protect `desktop-v*` tags and restrict the `desktop-release` environment to reviewed Desktop tags with required approval. Enable immutable releases. Keep secrets in that environment and out of pull request jobs, local configuration, logs and the repository. Manual retries must select the existing tag as both the workflow ref and the tag input.

| Input | Source and format |
| --- | --- |
| `VELA_DESKTOP_UPDATE_PUBLIC_KEY` | Repository variable, base64 Ed25519 SPKI DER, pinned by Vite at build time |
| `VELA_DESKTOP_UPDATE_PRIVATE_KEY` | Signing step secret, matching base64 PKCS#8 DER |

The macOS release step explicitly sets `VELA_DESKTOP_MAC_SIGNING=personal` alongside `VELA_DESKTOP_RELEASE=1` and the public key. From the repository root, `bash apps/desktop/scripts/package-macos.sh` uses the existing `TAG`, `RUNNER_TEMP`, `VELA_DESKTOP_INCLUDE_DMG` (`1` by default, or `0` for `.tar.gz`-only releases), and an empty `assets/` directory. Forge seals the release app ad hoc, packages `.tar.gz` with fast gzip (`pigz -1` or `tar --options gzip:compression-level=1`), and when `VELA_DESKTOP_INCLUDE_DMG=1`, builds and ad-hoc signs the `.dmg` in parallel (`UDZO` `zlib-level=1`). This path needs no Apple credentials. When cutting a release from Apple Silicon via `bun run release desktop <version>` (supporting `--no-dmg`, `--with-dmg`, and `--full-check`), `scripts/release.ts` verifies that `CI Full Offline` passed on `origin/main` so local release preflight skips redundant full test runs and runs `sdk:build` + `check:static` + release-note checks (or fails loudly if `main` CI has not passed), then `apps/desktop/scripts/release-macos-local.sh` packages from the clean tagged checkout, uploads the verified macOS assets in parallel over HTTP/1.1 to the GitHub Draft Release alongside GitHub Actions `package-linux`, and stamps a completion marker (`<!-- vela-macos-ready: dmg,tar.gz -->` or `<!-- vela-macos-ready: tar.gz -->`) onto the Draft Release body; `github-release` (sole `desktop-release` environment gate) waits for that marker, independently runs `apps/desktop/scripts/verify-macos-archive.ts` (version, release bundle ID, and pinned public key), signs `desktop-update.json`, verifies the exact remote asset set, restores clean release notes while publishing, and optionally dispatches `vela-website` (`vela-released`). Tag pushes default to `VELA_DESKTOP_INCLUDE_DMG=0` so `--no-dmg` releases publish on the initial tag push while Draft Releases carrying `<!-- vela-macos-ready: dmg,tar.gz -->` (from `--with-dmg` or the local default) still include and sign the `.dmg`; manual `workflow_dispatch` runs control `.dmg` inclusion via `inputs.include_dmg`. Use `bun run release desktop --upload-macos [--no-dmg|--with-dmg]` to retry local macOS upload, or dispatch `Release Desktop` with `build_macos=true` (and optional `include_dmg`) for a hosted macOS fallback. For a trusted local first build, set the same three build inputs and run `bun run desktop:package`. Follow the [first installation instructions](../../docs/upgrading.md#personal-mac-installation).

The installed updater checks the Apple Silicon executable, sealed release ID, version, build policy and pinned key on both apps. The bundled CLI uses the same updater and GUI confirmation. Changing the key or signing policy requires another trusted manual install. Authenticate the initial Linux download with an independently obtained public key.

Omitting the signing policy or selecting `developer-id` requires the strict release path. Supply `VELA_APPLE_TEAM_ID`, the base64 Developer ID Application PKCS#12 `VELA_MAC_CERTIFICATE`, `VELA_MAC_CERTIFICATE_PASSWORD`, the base64 App Store Connect .p8 `VELA_APPLE_API_KEY`, `VELA_APPLE_API_KEY_ID` and `VELA_APPLE_API_ISSUER` only to that protected macOS step. It uses a temporary keychain, hardened runtime and timestamp, then notarizes and staples the app and DMG separately. Updates require the same Developer ID team, notarization and macOS assessment. Missing credentials or failed checks stop the operation.

After both packaged checks, the publisher signs the manifest covering every asset declared in `desktop-update.json`, verifies the draft by downloading and checking every declared asset plus ensuring no unsigned extra assets are attached, and restores clean release notes on publication. Retry a failed draft using the same tag. A published retry verifies the existing bytes without replacing them. Investigate any published mismatch and issue a new version.

### Offline checks

Run `bun run test ./apps/desktop/test/{update-feed,macos-update,desktop-update}.test.ts` from the repository root after `bun install --frozen-lockfile`. The fixtures use ephemeral keys and fake transports. On macOS they also check real ad-hoc signatures on disposable app bundles. They cannot verify system authorization, Keychain prompts, Apple notarization or remote publication. Dev and Test builds cannot use release updates.

To verify a published release in ~3 seconds without re-downloading hundreds of megabytes of binaries, run `bun apps/desktop/scripts/verify-published-release.ts <tag>` (or `bun run release desktop --verify [--dispatch-website]` from the tagged checkout). It downloads only the ~1 KB `desktop-update.json`, verifies its Ed25519 signature and the installed `/Applications/Vela.app` public key (unless `--skip-installed-key` is passed), checks release immutability, and matches every signed asset's size and SHA-256 against GitHub's immutable Release API `digest` (plus any matching files in `--local-dir <dir>`).

To verify a full locally downloaded release directory from its tagged checkout, set `TAG` and the independently trusted `VELA_DESKTOP_UPDATE_PUBLIC_KEY`, then run `bun apps/desktop/scripts/update-feed.ts verify <directory>` with the manifest and every asset declared in `desktop-update.json`.
