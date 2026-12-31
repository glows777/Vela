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
import {
  readLocalTranscriptFullBuffer,
  readTranscriptHeadAndTail,
} from '../transcript-store/io.ts'
import {
  type ManagedTrustPolicy,
  type PrepareManagedTrustResult,
  withAsyncKeyLock,
} from '../worktree-trust-toml.ts'
import type {
  EngineDiscoveredPoint,
  EngineFileRewindExtractInput,
  EngineLocalFileForkInput,
  EngineLocalTrustContext,
  EngineTitleDriver,
  EngineTrustDriver,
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
const ATTACHMENT_TYPES = new Set([
  'image',
  'input_image',
  'local_image',
  'document',
])
const TEXT_BLOCK_TYPES = new Set([
  'text',
  'input_text',
  'output_text',
  'summary_text',
])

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
  return text.length <= MAX_COMPACT_TEXT_CHARS
    ? text
    : `${truncateUtf16(text, MAX_COMPACT_TEXT_CHARS)}\n${LARGE_OUTPUT_PLACEHOLDER}`
}

export function compactContentArray(
  items: unknown[],
  engine: 'codex' | 'claude' | 'pi',
): unknown[] {
  const textType = engine === 'codex' ? 'input_text' : 'text'
  return items.map((item) => {
    const rec = asRecord(item)
    if (!rec) return item
    const type = typeof rec.type === 'string' ? rec.type : ''
    if (
      ATTACHMENT_TYPES.has(type) &&
      estimateJsonSize(rec) > MAX_COMPACT_FIELD_CHARS
    ) {
      return { type: textType, text: LARGE_ATTACHMENT_PLACEHOLDER }
    }
    if (
      type === 'tool_result' &&
      estimateJsonSize(rec.content) > MAX_COMPACT_FIELD_CHARS
    ) {
      return {
        type: 'tool_result',
        ...(typeof rec.tool_use_id === 'string'
          ? { tool_use_id: rec.tool_use_id }
          : {}),
        ...(rec.is_error === true ? { is_error: true } : {}),
        content: LARGE_OUTPUT_PLACEHOLDER,
      }
    }
    if (type === 'tool_use' || type === 'toolCall') {
      const argKey = type === 'tool_use' ? 'input' : 'arguments'
      if (estimateJsonSize(rec[argKey]) > MAX_COMPACT_FIELD_CHARS) {
        return { ...rec, [argKey]: { summary: LARGE_OUTPUT_PLACEHOLDER } }
      }
    }
    if (type === 'thinking' && typeof rec.thinking === 'string') {
      return { ...rec, thinking: compactTextValue(rec.thinking) }
    }
    if (TEXT_BLOCK_TYPES.has(type) && typeof rec.text === 'string') {
      return { ...rec, text: compactTextValue(rec.text) }
    }
    return estimateJsonSize(rec) > MAX_COMPACT_FIELD_CHARS
      ? { type: textType, text: LARGE_OUTPUT_PLACEHOLDER }
      : rec
  })
}

export function copySmallFields(
  src: Record<string, unknown>,
  skipKeys: ReadonlySet<string>,
): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  let budget = MAX_PASSTHROUGH_CHARS
  for (const [key, val] of Object.entries(src)) {
    if (skipKeys.has(key)) continue
    if (val === null || typeof val === 'number' || typeof val === 'boolean') {
      out[key] = val
    } else if (typeof val === 'string') {
      if (val.length <= MAX_SMALL_STRING_CHARS && val.length <= budget) {
        out[key] = val
        budget -= val.length
      }
    } else if (typeof val === 'object') {
      const size = estimateJsonSize(val)
      if (size <= MAX_SMALL_OBJECT_CHARS && size <= budget) {
        out[key] = val
        budget -= size
      }
    }
  }
  return out
}

/** Formats a salvaged tool-call summary list with engine-specific block shape. */
export function formatSalvagedToolCalls(
  calls: readonly { id?: string; name: string }[],
  type: 'tool_use' | 'toolCall' | null,
  argKey: 'input' | 'arguments' | 'args',
): Record<string, unknown>[] {
  return calls.map((call) => ({
    ...(type ? { type } : {}),
    ...(call.id ? { id: call.id } : {}),
    name: call.name,
    [argKey]: { summary: LARGE_OUTPUT_PLACEHOLDER },
  }))
}

export function compactMessageRecord(
  msg: Record<string, unknown>,
  engine: 'claude' | 'pi',
  skipKeys: ReadonlySet<string>,
): Record<string, unknown> {
  const next = copySmallFields(msg, skipKeys)
  if (engine === 'pi' && msg.role === 'toolResult') {
    next.content = [{ type: 'text', text: LARGE_OUTPUT_PLACEHOLDER }]
  } else if (typeof msg.content === 'string') {
    next.content = compactTextValue(msg.content)
  } else if (Array.isArray(msg.content)) {
    next.content = compactContentArray(msg.content, engine)
  }
  return next
}

// ---------------------------------------------------------------------------
// Shared JSONL title & path primitives
// ---------------------------------------------------------------------------

export const TITLE_HEAD_BYTES = 16 * 1024
const TITLE_TAIL_BYTES = 32 * 1024
export const TITLE_REMOTE_HEAD_LINES = 12
const TITLE_REMOTE_TAIL_LINES = 40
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
  return single.length <= maxChars
    ? single
    : `${truncateUtf16(single, maxChars - 1).trimEnd()}…`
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

