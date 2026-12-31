/**
 * Internal Git execution, untracked file stat, and output-parsing helpers
 * shared by `workspace-inspector/git.ts`.
 */

import { lstat, open, readlink } from 'node:fs/promises'
import path from 'node:path'
import type {
  WorkspaceChangedFile,
  WorkspaceFileStatusCode,
} from '../../shared/workspace-inspector.ts'
import type { ResolvedWorkspace } from './resolve.ts'

const MAX_UNTRACKED_COUNT_BYTES = 256 * 1024
const BINARY_PROBE_BYTES = 8 * 1024
const DEFAULT_GIT_TIMEOUT_SEC = 30
/** Default upper bound on buffered Git stdout so massive dirty trees never exhaust memory or IPC frames. */
const DEFAULT_MAX_STDOUT_BYTES = 4 * 1024 * 1024
const DETACH_STDOUT_THRESHOLD_CHARS = 64 * 1024

function detachSlicedString(value: string, shouldDetach: boolean): string {
  if (!shouldDetach || value.length === 0) return value
  return Buffer.from(value, 'utf8').toString('utf8')
}

function stripIncompleteTrailingNulRecord(
  stdout: string,
  truncated: boolean,
): string {
  if (!truncated || !stdout) return stdout
  const lastNul = stdout.lastIndexOf('\0')
  return lastNul >= 0 ? stdout.slice(0, lastNul + 1) : ''
}

export const GIT_READ_PREFIX = [
  '--no-optional-locks',
  '--literal-pathspecs',
  '-c',
  'core.quotepath=false',
] as const

export const GIT_DIFF_FLAGS = [
  '--no-color',
  '--no-ext-diff',
  '--no-textconv',
] as const

export type NumstatEntry = {
  additions: number | null
  deletions: number | null
  binary: boolean
}

export type GitExecResult = {
  code: number
  stdout: string
  stderr: string
  truncated: boolean
  hasNul: boolean
}

export function isNotGitRepoError(stderr: string): boolean {
  return /not a git repository|must be run in a work tree/i.test(stderr)
}

export function isUnbornRepoError(stderr: string): boolean {
  return /does not have any commits yet|bad default revision ['`"]?HEAD['`"]?|ambiguous argument ['`"]?HEAD['`"]?/i.test(
    stderr,
  )
}

function mapStatusChar(ch: string | undefined): WorkspaceFileStatusCode {
  switch (ch) {
    case 'A':
      return 'A'
    case 'D':
      return 'D'
    case 'R':
      return 'R'
    case 'C':
      return 'C'
    case 'U':
      return 'U'
    case '?':
      return '?'
    default:
      return 'M'
  }
}

class BoundedTextBuffer {
  text = ''
  truncated = false
  hasNul = false
  private bytes = 0

  constructor(private readonly maxBytes: number) {}

  append(chunk: string): void {
    if (chunk.includes('\0')) this.hasNul = true
    if (this.truncated) return
    const chunkBytes = Buffer.byteLength(chunk, 'utf8')
    if (this.bytes + chunkBytes <= this.maxBytes) {
      this.text += chunk
      this.bytes += chunkBytes
      return
    }
    for (const char of chunk) {
      const charBytes = Buffer.byteLength(char, 'utf8')
      if (this.bytes + charBytes > this.maxBytes) {
        this.truncated = true
        break
      }
      this.text += char
      this.bytes += charBytes
    }
    if (!this.truncated) this.truncated = true
  }
}

