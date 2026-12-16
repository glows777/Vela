import {
  type ComponentPropsWithoutRef,
  memo,
  type ReactNode,
  type Ref,
  useRef,
  useState,
} from 'react'
import Markdown, { type AllowElement, type ExtraProps } from 'react-markdown'
import remarkGfm from 'remark-gfm'
import type { Message, ReplyBlock } from '../../shared/bridge.ts'
import { formatClock } from '../format.ts'
import type { DisplayMessage } from '../session/native-replies.ts'
import { committedTextStarts } from '../session/reply-blocks.ts'
import { vela } from '../vela.ts'
import styles from './message.module.css'
import { ThinkingBlock } from './thinking-block.tsx'
import { LIVE_THINKING_BLOCK } from './thinking-state.ts'
import { ToolCard } from './tool-card.tsx'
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
          event.preventDefault()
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
    !message.tools?.length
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
        message.parts.map((part) => (
          <div
            key={part.id}
            data-message-id={part.id}
            data-reading-id={part.id}
            data-run={part.runId}
            className={styles.assistant}
            ref={partAnchor?.id === part.id ? partAnchor.ref : undefined}
          >
            <AssistantBody message={part} />
            {part.id === message.id ? actions : actionsForPart?.(part.id)}
          </div>
        ))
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
        disallowedElements={['img']}
        remarkPlugins={[remarkGfm]}
        rehypePlugins={
          index !== undefined || starts ? [markSources(index, starts)] : []
        }
        urlTransform={httpLink}
        components={{
          a: MessageLink,
          pre: CodeBlock,
          table: ({ children, node }) => (
            <div
              className={styles.table}
              data-source={node?.properties['data-source']}
            >
              <table>{children}</table>
            </div>
          ),
        }}
      >
        {text}
      </Markdown>
    </div>
  )
})

export const AssistantBody = memo(function AssistantBody({
  message,
  active = false,
}: {
  message: Pick<
    Message,
    'sessionId' | 'text' | 'thinking' | 'tools' | 'blocks'
  > & { id?: string }
  active?: boolean
}) {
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
  const answer = blocks.findIndex((b) => b.type === 'text')
  blocks.splice(
    answer < 0 ? blocks.length : answer,
    0,
    ...remaining.map((id) => ({ type: 'tool' as const, id })),
  )
  const lastThinking = blocks.findLastIndex((b) => b.type === 'thinking')
  let previousCall = ''
  const keys = new Set<string>()
  return blocks.map((block, i) => {
    if (block.type === 'tool') {
      previousCall = block.id
      const tool = tools.get(block.id)
      return tool ? <ToolCard key={`call-${block.id}`} tool={tool} /> : null
    }
    if (!block.text.trim()) return null
    const source = JSON.stringify([previousCall, block.type, block.index])
    const key = keys.has(source) ? `${source}-${i}` : source
    keys.add(source)
    if (block.type === 'thinking')
      return (
        <ThinkingBlock
          key={key}
          text={block.text}
          active={active && i === lastThinking}
          sessionId={message.sessionId}
          blockId={
            i === lastThinking
              ? (message.id ?? LIVE_THINKING_BLOCK)
              : `${message.id ?? 'live'}:${i}`
          }
        />
      )
    return (
      <ReplyText
        key={key}
        text={block.text}
        index={block.index}
        starts={committedTextStarts.get(message)}
        live={!message.id && i === blocks.length - 1}
      />
    )
  })
})
