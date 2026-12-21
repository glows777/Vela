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
  daemonStartPlan,
  type HarnessOptions,
  isWholeRuntime,
  runtimeInfo,
} from '@openartifactsai/harness-kit'
import {
  OPEN_ARTIFACTS_AGENT_NAME,
  OPEN_ARTIFACTS_HARNESS_NAME,
  type OpenArtifactsRemoteRequest,
  type OpenArtifactsTheme,
} from '../../shared/open-artifacts.ts'
import type {
  ArtifactRecordFetcher,
  LibraryArtifactsFetcher,
} from './open-artifacts-catalog.ts'
import { errorCodeOf, errorMessageOf } from './open-artifacts-mappers.ts'
import type {
  OpenArtifactsWakeAnswer,
  OpenArtifactsWakeRoute,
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

export function isOfflineOpenArtifactsErrorCode(
  code: string | undefined,
): boolean {
  return Boolean(code && OFFLINE_ERROR_CODES.has(code))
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
