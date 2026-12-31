/**
 * Argv-only, zero-shell-injection remote transcript full-text search across
 * connected SSH `herdr-core` machines.
 *
 * - Primary path: 1-RTT per-machine `python3` thin engine-agnostic bounded tail
 *   pre-filter (`REMOTE_PYTHON_SEARCH_PREFILTER_SCRIPT`) enforcing allowed-root
 *   containment, symlink rejection on every segment, `O_NOFOLLOW | O_NONBLOCK`,
 *   regular file + `nlink === 1`. Matching raw JSONL tails are parsed on the
 *   host by the canonical TypeScript `parseTranscript` + `findMatch` so remote
 *   search inherits TUI rewind pruning, Codex dedup, and `/ui` contract
 *   stripping with zero Python parser duplication.
 * - Fallback path (when `python3` is missing): bounded `readRemoteByteWindow`
 *   (POSIX `sh` safe) + canonical host `parseTranscript` + `findMatch`.
 */

import type { HerdrTranscriptSearchAnchor } from '../../shared/herdr.ts'
import { parseTranscript, toIndexedLines } from './parsers/index.ts'
import { allowedRootRelative } from './parsers/normalize.ts'
import type {
  IndexedLine,
  TranscriptEngine,
  TranscriptIO,
} from './parsers/types.ts'
import {
  isPythonUnavailable,
  isPythonUnavailableError,
  normalizeRemoteTranscriptPath,
} from './remote-probe/exec.ts'
import { REMOTE_PYTHON_SEARCH_PREFILTER_SCRIPT } from './remote-probe/scripts.ts'
import { readRemoteByteWindow } from './transcript-byte-remote.ts'
import { isZstdTranscriptPath } from './transcript-store/addressing.ts'
import { readRemoteZstdTranscriptLines } from './transcript-store/zstd.ts'

const REMOTE_SEARCH_TIMEOUT_SEC = 5
const REMOTE_SEARCH_MAX_FILE_BYTES = 4 * 1024 * 1024
const REMOTE_SEARCH_MAX_RESPONSE_BYTES = 3 * 1024 * 1024
const REMOTE_SEARCH_MAX_LINE_BYTES = 256 * 1024
const REMOTE_SEARCH_MAX_PER_TARGET_BYTES = 768 * 1024
const REMOTE_SEARCH_MAX_TARGETS_PER_HOST = 24
const REMOTE_SEARCH_FALLBACK_PAGE_SIZE = 200

export type RemoteSearchTarget = {
  address: string
  engine: TranscriptEngine
  path: string
}

export type RemoteSearchRawHit = {
  address: string
  snippet: string
  role: 'user' | 'assistant'
  anchor?: HerdrTranscriptSearchAnchor
}

export type LocalMatchFinder = (
  messages: ReadonlyArray<{
    role: 'user' | 'assistant'
    text: string
    messageId?: string
  }>,
  terms: readonly string[],
) => {
  snippet: string
  role: 'user' | 'assistant'
  anchor?: HerdrTranscriptSearchAnchor
} | null

function matchParsedTranscript(
  target: RemoteSearchTarget,
  lines: readonly IndexedLine[],
  terms: readonly string[],
  findMatch: LocalMatchFinder,
): RemoteSearchRawHit | null {
  const parsed = parseTranscript(target.engine, lines, target.address)
  const chatMsgs = parsed.messages
    .filter(
      (m): m is typeof m & { role: 'user' | 'assistant' } =>
        (m.role === 'user' || m.role === 'assistant') && Boolean(m.text.trim()),
    )
    .map((m) => ({ role: m.role, text: m.text, messageId: m.id }))
  const found = findMatch(chatMsgs, terms)
  if (!found) return null
  return {
    address: target.address,
    role: found.role,
    snippet: found.snippet,
    ...(found.anchor ? { anchor: found.anchor } : {}),
  }
}

/**
 * Searches up to `REMOTE_SEARCH_MAX_TARGETS_PER_HOST` validated transcript files
 * on one remote machine in a single `python3` pre-filter RTT + canonical host
 * `parseTranscript`, falling back cleanly to `readRemoteByteWindow` (POSIX `sh`
 * safe) when `python3` is unavailable.
 */
