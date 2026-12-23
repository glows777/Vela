/**
 * Shared helpers for vertical Herdr engine adapters (flag parsing, path validation,
 * bounded file discovery, and candidate title extraction).
 */

import type { Dirent } from 'node:fs'
import { readdir, stat } from 'node:fs/promises'
import { basename, join, posix } from 'node:path'
import {
  allowedRootPath,
  allowedRootRelative,
  assertUnderAllowedRoot,
  isValidSessionId,
  readLocalFileNoFollow,
  toHomeRelative,
} from '../parsers/normalize.ts'
import type {
  FileSessionBinding,
  PendingSessionBinding,
  SessionCandidate,
  TranscriptEngine,
  TranscriptIO,
} from '../parsers/types.ts'

const FIND_TIMEOUT_SEC = 5
const MAX_TITLE_CHARS = 120

export const boundTranscriptPath = (
  abs: string,
  on: string | null,
  io: TranscriptIO,
): string => (io.isLocal(on) ? abs : toHomeRelative(abs, io.homeDir))

export function validateTranscriptPath(
  engine: TranscriptEngine,
  target: string,
  on: string | null,
  io: TranscriptIO,
): string | null {
  try {
    return assertUnderAllowedRoot(engine, target, io.homeDir, {
      agyDataDir: io.isLocal(on) ? io.agyDataDir : undefined,
      verifyLocal: io.isLocal(on),
    })
  } catch {
    return null
  }
}

export function makeFileBinding(
  engine: TranscriptEngine,
  sessionId: string,
  abs: string,
  source: FileSessionBinding['source'],
  on: string | null,
  io: TranscriptIO,
): FileSessionBinding {
  return {
    kind: 'file',
    engine,
    sessionId,
    path: boundTranscriptPath(abs, on, io),
    source,
  }
}

export function makePendingBinding(
  engine: string,
  sessionId?: string,
): PendingSessionBinding {
  return {
    kind: 'pending',
    engine,
    ...(sessionId ? { sessionId } : {}),
    reason: 'awaiting_transcript',
  }
}

export type EngineLaunchPrepInput = {
  readonly argv: readonly string[]
  readonly labels: Readonly<Record<string, string>>
  readonly bypassPermissions: boolean
  readonly injectHostContext?: boolean
  readonly on?: string
  readonly home?: string
  readonly env?: Record<string, string | undefined>
  readonly piTelemetryExtensionPath?: string
  readonly telemetry?: boolean
  readonly idGenerator: () => string
}

export type EngineLaunchPrepResult = {
  readonly argv: string[]
  readonly labels: Record<string, string>
}

export function hasFlagBeforeDoubleDash(
  argv: readonly string[],
  flags: ReadonlySet<string>,
): boolean {
  for (let i = 1; i < argv.length; i++) {
    const arg = argv[i]!
    if (arg === '--') break
    if (flags.has(arg)) return true
    const eq = arg.indexOf('=')
    if (eq > 0 && flags.has(arg.slice(0, eq))) return true
  }
  return false
}

export function extractArgvFlagValue(
  argv: readonly string[],
  flags: readonly string[],
): string | null {
  for (let i = 1; i < argv.length; i++) {
    const arg = argv[i]!
    if (arg === '--') break
    for (const flag of flags) {
      if (arg === flag) {
        const next = argv[i + 1]
        return next && !next.startsWith('-') ? next : null
      }
      if (flag.startsWith('--') && arg.startsWith(`${flag}=`)) {
        const value = arg.slice(flag.length + 1)
        return value && !value.startsWith('-') ? value : null
      }
    }
  }
  return null
}

async function walkLocalFiles(
  root: string,
  maxDepth: number,
  match: (name: string) => boolean,
): Promise<{ path: string; mtimeMs: number }[]> {
  const out: { path: string; mtimeMs: number }[] = []
  const visit = async (dir: string, depth: number): Promise<void> => {
    let entries: Dirent[]
    try {
      entries = await readdir(dir, { withFileTypes: true, encoding: 'utf8' })
    } catch {
      return
    }
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue
      const full = join(dir, entry.name)
      if (entry.isDirectory() && depth < maxDepth) {
        await visit(full, depth + 1)
      } else if (entry.isFile() && match(entry.name)) {
        const info = await stat(full).catch(() => null)
        if (info?.isFile()) out.push({ path: full, mtimeMs: info.mtimeMs })
      }
    }
  }
  await visit(root, 1)
  return out
}

async function remoteFindFiles(
  on: string,
  relRoot: string,
  maxDepth: number,
  nameGlob: string,
  io: TranscriptIO,
): Promise<string[]> {
  const res = await io
    .exec({
      on,
      argv: [
        'find',
        relRoot,
        '-maxdepth',
        String(maxDepth),
        '-type',
        'f',
        '-name',
        nameGlob,
      ],
      timeout: FIND_TIMEOUT_SEC,
    })
    .catch(() => null)
  if (res?.code !== 0) return []
  return res.stdout
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
}

async function remoteListDirEntries(
  on: string,
  relDir: string,
  io: TranscriptIO,
): Promise<string[]> {
  const res = await io
    .exec({
      on,
      argv: ['ls', '-1', '--', relDir],
      timeout: FIND_TIMEOUT_SEC,
    })
    .catch(() => null)
  if (res?.code !== 0) return []
  return res.stdout
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => Boolean(line) && !line.includes('/'))
}

const CODEX_FORK_TAIL_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.jsonl$/i

