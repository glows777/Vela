/**
 * Shared Desktop Projects v3 thread body (`<ProjectThreadBody />`),
 * transcript projection (`buildDrilldownTranscriptView`), native Todo list
 * (`NativeTodoList`), and shared Resolve/Reopen & status controls used by both
 * `ThreadDrilldown` (`drawer`) and `ThreadFullscreenDialog` (`fullscreen`).
 */

import {
  CheckCircle2,
  Circle,
  CircleDashed,
  CornerDownLeft,
  Maximize2,
  RotateCcw,
} from 'lucide-react'
import {
  type Dispatch,
  type ReactNode,
  type SetStateAction,
  useCallback,
  useMemo,
  useState,
} from 'react'
import type { Message } from '../../shared/bridge.ts'
import type {
  HerdrTranscriptBinding,
  HerdrTranscriptState,
} from '../../shared/herdr.ts'
import { projectCanonicalTurns } from '../../shared/herdr-projectors/turn-merge.ts'
import type {
  ProjectEngineId,
  ProjectThreadRef,
  ProjectThreadTodoSummary,
} from '../../shared/projects.ts'
import { classifyLeadingThreadForwardedMessage } from '../../shared/projects-forwarded.ts'
import { SessionArtifactsContext } from '../artifacts/artifact-context.tsx'
import type { SessionArtifactItem } from '../artifacts/artifact-types.ts'
import { AgentIcon, agentDisplayName } from '../components/agent-icon.tsx'
import { errorMessage } from '../errors.ts'
import { HerdrTranscriptBody } from '../herdr/herdr-transcript.tsx'
import { useI18n } from '../i18n.tsx'
import { IntelligentUiContext } from '../intelligent-ui/index.ts'
import { Button } from '../ui/button.tsx'
import { cn } from '../ui/cn.ts'
import { StatusMark } from '../ui/status-mark.tsx'
import {
  useThreadDrilldownIntelligentUi,
  useThreadDrilldownSessionArtifacts,
} from './project-artifacts-hook.ts'
import { ProjectErrorAlert } from './project-dialog-footer.tsx'
import { ProjectForwardedTurn } from './project-forwarded-turn.tsx'
import { ProjectMessageComposer } from './project-message-controls.tsx'
import { ProjectMessageStream } from './project-message-stream.tsx'
import { projectStyles as styles } from './project-styles.ts'
import { steerProjectThread } from './projects-actions.ts'
import { ThreadAskCard } from './thread-ask-card.tsx'
import type { ProjectThreadController } from './use-project-thread-controller.ts'

function resolveThreadBinding(
  engine: ProjectEngineId,
  sessionId: string,
  live?: HerdrTranscriptBinding,
): HerdrTranscriptBinding {
  if (live && live.kind !== 'unbound' && live.engine) return live
  return engine === 'vela'
    ? { kind: 'vela-rpc', engine: 'vela', sessionId, source: 'label' }
    : { kind: 'file', engine, sessionId, source: 'label' }
}

/** Projects live Herdr transcript or offline `projects.read` messages into one canonical view. */
export function buildDrilldownTranscriptView(
  thread: Pick<ProjectThreadRef, 'id' | 'terminalAddress' | 'engine'>,
  liveState: HerdrTranscriptState<Message> | null,
  readMessages: readonly Message[],
) {
  const binding = resolveThreadBinding(
    thread.engine,
    thread.id,
    liveState?.binding,
  )
  const useLive = Boolean(liveState && liveState.messages.length > 0)
  const source = useLive ? liveState!.messages : readMessages
  if (source.length === 0) {
    return {
      forwardedPrompt: null as string | null,
      baseMessages: [] as readonly Message[],
      transcriptState: liveState
        ? {
            ...liveState,
            binding,
            canonicalTurns: liveState.canonicalTurns ?? [],
          }
        : {
            terminal: thread.terminalAddress,
            binding,
            messages: [] as Message[],
            canonicalTurns: [],
            hasEarlier: false,
            totalLines: 0,
          },
    }
  }
  const first = source[0]
  const forwardedPrompt =
    (!useLive || !liveState!.hasEarlier) &&
    first?.role === 'user' &&
    first.text.trim()
      ? first.text.trim()
      : null
  const sliced = forwardedPrompt ? source.slice(1) : [...source]
  const existingTurns = useLive ? liveState!.canonicalTurns : undefined
  const canonicalTurns = forwardedPrompt
    ? existingTurns?.[0]?.message.role === 'user' &&
      existingTurns[0].id === first!.id
      ? existingTurns.slice(1)
      : projectCanonicalTurns(sliced)
    : (existingTurns ?? projectCanonicalTurns(sliced))
  return {
    forwardedPrompt,
    baseMessages: source,
    transcriptState: useLive
      ? { ...liveState!, binding, messages: sliced, canonicalTurns }
      : {
          terminal: thread.terminalAddress,
          binding,
          messages: sliced,
          canonicalTurns,
          hasEarlier: false,
          totalLines: sliced.length,
          ...(liveState?.model ? { model: liveState.model } : {}),
          ...(liveState?.effort ? { effort: liveState.effort } : {}),
        },
  }
}

