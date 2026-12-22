import { type ComponentProps, type ReactNode, useMemo } from 'react'
import type { Message, Project, Session } from '../../shared/bridge.ts'
import type {
  CanonicalLiveTurn,
  CanonicalTurn,
} from '../../shared/herdr-canonical.ts'
import type { LiveTurnSnapshotDto } from '../../shared/stream-event.ts'
import { useI18n } from '../i18n.tsx'
import type { DisplayMessage } from '../session/native-replies.ts'
import type { LiveStreamState } from '../session/stream-state.ts'
import type { DaemonConversationSource } from './conversation-stage.tsx'
import type { MessageView } from './message.tsx'

function isLiveStreamVisible(stream?: LiveStreamState): boolean {
  if (!stream) return false
  if (
    !stream.suspended ||
    stream.text.trim() ||
    stream.thinking.trim() ||
    stream.tools.length > 0 ||
    stream.pendingCommits?.length
  ) {
    return true
  }
  return false
}

export function projectLiveTurnSnapshot(
  stream?: LiveStreamState,
  liveSnapshot?: LiveTurnSnapshotDto | null,
): CanonicalLiveTurn | null {
  if (liveSnapshot) {
    if (
      liveSnapshot.status === 'committed' &&
      !liveSnapshot.text.trim() &&
      !liveSnapshot.thinking.trim() &&
      liveSnapshot.tools.length === 0
    ) {
      return null
    }
    return {
      turn: liveSnapshot.revision,
      phase: liveSnapshot.status === 'waiting_human' ? 'settling' : 'streaming',
      text: liveSnapshot.text || null,
      thinking: liveSnapshot.thinking || null,
      showHeader: true,
    }
  }
  if (!isLiveStreamVisible(stream) || !stream) return null
  return {
    turn: stream.revision ?? 0,
    phase: stream.suspended ? 'settling' : 'streaming',
    text: stream.text || null,
    thinking: stream.thinking || null,
    showHeader: true,
  }
}

export function useDaemonConversationSource({
  sessionId,
  place,
  label,
  messages,
  turns: turnsOverride,
  hydrated = true,
  stream,
  liveSnapshot,
  group = false,
  activeTodoToolId,
  activeRunId,
  partActionHandlers,
  messageActions,
  retryPrompts,
  canRetryMessages,
  onRetry,
  onReply,
  hasEarlier = false,
  loadingEarlier = false,
  onLoadEarlier,
  emptyContent,
  headerSlots,
  footerSlots,
  composer,
  renderSpecialTurn,
}: {
  sessionId: string
  place: string
  label?: string
  messages: readonly DisplayMessage[]
  turns?: readonly CanonicalTurn<DisplayMessage>[]
  hydrated?: boolean
  stream?: LiveStreamState
  liveSnapshot?: LiveTurnSnapshotDto | null
  group?: boolean
  activeTodoToolId?: string | null
  activeRunId?: string
  partActionHandlers?: ComponentProps<typeof MessageView>['partActionHandlers']
  messageActions?: ComponentProps<typeof MessageView>['messageActions']
  retryPrompts?: ReadonlyMap<string, string>
  canRetryMessages?: boolean
  onRetry?: ComponentProps<typeof MessageView>['onRetry']
  onReply?: ComponentProps<typeof MessageView>['onReply']
  hasEarlier?: boolean
  loadingEarlier?: boolean
  onLoadEarlier?: () => Promise<void> | void
  emptyContent?: ReactNode
  headerSlots?: ReactNode
  footerSlots?: ReactNode
  composer?: ReactNode
  renderSpecialTurn?: (
    turn: CanonicalTurn<DisplayMessage>,
    index: number,
  ) => ReactNode | undefined
}): DaemonConversationSource {
  const { t } = useI18n()
  const resolvedLabel = label ?? t('chat.conversation.sessionMessagesAria')
  const turns = useMemo<readonly CanonicalTurn<DisplayMessage>[]>(
    () =>
      turnsOverride ??
      messages.map((message) => ({
        id: message.id,
        message,
        mergedMessageIds: message.mergedMessageIds ?? [message.id],
        segments: [],
      })),
    [turnsOverride, messages],
  )

  const currentToolIds = useMemo(() => {
    const ids: string[] = []
    for (const turn of turns) {
      for (const tool of turn.message.tools ?? []) ids.push(tool.id)
    }
    for (const tool of stream?.tools ?? []) ids.push(tool.id)
    return ids
  }, [turns, stream?.tools])

  const liveTurn = useMemo(
    () => projectLiveTurnSnapshot(stream, liveSnapshot),
    [stream, liveSnapshot],
  )

  return {
    kind: 'daemon',
    key: place,
    place,
    label: resolvedLabel,
    turns,
    liveTurn,
    paging: {
      mode: 'button',
      hasEarlier,
      loadingEarlier,
      onLoadEarlier: onLoadEarlier ?? (() => {}),
    },
    motion: {
      sessionKey: sessionId,
      hydrated,
      suppress: loadingEarlier,
      currentToolIds,
    },
    emptyContent,
    headerSlots,
    footerSlots,
    composer,
    renderSpecialTurn,
    daemon: {
      sessionId,
      stream,
      group,
      activeTodoToolId,
      activeRunId,
      partActionHandlers,
      messageActions,
      retryPrompts,
      canRetryMessages,
      onRetry,
      onReply,
    },
  }
}

