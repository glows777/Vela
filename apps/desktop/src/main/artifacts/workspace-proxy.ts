/**
 * Local and remote Herdr workspace asset reader for `vela-artifact://`.
 * Enforces strict path-traversal, `.git` metadata, and symlink root confinement
 * with a uniform 8 MiB single-response cap (no size-based fallback paths).
 */

import { constants } from 'node:fs'
import { open, realpath } from 'node:fs/promises'
import path from 'node:path'
import {
  ARTIFACT_MAX_BYTES,
  getArtifactMimeType,
  OFFICE_ZIP_MAX_COMPRESSED_BYTES,
} from '../../shared/artifacts.ts'
import type { WorkspaceInspectorTarget } from '../../shared/workspace-inspector.ts'
import {
  type ResolvedWorkspace,
  resolveWorkspaceTarget,
  validateRelativePath,
  type WorkspaceResolverDeps,
} from '../workspace-inspector/resolve.ts'

const DEFAULT_REMOTE_READ_TIMEOUT_SEC = 15
const LOCAL_OPEN_FLAGS =
  constants.O_RDONLY | (constants.O_NONBLOCK ?? 0) | (constants.O_NOFOLLOW ?? 0)

export class ArtifactProxyError extends Error {
  readonly status: number

  constructor(status: number, message: string) {
    super(message)
    this.name = 'ArtifactProxyError'
    this.status = status
  }
}

type WorkspaceAssetResult = {
  bytes: Uint8Array
  mime: string
}

export type ArtifactWorkspaceProxy = {
  readAsset(
    target: WorkspaceInspectorTarget,
    relPath: string,
    options?: { mimeOverride?: string; maxBytes?: number },
  ): Promise<WorkspaceAssetResult>
}

export type ArtifactWorkspaceProxyOptions = {
  maxBytes?: number
  remoteTimeoutSec?: number
}

function isInsideRoot(target: string, root: string, sep: string): boolean {
  if (!root || !target) return false
  if (target === root) return true
  const prefix = root.endsWith(sep) ? root : `${root}${sep}`
  return target.startsWith(prefix)
}

function hasForbiddenDotGitSegment(relPath: string, sep: string): boolean {
  return relPath.split(sep).some((seg) => seg.toLowerCase() === '.git')
}

function errnoCode(error: unknown): string | undefined {
  if (typeof error === 'object' && error !== null && 'code' in error) {
    const code = (error as { code?: unknown }).code
    return typeof code === 'string' ? code : undefined
  }
  return undefined
}

function mapFsError(error: unknown, relPath: string): ArtifactProxyError {
  if (error instanceof ArtifactProxyError) return error
  const code = errnoCode(error)
  if (code === 'ENOENT' || code === 'ENOTDIR') {
    return new ArtifactProxyError(404, `Artifact asset not found: ${relPath}`)
  }
  if (
    code === 'ELOOP' ||
    code === 'EACCES' ||
    code === 'EPERM' ||
    code === 'EISDIR'
  ) {
    return new ArtifactProxyError(403, `Artifact asset forbidden: ${relPath}`)
  }
  const message = error instanceof Error ? error.message : String(error)
  return new ArtifactProxyError(
    500,
    `Failed to read artifact asset: ${message}`,
  )
}

