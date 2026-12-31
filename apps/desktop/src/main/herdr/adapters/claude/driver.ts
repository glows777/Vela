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
import { writeFileAtomicNoFollow } from '../../workspace-path-guard.ts'
import { atomicWritePrivateUtf8 } from '../../worktree-landed.ts'
import {
  buildRewindPointsFromMessages,
  CONFIG_WRITE_TRUST_BASE,
  compactMessageRecord,
  copySmallFields,
  formatSalvagedToolCalls,
  LARGE_OUTPUT_PLACEHOLDER,
  listStandardRewindPointModes,
  loadByteCutForkHead,
  localPathCandidates,
  oneLineTitle,
  parseJsonObjectLines,
  readJsonObjectFile,
  readRegularUtf8,
  resolveHeadTailTitle,
  resolveLocalPathStrict,
  resolveTrustEnv,
  resolveTrustHome,
  resolveTrustPolicyAccess,
  summarizeHeadTitle,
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
  return cleaned && !cleaned.startsWith('<') ? { prompt: cleaned } : {}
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
        customTitle = normalizeSessionTitle(rec.customTitle) ?? customTitle
      } else if (rec.type === 'summary' && typeof rec.summary === 'string') {
        summary = normalizeSessionTitle(rec.summary) ?? summary
      } else if (
        allowFirstUser &&
        !firstUser &&
        rec.type === 'user' &&
        rec.isMeta !== true
      ) {
        firstUser = normalizeSessionTitle(
          extractTextContent(asRecord(rec.message)?.content),
        )
      }
    }
  }
  scan(headText, true)
  if (tailText) scan(tailText, !firstUser)
  return customTitle ?? summary ?? firstUser
}

function decodeJsonStr(raw: string): string | null {
  try {
    const val = JSON.parse(raw)
    return typeof val === 'string' ? val : null
  } catch {
    return null
  }
}

function claudePastUserText(rec: Record<string, unknown>): string | null {
  if (rec.type !== 'user' || rec.isMeta || rec.isSidechain) return null
  const content = asRecord(rec.message)?.content
  let text = ''
  if (typeof content === 'string') {
    text = content
  } else if (Array.isArray(content)) {
    for (const part of content) {
      const p = asRecord(part)
      if (!p) continue
      if (p.type === 'tool_result') return null
      if (p.type === 'text' && typeof p.text === 'string') text += `${p.text} `
    }
  }
  return cleanClaudePrompt(text).prompt ?? null
}

function parseClaudePastHead(headText: string): EnginePastHeadResult | null {
  if (CLAUDE_ENTRYPOINT_RE.exec(headText)?.[1]?.startsWith('sdk-')) return null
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
        const dec = decodeJsonStr(CLAUDE_CUT_CWD_RE.exec(line)?.[1] ?? '')
        if (dec?.trim()) cwd = dec.trim()
      }
      if (
        !ask &&
        line.includes('"type":"user"') &&
        !line.includes('"isMeta":true') &&
        !line.includes('"tool_result"')
      ) {
        const dec = decodeJsonStr(CLAUDE_CUT_TEXT_RE.exec(line)?.[1] ?? '')
        const cleaned = dec ? cleanClaudePrompt(dec).prompt : undefined
        if (cleaned) ask = cleaned
      }
      continue
    }
    const rec = asRecord(parsed)
    if (!rec) continue
    if (!cwd && typeof rec.cwd === 'string' && rec.cwd.trim()) {
      cwd = rec.cwd.trim()
    }
    if (rec.type === 'custom-title' && typeof rec.customTitle === 'string') {
      customTitle = rec.customTitle.trim() || customTitle
    } else if (
      rec.type === 'summary' &&
      typeof rec.summary === 'string' &&
      !summary
    ) {
      summary = rec.summary.trim()
    } else if (!ask) {
      ask = claudePastUserText(rec) ?? ''
    }
  }

  if (!ask) return null
  const finalTitle = oneLineTitle(customTitle || summary || ask)
  return finalTitle
    ? { title: finalTitle, ask: oneLineTitle(ask), ...(cwd ? { cwd } : {}) }
    : null
}

