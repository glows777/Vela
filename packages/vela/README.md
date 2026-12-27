# Vela

Website: [velab.si](https://velab.si) · Package: [@glows777/vela](https://www.npmjs.com/package/@glows777/vela) · Desktop: [GitHub Releases](https://github.com/glows777/Vela/releases)

Vela is a self-hosted AI coworker and multi-agent workbench. Run **Projects** for your team's Lark group chats or local repositories over a durable daemon, steer local and remote coding agents across machines through Vela Desktop's **Herdr client**, or use the **terminal CLI** and **TypeScript SDK** directly.

The CLI and SDK follow [pi](https://github.com/earendil-works/pi): the same agent loop with no turn limit, and pi's CLI modes and keybindings. On top of that foundation, Vela adds a resident single-writer SQLite WAL daemon (`vela daemon`), Local and Lark **Projects** with managed Git worktrees, a native Electron **Desktop** app (`desktop-v…` releases) with a multi-machine **Herdr client** for `claude`, `codex`, `pi`, `agy`, and `vela` CLIs, a standard [`ChannelAdapter`](https://github.com/glows777/Vela/tree/main/docs/channels-reference.md) interface with Lark built in, TypeScript [extensions](https://github.com/glows777/Vela/tree/main/docs/extensions.md), [MCP servers](https://github.com/glows777/Vela/tree/main/docs/mcp.md), scoped memory, routines, and optional [Docker execution environments](https://github.com/glows777/Vela/tree/main/docs/docker.md).

## Projects (Local + Lark)

Organize ongoing work in **Local Workspace projects** (pointing at a folder or repository on your machine) or **Lark group projects** (connected over Lark's outbound WebSocket long connection — no public URL required):

- **Coordinator Main Session + Threads drawer:** Each project has one persistent Main coordinator session (its Hub) plus a Threads drawer for spawned worker threads and Lark topics. In Lark, quick questions are answered in the group while larger jobs open a topic with a live progress card, Steer/Stop controls, group notes, and scheduled wake-ups.
- **Multi-engine Desktop Projects & Herdr:** Run interactive `claude`, `codex`, `pi`, `agy`, or `vela` CLI sessions in Vela Desktop Projects and Herdr across local and remote SSH machines, while `@glows777/vela` hosts the built-in `vela` engine and custom `AgentDriver` plugins.
- **Managed Git worktrees & Changes diff:** Worker threads and topics in Git repositories run in isolated managed worktrees with in-app **Changes** and **Branch changes** diff review.
- **Decision cards & durable runtime:** Pending tool approvals, choices, and `wait_for_input` questions surface inline and in the unified **Home → Needs you** inbox. Sessions, branches, FTS5 full-text search, memory (with Dream consolidation), routines, and usage all persist in SQLite WAL (`~/.vela/vela.db`) under `vela daemon`.

## Vela Desktop & Herdr client

[Vela Desktop](https://github.com/glows777/Vela/tree/main/docs/desktop.md) (`desktop-v…` macOS Apple Silicon `.dmg` and Linux x64 `.tar.gz` bundles on [GitHub Releases](https://github.com/glows777/Vela/releases), with signed Ed25519 updates and the bundled `vela` CLI) pairs **Projects** with a full **Herdr client** over `herdr-core`:

- **Multi-machine GUI for coding agents:** Connect to `herdr-core` on your local machine and remote SSH hosts to view and steer **Claude Code**, **Codex**, **`pi`**, **Antigravity (`agy`)**, and local or remote **Vela CLI** sessions in one Paper & Ink interface. Sort **Agents** by space, status, or name, manage remote SSH/`--via` machines and notifications (including turn-completion alerts and per-agent/space muting) in **Settings → Herdr**, use Space context menus, and jump straight to `Herdr.app` with **Open in Herdr ↗**.
- **Real-time live streaming across all five engines:** Persistent observe-only PTY streaming (`@xterm/headless`) for `claude`, `codex`, `pi`, and `agy` (including live thinking and prose for `pi` and `agy`) plus direct `vela daemon` delta streaming for local `vela` CLI sessions, velocity-paced at 60fps with unified collapsible `Thought + Commands` blocks, automatic upward-scroll history pagination, and in-chat search (`⌘F` / `Ctrl+F`).
- **Native controls, `/btw` Side Chat, and `/` Skills:** Switch Model, Reasoning Effort / Thinking, and Mode from the composer toolbar (`claude` and `agy` live Model/Effort/Mode; `pi` and `vela` live Model and Effort/Thinking; `codex` live `Default ↔ Plan` Mode with terminal-guided Model/Effort), ask read-only `/btw` & `/side` parallel side questions across all five engines, monitor the circular **Context Usage Ring**, and invoke per-engine `/` commands and Skills (with automatic switch to interactive **Terminal** mode for TUI-only commands).
- **Chat/Terminal mode switch, Workspace right sidebar, and finished sessions:** Switch split panes in the active tab (`[ 1 | 2 ]`), toggle the main stage between GUI **Chat** and interactive `@xterm/xterm` **Terminal** mode (`⌘J` / `Ctrl+J`, with Space Terminals sub-tabs and `+` new shell), use the adaptive right sidebar (**Files**, **Changes** with inline stage/unstage/commit, and **Commits** with history/diffs/push) across both Herdr agents and Projects, respond to truth-driven `blocked` approval cards (or jump straight to the next agent needing input with `⌥⌘]`), and inspect, relaunch, or remove finished sessions cleanly.
- **Paper & Ink themes:** Switch among five Light/Dark palettes (**Vela**, **Mono**, **Linen**, **Pacific**, **Dusk**), customize an **OKLCH accent color** with WCAG AA contrast enforcement, and scale chat/terminal text (`12px`–`18px`) and persisted window zoom.

See the [Vela Desktop guide](https://github.com/glows777/Vela/tree/main/docs/desktop.md) for setup, socket discovery, shortcuts, and security boundaries.

## Getting started

### Desktop app

Download the latest `desktop-v…` release for macOS (Apple Silicon) or Linux (x64) from [GitHub Releases](https://github.com/glows777/Vela/releases). On Apple Silicon, follow [Personal Mac installation](https://github.com/glows777/Vela/tree/main/docs/upgrading.md#personal-mac-installation) first. The Desktop app includes the `vela` CLI (installable from **Settings → Integrations → Command line**, also linked from **Settings → General → Command line**).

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
- [Vela Desktop & Herdr client](https://github.com/glows777/Vela/tree/main/docs/desktop.md): Projects (Local + Lark), multi-machine Herdr client, live streaming, Model/Effort/Mode controls, `/btw` Side Chat, `⌘J` Chat/Terminal switch, adaptive `Files`/`Changes`/`Commits` sidebar, themes, and shortcuts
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
