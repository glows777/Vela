# Vela documentation

Vela is a self-hosted AI coworker and multi-agent workbench. Use **Vela Desktop** as a single-core workbench combining file-backed **Projects** and a multi-machine **Herdr client** over `herdr-core` (paired with native **Vela for iPhone** over the Mobile Host Bridge), or run the headless `pi`-style terminal **CLI**, TypeScript **SDK**, and SQLite WAL **`vela daemon`** for **Lark** group chats and custom channels.

## Run Vela in group chats

- [Channels](channels.md): enabling chats, topics, managed worktrees, schedules, costs and permissions.
- [Docker execution environment](docker.md): container isolation, `environments.<name>` boundary valves (`env`, `credentials`, `skills`, `mcp`, `prompts`) and restricted egress.
- [Deploy](deploy.md): run `vela daemon run` under a dedicated user.
- [Security](security.md): what a chat member can make Vela do, and how to limit it.

## Use Vela in your terminal

New to Vela? Follow the [Quickstart](quickstart.md) to install it, connect a model and run your first task.

- [CLI](cli.md): options, run modes, keybindings and slash commands.
- [Models](models.md): built-in providers, `providers` config, thinking levels and the offline demo model.
- [Settings](settings.md): `config.json`, managed Git worktrees, the data directory, project trust, `AGENTS.md`, skills and prompt templates.
- [Tools](tools.md): the built-in tools the model can call.
- [Sessions and context](sessions.md): continuing sessions, standalone CLI workspace sessions, queued messages and compaction.
- [Upgrading Vela](upgrading.md): v0.10.x to v0.11.0 notes and v0.9 breaking migration guide.

## Run Vela Desktop

- [Vela Desktop](desktop.md): single-core Electron workbench combining **Projects** (`ProjectRuntime`, file-backed under `~/.vela/projects/<slug>/` with symmetric dual floating cards, Main Coordinator, 4-state Threads, Library, Routines, 3-Tab Project Settings, and built-in per-session `vela-project-mcp` tools — zero `vela daemon` on cold start) with the multi-machine **Herdr client** (`herdr-core` local & SSH coding agents, pure JSONL + lossless `OSC 7599` live streaming, local/remote Git worktrees with PR/CI badges and safe cleanup, sandboxed **Artifacts** & **MCP Apps**, full-message streaming **Intelligent UI**, `Settings → Integrations` hub, **Mobile Host Bridge**, **Mono** default + multi-theme palettes, and `en` / `zh-Hans` localization).

Choose a `desktop-v…` release on [GitHub Releases](https://github.com/glows777/Vela/releases). On Apple Silicon, download `Vela-<version>-macos-arm64.tar.gz` (used for both first-time installs and in-app updates), follow the [personal Mac installation instructions](upgrading.md#personal-mac-installation) to verify the release, extract `Vela.app`, and move `Vela.app` to `/Applications`; when a release also includes `Vela-<version>-macos-arm64.dmg` (`--with-dmg` builds or bridge releases such as `desktop-v0.17.3`), you can instead verify and open the `.dmg` and drag `Vela.app` to `/Applications`. On x64 Linux, extract `Vela-<version>-linux-x64.tar.gz` and run `Vela` from the extracted directory.

Older installations need one manual install of a release with the signed update feed. That build pins the public key for future downloads. Stable builds follow stable Desktop releases and release candidates follow the `-rc.N` channel. Desktop versions are independent of the npm package.

## Preview Vela on iPhone

Open `apps/mobile/Vela.xcodeproj` (iOS 26.0+) from a checkout to try the interactive Paper Press onboarding, Mono + Liquid Glass shell, Tailscale Host Bridge pairing, native **Projects** (Main Coordinator, 4-state Threads, Library, Routines, and cross-project P2P approvals), and full **Herdr** chat/terminal parity (host-projected `CanonicalDisplaySegment` rendering, native Intelligent UI & Artifact cards with zero `WKWebView`, Rewind & Branch, Scheduled Send, Sleep/Wake, Archived Chats, and cross-machine transcript search). The [iPhone guide](../apps/mobile/README.md) covers SwiftPM testing, QR/URL pairing, Xcode simulator tests, and one-command device re-signing.

## Automate or embed Vela

- [JSON mode](json.md) streams the events of one run as JSON lines.
- The [SDK](sdk.md) embeds Vela in your application (`createRuntime()`) or connects over the local daemon socket with `connectRuntime()`; [Packages](sdk.md#packages) describes the package exports.

## Extend Vela

- [Extensions](extensions.md): add tools, slash commands, model providers and channels, and hook into the agent loop.
- [Built-in extensions](built-in-extensions.md): memory, web, Lark and MCP.
- [MCP servers](mcp.md): connect Model Context Protocol servers and use their tools.
- [Channels reference](channels-reference.md): writing a channel, the gateway lifecycle, custom transports, external events and SDK host access.
- [Testing](testing.md): test extensions and SDK code offline with the faux model.
- [Session format](session-format.md): the SQLite session model and JSONL export format.

Runnable examples are in [examples/](../examples/).

## Work safely

By default, Vela's tools run on the host with your user's permissions and no local OS sandbox. Sessions bound to a configured Docker environment run their file and shell tools inside that container, while extensions and daemon operations always execute on the host. Read [Security](security.md) before running Vela on untrusted repositories, connecting a channel or leaving it unattended. For a background service, [deploy `vela daemon`](deploy.md) under a dedicated user.
