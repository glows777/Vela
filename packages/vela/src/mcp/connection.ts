/**
 * One MCP server connection on the official MCP SDK (pi uses its own pi-mcp client; the behavior
 * follows pi's `extensions/mcp/runtime.ts`). The SDK is imported only when a server connects, so
 * Vela without MCP servers never loads it.
 */

import { AsyncLocalStorage } from 'node:async_hooks'
import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import type { Client } from '@modelcontextprotocol/sdk/client/index.js'
import type {
  FetchLike,
  Transport,
} from '@modelcontextprotocol/sdk/shared/transport.js'
import type {
  CallToolResult,
  Tool as McpTool,
} from '@modelcontextprotocol/sdk/types.js'
import type { McpServerEntry } from './config.ts'
import type { McpToolCaller } from './tools.ts'
import {
  extractMcpUiMeta,
  isValidMcpUiUri,
  type McpUiMeta,
  type McpUiResourceContent,
  parseMcpUiResourceResult,
} from './ui-meta.ts'

const DEFAULT_TIMEOUT_MS = 60_000
const STDERR_TAIL_CHARS = 2_000
/** Delays between attempts to connect to an HTTP server that failed with a transient error (like pi). */
const CONNECT_RETRY_DELAYS_MS = [250, 1_000]

/**
 * `disconnected`: the connection dropped (e.g. the stdio server exited); the next call reconnects.
 * `failed`: the last connect failed; the next call tries again.
 */
export type McpServerState =
  | 'idle'
  | 'connecting'
  | 'connected'
  | 'disconnected'
  | 'failed'
  | 'closed'

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** HTTP status of an SDK transport error, when it has one. */
function httpStatus(error: unknown): number | undefined {
  const code = (error as { code?: unknown } | null)?.code
  return typeof code === 'number' && code >= 100 && code < 600
    ? code
    : undefined
}

/** Network failures and overloaded or restarting servers, worth another attempt (like pi). */
function isTransient(error: unknown): boolean {
  const status = httpStatus(error)
  if (status !== undefined)
    return status === 408 || status === 429 || (status >= 500 && status !== 501)
  return error instanceof TypeError
}

/** The SDK cancels a timed-out RPC but its fetch signal belongs to the whole transport. */
const requestSignal = new AsyncLocalStorage<AbortSignal>()

async function runRequest<T>(request: () => Promise<T>): Promise<T> {
  const controller = new AbortController()
  try {
    return await requestSignal.run(controller.signal, request)
  } catch (error) {
    controller.abort()
    throw error
  }
}

function mcpFetch(timeoutMs: number): FetchLike {
  return (url, init) => {
    // GET streams outlive individual requests. The SDK sends cancellation on a separate POST.
    if (init?.method !== 'POST' || typeof init.body !== 'string')
      return fetch(url, init)
    const { method } = JSON.parse(init.body)
    const signal =
      method === 'notifications/cancelled'
        ? AbortSignal.timeout(timeoutMs)
        : requestSignal.getStore()
    if (!signal) return fetch(url, init)
    return fetch(url, {
      ...init,
      signal: init.signal ? AbortSignal.any([init.signal, signal]) : signal,
    })
  }
}

/** `~` and `~/…` name the home directory, like in a shell. */
function expandHome(value: string): string {
  if (value === '~') return homedir()
  if (value.startsWith('~/') || value.startsWith('~\\'))
    return join(homedir(), value.slice(2))
  return value
}

/** Vela's version for `initialize`, from package.json (two levels up from src/mcp and dist/mcp). */
function velaVersion(): string {
  try {
    return (
      JSON.parse(
        readFileSync(new URL('../../package.json', import.meta.url), 'utf8'),
      ) as { version: string }
    ).version
  } catch {
    return '0.0.0'
  }
}

export interface McpConnectionOptions {
  entry: McpServerEntry
  /** The Vela's cwd: stdio servers' relative `cwd` resolves against it */
  cwd: string
  /** Called when the tool list or instructions change (after connect, or on `tools/list_changed`) */
  onTools: (connection: McpConnection) => void
  /** Called when `state` or `error` change */
  onChange?: (connection: McpConnection) => void
  /** Creates the transport; tests pass an in-memory one */
  createTransport?: (entry: McpServerEntry, cwd: string) => Promise<Transport>
}

export interface McpToolInfo {
  tool: McpTool
  readOnly: boolean
  ui?: McpUiMeta
}

/** One configured server, shared by all sessions of a Vela. Connects lazily and reconnects after a drop. */
export class McpConnection implements McpToolCaller {
  readonly entry: McpServerEntry
  state: McpServerState = 'idle'
  error: string | undefined
  tools: McpTool[] = []
  /** Server instructions from `initialize`, describing its tools as a group */
  instructions: string | undefined
  private client: Client | undefined
  private opening: Promise<Client> | undefined
  /** The transport of a connect in progress, closed by close() so a starting server doesn't outlive the Vela */
  private connecting: Pick<Transport, 'close'> | undefined
  /** Aborted by close(): cancels a connect in progress, including the wait between retries */
  private readonly shutdown = new AbortController()
  private stderrTail = ''
  private generation = 0

