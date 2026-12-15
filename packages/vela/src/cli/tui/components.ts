import {
  Box,
  type Component,
  Container,
  Input,
  Markdown,
  type SelectItem,
  Spacer,
  stripTerminalSequences,
  Text,
  truncateToWidth,
  visibleWidth,
} from '@earendil-works/pi-tui'
import { isToolContent } from '../../driver/diagnostics.ts'
import type { ModelMessage } from '../../driver/index.ts'
import { fitStatusLines, noticeContentWidth } from '../status-display.ts'
import { renderDiff } from './diff.ts'
import { type ImageRenderer, inlineImage, Preview } from './images.ts'
import { markdownTheme, theme } from './theme.ts'

export interface DialogHost {
  select(
    title: string,
    items: SelectItem[],
    selected?: string,
    signal?: AbortSignal,
  ): Promise<string | undefined>
  input(
    title: string,
    placeholder?: string,
    signal?: AbortSignal,
    secret?: boolean,
    allowEmpty?: boolean,
  ): Promise<string | undefined>
}

/** User message: Markdown on a dark background (like pi); very long ones (skill bodies) show only the first lines. */
export class UserMessage extends Container {
  constructor(
    content: Extract<ModelMessage, { role: 'user' }>['content'],
    images: ImageRenderer,
  ) {
    super()
    let remaining = 12
    let text = ''
    const flush = () => {
      if (!text.trim() || !remaining) return
      const lines = sanitize(text).split('\n')
      const shown = lines.slice(0, remaining)
      if (lines.length > remaining)
        shown.push(`… (${lines.length - remaining} more lines)`)
      remaining = Math.max(0, remaining - lines.length)
      this.addChild(
        new Markdown(shown.join('\n'), 1, 1, markdownTheme, {
          color: (t) => theme.fg('text', t),
          bgColor: (t) => theme.bg('userBg', t),
        }),
      )
      text = ''
    }
    if (typeof content === 'string') text = content
    else
      for (const part of content) {
        if (part.type === 'text') text += part.text
        else {
          const image = inlineImage(part)
          if (!image) continue
          flush()
          this.addChild(new Preview(images, image, image.label))
        }
      }
    flush()
    if (this.children.length) this.children.unshift(new Spacer(1))
  }
}

/**
 * An extension's custom message (`session.sendMessage()` with `display: true`), drawn like pi's default:
 * `[customType]` above the text on a violet background; long ones show only the first lines.
 */
export class CustomMessageBlock extends Container {
  constructor(customType: string, text: string, maxLines = 12) {
    super()
    const lines = sanitize(text).split('\n')
    const shown =
      lines.length > maxLines
        ? `${lines.slice(0, maxLines).join('\n')}\n… (${lines.length - maxLines} more lines)`
        : lines.join('\n')
    const box = new Box(1, 1, (t) => theme.bg('customMessageBg', t))
    box.addChild(
      new Text(
        theme.bold(theme.fg('accent', `[${sanitize(customType)}]`)),
        0,
        0,
      ),
    )
    box.addChild(new Spacer(1))
    box.addChild(
      new Markdown(shown, 0, 0, markdownTheme, {
        color: (t) => theme.fg('muted', t),
      }),
    )
    this.addChild(new Spacer(1))
    this.addChild(box)
  }
}

/** One assistant answer: thinking (hideable) + Markdown body, appended as it streams. */
export class AssistantMessage extends Container {
  private thinking = ''
  private text = ''
  private failed = false
  private hideThinking: boolean

  constructor(hideThinking: boolean) {
    super()
    this.hideThinking = hideThinking
  }

  appendThinking(delta: string): void {
    this.thinking += delta
    this.rebuild()
  }

  appendText(delta: string): void {
    this.text += delta
    this.rebuild()
  }

  replaceContent(text: string, thinking: boolean): void {
    if (thinking) this.thinking = text
    else this.text = text
    this.rebuild()
  }

  get hasContent(): boolean {
    return this.thinking.trim() !== '' || this.text.trim() !== ''
  }

  /** Whether the assistant wrote answer text outside the fold. */
  get hasText(): boolean {
    return this.text.trim() !== ''
  }

  /** The request that produced this text failed (it was retried or the turn stopped). */
  markFailed(): void {
    this.failed = true
    this.rebuild()
  }

  setHideThinking(hide: boolean): void {
    this.hideThinking = hide
    this.rebuild()
  }

