/**
 * Pure shared primitives used by the 5 per-engine capability driver manifests
 * (oversized-line compaction, JSONL title/head parsing, rewind point projection,
 * and local managed-trust path/file helpers). Strictly cycle-free.
 */

import { randomUUID } from 'node:crypto'
import { lstatSync, readFileSync, realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import path, { join, relative, sep } from 'node:path'
import type { Message } from '../../../shared/bridge.ts'
import type { HerdrRewindMode } from '../../../shared/herdr.ts'
import {
  asRecord,
  assertUnderAllowedRoot,
  isValidSessionId,
  truncateUtf16,
} from '../parsers/normalize.ts'
import { isStrictlyInside } from '../safe-fs.ts'
import { sliceBufferLineSpans } from '../transcript-store/addressing.ts'
import { readLocalTranscriptFullBuffer } from '../transcript-store/io.ts'
import {
  type ManagedTrustPolicy,
  type PrepareManagedTrustResult,
  withAsyncKeyLock,
} from '../worktree-trust-toml.ts'
import type {
  EngineDiscoveredPoint,
  EngineLocalFileForkInput,
  EngineLocalTrustContext,
} from './engine-driver-types.ts'

// ---------------------------------------------------------------------------
// Shared oversized-line compaction primitives
// ---------------------------------------------------------------------------

export const LARGE_OUTPUT_PLACEHOLDER =
  '[Large tool output omitted — view full output in Terminal]'
const LARGE_ATTACHMENT_PLACEHOLDER = '[Large attachment omitted]'
export const MAX_COMPACT_TEXT_CHARS = 64 * 1024
export const MAX_COMPACT_FIELD_CHARS = 64 * 1024
const MAX_SMALL_STRING_CHARS = 8_192
const MAX_SMALL_OBJECT_CHARS = 16_384
const MAX_PASSTHROUGH_CHARS = 64_000

export function estimateJsonSize(value: unknown): number {
  if (typeof value === 'string') return value.length
  if (value === null || typeof value !== 'object') return 16
  try {
    return JSON.stringify(value).length
  } catch {
    return Number.POSITIVE_INFINITY
  }
}

export function compactTextValue(text: string): string {
  if (text.length <= MAX_COMPACT_TEXT_CHARS) return text
  return `${truncateUtf16(text, MAX_COMPACT_TEXT_CHARS)}\n${LARGE_OUTPUT_PLACEHOLDER}`
}

export function compactContentArray(
  items: unknown[],
  engine: 'codex' | 'claude' | 'pi',
): unknown[] {
  const out: unknown[] = []
  for (const item of items) {
    const rec = asRecord(item)
    if (!rec) {
      out.push(item)
      continue
    }
    const type = typeof rec.type === 'string' ? rec.type : ''
    if (
      type === 'image' ||
      type === 'input_image' ||
      type === 'local_image' ||
      type === 'document'
    ) {
      if (estimateJsonSize(rec) > MAX_COMPACT_FIELD_CHARS) {
        out.push({
          type: engine === 'codex' ? 'input_text' : 'text',
          text: LARGE_ATTACHMENT_PLACEHOLDER,
        })
        continue
      }
    }
    if (type === 'tool_result') {
      if (estimateJsonSize(rec.content) > MAX_COMPACT_FIELD_CHARS) {
        out.push({
          type: 'tool_result',
          ...(typeof rec.tool_use_id === 'string'
            ? { tool_use_id: rec.tool_use_id }
            : {}),
          ...(rec.is_error === true ? { is_error: true } : {}),
          content: LARGE_OUTPUT_PLACEHOLDER,
        })
        continue
      }
    }
    if (type === 'tool_use' || type === 'toolCall') {
      const argKey = type === 'tool_use' ? 'input' : 'arguments'
      if (estimateJsonSize(rec[argKey]) > MAX_COMPACT_FIELD_CHARS) {
        out.push({
          ...rec,
          [argKey]: { summary: LARGE_OUTPUT_PLACEHOLDER },
        })
        continue
      }
    }
    if (type === 'thinking' && typeof rec.thinking === 'string') {
      out.push({ ...rec, thinking: compactTextValue(rec.thinking) })
      continue
    }
    if (
      (type === 'text' ||
        type === 'input_text' ||
        type === 'output_text' ||
        type === 'summary_text') &&
      typeof rec.text === 'string'
    ) {
      out.push({ ...rec, text: compactTextValue(rec.text) })
      continue
    }
    if (estimateJsonSize(rec) > MAX_COMPACT_FIELD_CHARS) {
      out.push({
        type: engine === 'codex' ? 'input_text' : 'text',
        text: LARGE_OUTPUT_PLACEHOLDER,
      })
      continue
    }
    out.push(rec)
  }
  return out
}

export function copySmallFields(
  src: Record<string, unknown>,
  skipKeys: ReadonlySet<string>,
): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  let budget = MAX_PASSTHROUGH_CHARS
  for (const key of Object.keys(src)) {
    if (skipKeys.has(key)) continue
    const val = src[key]
    if (val === null || typeof val === 'number' || typeof val === 'boolean') {
      out[key] = val
      continue
    }
    if (typeof val === 'string') {
      if (val.length <= MAX_SMALL_STRING_CHARS && val.length <= budget) {
        out[key] = val
        budget -= val.length
      }
      continue
    }
    if (typeof val === 'object') {
      const size = estimateJsonSize(val)
      if (size <= MAX_SMALL_OBJECT_CHARS && size <= budget) {
        out[key] = val
        budget -= size
      }
    }
  }
  return out
}

