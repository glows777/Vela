# Vela documentation

Vela is a self-hosted AI coworker for your team's group chats. You run it on your own machine with the model you choose; Lark ships built in. It is built on a terminal agent and TypeScript SDK. In a group chat it answers short questions, opens a topic for each larger task and keeps that topic's progress up to date. On its own, the same agent takes a task and a working folder, and reads files, runs commands, edits code and searches until the task is done.

## Run Vela in group chats

- [Channels](channels.md): enabling chats, topics, schedules, costs and permissions.
- [Deploy](deploy.md): run `vela daemon run` under a dedicated user.
- [Security](security.md): what a chat member can make Vela do, and how to limit it.

## Use Vela in your terminal

New to Vela? Follow the [Quickstart](quickstart.md) to install it, connect a model and run your first task.

- [CLI](cli.md): options, run modes, keybindings and slash commands.
- [Models](models.md): built-in providers, `providers` config, thinking levels and the offline demo model.
- [Settings](settings.md): `config.json`, the data directory, project trust, `AGENTS.md`, skills and prompt templates.
- [Tools](tools.md): the built-in tools the model can call.
- [Sessions and context](sessions.md): continuing sessions, queued messages and compaction.
- [Upgrading to v0.9](upgrading.md): unified `config.json`, tool renames, and removed v0.8 options.

## Run Vela Desktop

Choose a `desktop-v…` release. On an Apple Silicon Mac, open the `.dmg` and drag Vela into Applications. On x64 Linux, extract the `.tar.gz` and run `Vela` from the extracted directory. [GitHub Releases](https://github.com/glows777/Vela/releases)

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
- [Architecture handbook](architecture/README.md): deep-dive design documentation covering domain model, two-layer durability, sandbox boundaries, worktrees, multi-engine drivers, channels, clients, and engineering guardrails.

Runnable examples are in [examples/](../examples/).

## Work safely

By default, Vela's tools run on the host with your user's permissions and no local OS sandbox. Sessions bound to a configured Docker environment run their file and shell tools inside that container, while extensions and daemon operations always execute on the host. Read [Security](security.md) before running Vela on untrusted repositories, connecting a channel or leaving it unattended. For a background service, [deploy `vela daemon`](deploy.md) under a dedicated user.
