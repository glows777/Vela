import {
  createElement,
  type ReactNode,
  useCallback,
  useMemo,
  useRef,
  useState,
} from 'react'
import type { DisplayMessage, Message } from '../../shared/bridge.ts'
import {
  type HerdrLivePreview,
  type HerdrTerminal,
  type HerdrTranscriptState,
  normalizeHerdrEngine,
} from '../../shared/herdr.ts'
import type {
  CanonicalLiveTurn,
  CanonicalTurn,
} from '../../shared/herdr-canonical.ts'
import { parseCompactedMessage } from '../../shared/herdr-compaction.ts'
import { parseSlashEchoMessage } from '../../shared/herdr-slash-echo.ts'
import { messagesStructurallyEqual } from '../../shared/message-equal.ts'
import {
  classifyLeadingThreadForwardedMessage,
  parseProjectForwardedMessage,
  resolveFoldLeadingForwardedPrompt,
} from '../../shared/projects-forwarded.ts'
import { isBridgeTerminalAddress } from '../../shared/remote-hosts.ts'
import { sameStringArray } from '../../shared/structural-reconcile.ts'
import type { WorkspaceInspectorTarget } from '../../shared/workspace-inspector.ts'
import type { HerdrConversationSource } from '../components/conversation-stage.tsx'
import { useI18n } from '../i18n.tsx'
import { ProjectForwardedTurn } from '../projects/project-forwarded-turn.tsx'
import {
  type HerdrMessageAttachment,
  parseHerdrMessageAttachments,
} from './herdr-attachment-chips.tsx'
import { HerdrCompactedDivider } from './herdr-compacted-divider.tsx'
import { extractHcReports } from './herdr-hc-reports.ts'
import {
  HerdrAttachmentUserTurn,
  HerdrHcReportTurn,
  inspectTrailingAssistant,
} from './herdr-live-preview-turn.tsx'
import {
  buildHerdrTranscriptActionsMap,
  type HerdrMessageActionCallbacks,
} from './herdr-message-actions.tsx'
import { HerdrSlashEchoCard } from './herdr-slash-echo-card.tsx'
import { mergeHerdrAssistantTurns } from './herdr-turn-merge.ts'
import { computeHerdrTurnDurationMs } from './herdr-worked-divider.tsx'

const AUTO_LOAD_TOP_THRESHOLD_PX = 600
const ASSISTANT_LABELS: Readonly<Record<string, string>> = {
  claude: 'Claude',
  agy: 'Antigravity',
  pi: 'pi',
  codex: 'Codex',
  vela: 'Vela',
}

export function herdrAssistantLabel(engine: string): string {
  const normalized = normalizeHerdrEngine(engine) ?? engine.trim().toLowerCase()
  return ASSISTANT_LABELS[normalized] ?? (engine.trim() || 'Agent')
}

type ProjectedCanonicalTurnEntry = {
  readonly canonical: CanonicalTurn
  readonly display: DisplayMessage
  readonly rev: number
}

type CanonicalDisplayProjectionState = {
  nextRev: number
  entries: Map<string, ProjectedCanonicalTurnEntry>
}

export function createCanonicalDisplayProjectionState(): CanonicalDisplayProjectionState {
  return { nextRev: 0, entries: new Map() }
}

/**
 * Projects `CanonicalTurn[]` into reference-stable `DisplayMessage[]` using
 * immutable object-reference fast paths, monotonic turn revisions, and
 * structural equality (zero `JSON.stringify` full-history serialization).
 */
export function projectCanonicalToDisplay(
  turns: readonly CanonicalTurn[],
  projection: CanonicalDisplayProjectionState,
): DisplayMessage[] {
  const prevEntries = projection.entries
  const nextEntries = new Map<string, ProjectedCanonicalTurnEntry>()
  const result = new Array<DisplayMessage>(turns.length)

  for (let i = 0; i < turns.length; i++) {
    const turn = turns[i]!
    const cached = prevEntries.get(turn.id)

    // O(1) immutable reference equality fast path for unchanged historical turns.
    if (
      cached &&
      (cached.canonical === turn ||
        (cached.canonical.message === turn.message &&
          cached.canonical.displayText === turn.displayText &&
          sameStringArray(
            cached.canonical.mergedMessageIds,
            turn.mergedMessageIds,
          )))
    ) {
      nextEntries.set(turn.id, {
        canonical: turn,
        display: cached.display,
        rev: cached.rev,
      })
      result[i] = cached.display
      continue
    }

    const projectedText =
      turn.message.role === 'user' && turn.displayText !== undefined
        ? turn.displayText
        : turn.message.text
    const nextMsg: DisplayMessage = {
      ...turn.message,
      ...(projectedText !== turn.message.text ? { text: projectedText } : {}),
      ...(turn.mergedMessageIds.length > 1
        ? { mergedMessageIds: turn.mergedMessageIds }
        : {}),
    }

    if (cached && messagesStructurallyEqual(cached.display, nextMsg)) {
      nextEntries.set(turn.id, {
        canonical: turn,
        display: cached.display,
        rev: cached.rev,
      })
      result[i] = cached.display
      continue
    }

    const rev = ++projection.nextRev
    nextEntries.set(turn.id, { canonical: turn, display: nextMsg, rev })
    result[i] = nextMsg
  }

  projection.entries = nextEntries
  return result
}

