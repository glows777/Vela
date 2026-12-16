import {
  type ComponentPropsWithoutRef,
  memo,
  type ReactNode,
  type Ref,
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
import { formatClock } from '../format.ts'
import type { DisplayMessage } from '../session/native-replies.ts'
import { committedTextStarts } from '../session/reply-blocks.ts'
import { vela } from '../vela.ts'
import { MarkdownImage, TranscriptImage } from './image-preview.tsx'
import styles from './message.module.css'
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

function CodeBlock({
  children,
  node,
}: ComponentPropsWithoutRef<'pre'> & ExtraProps) {
  const [copy, setCopy] = useState('Copy')
  const block = useRef<HTMLPreElement>(null)
  const resetTimer = useRef<ReturnType<typeof setTimeout> | undefined>(
    undefined,
  )
  return (
    <div
      className={styles.codeBlock}
      data-source={node?.properties['data-source']}
    >
      <button
        type="button"
        className={styles.copy}
        onClick={() => {
          const text = block.current?.textContent ?? ''
          if (resetTimer.current) clearTimeout(resetTimer.current)
          void vela.copyMessageCode(text.replace(/\n$/, '')).then(
            () => {
              setCopy('Copied')
              resetTimer.current = setTimeout(() => setCopy('Copy'), 1800)
            },
            () => {
              setCopy('Could not copy')
              resetTimer.current = setTimeout(() => setCopy('Copy'), 2200)
            },
          )
        }}
      >
        {copy}
      </button>
      <pre ref={block}>{children}</pre>
    </div>
  )
}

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

/**
 * A person's message is a plain-text bubble; Vela answers in Markdown under its turn label.
 * In a Lark group every person keeps their name and timestamp, and the app's own posts
 * render as right-aligned bubbles signed as the bot.
 */
export const MessageView = memo(function MessageView({
  message,
  group = false,
  actionsForPart,
  partAnchor,
}: {
  message: DisplayMessage
  group?: boolean
  actionsForPart?: (id: string) => ReactNode
  partAnchor?: { id: string; ref: Ref<HTMLDivElement> }
}) {
  const actions = actionsForPart?.(message.id)
  const time = formatClock(message.createdAt)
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
        data-actions={actions ? true : undefined}
      >
        <p className={styles.bubble}>
          <UserImages message={message} />
          {message.text}
        </p>
        {actions}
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
      <div className={styles.turnHeader} aria-hidden="true" data-turn-header>
        <span className={styles.sender}>Vela</span>
        {group && time ? <time className={styles.time}>{time}</time> : null}
      </div>
      {message.parts ? (
        groupCompletedParts(message.parts).map((segment) => {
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
                <AssistantBody message={part} suppressRollup />
                {part.id === message.id ? actions : actionsForPart?.(part.id)}
              </div>
            )
          }
          const { answerPart, processParts } = segment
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
                    <AssistantBody message={part} suppressRollup />
                    {part.id === message.id
                      ? actions
                      : actionsForPart?.(part.id)}
                  </div>
                ))}
                {segment.answerProcessBlocks.length > 0 ? (
                  <AssistantBody
                    message={{
                      ...answerPart,
                      blocks: segment.answerProcessBlocks,
                    }}
                    suppressRollup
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
                  message={{
                    ...answerPart,
                    blocks: segment.answerBlocks,
                    tools: undefined,
                  }}
                  suppressRollup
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
          <AssistantBody message={message} />
          {actions}
        </>
      )}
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
    let start = 0
    for (const child of tree.children) {
      if (child.type !== 'element') continue
      const offset = child.position?.start.offset
      if (offset === undefined) continue
      while (next && next[1] <= offset) {
        index = next[0]
        start = next[1]
        next = entries?.next().value
      }
      child.properties['data-source'] = `${index}:${offset - start}`
    }
  }
}

const replyComponents: Components = {
  a: MessageLink,
  img: ({ src, alt }) => (
    <MarkdownImage
      key={src}
      src={typeof src === 'string' ? src : undefined}
      alt={alt}
    />
  ),
  pre: CodeBlock,
  table: ({ children, node }) => (
    <div className={styles.table} data-source={node?.properties['data-source']}>
      <table>{children}</table>
    </div>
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
  return (
    <div
      className={styles.text}
      data-reading-text
      data-typing={live || undefined}
    >
      <Markdown
        skipHtml
        remarkPlugins={[remarkGfm]}
        rehypePlugins={
          index !== undefined || starts ? [markSources(index, starts)] : []
        }
        urlTransform={httpLink}
        components={replyComponents}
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
}: {
  message: Pick<
    Message,
    'sessionId' | 'text' | 'thinking' | 'tools' | 'blocks' | 'durationMs'
  > & { id?: string }
  active?: boolean
  live?: boolean
  suppressRollup?: boolean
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

  if (!live && !active && !suppressRollup) {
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
    lastBlockIsTyping: !message.id,
  })
})
