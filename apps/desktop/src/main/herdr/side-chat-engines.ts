/**
 * Pure engine argv builders, prompt builders, stdout/JSONL parsers, `agy` summary/pbtxt
 * helpers, and local binary resolution for Herdr `/btw` & `/side` side chat.
 * Kept free of `electron` imports so unit tests can exercise every engine directly under Bun.
 */

import { execFileSync } from 'node:child_process'
import { accessSync, constants, readdirSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import path from 'node:path'
import { parseAgyTranscript } from './parsers/agy.ts'
import { asRecord, truncateUtf16, UUID_RE } from './parsers/normalize.ts'
import type { IndexedLine } from './parsers/types.ts'

export const SIDE_CHAT_MAX_QUESTION_CHARS = 4_000
export const SIDE_CHAT_MAX_ANSWER_CHARS = 32_000
export const SIDE_CHAT_AGY_PRINT_S = 140
const SIDE_CHAT_AGY_SUMMARY_TURNS = 12
const SIDE_CHAT_AGY_SUMMARY_CHARS = 8_000

const AGY_SIDE_ID_RE = /side_question_cascade_ids:\s*"([0-9a-f-]{36})"/gi
const LOGIN_PATH_TIMEOUT_MS = 2_000

export type SideChatParseResult =
  | { ok: true; answer: string }
  | { ok: false; message: string }

export type CodexParseResult =
  | { ok: true; answer: string; threadId: string | null }
  | { ok: false; message: string; threadId: string | null }

export type AgyPrintParseResult =
  | { ok: true; response: string; conversationId: string | null }
  | { ok: false; message: string; conversationId: string | null }

export type SideChatExchangeSummary = {
  question: string
  answer: string
}

export function buildSideQuestionPrompt(question: string): string {
  return [
    'The user is asking a quick /btw side question in a throwaway forked copy of this conversation.',
    'Rules:',
    '- Answer ONLY this side question clearly and concisely.',
    '- Stay strictly read-only: do NOT edit, create, or delete files, do NOT run mutating commands, and do NOT continue or resume the main task.',
    '',
    question.trim(),
  ].join('\n')
}

export function buildSummarySideQuestionPrompt(
  summary: string,
  question: string,
): string {
  return [
    'The user is asking a quick /btw side question about the ongoing conversation summarized below.',
    'Rules:',
    '- Answer ONLY this side question clearly and concisely based on the summary and read-only inspection if needed.',
    '- Stay strictly read-only: do NOT edit, create, or delete files, do NOT run mutating commands, and do NOT continue or resume the main task.',
    '',
    '<main-conversation>',
    summary.trim() || '(No prior messages recorded yet.)',
    '</main-conversation>',
    '',
    question.trim(),
  ].join('\n')
}

export function buildFollowUpSideQuestionPrompt(question: string): string {
  return `Follow-up side question (same throwaway side conversation, same read-only rules — do not edit files or continue the main task):\n\n${question.trim()}`
}

export function clampSideAnswer(answer: string): string {
  const trimmed = answer.trim()
  if (trimmed.length <= SIDE_CHAT_MAX_ANSWER_CHARS) return trimmed
  return `${truncateUtf16(trimmed, SIDE_CHAT_MAX_ANSWER_CHARS)}\n… [truncated]`
}

export function normalizeSingleLineQuestion(question: string): string {
  return question.replace(/\s+/g, ' ').trim()
}

// --- Claude Code ---

export function buildClaudeForkArgv(
  sessionId: string,
  copyId: string,
): string[] {
  return [
    'claude',
    '-p',
    '--resume',
    sessionId,
    '--fork-session',
    '--session-id',
    copyId,
    '--output-format',
    'json',
    '--tools',
    'Read,Grep,Glob',
    '--disable-slash-commands',
    '--strict-mcp-config',
  ]
}

export function buildClaudeResumeArgv(copyId: string): string[] {
  return [
    'claude',
    '-p',
    '--resume',
    copyId,
    '--output-format',
    'json',
    '--tools',
    'Read,Grep,Glob',
    '--disable-slash-commands',
    '--strict-mcp-config',
  ]
}

export function buildClaudeEnv(configDir?: string): Record<string, string> {
  return {
    CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1',
    ...(configDir ? { CLAUDE_CONFIG_DIR: configDir } : {}),
  }
}

export function extractClaudeSessionCwd(headText: string): string | null {
  for (const rawLine of headText.split('\n')) {
    const trimmed = rawLine.trim()
    if (!trimmed) continue
    let parsed: unknown
    try {
      parsed = JSON.parse(trimmed)
    } catch {
      continue
    }
    const rec = asRecord(parsed)
    if (typeof rec?.cwd === 'string' && rec.cwd.startsWith('/')) {
      return rec.cwd
    }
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
    // Fall through to scan lines from the end in case of leading warnings.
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
  const rec = parseJsonObjectFromOutput(stdout)
  if (!rec) {
    return { ok: false, message: 'Claude returned unreadable JSON output.' }
  }
  if (rec.is_error === true) {
    const detail =
      typeof rec.result === 'string' && rec.result.trim()
        ? rec.result.trim()
        : 'Claude returned an error.'
    return { ok: false, message: detail }
  }
  if (typeof rec.result !== 'string') {
    return { ok: false, message: 'Claude did not return a text answer.' }
  }
  const answer = rec.result.trim()
  if (!answer) {
    return { ok: false, message: 'Claude returned an empty answer.' }
  }
  return { ok: true, answer }
}

// --- Codex ---

export function buildCodexForkArgv(sessionId: string): string[] {
  return [
    'codex',
    'exec',
    '--json',
    '--skip-git-repo-check',
    '-s',
    'read-only',
    'fork',
    sessionId,
    '-',
  ]
}

export function buildCodexResumeArgv(copyId: string): string[] {
  return [
    'codex',
    'exec',
    '--json',
    '--skip-git-repo-check',
    '-s',
    'read-only',
    'resume',
    copyId,
    '-',
  ]
}

export function buildCodexEnv(codexHome?: string): Record<string, string> {
  return codexHome ? { CODEX_HOME: codexHome } : {}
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

  for (const rawLine of stdout.split('\n')) {
    const trimmed = rawLine.trim()
    if (!trimmed) continue
    let parsed: unknown
    try {
      parsed = JSON.parse(trimmed)
    } catch {
      continue
    }
    const rec = asRecord(parsed)
    if (!rec || typeof rec.type !== 'string') continue

    if (
      rec.type === 'thread.started' &&
      typeof rec.thread_id === 'string' &&
      UUID_RE.test(rec.thread_id) &&
      rec.thread_id.toLowerCase() !== parentLower
    ) {
      threadId = rec.thread_id
      continue
    }

    if (rec.type === 'turn.failed' || rec.type === 'error') {
      const errObj = asRecord(rec.error)
      const detail =
        (typeof errObj?.message === 'string' && errObj.message.trim()) ||
        (typeof rec.message === 'string' && rec.message.trim()) ||
        'Codex side question failed.'
      if (rec.type === 'turn.failed') {
        turnFailedMessage = detail
      } else {
        lastErrorMessage = detail
      }
      continue
    }

    if (rec.type === 'turn.completed') {
      turnCompleted = true
      continue
    }

    if (rec.type === 'item.completed') {
      const item = asRecord(rec.item)
      if (item?.type === 'agent_message' && typeof item.text === 'string') {
        const text = item.text.trim()
        if (text) lastAnswer = text
      }
    }
  }

  if (turnFailedMessage !== null) {
    return { ok: false, message: turnFailedMessage, threadId }
  }
  if (lastAnswer !== null && (turnCompleted || lastErrorMessage === null)) {
    return { ok: true, answer: lastAnswer, threadId }
  }
  if (lastErrorMessage !== null) {
    return { ok: false, message: lastErrorMessage, threadId }
  }
  return {
    ok: false,
    message: 'Codex did not return a text answer.',
    threadId,
  }
}

// --- pi ---

export function resolvePiForkArg(
  bindingPath: string,
  isRemote: boolean,
): string {
  if (!isRemote) return bindingPath
  if (bindingPath.startsWith('/') || bindingPath.startsWith('~/')) {
    return bindingPath
  }
  return `~/${bindingPath}`
}

export function buildPiForkArgv(
  forkPath: string,
  scratchDir: string,
): string[] {
  return [
    'pi',
    '-p',
    '--fork',
    forkPath,
    '--session-dir',
    scratchDir,
    '--mode',
    'json',
    '--tools',
    'read,grep,find,ls',
    '--no-mcp',
    '--offline',
  ]
}

export function buildPiResumeArgv(
  copyFile: string,
  scratchDir: string,
): string[] {
  return [
    'pi',
    '-p',
    '--session',
    copyFile,
    '--session-dir',
    scratchDir,
    '--mode',
    'json',
    '--tools',
    'read,grep,find,ls',
    '--no-mcp',
    '--offline',
  ]
}

export function buildPiEnv(agentDir?: string): Record<string, string> {
  return agentDir ? { PI_CODING_AGENT_DIR: agentDir } : {}
}

export function parsePiOutput(stdout: string): SideChatParseResult {
  let lastAnswer: string | null = null
  let lastError: string | null = null

  for (const rawLine of stdout.split('\n')) {
    const trimmed = rawLine.trim()
    if (!trimmed) continue
    let parsed: unknown
    try {
      parsed = JSON.parse(trimmed)
    } catch {
      continue
    }
    const rec = asRecord(parsed)
    if (rec?.type !== 'message_end') continue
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
      if (hasToolCall) continue
      const joined = textParts.join('').trim()
      if (joined) {
        lastAnswer = joined
        lastError = null
      }
    } else if (typeof msg.content === 'string' && msg.content.trim()) {
      lastAnswer = msg.content.trim()
      lastError = null
    }
  }

  if (lastAnswer !== null) return { ok: true, answer: lastAnswer }
  if (lastError !== null) return { ok: false, message: lastError }
  return { ok: false, message: 'pi did not return a final text answer.' }
}

// --- agy ---

export function parseAgySideIds(pbtxt: string): string[] {
  const seen = new Set<string>()
  const ids: string[] = []
  AGY_SIDE_ID_RE.lastIndex = 0
  for (
    let match = AGY_SIDE_ID_RE.exec(pbtxt);
    match;
    match = AGY_SIDE_ID_RE.exec(pbtxt)
  ) {
    const candidate = match[1]!.toLowerCase()
    if (UUID_RE.test(candidate) && !seen.has(candidate)) {
      seen.add(candidate)
      ids.push(candidate)
    }
  }
  return ids
}

export function buildAgySummaryArgv(
  summaryPrompt: string,
  printTimeoutSec = SIDE_CHAT_AGY_PRINT_S,
): string[] {
  const sec = Math.max(10, Math.floor(printTimeoutSec))
  return [
    'agy',
    '--output-format',
    'json',
    '--disable-slash-commands',
    '--print-timeout',
    `${sec}s`,
    '-p',
    summaryPrompt,
  ]
}

export function buildAgyFollowUpArgv(
  conversationId: string,
  followPrompt: string,
  printTimeoutSec = SIDE_CHAT_AGY_PRINT_S,
): string[] {
  const sec = Math.max(10, Math.floor(printTimeoutSec))
  return [
    'agy',
    '--output-format',
    'json',
    '--disable-slash-commands',
    '--print-timeout',
    `${sec}s`,
    '--conversation',
    conversationId,
    '-p',
    followPrompt,
  ]
}

export function buildAgyEnv(agyDataDir?: string): Record<string, string> {
  return agyDataDir ? { ANTIGRAVITY_APP_DATA_DIR: agyDataDir } : {}
}

export function parseAgyPrintOutput(stdout: string): AgyPrintParseResult {
  const rec = parseJsonObjectFromOutput(stdout)
  if (!rec) {
    return {
      ok: false,
      message: 'agy returned unreadable JSON output.',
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
  if (typeof rec.response !== 'string' || !rec.response.trim()) {
    return {
      ok: false,
      message: 'agy did not return a text response.',
      conversationId,
    }
  }
  return { ok: true, response: rec.response.trim(), conversationId }
}

function toIndexedLines(jsonlText: string): IndexedLine[] {
  return jsonlText
    .split('\n')
    .map((raw, idx) => ({
      lineNumber: idx + 1,
      text: raw.endsWith('\r') ? raw.slice(0, -1) : raw,
    }))
    .filter((line) => line.text.trim().length > 0)
}

/** Extracts the latest completed, tool-free `PLANNER_RESPONSE` after the last user turn. */
export function extractLastAgyFinalAnswer(
  jsonlText: string,
  sessionId: string,
): string | null {
  const lines = toIndexedLines(jsonlText)
  if (lines.length === 0) return null
  const parsed = parseAgyTranscript(lines, sessionId)
  for (let i = parsed.messages.length - 1; i >= 0; i--) {
    const msg = parsed.messages[i]!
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
  const lines = toIndexedLines(jsonlText)
  const parsed = parseAgyTranscript(lines, sessionId)
  const turns = parsed.messages
    .filter(
      (msg) =>
        (msg.role === 'user' || msg.role === 'assistant') &&
        msg.text.trim().length > 0,
    )
    .slice(-SIDE_CHAT_AGY_SUMMARY_TURNS)
    .map((msg) => {
      const speaker = msg.role === 'user' ? 'User' : 'Assistant'
      return `${speaker}: ${msg.text.trim()}`
    })

  if (priorExchanges?.length) {
    for (const ex of priorExchanges) {
      turns.push(`Prior side Q: ${ex.question.trim()}`)
      turns.push(`Prior side A: ${ex.answer.trim()}`)
    }
  }

  const joined = turns.join('\n\n')
  if (joined.length <= SIDE_CHAT_AGY_SUMMARY_CHARS) return joined
  return `… [earlier turns omitted]\n\n${joined.slice(-SIDE_CHAT_AGY_SUMMARY_CHARS)}`
}

// --- Local binary resolution ---

let cachedLoginShellPath: string | null = null

function defaultIsExecutable(candidate: string): boolean {
  try {
    if (!statSync(candidate).isFile()) return false
    accessSync(candidate, constants.X_OK)
    return true
  } catch {
    return false
  }
}

const PATH_START_MARK = '__VELA_PATH_START__'
const PATH_END_MARK = '__VELA_PATH_END__'

function readLoginShellPath(env: Record<string, string | undefined>): string {
  if (cachedLoginShellPath !== null) return cachedLoginShellPath
  const shell = env.SHELL?.trim()
  if (!shell || !path.isAbsolute(shell)) {
    cachedLoginShellPath = ''
    return ''
  }
  const isFish = path.basename(shell).toLowerCase() === 'fish'
  const cmd = isFish
    ? `printf '${PATH_START_MARK}%s${PATH_END_MARK}' (string join : $PATH)`
    : `printf '${PATH_START_MARK}%s${PATH_END_MARK}' "$PATH"`
  try {
    const out = execFileSync(shell, ['-lc', cmd], {
      timeout: LOGIN_PATH_TIMEOUT_MS,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    })
    const start = out.indexOf(PATH_START_MARK)
    const end =
      start >= 0
        ? out.indexOf(PATH_END_MARK, start + PATH_START_MARK.length)
        : -1
    cachedLoginShellPath =
      start >= 0 && end >= 0
        ? out.slice(start + PATH_START_MARK.length, end).trim()
        : ''
  } catch {
    cachedLoginShellPath = ''
  }
  return cachedLoginShellPath
}

function listNvmBinDirs(homeDir: string): string[] {
  const versionsDir = path.join(homeDir, '.nvm', 'versions', 'node')
  try {
    return readdirSync(versionsDir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .sort()
      .reverse()
      .map((name) => path.join(versionsDir, name, 'bin'))
  } catch {
    return []
  }
}

export type ResolveLocalBinaryOptions = {
  homeDir?: string
  env?: Record<string, string | undefined>
  /** Override login-shell `$PATH` lookup (primarily for deterministic unit tests). */
  loginPath?: string
  /** Override executable check (primarily for deterministic unit tests). */
  isExecutable?: (candidate: string) => boolean
}

function collectLocalPathDirs(
  options: ResolveLocalBinaryOptions = {},
): string[] {
  const home = options.homeDir ?? homedir()
  const env = options.env ?? process.env
  const loginPath =
    options.loginPath !== undefined
      ? options.loginPath
      : readLoginShellPath(env)

  const dirs: string[] = []
  for (const rawPath of [env.PATH ?? '', loginPath]) {
    if (!rawPath) continue
    for (const dir of rawPath.split(path.delimiter)) {
      if (dir) dirs.push(dir)
    }
  }
  dirs.push(
    path.join(home, '.local', 'bin'),
    '/opt/homebrew/bin',
    '/usr/local/bin',
    ...listNvmBinDirs(home),
  )

  const seen = new Set<string>()
  const unique: string[] = []
  for (const dir of dirs) {
    if (seen.has(dir)) continue
    seen.add(dir)
    unique.push(dir)
  }
  return unique
}

/**
 * Builds a complete `PATH` for local side-chat spawns (preserving login-shell and
 * standard install dirs so `#!/usr/bin/env node` shims work inside packaged `.app` builds).
 */
export function buildLocalSpawnPath(
  binaryPath: string,
  options: ResolveLocalBinaryOptions = {},
): string {
  const binDir = path.dirname(binaryPath)
  const dirs = collectLocalPathDirs(options)
  if (!dirs.includes(binDir)) dirs.unshift(binDir)
  return dirs.join(path.delimiter)
}

/**
 * Resolves a local CLI binary even when launched from a packaged macOS `.app`
 * whose `process.env.PATH` lacks user install directories.
 */
export function resolveLocalBinary(
  command: string,
  options: ResolveLocalBinaryOptions = {},
): string | null {
  const isExec = options.isExecutable ?? defaultIsExecutable
  if (path.isAbsolute(command)) {
    return isExec(command) ? command : null
  }
  for (const dir of collectLocalPathDirs(options)) {
    const candidate = path.join(dir, command)
    if (isExec(candidate)) return candidate
  }
  return null
}
