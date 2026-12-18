/**
 * Read-only, bounded session title extraction helpers for Herdr AI transcripts:
 * `agy` (`.pbtxt` with UTF-8 octal unescaping + transcript fallback), `claude`,
 * `pi`, `codex` (`session_index.jsonl` + rollout fallback), and local/remote `vela` CLI.
 */

import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readSync,
  realpathSync,
} from 'node:fs'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'
import { stripAgyUserEnvelope } from './parsers/agy.ts'
import {
  asRecord,
  assertUnderAllowedRoot,
  extractTextContent,
  isValidSessionId,
  normalizeSessionTitle,
} from './parsers/normalize.ts'
import type { SessionBinding, TranscriptIO } from './parsers/types.ts'
import { fetchRemoteVelaTitle } from './vela-remote.ts'

export { normalizeSessionTitle }

const HEAD_BYTES = 16 * 1024
const TAIL_BYTES = 32 * 1024
const CODEX_INDEX_TAIL_BYTES = 512 * 1024
const REMOTE_HEAD_LINES = 12
const REMOTE_TAIL_LINES = 40
const REMOTE_CODEX_HEAD_LINES = 30
const REMOTE_CODEX_INDEX_LINES = 200
const REMOTE_CODEX_INDEX_TTL_MS = 5_000
const MAX_CODEX_INDEX_MACHINES = 32

type CachedLocalCodexIndex = {
  path: string
  mtimeMs: number
  size: number
  titles: Map<string, string>
}
type CachedRemoteCodexIndex = {
  expiresAt: number
  titles: Map<string, string>
}

const localCodexIndexCache = new Map<string, CachedLocalCodexIndex>()
const remoteCodexIndexCacheByIo = new WeakMap<
  TranscriptIO,
  Map<string, CachedRemoteCodexIndex>
>()
const remoteCodexIndexInFlightByIo = new WeakMap<
  TranscriptIO,
  Map<string, Promise<Map<string, string>>>
>()

const PBTXT_TITLE_RE = /(?:^|\r?\n)\s*title\s*:\s*"((?:[^"\\]|\\.)*)"/
const CODEX_CONTEXT_ONLY_RE =
  /^(?:# AGENTS\.md instructions(?: for [^\r\n]+)?\r?\n\s*<INSTRUCTIONS>[\s\S]*<\/INSTRUCTIONS>(?:\s*<environment_context>[\s\S]*<\/environment_context>)?|<(environment_context|permissions instructions|turn_aborted|subagent_notification)>[\s\S]*<\/\1>)$/

export type VelaSessionTitleFetcher = (
  sessionId: string,
) => Promise<string | undefined>

/**
 * Unescapes a protobuf text-format string literal, properly decoding multi-byte
 * UTF-8 octal sequences (e.g. `\344\270\255` -> `中`), hex escapes, unicode
 * escapes, and standard C escapes (`\n`, `\"`, `\\`).
 */
export function unescapePbtxtString(raw: string): string {
  if (!raw.includes('\\')) return raw
  const bytes: number[] = []
  const pushUtf8 = (text: string) => {
    for (const byte of Buffer.from(text, 'utf8')) bytes.push(byte)
  }

  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i]!
    if (ch !== '\\' || i + 1 >= raw.length) {
      const code = raw.codePointAt(i)!
      pushUtf8(String.fromCodePoint(code))
      if (code > 0xffff) i++
      continue
    }
    const next = raw[++i]!
    if (next >= '0' && next <= '7') {
      let oct = next
      for (let k = 0; k < 2 && i + 1 < raw.length; k++) {
        const peek = raw[i + 1]!
        if (peek >= '0' && peek <= '7') {
          oct += peek
          i++
        } else {
          break
        }
      }
      bytes.push(Number.parseInt(oct, 8) & 0xff)
      continue
    }
    switch (next) {
      case 'n':
        bytes.push(0x0a)
        break
      case 'r':
        bytes.push(0x0d)
        break
      case 't':
        bytes.push(0x09)
        break
      case 'a':
        bytes.push(0x07)
        break
      case 'b':
        bytes.push(0x08)
        break
      case 'f':
        bytes.push(0x0c)
        break
      case 'v':
        bytes.push(0x0b)
        break
      case '"':
        bytes.push(0x22)
        break
      case "'":
        bytes.push(0x27)
        break
      case '\\':
        bytes.push(0x5c)
        break
      case '?':
        bytes.push(0x3f)
        break
      case 'x':
      case 'X': {
        const hexMatch = /^[0-9a-fA-F]{1,2}/.exec(raw.slice(i + 1))
        if (hexMatch) {
          bytes.push(Number.parseInt(hexMatch[0], 16) & 0xff)
          i += hexMatch[0].length
        } else {
          pushUtf8(next)
        }
        break
      }
      case 'u': {
        const hex = raw.slice(i + 1, i + 5)
        if (/^[0-9a-fA-F]{4}$/.test(hex)) {
          pushUtf8(String.fromCodePoint(Number.parseInt(hex, 16)))
          i += 4
        } else {
          pushUtf8(next)
        }
        break
      }
      case 'U': {
        const hex = raw.slice(i + 1, i + 9)
        const cp = /^[0-9a-fA-F]{8}$/.test(hex) ? Number.parseInt(hex, 16) : -1
        if (cp >= 0 && cp <= 0x10ffff) {
          pushUtf8(String.fromCodePoint(cp))
          i += 8
        } else {
          pushUtf8(next)
        }
        break
      }
      default:
        pushUtf8(next)
        break
    }
  }
  return Buffer.from(bytes).toString('utf8')
}

