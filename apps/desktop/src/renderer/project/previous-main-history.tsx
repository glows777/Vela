import { ArrowLeft, GitBranch, History, Info } from 'lucide-react'
import { type ReactNode, useCallback, useEffect, useRef, useState } from 'react'
import type { LocalProject, Message, Session } from '../../shared/bridge.ts'
import type { I18nFormatters, TranslateFn } from '../../shared/i18n/index.ts'
import type {
  PreviousMainBranch,
  PreviousMainConversation,
} from '../../shared/main-session.ts'
import { MessageView } from '../components/message.tsx'
import { errorMessage } from '../errors.ts'
import { useI18n } from '../i18n.tsx'
import { openDesktopFolder } from '../owner-api.ts'
import { groupNativeReplies } from '../session/native-replies.ts'
import { renderRichText, richToken } from '../settings/rich-text.tsx'
import {
  reportPageError,
  sendInNewLocalSession,
  sendInSession,
} from '../store.ts'
import { Button } from '../ui/button.tsx'
import { vela } from '../vela.ts'
import { ProjectReadyCard } from './project-ready-card.tsx'
import { SessionCard } from './session-card.tsx'
import type {
  MainRestartNotice,
  MainSessionController,
} from './use-main-session.ts'

function formatLocalizedDateTime(
  iso: string | null | undefined,
  fmt: I18nFormatters,
): string | undefined {
  if (!iso) return undefined
  const text = fmt.dateTime(iso, {
    year: 'numeric',
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  })
  return text || undefined
}

function restartCountsNote(
  t: TranslateFn,
  notice?: MainRestartNotice,
): string | undefined {
  if (!notice) return undefined
  const parts: string[] = []
  if (notice.droppedInboxCount > 0) {
    parts.push(
      t('projects.mainHistory.droppedInputs', {
        count: notice.droppedInboxCount,
      }),
    )
  }
  if (notice.heldInboxCount > 0) {
    parts.push(
      t('projects.mainHistory.heldInputs', { count: notice.heldInboxCount }),
    )
  }
  return parts.length > 0 ? parts.join(' ') : undefined
}

function LocalMainBoundaryCard({
  resetAt,
  previousCount,
  notice,
  onOpenPrevious,
}: {
  resetAt: string | null
  previousCount: number
  notice?: MainRestartNotice
  onOpenPrevious: () => void
}) {
  const { t, fmt } = useI18n()
  const formatted = formatLocalizedDateTime(resetAt, fmt)
  const countsNote = restartCountsNote(t, notice)
  return (
    <section
      aria-label={t('projects.mainHistory.newConversationAria')}
      className="mx-auto my-4 flex w-full max-w-[var(--vela-chat-max)] flex-col gap-2 rounded-paper border border-paper-edge bg-group p-4"
    >
      <p className="m-0 text-[length:var(--vela-text-sm)] font-medium text-ink">
        {formatted
          ? t('projects.mainHistory.localBoundaryAt', { time: formatted })
          : t('projects.mainHistory.localBoundary')}
      </p>
      {countsNote ? (
        <p className="m-0 text-[length:var(--vela-text-xs)] text-muted">
          {countsNote}
        </p>
      ) : null}
      {previousCount > 0 ? (
        <div className="pt-1">
          <Button
            type="button"
            variant="secondary"
            size="sm"
            onClick={onOpenPrevious}
          >
            <History size={13} aria-hidden="true" />
            {t('projects.mainHistory.previousButton', { count: previousCount })}
          </Button>
        </div>
      ) : null}
    </section>
  )
}

export function localMainSlots(
  controller: MainSessionController | undefined,
  readyCard: ReactNode,
  inlineThreadCards: ReactNode,
): { emptyState: ReactNode; afterMessages: ReactNode } {
  const hasThreads = Boolean(inlineThreadCards)
  const hasActiveMessages = controller?.hasActiveMessages === true
  const list = controller?.list
  const notice = controller?.lastRestart
  const previousCount = list?.conversations.length ?? 0
  const showBoundary = Boolean(
    controller &&
      !hasActiveMessages &&
      ((list?.isActiveEmpty &&
        (previousCount > 0 || list.latestResetAt !== null)) ||
        notice !== undefined),
  )
  if (!showBoundary || !controller) {
    return {
      emptyState: hasThreads ? undefined : readyCard,
      afterMessages: inlineThreadCards,
    }
  }
  const card = (
    <LocalMainBoundaryCard
      resetAt={notice?.resetAt ?? list?.latestResetAt ?? null}
      previousCount={previousCount}
      notice={notice}
      onOpenPrevious={controller.openHistory}
    />
  )
  if (!hasThreads) {
    return { emptyState: card, afterMessages: undefined }
  }
  return {
    emptyState: undefined,
    afterMessages: (
      <>
        {card}
        {inlineThreadCards}
      </>
    ),
  }
}

