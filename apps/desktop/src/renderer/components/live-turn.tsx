import type { LiveStreamState } from '../session/stream-state.ts'
import { AssistantBody } from './message.tsx'
import { styles } from './message-styles.ts'

export function LiveStreamTurn({
  stream,
  sessionId,
  group = false,
  activeTodoToolId,
}: {
  stream?: LiveStreamState
  sessionId: string
  group?: boolean
  activeTodoToolId?: string | null
}) {
  if (!stream) return null
  const { thinking, thinkingActive, text, tools, runId, suspended } = stream
  if (!thinking.trim() && !thinkingActive && !text.trim() && !tools.length)
    return suspended ? null : (
      <span className={styles.liveTag} role="status">
        Waiting for response…
      </span>
    )
  const blocks = [
    ...(stream.pendingCommits?.flatMap((c) => c.blocks ?? []) ?? []),
    ...(stream.blocks ?? []),
  ]
  const activeThinking = !suspended && thinkingActive
  return (
    <article
      className={styles.assistant}
      data-role="assistant"
      data-streaming="true"
      data-run={runId}
    >
      <div className={styles.turnHeader} aria-hidden="true" data-turn-header>
        <span className={styles.sender}>Vela</span>
        {group && !suspended ? (
          <span className={styles.liveTag}>Live</span>
        ) : null}
      </div>
      {activeThinking && !thinking.trim() ? (
        <span className={styles.liveTag} role="status">
          Thinking…
        </span>
      ) : null}
      <AssistantBody
        message={{ sessionId, text, thinking, tools, blocks }}
        active={activeThinking}
        live={!suspended}
        suppressRollup={Boolean(suspended)}
        activeTodoToolId={suspended ? null : activeTodoToolId}
      />
    </article>
  )
}
