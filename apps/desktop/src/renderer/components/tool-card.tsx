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
import {
  memo,
  type ReactNode,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react'
import type { MessageToolCall } from '../../shared/bridge.ts'
import { parseAskCardData } from '../../shared/herdr-ask-card.ts'
import { collapseLineDiff, computeLineDiff } from '../../shared/line-diff.ts'
import {
  type EditHunk,
  extractEditHunks,
  isEditDiffToolName,
} from '../../shared/turn-changes.ts'
import { useI18n } from '../i18n.tsx'
import { cn } from '../ui/cn.ts'
import { Collapsible } from '../ui/collapsible.tsx'
import { vela } from '../vela.ts'
import { AskQuestionCard } from './ask-question-card.tsx'
import { TranscriptImage } from './image-preview.tsx'
import { useLiveMotionScope } from './live-motion-context.ts'
import { TodoCard } from './todo-card.tsx'
import { parseTodoItems } from './todo-model.ts'
import { styles } from './tool-card-styles.ts'
import {
  extractPrimaryToolArg,
  extractRawToolArg,
  type NormalizedTool,
  normalizeToolDisplay,
  stripShellWrapper,
} from './tool-summary.ts'

type ToolData = MessageToolCall & { startedAt?: number }

const MAX_FIELD_VALUE_CHARS = 2000
const COMPACT_JSON_MAX_CHARS = 80
export const MAX_TOOL_PRE_CHARS = 32_000
const URL_TOKEN_RE = /https?:\/\/[^\s<>()[\]"'`]+/g
const TRAILING_PUNCT_RE = /[.,;:!?]+$/

type ClippedToolText = {
  text: string
  truncated: boolean
  shown: number
  total: number
}

/** Bounds rendered `<pre>` tool input/output strings so multi-MB payloads stay responsive. */
export function clipToolPreText(
  text: string,
  maxChars = MAX_TOOL_PRE_CHARS,
): ClippedToolText {
  if (text.length <= maxChars) {
    return { text, truncated: false, shown: text.length, total: text.length }
  }
  return {
    text: text.slice(0, maxChars),
    truncated: true,
    shown: maxChars,
    total: text.length,
  }
}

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
    return JSON.stringify(input, null, 2) ?? String(input)
  } catch {
    return String(input)
  }
}

function clipFieldText(text: string): string {
  if (text.length <= MAX_FIELD_VALUE_CHARS) return text
  return `${text.slice(0, MAX_FIELD_VALUE_CHARS)}…`
}

function formatFieldValue(value: unknown): string {
  if (typeof value === 'string') return clipFieldText(value)
  if (typeof value === 'number' || typeof value === 'boolean') {
    return String(value)
  }
  try {
    const compact = JSON.stringify(value)
    if (compact !== undefined && compact.length <= COMPACT_JSON_MAX_CHARS) {
      return compact
    }
    return clipFieldText(JSON.stringify(value, null, 2) ?? String(value))
  } catch {
    return clipFieldText(String(value))
  }
}

export type ToolInputField = {
  key: string
  value: string
}

/**
 * Extracts scannable 2-column `key  value` rows for generic/MCP tool inputs,
 * omitting empty values and the primary argument already displayed in the row header.
 */
export function extractToolInputFields(
  name: string,
  input: unknown,
  displayedArg: string,
): ToolInputField[] {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) {
    return []
  }
  const rec = input as Record<string, unknown>
  const primary = extractPrimaryToolArg(name, input)
  const normDisplayed = displayedArg.trim().replace(/\s+/g, ' ')
  const fields: ToolInputField[] = []

  for (const [key, raw] of Object.entries(rec)) {
    if (raw === null || raw === undefined) continue
    if (typeof raw === 'string') {
      const trimmed = raw.trim()
      if (!trimmed) continue
      const normVal = trimmed.replace(/\s+/g, ' ')
      if (
        normDisplayed &&
        ((primary?.key === key && normDisplayed.includes(normVal)) ||
          normVal === normDisplayed)
      ) {
        continue
      }
      fields.push({ key, value: clipFieldText(raw) })
      continue
    }
    fields.push({ key, value: formatFieldValue(raw) })
  }
  return fields
}

