/**
 * Main-process Workspace Inspector file browser, file search, and bounded
 * file preview reader for local and remote workspaces.
 */

import type { Dirent } from 'node:fs'
import { lstat, open, readdir, realpath, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import path from 'node:path'
import { isMacTccSymlinkSafe } from '@glows777/vela/internal/shared/macos-tcc-guard'
import type {
  WorkspaceDirListing,
  WorkspaceFileEntry,
  WorkspaceFilePreview,
  WorkspaceFileSearchResult,
} from '../../shared/workspace-inspector.ts'
import {
  type ResolvedWorkspace,
  validateOptionalRelativeDir,
  validateRelativePath,
} from './resolve.ts'

const MAX_DIR_ENTRIES = 500
const MAX_SEARCH_ENTRIES = 150
const MAX_SEARCH_DEPTH = 5
const MAX_LOCAL_WALK_VISITS = 20_000
const MAX_FILE_PREVIEW_BYTES = 512 * 1024
const BINARY_PROBE_BYTES = 8 * 1024
const MAX_REMOTE_FIND_BYTES = 2 * 1024 * 1024
const DEFAULT_FILE_TIMEOUT_SEC = 15

const LIST_SKIP_NAMES = new Set(['.git', '.DS_Store'])
const WALK_SKIP_NAMES = new Set(['.git', 'node_modules', '.DS_Store'])

type ExecResult = {
  code: number
  stdout: string
  stderr: string
  truncated: boolean
}

async function execCommand(
  resolved: ResolvedWorkspace,
  argv: readonly string[],
  options?: { cwd?: string; timeout?: number; maxStdoutBytes?: number },
): Promise<ExecResult> {
  const maxBytes = options?.maxStdoutBytes
  if (resolved.isRemote && resolved.client && resolved.machine) {
    const res = await resolved.client.machineExec({
      argv: [...argv],
      on: resolved.machine,
      cwd: options?.cwd ?? resolved.cwd,
      timeout: options?.timeout ?? DEFAULT_FILE_TIMEOUT_SEC,
    })
    if (res.timed_out) {
      throw new Error(`Remote command timed out: ${argv[0] ?? 'command'}`)
    }
    const rawBuf = Buffer.from(res.stdoutBytes)
    const exceededMax = maxBytes !== undefined && rawBuf.byteLength > maxBytes
    const outBuf = exceededMax
      ? Buffer.from(trimIncompleteUtf8Tail(rawBuf.subarray(0, maxBytes)))
      : rawBuf
    const code = res.code ?? (res.signal !== null ? 128 + res.signal : 1)
    return {
      code,
      stdout: outBuf.toString('utf8'),
      stderr: Buffer.from(res.stderrBytes).toString('utf8').slice(-8192),
      truncated: Boolean(res.truncated) || exceededMax,
    }
  }

  const controller = new AbortController()
  let stdout = ''
  let stderr = ''
  let bytes = 0
  let truncated = false

  const result = await resolved.env.exec(
    argv,
    {
      cwd: options?.cwd ?? resolved.cwd,
      timeout: options?.timeout ?? DEFAULT_FILE_TIMEOUT_SEC,
      onOutput(chunk, _signal, { stream }) {
        if (stream === 'stderr') {
          stderr = (stderr + chunk).slice(-8192)
          return
        }
        if (truncated) return
        if (maxBytes !== undefined) {
          const chunkBuf = Buffer.from(chunk, 'utf8')
          if (bytes + chunkBuf.byteLength > maxBytes) {
            const remaining = Math.max(0, maxBytes - bytes)
            if (remaining > 0) {
              const slice = trimIncompleteUtf8Tail(
                chunkBuf.subarray(0, remaining),
              )
              stdout += Buffer.from(slice).toString('utf8')
              bytes += slice.byteLength
            }
            truncated = true
            controller.abort()
            return
          }
          bytes += chunkBuf.byteLength
        }
        stdout += chunk
      },
    },
    controller.signal,
  )

  if (!result.ok) {
    if (controller.signal.aborted && result.error.code === 'aborted') {
      return { code: 0, stdout, stderr, truncated }
    }
    throw result.error
  }
  return { code: result.value.exitCode, stdout, stderr, truncated }
}

function isInsideRoot(target: string, root: string, sep: string): boolean {
  if (target === root) return true
  const prefix = root.endsWith(sep) ? root : `${root}${sep}`
  return target.startsWith(prefix)
}

async function resolveLocalConfinedPath(
  cwd: string,
  relPath: string,
  allowRoot = false,
): Promise<string> {
  const realRoot = await realpath(cwd)
  const candidate = relPath ? path.resolve(realRoot, relPath) : realRoot
  if (!isInsideRoot(candidate, realRoot, path.sep)) {
    throw new Error(`Path escapes workspace root: ${relPath}`)
  }
  if (
    !(await isMacTccSymlinkSafe(candidate, {
      homeDir: process.env.HOME?.trim() || homedir(),
    }))
  ) {
    throw new Error(
      `Path targets inaccessible macOS TCC-protected location: ${relPath}`,
    )
  }
  const realTarget = await realpath(candidate)
  if (!isInsideRoot(realTarget, realRoot, path.sep)) {
    throw new Error(`Path escapes workspace root via symlink: ${relPath}`)
  }
  if (!allowRoot && realTarget === realRoot) {
    throw new Error('Path must refer to a file inside workspace root')
  }
  return realTarget
}

async function resolveRemoteConfinedPath(
  resolved: ResolvedWorkspace,
  relPath: string,
  allowRoot = false,
): Promise<string> {
  const cleanRoot =
    resolved.cwd === '/' ? '/' : resolved.cwd.replace(/\/+$/, '')
  const candidate = relPath ? path.posix.join(cleanRoot, relPath) : cleanRoot
  if (!isInsideRoot(candidate, cleanRoot, '/')) {
    throw new Error(`Path escapes workspace root: ${relPath}`)
  }
  const [rootRealRes, targetRealRes] = await Promise.all([
    resolved.env.canonicalPath(cleanRoot),
    relPath
      ? resolved.env.canonicalPath(candidate)
      : resolved.env.canonicalPath(cleanRoot),
  ])
  if (!rootRealRes.ok) {
    throw new Error(
      `Failed to resolve workspace root: ${rootRealRes.error.message}`,
    )
  }
  if (!targetRealRes.ok) {
    throw new Error(
      `Failed to resolve path ${relPath || '.'}: ${targetRealRes.error.message}`,
    )
  }
  const realRoot =
    rootRealRes.value === '/' ? '/' : rootRealRes.value.replace(/\/+$/, '')
  const realTarget =
    targetRealRes.value === '/' ? '/' : targetRealRes.value.replace(/\/+$/, '')
  if (!isInsideRoot(realTarget, realRoot, '/')) {
    throw new Error(`Path escapes workspace root via symlink: ${relPath}`)
  }
  if (!allowRoot && realTarget === realRoot) {
    throw new Error('Path must refer to a file inside workspace root')
  }
  return realTarget
}

function sortWorkspaceEntries(entries: WorkspaceFileEntry[]): void {
  entries.sort((a, b) => {
    if (a.kind !== b.kind) return a.kind === 'dir' ? -1 : 1
    return a.name.localeCompare(b.name)
  })
}

function trimIncompleteUtf8Tail(buf: Uint8Array): Uint8Array {
  if (buf.byteLength === 0) return buf
  const searchStart = Math.max(0, buf.byteLength - 4)
  let leadIdx = buf.byteLength - 1
  while (leadIdx >= searchStart && (buf[leadIdx]! & 0xc0) === 0x80) {
    leadIdx--
  }
  if (leadIdx < searchStart) return buf
  const lead = buf[leadIdx]!
  let expected = 1
  if ((lead & 0x80) === 0) expected = 1
  else if ((lead & 0xe0) === 0xc0) expected = 2
  else if ((lead & 0xf0) === 0xe0) expected = 3
  else if ((lead & 0xf8) === 0xf0) expected = 4
  const actual = buf.byteLength - leadIdx
  return actual < expected ? buf.subarray(0, leadIdx) : buf
}

function countTextLines(content: string): number {
  if (content.length === 0) return 0
  const parts = content.split('\n')
  return content.endsWith('\n') ? parts.length - 1 : parts.length
}

function buildPreviewFromBytes(
  relPath: string,
  rawBytes: Uint8Array,
  totalSize: number,
  forceTruncated = false,
): WorkspaceFilePreview {
  const truncated =
    forceTruncated ||
    totalSize > MAX_FILE_PREVIEW_BYTES ||
    rawBytes.byteLength > MAX_FILE_PREVIEW_BYTES
  const capped =
    rawBytes.byteLength > MAX_FILE_PREVIEW_BYTES
      ? rawBytes.subarray(0, MAX_FILE_PREVIEW_BYTES)
      : rawBytes
  const probeLen = Math.min(capped.byteLength, BINARY_PROBE_BYTES)
  const binary = capped.subarray(0, probeLen).includes(0)
  if (binary) {
    return {
      path: relPath,
      content: '',
      size: totalSize,
      binary: true,
      truncated: false,
      lineCount: 0,
    }
  }
  const safeBytes = truncated ? trimIncompleteUtf8Tail(capped) : capped
  const content = Buffer.from(
    safeBytes.buffer,
    safeBytes.byteOffset,
    safeBytes.byteLength,
  ).toString('utf8')
  return {
    path: relPath,
    content,
    size: totalSize,
    binary: false,
    truncated,
    lineCount: countTextLines(content),
  }
}

/** Lists a workspace directory (sorted dirs first, capped at 500 entries). */
export async function listWorkspaceDir(
  resolved: ResolvedWorkspace,
  relDir = '',
): Promise<WorkspaceDirListing> {
  const normalizedDir = validateOptionalRelativeDir(relDir)

  if (!resolved.isRemote) {
    const realRoot = await realpath(resolved.cwd)
    const absDir = await resolveLocalConfinedPath(
      resolved.cwd,
      normalizedDir,
      true,
    )
    const dirInfo = await stat(absDir)
    if (!dirInfo.isDirectory()) {
      throw new Error(`Not a directory: ${normalizedDir || '.'}`)
    }
    const dirents = await readdir(absDir, { withFileTypes: true })
    const all: WorkspaceFileEntry[] = []
    const symlinkNames = new Set<string>()
    for (const dirent of dirents) {
      if (LIST_SKIP_NAMES.has(dirent.name)) continue
      let kind: 'dir' | 'file' = dirent.isDirectory() ? 'dir' : 'file'
      let size: number | undefined
      if (dirent.isSymbolicLink()) {
        symlinkNames.add(dirent.name)
        const entryAbsPath = path.join(absDir, dirent.name)
        try {
          if (
            await isMacTccSymlinkSafe(entryAbsPath, {
              homeDir: process.env.HOME?.trim() || homedir(),
            })
          ) {
            const realTarget = await realpath(entryAbsPath)
            if (isInsideRoot(realTarget, realRoot, path.sep)) {
              const targetInfo = await stat(realTarget)
              kind = targetInfo.isDirectory() ? 'dir' : 'file'
              if (targetInfo.isFile()) size = targetInfo.size
            }
          }
        } catch {
          // Escaping, broken, or unreadable symlink: skip stat to avoid probing outside targets.
        }
      }
      const entryPath = normalizedDir
        ? `${normalizedDir}/${dirent.name}`
        : dirent.name
      const entry: WorkspaceFileEntry = {
        name: dirent.name,
        path: entryPath,
        kind,
      }
      if (size !== undefined) entry.size = size
      all.push(entry)
    }
    sortWorkspaceEntries(all)
    const truncated = all.length > MAX_DIR_ENTRIES
    const entries = all.slice(0, MAX_DIR_ENTRIES)
    await Promise.all(
      entries.map(async (entry) => {
        if (entry.kind !== 'file' || symlinkNames.has(entry.name)) return
        try {
          const info = await lstat(path.join(absDir, entry.name))
          if (info.isFile()) entry.size = info.size
        } catch {
          // Leave size undefined when lstat fails.
        }
      }),
    )
    return {
      rootName: resolved.rootName,
      dir: normalizedDir,
      entries,
      truncated,
    }
  }

  const absDir = await resolveRemoteConfinedPath(resolved, normalizedDir, true)
  const dirInfo = await resolved.env.fileInfo(absDir)
  if (!dirInfo.ok) {
    throw new Error(
      `Failed to inspect directory ${normalizedDir || '.'}: ${dirInfo.error.message}`,
    )
  }
  if (dirInfo.value.kind !== 'directory') {
    throw new Error(`Not a directory: ${normalizedDir || '.'}`)
  }
  const res = await execCommand(resolved, ['ls', '-1Ap', '--', absDir])
  if (res.code !== 0) {
    throw new Error(
      `Failed to list directory ${normalizedDir || '.'}: ${res.stderr.trim() || `exit ${res.code}`}`,
    )
  }
  const all: WorkspaceFileEntry[] = []
  for (const rawLine of res.stdout.split(/\r?\n/)) {
    if (!rawLine) continue
    const isDir = rawLine.endsWith('/')
    const name = isDir ? rawLine.slice(0, -1) : rawLine
    if (!name || name === '.' || name === '..' || LIST_SKIP_NAMES.has(name)) {
      continue
    }
    const entryPath = normalizedDir ? `${normalizedDir}/${name}` : name
    all.push({ name, path: entryPath, kind: isDir ? 'dir' : 'file' })
  }
  sortWorkspaceEntries(all)
  const truncated = all.length > MAX_DIR_ENTRIES
  return {
    rootName: resolved.rootName,
    dir: normalizedDir,
    entries: all.slice(0, MAX_DIR_ENTRIES),
    truncated,
  }
}

async function searchLocalNonGitFiles(
  cwd: string,
  needle: string,
): Promise<{ entries: WorkspaceFileEntry[]; truncated: boolean }> {
  const realRoot = await realpath(cwd)
  const matches: WorkspaceFileEntry[] = []
  let truncated = false
  let visited = 0

  async function walk(absDir: string, relDir: string, depth: number) {
    if (
      depth > MAX_SEARCH_DEPTH ||
      truncated ||
      visited >= MAX_LOCAL_WALK_VISITS
    ) {
      return
    }
    let dirents: Dirent[]
    try {
      dirents = await readdir(absDir, { withFileTypes: true })
    } catch {
      return
    }
    dirents.sort((a, b) => a.name.localeCompare(b.name))
    for (const dirent of dirents) {
      if (truncated || visited >= MAX_LOCAL_WALK_VISITS) break
      if (WALK_SKIP_NAMES.has(dirent.name)) continue
      if (dirent.isSymbolicLink()) continue
      visited++
      const relPath = relDir ? `${relDir}/${dirent.name}` : dirent.name
      if (dirent.isDirectory()) {
        if (depth < MAX_SEARCH_DEPTH) {
          await walk(path.join(absDir, dirent.name), relPath, depth + 1)
        }
        continue
      }
      if (!dirent.isFile()) continue
      if (!needle || relPath.toLowerCase().includes(needle)) {
        if (matches.length >= MAX_SEARCH_ENTRIES) {
          truncated = true
          break
        }
        matches.push({ name: dirent.name, path: relPath, kind: 'file' })
      }
    }
  }

  await walk(realRoot, '', 1)
  matches.sort((a, b) => a.path.localeCompare(b.path))
  return { entries: matches, truncated }
}

/** Searches workspace files case-insensitively (git ls-files when available, bounded walk otherwise). */
export async function searchWorkspaceFiles(
  resolved: ResolvedWorkspace,
  query: string,
): Promise<WorkspaceFileSearchResult> {
  const needle = query.trim().toLowerCase()

  const gitRes = await execCommand(resolved, [
    'git',
    '--no-optional-locks',
    '-c',
    'core.quotepath=false',
    'ls-files',
    '--cached',
    '--others',
    '--exclude-standard',
    '-z',
  ])

  if (gitRes.code === 0) {
    const gitOutput = gitRes.truncated
      ? gitRes.stdout.slice(0, Math.max(0, gitRes.stdout.lastIndexOf('\0')))
      : gitRes.stdout
    const seen = new Set<string>()
    const matched: WorkspaceFileEntry[] = []
    for (const rawPath of gitOutput.split('\0')) {
      if (!rawPath || seen.has(rawPath)) continue
      const name = path.posix.basename(rawPath)
      if (LIST_SKIP_NAMES.has(name)) continue
      seen.add(rawPath)
      if (!needle || rawPath.toLowerCase().includes(needle)) {
        matched.push({ name, path: rawPath, kind: 'file' })
      }
    }
    matched.sort((a, b) => a.path.localeCompare(b.path))
    const truncated = gitRes.truncated || matched.length > MAX_SEARCH_ENTRIES
    return {
      rootName: resolved.rootName,
      entries: matched.slice(0, MAX_SEARCH_ENTRIES),
      truncated,
    }
  }

  if (!resolved.isRemote) {
    const { entries, truncated } = await searchLocalNonGitFiles(
      resolved.cwd,
      needle,
    )
    return { rootName: resolved.rootName, entries, truncated }
  }

  const findRes = await execCommand(
    resolved,
    [
      'find',
      '.',
      '-maxdepth',
      String(MAX_SEARCH_DEPTH),
      '(',
      '-name',
      '.git',
      '-o',
      '-name',
      'node_modules',
      ')',
      '-prune',
      '-o',
      '-type',
      'f',
      '-print',
    ],
    { maxStdoutBytes: MAX_REMOTE_FIND_BYTES },
  )
  if (findRes.code !== 0 && !findRes.stdout) {
    throw new Error(
      `Failed to search remote files: ${findRes.stderr.trim() || `exit ${findRes.code}`}`,
    )
  }
  const findOutput = findRes.truncated
    ? findRes.stdout.slice(0, Math.max(0, findRes.stdout.lastIndexOf('\n')))
    : findRes.stdout
  const matched: WorkspaceFileEntry[] = []
  for (const rawLine of findOutput.split(/\r?\n/)) {
    const relPath = rawLine.replace(/^\.\//, '')
    if (!relPath || relPath === '.') continue
    const name = path.posix.basename(relPath)
    if (LIST_SKIP_NAMES.has(name)) continue
    if (!needle || relPath.toLowerCase().includes(needle)) {
      matched.push({ name, path: relPath, kind: 'file' })
    }
  }
  matched.sort((a, b) => a.path.localeCompare(b.path))
  const truncated = findRes.truncated || matched.length > MAX_SEARCH_ENTRIES
  return {
    rootName: resolved.rootName,
    entries: matched.slice(0, MAX_SEARCH_ENTRIES),
    truncated,
  }
}

/** Reads a bounded file preview (capped at 512 KiB, NUL-byte binary detection in first 8 KiB). */
export async function readWorkspaceFile(
  resolved: ResolvedWorkspace,
  relPath: string,
): Promise<WorkspaceFilePreview> {
  const normalizedPath = validateRelativePath(relPath, 'file path')

  if (!resolved.isRemote) {
    const absPath = await resolveLocalConfinedPath(resolved.cwd, normalizedPath)
    const info = await stat(absPath)
    if (!info.isFile()) {
      throw new Error(`Not a regular file: ${normalizedPath}`)
    }
    const maxRead = Math.min(info.size, MAX_FILE_PREVIEW_BYTES + 1)
    if (maxRead === 0) {
      return buildPreviewFromBytes(normalizedPath, new Uint8Array(0), 0)
    }
    const handle = await open(absPath, 'r')
    try {
      const buf = Buffer.allocUnsafe(maxRead)
      let offset = 0
      while (offset < maxRead) {
        const { bytesRead } = await handle.read(
          buf,
          offset,
          maxRead - offset,
          offset,
        )
        if (bytesRead === 0) break
        offset += bytesRead
      }
      return buildPreviewFromBytes(
        normalizedPath,
        buf.subarray(0, offset),
        info.size,
      )
    } finally {
      await handle.close()
    }
  }

  const absPath = await resolveRemoteConfinedPath(
    resolved,
    normalizedPath,
    false,
  )
  const fileInfoRes = await resolved.env.fileInfo(absPath)
  if (!fileInfoRes.ok) {
    throw new Error(
      `Failed to inspect remote file ${normalizedPath}: ${fileInfoRes.error.message}`,
    )
  }
  if (fileInfoRes.value.kind !== 'file') {
    throw new Error(`Not a regular file: ${normalizedPath}`)
  }
  const headArgv = [
    'head',
    '-c',
    String(MAX_FILE_PREVIEW_BYTES + 1),
    '--',
    absPath,
  ]
  const wcArgv = ['wc', '-c', '--', absPath]

  if (resolved.client && resolved.machine) {
    const [headRes, wcRes] = await Promise.all([
      resolved.client.machineExec({
        argv: headArgv,
        on: resolved.machine,
        cwd: resolved.cwd,
        timeout: DEFAULT_FILE_TIMEOUT_SEC,
      }),
      resolved.client
        .machineExec({
          argv: wcArgv,
          on: resolved.machine,
          cwd: resolved.cwd,
          timeout: DEFAULT_FILE_TIMEOUT_SEC,
        })
        .catch(() => null),
    ])
    if (headRes.timed_out) {
      throw new Error(`Timed out reading remote file: ${normalizedPath}`)
    }
    if (headRes.code !== 0) {
      throw new Error(
        `Failed to read remote file ${normalizedPath}: ${headRes.stderr.trim() || `exit ${headRes.code ?? 1}`}`,
      )
    }
    const wcMatch = wcRes?.code === 0 ? /^\s*(\d+)/.exec(wcRes.stdout) : null
    const totalSize = wcMatch
      ? Number.parseInt(wcMatch[1]!, 10)
      : headRes.stdoutBytes.byteLength
    return buildPreviewFromBytes(
      normalizedPath,
      headRes.stdoutBytes,
      totalSize,
      headRes.truncated,
    )
  }

  const [headRes, wcRes] = await Promise.all([
    execCommand(resolved, headArgv),
    execCommand(resolved, wcArgv).catch(() => null),
  ])
  if (headRes.code !== 0) {
    throw new Error(
      `Failed to read remote file ${normalizedPath}: ${headRes.stderr.trim() || `exit ${headRes.code}`}`,
    )
  }
  const rawBytes = Buffer.from(headRes.stdout, 'utf8')
  const wcMatch = wcRes?.code === 0 ? /^\s*(\d+)/.exec(wcRes.stdout) : null
  const totalSize = wcMatch
    ? Number.parseInt(wcMatch[1]!, 10)
    : rawBytes.byteLength
  return buildPreviewFromBytes(normalizedPath, rawBytes, totalSize)
}
