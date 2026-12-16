import { AlertCircle, Check, ChevronRight, Terminal } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import type { MessageToolCall } from '../../shared/bridge.ts'
import { TranscriptImage } from './image-preview.tsx'
import { TodoCard } from './todo-card.tsx'
import { parseTodoItems } from './todo-model.ts'
import styles from './tool-card.module.css'
import {
  extractRawToolArg,
  normalizeToolDisplay,
  stripShellWrapper,
} from './tool-summary.ts'

type ToolData = MessageToolCall & { startedAt?: number }

function isShellCommandTool(name: string): boolean {
  const lower = name.toLowerCase()
  return lower === 'bash' || lower === 'commandexecution'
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

type EditHunk = {
  key: string
  oldStr?: string
  newStr?: string
}

function readSingleHunk(
  rec: Record<string, unknown>,
  key: string,
): EditHunk | undefined {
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
  if (oldStr === undefined && newStr === undefined) return undefined
  return { key, oldStr, newStr }
}

function extractEditHunks(input: unknown): EditHunk[] {
  if (typeof input !== 'object' || input === null) return []
  const rec = input as Record<string, unknown>
  if (Array.isArray(rec.edits)) {
    const hunks: EditHunk[] = []
    for (const item of rec.edits) {
      if (typeof item !== 'object' || item === null) continue
      const hunk = readSingleHunk(
        item as Record<string, unknown>,
        `e-${hunks.length}`,
      )
      if (hunk) hunks.push(hunk)
    }
    if (hunks.length > 0) return hunks
  }
  const single = readSingleHunk(rec, 'single')
  return single ? [single] : []
}

export function EditDiffView({ input }: { input: unknown }) {
  const hunks = extractEditHunks(input)
  if (hunks.length === 0) return null
  return (
    <div className={styles.diff}>
      {hunks.flatMap((hunk) => {
        const removed = numberedLines(hunk.oldStr, `${hunk.key}-r`).map(
          (entry) => (
            <div key={entry.key} className={styles.diffRemove}>
              <span>-</span>
              <span>{entry.line}</span>
            </div>
          ),
        )
        const added = numberedLines(hunk.newStr, `${hunk.key}-a`).map(
          (entry) => (
            <div key={entry.key} className={styles.diffAdd}>
              <span>+</span>
              <span>{entry.line}</span>
            </div>
          ),
        )
        return [...removed, ...added]
      })}
    </div>
  )
}

function RunningBashCard({ tool }: { tool: ToolData }) {
  const [elapsedMs, setElapsedMs] = useState(() =>
    tool.startedAt ? Math.max(0, Date.now() - tool.startedAt) : 0,
  )
  const outRef = useRef<HTMLPreElement>(null)
  const isBash = tool.name.toLowerCase() === 'bash'
  const command =
    stripShellWrapper(extractRawToolArg(tool.name, tool.input)) ||
    (isBash ? 'bash' : 'Shell')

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
      data-tool-name={tool.name}
      data-tool-status="running"
      aria-label={`Running ${isBash ? 'bash' : 'command'}: ${command}`}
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
 * Tool call surface: live shell commands (`bash` / `commandExecution`) render in dark `inverse`
 * chrome with elapsed timer & tail stream, while completed/other tools collapse to one row.
 */
export function ToolCard({
  tool,
  sessionId,
  active = false,
}: {
  tool: ToolData
  sessionId: string
  active?: boolean
}) {
  const [open, setOpen] = useState(false)

  if (isShellCommandTool(tool.name) && tool.status === 'running') {
    return <RunningBashCard tool={tool} />
  }

  if (tool.name === 'todo' && !tool.isError && tool.status !== 'error') {
    const todoItems = parseTodoItems(tool.input)
    if (todoItems !== null) {
      return (
        <TodoCard
          items={todoItems}
          active={active || tool.status === 'running'}
        />
      )
    }
  }

  const { kind, arg } = normalizeToolDisplay(tool)
  const duration = formatDuration(tool.durationMs)
  const inputText = formatInputBlock(tool.input)
  const hasEditDiff =
    (tool.name === 'edit' || tool.name === 'fileChange') &&
    extractEditHunks(tool.input).length > 0
  const statusLabel =
    tool.status === 'running'
      ? 'running'
      : tool.status === 'pending'
        ? 'pending'
        : tool.status === 'error' || tool.isError
          ? 'failed'
          : 'completed'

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
          ) : tool.status === 'pending' ? (
            <span className={styles.pendingDot} />
          ) : tool.status === 'error' || tool.isError ? (
            <AlertCircle size={13} className={styles.errIcon} />
          ) : (
            <Check size={13} className={styles.okIcon} />
          )}
        </span>
        <span className={styles.srOnly}>{statusLabel}, </span>
        <code className={styles.name}>{kind}</code>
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
          {tool.resultBlocks?.map((block) =>
            block.type === 'image' ? (
              <TranscriptImage
                key={block.index}
                image={block.image}
                sessionId={sessionId}
              />
            ) : (
              <pre key={block.index} className={styles.pre}>
                {block.text}
              </pre>
            ),
          )}
          {!tool.resultBlocks && tool.output ? (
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
