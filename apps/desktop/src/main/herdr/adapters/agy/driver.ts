/**
 * Antigravity (`agy`) capability driver manifest: transcript discovery, `.pbtxt`
 * annotation & `<USER_REQUEST>` title extraction, native TUI rewind mode matrix,
 * `--settings` managed trust, oversized-line salvage, and background subagent scanning.
 */

import path, { resolve } from 'node:path'
import { stripAgyUserEnvelope } from '../../parsers/agy.ts'
import {
  asRecord,
  isValidSessionId,
  normalizeSessionTitle,
} from '../../parsers/normalize.ts'
import { readLocalBoundedNoFollow } from '../../safe-fs.ts'
import {
  type AgyPendingFoldState,
  createAgyPendingFoldState,
  foldAgyPendingLine,
  snapshotAgyPending,
} from '../../subagent-active-extra-parsers.ts'
import {
  extractAgyUsageFields,
  extractContentToolCalls,
  matchTailInt,
  matchTailString,
  scanDepthOneObject,
} from '../../transcript-byte-scan.ts'
import { readTranscriptHeadAndTail } from '../../transcript-store/io.ts'
import { applyAgySettingsTrustArgv } from '../../worktree-trust-toml.ts'
import {
  compactTextValue,
  copySmallFields,
  estimateJsonSize,
  expandLeadingTilde,
  extractStandardRewindPoints,
  formatSalvagedToolCalls,
  isSafeLocalRegularPath,
  LARGE_OUTPUT_PLACEHOLDER,
  localPathCandidates,
  MAX_COMPACT_FIELD_CHARS,
  MAX_COMPACT_TEXT_CHARS,
  makeCliFlagTrustDriver,
  parseJsonObjectLines,
  readJsonObjectFile,
  resolveLocalPathStrict,
  resolveTrustHome,
  summarizeHeadTitle,
  TITLE_HEAD_BYTES,
  TITLE_REMOTE_HEAD_LINES,
} from '../engine-driver-helpers.ts'
import type {
  EngineCapabilityDriver,
  EngineLocalTrustContext,
  EngineSubagentActiveFoldState,
} from '../engine-driver-types.ts'

const AGY_PATH_RE =
  /\/brain\/([^/]+)\/\.system_generated\/logs\/transcript(?:_full)?\.jsonl$/
const PBTXT_TITLE_RE = /(?:^|\r?\n)\s*title\s*:\s*"((?:[^"\\]|\\.)*)"/
const AGY_TOP_SKIP = new Set(['content', 'thinking', 'tool_calls'])
const PBTXT_SINGLE_ESCAPES: Readonly<Record<string, number>> = {
  n: 0x0a,
  r: 0x0d,
  t: 0x09,
  a: 0x07,
  b: 0x08,
  f: 0x0c,
  v: 0x0b,
  '"': 0x22,
  "'": 0x27,
  '\\': 0x5c,
  '?': 0x3f,
}

function agyIdFromPath(filePath: string): string | null {
  const id = AGY_PATH_RE.exec(filePath.replaceAll('\\', '/'))?.[1]
  return id && isValidSessionId(id) ? id : null
}

/**
 * Unescapes a protobuf text-format string literal, decoding multi-byte UTF-8
 * octal sequences, hex escapes, unicode escapes, and standard C escapes.
 */
export function unescapePbtxtString(raw: string): string {
  if (!raw.includes('\\')) return raw
  const bytes: number[] = []
  const pushUtf8 = (text: string) => {
    for (const byte of Buffer.from(text, 'utf8')) bytes.push(byte)
  }

  for (let i = 0; i < raw.length; i++) {
    if (raw[i] !== '\\' || i + 1 >= raw.length) {
      const code = raw.codePointAt(i)!
      pushUtf8(String.fromCodePoint(code))
      if (code > 0xffff) i++
      continue
    }
    const next = raw[++i]!
    if (next >= '0' && next <= '7') {
      const oct = /^[0-7]{1,2}/.exec(raw.slice(i + 1))?.[0] ?? ''
      i += oct.length
      bytes.push(Number.parseInt(next + oct, 8) & 0xff)
    } else if (PBTXT_SINGLE_ESCAPES[next] !== undefined) {
      bytes.push(PBTXT_SINGLE_ESCAPES[next]!)
    } else if (next === 'x' || next === 'X') {
      const hex = /^[0-9a-fA-F]{1,2}/.exec(raw.slice(i + 1))?.[0]
      if (hex) {
        bytes.push(Number.parseInt(hex, 16) & 0xff)
        i += hex.length
      } else {
        pushUtf8(next)
      }
    } else if (next === 'u' || next === 'U') {
      const len = next === 'u' ? 4 : 8
      const hex = raw.slice(i + 1, i + 1 + len)
      const cp =
        hex.length === len && /^[0-9a-fA-F]+$/.test(hex)
          ? Number.parseInt(hex, 16)
          : -1
      if (cp >= 0 && cp <= 0x10ffff) {
        pushUtf8(String.fromCodePoint(cp))
        i += len
      } else {
        pushUtf8(next)
      }
    } else {
      pushUtf8(next)
    }
  }
  return Buffer.from(bytes).toString('utf8')
}