async function readLocalConfinedAsset(
  cwd: string,
  normalizedPath: string,
  maxBytes: number,
): Promise<Uint8Array> {
  if (hasForbiddenDotGitSegment(normalizedPath, '/')) {
    throw new ArtifactProxyError(403, 'Access to .git metadata is forbidden')
  }
  let realRoot: string
  try {
    realRoot = await realpath(cwd)
  } catch (error) {
    throw mapFsError(error, normalizedPath)
  }
  const candidate = path.resolve(realRoot, normalizedPath)
  if (!isInsideRoot(candidate, realRoot, path.sep)) {
    throw new ArtifactProxyError(
      403,
      `Path escapes workspace root: ${normalizedPath}`,
    )
  }
  let realTarget: string
  try {
    realTarget = await realpath(candidate)
  } catch (error) {
    throw mapFsError(error, normalizedPath)
  }
  if (
    !isInsideRoot(realTarget, realRoot, path.sep) ||
    realTarget === realRoot
  ) {
    throw new ArtifactProxyError(
      403,
      `Path escapes workspace root via symlink: ${normalizedPath}`,
    )
  }
  const resolvedRel = path.relative(realRoot, realTarget)
  if (hasForbiddenDotGitSegment(resolvedRel, path.sep)) {
    throw new ArtifactProxyError(403, 'Access to .git metadata is forbidden')
  }

  let handle: Awaited<ReturnType<typeof open>> | undefined
  try {
    handle = await open(realTarget, LOCAL_OPEN_FLAGS)
    const info = await handle.stat()
    if (!info.isFile()) {
      throw new ArtifactProxyError(403, `Not a regular file: ${normalizedPath}`)
    }
    if (info.size > maxBytes) {
      throw new ArtifactProxyError(
        413,
        `Artifact asset exceeds ${maxBytes}-byte limit (${info.size} bytes)`,
      )
    }
    const chunks: Buffer[] = []
    let totalRead = 0
    while (true) {
      const remaining = maxBytes + 1 - totalRead
      const chunkLen = Math.min(256 * 1024, remaining)
      const chunk = Buffer.allocUnsafe(chunkLen)
      const { bytesRead } = await handle.read(chunk, 0, chunkLen, totalRead)
      if (bytesRead === 0) break
      totalRead += bytesRead
      if (totalRead > maxBytes) {
        throw new ArtifactProxyError(
          413,
          `Artifact asset exceeds ${maxBytes}-byte limit`,
        )
      }
      chunks.push(bytesRead === chunkLen ? chunk : chunk.subarray(0, bytesRead))
    }
    if (totalRead === 0) return new Uint8Array(0)
    const combined =
      chunks.length === 1 ? chunks[0]! : Buffer.concat(chunks, totalRead)
    return new Uint8Array(
      combined.buffer,
      combined.byteOffset,
      combined.byteLength,
    )
  } catch (error) {
    throw mapFsError(error, normalizedPath)
  } finally {
    await handle?.close()
  }
}

async function readRemoteConfinedAsset(
  resolved: ResolvedWorkspace,
  normalizedPath: string,
  maxBytes: number,
  timeoutSec: number,
): Promise<Uint8Array> {
  if (hasForbiddenDotGitSegment(normalizedPath, '/')) {
    throw new ArtifactProxyError(403, 'Access to .git metadata is forbidden')
  }
  if (!resolved.client || !resolved.machine) {
    throw new ArtifactProxyError(
      500,
      'Remote Herdr client is unavailable for binary artifact reads',
    )
  }
  const cleanRoot =
    resolved.cwd === '/' ? '/' : resolved.cwd.replace(/\/+$/, '')
  const candidate = path.posix.join(cleanRoot, normalizedPath)
  if (!isInsideRoot(candidate, cleanRoot, '/')) {
    throw new ArtifactProxyError(
      403,
      `Path escapes workspace root: ${normalizedPath}`,
    )
  }

  const [rootRealRes, targetRealRes] = await Promise.all([
    resolved.env.canonicalPath(cleanRoot),
    resolved.env.canonicalPath(candidate),
  ])
  if (!rootRealRes.ok) {
    throw new ArtifactProxyError(
      500,
      `Failed to resolve workspace root: ${rootRealRes.error.message}`,
    )
  }
  if (!targetRealRes.ok) {
    const status = targetRealRes.error.code === 'not_found' ? 404 : 500
    throw new ArtifactProxyError(
      status,
      `Failed to resolve remote asset ${normalizedPath}: ${targetRealRes.error.message}`,
    )
  }

  const realRoot =
    rootRealRes.value === '/' ? '/' : rootRealRes.value.replace(/\/+$/, '')
  const realTarget =
    targetRealRes.value === '/' ? '/' : targetRealRes.value.replace(/\/+$/, '')
  if (!realRoot.startsWith('/') || !realTarget.startsWith('/')) {
    throw new ArtifactProxyError(
      403,
      `Remote canonical path must be absolute: ${normalizedPath}`,
    )
  }
  if (!isInsideRoot(realTarget, realRoot, '/') || realTarget === realRoot) {
    throw new ArtifactProxyError(
      403,
      `Path escapes workspace root via symlink: ${normalizedPath}`,
    )
  }
  const resolvedRel =
    realRoot === '/'
      ? realTarget.slice(1)
      : realTarget.slice(realRoot.length + 1)
  if (hasForbiddenDotGitSegment(resolvedRel, '/')) {
    throw new ArtifactProxyError(403, 'Access to .git metadata is forbidden')
  }

  const lsRes = await resolved.client.machineExec({
    argv: ['ls', '-ld', '--', realTarget],
    on: resolved.machine,
    cwd: resolved.cwd,
    timeout: timeoutSec,
  })
  if (lsRes.timed_out) {
    throw new ArtifactProxyError(
      504,
      `Timed out inspecting remote asset: ${normalizedPath}`,
    )
  }
  if (lsRes.code !== 0) {
    const detail = lsRes.stderr.trim() || `exit ${lsRes.code ?? 1}`
    const status = /no such file|not found/i.test(detail) ? 404 : 500
    throw new ArtifactProxyError(
      status,
      `Failed to inspect remote asset ${normalizedPath}: ${detail}`,
    )
  }
  // Strictly require a regular file ('-'); reject dirs, symlinks, FIFOs, sockets, and devices.
  if (lsRes.stdout[0] !== '-') {
    throw new ArtifactProxyError(403, `Not a regular file: ${normalizedPath}`)
  }

  const wcRes = await resolved.client
    .machineExec({
      argv: ['wc', '-c', '--', realTarget],
      on: resolved.machine,
      cwd: resolved.cwd,
      timeout: timeoutSec,
    })
    .catch(() => null)
  if (wcRes && !wcRes.timed_out && wcRes.code === 0) {
    const wcMatch = /^\s*(\d+)/.exec(wcRes.stdout)
    if (wcMatch) {
      const remoteSize = Number.parseInt(wcMatch[1]!, 10)
      if (remoteSize > maxBytes) {
        throw new ArtifactProxyError(
          413,
          `Remote artifact asset exceeds ${maxBytes}-byte limit (${remoteSize} bytes)`,
        )
      }
    }
  }

  const headRes = await resolved.client.machineExec({
    argv: ['head', '-c', String(maxBytes + 1), '--', realTarget],
    on: resolved.machine,
    cwd: resolved.cwd,
    timeout: timeoutSec,
  })
  if (headRes.timed_out) {
    throw new ArtifactProxyError(
      504,
      `Timed out reading remote artifact asset: ${normalizedPath}`,
    )
  }
  if (headRes.code !== 0) {
    const detail = headRes.stderr.trim() || `exit ${headRes.code ?? 1}`
    const status = /no such file|not found/i.test(detail) ? 404 : 500
    throw new ArtifactProxyError(
      status,
      `Failed to read remote artifact asset ${normalizedPath}: ${detail}`,
    )
  }
  if (headRes.truncated || headRes.stdoutBytes.byteLength > maxBytes) {
    throw new ArtifactProxyError(
      413,
      `Remote artifact asset exceeds ${maxBytes}-byte limit`,
    )
  }
  const out = new Uint8Array(headRes.stdoutBytes.byteLength)
  out.set(headRes.stdoutBytes)
  return out
}

