/**
 * Pi (`pi`) capability driver manifest: transcript discovery, linear `<skill>`
 * XML title cleaning, tree-entry session forking, `--approve` managed trust,
 * oversized-line salvage, and `pi-subagents` background fold scanning.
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
  createOrderedRecordMap,
  type PendingSubagentRecord,
  parseJsonObj,
  readStr,
  timestampMs,
} from '../../subagent-active-liveness.ts'
import {
  extractAssistantUsageMeta,
  extractContentToolCalls,
  extractTailObjectKeyStrings,
  matchTailBool,
  scanDepthOneObject,
} from '../../transcript-byte-scan.ts'
import {
  isTranscriptFilePath,
  transcriptFileStem,
} from '../../transcript-store/addressing.ts'
import { writeFileAtomicNoFollow } from '../../workspace-path-guard.ts'
import { applyApproveTrustArgv } from '../../worktree-trust-toml.ts'
import {
  buildRewindPointsFromMessages,
  compactMessageRecord,
  compactTextValue,
  copySmallFields,
  expandLeadingTilde,
  formatSalvagedToolCalls,
  isAncestorPathTrusted,
  LARGE_OUTPUT_PLACEHOLDER,
  listStandardRewindPointModes,
  makeCliFlagTrustDriver,
  oneLineTitle,
  parseJsonObjectLines,
  prepareLocalForkSource,
  readJsonObjectFile,
  resolveHeadTailTitle,
  resolveLocalPathStrict,
  resolveTrustEnv,
  resolveTrustHome,
  summarizeHeadTitle,
} from '../engine-driver-helpers.ts'
import type {
  EngineCapabilityDriver,
  EngineLocalTrustContext,
  EnginePastHeadResult,
  EngineSubagentActiveFoldState,
} from '../engine-driver-types.ts'
import { hasPiTelemetryExtensionArg } from './launch.ts'

const PI_SKILL_OPEN = '<skill'
const PI_SKILL_CLOSE = '</skill>'
const PI_WHITESPACE_CHAR_RE = /^\s/
const PI_SKILL_NAME_ATTR_RE = /\bname=(?:"([^"\s<>]+)"|'([^'\s<>]+)')/

const PI_APPROVE_FLAGS = new Set(['--approve', '-a', '--no-approve', '-na'])
const PI_TOP_SKIP = new Set(['summary', 'message'])
const PI_MSG_SKIP = new Set(['content'])
const PI_TOOL_CALL_TYPES = new Set(['toolCall', 'tool_use'])

function piIdFromPath(filePath: string): string | null {
  if (!isTranscriptFilePath(filePath)) return null
  const stem = transcriptFileStem(filePath)
  if (!stem) return null
  const idx = stem.lastIndexOf('_')
  const id = idx >= 0 ? stem.slice(idx + 1) : stem
  return id && isValidSessionId(id) ? id : null
}

function extractPiSkillName(attrs: string): string | undefined {
  const match = PI_SKILL_NAME_ATTR_RE.exec(attrs)
  return (match?.[1] ?? match?.[2] ?? '').trim() || undefined
}

/**
 * Strips leading Pi `<skill ...>...</skill>` XML wrappers in linear O(N) time.
 */
function cleanPiUserPromptTitle(text: string): {
  prompt?: string
  skillFallback?: string
} {
  let rest = text
  let firstSkillName: string | undefined
  for (;;) {
    rest = rest.trimStart()
    if (
      !rest.startsWith(PI_SKILL_OPEN) ||
      rest.length <= PI_SKILL_OPEN.length ||
      !PI_WHITESPACE_CHAR_RE.test(rest.charAt(PI_SKILL_OPEN.length))
    ) {
      break
    }
    const gt = rest.indexOf('>', PI_SKILL_OPEN.length)
    if (gt < 0) {
      firstSkillName ||= extractPiSkillName(rest.slice(PI_SKILL_OPEN.length))
      rest = ''
      break
    }
    firstSkillName ||= extractPiSkillName(rest.slice(PI_SKILL_OPEN.length, gt))
    const closeIdx = rest.indexOf(PI_SKILL_CLOSE, gt + 1)
    if (closeIdx < 0) {
      rest = ''
      break
    }
    rest = rest.slice(closeIdx + PI_SKILL_CLOSE.length)
  }
  const prompt = rest.trim()
  if (prompt) return { prompt }
  return firstSkillName ? { skillFallback: `/skill:${firstSkillName}` } : {}
}

