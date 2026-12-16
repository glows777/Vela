import { ArrowLeft, GitBranch, History, Info } from 'lucide-react'
import { type ReactNode, useCallback, useEffect, useRef, useState } from 'react'
import type { LocalProject, Message, Session } from '../../shared/bridge.ts'
import type {
  PreviousMainBranch,
  PreviousMainConversation,
} from '../../shared/main-session.ts'
import { MessageView } from '../components/message.tsx'
import { errorMessage } from '../errors.ts'
import { formatFullTime, formatShortTime } from '../format.ts'
import { openDesktopFolder } from '../owner-api.ts'
import { groupNativeReplies } from '../session/native-replies.ts'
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

const READ_ONLY_BANNER =
  'Read-only previous Main conversation · not part of the current model context'
const LARK_FRESH_STATUS =
  'Main session: new conversation — next group message starts the model context'
const LARK_PREVIOUS_DESCRIPTION =
  'Previous Main conversations (model transcript) — read-only; the group timeline is unchanged and these turns are not sent to the model.'
const RECORDED_TIP_LABEL = 'Last active when this conversation was replaced'
const OTHER_BRANCH_LABEL = 'Viewing another branch from this conversation'
const OTHER_BRANCHES_HEADING = 'Other branches in this conversation'
const UNRECORDED_TIP_BANNER =
  'Active tip was not recorded for this older conversation; showing all branches, not an exact reconstruction of what was active.'

function restartCountsNote(notice?: MainRestartNotice): string | undefined {
  if (!notice) return undefined
  const parts: string[] = []
  if (notice.droppedInboxCount > 0) {
    parts.push(
      `${notice.droppedInboxCount} confirmed queued ${notice.droppedInboxCount === 1 ? 'input was' : 'inputs were'} dropped.`,
    )
  }
  if (notice.heldInboxCount > 0) {
    parts.push(
      `${notice.heldInboxCount} ${notice.heldInboxCount === 1 ? 'input' : 'inputs'} received after confirmation ${notice.heldInboxCount === 1 ? 'was' : 'were'} held for the new Main session.`,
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
  const formatted = resetAt ? formatFullTime(resetAt) : undefined
  const countsNote = restartCountsNote(notice)
  return (
    <section
      aria-label="New Main conversation"
      className="mx-auto my-4 flex w-full max-w-[var(--vela-chat-max)] flex-col gap-2 rounded-paper border border-paper-edge bg-group p-4"
    >
      <p className="m-0 text-[length:var(--vela-text-sm)] font-medium text-ink">
        {formatted
          ? `New Main conversation started ${formatted}. Previous conversation is kept in read-only history.`
          : 'New Main conversation started. Previous conversation is kept in read-only history.'}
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
            Previous Main conversations ({previousCount})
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
): ReactNode {
  if (loc.environment === 'local' && loc.cwd === projectLoc.cwd)
    return undefined
  return loc.environment === 'local' ? (
    <>
      Runs in <code>{shortPath(loc.cwd, homeDir)}</code> on this computer.
    </>
  ) : (
    <>
      Runs in <code>{loc.cwd}</code> ({loc.environment}).
    </>
  )
}

export function LarkMainStatusBar({
  controller,
}: {
  controller?: MainSessionController
}) {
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
  const countsNote = restartCountsNote(notice)
  return (
    <div
      role="status"
      className="mx-auto flex w-full max-w-[var(--vela-chat-max)] flex-col gap-0.5 border-b-[0.5px] border-b-hairline px-6 py-2 text-[length:var(--vela-text-xs)] text-muted"
    >
      <span className="font-medium text-ink">{LARK_FRESH_STATUS}</span>
      {countsNote ? <span>{countsNote}</span> : null}
    </div>
  )
}

function branchLabel(branch: PreviousMainBranch, index: number): string {
  if (branch.label?.trim()) return branch.label.trim()
  if (branch.preview.trim()) return branch.preview.trim()
  return `Branch ${index + 1}`
}

export function PreviousMainHistoryView({
  controller,
}: {
  controller: MainSessionController
}) {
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
      aria-label="Previous Main conversations"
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
            <span>{READ_ONLY_BANNER}</span>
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
                All previous ({conversations.length})
              </Button>
            ) : null}
            <Button
              type="button"
              variant="secondary"
              size="sm"
              onClick={closeHistory}
            >
              <ArrowLeft size={13} aria-hidden="true" />
              Back to active Main session
            </Button>
          </div>
        </div>
        {isLark ? (
          <p className="mx-auto m-0 w-full max-w-[var(--vela-chat-max)] text-[length:var(--vela-text-xs)] text-muted">
            {LARK_PREVIOUS_DESCRIPTION}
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
                No previous Main conversations are stored for this project.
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
                          {conv.preview || 'Untitled Main conversation'}
                        </span>
                        <span className="text-[length:var(--vela-text-xs)] text-muted">
                          {conv.messageCount}{' '}
                          {conv.messageCount === 1 ? 'message' : 'messages'}
                          {conv.branches.length > 1
                            ? ` · ${conv.branches.length} branches`
                            : ''}
                          {!conv.hasRecordedTip
                            ? ' · Active tip unrecorded'
                            : ''}
                        </span>
                      </div>
                      <span className="flex-none text-[length:var(--vela-text-xs)] text-subtle tabular-nums">
                        {formatFullTime(conv.resetAt ?? conv.lastAt) ??
                          formatShortTime(conv.resetAt ?? conv.lastAt)}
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
                    {UNRECORDED_TIP_BANNER}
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
                          {branchLabel(branch, index)}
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
                        ? RECORDED_TIP_LABEL
                        : OTHER_BRANCH_LABEL}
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
                        Show replaced branch
                      </Button>
                    ) : null}
                  </div>
                  {otherBranches.length > 0 ? (
                    <div className="flex flex-col gap-1.5 border-t-[0.5px] border-t-hairline pt-2">
                      <span className="text-[length:var(--vela-text-xs)] font-medium text-muted">
                        {OTHER_BRANCHES_HEADING}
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
                              {branchLabel(branch, index)}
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
                  Loading previous conversation…
                </p>
              ) : selectedTipId === null ? (
                <p className="m-0 text-[length:var(--vela-text-sm)] text-muted">
                  Select a branch above to view its read-only transcript.
                </p>
              ) : messages.length === 0 ? (
                <p className="m-0 text-[length:var(--vela-text-sm)] text-muted">
                  No visible messages were recorded on this branch.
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
                        Load more messages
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
  return (
    <section className={className} aria-label="Project threads">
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
  return (
    <div className={styles.page}>
      <div className={styles.center}>
        {header}
        <main className={styles.centerBody} aria-busy="true">
          <p className={styles.empty}>Loading messages…</p>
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