/** Extracts and normalizes `title: "..."` from an `agy` `.pbtxt` annotation file. */
export function parsePbtxtTitle(text: string): string | undefined {
  const match = PBTXT_TITLE_RE.exec(text)
  if (!match?.[1]) return undefined
  return normalizeSessionTitle(unescapePbtxtString(match[1]))
}

function isStrictlyInside(root: string, candidate: string): boolean {
  const rel = relative(root, candidate)
  return (
    Boolean(rel) &&
    rel !== '..' &&
    !rel.startsWith(`..${sep}`) &&
    !isAbsolute(rel)
  )
}

function isSafeLocalRegularPath(root: string, candidate: string): boolean {
  if (!isStrictlyInside(root, candidate)) return false
  try {
    const rootStat = lstatSync(root, { throwIfNoEntry: false })
    if (!rootStat || rootStat.isSymbolicLink()) return false
    const realRoot = realpathSync(root)
    const segments = relative(root, candidate).split(sep).filter(Boolean)
    let cur = root
    for (const seg of segments) {
      cur = join(cur, seg)
      const st = lstatSync(cur, { throwIfNoEntry: false })
      if (!st || st.isSymbolicLink()) return false
    }
    const leaf = lstatSync(candidate, { throwIfNoEntry: false })
    if (!leaf || leaf.isSymbolicLink() || !leaf.isFile()) return false
    return isStrictlyInside(realRoot, realpathSync(candidate))
  } catch {
    return false
  }
}

function readLocalSliceNoFollow(
  filePath: string,
  maxBytes: number,
  fromTail: boolean,
): string | null {
  if (!filePath || filePath.includes('\0') || maxBytes <= 0) return null
  const flags =
    constants.O_RDONLY |
    (constants.O_NOFOLLOW ?? 0) |
    (constants.O_NONBLOCK ?? 0)
  let fd: number
  try {
    fd = openSync(filePath, flags)
  } catch {
    return null
  }
  try {
    const info = fstatSync(fd)
    if (!info.isFile() || info.size <= 0) return null
    const start = fromTail ? Math.max(0, info.size - maxBytes) : 0
    const toRead = fromTail ? info.size - start : Math.min(info.size, maxBytes)
    const buf = Buffer.allocUnsafe(toRead)
    let offset = 0
    while (offset < toRead) {
      const n = readSync(fd, buf, offset, toRead - offset, start + offset)
      if (n <= 0) break
      offset += n
    }
    const text = buf.subarray(0, offset).toString('utf8')
    if (!fromTail || start === 0) return text
    const firstNewline = text.indexOf('\n')
    return firstNewline >= 0 ? text.slice(firstNewline + 1) : text
  } catch {
    return null
  } finally {
    closeSync(fd)
  }
}

function parseJsonLines(text: string | null): Record<string, unknown>[] {
  if (!text) return []
  const records: Record<string, unknown>[] = []
  for (const line of text.split('\n')) {
    const trimmed = line.trim()
    if (!trimmed) continue
    try {
      const rec = asRecord(JSON.parse(trimmed))
      if (rec) records.push(rec)
    } catch {
      // Ignore partial head/tail lines cut at byte boundaries.
    }
  }
  return records
}

