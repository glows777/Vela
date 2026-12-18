import type {
  Message,
  MessageToolCall,
  ReplyBlock,
} from '../../shared/bridge.ts'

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

const TOOL_ARG_KEYS = [
  'path',
  'file_path',
  'Path',
  'AbsolutePath',
  'TargetFile',
  'SearchPath',
  'DirectoryPath',
  'command',
  'CommandLine',
  'pattern',
  'Pattern',
  'query',
  'Query',
  'url',
  'Url',
  'id',
] as const

export function extractRawToolArg(name: string, input: unknown): string {
  if (typeof input === 'string') return input.trim().replace(/\s+/g, ' ')
  if (typeof input !== 'object' || input === null) return ''
  const rec = input as Record<string, unknown>
  for (const key of TOOL_ARG_KEYS) {
    const value = rec[key]
    if (typeof value === 'string' && value.trim()) {
      return value.trim().replace(/\s+/g, ' ')
    }
  }
  if (name === 'ls' && rec.directory === undefined) return '.'
  return ''
}

export function normalizeToolDisplay(tool: MessageToolCall): NormalizedTool {
  const rawArg = extractRawToolArg(tool.name, tool.input)
  const lower = tool.name.toLowerCase()

  if (
    lower === 'bash' ||
    lower === 'commandexecution' ||
    lower === 'run_command'
  ) {
    return {
      kind: 'Shell',
      category: 'command',
      arg: stripShellWrapper(rawArg),
    }
  }
  if (lower === 'websearch' || lower === 'web_search') {
    return { kind: 'Web search', category: 'web', arg: rawArg }
  }
  if (lower === 'read' || lower === 'read_file' || lower === 'view_file') {
    return { kind: 'Read', category: 'read', arg: rawArg }
  }
  if (
    lower === 'edit' ||
    lower === 'write' ||
    lower === 'filechange' ||
    lower === 'write_file' ||
    lower === 'edit_file' ||
    lower === 'replace_file_content' ||
    lower === 'multi_replace_file_content' ||
    lower === 'write_to_file'
  ) {
    return { kind: 'Edit', category: 'edit', arg: rawArg }
  }
  if (
    lower === 'grep' ||
    lower === 'find' ||
    lower === 'ls' ||
    lower === 'glob' ||
    lower === 'grep_search' ||
    lower === 'find_by_name' ||
    lower === 'list_dir' ||
    lower === 'search_web'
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

export type StepBlockIconKind =
  | 'terminal'
  | 'globe'
  | 'github'
  | 'wrench'
  | 'thinking'

function pluralUnit(n: number, one: string, many: string): string {
  return n === 1 ? `1 ${one}` : `${n} ${many}`
}

/**
 * Formats a concise single-line summary for tools inside a flat `ActivityStepBlock`,
 * e.g. `Ran 1 command, 2 other steps` (settled) or `Running 1 command, 2 other steps` (live).
 */
export function formatCompactStepTools(
  tools: readonly MessageToolCall[],
  live = false,
): string {
  if (tools.length === 0) return ''
  let commandCount = 0
  const categories = new Set<ToolCategory>()
  for (const tool of tools) {
    const { category } = normalizeToolDisplay(tool)
    categories.add(category)
    if (category === 'command') commandCount++
  }
  const otherSteps = tools.length - commandCount
  if (commandCount > 0 && otherSteps > 0) {
    const verb = live ? 'Running' : 'Ran'
    return `${verb} ${pluralUnit(commandCount, 'command', 'commands')}, ${pluralUnit(otherSteps, 'other step', 'other steps')}`
  }
  if (commandCount > 0) {
    const verb = live ? 'Running' : 'Ran'
    return `${verb} ${pluralUnit(commandCount, 'command', 'commands')}`
  }
  if (live) {
    return `Running ${pluralUnit(tools.length, 'step', 'steps')}`
  }
  if (categories.size === 1) {
    return summarizeToolGroup(tools).label
  }
  return `Completed ${pluralUnit(tools.length, 'step', 'steps')}`
}

/**
 * Formats the unified flat `Thought + Commands` step header label:
 * - `Thought for 23s · Ran 1 command, 2 other steps`
 * - `Thought · Ran 1 command, 2 other steps`
 * - `Thought for 8s`
 * - `Ran 1 command, 2 other steps`
 * - `Worked for 10s · Ran 1 command, 1 other step`
 */
export function formatStepBlockLabel(opts: {
  tools?: readonly MessageToolCall[]
  toolCount?: number
  hasThinking?: boolean
  hasCommentary?: boolean
  durationMs?: number
  live?: boolean
}): string {
  const dur = formatTurnDuration(opts.durationMs)
  const toolList = opts.tools ?? []
  const count = toolList.length > 0 ? toolList.length : (opts.toolCount ?? 0)
  const toolPhrase =
    toolList.length > 0
      ? formatCompactStepTools(toolList, Boolean(opts.live))
      : count > 0
        ? opts.live
          ? `Running ${pluralUnit(count, 'step', 'steps')}`
          : `Completed ${pluralUnit(count, 'step', 'steps')}`
        : ''

  if (opts.live) {
    if (toolPhrase) {
      return opts.hasThinking ? `Thought · ${toolPhrase}…` : `${toolPhrase}…`
    }
    return opts.hasThinking ? 'Thinking…' : 'Working…'
  }

  if (opts.hasThinking && toolPhrase) {
    return dur
      ? `Thought for ${dur} · ${toolPhrase}`
      : `Thought · ${toolPhrase}`
  }
  if (opts.hasThinking) {
    return dur ? `Thought for ${dur}` : 'Thought'
  }
  if (toolPhrase) {
    return dur ? `Worked for ${dur} · ${toolPhrase}` : toolPhrase
  }
  if (opts.hasCommentary) {
    return dur ? `Worked for ${dur}` : 'Worked'
  }
  return dur ? `Thought for ${dur}` : 'Thought'
}

export function pickStepBlockIcon(
  tools: readonly MessageToolCall[],
  hasThinking: boolean,
): StepBlockIconKind {
  if (tools.length === 0) return hasThinking ? 'thinking' : 'wrench'
  return summarizeToolGroup(tools).icon
}

export type ProcessStepMetrics = {
  stepTools: MessageToolCall[]
  failedCount: number
  summedDuration: number
  hasToolDuration: boolean
  hasCommentary: boolean
  nonEmptyThinkingCount: number
  hasRunningTool: boolean
  hasBashRunning: boolean
  nonTodoToolCount: number
}

/** Collects display metrics for a unified flat `ActivityStepBlock` from process blocks. */
export function collectProcessStepMetrics(
  processBlocks: readonly ReplyBlock[],
  tools: ReadonlyMap<string, MessageToolCall>,
  treatAllTextAsCommentary: boolean,
): ProcessStepMetrics {
  const stepTools: MessageToolCall[] = []
  let failedCount = 0
  let summedDuration = 0
  let hasToolDuration = false
  let hasCommentary = false
  let nonEmptyThinkingCount = 0
  let hasRunningTool = false
  let hasBashRunning = false
  let nonTodoToolCount = 0

  for (const block of processBlocks) {
    if (block.type === 'tool') {
      const tool = tools.get(block.id)
      if (!tool) continue
      stepTools.push(tool)
      if (tool.status === 'error' || tool.isError) failedCount++
      if (tool.status === 'running' || tool.status === 'pending') {
        hasRunningTool = true
        const lower = tool.name.toLowerCase()
        if (
          tool.status === 'running' &&
          (lower === 'bash' ||
            lower === 'commandexecution' ||
            lower === 'run_command')
        ) {
          hasBashRunning = true
        }
      }
      if (tool.name !== 'todo' || tool.isError || tool.status === 'error') {
        nonTodoToolCount++
      }
      if (tool.durationMs !== undefined && Number.isFinite(tool.durationMs)) {
        summedDuration += tool.durationMs
        hasToolDuration = true
      }
    } else if (block.type === 'thinking' && block.text.trim()) {
      nonEmptyThinkingCount++
    } else if (block.type === 'text' && block.text.trim()) {
      if (treatAllTextAsCommentary || block.commentary) hasCommentary = true
    }
  }

  return {
    stepTools,
    failedCount,
    summedDuration,
    hasToolDuration,
    hasCommentary,
    nonEmptyThinkingCount,
    hasRunningTool,
    hasBashRunning,
    nonTodoToolCount,
  }
}

export type CompletedSplit = {
  shouldRollup: boolean
  processBlocks: ReplyBlock[]
  answerBlocks: ReplyBlock[]
}

function trailingAnswerStart(blocks: readonly ReplyBlock[]): number {
  let split = blocks.length
  while (split > 0) {
    const prev = blocks[split - 1]!
    if (
      prev.type === 'image' ||
      (prev.type === 'text' && (!prev.commentary || !prev.text.trim()))
    ) {
      split--
    } else {
      break
    }
  }
  return split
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
  const split = trailingAnswerStart(blocks)
  const processBlocks = blocks.slice(0, split)
  const answerBlocks = blocks.slice(split)

  const hasAnswer = answerBlocks.some(
    (b) =>
      b.type === 'image' || (b.type === 'text' && b.text.trim().length > 0),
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

/** Builds chronological ReplyBlocks for a message, placing any unplaced tools before the answer. */
export function resolveMessageBlocks(
  message: Pick<Message, 'text' | 'thinking' | 'tools' | 'blocks'>,
): ReplyBlock[] {
  const tools = new Map(message.tools?.map((t) => [t.id, t]))
  const blocks: ReplyBlock[] = message.blocks?.length ? [...message.blocks] : []
  if (!blocks.length) {
    if (message.thinking)
      blocks.push({ type: 'thinking', text: message.thinking })
    if (message.text) blocks.push({ type: 'text', text: message.text })
  }
  const placed = new Set(
    blocks.flatMap((b) => (b.type === 'tool' ? [b.id] : [])),
  )
  const remaining = [...tools.keys()].filter((id) => !placed.has(id))
  const answer = blocks.findIndex(
    (b) => b.type === 'image' || (b.type === 'text' && !b.commentary),
  )
  blocks.splice(
    answer < 0 ? blocks.length : answer,
    0,
    ...remaining.map((id) => ({ type: 'tool' as const, id })),
  )
  return blocks
}

export type PartSegment =
  | {
      kind: 'rollup'
      processParts: Message[]
      answerPart: Message
      answerProcessBlocks: ReplyBlock[]
      answerBlocks: ReplyBlock[]
      durationMs?: number
      toolCount: number
      failedCount: number
      hasCommentary: boolean
      hasThinking: boolean
      tools: MessageToolCall[]
    }
  | {
      kind: 'plain'
      part: Message
    }

function finiteDuration(ms: number | undefined): number | undefined {
  return ms !== undefined && Number.isFinite(ms) && ms >= 0 ? ms : undefined
}

function summarizeProcessMetrics(
  parts: readonly Message[],
  extraBlocks: readonly ReplyBlock[],
  extraTools: ReadonlyMap<string, MessageToolCall>,
  answerDurationMs: number | undefined,
) {
  let toolCount = 0
  let failedCount = 0
  let totalDuration = 0
  let hasDuration = false
  let hasCommentary = false
  let hasThinking = false
  const collectedTools: MessageToolCall[] = []

  const visit = (
    blocks: readonly ReplyBlock[],
    tools: ReadonlyMap<string, MessageToolCall>,
  ) => {
    let toolDuration = 0
    let hasToolDuration = false
    for (const block of blocks) {
      if (block.type === 'tool') {
        const tool = tools.get(block.id)
        if (tool) {
          toolCount++
          collectedTools.push(tool)
          if (tool.status === 'error' || tool.isError) failedCount++
          const dur = finiteDuration(tool.durationMs)
          if (dur !== undefined) {
            toolDuration += dur
            hasToolDuration = true
          }
        }
      } else if (block.type === 'thinking' && block.text.trim()) {
        hasThinking = true
      } else if (block.type === 'text' && block.text.trim()) {
        hasCommentary = true
      }
    }
    return hasToolDuration ? toolDuration : undefined
  }

  const addDuration = (ms: number | undefined) => {
    if (ms !== undefined) {
      totalDuration += ms
      hasDuration = true
    }
  }

  for (const part of parts) {
    const toolDur = visit(
      resolveMessageBlocks(part),
      new Map(part.tools?.map((t) => [t.id, t])),
    )
    addDuration(finiteDuration(part.durationMs) ?? toolDur)
  }
  const extraToolDur = visit(extraBlocks, extraTools)
  addDuration(finiteDuration(answerDurationMs) ?? extraToolDur)

  return {
    toolCount,
    failedCount,
    hasCommentary,
    hasThinking,
    tools: collectedTools,
    durationMs: hasDuration ? totalDuration : undefined,
  }
}

/**
 * Groups split native-reply parts so intermediate process receipts (commentary,
 * thinking, tools) fold once at the completed answer boundary while preserving
 * each part's identity and keeping incomplete or answerless tails inspectable.
 */
export function groupCompletedParts(parts: readonly Message[]): PartSegment[] {
  const hasActiveTool = parts.some((p) =>
    p.tools?.some((t) => t.status === 'running' || t.status === 'pending'),
  )
  const hasNative = parts.some((p) => p.nativePart)
  const isIncomplete = hasNative && !parts.at(-1)?.nativePart?.final
  if (hasActiveTool || isIncomplete) {
    return parts.map((part) => ({ kind: 'plain', part }))
  }

  const segments: PartSegment[] = []
  let pending: Message[] = []

  for (const part of parts) {
    const blocks = resolveMessageBlocks(part)
    const split = splitCompletedBlocks(blocks)
    const answerStart = trailingAnswerStart(blocks)
    const hasTrailingAnswer = blocks
      .slice(answerStart)
      .some(
        (b) =>
          b.type === 'image' || (b.type === 'text' && b.text.trim().length > 0),
      )

    if (!hasTrailingAnswer) {
      pending.push(part)
      continue
    }

    if (pending.length > 0 || split.shouldRollup) {
      const answerProcessBlocks = split.shouldRollup ? split.processBlocks : []
      const answerBlocks = split.shouldRollup ? split.answerBlocks : blocks
      const metrics = summarizeProcessMetrics(
        pending,
        answerProcessBlocks,
        new Map(part.tools?.map((t) => [t.id, t])),
        part.durationMs,
      )
      segments.push({
        kind: 'rollup',
        processParts: pending,
        answerPart: part,
        answerProcessBlocks,
        answerBlocks,
        durationMs: metrics.durationMs,
        toolCount: metrics.toolCount,
        failedCount: metrics.failedCount,
        hasCommentary: metrics.hasCommentary,
        hasThinking: metrics.hasThinking,
        tools: metrics.tools,
      })
      pending = []
      continue
    }

    segments.push({ kind: 'plain', part })
  }

  for (const leftover of pending) {
    segments.push({ kind: 'plain', part: leftover })
  }

  return segments
}
