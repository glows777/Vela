import {
  AlertCircle,
  Check,
  ChevronRight,
  FileText,
  GitBranch,
  Globe,
  Pencil,
  Search,
  Terminal,
  Wrench,
} from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import type { MessageToolCall } from '../../shared/bridge.ts'
import { useI18n } from '../i18n.tsx'
import { cn } from '../ui/cn.ts'
import { Collapsible } from '../ui/collapsible.tsx'
import { TranscriptImage } from './image-preview.tsx'
import { useLiveMotionScope } from './live-motion-context.ts'
import { TodoCard } from './todo-card.tsx'
import { parseTodoItems } from './todo-model.ts'
import { styles } from './tool-card-styles.ts'
import {
  extractRawToolArg,
  type NormalizedTool,
  normalizeToolDisplay,
  stripShellWrapper,
} from './tool-summary.ts'

type ToolData = MessageToolCall & { startedAt?: number }

function isShellCommandTool(name: string): boolean {
  const lower = name.toLowerCase()
  return (
    lower === 'bash' || lower === 'commandexecution' || lower === 'run_command'
  )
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

function ToolCategoryIcon({
  category,
}: {
  category: NormalizedTool['category']
}) {
  switch (category) {
    case 'command':
    case 'script':
      return <Terminal size={13} aria-hidden="true" />
    case 'read':
      return <FileText size={13} aria-hidden="true" />
    case 'edit':
      return <Pencil size={13} aria-hidden="true" />
    case 'search':
      return <Search size={13} aria-hidden="true" />
    case 'web':
      return <Globe size={13} aria-hidden="true" />
    case 'github':
      return <GitBranch size={13} aria-hidden="true" />
    default:
      return <Wrench size={13} aria-hidden="true" />
  }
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

function RunningBashDrawerBody({ tool }: { tool: ToolData }) {
  const { t } = useI18n()
  const [elapsedMs, setElapsedMs] = useState(() =>
    tool.startedAt ? Math.max(0, Date.now() - tool.startedAt) : 0,
  )
  const outRef = useRef<HTMLPreElement>(null)
  const isBash = tool.name.toLowerCase() === 'bash'
  const command =
    stripShellWrapper(extractRawToolArg(tool.name, tool.input)) ||
    (isBash ? 'bash' : t('chat.tool.kindShell'))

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
    <div className={styles.bashDrawerWrap}>
      <section
        className={styles.bashBox}
        data-bash-drawer="true"
        aria-label={t('chat.tool.bashRunningAria', {
          kind: isBash ? 'bash' : t('chat.tool.bashRunningKindCommand'),
          command,
        })}
      >
        <div className={styles.bashHead}>
          <span className={styles.bashTitle}>
            <Terminal size={12} aria-hidden="true" />
            <code>{command}</code>
          </span>
          <span className={styles.bashMeta}>
            <span className={styles.bashDot} aria-hidden="true" />
            {t('chat.tool.bashRunning', {
              duration: formatDuration(elapsedMs),
            })}
          </span>
        </div>
        {tool.output ? (
          <pre ref={outRef} className={styles.bashOutput}>
            {tool.output}
          </pre>
        ) : null}
      </section>
    </div>
  )
}

/**
 * Direction 1B unified flat tool row:
 * - Newly arriving live tool rows rise smoothly (`0fr -> 1fr` + `translateY(10px -> 0)`).
 * - `Running -> Done` morphs IN-PLACE on the same mounted DOM row (dot crossfades to `✓`,
 *   shimmer calms, duration slides in).
 * - Running shell commands (`bash` / `commandExecution`) glide open a smooth collapsible
 *   dark output drawer directly below the same row and glide shut on completion.
 * - Clicking any row opens its full input/output/edit diff details.
 */
export function ToolCard({
  tool,
  sessionId,
  active,
}: {
  tool: ToolData
  sessionId: string
  active?: boolean
}) {
  const { locale, t } = useI18n()
  const [open, setOpen] = useState(false)
  const motionScope = useLiveMotionScope()
  const animateEnterRef = useRef<boolean | null>(null)
  if (animateEnterRef.current === null) {
    animateEnterRef.current = motionScope.claimToolEnter(tool.id)
  }
  const animateEnter = animateEnterRef.current

  if (tool.name === 'todo' && !tool.isError && tool.status !== 'error') {
    const todoItems = parseTodoItems(tool.input)
    if (todoItems !== null) {
      return (
        <TodoCard
          items={todoItems}
          active={active ?? tool.status === 'running'}
        />
      )
    }
  }

  const { kind, category, arg } = normalizeToolDisplay(tool, locale)
  const isRunning = tool.status === 'running'
  const isPending = tool.status === 'pending'
  const isSettled = !isRunning && !isPending
  const isError = tool.status === 'error' || Boolean(tool.isError)
  const isRunningBash = isShellCommandTool(tool.name) && isRunning
  const duration = formatDuration(tool.durationMs)
  const inputText = formatInputBlock(tool.input)
  const hasEditDiff =
    (tool.name === 'edit' || tool.name === 'fileChange') &&
    extractEditHunks(tool.input).length > 0
  const statusLabel = isRunning
    ? t('chat.tool.statusRunning')
    : isPending
      ? t('chat.tool.statusPending')
      : isError
        ? t('chat.tool.statusFailed')
        : t('chat.tool.statusCompleted')

  return (
    <div
      className="vela-rise-slot"
      data-live-enter={animateEnter ? 'true' : undefined}
    >
      <div className="vela-rise-slot-inner">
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
            <span className={styles.toolIcon} aria-hidden="true">
              <ToolCategoryIcon category={category} />
            </span>
            <span className={styles.srOnly}>{statusLabel}, </span>
            <code className={cn(styles.name, isRunning && 'vela-shimmer-text')}>
              {kind}
            </code>
            {arg ? <span className={styles.arg}>{arg}</span> : null}
            <span className={styles.spacer} />
            {duration ? (
              <span className={styles.duration}>{duration}</span>
            ) : null}
            <ChevronRight
              size={12}
              aria-hidden="true"
              className={cn(styles.chevron, open && styles.chevronOpen)}
            />
            <span
              className="vela-status-slot"
              data-settled={isSettled ? 'true' : 'false'}
              aria-hidden="true"
            >
              <span className="vela-status-live">
                <span
                  className={isRunning ? styles.liveDot : styles.pendingDot}
                />
              </span>
              <span className="vela-status-done">
                {isError ? (
                  <AlertCircle size={13} className={styles.errIcon} />
                ) : (
                  <Check size={13} className={styles.okIcon} />
                )}
              </span>
            </span>
          </button>
          {isShellCommandTool(tool.name) ? (
            <Collapsible open={isRunningBash} animateOnMount={animateEnter}>
              <RunningBashDrawerBody tool={tool} />
            </Collapsible>
          ) : null}
          <Collapsible open={open}>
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
                <pre className={cn(styles.pre, isError && styles.preError)}>
                  {tool.output}
                </pre>
              ) : null}
            </div>
          </Collapsible>
        </div>
      </div>
    </div>
  )
}
