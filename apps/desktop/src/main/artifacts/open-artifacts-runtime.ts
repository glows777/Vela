/**
 * Resolution and capability helpers for Vela Desktop's bundled
 * `@openartifactsai/cli` (Apache-2.0) Open Artifacts runtime.
 *
 * Kept free of `electron` imports so unit tests can exercise packaged and dev
 * resolution, `daemonStartPlan` availability, and explicit start-error formatting
 * without launching Electron.
 */

import { existsSync } from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'
import {
  type ArtifactReport,
  daemonStartPlan,
  type Harness,
  type HarnessOptions,
  isWholeRuntime,
  runtimeInfo,
} from '@openartifactsai/harness-kit'
import {
  OPEN_ARTIFACTS_AGENT_NAME,
  OPEN_ARTIFACTS_HARNESS_NAME,
  type OpenArtifactsConnectionState,
  type OpenArtifactsRemoteRequest,
  type OpenArtifactsStatus,
  type OpenArtifactsTheme,
} from '../../shared/open-artifacts.ts'
import type {
  ArtifactRecordFetcher,
  LibraryArtifactsFetcher,
} from './open-artifacts-catalog.ts'
import {
  isValidRemoteOrigin,
  type OpenArtifactsWakeAnswer,
  type OpenArtifactsWakeRoute,
} from './open-artifacts-security.ts'

export const BUNDLED_OPEN_ARTIFACTS_RESOURCE_DIR = 'open-artifacts'
const OPEN_ARTIFACTS_CLI_PKG_SPEC = '@openartifactsai/cli/package.json'

export type BundledOpenArtifactsRuntime = {
  dir: string
  version: string
  update: 'bundled'
}

export type OpenArtifactsClientOptions = {
  env?: Record<string, string | undefined>
  home?: string
  /** Optional bundled `@openartifactsai/cli` runtime used when starting on demand. */
  runtime?: BundledOpenArtifactsRuntime | null
  /** Default `false`: detect a running shared local daemon without spawning one on startup. */
  autoStart?: boolean
  reconnect?: { minMs?: number; maxMs?: number }
  /** Bounded LRU cap for tracked open Shell views receiving theme broadcasts (default 32). */
  maxActiveViews?: number
  initialTheme?: OpenArtifactsTheme
  /** Fail-closed when omitted: remote origins are never trusted unless explicitly approved. */
  allowRemote?: (
    request: OpenArtifactsRemoteRequest,
  ) => boolean | Promise<boolean>
  onWakeVelaSession?: (
    sessionId: string,
    text: string,
    route: OpenArtifactsWakeRoute,
  ) => OpenArtifactsWakeAnswer | Promise<OpenArtifactsWakeAnswer>
  onWakeHerdrTerminal?: (
    address: string,
    text: string,
    route: OpenArtifactsWakeRoute,
  ) => OpenArtifactsWakeAnswer | Promise<OpenArtifactsWakeAnswer>
  onOpenBrowser?: (url: string) => void | Promise<void>
  onOpenExternal?: (url: string) => void | Promise<void>
  /** Optional library snapshot fetcher override (used by hermetic tests). */
  fetchLibraryArtifacts?: LibraryArtifactsFetcher
  /** Optional single-artifact record fetcher override (used by hermetic tests). */
  fetchArtifactRecord?: ArtifactRecordFetcher
  log?: (line: string) => void
}

/** Builds `@openartifactsai/harness-kit` `createHarness` options for Vela Desktop. */
export function buildOpenArtifactsHarnessOptions(
  options: OpenArtifactsClientOptions,
  resolvedHome: string | undefined,
  callbacks: Pick<HarnessOptions, 'allowRemote' | 'open' | 'wake'> & {
    log: (line: string) => void
  },
): HarnessOptions {
  return {
    harness: OPEN_ARTIFACTS_HARNESS_NAME,
    agentName: OPEN_ARTIFACTS_AGENT_NAME,
    autoStart: options.autoStart ?? false,
    ...(options.runtime ? { runtime: options.runtime } : {}),
    ...(resolvedHome ? { home: resolvedHome } : {}),
    ...(options.env !== undefined
      ? { daemon: { env: options.env as NodeJS.ProcessEnv } }
      : {}),
    ...(options.reconnect ? { reconnect: options.reconnect } : {}),
    embed: { origins: [], mode: 'view', remote: 'ask' },
    caps: { wake: { resume: true, mode: 'auto' }, library: 'cards' },
    ...callbacks,
  }
}

