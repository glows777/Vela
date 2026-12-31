/**
 * Claude Code (`claude`) capability driver manifest: transcript discovery,
 * title extraction, JSONL fork/rewind, managed trust, oversized-line salvage,
 * and active background subagent/teammate fold scanning.
 */

import path, { dirname, join } from 'node:path'
import {
  asRecord,
  assertUnderAllowedRoot,
  extractTextContent,
  isValidSessionId,
  normalizeSessionTitle,
} from '../../parsers/normalize.ts'
import {
  extractAssistantUsageMeta,
  extractContentToolCalls,
  extractContentToolResults,
  extractTailObjectKeyStrings,
  matchTailBool,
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
  buildRewindPointsFromMessages,
  CONFIG_WRITE_TRUST_BASE,
  compactContentArray,
  compactTextValue,
  copySmallFields,
  LARGE_OUTPUT_PLACEHOLDER,
  listStandardRewindPointModes,
  loadByteCutForkHead,
  localPathCandidates,
  oneLineTitle,
  parseJsonObjectLines,
  readRegularUtf8,
  resolveLocalPathStrict,
  resolveTrustEnv,
  resolveTrustHome,
  resolveTrustPolicyAccess,
  summarizeHeadTitle,
  TITLE_HEAD_BYTES,
  TITLE_REMOTE_HEAD_LINES,
  TITLE_REMOTE_TAIL_LINES,
  TITLE_TAIL_BYTES,
  untrustedResult,
  withConfigFileLock,
} from '../engine-driver-helpers.ts'
import type {
  EngineCapabilityDriver,
  EngineLocalTrustContext,
  EnginePastHeadResult,
  EngineSubagentActiveFoldState,
} from '../engine-driver-types.ts'
import {
  type ClaudePendingFoldData,
  createClaudePendingFoldData,
  foldClaudePendingLine,
  snapshotClaudePending,
} from './subagent-fold.ts'

const CLAUDE_IMAGE_TAG_RE = /\[Image #\d+\]/g
const CLAUDE_ENTRYPOINT_RE = /"entrypoint"\s*:\s*"([^"]*)"/
const CLAUDE_CUT_TEXT_RE = /"text"\s*:\s*("(?:[^"\\]|\\[^\n\r\u2028\u2029])*")/
const CLAUDE_CUT_CWD_RE = /"cwd"\s*:\s*("(?:[^"\\]|\\[^\n\r\u2028\u2029])*")/

const CLAUDE_TOP_SKIP = new Set(['message'])
const CLAUDE_MSG_SKIP = new Set(['content'])
const CLAUDE_ENTRY_TYPES = new Set([
  'user',
  'assistant',
  'system',
  'progress',
  'summary',
])
const CLAUDE_TOOL_CALL_TYPES = new Set(['tool_use'])

function claudeIdFromPath(filePath: string): string | null {
  if (!isTranscriptFilePath(filePath)) return null
  const stem = transcriptFileStem(filePath)
  return stem && isValidSessionId(stem) ? stem : null
}

function cleanClaudePrompt(rawText: string): { prompt?: string } {
  const cleaned = rawText.replace(CLAUDE_IMAGE_TAG_RE, '').trim()
  if (!cleaned || cleaned.startsWith('<')) return {}
  return { prompt: cleaned }
}

function extractClaudeHeadTitle(headText: string): string | undefined {
  for (const rec of parseJsonObjectLines(headText)) {
    if (rec.type === 'summary' && typeof rec.summary === 'string') {
      const title = summarizeHeadTitle(rec.summary)
      if (title) return title
    }
    if (rec.type === 'user') {
      const text = extractTextContent(asRecord(rec.message)?.content)
      const title = text ? summarizeHeadTitle(text) : undefined
      if (title) return title
    }
  }
  return undefined
}