function extractCodexUserPrompt(value: unknown): string {
  if (typeof value === 'string') {
    return CODEX_CONTEXT_ONLY_RE.test(value.trim()) ? '' : value
  }
  if (!Array.isArray(value)) return ''
  const parts: string[] = []
  for (const item of value) {
    const rec = asRecord(item)
    if (
      rec &&
      typeof rec.text === 'string' &&
      (rec.type === 'input_text' || rec.type === 'text')
    ) {
      const trimmed = rec.text.trim()
      if (trimmed && !CODEX_CONTEXT_ONLY_RE.test(trimmed)) {
        parts.push(rec.text)
      }
    }
  }
  return parts.join(' ')
}

function titleFromClaudeChunks(
  headText: string | null,
  tailText: string | null,
): string | undefined {
  let customTitle: string | undefined
  let summary: string | undefined
  let firstUser: string | undefined
  const scan = (text: string | null, allowFirstUser: boolean) => {
    for (const rec of parseJsonLines(text)) {
      if (rec.type === 'custom-title' && typeof rec.customTitle === 'string') {
        const norm = normalizeSessionTitle(rec.customTitle)
        if (norm) customTitle = norm
      } else if (rec.type === 'summary' && typeof rec.summary === 'string') {
        const norm = normalizeSessionTitle(rec.summary)
        if (norm) summary = norm
      } else if (
        allowFirstUser &&
        !firstUser &&
        rec.type === 'user' &&
        rec.isMeta !== true
      ) {
        const norm = normalizeSessionTitle(
          extractTextContent(asRecord(rec.message)?.content),
        )
        if (norm) firstUser = norm
      }
    }
  }
  scan(headText, true)
  if (tailText) scan(tailText, !firstUser)
  return customTitle ?? summary ?? firstUser
}

function titleFromPiChunks(
  headText: string | null,
  tailText: string | null,
): string | undefined {
  let sessionName: string | undefined
  let firstUser: string | undefined
  const scan = (text: string | null, allowFirstUser: boolean) => {
    for (const rec of parseJsonLines(text)) {
      if (rec.type === 'session_info' && typeof rec.name === 'string') {
        const norm = normalizeSessionTitle(rec.name)
        if (norm) sessionName = norm
      } else if (allowFirstUser && !firstUser && rec.type === 'message') {
        const msg = asRecord(rec.message)
        if (msg?.role === 'user') {
          const norm = normalizeSessionTitle(extractTextContent(msg.content))
          if (norm) firstUser = norm
        }
      }
    }
  }
  scan(headText, true)
  if (tailText) scan(tailText, !firstUser)
  return sessionName ?? firstUser
}

function titleFromAgyTranscript(headText: string | null): string | undefined {
  for (const rec of parseJsonLines(headText)) {
    if (rec.type === 'USER_INPUT' && typeof rec.content === 'string') {
      const norm = normalizeSessionTitle(stripAgyUserEnvelope(rec.content))
      if (norm) return norm
    }
  }
  return undefined
}

function parseCodexIndexTitles(indexText: string | null): Map<string, string> {
  const titles = new Map<string, string>()
  for (const rec of parseJsonLines(indexText)) {
    if (typeof rec.id === 'string' && typeof rec.thread_name === 'string') {
      const norm = normalizeSessionTitle(rec.thread_name)
      if (norm) titles.set(rec.id, norm)
    }
  }
  return titles
}

function loadLocalCodexIndexTitles(
  homeDir: string,
): Map<string, string> | null {
  const codexDir = resolve(homeDir, '.codex')
  const indexPath = resolve(codexDir, 'session_index.jsonl')
  if (!isSafeLocalRegularPath(codexDir, indexPath)) return null
  const stat = lstatSync(indexPath, { throwIfNoEntry: false })
  if (!stat?.isFile()) return null
  const cached = localCodexIndexCache.get(indexPath)
  if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
    return cached.titles
  }
  const idxText = readLocalSliceNoFollow(
    indexPath,
    CODEX_INDEX_TAIL_BYTES,
    true,
  )
  const titles = parseCodexIndexTitles(idxText)
  if (localCodexIndexCache.size >= MAX_CODEX_INDEX_MACHINES) {
    const oldest = localCodexIndexCache.keys().next().value
    if (oldest !== undefined) localCodexIndexCache.delete(oldest)
  }
  localCodexIndexCache.set(indexPath, {
    path: indexPath,
    mtimeMs: stat.mtimeMs,
    size: stat.size,
    titles,
  })
  return titles
}

