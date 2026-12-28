/**
 * Local and remote SSH sidechain subagent discovery, symlink-safe metadata
 * inspection, and bounded JSONL tail reading for Claude Code and `pi-subagents`.
 */

import { type Dirent, lstatSync, readdirSync, statSync } from 'node:fs'
import { dirname, isAbsolute, join, posix, resolve } from 'node:path'
import {
  asRecord,
  assertUnderAllowedRoot,
  readLocalFileNoFollow,
  toHomeRelative,
} from './parsers/normalize.ts'
import type { IndexedLine, TranscriptIO } from './parsers/types.ts'
import { isStrictlyInside, readLocalBoundedNoFollow } from './safe-fs.ts'
import {
  REMOTE_CLAUDE_SUBAGENTS_PY,
  REMOTE_PI_SUBAGENT_PY,
} from './subagent-transcript-remote.ts'

export const SUBAGENT_STALE_MS = 30 * 60_000
export const SUBAGENT_LAUNCH_GRACE_MS = 30_000
const SUBAGENT_CLOCK_SKEW_MS = 5 * 60_000

const CLAUDE_TOOL_USE_ID_RE = /^[A-Za-z0-9_-]{1,100}$/
const PI_TOOL_CALL_ID_RE = /^[A-Za-z0-9_.:-]{1,200}$/

const MAX_META_BYTES = 64 * 1024
const MAX_PI_PARENT_BYTES = 16 * 1024 * 1024
const MAX_PI_CHILD_HEAD_BYTES = 256 * 1024
const MAX_SUBAGENT_TAIL_BYTES = 4 * 1024 * 1024
const REMOTE_EXEC_TIMEOUT_MS = 5_000

export type ClaudeSubagentMeta = {
  toolUseId: string
  file: string
  hasJsonl: boolean
  agentType?: string
  description?: string
  finished: boolean
  mtimeMs: number | null
}

export type PiSubagentInfo = {
  file: string
  agentType?: string
  description?: string
  finished: boolean
  mtimeMs: number | null
}

export type PiSubagentRecordSummary = {
  id: string
  callIds: string[]
  status: string
  sessionFile?: string
  mtimeMs: number | null
  exists: boolean
}

export function isValidClaudeToolUseId(id: string): boolean {
  return CLAUDE_TOOL_USE_ID_RE.test(id)
}

export function isValidPiToolCallId(id: string): boolean {
  return (
    PI_TOOL_CALL_ID_RE.test(id) &&
    id !== '.' &&
    id !== '..' &&
    !id.includes('..')
  )
}

export function isWithinLaunchGrace(
  launchedAtMs: number | undefined,
  nowMs: number,
): boolean {
  if (
    launchedAtMs === undefined ||
    !Number.isFinite(launchedAtMs) ||
    launchedAtMs <= 0
  ) {
    return false
  }
  const delta = nowMs - launchedAtMs
  return delta >= -SUBAGENT_CLOCK_SKEW_MS && delta < SUBAGENT_LAUNCH_GRACE_MS
}

export function isWithinStaleWindow(
  atMs: number | null | undefined,
  nowMs: number,
): boolean {
  if (
    atMs === null ||
    atMs === undefined ||
    !Number.isFinite(atMs) ||
    atMs <= 0
  ) {
    return false
  }
  return nowMs - atMs <= SUBAGENT_STALE_MS
}

function safeString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined
}

function toRemoteHomeRelative(filePath: string, homeDir: string): string {
  const normalized = filePath.replaceAll('\\', '/')
  if (!isAbsolute(normalized)) return normalized
  return toHomeRelative(normalized, homeDir)
}

function parseJsonObject(text: string | null): Record<string, unknown> | null {
  if (!text) return null
  try {
    return asRecord(JSON.parse(text))
  } catch {
    return null
  }
}

export function claudeSubagentsDirFor(sessionFile: string): string | null {
  if (!sessionFile.endsWith('.jsonl')) return null
  return join(sessionFile.slice(0, -'.jsonl'.length), 'subagents')
}

