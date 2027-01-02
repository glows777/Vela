/**
 * Pure deterministic friction and git-rework signal detector for `afterturn`
 * skill auto-extraction.
 *
 * Inspects settled tool invocations across all 5 engines (Claude, Codex, Agy,
 * Pi, Vela) and concise user correction turns following assistant replies.
 * Zero LLM calls, zero I/O, strictly Electron-free.
 */

import type { Message, MessageToolCall } from '../../shared/bridge.ts'
import { normalizeStepSummaryToolName } from '../../shared/herdr-step-summary.ts'
import { parseProjectForwardedMessage } from '../../shared/projects-forwarded.ts'

export const FRICTION_MIN_TOOL_CALLS = 3
const GIT_REWORK_TRIGGER_THRESHOLD = 2
const CORRECTION_TURN_TRIGGER_THRESHOLD = 2
const MAX_CORRECTION_TURN_CHARS = 280
const MAX_FRICTION_SUMMARY_LINES = 3
const MAX_FRICTION_SUMMARY_LINE_CHARS = 140
const MAX_SHELL_UNWRAP_DEPTH = 2

const TOOL_PREFIX_RE = /^(?:default_api:|functions\.|mcp_tools_)/
const ENV_ASSIGNMENT_RE = /^[A-Za-z_][A-Za-z0-9_]*=/
const SHELL_C_FLAG_RE = /^-[a-z]*c[a-z]*$/
const HEREDOC_RE = /<<(-)?\s*(?:'([^']+)'|"([^"]+)"|\\?([A-Za-z0-9_.-]+))/g
const SHELL_BASENAMES = new Set(['sh', 'bash', 'zsh'])
const COMMAND_INPUT_KEYS = ['command', 'CommandLine', 'cmd'] as const

const GIT_GLOBAL_VALUE_OPTS = new Set([
  '-C',
  '-c',
  '--git-dir',
  '--work-tree',
  '--namespace',
  '--super-prefix',
  '--config-env',
])

const SYNTHETIC_USER_PREFIXES = [
  '[Wake Context',
  '[Cross-Project Message',
  '[Routine:',
  '# Project Main Coordinator Handoff',
  '[Background note]',
  '[Request interrupted',
] as const