export type ResolveBundledRuntimeOptions = {
  isPackaged?: boolean
  resourcesPath?: string
  devSearchFrom?: string
}

/**
 * Validates that `dir` is a complete, runnable `@openartifactsai/cli` runtime
 * folder (`scripts/open-artifacts.mjs`, `vendor/open-artifacts.mjs`, and
 * `package.json` version metadata) before returning it.
 */
export function readBundledOpenArtifactsRuntime(
  dir: string | null | undefined,
): BundledOpenArtifactsRuntime | null {
  if (!dir?.trim()) return null
  const normalized = path.resolve(dir.trim())
  if (!existsSync(normalized)) return null
  if (!isWholeRuntime(normalized)) return null
  const info = runtimeInfo(normalized)
  if (!info?.version) return null
  return {
    dir: normalized,
    version: info.version,
    update: 'bundled',
  }
}

/**
 * Resolves the bundled `@openartifactsai/cli` runtime directory:
 * 1. Packaged app: `<resourcesPath>/open-artifacts` (staged by `forge.config.cjs`).
 * 2. Dev / monorepo: `node_modules/@openartifactsai/cli` resolved from `apps/desktop`.
 */
export function resolveBundledOpenArtifactsRuntime(
  options: ResolveBundledRuntimeOptions = {},
): BundledOpenArtifactsRuntime | null {
  const { isPackaged = false, resourcesPath, devSearchFrom } = options
  if (resourcesPath) {
    const packaged = readBundledOpenArtifactsRuntime(
      path.join(resourcesPath, BUNDLED_OPEN_ARTIFACTS_RESOURCE_DIR),
    )
    if (packaged) return packaged
    if (isPackaged) return null
  }
  if (isPackaged) return null

  const searchBases = devSearchFrom
    ? [devSearchFrom]
    : [import.meta.url, path.resolve(process.cwd(), 'package.json')]
  for (const base of searchBases) {
    try {
      const req = createRequire(base)
      const pkgJson = req.resolve(OPEN_ARTIFACTS_CLI_PKG_SPEC)
      const runtime = readBundledOpenArtifactsRuntime(path.dirname(pkgJson))
      if (runtime) return runtime
    } catch {
      // Try next search base; fail closed to null if not installed.
    }
  }
  return null
}

/**
 * True when `ensureDaemon` has at least one runnable candidate (bundled runtime,
 * `$OPEN_ARTIFACTS_DAEMON_BIN`, or a compatible installed/shared runtime).
 */
export function canStartOpenArtifactsDaemon(options: {
  home?: string
  env?: Record<string, string | undefined>
  runtime?: BundledOpenArtifactsRuntime | null
}): boolean {
  try {
    const plan = daemonStartPlan({
      ...(options.home ? { home: options.home } : {}),
      ...(options.env !== undefined
        ? { env: options.env as NodeJS.ProcessEnv }
        : {}),
      ...(options.runtime
        ? {
            own: {
              dir: options.runtime.dir,
              version: options.runtime.version,
              copy: options.runtime.update === 'bundled',
            },
          }
        : {}),
    })
    return plan.tries.length > 0
  } catch {
    return false
  }
}

const OFFLINE_ERROR_CODES = new Set([
  'no_daemon',
  'connect_failed',
  'disconnected',
])

export function errorCodeOf(error: unknown): string | undefined {
  if (typeof error === 'object' && error !== null && 'code' in error) {
    const code = (error as { code?: unknown }).code
    return typeof code === 'string' ? code : undefined
  }
  return undefined
}

export function errorMessageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

export function resolveClientHome(options: {
  home?: string
  env?: Record<string, string | undefined>
}): string | undefined {
  if (options.home?.trim()) return options.home.trim()
  if (options.env !== undefined) {
    const explicit =
      options.env.OPEN_ARTIFACTS_HOME?.trim() ||
      options.env.OPEN_ARTIFACT_HOME?.trim()
    if (explicit) return explicit
    const homeDir = options.env.HOME?.trim() || options.env.USERPROFILE?.trim()
    if (homeDir) return path.join(homeDir, '.agents', 'open-artifacts')
  }
  return undefined
}

export function buildOpenArtifactsStatus(
  state: OpenArtifactsConnectionState,
  version: string | null,
  daemonUrl: string | null,
  features: readonly string[],
  embedOrigins: readonly string[],
  error?: string,
  canStart?: boolean,
): OpenArtifactsStatus {
  return {
    state,
    version,
    daemonUrl,
    features: [...features],
    embedOrigins: [...embedOrigins],
    ...(canStart !== undefined ? { canStart } : {}),
    ...(error ? { error } : {}),
  }
}