function readLocalClaudeSubagentMetas(
  sessionFile: string,
  homeDir: string,
): Map<string, ClaudeSubagentMeta> {
  const out = new Map<string, ClaudeSubagentMeta>()
  let safeParent: string
  try {
    safeParent = assertUnderAllowedRoot('claude', sessionFile, homeDir, {
      verifyLocal: true,
    })
  } catch {
    return out
  }
  const dir = claudeSubagentsDirFor(safeParent)
  if (!dir) return out

  const dirStat = lstatSync(dir, { throwIfNoEntry: false })
  if (!dirStat || dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
    return out
  }

  let entries: Dirent[]
  try {
    entries = readdirSync(dir, { withFileTypes: true, encoding: 'utf8' })
  } catch {
    return out
  }

  for (const ent of entries) {
    if (ent.isSymbolicLink() || !ent.isFile()) continue
    const name = String(ent.name)
    if (!name.endsWith('.meta.json')) continue
    const stem = name.slice(0, -'.meta.json'.length)
    if (
      !stem ||
      stem.includes('/') ||
      stem.includes('\\') ||
      stem.includes('..')
    ) {
      continue
    }
    const metaPath = join(dir, name)
    const meta = parseJsonObject(
      readLocalFileNoFollow(metaPath, MAX_META_BYTES),
    )
    if (!meta) continue
    const toolUseId = safeString(meta.toolUseId)
    if (!toolUseId || !isValidClaudeToolUseId(toolUseId)) continue

    const jsonlPath = join(dir, `${stem}.jsonl`)
    if (!isStrictlyInside(dir, jsonlPath)) continue
    let hasJsonl = false
    let mtimeMs: number | null = null
    try {
      const safeJsonl = assertUnderAllowedRoot('claude', jsonlPath, homeDir, {
        verifyLocal: true,
      })
      const st = lstatSync(safeJsonl, { throwIfNoEntry: false })
      if (st && !st.isSymbolicLink() && st.isFile()) {
        hasJsonl = true
        mtimeMs = st.mtimeMs
      }
    } catch {
      hasJsonl = false
    }

    out.set(toolUseId, {
      toolUseId,
      file: jsonlPath,
      hasJsonl,
      agentType: safeString(meta.agentType),
      description: safeString(meta.description),
      finished: meta.finished === true,
      mtimeMs,
    })
  }
  return out
}

async function runRemoteSubagentProbe(
  io: TranscriptIO,
  on: string | null,
  argv: string[],
  label: string,
): Promise<unknown> {
  const res = await io.exec({
    on,
    argv,
    timeout: REMOTE_EXEC_TIMEOUT_MS,
  })
  if (res.code !== 0) {
    const detail = res.stderr.trim() || `exit code ${res.code}`
    throw new Error(`${label} failed: ${detail}`)
  }
  const trimmed = res.stdout.trim()
  if (!trimmed) {
    throw new Error(`${label} returned empty output`)
  }
  try {
    return JSON.parse(trimmed)
  } catch {
    throw new Error(`${label} returned invalid JSON`)
  }
}

export async function readClaudeSubagentMetas(
  sessionFile: string,
  on: string | null,
  io: TranscriptIO,
): Promise<Map<string, ClaudeSubagentMeta>> {
  if (io.isLocal(on)) {
    return readLocalClaudeSubagentMetas(sessionFile, io.homeDir)
  }
  const out = new Map<string, ClaudeSubagentMeta>()
  assertUnderAllowedRoot('claude', sessionFile, io.homeDir, {
    verifyLocal: false,
  })
  const rel = toRemoteHomeRelative(sessionFile, io.homeDir)
  const parsed = await runRemoteSubagentProbe(
    io,
    on,
    ['python3', '-c', REMOTE_CLAUDE_SUBAGENTS_PY, rel],
    'Remote Claude subagent probe',
  )
  if (!Array.isArray(parsed)) {
    throw new Error('Remote Claude subagent probe returned non-array payload')
  }
  for (const item of parsed) {
    const rec = asRecord(item)
    if (!rec) continue
    const toolUseId = safeString(rec.toolUseId)
    const file = safeString(rec.file)
    if (!toolUseId || !isValidClaudeToolUseId(toolUseId) || !file) continue
    try {
      assertUnderAllowedRoot('claude', file, io.homeDir, { verifyLocal: false })
    } catch {
      continue
    }
    const mtimeMs =
      typeof rec.mtimeMs === 'number' && Number.isFinite(rec.mtimeMs)
        ? rec.mtimeMs
        : null
    out.set(toolUseId, {
      toolUseId,
      file,
      hasJsonl: rec.hasJsonl === true,
      agentType: safeString(rec.agentType),
      description: safeString(rec.description),
      finished: rec.finished === true,
      mtimeMs,
    })
  }
  return out
}

