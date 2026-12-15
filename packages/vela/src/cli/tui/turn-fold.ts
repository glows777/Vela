import {
  type Component,
  Container,
  Text,
  type TuiMouseEvent,
  type TuiMouseEventResult,
  truncateToWidth,
  visibleWidth,
} from '@earendil-works/pi-tui'
import { ToolBlock } from './components.ts'
import { theme } from './theme.ts'

/** What a turn did, by kind. The summary line counts them (like Claude Code's collapsed tools). */
export interface TurnCounts {
  searched: number
  read: number
  listed: number
  edited: number
  shell: number
  mcp: number
  other: number
}

const TOOL_KIND: Record<string, keyof TurnCounts> = {
  grep: 'searched',
  find: 'searched',
  read: 'read',
  ls: 'listed',
  edit: 'edited',
  write: 'edited',
  bash: 'shell',
}

/** `mcp__docs__search` and anything else the turn called */
function toolKind(name: string): keyof TurnCounts {
  return TOOL_KIND[name] ?? (name.startsWith('mcp__') ? 'mcp' : 'other')
}

interface Part {
  kind: keyof TurnCounts
  verb: string
  noun: [one: string, many: string]
  totalNoun: [one: string, many: string]
}

/** Claude Code's order: what was searched, read, listed, edited, then shell, MCP and other tools. */
const PARTS: Part[] = [
  {
    kind: 'searched',
    verb: 'searched for',
    noun: ['pattern', 'patterns'],
    totalNoun: ['search', 'searches'],
  },
  {
    kind: 'read',
    verb: 'read',
    noun: ['file', 'files'],
    totalNoun: ['file read', 'file reads'],
  },
  {
    kind: 'listed',
    verb: 'listed',
    noun: ['directory', 'directories'],
    totalNoun: ['directory listing', 'directory listings'],
  },
  {
    kind: 'edited',
    verb: 'edited',
    noun: ['file', 'files'],
    totalNoun: ['file edit', 'file edits'],
  },
  {
    kind: 'shell',
    verb: 'ran',
    noun: ['shell command', 'shell commands'],
    totalNoun: ['shell command', 'shell commands'],
  },
  {
    kind: 'mcp',
    verb: 'called',
    noun: ['MCP tool', 'MCP tools'],
    totalNoun: ['MCP call', 'MCP calls'],
  },
  {
    kind: 'other',
    verb: 'called',
    noun: ['other tool', 'other tools'],
    totalNoun: ['other tool call', 'other tool calls'],
  },
]

/** `2m 39s`, `12s`: whole seconds, like the summary line reads aloud. */
function thoughtDuration(ms: number): string {
  const seconds = Math.max(1, Math.round(ms / 1000))
  if (seconds < 60) return `${seconds}s`
  const minutes = Math.floor(seconds / 60)
  if (minutes < 60) return `${minutes}m ${seconds % 60}s`
  return `${Math.floor(minutes / 60)}h ${minutes % 60}m`
}

/**
 * The fold line: `Thought for 12s, searched for 3 patterns, ran 2 shell commands`. A running turn shows
 * tool totals (`2 shell commands`); only active reasoning reads `Thinking`. Zero counts are left out.
 * `thoughtMs` is undefined when the turn did not think and 0 when it did but the duration is unknown,
 * which a replay of saved history cannot know.
 */
export function foldSummary(
  counts: TurnCounts,
  options: { running: boolean; thinking: boolean; thoughtMs?: number },
): string {
  const parts: string[] = []
  const { thoughtMs } = options
  if (thoughtMs !== undefined) {
    const thought = options.thinking ? 'Thinking' : 'Thought'
    parts.push(
      thoughtMs === 0
        ? thought
        : `${thought} for ${thoughtDuration(thoughtMs)}`,
    )
  }
  for (const part of PARTS) {
    const count = counts[part.kind]
    if (!count) continue
    const verb = options.running ? '' : `${part.verb} `
    const noun = options.running ? part.totalNoun : part.noun
    parts.push(`${verb}${count} ${count === 1 ? noun[0] : noun[1]}`)
  }
  return parts.join(', ')
}

/**
 * One turn's process collapsed into a line above the answer (like Claude Code): thinking and tool calls
 * live in `details`, hidden until the fold is opened by a click on the line or Ctrl+O. While the turn runs
 * the line keeps its own elapsed time, so the transcript shows one moving row instead of a wall of output.
 */