function resolveClaudeConfigPath(ctx: EngineLocalTrustContext): string {
  const cfgDir = resolveTrustEnv(ctx).CLAUDE_CONFIG_DIR?.trim()
  return cfgDir
    ? path.join(path.resolve(cfgDir), '.claude.json')
    : path.join(resolveTrustHome(ctx), '.claude.json')
}

function matchesProjectKey(key: string, candidates: ReadonlySet<string>) {
  if (candidates.has(key)) return true
  if (!path.isAbsolute(key)) return false
  const canonical = resolveLocalPathStrict(key)
  return canonical !== null && candidates.has(canonical)
}

function writeClaudeProjects(
  filePath: string,
  parsedObj: Record<string, unknown>,
  projects: Record<string, unknown>,
) {
  atomicWritePrivateUtf8(
    filePath,
    `${JSON.stringify({ ...parsedObj, projects }, null, 2)}\n`,
  )
}

function isLocalClaudeTrusted(
  projects: Record<string, unknown>,
  parentRepoPath: string,
): boolean {
  const cands = localPathCandidates(parentRepoPath)
  return Object.entries(projects).some(
    ([key, value]) =>
      asRecord(value)?.hasTrustDialogAccepted === true &&
      matchesProjectKey(key, cands),
  )
}

function compactClaudeRecord(rec: Record<string, unknown>): string {
  const out = copySmallFields(rec, CLAUDE_TOP_SKIP)
  const msg = asRecord(rec.message)
  if (msg) out.message = compactMessageRecord(msg, 'claude', CLAUDE_MSG_SKIP)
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
  const pick = (key: string) => top.strings.get(key) ?? tailStrings.get(key)
  const validType = (v?: string) =>
    v && CLAUDE_ENTRY_TYPES.has(v) ? v : undefined
  const type =
    validType(top.strings.get('type')) ?? validType(tailStrings.get('type'))
  if (
    (top.bools.get('isSidechain') ?? matchTailBool(tail, 'isSidechain')) ===
    true
  ) {
    return ''
  }

  const uuid = pick('uuid')
  const parentUuid = pick('parentUuid')
  const hasParentNull =
    top.nulls.has('parentUuid') || /"parentUuid"\s*:\s*null\b/.test(tail)
  const msgSlice = top.objectSlices.get('message') ?? ''
  const msg = msgSlice ? scanDepthOneObject(msgSlice) : null
  const msgId = msg?.strings.get('id')
  const msgRole = msg?.strings.get('role')
  const contentSlice = msg?.arraySlices.get('content') ?? ''
  const extractedResults =
    msgRole !== 'assistant'
      ? extractContentToolResults(contentSlice, tail, LARGE_OUTPUT_PLACEHOLDER)
      : []
  const fallbackToolUseId =
    extractedResults.length === 0 &&
    msgRole !== 'assistant' &&
    /"type"\s*:\s*"tool_result"/.test(msgSlice)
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
  const timestamp = pick('timestamp')
  const effort = pick('effort')
  const permissionMode = pick('permissionMode')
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
          ...formatSalvagedToolCalls(toolCalls, 'tool_use', 'input'),
        ]
  return JSON.stringify({
    ...baseFields,
    message: {
      ...(msgId ? { id: msgId } : {}),
      ...(resolvedType === 'assistant'
        ? extractAssistantUsageMeta(msg, tail)
        : {}),
      role: resolvedType === 'user' ? 'user' : 'assistant',
      content,
    },
  })
}