function findLocalPiChildSession(
  parentFile: string,
  sessionId: string,
  prompt: string,
  homeDir: string,
): string | null {
  const trimmed = prompt.trim()
  if (!trimmed) return null
  const snippet = Array.from(trimmed).slice(0, 200).join('')
  const encoded = JSON.stringify(snippet)
  const want = encoded.slice(1, -1)
  if (!want) return null

  const absParent = resolve(parentFile)
  const parentDir = dirname(absParent)
  const dirs = sessionId ? [join(parentDir, sessionId), parentDir] : [parentDir]

  let bestPath: string | null = null
  let bestMtime = -1
  for (const dir of dirs) {
    const dirStat = lstatSync(dir, { throwIfNoEntry: false })
    if (!dirStat || dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
      continue
    }
    let entries: Dirent[]
    try {
      entries = readdirSync(dir, { withFileTypes: true, encoding: 'utf8' })
    } catch {
      continue
    }
    for (const ent of entries) {
      if (ent.isSymbolicLink() || !ent.isFile()) continue
      const name = String(ent.name)
      if (!name.endsWith('.jsonl')) continue
      const candidate = join(dir, name)
      if (resolve(candidate) === absParent) continue
      try {
        assertUnderAllowedRoot('pi', candidate, homeDir, { verifyLocal: true })
      } catch {
        continue
      }
      const head = readLocalBoundedNoFollow(candidate, MAX_PI_CHILD_HEAD_BYTES)
      if (!head) continue
      const nl = head.indexOf('\n')
      const header = parseJsonObject(nl >= 0 ? head.slice(0, nl) : head)
      if (header?.type !== 'session') continue
      const parentSession = safeString(header.parentSession)
      if (!parentSession || resolve(parentSession) !== absParent) continue
      if (!head.includes(want)) continue
      try {
        const st = statSync(candidate)
        if (st.isFile() && st.mtimeMs > bestMtime) {
          bestMtime = st.mtimeMs
          bestPath = candidate
        }
      } catch {
        // Ignore stat race.
      }
    }
  }
  return bestPath
}

function parsePiParentSubagentScan(
  rawText: string,
  toolCallId?: string,
): {
  sessionId: string
  records: Map<string, Record<string, unknown>>
  callIdsByAgentId: Map<string, string[]>
  args: Record<string, unknown> | null
  answered: boolean
  background: boolean
  agentId: string
} {
  const records = new Map<string, Record<string, unknown>>()
  const callIdsByAgentId = new Map<string, string[]>()
  let sessionId = ''
  let args: Record<string, unknown> | null = null
  let answered = false
  let background = false
  let agentId = ''

  const quotedId = toolCallId ? JSON.stringify(toolCallId) : ''
  const lines = rawText.split(/\r?\n/)
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!
    if (!line.trim()) continue
    if (
      i > 0 &&
      !line.includes('"subagents:record"') &&
      !line.includes('"background"') &&
      (!quotedId || !line.includes(quotedId))
    ) {
      continue
    }
    const rec = parseJsonObject(line)
    if (!rec) continue
    if (i === 0 && rec.type === 'session') {
      sessionId = safeString(rec.id) ?? ''
      continue
    }
    if (rec.type === 'custom' && rec.customType === 'subagents:record') {
      const data = asRecord(rec.data)
      const id = safeString(data?.id)
      if (id && data) records.set(id, data)
      continue
    }
    const msg = asRecord(rec.message)
    if (!msg) continue
    if (toolCallId && msg.role === 'assistant' && Array.isArray(msg.content)) {
      for (const item of msg.content) {
        const block = asRecord(item)
        if (
          (block?.type === 'toolCall' || block?.type === 'tool_use') &&
          block.id === toolCallId
        ) {
          const parsedArgs = asRecord(block.arguments ?? block.input)
          if (parsedArgs) args = parsedArgs
        }
      }
    } else if (msg.role === 'toolResult') {
      const resCallId =
        safeString(msg.toolCallId) ?? safeString(msg.tool_use_id) ?? ''
      const details = asRecord(msg.details)
      const resAgentId = safeString(details?.agentId)
      if (resCallId && details?.status === 'background') {
        const key = resAgentId ?? resCallId
        const list = callIdsByAgentId.get(key) ?? []
        if (!list.includes(resCallId)) list.push(resCallId)
        callIdsByAgentId.set(key, list)
      }
      if (toolCallId && resCallId === toolCallId) {
        answered = true
        if (resAgentId) agentId = resAgentId
        background = details?.status === 'background'
      }
    }
  }

  return {
    sessionId,
    records,
    callIdsByAgentId,
    args,
    answered,
    background,
    agentId,
  }
}

