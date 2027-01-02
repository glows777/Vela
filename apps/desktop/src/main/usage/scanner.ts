/**
 * Incremental local filesystem scanner for `claude`, `codex`, `agy`, and `pi`
 * JSONL logs plus read-only incremental sync from Core `<velaAgentDir>/vela.db`.
 *
 * Strictly Electron-free, symlink-safe (`lstat`), chunk-yielded (`setImmediate`),
 * and preserves incomplete trailing UTF-8 lines until newline.
 */

import { closeSync, openSync, readdirSync, readSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import {
  AgyWorkspaceResolver,
  isSafeDir,
  isSafePathChain,
  safeLstat,
  safeRealpath,
  selectBestAgyWorkspace,
} from './agy-workspace-resolver.ts'
import {
  decodeCarryState,
  encodeCarryState,
  type FileDeltaEngine,
  parseEngineDeltaLines,
} from './parsers.ts'
import type { UsageStore } from './store.ts'
import type {
  FileWatermark,
  NormalizedUsageEvent,
  ProjectRootMatcher,
  ProjectSlugResolver,
} from './types.ts'
import { syncLocalVelaDb } from './vela-sync.ts'

const READ_CHUNK_BYTES = 256 * 1024
const LINES_BATCH_SIZE = 2000
const YIELD_EVERY_FILES = 20
const MAX_WALK_DEPTH = 6

type DiscoveredFile = {
  engine: FileDeltaEngine
  filePath: string
}

export type LocalScanOptions = {
  homeDir?: string
  agyDataDir?: string
  velaAgentDir?: string
  agyWorkspaceResolver?: AgyWorkspaceResolver
  resolveProjectSlug?: ProjectSlugResolver
  resolveProjectMatch?: ProjectRootMatcher
  isDisposed?: () => boolean
  now?: () => number
}

export type LocalScanResult = {
  scannedFiles: number
  addedEvents: number
  velaAddedEvents: number
}

function yieldEventLoop(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve))
}

function safeReaddir(dir: string): string[] {
  try {
    return readdirSync(dir)
  } catch {
    return []
  }
}

function collectJsonlFilesRecursive(
  dir: string,
  engine: FileDeltaEngine,
  out: DiscoveredFile[],
  depth = 0,
): void {
  if (depth > MAX_WALK_DEPTH) return
  const dirStat = safeLstat(dir)
  if (!dirStat || dirStat.isSymbolicLink() || !dirStat.isDirectory()) return
  for (const name of safeReaddir(dir)) {
    const full = join(dir, name)
    const st = safeLstat(full)
    if (!st || st.isSymbolicLink()) continue
    if (st.isDirectory()) {
      collectJsonlFilesRecursive(full, engine, out, depth + 1)
    } else if (st.isFile() && name.endsWith('.jsonl')) {
      out.push({ engine, filePath: full })
    }
  }
}

function discoverClaudeFiles(homeDir: string, out: DiscoveredFile[]): void {
  if (!isSafePathChain(homeDir, ['.claude', 'projects'])) return
  const root = join(homeDir, '.claude', 'projects')

  for (const projectDirName of safeReaddir(root)) {
    const projectDir = join(root, projectDirName)
    if (!isSafeDir(projectDir)) continue

    for (const entry of safeReaddir(projectDir)) {
      const full = join(projectDir, entry)
      const st = safeLstat(full)
      if (!st || st.isSymbolicLink()) continue
      if (st.isFile() && entry.endsWith('.jsonl')) {
        out.push({ engine: 'claude', filePath: full })
      } else if (st.isDirectory()) {
        const subagentsDir = join(full, 'subagents')
        if (!isSafeDir(subagentsDir)) continue
        for (const subEntry of safeReaddir(subagentsDir)) {
          if (!subEntry.endsWith('.jsonl')) continue
          const subFile = join(subagentsDir, subEntry)
          const sfStat = safeLstat(subFile)
          if (sfStat && !sfStat.isSymbolicLink() && sfStat.isFile()) {
            out.push({ engine: 'claude', filePath: subFile })
          }
        }
      }
    }
  }
}

function discoverAgyFiles(agyRoot: string, out: DiscoveredFile[]): void {
  if (!isSafePathChain(agyRoot, ['brain'])) return
  const brainDir = join(agyRoot, 'brain')

  for (const convId of safeReaddir(brainDir)) {
    const convDir = join(brainDir, convId)
    if (!isSafePathChain(convDir, ['.system_generated', 'logs'])) continue
    const transcript = join(
      convDir,
      '.system_generated',
      'logs',
      'transcript.jsonl',
    )
    const tStat = safeLstat(transcript)
    if (tStat && !tStat.isSymbolicLink() && tStat.isFile()) {
      out.push({ engine: 'agy', filePath: transcript })
    }
  }
}