type PiTitleMeta = {
  sessionName?: string
  firstPrompt?: string
  firstSkillFallback?: string
  hasUserPrompt: boolean
  cwd?: string
}

function scanPiTitleChunk(
  text: string | null,
  format: (raw: string) => string | undefined,
  acc: PiTitleMeta,
  allowFirstUser = true,
): void {
  for (const rec of parseJsonObjectLines(text)) {
    if (
      typeof rec.cwd === 'string' &&
      rec.cwd.trim() &&
      (rec.type === 'session' || !acc.cwd)
    ) {
      acc.cwd = rec.cwd.trim()
    }
    if (rec.type === 'session_info' && typeof rec.name === 'string') {
      const candidate = format(rec.name)
      if (candidate) acc.sessionName = candidate
    } else if (rec.type === 'message') {
      const msg = asRecord(rec.message)
      if (msg?.role !== 'user') continue
      const rawText = extractTextContent(msg.content)
      if (rawText.trim()) acc.hasUserPrompt = true
      if (!allowFirstUser || acc.firstPrompt) continue
      const cleaned = cleanPiUserPromptTitle(rawText)
      if (cleaned.prompt) {
        const candidate = format(cleaned.prompt)
        if (candidate) acc.firstPrompt = candidate
      } else if (!acc.firstSkillFallback && cleaned.skillFallback) {
        acc.firstSkillFallback = format(cleaned.skillFallback)
      }
    }
  }
}

function extractPiTitleFromHead(headText: string): string | undefined {
  const acc: PiTitleMeta = { hasUserPrompt: false }
  scanPiTitleChunk(headText, summarizeHeadTitle, acc)
  return acc.sessionName ?? acc.firstPrompt ?? acc.firstSkillFallback
}

function titleFromPiChunks(
  headText: string | null,
  tailText: string | null,
): string | undefined {
  const acc: PiTitleMeta = { hasUserPrompt: false }
  scanPiTitleChunk(headText, normalizeSessionTitle, acc, true)
  if (tailText) {
    scanPiTitleChunk(tailText, normalizeSessionTitle, acc, !acc.firstPrompt)
  }
  return acc.sessionName ?? acc.firstPrompt ?? acc.firstSkillFallback
}

function parsePiPastHead(headText: string): EnginePastHeadResult | null {
  const acc: PiTitleMeta = { hasUserPrompt: false }
  scanPiTitleChunk(headText, (s) => s.trim() || undefined, acc)
  if (!acc.hasUserPrompt) return null
  const title = oneLineTitle(
    acc.sessionName || acc.firstPrompt || acc.firstSkillFallback || '',
  )
  return title ? { title, ...(acc.cwd ? { cwd: acc.cwd } : {}) } : null
}

function isLocalPiTrusted(
  ctx: EngineLocalTrustContext,
  parentRepoPath: string,
  home: string,
): boolean {
  const piDir = resolveTrustEnv(ctx).PI_CODING_AGENT_DIR?.trim()
  const trustPath = piDir
    ? path.join(path.resolve(piDir), 'trust.json')
    : path.join(resolveTrustHome(ctx), '.pi', 'agent', 'trust.json')
  const parsedObj = readJsonObjectFile(trustPath)
  if (!parsedObj) return false
  const normalizedMap = new Map<string, boolean>()
  for (const [k, v] of Object.entries(parsedObj)) {
    if (!k.trim() || typeof v !== 'boolean') continue
    const canonical = resolveLocalPathStrict(expandLeadingTilde(k.trim(), home))
    if (canonical) normalizedMap.set(canonical, v)
  }
  return isAncestorPathTrusted(normalizedMap, parentRepoPath)
}

