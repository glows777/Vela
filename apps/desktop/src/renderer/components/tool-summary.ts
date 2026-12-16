import type { MessageToolCall, ReplyBlock } from '../../shared/bridge.ts'

type ToolCategory =
  | 'command'
  | 'read'
  | 'edit'
  | 'search'
  | 'web'
  | 'github'
  | 'script'
  | 'other'

export type NormalizedTool = {
  kind: string
  category: ToolCategory
  arg: string
}

const SHELL_WRAPPER_RE =
  /^(?:\/(?:usr\/)?bin\/)?(?:zsh|bash|sh)\s+(?:-[a-z]*c[a-z]*|-lc)\s+([\s\S]+)$/

/** Strip redundant `/bin/zsh -lc '...'` shell wrapper for scannable row display. */
export function stripShellWrapper(raw: string): string {
  const trimmed = raw.trim()
  const match = SHELL_WRAPPER_RE.exec(trimmed)
  if (!match?.[1]) return trimmed
  const inner = match[1].trim()
  if (
    inner.length >= 2 &&
    ((inner.startsWith("'") && inner.endsWith("'")) ||
      (inner.startsWith('"') && inner.endsWith('"')))
  ) {
    return inner.slice(1, -1).trim()
  }
  return inner
}

export function extractRawToolArg(name: string, input: unknown): string {
  if (typeof input === 'string') return input.trim().replace(/\s+/g, ' ')
  if (typeof input !== 'object' || input === null) return ''
  const rec = input as Record<string, unknown>
  const primary =
    rec.path ??
    rec.file_path ??
    rec.command ??
    rec.pattern ??
    rec.query ??
    rec.url ??
    rec.id
  if (typeof primary === 'string' && primary.trim()) {
    return primary.trim().replace(/\s+/g, ' ')
  }
  if (name === 'ls' && rec.directory === undefined) return '.'
  return ''
}

export function normalizeToolDisplay(tool: MessageToolCall): NormalizedTool {
  const rawArg = extractRawToolArg(tool.name, tool.input)
  const lower = tool.name.toLowerCase()

  if (lower === 'bash' || lower === 'commandexecution') {
    return {
      kind: 'Shell',
      category: 'command',
      arg: stripShellWrapper(rawArg),
    }
  }
  if (lower === 'websearch' || lower === 'web_search') {
    return { kind: 'Web search', category: 'web', arg: rawArg }
  }
  if (lower === 'read' || lower === 'read_file') {
    return { kind: 'Read', category: 'read', arg: rawArg }
  }
  if (
    lower === 'edit' ||
    lower === 'write' ||
    lower === 'filechange' ||
    lower === 'write_file'
  ) {
    return { kind: 'Edit', category: 'edit', arg: rawArg }
  }
  if (
    lower === 'grep' ||
    lower === 'find' ||
    lower === 'ls' ||
    lower === 'glob'
  ) {
    return { kind: 'Search', category: 'search', arg: rawArg }
  }
  if (lower.startsWith('github.') || lower.startsWith('github_')) {
    const action = tool.name.slice(7)
    const arg = rawArg ? `${action} ${rawArg}` : action
    return { kind: 'GitHub', category: 'github', arg }
  }
  if (lower === 'js' || lower.startsWith('js_')) {
    const suffix = lower === 'js' ? '' : tool.name.slice(3)
    const arg =
      suffix && rawArg ? `${suffix} ${rawArg}` : suffix ? suffix : rawArg
    return { kind: 'JS', category: 'script', arg }
  }
  return { kind: tool.name, category: 'other', arg: rawArg }
}

export type ToolGroupSummary = {
  label: string
  failedCount: number
  totalCount: number
  totalDurationMs?: number
  icon: 'terminal' | 'globe' | 'github' | 'wrench'
}

