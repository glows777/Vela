/**
 * Shared v2 archive persistence, deterministic `past:` IDs, synthetic terminal
 * projection, and read-only binding resolution for `HerdrArchiveService`.
 * Strictly Electron-free.
 */

import { createHash, randomUUID } from 'node:crypto'
import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { dirname, join, posix } from 'node:path'
import {
  findHerdrDocEntry,
  HERDR_SPACE_LABEL,
  HERDR_TITLE_LABEL,
  type HerdrArchivedChat,
  type HerdrSnapshot,
  type HerdrTerminal,
  normalizeHerdrEngine,
} from '../../shared/herdr.ts'
import {
  displayTitleOf,
  pathBasename,
} from '../../shared/herdr-projectors/terminal-classify.ts'
import {
  getEngineCapabilityDriver,
  type HerdrEngineId,
  isHerdrEngineId,
  requireEngineCapabilityDriver,
} from './adapters/engine-driver.ts'
import { getHerdrEngineAdapter } from './adapters/registry.ts'
import {
  assertUnderAllowedRoot,
  detectTerminalEngine,
  isTranscriptEngine,
  isValidSessionId,
  isValidVelaSessionId,
  toHomeRelative,
  truncateUtf16,
} from './parsers/normalize.ts'
import type { SessionBinding } from './parsers/types.ts'
import {
  normalizeIdentitySessionId,
  resolveTerminalSessionIdentity,
} from './session-identity.ts'
import {
  resolveLocalTranscriptWithZstdFallback,
  toBindingTerminal,
} from './transcript-store/io.ts'

export const PAST_MAX_AGE_MS = 60 * 24 * 60 * 60 * 1000
export const PAST_PER_WORKSPACE_PER_ENGINE = 20
export const MAX_ARCHIVED_CHATS = 200
export const MAX_HIDDEN_PAST_CHATS = 2_000

const MAX_PAST_TITLE_CHARS = 120
const PAST_ID_PREFIX = 'past:'
// biome-ignore lint/suspicious/noControlCharactersInRegex: strip C0/DEL control chars from titles
const CONTROL_CHARS_RE = /[\x00-\x1f\x7f]+/g
const WHITESPACE_RE =
  /[\s\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff]+/g

export type PastEngineId = HerdrEngineId

export type PastWorkspaceSeed = {
  cwd: string
  machine: string | null
  spaceId?: string
  spaceName?: string
}

export type DiscoveredPastSession = {
  engine: PastEngineId
  machine: string | null
  sessionId: string
  title: string
  cwd: string
  spaceId?: string
  spaceName?: string
  transcriptPath?: string
  updatedAtMs: number
}

export type ArchiveStoreData = {
  chats: HerdrArchivedChat[]
  hidden: string[]
}

export function isPastEngineId(value: string): value is PastEngineId {
  return isHerdrEngineId(value)
}

export function isDiscoverableSessionId(
  engine: PastEngineId,
  sessionId: string,
): boolean {
  if (!sessionId || sessionId.startsWith('-')) return false
  return engine === 'vela'
    ? isValidVelaSessionId(sessionId)
    : isValidSessionId(sessionId)
}

export function isPastChatId(id: string): boolean {
  return id.startsWith(PAST_ID_PREFIX)
}

export function normalizePastSessionId(
  engine: string,
  sessionId: string,
): string {
  return isPastEngineId(engine)
    ? normalizeIdentitySessionId(engine, sessionId)
    : sessionId
}

/** Deterministic compact ID (`past:<engine>:<24-hex>`, <= 36 chars). */
export function makePastChatId(
  machine: string | null,
  engine: string,
  sessionId: string,
): string {
  const normalizedId = normalizePastSessionId(engine, sessionId)
  const digest = createHash('sha256')
    .update(`${machine ?? ''}\0${engine}\0${normalizedId}`)
    .digest('hex')
    .slice(0, 24)
  return `${PAST_ID_PREFIX}${engine}:${digest}`
}

export function pastSessionKey(
  machine: string | null,
  engine: string,
  sessionId: string,
): string {
  return `${machine ?? ''}\n${engine}\n${normalizePastSessionId(engine, sessionId)}`
}

export function oneLinePastTitle(
  raw: string,
  maxChars = MAX_PAST_TITLE_CHARS,
): string {
  const single = raw
    .replace(CONTROL_CHARS_RE, ' ')
    .replace(WHITESPACE_RE, ' ')
    .trim()
  if (!single) return ''
  if (single.length <= maxChars) return single
  return `${truncateUtf16(single, maxChars - 1).trimEnd()}…`
}

