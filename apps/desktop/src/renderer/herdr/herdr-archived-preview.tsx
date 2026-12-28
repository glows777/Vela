/**
 * `Archived chats` collapsible sidebar shelf and full-stage read-only
 * transcript preview (`HerdrArchivedPreview`) with one-click `Reopen` and
 * `Forget`, `⌘F` find-in-chat, and `Load earlier` without spawning a CLI.
 */

import {
  Archive,
  ArchiveRestore,
  ChevronRight,
  Loader2,
  MessageSquareDashed,
  PanelLeftOpen,
  RotateCcw,
  Search,
  Trash2,
  X,
} from 'lucide-react'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { Message } from '../../shared/bridge.ts'
import type {
  HerdrArchivedChat,
  HerdrTerminal,
  HerdrTranscriptState,
} from '../../shared/herdr.ts'
import { AgentIcon, agentDisplayName } from '../components/agent-icon.tsx'
import { useConversationFind } from '../components/conversation-stage.tsx'
import { SessionFindBar } from '../components/session-find.tsx'
import { errorMessage } from '../errors.ts'
import { styles as sidebarStyles } from '../frame/sidebar-styles.ts'
import { FIND_IN_SESSION_EVENT } from '../frame/use-app-shortcuts.ts'
import { useI18n } from '../i18n.tsx'
import { Button } from '../ui/button.tsx'
import { cn } from '../ui/cn.ts'
import { Collapsible } from '../ui/collapsible.tsx'
import { NavPill } from '../ui/nav-pill.tsx'
import { chatStyles } from './herdr-chat-styles.ts'
import { formatHerdrRelativeTime } from './herdr-sidebar-sort.ts'
import { getHerdrBridge } from './herdr-store.ts'
import {
  extractHerdrSubagents,
  HerdrSubagentPill,
} from './herdr-subagent-pill.tsx'
import { HerdrTranscriptBody } from './herdr-transcript.tsx'
import { agentSidebarStyles as styles } from './sidebar-agents-styles.ts'
import { formatHerdrCwd } from './view-helpers.ts'

const ARCHIVED_PILL_ID = 'sidebar-nav-pill'
const ARCHIVED_SHELF_KEY = 'vela:herdr-archived-shelf-open'

function loadShelfOpen(): boolean {
  try {
    return localStorage.getItem(ARCHIVED_SHELF_KEY) === '1'
  } catch {
    return false
  }
}

function makePreviewTerminal(chat: HerdrArchivedChat): HerdrTerminal {
  return {
    address: `archived:${chat.id}`,
    machine: chat.machine,
    engine: chat.engine,
    name: null,
    title: chat.title,
    labels: {},
    argv: [chat.engine],
    cwd: chat.cwd,
    state: 'finished',
    created_ms: chat.archivedAt,
    finished_ms: chat.archivedAt,
    pid: null,
    parent: null,
    cols: 120,
    rows: 40,
    keep: true,
    reason: 'archived',
    exit_code: 0,
    signal: null,
    turn: 0,
    reported: false,
    status: null,
    status_ms: chat.archivedAt,
    records: {},
    foreground: null,
    first_message: null,
    template: null,
    identity: `archived:${chat.id}`,
  }
}

