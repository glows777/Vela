/**
 * Engine-agnostic cross-host Herdr transcript full-text search (`In Agent Chats`).
 *
 * - Local `claude`/`codex`/`pi`/`agy` transcripts use `LineScanner` (4-slot
 *   bounded concurrency semaphore + `1 MiB` pooled chunks + `<= 8 MiB` sync fast
 *   path + incremental offset caching), falling back cleanly to adaptive
 *   byte-window tail reading when a multi-GiB cold scan exceeds the interactive
 *   slice budget.
 * - Remote SSH transcripts batch 1-RTT per connected machine via argv-only
 *   `searchRemoteMachineTranscripts` (zero shell interpolation, strict path
 *   containment, POSIX fallback when `python3` is missing).
 * - Local & remote `vela` CLI sessions search via `HerdrTranscriptService`.
 * - Cancellable per-sender & time-bounded so typing rapidly in `Cmd+K` never
 *   saturates CPU, RAM, or SSH connections.
 */

import { homedir } from 'node:os'
import type { Message } from '../../shared/bridge.ts'
import {
  findHerdrDocEntry,
  type HerdrSnapshot,
  type HerdrTerminal,
  type HerdrTranscriptSearchHit,
  type HerdrTranscriptSearchInput,
  type HerdrTranscriptSearchResult,
  type HerdrTranscriptState,
  normalizeHerdrEngine,
} from '../../shared/herdr.ts'
import {
  displayTitleOf,
  pathBasename,
} from '../../shared/herdr-projectors/terminal-classify.ts'
import type { HerdrClient } from './client.ts'
import { stripAgyUserEnvelope } from './parsers/agy.ts'
import { parseTranscript } from './parsers/index.ts'
import {
  asRecord,
  assertUnderAllowedRoot,
  detectTerminalEngine,
  isTranscriptEngine,
} from './parsers/normalize.ts'
import type {
  FileSessionBinding,
  IndexedLine,
  SessionBinding,
  TranscriptEngine,
  TranscriptIO,
} from './parsers/types.ts'
import { readLocalBackwardPage } from './transcript-byte-io.ts'
import {
  globalLineScanPool,
  LineScanner,
  type LineScanSlotPool,
} from './transcript-linescan.ts'
import {
  type RemoteSearchTarget,
  searchRemoteMachineTranscripts,
} from './transcript-search-remote.ts'
import { isZstdTranscriptPath } from './transcript-store/addressing.ts'
import { createClientIO } from './transcript-store/io.ts'
import {
  type ResolvedActiveBinding,
  toBindingTerminal,
} from './transcript-store/state.ts'
import { readLocalZstdTranscriptLines } from './transcript-store/zstd.ts'

const DEFAULT_SEARCH_LIMIT = 20
const MAX_SEARCH_LIMIT = 60
const DEFAULT_SEARCH_TIMEOUT_MS = 5_000
const LOCAL_COLD_SCAN_WAIT_MS = 600
const LOCAL_FALLBACK_TAIL_LINES = 300
const MAX_MESSAGE_CHARS = 4_000
const MAX_INDEXED_MESSAGES_PER_FILE = 4_000
const MAX_TERMINALS_SCANNED = 64
const DEFAULT_SNIPPET_WIDTH = 110

const COMBINING_MARKS_RE = /[\u0300-\u036f]+/g
const CJK_CHAR_RE = /[\u3400-\u9fff\u3040-\u30ff\uac00-\ud7af]/
const CODEX_CONTEXT_PREFIX_RE =
  /^(?:# AGENTS\.md instructions|<environment_context>|<permissions instructions>|<turn_aborted>|<subagent_notification>)/

type SearchableChatMessage = {
  role: 'user' | 'assistant'
  text: string
  folded: string
}

type IndexedTranscript = {
  engine: TranscriptEngine
  messages: SearchableChatMessage[]
}

/** Case-folds and strips Unicode diacritics so `"cafe"` matches `"Café"`. */
export function foldSearchText(text: string): string {
  let ascii = true
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) >= 0x80) {
      ascii = false
      break
    }
  }
  if (ascii) return text.toLowerCase()
  return text.normalize('NFD').replace(COMBINING_MARKS_RE, '').toLowerCase()
}

