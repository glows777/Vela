/**
 * Pure engine argv builders, prompt builders, stdout/JSONL parsers, `agy` summary/pbtxt
 * helpers, and local binary resolution for Herdr `/btw` & `/side` side chat.
 */

import {
  accessSync,
  constants,
  lstatSync,
  realpathSync,
  rmSync,
  statSync,
} from 'node:fs'
import path from 'node:path'
import { getMainTranslator } from '../i18n.ts'
import { collectHydratedPathDirs } from '../login-shell-path.ts'
import { parseAgyTranscript } from './parsers/agy.ts'
import { asRecord, truncateUtf16, UUID_RE } from './parsers/normalize.ts'
import type { IndexedLine } from './parsers/types.ts'
import { isStrictlyInside } from './safe-fs.ts'

export const SIDE_CHAT_MAX_QUESTION_CHARS = 4_000
export const SIDE_CHAT_MAX_ANSWER_CHARS = 32_000
export const SIDE_CHAT_AGY_PRINT_S = 140
const BIRTH_GRACE_MS = 1_000
const SIDE_CHAT_SUMMARY_TURNS = 12
const SIDE_CHAT_SUMMARY_CHARS = 8_000
const AGY_SIDE_ID_RE = /side_question_cascade_ids:\s*"([0-9a-f-]{36})"/gi
const CLAUDE_PRINT_TAIL = [
  '--output-format',
  'json',
  '--tools',
  'Read,Grep,Glob',
  '--disable-slash-commands',
  '--strict-mcp-config',
] as const
const CODEX_EXEC_HEAD = [
  'codex',
  'exec',
  '--json',
  '--skip-git-repo-check',
  '-s',
  'read-only',
] as const
const PI_PRINT_TAIL = [
  '--mode',
  'json',
  '--tools',
  'read,grep,find,ls',
  '--no-mcp',
  '--offline',
] as const
const READONLY_RULE =
  '- Stay strictly read-only: do NOT edit, create, or delete files, do NOT run mutating commands, and do NOT continue or resume the main task.'

export type SideChatParseResult =
  | { ok: true; answer: string }
  | { ok: false; message: string }

export type CodexParseResult =
  | { ok: true; answer: string; threadId: string | null }
  | { ok: false; message: string; threadId: string | null }

export type AgyPrintParseResult =
  | { ok: true; response: string; conversationId: string | null }
  | { ok: false; message: string; conversationId: string | null }

export type SideChatExchangeSummary = { question: string; answer: string }

export const buildSideQuestionPrompt = (question: string): string =>
  [
    'The user is asking a quick /btw side question in a throwaway forked copy of this conversation.',
    'Rules:',
    '- Answer ONLY this side question clearly and concisely.',
    READONLY_RULE,
    '',
    question.trim(),
  ].join('\n')

export const buildSummarySideQuestionPrompt = (
  summary: string,
  question: string,
): string =>
  [
    'The user is asking a quick /btw side question about the ongoing conversation summarized below.',
    'Rules:',
    '- Answer ONLY this side question clearly and concisely based on the summary and read-only inspection if needed.',
    READONLY_RULE,
    '',
    '<main-conversation>',
    summary.trim() || '(No prior messages recorded yet.)',
    '</main-conversation>',
    '',
    question.trim(),
  ].join('\n')

export const buildFollowUpSideQuestionPrompt = (question: string): string =>
  `Follow-up side question (same throwaway side conversation, same read-only rules — do not edit files or continue the main task):\n\n${question.trim()}`

export const clampSideAnswer = (answer: string): string => {
  const trimmed = answer.trim()
  return trimmed.length <= SIDE_CHAT_MAX_ANSWER_CHARS
    ? trimmed
    : `${truncateUtf16(trimmed, SIDE_CHAT_MAX_ANSWER_CHARS)}\n… [truncated]`
}

export const clampSummaryText = (
  text: string,
  maxChars = SIDE_CHAT_SUMMARY_CHARS,
): string =>
  text.length <= maxChars
    ? text
    : `… [earlier turns omitted]\n\n${text.slice(-maxChars)}`