// ---------------------------------------------------------------------------
// Shared JSONL title & path primitives
// ---------------------------------------------------------------------------

export const TITLE_HEAD_BYTES = 16 * 1024
export const TITLE_TAIL_BYTES = 32 * 1024
export const TITLE_REMOTE_HEAD_LINES = 12
export const TITLE_REMOTE_TAIL_LINES = 40
const MAX_TITLE_CHARS = 120

// biome-ignore lint/suspicious/noControlCharactersInRegex: strip C0/DEL control chars from titles
const TITLE_CTRL_RE = /[\x00-\x1f\x7f]+/g
const TITLE_WS_RE =
  /[\s\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff]+/g

export function oneLineTitle(raw: string, maxChars = MAX_TITLE_CHARS): string {
  const single = raw
    .replace(TITLE_CTRL_RE, ' ')
    .replace(TITLE_WS_RE, ' ')
    .trim()
  if (!single) return ''
  if (single.length <= maxChars) return single
  return `${truncateUtf16(single, maxChars - 1).trimEnd()}…`
}

export function summarizeHeadTitle(text: string): string | undefined {
  const single = text.replace(/\s+/g, ' ').trim()
  if (!single) return undefined
  return single.length <= MAX_TITLE_CHARS
    ? single
    : `${single.slice(0, MAX_TITLE_CHARS - 1)}…`
}

