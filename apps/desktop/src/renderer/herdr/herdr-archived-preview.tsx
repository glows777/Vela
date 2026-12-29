/**
 * Compact 1-row sidebar `Past & Archived` trigger (`HerdrArchivedShelf`) and
 * full-stage read-only transcript preview (`HerdrArchivedPreview`) with
 * one-click `Reopen` and `Hide` / `Forget`, `⌘F` find-in-chat, and
 * `Load earlier` without spawning a CLI.
 */

import {
  Archive,
  ArchiveRestore,
  EyeOff,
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
import { NavPill } from '../ui/nav-pill.tsx'
import { StatusMark } from '../ui/status-mark.tsx'
import { optimisticallyRemoveArchivedChat } from './herdr-archived-cache.ts'
import { chatStyles } from './herdr-chat-styles.ts'
import { getHerdrBridge } from './herdr-store.ts'
import {
  extractHerdrSubagents,
  HerdrSubagentPill,
} from './herdr-subagent-pill.tsx'
import { HerdrTranscriptBody } from './herdr-transcript.tsx'
import { isPastSessionChat } from './past-archived-model.ts'
import { agentSidebarStyles as styles } from './sidebar-agents-styles.ts'
import { formatHerdrCwd } from './view-helpers.ts'

const ARCHIVED_PILL_ID = 'sidebar-nav-pill'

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

/** Compact single-row sidebar trigger opening the `1A` `PastArchivedDialog`. */
export function HerdrArchivedShelf({
  totalCount,
  active = false,
  onOpen,
}: {
  totalCount: number
  active?: boolean
  onOpen: () => void
}) {
  const { t } = useI18n()
  if (totalCount <= 0) return null

  return (
    <div className={styles.groupSection} data-herdr-archived-shelf="true">
      <button
        type="button"
        className={cn(
          styles.bucketBtn,
          'group/nav-row pl-[8px]',
          active &&
            'text-on-nav-selected font-medium hover:bg-transparent hover:text-on-nav-selected',
        )}
        aria-current={active ? 'page' : undefined}
        aria-haspopup="dialog"
        data-herdr-archived-toggle="true"
        onClick={onOpen}
      >
        {active ? (
          <NavPill
            layoutId={ARCHIVED_PILL_ID}
            dependency={active ? 'archived' : ''}
            className={sidebarStyles.navPill}
          />
        ) : null}
        <Archive
          size={13}
          className="relative z-[1] flex-none text-subtle group-aria-[current=page]/nav-row:text-on-nav-selected-hint"
          aria-hidden="true"
        />
        <span className="relative z-[1] truncate">
          {t('herdr.archive.shelfTitle')}
        </span>
        <span
          className={cn(
            styles.bucketCount,
            'relative z-[1] group-aria-[current=page]/nav-row:text-on-nav-selected-hint group-aria-[current=page]/nav-row:opacity-100',
          )}
          data-herdr-archived-count="true"
        >
          {totalCount}
        </span>
      </button>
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
  const mountedRef = useRef(true)
  const activeChatIdRef = useRef(chat.id)
  activeChatIdRef.current = chat.id
  const [state, setState] = useState<HerdrTranscriptState<Message> | null>(null)
  const [loading, setLoading] = useState(true)
  const [loadingEarlier, setLoadingEarlier] = useState(false)
  const [loadEarlierError, setLoadEarlierError] = useState<string | null>(null)
  const [actionBusy, setActionBusy] = useState<'reopen' | 'forget' | null>(null)
  const [actionError, setActionError] = useState<string | null>(null)
  const [reloadSeq, setReloadSeq] = useState(0)
  const previewTerminal = useMemo(() => makePreviewTerminal(chat), [chat])
  const isPast = isPastSessionChat(chat)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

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
    const targetId = chat.id
    setActionBusy('reopen')
    setActionError(null)
    const optimistic = optimisticallyRemoveArchivedChat(targetId)
    try {
      const result = await bridge.reopenArchivedChat(targetId)
      const stillActive =
        mountedRef.current && activeChatIdRef.current === targetId
      if (result.resumed) {
        optimistic.commit()
        if (stillActive) onReopened(result.terminal, result.reused)
      } else {
        optimistic.rollback()
        if (stillActive) setActionError(t('herdr.archive.reopenFailed'))
      }
    } catch (cause) {
      optimistic.rollback()
      if (mountedRef.current && activeChatIdRef.current === targetId) {
        setActionError(errorMessage(cause))
      }
    } finally {
      if (mountedRef.current && activeChatIdRef.current === targetId) {
        setActionBusy(null)
      }
    }
  }

  const handleForget = async () => {
    const bridge = getHerdrBridge()
    if (!bridge?.forgetArchivedChat || actionBusy) return
    const targetId = chat.id
    setActionBusy('forget')
    setActionError(null)
    const optimistic = optimisticallyRemoveArchivedChat(targetId)
    try {
      await bridge.forgetArchivedChat(targetId)
      optimistic.commit()
      if (mountedRef.current && activeChatIdRef.current === targetId) {
        onClose()
      }
    } catch (cause) {
      optimistic.rollback()
      if (mountedRef.current && activeChatIdRef.current === targetId) {
        setActionError(errorMessage(cause))
        setActionBusy(null)
      }
    }
  }

  const subtitle = [
    chat.spaceName,
    chat.machine ?? undefined,
    agentDisplayName(chat.engine),
    formatHerdrCwd(chat.cwd),
  ]
    .filter(Boolean)
    .join(' · ')

  const removeLabel = isPast
    ? t('herdr.archive.hide')
    : t('herdr.archive.forget')
  const removeTooltip = isPast
    ? t('herdr.archive.hideTooltip')
    : t('herdr.archive.forgetTooltip')

  return (
    <div
      className={chatStyles.shell}
      data-herdr-archived-preview={chat.id}
      data-archived-source={isPast ? 'past' : 'archived'}
    >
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
                  {isPast
                    ? t('herdr.archive.pastSessionBadge')
                    : t('herdr.archive.readOnlyBadge')}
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
              title={removeTooltip}
              data-archived-preview-action={isPast ? 'hide' : 'forget'}
              onClick={() => void handleForget()}
            >
              {isPast ? (
                <EyeOff size={13} aria-hidden="true" />
              ) : (
                <Trash2 size={13} aria-hidden="true" />
              )}
              <span>{removeLabel}</span>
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
                  <StatusMark state="loading" size={15} />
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
