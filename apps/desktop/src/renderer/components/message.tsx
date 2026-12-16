import { Check, Copy, RotateCw } from 'lucide-react'
import {
  type ComponentPropsWithoutRef,
  memo,
  type ReactNode,
  type Ref,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react'
import Markdown, {
  type AllowElement,
  type Components,
  type ExtraProps,
} from 'react-markdown'
import remarkGfm from 'remark-gfm'
import type { Message, ReplyBlock } from '../../shared/bridge.ts'
import { formatClock, formatFullTime } from '../format.ts'
import type { DisplayMessage } from '../session/native-replies.ts'
import { committedTextStarts } from '../session/reply-blocks.ts'
import { vela } from '../vela.ts'
import { CodeBlock } from './code-block.tsx'
import { MarkdownImage, TranscriptImage } from './image-preview.tsx'
import { styles } from './message-styles.ts'
import { ThinkingBlock } from './thinking-block.tsx'
import { LIVE_THINKING_BLOCK } from './thinking-state.ts'
import { ToolCard } from './tool-card.tsx'
import { RunningToolRow, ToolGroupRow, TurnRollup } from './tool-group.tsx'
import {
  groupCompletedParts,
  resolveMessageBlocks,
  splitCompletedBlocks,
} from './tool-summary.ts'
import { UserImages } from './user-images.tsx'

function MessageLink({ children, href }: ComponentPropsWithoutRef<'a'>) {
  const [failed, setFailed] = useState(false)
  if (!href) return <>{children}</>
  return (
    <>
      <a
        href={href}
        onClick={(event) => {
          const target = event.target
          if (
            !(target instanceof Element) ||
            !event.currentTarget.contains(target)
          )
            return
          event.preventDefault()
          if (target.closest('button')) return
          setFailed(false)
          void vela.openMessageLink(href).catch(() => setFailed(true))
        }}
      >
        {children}
      </a>
      {failed ? <span role="status"> Could not open link.</span> : null}
    </>
  )
}

const httpLink = (href: string) => {
  if (!URL.canParse(href)) return ''
  const url = new URL(href)
  return url.protocol === 'http:' || url.protocol === 'https:' ? url.href : ''
}

function MessageActionRow({
  messageId,
  copyText,
  retryPrompt,
  onRetry,
  timestamp,
  timestampIso,
  extra,
}: {
  messageId: string
  copyText?: string
  retryPrompt?: string
  onRetry?: (prompt: string, messageId: string) => void
  timestamp?: string
  timestampIso?: string
  extra?: ReactNode
}) {
  const [copyState, setCopyState] = useState<
    'Copy' | 'Copied' | 'Could not copy'
  >('Copy')
  const timerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)

  useEffect(() => {
    return () => {
      if (timerRef.current !== undefined) clearTimeout(timerRef.current)
    }
  }, [])

  const handleCopy = () => {
    if (!copyText) return
    if (timerRef.current !== undefined) clearTimeout(timerRef.current)
    void vela.copyMessageCode(copyText).then(
      () => {
        setCopyState('Copied')
        timerRef.current = setTimeout(() => setCopyState('Copy'), 1800)
      },
      () => {
        setCopyState('Could not copy')
        timerRef.current = setTimeout(() => setCopyState('Copy'), 2200)
      },
    )
  }

  return (
    <div
      className={styles.actionRow}
      data-message-actions="true"
      data-copied={copyState !== 'Copy' ? 'true' : undefined}
    >
      {timestamp ? (
        <time
          className={styles.time}
          dateTime={timestampIso}
          title={timestampIso ? formatFullTime(timestampIso) : undefined}
        >
          {timestamp}
        </time>
      ) : null}
      {copyText ? (
        <button
          type="button"
          className={styles.actionBtn}
          aria-label={
            copyState === 'Copy'
              ? 'Copy message'
              : copyState === 'Copied'
                ? 'Copied message'
                : 'Could not copy message'
          }
          title={copyState}
          onClick={handleCopy}
        >
          {copyState === 'Copied' ? (
            <Check size={12} aria-hidden="true" />
          ) : (
            <Copy size={12} aria-hidden="true" />
          )}
          <span>{copyState}</span>
        </button>
      ) : null}
      {retryPrompt && onRetry ? (
        <button
          type="button"
          className={styles.actionBtn}
          aria-label="Retry message"
          title="Retry"
          onClick={() => onRetry(retryPrompt, messageId)}
        >
          <RotateCw size={12} aria-hidden="true" />
          <span>Retry</span>
        </button>
      ) : null}
      {extra}
    </div>
  )
}