export function parseJsonObjectLines(
  text: string | null,
): Record<string, unknown>[] {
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

export function isSafeLocalRegularPath(
  root: string,
  candidate: string,
): boolean {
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

// ---------------------------------------------------------------------------
// Shared rewind point projection & mode helpers
// ---------------------------------------------------------------------------

function parseIsoMs(iso?: string): number | null {
  if (!iso) return null
  const ms = Date.parse(iso)
  return Number.isFinite(ms) ? ms : null
}

export function buildRewindPointsFromMessages(
  messages: readonly Message[],
  resolveMeta: (msg: Message) => {
    lineNumber: number
    byteOffset: number
    entryId?: string
    textTruncated?: boolean
  },
): EngineDiscoveredPoint[] {
  const points: EngineDiscoveredPoint[] = []
  let lastActiveMs: number | null = null

  for (let i = 0; i < messages.length; i++) {
    const msg = messages[i]!
    if (msg.role === 'user') {
      const meta = resolveMeta(msg)
      points.push({
        id: msg.id,
        text: msg.text,
        ...(msg.createdAt ? { time: msg.createdAt } : {}),
        lineNumber: meta.lineNumber,
        byteOffset: meta.byteOffset,
        ...(meta.entryId ? { entryId: meta.entryId } : {}),
        activityBeforeMs: lastActiveMs,
        activityAfterMs: null,
        messageIndex: i,
        ...(meta.textTruncated ? { textTruncated: true } : {}),
      })
    } else if (msg.role === 'assistant') {
      const ms = parseIsoMs(msg.createdAt)
      if (ms !== null) {
        lastActiveMs = ms
        for (
          let p = points.length - 1;
          p >= 0 && points[p]!.activityAfterMs === null;
          p--
        ) {
          points[p]!.activityAfterMs = ms
        }
      }
    }
  }

  return points
}

export function listStandardRewindPointModes(ctx: {
  canConv: boolean
  canCode: boolean
}): HerdrRewindMode[] {
  const modes: HerdrRewindMode[] = []
  if (ctx.canConv && ctx.canCode) modes.push('both')
  if (ctx.canConv) modes.push('conversation')
  if (ctx.canCode) modes.push('code')
  return modes
}

export function formatLocalDateSegments(now: Date): {
  yyyy: string
  mm: string
  dd: string
  stamp: string
} {
  const pad = (n: number) => String(n).padStart(2, '0')
  const yyyy = String(now.getFullYear())
  const mm = pad(now.getMonth() + 1)
  const dd = pad(now.getDate())
  const hh = pad(now.getHours())
  const mi = pad(now.getMinutes())
  const ss = pad(now.getSeconds())
  return { yyyy, mm, dd, stamp: `${yyyy}-${mm}-${dd}T${hh}-${mi}-${ss}` }
}

/** Validates source path, generates/checks `newId`, reads `.jsonl`/`.jsonl.zst`, and slices head line spans. */
export function loadByteCutForkHead(
  engine: 'claude' | 'codex',
  engineLabel: string,
  input: EngineLocalFileForkInput,
): {
  safeSrc: string
  newId: string
  head: Buffer
  spans: Array<[number, number]>
} {
  const safeSrc = assertUnderAllowedRoot(
    engine,
    input.sourcePath,
    input.homeDir,
    { verifyLocal: true },
  )
  const newId = input.newSessionId ?? randomUUID()
  if (!isValidSessionId(newId)) {
    throw new Error(`Invalid new ${engineLabel} session ID: ${newId}`)
  }
  const full = readLocalTranscriptFullBuffer(safeSrc)
  const bounded = Math.max(
    0,
    Math.min(full.byteLength, input.cutByteOffset ?? full.byteLength),
  )
  const head = full.subarray(0, bounded)
  return { safeSrc, newId, head, spans: sliceBufferLineSpans(head) }
}

export const CONFIG_WRITE_TRUST_BASE = {
  mode: 'config_write' as const,
  needsRemoteWriteLock: true,
  revokesOnWorktreeRemove: true,
  buildCliTrustFlags: () => [] as string[],
  applyTrustArgv: (argv: readonly string[]) => [...argv],
}

export function resolveTrustPolicyAccess(policy: ManagedTrustPolicy): {
  directManaged: boolean
  parentRepo: string | null
} {
  return {
    directManaged:
      policy.kind === 'vela_owned_project_dir' ||
      policy.kind === 'vela_project_worktree',
    parentRepo: policy.kind === 'inherit' ? policy.parentRepoPath : null,
  }
}

// ---------------------------------------------------------------------------
// Shared local managed-trust helpers
// ---------------------------------------------------------------------------

const configWriteQueues = new Map<string, Promise<void>>()

export function withConfigFileLock<T>(
  filePath: string,
  fn: () => T | Promise<T>,
): Promise<T> {
  return withAsyncKeyLock(configWriteQueues, path.resolve(filePath), fn)
}

export function resolveTrustEnv(
  ctx: EngineLocalTrustContext,
): Record<string, string | undefined> {
  return ctx.env ?? process.env
}

export function resolveTrustHome(ctx: EngineLocalTrustContext): string {
  return ctx.home?.trim() || resolveTrustEnv(ctx).HOME?.trim() || homedir()
}

// Use OS `realpath(3)` (`realpathSync.native`) so macOS APFS canonicalizes
// on-disk directory casing under Electron/Node.js (where JS `realpathSync`
// preserves caller input casing).
const nativeRealpathSync = realpathSync.native ?? realpathSync

export function resolveLocalPathStrict(rawPath: string): string | null {
  const resolved = path.resolve(rawPath)
  const missing: string[] = []
  let cur = resolved
  for (;;) {
    try {
      const real = nativeRealpathSync(cur)
      return missing.length > 0 ? path.join(real, ...missing.reverse()) : real
    } catch {
      const st = lstatSync(cur, { throwIfNoEntry: false })
      if (st?.isSymbolicLink()) return null
      const parent = path.dirname(cur)
      if (parent === cur) return null
      missing.push(cur.slice(parent.length).replace(/^[\\/]+/, ''))
      cur = parent
    }
  }
}

export function canonicalLocalPath(rawPath: string): string {
  return resolveLocalPathStrict(rawPath) ?? path.resolve(rawPath)
}

export function expandLeadingTilde(rawPath: string, home: string): string {
  if (rawPath === '~') return home
  if (rawPath.startsWith('~/') || rawPath.startsWith('~\\')) {
    return path.join(home, rawPath.slice(2))
  }
  return rawPath
}

export function localPathCandidates(rawPath: string): Set<string> {
  const resolved = path.resolve(rawPath)
  const canonical = canonicalLocalPath(rawPath)
  return new Set([
    resolved,
    resolved.replace(/\/+$/, '') || '/',
    canonical,
    canonical.replace(/\/+$/, '') || '/',
  ])
}

export function readRegularUtf8(filePath: string): string | null {
  const st = lstatSync(filePath, { throwIfNoEntry: false })
  if (!st || st.isSymbolicLink() || !st.isFile()) return null
  try {
    return readFileSync(filePath, 'utf8')
  } catch {
    return null
  }
}

export function untrustedResult(
  reason: string,
  error?: string,
): PrepareManagedTrustResult {
  return {
    trusted: false,
    mode: 'none',
    extraArgv: [],
    reason,
    ...(error ? { error } : {}),
  }
}
