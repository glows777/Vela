/**
 * Resolves a Workspace Inspector target (Herdr local/remote terminal or local
 * Vela session) into a concrete workspace directory and `ExecutionEnv`, plus
 * strict relative-path and Git SHA validators shared across inspector modules.
 */

import path from 'node:path'
import type { ExecutionEnv } from '@glows777/vela/internal/shared/execution'
import type {
  HerdrFileReadOptions,
  HerdrFileReadResult,
} from '../../shared/herdr.ts'
import type { WorkspaceInspectorTarget } from '../../shared/workspace-inspector.ts'
import {
  createRemoteHerdrExecutionEnv,
  type HerdrDiffClient,
} from '../herdr/diff.ts'

const MAX_RELATIVE_PATH_LENGTH = 4096
const GIT_SHA_RE = /^[0-9a-f]{4,40}$/i
// biome-ignore lint/suspicious/noControlCharactersInRegex: reject NUL and control characters in workspace paths
const CONTROL_CHARS_RE = /[\x00-\x1f\x7f]/

type WorkspaceInspectorHerdrClient = HerdrDiffClient & {
  fileRead?: (opts: HerdrFileReadOptions) => Promise<HerdrFileReadResult>
}

export type ResolvedWorkspace = {
  cwd: string
  rootName: string
  isRemote: boolean
  machine: string | null
  env: ExecutionEnv
  client?: WorkspaceInspectorHerdrClient
  cleanup(): Promise<void>
}

export type WorkspaceResolverDeps = {
  getHerdrClient?: () => WorkspaceInspectorHerdrClient | undefined
  resolveSessionCwd?: (sessionId: string) => Promise<string>
}

/** Validates a non-empty workspace-relative POSIX path with strict traversal confinement. */
export function validateRelativePath(raw: unknown, label = 'path'): string {
  if (typeof raw !== 'string') {
    throw new TypeError(`${label} must be a string`)
  }
  if (raw.length === 0 || raw.length > MAX_RELATIVE_PATH_LENGTH) {
    throw new RangeError(
      `${label} must be 1..${MAX_RELATIVE_PATH_LENGTH} characters`,
    )
  }
  if (CONTROL_CHARS_RE.test(raw) || raw.includes('\\')) {
    throw new Error(`Invalid ${label}: contains forbidden characters`)
  }
  if (raw.startsWith('/')) {
    throw new Error(`Invalid ${label}: absolute paths are not allowed`)
  }
  const segments = raw.split('/')
  for (const segment of segments) {
    if (segment === '' || segment === '.' || segment === '..') {
      throw new Error(`Invalid ${label}: path traversal or empty segment`)
    }
  }
  return raw
}

/** Validates an optional workspace-relative POSIX directory path (`""` or `"."` maps to root `""`). */
export function validateOptionalRelativeDir(raw: unknown): string {
  if (raw === undefined || raw === '' || raw === '.') return ''
  if (typeof raw !== 'string') {
    throw new TypeError('dir must be a string')
  }
  if (raw.length > MAX_RELATIVE_PATH_LENGTH) {
    throw new RangeError(`dir exceeds ${MAX_RELATIVE_PATH_LENGTH} characters`)
  }
  if (CONTROL_CHARS_RE.test(raw) || raw.includes('\\')) {
    throw new Error('Invalid directory: contains forbidden characters')
  }
  if (raw.startsWith('/')) {
    throw new Error('Invalid directory: absolute paths are not allowed')
  }
  const trimmed = raw.replace(/\/+$/, '')
  if (trimmed === '' || trimmed === '.') return ''
  const segments = trimmed.split('/')
  for (const segment of segments) {
    if (segment === '' || segment === '.' || segment === '..') {
      throw new Error('Invalid directory: path traversal or empty segment')
    }
  }
  return trimmed
}

/** Validates a Git commit SHA (4..40 hex characters). */
export function validateGitSha(raw: unknown): string {
  if (typeof raw !== 'string' || !GIT_SHA_RE.test(raw)) {
    throw new Error('Invalid Git commit SHA')
  }
  return raw
}

function localRootName(cwd: string): string {
  const cleaned = cwd.replace(/[\\/]+$/, '')
  return path.basename(cleaned) || cwd
}

function remoteRootName(cwd: string): string {
  const cleaned = cwd.replace(/\/+$/, '')
  return path.posix.basename(cleaned) || cwd
}

/** Resolves a Herdr terminal or local Vela session target into a workspace handle. */
export async function resolveWorkspaceTarget(
  target: WorkspaceInspectorTarget,
  deps: WorkspaceResolverDeps,
): Promise<ResolvedWorkspace> {
  if (target.kind === 'herdr') {
    const client = deps.getHerdrClient?.()
    if (!client) {
      throw new Error('Herdr client is not available')
    }
    const cached = client
      .getSnapshot()
      .terminals.find((item) => item.address === target.address)
    const terminal = cached ?? (await client.get(target.address))
    const cwd = (terminal.foreground?.cwd || terminal.cwd || '').trim()
    if (!cwd) {
      throw new Error(
        `Terminal ${target.address} has no active working directory`,
      )
    }
    if (terminal.machine === null) {
      const { createLocalExecutionEnv } = await import(
        '@glows777/vela/internal/driver/execution/local'
      )
      const env = createLocalExecutionEnv({ cwd })
      return {
        cwd,
        rootName: localRootName(cwd),
        isRemote: false,
        machine: null,
        env,
        cleanup: () => env.cleanup(),
      }
    }
    const env = createRemoteHerdrExecutionEnv(client, terminal.machine, cwd)
    return {
      cwd,
      rootName: remoteRootName(cwd),
      isRemote: true,
      machine: terminal.machine,
      env,
      client,
      cleanup: () => env.cleanup(),
    }
  }

  if (!deps.resolveSessionCwd) {
    throw new Error('Vela session workspace resolver is unavailable')
  }
  const cwd = (await deps.resolveSessionCwd(target.sessionId)).trim()
  if (!cwd) {
    throw new Error(
      `Session ${target.sessionId} has no local workspace directory`,
    )
  }
  const { createLocalExecutionEnv } = await import(
    '@glows777/vela/internal/driver/execution/local'
  )
  const env = createLocalExecutionEnv({ cwd })
  return {
    cwd,
    rootName: localRootName(cwd),
    isRemote: false,
    machine: null,
    env,
    cleanup: () => env.cleanup(),
  }
}