async function loadRemoteCodexIndexTitles(
  on: string,
  io: TranscriptIO,
): Promise<Map<string, string>> {
  const now = Date.now()
  let cache = remoteCodexIndexCacheByIo.get(io)
  const hit = cache?.get(on)
  if (hit && hit.expiresAt > now) return hit.titles

  let inFlight = remoteCodexIndexInFlightByIo.get(io)
  const existing = inFlight?.get(on)
  if (existing) return existing

  if (!inFlight) {
    inFlight = new Map()
    remoteCodexIndexInFlightByIo.set(io, inFlight)
  }

  const pending = (async (): Promise<Map<string, string>> => {
    const indexRel = '.codex/session_index.jsonl'
    const probe = await io
      .readLines({
        on,
        path: indexRel,
        offset: 1,
        limit: REMOTE_CODEX_INDEX_LINES,
      })
      .catch(() => null)
    if (!probe || probe.lines <= 0) return new Map()

    let idxText: string | null = null
    if (probe.last >= probe.lines && probe.last >= probe.first) {
      idxText = probe.text
    } else {
      const offset = Math.max(1, probe.lines - REMOTE_CODEX_INDEX_LINES + 1)
      const tailRes = await io
        .readLines({
          on,
          path: indexRel,
          offset,
          limit: REMOTE_CODEX_INDEX_LINES,
        })
        .catch(() => null)
      idxText = tailRes && tailRes.last >= tailRes.first ? tailRes.text : null
    }
    const titles = parseCodexIndexTitles(idxText)
    if (titles.size > 0) {
      if (!cache) {
        cache = new Map()
        remoteCodexIndexCacheByIo.set(io, cache)
      }
      if (cache.size >= MAX_CODEX_INDEX_MACHINES) {
        const oldest = cache.keys().next().value
        if (oldest !== undefined) cache.delete(oldest)
      }
      cache.set(on, {
        expiresAt: Date.now() + REMOTE_CODEX_INDEX_TTL_MS,
        titles,
      })
    }
    return titles
  })()

  inFlight.set(on, pending)
  try {
    return await pending
  } finally {
    if (inFlight.get(on) === pending) inFlight.delete(on)
  }
}

function titleFromCodexRollout(headText: string | null): string | undefined {
  for (const rec of parseJsonLines(headText)) {
    const payload = asRecord(rec.payload)
    if (!payload) continue
    let candidate = ''
    if (rec.type === 'event_msg' && payload.type === 'user_message') {
      candidate = extractCodexUserPrompt(payload.message)
    } else if (
      rec.type === 'response_item' &&
      payload.type === 'message' &&
      payload.role === 'user'
    ) {
      candidate = extractCodexUserPrompt(payload.content)
    }
    const norm = normalizeSessionTitle(candidate)
    if (norm) return norm
  }
  return undefined
}

async function readHeadAndTail(
  engine: 'claude' | 'pi',
  filePath: string,
  on: string | null,
  io: TranscriptIO,
): Promise<{ head: string | null; tail: string | null }> {
  if (io.isLocal(on)) {
    try {
      const safe = assertUnderAllowedRoot(engine, filePath, io.homeDir, {
        verifyLocal: true,
      })
      const head = readLocalSliceNoFollow(safe, HEAD_BYTES, false)
      const tail = readLocalSliceNoFollow(safe, TAIL_BYTES, true)
      return { head, tail: tail === head ? null : tail }
    } catch {
      return { head: null, tail: null }
    }
  }
  try {
    assertUnderAllowedRoot(engine, filePath, io.homeDir)
  } catch {
    return { head: null, tail: null }
  }
  const headRes = await io
    .readLines({ on, path: filePath, offset: 1, limit: REMOTE_HEAD_LINES })
    .catch(() => null)
  const head = headRes && headRes.last >= headRes.first ? headRes.text : null
  if (!headRes || headRes.lines <= REMOTE_HEAD_LINES) {
    return { head, tail: null }
  }
  const tailOffset = Math.max(
    REMOTE_HEAD_LINES + 1,
    headRes.lines - REMOTE_TAIL_LINES + 1,
  )
  const tailRes = await io
    .readLines({
      on,
      path: filePath,
      offset: tailOffset,
      limit: REMOTE_TAIL_LINES,
    })
    .catch(() => null)
  const tail = tailRes && tailRes.last >= tailRes.first ? tailRes.text : null
  return { head, tail }
}

