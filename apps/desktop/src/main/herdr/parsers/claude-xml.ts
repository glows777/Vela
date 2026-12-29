/**
 * Pure XML & scripted-output extraction helpers for Claude Code JSONL transcripts:
 * - `<command-name>` / `<command-args>` + `<local-command-stdout>` / `<local-command-stderr>`
 * - `<bash-input>` + `<bash-stdout>` / `<bash-stderr>`
 * - `Set model to` / `Set effort level to` metadata extraction
 * - Code Mode scripted `Bash` `toolUseResult.stdout`/`stderr` fallback
 * - Async `<task-notification>` settlement
 */

import type { MessageToolCall } from '../../../shared/bridge.ts'
import { extractClaudeSetModelTarget } from '../adapters/claude/fallback-picker.ts'
import { stripAnsi } from '../ansi.ts'
import {
  asRecord,
  extractTextContent,
  sanitizeToolOutput,
} from './normalize.ts'

const LOCAL_STDOUT_RE =
  /<local-command-stdout>([\s\S]*?)<\/local-command-stdout>/gi
const LOCAL_CAVEAT_RE =
  /<local-command-caveat>[\s\S]*?<\/local-command-caveat>/gi
const SYSTEM_REMINDER_RE = /<system-reminder>[\s\S]*?<\/system-reminder>/gi
const COMMAND_NAME_RE = /<command-name>([\s\S]*?)<\/command-name>/i
const COMMAND_ARGS_RE = /<command-args>([\s\S]*?)<\/command-args>/i
const COMMAND_MESSAGE_RE = /<command-message>[\s\S]*?<\/command-message>/gi
const LOCAL_OUT_RE =
  /<local-command-(?:stdout|stderr)>([\s\S]*?)<\/local-command-(?:stdout|stderr)>/gi
const BASH_INPUT_RE = /<bash-input>([\s\S]*?)<\/bash-input>/i
const BASH_OUT_RE =
  /<bash-(?:stdout|stderr)>([\s\S]*?)<\/bash-(?:stdout|stderr)>/gi
const LEADING_CLAUDE_WRAPPER_RE =
  /^(?:\s*(?:<local-command-caveat>[\s\S]*?<\/local-command-caveat>|<system-reminder>[\s\S]*?<\/system-reminder>|<command-message>[\s\S]*?<\/command-message>))+\s*/i
const LEADING_CLAUDE_CMD_TAG_RE =
  /^<(?:command-name|command-args|local-command-(?:stdout|stderr)|bash-(?:input|stdout|stderr))>/i