const HERDR_SUBAGENT_RELAY_RE = /^>\s+\*\*From `[^`]+`\*\*/
const HERDR_HC_TAG_RE = /<hc\b/i
const CLAUDE_SYNTHETIC_TAG_RE =
  /<(?:task-notification|teammate-message|system-reminder)\b/i

const EN_CORRECTION_PATTERNS: readonly RegExp[] = [
  /\bstill\s+(?:broken|failing|fails|failed|buggy|wrong|not\s+working|errors?|errored)\b/i,
  /\bdid(?:n['’]t| not)\s+(?:fix|work|help|resolve|solve)\b/i,
  /\b(?:doesn['’]t|does not|won['’]t|will not)\s+work\b/i,
  /\bnot\s+(?:fixed|working|resolved)\b/i,
  /\byou\s+(?:broke|missed|reverted)\b/i,
  /\bactually\s*,?\s*no\b/i,
  /\b(?:that['’]?s|this\s+is|it['’]?s|you(?:['’]re|\s+are)|still|went)\s+wrong\b/i,
  /^(?:no[,.\s!]+)?wrong\b/i,
  /(?<!\b(?:test|check|handle|reject|for|nothing|not)\s+)wrong\s+(?:file|branch|path|repo|approach|answer|output|result|behaviou?r)\b/i,
  /\b(?:i|we)\s+(?:just\s+|already\s+)?reverted\b/i,
  /\b(?:i|we)\s+had\s+to\s+revert\b/i,
  /\b(?:please\s+|let['’]?s\s+)?revert\s+(?:this|that|it|the\s+(?:last|previous|change|commit|patch|pr))\b/i,
  /^\s*reverted\b/i,
]

const ZH_CORRECTION_PATTERNS: readonly RegExp[] = [
  /还是失败/,
  /没修好/,
  /(?:^|[，,。！!？?；;：:\s]|这[个里边儿]?|结果|逻辑|方向|格式|顺序|类型|颜色|样式|位置|数值|改得|写得|算得|还是|根本|完全|明显|好像|看着|感觉)不对(?:$|(?=[，,。！!？?；;：:\s]|了|劲|啊|吧|哦|呀|呢))/,
  /搞错了/,
  /没生效/,
  /(?:先|还是|请|帮我|帮忙|已经|只好|只能|赶紧|快|立刻|马上|直接)回滚/,
  /^回滚(?:吧|一下|掉|这个|刚才|上次|到|$|[，,。！!])/,
  /还是报错/,
  /怪怪的/,
  /还是不行/,
  /没解决/,
  /改错了/,
  /写错了/,
  /又挂了/,
]

const ZH_CONDITIONAL_FAIL_RE =
  /(?:如果|要是|假如|倘若|若|当|万一)[^，,。；;！!？?]*失败了/
const ZH_HYPOTHETICAL_FAIL_SUFFIX_RE =
  /失败了\s*(?:就|再|则|的话|怎么|如何|要|会|可以|需要)/
const ZH_SELF_UNTRIED_RE =
  /(?:我|俺|自己|大家|用户|以前|之前|从来|从|还)\s*没试过/

type GitReworkKind =
  | 'git revert'
  | 'git reset'
  | 'git restore'
  | 'git checkout --'

export type SessionFrictionSignals = {
  hasFriction: boolean
  gitReworkCount: number
  correctionTurnCount: number
  summaryLines: string[]
}

function isShellToolName(name: string): boolean {
  if (normalizeStepSummaryToolName(name) === 'Bash') return true
  const cleaned = name.trim().replace(TOOL_PREFIX_RE, '').toLowerCase()
  return cleaned === 'shell_command'
}

type ExtractedShellCommand =
  | { kind: 'script'; script: string }
  | { kind: 'argv'; argv: string[] }

function extractShellCommand(
  tool: MessageToolCall,
): ExtractedShellCommand | null {
  if (!isShellToolName(tool.name)) return null
  const { input } = tool
  if (typeof input === 'string') {
    const trimmed = input.trim()
    return trimmed ? { kind: 'script', script: trimmed } : null
  }
  if (!input || typeof input !== 'object' || Array.isArray(input)) return null
  const rec = input as Record<string, unknown>
  for (const key of COMMAND_INPUT_KEYS) {
    const value = rec[key]
    if (typeof value === 'string' && value.trim()) {
      return { kind: 'script', script: value.trim() }
    }
    if (Array.isArray(value)) {
      const parts = value
        .filter((entry): entry is string => typeof entry === 'string')
        .map((entry) => entry.trim())
        .filter(Boolean)
      if (parts.length > 0) {
        return { kind: 'argv', argv: parts }
      }
    }
  }
  return null
}

function commandBasename(token: string): string {
  const slash = Math.max(token.lastIndexOf('/'), token.lastIndexOf('\\'))
  return (slash >= 0 ? token.slice(slash + 1) : token).toLowerCase()
}

/** Strips heredoc body lines so quoted documentation or PR text is never parsed as shell commands. */
function stripHeredocBodies(script: string): string {
  const lines = script.split(/\r?\n/)
  const kept: string[] = []
  const pending: Array<{ delimiter: string; stripTabs: boolean }> = []

  const hasClosingDelimiter = (
    fromIndex: number,
    delimiter: string,
    stripTabs: boolean,
  ): boolean => {
    for (let j = fromIndex; j < lines.length; j++) {
      const candidate = stripTabs ? lines[j]!.replace(/^\t+/, '') : lines[j]!
      if (candidate === delimiter) return true
    }
    return false
  }

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!
    if (pending.length > 0) {
      const current = pending[0]!
      const candidate = current.stripTabs ? line.replace(/^\t+/, '') : line
      if (candidate === current.delimiter) {
        pending.shift()
      }
      continue
    }
    kept.push(line)

    HEREDOC_RE.lastIndex = 0
    for (
      let match = HEREDOC_RE.exec(line);
      match !== null;
      match = HEREDOC_RE.exec(line)
    ) {
      // Ignore `<<<` bash here-strings.
      if (line[match.index - 1] === '<' || line[match.index + 2] === '<') {
        continue
      }
      const delimiter = match[2] ?? match[3] ?? match[4] ?? ''
      const stripTabs = match[1] === '-'
      if (delimiter && hasClosingDelimiter(i + 1, delimiter, stripTabs)) {
        pending.push({ delimiter, stripTabs })
      }
    }
  }

  return kept.join('\n')
}

/** Splits a shell script into unquoted command segments, keeping quoted strings intact as single args. */
function splitShellCommandSegments(script: string): string[][] {
  const cleaned = stripHeredocBodies(script)
  const segments: string[][] = []
  let currentSegment: string[] = []
  let currentToken = ''
  let hasToken = false
  let inSingle = false
  let inDouble = false

  const flushToken = (): void => {
    if (!hasToken) return
    currentSegment.push(currentToken)
    currentToken = ''
    hasToken = false
  }

  const flushSegment = (): void => {
    flushToken()
    if (currentSegment.length > 0) {
      segments.push(currentSegment)
      currentSegment = []
    }
  }

  for (let i = 0; i < cleaned.length; i++) {
    const ch = cleaned[i]!
    const next = cleaned[i + 1]

    if (inSingle) {
      if (ch === "'") {
        inSingle = false
      } else {
        currentToken += ch
      }
      continue
    }

    if (inDouble) {
      if (ch === '"') {
        inDouble = false
      } else if (ch === '\\' && next !== undefined) {
        if (next === '\n') {
          i++
        } else if (
          next === '"' ||
          next === '\\' ||
          next === '$' ||
          next === '`'
        ) {
          currentToken += next
          i++
        } else {
          currentToken += ch
        }
      } else {
        currentToken += ch
      }
      continue
    }

    if (ch === "'") {
      inSingle = true
      hasToken = true
      continue
    }
    if (ch === '"') {
      inDouble = true
      hasToken = true
      continue
    }
    if (ch === '\\' && next !== undefined) {
      if (next === '\n') {
        i++
      } else {
        currentToken += next
        hasToken = true
        i++
      }
      continue
    }
    if (ch === '#' && !hasToken) {
      while (i < cleaned.length && cleaned[i] !== '\n') i++
      flushSegment()
      continue
    }
    if (ch === ' ' || ch === '\t' || ch === '\r') {
      flushToken()
      continue
    }
    if (ch === '\n' || ch === ';' || ch === '(' || ch === ')') {
      flushSegment()
      continue
    }
    if (
      (ch === '&' && next === '&') ||
      (ch === '|' && (next === '|' || next === '&'))
    ) {
      flushSegment()
      i++
      continue
    }
    if (ch === '|' || ch === '&') {
      flushSegment()
      continue
    }

    currentToken += ch
    hasToken = true
  }

  flushSegment()
  return segments
}