/** Creates a local + remote workspace asset proxy backed by `resolveWorkspaceTarget`. */
export function createArtifactWorkspaceProxy(
  depsOrGetter: WorkspaceResolverDeps | (() => WorkspaceResolverDeps),
  options: ArtifactWorkspaceProxyOptions = {},
): ArtifactWorkspaceProxy {
  const maxBytes = options.maxBytes ?? ARTIFACT_MAX_BYTES
  const timeoutSec = options.remoteTimeoutSec ?? DEFAULT_REMOTE_READ_TIMEOUT_SEC
  const getDeps =
    typeof depsOrGetter === 'function' ? depsOrGetter : () => depsOrGetter

  return {
    async readAsset(target, relPath, readOptions) {
      let normalizedPath: string
      try {
        normalizedPath = validateRelativePath(relPath, 'artifact path')
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        throw new ArtifactProxyError(403, message)
      }

      let resolved: ResolvedWorkspace
      try {
        resolved = await resolveWorkspaceTarget(target, getDeps())
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        throw new ArtifactProxyError(404, message)
      }

      try {
        const effectiveMaxBytes =
          readOptions?.maxBytes !== undefined
            ? Math.max(
                1,
                Math.min(
                  readOptions.maxBytes,
                  Math.max(maxBytes, OFFICE_ZIP_MAX_COMPRESSED_BYTES),
                ),
              )
            : maxBytes
        const bytes = resolved.isRemote
          ? await readRemoteConfinedAsset(
              resolved,
              normalizedPath,
              effectiveMaxBytes,
              timeoutSec,
            )
          : await readLocalConfinedAsset(
              resolved.cwd,
              normalizedPath,
              effectiveMaxBytes,
            )
        const mime =
          readOptions?.mimeOverride ?? getArtifactMimeType(normalizedPath)
        return { bytes, mime }
      } finally {
        await resolved.cleanup()
      }
    },
  }
}
