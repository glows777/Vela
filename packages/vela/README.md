# Vela

Website: [velab.si](https://velab.si) · Package: [@glows777/vela](https://www.npmjs.com/package/@glows777/vela)

Vela is a self-hosted AI coworker for your team's group chats. You run it on your own machine with the model you choose; Lark ships built in. It is built on a terminal agent and TypeScript SDK.

Add Vela to a group chat and it works like a teammate: it answers short questions in the group, opens a topic for each larger task, keeps the topic's progress card up to date, remembers what the group told it and can wake itself on a schedule. Chat platforms plug in through a standard [channel](https://github.com/glows777/Vela/tree/main/docs/channels-reference.md) interface; Lark (Feishu) ships built in. Configure your model and channels on a machine you trust and enable the chats you want it in.

Underneath is a general agent you can also use on its own. Give it a task and a working folder, and it reads files, runs commands, edits code and fetches web pages until the task is done. Use it in your terminal, script it with JSON mode, connect over the local daemon socket with `connectRuntime()`, or embed it as an SDK that runs many sessions in one process. Extend it with plain TypeScript [extensions](https://github.com/glows777/Vela/tree/main/docs/extensions.md) that add tools, slash commands and model providers, plug in chat platforms through [`ChannelAdapter`](https://github.com/glows777/Vela/tree/main/docs/channels-reference.md), or connect [MCP servers](https://github.com/glows777/Vela/tree/main/docs/mcp.md).

The CLI and SDK follow [pi](https://github.com/earendil-works/pi): the same agent loop with no turn limit, and pi's CLI modes and keybindings. Vela adds concurrent sessions, a resident single-writer daemon (`vela daemon`), first-class managed Git worktrees, pluggable external agent drivers (`claude-code`, `codex`, `pi`) alongside the built-in `vela` driver, a native Desktop workbench (`desktop-v…` releases on [GitHub Releases](https://github.com/glows777/Vela/releases)), a standard channel interface with enabled-chat lists, per-chat and per-session `tools`, and built-in memory, web, MCP and background task support.

## Getting started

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

Vela is also an agent in the folder you start it in: ask for a task and it reads files, runs commands and edits code until it is done, showing each tool call. Run it non-interactively with `-p`, or pipe input in:

```bash
vela -p "List the TODOs in src/"
git diff | vela -p "Review this change"
```

See [CLI](https://github.com/glows777/Vela/tree/main/docs/cli.md) for flags, run modes and keys.

## Documentation

- [Quickstart](https://github.com/glows777/Vela/tree/main/docs/quickstart.md)
- Using the CLI: [CLI](https://github.com/glows777/Vela/tree/main/docs/cli.md), [settings](https://github.com/glows777/Vela/tree/main/docs/settings.md) (including managed worktrees & external drivers), [models](https://github.com/glows777/Vela/tree/main/docs/models.md), [tools](https://github.com/glows777/Vela/tree/main/docs/tools.md), [sessions](https://github.com/glows777/Vela/tree/main/docs/sessions.md)
- Running Vela Desktop: `desktop-v…` macOS `.dmg` & Linux `.tar.gz` bundles on [GitHub Releases](https://github.com/glows777/Vela/releases)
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