export const normalizeSingleLineQuestion = (question: string): string =>
  question.replace(/\s+/g, ' ').trim()

// --- Claude Code ---

export const buildClaudeForkArgv = (
  sessionId: string,
  copyId: string,
): string[] => [
  'claude',
  '-p',
  '--resume',
  sessionId,
  '--fork-session',
  '--session-id',
  copyId,
  ...CLAUDE_PRINT_TAIL,
]

export const buildClaudeResumeArgv = (copyId: string): string[] => [
  'claude',
  '-p',
  '--resume',
  copyId,
  ...CLAUDE_PRINT_TAIL,
]

export const buildClaudeEnv = (configDir?: string): Record<string, string> => ({
  CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1',
  ...(configDir ? { CLAUDE_CONFIG_DIR: configDir } : {}),
})

export function extractClaudeSessionCwd(headText: string): string | null {
  for (const rec of parseNdjsonRecords(headText)) {
    if (typeof rec.cwd === 'string' && rec.cwd.startsWith('/')) return rec.cwd
  }
  return null
}

function parseJsonObjectFromOutput(
  stdout: string,
): Record<string, unknown> | null {
  const trimmed = stdout.trim()
  if (!trimmed) return null
  try {
    const direct = asRecord(JSON.parse(trimmed))
    if (direct) return direct
  } catch {
    // Scan lines from end in case of leading warnings.
  }
  const lines = trimmed.split('\n')
  for (let i = lines.length - 1; i >= 0; i--) {
    const candidate = lines[i]!.trim()
    if (!candidate.startsWith('{')) continue
    try {
      const rec = asRecord(JSON.parse(candidate))
      if (rec) return rec
    } catch {
      // keep scanning
    }
  }
  return null
}

export function parseClaudeOutput(stdout: string): SideChatParseResult {
  const t = getMainTranslator()
  const rec = parseJsonObjectFromOutput(stdout)
  if (!rec) {
    return { ok: false, message: t('main.herdr.sideChat.claudeUnreadableJson') }
  }
  if (rec.is_error === true) {
    return {
      ok: false,
      message:
        typeof rec.result === 'string' && rec.result.trim()
          ? rec.result.trim()
          : 'Claude returned an error.',
    }
  }
  if (typeof rec.result !== 'string') {
    return { ok: false, message: t('main.herdr.sideChat.claudeNoText') }
  }
  const answer = rec.result.trim()
  return answer
    ? { ok: true, answer }
    : { ok: false, message: t('main.herdr.sideChat.claudeEmpty') }
}

// --- Codex ---

export const buildCodexForkArgv = (sessionId: string): string[] => [
  ...CODEX_EXEC_HEAD,
  'fork',
  sessionId,
  '-',
]

export const buildCodexResumeArgv = (copyId: string): string[] => [
  ...CODEX_EXEC_HEAD,
  'resume',
  copyId,
  '-',
]

export const buildCodexEnv = (codexHome?: string): Record<string, string> =>
  codexHome ? { CODEX_HOME: codexHome } : {}

/** Yields parsed plain-object JSON records from newline-delimited stdout. */
export function* parseNdjsonRecords(
  stdout: string,
): Generator<Record<string, unknown>> {
  for (const rawLine of stdout.split('\n')) {
    const trimmed = rawLine.trim()
    if (!trimmed) continue
    try {
      const rec = asRecord(JSON.parse(trimmed))
      if (rec) yield rec
    } catch {
      // ignore non-JSON lines
    }
  }
}

/** Formats recent user/assistant turns plus optional prior side Q/A into paragraph lines. */
export function formatTranscriptSummaryTurns(
  messages: readonly { role: string; text: string }[],
  maxTurns: number,
  priorExchanges?: readonly SideChatExchangeSummary[],
): string[] {
  const turns = messages
    .filter(
      (msg) =>
        (msg.role === 'user' || msg.role === 'assistant') &&
        msg.text.trim().length > 0,
    )
    .slice(-maxTurns)
    .map(
      (msg) =>
        `${msg.role === 'user' ? 'User' : 'Assistant'}: ${msg.text.trim()}`,
    )
  for (const ex of priorExchanges ?? []) {
    turns.push(
      `Prior side Q: ${ex.question.trim()}`,
      `Prior side A: ${ex.answer.trim()}`,
    )
  }
  return turns
}