  constructor(private readonly options: McpConnectionOptions) {
    this.entry = options.entry
  }

  get name(): string {
    return this.entry.name
  }

  private get timeoutMs(): number {
    return this.entry.config.timeout ?? DEFAULT_TIMEOUT_MS
  }

  private setState(state: McpServerState, error?: string): void {
    this.state = state
    this.error = error
    this.options.onChange?.(this)
  }

  /** Connects if not connected; concurrent callers share one attempt. */
  connect(): Promise<Client> {
    if (this.client) return Promise.resolve(this.client)
    if (this.state === 'closed')
      return Promise.reject(
        new Error(`MCP server "${this.name}" has been shut down`),
      )
    if (!this.opening) {
      const generation = this.generation
      const attempt = this.open(generation).finally(() => {
        if (this.opening === attempt) {
          this.opening = undefined
        }
      })
      this.opening = attempt
    }
    return this.opening
  }

  private async open(generation: number): Promise<Client> {
    this.setState('connecting')
    const isHttp = 'url' in this.entry.config
    for (let attempt = 0; ; attempt++) {
      try {
        const opened = await this.openOnce(generation)
        if (this.shutdown.signal.aborted || generation !== this.generation) {
          await opened.client.close().catch(() => {})
          throw new Error('shut down')
        }
        this.client = opened.client
        this.instructions = opened.instructions
        this.tools = opened.tools
        this.setState('connected')
        this.options.onTools(this)
        return opened.client
      } catch (error) {
        const delay = CONNECT_RETRY_DELAYS_MS[attempt]
        if (
          isHttp &&
          delay !== undefined &&
          isTransient(error) &&
          !this.shutdown.signal.aborted &&
          generation === this.generation
        ) {
          await sleep(delay, undefined, { signal: this.shutdown.signal }).catch(
            () => {},
          )
          if (!this.shutdown.signal.aborted && generation === this.generation)
            continue
        }
        const message = this.describeConnectError(error)
        if (this.state !== 'closed' && generation === this.generation)
          this.setState('failed', message)
        throw new Error(message)
      }
    }
  }

  private describeConnectError(error: unknown): string {
    if (this.shutdown.signal.aborted)
      return `MCP server "${this.name}" has been shut down`
    const status = httpStatus(error)
    let message = `MCP server "${this.name}" failed to connect: ${errorMessage(error)}`
    if (status === 401 || status === 403)
      message += `. It requires sign-in, and Vela does not support MCP OAuth yet; set an Authorization header in its config instead`
    const tail = this.stderrTail.trim()
    if (tail) message += `\nServer stderr:\n${tail}`
    return message
  }

  private async openOnce(generation: number): Promise<{
    client: Client
    instructions: string | undefined
    tools: McpTool[]
  }> {
    const [
      { Client },
      { ToolListChangedNotificationSchema },
      { CfWorkerJsonSchemaValidator },
    ] = await Promise.all([
      import('@modelcontextprotocol/sdk/client/index.js'),
      import('@modelcontextprotocol/sdk/types.js'),
      import('@modelcontextprotocol/sdk/validation/cfworker'),
    ])
    const transport = this.options.createTransport
      ? await this.options.createTransport(this.entry, this.options.cwd)
      : await this.createTransport(this.entry, this.options.cwd)
    if (this.shutdown.signal.aborted || generation !== this.generation) {
      await transport.close().catch(() => {})
      throw new Error('shut down')
    }
    this.stderrTail = ''
    const stderr = (transport as { stderr?: NodeJS.ReadableStream | null })
      .stderr
    stderr?.on('data', (chunk: Buffer | string) => {
      if (generation !== this.generation) return
      this.stderrTail = (this.stderrTail + chunk.toString()).slice(
        -STDERR_TAIL_CHARS,
      )
    })
    const client = new Client(
      { name: 'vela', version: velaVersion() },
      {
        capabilities: {},
        // Vela already depends on @cfworker/json-schema; ajv would compile schemas with new Function
        jsonSchemaValidator: new CfWorkerJsonSchemaValidator(),
      },
    )
    client.onclose = () => {
      if (this.client !== client) return
      this.client = undefined
      if (this.state !== 'closed')
        this.setState(
          'disconnected',
          `MCP server "${this.name}" disconnected${this.stderrTail.trim() ? `\nServer stderr:\n${this.stderrTail.trim()}` : ''}`,
        )
    }
    client.setNotificationHandler(ToolListChangedNotificationSchema, () => {
      void this.refreshTools(client).catch(() => {})
    })
    // SDK request timers exclude transport.start() and notifications/initialized.
    // In particular, closing EventSource while waiting for endpoint leaves start() pending.
    const interrupted = Promise.withResolvers<never>()
    const connecting = {
      close: () => {
        interrupted.reject(new Error('Handshake interrupted'))
        return transport.close()
      },
    }
    this.connecting = connecting
    const timeout = this.timeoutMs
    const timer = setTimeout(() => {
      interrupted.reject(new Error(`Handshake timed out after ${timeout} ms`))
    }, timeout)
    try {
      try {
        await Promise.race([
          client.connect(transport, { timeout }),
          interrupted.promise,
        ])
      } finally {
        clearTimeout(timer)
      }
      const instructions = client.getInstructions()?.trim() || undefined
      const tools = await this.listTools(client)
      return { client, instructions, tools }
    } catch (error) {
      if (this.connecting === connecting) await client.close().catch(() => {})
      throw error
    } finally {
      if (this.connecting === connecting) this.connecting = undefined
    }
  }

