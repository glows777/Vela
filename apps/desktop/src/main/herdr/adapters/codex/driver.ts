/**
 * OpenAI Codex CLI (`codex`) capability driver manifest: `.jsonl`/`.jsonl.zst`
 * discovery, `session_index.jsonl` + rollout title extraction, rollout forking,
 * TOML managed trust, oversized-line salvage, and background subagent scanning.
 */

import { lstatSync } from 'node:fs'
import path, { dirname, join, resolve, sep } from 'node:path'
import { codexCallFailed } from '../../parsers/codex.ts'
import {
  asRecord,
  assertUnderAllowedRoot,
  extractTextContent,
  isValidSessionId,
  normalizeSessionTitle,
} from '../../parsers/normalize.ts'
import type { TranscriptIO } from '../../parsers/types.ts'
import { readLocalBoundedNoFollow } from '../../safe-fs.ts'
import {
  type CodexPendingFoldState,
  createCodexPendingFoldState,
  foldCodexPendingLine,
  snapshotCodexPending,
} from '../../subagent-active-extra-parsers.ts'
import {
  decodeJsonFragment,
  matchTailString,
  scanDepthOneObject,
} from '../../transcript-byte-scan.ts'
import {
  isTranscriptFilePath,
  transcriptFileStem,
} from '../../transcript-store/addressing.ts'
import { readTranscriptHeadAndTail } from '../../transcript-store/io.ts'
import { writeFileAtomicNoFollow } from '../../workspace-path-guard.ts'
import { atomicWritePrivateUtf8 } from '../../worktree-landed.ts'
import {
  isCodexProjectTrustedInToml,
  removeCodexProjectTrustInToml,
  upsertCodexProjectTrustInToml,
} from '../../worktree-trust-toml.ts'
import {
  buildRewindPointsFromMessages,
  CONFIG_WRITE_TRUST_BASE,
  compactContentArray,
  compactTextValue,
  copySmallFields,
  estimateJsonSize,
  formatLocalDateSegments,
  isSafeLocalRegularPath,
  LARGE_OUTPUT_PLACEHOLDER,
  listStandardRewindPointModes,
  loadByteCutForkHead,
  localPathCandidates,
  MAX_COMPACT_FIELD_CHARS,
  parseJsonObjectLines,
  readRegularUtf8,
  resolveLocalPathStrict,
  resolveTrustEnv,
  resolveTrustHome,
  resolveTrustPolicyAccess,
  summarizeHeadTitle,
  TITLE_HEAD_BYTES,
  untrustedResult,
  withConfigFileLock,
} from '../engine-driver-helpers.ts'
import type {
  EngineCapabilityDriver,
  EngineLocalTrustContext,
  EngineSubagentActiveFoldState,
} from '../engine-driver-types.ts'

const CODEX_UUID_RE =
  /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})(?:_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})?$/i