export async function findPiSubagent(
  sessionFile: string,
  toolCallId: string,
  on: string | null,
  io: TranscriptIO,
): Promise<PiSubagentInfo | null> {
  if (!isValidPiToolCallId(toolCallId)) return null
  if (io.isLocal(on)) {
    let safeParent: string
    try {
      safeParent = assertUnderAllowedRoot('pi', sessionFile, io.homeDir, {
        verifyLocal: true,
      })
    } catch {
      return null
    }
    const raw = readLocalBoundedNoFollow(safeParent, MAX_PI_PARENT_BYTES)
    if (!raw) return null
    const scanned = parsePiParentSubagentScan(raw, toolCallId)
    if (!scanned.args && !scanned.answered) return null

    const id = scanned.agentId || safeString(scanned.args?.resume) || ''
    const rec = id ? scanned.records.get(id) : undefined
    let file: string | null = null
    const recFile = safeString(rec?.sessionFile)
    if (recFile) {
      try {
        const candidate = assertUnderAllowedRoot('pi', recFile, io.homeDir, {
          verifyLocal: true,
        })
        const st = lstatSync(candidate, { throwIfNoEntry: false })
        if (st && !st.isSymbolicLink() && st.isFile()) file = candidate
      } catch {
        file = null
      }
    }
    if (!file) {
      const prompt = safeString(scanned.args?.prompt) ?? ''
      file = findLocalPiChildSession(
        safeParent,
        scanned.sessionId,
        prompt,
        io.homeDir,
      )
    }
    if (!file) return null

    let mtimeMs: number | null = null
    try {
      mtimeMs = statSync(file).mtimeMs
    } catch {
      return null
    }
    const status = safeString(rec?.status)?.toLowerCase()
    const finished = rec
      ? status !== 'queued' && status !== 'running'
      : scanned.answered && !scanned.background
    return {
      file,
      agentType:
        safeString(rec?.type) ?? safeString(scanned.args?.subagent_type),
      description:
        safeString(rec?.description) ?? safeString(scanned.args?.description),
      finished,
      mtimeMs,
    }
  }

  assertUnderAllowedRoot('pi', sessionFile, io.homeDir, { verifyLocal: false })
  const rel = toRemoteHomeRelative(sessionFile, io.homeDir)
  const rawParsed = await runRemoteSubagentProbe(
    io,
    on,
    ['python3', '-c', REMOTE_PI_SUBAGENT_PY, 'find', rel, toolCallId],
    'Remote pi subagent probe',
  )
  if (rawParsed === null) return null
  const parsed = asRecord(rawParsed)
  if (!parsed) {
    throw new Error('Remote pi subagent probe returned invalid payload')
  }
  const file = safeString(parsed.file)
  if (!file) return null
  try {
    assertUnderAllowedRoot('pi', file, io.homeDir, { verifyLocal: false })
  } catch {
    return null
  }
  const mtimeMs =
    typeof parsed.mtimeMs === 'number' && Number.isFinite(parsed.mtimeMs)
      ? parsed.mtimeMs
      : null
  return {
    file,
    agentType: safeString(parsed.agentType),
    description: safeString(parsed.description),
    finished: parsed.finished === true,
    mtimeMs,
  }
}