export function buildEmptyDaemonSource({
  sessionId,
  place,
  label,
  emptyContent,
}: {
  sessionId: string
  place: string
  label: string
  emptyContent: ReactNode
}): DaemonConversationSource {
  return {
    kind: 'daemon',
    key: place,
    place,
    label,
    turns: [],
    liveTurn: null,
    paging: {
      mode: 'button',
      hasEarlier: false,
      loadingEarlier: false,
      onLoadEarlier: () => {},
    },
    motion: {
      sessionKey: sessionId,
      hydrated: true,
      suppress: false,
      currentToolIds: [],
    },
    emptyContent,
    daemon: { sessionId },
  }
}

export function useLarkGroupConversationSource({
  project,
  timeline,
  earlier,
  groupStream,
  groupActiveTodoToolId,
  emptyContent,
  headerSlots,
  footerSlots,
  onLoadEarlier,
  renderSessionCard,
}: {
  project: Extract<Project, { channel: 'lark' }>
  timeline: readonly (
    | { kind: 'message'; message: Message }
    | { kind: 'session'; session: Session }
  )[]
  earlier: boolean
  groupStream: LiveStreamState | undefined
  groupActiveTodoToolId: string | null | undefined
  emptyContent?: ReactNode
  headerSlots?: ReactNode
  footerSlots?: ReactNode
  onLoadEarlier: () => Promise<void> | void
  renderSessionCard: (session: Session) => ReactNode
}): DaemonConversationSource {
  const { t } = useI18n()
  const turns = useMemo<CanonicalTurn<DisplayMessage>[]>(
    () =>
      timeline.map((item) =>
        item.kind === 'message'
          ? {
              id: item.message.id,
              message: item.message,
              mergedMessageIds: [item.message.id],
              segments: [],
            }
          : {
              id: `session-card:${item.session.sessionId}`,
              message: {
                id: `session-card:${item.session.sessionId}`,
                sessionId: item.session.sessionId,
                role: 'system',
                text: '',
                createdAt: item.session.updatedAt ?? '',
              },
              mergedMessageIds: [`session-card:${item.session.sessionId}`],
              segments: [],
            },
      ),
    [timeline],
  )
  return useDaemonConversationSource({
    sessionId: project.sessionId,
    place: `project:${project.id}`,
    label: t('chat.conversation.projectChatAria'),
    messages: [],
    turns,
    stream: groupStream,
    group: true,
    activeTodoToolId: groupActiveTodoToolId,
    hasEarlier: earlier,
    onLoadEarlier,
    emptyContent,
    headerSlots,
    footerSlots,
    renderSpecialTurn: (_turn, idx) => {
      const item = timeline[idx]
      return item?.kind === 'session'
        ? renderSessionCard(item.session)
        : undefined
    },
  })
}
