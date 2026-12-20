/**
 * Pure `McpPool`-backed host adapter for SEP-1865 MCP Apps.
 * Lazily connects configured MCP servers on demand (never at Desktop startup),
 * enforces Vela's read-only trust check before loading project `.vela/config.json`,
 * and disposes all acquired leases cleanly on shutdown.
 */

import path from 'node:path'
import type { McpPool, McpPoolLease } from '@glows777/vela/internal/mcp/pool'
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
  const leases = new Map<string, McpPoolLease>()
  let disposed = false

  const getPool = async (): Promise<McpPool> => {
    if (disposed) throw new Error('MCP Apps backend has been disposed')
    if (!pool) {
      const { McpPool: McpPoolCtor } = await import(
        '@glows777/vela/internal/mcp/pool'
      )
      pool = new McpPoolCtor(
        options.idleTtlMs !== undefined ? { idleTtlMs: options.idleTtlMs } : {},
      )
    }
    return pool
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

    const targetCwd = cwd || agentDir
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
    if (entries.length === 0) return { activePool, resolvedCwd: targetCwd }

    const lease = activePool.acquire({
      cwd: targetCwd,
      entries,
      errors: [...loaded.errors, ...errors],
      onTools: () => {},
      onError: () => {},
    })
    if (leases.has(lease.key)) {
      // Pool bucket already leased by this backend; release duplicate ref cleanly.
      await lease.release().catch(() => {})
    } else {
      leases.set(lease.key, lease)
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
      const activeLeases = [...leases.values()]
      leases.clear()
      await Promise.all(
        activeLeases.map((lease) => lease.release().catch(() => {})),
      )
      if (ownsPool && pool) {
        const toDispose = pool
        pool = undefined
        await toDispose.dispose()
      }
    },
  }
}