function discoverPiFiles(homeDir: string, out: DiscoveredFile[]): void {
  if (!isSafePathChain(homeDir, ['.pi', 'agent', 'sessions'])) return
  const root = join(homeDir, '.pi', 'agent', 'sessions')

  for (const bucket of safeReaddir(root)) {
    const bucketDir = join(root, bucket)
    if (!isSafeDir(bucketDir)) continue
    for (const file of safeReaddir(bucketDir)) {
      if (!file.endsWith('.jsonl')) continue
      const full = join(bucketDir, file)
      const fStat = safeLstat(full)
      if (fStat && !fStat.isSymbolicLink() && fStat.isFile()) {
        out.push({ engine: 'pi', filePath: full })
      }
    }
  }
}

function discoverLocalUsageFiles(options?: {
  homeDir?: string
  agyDataDir?: string
}): DiscoveredFile[] {
  const hasExplicitHome = options?.homeDir !== undefined
  const home = safeRealpath(options?.homeDir ?? homedir())
  const explicitAgyRoot =
    options?.agyDataDir?.trim() ||
    (!hasExplicitHome ? process.env.ANTIGRAVITY_APP_DATA_DIR?.trim() : '') ||
    ''
  const agyRoot = explicitAgyRoot
    ? safeRealpath(explicitAgyRoot)
    : join(home, '.gemini', 'antigravity-cli')

  const files: DiscoveredFile[] = []
  discoverClaudeFiles(home, files)
  if (isSafePathChain(home, ['.codex'])) {
    collectJsonlFilesRecursive(join(home, '.codex', 'sessions'), 'codex', files)
    collectJsonlFilesRecursive(
      join(home, '.codex', 'archived_sessions'),
      'codex',
      files,
    )
  }
  if (
    explicitAgyRoot ||
    isSafePathChain(home, ['.gemini', 'antigravity-cli'])
  ) {
    discoverAgyFiles(agyRoot, files)
  }
  discoverPiFiles(home, files)
  return files
}

/**
 * Streams complete `\n`-terminated UTF-8 lines starting from `startOffset` up to
 * `fileSize`. Trailing bytes after the last `\n` are intentionally left unread
 * so active JSONL writers never lose a half-written line.
 */
function streamCompleteLines(
  filePath: string,
  startOffset: number,
  fileSize: number,
  onBatch: (lines: string[], batchOffset: number) => void,
): { nextByteOffset: number } {
  if (fileSize <= startOffset) {
    return { nextByteOffset: startOffset }
  }
  const fd = openSync(filePath, 'r')
  const chunk = Buffer.allocUnsafe(
    Math.min(READ_CHUNK_BYTES, fileSize - startOffset),
  )
  let pos = startOffset
  let pending: Buffer = Buffer.alloc(0)
  let lineStartOffset = startOffset
  let batch: string[] = []
  let batchOffset = startOffset
  let consumedBytes = startOffset

  try {
    while (pos < fileSize) {
      const toRead = Math.min(chunk.length, fileSize - pos)
      const bytesRead = readSync(fd, chunk, 0, toRead, pos)
      if (bytesRead <= 0) break
      pos += bytesRead

      const view =
        pending.length > 0
          ? Buffer.concat([pending, chunk.subarray(0, bytesRead)])
          : chunk.subarray(0, bytesRead)

      let cursor = 0
      while (cursor < view.length) {
        const nl = view.indexOf(0x0a, cursor)
        if (nl === -1) break
        const lineEnd = nl > cursor && view[nl - 1] === 0x0d ? nl - 1 : nl
        const line = view.subarray(cursor, lineEnd).toString('utf8')
        const lineByteLen = nl + 1 - cursor
        if (batch.length === 0) batchOffset = lineStartOffset
        batch.push(line)
        lineStartOffset += lineByteLen
        consumedBytes = lineStartOffset
        cursor = nl + 1

        if (batch.length >= LINES_BATCH_SIZE) {
          onBatch(batch, batchOffset)
          batch = []
        }
      }

      pending =
        cursor < view.length
          ? Buffer.from(view.subarray(cursor))
          : Buffer.alloc(0)
    }

    if (batch.length > 0) {
      onBatch(batch, batchOffset)
    }
  } finally {
    closeSync(fd)
  }

  return { nextByteOffset: consumedBytes }
}