  private rebuild(): void {
    this.clear()
    const thinking = sanitize(this.thinking).trim()
    const text = sanitize(this.text).trim()
    if (!thinking && !text) return
    this.addChild(new Spacer(1))
    if (thinking) {
      this.addChild(
        this.hideThinking
          ? new Text(
              theme.italic(theme.fg('thinkingText', 'Thinking...')),
              1,
              0,
            )
          : new Markdown(thinking, 1, 0, markdownTheme, {
              color: (t) => theme.fg('thinkingText', t),
              italic: true,
            }),
      )
      if (text) this.addChild(new Spacer(1))
    }
    if (text) this.addChild(new Markdown(text, 1, 0, markdownTheme))
    if (this.failed)
      this.addChild(new Text(theme.fg('red', '(response failed)'), 1, 0))
  }
}

/**
 * Tool call (like pi's ToolExecutionComponent with its built-in renderers): name + key argument, then
 * the output. bash streams its output while it runs and shows the last lines with the elapsed time;
 * edit shows its diff; other tools show their output. A block lives inside its turn's fold, so
 * opening the fold is what reveals it, in full.
 */
export class ToolBlock implements Component {
  private status: 'pending' | 'success' | 'error' = 'pending'
  private output = ''
  private parts: (string | Preview)[] = []
  private previews: Preview[] = []
  private details: unknown
  private startedAt?: number
  private durationMs?: number
  private timer?: ReturnType<typeof setInterval>

  constructor(
    private readonly name: string,
    private readonly input: unknown,
    private readonly requestRender: () => void,
    private readonly images: ImageRenderer,
  ) {}

  get imageCount() {
    return this.previews.length
  }

  hideImages() {
    for (const preview of this.previews) preview.cancel()
  }

  /** The tool started running: bash shows a live elapsed time. */
  start(): void {
    if (this.startedAt !== undefined || this.status !== 'pending') return
    this.startedAt = Date.now()
    if (this.name === 'bash') {
      this.timer = setInterval(() => this.requestRender(), 1000)
      this.timer.unref?.()
    }
  }

  /** Partial output while running (`tool_execution_update`). */
  update(partialResult: unknown): void {
    if (this.status !== 'pending') return
    if (
      partialResult &&
      typeof partialResult === 'object' &&
      'content' in partialResult &&
      isToolContent(partialResult.content)
    ) {
      this.output = sanitize(
        partialResult.content
          .map((part) =>
            part.type === 'text' ? part.text : inlineImage(part)?.label,
          )
          .join('')
          .trimEnd(),
      )
    } else this.output = formatOutput(partialResult)
  }

  private get displayOutput(): string {
    // Older sessions may carry the removed bash timestamp hook's prefix; the block has its own clock
    return this.name === 'bash'
      ? this.output.replace(/^\[\d{4}-\d\d-\d\dT[\d:.]+Z\]\n/, '')
      : this.output
  }

  setResult(
    output: unknown,
    isError = false,
    details?: unknown,
    durationMs?: number,
  ): void {
    this.stop()
    this.status = isError ? 'error' : 'success'
    this.hideImages()
    this.parts = toolParts(output, this.images)
    this.previews = this.parts.filter((part) => part instanceof Preview)
    this.output = this.parts.length ? '' : formatOutput(output)
    this.details = details
    this.durationMs =
      durationMs ??
      (this.startedAt === undefined ? undefined : Date.now() - this.startedAt)
  }

  /** The call ended without a result (the run stopped): stop the clock. */
  stop(): void {
    if (this.timer) clearInterval(this.timer)
    this.timer = undefined
  }

  invalidate(): void {
    for (const preview of this.previews) preview.invalidate()
  }

  render(width: number): readonly string[] {
    const bg =
      this.status === 'pending'
        ? 'toolPendingBg'
        : this.status === 'success'
          ? 'toolSuccessBg'
          : 'toolErrorBg'
    const inner = Math.max(1, width - 2)
    const lines: (string | Preview)[] = [this.title()]
    const body = this.body()
    if (body.length) lines.push('', ...body)
    const clock = this.clock()
    if (clock) lines.push('', theme.fg('muted', clock))
    const pad = (line: string) => {
      const cut = truncateToWidth(line, inner)
      return theme.bg(
        bg,
        ` ${cut}${' '.repeat(Math.max(0, inner - visibleWidth(cut)))} `,
      )
    }
    const rows = ['', pad('')]
    for (const line of lines) {
      if (typeof line === 'string') rows.push(pad(line))
      else rows.push(...line.render(width))
    }
    return [...rows, pad('')]
  }

