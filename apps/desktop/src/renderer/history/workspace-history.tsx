import * as Dialog from '@radix-ui/react-dialog'
import {
  CalendarDays,
  CircleX,
  Ellipsis,
  FolderOpen,
  FolderSearch,
  List,
  MessageCircle,
  MessageSquare,
  Search,
  SquareTerminal,
  X,
} from 'lucide-react'
import { motion } from 'motion/react'
import {
  Fragment,
  type KeyboardEvent,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from 'react'
import type { Session } from '../../shared/bridge.ts'
import type {
  MessageTarget,
  WorkspaceActivity,
} from '../../shared/message-search.ts'
import { errorMessage } from '../errors.ts'
import type { SessionActionErrorHandler } from '../frame/app-navigation.ts'
import {
  canArchiveStandaloneSession,
  normalizeWorkspacePath,
  QUICK_CHATS_HISTORY_KEY,
  type WorkspaceGroup,
} from '../frame/workspace-groups.ts'
import { hasSessionDraft } from '../session/branch-drafts.ts'
import { Button } from '../ui/button.tsx'
import { cn } from '../ui/cn.ts'
import { escapeClosesPopoverFirst } from '../ui/dialog.tsx'
import { MacSegmented } from '../ui/mac-segmented.tsx'
import { Select } from '../ui/select.tsx'
import { vela } from '../vela.ts'
import { Calendar } from './calendar.tsx'
import { styles } from './history-styles.ts'
import {
  bulkCleanupSkipReason,
  countLabel,
  type HistoryRow,
  type HistoryView,
  heading,
  historyRows,
  includesText,
  type Source,
  shortDate,
  startMonth,
  timeOf,
  titleOf,
} from './model.ts'
import {
  HistoryBulkConfirmDelete,
  HistoryBulkNotice,
  HistoryBulkToolbar,
  HistorySelectCheckbox,
  useWorkspaceHistoryBulk,
} from './workspace-history-bulk.tsx'

const sources = ['All sources', 'Desktop', 'CLI'] as const
const modes = [
  { value: 'list', icon: <List size={15} />, label: 'List' },
  { value: 'calendar', icon: <CalendarDays size={15} />, label: 'Calendar' },
] as const

function Highlight({ text, term }: { text: string; term: string }) {
  const at = term ? text.toLowerCase().indexOf(term.toLowerCase()) : -1
  if (at < 0) return text
  return (
    <>
      {text.slice(0, at)}
      <mark>{text.slice(at, at + term.length)}</mark>
      {text.slice(at + term.length)}
    </>
  )
}

type ActivityResponse = {
  key: string
  rows: WorkspaceActivity[]
  error?: string
}

function useActivity(
  workspace: WorkspaceGroup,
  term: string,
): ActivityResponse | undefined {
  const cwd = normalizeWorkspacePath(workspace.cwd)
  const isQuickChats = !cwd
  const titleMatches = useMemo(
    () =>
      term
        ? workspace.sessions
            .filter((s) => includesText(titleOf(s), term))
            .map((s) => s.sessionId)
        : [],
    [term, workspace.sessions],
  )
  const key = JSON.stringify([
    cwd,
    term,
    titleMatches,
    workspace.sessions.map((s) => [s.sessionId, s.updatedAt]),
  ])
  const [response, setResponse] = useState<ActivityResponse>()
  const quickIdleResponse = useMemo<ActivityResponse | undefined>(() => {
    if (!isQuickChats || term) return undefined
    return {
      key,
      rows: workspace.sessions.map((s) => ({
        sessionId: s.sessionId,
        messageId: '',
        createdAt: s.updatedAt,
        preview: '',
      })),
    }
  }, [isQuickChats, key, term, workspace.sessions])
  useEffect(() => {
    if (isQuickChats && !term) return
    let active = true
    const timer = window.setTimeout(
      () => {
        const request = vela.workspaceActivity(
          isQuickChats
            ? { cwd: '', query: term, titleMatches, quick: true }
            : { cwd, query: term, titleMatches },
        )
        void request
          .then((rows) => {
            if (active) setResponse({ key, rows })
          })
          .catch((err) => {
            if (active) setResponse({ key, rows: [], error: errorMessage(err) })
          })
      },
      term ? 150 : 0,
    )
    return () => {
      active = false
      window.clearTimeout(timer)
    }
  }, [isQuickChats, key, term, cwd, titleMatches])
  if (quickIdleResponse) return quickIdleResponse
  return response?.key === key ? response : undefined
}

type Props = {
  workspace: WorkspaceGroup
  onClose: () => void
  onOpen: (session: Session) => void
  onMessage: (target: MessageTarget) => void
  onRename: (session: Session) => void
  onArchive: (
    session: Session,
    onError?: SessionActionErrorHandler,
  ) => Promise<boolean>
  onDelete: (session: Session) => void
  onBulkDelete: (
    sessionId: string,
    onError?: SessionActionErrorHandler,
  ) => Promise<boolean>
}

export function WorkspaceHistory({
  workspace,
  onClose,
  onOpen,
  onMessage,
  onRename,
  onArchive,
  onDelete,
  onBulkDelete,
}: Props) {
  const [now] = useState(() => new Date())
  const [query, setQuery] = useState('')
  const [source, setSource] = useState<Source>('All sources')
  const [view, setView] = useState<HistoryView>('list')
  const [month, setMonth] = useState(() => startMonth(now))
  const [period, setPeriod] = useState('month')
  const input = useRef<HTMLInputElement>(null)
  const list = useRef<HTMLDivElement>(null)
  const [index, setIndex] = useState(0)
  const [menuError, setMenuError] = useState('')
  const listId = useId()
  const workspaceKey =
    normalizeWorkspacePath(workspace.cwd) || QUICK_CHATS_HISTORY_KEY
  const term = query.trim()
  const response = useActivity(workspace, term)
  const { days, count, rows } = historyRows(
    workspace.sessions,
    response?.rows ?? [],
    term,
    source,
    view,
    month,
    period,
    now,
  )
  const selected = Math.min(index, rows.length - 1)
  const dateMode = view === 'calendar'
  const selectedRow = response && !response.error ? rows[selected] : undefined
  const {
    deleteButtonRef,
    busyRef,
    mountedRef,
    scopeRef,
    selectMode,
    selectedIds,
    busy,
    bulkResult,
    eligibleVisibleCount,
    allVisibleSelected,
    deletePlan,
    setConfirmDelete,
    clearBulkResult,
    enterSelectMode,
    exitSelectMode,
    toggleSelected,
    toggleSelectVisible,
    runBulk,
    requestBulkDelete,
  } = useWorkspaceHistoryBulk({
    workspaceKey,
    sessions: workspace.sessions,
    rows,
    ready: Boolean(response && !response.error),
    onArchive,
    onBulkDelete,
    onClearMenuError: () => setMenuError(''),
  })
  function reset() {
    setIndex(0)
    list.current?.scrollTo(0, 0)
    setMenuError('')
    clearBulkResult()
  }
  function open(row: HistoryRow) {
    const { session, hit } = row
    onClose()
    if (
      hit?.messageId &&
      (dateMode || (term && !includesText(titleOf(session), term)))
    ) {
      onMessage({
        sessionId: session.sessionId,
        projectId: null,
        messageId: hit.messageId,
        sessionTitle: titleOf(session),
      })
    } else onOpen(session)
  }
  async function actions(row: HistoryRow) {
    if (busyRef.current) return
    try {
      const value = await vela.showContextMenu([
        { id: 'open', label: 'Open session' },
        { id: 'rename', label: 'Rename…' },
        ...(canArchiveStandaloneSession(row.session)
          ? [{ id: 'archive', label: 'Archive session' }]
          : []),
        { type: 'separator' },
        { id: 'delete', label: 'Delete session…' },
      ])
      if (!input.current) return
      if (value === 'open') open(row)
      if (value === 'archive') {
        const startedScope = workspaceKey
        setMenuError('')
        clearBulkResult()
        await onArchive(row.session, (cause) => {
          if (!mountedRef.current || scopeRef.current !== startedScope) {
            return false
          }
          setMenuError(errorMessage(cause))
          return true
        })
      }
      if (value === 'rename' || value === 'delete') {
        onClose()
        if (value === 'rename') onRename(row.session)
        else onDelete(row.session)
      }
    } catch (cause) {
      setMenuError(errorMessage(cause))
    }
  }
  function keyDown(e: KeyboardEvent<HTMLInputElement>) {
    if (e.nativeEvent.isComposing || !selectedRow) return
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault()
      const next = Math.max(
        0,
        Math.min(rows.length - 1, selected + (e.key === 'ArrowUp' ? -1 : 1)),
      )
      setIndex(next)
      document
        .getElementById(listId + next)
        ?.scrollIntoView({ block: 'nearest' })
    } else if (e.key === 'Enter') {
      e.preventDefault()
      if (selectMode) {
        if (!busyRef.current && !bulkCleanupSkipReason(selectedRow.session)) {
          toggleSelected(selectedRow.session.sessionId)
        }
      } else open(selectedRow)
    } else if (e.key.toLowerCase() === 'k' && (e.metaKey || e.ctrlKey)) {
      if (selectMode || busyRef.current) return
      e.preventDefault()
      void actions(selectedRow)
    }
  }
  let last = ''
  return (
    <Dialog.Root
      open
      onOpenChange={(open) => {
        if (!open && !busyRef.current) onClose()
      }}
    >
      <Dialog.Portal>
        <Dialog.Overlay className={styles.overlay} />
        <Dialog.Content
          className={styles.history}
          data-calendar={dateMode}
          onEscapeKeyDown={(event) => {
            escapeClosesPopoverFirst(event)
            if (event.defaultPrevented) return
            if (busyRef.current) event.preventDefault()
            else if (selectMode) {
              event.preventDefault()
              exitSelectMode()
            }
          }}
          onInteractOutside={(event) => {
            if (busyRef.current) event.preventDefault()
          }}
          onOpenAutoFocus={(e) => {
            e.preventDefault()
            input.current?.focus()
          }}
        >
          <header className={styles.header}>
            {normalizeWorkspacePath(workspace.cwd) ? (
              <FolderOpen size={21} />
            ) : (
              <MessageCircle size={21} />
            )}
            <Dialog.Title>{workspace.name}</Dialog.Title>
            <Dialog.Description>
              {countLabel(workspace.sessions.length)}
            </Dialog.Description>
            <MacSegmented
              label="History view"
              className={styles.modes}
              options={modes}
              value={view}
              onChange={(value) => {
                setView(value)
                reset()
              }}
            />
            <Dialog.Close
              aria-label="Close history"
              className={styles.icon}
              disabled={Boolean(busy)}
            >
              <X size={15} />
            </Dialog.Close>
          </header>
          <div className={styles.finder}>
            <div className={styles.field}>
              <Search size={16} />
              <input
                ref={input}
                aria-label="Search titles and messages"
                placeholder="Search titles and messages"
                role="combobox"
                aria-expanded="true"
                aria-controls={listId}
                aria-activedescendant={
                  selectedRow ? listId + selected : undefined
                }
                value={query}
                onKeyDown={keyDown}
                onChange={(e) => {
                  reset()
                  setQuery(e.target.value)
                }}
              />
              {query && (
                <button
                  type="button"
                  aria-label="Clear search"
                  className={styles.icon}
                  onClick={() => {
                    reset()
                    setQuery('')
                    input.current?.focus()
                  }}
                >
                  <CircleX size={15} />
                </button>
              )}
            </div>
            <Select
              label="Session source"
              hideDot
              value={source}
              options={sources.map((value) => ({ value, label: value }))}
              className={styles.source}
              onChange={(value) => {
                reset()
                setSource(value)
                input.current?.focus()
              }}
            />
            <Button
              variant="secondary"
              size="md"
              aria-pressed={selectMode}
              disabled={
                Boolean(busy) ||
                (!selectMode && (!response || workspace.sessions.length === 0))
              }
              className={cn(
                'h-[35px] flex-none px-3',
                selectMode && 'bg-nav-selected text-on-nav-selected',
              )}
              onClick={() =>
                selectMode ? exitSelectMode() : enterSelectMode()
              }
            >
              Select
            </Button>
          </div>
          {selectMode && (
            <HistoryBulkToolbar
              selectedCount={selectedIds.size}
              eligibleVisibleCount={eligibleVisibleCount}
              allVisibleSelected={allVisibleSelected}
              busy={busy}
              deleteButtonRef={deleteButtonRef}
              onToggleVisible={toggleSelectVisible}
              onArchive={() => void runBulk('archive')}
              onDelete={requestBulkDelete}
              onCancel={exitSelectMode}
            />
          )}
          {menuError && (
            <p
              role="alert"
              className="m-0 px-[20px] pb-[10px] text-[length:var(--vela-text-xs)]"
            >
              {menuError}
            </p>
          )}
          {!menuError && bulkResult && (
            <HistoryBulkNotice result={bulkResult} />
          )}
          <div className={styles.body}>
            {dateMode && (
              <Calendar
                now={now}
                month={month}
                period={period}
                days={days}
                count={count}
                onChange={(month, period) => {
                  reset()
                  setMonth(month)
                  setPeriod(period)
                }}
              />
            )}
            <div
              className={styles.results}
              ref={list}
              role="listbox"
              id={listId}
              aria-label="Session results"
              aria-busy={!response}
            >
              {response?.error ? (
                <p role="alert">{response.error}</p>
              ) : !response ? (
                <div className={styles.loading} role="status">
                  Loading sessions…
                </div>
              ) : !rows.length ? (
                <motion.div
                  className={styles.empty}
                  initial={
                    window.matchMedia?.('(prefers-reduced-motion: reduce)')
                      .matches
                      ? false
                      : { opacity: 0, y: 4 }
                  }
                  animate={{ opacity: 1, y: 0 }}
                  transition={{ duration: 0.16, ease: [0.16, 1, 0.3, 1] }}
                >
                  <FolderSearch size={30} />
                  <strong>No matching sessions</strong>
                  {dateMode && (
                    <button
                      type="button"
                      onClick={() => {
                        setView('list')
                        reset()
                      }}
                    >
                      Search all dates
                    </button>
                  )}
                  {(term || source !== 'All sources') && (
                    <button
                      type="button"
                      onClick={() => {
                        setSource('All sources')
                        setQuery('')
                        reset()
                      }}
                    >
                      Clear filters
                    </button>
                  )}
                </motion.div>
              ) : (
                rows.map((row, i) => {
                  const { session, hit } = row
                  const date = new Date(row.timestamp)
                  const group = heading(date, now, dateMode)
                  const show = last !== group
                  last = group
                  const cli = session.source === 'CLI'
                  const snippet =
                    hit?.preview ||
                    (hasSessionDraft(session.sessionId)
                      ? 'Draft'
                      : session.blank === false
                        ? 'No messages on the current branch'
                        : 'No messages yet')
                  const skipReason = selectMode
                    ? bulkCleanupSkipReason(session)
                    : undefined
                  const isChecked =
                    selectMode && selectedIds.has(session.sessionId)
                  return (
                    <Fragment key={session.sessionId}>
                      {show && <h3 role="presentation">{group}</h3>}
                      <div
                        className={cn(
                          styles.result,
                          isChecked &&
                            'bg-fill-quiet hover:bg-sidebar-selected',
                          selectMode &&
                            selected === i &&
                            !isChecked &&
                            'ring-1 ring-inset ring-hairline',
                        )}
                      >
                        {selectMode && (
                          <HistorySelectCheckbox
                            label={`Select ${titleOf(session)}`}
                            checked={isChecked}
                            disabled={Boolean(busy) || Boolean(skipReason)}
                            skipReason={skipReason}
                            onChange={() => toggleSelected(session.sessionId)}
                          />
                        )}
                        <button
                          type="button"
                          title={skipReason}
                          className={cn(
                            selectMode && Boolean(skipReason) && 'opacity-65',
                          )}
                          onContextMenu={(e) => {
                            if (selectMode || busyRef.current) return
                            e.preventDefault()
                            setIndex(i)
                            void actions(row)
                          }}
                          role="option"
                          id={listId + i}
                          aria-selected={!selectMode && selected === i}
                          tabIndex={-1}
                          onClick={() => {
                            if (!selectMode) {
                              open(row)
                              return
                            }
                            setIndex(i)
                            if (!busyRef.current && !skipReason) {
                              toggleSelected(session.sessionId)
                            }
                          }}
                        >
                          <span
                            title={
                              cli ? 'Started in CLI' : 'Started in Desktop'
                            }
                          >
                            {cli ? (
                              <SquareTerminal size={17} />
                            ) : (
                              <MessageSquare size={17} />
                            )}
                          </span>
                          <span className={styles.text}>
                            <strong>
                              <Highlight text={titleOf(session)} term={term} />
                            </strong>
                            <span>
                              <Highlight text={snippet} term={term} />
                            </span>
                          </span>
                          <time dateTime={row.timestamp}>
                            {dateMode ||
                            group === 'Today' ||
                            group === 'Yesterday'
                              ? timeOf(date)
                              : shortDate(date)}
                          </time>
                        </button>
                        {!selectMode && (
                          <button
                            type="button"
                            tabIndex={-1}
                            className={styles.icon}
                            aria-label={`Actions for ${titleOf(session)}`}
                            onClick={() => {
                              setIndex(i)
                              void actions(row)
                            }}
                          >
                            <Ellipsis size={16} />
                          </button>
                        )}
                      </div>
                    </Fragment>
                  )
                })
              )}
            </div>
          </div>
          <footer className={styles.footer}>
            <span>
              <kbd>↑</kbd> <kbd>↓</kbd> Navigate
            </span>
            <span>
              <kbd>↵</kbd> {selectMode ? 'Toggle' : 'Open'}
            </span>
            <span aria-live="polite">
              {response &&
                `${rows.length} of ${countLabel(workspace.sessions.length)}`}
            </span>
            <button
              type="button"
              disabled={!selectedRow || selectMode || Boolean(busy)}
              onClick={() => selectedRow && void actions(selectedRow)}
            >
              Actions{' '}
              <kbd>{navigator.platform.startsWith('Mac') ? '⌘' : 'Ctrl'}</kbd>
              <kbd>K</kbd>
            </button>
          </footer>
        </Dialog.Content>
      </Dialog.Portal>
      {deletePlan && deletePlan.eligible.length > 0 && (
        <HistoryBulkConfirmDelete
          eligibleCount={deletePlan.eligible.length}
          skippedCount={deletePlan.skippedIds.size}
          trigger={deleteButtonRef.current}
          onCancel={() => setConfirmDelete(false)}
          onConfirm={() => {
            setConfirmDelete(false)
            void runBulk('delete')
          }}
        />
      )}
    </Dialog.Root>
  )
}