const CODEX_CONTEXT_ONLY_RE =
  /^(?:# AGENTS\.md instructions(?: for [^\r\n]+)?\r?\n\s*<INSTRUCTIONS>[\s\S]*<\/INSTRUCTIONS>(?:\s*<environment_context>[\s\S]*<\/environment_context>)?|<(environment_context|permissions instructions|turn_aborted|subagent_notification)>[\s\S]*<\/\1>)$/
const CODEX_ACTIVE_TYPE_RE =
  /"type"\s*:\s*"(?:function_call|custom_tool_call|local_shell_call|reasoning|web_search_call)"/
const CODEX_ASSISTANT_RE = /"role"\s*:\s*"assistant"/
const CODEX_EVENT_MSG_RE = /"type"\s*:\s*"event_msg"/

const CODEX_INDEX_TAIL_BYTES = 512 * 1024
const REMOTE_CODEX_HEAD_LINES = 30
const REMOTE_CODEX_INDEX_LINES = 200
const REMOTE_CODEX_INDEX_TTL_MS = 5_000
const MAX_CODEX_INDEX_MACHINES = 32

const MAX_ERROR_PREFIX_CHARS = 2_000
const CODEX_FAILURE_HEAD_RE =
  /^(?:Script failed\b|Process exited with code [1-9]\d*|Exit code: [1-9]\d*|.*apply_patch verification failed)/m
const CODEX_JSON_EXIT_RE = /"exit_code":\s*([1-9]\d*)/
const CODEX_TOP_TYPES = new Set([
  'response_item',
  'event_msg',
  'turn_context',
  'session_meta',
])
const CODEX_EVENT_MSG_TYPES = new Set(['user_message', 'agent_message'])
const EMPTY_SKIP = new Set<string>()
const CODEX_TOP_SKIP = new Set(['payload'])
const CODEX_PAYLOAD_SKIP = new Set(['message', 'content', 'text', 'summary'])
const CODEX_CALL_SKIP = new Set(['arguments', 'input'])
const CODEX_OUTPUT_SKIP = new Set(['output'])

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

function codexIdFromPath(filePath: string): string | null {
  if (!isTranscriptFilePath(filePath)) return null
  const stem = transcriptFileStem(filePath)
  if (!stem) return null
  const uuid = CODEX_UUID_RE.exec(stem)?.[1]
  if (uuid) return uuid
  if (!stem.startsWith('rollout-')) return null
  const tail = stem.slice(stem.lastIndexOf('-') + 1)
  return isValidSessionId(tail) ? tail : null
}

function cleanCodexUserPrompt(rawText: string): { prompt?: string } {
  const trimmed = rawText.trim()
  if (!trimmed || CODEX_CONTEXT_ONLY_RE.test(trimmed)) return {}
  return { prompt: trimmed }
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

function codexHeadUserText(value: unknown): string {
  const plain = extractTextContent(value)
  if (plain) return plain
  if (!Array.isArray(value)) return ''
  return value
    .map((item) => {
      const rec = asRecord(item)
      return rec &&
        typeof rec.text === 'string' &&
        (rec.type === 'input_text' || rec.type === 'text')
        ? rec.text
        : ''
    })
    .filter((t) => t && !t.trimStart().startsWith('<environment_context>'))
    .join(' ')
}

function extractCodexTitleFromHead(headText: string): string | undefined {
  for (const rec of parseJsonObjectLines(headText)) {
    const payload = asRecord(rec.payload)
    let raw: string | undefined
    if (rec.type === 'event_msg' && payload?.type === 'user_message') {
      raw = codexHeadUserText(payload.message)
    } else if (
      rec.type === 'response_item' &&
      payload?.type === 'message' &&
      payload.role === 'user'
    ) {
      raw = codexHeadUserText(payload.content)
    }
    const title = raw ? summarizeHeadTitle(raw) : undefined
    if (title) return title
  }
  return undefined
}

function titleFromCodexRollout(headText: string | null): string | undefined {
  for (const rec of parseJsonObjectLines(headText)) {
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

function parseCodexIndexTitles(indexText: string | null): Map<string, string> {
  const titles = new Map<string, string>()
  for (const rec of parseJsonObjectLines(indexText)) {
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
  const idxText = readLocalBoundedNoFollow(indexPath, CODEX_INDEX_TAIL_BYTES, {
    fromTail: true,
    emptyAsNull: true,
  })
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

function isCodexActiveLine(line: string): boolean {
  if (!line.includes('"response_item"')) return false
  return CODEX_ACTIVE_TYPE_RE.test(line) || CODEX_ASSISTANT_RE.test(line)
}

function resolveCodexConfigPath(ctx: EngineLocalTrustContext): string {
  const env = resolveTrustEnv(ctx)
  const codexHome = env.CODEX_HOME?.trim()
  return codexHome
    ? path.join(path.resolve(codexHome), 'config.toml')
    : path.join(resolveTrustHome(ctx), '.codex', 'config.toml')
}

function extractCodexFailurePrefix(value: unknown, isRawJson = false): string {
  let sample = ''
  if (typeof value === 'string') {
    const raw = value.slice(0, MAX_ERROR_PREFIX_CHARS * 2)
    sample = isRawJson ? decodeJsonFragment(raw) : raw
  } else if (Array.isArray(value)) {
    for (const item of value) {
      const rec = asRecord(item)
      if (rec && typeof rec.text === 'string') {
        sample += `${rec.text.slice(0, MAX_ERROR_PREFIX_CHARS)}\n`
        if (sample.length >= MAX_ERROR_PREFIX_CHARS) break
      }
    }
  }
  const head = sample.slice(0, MAX_ERROR_PREFIX_CHARS)
  if (!codexCallFailed(head)) return ''
  const lineMatch = CODEX_FAILURE_HEAD_RE.exec(head)
  if (lineMatch) return `${lineMatch[0]}\n`
  const jsonMatch = CODEX_JSON_EXIT_RE.exec(head)
  if (jsonMatch) return `Exit code: ${jsonMatch[1]}\n`
  return ''
}

function compactCodexRecord(rec: Record<string, unknown>): string {
  const payload = asRecord(rec.payload)
  if (!payload) return JSON.stringify(copySmallFields(rec, EMPTY_SKIP))
  const out = copySmallFields(rec, CODEX_TOP_SKIP)

  const itemType = typeof payload.type === 'string' ? payload.type : ''
  if (
    rec.type === 'response_item' &&
    (itemType === 'custom_tool_call_output' ||
      itemType === 'function_call_output')
  ) {
    const prefix = extractCodexFailurePrefix(payload.output)
    const nextPayload = copySmallFields(payload, CODEX_OUTPUT_SKIP)
    nextPayload.output = `${prefix}${LARGE_OUTPUT_PLACEHOLDER}`
    out.payload = nextPayload
    return JSON.stringify(out)
  }

  if (
    rec.type === 'response_item' &&
    (itemType === 'custom_tool_call' || itemType === 'function_call')
  ) {
    const argKey = itemType === 'function_call' ? 'arguments' : 'input'
    const nextPayload = copySmallFields(payload, CODEX_CALL_SKIP)
    if (Object.hasOwn(payload, argKey)) {
      nextPayload[argKey] =
        estimateJsonSize(payload[argKey]) > MAX_COMPACT_FIELD_CHARS
          ? LARGE_OUTPUT_PLACEHOLDER
          : payload[argKey]
    }
    out.payload = nextPayload
    return JSON.stringify(out)
  }

  const nextPayload = copySmallFields(payload, CODEX_PAYLOAD_SKIP)
  if (typeof payload.message === 'string') {
    nextPayload.message = compactTextValue(payload.message)
  } else if (Array.isArray(payload.message)) {
    nextPayload.message = compactContentArray(payload.message, 'codex')
  }
  if (typeof payload.content === 'string') {
    nextPayload.content = compactTextValue(payload.content)
  } else if (Array.isArray(payload.content)) {
    nextPayload.content = compactContentArray(payload.content, 'codex')
  }
  if (typeof payload.text === 'string') {
    nextPayload.text = compactTextValue(payload.text)
  }
  if (Array.isArray(payload.summary)) {
    nextPayload.summary = compactContentArray(payload.summary, 'codex')
  }
  out.payload = nextPayload
  return JSON.stringify(out)
}

function salvageCodexHeadTail(head: string, tail: string): string {
  const top = scanDepthOneObject(head)
  const payloadSlice = top.objectSlices.get('payload') ?? ''
  const payload = payloadSlice ? scanDepthOneObject(payloadSlice) : null
  const rawTopType = top.strings.get('type') ?? matchTailString(tail, 'type')
  const topType =
    rawTopType && CODEX_TOP_TYPES.has(rawTopType) ? rawTopType : 'response_item'
  const timestamp =
    top.strings.get('timestamp') ?? matchTailString(tail, 'timestamp')
  const itemType = payload?.strings.get('type')
  const callId =
    payload?.strings.get('call_id') ?? matchTailString(tail, 'call_id')

  if (
    topType === 'event_msg' &&
    itemType &&
    CODEX_EVENT_MSG_TYPES.has(itemType)
  ) {
    return JSON.stringify({
      type: 'event_msg',
      ...(timestamp ? { timestamp } : {}),
      payload: { type: itemType, message: LARGE_OUTPUT_PLACEHOLDER },
    })
  }

  if (
    itemType === 'custom_tool_call_output' ||
    itemType === 'function_call_output'
  ) {
    const outputIdx = payloadSlice.indexOf('"output"')
    const outputSlice = outputIdx >= 0 ? payloadSlice.slice(outputIdx) : ''
    const outputMatch =
      /"output"\s*:\s*"((?:[^"\\]|\\.){0,4000})/.exec(outputSlice) ??
      /"text"\s*:\s*"((?:[^"\\]|\\.){0,4000})/.exec(outputSlice)
    const prefix = extractCodexFailurePrefix(outputMatch?.[1] ?? '', true)
    return JSON.stringify({
      type: 'response_item',
      ...(timestamp ? { timestamp } : {}),
      payload: {
        type: itemType,
        ...(callId ? { call_id: callId } : {}),
        output: `${prefix}${LARGE_OUTPUT_PLACEHOLDER}`,
      },
    })
  }

  if (itemType === 'custom_tool_call' || itemType === 'function_call') {
    const name = payload?.strings.get('name') ?? 'tool'
    return JSON.stringify({
      type: 'response_item',
      ...(timestamp ? { timestamp } : {}),
      payload: {
        type: itemType,
        name,
        ...(callId ? { call_id: callId } : {}),
        ...(itemType === 'function_call'
          ? { arguments: LARGE_OUTPUT_PLACEHOLDER }
          : { input: LARGE_OUTPUT_PLACEHOLDER }),
      },
    })
  }

  const role = payload?.strings.get('role')
  if (role === 'user' || role === 'assistant') {
    return JSON.stringify({
      type: topType === 'event_msg' ? 'response_item' : topType,
      ...(timestamp ? { timestamp } : {}),
      payload: {
        type: 'message',
        role,
        content: [
          {
            type: role === 'user' ? 'input_text' : 'output_text',
            text: LARGE_OUTPUT_PLACEHOLDER,
          },
        ],
      },
    })
  }
  return ''
}

