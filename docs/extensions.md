# Extensions

Extensions are TypeScript or JavaScript modules that add behavior to Vela: tools the model can call, `/` commands, model providers, message channels, and handlers that watch or change what the agent does.

An extension runs inside the Vela process with the same permissions as the user who started it. It can read files, call the network, see every prompt and tool call, and change tool input and output. Vela does not sandbox extensions. Load only extensions you trust; see [Security](security.md).

The built-in memory, background, todo, web and Lark features are extensions too; see [Built-in extensions](built-in-extensions.md).

Core always installs `auditLog`, including in the SDK with no user extensions and the CLI with `--no-extensions`. After extension factories finish loading, its `tool_call` handlers are registered last so `write` and `edit` audit events record the final rewritten path before execution. An unavailable tool or a blocking or throwing handler stops before auditing. User extensions can ask for confirmation in their own `tool_call` handlers.

## Create and load an extension

An extension is a module whose default export is a function that receives the extension API. Put it in `~/.vela/extensions/hello.ts`:

```ts
import type { VelaExtension } from '@glows777/vela/extension-api'

const hello: VelaExtension = (vela) => {
  vela.registerCommand('hello', {
    description: 'Show a greeting',
    handler: (name, ctx) => {
      ctx.notify(`Hello, ${name || 'world'}!`)
    },
  })
}

export default hello
```

Start `vela` and run `/hello`. If `vela daemon` is already running, restart it (`vela daemon stop` followed by `vela daemon start` or `vela`) after adding or editing files in `~/.vela/extensions/` so the daemon loads the updated module. During development, load a file directly:

```bash
vela -e ./hello.ts
```