/**
 * A person's message is a plain-text bubble; Vela answers in Markdown under its turn label.
 * In a Lark group every person keeps their name and timestamp, and the app's own posts
 * render as right-aligned bubbles signed as the bot.
 */
export const MessageView = memo(function MessageView({
  message,
  group = false,
  actionsForPart,
  retryPrompt,
  onRetry,
  hideActions = false,
  partAnchor,
  activeTodoToolId,
}: {
  message: DisplayMessage
  group?: boolean
  actionsForPart?: (id: string) => ReactNode
  retryPrompt?: string
  onRetry?: (prompt: string, messageId: string) => void
  hideActions?: boolean
  partAnchor?: { id: string; ref: Ref<HTMLDivElement> }
  activeTodoToolId?: string | null
}) {
  let actions = actionsForPart?.(message.id)
  if (
    !actions &&
    !message.parts &&
    actionsForPart &&
    message.mergedMessageIds
  ) {
    for (const id of message.mergedMessageIds) {
      if (id === message.id) continue
      actions = actionsForPart(id)
      if (actions) break
    }
  }
  const time = formatClock(message.createdAt)
  const copyText =
    !group && message.text.trim() ? message.text.replace(/\n$/, '') : undefined
  const activeRetry = !group && retryPrompt && onRetry ? retryPrompt : undefined
  const segments = useMemo(
    () =>
      message.parts
        ? groupCompletedParts(message.parts).map((segment) => {
            if (segment.kind === 'plain') return segment
            const { answerPart, answerProcessBlocks, answerBlocks } = segment
            const hasSplitProcess = answerProcessBlocks.length > 0
            const answerHasTool = answerBlocks.some((b) => b.type === 'tool')
            return {
              ...segment,
              processMessage: hasSplitProcess
                ? { ...answerPart, blocks: answerProcessBlocks }
                : undefined,
              answerMessage: hasSplitProcess
                ? {
                    ...answerPart,
                    blocks: answerBlocks,
                    ...(answerHasTool ? {} : { tools: undefined }),
                  }
                : answerPart,
            }
          })
        : undefined,
    [message.parts],
  )
  if (message.role === 'system')
    return (
      <p
        className={styles.system}
        data-role="system"
        data-reading-id={message.id}
      >
        {message.text}
      </p>
    )
  if (message.role === 'user')
    return group ? (
      <div
        className={styles.person}
        data-role="user"
        data-reading-id={message.id}
      >
        <div className={styles.metaLine}>
          <span className={styles.name}>{message.senderName ?? 'Someone'}</span>
          {time ? <time className={styles.time}>{time}</time> : null}
        </div>
        <p className={styles.personBubble}>
          <UserImages message={message} />
          {message.text}
        </p>
      </div>
    ) : (
      <div
        className={styles.user}
        data-role="user"
        data-reading-id={message.id}
        data-actions={
          actions || copyText || activeRetry || time ? true : undefined
        }
      >
        <p className={styles.bubble}>
          <UserImages message={message} />
          {message.text}
        </p>
        {actions || copyText || activeRetry || time ? (
          <MessageActionRow
            messageId={message.id}
            copyText={copyText}
            retryPrompt={activeRetry}
            onRetry={onRetry}
            timestamp={time || undefined}
            timestampIso={message.createdAt}
            extra={actions}
          />
        ) : null}
      </div>
    )
  if (group && message.postedByApp) {
    return (
      <div
        className={styles.user}
        data-role="assistant"
        data-reading-id={message.id}
      >
        <div className={styles.appPost}>
          <p className={styles.bubble}>
            <UserImages message={message} />
            {message.text}
          </p>
          <p className={styles.appCaption}>
            Posted as bot{time ? ` · ${time}` : ''}
          </p>
        </div>
      </div>
    )
  }
  if (
    !message.text.trim() &&
    !message.thinking?.trim() &&
    !message.tools?.length &&
    !message.blocks?.some((block) => block.type === 'image')
  ) {
    return null
  }
  return (
    <article
      className={styles.assistant}
      data-role="assistant"
      data-reading-id={message.parts ? undefined : message.id}
      data-run={message.parts ? undefined : message.runId}
    >
      <div className={styles.turnHeader} data-turn-header>
        <span className={styles.sender} aria-hidden="true">
          Vela
        </span>
        {time ? (
          <time
            className={styles.time}
            dateTime={message.createdAt}
            title={formatFullTime(message.createdAt)}
          >
            {time}
          </time>
        ) : null}
      </div>
      {segments ? (
        segments.map((segment) => {
          if (segment.kind === 'plain') {
            const { part } = segment
            return (
              <div
                key={part.id}
                data-message-id={part.id}
                data-reading-id={part.id}
                data-run={part.runId}
                className={styles.assistant}
                ref={partAnchor?.id === part.id ? partAnchor.ref : undefined}
              >
                <AssistantBody
                  message={part}
                  suppressRollup
                  activeTodoToolId={activeTodoToolId}
                />
                {part.id === message.id ? actions : actionsForPart?.(part.id)}
              </div>
            )
          }
          const { answerPart, processParts, processMessage, answerMessage } =
            segment
          const anchorInRollup = processParts.some(
            (p) => partAnchor?.id === p.id,
          )
          return (
            <div key={answerPart.id} className={styles.assistant}>
              <TurnRollup
                durationMs={segment.durationMs}
                toolCount={segment.toolCount}
                failedCount={segment.failedCount}
                hasCommentary={segment.hasCommentary}
                defaultOpen={anchorInRollup}
              >
                {processParts.map((part) => (
                  <div
                    key={part.id}
                    data-message-id={part.id}
                    data-reading-id={part.id}
                    data-run={part.runId}
                    className={styles.assistant}
                    ref={
                      partAnchor?.id === part.id ? partAnchor.ref : undefined
                    }
                  >
                    <AssistantBody
                      message={part}
                      suppressRollup
                      activeTodoToolId={activeTodoToolId}
                    />
                    {part.id === message.id
                      ? actions
                      : actionsForPart?.(part.id)}
                  </div>
                ))}
                {processMessage ? (
                  <AssistantBody
                    message={processMessage}
                    suppressRollup
                    activeTodoToolId={activeTodoToolId}
                  />
                ) : null}
              </TurnRollup>
              <div
                data-message-id={answerPart.id}
                data-reading-id={answerPart.id}
                data-run={answerPart.runId}
                className={styles.assistant}
                ref={
                  partAnchor?.id === answerPart.id ? partAnchor.ref : undefined
                }
              >
                <AssistantBody
                  message={answerMessage}
                  suppressRollup
                  activeTodoToolId={activeTodoToolId}
                />
                {answerPart.id === message.id
                  ? actions
                  : actionsForPart?.(answerPart.id)}
              </div>
            </div>
          )
        })
      ) : (
        <>
          <AssistantBody
            message={message}
            activeTodoToolId={activeTodoToolId}
            defaultRollupOpen={Boolean(
              partAnchor &&
                partAnchor.id !== message.id &&
                message.mergedMessageIds?.includes(partAnchor.id),
            )}
          />
          {!hideActions && (copyText || activeRetry) ? (
            <MessageActionRow
              messageId={message.id}
              copyText={copyText}
              retryPrompt={activeRetry}
              onRetry={onRetry}
              extra={actions}
            />
          ) : (
            actions
          )}
        </>
      )}
      {segments && !hideActions && (copyText || activeRetry) ? (
        <MessageActionRow
          messageId={message.id}
          copyText={copyText}
          retryPrompt={activeRetry}
          onRetry={onRetry}
        />
      ) : null}
    </article>
  )
})