export function HerdrArchivedShelf({
  archivedChats,
  current,
  onPreview,
  onReopened,
  onForgotten,
  onError,
}: {
  archivedChats: readonly HerdrArchivedChat[]
  current: string
  onPreview: (archiveId: string) => void
  onReopened: (terminal: HerdrTerminal, reused: boolean) => void
  onForgotten?: (archiveId: string) => void
  onError: (message: string) => void
}) {
  const { t } = useI18n()
  const [open, setOpen] = useState(loadShelfOpen)
  const [busyId, setBusyId] = useState<string | null>(null)
  const [optimisticHidden, setOptimisticHidden] = useState<Set<string>>(
    () => new Set(),
  )

  const visible = useMemo(
    () => archivedChats.filter((chat) => !optimisticHidden.has(chat.id)),
    [archivedChats, optimisticHidden],
  )

  useEffect(() => {
    if (
      current.startsWith('archived:') &&
      visible.some((chat) => current === `archived:${chat.id}`)
    ) {
      setOpen(true)
    }
  }, [current, visible])

  if (visible.length === 0) return null

  const toggle = () => {
    setOpen((prev) => {
      const next = !prev
      try {
        localStorage.setItem(ARCHIVED_SHELF_KEY, next ? '1' : '0')
      } catch {}
      return next
    })
  }

  const handleReopen = async (chat: HerdrArchivedChat) => {
    const bridge = getHerdrBridge()
    if (!bridge?.reopenArchivedChat || busyId) return
    setBusyId(chat.id)
    try {
      const result = await bridge.reopenArchivedChat(chat.id)
      if (result.resumed) {
        onReopened(result.terminal, result.reused)
      } else {
        onError(t('herdr.archive.reopenFailed'))
      }
    } catch (cause) {
      onError(errorMessage(cause))
    } finally {
      setBusyId(null)
    }
  }

  const handleForget = async (chat: HerdrArchivedChat) => {
    const bridge = getHerdrBridge()
    if (!bridge?.forgetArchivedChat || busyId) return
    setBusyId(chat.id)
    setOptimisticHidden((prev) => new Set(prev).add(chat.id))
    try {
      await bridge.forgetArchivedChat(chat.id)
      onForgotten?.(chat.id)
    } catch (cause) {
      setOptimisticHidden((prev) => {
        const next = new Set(prev)
        next.delete(chat.id)
        return next
      })
      onError(errorMessage(cause))
    } finally {
      setBusyId(null)
    }
  }

  const now = Date.now()

  return (
    <div className={styles.groupSection} data-herdr-archived-shelf="true">
      <button
        type="button"
        className={styles.bucketBtn}
        aria-expanded={open}
        data-herdr-archived-toggle="true"
        onClick={toggle}
      >
        <ChevronRight
          size={12}
          className={styles.chevron}
          data-open={open}
          aria-hidden="true"
        />
        <Archive
          size={12}
          className="flex-none text-subtle"
          aria-hidden="true"
        />
        <span>{t('herdr.archive.shelfTitle')}</span>
        <span className={styles.bucketCount}>{visible.length}</span>
      </button>
      <Collapsible
        open={open}
        className={styles.collapsible}
        innerClassName={styles.collapsibleInner}
      >
        <ul className={styles.treeList}>
          {visible.map((chat) => {
            const isCurrent = current === `archived:${chat.id}`
            const busy = busyId === chat.id
            const rel = formatHerdrRelativeTime(chat.archivedAt, now, t)
            return (
              <li
                key={chat.id}
                className={styles.rowItem}
                data-herdr-archived-item={chat.id}
              >
                <button
                  type="button"
                  className={cn(styles.agentRow, styles.agentRowHasActions)}
                  aria-current={isCurrent ? 'page' : undefined}
                  title={`${chat.title} · ${rel}`}
                  onClick={() => onPreview(chat.id)}
                >
                  {isCurrent ? (
                    <NavPill
                      layoutId={ARCHIVED_PILL_ID}
                      dependency={current}
                      className={sidebarStyles.navPill}
                    />
                  ) : null}
                  <AgentIcon
                    engine={chat.engine}
                    size={13}
                    inactiveMuted
                    className={styles.engineIcon}
                  />
                  <span className={styles.agentTitle}>{chat.title}</span>
                  <span
                    className={cn(
                      styles.trailingSlot,
                      styles.trailingHideOnHover,
                    )}
                  >
                    <span className={styles.statusMeta}>{rel}</span>
                  </span>
                </button>
                <span className={styles.rowHoverActions}>
                  {chat.canReopen ? (
                    <button
                      type="button"
                      className={styles.rowHoverActionBtn}
                      disabled={busy}
                      aria-label={t('herdr.archive.reopen')}
                      title={t('herdr.archive.reopen')}
                      data-archived-action="reopen"
                      onClick={(event) => {
                        event.stopPropagation()
                        void handleReopen(chat)
                      }}
                    >
                      <ArchiveRestore size={12} aria-hidden="true" />
                    </button>
                  ) : null}
                  <button
                    type="button"
                    className={cn(
                      styles.rowHoverActionBtn,
                      styles.rowHoverActionDanger,
                    )}
                    disabled={busy}
                    aria-label={t('herdr.archive.forget')}
                    title={t('herdr.archive.forget')}
                    data-archived-action="forget"
                    onClick={(event) => {
                      event.stopPropagation()
                      void handleForget(chat)
                    }}
                  >
                    <Trash2 size={12} aria-hidden="true" />
                  </button>
                </span>
              </li>
            )
          })}
        </ul>
      </Collapsible>
    </div>
  )
}

