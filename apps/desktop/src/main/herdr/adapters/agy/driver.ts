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
  buildRewindPointsFromMessages,
  compactTextValue,
  copySmallFields,
  estimateJsonSize,
  expandLeadingTilde,
  isSafeLocalRegularPath,
  LARGE_OUTPUT_PLACEHOLDER,
  localPathCandidates,
  MAX_COMPACT_FIELD_CHARS,
  MAX_COMPACT_TEXT_CHARS,
  parseJsonObjectLines,
  readRegularUtf8,
  resolveLocalPathStrict,
  resolveTrustHome,
  summarizeHeadTitle,
  TITLE_HEAD_BYTES,
  TITLE_REMOTE_HEAD_LINES,
  untrustedResult,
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

function agyIdFromPath(filePath: string): string | null {
  const id = AGY_PATH_RE.exec(filePath.replaceAll('\\', '/'))?.[1]
  return id && isValidSessionId(id) ? id : null
}

/**
 * Unescapes a protobuf text-format string literal, properly decoding multi-byte
 * UTF-8 octal sequences (e.g. `\344\270\255` -> `中`), hex escapes, unicode
 * escapes, and standard C escapes (`\n`, `\"`, `\\`).
 */
export function unescapePbtxtString(raw: string): string {
  if (!raw.includes('\\')) return raw
  const bytes: number[] = []
  const pushUtf8 = (text: string) => {
    for (const byte of Buffer.from(text, 'utf8')) bytes.push(byte)
  }

  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i]!
    if (ch !== '\\' || i + 1 >= raw.length) {
      const code = raw.codePointAt(i)!
      pushUtf8(String.fromCodePoint(code))
      if (code > 0xffff) i++
      continue
    }
    const next = raw[++i]!
    if (next >= '0' && next <= '7') {
      let oct = next
      for (let k = 0; k < 2 && i + 1 < raw.length; k++) {
        const peek = raw[i + 1]!
        if (peek >= '0' && peek <= '7') {
          oct += peek
          i++
        } else {
          break
        }
      }
      bytes.push(Number.parseInt(oct, 8) & 0xff)
      continue
    }
    switch (next) {
      case 'n':
        bytes.push(0x0a)
        break
      case 'r':
        bytes.push(0x0d)
        break
      case 't':
        bytes.push(0x09)
        break
      case 'a':
        bytes.push(0x07)
        break
      case 'b':
        bytes.push(0x08)
        break
      case 'f':
        bytes.push(0x0c)
        break
      case 'v':
        bytes.push(0x0b)
        break
      case '"':
        bytes.push(0x22)
        break
      case "'":
        bytes.push(0x27)
        break
      case '\\':
        bytes.push(0x5c)
        break
      case '?':
        bytes.push(0x3f)
        break
      case 'x':
      case 'X': {
        const hexMatch = /^[0-9a-fA-F]{1,2}/.exec(raw.slice(i + 1))
        if (hexMatch) {
          bytes.push(Number.parseInt(hexMatch[0], 16) & 0xff)
          i += hexMatch[0].length
        } else {
          pushUtf8(next)
        }
        break
      }
      case 'u': {
        const hex = raw.slice(i + 1, i + 5)
        if (/^[0-9a-fA-F]{4}$/.test(hex)) {
          pushUtf8(String.fromCodePoint(Number.parseInt(hex, 16)))
          i += 4
        } else {
          pushUtf8(next)
        }
        break
      }
      case 'U': {
        const hex = raw.slice(i + 1, i + 9)
        const cp = /^[0-9a-fA-F]{8}$/.test(hex) ? Number.parseInt(hex, 16) : -1
        if (cp >= 0 && cp <= 0x10ffff) {
          pushUtf8(String.fromCodePoint(cp))
          i += 8
        } else {
          pushUtf8(next)
        }
        break
      }
      default:
        pushUtf8(next)
        break
    }
  }
  return Buffer.from(bytes).toString('utf8')
}

/** Extracts and normalizes `title: "..."` from an `agy` `.pbtxt` annotation file. */
export function parsePbtxtTitle(text: string): string | undefined {
  const match = PBTXT_TITLE_RE.exec(text)
  if (!match?.[1]) return undefined
  return normalizeSessionTitle(unescapePbtxtString(match[1]))
}

function extractAgyHeadTitle(headText: string): string | undefined {
  for (const rec of parseJsonObjectLines(headText)) {
    if (rec.type === 'USER_INPUT' && typeof rec.content === 'string') {
      const title = summarizeHeadTitle(stripAgyUserEnvelope(rec.content))
      if (title) return title
    }
  }
  return undefined
}

function titleFromAgyTranscript(headText: string | null): string | undefined {
  for (const rec of parseJsonObjectLines(headText)) {
    if (rec.type === 'USER_INPUT' && typeof rec.content === 'string') {
      const norm = normalizeSessionTitle(stripAgyUserEnvelope(rec.content))
      if (norm) return norm
    }
  }
  return undefined
}

