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
  type HerdrTranscriptSearchAnchor,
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
import {
  asRecord,
  assertUnderAllowedRoot,
  detectTerminalEngine,
  isTranscriptEngine,
} from './parsers/normalize.ts'
import type {
  FileSessionBinding,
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
  extractChatMessagesFromRecord,
  extractSnippetForTerms,
  findNewestMatchInIndexed,
  findNewestMatchInPlain,
  foldSearchText,
  matchParsedChatLines,
  type SearchableChatMessage,
  type SearchHitMatch,
  tokenizeSearchQuery,
} from './transcript-search-match.ts'
import {
  type RemoteSearchTarget,
  searchRemoteMachineTranscripts,
} from './transcript-search-remote.ts'
import { isZstdTranscriptPath } from './transcript-store/addressing.ts'
import {
  createClientIO,
  withTerminalTranscriptIO,
} from './transcript-store/io.ts'
import {
  type ResolvedActiveBinding,
  toBindingTerminal,
} from './transcript-store/state.ts'
import { readLocalZstdTranscriptLines } from './transcript-store/zstd.ts'

export {
  extractChatMessagesFromRecord,
  extractSnippetForTerms,
  findNewestMatchInIndexed,
  foldSearchText,
  tokenizeSearchQuery,
}

const DEFAULT_SEARCH_LIMIT = 20
const MAX_SEARCH_LIMIT = 60
const DEFAULT_SEARCH_TIMEOUT_MS = 5_000
const LOCAL_COLD_SCAN_WAIT_MS = 600
const LOCAL_FALLBACK_TAIL_LINES = 300
const MAX_INDEXED_MESSAGES_PER_FILE = 4_000
const MAX_TERMINALS_SCANNED = 64

type IndexedTranscript = {
  engine: TranscriptEngine
  messages: SearchableChatMessage[]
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
        anchor?: HerdrTranscriptSearchAnchor
      }> = []

      const localPromise = Promise.all(
        localFileTasks.map(async ({ terminal, binding }) => {
          if (controller.signal.aborted) return
          const match = await this.searchLocalFile(
            terminal,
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
              anchor: match.anchor,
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
              ...(hit.anchor ? { anchor: hit.anchor } : {}),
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
                  .map((m) => ({ role: m.role, text: m.text, messageId: m.id }))
                const found = findNewestMatchInPlain(plain, terms)
                if (found) {
                  rawHits.push({
                    terminal,
                    engine: 'vela',
                    role: found.role,
                    snippet: found.snippet,
                    anchor: found.anchor,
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
        .map(({ terminal, engine, role, snippet, anchor }) => {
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
            ...(anchor ? { anchor } : {}),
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
        onLine: (state, lineBuf, byteOffset) => {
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
              ...(msg.messageId ? { messageId: msg.messageId } : {}),
              byteOffset,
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
    terminal: HerdrTerminal,
    binding: FileSessionBinding,
    terms: readonly string[],
    signal: AbortSignal,
  ): Promise<SearchHitMatch | null> {
    const effectiveIo = withTerminalTranscriptIO(
      toBindingTerminal(terminal),
      this.io,
    )
    let safePath: string
    try {
      safePath = assertUnderAllowedRoot(
        binding.engine,
        binding.path,
        effectiveIo.homeDir,
        {
          agyDataDir: effectiveIo.agyDataDir,
          codexHome: effectiveIo.codexHome,
          piSessionDir: effectiveIo.piSessionDir,
          claudeConfigDir: effectiveIo.claudeConfigDir,
          verifyLocal: true,
        },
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