export function formatProjectLocationHint(
  loc: { environment: string; cwd: string },
  projectLoc: { environment: string; cwd: string },
  homeDir: string | undefined,
  shortPath: (path: string, home?: string) => string,
  t: TranslateFn,
): ReactNode {
  if (loc.environment === 'local' && loc.cwd === projectLoc.cwd)
    return undefined
  return loc.environment === 'local'
    ? renderRichText(
        t('projects.mainHistory.runsInLocal', { path: richToken('path') }),
        { path: <code>{shortPath(loc.cwd, homeDir)}</code> },
      )
    : renderRichText(
        t('projects.mainHistory.runsInEnv', {
          path: richToken('path'),
          environment: loc.environment,
        }),
        { path: <code>{loc.cwd}</code> },
      )
}

export function LarkMainStatusBar({
  controller,
}: {
  controller?: MainSessionController
}) {
  const { t } = useI18n()
  const list = controller?.list
  const notice = controller?.lastRestart
  const previousCount = list?.conversations.length ?? 0
  const showFresh = Boolean(
    controller &&
      ((list?.isActiveEmpty &&
        (previousCount > 0 || list.latestResetAt !== null)) ||
        notice !== undefined),
  )
  if (!showFresh) return null
  const countsNote = restartCountsNote(t, notice)
  return (
    <div
      role="status"
      className="mx-auto flex w-full max-w-[var(--vela-chat-max)] flex-col gap-0.5 border-b-[0.5px] border-b-hairline px-6 py-2 text-[length:var(--vela-text-xs)] text-muted"
    >
      <span className="font-medium text-ink">
        {t('projects.mainHistory.larkFreshStatus')}
      </span>
      {countsNote ? <span>{countsNote}</span> : null}
    </div>
  )
}

function branchLabel(
  branch: PreviousMainBranch,
  index: number,
  t: TranslateFn,
): string {
  if (branch.label?.trim()) return branch.label.trim()
  if (branch.preview.trim()) return branch.preview.trim()
  return t('projects.mainHistory.branchFallback', { index: index + 1 })
}