// Identify a top-level Markdown block by its source item and UTF-16 offset.
// Repeated headings and paragraphs can share the same rendered text.
type MarkdownRoot = Extract<Parameters<AllowElement>[2], { type: 'root' }>
function markSources(index?: number, starts?: ReadonlyMap<number, number>) {
  return () => (tree: MarkdownRoot) => {
    const entries = starts?.entries()
    let next = entries?.next().value
    let currentIndex = index
    let start = 0
    for (const child of tree.children) {
      if (child.type !== 'element') continue
      const offset = child.position?.start.offset
      if (offset === undefined) continue
      while (next && next[1] <= offset) {
        currentIndex = next[0]
        start = next[1]
        next = entries?.next().value
      }
      child.properties['data-source'] = `${currentIndex}:${offset - start}`
    }
  }
}

function MarkdownTable({
  children,
  node,
}: ComponentPropsWithoutRef<'table'> & ExtraProps) {
  return (
    <div className={styles.table} data-source={node?.properties['data-source']}>
      <table>{children}</table>
    </div>
  )
}

const REMARK_PLUGINS = [remarkGfm]
const EMPTY_REHYPE_PLUGINS: ReturnType<typeof markSources>[] = []
const MARKDOWN_COMPONENTS: Components = {
  a: MessageLink,
  pre: CodeBlock,
  table: MarkdownTable,
  img: ({ src, alt }) => (
    <MarkdownImage
      key={src}
      src={typeof src === 'string' ? src : undefined}
      alt={alt}
    />
  ),
}