function toPastArchivedChat(session: DiscoveredPastSession): HerdrArchivedChat {
  const id = makePastChatId(session.machine, session.engine, session.sessionId)
  const adapter = getHerdrEngineAdapter(session.engine)
  const canReopen = Boolean(session.sessionId && adapter?.buildResumeArgv)
  const spaceName =
    session.spaceName?.trim() ||
    (session.cwd ? pathBasename(session.cwd) : undefined)
  return {
    id,
    title: session.title,
    engine: session.engine,
    machine: session.machine,
    cwd: session.cwd,
    ...(session.spaceId ? { spaceId: session.spaceId } : {}),
    ...(spaceName ? { spaceName } : {}),
    sessionId: session.sessionId,
    ...(session.transcriptPath
      ? { transcriptPath: session.transcriptPath }
      : {}),
    terminalAddress: id,
    archivedAt: Math.round(session.updatedAtMs),
    canReopen,
    source: 'past',
  }
}

export function mergeDiscoveredPastChats(
  sessions: readonly DiscoveredPastSession[],
): HerdrArchivedChat[] {
  const byId = new Map<string, HerdrArchivedChat>()
  for (const session of sessions) {
    const chat = toPastArchivedChat(session)
    const prev = byId.get(chat.id)
    if (!prev || chat.archivedAt > prev.archivedAt) {
      byId.set(chat.id, chat)
    }
  }
  return [...byId.values()].sort(compareChatsNewestFirst)
}

export function buildManualArchivedChat(input: {
  terminal: HerdrTerminal
  snapshot: HerdrSnapshot
  activeBinding: SessionBinding | null
  archivedAtMs: number
}): HerdrArchivedChat {
  const { terminal, snapshot, activeBinding, archivedAtMs } = input
  const identity = resolveTerminalSessionIdentity({
    terminal,
    activeBinding,
  })
  const confirmed = identity && !identity.pending ? identity : null

  const engine =
    confirmed?.engine ??
    (() => {
      const detected = detectTerminalEngine(toBindingTerminal(terminal))
      return detected !== 'unknown'
        ? detected
        : (normalizeHerdrEngine(terminal.engine) ?? 'agent')
    })()
  const sessionId = confirmed?.sessionId
  const transcriptPath = confirmed?.path

  const docEntry = findHerdrDocEntry(
    terminal.address,
    terminal.machine,
    snapshot.docs,
  )
  const cwd = (terminal.foreground?.cwd || terminal.cwd).trim()
  const rawSpaceId =
    docEntry?.space.id?.trim() || terminal.labels[HERDR_SPACE_LABEL]?.trim()
  const spaceId =
    rawSpaceId && !rawSpaceId.startsWith('folder:') ? rawSpaceId : undefined
  const spaceName =
    docEntry?.space.name?.trim() || (cwd ? pathBasename(cwd) : undefined)
  const adapter = getHerdrEngineAdapter(engine)
  const canReopen = Boolean(sessionId && adapter?.buildResumeArgv)

  return {
    id: `arch-${randomUUID()}`,
    title: displayTitleOf(terminal, snapshot),
    engine,
    machine: terminal.machine,
    cwd,
    ...(spaceId ? { spaceId } : {}),
    ...(spaceName ? { spaceName } : {}),
    ...(sessionId ? { sessionId } : {}),
    ...(transcriptPath ? { transcriptPath } : {}),
    terminalAddress: terminal.address,
    archivedAt: Math.round(archivedAtMs),
    canReopen,
    source: 'archived',
  }
}

export function compareChatsNewestFirst(
  a: HerdrArchivedChat,
  b: HerdrArchivedChat,
): number {
  if (b.archivedAt !== a.archivedAt) return b.archivedAt - a.archivedAt
  const aRank = a.source === 'past' ? 1 : 0
  const bRank = b.source === 'past' ? 1 : 0
  if (aRank !== bRank) return aRank - bRank
  return a.id.localeCompare(b.id)
}

export function resolveArchivePath(userDataDir?: string): string {
  if (userDataDir) {
    return join(userDataDir, 'herdr-archived-chats.json')
  }
  const prefOverride = process.env.VELA_DESKTOP_PREFERENCES_PATH?.trim()
  if (prefOverride) {
    return join(dirname(prefOverride), 'herdr-archived-chats.json')
  }
  const dir = process.env.VELA_DIR ?? process.cwd()
  return join(dir, 'herdr-archived-chats.json')
}