export async function execGit(
  resolved: ResolvedWorkspace,
  args: readonly string[],
  options?: {
    cwd?: string
    timeout?: number
    maxStdoutBytes?: number
    env?: Record<string, string>
  },
): Promise<GitExecResult> {
  const controller = new AbortController()
  const maxStdoutBytes = options?.maxStdoutBytes ?? DEFAULT_MAX_STDOUT_BYTES
  const bounded = new BoundedTextBuffer(maxStdoutBytes)
  let stderr = ''

  const result = await resolved.env.exec(
    ['git', ...args],
    {
      cwd: options?.cwd ?? resolved.cwd,
      timeout: options?.timeout ?? DEFAULT_GIT_TIMEOUT_SEC,
      env: { LC_ALL: 'C', ...options?.env },
      onOutput(chunk, _signal, { stream }) {
        if (stream === 'stderr') {
          stderr = (stderr + chunk).slice(-8192)
          return
        }
        bounded.append(chunk)
        if (bounded.truncated) controller.abort()
      },
    },
    controller.signal,
  )

  if (!result.ok) {
    if (controller.signal.aborted && result.error.code === 'aborted') {
      return {
        code: 0,
        stdout: bounded.text,
        stderr,
        truncated: bounded.truncated,
        hasNul: bounded.hasNul,
      }
    }
    throw result.error
  }

  return {
    code: result.value.exitCode,
    stdout: bounded.text,
    stderr,
    truncated: bounded.truncated,
    hasNul: bounded.hasNul,
  }
}

export async function resolveGitRoot(
  resolved: ResolvedWorkspace,
  allowNonRepo: true,
): Promise<string | null>
export async function resolveGitRoot(
  resolved: ResolvedWorkspace,
  allowNonRepo?: false,
): Promise<string>
export async function resolveGitRoot(
  resolved: ResolvedWorkspace,
  allowNonRepo = false,
): Promise<string | null> {
  const res = await execGit(resolved, [
    '--no-optional-locks',
    'rev-parse',
    '--show-toplevel',
  ])
  if (res.code !== 0) {
    if (isNotGitRepoError(res.stderr)) {
      if (allowNonRepo) return null
      throw new Error('Not a git repository')
    }
    throw new Error(
      `Git rev-parse failed: ${res.stderr.trim() || `exit ${res.code}`}`,
    )
  }
  const root = res.stdout.trim()
  if (!root) {
    if (allowNonRepo) return null
    throw new Error('Not a git repository')
  }
  return root
}

export async function hasGitHead(
  resolved: ResolvedWorkspace,
  repoRoot: string,
): Promise<boolean> {
  const res = await execGit(
    resolved,
    ['--no-optional-locks', 'rev-parse', '--verify', '--quiet', 'HEAD'],
    { cwd: repoRoot },
  )
  return res.code === 0
}

function countLinesFromBytes(buf: Uint8Array): number {
  if (buf.byteLength === 0) return 0
  let lines = 0
  for (let i = 0; i < buf.byteLength; i++) {
    if (buf[i] === 0x0a) lines++
  }
  if (buf[buf.byteLength - 1] !== 0x0a) lines++
  return lines
}

export async function statLocalUntrackedFile(
  repoRoot: string,
  relPath: string,
): Promise<NumstatEntry> {
  const absPath = path.join(repoRoot, relPath)
  try {
    const info = await lstat(absPath)
    if (info.isSymbolicLink()) {
      const target = await readlink(absPath)
      const lines = target.length === 0 ? 0 : target.split('\n').length
      return { additions: lines, deletions: 0, binary: false }
    }
    if (!info.isFile()) {
      return { additions: null, deletions: null, binary: false }
    }
    if (info.size === 0) {
      return { additions: 0, deletions: 0, binary: false }
    }
    const toRead = Math.min(info.size, MAX_UNTRACKED_COUNT_BYTES)
    const handle = await open(absPath, 'r')
    try {
      const buf = Buffer.allocUnsafe(toRead)
      let offset = 0
      while (offset < toRead) {
        const { bytesRead } = await handle.read(
          buf,
          offset,
          toRead - offset,
          offset,
        )
        if (bytesRead === 0) break
        offset += bytesRead
      }
      const slice = buf.subarray(0, offset)
      const probeLen = Math.min(slice.byteLength, BINARY_PROBE_BYTES)
      if (slice.subarray(0, probeLen).includes(0)) {
        return { additions: null, deletions: null, binary: true }
      }
      if (info.size > MAX_UNTRACKED_COUNT_BYTES) {
        return { additions: null, deletions: null, binary: false }
      }
      return {
        additions: countLinesFromBytes(slice),
        deletions: 0,
        binary: false,
      }
    } finally {
      await handle.close()
    }
  } catch {
    return { additions: null, deletions: null, binary: false }
  }
}

