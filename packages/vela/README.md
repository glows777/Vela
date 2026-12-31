# Vela

Website: [velab.si](https://velab.si) · Package: [@glows777/vela](https://www.npmjs.com/package/@glows777/vela) · Desktop: [GitHub Releases](https://github.com/glows777/Vela/releases)

Vela is a self-hosted AI coworker and multi-agent workbench. Run **Vela Desktop** as a single-core workbench combining file-backed **Projects** and a multi-machine **Herdr client** over `herdr-core` (paired with native **Vela for iPhone** over the Mobile Host Bridge), or use the headless **terminal CLI**, **TypeScript SDK**, and resident SQLite WAL **`vela daemon`** for **Lark** group chats and custom channels.

The CLI and SDK follow [pi](https://github.com/earendil-works/pi): the same agent loop with no turn limit, and pi's CLI modes and keybindings. On top of that foundation, `@glows777/vela` adds a resident single-writer SQLite WAL daemon (`vela daemon`, `~/.vela/vela.db`), a standard [`ChannelAdapter`](https://github.com/glows777/Vela/tree/main/docs/channels-reference.md) interface with **Lark** WebSocket group chats built in, managed Git worktrees, TypeScript [extensions](https://github.com/glows777/Vela/tree/main/docs/extensions.md), [MCP servers](https://github.com/glows777/Vela/tree/main/docs/mcp.md), scoped memory, routines, and optional [Docker execution environments](https://github.com/glows777/Vela/tree/main/docs/docker.md). Independently, the Electron **Desktop** app (`desktop-v…` releases) runs **`ProjectRuntime` + `HerdrRuntime`** directly over `herdr-core` — spawning **zero `vela daemon` child processes** on cold start — to coordinate **Projects** and steer `claude`, `codex`, `pi`, `agy`, and `vela` CLIs across local and remote SSH machines.

## Projects & Headless Daemon

Vela provides two cleanly separated runtime layers depending on whether you are working interactively on desktop/mobile or hosting headless chat bots and SDK services:

- **Desktop Projects (single-core over `herdr-core`):** File-backed workspaces under `~/.vela/projects/<slug>/` (`project.json`, `instructions.md`, `MEMORY.md` + topic memory files, `library/`, `routines.json`) orchestrated by `ProjectRuntime` + `HerdrRuntime` over built-in Streamable HTTP `vela-project-mcp` (`POST /mcp` on loopback, `POST /v1/projects/mcp` over Host Bridge) under `.projects-controller.lock` (`0600`) with zero `vela daemon` spawned on cold start. Features symmetric dual floating cards — a left `240px` navigation card, a center **Main Coordinator** supporting clickable `[[thread:<id>]]` pills, **`Start new threads`** batch proposals, **Handoff Main**, and 3-button cross-project messaging approvals (**Allow once** / **Always allow** / **Deny**), and a right `440px` **`Overview`** card with strictly three tabs (**Threads**, **Library**, **Routines**) — plus borderless 3-Tab **Project Settings** (**General**, **Memory**, **Repositories**) and isolated local/remote Git worktree worker threads.
- **Headless CLI, Lark & SDK daemon (`vela daemon`):** Persistent SQLite WAL runtime (`~/.vela/vela.db`) for **Lark** group chats over Lark's outbound WebSocket long connection (no public URL required) and custom [`ChannelAdapter`](https://github.com/glows777/Vela/tree/main/docs/channels-reference.md) transports. Quick questions are answered in the group while larger jobs open a topic with a live progress card, Steer/Stop controls, managed Git worktrees, FTS5 full-text search, scoped memory (with Dream consolidation), routines, and optional [Docker execution environments](https://github.com/glows777/Vela/tree/main/docs/docker.md).

## Vela Desktop & Herdr client

[Vela Desktop](https://github.com/glows777/Vela/tree/main/docs/desktop.md) (`desktop-v…` macOS Apple Silicon `macos-arm64.tar.gz` — plus optional `.dmg` on `--with-dmg` releases — and Linux x64 `linux-x64.tar.gz` bundles on [GitHub Releases](https://github.com/glows777/Vela/releases), with signed Ed25519 updates and the bundled `vela` CLI) pairs **Projects** with a full **Herdr client** over `herdr-core`:

- **Multi-machine GUI for coding agents:** Connect to `herdr-core` on your local machine and remote SSH/`--via` hosts to view and steer **Claude Code** (`claude`), **Codex** (`codex`), **`pi`**, **Antigravity (`agy`)**, and local or remote **Vela CLI** (`vela`) sessions in one **Mono** workbench. Sort **Agents** by space, recent, status, or name, choose **Floating card** or **System** alerts, turn-completion rules, per-agent/space muting, and Bark/Lark webhooks in **Settings → Notifications**, manage remote machines and Mobile Bridge in **Settings → Devices & Mobile**, use Space context menus, and jump straight to `Herdr.app` with **Open in Herdr ↗**.
- **Lossless structured streaming & 60fps reveal:** Pure JSONL incremental delivery (`50ms` local `fs.watch`, `800ms` remote working poll) for `claude`, `codex`, and `agy` — with zero PTY prose scraping — plus in-band lossless **`OSC 7599`** structured streaming for local and remote `pi` and `vela` CLI sessions, velocity-paced at 60fps with unified collapsible **Thought + Commands** blocks, automatic upward-scroll history pagination, and in-chat search (`⌘F` / `Ctrl+F`).
- **Local & remote Git worktrees, PR/CI badges, and safe cleanup:** Launch isolated linked worktrees locally or on remote SSH hosts (supporting `.vela/worktree-setup.sh`) from **New agent**, sidebar spaces, **Home**, or the `⌘N` quick launcher (`Tab`). Agent rows display throttled `#N` GitHub PR badges with CI status dots and `Landed` status indicators, and closing or removing a worktree agent opens a safe cleanup preview detailing dirty files, unpushed commits, and `Landed` state before force removal.
- **Artifacts & Intelligent UI v2:** Render inline Mermaid diagrams and standalone artifacts inside isolated `vela-artifact://<token>/` sandboxes with offline React 19 JSX/TSX preview, full-bleed `PanZoomCanvas` inspection, bundled **Open Artifacts** started on demand, and **SEP-1865 MCP Apps** (`<McpAppFrame />`). Stream full-message **Intelligent UI** MDX replies inline (Markdown prose interleaved with `<vela-js>` state blocks, live `{expr}` interpolations, and native Vela JSX primitives, plus `/ui` shortcut) inside a dedicated QuickJS-NG WASM sandbox (`16 MiB` memory cap, `30 ms` CPU interrupt) on Desktop and Apple `JavaScriptCore` on iOS.
- **Native controls, `/btw` Side Chat, `⌘J` Terminal, and Workspace sidebar:** Switch Model, Reasoning Effort / Thinking, and Mode from the composer toolbar, ask read-only `/btw` & `/side` parallel side questions across all five engines, monitor the **Context Usage Ring**, invoke `/` commands and Skills, switch split panes (`[ 1 | 2 ]`), toggle GUI **Chat** and interactive `@xterm/xterm` **Terminal** mode (`⌘J` / `Ctrl+J`, with Space Terminals sub-tabs and default terminal profile inheritance), and use the adaptive right sidebar (**Artifacts**, **Files**, **Changes**, **Commits**).
- **Mono default + multi-theme, Local Integrations, i18n, and Vela for iPhone:** Ships **Mono** as the default Light/Dark theme alongside **Vela** (Paper & ink), **Soft Dark**, **Linen**, **Pacific**, **Dusk**, High contrast, custom **OKLCH** accents with WCAG AA contrast enforcement, and live English (`en`) / Simplified Chinese (`zh-Hans`) localization across a 7-tab Settings workbench with `⌘F` instant search. Manage Vela's opt-in `intelligent-ui` skill, shared artifact plugins, host-context prompt injection, external hooks, and `~/.local/bin/vela` CLI launcher in **Settings → Integrations**, and pair **Vela for iPhone** ([apps/mobile](https://github.com/glows777/Vela/tree/main/apps/mobile/README.md) — iOS 26 native Mono + Liquid Glass, zero `WKWebView`) over private Tailscale HTTPS via **Settings → Devices & Mobile**.

See the [Vela Desktop guide](https://github.com/glows777/Vela/tree/main/docs/desktop.md) for setup, socket discovery, shortcuts, and security boundaries.

## Getting started

### Desktop app

Download the latest `desktop-v…` release for macOS (Apple Silicon `Vela-<version>-macos-arm64.tar.gz`, or optional `.dmg` when published) or Linux (x64 `Vela-<version>-linux-x64.tar.gz`) from [GitHub Releases](https://github.com/glows777/Vela/releases). On Apple Silicon, follow [Personal Mac installation](https://github.com/glows777/Vela/tree/main/docs/upgrading.md#personal-mac-installation) to verify the download, extract `Vela.app`, and move it to `/Applications`. The Desktop app includes the `vela` CLI (installable from **Settings → Integrations → Command line**).

### CLI & daemon

Vela needs Node.js 22.18 or newer, or Bun 1.4 or newer.

```bash
npm install -g @glows777/vela
```

Run Vela in the folder it should work in:

```bash
cd /path/to/project
vela
```

On first run the setup wizard asks for a provider and how to sign in, lets you select a model, sends one small verification request (it may incur a charge) and asks for a thinking level. It then offers **Connect Lark**; choose **Not now** here and connect the bot in the next step. When the wizard finishes, Vela opens the terminal UI; leave it with Ctrl+D on an empty editor before running the next command. Run `vela setup` to change the model or sign-in later.

Connect a Lark group. Create a custom app first as described in [Channels](https://github.com/glows777/Vela/tree/main/docs/channels.md#lark), then run:

```bash
vela setup lark
```

The wizard asks for the App ID and App Secret, checks them against Lark, then waits while you mention the bot in the group. Confirm the group to enable it. **Every member of an enabled group has full access to Vela's tools.**

Start the background daemon:

```bash
vela daemon start
```

It runs as the single-writer local daemon on `<VELA_DIR>/vela-ipc.sock`. To run it under a service manager such as systemd, follow [Deploy `vela daemon`](https://github.com/glows777/Vela/tree/main/docs/deploy.md).

No API key yet? `VELA_MODEL=mock vela` runs a built-in offline demo model. See the [quickstart](https://github.com/glows777/Vela/tree/main/docs/quickstart.md) for every setup screen and for manual provider configuration.

## Use the SDK

```bash
npm install @glows777/vela
```

```ts
import { createRuntime, loadConfig } from '@glows777/vela'

// Built-in anthropic / openai / openrouter / deepseek providers plus ~/.vela/config.json
const { providers, credentials } = loadConfig({ env: process.env })

const runtime = createRuntime({
  defaultModel: 'anthropic/claude-opus-4-8',
  providers,
  credentials,
  hostEnv: process.env,
})
await runtime.ready()
const project = await runtime.projects.create({ name: 'main', cwd: process.cwd() })
const sessionId = project.hubSessionId!

const off = runtime.events.subscribeDeltas((delta) => {
  if (delta.sessionId === sessionId && delta.type === 'text_delta')
    process.stdout.write(delta.delta)
})
await runtime.prompt(sessionId, { text: 'Summarize the README in this folder' })
await runtime.waitForIdle(sessionId)
off()
await runtime.dispose()
```

The SDK reads no environment variables by default (`hostEnv` defaults to `{}`). Pass `ephemeral: true` for an in-memory SQLite runtime whose temporary directory is deleted by `dispose()`. See the [SDK docs](https://github.com/glows777/Vela/tree/main/docs/sdk.md) and the runnable [examples](https://github.com/glows777/Vela/tree/main/examples/).

## Use it from the terminal

Vela is also an agent in the folder you start it in: ask for a task and it reads files, runs commands and edits code until it is done, showing each tool call. Run it non-interactively with `-p`, pipe input in, or manage standalone sessions via `vela sessions`:

```bash
vela -p "List the TODOs in src/"
git diff | vela -p "Review this change"
vela sessions list --json
```

See [CLI](https://github.com/glows777/Vela/tree/main/docs/cli.md) for flags, run modes, `vela sessions`, and keys.

## Documentation

- [Quickstart](https://github.com/glows777/Vela/tree/main/docs/quickstart.md)
- [Vela Desktop & Herdr client](https://github.com/glows777/Vela/tree/main/docs/desktop.md): single-core Projects, multi-machine Herdr client, JSONL + `OSC 7599` live streaming, local/remote Git worktrees, sandboxed Artifacts & MCP Apps, full-message streaming Intelligent UI, `Settings → Integrations`, Mobile Host Bridge, Mono/multi-theme & i18n, and shortcuts
- [Vela for iPhone](https://github.com/glows777/Vela/tree/main/apps/mobile/README.md): native iOS 26 Mono + Liquid Glass client for Projects and Herdr over the Tailscale Mobile Host Bridge (zero `WKWebView`)
- Using the CLI: [CLI](https://github.com/glows777/Vela/tree/main/docs/cli.md), [settings](https://github.com/glows777/Vela/tree/main/docs/settings.md) (including managed worktrees), [models](https://github.com/glows777/Vela/tree/main/docs/models.md), [tools](https://github.com/glows777/Vela/tree/main/docs/tools.md), [sessions](https://github.com/glows777/Vela/tree/main/docs/sessions.md), [upgrading](https://github.com/glows777/Vela/tree/main/docs/upgrading.md)
- Automating: [JSON mode](https://github.com/glows777/Vela/tree/main/docs/json.md), [SDK](https://github.com/glows777/Vela/tree/main/docs/sdk.md) (`connectRuntime()`, `createRuntime()`)
- Serving chats & background service: [channels](https://github.com/glows777/Vela/tree/main/docs/channels.md), [Docker execution environment](https://github.com/glows777/Vela/tree/main/docs/docker.md), [deploy `vela daemon`](https://github.com/glows777/Vela/tree/main/docs/deploy.md) under a dedicated user with systemd
- Building on Vela: [SDK](https://github.com/glows777/Vela/tree/main/docs/sdk.md), [extensions](https://github.com/glows777/Vela/tree/main/docs/extensions.md), [built-in extensions](https://github.com/glows777/Vela/tree/main/docs/built-in-extensions.md), [MCP servers](https://github.com/glows777/Vela/tree/main/docs/mcp.md), [channel reference](https://github.com/glows777/Vela/tree/main/docs/channels-reference.md), [testing](https://github.com/glows777/Vela/tree/main/docs/testing.md), [session format](https://github.com/glows777/Vela/tree/main/docs/session-format.md)
- [Security](https://github.com/glows777/Vela/tree/main/docs/security.md): Local sessions run tools with your permissions by default; configured [Docker environments](https://github.com/glows777/Vela/tree/main/docs/docker.md) isolate session file/shell tools in a container while extensions and daemon operations still run on the host. Read this before running Vela on untrusted input.

## Packages

Vela publishes a single npm package, [`@glows777/vela`](https://github.com/glows777/Vela/tree/main/packages/vela) (alongside the private Electron desktop workspace under [`apps/desktop`](https://github.com/glows777/Vela/tree/main/apps/desktop)).

| Package | What it contains |
| --- | --- |
| [`@glows777/vela`](https://github.com/glows777/Vela/tree/main/packages/vela) | The `vela` CLI, TUI, `vela daemon`, Runtime SDK (`createRuntime`, `connectRuntime`, daemon lifecycle, `createLarkChannelAdapter`, config & auth helpers), `@glows777/vela/extension-api`, `@glows777/vela/testing`, and built-in daemon/runtime capabilities |

## Development

```bash
git clone https://github.com/glows777/Vela
cd Vela
bun install
bun run build
VELA_MODEL=mock bun run start
bun run test
```

See [CONTRIBUTING.md](https://github.com/glows777/Vela/tree/main/CONTRIBUTING.md) for the checks to run before a pull request.

## License

[MIT](https://github.com/glows777/Vela/tree/main/LICENSE)