/** Extracts and normalizes `title: "..."` from an `agy` `.pbtxt` annotation file. */
export function parsePbtxtTitle(text: string): string | undefined {
  const match = PBTXT_TITLE_RE.exec(text)
  return match?.[1]
    ? normalizeSessionTitle(unescapePbtxtString(match[1]))
    : undefined
}

function extractAgyUserTitle(
  headText: string | null,
  format: (text: string) => string | undefined,
): string | undefined {
  for (const rec of parseJsonObjectLines(headText)) {
    if (rec.type === 'USER_INPUT' && typeof rec.content === 'string') {
      const title = format(stripAgyUserEnvelope(rec.content))
      if (title) return title
    }
  }
  return undefined
}

function isLocalAgyTrusted(
  ctx: EngineLocalTrustContext,
  parentRepoPath: string,
  home: string,
): boolean {
  const settingsPath = path.join(
    resolveTrustHome(ctx),
    '.gemini',
    'antigravity-cli',
    'settings.json',
  )
  const parsedObj = readJsonObjectFile(settingsPath)
  if (!parsedObj || !Array.isArray(parsedObj.trustedWorkspaces)) return false
  const cands = localPathCandidates(parentRepoPath)
  return parsedObj.trustedWorkspaces.some((entry) => {
    if (typeof entry !== 'string' || !entry.trim()) return false
    const trimmed = entry.trim()
    const expanded = expandLeadingTilde(trimmed, home)
    const canonical = resolveLocalPathStrict(expanded)
    return (
      cands.has(trimmed) ||
      cands.has(expanded) ||
      (canonical !== null && cands.has(canonical))
    )
  })
}

function compactAgyContent(type: unknown, content: string): string {
  if (content.length <= MAX_COMPACT_TEXT_CHARS) return content
  if (type === 'GENERIC') return LARGE_OUTPUT_PLACEHOLDER
  const compacted = compactTextValue(content)
  return type === 'USER_INPUT' &&
    content.trimStart().startsWith('<USER_REQUEST>') &&
    content.includes('</USER_REQUEST>') &&
    !compacted.includes('</USER_REQUEST>')
    ? `${compacted}\n</USER_REQUEST>`
    : compacted
}

function compactAgyToolCalls(calls: unknown[]): unknown[] {
  const out: unknown[] = []
  for (const item of calls) {
    const call = asRecord(item)
    if (!call || typeof call.name !== 'string' || !call.name) continue
    if (estimateJsonSize(call) <= MAX_COMPACT_FIELD_CHARS) {
      out.push(call)
      continue
    }
    const next: Record<string, unknown> = {
      name: call.name,
      ...(typeof call.id === 'string' && call.id ? { id: call.id } : {}),
    }
    const argKey = Object.hasOwn(call, 'args')
      ? 'args'
      : Object.hasOwn(call, 'arguments')
        ? 'arguments'
        : null
    if (argKey) {
      next[argKey] =
        estimateJsonSize(call[argKey]) > MAX_COMPACT_FIELD_CHARS
          ? { summary: LARGE_OUTPUT_PLACEHOLDER }
          : call[argKey]
    }
    out.push(next)
  }
  return out
}

function compactAgyRecord(rec: Record<string, unknown>): string {
  const out = copySmallFields(rec, AGY_TOP_SKIP)
  if (typeof rec.content === 'string') {
    out.content = compactAgyContent(rec.type, rec.content)
  }
  if (typeof rec.thinking === 'string') {
    out.thinking = compactTextValue(rec.thinking)
  }
  if (Array.isArray(rec.tool_calls)) {
    out.tool_calls =
      estimateJsonSize(rec.tool_calls) > MAX_COMPACT_FIELD_CHARS
        ? compactAgyToolCalls(rec.tool_calls)
        : rec.tool_calls
  }
  return JSON.stringify(out)
}

function salvageAgyHeadTail(head: string, tail: string): string {
  const top = scanDepthOneObject(head)
  const pickStr = (k: string) => top.strings.get(k) ?? matchTailString(tail, k)
  const agyType = pickStr('type') ?? 'GENERIC'
  const stepIndex =
    top.ints.get('step_index') ?? matchTailInt(tail, 'step_index')
  const toolCallId = pickStr('tool_call_id')
  const createdAt = pickStr('created_at')
  const model = pickStr('model')
  const toolCalls =
    agyType === 'PLANNER_RESPONSE'
      ? extractContentToolCalls(top.arraySlices.get('tool_calls') ?? '', null)
      : []
  return JSON.stringify({
    type: agyType,
    status: pickStr('status') ?? 'DONE',
    ...extractAgyUsageFields(top, tail),
    ...(model ? { model } : {}),
    ...(stepIndex !== undefined ? { step_index: stepIndex } : {}),
    ...(toolCallId ? { tool_call_id: toolCallId } : {}),
    ...(createdAt ? { created_at: createdAt } : {}),
    ...(toolCalls.length > 0
      ? { tool_calls: formatSalvagedToolCalls(toolCalls, null, 'args') }
      : {}),
    content: LARGE_OUTPUT_PLACEHOLDER,
  })
}