function titleFromClaudeChunks(
  headText: string | null,
  tailText: string | null,
): string | undefined {
  let customTitle: string | undefined
  let summary: string | undefined
  let firstUser: string | undefined
  const scan = (text: string | null, allowFirstUser: boolean) => {
    for (const rec of parseJsonObjectLines(text)) {
      if (rec.type === 'custom-title' && typeof rec.customTitle === 'string') {
        const norm = normalizeSessionTitle(rec.customTitle)
        if (norm) customTitle = norm
      } else if (rec.type === 'summary' && typeof rec.summary === 'string') {
        const norm = normalizeSessionTitle(rec.summary)
        if (norm) summary = norm
      } else if (
        allowFirstUser &&
        !firstUser &&
        rec.type === 'user' &&
        rec.isMeta !== true
      ) {
        const norm = normalizeSessionTitle(
          extractTextContent(asRecord(rec.message)?.content),
        )
        if (norm) firstUser = norm
      }
    }
  }
  scan(headText, true)
  if (tailText) scan(tailText, !firstUser)
  return customTitle ?? summary ?? firstUser
}

function claudePastUserText(rec: Record<string, unknown>): string | null {
  if (rec.type !== 'user' || rec.isMeta || rec.isSidechain) return null
  const msg = asRecord(rec.message)
  const content = msg?.content
  let text = ''
  if (typeof content === 'string') {
    text = content
  } else if (Array.isArray(content)) {
    for (const part of content) {
      const p = asRecord(part)
      if (!p) continue
      if (p.type === 'tool_result') return null
      if (p.type === 'text' && typeof p.text === 'string') {
        text += `${p.text} `
      }
    }
  }
  return cleanClaudePrompt(text).prompt ?? null
}

function parseClaudePastHead(headText: string): EnginePastHeadResult | null {
  const ep = CLAUDE_ENTRYPOINT_RE.exec(headText)
  if (ep?.[1]?.startsWith('sdk-')) return null

  let customTitle = ''
  let summary = ''
  let ask = ''
  let cwd = ''

  for (const line of headText.split('\n')) {
    if (!line.startsWith('{')) continue
    let parsed: unknown
    try {
      parsed = JSON.parse(line)
    } catch {
      if (!cwd) {
        const cutCwd = CLAUDE_CUT_CWD_RE.exec(line)
        if (cutCwd?.[1]) {
          try {
            const decCwd = JSON.parse(cutCwd[1])
            if (typeof decCwd === 'string' && decCwd.trim()) {
              cwd = decCwd.trim()
            }
          } catch {
            // Ignore undecodable truncated cwd fragment.
          }
        }
      }
      if (
        !ask &&
        line.includes('"type":"user"') &&
        !line.includes('"isMeta":true') &&
        !line.includes('"tool_result"')
      ) {
        const cut = CLAUDE_CUT_TEXT_RE.exec(line)
        if (cut?.[1]) {
          try {
            const decoded = JSON.parse(cut[1])
            if (typeof decoded === 'string') {
              const cleaned = cleanClaudePrompt(decoded).prompt
              if (cleaned) ask = cleaned
            }
          } catch {
            // Ignore undecodable truncated fragment.
          }
        }
      }
      continue
    }
    const rec = asRecord(parsed)
    if (!rec) continue
    if (!cwd && typeof rec.cwd === 'string' && rec.cwd.trim()) {
      cwd = rec.cwd.trim()
    }
    if (rec.type === 'custom-title' && typeof rec.customTitle === 'string') {
      const t = rec.customTitle.trim()
      if (t) customTitle = t
    } else if (
      rec.type === 'summary' &&
      typeof rec.summary === 'string' &&
      !summary
    ) {
      const s = rec.summary.trim()
      if (s) summary = s
    } else if (!ask) {
      const userPrompt = claudePastUserText(rec)
      if (userPrompt) ask = userPrompt
    }
  }

  if (!ask) return null
  const finalTitle = oneLineTitle(customTitle || summary || ask)
  const finalAsk = oneLineTitle(ask)
  if (!finalTitle) return null
  return { title: finalTitle, ask: finalAsk, ...(cwd ? { cwd } : {}) }
}

function resolveClaudeConfigPath(ctx: EngineLocalTrustContext): string {
  const env = resolveTrustEnv(ctx)
  const cfgDir = env.CLAUDE_CONFIG_DIR?.trim()
  return cfgDir
    ? path.join(path.resolve(cfgDir), '.claude.json')
    : path.join(resolveTrustHome(ctx), '.claude.json')
}

function isLocalClaudeTrusted(
  projects: Record<string, unknown>,
  parentRepoPath: string,
): boolean {
  const cands = localPathCandidates(parentRepoPath)
  for (const key of cands) {
    const entry = asRecord(projects[key])
    if (entry?.hasTrustDialogAccepted === true) return true
  }
  for (const [key, value] of Object.entries(projects)) {
    if (asRecord(value)?.hasTrustDialogAccepted !== true) continue
    if (!path.isAbsolute(key)) continue
    const canonical = resolveLocalPathStrict(key)
    if (canonical !== null && cands.has(canonical)) return true
  }
  return false
}