  private title(): string {
    if (this.name === 'bash' && this.input && typeof this.input === 'object') {
      const { command, timeout } = this.input as {
        command?: unknown
        timeout?: unknown
      }
      if (typeof command === 'string')
        return (
          theme.bold(`$ ${oneLine(sanitize(command))}`) +
          (typeof timeout === 'number'
            ? theme.fg('muted', ` (timeout ${timeout}s)`)
            : '')
        )
    }
    return `${theme.bold(sanitize(this.name))} ${theme.fg('muted', summarizeInput(this.name, this.input))}`
  }

  private body(): (string | Preview)[] {
    const diff = editDiff(this.name, this.details)
    if (diff && this.status === 'success')
      return renderDiff(sanitize(diff)).split('\n')
    const color = (line: string) =>
      theme.fg(this.status === 'error' ? 'red' : 'muted', line)
    if (this.parts.length)
      return this.parts.map((part) =>
        typeof part === 'string' ? color(part) : part,
      )
    const output = this.displayOutput
    return output ? output.split('\n').map(color) : []
  }

  /** bash only (like pi): `Elapsed 3.0s` while running, `Took 3.2s` after. */
  private clock(): string | undefined {
    if (this.name !== 'bash') return undefined
    if (this.status === 'pending')
      return this.startedAt === undefined || !this.timer
        ? undefined
        : `Elapsed ${formatDuration(Date.now() - this.startedAt)}`
    return this.durationMs === undefined
      ? undefined
      : `Took ${formatDuration(this.durationMs)}`
  }
}

/** Collapsed `!` output keeps the last lines (pi's BashExecutionComponent PREVIEW_LINES) */
const USER_BASH_PREVIEW_LINES = 20

/**
 * A command the user ran with `!` / `!!` (like pi's BashExecutionComponent): `$ command` between two rules,
 * green when its result goes to the model and dim when it doesn't (`!!`), the output's last lines while
 * it runs and after, then how it ended.
 */
export class BashExecution implements Component {
  private output = ''
  private status: 'running' | 'done' | 'error' = 'running'
  private exitCode?: number
  private cancelled = false
  private fullOutputPath?: string
  private backgroundTaskId?: string
  private expanded: boolean

  constructor(
    private readonly command: string,
    private readonly excludeFromContext: boolean,
    expanded: boolean,
  ) {
    this.expanded = expanded
  }

  update(output: string): void {
    if (this.status === 'running') this.output = sanitize(output).trimEnd()
  }

  setResult(result: {
    output: string
    exitCode?: number
    cancelled: boolean
    fullOutputPath?: string
    backgroundTaskId?: string
  }): void {
    this.status = 'done'
    this.output = sanitize(result.output).trimEnd()
    this.exitCode = result.exitCode
    this.cancelled = result.cancelled
    this.fullOutputPath = result.fullOutputPath
    this.backgroundTaskId = result.backgroundTaskId
  }

  /** The command could not run (the error is shown as a notice) */
  setFailed(): void {
    this.status = 'error'
  }

  setExpanded(expanded: boolean): void {
    this.expanded = expanded
  }

  invalidate(): void {}

  render(width: number): readonly string[] {
    const color = this.excludeFromContext ? 'dim' : 'green'
    const inner = Math.max(1, width - 2)
    const rule = theme.fg(color, '─'.repeat(width))
    const lines = [
      theme.fg(color, theme.bold(`$ ${oneLine(sanitize(this.command))}`)),
    ]
    if (this.output) {
      const all = this.output.split('\n')
      const hidden = this.expanded
        ? 0
        : Math.max(0, all.length - USER_BASH_PREVIEW_LINES)
      lines.push('')
      if (hidden)
        lines.push(
          theme.fg('dim', `… ${hidden} earlier lines (Ctrl+O to expand)`),
        )
      for (const line of all.slice(hidden)) lines.push(theme.fg('muted', line))
    }
    if (this.status === 'running')
      lines.push('', theme.fg('muted', 'Running… (Esc to cancel)'))
    else if (this.backgroundTaskId)
      lines.push(
        '',
        theme.fg(
          'muted',
          `(moved to the background as ${this.backgroundTaskId})`,
        ),
      )
    else if (this.cancelled) lines.push('', theme.fg('yellow', '(cancelled)'))
    else if (this.status === 'error')
      lines.push('', theme.fg('red', '(failed)'))
    else if (this.exitCode !== undefined && this.exitCode !== 0)
      lines.push('', theme.fg('red', `(exit ${this.exitCode})`))
    if (this.fullOutputPath)
      lines.push(
        theme.fg(
          'yellow',
          `Output truncated. Full output: ${sanitize(this.fullOutputPath)}`,
        ),
      )
    return [
      '',
      rule,
      ...lines.map((line) => ` ${truncateToWidth(line, inner)}`),
      rule,
    ]
  }
}