const SET_MODEL_RE =
  /\b(?:Set model to|Kept model as)\s+(?:`([^`]+)`|"([^"]+)"|([^\r\n]+))/i
const SET_EFFORT_RE =
  /\b(?:Set effort(?: level)? to|Effort(?: level)? set to)\s+(off|none|minimal|extra-low|low|medium|high|xhigh|max)\b/i
const TASK_TOOL_USE_ID_RE =
  /<tool-use-id>\s*([A-Za-z0-9_-]{1,128})\s*<\/tool-use-id>/
const TASK_ID_RE = /<task-id>\s*([A-Za-z0-9_-]{1,64})\s*<\/task-id>/
const TASK_STATUS_RE = /<status>\s*([^<\n]+?)\s*<\/status>/i
const TASK_SUMMARY_RE =
  /<task-notification>[\s\S]*?<summary>([\s\S]*?)<\/summary>/
const TASK_RESULT_RE = /<task-notification>[\s\S]*?<result>([\s\S]*?)<\/result>/
const TASK_OUTPUT_FILE_RE = /<output-file>\s*([^<\n]+?)\s*<\/output-file>/

export type RunningClaudeBgTool = {
  call: MessageToolCall
  agentId: string
}

export type ParsedClaudeCommandXml = {
  matched: boolean
  kind?: 'slash' | 'bash'
  command?: string
  output: string
  remainingText: string
}

function unescapeSimpleXml(text: string): string {
  return text
    .replaceAll('&lt;', '<')
    .replaceAll('&gt;', '>')
    .replaceAll('&quot;', '"')
    .replaceAll('&apos;', "'")
    .replaceAll('&amp;', '&')
}

function isClaudeSubagentNotification(
  summary: string,
  outputFile: string,
): boolean {
  if (summary.startsWith('Agent ') || summary.startsWith('Subagent ')) {
    return true
  }
  return outputFile.replaceAll('\\', '/').includes('/subagents/')
}

export function settleClaudeTaskNotification(
  joinedText: string,
  runningBg: Map<string, RunningClaudeBgTool>,
  runningBgOrder: string[],
): void {
  if (!joinedText.includes('<task-notification>') || runningBg.size === 0) {
    return
  }
  const notifToolUseId = TASK_TOOL_USE_ID_RE.exec(joinedText)?.[1] ?? ''
  const notifTaskId = TASK_ID_RE.exec(joinedText)?.[1] ?? ''
  const notifStatus = (TASK_STATUS_RE.exec(joinedText)?.[1] ?? '')
    .trim()
    .toLowerCase()
  const notifSummary = unescapeSimpleXml(
    TASK_SUMMARY_RE.exec(joinedText)?.[1] ?? '',
  ).trim()
  const notifResult = unescapeSimpleXml(
    TASK_RESULT_RE.exec(joinedText)?.[1] ?? '',
  ).trim()
  const notifOut = TASK_OUTPUT_FILE_RE.exec(joinedText)?.[1] ?? ''

  let matchedKey: string | undefined
  if (notifToolUseId && runningBg.has(notifToolUseId)) {
    matchedKey = notifToolUseId
  }
  if (!matchedKey && notifTaskId) {
    for (const key of runningBgOrder) {
      const entry = runningBg.get(key)
      if (
        entry &&
        (entry.agentId === notifTaskId || entry.call.id === notifTaskId)
      ) {
        matchedKey = key
        break
      }
    }
  }
  if (
    !matchedKey &&
    !notifToolUseId &&
    isClaudeSubagentNotification(notifSummary, notifOut)
  ) {
    for (const key of runningBgOrder) {
      const entry = runningBg.get(key)
      if (entry && !entry.agentId) {
        matchedKey = key
        break
      }
    }
  }
  if (!matchedKey) return
  const entry = runningBg.get(matchedKey)
  runningBg.delete(matchedKey)
  const idx = runningBgOrder.indexOf(matchedKey)
  if (idx >= 0) runningBgOrder.splice(idx, 1)
  if (!entry) return

  const failed = notifStatus === 'failed' || notifStatus === 'error'
  entry.call.isError = failed
  entry.call.status = failed ? 'error' : 'done'
  const detail = notifResult || notifSummary
  if (detail) {
    entry.call.output = sanitizeToolOutput(detail)
  }
}

function extractClaudeSetModel(raw: string): string | null {
  const m = SET_MODEL_RE.exec(raw)
  return m ? extractClaudeSetModelTarget(m) : null
}

export function parseClaudeLocalStdout(content: unknown): {
  model?: string
  effort?: string
} {
  const rawText = extractTextContent(content)
  if (!rawText.includes('<local-command-stdout>')) return {}
  let model: string | undefined
  let effort: string | undefined
  LOCAL_STDOUT_RE.lastIndex = 0
  for (
    let match = LOCAL_STDOUT_RE.exec(rawText);
    match;
    match = LOCAL_STDOUT_RE.exec(rawText)
  ) {
    const body = stripAnsi(match[1]!, 'basic').trim()
    const nextModel = extractClaudeSetModel(body)
    if (nextModel) model = nextModel
    const effortMatch = SET_EFFORT_RE.exec(body)
    if (effortMatch?.[1]) effort = effortMatch[1].toLowerCase()
  }
  return { ...(model ? { model } : {}), ...(effort ? { effort } : {}) }
}

function normalizeXmlCommandOutput(chunks: readonly string[]): string {
  if (chunks.length === 0) return ''
  const cleaned = chunks
    .map((chunk) =>
      stripAnsi(chunk, 'basic')
        .replace(/\r\n?/g, '\n')
        .replace(/[ \t]+$/gm, '')
        .replace(/^\n+/, '')
        .trimEnd(),
    )
    .filter((chunk) => chunk.trim().length > 0)
  return sanitizeToolOutput(cleaned.join('\n'))
}

export function extractClaudeCommandXml(
  rawText: string,
): ParsedClaudeCommandXml {
  if (
    !rawText.includes('<command-name>') &&
    !rawText.includes('<local-command-') &&
    !rawText.includes('<bash-')
  ) {
    return { matched: false, output: '', remainingText: rawText }
  }

  const trimmedStart = rawText.trimStart()
  const afterLeadingWrappers = trimmedStart
    .replace(LEADING_CLAUDE_WRAPPER_RE, '')
    .trimStart()
  const isCaveatOnly =
    trimmedStart.startsWith('<local-command-caveat>') &&
    afterLeadingWrappers.length === 0
  if (!isCaveatOnly && !LEADING_CLAUDE_CMD_TAG_RE.test(afterLeadingWrappers)) {
    return { matched: false, output: '', remainingText: rawText }
  }

  let working = rawText
    .replace(LOCAL_CAVEAT_RE, '')
    .replace(SYSTEM_REMINDER_RE, '')
  let matched = isCaveatOnly
  let kind: 'slash' | 'bash' | undefined
  let command: string | undefined
  const outChunks: string[] = []

  const bashIn = BASH_INPUT_RE.exec(working)
  if (bashIn) {
    matched = true
    kind = 'bash'
    const cmd = stripAnsi(bashIn[1]!, 'basic').trim()
    if (cmd) command = cmd.startsWith('!') ? cmd : `!${cmd}`
  }

  BASH_OUT_RE.lastIndex = 0
  for (
    let m = BASH_OUT_RE.exec(working);
    m !== null;
    m = BASH_OUT_RE.exec(working)
  ) {
    matched = true
    kind ??= 'bash'
    outChunks.push(m[1]!)
  }

  const cmdName = COMMAND_NAME_RE.exec(working)
  if (cmdName) {
    matched = true
    kind ??= 'slash'
    let cmd = stripAnsi(cmdName[1]!, 'basic').trim()
    if (cmd && !cmd.startsWith('/')) cmd = `/${cmd}`
    const cmdArgs = COMMAND_ARGS_RE.exec(working)
    const args = cmdArgs ? stripAnsi(cmdArgs[1]!, 'basic').trim() : ''
    if (cmd && args) cmd = `${cmd} ${args}`
    if (cmd) command = cmd
  }

  LOCAL_OUT_RE.lastIndex = 0
  for (
    let m = LOCAL_OUT_RE.exec(working);
    m !== null;
    m = LOCAL_OUT_RE.exec(working)
  ) {
    matched = true
    kind ??= 'slash'
    outChunks.push(m[1]!)
  }

  if (!matched) {
    return { matched: false, output: '', remainingText: rawText }
  }

  working = working
    .replace(BASH_INPUT_RE, '')
    .replace(BASH_OUT_RE, '')
    .replace(COMMAND_NAME_RE, '')
    .replace(COMMAND_ARGS_RE, '')
    .replace(COMMAND_MESSAGE_RE, '')
    .replace(LOCAL_OUT_RE, '')
    .trim()

  if (kind === 'bash' && working.length > 0) {
    return { matched: false, output: '', remainingText: rawText }
  }

  return {
    matched: true,
    ...(kind ? { kind } : {}),
    ...(command ? { command } : {}),
    output: normalizeXmlCommandOutput(outChunks),
    remainingText: working,
  }
}

export function extractScriptedBashFallback(
  blocks: readonly unknown[],
  toolUseResult: Record<string, unknown> | null,
): string {
  if (!toolUseResult || toolUseResult.isImage === true) return ''
  let resultCount = 0
  for (const item of blocks) {
    if (asRecord(item)?.type === 'tool_result') resultCount++
  }
  if (resultCount !== 1) return ''
  const out: string[] = []
  for (const key of ['stdout', 'stderr'] as const) {
    const val = toolUseResult[key]
    if (typeof val === 'string' && val.length > 0) out.push(val)
  }
  return out.join('\n')
}
