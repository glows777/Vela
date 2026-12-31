/**
 * Pi (`pi`) capability driver manifest: transcript discovery, linear `<skill>`
 * XML title cleaning, tree-entry session forking, `--approve` managed trust,
 * oversized-line salvage, and `pi-subagents` background fold scanning.
 */

import { randomUUID } from 'node:crypto'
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
import {
  readLocalTranscriptFullBuffer,
  readTranscriptHeadAndTail,
} from '../../transcript-store/io.ts'
import { safeJsonParse } from '../../vela-direct-read.ts'
import { writeFileAtomicNoFollow } from '../../workspace-path-guard.ts'
import { applyApproveTrustArgv } from '../../worktree-trust-toml.ts'
import {
  buildRewindPointsFromMessages,
  canonicalLocalPath,
  compactContentArray,
  compactTextValue,
  copySmallFields,
  expandLeadingTilde,
  LARGE_OUTPUT_PLACEHOLDER,
  listStandardRewindPointModes,
  oneLineTitle,
  parseJsonObjectLines,
  readRegularUtf8,
  resolveLocalPathStrict,
  resolveTrustEnv,
  resolveTrustHome,
  summarizeHeadTitle,
  TITLE_HEAD_BYTES,
  TITLE_REMOTE_HEAD_LINES,
  TITLE_REMOTE_TAIL_LINES,
  TITLE_TAIL_BYTES,
  untrustedResult,
} from '../engine-driver-helpers.ts'
import type {
  EngineCapabilityDriver,
  EngineLocalTrustContext,
  EnginePastHeadResult,
  EngineSubagentActiveFoldState,
} from '../engine-driver-types.ts'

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
  const name = (match?.[1] ?? match?.[2] ?? '').trim()
  return name || undefined
}

/**
 * Strips leading Pi `<skill ...>...</skill>` XML wrappers from a user prompt
 * in linear O(N) time. Returns trailing user text as `prompt`, or `/skill:<name>`
 * as `skillFallback` when a turn consists solely of a skill wrapper.
 */
export function cleanPiUserPromptTitle(text: string): {
  prompt?: string
  skillFallback?: string
} {
  let rest = text
  let firstSkillName: string | undefined
  while (true) {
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
      if (!firstSkillName) {
        firstSkillName = extractPiSkillName(rest.slice(PI_SKILL_OPEN.length))
      }
      rest = ''
      break
    }
    if (!firstSkillName) {
      firstSkillName = extractPiSkillName(rest.slice(PI_SKILL_OPEN.length, gt))
    }
    const closeIdx = rest.indexOf(PI_SKILL_CLOSE, gt + 1)
    if (closeIdx < 0) {
      rest = ''
      break
    }
    rest = rest.slice(closeIdx + PI_SKILL_CLOSE.length)
  }
  const prompt = rest.trim()
  if (prompt) return { prompt }
  if (firstSkillName) return { skillFallback: `/skill:${firstSkillName}` }
  return {}
}

export function extractPiTitleFromHead(headText: string): string | undefined {
  let sessionName: string | undefined
  let firstPrompt: string | undefined
  let firstSkillFallback: string | undefined
  for (const line of headText.split('\n')) {
    const trimmed = line.trim()
    if (!trimmed.startsWith('{')) continue
    const rec = asRecord(safeJsonParse(trimmed))
    if (!rec) continue
    if (rec.type === 'session_info' && typeof rec.name === 'string') {
      const candidate = summarizeHeadTitle(rec.name)
      if (candidate) sessionName = candidate
      continue
    }
    if (rec.type === 'message' && !firstPrompt) {
      const msg = asRecord(rec.message)
      if (msg?.role === 'user') {
        const cleaned = cleanPiUserPromptTitle(extractTextContent(msg.content))
        if (cleaned.prompt) {
          const candidate = summarizeHeadTitle(cleaned.prompt)
          if (candidate) firstPrompt = candidate
        } else if (!firstSkillFallback && cleaned.skillFallback) {
          firstSkillFallback = summarizeHeadTitle(cleaned.skillFallback)
        }
      }
    }
  }
  return sessionName ?? firstPrompt ?? firstSkillFallback
}

