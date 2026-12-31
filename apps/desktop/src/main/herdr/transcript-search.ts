/**
 * Engine-agnostic cross-host Herdr transcript full-text search (`In Agent Chats`),
 * combining local `LineScanner` / zstd search with argv-only remote prefilter
 * and unified `remote-window.ts` fallback.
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
import { toIndexedLines } from './parsers/index.ts'
import {
  allowedRootRelative,
  asRecord,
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
import {
  isPythonUnavailable,
  isPythonUnavailableError,
  normalizeRemoteTranscriptPath,
} from './remote-probe/exec.ts'
import { REMOTE_PYTHON_SEARCH_PREFILTER_SCRIPT } from './remote-probe/scripts.ts'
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
  foldSearchText,
  matchParsedChatLines,
  matchTranscriptMessages,
  type SearchableChatMessage,
  type SearchHitMatch,
  tokenizeSearchQuery,
} from './transcript-search-match.ts'
import {
  isZstdTranscriptPath,
  resolveAllowedTranscriptPath,
} from './transcript-store/addressing.ts'
import {
  createClientIO,
  withTerminalTranscriptIO,
} from './transcript-store/io.ts'
import { readRemoteByteWindow } from './transcript-store/remote-window.ts'
import {
  type ResolvedActiveBinding,
  toBindingTerminal,
} from './transcript-store/state.ts'
import {
  readLocalZstdTranscriptLines,
  readRemoteZstdTranscriptLines,
} from './transcript-store/zstd.ts'

export {
  extractChatMessagesFromRecord,
  extractSnippetForTerms,
  findNewestMatchInIndexed,
  foldSearchText,
  tokenizeSearchQuery,
}

const DEFAULT_LIMIT = 20
const MAX_LIMIT = 60
const DEFAULT_TIMEOUT_MS = 5_000
const LOCAL_COLD_SCAN_WAIT_MS = 600
const LOCAL_FALLBACK_TAIL_LINES = 300
const MAX_INDEXED_MSGS = 4_000
const MAX_TERMINALS = 64
const REMOTE_TIMEOUT_SEC = 5
const REMOTE_LIMITS = {
  maxFileBytes: 4 * 1024 * 1024,
  maxResponseBytes: 3 * 1024 * 1024,
  maxLineBytes: 256 * 1024,
  maxPerTargetBytes: 768 * 1024,
} as const
const REMOTE_MAX_TARGETS = 24
const REMOTE_FALLBACK_PAGE = 200

type IndexedTranscript = {
  engine: TranscriptEngine
  messages: SearchableChatMessage[]
}
type RemoteTarget = { address: string; engine: TranscriptEngine; path: string }
type RawHit = {
  terminal: HerdrTerminal
  engine: string
  role: 'user' | 'assistant'
  snippet: string
  anchor?: HerdrTranscriptSearchAnchor
}

const updatedAtOf = (t: HerdrTerminal) =>
  Math.round(t.status_ms ?? t.finished_ms ?? t.created_ms ?? 0)
const newestFirst = (a: HerdrTerminal, b: HerdrTerminal) =>
  (b.state === 'live' ? 1 : 0) - (a.state === 'live' ? 1 : 0) ||
  updatedAtOf(b) - updatedAtOf(a)

function workspaceNameOf(t: HerdrTerminal, snapshot: HerdrSnapshot) {
  const space = findHerdrDocEntry(
    t.address,
    t.machine,
    snapshot.docs,
  )?.space.name?.trim()
  if (space) return space
  const cwd = (t.foreground?.cwd || t.cwd).trim()
  return cwd ? pathBasename(cwd) : undefined
}

function isSearchableAgent(t: HerdrTerminal): boolean {
  const e = detectTerminalEngine(toBindingTerminal(t))
  if (e === 'vela' || isTranscriptEngine(e)) return true
  const norm = normalizeHerdrEngine(t.engine)
  return norm === 'vela' || Boolean(norm && isTranscriptEngine(norm))
}

async function searchRemoteHost(
  on: string,
  io: TranscriptIO,
  targets: readonly RemoteTarget[],
  terms: readonly string[],
  signal: AbortSignal,
): Promise<Array<{ address: string; match: SearchHitMatch }>> {
  const safe: Array<RemoteTarget & { rootRel: string }> = []
  for (const t of targets) {
    if (safe.length >= REMOTE_MAX_TARGETS) break
    const rootRel = allowedRootRelative(t.engine)
    const normalized = normalizeRemoteTranscriptPath(t.path, rootRel)
    if (normalized) safe.push({ ...t, path: normalized, rootRel })
  }
  if (!safe.length) return []

  const spec = JSON.stringify({
    targets: safe.map(({ address, rootRel, path }) => ({
      address,
      rootRel,
      path,
    })),
    terms,
    ...REMOTE_LIMITS,
  })
  let pyRes: Awaited<ReturnType<TranscriptIO['exec']>> | null = null
  let pyMissing = false
  try {
    pyRes = await io.exec({
      on,
      argv: ['python3', '-c', REMOTE_PYTHON_SEARCH_PREFILTER_SCRIPT, spec],
      timeout: REMOTE_TIMEOUT_SEC,
    })
  } catch (err) {
    if (isPythonUnavailableError(err)) pyMissing = true
    else return []
  }
  if (signal.aborted) return []

  const out: Array<{ address: string; match: SearchHitMatch }> = []
  if (
    pyMissing ||
    (pyRes &&
      (pyRes.truncated === true ||
        isPythonUnavailable(pyRes.code, pyRes.stderr)))
  ) {
    for (const t of safe.slice(0, 8)) {
      if (signal.aborted) break
      try {
        let lines: IndexedLine[] | null
        if (isZstdTranscriptPath(t.path)) {
          if (pyMissing) continue
          lines = await readRemoteZstdTranscriptLines({
            on,
            path: t.path,
            io,
            engine: t.engine,
          })
        } else {
          const r = await readRemoteByteWindow({
            io,
            on,
            engine: t.engine,
            path: t.path,
            mode: 'tail_open',
            cursor: 0,
            pageSize: REMOTE_FALLBACK_PAGE,
          })
          lines = 'kind' in r ? null : r.lines
        }
        const match = lines
          ? matchParsedChatLines(t.engine, lines, t.address, terms)
          : null
        if (match) out.push({ address: t.address, match })
      } catch {}
    }
    return out
  }

  if (pyRes?.code !== 0 || pyRes.timedOut || !pyRes.stdout.trim()) return []
  let candidates: unknown
  try {
    const p = JSON.parse(pyRes.stdout)
    candidates =
      p && typeof p === 'object' && !Array.isArray(p)
        ? (p as { candidates?: unknown }).candidates
        : null
  } catch {
    return []
  }
  if (!Array.isArray(candidates)) return []

  const byAddr = new Map(safe.map((t) => [t.address, t]))
  for (const item of candidates) {
    if (!item || typeof item !== 'object') continue
    const rec = item as Record<string, unknown>
    const t =
      typeof rec.address === 'string' ? byAddr.get(rec.address) : undefined
    if (!t || typeof rec.text !== 'string' || !rec.text) continue
    const match = matchParsedChatLines(
      t.engine,
      toIndexedLines(rec.text),
      t.address,
      terms,
    )
    if (match) out.push({ address: t.address, match })
  }
  return out
}

type HerdrTranscriptSearchServiceOptions = {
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
  private readonly opts: HerdrTranscriptSearchServiceOptions
  private readonly io: TranscriptIO
  private readonly timeoutMs: number
  private readonly coldWaitMs: number
  private readonly scanners = new Map<
    TranscriptEngine,
    LineScanner<IndexedTranscript>
  >()
  private readonly activeBySender = new Map<number, AbortController>()
  private readonly pool: LineScanSlotPool
  private disposed = false

  constructor(opts: HerdrTranscriptSearchServiceOptions) {
    this.opts = opts
    this.pool = opts.pool ?? globalLineScanPool
    this.timeoutMs = Math.max(100, opts.timeoutMs ?? DEFAULT_TIMEOUT_MS)
    this.coldWaitMs = Math.max(
      50,
      opts.localColdScanWaitMs ?? LOCAL_COLD_SCAN_WAIT_MS,
    )
    this.io =
      opts.io ??
      createClientIO(
        opts.client,
        opts.homeDir ?? homedir(),
        opts.agyDataDir ?? process.env.ANTIGRAVITY_APP_DATA_DIR,
      )
  }

  async search(
    input: HerdrTranscriptSearchInput,
    senderId = 0,
  ): Promise<HerdrTranscriptSearchResult> {
    const query = input.query.trim()
    const terms = tokenizeSearchQuery(query)
    const empty = { query, hits: [], truncated: false }
    if (this.disposed || !terms.length) return empty
    const limit = Math.min(MAX_LIMIT, Math.max(1, input.limit ?? DEFAULT_LIMIT))
    const includeFinished = input.includeFinished !== false

    this.activeBySender.get(senderId)?.abort()
    const ctrl = new AbortController()
    this.activeBySender.set(senderId, ctrl)
    const timer = setTimeout(() => ctrl.abort(), this.timeoutMs)
    timer.unref?.()

    try {
      const snapshot = this.opts.client.getSnapshot()
      if (snapshot.connection !== 'connected') return empty
      const connected = new Set(
        snapshot.machines
          .filter((m) => m.state === 'connected')
          .map((m) => m.name),
      )
      const candidates = snapshot.terminals
        .filter(
          (t) =>
            (includeFinished || t.state === 'live') &&
            (!t.machine || connected.has(t.machine)) &&
            isSearchableAgent(t),
        )
        .sort(newestFirst)
        .slice(0, MAX_TERMINALS)
      if (!candidates.length) return empty

      const resolved = await Promise.all(
        candidates.map(async (terminal) => {
          if (ctrl.signal.aborted) return { terminal, binding: null }
          const c = this.opts.getCachedBinding?.(terminal.address) ?? null
          if (c?.kind === 'file' || c?.kind === 'vela-rpc')
            return { terminal, binding: c }
          const active = await this.opts
            .resolveActiveBinding(terminal.address)
            .catch(() => null)
          return { terminal, binding: active?.binding ?? null }
        }),
      )
      if (ctrl.signal.aborted) return empty

      const byAddr = new Map<string, HerdrTerminal>()
      const localTasks: Array<{
        terminal: HerdrTerminal
        binding: FileSessionBinding
      }> = []
      const remoteByHost = new Map<string, RemoteTarget[]>()
      const velaTasks: HerdrTerminal[] = []
      for (const { terminal, binding } of resolved) {
        if (!binding) continue
        byAddr.set(terminal.address, terminal)
        if (binding.kind === 'vela-rpc') velaTasks.push(terminal)
        else if (binding.kind === 'file') {
          if (this.io.isLocal(terminal.machine))
            localTasks.push({ terminal, binding })
          else if (terminal.machine) {
            const list = remoteByHost.get(terminal.machine) ?? []
            list.push({
              address: terminal.address,
              engine: binding.engine,
              path: binding.path,
            })
            remoteByHost.set(terminal.machine, list)
          }
        }
      }

      const rawHits: RawHit[] = []
      await Promise.all([
        ...localTasks.map(async ({ terminal, binding }) => {
          if (ctrl.signal.aborted) return
          const hit = await this.searchLocalFile(
            terminal,
            binding,
            terms,
            ctrl.signal,
          )
          if (hit) rawHits.push({ terminal, engine: binding.engine, ...hit })
        }),
        ...[...remoteByHost.entries()].map(async ([machine, targets]) => {
          if (ctrl.signal.aborted) return
          const found = await searchRemoteHost(
            machine,
            this.io,
            targets,
            terms,
            ctrl.signal,
          )
          for (const { address, match } of found) {
            const terminal = byAddr.get(address)
            if (!terminal) continue
            const target = targets.find((t) => t.address === address)
            rawHits.push({
              terminal,
              engine: target?.engine ?? terminal.engine ?? 'agent',
              ...match,
            })
          }
        }),
        ...(this.opts.getTranscript
          ? velaTasks.map(async (terminal) => {
              if (ctrl.signal.aborted) return
              try {
                const s = await this.opts.getTranscript!(
                  terminal.address,
                  false,
                )
                const found = !ctrl.signal.aborted
                  ? matchTranscriptMessages(s.messages, terms)
                  : null
                if (found) rawHits.push({ terminal, engine: 'vela', ...found })
              } catch {}
            })
          : []),
      ])

      rawHits.sort((a, b) => newestFirst(a.terminal, b.terminal))
      const hits: HerdrTranscriptSearchHit[] = rawHits
        .slice(0, limit)
        .map(({ terminal, engine, role, snippet, anchor }) => {
          const workspace = workspaceNameOf(terminal, snapshot)
          return {
            terminal: terminal.address,
            engine,
            machine: terminal.machine,
            title: displayTitleOf(terminal, snapshot),
            ...(workspace ? { workspace } : {}),
            snippet,
            role,
            live: terminal.state === 'live',
            updatedAt: updatedAtOf(terminal),
            ...(anchor ? { anchor } : {}),
          }
        })
      return { query, hits, truncated: rawHits.length > limit }
    } finally {
      clearTimeout(timer)
      if (this.activeBySender.get(senderId) === ctrl)
        this.activeBySender.delete(senderId)
    }
  }

  cancelClient(senderId: number): void {
    this.activeBySender.get(senderId)?.abort()
    this.activeBySender.delete(senderId)
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    for (const c of this.activeBySender.values()) c.abort()
    this.activeBySender.clear()
    for (const s of this.scanners.values()) s.dispose()
    this.scanners.clear()
  }

  private getScanner(engine: TranscriptEngine): LineScanner<IndexedTranscript> {
    let scanner = this.scanners.get(engine)
    if (!scanner) {
      scanner = new LineScanner<IndexedTranscript>({
        pool: this.pool,
        createState: () => ({ engine, messages: [] }),
        onLine: (state, lineBuf, byteOffset) => {
          let rec: Record<string, unknown> | null = null
          try {
            rec = asRecord(JSON.parse(lineBuf.toString('utf8')))
          } catch {}
          if (!rec) return
          for (const m of extractChatMessagesFromRecord(state.engine, rec)) {
            state.messages.push({
              role: m.role,
              text: m.text,
              folded: foldSearchText(m.text),
              ...(m.messageId ? { messageId: m.messageId } : {}),
              byteOffset,
            })
            if (state.messages.length >= MAX_INDEXED_MSGS * 2) {
              state.messages.splice(0, state.messages.length - MAX_INDEXED_MSGS)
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
    let safePath: string
    try {
      safePath = resolveAllowedTranscriptPath(
        binding.engine,
        binding.path,
        null,
        withTerminalTranscriptIO(toBindingTerminal(terminal), this.io),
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
    if (scanRes.ready && !scanRes.scanning && scanRes.state)
      return findNewestMatchInIndexed(scanRes.state.messages, terms)
    if (scanRes.scanning && scanRes.settled) {
      const sliceAbort = new AbortController()
      const t = setTimeout(() => sliceAbort.abort(), this.coldWaitMs)
      t.unref?.()
      const onParent = () => sliceAbort.abort()
      signal.addEventListener('abort', onParent, { once: true })
      try {
        const settled = await scanner.scanSettled(safePath, {
          signal: sliceAbort.signal,
          cancelOnAbort: false,
        })
        if (settled) {
          const hit = findNewestMatchInIndexed(settled.messages, terms)
          if (hit || !sliceAbort.signal.aborted) return hit
        }
      } finally {
        clearTimeout(t)
        signal.removeEventListener('abort', onParent)
      }
    }
    if (signal.aborted) return null
    try {
      const page = readLocalBackwardPage(
        safePath,
        binding.engine,
        undefined,
        LOCAL_FALLBACK_TAIL_LINES,
      )
      return page && page !== 'shrunk'
        ? matchParsedChatLines(
            binding.engine,
            page.lines,
            binding.sessionId,
            terms,
          )
        : null
    } catch {
      return null
    }
  }
}