/** edit's display diff from its `details` (`EditFileDetails`) */
function editDiff(name: string, details: unknown): string | undefined {
  if (name !== 'edit' || !details || typeof details !== 'object')
    return undefined
  const diff = (details as { diff?: unknown }).diff
  return typeof diff === 'string' && diff ? diff : undefined
}

/** Like pi's bash renderer: `3.2s`, `2m 5s`, `1h 2m 5s`. */
function formatDuration(ms: number): string {
  const seconds = ms / 1000
  if (seconds < 60) return `${seconds.toFixed(1)}s`
  const total = Math.floor(seconds)
  const minutes = Math.floor(total / 60)
  if (minutes < 60) return `${minutes}m ${total % 60}s`
  return `${Math.floor(minutes / 60)}h ${minutes % 60}m ${total % 60}s`
}

/**
 * A notice line in the chat log (errors, retries, compaction, extension notifications, command output, ...).
 * `raw`: the CLI command's own output (e.g. /context colors); color sequences are kept.
 */
export function notice(
  text: string,
  level: 'info' | 'dim' | 'warning' | 'error' = 'info',
  raw = false,
): Component {
  const color =
    level === 'error'
      ? 'red'
      : level === 'warning'
        ? 'yellow'
        : level === 'dim'
          ? 'dim'
          : 'muted'
  const container = new Container()
  container.addChild(new Spacer(1))
  container.addChild(new NoticeText(raw ? text : sanitize(text), color))
  return container
}

/**
 * Command and notice text. A `/status` Path line is fitted to `render`'s width
 * before pi-tui wraps it, so an 80-column terminal does not crack the session id.
 */
class NoticeText implements Component {
  constructor(
    private readonly text: string,
    private readonly color: 'red' | 'yellow' | 'dim' | 'muted',
  ) {}

  invalidate(): void {}

  render(width: number): readonly string[] {
    const fitted = fitStatusLines(this.text, noticeContentWidth(width))
    return new Text(theme.fg(this.color, fitted), 1, 0).render(width)
  }
}

/** A tool's key argument: bash command, file path, search pattern; other tools show compact JSON. */
function summarizeInput(name: string, input: unknown): string {
  if (input && typeof input === 'object') {
    const record = input as Record<string, unknown>
    for (const key of ['command', 'path', 'pattern', 'query', 'url'])
      if (typeof record[key] === 'string') {
        const extra =
          key === 'pattern' && typeof record.path === 'string'
            ? ` (${record.path})`
            : ''
        return sanitize(`${record[key]}${extra}`).replace(/\s+/g, ' ')
      }
  }
  const json = sanitize(JSON.stringify(input, redactImage) ?? '')
  return name && json === '{}' ? '' : json
}

function redactImage(_key: string, value: unknown) {
  const image = inlineImage(value)
  return image && value && typeof value === 'object'
    ? { ...value, data: image.label }
    : value
}

