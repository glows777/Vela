/**
 * Paper & Ink Layer 1 live PTY streaming preview turn and trailing-answer reveal helpers
 * for `HerdrTranscriptBody`. Reuses `MessageView` typography and `ReplyText` streaming markdown.
 */

import { ArrowUpRight } from 'lucide-react'
import { memo, useEffect, useRef, useState } from 'react'
import type { DisplayMessage } from '../../shared/bridge.ts'
import type { CanonicalDisplaySegment } from '../../shared/display-projection/types.ts'
import type {
  HerdrActiveSubagentsState,
  HerdrLivePreviewPhase,
  HerdrLivePreviewSource,
  HerdrSnapshot,
  HerdrTerminal,
  HerdrTranscriptState,
} from '../../shared/herdr.ts'
import {
  hasActiveSubagentWork,
  terminalProjectionContext,
} from '../../shared/herdr-projectors/terminal-classify.ts'
import { isInteractiveQuestionToolName } from '../../shared/herdr-projectors/turn-merge.ts'
import type { WorkspaceInspectorTarget } from '../../shared/workspace-inspector.ts'
import { stripAgentTitlePrefix } from '../components/agent-icon.tsx'
import {
  canRenderDisplaySegments,
  DisplaySegmentsView,
} from '../components/display-segments-view.tsx'
import { MessageView } from '../components/message.tsx'
import {
  hasAnyMessageAction,
  MessageActionBar,
  type MessageActionHandlers,
} from '../components/message-actions.tsx'
import { styles } from '../components/message-styles.ts'
import { ReplyText } from '../components/streaming-markdown.tsx'
import { ThinkingBlock } from '../components/thinking-block.tsx'
import { LIVE_THINKING_BLOCK } from '../components/thinking-state.ts'
import type { StepGroupSummaryMeta } from '../components/tool-summary.ts'
import {
  HerdrAttachmentChips,
  type HerdrMessageAttachment,
} from '../conversation-chrome/attachment-chips.tsx'
import { HerdrWorkedDivider } from '../conversation-chrome/worked-divider.tsx'
import { formatClock } from '../format.ts'
import { useI18n } from '../i18n.tsx'
import { Collapsible } from '../ui/collapsible.tsx'
import { resolveHerdrLiveStatus, StatusMark } from '../ui/status-mark.tsx'
import { StatusShimmer } from '../ui/status-shimmer.tsx'
import { chatStyles } from './herdr-chat-styles.ts'
import { HerdrFileCards } from './herdr-file-cards.tsx'
import type { extractHcReports } from './herdr-hc-reports.ts'
import { HerdrSubagentPill } from './herdr-subagent-pill.tsx'
import {
  type HerdrRevealStore,
  useHerdrRevealSnapshot,
} from './use-herdr-streaming-reveal.ts'
import { formatHerdrElapsed } from './view-helpers.ts'

const HIDDEN_THINKING_LABEL_RE = /^thinking(?:\.{3}|…)$/i

export type TrailingAssistantTarget = {
  messageIndex: number
  committedMessageId: string | null
  committedText: string
  blockIndex: number
  openAssistantTurn: boolean
}

function idleTrailingTarget(
  messageIndex: number,
  openAssistantTurn: boolean,
): TrailingAssistantTarget {
  return {
    messageIndex,
    committedMessageId: null,
    committedText: '',
    blockIndex: -1,
    openAssistantTurn,
  }
}