function compactPiRecord(rec: Record<string, unknown>): string {
  const out = copySmallFields(rec, PI_TOP_SKIP)
  if (typeof rec.summary === 'string')
    out.summary = compactTextValue(rec.summary)
  const msg = asRecord(rec.message)
  if (msg) out.message = compactMessageRecord(msg, 'pi', PI_MSG_SKIP)
  return JSON.stringify(out)
}

function salvagePiHeadTail(head: string, tail: string): string {
  const top = scanDepthOneObject(head)
  const msgSlice = top.objectSlices.get('message') ?? ''
  const msg = msgSlice ? scanDepthOneObject(msgSlice) : null
  const tailStrings = extractTailObjectKeyStrings(
    tail,
    new Set(['type', 'id', 'parentId', 'firstKeptEntryId', 'timestamp']),
  )
  const pick = (key: string) => top.strings.get(key) ?? tailStrings.get(key)
  const type = pick('type') ?? 'message'
  const id = pick('id')
  const parentId = pick('parentId')
  const firstKeptEntryId = pick('firstKeptEntryId')
  const timestamp = pick('timestamp')
  const chainFields = {
    ...(id ? { id } : {}),
    ...(parentId ? { parentId } : {}),
    ...(timestamp ? { timestamp } : {}),
  }
  if (type === 'compaction' || type === 'branch_summary') {
    return JSON.stringify({
      type,
      ...chainFields,
      ...(type === 'compaction' && firstKeptEntryId
        ? { firstKeptEntryId }
        : {}),
      summary: LARGE_OUTPUT_PLACEHOLDER,
    })
  }
  const role = msg?.strings.get('role')
  const toolCallId =
    msg?.strings.get('toolCallId') ?? msg?.strings.get('tool_use_id')
  if (role === 'toolResult' || toolCallId) {
    const toolName = msg?.strings.get('toolName')
    const isError = msg?.bools.get('isError') ?? matchTailBool(tail, 'isError')
    return JSON.stringify({
      type: 'message',
      ...chainFields,
      message: {
        role: 'toolResult',
        ...(toolCallId ? { toolCallId } : {}),
        ...(toolName ? { toolName } : {}),
        ...(isError ? { isError: true } : {}),
        content: [{ type: 'text', text: LARGE_OUTPUT_PLACEHOLDER }],
      },
    })
  }
  const toolCalls = extractContentToolCalls(
    msg?.arraySlices.get('content') ?? '',
    PI_TOOL_CALL_TYPES,
  )
  if (
    role === 'user' ||
    role === 'assistant' ||
    type === 'message' ||
    toolCalls.length > 0
  ) {
    const outRole = role === 'user' ? 'user' : 'assistant'
    return JSON.stringify({
      type: 'message',
      ...chainFields,
      message: {
        role: outRole,
        ...(outRole === 'assistant'
          ? extractAssistantUsageMeta(msg, tail, true)
          : {}),
        content: [
          { type: 'text', text: LARGE_OUTPUT_PLACEHOLDER },
          ...formatSalvagedToolCalls(toolCalls, 'toolCall', 'arguments'),
        ],
      },
    })
  }
  return id ? JSON.stringify({ type, ...chainFields }) : ''
}

type PiFoldData = {
  active: ReturnType<typeof createOrderedRecordMap<PendingSubagentRecord>>
}

