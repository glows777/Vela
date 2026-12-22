import { useEffect, useMemo, useRef } from 'react'
import type { ReplyBlock } from '../../shared/bridge.ts'
import { useI18n } from '../i18n.tsx'
import type { LiveStreamState } from '../session/stream-state.ts'
import { StatusMark } from '../ui/status-mark.tsx'
import { StatusShimmer } from '../ui/status-shimmer.tsx'
import { clearStaleCodeBlockHandoff } from './code-block-state.ts'
import {
  useConversationFollowing,
  useNativeStreamMicroPacer,
} from './live-micro-pacer.ts'
import {
  LiveMotionContext,
  useLiveMotionScopeValue,
} from './live-motion-context.ts'
import { AssistantBody } from './message.tsx'
import { styles } from './message-styles.ts'

/**
 * Returns true when `LiveStreamTurn` itself is already rendering active live feedback
 * (initial wait row, active thinking block, running/pending tool card, or actively
 * streaming trailing reply text). Returns false during inter-step gaps (e.g. after a
 * tool finishes while waiting for the next model token, or before a stream starts).
 */
export function hasLiveTurnIndicator(stream?: LiveStreamState): boolean {
  if (!stream || stream.suspended) return false
  const waiting =
    !stream.thinking.trim() &&
    !stream.thinkingActive &&
    !stream.text.trim() &&
    !stream.tools.length &&
    !stream.pendingCommits?.length
  if (waiting || stream.thinkingActive) return true
  if (
    stream.tools.some(
      (tool) => tool.status === 'running' || tool.status === 'pending',
    )
  ) {
    return true
  }
  const blocks = stream.blocks
  if (blocks && blocks.length > 0) {
    for (let i = blocks.length - 1; i >= 0; i--) {
      const block = blocks[i]!
      if (block.type === 'text') {
        if (block.text.trim()) return true
        continue
      }
      if (block.type === 'thinking') {
        if (block.text.trim()) return false
        continue
      }
      return false
    }
  }
  return Boolean(stream.text.trim()) && stream.tools.length === 0
}

function patchTrailingBlockText(
  blocks: ReplyBlock[] | undefined,
  kind: 'text' | 'thinking',
  targetIndex: number,
  pacedText: string,
): ReplyBlock[] | undefined {
  if (!blocks || targetIndex < 0) return blocks
  const block = blocks[targetIndex]
  if (!block || block.type !== kind || block.text === pacedText) {
    return blocks
  }
  const next = [...blocks]
  next[targetIndex] = { ...block, text: pacedText }
  return next
}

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
  const { t } = useI18n()
  const articleRef = useRef<HTMLElement>(null)
  const runId = stream?.runId
  useEffect(() => {
    if (runId) clearStaleCodeBlockHandoff(sessionId, runId)
  }, [sessionId, runId])

  const rawBlocks = useMemo(() => {
    if (!stream) return undefined
    const waiting =
      !stream.thinking.trim() &&
      !stream.thinkingActive &&
      !stream.text.trim() &&
      !stream.tools.length &&
      !stream.pendingCommits?.length
    if (waiting) return undefined
    const seenToolIds = new Set<string>()
    const merged: ReplyBlock[] = []
    for (const block of [
      ...(stream.pendingCommits?.flatMap((c) => c.blocks ?? []) ?? []),
      ...(stream.blocks ?? []),
    ]) {
      if (block.type === 'tool') {
        if (seenToolIds.has(block.id)) continue
        seenToolIds.add(block.id)
      }
      merged.push(block)
    }
    return merged.length > 0 ? merged : undefined
  }, [stream])

  // Identify trailing prose & thinking targets for lightweight SSE jitter micro-pacing.
  const trailingTextIdx = useMemo(() => {
    if (!rawBlocks?.length) return -1
    const lastIdx = rawBlocks.length - 1
    return rawBlocks[lastIdx]?.type === 'text' ? lastIdx : -1
  }, [rawBlocks])

  const trailingThinkingIdx = useMemo(() => {
    if (!rawBlocks?.length) return -1
    return rawBlocks.findLastIndex((b) => b.type === 'thinking')
  }, [rawBlocks])

  const rawTrailingText =
    trailingTextIdx >= 0 && rawBlocks?.[trailingTextIdx]?.type === 'text'
      ? rawBlocks[trailingTextIdx]!.text
      : rawBlocks?.length
        ? ''
        : (stream?.text ?? '')
  const rawTrailingThinking =
    trailingThinkingIdx >= 0 &&
    rawBlocks?.[trailingThinkingIdx]?.type === 'thinking'
      ? rawBlocks[trailingThinkingIdx]!.text
      : rawBlocks?.length
        ? ''
        : (stream?.thinking ?? '')

  const suspended = Boolean(stream?.suspended)
  const activeThinking = Boolean(stream && !suspended && stream.thinkingActive)
  const following = useConversationFollowing(articleRef)

  const pacedText = useNativeStreamMicroPacer({
    key: `${sessionId}:${runId ?? ''}:text:${trailingTextIdx}`,
    text: rawTrailingText,
    streaming: Boolean(stream && !suspended),
    disabled: !stream || suspended,
    containerRef: articleRef,
  })
  const pacedThinking = useNativeStreamMicroPacer({
    key: `${sessionId}:${runId ?? ''}:thinking:${trailingThinkingIdx}`,
    text: rawTrailingThinking,
    streaming: activeThinking,
    disabled: !stream || suspended,
    containerRef: articleRef,
  })

  const liveToolIds = useMemo(
    () => (stream?.tools ?? []).map((t) => t.id),
    [stream?.tools],
  )
  const motionScope = useLiveMotionScopeValue({
    sessionKey: `${sessionId}:live:${runId ?? ''}`,
    hydrated: true,
    suppress: !stream || suspended,
    following,
    currentToolIds: liveToolIds,
  })

  if (!stream) return null
  const { thinking, thinkingActive, text, tools } = stream
  const waiting =
    !thinking.trim() && !thinkingActive && !text.trim() && !tools.length
  if (waiting && suspended) return null
  const statusLabel = waiting
    ? t('chat.live.waiting')
    : activeThinking && !thinking.trim()
      ? t('chat.live.thinking')
      : undefined

  let blocks = rawBlocks
  if (blocks) {
    blocks = patchTrailingBlockText(
      blocks,
      'thinking',
      trailingThinkingIdx,
      pacedThinking,
    )
    blocks = patchTrailingBlockText(blocks, 'text', trailingTextIdx, pacedText)
  }

  return (
    <LiveMotionContext.Provider value={motionScope}>
      <article
        ref={articleRef}
        className={styles.assistant}
        data-role="assistant"
        data-streaming="true"
        data-run={stream.runId}
      >
        {!waiting ? (
          <div
            className={styles.turnHeader}
            aria-hidden="true"
            data-turn-header
          >
            <span className={styles.sender}>Vela</span>
            {group && !suspended ? (
              <span className={styles.liveTag}>{t('chat.live.liveTag')}</span>
            ) : null}
          </div>
        ) : null}
        {statusLabel ? (
          <span className={styles.liveTag} role="status">
            <StatusMark state="thinking" size={14} tone="live" />
            <StatusShimmer label={statusLabel} active />
          </span>
        ) : null}
        {!waiting ? (
          <AssistantBody
            message={{
              sessionId,
              runId: stream.runId,
              text: trailingTextIdx >= 0 ? text : pacedText,
              thinking: trailingThinkingIdx >= 0 ? thinking : pacedThinking,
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
    </LiveMotionContext.Provider>
  )
}