/** Identifies the trailing assistant prose block eligible for Layer 2 reveal or Layer 1 continuation. */
export function inspectTrailingAssistant(
  displayMessages: readonly DisplayMessage[],
): TrailingAssistantTarget {
  const idx = displayMessages.length - 1
  if (idx < 0) return idleTrailingTarget(-1, false)
  const last = displayMessages[idx]!
  if (last.role !== 'assistant') return idleTrailingTarget(-1, false)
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
    if (tail.type === 'tool') {
      const tool = last.tools?.find((t) => t.id === tail.id)
      if (isInteractiveQuestionToolName(tool?.name)) {
        return idleTrailingTarget(idx, false)
      }
    }
    return idleTrailingTarget(idx, true)
  }
  const lastTool = last.tools?.at(-1)
  if (
    lastTool &&
    isInteractiveQuestionToolName(lastTool.name) &&
    !last.text.trim()
  ) {
    return idleTrailingTarget(idx, false)
  }
  const hasActiveTool = Boolean(
    last.tools?.some((t) => t.status === 'running' || t.status === 'pending'),
  )
  if (hasActiveTool || !last.text.trim()) return idleTrailingTarget(idx, true)
  return {
    messageIndex: idx,
    committedMessageId: last.id,
    committedText: last.text,
    blockIndex: -1,
    openAssistantTurn: false,
  }
}