export function summarizeToolGroup(
  tools: readonly MessageToolCall[],
): ToolGroupSummary {
  const counts: Record<ToolCategory, number> = {
    command: 0,
    read: 0,
    edit: 0,
    search: 0,
    web: 0,
    github: 0,
    script: 0,
    other: 0,
  }
  let failedCount = 0
  let durationSum = 0
  let hasDuration = false

  for (const tool of tools) {
    const { category } = normalizeToolDisplay(tool)
    counts[category]++
    if (tool.status === 'error' || tool.isError) failedCount++
    if (tool.durationMs !== undefined && Number.isFinite(tool.durationMs)) {
      durationSum += tool.durationMs
      hasDuration = true
    }
  }

  const phrases: string[] = []
  const plural = (n: number, one: string, many: string) =>
    n === 1 ? `1 ${one}` : `${n} ${many}`

  if (counts.command)
    phrases.push(`ran ${plural(counts.command, 'command', 'commands')}`)
  if (counts.script)
    phrases.push(`ran ${plural(counts.script, 'script', 'scripts')}`)
  if (counts.read) phrases.push(`read ${plural(counts.read, 'file', 'files')}`)
  if (counts.edit)
    phrases.push(`edited ${plural(counts.edit, 'file', 'files')}`)
  if (counts.search)
    phrases.push(`searched ${plural(counts.search, 'time', 'times')}`)
  if (counts.web)
    phrases.push(
      counts.web === 1
        ? 'searched the web'
        : `searched the web (${counts.web})`,
    )
  if (counts.github)
    phrases.push(
      counts.github === 1 ? 'used GitHub' : `used GitHub (${counts.github})`,
    )
  if (counts.other)
    phrases.push(`used ${plural(counts.other, 'tool', 'tools')}`)

  const rawLabel = phrases.length
    ? phrases.join(', ')
    : `used ${plural(tools.length, 'tool', 'tools')}`
  const label = rawLabel[0]!.toUpperCase() + rawLabel.slice(1)

  const icon: ToolGroupSummary['icon'] =
    counts.github > 0 && counts.github === tools.length
      ? 'github'
      : counts.web > 0 && counts.web === tools.length
        ? 'globe'
        : counts.command > 0 || counts.script > 0
          ? 'terminal'
          : 'wrench'

  return {
    label,
    failedCount,
    totalCount: tools.length,
    ...(hasDuration ? { totalDurationMs: durationSum } : {}),
    icon,
  }
}

function formatTurnDuration(ms?: number): string {
  if (ms === undefined || !Number.isFinite(ms) || ms < 0) return ''
  if (ms < 1000) return '<1s'
  const totalSeconds = Math.round(ms / 1000)
  if (totalSeconds < 60) return `${totalSeconds}s`
  const minutes = Math.floor(totalSeconds / 60)
  const seconds = totalSeconds % 60
  if (minutes < 60)
    return seconds > 0 ? `${minutes}m ${seconds}s` : `${minutes}m`
  const hours = Math.floor(minutes / 60)
  const remMinutes = minutes % 60
  return remMinutes > 0 ? `${hours}h ${remMinutes}m` : `${hours}h`
}

export function formatRollupLabel(opts: {
  durationMs?: number
  toolCount: number
  hasCommentary: boolean
}): string {
  const dur = formatTurnDuration(opts.durationMs)
  if (dur) return `Worked for ${dur}`
  if (opts.toolCount > 0) {
    return opts.toolCount === 1
      ? 'Worked · 1 step'
      : `Worked · ${opts.toolCount} steps`
  }
  return opts.hasCommentary ? 'Worked' : 'Thought'
}

export type CompletedSplit = {
  shouldRollup: boolean
  processBlocks: ReplyBlock[]
  answerBlocks: ReplyBlock[]
}

/**
 * Splits a completed turn's chronological blocks into intermediate process
 * (thinking, commentary, and tool waves) vs. the trailing final answer.
 *
 * Returns `shouldRollup: false` when there is no final answer (e.g. interrupted
 * or error-only turn) or when the only process is a single thinking block with
 * no tools/commentary (ThinkingBlock already renders as a single quiet line).
 */
export function splitCompletedBlocks(
  blocks: readonly ReplyBlock[],
): CompletedSplit {
  if (blocks.length === 0) {
    return { shouldRollup: false, processBlocks: [], answerBlocks: [] }
  }
  let split = blocks.length
  while (split > 0) {
    const prev = blocks[split - 1]!
    if (prev.type === 'text' && !prev.commentary && prev.text.trim()) {
      split--
    } else if (prev.type === 'text' && !prev.text.trim()) {
      split--
    } else {
      break
    }
  }
  const processBlocks = blocks.slice(0, split)
  const answerBlocks = blocks.slice(split)

  const hasAnswer = answerBlocks.some(
    (b) => b.type === 'text' && b.text.trim().length > 0,
  )
  if (!hasAnswer || processBlocks.length === 0) {
    return {
      shouldRollup: false,
      processBlocks: [],
      answerBlocks: [...blocks],
    }
  }

  const hasTool = processBlocks.some((b) => b.type === 'tool')
  const hasCommentary = processBlocks.some(
    (b) => b.type === 'text' && b.text.trim().length > 0,
  )
  const nonEmptyThinking = processBlocks.filter(
    (b) => b.type === 'thinking' && b.text.trim().length > 0,
  ).length

  const shouldRollup = hasTool || hasCommentary || nonEmptyThinking > 1
  if (!shouldRollup) {
    return {
      shouldRollup: false,
      processBlocks: [],
      answerBlocks: [...blocks],
    }
  }

  return { shouldRollup: true, processBlocks, answerBlocks }
}