function titleFromPiChunks(
  headText: string | null,
  tailText: string | null,
): string | undefined {
  let sessionName: string | undefined
  let firstUser: string | undefined
  let firstSkillFallback: string | undefined
  const scan = (text: string | null, allowFirstUser: boolean) => {
    for (const rec of parseJsonObjectLines(text)) {
      if (rec.type === 'session_info' && typeof rec.name === 'string') {
        const norm = normalizeSessionTitle(rec.name)
        if (norm) sessionName = norm
      } else if (allowFirstUser && !firstUser && rec.type === 'message') {
        const msg = asRecord(rec.message)
        if (msg?.role === 'user') {
          const cleaned = cleanPiUserPromptTitle(
            extractTextContent(msg.content),
          )
          if (cleaned.prompt) {
            const norm = normalizeSessionTitle(cleaned.prompt)
            if (norm) firstUser = norm
          } else if (!firstSkillFallback && cleaned.skillFallback) {
            const norm = normalizeSessionTitle(cleaned.skillFallback)
            if (norm) firstSkillFallback = norm
          }
        }
      }
    }
  }
  scan(headText, true)
  if (tailText) scan(tailText, !firstUser)
  return sessionName ?? firstUser ?? firstSkillFallback
}

function parsePiPastHead(headText: string): EnginePastHeadResult | null {
  let hasUserPrompt = false
  let sessionName = ''
  let firstUserPrompt = ''
  let firstSkillFallback = ''
  let cwd = ''
  for (const line of headText.split('\n')) {
    const trimmed = line.trim()
    if (!trimmed.startsWith('{')) continue
    const rec = asRecord(safeJsonParse(trimmed))
    if (!rec) continue
    if (
      rec.type === 'session' &&
      typeof rec.cwd === 'string' &&
      rec.cwd.trim()
    ) {
      cwd = rec.cwd.trim()
    } else if (!cwd && typeof rec.cwd === 'string' && rec.cwd.trim()) {
      cwd = rec.cwd.trim()
    }
    if (rec.type === 'session_info' && typeof rec.name === 'string') {
      const name = rec.name.trim()
      if (name) sessionName = name
    } else if (rec.type === 'message') {
      const msg = asRecord(rec.message)
      if (msg?.role === 'user') {
        const rawText = extractTextContent(msg.content)
        if (rawText.trim()) {
          hasUserPrompt = true
          if (!firstUserPrompt) {
            const cleaned = cleanPiUserPromptTitle(rawText)
            if (cleaned.prompt) {
              firstUserPrompt = cleaned.prompt
            } else if (!firstSkillFallback && cleaned.skillFallback) {
              firstSkillFallback = cleaned.skillFallback
            }
          }
        }
      }
    }
  }
  if (!hasUserPrompt) return null
  const rawTitle = sessionName || firstUserPrompt || firstSkillFallback
  const title = oneLineTitle(rawTitle)
  return title ? { title, ...(cwd ? { cwd } : {}) } : null
}

function resolvePiTrustPath(ctx: EngineLocalTrustContext): string {
  const env = resolveTrustEnv(ctx)
  const piDir = env.PI_CODING_AGENT_DIR?.trim()
  return piDir
    ? path.join(path.resolve(piDir), 'trust.json')
    : path.join(resolveTrustHome(ctx), '.pi', 'agent', 'trust.json')
}

function isLocalPiTrusted(
  trustPath: string,
  parentRepoPath: string,
  home: string,
): boolean {
  const raw = readRegularUtf8(trustPath)
  if (!raw) return false
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return false
  }
  const parsedObj = asRecord(parsed)
  if (!parsedObj) return false
  const normalizedMap = new Map<string, boolean>()
  for (const [k, v] of Object.entries(parsedObj)) {
    const trimmed = k.trim()
    if (!trimmed || typeof v !== 'boolean') continue
    const canonical = resolveLocalPathStrict(expandLeadingTilde(trimmed, home))
    if (canonical) normalizedMap.set(canonical, v)
  }
  let cur = canonicalLocalPath(parentRepoPath)
  for (;;) {
    const match = normalizedMap.get(cur)
    if (match !== undefined) return match
    const parent = path.dirname(cur)
    if (parent === cur) return false
    cur = parent
  }
}