export async function searchRemoteMachineTranscripts(input: {
  on: string
  io: TranscriptIO
  targets: readonly RemoteSearchTarget[]
  terms: readonly string[]
  findMatch: LocalMatchFinder
  signal?: AbortSignal
  timeoutSec?: number
}): Promise<RemoteSearchRawHit[]> {
  const { on, io, terms, findMatch, signal } = input
  if (signal?.aborted || terms.length === 0 || input.targets.length === 0) {
    return []
  }

  const safeTargets: Array<RemoteSearchTarget & { rootRel: string }> = []
  for (const target of input.targets) {
    if (safeTargets.length >= REMOTE_SEARCH_MAX_TARGETS_PER_HOST) break
    const rootRel = allowedRootRelative(target.engine)
    const normalizedPath = normalizeRemoteTranscriptPath(target.path, rootRel)
    if (!normalizedPath) continue
    safeTargets.push({
      ...target,
      path: normalizedPath,
      rootRel,
    })
  }
  if (safeTargets.length === 0) return []

  const specJson = JSON.stringify({
    targets: safeTargets.map((t) => ({
      address: t.address,
      rootRel: t.rootRel,
      path: t.path,
    })),
    terms,
    maxFileBytes: REMOTE_SEARCH_MAX_FILE_BYTES,
    maxResponseBytes: REMOTE_SEARCH_MAX_RESPONSE_BYTES,
    maxLineBytes: REMOTE_SEARCH_MAX_LINE_BYTES,
    maxPerTargetBytes: REMOTE_SEARCH_MAX_PER_TARGET_BYTES,
  })

  let pyRes: Awaited<ReturnType<TranscriptIO['exec']>> | null = null
  let pythonUnavailable = false
  try {
    pyRes = await io.exec({
      on,
      argv: ['python3', '-c', REMOTE_PYTHON_SEARCH_PREFILTER_SCRIPT, specJson],
      timeout: input.timeoutSec ?? REMOTE_SEARCH_TIMEOUT_SEC,
    })
  } catch (err) {
    if (isPythonUnavailableError(err)) pythonUnavailable = true
    else return []
  }

  if (signal?.aborted) return []

  if (
    pythonUnavailable ||
    (pyRes &&
      (pyRes.truncated === true ||
        isPythonUnavailable(pyRes.code, pyRes.stderr)))
  ) {
    // Fallback for minimal POSIX hosts without python3 or truncated batch stdout: bounded byte-window tail.
    const hits: RemoteSearchRawHit[] = []
    for (const target of safeTargets.slice(0, 8)) {
      if (signal?.aborted) break
      try {
        if (isZstdTranscriptPath(target.path)) {
          if (pythonUnavailable) continue
          const zstdLines = await readRemoteZstdTranscriptLines({
            on,
            path: target.path,
            io,
            engine: target.engine,
          })
          if (!zstdLines) continue
          const hit = matchParsedTranscript(target, zstdLines, terms, findMatch)
          if (hit) hits.push(hit)
          continue
        }
        const res = await readRemoteByteWindow({
          io,
          on,
          engine: target.engine,
          path: target.path,
          mode: 'tail_open',
          cursor: 0,
          pageSize: REMOTE_SEARCH_FALLBACK_PAGE_SIZE,
        })
        if ('kind' in res) continue
        const hit = matchParsedTranscript(target, res.lines, terms, findMatch)
        if (hit) hits.push(hit)
      } catch {
        // Ignore unreadable remote transcripts in best-effort search.
      }
    }
    return hits
  }

  if (pyRes?.code !== 0 || pyRes.timedOut || !pyRes.stdout.trim()) {
    return []
  }

  let parsed: unknown
  try {
    parsed = JSON.parse(pyRes.stdout)
  } catch {
    return []
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return []
  const rawCandidates = (parsed as { candidates?: unknown }).candidates
  if (!Array.isArray(rawCandidates)) return []

  const targetByAddress = new Map(safeTargets.map((t) => [t.address, t]))
  const out: RemoteSearchRawHit[] = []
  for (const item of rawCandidates) {
    if (!item || typeof item !== 'object') continue
    const rec = item as Record<string, unknown>
    const address = typeof rec.address === 'string' ? rec.address : ''
    const text = typeof rec.text === 'string' ? rec.text : ''
    const target = address ? targetByAddress.get(address) : undefined
    if (!target || !text) continue
    const hit = matchParsedTranscript(
      target,
      toIndexedLines(text),
      terms,
      findMatch,
    )
    if (hit) out.push(hit)
  }
  return out
}