  private async createTransport(
    entry: McpServerEntry,
    cwd: string,
  ): Promise<Transport> {
    const { config } = entry
    if ('url' in config) {
      const url = new URL(config.url)
      const options = {
        requestInit: { headers: config.headers ?? {} },
        fetch: mcpFetch(this.timeoutMs),
      }
      if (config.type === 'sse') {
        const { SSEClientTransport } = await import(
          '@modelcontextprotocol/sdk/client/sse.js'
        )
        return new SSEClientTransport(url, options)
      }
      const { StreamableHTTPClientTransport } = await import(
        '@modelcontextprotocol/sdk/client/streamableHttp.js'
      )
      return new StreamableHTTPClientTransport(url, options)
    }
    const { StdioClientTransport } = await import(
      '@modelcontextprotocol/sdk/client/stdio.js'
    )
    return new StdioClientTransport({
      command: expandHome(config.command),
      args: config.args?.map(expandHome),
      // Like pi: the server inherits the environment, as bash does (the SDK's default passes only a few variables)
      // vela-boundary: allow
      env: { ...(process.env as Record<string, string>), ...config.env },
      cwd: resolve(cwd, expandHome(config.cwd ?? '.')),
      stderr: 'pipe',
    })
  }

  private async listTools(client: Client): Promise<McpTool[]> {
    const tools: McpTool[] = []
    let cursor: string | undefined
    do {
      const page = await runRequest(() =>
        client.listTools(cursor ? { cursor } : undefined, {
          timeout: this.timeoutMs,
        }),
      )
      tools.push(...page.tools)
      cursor = page.nextCursor
    } while (cursor)
    return tools
  }

  private async refreshTools(client: Client): Promise<void> {
    const tools = await this.listTools(client)
    if (this.client !== client) return
    this.tools = tools
    this.options.onTools(this)
  }

  /** Returns cached tool metadata, read-only hint, and SEP-1865 UI metadata for a tool on this server. */
  getToolInfo(name: string): McpToolInfo | undefined {
    const tool = this.tools.find((entry) => entry.name === name)
    if (!tool) return undefined
    const ui = extractMcpUiMeta(tool._meta)
    return {
      tool,
      readOnly: tool.annotations?.readOnlyHint === true,
      ...(ui ? { ui } : {}),
    }
  }

  /**
   * Reads a SEP-1865 `ui://` MCP App HTML resource from this server.
   * Strictly validates scheme (`ui://`), MIME allowlist, and the 4 MiB byte ceiling.
   */
  async readUiResource(
    uri: string,
    options: { signal?: AbortSignal } = {},
  ): Promise<McpUiResourceContent> {
    if (!isValidMcpUiUri(uri)) {
      throw new TypeError(
        `Invalid MCP UI resource URI "${uri}": must use ui:// scheme`,
      )
    }
    const client = await this.connect()
    const result = await runRequest(() =>
      client.readResource(
        { uri },
        {
          signal: options.signal,
          timeout: this.timeoutMs,
        },
      ),
    )
    return parseMcpUiResourceResult(uri, result)
  }

  async callTool(
    name: string,
    args: Record<string, unknown>,
    options: Parameters<McpToolCaller['callTool']>[2],
  ): Promise<CallToolResult> {
    const client = await this.connect()
    // Tool calls are not retried: the server may already have performed them (like pi)
    return (await runRequest(() =>
      client.callTool({ name, arguments: args }, undefined, {
        signal: options.signal,
        timeout: this.timeoutMs,
        resetTimeoutOnProgress: true,
        ...(options.onProgress ? { onprogress: options.onProgress } : {}),
      }),
    )) as CallToolResult
  }

  /** Closes the connection (stdio: close stdin, then SIGTERM, then SIGKILL, as the SDK does). */
  async close(): Promise<void> {
    this.generation++
    this.shutdown.abort()
    this.setState('closed')
    const client = this.client
    this.client = undefined
    void this.opening?.catch(() => {})
    this.opening = undefined
    const connecting = this.connecting
    this.connecting = undefined
    await Promise.all([
      client?.close().catch(() => {}),
      connecting?.close().catch(() => {}),
    ])
  }

  /** Drops the connection and connects again (`/mcp reconnect`). */
  async reconnect(): Promise<void> {
    if (this.state === 'closed') {
      throw new Error(`MCP server "${this.name}" has been shut down`)
    }
    this.generation++
    const client = this.client
    this.client = undefined
    void this.opening?.catch(() => {})
    this.opening = undefined
    const connecting = this.connecting
    this.connecting = undefined
    await Promise.all([
      client?.close().catch(() => {}),
      connecting?.close().catch(() => {}),
    ])
    await this.connect()
  }
}