function foldPiPendingLine(
  state: PiFoldData,
  raw: string,
  fallbackMs: number,
): void {
  if (!raw.includes('"subagents:record"') && !raw.includes('"background"')) {
    return
  }
  const e = parseJsonObj(raw)
  if (!e) return
  const at = timestampMs(e.timestamp, fallbackMs)
  if (e.type === 'custom' && e.customType === 'subagents:record') {
    const data = asRecord(e.data)
    const id = readStr(data?.id)
    if (!id) return
    const status = readStr(data?.status).toLowerCase()
    if (status === 'queued' || status === 'running') {
      const existing = state.active.get(id)
      const sf = readStr(data?.sessionFile)
      const desc = readStr(data?.description)
      state.active.set(id, {
        kind: 'pi',
        ...(existing?.callId ? { callId: existing.callId } : {}),
        agentId: id,
        ...(desc ? { description: desc } : {}),
        ...(sf ? { sessionFile: sf } : {}),
        launchedAtMs: timestampMs(data?.startedAt, at),
      })
    } else {
      state.active.delete(id)
    }
    return
  }
  if (e.type === 'message') {
    const m = asRecord(e.message)
    const details = asRecord(m?.details)
    if (
      m?.role !== 'toolResult' ||
      m.isError === true ||
      details?.status !== 'background'
    ) {
      return
    }
    const callId = readStr(m.toolCallId) || readStr(m.tool_use_id)
    const id = readStr(details.agentId) || callId
    if (!id) return
    const existing = state.active.get(id)
    state.active.set(id, {
      kind: 'pi',
      ...(callId ? { callId } : {}),
      agentId: id,
      ...(existing?.description ? { description: existing.description } : {}),
      ...(existing?.sessionFile ? { sessionFile: existing.sessionFile } : {}),
      launchedAtMs: timestampMs(m.timestamp, at),
    })
  }
}