function compactPiRecord(rec: Record<string, unknown>): string {
  const out = copySmallFields(rec, PI_TOP_SKIP)
  if (typeof rec.summary === 'string') {
    out.summary = compactTextValue(rec.summary)
  }
  const msg = asRecord(rec.message)
  if (!msg) return JSON.stringify(out)
  const nextMsg = copySmallFields(msg, PI_MSG_SKIP)
  if (msg.role === 'toolResult') {
    nextMsg.content = [{ type: 'text', text: LARGE_OUTPUT_PLACEHOLDER }]
  } else if (typeof msg.content === 'string') {
    nextMsg.content = compactTextValue(msg.content)
  } else if (Array.isArray(msg.content)) {
    nextMsg.content = compactContentArray(msg.content, 'pi')
  }
  out.message = nextMsg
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
  const type = top.strings.get('type') ?? tailStrings.get('type') ?? 'message'
  const id = top.strings.get('id') ?? tailStrings.get('id')
  const parentId = top.strings.get('parentId') ?? tailStrings.get('parentId')
  const firstKeptEntryId =
    top.strings.get('firstKeptEntryId') ?? tailStrings.get('firstKeptEntryId')
  const timestamp = top.strings.get('timestamp') ?? tailStrings.get('timestamp')
  const chainFields = {
    ...(id ? { id } : {}),
    ...(parentId ? { parentId } : {}),
    ...(timestamp ? { timestamp } : {}),
  }
  if (type === 'compaction') {
    return JSON.stringify({
      type: 'compaction',
      ...chainFields,
      ...(firstKeptEntryId ? { firstKeptEntryId } : {}),
      summary: LARGE_OUTPUT_PLACEHOLDER,
    })
  }
  if (type === 'branch_summary') {
    return JSON.stringify({
      type: 'branch_summary',
      ...chainFields,
      summary: LARGE_OUTPUT_PLACEHOLDER,
    })
  }
  const role = msg?.strings.get('role')
  const toolCallId =
    msg?.strings.get('toolCallId') ?? msg?.strings.get('tool_use_id')
  const isError = msg?.bools.get('isError') ?? matchTailBool(tail, 'isError')
  if (role === 'toolResult' || toolCallId) {
    const toolName = msg?.strings.get('toolName')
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
    const msgMeta =
      outRole === 'assistant' ? extractAssistantUsageMeta(msg, tail, true) : {}
    return JSON.stringify({
      type: 'message',
      ...chainFields,
      message: {
        role: outRole,
        ...msgMeta,
        content: [
          { type: 'text', text: LARGE_OUTPUT_PLACEHOLDER },
          ...toolCalls.map((call) => ({
            type: 'toolCall',
            ...(call.id ? { id: call.id } : {}),
            name: call.name,
            arguments: { summary: LARGE_OUTPUT_PLACEHOLDER },
          })),
        ],
      },
    })
  }
  if (id) {
    return JSON.stringify({ type, ...chainFields })
  }
  return ''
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
      const sf = readStr(data?.sessionFile)
      const desc = readStr(data?.description)
      const existing = state.active.get(id)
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
    if (m?.role !== 'toolResult' || m.isError === true) return
    const details = asRecord(m.details)
    if (details?.status !== 'background') return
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
  transcript: {
    storageKind: 'file',
    rootRelative: '.pi/agent/sessions',
    extensions: ['.jsonl'],
    supportsZstdFallback: false,
    hasSiblingFullTranscript: false,
    idFromPath: piIdFromPath,
    buildSessionLabels: (sessionId, filePath) => ({
      'vela.session': `pi:id:${sessionId}`,
      ...(filePath ? { 'pi.session_file': filePath } : {}),
    }),
  },
  title: {
    cleanUserPrompt: cleanPiUserPromptTitle,
    extractFromHead: extractPiTitleFromHead,
    parsePastHead: parsePiPastHead,
    async resolveTitle({ binding, on, io }) {
      if (binding.kind !== 'file') return undefined
      const { head, tail } = await readTranscriptHeadAndTail({
        engine: 'pi',
        filePath: binding.path,
        on,
        io,
        headBytes: TITLE_HEAD_BYTES,
        tailBytes: TITLE_TAIL_BYTES,
        remoteHeadLines: TITLE_REMOTE_HEAD_LINES,
        remoteTailLines: TITLE_REMOTE_TAIL_LINES,
      })
      return titleFromPiChunks(head, tail)
    },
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
        const trimmed = line.text.trim()
        if (!trimmed) continue
        try {
          const rec = asRecord(JSON.parse(trimmed))
          if (typeof rec?.id === 'string' && rec.id) {
            lineByEntryId.set(rec.id, line.lineNumber)
          }
        } catch {
          // Skip invalid JSON line.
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
      const safeSrc = assertUnderAllowedRoot(
        'pi',
        input.sourcePath,
        input.homeDir,
        { verifyLocal: true },
      )
      const newId = input.newSessionId ?? randomUUID()
      if (!isValidSessionId(newId)) {
        throw new Error(`Invalid new pi session ID: ${newId}`)
      }
      const raw = readLocalTranscriptFullBuffer(safeSrc).toString('utf8')
      const lines = raw.split(/\r?\n/)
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
        const trimmed = lines[i]!.trim()
        if (!trimmed) continue
        let val: unknown
        try {
          val = JSON.parse(trimmed)
        } catch {
          continue
        }
        const rec = asRecord(val)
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
      const includeTarget = input.targetEntryId
        ? Boolean(input.includeTarget)
        : true
      if (!targetId) {
        throw new Error('pi session has no entries to branch from')
      }
      const target = entries.get(targetId)
      if (!target) {
        throw new Error(`Entry ${targetId} was not found in pi session`)
      }

      const chain: number[] = []
      if (includeTarget) chain.push(target.lineIndex)
      const seen = new Set<string>([targetId])
      let parentId =
        typeof target.rec.parentId === 'string' ? target.rec.parentId : ''
      while (parentId && !seen.has(parentId)) {
        seen.add(parentId)
        const hit = entries.get(parentId)
        if (!hit) break
        chain.push(hit.lineIndex)
        parentId = typeof hit.rec.parentId === 'string' ? hit.rec.parentId : ''
      }
      chain.sort((a, b) => a - b)

      const iso = (input.now ?? new Date()).toISOString()
      const outLines: string[] = []
      for (let i = 0; i < headerIdx; i++) {
        const rec = parsedLines[i]
        if (!rec) continue
        if (!Object.hasOwn(rec, 'parentId') && rec.type !== 'session') {
          outLines.push(lines[i]!)
        }
      }
      const clonedHeader = {
        ...parsedLines[headerIdx]!,
        id: newId,
        timestamp: iso,
        parentSession: safeSrc,
      }
      outLines.push(JSON.stringify(clonedHeader))
      for (const idx of chain) {
        outLines.push(lines[idx]!)
      }

      const stamp = iso.replaceAll(':', '-').replaceAll('.', '-')
      const dest = join(dirname(safeSrc), `${stamp}_${newId}.jsonl`)
      const safeDest = assertUnderAllowedRoot('pi', dest, input.homeDir)
      writeFileAtomicNoFollow(
        safeDest,
        Buffer.from(`${outLines.join('\n')}\n`, 'utf8'),
      )
      return { sessionId: newId, sessionArg: safeDest, file: safeDest }
    },
  },
  trust: {
    mode: 'cli_flag',
    needsRemoteWriteLock: false,
    revokesOnWorktreeRemove: false,
    buildCliTrustFlags: () => ['--approve'],
    applyTrustArgv: (argv, extra) =>
      applyApproveTrustArgv(argv, extra, PI_APPROVE_FLAGS),
    async prepareLocal(ctx, { policy }) {
      const home = resolveTrustHome(ctx)
      const directVelaDir = policy.kind === 'vela_owned_project_dir'
      const parentRepo =
        policy.kind === 'inherit' ? policy.parentRepoPath : null
      const allowed =
        directVelaDir ||
        (parentRepo !== null &&
          isLocalPiTrusted(resolvePiTrustPath(ctx), parentRepo, home))
      if (!allowed) return untrustedResult('parent_not_trusted')
      return { trusted: true, mode: 'cli_flag', extraArgv: ['--approve'] }
    },
  },
  salvage: {
    compactRecord: compactPiRecord,
    salvageHeadTail: salvagePiHeadTail,
  },
  subagentActive: {
    createFoldState(): EngineSubagentActiveFoldState {
      const data: PiFoldData = {
        active: createOrderedRecordMap<PendingSubagentRecord>(),
      }
      return { kind: 'pi', data }
    },
    foldLine(state, raw, fallbackMs) {
      foldPiPendingLine(state.data as PiFoldData, raw, fallbackMs)
    },
    snapshot(state) {
      return (state.data as PiFoldData).active.values()
    },
  },
}