export function NativeTodoList({ todo }: { todo: ProjectThreadTodoSummary }) {
  return (
    <>
      {todo.items.map((item, idx) => {
        const isDone = item.status === 'completed'
        const isActive = item.status === 'in_progress'
        return (
          <div
            key={item.id ?? `${idx}:${item.text}`}
            className={cn(
              styles.taskItem,
              isActive && styles.taskItemActive,
              !isDone && !isActive && styles.taskItemPending,
            )}
          >
            <span className="mt-[2px] flex-none" aria-hidden="true">
              {isDone ? (
                <CheckCircle2 size={13} className="text-done" />
              ) : isActive ? (
                <Circle size={13} className="text-ink" />
              ) : (
                <CircleDashed size={13} className="text-subtle opacity-70" />
              )}
            </span>
            <span>
              {isActive && item.activeForm ? item.activeForm : item.text}
            </span>
          </div>
        )
      })}
    </>
  )
}

/** Shared Resolve / Reopen icon button for drawer header and fullscreen topbar. */
export function ThreadResolveReopenButton({
  controller,
  threadId,
}: {
  controller: ProjectThreadController
  threadId: string
}) {
  const { t } = useI18n()
  const { variant, isDone, isRemoteOffline, reopening } = controller
  const iconSize = variant === 'fullscreen' ? 15 : 14
  const prefix = variant === 'fullscreen' ? 'data-fullscreen' : 'data-thread'
  const label = isDone
    ? t('projects.thread.reopen')
    : t('projects.thread.resolve')
  return (
    <button
      type="button"
      className={styles.iconBtn}
      disabled={isRemoteOffline || (isDone && reopening)}
      aria-label={label}
      title={label}
      {...{ [`${prefix}-${isDone ? 'reopen' : 'resolve'}-btn`]: threadId }}
      onClick={() =>
        void (isDone ? controller.handleReopen() : controller.handleResolve())
      }
    >
      {isDone ? (
        reopening ? (
          <StatusMark state="loading" size={14} />
        ) : (
          <RotateCcw size={iconSize} aria-hidden="true" />
        )
      ) : (
        <CheckCircle2 size={iconSize} aria-hidden="true" />
      )}
    </button>
  )
}

