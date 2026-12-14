import Markdown from 'react-markdown'
import remarkGfm from 'remark-gfm'
import type { LiveStreamState } from '../session/stream-state.ts'
import styles from './live-turn.module.css'
import { CodeBlock, httpLink, MessageLink } from './message.tsx'
import { ThinkingBlock } from './thinking-block.tsx'
import { LIVE_THINKING_BLOCK } from './thinking-state.ts'
import { ToolCard } from './tool-card.tsx'

/**
 * In-flight assistant turn rendered during `stream` deltas (thinking collapsible, live text with
 * blinking 2px caret, and running/recent tool cards). Shared by Local, Quick chat, and Lark views.
 */
export function LiveStreamTurn({
  stream,
  sessionId,
  group = false,
}: {
  stream?: LiveStreamState
  sessionId: string
  group?: boolean
}) {
  if (!stream) return null
  const hasContent =
    stream.thinking.trim() !== '' ||
    stream.thinkingActive ||
    stream.text.trim() !== '' ||
    stream.tools.length > 0
  if (!hasContent)
    return (
      <span className={styles.liveTag} role="status">
        Waiting for response…
      </span>
    )

  return (
    <article
      className={styles.turn}
      data-role="assistant"
      data-streaming="true"
    >
      <div className={styles.head} aria-hidden="true" data-turn-header>
        <span className={styles.sender}>Vela</span>
        {group ? <span className={styles.liveTag}>Live</span> : null}
      </div>
      {stream.thinking.trim() ? (
        <ThinkingBlock
          text={stream.thinking}
          active={stream.thinkingActive}
          sessionId={sessionId}
          blockId={LIVE_THINKING_BLOCK}
        />
      ) : stream.thinkingActive ? (
        <span className={styles.liveTag} role="status">
          Thinking…
        </span>
      ) : null}
      {stream.text ? (
        <div className={styles.text}>
          <Markdown
            skipHtml
            disallowedElements={['img']}
            remarkPlugins={[remarkGfm]}
            urlTransform={httpLink}
            components={{
              a: MessageLink,
              pre: CodeBlock,
            }}
          >
            {stream.text}
          </Markdown>
          <span className={styles.caret} aria-hidden="true" />
        </div>
      ) : null}
      {stream.tools.length > 0 ? (
        <div className={styles.tools}>
          {stream.tools.map((tool) => (
            <ToolCard key={tool.id} tool={tool} />
          ))}
        </div>
      ) : null}
    </article>
  )
}