export function PreviousMainHistoryView({
  controller,
}: {
  controller: MainSessionController
}) {
  const { t, fmt } = useI18n()
  const { project, sessionId, list, closeHistory, reloadList } = controller
  const isLark = project.channel === 'lark'
  const conversations = list?.conversations ?? []

  const [selectedRootId, setSelectedRootId] = useState<string | null>(null)
  const [selectedTipId, setSelectedTipId] = useState<string | null>(null)
  const [messages, setMessages] = useState<Message[]>([])
  const [nextCursor, setNextCursor] = useState<string | undefined>()
  const [branches, setBranches] = useState<PreviousMainBranch[]>([])
  const [hasRecordedTip, setHasRecordedTip] = useState(false)
  const [loading, setLoading] = useState(false)
  const [loadingMore, setLoadingMore] = useState(false)
  const [error, setError] = useState('')
  const [listError, setListError] = useState('')
  const readSeqRef = useRef(0)
  const mountedRef = useRef(true)
  const selectedRootRef = useRef<string | null>(null)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  useEffect(() => {
    setListError('')
    void reloadList().catch((cause) => {
      if (mountedRef.current) setListError(errorMessage(cause))
    })
  }, [reloadList])

  const loadConversation = useCallback(
    async (rootId: string, tipId?: string) => {
      const seq = ++readSeqRef.current
      const rootChanged = selectedRootRef.current !== rootId
      selectedRootRef.current = rootId
      setSelectedRootId(rootId)
      setSelectedTipId(tipId ?? null)
      if (rootChanged) {
        setBranches([])
        setHasRecordedTip(false)
      }
      setMessages([])
      setNextCursor(undefined)
      setError('')
      setLoadingMore(false)
      setLoading(true)
      try {
        const page = await vela.readPreviousMainConversation({
          sessionId,
          rootId,
          ...(tipId !== undefined ? { tipId } : {}),
        })
        if (readSeqRef.current !== seq) return
        setSelectedTipId(page.tipId)
        setBranches(page.branches)
        setHasRecordedTip(page.hasRecordedTip)
        setMessages(page.messages)
        setNextCursor(page.nextCursor)
      } catch (cause) {
        if (readSeqRef.current !== seq) return
        setError(errorMessage(cause))
      } finally {
        if (readSeqRef.current === seq) setLoading(false)
      }
    },
    [sessionId],
  )

  const handleLoadMore = async () => {
    if (!selectedRootId || !selectedTipId || !nextCursor || loadingMore) return
    const seq = ++readSeqRef.current
    setLoadingMore(true)
    setError('')
    try {
      const page = await vela.readPreviousMainConversation({
        sessionId,
        rootId: selectedRootId,
        tipId: selectedTipId,
        cursor: nextCursor,
      })
      if (readSeqRef.current !== seq) return
      setMessages((prev) => [...prev, ...page.messages])
      setNextCursor(page.nextCursor)
    } catch (cause) {
      if (readSeqRef.current !== seq) return
      setError(errorMessage(cause))
    } finally {
      if (readSeqRef.current === seq) setLoadingMore(false)
    }
  }

  const selectedSummary: PreviousMainConversation | undefined = selectedRootId
    ? conversations.find((c) => c.rootId === selectedRootId)
    : undefined
  const activeBranches =
    branches.length > 0 ? branches : (selectedSummary?.branches ?? [])
  const recordedBranch = activeBranches.find((b) => b.isRecordedTip)
  const otherBranches = hasRecordedTip
    ? activeBranches.filter((b) => !b.isRecordedTip)
    : activeBranches

  return (
    <section
      aria-label={t('projects.mainHistory.previousSectionAria')}
      className="flex min-h-0 min-w-0 flex-1 flex-col bg-canvas"
    >
      <div className="flex flex-none flex-col gap-1.5 border-b border-b-line bg-group px-6 py-2.5">
        <div className="mx-auto flex w-full max-w-[var(--vela-chat-max)] flex-wrap items-center justify-between gap-2">
          <div className="flex min-w-0 items-center gap-2 text-[length:var(--vela-text-xs)] font-medium text-ink">
            <Info
              size={14}
              className="flex-none text-muted"
              aria-hidden="true"
            />
            <span>{t('projects.mainHistory.readOnlyBanner')}</span>
          </div>
          <div className="flex flex-none items-center gap-2">
            {selectedRootId && conversations.length > 1 ? (
              <Button
                type="button"
                variant="ghost"
                size="sm"
                onClick={() => {
                  readSeqRef.current += 1
                  selectedRootRef.current = null
                  setSelectedRootId(null)
                  setSelectedTipId(null)
                  setBranches([])
                  setHasRecordedTip(false)
                  setMessages([])
                  setNextCursor(undefined)
                  setLoading(false)
                  setLoadingMore(false)
                  setError('')
                }}
              >
                {t('projects.mainHistory.allPrevious', {
                  count: conversations.length,
                })}
              </Button>
            ) : null}
            <Button
              type="button"
              variant="secondary"
              size="sm"
              onClick={closeHistory}
            >
              <ArrowLeft size={13} aria-hidden="true" />
              {t('projects.mainHistory.backToActive')}
            </Button>
          </div>
        </div>
        {isLark ? (
          <p className="mx-auto m-0 w-full max-w-[var(--vela-chat-max)] text-[length:var(--vela-text-xs)] text-muted">
            {t('projects.mainHistory.larkPreviousDesc')}
          </p>
        ) : null}
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto px-6 py-4">
        <div className="mx-auto flex w-full max-w-[var(--vela-chat-max)] flex-col gap-4">
          {listError ? (
            <p
              role="alert"
              className="m-0 rounded-control bg-accent-soft px-3 py-2 text-[length:var(--vela-text-xs)] text-accent-ink"
            >
              {listError}
            </p>
          ) : null}

          {!selectedRootId ? (
            conversations.length === 0 ? (
              <p className="m-0 text-[length:var(--vela-text-sm)] text-muted">
                {t('projects.mainHistory.emptyList')}
              </p>
            ) : (
              <ul className="m-0 flex list-none flex-col overflow-hidden rounded-paper border border-paper-edge bg-group p-0">
                {conversations.map((conv) => (
                  <li
                    key={conv.rootId}
                    className="border-t-[0.5px] border-t-hairline first:border-t-0"
                  >
                    <button
                      type="button"
                      className="flex w-full items-start justify-between gap-3 border-0 bg-transparent px-4 py-3 text-left text-ink transition-[background-color] duration-fast ease-vela-out hover:bg-sidebar-hover active:bg-sidebar-selected"
                      onClick={() => void loadConversation(conv.rootId)}
                    >
                      <div className="flex min-w-0 flex-col gap-1">
                        <span className="truncate text-[length:var(--vela-text-sm)] font-medium text-ink">
                          {conv.preview ||
                            t('projects.mainHistory.untitledConversation')}
                        </span>
                        <span className="text-[length:var(--vela-text-xs)] text-muted">
                          {t('projects.mainHistory.messagesCount', {
                            count: conv.messageCount,
                          })}
                          {conv.branches.length > 1
                            ? ` · ${t('projects.mainHistory.branchesCount', {
                                count: conv.branches.length,
                              })}`
                            : ''}
                          {!conv.hasRecordedTip
                            ? ` · ${t('projects.mainHistory.tipUnrecorded')}`
                            : ''}
                        </span>
                      </div>
                      <span className="flex-none text-[length:var(--vela-text-xs)] text-subtle tabular-nums">
                        {formatLocalizedDateTime(
                          conv.resetAt ?? conv.lastAt,
                          fmt,
                        ) ?? fmt.shortDate(conv.resetAt ?? conv.lastAt)}
                      </span>
                    </button>
                  </li>
                ))}
              </ul>
            )
          ) : (
            <>
              {!loading && !hasRecordedTip ? (
                <div
                  role="status"
                  className="flex flex-col gap-2.5 rounded-inner border border-paper-edge bg-group p-3.5"
                >
                  <p className="m-0 text-[length:var(--vela-text-xs)] font-medium text-ink">
                    {t('projects.mainHistory.unrecordedTipBanner')}
                  </p>
                  <div className="flex flex-wrap gap-2">
                    {otherBranches.map((branch, index) => (
                      <Button
                        key={branch.tipId}
                        type="button"
                        variant={
                          selectedTipId === branch.tipId
                            ? 'primary'
                            : 'secondary'
                        }
                        size="sm"
                        aria-pressed={selectedTipId === branch.tipId}
                        onClick={() =>
                          void loadConversation(selectedRootId, branch.tipId)
                        }
                      >
                        <GitBranch size={12} aria-hidden="true" />
                        <span className="max-w-[260px] truncate">
                          {branchLabel(branch, index, t)}
                        </span>
                        <span className="text-[11px] opacity-75 tabular-nums">
                          ({branch.messageCount})
                        </span>
                      </Button>
                    ))}
                  </div>
                </div>
              ) : null}

              {!loading && hasRecordedTip && recordedBranch ? (
                <div className="flex flex-col gap-2 rounded-inner border border-paper-edge bg-group p-3">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="inline-flex items-center gap-1.5 text-[length:var(--vela-text-xs)] font-semibold text-ink">
                      <GitBranch size={12} aria-hidden="true" />
                      {selectedTipId === recordedBranch.tipId
                        ? t('projects.mainHistory.recordedTipLabel')
                        : t('projects.mainHistory.otherBranchLabel')}
                    </span>
                    {selectedTipId !== recordedBranch.tipId ? (
                      <Button
                        type="button"
                        variant="secondary"
                        size="sm"
                        onClick={() =>
                          void loadConversation(
                            selectedRootId,
                            recordedBranch.tipId,
                          )
                        }
                      >
                        {t('projects.mainHistory.showReplacedBranch')}
                      </Button>
                    ) : null}
                  </div>
                  {otherBranches.length > 0 ? (
                    <div className="flex flex-col gap-1.5 border-t-[0.5px] border-t-hairline pt-2">
                      <span className="text-[length:var(--vela-text-xs)] font-medium text-muted">
                        {t('projects.mainHistory.otherBranchesHeading')}
                      </span>
                      <div className="flex flex-wrap gap-1.5">
                        {otherBranches.map((branch, index) => (
                          <Button
                            key={branch.tipId}
                            type="button"
                            variant={
                              selectedTipId === branch.tipId
                                ? 'primary'
                                : 'secondary'
                            }
                            size="sm"
                            aria-pressed={selectedTipId === branch.tipId}
                            onClick={() =>
                              void loadConversation(
                                selectedRootId,
                                branch.tipId,
                              )
                            }
                          >
                            <GitBranch size={12} aria-hidden="true" />
                            <span className="max-w-[240px] truncate">
                              {branchLabel(branch, index, t)}
                            </span>
                            <span className="text-[11px] opacity-75 tabular-nums">
                              ({branch.messageCount})
                            </span>
                          </Button>
                        ))}
                      </div>
                    </div>
                  ) : null}
                </div>
              ) : null}

              {error ? (
                <p
                  role="alert"
                  className="m-0 rounded-control bg-accent-soft px-3 py-2 text-[length:var(--vela-text-xs)] text-accent-ink"
                >
                  {error}
                </p>
              ) : null}

              {loading ? (
                <p className="m-0 text-[length:var(--vela-text-sm)] text-muted">
                  {t('projects.mainHistory.loadingConversation')}
                </p>
              ) : selectedTipId === null ? (
                <p className="m-0 text-[length:var(--vela-text-sm)] text-muted">
                  {t('projects.mainHistory.selectBranch')}
                </p>
              ) : messages.length === 0 ? (
                <p className="m-0 text-[length:var(--vela-text-sm)] text-muted">
                  {t('projects.mainHistory.emptyMessages')}
                </p>
              ) : (
                <div className="flex flex-col gap-3">
                  {groupNativeReplies(messages).map((message) => (
                    <MessageView
                      key={message.id}
                      message={message}
                      group={isLark}
                      hideActions
                    />
                  ))}
                  {nextCursor ? (
                    <div className="flex justify-center pt-2">
                      <Button
                        type="button"
                        variant="secondary"
                        size="sm"
                        loading={loadingMore}
                        onClick={() => void handleLoadMore()}
                      >
                        {t('projects.mainHistory.loadMore')}
                      </Button>
                    </div>
                  ) : null}
                </div>
              )}
            </>
          )}
        </div>
      </div>
    </section>
  )
}