export async function findUniqueEngineFile(
  engine: 'pi' | 'codex' | 'claude',
  suffix: string,
  maxDepth: number,
  on: string | null,
  io: TranscriptIO,
  subDir?: string,
): Promise<string | null> {
  const depth = subDir ? Math.max(1, maxDepth - 1) : maxDepth
  const isCodex = engine === 'codex'
  const isClaude = engine === 'claude'
  const isCodexForkPrefix = isCodex && suffix.endsWith('_')
  const matchesName = (name: string): boolean => {
    if (isClaude) return name === suffix
    if (isCodexForkPrefix) {
      if (!name.startsWith('rollout-') || !name.endsWith('.jsonl')) return false
      const idx = name.indexOf(suffix)
      if (idx < 0) return false
      return CODEX_FORK_TAIL_RE.test(name.slice(idx + suffix.length))
    }
    return (!isCodex || name.startsWith('rollout-')) && name.endsWith(suffix)
  }
  if (io.isLocal(on)) {
    const root = allowedRootPath(engine, io.homeDir)
    const hits = await walkLocalFiles(
      subDir ? join(root, subDir) : root,
      depth,
      matchesName,
    )
    return hits.length === 1
      ? validateTranscriptPath(engine, hits[0]!.path, on, io)
      : null
  }
  if (on === null) return null
  const rel = subDir
    ? `${allowedRootRelative(engine)}/${subDir}`
    : allowedRootRelative(engine)
  if (!isCodex && subDir) {
    const names = await remoteListDirEntries(on, rel, io)
    const hits = names.filter(matchesName).map((name) => `${rel}/${name}`)
    return hits.length === 1
      ? validateTranscriptPath(engine, hits[0]!, on, io)
      : null
  }
  const glob = isCodexForkPrefix
    ? `rollout-*${suffix}*.jsonl`
    : isCodex
      ? `rollout-*${suffix}`
      : isClaude
        ? suffix
        : `*${suffix}`
  const rawHits = await remoteFindFiles(on, rel, depth, glob, io)
  const hits = rawHits.filter((hit) => matchesName(posix.basename(hit)))
  return hits.length === 1
    ? validateTranscriptPath(engine, hits[0]!, on, io)
    : null
}

function summarizeCandidateTitle(text: string): string | undefined {
  const single = text.replace(/\s+/g, ' ').trim()
  if (!single) return undefined
  return single.length <= MAX_TITLE_CHARS
    ? single
    : `${single.slice(0, MAX_TITLE_CHARS - 1)}…`
}

export function extractTitleFromJsonlHead(
  headText: string,
  extractCandidate: (record: Record<string, unknown>) => string | undefined,
): string | undefined {
  for (const line of headText.split('\n')) {
    const trimmed = line.trim()
    if (!trimmed) continue
    let parsed: unknown
    try {
      parsed = JSON.parse(trimmed)
    } catch {
      continue
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      continue
    }
    const candidate = extractCandidate(parsed as Record<string, unknown>)
    const title = candidate ? summarizeCandidateTitle(candidate) : undefined
    if (title) return title
  }
  return undefined
}

export async function listEngineFileCandidates(input: {
  engine: TranscriptEngine
  depth: number
  localFilter: (name: string) => boolean
  remoteGlob: string
  idFromPath: (filePath: string) => string | null
  extractTitleFromHead: (headText: string) => string | undefined
  on: string | null
  io: TranscriptIO
  limit: number
}): Promise<SessionCandidate[]> {
  const {
    engine,
    depth,
    localFilter,
    remoteGlob,
    idFromPath,
    extractTitleFromHead,
    on,
    io,
    limit,
  } = input
  if (limit <= 0) return []
  const raw: { sessionId: string; path: string; updatedAtMs?: number }[] = []

  if (io.isLocal(on)) {
    const root = allowedRootPath(engine, io.homeDir, io.agyDataDir)
    for (const file of await walkLocalFiles(root, depth, localFilter)) {
      const abs = validateTranscriptPath(engine, file.path, on, io)
      const sessionId = abs ? idFromPath(abs) : null
      if (abs && sessionId) {
        raw.push({ sessionId, path: abs, updatedAtMs: file.mtimeMs })
      }
    }
    raw.sort((a, b) => (b.updatedAtMs ?? 0) - (a.updatedAtMs ?? 0))
  } else if (on !== null) {
    for (const hit of await remoteFindFiles(
      on,
      allowedRootRelative(engine),
      depth,
      remoteGlob,
      io,
    )) {
      const abs = validateTranscriptPath(engine, hit, on, io)
      const sessionId = abs ? idFromPath(abs) : null
      if (abs && sessionId) {
        raw.push({ sessionId, path: boundTranscriptPath(abs, on, io) })
      }
    }
    raw.sort((a, b) => b.path.localeCompare(a.path))
  }

  return Promise.all(
    raw.slice(0, Math.min(limit, 50)).map(async (item) => {
      let head: string | null = null
      if (io.isLocal(on)) {
        head = readLocalFileNoFollow(item.path, 16 * 1024)
      }
      if (!head) {
        const res = await io
          .readLines({ on, path: item.path, offset: 1, limit: 6 })
          .catch(() => null)
        head = res && res.last >= res.first ? res.text : null
      }
      const title = head ? extractTitleFromHead(head) : undefined
      return {
        engine,
        sessionId: item.sessionId,
        path: item.path,
        ...(title ? { title } : {}),
        ...(item.updatedAtMs !== undefined
          ? { updatedAtMs: item.updatedAtMs }
          : {}),
      }
    }),
  )
}

export function jsonlStem(filePath: string): string | null {
  const name = basename(filePath)
  return name.endsWith('.jsonl') ? name.slice(0, -6) : null
}

export function isValidUuidStem(stem: string | null): string | null {
  return stem && isValidSessionId(stem) ? stem : null
}