export async function statRemoteUntrackedFile(
  resolved: ResolvedWorkspace,
  repoRoot: string,
  relPath: string,
): Promise<NumstatEntry> {
  const safeTarget = relPath === '-' ? './-' : relPath
  const res = await execGit(
    resolved,
    [
      ...GIT_READ_PREFIX,
      'diff',
      ...GIT_DIFF_FLAGS,
      '--numstat',
      '-z',
      '--no-index',
      '--',
      '/dev/null',
      safeTarget,
    ],
    { cwd: repoRoot, timeout: 10 },
  )
  if ((res.code !== 0 && res.code !== 1) || !res.stdout) {
    return { additions: null, deletions: null, binary: false }
  }
  const parsed = parseNumstatZ(res.stdout)
  return (
    parsed.values().next().value ?? {
      additions: null,
      deletions: null,
      binary: false,
    }
  )
}

export function isBinaryDiffOutput(text: string, hasNul: boolean): boolean {
  if (hasNul) return true
  const hunkIdx = text.indexOf('\n@@ ')
  const headerRegion = hunkIdx >= 0 ? text.slice(0, hunkIdx) : text
  return (
    /^Binary files .+ differ$/m.test(headerRegion) ||
    /^GIT binary patch$/m.test(headerRegion)
  )
}

export function parseNumstatZ(
  stdout: string,
  options?: { truncated?: boolean },
): Map<string, NumstatEntry> {
  const stats = new Map<string, NumstatEntry>()
  const safeStdout = stripIncompleteTrailingNulRecord(
    stdout,
    options?.truncated === true,
  )
  if (!safeStdout) return stats
  const shouldDetach = safeStdout.length > DETACH_STDOUT_THRESHOLD_CHARS
  const tokens = safeStdout.split('\0')
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i]
    if (!token) continue
    const tab1 = token.indexOf('\t')
    if (tab1 < 0) continue
    const tab2 = token.indexOf('\t', tab1 + 1)
    if (tab2 < 0) continue
    const addedStr = token.slice(0, tab1)
    const deletedStr = token.slice(tab1 + 1, tab2)
    let filePath = token.slice(tab2 + 1)
    if (filePath === '') {
      // Rename/copy format under `git diff --numstat -z`: `<add>\t<del>\t\0<orig>\0<new>\0`
      const origPath = tokens[i + 1]
      const newPath = tokens[i + 2]
      i += 2
      if (origPath === undefined || newPath === undefined) continue
      filePath = newPath
    }
    const binary = addedStr === '-' && deletedStr === '-'
    const additions = binary ? null : Number.parseInt(addedStr, 10)
    const deletions = binary ? null : Number.parseInt(deletedStr, 10)
    stats.set(detachSlicedString(filePath, shouldDetach), {
      additions: binary || !Number.isFinite(additions) ? null : additions,
      deletions: binary || !Number.isFinite(deletions) ? null : deletions,
      binary,
    })
  }
  return stats
}