export function HerdrArchivedPreview({
  chat,
  sidebarCollapsed = false,
  isMac = false,
  onToggleSidebar,
  onReopened,
  onClose,
}: {
  chat: HerdrArchivedChat
  sidebarCollapsed?: boolean
  isMac?: boolean
  onToggleSidebar?: () => void
  onReopened: (terminal: HerdrTerminal, reused: boolean) => void
  onClose: () => void
}) {
  const { t } = useI18n()
  const mainRef = useRef<HTMLElement>(null)
  const [state, setState] = useState<HerdrTranscriptState<Message> | null>(null)
  const [loading, setLoading] = useState(true)
  const [loadingEarlier, setLoadingEarlier] = useState(false)
  const [loadEarlierError, setLoadEarlierError] = useState<string | null>(null)
  const [actionBusy, setActionBusy] = useState<'reopen' | 'forget' | null>(null)
  const [actionError, setActionError] = useState<string | null>(null)
  const [reloadSeq, setReloadSeq] = useState(0)
  const previewTerminal = useMemo(() => makePreviewTerminal(chat), [chat])

  const { findOpen, findFocusSeq, closeFind } = useConversationFind(
    mainRef,
    `archived:${chat.id}`,
    true,
  )
  const openFind = useCallback(() => {
    mainRef.current?.dispatchEvent(new CustomEvent(FIND_IN_SESSION_EVENT))
  }, [])

  useEffect(() => {
    void reloadSeq
    let cancelled = false
    setLoading(true)
    setState(null)
    setLoadEarlierError(null)
    setActionError(null)
    const bridge = getHerdrBridge()
    if (!bridge?.getArchivedTranscript) {
      setLoading(false)
      return
    }
    void bridge
      .getArchivedTranscript(chat.id)
      .then(
        (next) => {
          if (!cancelled) setState(next)
        },
        (cause) => {
          if (!cancelled) {
            setState({
              terminal: previewTerminal.address,
              binding: {
                kind: 'unbound',
                engine: chat.engine,
                reason: 'load_failed',
              },
              messages: [],
              hasEarlier: false,
              totalLines: 0,
              error: errorMessage(cause),
            })
          }
        },
      )
      .finally(() => {
        if (!cancelled) setLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [chat.id, chat.engine, previewTerminal.address, reloadSeq])

  const handleLoadEarlier = useCallback(async () => {
    const bridge = getHerdrBridge()
    if (!bridge?.loadEarlierArchivedTranscript || loadingEarlier) return
    setLoadingEarlier(true)
    setLoadEarlierError(null)
    try {
      const next = await bridge.loadEarlierArchivedTranscript(chat.id)
      if (next.error) setLoadEarlierError(next.error)
      else setState(next)
    } catch (cause) {
      setLoadEarlierError(errorMessage(cause))
    } finally {
      setLoadingEarlier(false)
    }
  }, [chat.id, loadingEarlier])

  const handleReopen = async () => {
    const bridge = getHerdrBridge()
    if (!bridge?.reopenArchivedChat || actionBusy) return
    setActionBusy('reopen')
    setActionError(null)
    try {
      const result = await bridge.reopenArchivedChat(chat.id)
      if (result.resumed) {
        onReopened(result.terminal, result.reused)
      } else {
        setActionError(t('herdr.archive.reopenFailed'))
      }
    } catch (cause) {
      setActionError(errorMessage(cause))
    } finally {
      setActionBusy(null)
    }
  }

  const handleForget = async () => {
    const bridge = getHerdrBridge()
    if (!bridge?.forgetArchivedChat || actionBusy) return
    setActionBusy('forget')
    setActionError(null)
    try {
      await bridge.forgetArchivedChat(chat.id)
      onClose()
    } catch (cause) {
      setActionError(errorMessage(cause))
      setActionBusy(null)
    }
  }

  const subtitle = [
    chat.spaceName,
    agentDisplayName(chat.engine),
    formatHerdrCwd(chat.cwd),
  ]
    .filter(Boolean)
    .join(' · ')

  return (
    <div className={chatStyles.shell} data-herdr-archived-preview={chat.id}>
      <main
        ref={mainRef}
        className={cn(chatStyles.main, 'vela-session-wrap')}
        data-has-topbar="true"
        data-session-view="true"
        data-readonly-preview="true"
        aria-label={chat.title}
      >
        <header
          className={chatStyles.topbar}
          data-sidebar-collapsed={sidebarCollapsed ? 'true' : undefined}
          data-mac={isMac ? 'true' : undefined}
        >
          <div className="flex min-w-0 flex-1 items-center gap-2 app-no-drag">
            {sidebarCollapsed && onToggleSidebar ? (
              <button
                type="button"
                className="grid size-[28px] flex-none place-items-center rounded-[7px] border-0 bg-transparent text-muted cursor-default hover:bg-sidebar-hover hover:text-ink"
                aria-label={t('nav.header.showSidebar')}
                onClick={onToggleSidebar}
              >
                <PanelLeftOpen size={15} aria-hidden="true" />
              </button>
            ) : null}
            <AgentIcon engine={chat.engine} size={16} className="flex-none" />
            <div className="min-w-0 flex-1">
              <div className="flex items-center gap-2 min-w-0">
                <h1 className="m-0 truncate text-[15px] font-semibold tracking-[-0.015em] text-ink">
                  {chat.title}
                </h1>
                <span
                  className="inline-flex flex-none items-center rounded-[var(--vela-radius-pill)] border border-hairline bg-fill-quiet px-2 py-0.5 text-[11px] font-medium text-muted"
                  data-archived-readonly-badge="true"
                >
                  {t('herdr.archive.readOnlyBadge')}
                </span>
              </div>
              {subtitle ? (
                <p className="m-0 truncate font-mono text-[11px] text-subtle">
                  {subtitle}
                </p>
              ) : null}
            </div>
          </div>

          <div className="flex flex-none items-center gap-1.5 app-no-drag">
            <button
              type="button"
              className="grid size-[28px] place-items-center rounded-[8px] border-0 bg-transparent text-muted cursor-default hover:bg-sidebar-hover hover:text-ink"
              aria-label={t('herdr.archive.findInChat')}
              title={t('herdr.archive.findInChat')}
              onClick={() => (findOpen ? closeFind() : openFind())}
            >
              <Search size={14} aria-hidden="true" />
            </button>
            {chat.canReopen ? (
              <Button
                type="button"
                variant="primary"
                size="sm"
                loading={actionBusy === 'reopen'}
                disabled={actionBusy !== null}
                data-archived-preview-action="reopen"
                onClick={() => void handleReopen()}
              >
                <ArchiveRestore size={13} aria-hidden="true" />
                <span>{t('herdr.archive.reopen')}</span>
              </Button>
            ) : null}
            <Button
              type="button"
              variant="secondary"
              size="sm"
              loading={actionBusy === 'forget'}
              disabled={actionBusy !== null}
              data-archived-preview-action="forget"
              onClick={() => void handleForget()}
            >
              <Trash2 size={13} aria-hidden="true" />
              <span>{t('herdr.archive.forget')}</span>
            </Button>
            <button
              type="button"
              className="grid size-[28px] place-items-center rounded-[8px] border-0 bg-transparent text-muted cursor-default hover:bg-sidebar-hover hover:text-ink"
              aria-label={t('common.action.close')}
              title={t('common.action.close')}
              data-archived-preview-action="close"
              onClick={onClose}
            >
              <X size={15} aria-hidden="true" />
            </button>
          </div>
        </header>

        <SessionFindBar
          open={findOpen}
          containerRef={mainRef}
          contentVersion={`archived:${chat.id}:${state?.messages.length ?? 0}:${state?.totalLines ?? 0}`}
          focusSeq={findFocusSeq}
          hasEarlier={Boolean(state?.hasEarlier)}
          onClose={closeFind}
        />

        {actionError ? (
          <div
            className="px-5 py-2 border-b border-b-hairline bg-surface-subtle text-[12px] text-accent-ink"
            role="alert"
          >
            {actionError}
          </div>
        ) : null}

        <div className={chatStyles.stageWrap}>
          <div className={chatStyles.stageInner}>
            <div className={chatStyles.body}>
              {loading ? (
                <div
                  className={chatStyles.loadingBody}
                  role="status"
                  aria-busy="true"
                >
                  <Loader2
                    size={15}
                    className="animate-spin"
                    aria-hidden="true"
                  />
                  <span>{t('herdr.stage.loadingTranscript')}</span>
                </div>
              ) : state?.error ? (
                <div className="flex flex-1 flex-col items-center justify-center gap-2.5 p-8 text-center">
                  <MessageSquareDashed
                    size={22}
                    className="text-subtle"
                    aria-hidden="true"
                  />
                  <p className="m-0 text-[13.5px] font-medium text-ink">
                    {t('herdr.archive.previewFailed')}
                  </p>
                  <p className="m-0 max-w-[360px] text-[12px] text-muted">
                    {state.error}
                  </p>
                  <Button
                    type="button"
                    variant="secondary"
                    size="sm"
                    onClick={() => setReloadSeq((n) => n + 1)}
                  >
                    <RotateCcw size={13} aria-hidden="true" />
                    <span>{t('common.action.retry')}</span>
                  </Button>
                </div>
              ) : !state || state.binding.kind === 'unbound' ? (
                <div className="flex flex-1 flex-col items-center justify-center gap-2 p-8 text-center">
                  <MessageSquareDashed
                    size={22}
                    className="text-subtle"
                    aria-hidden="true"
                  />
                  <p className="m-0 max-w-[360px] text-[13px] text-muted">
                    {t('herdr.archive.previewUnavailable')}
                  </p>
                </div>
              ) : state.messages.length === 0 ? (
                <div className="flex flex-1 flex-col items-center justify-center gap-2 p-8 text-center">
                  <MessageSquareDashed
                    size={22}
                    className="text-subtle"
                    aria-hidden="true"
                  />
                  <p className="m-0 text-[13px] text-muted">
                    {t('herdr.archive.previewEmpty')}
                  </p>
                </div>
              ) : (
                <HerdrTranscriptBody
                  terminal={previewTerminal}
                  title={chat.title}
                  state={state}
                  loading={false}
                  loadingEarlier={loadingEarlier}
                  loadEarlierError={loadEarlierError}
                  onLoadEarlier={handleLoadEarlier}
                />
              )}
            </div>
            {state &&
            state.messages.length > 0 &&
            extractHerdrSubagents(
              state.messages,
              false,
              undefined,
              previewTerminal.address,
            ).length > 0 ? (
              <div className="flex-none border-t border-hairline/70 pt-1.5">
                <HerdrSubagentPill
                  terminal={previewTerminal}
                  messages={state.messages}
                  isWorking={false}
                  isReadOnly
                />
              </div>
            ) : null}
          </div>
        </div>
      </main>
    </div>
  )
}