export const codexCapabilityDriver: EngineCapabilityDriver = {
  id: 'codex',
  transcript: {
    storageKind: 'file',
    rootRelative: '.codex/sessions',
    extensions: ['.jsonl', '.jsonl.zst'],
    supportsZstdFallback: true,
    hasSiblingFullTranscript: false,
    idFromPath: codexIdFromPath,
    buildSessionLabels: (sessionId) => ({
      'vela.session': `codex:id:${sessionId}`,
    }),
  },
  title: {
    cleanUserPrompt: cleanCodexUserPrompt,
    extractFromHead: extractCodexTitleFromHead,
    async resolveTitle({ binding, on, io }) {
      if (binding.kind !== 'file' || !isValidSessionId(binding.sessionId)) {
        return undefined
      }
      if (io.isLocal(on)) {
        const fromIndex = loadLocalCodexIndexTitles(io.homeDir)?.get(
          binding.sessionId,
        )
        if (fromIndex) return fromIndex
      } else if (on !== null) {
        const fromIndex = (await loadRemoteCodexIndexTitles(on, io)).get(
          binding.sessionId,
        )
        if (fromIndex) return fromIndex
      }
      const { head } = await readTranscriptHeadAndTail({
        engine: 'codex',
        filePath: binding.path,
        on,
        io,
        headBytes: TITLE_HEAD_BYTES,
        remoteHeadLines: REMOTE_CODEX_HEAD_LINES,
      })
      return titleFromCodexRollout(head)
    },
  },
  rewind: {
    conversationStrategy: 'file-fork',
    supportsRemoteRewind: true,
    supportsBranchLocal: true,
    supportsBranchRemote: true,
    supportsLocalFileCheckpoints: true,
    supportsClaudeFileHistory: false,
    fileForkKind: 'byte-cut',
    listPointModes: listStandardRewindPointModes,
    buildResumeRef: ({ sessionId }) => ({ sessionId }),
    extractRewindPoints(input) {
      return buildRewindPointsFromMessages(input.messages, (msg) => {
        const loc = input.resolveLocation(msg.id)
        return { ...loc, textTruncated: input.isTruncatedLine(loc.lineNumber) }
      })
    },
    forkLocalFile(input) {
      const { safeSrc, newId, head, spans } = loadByteCutForkHead(
        'codex',
        'Codex',
        input,
      )
      if (spans.length === 0) {
        throw new Error('Codex session has no session_meta header')
      }

      let cut = spans.length
      for (let i = spans.length - 1; i > 0; i--) {
        const line = head.subarray(spans[i]![0], spans[i]![1]).toString('utf8')
        if (isCodexActiveLine(line)) break
        if (line.includes('"task_started"') && CODEX_EVENT_MSG_RE.test(line)) {
          cut = i
          break
        }
      }

      const firstRaw = head
        .subarray(spans[0]![0], spans[0]![1])
        .toString('utf8')
      const firstRec = asRecord(JSON.parse(firstRaw))
      const payload = asRecord(firstRec?.payload)
      if (firstRec?.type !== 'session_meta' || !payload) {
        throw new Error('Codex session has no valid session_meta header')
      }
      payload.id = newId
      if (Object.hasOwn(payload, 'session_id')) {
        payload.session_id = newId
      }

      const rest =
        cut > 1
          ? `${head.subarray(spans[1]![0], spans[cut - 1]![1]).toString('utf8')}\n`
          : ''
      const out = `${JSON.stringify(firstRec)}\n${rest}`

      const { yyyy, mm, dd, stamp } = formatLocalDateSegments(
        input.now ?? new Date(),
      )
      const sessionsToken = `${sep}sessions${sep}`
      const idx = safeSrc.lastIndexOf(sessionsToken)
      const sessionsRoot =
        idx >= 0
          ? safeSrc.slice(0, idx + sessionsToken.length - 1)
          : dirname(safeSrc)
      const dest = join(
        sessionsRoot,
        yyyy,
        mm,
        dd,
        `rollout-${stamp}-${newId}.jsonl`,
      )
      const safeDest = assertUnderAllowedRoot('codex', dest, input.homeDir)
      writeFileAtomicNoFollow(safeDest, Buffer.from(out, 'utf8'))
      return { sessionId: newId, sessionArg: newId, file: safeDest }
    },
  },
  trust: {
    ...CONFIG_WRITE_TRUST_BASE,
    async prepareLocal(ctx, { canonicalTarget, policy }) {
      const codexFile = resolveCodexConfigPath(ctx)
      const { directManaged, parentRepo } = resolveTrustPolicyAccess(policy)
      return withConfigFileLock(codexFile, () => {
        const raw = readRegularUtf8(codexFile)
        if (raw === null) {
          if (!directManaged) return untrustedResult('config_missing')
          const { next } = upsertCodexProjectTrustInToml('', canonicalTarget)
          atomicWritePrivateUtf8(codexFile, next)
          return { trusted: true, mode: 'config_write', extraArgv: [] }
        }
        const allowed =
          directManaged ||
          (parentRepo !== null &&
            isCodexProjectTrustedInToml(
              raw,
              localPathCandidates(parentRepo),
              resolveLocalPathStrict,
            ))
        if (!allowed) return untrustedResult('parent_not_trusted')
        const { next, changed, blocked } = upsertCodexProjectTrustInToml(
          raw,
          canonicalTarget,
        )
        if (blocked) {
          return untrustedResult(
            'config_unparseable_header',
            `Unparseable [projects.*] header in ${codexFile}`,
          )
        }
        if (changed) {
          atomicWritePrivateUtf8(codexFile, next)
        }
        return { trusted: true, mode: 'config_write', extraArgv: [] }
      })
    },
    async revokeLocal(ctx, candidates) {
      const codexFile = resolveCodexConfigPath(ctx)
      await withConfigFileLock(codexFile, () => {
        const raw = readRegularUtf8(codexFile)
        if (!raw) return
        const { next, changed } = removeCodexProjectTrustInToml(
          raw,
          candidates,
          resolveLocalPathStrict,
        )
        if (changed) {
          atomicWritePrivateUtf8(codexFile, next)
        }
      })
    },
  },
  salvage: {
    compactRecord: compactCodexRecord,
    salvageHeadTail: salvageCodexHeadTail,
  },
  subagentActive: {
    createFoldState(): EngineSubagentActiveFoldState {
      return { kind: 'codex', data: createCodexPendingFoldState() }
    },
    foldLine(state, raw, fallbackMs) {
      foldCodexPendingLine(state.data as CodexPendingFoldState, raw, fallbackMs)
    },
    snapshot(state) {
      return snapshotCodexPending(state.data as CodexPendingFoldState)
    },
  },
}