export async function scanLocalUsage(
  store: UsageStore,
  options?: LocalScanOptions,
): Promise<LocalScanResult> {
  const now = options?.now ?? Date.now
  const isDisposed = options?.isDisposed
  if (isDisposed?.()) {
    return { scannedFiles: 0, addedEvents: 0, velaAddedEvents: 0 }
  }
  const hasExplicitHome = options?.homeDir !== undefined
  const home = options?.homeDir ?? homedir()
  const velaAgentDir =
    options?.velaAgentDir?.trim() ||
    (!hasExplicitHome ? process.env.VELA_AGENT_DIR?.trim() : '') ||
    join(home, '.vela')

  const files = discoverLocalUsageFiles({
    homeDir: options?.homeDir,
    agyDataDir: options?.agyDataDir,
  })
  const agyWorkspaceResolver =
    options?.agyWorkspaceResolver ??
    new AgyWorkspaceResolver({
      homeDir: options?.homeDir,
      agyDataDir: options?.agyDataDir,
      now,
    })
  const projectMatcher: ProjectRootMatcher | undefined =
    options?.resolveProjectMatch ??
    (options?.resolveProjectSlug
      ? (cwd, host = 'local') => {
          const slug = options.resolveProjectSlug!(cwd, host)
          if (!slug) return null
          const normalized =
            cwd?.trim().replace(/\\/g, '/').replace(/\/+$/, '') ?? ''
          return { slug, matchedRootLength: normalized.length }
        }
      : undefined)
  const watermarks = store.listWatermarks('local')

  let scannedFiles = 0
  let addedEvents = 0

  for (let i = 0; i < files.length; i++) {
    if (i > 0 && i % YIELD_EVERY_FILES === 0) {
      await yieldEventLoop()
    }
    if (isDisposed?.()) {
      return { scannedFiles, addedEvents, velaAddedEvents: 0 }
    }
    const { engine, filePath } = files[i]!
    const st = safeLstat(filePath)
    if (!st || st.isSymbolicLink() || !st.isFile()) continue

    const wmKey = `${engine}:${filePath}`
    const prev = watermarks.get(wmKey)
    if (
      prev &&
      prev.inode === st.ino &&
      prev.mtimeMs === st.mtimeMs &&
      prev.sizeBytes === st.size
    ) {
      continue
    }

    const resetFile = Boolean(
      prev && (st.size < prev.byteOffset || st.ino !== prev.inode),
    )
    const startOffset = resetFile ? 0 : (prev?.byteOffset ?? 0)
    let carry = resetFile
      ? decodeCarryState(null, null)
      : decodeCarryState(prev?.lastModel ?? null, prev?.lastTotalJson ?? null)

    const fileEvents: NormalizedUsageEvent[] = []
    let purgeCodexFallback = false
    let nextByteOffset = startOffset

    try {
      const res = streamCompleteLines(
        filePath,
        startOffset,
        st.size,
        (lines, batchOffset) => {
          const parsed = parseEngineDeltaLines(engine, lines, {
            host: 'local',
            filePath,
            startOffsetBytes: batchOffset,
            fallbackTsMs: st.mtimeMs || now(),
            carry,
          })
          carry = parsed.nextCarry
          if (parsed.purgeCodexFallback) {
            purgeCodexFallback = true
            for (let j = fileEvents.length - 1; j >= 0; j--) {
              if (fileEvents[j]!.sourceKind === 'token_count_fallback') {
                fileEvents.splice(j, 1)
              }
            }
          }
          for (const ev of parsed.events) {
            if (ev.engine === 'agy') {
              if (!ev.cwd) {
                const resolved = selectBestAgyWorkspace(
                  agyWorkspaceResolver.resolveWorkspaces(ev.sessionId),
                  projectMatcher,
                  'local',
                )
                if (resolved) {
                  ev.cwd = resolved.cwd
                  ev.projectSlug = resolved.projectSlug
                }
              } else {
                const directMatch = projectMatcher?.(ev.cwd, 'local') ?? null
                if (directMatch) {
                  ev.projectSlug = directMatch.slug
                } else {
                  const resolved = selectBestAgyWorkspace(
                    agyWorkspaceResolver.resolveWorkspaces(ev.sessionId),
                    projectMatcher,
                    'local',
                  )
                  if (resolved?.projectSlug) {
                    ev.cwd = resolved.cwd
                    ev.projectSlug = resolved.projectSlug
                  }
                }
              }
            } else if (projectMatcher) {
              ev.projectSlug = projectMatcher(ev.cwd, 'local')?.slug ?? null
            }
            fileEvents.push(ev)
          }
        },
      )
      nextByteOffset = res.nextByteOffset
    } catch {
      // Skip transient unreadable/vanished file cleanly.
      continue
    }

    if (isDisposed?.()) {
      return { scannedFiles, addedEvents, velaAddedEvents: 0 }
    }

    const encodedCarry = encodeCarryState(carry)
    const nextWatermark: FileWatermark = {
      host: 'local',
      engine,
      filePath,
      inode: st.ino,
      mtimeMs: st.mtimeMs,
      sizeBytes: st.size,
      byteOffset: nextByteOffset,
      lastModel: encodedCarry.lastModel,
      lastTotalJson: encodedCarry.lastTotalJson,
      updatedAt: now(),
    }

    store.applyFileDelta({
      watermark: nextWatermark,
      events: fileEvents,
      resetFile,
      purgeCodexFallback,
    })
    scannedFiles++
    addedEvents += fileEvents.length
  }

  if (isDisposed?.()) {
    return { scannedFiles, addedEvents, velaAddedEvents: 0 }
  }

  const velaAddedEvents = syncLocalVelaDb(
    velaAgentDir,
    store,
    options?.resolveProjectSlug,
    now,
    isDisposed,
  )

  return { scannedFiles, addedEvents, velaAddedEvents }
}