function collectGitReworkFromTokens(
  tokens: readonly string[],
  out: Set<GitReworkKind>,
  depth: number,
): void {
  let i = 0
  while (i < tokens.length) {
    const tok = tokens[i]!
    if (ENV_ASSIGNMENT_RE.test(tok)) {
      i++
      continue
    }
    if (tok === 'command' || tok === 'time' || tok === 'nohup') {
      i++
      if (tok === 'command' && tokens[i] === '-p') i++
      continue
    }
    if (tok === 'env') {
      i++
      while (i < tokens.length) {
        const arg = tokens[i]!
        if (ENV_ASSIGNMENT_RE.test(arg)) {
          i++
          continue
        }
        if (arg === '-u' || arg === '-C' || arg === '-S') {
          i += 2
          continue
        }
        if (arg.startsWith('-')) {
          i++
          continue
        }
        break
      }
      continue
    }
    break
  }

  if (i >= tokens.length) return
  const bin = commandBasename(tokens[i]!)

  if (SHELL_BASENAMES.has(bin) && depth < MAX_SHELL_UNWRAP_DEPTH) {
    let hasCFlag = false
    let j = i + 1
    while (j < tokens.length) {
      const arg = tokens[j]!
      if (arg === '--') {
        j++
        break
      }
      if (arg === '-o' || arg === '+o') {
        j += 2
        continue
      }
      if (
        (!arg.startsWith('-') && !arg.startsWith('+')) ||
        arg === '-' ||
        arg === '+'
      ) {
        break
      }
      if (SHELL_C_FLAG_RE.test(arg)) hasCFlag = true
      j++
    }
    if (hasCFlag && tokens[j]) {
      collectGitReworkFromScript(tokens[j]!, out, depth + 1)
    }
    return
  }

  if (bin !== 'git') return
  i++

  while (i < tokens.length) {
    const opt = tokens[i]!
    if (!opt.startsWith('-')) break
    if (opt === '--help' || opt === '-h') return
    if (GIT_GLOBAL_VALUE_OPTS.has(opt)) {
      i += 2
      continue
    }
    i++
  }

  const subcommand = tokens[i]?.toLowerCase()
  if (!subcommand) return
  const rest = tokens.slice(i + 1)
  if (rest.includes('--help') || rest.includes('-h')) return

  if (subcommand === 'revert') {
    out.add('git revert')
  } else if (subcommand === 'reset') {
    out.add('git reset')
  } else if (subcommand === 'restore') {
    out.add('git restore')
  } else if (subcommand === 'checkout' && rest.includes('--')) {
    out.add('git checkout --')
  }
}

function collectGitReworkFromScript(
  script: string,
  out: Set<GitReworkKind>,
  depth: number,
): void {
  const trimmed = script.trim()
  if (!trimmed) return
  for (const segment of splitShellCommandSegments(trimmed)) {
    collectGitReworkFromTokens(segment, out, depth)
  }
}