function compactClaudeRecord(rec: Record<string, unknown>): string {
  const out = copySmallFields(rec, CLAUDE_TOP_SKIP)
  const msg = asRecord(rec.message)
  if (!msg) return JSON.stringify(out)
  const nextMsg = copySmallFields(msg, CLAUDE_MSG_SKIP)
  if (typeof msg.content === 'string') {
    nextMsg.content = compactTextValue(msg.content)
  } else if (Array.isArray(msg.content)) {
    nextMsg.content = compactContentArray(msg.content, 'claude')
  }
  out.message = nextMsg
  return JSON.stringify(out)
}

function salvageClaudeHeadTail(head: string, tail: string): string {
  const top = scanDepthOneObject(head)
  const tailStrings = extractTailObjectKeyStrings(
    tail,
    new Set([
      'type',
      'uuid',
      'parentUuid',
      'timestamp',
      'effort',
      'permissionMode',
    ]),
  )
  const rawHeadType = top.strings.get('type')
  const rawTailType = tailStrings.get('type')
  const type =
    (rawHeadType && CLAUDE_ENTRY_TYPES.has(rawHeadType)
      ? rawHeadType
      : undefined) ??
    (rawTailType && CLAUDE_ENTRY_TYPES.has(rawTailType)
      ? rawTailType
      : undefined)
  const isSidechain =
    top.bools.get('isSidechain') ?? matchTailBool(tail, 'isSidechain')
  if (isSidechain === true) return ''

  const uuid = top.strings.get('uuid') ?? tailStrings.get('uuid')
  const parentUuid =
    top.strings.get('parentUuid') ?? tailStrings.get('parentUuid')
  const hasParentNull =
    top.nulls.has('parentUuid') || /"parentUuid"\s*:\s*null\b/.test(tail)
  const timestamp = top.strings.get('timestamp') ?? tailStrings.get('timestamp')
  const msgSlice = top.objectSlices.get('message') ?? ''
  const msg = msgSlice ? scanDepthOneObject(msgSlice) : null
  const msgId = msg?.strings.get('id')
  const msgRole = msg?.strings.get('role')
  const contentSlice = msg?.arraySlices.get('content') ?? ''
  const extractedResults =
    msgRole !== 'assistant'
      ? extractContentToolResults(contentSlice, tail, LARGE_OUTPUT_PLACEHOLDER)
      : []
  const fallbackToolResultMatch =
    extractedResults.length === 0 &&
    msgRole !== 'assistant' &&
    /"type"\s*:\s*"tool_result"/.test(msgSlice)
  const fallbackToolUseId = fallbackToolResultMatch
    ? matchTailString(msgSlice, 'tool_use_id')
    : undefined
  const toolResults =
    extractedResults.length > 0
      ? extractedResults
      : fallbackToolUseId
        ? [
            {
              toolUseId: fallbackToolUseId,
              ...((matchTailBool(msgSlice, 'is_error') ??
              matchTailBool(tail, 'is_error'))
                ? { isError: true }
                : {}),
              content: LARGE_OUTPUT_PLACEHOLDER,
            },
          ]
        : []
  const toolCalls =
    toolResults.length > 0
      ? []
      : extractContentToolCalls(contentSlice, CLAUDE_TOOL_CALL_TYPES)

  if (!type && !uuid && toolResults.length === 0 && toolCalls.length === 0) {
    return ''
  }
  const resolvedType =
    type ??
    (toolResults.length > 0
      ? 'user'
      : toolCalls.length > 0 || msgRole === 'assistant'
        ? 'assistant'
        : 'user')
  const effort = top.strings.get('effort') ?? tailStrings.get('effort')
  const permissionMode =
    top.strings.get('permissionMode') ?? tailStrings.get('permissionMode')
  const baseFields = {
    type: resolvedType,
    ...(uuid ? { uuid } : {}),
    ...(parentUuid
      ? { parentUuid }
      : hasParentNull
        ? { parentUuid: null }
        : {}),
    ...(timestamp ? { timestamp } : {}),
    ...(effort ? { effort } : {}),
    ...(permissionMode ? { permissionMode } : {}),
  }
  if (
    toolResults.length === 0 &&
    toolCalls.length === 0 &&
    resolvedType !== 'user' &&
    resolvedType !== 'assistant'
  ) {
    return JSON.stringify(baseFields)
  }
  const msgMeta =
    resolvedType === 'assistant' ? extractAssistantUsageMeta(msg, tail) : {}
  const content =
    toolResults.length > 0
      ? toolResults.map((res) => ({
          type: 'tool_result',
          tool_use_id: res.toolUseId,
          ...(res.isError ? { is_error: true } : {}),
          content: res.content,
        }))
      : [
          { type: 'text', text: LARGE_OUTPUT_PLACEHOLDER },
          ...toolCalls.map((call) => ({
            type: 'tool_use',
            ...(call.id ? { id: call.id } : {}),
            name: call.name,
            input: { summary: LARGE_OUTPUT_PLACEHOLDER },
          })),
        ]
  return JSON.stringify({
    ...baseFields,
    message: {
      ...(msgId ? { id: msgId } : {}),
      ...msgMeta,
      role: resolvedType === 'user' ? 'user' : 'assistant',
      content,
    },
  })
}