function ThreadComposerStatusBanner({
  controller,
  threadId,
  disabled,
  error,
}: {
  controller: ProjectThreadController
  threadId: string
  disabled: boolean
  error: string | null
}) {
  const { t } = useI18n()
  const isFullscreen = controller.variant === 'fullscreen'
  const showWaking =
    !isFullscreen && (controller.waking || controller.reopening)
  if (!showWaking && !controller.isWorktreeCleaned && !error) return null
  return (
    <>
      {showWaking ? (
        <p
          className="m-0 px-1 inline-flex items-center gap-1.5 text-[11.5px] text-muted"
          role="status"
          data-thread-waking={threadId}
        >
          <StatusMark state="loading" size={11} />
          <span>
            {controller.reopening
              ? t('projects.thread.reopening')
              : t('projects.thread.waking')}
          </span>
        </p>
      ) : controller.isWorktreeCleaned ? (
        <div
          className={cn(
            'flex items-center justify-between gap-2 px-1 text-muted',
            isFullscreen ? 'text-[12px]' : 'text-[11.5px]',
          )}
          data-fullscreen-worktree-cleaned={isFullscreen ? threadId : undefined}
          data-thread-worktree-cleaned-hint={
            !isFullscreen ? threadId : undefined
          }
        >
          <span className={isFullscreen ? undefined : 'truncate'}>
            {t('projects.thread.worktreeCleanedHint')}
          </span>
          {isFullscreen ? (
            <Button
              type="button"
              variant="secondary"
              size="sm"
              disabled={disabled || controller.reopening}
              data-fullscreen-reopen-cta={threadId}
              onClick={() => void controller.handleReopen()}
            >
              <RotateCcw size={12} aria-hidden="true" />
              <span>{t('projects.thread.reopen')}</span>
            </Button>
          ) : (
            <button
              type="button"
              className="vela-tactile inline-flex flex-none items-center gap-1 h-5 px-1.5 border-0 rounded-[5px] bg-fill-quiet text-ink text-[11px] font-medium cursor-default hover:bg-sidebar-hover disabled:opacity-45"
              disabled={controller.reopening || disabled}
              data-thread-reopen-inline={threadId}
              onClick={() => void controller.handleReopen()}
            >
              <RotateCcw size={10.5} aria-hidden="true" />
              <span>{t('projects.thread.reopen')}</span>
            </button>
          )}
        </div>
      ) : null}
      {error ? (
        <p className="m-0 px-1 text-[11.5px] text-accent-ink" role="alert">
          {error}
        </p>
      ) : null}
    </>
  )
}

interface DrawerSteerState {
  threadId: string
  text: string
  sending: boolean
  optimistic: Message[]
}

const emptySteer = (threadId: string): DrawerSteerState => ({
  threadId,
  text: '',
  sending: false,
  optimistic: [],
})

