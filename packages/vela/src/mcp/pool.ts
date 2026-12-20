import { createHash } from 'node:crypto'
import { realpathSync } from 'node:fs'
import { resolve } from 'node:path'
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js'
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js'
import type { McpServerEntry } from './config.ts'
import { McpConnection, type McpToolInfo } from './connection.ts'
import { isValidMcpUiUri, type McpUiResourceContent } from './ui-meta.ts'

const DEFAULT_IDLE_TTL_MS = 5 * 60_000

function canonicalDir(dir: string): string {
  const resolved = resolve(dir)
  try {
    return realpathSync(resolved)
  } catch {
    return resolved
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function stableJson(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stableJson)
  if (isRecord(value)) {
    const out: Record<string, unknown> = {}
    for (const key of Object.keys(value).sort()) {
      out[key] = stableJson(value[key])
    }
    return out
  }
  return value
}

function stableEntryConfig(config: McpServerEntry['config']): unknown {
  const out: Record<string, unknown> = {}
  for (const key of Object.keys(config).sort()) {
    const raw = (config as unknown as Record<string, unknown>)[key]
    if (key === 'toolExposure' && isRecord(raw)) {
      // Preserve key order because overlapping wildcard rules match first-wins.
      out[key] = Object.entries(raw)
    } else {
      out[key] = stableJson(raw)
    }
  }
  return out
}

function mcpPoolKey(cwd: string, entries: readonly McpServerEntry[]): string {
  const canonicalCwd = canonicalDir(cwd)
  const normalized = [...entries]
    .sort((a, b) => a.name.localeCompare(b.name))
    .map((entry) => ({
      name: entry.name,
      config: stableEntryConfig(entry.config),
    }))
  const hash = createHash('sha256')
    .update(JSON.stringify(normalized))
    .digest('hex')
  return JSON.stringify([canonicalCwd, hash])
}

/** Whether any of the server's tools may have `direct` exposure. */
function hasDirectTools(entry: McpServerEntry): boolean {
  const { config } = entry
  return (
    config.exposure === 'direct' ||
    Object.values(config.toolExposure ?? {}).includes('direct')
  )
}

function statusReport(
  entries: readonly McpServerEntry[],
  connections: ReadonlyMap<string, McpConnection>,
  registered: ReadonlyMap<string, string[]>,
  errors: readonly string[],
): string {
  if (entries.length === 0 && errors.length === 0)
    return 'No MCP servers configured. Add mcpServers to ~/.vela/config.json or .vela/config.json (see docs/mcp.md).'
  const lines: string[] = ['MCP servers:']
  for (const entry of entries) {
    const connection = connections.get(entry.name)
    const state = connection ? connection.state : 'disabled'
    const tools = registered.get(entry.name)?.length ?? 0
    lines.push(
      `- ${entry.name}: ${state}, ${tools} tool${tools === 1 ? '' : 's'}, exposure ${entry.config.exposure ?? 'deferred'} (${entry.source})`,
    )
    if (connection?.error)
      lines.push(`  ${connection.error.replaceAll('\n', '\n  ')}`)
  }
  for (const error of errors) lines.push(`- error: ${error}`)
  return lines.join('\n')
}

interface LeaseCallbacks {
  onTools: (connection: McpConnection) => void
  onError: (problems: string[]) => void
  released: boolean
  reportedConfig: boolean
  reportedConnect: boolean
}

interface PoolBucket {
  readonly key: string
  readonly cwd: string
  readonly connections: Map<string, McpConnection>
  readonly leases: Set<LeaseCallbacks>
  started?: Promise<string[]>
  connectAttempts?: Map<string, Promise<string | undefined>>
  directReady: Promise<void>
  idleTimer?: ReturnType<typeof setTimeout>
  closed: boolean
  closing?: Promise<void>
}

export interface McpPoolOptions {
  /** Idle eviction delay after the last session releases a bucket (default 5 min; 0 = immediate). */
  idleTtlMs?: number
}

export interface McpPoolAcquireOptions {
  cwd: string
  entries: readonly McpServerEntry[]
  errors: readonly string[]
  createTransport?: (entry: McpServerEntry, cwd: string) => Promise<Transport>
  onTools: (connection: McpConnection) => void
  onError: (problems: string[]) => void
}

function throwIfAborted(signal?: AbortSignal): void {
  if (!signal?.aborted) return
  throw signal.reason instanceof Error
    ? signal.reason
    : new DOMException('Aborted', 'AbortError')
}

async function raceWithAbort<T>(
  promise: Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  if (!signal) return promise
  throwIfAborted(signal)
  let onAbort: (() => void) | undefined
  const aborted = new Promise<never>((_, reject) => {
    onAbort = () => {
      reject(
        signal.reason instanceof Error
          ? signal.reason
          : new DOMException('Aborted', 'AbortError'),
      )
    }
    signal.addEventListener('abort', onAbort, { once: true })
  })
  try {
    return await Promise.race([promise, aborted])
  } finally {
    if (onAbort) signal.removeEventListener('abort', onAbort)
  }
}

export interface McpPoolLease {
  readonly key: string
  readonly hasWork: boolean
  start(): void
  waitForDirect(
    timeoutMs: number,
    extraServers?: ReadonlySet<string>,
    signal?: AbortSignal,
  ): Promise<void>
  waitForAll(signal?: AbortSignal): Promise<void>
  reconnect(
    server: string | undefined,
  ): Promise<
    | { ok: true; connection: McpConnection }
    | { ok: false; kind: 'unknown'; available: string[] }
    | { ok: false; kind: 'error'; message: string }
  >
  status(registered: ReadonlyMap<string, string[]>): string
  release(): Promise<void>
}

/**
 * Per-project (`cwd` + `mcpServers` config hash) MCP connection pool with
 * reference-counted sharing and idle eviction.
 */
export class McpPool {
  private readonly idleTtlMs: number
  private readonly buckets = new Map<string, PoolBucket>()
  private readonly closing = new Set<Promise<void>>()
  private disposing: Promise<void> | undefined
  private disposed = false

  constructor(options: McpPoolOptions = {}) {
    this.idleTtlMs = options.idleTtlMs ?? DEFAULT_IDLE_TTL_MS
  }

  get size(): number {
    return this.buckets.size
  }

  has(key: string): boolean {
    return this.buckets.has(key)
  }

  private resolveConnection(server: string, cwd?: string): McpConnection {
    if (this.disposed) throw new Error('McpPool has been disposed')
    const targetCwd = cwd ? canonicalDir(cwd) : undefined
    const matches: Array<{ bucket: PoolBucket; connection: McpConnection }> = []
    for (const bucket of this.buckets.values()) {
      if (bucket.closed) continue
      if (targetCwd && bucket.cwd !== targetCwd) continue
      const connection = bucket.connections.get(server)
      if (connection) matches.push({ bucket, connection })
    }
    if (matches.length === 0) {
      throw new Error(
        `Unknown MCP server "${server}"${targetCwd ? ` for workspace ${targetCwd}` : ''}`,
      )
    }
    if (matches.length === 1) return matches[0]!.connection
    const active = matches.filter((m) => m.bucket.leases.size > 0)
    if (active.length === 1) return active[0]!.connection
    throw new Error(
      `Ambiguous MCP server "${server}" across multiple workspaces; pass cwd to disambiguate`,
    )
  }

  /**
   * Reads a SEP-1865 `ui://` MCP App resource from a pooled server connection.
   * Strictly enforces `ui://` scheme, HTML/MCP-App MIME types, and the 4 MiB byte ceiling.
   */
  async readMcpUiResource(
    server: string,
    uri: string,
    options: { cwd?: string; signal?: AbortSignal } = {},
  ): Promise<McpUiResourceContent> {
    if (!isValidMcpUiUri(uri)) {
      throw new TypeError(
        `Invalid MCP UI resource URI "${uri}": must use ui:// scheme`,
      )
    }
    const connection = this.resolveConnection(server, options.cwd)
    return connection.readUiResource(uri, { signal: options.signal })
  }

  /** Returns tool annotations and SEP-1865 UI metadata for a tool on a pooled server. */
  async getMcpToolInfo(
    server: string,
    tool: string,
    options: { cwd?: string; connect?: boolean } = {},
  ): Promise<McpToolInfo | undefined> {
    const connection = this.resolveConnection(server, options.cwd)
    if (options.connect !== false && connection.state !== 'connected') {
      await connection.connect()
    }
    return connection.getToolInfo(tool)
  }

  /** Invokes a tool on a pooled MCP server connection. */
  async callMcpTool(
    server: string,
    tool: string,
    args: Record<string, unknown>,
    options: { cwd?: string; signal?: AbortSignal } = {},
  ): Promise<CallToolResult> {
    const connection = this.resolveConnection(server, options.cwd)
    return connection.callTool(tool, args, { signal: options.signal })
  }

  acquire(options: McpPoolAcquireOptions): McpPoolLease {
    if (this.disposed) throw new Error('McpPool has been disposed')
    const leaseEntries = [...options.entries]
    const leaseErrors = [...options.errors]
    const key = mcpPoolKey(options.cwd, leaseEntries)
    let bucket = this.buckets.get(key)
    if (!bucket) {
      const connections = new Map<string, McpConnection>()
      const leases = new Set<LeaseCallbacks>()
      const created: PoolBucket = {
        key,
        cwd: canonicalDir(options.cwd),
        connections,
        leases,
        directReady: Promise.resolve(),
        closed: false,
      }
      for (const entry of [...leaseEntries].sort((a, b) =>
        a.name.localeCompare(b.name),
      )) {
        if (entry.config.enabled === false) continue
        connections.set(
          entry.name,
          new McpConnection({
            entry,
            cwd: options.cwd,
            onTools: (connection) => {
              if (this.disposed || created.closed) return
              for (const cb of [...created.leases]) {
                if (!cb.released) cb.onTools(connection)
              }
            },
            ...(options.createTransport
              ? { createTransport: options.createTransport }
              : {}),
          }),
        )
      }
      this.buckets.set(key, created)
      bucket = created
    }

    if (bucket.idleTimer) {
      clearTimeout(bucket.idleTimer)
      bucket.idleTimer = undefined
    }

    const leaseState: LeaseCallbacks = {
      onTools: options.onTools,
      onError: options.onError,
      released: false,
      reportedConfig: false,
      reportedConnect: false,
    }
    bucket.leases.add(leaseState)

    // Sync tools for connections that are already populated in this pooled bucket.
    for (const connection of bucket.connections.values()) {
      if (connection.tools.length > 0 || connection.instructions) {
        options.onTools(connection)
      }
    }

    const activeBucket = bucket
    let released = false

    const start = () => {
      if (released || this.disposed || activeBucket.closed) return
      if (!leaseState.reportedConfig && leaseErrors.length > 0) {
        leaseState.reportedConfig = true
        leaseState.onError([...leaseErrors])
      }
      const attemptsByServer =
        activeBucket.connectAttempts ??
        new Map<string, Promise<string | undefined>>()
      activeBucket.connectAttempts = attemptsByServer
      const batch: Array<{
        connection: McpConnection
        done: Promise<string | undefined>
      }> = []
      let launchedNew = false
      for (const connection of activeBucket.connections.values()) {
        let done = attemptsByServer.get(connection.name)
        if (
          !done &&
          (connection.state === 'idle' ||
            connection.state === 'failed' ||
            connection.state === 'disconnected')
        ) {
          launchedNew = true
          done = connection
            .connect()
            .then(
              () => undefined,
              (error: unknown) =>
                error instanceof Error ? error.message : String(error),
            )
            .finally(() => {
              if (attemptsByServer.get(connection.name) === done) {
                attemptsByServer.delete(connection.name)
              }
            })
          attemptsByServer.set(connection.name, done)
        }
        if (done) {
          batch.push({ connection, done })
        }
      }
      if (!activeBucket.started || launchedNew) {
        activeBucket.directReady = Promise.all(
          batch
            .filter(({ connection }) => hasDirectTools(connection.entry))
            .map(({ done }) => done),
        ).then(() => {})
        activeBucket.started = Promise.all(batch.map(({ done }) => done)).then(
          (failures) => {
            const problems = failures.filter(
              (f): f is string => f !== undefined,
            )
            if (problems.length > 0 && !this.disposed && !activeBucket.closed) {
              for (const cb of [...activeBucket.leases]) {
                if (!cb.released && !cb.reportedConnect) {
                  cb.reportedConnect = true
                  cb.onError(problems)
                }
              }
            }
            return problems
          },
        )
      } else {
        void activeBucket.started.then(() => {
          const liveProblems = [...activeBucket.connections.values()]
            .filter((c) => c.state === 'failed' && c.error)
            .map((c) => c.error!)
          if (
            !released &&
            !this.disposed &&
            !activeBucket.closed &&
            !leaseState.reportedConnect &&
            liveProblems.length > 0
          ) {
            leaseState.reportedConnect = true
            leaseState.onError(liveProblems)
          }
        })
      }
    }

    return {
      key,
      hasWork: activeBucket.connections.size > 0 || leaseErrors.length > 0,
      start,
      waitForDirect: async (timeoutMs, extraServers, signal) => {
        if (!activeBucket.started) return
        throwIfAborted(signal)
        const extraPromises: Promise<unknown>[] = []
        if (
          extraServers &&
          extraServers.size > 0 &&
          activeBucket.connectAttempts
        ) {
          for (const server of extraServers) {
            const pending = activeBucket.connectAttempts.get(server)
            if (pending) extraPromises.push(pending)
          }
        }
        const readiness =
          extraPromises.length > 0
            ? Promise.all([activeBucket.directReady, ...extraPromises]).then(
                () => {},
              )
            : activeBucket.directReady
        let timer: ReturnType<typeof setTimeout> | undefined
        try {
          await raceWithAbort(
            Promise.race([
              readiness,
              new Promise<void>((resolve) => {
                timer = setTimeout(resolve, timeoutMs)
              }),
            ]),
            signal,
          )
        } finally {
          clearTimeout(timer)
        }
      },
      waitForAll: async (signal) => {
        if (activeBucket.started) {
          await raceWithAbort(activeBucket.started, signal)
        }
      },
      reconnect: async (server) => {
        const connection = server
          ? activeBucket.connections.get(server)
          : undefined
        if (!connection) {
          return {
            ok: false,
            kind: 'unknown',
            available: [...activeBucket.connections.keys()],
          }
        }
        try {
          await connection.reconnect()
          return { ok: true, connection }
        } catch (error) {
          return {
            ok: false,
            kind: 'error',
            message: error instanceof Error ? error.message : String(error),
          }
        }
      },
      status: (registered) =>
        statusReport(
          leaseEntries,
          activeBucket.connections,
          registered,
          leaseErrors,
        ),
      release: async () => {
        if (released) return
        released = true
        leaseState.released = true
        activeBucket.leases.delete(leaseState)
        if (activeBucket.leases.size > 0 || this.disposed) return
        if (this.idleTtlMs <= 0) {
          await this.evict(activeBucket)
          return
        }
        activeBucket.idleTimer = setTimeout(() => {
          activeBucket.idleTimer = undefined
          if (activeBucket.leases.size === 0) {
            void this.evict(activeBucket)
          }
        }, this.idleTtlMs)
        activeBucket.idleTimer.unref?.()
      },
    }
  }

  dispose(): Promise<void> {
    this.disposed = true
    this.disposing ??= (async () => {
      const current = [...this.buckets.values()]
      this.buckets.clear()
      await Promise.all([
        ...current.map((bucket) => this.closeBucket(bucket)),
        ...this.closing,
      ])
      while (this.closing.size > 0) {
        await Promise.all([...this.closing])
      }
    })()
    return this.disposing
  }

  private async evict(bucket: PoolBucket): Promise<void> {
    if (this.buckets.get(bucket.key) === bucket) {
      this.buckets.delete(bucket.key)
    }
    await this.closeBucket(bucket)
  }

  private closeBucket(bucket: PoolBucket): Promise<void> {
    bucket.closed = true
    bucket.leases.clear()
    if (bucket.idleTimer) {
      clearTimeout(bucket.idleTimer)
      bucket.idleTimer = undefined
    }
    if (!bucket.closing) {
      const pending = Promise.all(
        [...bucket.connections.values()].map((connection) =>
          connection.close(),
        ),
      )
        .then(() => undefined)
        .finally(() => {
          this.closing.delete(pending)
        })
      bucket.closing = pending
      this.closing.add(pending)
    }
    return bucket.closing
  }
}