export const claudeCapabilityDriver: EngineCapabilityDriver = {
  id: 'claude',
  transcript: {
    storageKind: 'file',
    rootRelative: '.claude/projects',
    extensions: ['.jsonl'],
    supportsZstdFallback: false,
    hasSiblingFullTranscript: false,
    idFromPath: claudeIdFromPath,
    buildSessionLabels: (sessionId) => ({
      'vela.session': `claude:id:${sessionId}`,
    }),
  },
  title: {
    cleanUserPrompt: cleanClaudePrompt,
    extractFromHead: extractClaudeHeadTitle,
    parsePastHead: parseClaudePastHead,
    async resolveTitle({ binding, on, io }) {
      if (binding.kind !== 'file') return undefined
      const { head, tail } = await readTranscriptHeadAndTail({
        engine: 'claude',
        filePath: binding.path,
        on,
        io,
        headBytes: TITLE_HEAD_BYTES,
        tailBytes: TITLE_TAIL_BYTES,
        remoteHeadLines: TITLE_REMOTE_HEAD_LINES,
        remoteTailLines: TITLE_REMOTE_TAIL_LINES,
      })
      return titleFromClaudeChunks(head, tail)
    },
  },
  rewind: {
    conversationStrategy: 'file-fork',
    supportsRemoteRewind: true,
    supportsBranchLocal: true,
    supportsBranchRemote: true,
    supportsLocalFileCheckpoints: true,
    supportsClaudeFileHistory: true,
    fileForkKind: 'byte-cut',
    listPointModes: listStandardRewindPointModes,
    buildResumeRef: ({ sessionId }) => ({ sessionId }),
    extractRewindPoints(input) {
      const uuidByLine = new Map<number, string>()
      for (const line of input.indexedLines) {
        const trimmed = line.text.trim()
        if (!trimmed?.includes('"uuid"')) continue
        try {
          const rec = asRecord(JSON.parse(trimmed))
          if (typeof rec?.uuid === 'string' && rec.uuid) {
            uuidByLine.set(line.lineNumber, rec.uuid)
          }
        } catch {
          // Skip invalid JSON line.
        }
      }
      return buildRewindPointsFromMessages(input.messages, (msg) => {
        const { lineNumber, byteOffset } = input.resolveLocation(msg.id)
        return {
          lineNumber,
          byteOffset,
          entryId: lineNumber > 0 ? uuidByLine.get(lineNumber) : undefined,
          textTruncated: input.isTruncatedLine(lineNumber),
        }
      })
    },
    forkLocalFile(input) {
      const { safeSrc, newId, head, spans } = loadByteCutForkHead(
        'claude',
        'Claude',
        input,
      )
      let cut = spans.length
      while (cut > 0) {
        const [start, end] = spans[cut - 1]!
        const text = head.subarray(start, end).toString('utf8').trim()
        let parsed: unknown
        try {
          parsed = JSON.parse(text)
        } catch {
          break
        }
        const rec = asRecord(parsed)
        const type = typeof rec?.type === 'string' ? rec.type : ''
        if (
          type === 'file-history-snapshot' ||
          type === 'queue-operation' ||
          type.startsWith('api-request')
        ) {
          cut--
          continue
        }
        break
      }

      const outLines: string[] = []
      for (let i = 0; i < cut; i++) {
        const [start, end] = spans[i]!
        const rawLine = head.subarray(start, end).toString('utf8')
        const trimmed = rawLine.trim()
        if (!trimmed) continue
        try {
          const parsed = JSON.parse(trimmed)
          const rec = asRecord(parsed)
          if (rec && typeof rec.sessionId === 'string') {
            rec.sessionId = newId
            outLines.push(JSON.stringify(rec))
            continue
          }
        } catch {
          // Keep non-JSON line verbatim.
        }
        outLines.push(rawLine)
      }
      const rewritten = outLines.length > 0 ? `${outLines.join('\n')}\n` : ''
      const dest = join(dirname(safeSrc), `${newId}.jsonl`)
      const safeDest = assertUnderAllowedRoot('claude', dest, input.homeDir)
      writeFileAtomicNoFollow(safeDest, Buffer.from(rewritten, 'utf8'))
      return { sessionId: newId, sessionArg: newId, file: safeDest }
    },
  },
  trust: {
    ...CONFIG_WRITE_TRUST_BASE,
    async prepareLocal(ctx, { canonicalTarget, policy }) {
      const claudeFile = resolveClaudeConfigPath(ctx)
      const { directManaged, parentRepo } = resolveTrustPolicyAccess(policy)
      return withConfigFileLock(claudeFile, () => {
        const raw = readRegularUtf8(claudeFile)
        if (!raw) return untrustedResult('config_missing')
        let parsed: unknown
        try {
          parsed = JSON.parse(raw)
        } catch {
          return untrustedResult('config_invalid')
        }
        const parsedObj = asRecord(parsed)
        if (!parsedObj) return untrustedResult('config_invalid')
        const projects = asRecord(parsedObj.projects)
          ? { ...(parsedObj.projects as Record<string, unknown>) }
          : {}
        const allowed =
          directManaged ||
          (parentRepo !== null && isLocalClaudeTrusted(projects, parentRepo))
        if (!allowed) return untrustedResult('parent_not_trusted')
        const existing = asRecord(projects[canonicalTarget])
        if (existing?.hasTrustDialogAccepted !== true) {
          projects[canonicalTarget] = {
            ...(existing ?? {}),
            hasTrustDialogAccepted: true,
          }
          atomicWritePrivateUtf8(
            claudeFile,
            `${JSON.stringify({ ...parsedObj, projects }, null, 2)}\n`,
          )
        }
        return { trusted: true, mode: 'config_write', extraArgv: [] }
      })
    },
    async revokeLocal(ctx, candidates) {
      const claudeFile = resolveClaudeConfigPath(ctx)
      await withConfigFileLock(claudeFile, () => {
        const raw = readRegularUtf8(claudeFile)
        if (!raw) return
        let parsed: unknown
        try {
          parsed = JSON.parse(raw)
        } catch {
          return
        }
        const parsedObj = asRecord(parsed)
        const existingProjects = asRecord(parsedObj?.projects)
        if (!parsedObj || !existingProjects) return
        const projects = { ...existingProjects }
        let removed = false
        for (const key of Object.keys(projects)) {
          const canonical = path.isAbsolute(key)
            ? resolveLocalPathStrict(key)
            : null
          if (
            candidates.has(key) ||
            (canonical !== null && candidates.has(canonical))
          ) {
            delete projects[key]
            removed = true
          }
        }
        if (removed) {
          atomicWritePrivateUtf8(
            claudeFile,
            `${JSON.stringify({ ...parsedObj, projects }, null, 2)}\n`,
          )
        }
      })
    },
  },
  salvage: {
    compactRecord: compactClaudeRecord,
    salvageHeadTail: salvageClaudeHeadTail,
  },
  subagentActive: {
    createFoldState(): EngineSubagentActiveFoldState {
      return { kind: 'claude', data: createClaudePendingFoldData() }
    },
    foldLine(state, raw, fallbackMs) {
      foldClaudePendingLine(
        state.data as ClaudePendingFoldData,
        raw,
        fallbackMs,
      )
    },
    snapshot(state) {
      return snapshotClaudePending(state.data as ClaudePendingFoldData)
    },
  },
}