function DrawerSessionBody({
  controller,
  thread,
  todoCard,
  fullscreenOpen,
  askCardNode,
  footerRight,
  steerState,
  setSteerState,
  onOpenSessionArtifact,
}: {
  controller: ProjectThreadController
  thread: ProjectThreadRef
  todoCard: ReactNode
  fullscreenOpen: boolean
  askCardNode: ReactNode
  footerRight: ReactNode
  steerState: DrawerSteerState
  setSteerState: Dispatch<SetStateAction<DrawerSteerState>>
  onOpenSessionArtifact: (id: string, item?: SessionArtifactItem) => void
}) {
  const { t } = useI18n()
  const { projectSlug, terminal, isRemoteOffline, isLiveTerminal } = controller
  const {
    text: steerText,
    sending,
    optimistic: optimisticSteers,
  } = steerState.threadId === thread.id ? steerState : emptySteer(thread.id)

  const setSteerText = useCallback(
    (text: string) =>
      setSteerState((prev) =>
        prev.threadId === thread.id
          ? { ...prev, text }
          : { ...emptySteer(thread.id), text },
      ),
    [setSteerState, thread.id],
  )

  const view = useMemo(
    () =>
      buildDrilldownTranscriptView(
        thread,
        controller.liveTranscript.state,
        controller.readMessages,
      ),
    [thread, controller.liveTranscript.state, controller.readMessages],
  )
  const sessionArtifacts = useThreadDrilldownSessionArtifacts({
    projectSlug,
    threadId: thread.id,
    threadTitle: thread.title,
    isRemote: controller.isRemote,
    terminal,
    effectiveTerminal: controller.effectiveTerminal,
    transcriptState: view.transcriptState,
    attachOpenArtifacts: !fullscreenOpen,
    onOpenArtifact: onOpenSessionArtifact,
    onSendFeedback: controller.sendThreadFeedback,
  })
  const sessionIui = useThreadDrilldownIntelligentUi({
    projectSlug,
    threadId: thread.id,
    disabled: isRemoteOffline || controller.reopening,
    onAfterSteer: controller.refreshSession,
  })

  const pendingOptimistic = useMemo<Message[]>(() => {
    if (!optimisticSteers.length) return []
    const base = new Set(view.baseMessages.map((m) => m.text.trim()))
    return optimisticSteers.filter((m) => !base.has(m.text.trim()))
  }, [view.baseMessages, optimisticSteers])

  const handleLoadEarlier = useCallback(async () => {
    if (isLiveTerminal) await controller.liveTranscript.loadEarlier()
  }, [isLiveTerminal, controller.liveTranscript])

  const handleSteer = useCallback(async () => {
    const trimmed = steerText.trim()
    if (isRemoteOffline || !trimmed || sending) return
    const targetThreadId = thread.id
    controller.setActionError(null)
    const msg: Message = {
      id: `pending:steer:${Date.now()}`,
      sessionId: thread.terminalAddress,
      role: 'user',
      text: trimmed,
      createdAt: new Date().toISOString(),
    }
    setSteerState((prev) => ({
      threadId: targetThreadId,
      text: '',
      sending: true,
      optimistic: [
        ...(prev.threadId === targetThreadId ? prev.optimistic : []),
        msg,
      ],
    }))
    try {
      await steerProjectThread(projectSlug, targetThreadId, trimmed)
      controller.refreshSession()
    } catch (cause) {
      setSteerState((prev) =>
        prev.threadId === targetThreadId
          ? {
              ...prev,
              text: prev.text || trimmed,
              optimistic: prev.optimistic.filter((m) => m.id !== msg.id),
            }
          : prev,
      )
      controller.setActionError(errorMessage(cause))
    } finally {
      setSteerState((prev) =>
        prev.threadId === targetThreadId ? { ...prev, sending: false } : prev,
      )
    }
  }, [
    controller,
    isRemoteOffline,
    projectSlug,
    sending,
    setSteerState,
    steerText,
    thread.id,
    thread.terminalAddress,
  ])

  const leadingForwarded = useMemo(
    () =>
      view.forwardedPrompt
        ? classifyLeadingThreadForwardedMessage(view.forwardedPrompt)
        : null,
    [view.forwardedPrompt],
  )
  const showReadError = Boolean(
    controller.readError &&
      !(controller.liveTranscript.state?.messages.length ?? 0),
  )
  const hydrating =
    controller.loadingRead ||
    (isLiveTerminal &&
      controller.liveTranscript.loading &&
      view.baseMessages.length === 0)
  const leadingId = view.forwardedPrompt ? view.baseMessages[0]?.id : undefined
  const leadSlots =
    leadingForwarded || todoCard || showReadError ? (
      <div className="flex flex-col gap-3 -mb-2.5">
        {leadingForwarded ? (
          <ProjectForwardedTurn
            key={leadingId ?? 'forwarded'}
            messageId={leadingId}
            item={leadingForwarded}
          />
        ) : null}
        {todoCard}
        {showReadError ? (
          <ProjectErrorAlert
            message={controller.readError}
            className="rounded-[10px]"
            dataAttrs={{ 'data-thread-read-error': thread.id }}
          />
        ) : null}
      </div>
    ) : null

  return (
    <>
      <div
        className="flex flex-1 flex-col min-h-0 [--vela-fade-bg:var(--vela-paper)]"
        data-thread-drilldown-stream="true"
      >
        <IntelligentUiContext.Provider value={sessionIui}>
          <SessionArtifactsContext.Provider
            value={sessionArtifacts.contextValue}
          >
            <HerdrTranscriptBody
              terminal={controller.effectiveTerminal}
              title={thread.title}
              state={view.transcriptState}
              place={`project-thread:${projectSlug}:${thread.id}`}
              compact
              foldLeadingForwardedPrompt={false}
              leadSlots={leadSlots}
              emptyContent={
                showReadError || hydrating ? null : (
                  <p className="m-0 py-6 text-center text-[12.5px] text-subtle">
                    {t('projects.thread.emptyConversation')}
                  </p>
                )
              }
              livePreview={
                isLiveTerminal ? controller.liveTranscript.livePreview : null
              }
              loading={hydrating}
              revalidating={
                isLiveTerminal && controller.liveTranscript.revalidating
              }
              silentSyncSeq={
                isLiveTerminal ? controller.liveTranscript.silentSyncSeq : 0
              }
              optimisticMessages={pendingOptimistic}
              loadingEarlier={
                isLiveTerminal && controller.liveTranscript.loadingEarlier
              }
              loadEarlierError={
                isLiveTerminal
                  ? controller.liveTranscript.loadEarlierError
                  : null
              }
              onLoadEarlier={handleLoadEarlier}
            />
          </SessionArtifactsContext.Provider>
        </IntelligentUiContext.Provider>
      </div>

      {askCardNode}

      <div className={styles.threadComposerWrap}>
        <ThreadComposerStatusBanner
          controller={controller}
          threadId={thread.id}
          disabled={isRemoteOffline || sending}
          error={
            controller.actionError || controller.interactions.interactionError
          }
        />
        <div className={styles.threadComposerBox}>
          <textarea
            rows={1}
            className={styles.threadComposerInput}
            aria-label={t('projects.thread.steerPlaceholder')}
            placeholder={t('projects.thread.steerPlaceholder')}
            value={steerText}
            disabled={isRemoteOffline || sending || controller.reopening}
            data-thread-steer-input={thread.id}
            onChange={(e) => setSteerText(e.target.value)}
            onKeyDown={(e) => {
              if (
                e.key === 'Enter' &&
                !e.shiftKey &&
                !e.nativeEvent.isComposing
              ) {
                e.preventDefault()
                void handleSteer()
              }
            }}
          />
          <button
            type="button"
            className={styles.sendBtn}
            data-ready={steerText.trim().length > 0 ? 'true' : undefined}
            disabled={
              isRemoteOffline ||
              sending ||
              controller.reopening ||
              steerText.trim().length === 0
            }
            aria-label={t('projects.thread.steerSend')}
            title={t('projects.thread.steerSend')}
            data-thread-steer-send={thread.id}
            onClick={() => void handleSteer()}
          >
            <CornerDownLeft size={14} aria-hidden="true" />
          </button>
        </div>
        <div className="flex items-center justify-between px-1 text-[11.5px] text-subtle">
          <span className="inline-flex items-center gap-1.5 min-w-0">
            <AgentIcon engine={thread.engine} size={12} />
            <span className="font-mono text-[11px] truncate">
              {controller.liveTranscript.state?.model ||
                agentDisplayName(thread.engine)}
            </span>
          </span>
          {footerRight}
        </div>
      </div>
    </>
  )
}