function normalizeHiddenKey(raw: string): string | null {
  const parts = raw.split('\n')
  if (parts.length !== 3) return null
  const [machineRaw, engine, sessionId] = parts
  if (!engine || !sessionId) return null
  return pastSessionKey(machineRaw || null, engine, sessionId)
}

function sanitizeArchivedChatRecord(
  item: unknown,
  seenIds: Set<string>,
): HerdrArchivedChat | null {
  if (!item || typeof item !== 'object' || Array.isArray(item)) return null
  const rec = item as Partial<HerdrArchivedChat>
  if (
    typeof rec.id !== 'string' ||
    !rec.id.trim() ||
    isPastChatId(rec.id) ||
    seenIds.has(rec.id) ||
    typeof rec.title !== 'string' ||
    typeof rec.engine !== 'string' ||
    typeof rec.cwd !== 'string' ||
    typeof rec.terminalAddress !== 'string' ||
    typeof rec.archivedAt !== 'number' ||
    !Number.isFinite(rec.archivedAt)
  ) {
    return null
  }
  seenIds.add(rec.id)
  return {
    id: rec.id,
    title: rec.title || rec.terminalAddress,
    engine: rec.engine || 'agent',
    machine: typeof rec.machine === 'string' ? rec.machine : null,
    cwd: rec.cwd,
    ...(typeof rec.spaceId === 'string' && rec.spaceId
      ? { spaceId: rec.spaceId }
      : {}),
    ...(typeof rec.spaceName === 'string' && rec.spaceName
      ? { spaceName: rec.spaceName }
      : {}),
    ...(typeof rec.sessionId === 'string' && rec.sessionId
      ? { sessionId: rec.sessionId }
      : {}),
    ...(typeof rec.transcriptPath === 'string' && rec.transcriptPath
      ? { transcriptPath: rec.transcriptPath }
      : {}),
    terminalAddress: rec.terminalAddress,
    archivedAt: Math.round(rec.archivedAt),
    canReopen: rec.canReopen === true,
    source: 'archived',
  }
}

/**
 * Loads `<userDataDir>/herdr-archived-chats.json`, seamlessly accepting both
 * legacy v1 plain arrays and v2 `{ version: 2, chats, hidden }` objects.
 */
export function loadArchiveStore(filePath: string): ArchiveStoreData {
  let raw: string
  try {
    raw = readFileSync(filePath, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') {
      return { chats: [], hidden: [] }
    }
    console.error(`Could not read archived chats at ${filePath}:`, error)
    return { chats: [], hidden: [] }
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return { chats: [], hidden: [] }
  }

  let rawChats: unknown[] = []
  let rawHidden: unknown[] = []
  if (Array.isArray(parsed)) {
    rawChats = parsed
  } else if (parsed && typeof parsed === 'object') {
    const rec = parsed as { chats?: unknown; hidden?: unknown }
    if (Array.isArray(rec.chats)) rawChats = rec.chats
    if (Array.isArray(rec.hidden)) rawHidden = rec.hidden
  }

  const chats: HerdrArchivedChat[] = []
  const seenIds = new Set<string>()
  for (const item of rawChats) {
    if (chats.length >= MAX_ARCHIVED_CHATS) break
    const sanitized = sanitizeArchivedChatRecord(item, seenIds)
    if (sanitized) chats.push(sanitized)
  }

  const hidden: string[] = []
  const seenHidden = new Set<string>()
  for (const item of rawHidden) {
    if (hidden.length >= MAX_HIDDEN_PAST_CHATS) break
    if (typeof item !== 'string') continue
    const normalized = normalizeHiddenKey(item)
    if (!normalized || seenHidden.has(normalized)) continue
    seenHidden.add(normalized)
    hidden.push(normalized)
  }

  return { chats, hidden }
}

/** Atomically writes the v2 `{ version: 2, chats, hidden }` archive store. */
export function writeArchiveStoreAtomic(
  filePath: string,
  store: {
    chats: readonly HerdrArchivedChat[]
    hidden: readonly string[]
  },
): void {
  mkdirSync(dirname(filePath), { recursive: true })
  const payload = {
    version: 2,
    chats: store.chats.slice(0, MAX_ARCHIVED_CHATS),
    hidden: store.hidden.slice(0, MAX_HIDDEN_PAST_CHATS),
  }
  const tmpPath = `${filePath}.tmp.${process.pid}.${randomUUID()}`
  try {
    writeFileSync(tmpPath, `${JSON.stringify(payload, null, 2)}\n`, 'utf8')
    renameSync(tmpPath, filePath)
  } catch (error) {
    rmSync(tmpPath, { force: true })
    throw error
  }
}