/** Tokenizes a query into folded AND terms. Requires >=2 chars (or >=1 CJK char). */
export function tokenizeSearchQuery(rawQuery: string): string[] {
  const trimmed = rawQuery.trim()
  if (!trimmed) return []
  if (trimmed.length < 2 && !CJK_CHAR_RE.test(trimmed)) return []
  return foldSearchText(trimmed).split(/\s+/).filter(Boolean)
}

function collapseWhitespace(raw: string): string {
  const collapsed = raw.replace(/\s+/g, ' ').trim()
  return collapsed.length > MAX_MESSAGE_CHARS
    ? collapsed.slice(0, MAX_MESSAGE_CHARS)
    : collapsed
}

function extractBlocksText(content: unknown): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  const parts: string[] = []
  for (const item of content) {
    const rec = asRecord(item)
    if (
      rec &&
      (rec.type === 'text' ||
        rec.type === 'input_text' ||
        rec.type === 'output_text') &&
      typeof rec.text === 'string' &&
      rec.text
    ) {
      parts.push(rec.text)
    }
  }
  return parts.join('\n')
}

/** Extracts user/assistant prose lines from a single JSONL transcript record. */
export function extractChatMessagesFromRecord(
  engine: TranscriptEngine,
  rec: Record<string, unknown>,
): Array<{ role: 'user' | 'assistant'; text: string }> {
  if (engine === 'claude') {
    if (rec.isSidechain === true || rec.isMeta === true) return []
    if (rec.type !== 'user' && rec.type !== 'assistant') return []
    const msg = asRecord(rec.message)
    if (!msg) return []
    const text = collapseWhitespace(extractBlocksText(msg.content))
    return text ? [{ role: rec.type, text }] : []
  }

  if (engine === 'pi') {
    if (rec.type !== 'message') return []
    const msg = asRecord(rec.message)
    if (!msg || (msg.role !== 'user' && msg.role !== 'assistant')) return []
    const text = collapseWhitespace(extractBlocksText(msg.content))
    return text ? [{ role: msg.role, text }] : []
  }

  if (engine === 'codex') {
    const payload = asRecord(rec.payload)
    if (!payload) return []
    if (
      rec.type === 'event_msg' &&
      (payload.type === 'user_message' || payload.type === 'agent_message')
    ) {
      const raw = extractBlocksText(payload.message)
      if (!raw || CODEX_CONTEXT_PREFIX_RE.test(raw.trim())) return []
      const text = collapseWhitespace(raw)
      return text
        ? [
            {
              role: payload.type === 'user_message' ? 'user' : 'assistant',
              text,
            },
          ]
        : []
    }
    if (
      rec.type === 'response_item' &&
      payload.type === 'message' &&
      (payload.role === 'user' || payload.role === 'assistant')
    ) {
      const raw = extractBlocksText(payload.content)
      if (!raw || CODEX_CONTEXT_PREFIX_RE.test(raw.trim())) return []
      const text = collapseWhitespace(raw)
      return text ? [{ role: payload.role, text }] : []
    }
    return []
  }

  // engine === 'agy'
  if (typeof rec.status === 'string' && rec.status !== 'DONE') return []
  if (typeof rec.content !== 'string' || !rec.content) return []
  if (rec.type === 'USER_INPUT') {
    const text = collapseWhitespace(stripAgyUserEnvelope(rec.content))
    return text ? [{ role: 'user', text }] : []
  }
  if (rec.type === 'PLANNER_RESPONSE') {
    const text = collapseWhitespace(rec.content)
    return text ? [{ role: 'assistant', text }] : []
  }
  return []
}

/** Extracts a single-line bounded snippet centered around the first matching term. */
export function extractSnippetForTerms(
  text: string,
  folded: string,
  terms: readonly string[],
  width = DEFAULT_SNIPPET_WIDTH,
): string {
  const first = terms[0] ?? ''
  const at =
    first && folded.length === text.length
      ? Math.max(0, folded.indexOf(first))
      : 0
  const start = Math.max(0, at - Math.floor(width / 3))
  const end = Math.min(text.length, start + width)
  let out = text.slice(start, end).trim()
  if (start > 0) out = `…${out}`
  if (end < text.length) out = `${out}…`
  return out
}