export function useHerdrConversationSource({
  terminal,
  title,
  state,
  place,
  compact = false,
  foldLeadingForwardedPrompt = 'auto',
  leadSlots,
  footerSlots,
  emptyContent,
  livePreview = null,
  loading = false,
  revalidating = false,
  silentSyncSeq = 0,
  optimisticMessages,
  optimisticAttachments,
  loadingEarlier,
  loadEarlierError = null,
  onLoadEarlier,
  onSelectTerminal,
  onOpenTerminal,
  onOpenWorkspaceFile,
  messageActionCallbacks,
}: {
  terminal: HerdrTerminal
  title: string
  state: HerdrTranscriptState<Message>
  place?: string
  compact?: boolean
  foldLeadingForwardedPrompt?: boolean | 'auto'
  leadSlots?: ReactNode
  footerSlots?: ReactNode
  emptyContent?: ReactNode
  livePreview?: HerdrLivePreview | null
  loading?: boolean
  revalidating?: boolean
  silentSyncSeq?: number
  optimisticMessages?: readonly Message[]
  optimisticAttachments?: ReadonlyMap<string, readonly HerdrMessageAttachment[]>
  loadingEarlier: boolean
  loadEarlierError?: string | null
  onLoadEarlier: () => Promise<void>
  onSelectTerminal?: (address: string) => void
  onOpenTerminal?: () => void
  onOpenWorkspaceFile?: (relPath: string) => void
  messageActionCallbacks?: HerdrMessageActionCallbacks
}): HerdrConversationSource {
  const { t } = useI18n()
  const prevTerminalRef = useRef(terminal.address)
  const prevDisplayRef = useRef<readonly DisplayMessage[]>([])
  const canonicalProjectionRef = useRef<CanonicalDisplayProjectionState>(
    createCanonicalDisplayProjectionState(),
  )
  const prevTurnWrappersRef = useRef<
    Map<
      string,
      {
        canonical: CanonicalTurn | undefined
        message: DisplayMessage
        wrapped: CanonicalTurn<DisplayMessage>
      }
    >
  >(new Map())
  const prevSilentSyncRef = useRef(silentSyncSeq)
  const [dismissedEchoIds, setDismissedEchoIds] = useState<ReadonlySet<string>>(
    () => new Set(),
  )
  const [trackedAddress, setTrackedAddress] = useState(terminal.address)

  if (trackedAddress !== terminal.address) {
    setTrackedAddress(terminal.address)
    setDismissedEchoIds(new Set())
  }

  if (prevTerminalRef.current !== terminal.address) {
    prevTerminalRef.current = terminal.address
    prevDisplayRef.current = []
    canonicalProjectionRef.current = createCanonicalDisplayProjectionState()
    prevTurnWrappersRef.current = new Map()
    prevSilentSyncRef.current = silentSyncSeq
  }

  const handleDismissEcho = useCallback((id: string) => {
    setDismissedEchoIds((prev) => {
      if (prev.has(id)) return prev
      const next = new Set(prev)
      next.add(id)
      return next
    })
  }, [])

  const assistantLabel = herdrAssistantLabel(state.binding.engine)
  const optimisticIds = useMemo(
    () => new Set((optimisticMessages ?? []).map((m) => m.id)),
    [optimisticMessages],
  )

  const displayMessages = useMemo(() => {
    const pending = optimisticMessages ?? []
    let merged: DisplayMessage[]
    if (state.canonicalTurns) {
      const canonical = projectCanonicalToDisplay(
        state.canonicalTurns,
        canonicalProjectionRef.current,
      )
      merged =
        pending.length === 0
          ? canonical
          : pending.every((m) => m.role === 'user')
            ? [...canonical, ...pending]
            : mergeHerdrAssistantTurns(
                [...state.messages, ...pending],
                prevDisplayRef.current,
              )
    } else {
      merged = mergeHerdrAssistantTurns(
        pending.length > 0 ? [...state.messages, ...pending] : state.messages,
        prevDisplayRef.current,
      )
    }
    prevDisplayRef.current = merged
    return merged
  }, [state.canonicalTurns, state.messages, optimisticMessages])

  const turns = useMemo<CanonicalTurn<DisplayMessage>[]>(() => {
    const prevWrappers = prevTurnWrappersRef.current
    const nextWrappers = new Map<
      string,
      {
        canonical: CanonicalTurn | undefined
        message: DisplayMessage
        wrapped: CanonicalTurn<DisplayMessage>
      }
    >()
    const out = displayMessages.map((message, index) => {
      const canonical = state.canonicalTurns?.[index]
      const cached = prevWrappers.get(message.id)
      if (
        cached &&
        cached.canonical === canonical &&
        cached.message === message
      ) {
        nextWrappers.set(message.id, cached)
        return cached.wrapped
      }
      const wrapped: CanonicalTurn<DisplayMessage> = {
        id: message.id,
        message,
        mergedMessageIds: message.mergedMessageIds ?? [message.id],
        segments: canonical?.segments ?? [],
        ...(canonical?.displaySegments
          ? { displaySegments: canonical.displaySegments }
          : {}),
        ...(canonical?.displayText
          ? { displayText: canonical.displayText }
          : {}),
        ...(canonical?.plainPreview
          ? { plainPreview: canonical.plainPreview }
          : {}),
      }
      nextWrappers.set(message.id, { canonical, message, wrapped })
      return wrapped
    })
    prevTurnWrappersRef.current = nextWrappers
    return out
  }, [displayMessages, state.canonicalTurns])

  const trailing = useMemo(
    () => inspectTrailingAssistant(displayMessages),
    [displayMessages],
  )

  const actionsById = useMemo(
    () =>
      buildHerdrTranscriptActionsMap({
        messages: displayMessages,
        assistantLabel,
        bindingEngine: state.binding.engine,
        terminal,
        hasEarlier: state.hasEarlier,
        foldLeadingForwardedPrompt,
        callbacks: messageActionCallbacks,
        t,
      }),
    [
      displayMessages,
      assistantLabel,
      state.binding.engine,
      state.hasEarlier,
      foldLeadingForwardedPrompt,
      terminal,
      messageActionCallbacks,
      t,
    ],
  )

  const silentSyncBumped = silentSyncSeq !== prevSilentSyncRef.current
  prevSilentSyncRef.current = silentSyncSeq

  const currentToolIds = useMemo(() => {
    const ids: string[] = []
    for (const msg of displayMessages) {
      for (const tool of msg.tools ?? []) ids.push(tool.id)
    }
    return ids
  }, [displayMessages])

  const hasRawLivePreview = Boolean(livePreview?.text || livePreview?.thinking)
  const liveTurn = useMemo<CanonicalLiveTurn | null>(() => {
    if (!hasRawLivePreview) return null
    return {
      turn: livePreview?.turn ?? terminal.turn,
      phase: livePreview?.phase ?? 'streaming',
      text: livePreview?.text ?? null,
      thinking: livePreview?.thinking ?? null,
      showHeader: !trailing.openAssistantTurn,
      ...(livePreview?.displaySegments !== undefined
        ? { displaySegments: livePreview.displaySegments }
        : {}),
      ...(livePreview?.plainPreview !== undefined
        ? { plainPreview: livePreview.plainPreview }
        : {}),
    }
  }, [
    hasRawLivePreview,
    livePreview?.turn,
    livePreview?.phase,
    livePreview?.text,
    livePreview?.thinking,
    livePreview?.displaySegments,
    livePreview?.plainPreview,
    terminal.turn,
    trailing.openAssistantTurn,
  ])

  const isWorking =
    terminal.state === 'live' && terminal.status?.state === 'working'

  const workedDurationsById = useMemo(() => {
    const map = new Map<string, number>()
    for (let idx = 0; idx < displayMessages.length; idx++) {
      if (isWorking && idx === displayMessages.length - 1) continue
      const dur = computeHerdrTurnDurationMs(displayMessages, idx)
      if (dur !== null) map.set(displayMessages[idx]!.id, dur)
    }
    return map
  }, [displayMessages, isWorking])

  const workspaceTarget = useMemo<WorkspaceInspectorTarget>(
    () => ({ kind: 'herdr', address: terminal.address }),
    [terminal.address],
  )
  const workspaceCwd = terminal.foreground?.cwd || terminal.cwd

  const resolveTarget = useCallback(
    (from: string): string =>
      terminal.machine && !from.includes('/')
        ? `${terminal.machine}/${from}`
        : from,
    [terminal.machine],
  )

  const shouldFoldLeadingThreadPrompt = resolveFoldLeadingForwardedPrompt(
    foldLeadingForwardedPrompt,
    terminal,
    state.hasEarlier,
  )

  const isLocalTerminal =
    terminal.machine === null && !isBridgeTerminalAddress(terminal.address)

  const renderSpecialTurn = useCallback(
    (
      turn: CanonicalTurn<DisplayMessage>,
      index: number,
    ): ReactNode | undefined => {
      const message = turn.message
      const compacted = parseCompactedMessage(message)
      if (compacted) {
        return createElement(HerdrCompactedDivider, {
          key: compacted.id,
          compacted,
        })
      }
      const slashEcho = parseSlashEchoMessage(message)
      if (slashEcho) {
        if (dismissedEchoIds.has(slashEcho.id)) return null
        return createElement(HerdrSlashEchoCard, {
          key: slashEcho.id,
          echo: slashEcho,
          onOpenTerminal,
          onDismiss:
            slashEcho.ephemeral === false ? undefined : handleDismissEcho,
        })
      }
      const isPending = optimisticIds.has(message.id)
      if (message.role === 'user') {
        const runtimeForwarded = parseProjectForwardedMessage(message.text)
        if (runtimeForwarded) {
          return createElement(ProjectForwardedTurn, {
            key: message.id,
            messageId: message.id,
            item: runtimeForwarded,
          })
        }
        if (shouldFoldLeadingThreadPrompt && index === 0 && !isPending) {
          const leading = classifyLeadingThreadForwardedMessage(message.text)
          if (leading) {
            return createElement(ProjectForwardedTurn, {
              key: message.id,
              messageId: message.id,
              item: leading,
            })
          }
        }
        const hcReports = extractHcReports(message.text)
        if (hcReports.length > 0) {
          return createElement(HerdrHcReportTurn, {
            key: message.id,
            messageId: message.id,
            reports: hcReports,
            onSelectTerminal,
            resolveTarget,
          })
        }
        const parsed = parseHerdrMessageAttachments(message.text)
        const extra = optimisticAttachments?.get(message.id)
        const attachments = extra?.length
          ? [...parsed.attachments, ...extra]
          : parsed.attachments
        if (attachments.length > 0) {
          return createElement(HerdrAttachmentUserTurn, {
            key: message.id,
            message,
            text: parsed.text,
            attachments,
            terminalAddress: terminal.address,
            isLocal: isLocalTerminal,
            assistantLabel,
            isPending,
            messageActions: actionsById.get(message.id),
          })
        }
      }
      return undefined
    },
    [
      actionsById,
      assistantLabel,
      dismissedEchoIds,
      handleDismissEcho,
      isLocalTerminal,
      onOpenTerminal,
      onSelectTerminal,
      optimisticAttachments,
      optimisticIds,
      resolveTarget,
      shouldFoldLeadingThreadPrompt,
      terminal.address,
    ],
  )

  const emptyPrompt =
    state.binding.kind === 'pending' && terminal.status?.state === 'working'
      ? t('herdr.empty.starting', { assistant: assistantLabel })
      : t('herdr.transcript.startConversation', { assistant: assistantLabel })

  const thinkingSessionId =
    (state.binding.kind === 'file' || state.binding.kind === 'pending') &&
    state.binding.sessionId
      ? state.binding.sessionId
      : terminal.address

  return {
    kind: 'herdr',
    key: terminal.address,
    place: place ?? `herdr:${terminal.address}`,
    label: t('herdr.transcript.ariaLabel', { title }),
    turns,
    liveTurn,
    paging: {
      mode: 'auto',
      hasEarlier: state.hasEarlier,
      loadingEarlier,
      loadEarlierError,
      topThresholdPx: AUTO_LOAD_TOP_THRESHOLD_PX,
      onLoadEarlier,
    },
    motion: {
      sessionKey: terminal.address,
      hydrated: !loading,
      suppress: loading || loadingEarlier || revalidating || silentSyncBumped,
      currentToolIds,
    },
    compact,
    leadSlots,
    footerSlots,
    errorBanner: state.error,
    emptyContent:
      emptyContent !== undefined
        ? emptyContent
        : createElement(
            'div',
            { className: 'my-auto py-12 text-center text-muted text-[13px]' },
            emptyPrompt,
          ),
    renderSpecialTurn,
    herdr: {
      sessionKey: terminal.address,
      loading,
      revalidating,
      silentSyncSeq,
      working: terminal.status?.state === 'working',
      assistantLabel,
      trailing,
      liveRunId: `herdr:${terminal.address}:turn:${livePreview?.turn ?? terminal.turn}`,
      liveSessionId: terminal.address,
      thinkingSessionId,
      livePhase: livePreview?.phase,
      liveSource: livePreview?.source,
      hasRawLivePreview,
      optimisticIds,
      optimisticCount: optimisticMessages?.length ?? 0,
      actionsById,
      workspaceTarget,
      workspaceCwd,
      isLocalWorkspace: isLocalTerminal,
      onOpenWorkspaceFile,
      workedDurationsById,
    },
  }
}