export function parsePorcelainV2Status(
  stdout: string,
  options?: { truncated?: boolean },
): {
  branch: string
  upstream?: string
  ahead: number
  behind: number
  files: WorkspaceChangedFile[]
} {
  let branchOid = ''
  let branchHead = ''
  let upstream: string | undefined
  let ahead = 0
  let behind = 0
  const files: WorkspaceChangedFile[] = []

  const safeStdout = stripIncompleteTrailingNulRecord(
    stdout,
    options?.truncated === true,
  )
  const shouldDetach = safeStdout.length > DETACH_STDOUT_THRESHOLD_CHARS
  const tokens = safeStdout.split('\0')
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i]
    if (!token) continue
    if (token.startsWith('# ')) {
      if (token.startsWith('# branch.oid ')) {
        branchOid = detachSlicedString(
          token.slice('# branch.oid '.length),
          shouldDetach,
        )
      } else if (token.startsWith('# branch.head ')) {
        branchHead = detachSlicedString(
          token.slice('# branch.head '.length),
          shouldDetach,
        )
      } else if (token.startsWith('# branch.upstream ')) {
        upstream = detachSlicedString(
          token.slice('# branch.upstream '.length),
          shouldDetach,
        )
      } else if (token.startsWith('# branch.ab ')) {
        const match = /^\+(\d+)\s+-(\d+)$/.exec(
          token.slice('# branch.ab '.length).trim(),
        )
        if (match) {
          ahead = Number.parseInt(match[1]!, 10)
          behind = Number.parseInt(match[2]!, 10)
        }
      }
      continue
    }

    if (token.startsWith('1 ')) {
      const match = /^1 (.)(.) \S+ \S+ \S+ \S+ \S+ \S+ (.*)$/.exec(token)
      if (!match) continue
      const x = match[1]!
      const y = match[2]!
      const filePath = detachSlicedString(match[3]!, shouldDetach)
      if (x !== '.') {
        files.push({
          path: filePath,
          status: mapStatusChar(x),
          staged: true,
          additions: null,
          deletions: null,
          binary: false,
        })
      }
      if (y !== '.') {
        files.push({
          path: filePath,
          status: mapStatusChar(y),
          staged: false,
          additions: null,
          deletions: null,
          binary: false,
        })
      }
      continue
    }

    if (token.startsWith('2 ')) {
      const origPath = tokens[i + 1]
      i += 1
      if (origPath === undefined) continue
      const match = /^2 (.)(.) \S+ \S+ \S+ \S+ \S+ \S+ \S+ (.*)$/.exec(token)
      if (!match) continue
      const x = match[1]!
      const y = match[2]!
      const filePath = detachSlicedString(match[3]!, shouldDetach)
      const detachedOrig = origPath
        ? detachSlicedString(origPath, shouldDetach)
        : undefined
      if (x !== '.') {
        files.push({
          path: filePath,
          ...(detachedOrig ? { origPath: detachedOrig } : {}),
          status: mapStatusChar(x),
          staged: true,
          additions: null,
          deletions: null,
          binary: false,
        })
      }
      if (y !== '.') {
        files.push({
          path: filePath,
          status: mapStatusChar(y),
          staged: false,
          additions: null,
          deletions: null,
          binary: false,
        })
      }
      continue
    }

    if (token.startsWith('u ')) {
      const match = /^u .. \S+ \S+ \S+ \S+ \S+ \S+ \S+ \S+ (.*)$/.exec(token)
      if (!match) continue
      files.push({
        path: detachSlicedString(match[1]!, shouldDetach),
        status: 'U',
        staged: false,
        additions: null,
        deletions: null,
        binary: false,
      })
      continue
    }

    if (token.startsWith('? ')) {
      const filePath = detachSlicedString(token.slice(2), shouldDetach)
      if (filePath && !filePath.endsWith('/')) {
        files.push({
          path: filePath,
          status: '?',
          staged: false,
          additions: null,
          deletions: null,
          binary: false,
        })
      }
    }
  }

  let branch = branchHead
  if (branch === '(detached)') {
    branch =
      branchOid && branchOid !== '(initial)' ? branchOid.slice(0, 7) : 'HEAD'
  }
  return { branch, upstream, ahead, behind, files }
}

export function parseNameStatusZ(
  stdout: string,
): Array<{ path: string; status: WorkspaceFileStatusCode }> {
  const results: Array<{ path: string; status: WorkspaceFileStatusCode }> = []
  if (!stdout) return results
  const tokens = stdout.split('\0')
  for (let i = 0; i < tokens.length; i++) {
    const statusToken = tokens[i]
    if (!statusToken) continue
    const code = statusToken[0]
    if (code === 'R' || code === 'C') {
      const origPath = tokens[i + 1]
      const newPath = tokens[i + 2]
      i += 2
      if (origPath !== undefined && newPath) {
        results.push({ path: newPath, status: mapStatusChar(code) })
      }
    } else {
      const filePath = tokens[i + 1]
      i += 1
      if (filePath) {
        results.push({ path: filePath, status: mapStatusChar(code) })
      }
    }
  }
  return results
}