export const agyCapabilityDriver: EngineCapabilityDriver = {
  id: 'agy',
  cli: {
    supportsAddDir: true,
    addDirFlag: '--add-dir',
    modelFlag: '--model',
    effortFlag: '--effort',
    configEnvVar: 'ANTIGRAVITY_APP_DATA_DIR',
    interactivePromptFlag: '--prompt-interactive',
    mountSessionBundleDir: true,
    needsLocalTurnStateForRemoteBundle: true,
  },
  permission: {
    supported: true,
    defaultTier: 'ask',
    sourceOrder: ['argv', 'transcript', 'label'],
    bareArgvImpliesAsk: true,
    stopOnFirstArgvMatch: true,
    bypassFlags: new Set(['--dangerously-skip-permissions']),
    valueFlags: [{ flags: ['--mode'], bypassValues: new Set(['auto']) }],
    transcriptModes: {
      bypass: new Set(['auto', 'bypass']),
      ask: new Set(['default', 'plan', 'accept-edits']),
    },
  },
  transcript: {
    storageKind: 'file',
    rootRelative: '.gemini/antigravity-cli/brain',
    extensions: ['.jsonl'],
    supportsZstdFallback: false,
    hasSiblingFullTranscript: true,
    idFromPath: agyIdFromPath,
    buildSessionLabels: (sessionId) => ({
      'vela.session': `agy:id:${sessionId}`,
    }),
  },
  title: {
    cleanUserPrompt(rawText) {
      const stripped = stripAgyUserEnvelope(rawText).trim()
      return stripped ? { prompt: stripped } : {}
    },
    extractFromHead: (head) => extractAgyUserTitle(head, summarizeHeadTitle),
    async resolveTitle({ binding, on, io }) {
      if (binding.kind !== 'file' || !isValidSessionId(binding.sessionId)) {
        return undefined
      }
      if (io.isLocal(on)) {
        const baseDir = io.agyDataDir
          ? resolve(io.agyDataDir)
          : resolve(io.homeDir, '.gemini', 'antigravity-cli')
        const annotationsDir = resolve(baseDir, 'annotations')
        const pbtxtPath = resolve(annotationsDir, `${binding.sessionId}.pbtxt`)
        if (isSafeLocalRegularPath(annotationsDir, pbtxtPath)) {
          const pbtxt = readLocalBoundedNoFollow(pbtxtPath, TITLE_HEAD_BYTES, {
            fromTail: false,
            emptyAsNull: true,
          })
          const fromPbtxt = pbtxt ? parsePbtxtTitle(pbtxt) : undefined
          if (fromPbtxt) return fromPbtxt
        }
      } else {
        const pbtxtRes = await io
          .readLines({
            on,
            path: `.gemini/antigravity-cli/annotations/${binding.sessionId}.pbtxt`,
            offset: 1,
            limit: 20,
          })
          .catch(() => null)
        if (pbtxtRes && pbtxtRes.last >= pbtxtRes.first) {
          const fromPbtxt = parsePbtxtTitle(pbtxtRes.text)
          if (fromPbtxt) return fromPbtxt
        }
      }
      const { head } = await readTranscriptHeadAndTail({
        engine: 'agy',
        filePath: binding.path,
        on,
        io,
        headBytes: TITLE_HEAD_BYTES,
        remoteHeadLines: TITLE_REMOTE_HEAD_LINES,
      })
      return extractAgyUserTitle(head, normalizeSessionTitle)
    },
  },
  rewind: {
    conversationStrategy: 'tui-native',
    supportsRemoteRewind: true,
    supportsBranchLocal: false,
    supportsBranchRemote: false,
    supportsLocalFileCheckpoints: false,
    supportsClaudeFileHistory: false,
    fileForkKind: 'none',
    listPointModes: ({ canCode }) => [
      'both',
      'conversation',
      ...(canCode ? (['code'] as const) : []),
    ],
    buildResumeRef: ({ sessionId }) => ({ sessionId }),
    extractRewindPoints: extractStandardRewindPoints,
  },
  trust: makeCliFlagTrustDriver({
    buildCliTrustFlags: (canonicalTarget) => [
      '--settings',
      JSON.stringify({ trustedWorkspaces: [canonicalTarget] }),
    ],
    applyTrustArgv: applyAgySettingsTrustArgv,
    isParentTrusted: isLocalAgyTrusted,
  }),
  salvage: {
    compactRecord: compactAgyRecord,
    salvageHeadTail: salvageAgyHeadTail,
  },
  subagentActive: {
    createFoldState: (): EngineSubagentActiveFoldState => ({
      kind: 'agy',
      data: createAgyPendingFoldState(),
    }),
    foldLine: (state, raw, fallbackMs) =>
      foldAgyPendingLine(state.data as AgyPendingFoldState, raw, fallbackMs),
    snapshot: (state) => snapshotAgyPending(state.data as AgyPendingFoldState),
  },
}