async function resolveAgyTitle(
  sessionId: string,
  transcriptPath: string,
  on: string | null,
  io: TranscriptIO,
): Promise<string | undefined> {
  if (!isValidSessionId(sessionId)) return undefined
  if (io.isLocal(on)) {
    const baseDir = io.agyDataDir
      ? resolve(io.agyDataDir)
      : resolve(io.homeDir, '.gemini', 'antigravity-cli')
    const annotationsDir = resolve(baseDir, 'annotations')
    const pbtxtPath = resolve(annotationsDir, `${sessionId}.pbtxt`)
    if (isSafeLocalRegularPath(annotationsDir, pbtxtPath)) {
      const pbtxt = readLocalSliceNoFollow(pbtxtPath, HEAD_BYTES, false)
      if (pbtxt) {
        const fromPbtxt = parsePbtxtTitle(pbtxt)
        if (fromPbtxt) return fromPbtxt
      }
    }
    try {
      const safe = assertUnderAllowedRoot('agy', transcriptPath, io.homeDir, {
        agyDataDir: io.agyDataDir,
        verifyLocal: true,
      })
      return titleFromAgyTranscript(
        readLocalSliceNoFollow(safe, HEAD_BYTES, false),
      )
    } catch {
      return undefined
    }
  }

  const pbtxtRes = await io
    .readLines({
      on,
      path: `.gemini/antigravity-cli/annotations/${sessionId}.pbtxt`,
      offset: 1,
      limit: 20,
    })
    .catch(() => null)
  if (pbtxtRes && pbtxtRes.last >= pbtxtRes.first) {
    const fromPbtxt = parsePbtxtTitle(pbtxtRes.text)
    if (fromPbtxt) return fromPbtxt
  }
  try {
    assertUnderAllowedRoot('agy', transcriptPath, io.homeDir)
  } catch {
    return undefined
  }
  const headRes = await io
    .readLines({
      on,
      path: transcriptPath,
      offset: 1,
      limit: REMOTE_HEAD_LINES,
    })
    .catch(() => null)
  return headRes && headRes.last >= headRes.first
    ? titleFromAgyTranscript(headRes.text)
    : undefined
}

async function resolveCodexTitle(
  sessionId: string,
  rolloutPath: string,
  on: string | null,
  io: TranscriptIO,
): Promise<string | undefined> {
  if (!isValidSessionId(sessionId)) return undefined
  if (io.isLocal(on)) {
    const fromIndex = loadLocalCodexIndexTitles(io.homeDir)?.get(sessionId)
    if (fromIndex) return fromIndex
    try {
      const safe = assertUnderAllowedRoot('codex', rolloutPath, io.homeDir, {
        verifyLocal: true,
      })
      return titleFromCodexRollout(
        readLocalSliceNoFollow(safe, HEAD_BYTES, false),
      )
    } catch {
      return undefined
    }
  }

  if (on !== null) {
    const fromIndex = (await loadRemoteCodexIndexTitles(on, io)).get(sessionId)
    if (fromIndex) return fromIndex
  }

  try {
    assertUnderAllowedRoot('codex', rolloutPath, io.homeDir)
  } catch {
    return undefined
  }
  const headRes = await io
    .readLines({
      on,
      path: rolloutPath,
      offset: 1,
      limit: REMOTE_CODEX_HEAD_LINES,
    })
    .catch(() => null)
  return headRes && headRes.last >= headRes.first
    ? titleFromCodexRollout(headRes.text)
    : undefined
}

/** Extracts a normalized real session title from an already-resolved `SessionBinding`. */
export async function extractSessionTitleForBinding(input: {
  binding: SessionBinding
  on: string | null
  io: TranscriptIO
  fetchVelaSessionTitle?: VelaSessionTitleFetcher
}): Promise<string | undefined> {
  const { binding, on, io, fetchVelaSessionTitle } = input
  if (binding.kind === 'vela-rpc') {
    if (io.isLocal(on)) {
      if (!fetchVelaSessionTitle) return undefined
      const raw = await fetchVelaSessionTitle(binding.sessionId).catch(
        () => undefined,
      )
      return raw ? normalizeSessionTitle(raw) : undefined
    }
    if (on === null) return undefined
    const raw = await fetchRemoteVelaTitle(io, on, binding.sessionId).catch(
      () => undefined,
    )
    return raw ? normalizeSessionTitle(raw) : undefined
  }
  if (binding.kind !== 'file') return undefined
  switch (binding.engine) {
    case 'agy':
      return resolveAgyTitle(binding.sessionId, binding.path, on, io)
    case 'claude': {
      const { head, tail } = await readHeadAndTail(
        'claude',
        binding.path,
        on,
        io,
      )
      return titleFromClaudeChunks(head, tail)
    }
    case 'pi': {
      const { head, tail } = await readHeadAndTail('pi', binding.path, on, io)
      return titleFromPiChunks(head, tail)
    }
    case 'codex':
      return resolveCodexTitle(binding.sessionId, binding.path, on, io)
  }
}