export const piCapabilityDriver: EngineCapabilityDriver = {
  id: 'pi',
  cli: {
    supportsAddDir: false,
    addDirFlag: null,
    modelFlag: '--model',
    effortFlag: '--thinking',
    configEnvVar: 'PI_CODING_AGENT_DIR',
  },
  permission: {
    supported: true,
    defaultTier: 'bypass',
    sourceOrder: ['label', 'argv'],
    bareArgvImpliesAsk: false,
    stopOnFirstArgvMatch: true,
    bypassFlags: new Set(['--approve', '-a']),
    askFlags: new Set(['--no-approve', '-na']),
    supportsLiveLabel: (unwrappedArgv, fgArgv) =>
      hasPiTelemetryExtensionArg(unwrappedArgv) ||
      hasPiTelemetryExtensionArg(fgArgv),
  },
  transcript: {
    storageKind: 'file',
    rootRelative: '.pi/agent/sessions',
    extensions: ['.jsonl'],
    supportsZstdFallback: false,
    hasSiblingFullTranscript: false,
    idFromPath: piIdFromPath,
    extractCwdFromRecord: (rec) =>
      rec.type === 'session' ? rec.cwd : undefined,
    buildSessionLabels: (sessionId, filePath) => ({
      'vela.session': `pi:id:${sessionId}`,
      ...(filePath ? { 'pi.session_file': filePath } : {}),
    }),
  },
  title: {
    cleanUserPrompt: cleanPiUserPromptTitle,
    extractFromHead: extractPiTitleFromHead,
    parsePastHead: parsePiPastHead,
    resolveTitle: resolveHeadTailTitle('pi', titleFromPiChunks),
  },
  rewind: {
    conversationStrategy: 'file-fork',
    supportsRemoteRewind: true,
    supportsBranchLocal: true,
    supportsBranchRemote: true,
    supportsLocalFileCheckpoints: true,
    supportsClaudeFileHistory: false,
    fileForkKind: 'tree-entry',
    listPointModes: listStandardRewindPointModes,
    buildResumeRef: ({ sessionId, file }) => ({ sessionId, path: file }),
    extractRewindPoints(input) {
      const lineByEntryId = new Map<string, number>()
      for (const line of input.indexedLines) {
        const rec = parseJsonObj(line.text)
        if (typeof rec?.id === 'string' && rec.id) {
          lineByEntryId.set(rec.id, line.lineNumber)
        }
      }
      const prefix = `pi:${input.sessionId}:`
      return buildRewindPointsFromMessages(input.messages, (msg) => {
        const suffix = msg.id.startsWith(prefix)
          ? msg.id.slice(prefix.length)
          : ''
        const entryLine = suffix ? (lineByEntryId.get(suffix) ?? -1) : -1
        if (entryLine > 0) {
          return {
            lineNumber: entryLine,
            byteOffset: input.lineByteOffsets[entryLine - 1] ?? -1,
            entryId: suffix,
            textTruncated: input.isTruncatedLine(entryLine),
          }
        }
        const loc = input.resolveLocation(msg.id)
        return { ...loc, textTruncated: input.isTruncatedLine(loc.lineNumber) }
      })
    },
    forkLocalFile(input) {
      const { safeSrc, newId, full } = prepareLocalForkSource('pi', 'pi', input)
      const lines = full.toString('utf8').split(/\r?\n/)
      let headerIdx = -1
      let lastId = ''
      const parsedLines: Array<Record<string, unknown> | null> = new Array(
        lines.length,
      ).fill(null)
      const entries = new Map<
        string,
        { lineIndex: number; rec: Record<string, unknown> }
      >()

      for (let i = 0; i < lines.length; i++) {
        const rec = parseJsonObj(lines[i]!)
        if (!rec) continue
        parsedLines[i] = rec
        if (rec.type === 'session' && headerIdx < 0) {
          headerIdx = i
        } else if (typeof rec.id === 'string' && rec.id) {
          entries.set(rec.id, { lineIndex: i, rec })
          lastId = rec.id
        }
      }
      if (headerIdx < 0) {
        throw new Error('pi session file has no session header')
      }

      const targetId = input.targetEntryId || lastId
      if (!targetId) throw new Error('pi session has no entries to branch from')
      const target = entries.get(targetId)
      if (!target) {
        throw new Error(`Entry ${targetId} was not found in pi session`)
      }

      const chain: number[] =
        !input.targetEntryId || input.includeTarget ? [target.lineIndex] : []
      const seen = new Set<string>([targetId])
      let parentId = readStr(target.rec.parentId)
      while (parentId && !seen.has(parentId)) {
        seen.add(parentId)
        const hit = entries.get(parentId)
        if (!hit) break
        chain.push(hit.lineIndex)
        parentId = readStr(hit.rec.parentId)
      }
      chain.sort((a, b) => a - b)

      const iso = (input.now ?? new Date()).toISOString()
      const outLines: string[] = []
      for (let i = 0; i < headerIdx; i++) {
        const rec = parsedLines[i]
        if (rec && !Object.hasOwn(rec, 'parentId') && rec.type !== 'session') {
          outLines.push(lines[i]!)
        }
      }
      outLines.push(
        JSON.stringify({
          ...parsedLines[headerIdx]!,
          id: newId,
          timestamp: iso,
          parentSession: safeSrc,
        }),
        ...chain.map((idx) => lines[idx]!),
      )

      const stamp = iso.replaceAll(':', '-').replaceAll('.', '-')
      const safeDest = assertUnderAllowedRoot(
        'pi',
        join(dirname(safeSrc), `${stamp}_${newId}.jsonl`),
        input.homeDir,
      )
      writeFileAtomicNoFollow(
        safeDest,
        Buffer.from(`${outLines.join('\n')}\n`, 'utf8'),
      )
      return { sessionId: newId, sessionArg: safeDest, file: safeDest }
    },
  },
  trust: makeCliFlagTrustDriver({
    buildCliTrustFlags: () => ['--approve'],
    applyTrustArgv: (argv, extra) =>
      applyApproveTrustArgv(argv, extra, PI_APPROVE_FLAGS),
    isParentTrusted: isLocalPiTrusted,
  }),
  salvage: {
    compactRecord: compactPiRecord,
    salvageHeadTail: salvagePiHeadTail,
  },
  subagentActive: {
    createFoldState: (): EngineSubagentActiveFoldState => ({
      kind: 'pi',
      data: {
        active: createOrderedRecordMap<PendingSubagentRecord>(),
      } satisfies PiFoldData,
    }),
    foldLine: (state, raw, fallbackMs) =>
      foldPiPendingLine(state.data as PiFoldData, raw, fallbackMs),
    snapshot: (state) => (state.data as PiFoldData).active.values(),
  },
}