// The runtime serializes ordinary tool objects and structured deltas as text.
// Preserve the original formatting unless a payload actually needs redaction.
function toolText(text: string) {
  if (!/^\s*[[{]/.test(text) || !text.includes('"data"')) return text.trimEnd()
  let redacted = false
  try {
    const parsed = JSON.parse(text, (key, value) => {
      const safe = redactImage(key, value)
      if (safe !== value) redacted = true
      return safe
    })
    if (redacted) return JSON.stringify(parsed, null, 2)
  } catch {
    // Text streams may start with a bracket without being JSON.
  }
  return text.trimEnd()
}

function toolParts(
  output: unknown,
  images: ImageRenderer,
): (string | Preview)[] {
  if (!output || typeof output !== 'object') return []
  const parts = isToolContent(output)
    ? output
    : 'type' in output && output.type === 'content' && 'value' in output
      ? output.value
      : 'content' in output &&
          (output instanceof Error || Object.keys(output).length === 1)
        ? output.content
        : undefined
  if (!Array.isArray(parts) || !parts.some(inlineImage)) return []
  const rows: (string | Preview)[] = []
  for (const part of parts) {
    const image = inlineImage(part)
    if (image) rows.push(new Preview(images, image, image.label))
    else if (part?.type === 'text' && typeof part.text === 'string')
      rows.push(...sanitize(part.text).split('\n'))
    else rows.push(...formatOutput(part).split('\n'))
  }
  return rows
}

function formatOutput(output: unknown): string {
  return sanitize(rawOutput(output))
}

function rawOutput(output: unknown): string {
  if (typeof output === 'string') return toolText(output)
  if (output instanceof Error) return output.message
  if (
    Array.isArray(output) &&
    output.every(
      (part) => part?.type === 'text' && typeof part.text === 'string',
    )
  )
    return output.map((part) => part.text).join('\n')
  // Long results saved to a file (StoredToolResult): what the model got is the preview
  if (
    output &&
    typeof output === 'object' &&
    (output as { kind?: unknown }).kind === 'vela-tool-result' &&
    typeof (output as { preview?: unknown }).preview === 'string'
  )
    return (output as { preview: string }).preview.trimEnd()
  // Canonical image tool results must not fall through to JSON/base64 rendering.
  if (
    output &&
    typeof output === 'object' &&
    'type' in output &&
    output.type === 'content' &&
    'value' in output &&
    Array.isArray(output.value)
  )
    return rawOutput(output.value)
  // AI SDK tool results: { type: 'text', value } / { type: 'json', value } / { type: 'error-text', value }
  if (
    output &&
    typeof output === 'object' &&
    'type' in output &&
    'value' in output &&
    (output.type === 'text' ||
      output.type === 'error-text' ||
      output.type === 'json' ||
      output.type === 'error-json')
  ) {
    const value = (output as { value: unknown }).value
    if (typeof value === 'string') return toolText(value)
  }
  return JSON.stringify(output, redactImage, 2) ?? ''
}

/**
 * Strip terminal escape sequences and control characters from external text (tool output, model answers,
 * channel messages) before it reaches the terminal (like pi's stripAnsi + sanitizeBinaryOutput); otherwise file
 * contents or people in a channel could change the terminal title, write the clipboard (OSC 52) or garble the
 * screen. Newlines and tabs are kept.
 */
export function sanitize(text: string): string {
  return (
    stripTerminalSequences(text)
      .replace(/\r\n?/g, '\n')
      // biome-ignore lint/suspicious/noControlCharactersInRegex: stripping control characters is the point
      .replace(/[\x00-\x08\x0B-\x1F\x7F-\x9F\uFFF9-\uFFFB]/g, '')
  )
}

export function dialogBox(
  title: string,
  body: Component,
  hint: string,
): Component {
  const box = new Container()
  box.addChild(new Spacer(1))
  box.addChild(new Text(theme.fg('border', '─'.repeat(3)), 0, 0))
  box.addChild(new Text(theme.bold(title), 1, 0))
  box.addChild(new Spacer(1))
  box.addChild(body)
  box.addChild(new Spacer(1))
  box.addChild(new Text(theme.fg('dim', hint), 1, 0))
  return box
}

/** Text of the last assistant message that has any (tool-call-only steps are skipped). */
export function lastAnswer(messages: readonly ModelMessage[]): string {
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i] as ModelMessage
    if (message.role !== 'assistant') continue
    const text =
      typeof message.content === 'string'
        ? message.content
        : message.content
            .map((part) => (part.type === 'text' ? part.text : ''))
            .join('')
    if (text.trim()) return text
  }
  return ''
}

/** EIO: tty reads / writes after hangup; ENOTTY: the tty was revoked (same set as pi). */
const DEAD_TERMINAL_ERROR_CODES = new Set([
  'EIO',
  'EPIPE',
  'ENOTCONN',
  'ENOTTY',
])

export function isDeadTerminalError(error: unknown): boolean {
  const code = (error as { code?: unknown } | null)?.code
  return typeof code === 'string' && DEAD_TERMINAL_ERROR_CODES.has(code)
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

export function oneLine(text: string): string {
  return text.replace(/\s+/g, ' ')
}

/** An Input that draws `*` for each character (API keys in `/login`); the cursor stays in place since lengths match */
export class SecretInput extends Input {
  override render(width: number): string[] {
    const value = this.getValue()
    this.setValue('*'.repeat(value.length))
    try {
      return super.render(width)
    } finally {
      this.setValue(value)
    }
  }
}
