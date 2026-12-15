# MCP servers

Vela connects to [Model Context Protocol](https://modelcontextprotocol.io) servers over stdio, Streamable HTTP or legacy SSE and makes their tools available to the model. The CLI and [SDK](#sdk) load configured servers by default using the official MCP TypeScript SDK.

## Configure servers

Vela reads servers from `mcpServers` in `~/.vela/config.json` and, when the project is [trusted](settings.md#project-trust), from `<project>/.vela/config.json`. The structure matches the `mcpServers` object of Claude Desktop, Claude Code and pi, so an existing entry can be copied over:

```json
{
  "mcpServers": {
    "filesystem": {
      "command": "npx",
      "args": ["-y", "@modelcontextprotocol/server-filesystem", "."]
    },
    "docs": {
      "url": "https://example.com/mcp",
      "headers": { "Authorization": "Bearer ${DOCS_TOKEN}" },
      "description": "Search and read the product documentation"
    },
    "legacy": {
      "type": "sse",
      "url": "https://example.com/sse",
      "timeout": 30000
    }
  }
}
```

A project entry replaces the user entry of the same name. A project entry without `command`, `url` or `type` only overrides `enabled`, `exposure` and `toolExposure` of the user entry and keeps the rest (any other key is an error, so a project cannot add headers or variables to your server), so this turns off a user-level server in one project:

```json
{ "mcpServers": { "internal-tools": { "enabled": false } } }
```

Keep servers with credentials in the user file, and use the project file only for servers the project needs.

| Field | Servers | Description |
|---|---|---|
| `command`, `args` | stdio | One executable and its arguments, not a shell command line. A leading `~/` names the home directory |
| `env` | stdio | Extra environment variables. The server also inherits Vela's environment, as `bash` does |
| `cwd` | stdio | Working directory, relative to the owning instance's directory: selected project for configuration-driven MCP, host directory for explicit host MCP |
| `url` | HTTP, SSE | The server's Streamable HTTP or legacy SSE endpoint |
| `headers` | HTTP, SSE | Request headers such as `Authorization`, including the SSE GET and message POSTs |
| `type` | all | `stdio`, `http`, `streamable-http` or `sse`. A `command` implies stdio. A `url` defaults to Streamable HTTP. Choose exactly one of `command` and `url` |
| `transport` | all | Alias for `type` in `config.json`. It accepts the same lowercase values. An explicit `type` takes precedence |
| `timeout` | all | Milliseconds per handshake attempt or request, from `1` to `2147483647` in whole milliseconds. Defaults to `60000` (60 seconds) |
| `enabled` | all | `false` keeps the entry without connecting |
| `exposure`, `toolExposure` | all | How the model reaches the tools (see [Tool exposure](#tool-exposure)) |
| `description` | all | A sentence shown with the server's discovery hint. For ranking, `tool_search` uses this description or the first line of the server's instructions |

If you previously set `timeout` in seconds, [convert those values to milliseconds](upgrading.md#mcp-timeouts).

- Server names may contain only letters, digits, `_` and `-`. Names that differ only in `-` and `_` are the same server, and the second one is an error.
- `${NAME}` and `$NAME` in `command`, `args`, `cwd`, `url`, `env` and `headers` are replaced with environment variables (`$$` is a literal `$`). Unlike other sections in `config.json`, a variable that is not set is an error for that server instead of an empty string.
- Prefer Streamable HTTP when available. Set `"type": "sse"` for a legacy SSE endpoint. The URL path does not select the transport.
- An invalid entry is reported and skipped; the other servers still connect.
- `exposure: "codemode"` is rejected for now: Vela has no codemode yet.
- OAuth sign-in is not supported yet. For a server that needs it, put a token in an `Authorization` header if the server accepts one.

## Connections

Configuration-driven CLI MCP connections belong to the selected session project's location and configuration snapshot. Sessions sharing that snapshot share connections; A and B can use the same server name with different definitions without changing each other's tools. A denied project uses only the user server definitions. Editing `config.json` affects a newly prepared session, not an existing one. Connections start when the instance first handles a session, remain warm for up to 5 minutes after the last session releases that bucket (so newly opened sessions reuse them), and close immediately when the host disposes. Closing a stdio server closes its stdin, then sends SIGTERM, then SIGKILL.

For configuration-driven MCP in Docker sessions, the owner selects host servers through `environments.<name>.mcp`. Their stdio working directory defaults to `agentDir`. Vela skips workspace MCP definitions at every trust level and disables configuration-driven MCP when networking is off. See [sharing owner MCP servers](docker.md#sharing-owner-mcp-servers).

- A prompt waits up to 10 seconds for servers with `direct` tools or previously discovered tools restored from history. Other servers can finish connecting later. A pending, failed or empty server cannot enable `tool_search` on its own.
- When the first eligible deferred tool arrives, the next request adds `tool_search` after the direct tools. The system text and direct schemas stay unchanged, but the tool list changes, so a cache hit is not guaranteed. When the last eligible deferred tool disappears, Vela removes `tool_search`. An active search waits for connecting servers before matching tools.
- Each handshake attempt has one `timeout` budget covering transport startup, `initialize` and `notifications/initialized`. This includes starting a stdio process or waiting for the SSE `endpoint` event. A timeout closes the transport. Process cleanup can take additional time.
- Each page of `tools/list` and each `tools/call` gets a fresh timeout. Tool progress resets the call timer. Vela asks the server to cancel a timed-out or aborted call and aborts its pending HTTP POST. Other calls keep the shared connection. The server may already have acted, so Vela never retries a tool call.
- Vela retries a remote connection up to twice for transient network errors and retryable HTTP statuses reported by the SDK.
- When a connection drops (for example the stdio process exits), the next call to one of its tools connects again.
- When a server announces that its tool list changed, new tools are registered and removed tools are unregistered.
- The runtime logs configuration and connection errors via `logger`. A stdio error includes the end of the server's stderr.

## Tool exposure

Each tool is registered as `mcp__<server>__<tool>`, with every character other than letters, digits and `_` replaced by `_`; names longer than 64 characters, or two tools whose names become the same, get a hash suffix. Its [namespace](tools.md#deferred-tools-and-tool_search) is `mcp__<server>`, and the server's instructions are the namespace instructions.

| `exposure` | What the model gets |
|---|---|
| `deferred` (default) | A request message lists `mcp__<server>` and its configured description once the server supplies an eligible deferred tool. `tool_search` returns the server instructions with the tools it loads |
| `direct` | The tools are declared to the model like built-in tools. Use it for small, often-used servers |
| `hidden` | Registered but unreachable |

`toolExposure` overrides the server's exposure for single tools. Keys are the server's own tool names, or patterns where `*` matches anything; an exact name wins over patterns, and among patterns the first match wins:

```json
{
  "mcpServers": {
    "github": {
      "url": "https://api.githubcopilot.com/mcp/",
      "headers": { "Authorization": "Bearer ${GITHUB_TOKEN}" },
      "exposure": "deferred",
      "toolExposure": { "search_code": "direct", "delete_*": "hidden" }
    }
  }
}
```

pi's default is `codemode`, where the model writes a script that calls the tools. Vela will follow once it has codemode; until then `deferred` keeps large servers out of the context until they are needed.

## Results

Text content reaches the model as text. Image blocks reach the model as normalized canonical images. Audio and binary resources remain one-line placeholders with their type and size; embedded text resources are shown in full, and resource links show their URI, name and description. A result without content blocks shows its `structuredContent` as JSON. A result with `isError` is an error result for the model. Text longer than 20,000 characters is saved to a file and the model gets the beginning and end with the file's path, like other large tool results (see [Tools](tools.md#result-size-and-truncation)). The tool history keeps the whole `CallToolResult` (without transport `_meta`); oversized multimodal captions are stored separately as text-only files. Images in error results are retained while the model still receives an explicit tool error. Progress notifications become `tool_execution_update` events.

## Permissions

MCP tools go through the same pipeline as every tool: the session's tool selection, extensions' `tool_call` and `tool_result` handlers (including user-defined confirmation), and the tool history. The server's `readOnlyHint`, `destructiveHint`, `idempotentHint` and `openWorldHint` annotations are on each tool's `annotations` for user extensions to inspect; Vela itself does not act on them.

All sessions can use MCP tools. Remove them from the session's `tools` selection (see [Security](security.md#limit-tools)): an unavailable tool is not listed, `tool_search` does not find it, a call is rejected, and the system prompt does not name the server.

An MCP server runs with your permissions (stdio) or acts with the credentials you give it (HTTP), and its tool descriptions and results are text the model reads. Add only servers you trust.

## SDK

`createRuntime()` automatically connects to user servers configured under top-level `mcpServers` in `<agentDir>/config.json` (skipped when `ephemeral: true` is set) and trusted `<cwd>/.vela/config.json` servers unless `mcp: false` is passed:

```ts
import { createRuntime } from '@glows777/vela'

const runtime = createRuntime({
  defaultModel: 'anthropic/<model-id>',
  hostEnv: process.env,
})
```

Pass `mcp: false` to disable all MCP connections (including trusted project `.vela/config.json` servers). Call `await runtime.dispose()` to close pooled MCP connections and stop stdio servers.

## Not supported yet

OAuth sign-in, MCP resources (`list_mcp_resources`, `read_mcp_resource`), `vela mcp add/list` shell commands, registering servers from other extensions, and codemode. pi has all of these.