function LinkifiedFieldValue({ text }: { text: string }) {
  const { t } = useI18n()
  const [failedHref, setFailedHref] = useState<string | null>(null)
  const nodes = useMemo(() => {
    const parts: ReactNode[] = []
    URL_TOKEN_RE.lastIndex = 0
    let cursor = 0
    let match = URL_TOKEN_RE.exec(text)
    let idx = 0
    while (match) {
      let urlText = match[0]!
      const trailing = TRAILING_PUNCT_RE.exec(urlText)
      if (trailing) {
        urlText = urlText.slice(0, urlText.length - trailing[0]!.length)
      }
      if (URL.canParse(urlText)) {
        const parsed = new URL(urlText)
        if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
          if (match.index > cursor) {
            parts.push(text.slice(cursor, match.index))
          }
          const href = parsed.href
          parts.push(
            <a
              key={`u-${idx++}-${match.index}`}
              href={href}
              className={styles.fieldLink}
              onClick={(event) => {
                event.preventDefault()
                setFailedHref(null)
                void vela.openMessageLink(href).catch(() => setFailedHref(href))
              }}
            >
              {urlText}
            </a>,
          )
          cursor = match.index + urlText.length
        }
      }
      match = URL_TOKEN_RE.exec(text)
    }
    if (cursor < text.length) parts.push(text.slice(cursor))
    return parts
  }, [text])

  return (
    <>
      {nodes}
      {failedHref ? (
        <span role="status" className="ml-1.5 text-accent-ink">
          {t('chat.markdown.linkOpenError')}
        </span>
      ) : null}
    </>
  )
}

