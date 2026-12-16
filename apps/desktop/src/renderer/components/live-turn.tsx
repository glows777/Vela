import { useEffect } from 'react'
import type { LiveStreamState } from '../session/stream-state.ts'
import { StatusShimmer } from '../ui/status-shimmer.tsx'
import { clearStaleCodeBlockHandoff } from './code-block-state.ts'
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
  const runId = stream?.runId
  useEffect(() => {
    if (runId) clearStaleCodeBlockHandoff(sessionId, runId)
  }, [sessionId, runId])

  if (!stream) return null
  const { thinking, thinkingActive, text, tools, suspended } = stream
  const waiting =
    !thinking.trim() && !thinkingActive && !text.trim() && !tools.length
  if (waiting && suspended) return null
  const activeThinking = !suspended && thinkingActive
  const statusLabel = waiting
    ? 'Waiting for response…'
    : activeThinking && !thinking.trim()
      ? 'Thinking…'
      : undefined
  const blocks = waiting
    ? undefined
    : [
        ...(stream.pendingCommits?.flatMap((c) => c.blocks ?? []) ?? []),
        ...(stream.blocks ?? []),
      ]
  return (
    <article
      className={styles.assistant}
      data-role="assistant"
      data-streaming="true"
      data-run={stream.runId}
    >
      {!waiting ? (
        <div className={styles.turnHeader} aria-hidden="true" data-turn-header>
          <span className={styles.sender}>Vela</span>
          {group && !suspended ? (
            <span className={styles.liveTag}>Live</span>
          ) : null}
        </div>
      ) : null}
      {statusLabel ? (
        <span className={styles.liveTag} role="status">
          <StatusShimmer label={statusLabel} active />
        </span>
      ) : null}
      {!waiting ? (
        <AssistantBody
          message={{
            sessionId,
            runId: stream.runId,
            text,
            thinking,
            tools,
            blocks,
          }}
          active={activeThinking}
          live={!suspended}
          suppressRollup={Boolean(suspended)}
          activeTodoToolId={suspended ? null : activeTodoToolId}
        />
      ) : null}
    </article>
  )
}