/** Patches only the trailing assistant answer text while Layer 2 progressive reveal is active. */
function applyRevealedTailText(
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

function HerdrLivePreviewTurn({
  text,
  displaySegments,
  thinking,
  phase = 'streaming',
  source,
  assistantLabel,
  showHeader,
  runId,
  sessionId,
  thinkingSessionId,
}: {
  text: string
  displaySegments?: readonly CanonicalDisplaySegment[]
  thinking?: string | null
  phase?: HerdrLivePreviewPhase
  source?: HerdrLivePreviewSource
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
  const useProjected = canRenderDisplaySegments(displaySegments)
  const hasVisibleReply = Boolean(text) || useProjected
  const thinkingActive = !hasVisibleReply && phase === 'streaming'
  const showThinking = Boolean(
    thinkingBody || (trimmedThinking && thinkingActive),
  )
  if (!hasVisibleReply && !showThinking) return null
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
      {useProjected && displaySegments ? (
        <DisplaySegmentsView
          segments={displaySegments}
          live={phase === 'streaming'}
          inLiveTurn
          ptySoftWrap={source === 'pty'}
          sessionId={sessionId}
          runId={runId}
        />
      ) : text ? (
        <ReplyText
          text={text}
          live
          inLiveTurn
          ptySoftWrap={source === 'pty'}
          sessionId={sessionId}
          runId={runId}
          blockKey="herdr-live-preview"
        />
      ) : null}
    </article>
  )
}

function settledAnswerTextForDeliverables(message: DisplayMessage): string {
  if (message.blocks?.length) {
    const parts: string[] = []
    for (const block of message.blocks) {
      if (block.type === 'text' && !block.commentary && block.text.trim()) {
        parts.push(block.text)
      }
    }
    if (parts.length > 0) return parts.join('\n')
  }
  return message.text
}

/**
 * Consistent message row wrapper for all standard Herdr transcript items.
 * When `store` and `trailing` are provided (active trailing assistant message), subscribes
 * directly to `HerdrRevealStore` so 60/120fps rAF ticks ONLY re-render this leaf; when `null`
 * (historical / non-tail messages), uses a no-op subscription while keeping the exact same
 * component type so appending a new message never unmounts the previous assistant turn.
 */
export const HerdrTranscriptMessageItem = memo(
  function HerdrTranscriptMessageItem({
    store,
    message,
    trailing,
    assistantLabel,
    isPending,
    messageActions,
    workspaceTarget,
    workspaceCwd,
    isLocalWorkspace,
    onOpenWorkspaceFile,
    workedDurationMs,
    displaySegments,
    stepGroupMeta,
    activeTurn = false,
  }: {
    store: HerdrRevealStore | null
    message: DisplayMessage
    trailing: TrailingAssistantTarget | null
    assistantLabel: string
    isPending: boolean
    messageActions?: MessageActionHandlers
    workspaceTarget?: WorkspaceInspectorTarget
    workspaceCwd?: string
    isLocalWorkspace?: boolean
    onOpenWorkspaceFile?: (relPath: string) => void
    workedDurationMs?: number
    displaySegments?: readonly CanonicalDisplaySegment[]
    stepGroupMeta?: StepGroupSummaryMeta
    activeTurn?: boolean
  }) {
    const reveal = useHerdrRevealSnapshot(store)
    const isRevealingTail = Boolean(
      store && trailing && reveal?.isRevealingCommitted,
    )
    const renderedMessage =
      isRevealingTail && trailing && reveal
        ? applyRevealedTailText(message, trailing, reveal.committedVisibleText)
        : message
    const isSettledAssistant =
      message.role === 'assistant' && !isPending && !isRevealingTail
    const deliverableText = isSettledAssistant
      ? settledAnswerTextForDeliverables(message)
      : ''
    return (
      <div
        data-transcript-item="true"
        data-optimistic={isPending ? 'true' : undefined}
        data-revealing={isRevealingTail ? 'true' : undefined}
      >
        <MessageView
          message={renderedMessage}
          assistantLabel={assistantLabel}
          liveAnswer={isRevealingTail}
          activeTurn={activeTurn}
          messageActions={messageActions}
          displaySegments={isRevealingTail ? undefined : displaySegments}
          stepGroupMeta={stepGroupMeta}
          hideActions={isPending || isRevealingTail}
        />
        {isSettledAssistant && workspaceTarget && deliverableText ? (
          <HerdrFileCards
            messageId={message.id}
            mergedMessageIds={message.mergedMessageIds}
            text={deliverableText}
            target={workspaceTarget}
            cwd={workspaceCwd ?? ''}
            isLocal={Boolean(isLocalWorkspace)}
            onOpenWorkspaceFile={onOpenWorkspaceFile}
          />
        ) : null}
        {isSettledAssistant && workedDurationMs !== undefined ? (
          <HerdrWorkedDivider durationMs={workedDurationMs} />
        ) : null}
      </div>
    )
  },
)

/**
 * Leaf-level subscriber for Layer 1 live PTY preview (both prose & thinking channels).
 */
export function HerdrLivePreviewLeaf({
  store,
  phase,
  source,
  rawPreviewText,
  displaySegments,
  assistantLabel,
  showHeader,
  runId,
  sessionId,
  thinkingSessionId,
}: {
  store: HerdrRevealStore
  phase?: HerdrLivePreviewPhase
  source?: HerdrLivePreviewSource
  rawPreviewText?: string | null
  displaySegments?: readonly CanonicalDisplaySegment[]
  assistantLabel: string
  showHeader: boolean
  runId: string
  sessionId: string
  thinkingSessionId?: string
}) {
  const reveal = useHerdrRevealSnapshot(store)
  if (!reveal.previewText && !reveal.previewThinking) {
    return null
  }
  const canUseProjected =
    Boolean(displaySegments?.length) &&
    reveal.previewText !== null &&
    rawPreviewText !== undefined &&
    reveal.previewText === rawPreviewText &&
    (phase !== 'streaming' || store.isReducedMotion())
  return (
    <HerdrLivePreviewTurn
      text={reveal.previewText ?? ''}
      displaySegments={canUseProjected ? displaySegments : undefined}
      thinking={reveal.previewThinking}
      phase={phase}
      source={source}
      assistantLabel={assistantLabel}
      showHeader={showHeader}
      runId={runId}
      sessionId={sessionId}
      thinkingSessionId={thinkingSessionId}
    />
  )
}

/** Smooth `0fr <-> 1fr` disclosure for the Herdr live working status row (zero 28px jump on settle). */
export function HerdrLiveStatusRow({
  terminal,
  activeSubagents,
  visible = true,
}: {
  terminal: HerdrTerminal
  activeSubagents?: HerdrActiveSubagentsState
  visible?: boolean
}) {
  const { t } = useI18n()
  const mainWorking = terminal.status?.state === 'working'
  const bgSubagentCount = activeSubagents?.count ?? 0
  const bgWorking =
    !mainWorking &&
    bgSubagentCount > 0 &&
    terminal.state === 'live' &&
    terminal.status?.state !== 'blocked' &&
    terminal.status?.state !== 'error'
  const earliestBgMs = bgWorking
    ? activeSubagents?.entries.reduce<number | undefined>(
        (min, entry) =>
          entry.launchedAtMs > 0
            ? min === undefined
              ? entry.launchedAtMs
              : Math.min(min, entry.launchedAtMs)
            : min,
        undefined,
      )
    : undefined
  const startedMs = mainWorking ? terminal.status_ms : earliestBgMs
  const [now, setNow] = useState(() => Date.now())
  const isWorking = visible && (mainWorking || bgWorking)
  const lastAddressRef = useRef(terminal.address)
  const lastContentRef = useRef<{
    markState: ReturnType<typeof resolveHerdrLiveStatus>['state']
    liveLabel: string
    progress: number | null | undefined
    recordCount: number
    elapsed: string
  } | null>(null)

  if (lastAddressRef.current !== terminal.address) {
    lastAddressRef.current = terminal.address
    lastContentRef.current = null
  }

  useEffect(() => {
    if (!isWorking || !startedMs) return
    setNow(Date.now())
    const timer = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(timer)
  }, [isWorking, startedMs])

  if (isWorking && mainWorking && terminal.status) {
    const recordCount = Object.keys(terminal.records).length
    const elapsed = startedMs ? formatHerdrElapsed(now - startedMs, t) : ''
    const rawTitle = terminal.status.title
      ? stripAgentTitlePrefix(terminal.status.title)
      : ''
    const { state: markState, label: liveLabel } = resolveHerdrLiveStatus(
      terminal.status,
      recordCount,
      rawTitle,
    )
    lastContentRef.current = {
      markState,
      liveLabel,
      progress: terminal.status.progress,
      recordCount,
      elapsed,
    }
  } else if (isWorking && bgWorking) {
    const elapsed = startedMs ? formatHerdrElapsed(now - startedMs, t) : ''
    const first = activeSubagents?.entries[0]
    const liveLabel =
      bgSubagentCount === 1
        ? first?.description ||
          first?.name ||
          t('herdr.subagent.pillRunning', { count: 1 })
        : t('herdr.subagent.pillRunning', { count: bgSubagentCount })
    lastContentRef.current = {
      markState: 'working',
      liveLabel,
      progress: null,
      recordCount: 0,
      elapsed,
    }
  }

  const content = lastContentRef.current
  if (!content) return null
  return (
    <Collapsible open={isWorking} animateOnMount>
      <div className={chatStyles.liveRow} role="status">
        <StatusMark state={content.markState} size={14} />
        <StatusShimmer label={content.liveLabel} active={isWorking} truncate />
        {content.progress != null ? (
          <span className="font-mono tabular-nums">{content.progress}%</span>
        ) : null}
        {content.recordCount > 0 ? (
          <span className="font-mono text-subtle">
            {t('herdr.liveStatus.tasks', { count: content.recordCount })}
          </span>
        ) : null}
        {content.elapsed ? (
          <span className="font-mono tabular-nums text-subtle">
            · {content.elapsed}
          </span>
        ) : null}
      </div>
    </Collapsible>
  )
}

export function HerdrChatLiveFooter({
  terminal,
  boundTranscript,
  snapshot,
  isGuiChat,
  isWorking,
  showSubagents,
  showLiveStatus,
  onRefreshTranscript,
  onSelectTerminal,
}: {
  terminal: HerdrTerminal
  boundTranscript: HerdrTranscriptState | null
  snapshot?: HerdrSnapshot
  isGuiChat: boolean
  isWorking: boolean
  showSubagents: boolean
  showLiveStatus: boolean
  onRefreshTranscript?: () => Promise<void>
  onSelectTerminal?: (address: string) => void
}) {
  const ctx = terminalProjectionContext(terminal, snapshot)
  const activeSubagents = hasActiveSubagentWork(terminal, ctx)
    ? ctx.activeSubagents
    : undefined
  return (
    <>
      {isGuiChat && showSubagents ? (
        <HerdrSubagentPill
          terminal={terminal}
          messages={boundTranscript?.messages ?? []}
          isWorking={isWorking}
          snapshot={snapshot}
          activeSubagents={activeSubagents}
          onRefreshTranscript={onRefreshTranscript}
          onSelectTerminal={onSelectTerminal}
        />
      ) : null}
      <HerdrLiveStatusRow
        terminal={terminal}
        activeSubagents={activeSubagents}
        visible={isGuiChat && showLiveStatus}
      />
    </>
  )
}

export function HerdrHcReportTurn({
  messageId,
  reports,
  onSelectTerminal,
  resolveTarget,
}: {
  messageId: string
  reports: ReturnType<typeof extractHcReports>
  onSelectTerminal?: (address: string) => void
  resolveTarget: (from: string) => string
}) {
  const { t } = useI18n()
  return (
    <div data-reading-id={messageId} className="flex flex-col gap-1.5">
      {reports.map((report) => (
        <div
          key={`${messageId}:hc:${report.from}:${report.body.slice(0, 24)}`}
          className="rounded-inner border border-hairline bg-paper px-3.5 py-2.5 text-[length:calc(var(--vela-chat-text-size)-1px)] text-ink"
        >
          <div className="flex items-center justify-between gap-2 pb-1 text-[11px] text-muted">
            <span className="font-mono font-medium text-ink">
              {t('herdr.hcReport.from', { from: report.from })}
              {report.reach ? ` · ${report.reach}` : ''}
            </span>
            {onSelectTerminal ? (
              <button
                type="button"
                className="inline-flex items-center gap-1 text-muted hover:text-ink"
                onClick={() => onSelectTerminal(resolveTarget(report.from))}
              >
                <span>{t('herdr.hcReport.open', { from: report.from })}</span>
                <ArrowUpRight size={12} aria-hidden="true" />
              </button>
            ) : null}
          </div>
          {report.body ? (
            <p className="m-0 whitespace-pre-wrap leading-[1.55]">
              {report.body}
            </p>
          ) : null}
        </div>
      ))}
    </div>
  )
}

export function HerdrAttachmentUserTurn({
  message,
  text,
  attachments,
  terminalAddress,
  isLocal = false,
  assistantLabel,
  isPending,
  messageActions,
}: {
  message: DisplayMessage
  text: string
  attachments: readonly HerdrMessageAttachment[]
  terminalAddress: string
  isLocal?: boolean
  assistantLabel: string
  isPending: boolean
  messageActions?: MessageActionHandlers
}) {
  const time = formatClock(message.createdAt) || undefined
  return (
    <div
      data-reading-id={text ? undefined : message.id}
      data-optimistic={isPending ? 'true' : undefined}
      data-user-attachments="true"
      className="flex flex-col items-end gap-1.5 w-full hover:[&>.vela-action-row]:opacity-100 focus-within:[&>.vela-action-row]:opacity-100"
    >
      <HerdrAttachmentChips
        attachments={attachments}
        terminalAddress={terminalAddress}
        isLocal={isLocal}
      />
      {text ? (
        <div className="w-full">
          <MessageView
            message={{ ...message, text }}
            assistantLabel={assistantLabel}
            messageActions={messageActions}
            hideActions={isPending}
          />
        </div>
      ) : !isPending && hasAnyMessageAction(messageActions, time) ? (
        <MessageActionBar
          messageRole="user"
          timestamp={time}
          timestampIso={message.createdAt}
          actions={messageActions}
        />
      ) : null}
    </div>
  )
}