function ToolInputFieldsView({
  fields,
}: {
  fields: readonly ToolInputField[]
}) {
  if (fields.length === 0) return null
  return (
    <div className={styles.fieldsList} data-tool-fields="true">
      {fields.map((field) => (
        <div
          key={field.key}
          className={styles.fieldRow}
          data-tool-field-key={field.key}
        >
          <span className={styles.fieldKey} title={field.key}>
            {field.key}
          </span>
          <span className={styles.fieldVal}>
            <LinkifiedFieldValue text={field.value} />
          </span>
        </div>
      ))}
    </div>
  )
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

function EditHunkDiff({
  hunk,
  showPathHeader,
}: {
  hunk: EditHunk
  showPathHeader: boolean
}) {
  const { t } = useI18n()
  const [expandedAll, setExpandedAll] = useState(false)
  const diff = useMemo(
    () =>
      computeLineDiff(hunk.oldStr, hunk.newStr, {
        oldStart: hunk.startLine,
        maxRows: 600,
      }),
    [hunk.oldStr, hunk.newStr, hunk.startLine],
  )
  const entries = useMemo(
    () =>
      expandedAll
        ? diff.rows.map((row) => ({ kind: 'line' as const, ...row }))
        : collapseLineDiff(diff.rows, 3),
    [diff.rows, expandedAll],
  )

  if (diff.rows.length === 0) return null

  return (
    <div className={styles.diff} data-edit-diff="true">
      {showPathHeader && hunk.filePath ? (
        <div className={styles.diffHead} title={hunk.filePath}>
          {hunk.filePath}
        </div>
      ) : null}
      {entries.map((entry) => {
        if (entry.kind === 'collapse') {
          return (
            <button
              key={`${hunk.key}-c-${entry.startIndex}`}
              type="button"
              className={styles.diffCollapseBtn}
              data-diff-collapsed="true"
              onClick={() => setExpandedAll(true)}
            >
              {t('chat.diff.collapsedLines', { count: entry.hiddenCount })}
            </button>
          )
        }
        const rowClass =
          entry.op === 'add'
            ? styles.diffAdd
            : entry.op === 'remove'
              ? styles.diffRemove
              : styles.diffCtx
        const markClass =
          entry.op === 'add'
            ? styles.diffMarkAdd
            : entry.op === 'remove'
              ? styles.diffMarkRemove
              : styles.diffMarkCtx
        const mark =
          entry.op === 'add' ? '+' : entry.op === 'remove' ? '-' : ' '
        return (
          <div
            key={`${hunk.key}-${entry.op}-${entry.oldLine ?? 'n'}-${entry.newLine ?? 'n'}`}
            className={rowClass}
            data-diff-op={entry.op}
          >
            <span className={styles.diffNum} data-diff-old-line>
              {entry.oldLine ?? ''}
            </span>
            <span className={styles.diffNum} data-diff-new-line>
              {entry.newLine ?? ''}
            </span>
            <span className={markClass}>{mark}</span>
            <span className={styles.diffCode}>{entry.text}</span>
          </div>
        )
      })}
      {diff.truncated ? (
        <div className={styles.diffTruncated} data-diff-truncated="true">
          {t('chat.diff.truncated', {
            shown: diff.rows.length,
            total: diff.totalRows,
          })}
        </div>
      ) : null}
    </div>
  )
}

export function EditDiffView({
  input,
  hunks: explicitHunks,
  showFileHeaders,
}: {
  input?: unknown
  hunks?: readonly EditHunk[]
  showFileHeaders?: boolean
}) {
  const hunks = useMemo(
    () => explicitHunks ?? extractEditHunks(input),
    [explicitHunks, input],
  )
  if (hunks.length === 0) return null
  const distinctPaths = new Set(hunks.map((h) => h.filePath).filter(Boolean))
  const showPathHeader = showFileHeaders ?? distinctPaths.size > 1
  return (
    <div className="flex flex-col gap-1.5">
      {hunks.map((hunk) => (
        <EditHunkDiff
          key={hunk.key}
          hunk={hunk}
          showPathHeader={showPathHeader}
        />
      ))}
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

  const liveOutput =
    tool.output && tool.output.length > MAX_TOOL_PRE_CHARS
      ? tool.output.slice(-MAX_TOOL_PRE_CHARS)
      : tool.output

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
        {liveOutput ? (
          <pre ref={outRef} className={styles.bashOutput}>
            {liveOutput}
          </pre>
        ) : null}
      </section>
    </div>
  )
}

function ToolPreBlock({
  text,
  isError = false,
}: {
  text: string
  isError?: boolean
}) {
  const { t } = useI18n()
  const clipped = useMemo(() => clipToolPreText(text), [text])
  if (!clipped.truncated) {
    return (
      <pre className={cn(styles.pre, isError && styles.preError)}>
        {clipped.text}
      </pre>
    )
  }
  return (
    <div className={styles.preWrap}>
      <pre
        className={cn(styles.pre, styles.preInner, isError && styles.preError)}
      >
        {clipped.text}
      </pre>
      <div className={styles.preTruncated} data-tool-truncated="true">
        {t('chat.tool.outputTruncated', {
          shown: clipped.shown.toLocaleString(),
          total: clipped.total.toLocaleString(),
        })}
      </div>
    </div>
  )
}

/**
 * Lazily mounted inside `<Collapsible open={open}>` so collapsed tool rows never
 * run `extractEditHunks`, `extractToolInputFields`, or `JSON.stringify(tool.input)`.
 */
export function ToolCardDetails({
  tool,
  arg,
  isShell,
  isError,
  sessionId,
}: {
  tool: ToolData
  arg: string
  isShell: boolean
  isError: boolean
  sessionId: string
}) {
  const editHunks = useMemo(
    () => (isEditDiffToolName(tool.name) ? extractEditHunks(tool.input) : []),
    [tool.name, tool.input],
  )
  const hasEditDiff = editHunks.length > 0
  const isObjectInput =
    typeof tool.input === 'object' &&
    tool.input !== null &&
    !Array.isArray(tool.input)
  const inputFields = useMemo(
    () =>
      !hasEditDiff && !isShell && isObjectInput
        ? extractToolInputFields(tool.name, tool.input, arg)
        : [],
    [hasEditDiff, isShell, isObjectInput, tool.name, tool.input, arg],
  )
  const showRawInput =
    !hasEditDiff && (isShell || !isObjectInput) && tool.input !== undefined
  const inputText = useMemo(
    () => (showRawInput ? formatInputBlock(tool.input) : ''),
    [showRawInput, tool.input],
  )

  return (
    <div className={styles.details}>
      {hasEditDiff ? (
        <EditDiffView hunks={editHunks} />
      ) : inputFields.length > 0 ? (
        <ToolInputFieldsView fields={inputFields} />
      ) : inputText ? (
        <ToolPreBlock text={inputText} />
      ) : null}
      {tool.resultBlocks?.map((block) =>
        block.type === 'image' ? (
          <TranscriptImage
            key={block.index}
            image={block.image}
            sessionId={sessionId}
          />
        ) : (
          <ToolPreBlock key={block.index} text={block.text} />
        ),
      )}
      {!tool.resultBlocks && tool.output ? (
        <ToolPreBlock text={tool.output} isError={isError} />
      ) : null}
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
 * - Clicking any row lazily mounts its line-level LCS edit diff, scannable `key  value`
 *   input fields (non-Edit, non-Bash), or bounded command & tool output details.
 */
export const ToolCard = memo(function ToolCard({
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

  const askCard = parseAskCardData(tool)
  if (askCard !== null) {
    return <AskQuestionCard data={askCard} toolName={tool.name} />
  }

  const { kind, category, arg } = normalizeToolDisplay(tool, locale)
  const isRunning = tool.status === 'running'
  const isPending = tool.status === 'pending'
  const isSettled = !isRunning && !isPending
  const isError = tool.status === 'error' || Boolean(tool.isError)
  const isShell = isShellCommandTool(tool.name)
  const isRunningBash = isShell && isRunning
  const duration = formatDuration(tool.durationMs)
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
            <code
              className={cn(
                styles.name,
                arg && styles.nameWithArg,
                isRunning && 'vela-shimmer-text',
              )}
              title={kind}
            >
              {kind}
            </code>
            {arg ? (
              <span className={styles.arg}>{arg}</span>
            ) : (
              <span className={styles.spacer} />
            )}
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
          {isShell ? (
            <Collapsible open={isRunningBash} animateOnMount={animateEnter}>
              <RunningBashDrawerBody tool={tool} />
            </Collapsible>
          ) : null}
          <Collapsible open={open}>
            <ToolCardDetails
              tool={tool}
              arg={arg}
              isShell={isShell}
              isError={isError}
              sessionId={sessionId}
            />
          </Collapsible>
        </div>
      </div>
    </div>
  )
})