const ReplyText = memo(function ReplyText({
  text,
  live,
  index,
  starts,
}: {
  text: string
  live: boolean
  index?: number
  starts?: ReadonlyMap<number, number>
}) {
  const rehypePlugins = useMemo(
    () =>
      index !== undefined || starts
        ? [markSources(index, starts)]
        : EMPTY_REHYPE_PLUGINS,
    [index, starts],
  )
  return (
    <div
      className={styles.text}
      data-reading-text
      data-typing={live || undefined}
    >
      <Markdown
        skipHtml
        remarkPlugins={REMARK_PLUGINS}
        rehypePlugins={rehypePlugins}
        urlTransform={httpLink}
        components={MARKDOWN_COMPONENTS}
      >
        {text}
      </Markdown>
    </div>
  )
})

export const AssistantBody = memo(function AssistantBody({
  message,
  active = false,
  live = false,
  suppressRollup = false,
  defaultRollupOpen = false,
  activeTodoToolId,
}: {
  message: Pick<
    Message,
    'sessionId' | 'text' | 'thinking' | 'tools' | 'blocks' | 'durationMs'
  > & { id?: string }
  active?: boolean
  live?: boolean
  suppressRollup?: boolean
  defaultRollupOpen?: boolean
  activeTodoToolId?: string | null
}) {
  const tools = new Map(message.tools?.map((t) => [t.id, t]))
  const blocks = resolveMessageBlocks(message)

  const renderBlocks = (
    list: readonly ReplyBlock[],
    opts: { isLiveTurn: boolean; lastBlockIsTyping: boolean },
  ): ReactNode[] => {
    const lastThinking = list.findLastIndex((b) => b.type === 'thinking')
    let previousCall = ''
    const keys = new Set<string>()
    const nodes: ReactNode[] = []

    const isGroupableTool = (block: ReplyBlock | undefined) => {
      if (block?.type !== 'tool') return false
      const tool = tools.get(block.id)
      if (!tool) return false
      if (tool.status === 'running' || tool.status === 'pending') return false
      if (tool.name === 'todo' && !tool.isError && tool.status !== 'error')
        return false
      return true
    }

    for (let i = 0; i < list.length; i++) {
      const block = list[i]!
      if (block.type === 'tool') {
        if (isGroupableTool(block)) {
          const wave = [tools.get(block.id)!]
          let j = i + 1
          while (j < list.length && isGroupableTool(list[j])) {
            wave.push(tools.get((list[j] as { type: 'tool'; id: string }).id)!)
            j++
          }
          previousCall = wave.at(-1)!.id
          if (wave.length >= 2) {
            nodes.push(
              <ToolGroupRow
                key={`group-${wave[0]!.id}`}
                tools={wave}
                sessionId={message.sessionId}
              />,
            )
          } else {
            nodes.push(
              <ToolCard
                key={`call-${wave[0]!.id}`}
                tool={wave[0]!}
                sessionId={message.sessionId}
              />,
            )
          }
          i = j - 1
          continue
        }
        previousCall = block.id
        const tool = tools.get(block.id)
        if (!tool) continue
        if (
          tool.status === 'running' &&
          tool.name !== 'bash' &&
          tool.name !== 'commandExecution'
        ) {
          nodes.push(<RunningToolRow key={`call-${block.id}`} tool={tool} />)
        } else {
          nodes.push(
            <ToolCard
              key={`call-${block.id}`}
              tool={tool}
              sessionId={message.sessionId}
              active={
                tool.name === 'todo' && activeTodoToolId !== undefined
                  ? tool.id === activeTodoToolId
                  : opts.isLiveTurn
              }
            />,
          )
        }
        continue
      }
      if (block.type === 'image') {
        nodes.push(
          <TranscriptImage
            key={`image-${block.index}`}
            sessionId={message.sessionId}
            image={block.image}
          />,
        )
        continue
      }
      if (!block.text.trim()) continue
      const source = JSON.stringify([
        message.sessionId,
        previousCall,
        block.type,
        block.index,
      ])
      const key = keys.has(source) ? `${source}-${i}` : source
      keys.add(source)
      if (block.type === 'thinking') {
        nodes.push(
          <ThinkingBlock
            key={key}
            text={block.text}
            active={active && opts.isLiveTurn && i === lastThinking}
            sessionId={message.sessionId}
            blockId={
              i === lastThinking
                ? (message.id ?? LIVE_THINKING_BLOCK)
                : `${message.id ?? 'live'}:${i}`
            }
          />,
        )
        continue
      }
      nodes.push(
        <ReplyText
          key={key}
          text={block.text}
          index={block.index}
          starts={committedTextStarts.get(message)}
          live={opts.lastBlockIsTyping && i === list.length - 1}
        />,
      )
    }
    return nodes
  }

  const hasActiveTool = Boolean(
    message.tools?.some(
      (t) => t.status === 'running' || t.status === 'pending',
    ),
  )
  if (!live && !active && !suppressRollup && !hasActiveTool) {
    const split = splitCompletedBlocks(blocks)
    if (split.shouldRollup) {
      let toolCount = 0
      let failedCount = 0
      let summedDuration = 0
      let hasToolDuration = false
      let hasCommentary = false
      for (const block of split.processBlocks) {
        if (block.type === 'tool') {
          const tool = tools.get(block.id)
          if (tool) {
            toolCount++
            if (tool.status === 'error' || tool.isError) failedCount++
            if (
              tool.durationMs !== undefined &&
              Number.isFinite(tool.durationMs)
            ) {
              summedDuration += tool.durationMs
              hasToolDuration = true
            }
          }
        } else if (block.type === 'text' && block.text.trim()) {
          hasCommentary = true
        }
      }
      const durationMs =
        message.durationMs ?? (hasToolDuration ? summedDuration : undefined)
      return (
        <>
          <TurnRollup
            durationMs={durationMs}
            toolCount={toolCount}
            failedCount={failedCount}
            hasCommentary={hasCommentary}
            defaultOpen={defaultRollupOpen}
          >
            {renderBlocks(split.processBlocks, {
              isLiveTurn: false,
              lastBlockIsTyping: false,
            })}
          </TurnRollup>
          {renderBlocks(split.answerBlocks, {
            isLiveTurn: false,
            lastBlockIsTyping: false,
          })}
        </>
      )
    }
  }

  return renderBlocks(blocks, {
    isLiveTurn: live || active,
    lastBlockIsTyping: live && !message.id,
  })
})