/** Unified thread conversation body for right-panel `drawer` and `fullscreen` modal surfaces. */
export function ProjectThreadBody({
  controller,
  thread,
  compact = controller.variant === 'drawer',
  todoSummary = null,
  fullscreenOpen = false,
  onOpenFullscreen,
  onOpenSessionArtifact,
}: {
  controller: ProjectThreadController
  thread: ProjectThreadRef
  compact?: boolean
  todoSummary?: ProjectThreadTodoSummary | null
  fullscreenOpen?: boolean
  onOpenFullscreen?: () => void
  onOpenSessionArtifact?: (
    artifactId: string,
    item?: SessionArtifactItem,
  ) => void
}) {
  const { t } = useI18n()
  const { variant, projectSlug, terminal, herdrSnapshot, isRemoteOffline } =
    controller
  const isDrawer = variant === 'drawer'
  const [steerState, setSteerState] = useState<DrawerSteerState>(() =>
    emptySteer(thread.id),
  )
  const attrPrefix = isDrawer ? 'thread' : 'fullscreen'
  const todoCard =
    isDrawer && todoSummary && todoSummary.total > 0 ? (
      <div
        className={styles.inlineTasksCard}
        data-thread-native-todo={thread.id}
      >
        <NativeTodoList todo={todoSummary} />
      </div>
    ) : undefined

  const askCardNode = (
    <div
      className={
        isDrawer
          ? 'flex-none px-3 pb-2 max-h-[45%] overflow-y-auto empty:hidden'
          : compact
            ? 'flex-none w-full px-3 pb-2 empty:hidden'
            : 'flex-none max-w-[720px] w-full mx-auto px-6 pb-2 empty:hidden'
      }
    >
      <ThreadAskCard
        projectSlug={projectSlug}
        thread={thread}
        terminal={terminal}
        onOpenFullSession={
          isDrawer && onOpenFullscreen
            ? onOpenFullscreen
            : () => controller.setViewMode('session')
        }
        onResolved={isDrawer ? controller.refreshSession : undefined}
      />
    </div>
  )

  const drawerFooterRight =
    isDrawer && onOpenFullscreen ? (
      <button
        type="button"
        className="vela-tactile inline-flex items-center gap-1 h-5 px-1.5 border-0 rounded-[5px] bg-transparent text-muted text-[11px] cursor-default hover:bg-fill-quiet hover:text-ink"
        data-thread-full-session-link={thread.id}
        onClick={onOpenFullscreen}
      >
        <Maximize2 size={11} aria-hidden="true" />
        <span>{t('projects.thread.fullSession')}</span>
      </button>
    ) : undefined

  if (isDrawer && controller.viewMode === 'session') {
    return (
      <>
        <DrawerSessionBody
          controller={controller}
          thread={thread}
          todoCard={todoCard}
          fullscreenOpen={fullscreenOpen}
          askCardNode={askCardNode}
          footerRight={drawerFooterRight}
          steerState={steerState}
          setSteerState={setSteerState}
          onOpenSessionArtifact={onOpenSessionArtifact ?? (() => {})}
        />
        {controller.interactions.rewindDialogNode}
      </>
    )
  }

  const streamNode = (
    <SessionArtifactsContext.Provider
      value={controller.messagesArtifacts.contextValue}
    >
      <ProjectMessageStream
        projectSlug={projectSlug}
        target={thread.id}
        scrollScope={variant}
        messages={controller.feed.messages}
        hasMore={controller.feed.hasMore}
        loading={controller.feed.loading}
        loadingEarlier={controller.feed.loadingEarlier}
        loaded={controller.feed.loaded}
        error={controller.feed.error}
        compact={compact}
        quotedRoot={controller.quotedRoot}
        terminalAddress={terminal?.address ?? thread.terminalAddress}
        composerDraftKey={
          isRemoteOffline || controller.reopening
            ? undefined
            : `${projectSlug}:${thread.id}`
        }
        leadSlot={todoCard}
        isWorking={controller.isThreadWorking}
        onLoadEarlier={controller.loadEarlierMessages}
        onSendFollowUp={
          isRemoteOffline ? undefined : controller.interactions.handleSend
        }
        getHumanMessageActions={controller.interactions.getHumanMessageActions}
      />
    </SessionArtifactsContext.Provider>
  )

  return (
    <>
      {isDrawer ? (
        <div
          className="flex flex-1 flex-col min-h-0 bg-paper [--vela-fade-bg:var(--vela-paper)]"
          data-thread-drilldown-stream="true"
        >
          {streamNode}
        </div>
      ) : (
        streamNode
      )}

      {askCardNode}

      <ProjectMessageComposer
        key={`${attrPrefix}:${thread.id}`}
        draftKey={`${projectSlug}:${thread.id}`}
        target={thread.id}
        messages={controller.feed.messages}
        turnStatus={controller.turnStatus}
        herdrSnapshot={herdrSnapshot}
        placeholder={t('projects.v3.messages.sendPlaceholderThread')}
        sendAria={t('projects.v3.messages.sendAria')}
        disabled={isRemoteOffline || controller.reopening}
        compact={compact}
        terminal={terminal}
        boundTranscript={controller.boundTranscript}
        fallbackEngine={thread.engine}
        typeFocusContainerRef={isDrawer ? undefined : controller.containerRef}
        inputDataAttr={`${attrPrefix}:${thread.id}`}
        sendDataAttr={`${attrPrefix}:${thread.id}`}
        statusSlot={
          <ThreadComposerStatusBanner
            controller={controller}
            threadId={thread.id}
            disabled={isRemoteOffline}
            error={
              isDrawer
                ? controller.actionError ||
                  controller.interactions.interactionError
                : controller.interactions.interactionError
            }
          />
        }
        toolbarExtraRight={drawerFooterRight}
        onOpenSession={() => controller.setViewMode('session')}
        {...controller.interactions.composerProps}
      />

      {controller.interactions.rewindDialogNode}
    </>
  )
}