function hasAllTerms(folded: string, terms: readonly string[]): boolean {
  for (const term of terms) {
    if (!folded.includes(term)) return false
  }
  return true
}

/** Finds the newest message containing every query term and returns its snippet. */
export function findNewestMatchInIndexed(
  messages: readonly SearchableChatMessage[],
  terms: readonly string[],
  width = DEFAULT_SNIPPET_WIDTH,
): { snippet: string; role: 'user' | 'assistant' } | null {
  if (terms.length === 0) return null
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i]!
    if (hasAllTerms(msg.folded, terms)) {
      return {
        role: msg.role,
        snippet: extractSnippetForTerms(msg.text, msg.folded, terms, width),
      }
    }
  }
  return null
}

function findNewestMatchInPlain(
  messages: ReadonlyArray<{ role: 'user' | 'assistant'; text: string }>,
  terms: readonly string[],
): { snippet: string; role: 'user' | 'assistant' } | null {
  if (terms.length === 0) return null
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i]!
    const collapsed = collapseWhitespace(msg.text)
    if (!collapsed) continue
    const folded = foldSearchText(collapsed)
    if (hasAllTerms(folded, terms)) {
      return {
        role: msg.role,
        snippet: extractSnippetForTerms(collapsed, folded, terms),
      }
    }
  }
  return null
}

function matchParsedChatLines(
  engine: TranscriptEngine,
  lines: readonly IndexedLine[],
  sessionId: string,
  terms: readonly string[],
): { snippet: string; role: 'user' | 'assistant' } | null {
  const parsed = parseTranscript(engine, lines, sessionId)
  const plain = parsed.messages
    .filter(
      (m): m is Message & { role: 'user' | 'assistant' } =>
        (m.role === 'user' || m.role === 'assistant') && Boolean(m.text.trim()),
    )
    .map((m) => ({ role: m.role, text: m.text }))
  return findNewestMatchInPlain(plain, terms)
}

function terminalUpdatedAt(terminal: HerdrTerminal): number {
  return Math.round(
    terminal.status_ms ?? terminal.finished_ms ?? terminal.created_ms ?? 0,
  )
}

function terminalWorkspaceName(
  terminal: HerdrTerminal,
  snapshot: HerdrSnapshot,
): string | undefined {
  const docEntry = findHerdrDocEntry(
    terminal.address,
    terminal.machine,
    snapshot.docs,
  )
  const spaceName = docEntry?.space.name?.trim()
  if (spaceName) return spaceName
  const cwd = (terminal.foreground?.cwd || terminal.cwd).trim()
  return cwd ? pathBasename(cwd) : undefined
}

function isSearchableAgentTerminal(terminal: HerdrTerminal): boolean {
  const engine = detectTerminalEngine(toBindingTerminal(terminal))
  if (engine === 'vela' || isTranscriptEngine(engine)) return true
  const norm = normalizeHerdrEngine(terminal.engine)
  return norm === 'vela' || Boolean(norm && isTranscriptEngine(norm))
}

export type HerdrTranscriptSearchServiceOptions = {
  client: Pick<HerdrClient, 'getSnapshot' | 'fileRead' | 'machineExec'>
  resolveActiveBinding: (
    address: string,
  ) => Promise<ResolvedActiveBinding | null>
  getCachedBinding?: (address: string) => SessionBinding | null
  getTranscript?: (
    address: string,
    watch?: boolean,
  ) => Promise<HerdrTranscriptState<Message>>
  homeDir?: string
  agyDataDir?: string
  io?: TranscriptIO
  pool?: LineScanSlotPool
  timeoutMs?: number
  localColdScanWaitMs?: number
}

export type HerdrTranscriptSearchServiceLike = {
  search(
    input: HerdrTranscriptSearchInput,
    senderId?: number,
  ): Promise<HerdrTranscriptSearchResult>
}