export class TurnFold implements Component {
  /** Thinking and tool blocks, in the order the turn produced them. */
  readonly details = new Container()
  private readonly counts: TurnCounts = {
    searched: 0,
    read: 0,
    listed: 0,
    edited: 0,
    shell: 0,
    mcp: 0,
    other: 0,
  }
  private expanded: boolean
  private state: 'running' | 'withResult' | 'withoutResult' = 'running'
  private sawThinking = false
  /** Whether a clock ran for it: a replayed thinking has a known presence but no duration */
  private timedThinking = false
  private thoughtMs = 0
  private thinkingSince?: number
  private timer?: ReturnType<typeof setInterval>

  constructor(
    private readonly requestRender: () => void,
    expanded: boolean,
  ) {
    this.expanded = expanded
    this.timer = setInterval(() => this.requestRender(), 1000)
    this.timer.unref?.()
  }

  add(child: Component): void {
    this.details.addChild(child)
  }

  noteTool(name: string): void {
    this.counts[toolKind(name)] += 1
  }

  /** The model started thinking (idempotent). */
  startThinking(): void {
    this.sawThinking = true
    this.timedThinking = true
    this.thinkingSince ??= Date.now()
  }

  /** A saved turn had thinking, and its duration was not recorded. */
  noteThought(): void {
    this.sawThinking = true
  }

  /** Thinking stopped: the model moved on to text or a tool call. */
  stopThinking(): void {
    if (this.thinkingSince === undefined) return
    this.thoughtMs += Date.now() - this.thinkingSince
    this.thinkingSince = undefined
  }

  get isExpanded(): boolean {
    return this.expanded
  }

  get isOpenWithoutResult(): boolean {
    return this.expanded && this.state === 'withoutResult'
  }

  setExpanded(expanded: boolean): void {
    if (this.expanded === expanded) return
    this.expanded = expanded
    if (!expanded) {
      for (const child of this.details.children)
        if (child instanceof ToolBlock) child.hideImages()
    }
    this.requestRender()
  }

  /** An answer or error stays visible outside the fold when the turn ends. */
  settle(hasVisibleResult: boolean): void {
    if (this.state !== 'running') return
    this.stopThinking()
    this.state = hasVisibleResult ? 'withResult' : 'withoutResult'
    this.stopClock()
    if (!hasVisibleResult) this.expanded = true
    this.requestRender()
  }

  /** Stop the clock without touching the fold (session switch, shutdown). */
  stop(): void {
    this.stopThinking()
    this.stopClock()
  }

  private stopClock(): void {
    if (this.timer) clearInterval(this.timer)
    this.timer = undefined
  }

  handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
    // Only the fold line is a target; the rest of the row keeps terminal text selection.
    if (event.type !== 'click' || event.button !== 'left' || event.y !== 0)
      return undefined
    this.setExpanded(!this.expanded)
    return { handled: true }
  }

  invalidate(): void {
    this.details.invalidate()
  }

  render(width: number): readonly string[] {
    const thoughtMs =
      this.thoughtMs +
      (this.thinkingSince === undefined ? 0 : Date.now() - this.thinkingSince)
    const summary = foldSummary(this.counts, {
      running: this.state === 'running',
      thinking: this.thinkingSince !== undefined,
      // A live thought reads `for 1s` even when it took under a second; a replayed one has no duration
      thoughtMs: this.sawThinking
        ? this.timedThinking
          ? Math.max(1000, thoughtMs)
          : 0
        : undefined,
    })
    const count = this.details.children.reduce(
      (total, child) =>
        total + (child instanceof ToolBlock ? child.imageCount : 0),
      0,
    )
    const suffix = count ? ` · ${count} image${count === 1 ? '' : 's'}` : ''
    const available = Math.max(1, width - 4)
    const title = count
      ? truncateToWidth(
          truncateToWidth(
            summary,
            Math.max(1, available - visibleWidth(suffix)),
          ) + suffix,
          available,
        )
      : summary
    const line = `${theme.fg('dim', this.expanded ? '▾' : '▸')} ${theme.fg(
      this.state === 'running' ? 'muted' : 'dim',
      title,
    )}`
    const lines = new Text(line, 1, 0).render(width)
    if (!this.expanded) return lines
    return [...lines, ...this.details.render(width)]
  }
}