There is no build step. Bun imports `.ts` files directly, and Node strips the types (see [TypeScript on Node](#typescript-on-node)).

The factory can be synchronous or `async`. User extensions, explicitly supplied SDK factories and CLI `-e` extensions are host singletons. A trusted project's extensions belong to that project's prepared configuration snapshot: sessions at the same execution location with the same snapshot share a factory instance. Closing the last attached session runs its `onShutdown` handlers once. `session_start` and `session_shutdown` still run per session; use `onShutdown` for connections shared by an instance.

`api.cwd` (called `vela.cwd` in examples) identifies where the factory instance was loaded. In every event handler, `ctx.cwd` and `ctx.session.cwd` identify the session's directory, including when a user-level extension handles another project. User extension configuration stays fixed at host initialization; project settings cannot reconfigure that singleton. A project factory receives its effective user-plus-project configuration.

Project registrations are isolated, not arbitrary JavaScript execution: A and B may register the same tool or command name independently, but a project cannot override a name already registered by the host. Project `registerProvider` calls are reported and refused. Providers, credentials and channel listeners belong to the host. Module imports retain normal JavaScript caching, so this is neither isolation of module globals nor a security sandbox.

## Where extensions load from

The CLI composes two sources:

- **Host:** the Lark listener, storage-owning `memory`, user-discovered extensions, user-listed extensions, and explicit `-e` extensions. Configure `memory` in the user settings: it shares the host data directory and survives the close of an individual project session. Explicit SDK factories are host-owned too.
- **Selected project:** configuration-driven `background`, `todo`, `web` and local `mcp` built-ins, followed by the trusted session project's discovered and listed files. Built-ins come first within their scope. A denied project contributes no project code or settings; user configuration still applies.

Handlers run in stable **host → matching project → core** order. Core audit handlers remain last. Compared with the old flat startup list, user-listed host extensions now precede project-discovered extensions. Opening B does not dispatch A's project handlers for B or change A's registrations.

Project preparation happens at start, resume and relocation, not every wake. An open session keeps its snapshot when settings or MCP configuration changes; a new session gets the new snapshot. The CLI loader keeps the available built-ins in a non-local snapshot, but skips project code and scoped MCP with a diagnostic; neither imports nor spawns on the host. The CLI resolves Docker environments from owner settings. See [group environment configuration](channels.md).

In a discovered directory, each `*.ts`, `*.js` or `*.mjs` file is one extension (`*.d.ts` is skipped), and each subdirectory with an `index.ts`, `index.js` or `index.mjs` is one extension. A directory that itself has an index file is a single extension. Repeated discovered/listed file paths are deduplicated within their source scope; explicitly loaded CLI extension names take precedence over configurable discovery. The auto-discovered directories may be missing.

`config.json` entries are resolved relative to the config file, and `~` expands to the home directory. A missing path is a config error. The same array turns built-ins on and off:

```json
{
  "extensions": ["./extensions/deploy.ts", "-builtin:web", "-builtin:lark"]
}
```

| Entry | Meaning |
|---|---|
| `path/to/file.ts` | Load this `.ts`, `.js` or `.mjs` file |
| `path/to/dir` | Load the directory as one extension if it has an index file, otherwise each extension found in it (as for discovered directories) |
| `-builtin:<name>` | Do not load this built-in |
| `builtin:<name>` or `+builtin:<name>` | Load this built-in again, for example in a project after the user settings disabled it |

Start from the [session defaults](built-in-extensions.md), then apply `builtin:` switches from user `config.json`, trusted workspace `.vela/config.json` and finally session `-e` entries. The last switch for each group wins. A `tools` list can select a default-off tool by name. An explicitly disabled group stays unloaded. Host-owned listener configuration is not relocated with a session. An unknown built-in name is a config error.

`--no-extensions` (or `-ne`) skips configurable built-ins, discovered extensions and those listed in settings. Extensions passed with `-e` still load, and `-e builtin:<name>` loads a single built-in:

```bash
vela --no-extensions -e builtin:memory -e ./hello.ts
```

For host extensions, when an extension fails to import or its factory throws, errors are logged to `logger` and returned by `await runtime.extensionErrors()` (which returns a `Promise<string[]>`) without aborting host startup. Tools and commands it registered before failing stay registered.

A project initialization failure blocks preparation of that project and disposes its partial instance; it does not silently publish partial project registrations.

`/extensions` in interactive mode prepares and lists the active session's host and project extensions with their tools, commands and channels. See [CLI](cli.md) and [Settings](settings.md) for the full flag and settings reference.

### Extension name

Every extension has a name. It sets the prefix of its tool names and selects its config section.

- CLI: the file name without its extension (`hello-tool.ts` is `hello-tool`), or the directory name for `index.ts` files (`deploy/index.ts` is `deploy`).
- SDK: the function's `name` (`const hello: VelaExtension = ...` is `hello`); an anonymous function becomes `extension-1`, `extension-2`, and so on, by position.

### TypeScript on Node

Vela loads `.ts` extensions on Node (`>= 22.18`) through `jiti`, so TypeScript extensions work without a build step:

- Set `"type": "module"` in a nearest parent `package.json` (for example, `~/.vela/extensions/package.json`) for clean ESM resolution if desired.
- You can use standard TypeScript syntax; node_modules packages ship compiled `.js`.
- Import Vela types with `import type { ... } from '@glows777/vela/extension-api'` (tools/hooks) or `import type { ... } from '@glows777/vela'` (channels). Runtime imports from `@glows777/vela`, `@glows777/vela/extension-api`, and `zod` resolve to the extension's own `node_modules` first when present, and otherwise fall back automatically to Vela's host modules on both Node and Bun (including standalone CLI distributions). Other third-party packages should be installed alongside the extension (`package.json` + `node_modules`).

## The extension API

The factory's argument (`vela` below) is an `ExtensionAPI`:

| Member | What it is |
|---|---|
| `vela.cwd` | Directory this extension instance was loaded for: host cwd for user/SDK/explicit extensions, project cwd for project instances |
| `vela.dataDir` | Host-side durable data directory, unchanged by session relocation. Keep an extension's own files in `<dataDir>/<extension name>/`; project instances do not receive isolated storage directories |
| `vela.config` | This extension's config section (see [Configuration](#configuration)); `{}` when none |
| `vela.logger` | Logger (`debug`, `info`, `warn`, `error`). In the CLI it goes to stderr, or to the chat log in interactive mode |
| `vela.registerTool(tool)` | Add a tool the model can call. Returns the registered name |
| `vela.unregisterTool(name)` | Remove a tool this extension registered, by its registered name |
| `vela.registerCommand(name, command)` | Add a `/name` command |
| `vela.registerProvider(name, provider)` | Add a host model provider; project instances are diagnosed and refused |
| `vela.on(event, handler)` | Subscribe to an event. Returns a function that unsubscribes |
| `vela.onShutdown(handler)` | Run once when this instance is disposed: at host disposal for host factories, or after the last attached session closes for a project snapshot. Close resources shared by that instance, such as server connections |

### registerTool

Example: [hello-tool.ts](../examples/extensions/hello-tool.ts)

```ts
import type { VelaExtension } from '@glows777/vela/extension-api'
import { z } from 'zod'

const hello: VelaExtension = (vela) => {
  vela.registerTool({
    name: 'greet',
    description: 'Say hello to someone',
    inputSchema: z.object({ name: z.string().describe('Name') }),
    execute: async ({ name }: { name: string }) => `Hello, ${name}!`,
  })
}

export default hello
```

The model sees the tool as `<extension name>_<tool name>`: `greet` in `hello.ts` becomes `hello_greet`, and in `hello-tool.ts` it becomes `hello-tool_greet`. Characters other than letters, digits, `_` and `-` in the extension name become `_`. When the tool name equals the extension name, or already starts with `<extension name>_`, the prefix is not repeated (the memory extension's `memory` tool is just `memory`, and the mcp extension's tools are `mcp__<server>__<tool>`). The prefix means an extension cannot replace a built-in tool or another extension's tool; registering a name that already exists throws.

| Field | Description |
|---|---|
| `name` | Tool name before the prefix |
| `description` | What the model reads to decide when to call the tool |
| `inputSchema` | Zod schema or `createJsonSchema(...)` from `@glows777/vela/extension-api`; input is validated before `execute` |
| `execute(input, ctx)` | Runs the tool. `ctx.toolCallId` and `ctx.signal` (aborted when the session is interrupted or closed) are available, as are `ctx.onUpdate` and `ctx.requireEnv()` (resolve the execution environment on demand). Return a string, or any value that is sent as JSON. Throw to report an error to the model. To keep structured data apart from what the model reads (pi's `{ content, details }`), return `new ToolExecutionResult(details, textOrContent)` (exported from `@glows777/vela/extension-api`): the model gets the text or canonical `ToolContent` array, `details` is kept in the tool history and is emitted in `tool_finished` / UI details. A third argument `{ isError: true }` makes it an error result |
| `replay` | `'safe'` explicitly allows replay after a crash; default `'unsafe'`. Both the saved attempt and current definition must opt in, with the same input and execution location. Five consecutive interruptions stop automatic replay. Use only for genuinely repeatable tools, never infer it from annotations. |
| `executionMode` | `sequential` (default) runs the call alone within its session (other sessions are not affected); `parallel` runs calls alongside other parallel tool calls |
| `annotations` | Hints about the tool, same as pi and MCP: `readOnlyHint`, `destructiveHint`, `idempotentHint`, `openWorldHint`. Vela does not enforce these hints; a user extension can inspect them |
| `maxResultChars` | Results longer than this (default 51,200) are saved to a file and the model gets a preview and the path to read the rest |
| `hostedOnly` | When `true`, the tool is offered only if the current model declares a same-name hosted equivalent and the tool is allowed. It is never executed locally |
| `exposure` | `direct` (default) puts the tool in the tool list. `deferred` makes the tool discoverable through `tool_search` before the model receives its schema. `model-only` tools are for the model only, and `hidden` tools for neither. See [Tools](tools.md#deferred-tools-and-tool_search) |
| `namespace` | `{ name, description?, instructions? }`: groups related tools (such as one MCP server's). The deferred tool list shows the namespace once instead of each tool, and `tool_search` returns its `instructions` with the tools it loads |
| `searchHint` | Short hint shown next to a deferred tool's name |
| `promptSnippet` | One line for the system prompt's `<tools>` section while the tool is active (pi's `promptSnippet`). A tool without one is not listed there; its definition still reaches the model |
| `promptGuidelines` | Rules for the `<rules>` section while the tool is active (pi's `promptGuidelines`), written as bullet texts without the leading `-`. They disappear when the tool cannot be called, so a session without the tool is never told to use it |
| `channel` | An exact channel name, or `true` for every channel-bound session and no plain SDK session. Tool selection still applies. Omit it to make the tool available to every session |

<a id="tool-image-results"></a>

`ToolContent` is an array of `{ type: 'text', text }` and the same `{ type: 'image', data: base64, mimeType }` used in prompts:

```ts
return new ToolExecutionResult({ source: 'screenshot' }, [
  { type: 'text', text: 'Current screen' },
  { type: 'image', data: pngBase64, mimeType: 'image/png' },
])
```

The `.text` property remains the joined text caption. `.content` is present for an array result. Images are resized after `tool_result` hooks and stored inline in session messages; non-vision requests use placeholders without changing the stored images. Oversized captions have a separate text-only `modelTextPath` in tool history; native details remain in `output`. Failed image results keep their error status and images: vision-capable provider requests get an error-text tool result followed by a request-only user image message, because the AI SDK has no multimodal error-output variant.

`ctx.onUpdate(partialResult)` reports partial output while the tool runs. Each call becomes a `tool_execution_update` event (pi's event and field names), so interactive, print and JSON modes see it; updates after the tool returned are ignored. `bash` sends `{ content: [{ type: 'text', text }] }` with the tail of its output.

Tools are shared by all sessions, and an extension can register and unregister them at any time (the mcp extension does when a server connects or changes its tool list). The session's `tools` selection decides which of its tools the model can call (see [Security](security.md#limit-tools)). See [Tools](tools.md) for the built-in tools.

### registerCommand

Example: [todo-command.ts](../examples/extensions/todo-command.ts)

```ts
vela.registerCommand('todo', {
  description: 'Add a todo; with no arguments, list todos',
  handler: (args, ctx) => {
    ctx.notify(args ? `Added: ${args}` : 'No todos')
  },
})
```

`await runtime.sessions.runCommand(sessionId, '/todo buy milk')` runs the handler with `args` set to `buy milk` (the text after the name, trimmed) and returns `{ handled: true }` instead of sending the text to the model. Calling `runtime.prompt(sessionId, { text: '/todo buy milk' })` sends the text directly to the model without dispatching extension commands. Commands run immediately, even while the session is busy. Names must match `[A-Za-z0-9][\w-]*`; a name already registered by another extension throws.

In interactive mode, Vela's own commands (`/model`, `/extensions`, ...) are checked first, so an extension cannot override them. Extension commands appear in autocomplete. In print mode, `vela -p "/todo buy milk"` runs the command.

### registerProvider

Example: [local-provider.ts](../examples/extensions/local-provider.ts)

```ts
import { createOpenAI } from '@ai-sdk/openai'

vela.registerProvider('local', {
  models: [{ id: 'qwen3:8b', contextWindow: 40_960 }],
  createModel: (id) => createOpenAI({ baseURL: 'http://localhost:11434/v1', apiKey: 'ollama' }).chat(id),
})
```

After this, `local/qwen3:8b` works with `--model`, `/model`, `model` in `config.json`, `createRuntime({ defaultModel })` and `runtime.sessions.setModel()`. `createModel(id, ctx)` returns an AI SDK `LanguageModel`; listed models carry metadata such as the context window (an unlisted field falls back to the built-in catalog when it knows the id), and unlisted ids still work. Provider names are not prefixed. Registering a name that already exists (including the built-in `anthropic`, `openai`, `openrouter` and `deepseek`, and providers from `config.json`) throws.

A provider can take part in `/login`:

- `apiKeyLogin: true` lets `/login` ask for an API key and store it.
- `oauth` is an `OAuthLogin`: `name` (shown in `/login`), `login(interaction, options)` that returns a credential, and `refresh(credential, signal)` that returns a new one. `interaction.notify({ type: 'auth_url', url })` shows the sign-in link, `interaction.prompt()` asks the user for text, and `interaction.signal` is aborted when the user cancels.
- `authSource(credential)` says where the provider's key comes from (shown in `/login`), or returns undefined when it has none; such a provider's models are left out of `/model`.

`await ctx.credential()` returns the stored credential, refreshing an OAuth token that has less than 5 minutes left first. Call it per request, for example in a custom `fetch`, since tokens change:

```ts
vela.registerProvider('corp', {
  models: [{ id: 'corp-large' }],
  oauth: { name: 'Corp SSO', login: corpLogin, refresh: corpRefresh },
  authSource: (credential) => (credential ? 'auth.json' : undefined),
  createModel: (id, ctx) =>
    createOpenAI({
      baseURL: 'https://llm.corp.example/v1',
      apiKey: 'unused',
      fetch: async (input, init) => {
        const credential = await ctx.credential()
        if (credential?.type !== 'oauth') throw new Error('Run /login corp')
        const headers = new Headers(init?.headers)
        headers.set('authorization', `Bearer ${credential.access}`)
        return fetch(input, { ...init, headers })
      },
    }).chat(id),
})
```

Credentials are stored like the built-in ones, in `~/.vela/auth.json` for the CLI.

A provider model may declare `hostedTools: async () => ToolSet` on the model returned by `createModel`. Keys are Vela tool names. Vela resolves the declaration for each request and substitutes a same-name available tool; unselected tools and sessions with a matching `tool_call` handler do not use the hosted equivalent. Resolve changing credentials in the callback and return only tools actually supported by that model and endpoint. Provider-hosted tools run remotely, not through local `execute` or its per-call hooks. For OpenAI Responses, a `before_provider_request` hook that changes reasoning effort to `minimal` after tool selection may cause the provider to reject hosted search. The error is surfaced without rebuilding the request.

`ctx.channel()` names the channel the requesting session answers on (for example `lark`), or returns undefined for local sessions. Read it per request too; a sign-in meant only for the person at the terminal can refuse channel sessions with it, as Sign in with ChatGPT does.

If you only need a different base URL or key for an OpenAI- or Anthropic-compatible service, edit `providers` in `~/.vela/config.json` instead. See [Models](models.md).

### Channel integration

Example: [echo-channel.ts](../examples/extensions/echo-channel.ts)

A channel brings messages from outside (for example a chat app) into Vela via Runtime's `ChannelAdapter` (`await runtime.registerChannel(...)`) rather than legacy extension hooks. See [Writing a channel](channels-reference.md#writing-a-channel) for the `ChannelAdapter` contract and event lifecycle.

```ts
await runtime.registerChannel({
  name: 'echo',
  description: 'In-memory demo channel',
  start: async (ctx) => {
    /* forward incoming messages to ctx.ingest(...) */
  },
  stop: async () => {},
  deliver: async (msg) => {
    /* deliver msg.text and return { delivered: true } */
    return { delivered: true }
  },
})
```

Every sender in a group chat shares one Runtime project/session transcript and its tools. An adapter must reject untrusted chats before calling `ctx.ingest(...)`; see [Channels](channels.md).

### on

`vela.on(event, handler)` subscribes to an event. Handlers run in registration order, which is extension load order when factories register synchronously (an `async` factory's handlers registered after an `await` can come after later extensions'). The handler gets the event and a context (`ctx`, see [Context](#context)). It returns a function that removes the handler; removing a handler during a dispatch does not affect that dispatch.

Some events let a handler change what happens; the rest are notifications.

#### Intercepting events

| Event | When | What a handler can do |
|---|---|---|
| `session_start` | Before a session's first prompt, command or compaction, after its history is restored | Set up per-session state, for example `ctx.session.setActiveTools(...)`. Handlers are awaited in order |
| `input` | User input arrives via `runtime.prompt()`, before `/skill:` and prompt template expansion | Return `{ action: 'transform', text, images? }` to rewrite it or `{ action: 'handled' }` to drop it |
| `before_agent_start` | At the start of each agent loop (normally once per `prompt()`), before the first model request | Write system prompt sections into `event.sections` (keyed by name, each rendered under its own tag); read `event.systemPrompt` for the prompt as it stands; return `{ systemPrompt }` to replace it for this turn, or `{ message }` to add a custom message after the user message (reconstructed once from the effective input on resume if a crash happens before the note commits). `event.prompt` is the user input |
| `context` | Before every model request | Change `event.messages` (a copy) in place or return `{ messages }`: changes what this request sends, not the history |
| `before_provider_request` | Before a request goes to the provider (summaries too) | Change `event.params` (AI SDK call options) in place or return replacement options |
| `after_provider_response` | The provider answered, before the response is read | Read `event.headers`. Handlers are awaited in order |
| `tool_call` | Before a tool runs (any tool, built-in or extension) | Change `event.input` in place, return `{ block: true, reason }` to block the call, or return `{ approval: { summary } }` to suspend (`waiting_human`) for human approval |
| `tool_result` | After a tool runs, before the model sees the result | Return `{ output }` to replace the caption, or `{ content }` to replace text/image blocks |
| `session_before_tree` | Before `runtime.sessions.navigateTree()` (`/tree`) moves, and before it summarizes the branch being left | Return `{ cancel: true }` to stop it; `{ summary: { summary } }` to supply the branch summary (used when one was asked for, instead of the model call); `{ focus }` or `{ label }` to override the caller's. `event.preparation` has `targetId`, `oldLeafId`, `commonAncestorId`, `entriesToSummarize`, `userWantsSummary`, `focus`, `label`; `event.signal` aborts with the navigation |
| `session_tree` | After `runtime.sessions.navigateTree()` moved | `event` has `newLeafId`, `oldLeafId`, `summaryEntry` and `fromExtension`. Handlers are awaited in order |
| `session_before_fork` | Before `runtime.sessions.fork()` / `clone()` (`/fork`, `/clone`, `--fork`) creates a new session | Return `{ cancel: true }` to stop it. `event` has `entryId` and `position` (`before` or `at`) |
| `session_shutdown` | When a session that has started closes (`runtime.sessions.reset()`, `runtime.sessions.delete()`, `runtime.reloadConfig()`, `runtime.dispose()`, or CLI exit); a session never used gets no `session_shutdown` | Release per-session resources. Handlers are awaited in order |

Details:

- `before_agent_start`: sections are computed once per agent loop (normally once per `prompt()`) and stay the same for every model request in that turn, which keeps the prompt cache prefix stable. Sections appear in the system prompt in the order they were written, each as `<name>...</name>` (a name that is not a valid tag is made safe), after the built sections. A section name that matches a built-in one (`rules`, `tools`, `cwd`, …) adds a second section with that tag rather than replacing the built-in one, so a handler cannot silently remove rules or context; `event.systemPrompt` is the whole prompt as the handlers before this one left it. Returning `{ systemPrompt }` replaces that prompt for the turn only: later handlers see it as `event.systemPrompt`, and the next turn starts from the built prompt again. Example: [prompt-section.ts](../examples/extensions/prompt-section.ts).
- `input` (like pi): `event` has `text`, optional `images` (`ImageContent[]`), `source` (`InputSource`: `'interactive' | 'extension' | 'channel' | 'sdk'`), and optional `streamingBehavior` (`'steer'`). Transforms chain; omitted `images` preserves the current attachments, while `images: []` removes them. Returning `{ action: 'handled' }` stops the remaining handlers and drops that input without invoking the model. Extension commands dispatched via `runtime.sessions.runCommand()` never reach `input`. A throwing handler is logged and skipped.
- `before_agent_start` messages: like pi, a returned `{ message: { customType, content, display, details? } }` is added as a custom message (see [Messages](#messages)) after the user message and any `nextTurn` messages. Unlike a section it is part of the conversation, so it does not change the cached system prompt.
- `context` (like pi): `event.messages` is a copy of the messages the request sends, without the system prompt; handlers chain. The history, SQLite storage (`vela.db`) and later requests are unchanged. Images a handler adds are sent as given, without normalization (like pi). After a mid-turn threshold or overflow compaction, Vela rebuilds the request and runs the handlers again on the compacted history. A throwing handler is logged and the previous result is used.
- Provider hooks (like pi's, with one difference): pi's providers are its own, so pi passes the provider's JSON body; Vela uses the AI SDK, which builds the body inside the provider, so `before_provider_request` gets the AI SDK call options (`prompt`, `tools`, `providerOptions`, `headers`, `maxOutputTokens`, ...). Add request headers through `event.params.headers`. `after_provider_response` gets the response headers but no status: the AI SDK reports a failed response as the request's error. Errors in either are logged and the request goes on.
- `tool_call`: handlers are awaited in registration order before execution, including async checks. Cancelling while a check is pending prevents later tool execution. `vela.on('tool_call', 'tool_search', handler)` limits a handler to one tool name; the two-argument form handles all tools. A scoped handler prevents the provider-hosted equivalent because remote execution cannot be intercepted locally (an unscoped handler does not drop hosted tools). `event` has `toolName`, `toolCallId` and `input`. A changed input is validated against the tool's schema again; invalid input rejects the call. A handler that throws blocks the call (fail-safe). The first handler that blocks wins and later handlers do not run. The model sees `[Blocked by hook] <reason>`, and `tool_execution_end` reports it with `isError: true`. Return `{ block: true, reason }` to refuse matching calls. Example: [confirm-dangerous.ts](../examples/extensions/confirm-dangerous.ts).
- `tool_result`: handlers are awaited after original-result persistence and truncation (and also when `execute()` throws, with `isError: true`), before the next model request. `event` has `toolName`, `toolCallId`, `input`, `output` (the caption text; a preview for oversized results), optional `isError`, and optional `content` (`ToolContent`, ordered text/image blocks). Returning `{ output }` replaces text while retaining images; `{ content }` replaces all blocks and `content: []` removes them. Images are normalized after the entire hook chain. Handlers chain: each sees the previous handler's output. A throwing handler is logged and skipped. Only the model's view changes; the tool history and saved full output keep the original. Example: [redact-secrets.ts](../examples/extensions/redact-secrets.ts).
- `session_before_tree` / `session_before_fork` (pi's events of the same names): handlers run in order; the first `cancel` wins and stops the rest, other returned fields are merged (later handlers override). `session_tree` handlers are awaited in order. A throwing handler is logged and skipped.
- `session_start`: errors are logged and the next handler runs.
- `session_shutdown`: errors are logged and the next handler runs; the runtime finishes cleaning up session and host resources after all handlers settle. Example: [read-only-session.ts](../examples/extensions/read-only-session.ts).

#### Notification events

`provider_stream_event` is a notification with the raw provider stream chunks (`provider`, `model`, `data`) before the AI SDK normalizes them (like pi). Vela asks the provider for raw chunks only while a handler is subscribed.

Built-in runs deliver the in-process driver [`VelaEvent`](../packages/vela/src/driver/agent/events.ts) notifications in the table below (exported from `@glows777/vela/extension-api` and included in [`ExtensionEvents`](../packages/vela/src/driver/extensions/events.ts)) to `vela.on(...)` handlers as read-only notifications: return values are ignored, async handlers are not awaited, and errors are logged. The `tool_call` and `tool_result` names refer to the intercepting events above. These are in-process driver events for extensions; external SDK subscribers and `vela --mode json` receive the separate v0.9 `RuntimeEvent` and `StreamDeltaEvent` streams documented in [SDK](sdk.md#events).

| Event | Fields |
|---|---|
| `turn_start` | `turn` |
| `message_start` | `message`, `custom?` |
| `message_update` | `message`, `assistantMessageEvent` |
| `message_end` | `message`, `stopReason?`, `errorMessage?`, `custom?` |
| `tool_execution_start` | `toolCallId`, `toolName`, `args` |
| `tool_execution_update` | `toolCallId`, `toolName`, `args`, `partialResult` |
| `tool_execution_end` | `toolCallId`, `toolName`, `result`, `isError`, `details?`, `durationMs?` |
| `auto_retry_start` | `attempt`, `maxAttempts`, `delayMs`, `errorMessage` |
| `auto_retry_end` | `success`, `attempt`, `finalError?` |
| `usage` | `modelId`, `usage`, `record?` |
| `turn_end` | `turn`, `message`, `toolResults` |
| `agent_end` | `messages`, `reason` (`done`, `aborted`, `error`, or `waiting_human`), `error?`, `errorKind?` |
| `approval_requested` | `approvalId`, `toolCallId`, `toolName`, `summary`, `input?` |
| `compaction_start` | `reason` (`threshold` or `overflow` during a run; manual `/compact` emits `RuntimeEvent` `compaction_started` instead) |
| `compaction_end` | `reason`, `result?`, `aborted`, `willRetry`, `errorMessage?` (in-turn `threshold` or `overflow` compaction; manual `/compact` emits `RuntimeEvent` `compaction_finished` / `compaction_failed` instead) |
| `audit` | `toolName`, `path` |

##### Declared in `VelaEvent`, not delivered in built-in runs

The following event types remain in the `VelaEvent` / `ExtensionEvents` TypeScript union for compatibility, but built-in runs do not currently emit them to `vela.on(...)` handlers:

| Event | Fields | Built-in alternative |
|---|---|---|
| `agent_start` | `input` | Use the intercepting `before_agent_start` hook or `turn_start` |
| `queue_update` | `steering` | Inspect queued steering via `runtime.sessions.inspect(sessionId)` |
| `agent_settled` | *(none beyond `type`)* | Use `agent_end` (or `run_finished` on `RuntimeEvent`) |
| `bash_execution_update` | `id?`, `delta` | Model-invoked `bash` calls emit `tool_execution_update`; foreground `!` shell streaming emits `StreamDeltaEvent` `bash_output_delta` |
| `notify` | `message`, `level` (`info`, `warning`, or `error`) | `ctx.notify(...)` and native session notices emit durable `RuntimeEvent` `notify` records on `runtime.events.subscribe(...)` and `vela --mode json`, not `vela.on('notify', ...)` callbacks |

## Messages

Inside `before_agent_start`, an extension can inject a custom user message using `customMessageIfChanged(ctx.session, customType, content)` from `@glows777/vela/extension-api` when per-turn context changed, and inspect existing custom messages with `ctx.session.customMessageOf(message)` / `lastCustomMessage(ctx.session, customType)`. Host code sends new prompts or steers running sessions through `runtime.prompt(sessionId, input)` and `runtime.steer(sessionId, text)` (and switches models with `runtime.sessions.setModel(sessionId, modelRef)`).

```ts
import { customMessageIfChanged, type VelaExtension } from '@glows777/vela/extension-api'

const withStatusNote: VelaExtension = (vela) => {
  vela.on('before_agent_start', (_event, ctx) => {
    const message = customMessageIfChanged(ctx.session, 'note', `cwd: ${ctx.cwd}`)
    return message ? { message } : undefined
  })
}
```

## Context

Handlers and command handlers receive an `ExtensionContext` as their second argument:

| Field | Description |
|---|---|
| `ctx.session` | The `ExtensionSession` view for the session that fired the event: `id`, `cwd`, `name`, `channel`, `messages`, `signal`, `getActiveTools()`, `setActiveTools(names)`, `customMessageOf(message)`, and `notify(message, level?)` |
| `ctx.notify(message, level?)` | Emits a durable `RuntimeEvent` `notify` (`info`, `warning`, or `error`) on the session event stream |
| `ctx.cwd` | The current session's working directory, for both host and project handlers |
| `ctx.signal` | Abort signal of the running turn; `undefined` when the session is idle. In a command handler it is the command's own signal |

`ctx.session.setActiveTools(names)` limits the tools of that one session; `undefined` restores all. Unknown names are ignored.

## Configuration

`vela.config` for custom extensions is `extensionConfig.<name>` in `config.json`, keyed by extension name (built-in extensions read top-level keys such as `lark`, `web`, and `memory`). Strings support `$VAR` and `${VAR}` environment variable references:

```json
{
  "extensionConfig": {
    "local-provider": { "baseUrl": "http://gpu-box:11434/v1" },
    "deploy": { "token": "$DEPLOY_TOKEN" }
  }
}
```

```ts
const baseUrl = typeof vela.config.baseUrl === 'string' ? vela.config.baseUrl : 'http://localhost:11434/v1'
```

The object is frozen and its values are `unknown`; validate them. For project instances, project settings deep-merge over user settings. User custom extension singletons keep their user configuration; project overrides targeting them are ignored with a diagnostic. Explicit CLI extensions retain their startup configuration. With the SDK, pass `createRuntime({ extensionConfig: { 'local-provider': { ... } } })`. See [Settings](settings.md).

## Using extensions from the SDK

Pass inline `VelaExtension` factories or file/directory specs in `createRuntime({ extensions })`:

```ts
import { createRuntime } from '@glows777/vela'
import hello from './hello.ts'

const runtime = createRuntime({
  ephemeral: true,
  defaultModel,
  extensions: [hello, './extra-ext.ts'],
})
await runtime.ready()
```

When running this example with `node` directly on a `.ts` file, set `"type": "module"` in the consumer project's `package.json`. This tells Node to load the script and its imported extension as ES modules.

See [SDK](sdk.md) and, for testing extensions with the scripted faux model, [Testing](testing.md).

## Examples

[examples/extensions/](../examples/extensions/README.md) has a small, runnable example for each API above.
