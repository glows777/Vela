import { AlertCircle, Check, ChevronRight, Terminal } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import type { MessageToolCall } from '../../shared/bridge.ts'
import styles from './tool-card.module.css'

type ToolData = MessageToolCall & { startedAt?: number }

function summarizeToolArg(name: string, input: unknown): string {
  if (typeof input === 'string') return input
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

function formatDuration(ms?: number): string {
  if (ms === undefined || !Number.isFinite(ms)) return ''
  if (ms < 1000) return `${Math.max(0, Math.round(ms))}ms`
  return `${(ms / 1000).toFixed(1)}s`
}

function formatInputBlock(input: unknown): string {
  if (input === undefined) return ''
  if (typeof input === 'string') return input
  try {
    return JSON.stringify(input, null, 2)
  } catch {
    return String(input)
  }
}

function numberedLines(text: string | undefined, prefix: string) {
  if (text === undefined) return []
  const seen = new Map<string, number>()
  return text.split('\n').map((line) => {
    const count = (seen.get(line) ?? 0) + 1
    seen.set(line, count)
    return { key: `${prefix}:${line}:${count}`, line }
  })
}

function EditDiffView({ input }: { input: unknown }) {
  if (typeof input !== 'object' || input === null) return null
  const rec = input as Record<string, unknown>
  const oldStr =
    typeof rec.old_string === 'string'
      ? rec.old_string
      : typeof rec.oldText === 'string'
        ? rec.oldText
        : undefined
  const newStr =
    typeof rec.new_string === 'string'
      ? rec.new_string
      : typeof rec.newText === 'string'
        ? rec.newText
        : undefined
  if (oldStr === undefined && newStr === undefined) return null
  const removed = numberedLines(oldStr, 'r')
  const added = numberedLines(newStr, 'a')
  return (
    <div className={styles.diff}>
      {removed.map((entry) => (
        <div key={entry.key} className={styles.diffRemove}>
          <span>-</span>
          <span>{entry.line}</span>
        </div>
      ))}
      {added.map((entry) => (
        <div key={entry.key} className={styles.diffAdd}>
          <span>+</span>
          <span>{entry.line}</span>
        </div>
      ))}
    </div>
  )
}

function RunningBashCard({ tool }: { tool: ToolData }) {
  const [elapsedMs, setElapsedMs] = useState(() =>
    tool.startedAt ? Math.max(0, Date.now() - tool.startedAt) : 0,
  )
  const outRef = useRef<HTMLPreElement>(null)
  const command = summarizeToolArg('bash', tool.input) || 'bash'

  useEffect(() => {
    const start = tool.startedAt ?? Date.now()
    const tick = () => setElapsedMs(Math.max(0, Date.now() - start))
    tick()
    const timer = window.setInterval(tick, 400)
    return () => window.clearInterval(timer)
  }, [tool.startedAt])

  useEffect(() => {
    const node = outRef.current
    if (!node || tool.output === undefined) return
    node.scrollTop = node.scrollHeight
  }, [tool.output])

  return (
    <section
      className={styles.bashCard}
      data-tool-name="bash"
      data-tool-status="running"
      aria-label={`Running bash: ${command}`}
    >
      <div className={styles.bashHead}>
        <span className={styles.bashTitle}>
          <Terminal size={13} aria-hidden="true" />
          <code>{command}</code>
        </span>
        <span className={styles.bashMeta}>
          <span className={styles.bashDot} aria-hidden="true" />
          running · {formatDuration(elapsedMs)}
        </span>
      </div>
      {tool.output ? (
        <pre ref={outRef} className={styles.bashOutput}>
          {tool.output}
        </pre>
      ) : null}
    </section>
  )
}

/**
 * Tool call surface: live `bash` renders in dark `inverse` chrome with elapsed timer & tail stream,
 * while completed/non-bash tools collapse to one scannable row and expand on click.
 */
export function ToolCard({ tool }: { tool: ToolData }) {
  const [open, setOpen] = useState(false)

  if (tool.name === 'bash' && tool.status === 'running') {
    return <RunningBashCard tool={tool} />
  }

  const arg = summarizeToolArg(tool.name, tool.input)
  const duration = formatDuration(tool.durationMs)
  const inputText = formatInputBlock(tool.input)
  const hasEditDiff =
    tool.name === 'edit' &&
    typeof tool.input === 'object' &&
    tool.input !== null &&
    ('old_string' in tool.input ||
      'new_string' in tool.input ||
      'oldText' in tool.input ||
      'newText' in tool.input)

  return (
    <div
      className={styles.rowWrap}
      data-tool-name={tool.name}
      data-tool-status={tool.status}
    >
      <button
        type="button"
        className={styles.row}
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
      >
        <span className={styles.mark} aria-hidden="true">
          {tool.status === 'running' ? (
            <span className={styles.liveDot} />
          ) : tool.status === 'error' || tool.isError ? (
            <AlertCircle size={13} className={styles.errIcon} />
          ) : (
            <Check size={13} className={styles.okIcon} />
          )}
        </span>
        <code className={styles.name}>{tool.name}</code>
        {arg ? <span className={styles.arg}>{arg}</span> : null}
        <span className={styles.spacer} />
        {duration ? <span className={styles.duration}>{duration}</span> : null}
        <ChevronRight
          size={13}
          aria-hidden="true"
          className={[styles.chevron, open ? styles.chevronOpen : '']
            .filter(Boolean)
            .join(' ')}
        />
      </button>
      {open ? (
        <div className={styles.details}>
          {hasEditDiff ? (
            <EditDiffView input={tool.input} />
          ) : inputText ? (
            <pre className={styles.pre}>{inputText}</pre>
          ) : null}
          {tool.output ? (
            <pre
              className={[
                styles.pre,
                tool.isError || tool.status === 'error' ? styles.preError : '',
              ]
                .filter(Boolean)
                .join(' ')}
            >
              {tool.output}
            </pre>
          ) : null}
        </div>
      ) : null}
    </div>
  )
}