export function makeSyntheticArchivedTerminal(
  chat: HerdrArchivedChat,
): HerdrTerminal {
  const driver = getEngineCapabilityDriver(chat.engine)
  const sessionLabels = chat.sessionId
    ? driver
      ? driver.transcript.buildSessionLabels(
          chat.sessionId,
          chat.transcriptPath,
        )
      : { 'vela.session': `${chat.engine}:id:${chat.sessionId}` }
    : {}
  const labels: Record<string, string> = {
    [HERDR_TITLE_LABEL]: chat.title,
    ...(chat.spaceId ? { [HERDR_SPACE_LABEL]: chat.spaceId } : {}),
    ...sessionLabels,
  }
  return {
    address: `archived:${chat.id}`,
    machine: chat.machine,
    engine: chat.engine,
    name: null,
    title: chat.title,
    labels,
    argv: [chat.engine],
    cwd: chat.cwd,
    state: 'finished',
    created_ms: chat.archivedAt,
    finished_ms: chat.archivedAt,
    pid: null,
    parent: null,
    cols: 120,
    rows: 40,
    keep: true,
    reason: 'archived',
    exit_code: 0,
    signal: null,
    turn: 0,
    reported: false,
    status: null,
    status_ms: chat.archivedAt,
    records: {},
    foreground: null,
    first_message: null,
    template: null,
    identity: `archived:${chat.id}`,
  }
}

export function resolveArchivedBinding(
  chat: HerdrArchivedChat,
  homeDir: string,
  agyDataDir?: string,
  codexHome?: string,
): SessionBinding {
  if (chat.engine === 'vela' && chat.sessionId) {
    if (isValidVelaSessionId(chat.sessionId)) {
      return {
        kind: 'vela-rpc',
        engine: 'vela',
        sessionId: chat.sessionId,
        source: 'label',
      }
    }
  }
  if (
    isTranscriptEngine(chat.engine) &&
    chat.sessionId &&
    chat.transcriptPath &&
    isValidSessionId(chat.sessionId)
  ) {
    const isLocal = chat.machine === null
    const driver = requireEngineCapabilityDriver(chat.engine)
    try {
      let safePath = assertUnderAllowedRoot(
        chat.engine,
        chat.transcriptPath,
        homeDir,
        {
          verifyLocal: isLocal,
          ...(isLocal && agyDataDir ? { agyDataDir } : {}),
          ...(isLocal && codexHome ? { codexHome } : {}),
        },
      )
      if (isLocal && driver.transcript.supportsZstdFallback) {
        const resolved = resolveLocalTranscriptWithZstdFallback({
          engine: chat.engine,
          candidatePath: safePath,
          homeDir,
          supportsZstdFallback: true,
          ...(codexHome ? { codexHome } : {}),
        })
        if (resolved) safePath = resolved
      }
      let fullPath: string | undefined
      if (driver.transcript.hasSiblingFullTranscript) {
        try {
          const siblingFull = assertUnderAllowedRoot(
            chat.engine,
            posix.join(posix.dirname(safePath), 'transcript_full.jsonl'),
            homeDir,
            {
              verifyLocal: isLocal,
              ...(isLocal && agyDataDir ? { agyDataDir } : {}),
            },
          )
          if (!isLocal || existsSync(siblingFull)) {
            fullPath = isLocal
              ? siblingFull
              : toHomeRelative(siblingFull, homeDir)
          }
        } catch {
          // Optional full transcript sibling is absent or unverified.
        }
      }
      return {
        kind: 'file',
        engine: chat.engine,
        sessionId: chat.sessionId,
        path: isLocal ? safePath : toHomeRelative(safePath, homeDir),
        ...(fullPath ? { fullPath } : {}),
        source: 'label',
      }
    } catch {
      return {
        kind: 'unbound',
        engine: chat.engine,
        reason: 'transcript_unavailable',
      }
    }
  }
  return {
    kind: 'unbound',
    engine: chat.engine,
    reason: 'transcript_unavailable',
  }
}
