/**
 * Paper & Ink Layer 1 live PTY streaming preview turn and trailing-answer reveal helpers
 * for `HerdrTranscriptBody`. Reuses `MessageView` typography and `ReplyText` streaming markdown.
 */

import type { HerdrLivePreviewPhase } from '../../shared/herdr.ts'
import { styles } from '../components/message-styles.ts'
import { ReplyText } from '../components/streaming-markdown.tsx'
import { ThinkingBlock } from '../components/thinking-block.tsx'
import { LIVE_THINKING_BLOCK } from '../components/thinking-state.ts'
import type { DisplayMessage } from '../session/native-replies.ts'

const HIDDEN_THINKING_LABEL_RE = /^thinking(?:\.{3}|…)$/i

export type TrailingAssistantTarget = {
  messageIndex: number
  committedMessageId: string | null
  committedText: string
  blockIndex: number
  openAssistantTurn: boolean
}

/** Identifies the trailing assistant prose block eligible for Layer 2 reveal or Layer 1 continuation. */
export function inspectTrailingAssistant(
  displayMessages: readonly DisplayMessage[],
): TrailingAssistantTarget {
  const idx = displayMessages.length - 1
  if (idx < 0) {
    return {
      messageIndex: -1,
      committedMessageId: null,
      committedText: '',
      blockIndex: -1,
      openAssistantTurn: false,
    }
  }
  const last = displayMessages[idx]!
  if (last.role !== 'assistant') {
    return {
      messageIndex: -1,
      committedMessageId: null,
      committedText: '',
      blockIndex: -1,
      openAssistantTurn: false,
    }
  }
  if (last.blocks?.length) {
    const bIdx = last.blocks.length - 1
    const tail = last.blocks[bIdx]!
    if (tail.type === 'text' && !tail.commentary && tail.text.trim()) {
      return {
        messageIndex: idx,
        committedMessageId: `${last.id}:b${bIdx}`,
        committedText: tail.text,
        blockIndex: bIdx,
        openAssistantTurn: false,
      }
    }
    return {
      messageIndex: idx,
      committedMessageId: null,
      committedText: '',
      blockIndex: -1,
      openAssistantTurn: true,
    }
  }
  const hasActiveTool = Boolean(
    last.tools?.some((t) => t.status === 'running' || t.status === 'pending'),
  )
  if (hasActiveTool || !last.text.trim()) {
    return {
      messageIndex: idx,
      committedMessageId: null,
      committedText: '',
      blockIndex: -1,
      openAssistantTurn: true,
    }
  }
  return {
    messageIndex: idx,
    committedMessageId: last.id,
    committedText: last.text,
    blockIndex: -1,
    openAssistantTurn: false,
  }
}

/** Patches only the trailing assistant answer text while Layer 2 progressive reveal is active. */
export function applyRevealedTailText(
  message: DisplayMessage,
  target: TrailingAssistantTarget,
  visibleText: string,
): DisplayMessage {
  if (visibleText === target.committedText) return message
  if (target.blockIndex >= 0 && message.blocks) {
    const nextBlocks = [...message.blocks]
    const block = nextBlocks[target.blockIndex]
    if (block && block.type === 'text') {
      nextBlocks[target.blockIndex] = { ...block, text: visibleText }
    }
    return { ...message, blocks: nextBlocks }
  }
  return { ...message, text: visibleText }
}

export function HerdrLivePreviewTurn({
  text,
  thinking,
  phase = 'streaming',
  assistantLabel,
  showHeader,
  runId,
  sessionId,
  thinkingSessionId,
}: {
  text: string
  thinking?: string | null
  phase?: HerdrLivePreviewPhase
  assistantLabel: string
  showHeader: boolean
  runId: string
  sessionId: string
  thinkingSessionId?: string
}) {
  const trimmedThinking = thinking?.trim() ?? ''
  const thinkingBody = HIDDEN_THINKING_LABEL_RE.test(trimmedThinking)
    ? ''
    : trimmedThinking
  const thinkingActive = !text && phase === 'streaming'
  const showThinking = Boolean(
    thinkingBody || (trimmedThinking && thinkingActive),
  )
  if (!text && !showThinking) return null
  return (
    <article
      className={styles.assistant}
      data-role="assistant"
      data-streaming="true"
      data-live-preview="true"
      data-run={runId}
    >
      {showHeader ? (
        <div className={styles.turnHeader} data-turn-header>
          <span className={styles.sender} aria-hidden="true">
            {assistantLabel}
          </span>
        </div>
      ) : null}
      {showThinking ? (
        <ThinkingBlock
          text={thinkingBody}
          active={thinkingActive}
          sessionId={thinkingSessionId ?? sessionId}
          blockId={LIVE_THINKING_BLOCK}
        />
      ) : null}
      {text ? (
        <ReplyText
          text={text}
          live
          inLiveTurn
          sessionId={sessionId}
          runId={runId}
          blockKey="herdr-live-preview"
        />
      ) : null}
    </article>
  )
}
