/**
 * Pure `McpPool`-backed host adapter for SEP-1865 MCP Apps.
 * Lazily connects configured MCP servers on demand (never at Desktop startup),
 * enforces Vela's read-only trust check before loading project `.vela/config.json`,
 * rotates leases cleanly on config changes per canonical cwd, and disposes all
 * acquired leases cleanly on shutdown.
 */

import { realpathSync } from 'node:fs'
import path from 'node:path'
import type {
  McpPool,
  McpPoolAcquireOptions,
  McpPoolLease,
} from '@glows777/vela/internal/mcp/pool'
import type { McpAppToolResult } from '../../shared/mcp-apps.ts'
import type { McpAppsBackend } from './mcp-apps-security.ts'

export interface PoolMcpAppsBackendOptions {
  /** Existing pool (shared or test-owned). When omitted, a lazy pool is created and owned. */
  pool?: McpPool
  /** Resolves Vela's agentDir (`~/.vela`) for lazy config loading when no lease is active. */
  getAgentDir?: () => string | undefined
  /** Environment variables used for strict MCP config interpolation (defaults to process.env). */
  hostEnv?: Record<string, string | undefined>
  /** Skips `<agentDir>/config.json` when true (used by isolated tests). */
  skipUserConfig?: boolean
  /** Idle eviction TTL for an internally owned pool (default 5 min). */
  idleTtlMs?: number
  /** Custom transport factory (used by hermetic tests). */
  createTransport?: McpPoolAcquireOptions['createTransport']
}

function canonicalCwd(dir: string): string {
  const resolved = path.resolve(dir)
  try {
    return realpathSync(resolved)
  } catch {
    return resolved
  }
}

function normalizeCallResult(
  raw: Awaited<ReturnType<McpPool['callMcpTool']>>,
): McpAppToolResult {
  const structured =
    raw.structuredContent &&
    typeof raw.structuredContent === 'object' &&
    !Array.isArray(raw.structuredContent)
      ? (raw.structuredContent as Record<string, unknown>)
      : undefined
  return {
    content: raw.content as McpAppToolResult['content'],
    ...(structured !== undefined ? { structuredContent: structured } : {}),
    ...(raw.isError === true ? { isError: true } : {}),
  }
}

/** Creates an `McpAppsBackend` backed by Vela Core's `McpPool`. */
export function createPoolMcpAppsBackend(
  options: PoolMcpAppsBackendOptions = {},
): McpAppsBackend {
  const ownsPool = !options.pool
  let pool: McpPool | undefined = options.pool
  let poolPromise: Promise<McpPool> | undefined
  const leasesByCwd = new Map<string, McpPoolLease>()
  let disposed = false

  const getPool = (): Promise<McpPool> => {
    if (disposed) {
      return Promise.reject(new Error('MCP Apps backend has been disposed'))
    }
    if (pool) return Promise.resolve(pool)
    poolPromise ??= import('@glows777/vela/internal/mcp/pool')
      .then(({ McpPool: McpPoolCtor }) => {
        if (disposed) {
          throw new Error('MCP Apps backend has been disposed')
        }
        pool ??= new McpPoolCtor(
          options.idleTtlMs !== undefined
            ? { idleTtlMs: options.idleTtlMs }
            : {},
        )
        return pool
      })
      .catch((error) => {
        poolPromise = undefined
        throw error
      })
    return poolPromise
  }

  const ensureConfiguredLease = async (
    cwd?: string,
  ): Promise<{ activePool: McpPool; resolvedCwd?: string }> => {
    const activePool = await getPool()
    const agentDir = options.getAgentDir?.()
    if (!agentDir) return { activePool, resolvedCwd: cwd }

    const [
      { savedTrust },
      { loadMcpServers, parseServers },
      { isReleaseProject },
    ] = await Promise.all([
      import('@glows777/vela/internal/db/trust'),
      import('@glows777/vela/internal/mcp/config'),
      import('@glows777/vela/internal/shared/environment'),
    ])
    if (disposed) throw new Error('MCP Apps backend has been disposed')

    const targetCwd = cwd || agentDir
    const cwdKey = canonicalCwd(targetCwd)
    const trusted =
      Boolean(cwd) &&
      !isReleaseProject(targetCwd) &&
      savedTrust(agentDir, targetCwd) === true

    const loaded = loadMcpServers({
      agentDir,
      projectDir: path.join(targetCwd, '.vela'),
      trusted,
      env: options.hostEnv ?? process.env,
      skipUserConfig: options.skipUserConfig,
    })
    const { entries, errors } = parseServers(loaded.servers, loaded.sources)
    const prev = leasesByCwd.get(cwdKey)

    if (entries.length === 0) {
      if (prev) {
        leasesByCwd.delete(cwdKey)
        await prev.release().catch(() => {})
      }
      return { activePool, resolvedCwd: targetCwd }
    }

    const lease = activePool.acquire({
      cwd: targetCwd,
      entries,
      errors: [...loaded.errors, ...errors],
      ...(options.createTransport
        ? { createTransport: options.createTransport }
        : {}),
      onTools: () => {},
      onError: () => {},
    })

    if (disposed) {
      await lease.release().catch(() => {})
      throw new Error('MCP Apps backend has been disposed')
    }

    if (prev && prev.key === lease.key) {
      // Pool bucket already leased for this canonical cwd and config fingerprint.
      await lease.release().catch(() => {})
    } else {
      leasesByCwd.set(cwdKey, lease)
      if (prev) {
        // Rotate out the superseded config lease so resolveConnection never sees two active buckets.
        await prev.release().catch(() => {})
      }
    }
    return { activePool, resolvedCwd: targetCwd }
  }

  return {
    async readUiResource(server, uri, reqOptions) {
      const { activePool, resolvedCwd } = await ensureConfiguredLease(
        reqOptions?.cwd,
      )
      return activePool.readMcpUiResource(server, uri, {
        ...(resolvedCwd ? { cwd: resolvedCwd } : {}),
        ...(reqOptions?.signal ? { signal: reqOptions.signal } : {}),
      })
    },

    async getToolInfo(server, tool, reqOptions) {
      const { activePool, resolvedCwd } = await ensureConfiguredLease(
        reqOptions?.cwd,
      )
      const info = await activePool.getMcpToolInfo(server, tool, {
        ...(resolvedCwd ? { cwd: resolvedCwd } : {}),
      })
      if (!info) return undefined
      return {
        readOnly: info.readOnly,
        ...(info.ui ? { ui: info.ui } : {}),
      }
    },

    async callServerTool(server, tool, args, reqOptions) {
      const { activePool, resolvedCwd } = await ensureConfiguredLease(
        reqOptions?.cwd,
      )
      const result = await activePool.callMcpTool(server, tool, args, {
        ...(resolvedCwd ? { cwd: resolvedCwd } : {}),
        ...(reqOptions?.signal ? { signal: reqOptions.signal } : {}),
      })
      return normalizeCallResult(result)
    },

    async dispose() {
      if (disposed) return
      disposed = true
      const activeLeases = [...leasesByCwd.values()]
      leasesByCwd.clear()
      await Promise.all(
        activeLeases.map((lease) => lease.release().catch(() => {})),
      )
      const pendingPool = poolPromise
      poolPromise = undefined
      if (ownsPool) {
        if (pool) {
          const toDispose = pool
          pool = undefined
          await toDispose.dispose()
        } else if (pendingPool) {
          await pendingPool.then((created) => created.dispose()).catch(() => {})
        }
      }
    },
  }
}