export function resolveHeadTailTitle(
  engine: 'claude' | 'pi',
  extract: (head: string | null, tail: string | null) => string | undefined,
): EngineTitleDriver['resolveTitle'] {
  return async ({ binding, on, io }) => {
    if (binding.kind !== 'file') return undefined
    const { head, tail } = await readTranscriptHeadAndTail({
      engine,
      filePath: binding.path,
      on,
      io,
      headBytes: TITLE_HEAD_BYTES,
      tailBytes: TITLE_TAIL_BYTES,
      remoteHeadLines: TITLE_REMOTE_HEAD_LINES,
      remoteTailLines: TITLE_REMOTE_TAIL_LINES,
    })
    return extract(head, tail)
  }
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
    let cur = root
    for (const seg of relative(root, candidate).split(sep).filter(Boolean)) {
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
    } else if (msg.role === 'assistant' && msg.createdAt) {
      const ms = Date.parse(msg.createdAt)
      if (Number.isFinite(ms)) {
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

export function extractStandardRewindPoints(
  input: EngineFileRewindExtractInput,
): EngineDiscoveredPoint[] {
  return buildRewindPointsFromMessages(input.messages, (msg) => {
    const loc = input.resolveLocation(msg.id)
    return { ...loc, textTruncated: input.isTruncatedLine(loc.lineNumber) }
  })
}

export function listStandardRewindPointModes(ctx: {
  canConv: boolean
  canCode: boolean
}): HerdrRewindMode[] {
  return [
    ...(ctx.canConv && ctx.canCode ? (['both'] as const) : []),
    ...(ctx.canConv ? (['conversation'] as const) : []),
    ...(ctx.canCode ? (['code'] as const) : []),
  ]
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
  return {
    yyyy,
    mm,
    dd,
    stamp: `${yyyy}-${mm}-${dd}T${pad(now.getHours())}-${pad(now.getMinutes())}-${pad(now.getSeconds())}`,
  }
}

/** Validates source path, generates/checks `newId`, and reads the full local transcript buffer. */
export function prepareLocalForkSource(
  engine: 'claude' | 'codex' | 'pi',
  engineLabel: string,
  input: EngineLocalFileForkInput,
): { safeSrc: string; newId: string; full: Buffer } {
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
  return { safeSrc, newId, full: readLocalTranscriptFullBuffer(safeSrc) }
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
  const { safeSrc, newId, full } = prepareLocalForkSource(
    engine,
    engineLabel,
    input,
  )
  const head = full.subarray(
    0,
    Math.max(
      0,
      Math.min(full.byteLength, input.cutByteOffset ?? full.byteLength),
    ),
  )
  return { safeSrc, newId, head, spans: sliceBufferLineSpans(head) }
}

// ---------------------------------------------------------------------------
// Shared local managed-trust helpers
// ---------------------------------------------------------------------------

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

export function makeCliFlagTrustDriver(spec: {
  buildCliTrustFlags(canonicalTarget: string): string[]
  applyTrustArgv(
    argv: readonly string[],
    extraArgv: readonly string[],
  ): string[]
  isParentTrusted(
    ctx: EngineLocalTrustContext,
    parentRepoPath: string,
    home: string,
  ): boolean
}): EngineTrustDriver {
  return {
    mode: 'cli_flag',
    needsRemoteWriteLock: false,
    revokesOnWorktreeRemove: false,
    buildCliTrustFlags: spec.buildCliTrustFlags,
    applyTrustArgv: spec.applyTrustArgv,
    async prepareLocal(ctx, { canonicalTarget, policy }) {
      const home = resolveTrustHome(ctx)
      const { directManaged, parentRepo } = resolveTrustPolicyAccess(policy)
      const allowed =
        directManaged ||
        (parentRepo !== null && spec.isParentTrusted(ctx, parentRepo, home))
      if (!allowed) return untrustedResult('parent_not_trusted')
      return {
        trusted: true,
        mode: 'cli_flag',
        extraArgv: spec.buildCliTrustFlags(canonicalTarget),
      }
    },
  }
}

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
// on-disk directory casing under Electron/Node.js.
const nativeRealpathSync = realpathSync.native ?? realpathSync

export function resolveLocalPathStrict(rawPath: string): string | null {
  const missing: string[] = []
  let cur = path.resolve(rawPath)
  for (;;) {
    try {
      const real = nativeRealpathSync(cur)
      return missing.length > 0 ? path.join(real, ...missing.reverse()) : real
    } catch {
      if (lstatSync(cur, { throwIfNoEntry: false })?.isSymbolicLink()) {
        return null
      }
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

export function isAncestorPathTrusted(
  trustedMap: ReadonlyMap<string, boolean>,
  parentRepoPath: string,
): boolean {
  let cur = canonicalLocalPath(parentRepoPath)
  for (;;) {
    const match = trustedMap.get(cur)
    if (match !== undefined) return match
    const parent = path.dirname(cur)
    if (parent === cur) return false
    cur = parent
  }
}

export function expandLeadingTilde(rawPath: string, home: string): string {
  if (rawPath === '~') return home
  return rawPath.startsWith('~/') || rawPath.startsWith('~\\')
    ? path.join(home, rawPath.slice(2))
    : rawPath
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

export function readJsonObjectFile(
  filePath: string,
): Record<string, unknown> | null {
  const raw = readRegularUtf8(filePath)
  if (!raw) return null
  try {
    return asRecord(JSON.parse(raw))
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