export function LocalThreadCards({
  threads,
  activeSessionId,
  className,
  onOpen,
}: {
  threads: readonly Session[]
  activeSessionId?: string
  className: string
  onOpen: (sessionId: string) => void
}) {
  const { t } = useI18n()
  return (
    <section
      className={className}
      aria-label={t('projects.mainHistory.threadsAria')}
    >
      {threads.map((thread) => (
        <SessionCard
          key={thread.sessionId}
          session={thread}
          kind="thread"
          active={thread.sessionId === activeSessionId}
          onOpen={() => onOpen(thread.sessionId)}
        />
      ))}
    </section>
  )
}

export function ProjectLoadingPage({
  header,
  styles,
}: {
  header?: ReactNode
  styles: { page: string; center: string; centerBody: string; empty: string }
}) {
  const { t } = useI18n()
  return (
    <div className={styles.page}>
      <div className={styles.center}>
        {header}
        <main className={styles.centerBody} aria-busy="true">
          <p className={styles.empty}>{t('projects.loading.messages')}</p>
        </main>
      </div>
    </div>
  )
}

export function LocalProjectReadyCard({
  project,
  hubSession,
  onOpenThread,
}: {
  project: LocalProject
  hubSession?: Session
  onOpenThread: (sessionId: string) => void
}) {
  return (
    <ProjectReadyCard
      project={project}
      onPickStarter={(prompt) => {
        const send = hubSession
          ? sendInSession(project, hubSession, prompt, (msg) =>
              reportPageError(`project:${project.id}`, msg),
            )
          : sendInNewLocalSession(project.id, prompt, onOpenThread)
        void send.catch((cause) =>
          reportPageError(`project:${project.id}`, cause),
        )
      }}
      onOpenFolder={(target) => {
        void openDesktopFolder(project.cwd, target).catch((cause) =>
          reportPageError(`project:${project.id}`, cause),
        )
      }}
    />
  )
}