export function parseCodexOutput(
  stdout: string,
  parentSessionId: string,
): CodexParseResult {
  let threadId: string | null = null
  let lastAnswer: string | null = null
  let turnFailedMessage: string | null = null
  let lastErrorMessage: string | null = null
  let turnCompleted = false
  const parentLower = parentSessionId.toLowerCase()

  for (const rec of parseNdjsonRecords(stdout)) {
    if (
      rec.type === 'thread.started' &&
      typeof rec.thread_id === 'string' &&
      UUID_RE.test(rec.thread_id) &&
      rec.thread_id.toLowerCase() !== parentLower
    ) {
      threadId = rec.thread_id
    } else if (rec.type === 'turn.failed' || rec.type === 'error') {
      const errMsg = asRecord(rec.error)?.message
      const detail =
        (typeof errMsg === 'string' && errMsg.trim()) ||
        (typeof rec.message === 'string' && rec.message.trim()) ||
        'Codex side question failed.'
      if (rec.type === 'turn.failed') turnFailedMessage = detail
      else lastErrorMessage = detail
    } else if (rec.type === 'turn.completed') {
      turnCompleted = true
    } else if (rec.type === 'item.completed') {
      const item = asRecord(rec.item)
      if (
        item?.type === 'agent_message' &&
        typeof item.text === 'string' &&
        item.text.trim()
      ) {
        lastAnswer = item.text.trim()
      }
    }
  }

  if (turnFailedMessage !== null) {
    return { ok: false, message: turnFailedMessage, threadId }
  }
  if (lastAnswer !== null && (turnCompleted || lastErrorMessage === null)) {
    return { ok: true, answer: lastAnswer, threadId }
  }
  return {
    ok: false,
    message:
      lastErrorMessage ??
      getMainTranslator()('main.herdr.sideChat.codexNoText'),
    threadId,
  }
}

// --- pi ---

export const resolvePiForkArg = (
  bindingPath: string,
  isRemote: boolean,
): string =>
  !isRemote || bindingPath.startsWith('/') || bindingPath.startsWith('~/')
    ? bindingPath
    : `~/${bindingPath}`

export const buildPiForkArgv = (
  forkPath: string,
  scratchDir: string,
): string[] => [
  'pi',
  '-p',
  '--fork',
  forkPath,
  '--session-dir',
  scratchDir,
  ...PI_PRINT_TAIL,
]

export const buildPiResumeArgv = (
  copyFile: string,
  scratchDir: string,
): string[] => [
  'pi',
  '-p',
  '--session',
  copyFile,
  '--session-dir',
  scratchDir,
  ...PI_PRINT_TAIL,
]

export const buildPiEnv = (agentDir?: string): Record<string, string> =>
  agentDir ? { PI_CODING_AGENT_DIR: agentDir } : {}

export function parsePiOutput(stdout: string): SideChatParseResult {
  let lastAnswer: string | null = null
  let lastError: string | null = null

  for (const rec of parseNdjsonRecords(stdout)) {
    if (rec.type !== 'message_end') continue
    const msg = asRecord(rec.message)
    if (msg?.role !== 'assistant') continue
    const stopReason = typeof msg.stopReason === 'string' ? msg.stopReason : ''
    if (stopReason === 'error' || stopReason === 'aborted') {
      lastAnswer = null
      lastError =
        typeof msg.errorMessage === 'string' && msg.errorMessage.trim()
          ? msg.errorMessage.trim()
          : `pi stopped with ${stopReason}.`
      continue
    }
    if (stopReason === 'toolUse') continue

    if (Array.isArray(msg.content)) {
      let hasToolCall = false
      const textParts: string[] = []
      for (const part of msg.content) {
        const partRec = asRecord(part)
        if (!partRec) continue
        if (partRec.type === 'toolCall') {
          hasToolCall = true
          break
        }
        if (partRec.type === 'text' && typeof partRec.text === 'string') {
          textParts.push(partRec.text)
        }
      }
      if (!hasToolCall && textParts.join('').trim()) {
        lastAnswer = textParts.join('').trim()
        lastError = null
      }
    } else if (typeof msg.content === 'string' && msg.content.trim()) {
      lastAnswer = msg.content.trim()
      lastError = null
    }
  }

  return lastAnswer !== null
    ? { ok: true, answer: lastAnswer }
    : {
        ok: false,
        message:
          lastError ?? getMainTranslator()('main.herdr.sideChat.piNoText'),
      }
}