export async function listPiSubagentRecords(
  sessionFile: string,
  on: string | null,
  io: TranscriptIO,
): Promise<PiSubagentRecordSummary[]> {
  if (io.isLocal(on)) {
    let safeParent: string
    try {
      safeParent = assertUnderAllowedRoot('pi', sessionFile, io.homeDir, {
        verifyLocal: true,
      })
    } catch {
      return []
    }
    const raw = readLocalBoundedNoFollow(safeParent, MAX_PI_PARENT_BYTES)
    if (!raw) return []
    const scanned = parsePiParentSubagentScan(raw)
    const keys = new Set<string>([
      ...scanned.records.keys(),
      ...scanned.callIdsByAgentId.keys(),
    ])
    const out: PiSubagentRecordSummary[] = []
    for (const id of keys) {
      const rec = scanned.records.get(id)
      const recFile = safeString(rec?.sessionFile)
      let exists = false
      let mtimeMs: number | null = null
      let validFile: string | undefined
      if (recFile) {
        try {
          const candidate = assertUnderAllowedRoot('pi', recFile, io.homeDir, {
            verifyLocal: true,
          })
          const st = lstatSync(candidate, { throwIfNoEntry: false })
          if (st && !st.isSymbolicLink() && st.isFile()) {
            validFile = candidate
            exists = true
            mtimeMs = st.mtimeMs
          }
        } catch {
          exists = false
        }
      }
      out.push({
        id,
        callIds: scanned.callIdsByAgentId.get(id) ?? [],
        status: (safeString(rec?.status) ?? '').toLowerCase(),
        ...(validFile ? { sessionFile: validFile } : {}),
        mtimeMs,
        exists,
      })
    }
    return out
  }

  assertUnderAllowedRoot('pi', sessionFile, io.homeDir, { verifyLocal: false })
  const rel = toRemoteHomeRelative(sessionFile, io.homeDir)
  const parsed = await runRemoteSubagentProbe(
    io,
    on,
    ['python3', '-c', REMOTE_PI_SUBAGENT_PY, 'list', rel, ''],
    'Remote pi subagent list probe',
  )
  if (!Array.isArray(parsed)) {
    throw new Error('Remote pi subagent list probe returned non-array payload')
  }
  const out: PiSubagentRecordSummary[] = []
  for (const item of parsed) {
    const rec = asRecord(item)
    const id = safeString(rec?.id)
    if (!rec || !id) continue
    const sf = safeString(rec.sessionFile)
    let validFile: string | undefined
    if (sf) {
      try {
        assertUnderAllowedRoot('pi', sf, io.homeDir, { verifyLocal: false })
        validFile = sf
      } catch {
        validFile = undefined
      }
    }
    const callIds = Array.isArray(rec.callIds)
      ? rec.callIds.filter(
          (c): c is string => typeof c === 'string' && Boolean(c),
        )
      : []
    const mtimeMs =
      typeof rec.mtimeMs === 'number' && Number.isFinite(rec.mtimeMs)
        ? rec.mtimeMs
        : null
    out.push({
      id,
      callIds,
      status: (safeString(rec.status) ?? '').toLowerCase(),
      ...(validFile ? { sessionFile: validFile } : {}),
      mtimeMs,
      exists: rec.exists === true && Boolean(validFile),
    })
  }
  return out
}

export async function readSubagentJsonlTail(input: {
  engine: 'claude' | 'pi'
  filePath: string
  on: string | null
  io: TranscriptIO
  limit: number
}): Promise<{ lines: IndexedLine[]; totalLines: number; hasEarlier: boolean }> {
  const { engine, filePath, on, io } = input
  const limit = Math.max(1, Math.min(1000, Math.floor(input.limit)))

  if (io.isLocal(on)) {
    const safePath = assertUnderAllowedRoot(engine, filePath, io.homeDir, {
      verifyLocal: true,
    })
    const raw = readLocalBoundedNoFollow(safePath, MAX_SUBAGENT_TAIL_BYTES, {
      fromTail: true,
    })
    if (!raw) return { lines: [], totalLines: 0, hasEarlier: false }
    const allLines = raw.split(/\r?\n/).filter((l) => l.trim().length > 0)
    const total = allLines.length
    const startIdx = Math.max(0, total - limit)
    const slice = allLines.slice(startIdx)
    const lines: IndexedLine[] = slice.map((text, idx) => ({
      lineNumber: startIdx + idx + 1,
      text,
    }))
    let truncatedByBytes = false
    try {
      const st = statSync(safePath)
      truncatedByBytes = st.size > MAX_SUBAGENT_TAIL_BYTES
    } catch {
      truncatedByBytes = false
    }
    return {
      lines,
      totalLines: total,
      hasEarlier: startIdx > 0 || truncatedByBytes,
    }
  }

  assertUnderAllowedRoot(engine, filePath, io.homeDir, { verifyLocal: false })
  const rel = posix.normalize(toRemoteHomeRelative(filePath, io.homeDir))
  const probe = await io.readLines({ on, path: rel, offset: 1, limit: 1 })
  const totalLines = probe.lines
  if (totalLines <= 0) return { lines: [], totalLines: 0, hasEarlier: false }
  const offset = Math.max(1, totalLines - limit + 1)
  const page = await io.readLines({ on, path: rel, offset, limit })
  const rawLines = page.text.split(/\r?\n/)
  const lines: IndexedLine[] = []
  for (let i = 0; i < rawLines.length; i++) {
    const text = rawLines[i]!
    if (text.trim()) {
      lines.push({ lineNumber: page.first + i, text })
    }
  }
  return {
    lines,
    totalLines: page.lines,
    hasEarlier: page.first > 1,
  }
}