function resolveAgySettingsPath(ctx: EngineLocalTrustContext): string {
  return path.join(
    resolveTrustHome(ctx),
    '.gemini',
    'antigravity-cli',
    'settings.json',
  )
}

function isLocalAgyTrusted(
  settingsPath: string,
  parentRepoPath: string,
  home: string,
): boolean {
  const raw = readRegularUtf8(settingsPath)
  if (!raw) return false
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return false
  }
  const parsedObj = asRecord(parsed)
  if (!parsedObj || !Array.isArray(parsedObj.trustedWorkspaces)) return false
  const cands = localPathCandidates(parentRepoPath)
  return parsedObj.trustedWorkspaces.some((entry) => {
    if (typeof entry !== 'string') return false
    const trimmed = entry.trim()
    if (!trimmed) return false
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
  if (
    type === 'USER_INPUT' &&
    content.trimStart().startsWith('<USER_REQUEST>') &&
    content.includes('</USER_REQUEST>') &&
    !compacted.includes('</USER_REQUEST>')
  ) {
    return `${compacted}\n</USER_REQUEST>`
  }
  return compacted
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
    const next: Record<string, unknown> = { name: call.name }
    if (typeof call.id === 'string' && call.id) next.id = call.id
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
  const agyType =
    top.strings.get('type') ?? matchTailString(tail, 'type') ?? 'GENERIC'
  const status =
    top.strings.get('status') ?? matchTailString(tail, 'status') ?? 'DONE'
  const stepIndex =
    top.ints.get('step_index') ?? matchTailInt(tail, 'step_index')
  const toolCallId =
    top.strings.get('tool_call_id') ?? matchTailString(tail, 'tool_call_id')
  const createdAt =
    top.strings.get('created_at') ?? matchTailString(tail, 'created_at')
  const model = top.strings.get('model') ?? matchTailString(tail, 'model')
  const usageFields = extractAgyUsageFields(top, tail)
  const toolCalls =
    agyType === 'PLANNER_RESPONSE'
      ? extractContentToolCalls(top.arraySlices.get('tool_calls') ?? '', null)
      : []
  return JSON.stringify({
    type: agyType,
    status,
    ...usageFields,
    ...(model ? { model } : {}),
    ...(stepIndex !== undefined ? { step_index: stepIndex } : {}),
    ...(toolCallId ? { tool_call_id: toolCallId } : {}),
    ...(createdAt ? { created_at: createdAt } : {}),
    ...(toolCalls.length > 0
      ? {
          tool_calls: toolCalls.map((call) => ({
            ...(call.id ? { id: call.id } : {}),
            name: call.name,
            args: { summary: LARGE_OUTPUT_PLACEHOLDER },
          })),
        }
      : {}),
    content: LARGE_OUTPUT_PLACEHOLDER,
  })
}

export const agyCapabilityDriver: EngineCapabilityDriver = {
  id: 'agy',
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
    extractFromHead: extractAgyHeadTitle,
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
          if (pbtxt) {
            const fromPbtxt = parsePbtxtTitle(pbtxt)
            if (fromPbtxt) return fromPbtxt
          }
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
      return titleFromAgyTranscript(head)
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
    extractRewindPoints(input) {
      return buildRewindPointsFromMessages(input.messages, (msg) => {
        const loc = input.resolveLocation(msg.id)
        return { ...loc, textTruncated: input.isTruncatedLine(loc.lineNumber) }
      })
    },
  },
  trust: {
    mode: 'cli_flag',
    needsRemoteWriteLock: false,
    revokesOnWorktreeRemove: false,
    buildCliTrustFlags: (canonicalTarget) => [
      '--settings',
      JSON.stringify({ trustedWorkspaces: [canonicalTarget] }),
    ],
    applyTrustArgv: applyAgySettingsTrustArgv,
    async prepareLocal(ctx, { canonicalTarget, policy }) {
      const home = resolveTrustHome(ctx)
      const directVelaDir = policy.kind === 'vela_owned_project_dir'
      const parentRepo =
        policy.kind === 'inherit' ? policy.parentRepoPath : null
      const allowed =
        directVelaDir ||
        (parentRepo !== null &&
          isLocalAgyTrusted(resolveAgySettingsPath(ctx), parentRepo, home))
      if (!allowed) return untrustedResult('parent_not_trusted')
      return {
        trusted: true,
        mode: 'cli_flag',
        extraArgv: [
          '--settings',
          JSON.stringify({ trustedWorkspaces: [canonicalTarget] }),
        ],
      }
    },
  },
  salvage: {
    compactRecord: compactAgyRecord,
    salvageHeadTail: salvageAgyHeadTail,
  },
  subagentActive: {
    createFoldState(): EngineSubagentActiveFoldState {
      return { kind: 'agy', data: createAgyPendingFoldState() }
    },
    foldLine(state, raw, fallbackMs) {
      foldAgyPendingLine(state.data as AgyPendingFoldState, raw, fallbackMs)
    },
    snapshot(state) {
      return snapshotAgyPending(state.data as AgyPendingFoldState)
    },
  },
}