// --- agy ---

export function parseAgySideIds(pbtxt: string): string[] {
  const seen = new Set<string>()
  for (const m of pbtxt.matchAll(AGY_SIDE_ID_RE)) {
    const candidate = m[1]!.toLowerCase()
    if (UUID_RE.test(candidate)) seen.add(candidate)
  }
  return [...seen]
}

const agyPrintBase = (printTimeoutSec: number): string[] => [
  'agy',
  '--output-format',
  'json',
  '--disable-slash-commands',
  '--print-timeout',
  `${Math.max(10, Math.floor(printTimeoutSec))}s`,
]

export const buildAgySummaryArgv = (
  summaryPrompt: string,
  printTimeoutSec = SIDE_CHAT_AGY_PRINT_S,
): string[] => [...agyPrintBase(printTimeoutSec), '-p', summaryPrompt]

export const buildAgyFollowUpArgv = (
  conversationId: string,
  followPrompt: string,
  printTimeoutSec = SIDE_CHAT_AGY_PRINT_S,
): string[] => [
  ...agyPrintBase(printTimeoutSec),
  '--conversation',
  conversationId,
  '-p',
  followPrompt,
]

export const buildAgyEnv = (agyDataDir?: string): Record<string, string> =>
  agyDataDir ? { ANTIGRAVITY_APP_DATA_DIR: agyDataDir } : {}

export function parseAgyPrintOutput(stdout: string): AgyPrintParseResult {
  const t = getMainTranslator()
  const rec = parseJsonObjectFromOutput(stdout)
  if (!rec) {
    return {
      ok: false,
      message: t('main.herdr.sideChat.agyUnreadableJson'),
      conversationId: null,
    }
  }
  const conversationId =
    typeof rec.conversation_id === 'string' && UUID_RE.test(rec.conversation_id)
      ? rec.conversation_id.toLowerCase()
      : null
  if (typeof rec.status === 'string' && rec.status !== 'SUCCESS') {
    const detail =
      (typeof rec.error === 'string' && rec.error.trim()) ||
      (typeof rec.message === 'string' && rec.message.trim()) ||
      `agy returned status ${rec.status}.`
    return { ok: false, message: detail, conversationId }
  }
  return typeof rec.response === 'string' && rec.response.trim()
    ? { ok: true, response: rec.response.trim(), conversationId }
    : { ok: false, message: t('main.herdr.sideChat.agyNoText'), conversationId }
}

const toIndexedLines = (jsonlText: string): IndexedLine[] =>
  jsonlText
    .split('\n')
    .map((raw, idx) => ({
      lineNumber: idx + 1,
      text: raw.endsWith('\r') ? raw.slice(0, -1) : raw,
    }))
    .filter((line) => line.text.trim().length > 0)

/** Extracts the latest completed, tool-free `PLANNER_RESPONSE` after the last user turn. */
export function extractLastAgyFinalAnswer(
  jsonlText: string,
  sessionId: string,
): string | null {
  const lines = toIndexedLines(jsonlText)
  if (lines.length === 0) return null
  const { messages } = parseAgyTranscript(lines, sessionId)
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i]!
    if (msg.role === 'user') break
    if (msg.role === 'assistant' && !msg.tools?.length && msg.text.trim()) {
      return msg.text.trim()
    }
  }
  return null
}

/** Builds a bounded summary of recent turns from an `agy` transcript plus optional prior side Q/A. */
export function buildAgySummaryFromTranscript(
  jsonlText: string,
  sessionId: string,
  priorExchanges?: readonly SideChatExchangeSummary[],
): string {
  const parsed = parseAgyTranscript(toIndexedLines(jsonlText), sessionId)
  return clampSummaryText(
    formatTranscriptSummaryTurns(
      parsed.messages,
      SIDE_CHAT_SUMMARY_TURNS,
      priorExchanges,
    ).join('\n\n'),
  )
}