export const claudeCapabilityDriver: EngineCapabilityDriver = {
  id: 'claude',
  cli: {
    supportsAddDir: true,
    addDirFlag: '--add-dir',
    modelFlag: '--model',
    effortFlag: '--effort',
    configEnvVar: 'CLAUDE_CONFIG_DIR',
    needsLocalTurnStateForRemoteBundle: true,
  },
  permission: {
    supported: true,
    defaultTier: 'ask',
    sourceOrder: ['argv', 'transcript', 'label'],
    bareArgvImpliesAsk: true,
    stopOnFirstArgvMatch: false,
    bypassFlags: new Set([
      '--dangerously-skip-permissions',
      '--allow-dangerously-skip-permissions',
    ]),
    valueFlags: [
      {
        flags: ['--permission-mode'],
        bypassValues: new Set(['bypasspermissions', 'dontask']),
        autoValues: new Set(['auto']),
      },
    ],
    transcriptModes: {
      bypass: new Set(['bypasspermissions', 'dontask']),
      auto: new Set(['auto']),
      ask: new Set(['default', 'plan', 'acceptedits']),
    },
    askResetFlagsWhenFromTranscript: ['--permission-mode', 'default'],
  },
  transcript: {
    storageKind: 'file',
    rootRelative: '.claude/projects',
    extensions: ['.jsonl'],
    supportsZstdFallback: false,
    hasSiblingFullTranscript: false,
    idFromPath: claudeIdFromPath,
    extractCwdFromRecord: (rec) => rec.cwd,
    buildSessionLabels: (sessionId) => ({
      'vela.session': `claude:id:${sessionId}`,
    }),
  },
  title: {
    cleanUserPrompt: cleanClaudePrompt,
    extractFromHead: extractClaudeHeadTitle,
    parsePastHead: parseClaudePastHead,
    resolveTitle: resolveHeadTailTitle('claude', titleFromClaudeChunks),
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
        if (!line.text.includes('"uuid"')) continue
        try {
          const rec = asRecord(JSON.parse(line.text.trim()))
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
        try {
          const rec = asRecord(
            JSON.parse(head.subarray(start, end).toString('utf8').trim()),
          )
          const type = typeof rec?.type === 'string' ? rec.type : ''
          if (
            type === 'file-history-snapshot' ||
            type === 'queue-operation' ||
            type.startsWith('api-request')
          ) {
            cut--
            continue
          }
        } catch {
          // Keep non-JSON trailing line.
        }
        break
      }

      const outLines: string[] = []
      for (let i = 0; i < cut; i++) {
        const rawLine = head
          .subarray(spans[i]![0], spans[i]![1])
          .toString('utf8')
        const trimmed = rawLine.trim()
        if (!trimmed) continue
        try {
          const rec = asRecord(JSON.parse(trimmed))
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
      const safeDest = assertUnderAllowedRoot(
        'claude',
        join(dirname(safeSrc), `${newId}.jsonl`),
        input.homeDir,
      )
      writeFileAtomicNoFollow(
        safeDest,
        Buffer.from(
          outLines.length > 0 ? `${outLines.join('\n')}\n` : '',
          'utf8',
        ),
      )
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
        let parsedObj: Record<string, unknown> | null = null
        try {
          parsedObj = asRecord(JSON.parse(raw))
        } catch {
          parsedObj = null
        }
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
          writeClaudeProjects(claudeFile, parsedObj, projects)
        }
        return { trusted: true, mode: 'config_write', extraArgv: [] }
      })
    },
    async revokeLocal(ctx, candidates) {
      const claudeFile = resolveClaudeConfigPath(ctx)
      await withConfigFileLock(claudeFile, () => {
        const parsedObj = readJsonObjectFile(claudeFile)
        const existingProjects = asRecord(parsedObj?.projects)
        if (!parsedObj || !existingProjects) return
        const projects = { ...existingProjects }
        let removed = false
        for (const key of Object.keys(projects)) {
          if (matchesProjectKey(key, candidates)) {
            delete projects[key]
            removed = true
          }
        }
        if (removed) writeClaudeProjects(claudeFile, parsedObj, projects)
      })
    },
  },
  salvage: {
    compactRecord: compactClaudeRecord,
    salvageHeadTail: salvageClaudeHeadTail,
  },
  subagentActive: {
    createFoldState: (): EngineSubagentActiveFoldState => ({
      kind: 'claude',
      data: createClaudePendingFoldData(),
    }),
    foldLine: (state, raw, fallbackMs) =>
      foldClaudePendingLine(
        state.data as ClaudePendingFoldData,
        raw,
        fallbackMs,
      ),
    snapshot: (state) =>
      snapshotClaudePending(state.data as ClaudePendingFoldData),
  },
}
