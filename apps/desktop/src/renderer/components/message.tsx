import {
  type ComponentPropsWithoutRef,
  type ReactNode,
  type Ref,
  useRef,
  useState,
} from 'react'
import Markdown from 'react-markdown'
import remarkGfm from 'remark-gfm'
import type { Message } from '../../shared/bridge.ts'
import { formatClock } from '../format.ts'
import type { DisplayMessage } from '../session/native-replies.ts'
import { vela } from '../vela.ts'
import styles from './message.module.css'
import { ThinkingBlock } from './thinking-block.tsx'
import { ToolCard } from './tool-card.tsx'

export function CodeBlock({ children }: ComponentPropsWithoutRef<'pre'>) {
  const [copy, setCopy] = useState('Copy')
  const block = useRef<HTMLPreElement>(null)
  const resetTimer = useRef<ReturnType<typeof setTimeout> | undefined>(
    undefined,
  )
  return (
    <div className={styles.codeBlock}>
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

export function MessageLink({ children, href }: ComponentPropsWithoutRef<'a'>) {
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

export const httpLink = (href: string) => {
  if (!URL.canParse(href)) return ''
  const url = new URL(href)
  return url.protocol === 'http:' || url.protocol === 'https:' ? url.href : ''
}

/**
 * A person's message is a plain-text bubble; Vela answers in Markdown under its turn label.
 * In a Lark group every person keeps their name and timestamp, and the app's own posts
 * render as right-aligned bubbles signed as the bot.
 */
export function MessageView({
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
      <p className={styles.system} data-role="system">
        {message.text}
      </p>
    )
  if (message.role === 'user')
    return group ? (
      <div className={styles.person} data-role="user">
        <div className={styles.metaLine}>
          <span className={styles.name}>{message.senderName ?? 'Someone'}</span>
          {time ? <time className={styles.time}>{time}</time> : null}
        </div>
        <p className={styles.personBubble}>{message.text}</p>
      </div>
    ) : (
      <div
        className={styles.user}
        data-role="user"
        data-actions={actions ? true : undefined}
      >
        <p className={styles.bubble}>{message.text}</p>
        {actions}
      </div>
    )
  if (group && message.postedByApp) {
    return (
      <div className={styles.user} data-role="assistant">
        <div className={styles.appPost}>
          <p className={styles.bubble}>{message.text}</p>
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
    <article className={styles.assistant} data-role="assistant">
      <div className={styles.turnHeader} aria-hidden="true" data-turn-header>
        <span className={styles.sender}>Vela</span>
        {group && time ? <time className={styles.time}>{time}</time> : null}
      </div>
      {message.parts ? (
        message.parts.map((part) => (
          <div
            key={part.id}
            data-message-id={part.id}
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
}

function AssistantBody({ message }: { message: Message }) {
  return (
    <>
      {message.thinking ? (
        <ThinkingBlock
          text={message.thinking}
          active={false}
          sessionId={message.sessionId}
          blockId={message.id}
        />
      ) : null}
      {message.text.trim() ? (
        <div className={styles.text}>
          <Markdown
            skipHtml
            disallowedElements={['img']}
            remarkPlugins={[remarkGfm]}
            urlTransform={httpLink}
            components={{
              a: MessageLink,
              pre: CodeBlock,
              table: ({ children }) => (
                <div className={styles.table}>
                  <table>{children}</table>
                </div>
              ),
            }}
          >
            {message.text}
          </Markdown>
        </div>
      ) : null}
      {message.tools?.length ? (
        <div className={styles.tools}>
          {message.tools.map((tool) => (
            <ToolCard key={tool.id} tool={tool} />
          ))}
        </div>
      ) : null}
    </>
  )
}