// --- Local binary resolution ---

function defaultIsExecutable(candidate: string): boolean {
  try {
    if (!statSync(candidate).isFile()) return false
    accessSync(candidate, constants.X_OK)
    return true
  } catch {
    return false
  }
}

export type ResolveLocalBinaryOptions = {
  homeDir?: string
  env?: Record<string, string | undefined>
  loginPath?: string
  isExecutable?: (candidate: string) => boolean
}

export function buildLocalSpawnPath(
  binaryPath: string,
  options: ResolveLocalBinaryOptions = {},
): string {
  const binDir = path.dirname(binaryPath)
  const dirs = collectHydratedPathDirs(options)
  if (!dirs.includes(binDir)) dirs.unshift(binDir)
  return dirs.join(path.delimiter)
}

export function resolveLocalBinary(
  command: string,
  options: ResolveLocalBinaryOptions = {},
): string | null {
  const isExec = options.isExecutable ?? defaultIsExecutable
  if (path.isAbsolute(command)) return isExec(command) ? command : null
  for (const dir of collectHydratedPathDirs(options)) {
    const candidate = path.join(dir, command)
    if (isExec(candidate)) return candidate
  }
  return null
}

/** Verifies containment, no-symlink chains, birth-time bounds, and realpath containment for local cleanup targets. */
export function verifyLocalCleanupPaths(
  root: string,
  targets: readonly string[],
  sinceMs: number,
  extraSymlinkPaths: readonly string[] = [],
  escapeReason?: string,
):
  | { ok: true; alreadyGone?: boolean; targets?: string[] }
  | { ok: false; reason: string } {
  const realRoot = lstatSync(root, { throwIfNoEntry: false })
    ? realpathSync(root)
    : null
  for (const candidate of [...extraSymlinkPaths, ...targets]) {
    if (!isStrictlyInside(root, candidate)) {
      return {
        ok: false,
        reason: escapeReason ?? `Target escapes root: ${candidate}`,
      }
    }
    let current = root
    for (const seg of path
      .relative(root, candidate)
      .split(path.sep)
      .filter(Boolean)) {
      current = path.join(current, seg)
      const info = lstatSync(current, { throwIfNoEntry: false })
      if (!info) break
      if (info.isSymbolicLink()) {
        return {
          ok: false,
          reason: `Refusing to touch symlink path: ${current}`,
        }
      }
    }
  }
  let anyExists = false
  for (const target of targets) {
    const info = lstatSync(target, { throwIfNoEntry: false })
    if (!info) continue
    if (
      (info.birthtimeMs > 0 ? info.birthtimeMs : info.ctimeMs) <
      sinceMs - BIRTH_GRACE_MS
    ) {
      return {
        ok: false,
        reason: `Refusing to delete pre-existing entry: ${target}`,
      }
    }
    if (realRoot && !isStrictlyInside(realRoot, realpathSync(target))) {
      return {
        ok: false,
        reason: `Target realpath escapes allowed root: ${target}`,
      }
    }
    anyExists = true
  }
  return anyExists
    ? { ok: true, targets: [...targets] }
    : { ok: true, alreadyGone: true }
}

export async function removeCleanupTargets(
  machine: string | null,
  targets: readonly string[],
  execFn: (input: {
    machine: string | null
    argv: string[]
    env?: Record<string, string>
    timeoutMs?: number
  }) => Promise<{ code: number | null; stderr?: string }>,
  recursiveFlags?: readonly boolean[],
): Promise<boolean> {
  for (let i = 0; i < targets.length; i++) {
    const recursive = recursiveFlags ? recursiveFlags[i] : true
    if (machine === null) {
      rmSync(targets[i]!, { recursive, force: true })
    } else {
      const res = await execFn({
        machine,
        argv: ['rm', recursive ? '-rf' : '-f', '--', targets[i]!],
        timeoutMs: 15_000,
      })
      if (res.code !== 0) return false
    }
  }
  return true
}