function isSyntheticUserTurn(text: string): boolean {
  if (parseProjectForwardedMessage(text) !== null) return true
  for (const prefix of SYNTHETIC_USER_PREFIXES) {
    if (text.startsWith(prefix)) return true
  }
  if (HERDR_SUBAGENT_RELAY_RE.test(text)) return true
  if (HERDR_HC_TAG_RE.test(text)) return true
  if (CLAUDE_SYNTHETIC_TAG_RE.test(text)) return true
  return false
}

function isExplicitCorrectionText(text: string): boolean {
  for (const pattern of EN_CORRECTION_PATTERNS) {
    if (pattern.test(text)) return true
  }
  for (const pattern of ZH_CORRECTION_PATTERNS) {
    if (pattern.test(text)) return true
  }
  if (
    text.includes('失败了') &&
    !ZH_CONDITIONAL_FAIL_RE.test(text) &&
    !ZH_HYPOTHETICAL_FAIL_SUFFIX_RE.test(text)
  ) {
    return true
  }
  if (text.includes('没试过') && !ZH_SELF_UNTRIED_RE.test(text)) {
    return true
  }
  return false
}

function sanitizeSummaryLine(raw: string): string {
  const singleLine = raw
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  if (singleLine.length <= MAX_FRICTION_SUMMARY_LINE_CHARS) return singleLine
  return `${singleLine.slice(0, MAX_FRICTION_SUMMARY_LINE_CHARS - 3).trimEnd()}...`
}

/**
 * Deterministically detects engineering friction and rework signals across a
 * settled session transcript:
 * - Git rework: `>= 2` settled shell invocations running `git revert`,
 *   `git reset`, `git restore`, or `git checkout --`.
 * - User corrections: `>= 2` concise (`<= 280` chars) user turns immediately
 *   following an assistant turn with explicit EN/ZH correction signals.
 */
export function detectSessionFrictionSignals(
  messages: readonly Message[],
): SessionFrictionSignals {
  let gitReworkCount = 0
  const reworkKinds = new Set<GitReworkKind>()

  for (const msg of messages) {
    if (!msg.tools || msg.tools.length === 0) continue
    for (const tool of msg.tools) {
      if (tool.status === 'pending' || tool.status === 'running') continue
      const extracted = extractShellCommand(tool)
      if (!extracted) continue
      const invocationKinds = new Set<GitReworkKind>()
      if (extracted.kind === 'argv') {
        collectGitReworkFromTokens(extracted.argv, invocationKinds, 0)
      } else {
        collectGitReworkFromScript(extracted.script, invocationKinds, 0)
      }
      if (invocationKinds.size > 0) {
        gitReworkCount++
        for (const kind of invocationKinds) {
          reworkKinds.add(kind)
        }
      }
    }
  }

  const conversation = messages.filter(
    (m) =>
      (m.role === 'user' && m.text.trim().length > 0) ||
      (m.role === 'assistant' &&
        (m.text.trim().length > 0 || (m.tools?.length ?? 0) > 0)),
  )

  let correctionTurnCount = 0
  for (let i = 1; i < conversation.length; i++) {
    const current = conversation[i]!
    const prev = conversation[i - 1]!
    if (current.role !== 'user' || prev.role !== 'assistant') continue
    const text = current.text.trim()
    if (text.length === 0 || text.length > MAX_CORRECTION_TURN_CHARS) continue
    if (isSyntheticUserTurn(text)) continue
    if (isExplicitCorrectionText(text)) {
      correctionTurnCount++
    }
  }

  const hasGitRework = gitReworkCount >= GIT_REWORK_TRIGGER_THRESHOLD
  const hasCorrections =
    correctionTurnCount >= CORRECTION_TURN_TRIGGER_THRESHOLD
  const hasFriction = hasGitRework || hasCorrections

  const summaryLines: string[] = []
  if (hasFriction) {
    if (hasGitRework) {
      const kinds = Array.from(reworkKinds).join(' / ')
      summaryLines.push(
        sanitizeSummaryLine(
          `Session performed ${gitReworkCount} git rework commands (${kinds})`,
        ),
      )
    }
    if (hasCorrections) {
      summaryLines.push(
        sanitizeSummaryLine(
          `User flagged ${correctionTurnCount} correction turns after assistant replies`,
        ),
      )
    }
    summaryLines.push(
      sanitizeSummaryLine(
        'Prioritize reusable pitfall-prevention checks and verification guardrails over one-off fixes',
      ),
    )
  }

  return {
    hasFriction,
    gitReworkCount,
    correctionTurnCount,
    summaryLines: summaryLines.slice(0, MAX_FRICTION_SUMMARY_LINES),
  }
}