export class HerdrTranscriptSearchService
  implements HerdrTranscriptSearchServiceLike
{
  private readonly client: HerdrTranscriptSearchServiceOptions['client']
  private readonly resolveActiveBinding: HerdrTranscriptSearchServiceOptions['resolveActiveBinding']
  private readonly getCachedBinding?: HerdrTranscriptSearchServiceOptions['getCachedBinding']
  private readonly getTranscript?: HerdrTranscriptSearchServiceOptions['getTranscript']
  private readonly io: TranscriptIO
  private readonly timeoutMs: number
  private readonly localColdScanWaitMs: number
  private readonly scanners = new Map<
    TranscriptEngine,
    LineScanner<IndexedTranscript>
  >()
  private readonly activeBySender = new Map<number, AbortController>()
  private readonly pool: LineScanSlotPool
  private disposed = false

  constructor(options: HerdrTranscriptSearchServiceOptions) {
    this.client = options.client
    this.resolveActiveBinding = options.resolveActiveBinding
    this.getCachedBinding = options.getCachedBinding
    this.getTranscript = options.getTranscript
    this.pool = options.pool ?? globalLineScanPool
    this.timeoutMs = Math.max(
      100,
      options.timeoutMs ?? DEFAULT_SEARCH_TIMEOUT_MS,
    )
    this.localColdScanWaitMs = Math.max(
      50,
      options.localColdScanWaitMs ?? LOCAL_COLD_SCAN_WAIT_MS,
    )
    const homeDir = options.homeDir ?? homedir()
    const agyDataDir =
      options.agyDataDir ?? process.env.ANTIGRAVITY_APP_DATA_DIR
    this.io = options.io ?? createClientIO(options.client, homeDir, agyDataDir)
  }

  async search(
    input: HerdrTranscriptSearchInput,
    senderId = 0,
  ): Promise<HerdrTranscriptSearchResult> {
    const query = input.query.trim()
    const terms = tokenizeSearchQuery(query)
    if (this.disposed || terms.length === 0) {
      return { query, hits: [], truncated: false }
    }
    const limit = Math.min(
      MAX_SEARCH_LIMIT,
      Math.max(1, input.limit ?? DEFAULT_SEARCH_LIMIT),
    )
    const includeFinished = input.includeFinished !== false

    // Cancel any previous in-flight search for the same client/sender.
    const prevAbort = this.activeBySender.get(senderId)
    prevAbort?.abort()
    const controller = new AbortController()
    this.activeBySender.set(senderId, controller)
    const deadlineTimer = setTimeout(() => controller.abort(), this.timeoutMs)
    deadlineTimer.unref?.()

    try {
      const snapshot = this.client.getSnapshot()
      if (snapshot.connection !== 'connected') {
        return { query, hits: [], truncated: false }
      }

      const connectedMachines = new Set(
        snapshot.machines
          .filter((m) => m.state === 'connected')
          .map((m) => m.name),
      )

      const candidates = snapshot.terminals
        .filter((terminal) => {
          if (!includeFinished && terminal.state !== 'live') return false
          if (terminal.machine && !connectedMachines.has(terminal.machine)) {
            return false
          }
          return isSearchableAgentTerminal(terminal)
        })
        .sort((a, b) => {
          const liveDelta =
            (b.state === 'live' ? 1 : 0) - (a.state === 'live' ? 1 : 0)
          if (liveDelta !== 0) return liveDelta
          return terminalUpdatedAt(b) - terminalUpdatedAt(a)
        })
        .slice(0, MAX_TERMINALS_SCANNED)

      if (candidates.length === 0) {
        return { query, hits: [], truncated: false }
      }

      // Resolve bindings concurrently with bounded fan-out.
      const resolvedBindings = await Promise.all(
        candidates.map(async (terminal) => {
          if (controller.signal.aborted) return { terminal, binding: null }
          const cached = this.getCachedBinding?.(terminal.address) ?? null
          if (
            cached &&
            (cached.kind === 'file' || cached.kind === 'vela-rpc')
          ) {
            return { terminal, binding: cached }
          }
          try {
            const resolved = await this.resolveActiveBinding(terminal.address)
            return { terminal, binding: resolved?.binding ?? null }
          } catch {
            return { terminal, binding: null }
          }
        }),
      )

      if (controller.signal.aborted) {
        return { query, hits: [], truncated: false }
      }

      const terminalByAddress = new Map<string, HerdrTerminal>()
      const localFileTasks: Array<{
        terminal: HerdrTerminal
        binding: FileSessionBinding
      }> = []
      const remoteByMachine = new Map<string, RemoteSearchTarget[]>()
      const velaTasks: HerdrTerminal[] = []

      for (const { terminal, binding } of resolvedBindings) {
        if (!binding) continue
        terminalByAddress.set(terminal.address, terminal)
        if (binding.kind === 'vela-rpc') {
          velaTasks.push(terminal)
          continue
        }
        if (binding.kind !== 'file') continue
        if (this.io.isLocal(terminal.machine)) {
          localFileTasks.push({ terminal, binding })
        } else if (terminal.machine) {
          let list = remoteByMachine.get(terminal.machine)
          if (!list) {
            list = []
            remoteByMachine.set(terminal.machine, list)
          }
          list.push({
            address: terminal.address,
            engine: binding.engine,
            path: binding.path,
          })
        }
      }

      const rawHits: Array<{
        terminal: HerdrTerminal
        engine: string
        role: 'user' | 'assistant'
        snippet: string
      }> = []

      const localPromise = Promise.all(
        localFileTasks.map(async ({ terminal, binding }) => {
          if (controller.signal.aborted) return
          const match = await this.searchLocalFile(
            binding,
            terms,
            controller.signal,
          )
          if (match) {
            rawHits.push({
              terminal,
              engine: binding.engine,
              role: match.role,
              snippet: match.snippet,
            })
          }
        }),
      )

      const remotePromise = Promise.all(
        [...remoteByMachine.entries()].map(async ([machine, targets]) => {
          if (controller.signal.aborted) return
          const hits = await searchRemoteMachineTranscripts({
            on: machine,
            io: this.io,
            targets,
            terms,
            findMatch: findNewestMatchInPlain,
            signal: controller.signal,
          })
          for (const hit of hits) {
            const terminal = terminalByAddress.get(hit.address)
            const target = targets.find((t) => t.address === hit.address)
            if (!terminal) continue
            rawHits.push({
              terminal,
              engine: target?.engine ?? terminal.engine ?? 'agent',
              role: hit.role,
              snippet: hit.snippet,
            })
          }
        }),
      )

      const velaPromise = this.getTranscript
        ? Promise.all(
            velaTasks.map(async (terminal) => {
              if (controller.signal.aborted) return
              try {
                const state = await this.getTranscript!(terminal.address, false)
                if (controller.signal.aborted) return
                const plain = state.messages
                  .filter(
                    (m): m is Message & { role: 'user' | 'assistant' } =>
                      (m.role === 'user' || m.role === 'assistant') &&
                      Boolean(m.text.trim()),
                  )
                  .map((m) => ({ role: m.role, text: m.text }))
                const found = findNewestMatchInPlain(plain, terms)
                if (found) {
                  rawHits.push({
                    terminal,
                    engine: 'vela',
                    role: found.role,
                    snippet: found.snippet,
                  })
                }
              } catch {
                // Skip unreadable vela session.
              }
            }),
          )
        : Promise.resolve()

      await Promise.all([localPromise, remotePromise, velaPromise])

      // Sort: live terminals first, then most recently active.
      rawHits.sort((a, b) => {
        const liveDelta =
          (b.terminal.state === 'live' ? 1 : 0) -
          (a.terminal.state === 'live' ? 1 : 0)
        if (liveDelta !== 0) return liveDelta
        return terminalUpdatedAt(b.terminal) - terminalUpdatedAt(a.terminal)
      })

      const truncated = rawHits.length > limit
      const hits: HerdrTranscriptSearchHit[] = rawHits
        .slice(0, limit)
        .map(({ terminal, engine, role, snippet }) => {
          const workspace = terminalWorkspaceName(terminal, snapshot)
          return {
            terminal: terminal.address,
            engine,
            machine: terminal.machine,
            title: displayTitleOf(terminal, snapshot),
            ...(workspace ? { workspace } : {}),
            snippet,
            role,
            live: terminal.state === 'live',
            updatedAt: terminalUpdatedAt(terminal),
          }
        })

      return { query, hits, truncated }
    } finally {
      clearTimeout(deadlineTimer)
      if (this.activeBySender.get(senderId) === controller) {
        this.activeBySender.delete(senderId)
      }
    }
  }

  cancelClient(senderId: number): void {
    const active = this.activeBySender.get(senderId)
    if (active) {
      active.abort()
      this.activeBySender.delete(senderId)
    }
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    for (const ctrl of this.activeBySender.values()) ctrl.abort()
    this.activeBySender.clear()
    for (const scanner of this.scanners.values()) scanner.dispose()
    this.scanners.clear()
  }

  private getScanner(engine: TranscriptEngine): LineScanner<IndexedTranscript> {
    let scanner = this.scanners.get(engine)
    if (!scanner) {
      scanner = new LineScanner<IndexedTranscript>({
        pool: this.pool,
        createState: () => ({ engine, messages: [] }),
        onLine: (state, lineBuf) => {
          let parsed: unknown
          try {
            parsed = JSON.parse(lineBuf.toString('utf8'))
          } catch {
            return
          }
          const rec = asRecord(parsed)
          if (!rec) return
          for (const msg of extractChatMessagesFromRecord(state.engine, rec)) {
            state.messages.push({
              role: msg.role,
              text: msg.text,
              folded: foldSearchText(msg.text),
            })
            if (state.messages.length >= MAX_INDEXED_MESSAGES_PER_FILE * 2) {
              state.messages.splice(
                0,
                state.messages.length - MAX_INDEXED_MESSAGES_PER_FILE,
              )
            }
          }
        },
      })
      this.scanners.set(engine, scanner)
    }
    return scanner
  }

  private async searchLocalFile(
    binding: FileSessionBinding,
    terms: readonly string[],
    signal: AbortSignal,
  ): Promise<{ snippet: string; role: 'user' | 'assistant' } | null> {
    let safePath: string
    try {
      safePath = assertUnderAllowedRoot(
        binding.engine,
        binding.path,
        this.io.homeDir,
        { agyDataDir: this.io.agyDataDir, verifyLocal: true },
      )
    } catch {
      return null
    }

    if (isZstdTranscriptPath(safePath)) {
      try {
        const loaded = readLocalZstdTranscriptLines(safePath)
        return loaded
          ? matchParsedChatLines(
              binding.engine,
              loaded.lines,
              binding.sessionId,
              terms,
            )
          : null
      } catch {
        return null
      }
    }

    const scanner = this.getScanner(binding.engine)
    const scanRes = scanner.scan(safePath)
    if (scanRes.ready && !scanRes.scanning && scanRes.state) {
      return findNewestMatchInIndexed(scanRes.state.messages, terms)
    }

    // Large file offloaded to 4-slot background scanner: wait briefly up to slice budget.
    if (scanRes.scanning && scanRes.settled) {
      const sliceAbort = new AbortController()
      const timer = setTimeout(
        () => sliceAbort.abort(),
        this.localColdScanWaitMs,
      )
      timer.unref?.()
      const onParentAbort = () => sliceAbort.abort()
      signal.addEventListener('abort', onParentAbort, { once: true })
      try {
        const settledState = await scanner.scanSettled(safePath, {
          signal: sliceAbort.signal,
          cancelOnAbort: false,
        })
        if (settledState) {
          const hit = findNewestMatchInIndexed(settledState.messages, terms)
          if (hit || !sliceAbort.signal.aborted) return hit
        }
      } finally {
        clearTimeout(timer)
        signal.removeEventListener('abort', onParentAbort)
      }
    }

    if (signal.aborted) return null

    // Instant fallback on cold multi-GiB file while background linescan finishes:
    // search the bounded adaptive tail window (<= 2 MiB) so recent turns still match immediately.
    try {
      const page = readLocalBackwardPage(
        safePath,
        binding.engine,
        undefined,
        LOCAL_FALLBACK_TAIL_LINES,
      )
      if (!page || page === 'shrunk') return null
      return matchParsedChatLines(
        binding.engine,
        page.lines,
        binding.sessionId,
        terms,
      )
    } catch {
      return null
    }
  }
}