export function isOfflineOpenArtifactsErrorCode(
  code: string | undefined,
): boolean {
  return Boolean(code && OFFLINE_ERROR_CODES.has(code))
}

/** Runs a detach RPC while ignoring offline transport errors and logging unexpected failures. */
export async function detachQuietly(
  run: () => Promise<unknown>,
  label: string,
  log: (line: string) => void,
): Promise<void> {
  try {
    await run()
  } catch (error) {
    if (!isOfflineOpenArtifactsErrorCode(errorCodeOf(error))) {
      log(`${label}: ${errorMessageOf(error)}`)
    }
  }
}

/** Lightweight per-key serial promise queue preventing attach/detach/status interleaving races. */
export class KeyedSerialQueue {
  private readonly tails = new Map<string, Promise<void>>()

  run<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.tails.get(key) ?? Promise.resolve()
    const next = prev.then(fn, fn)
    const tail = next.then(
      () => undefined,
      () => undefined,
    )
    this.tails.set(key, tail)
    void tail.finally(() => {
      if (this.tails.get(key) === tail) this.tails.delete(key)
    })
    return next
  }
}

/** Classifies a passive connect/reconnect error as benign offline vs actionable error. */
export function classifyOpenArtifactsConnectionError(error: unknown): {
  state: 'offline' | 'error'
  error?: string
} {
  if (isOfflineOpenArtifactsErrorCode(errorCodeOf(error))) {
    return { state: 'offline' }
  }
  return { state: 'error', error: errorMessageOf(error) }
}

/** Produces a plain, actionable error message when an explicit Start action fails. */
export function formatOpenArtifactsStartError(error: unknown): string {
  const code = errorCodeOf(error)
  if (code === 'no_daemon') {
    return 'No artifact service runtime is available on this computer.'
  }
  const message = errorMessageOf(error).trim()
  return (
    message ||
    'Could not start the local artifact service. Try starting it again.'
  )
}

export async function approveRemoteOrigin(
  request: OpenArtifactsRemoteRequest,
  allowRemote:
    | ((request: OpenArtifactsRemoteRequest) => boolean | Promise<boolean>)
    | undefined,
  approvedOrigins: Set<string>,
): Promise<boolean> {
  if (!isValidRemoteOrigin(request.origin) || !allowRemote) return false
  try {
    const approved = (await allowRemote(request)) === true
    if (approved) approvedOrigins.add(request.origin)
    return approved
  } catch {
    return false
  }
}

export async function runOpenArtifactsReconnect(
  harness: Harness,
  options: { start?: boolean } | undefined,
  ctx: {
    isDisposed: () => boolean
    onConnected: () => Promise<void>
    onRefreshConnected: () => Promise<void>
    onStartError: (message: string) => void
    onConnectError: (error: unknown) => void
  },
): Promise<void> {
  if (options?.start) {
    try {
      await harness.daemon.start()
      await ctx.onConnected()
    } catch (error) {
      if (!ctx.isDisposed()) {
        ctx.onStartError(formatOpenArtifactsStartError(error))
      }
    }
    return
  }
  if (harness.connected) {
    await ctx.onRefreshConnected()
    return
  }
  try {
    await harness.ready()
    await ctx.onConnected()
  } catch (error) {
    if (ctx.isDisposed()) return
    ctx.onConnectError(error)
    harness.client.reconnect()
  }
}

/** Wires primary `Harness` event listeners with generation/disposal guards and returns unsubscribe callbacks. */
export function bindOpenArtifactsHarnessListeners(
  harness: Harness,
  handlers: {
    isActive: () => boolean
    onConnected: () => void
    onDisconnected: () => void
    onArtifact: (report: ArtifactReport) => void
    onShell: (params: {
      view: string
      session: string | null
      event: unknown
    }) => void
    onEvent: (event: Record<string, unknown>) => void
  },
): Array<() => void> {
  return [
    harness.on('state', (state) => {
      if (!handlers.isActive()) return
      if (state === 'connected') handlers.onConnected()
      else handlers.onDisconnected()
    }),
    harness.on('artifact', (report) => {
      if (handlers.isActive()) handlers.onArtifact(report)
    }),
    harness.on('shell', (params) => {
      if (handlers.isActive()) handlers.onShell(params)
    }),
    harness.on('event', (event) => {
      if (handlers.isActive()) {
        handlers.onEvent(event as Record<string, unknown>)
      }
    }),
  ]
}
