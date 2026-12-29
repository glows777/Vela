/**
 * `1A` `Past & Archived` modal dialog (`#1316`): compact Vela Mono / Paper & Ink
 * modal with instant search, engine filter pills (`Claude`, `Codex`, `Agy`, `Pi`,
 * `Vela`), collapsible workspace groups with remote machine badges, full keyboard
 * navigation, click-to-preview (`0` CLI spawn), `Reopen`, and non-destructive `Hide`.
 */

import * as DialogPrimitive from '@radix-ui/react-dialog'
import { Archive, RotateCcw, Search, X } from 'lucide-react'
import {
  type KeyboardEvent as ReactKeyboardEvent,
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from 'react'
import type { HerdrArchivedChat, HerdrTerminal } from '../../shared/herdr.ts'
import { AgentIcon } from '../components/agent-icon.tsx'
import { errorMessage } from '../errors.ts'
import { useI18n } from '../i18n.tsx'
import { Button } from '../ui/button.tsx'
import { cn } from '../ui/cn.ts'
import {
  buildSearchDialogContentHandlers,
  isImeComposingKeyEvent,
  useDialogPresence,
} from '../ui/dialog.tsx'
import { useOverlayLayer } from '../ui/overlay-stack.ts'
import { StatusMark } from '../ui/status-mark.tsx'
import {
  commitArchivedChatRemoved,
  optimisticallyRemoveArchivedChat,
  refreshArchivedChats,
  selectMergedArchivedChats,
  useArchivedChatsCache,
} from './herdr-archived-cache.ts'
import { getHerdrBridge, getHerdrSnapshot } from './herdr-store.ts'
import { PastArchivedListBody } from './past-archived-list.tsx'
import {
  buildEngineFilterCounts,
  groupPastArchivedByWorkspace,
  type PastArchivedWorkspaceGroup,
} from './past-archived-model.ts'

export function PastArchivedDialog({
  open,
  onOpenChange,
  onPreview,
  onReopened,
  onForgotten,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  onPreview: (archiveId: string) => void
  onReopened: (terminal: HerdrTerminal, reused: boolean) => void
  onForgotten?: (archiveId: string) => void
}) {
  const { t, locale } = useI18n()
  const listId = useId()
  const searchInputRef = useRef<HTMLInputElement>(null)
  const composingRef = useRef(false)
  const openedAtRef = useRef(0)
  const wasOpenRef = useRef(false)
  const mountedRef = useRef(true)
  const openSessionRef = useRef(0)

  const [query, setQuery] = useState('')
  const queryRef = useRef('')
  queryRef.current = query

  const [engineFilter, setEngineFilter] = useState<string | null>(null)
  const [collapsedGroups, setCollapsedGroups] = useState<
    Record<string, boolean>
  >({})
  const [activeId, setActiveId] = useState<string | null>(null)
  const [busyId, setBusyId] = useState<string | null>(null)
  const [actionError, setActionError] = useState<string | null>(null)
  const [nowMs, setNowMs] = useState(Date.now)

  const cache = useArchivedChatsCache()
  const { present, contentRef } = useDialogPresence(open, 125)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      openSessionRef.current += 1
    }
  }, [])

  if (open && !wasOpenRef.current) {
    openedAtRef.current = performance.now()
    openSessionRef.current += 1
  } else if (!open && wasOpenRef.current) {
    openSessionRef.current += 1
  }
  wasOpenRef.current = open

  useEffect(() => {
    if (!open) return
    composingRef.current = false
    setNowMs(Date.now())
    setActionError(null)
    void refreshArchivedChats({ force: true })
  }, [open])

  // Reset filters and transient errors only after the 125ms exit transition finishes.
  useEffect(() => {
    if (open || present) return
    setQuery('')
    setEngineFilter(null)
    setCollapsedGroups({})
    setActiveId(null)
    setActionError(null)
    setBusyId(null)
  }, [open, present])

  const allItems = useMemo(
    () => selectMergedArchivedChats(cache, getHerdrSnapshot()),
    [cache],
  )

  const engineCounts = useMemo(
    () => buildEngineFilterCounts(allItems, query, engineFilter, locale),
    [allItems, query, engineFilter, locale],
  )

  const groups = useMemo<PastArchivedWorkspaceGroup[]>(
    () =>
      groupPastArchivedByWorkspace(allItems, {
        query,
        engineFilter,
        locale,
      }),
    [allItems, query, engineFilter, locale],
  )

  const isSearching = query.trim().length > 0

  const visibleRows = useMemo<HerdrArchivedChat[]>(() => {
    const out: HerdrArchivedChat[] = []
    for (const group of groups) {
      const collapsed = !isSearching && Boolean(collapsedGroups[group.key])
      if (collapsed) continue
      for (const item of group.items) out.push(item)
    }
    return out
  }, [groups, collapsedGroups, isSearching])

  const filteredTotal = useMemo(
    () => groups.reduce((sum, group) => sum + group.items.length, 0),
    [groups],
  )

  const safeActiveId = useMemo(() => {
    if (visibleRows.length === 0) return null
    if (activeId && visibleRows.some((item) => item.id === activeId)) {
      return activeId
    }
    return visibleRows[0]!.id
  }, [visibleRows, activeId])

  const activeChat = useMemo(
    () => visibleRows.find((item) => item.id === safeActiveId) ?? null,
    [visibleRows, safeActiveId],
  )

  const optionId = useCallback(
    (archiveId: string) =>
      `${listId}-row-${encodeURIComponent(archiveId).replaceAll('%', '_')}`,
    [listId],
  )

  const scrollRowIntoView = useCallback(
    (archiveId: string) => {
      document
        .getElementById(optionId(archiveId))
        ?.scrollIntoView({ block: 'nearest' })
    },
    [optionId],
  )

  useOverlayLayer({
    id: 'past-archived-dialog',
    kind: 'dialog',
    active: open,
    blocksAppShortcuts: true,
    canDismiss: (event) => {
      if (isImeComposingKeyEvent(event, composingRef.current)) {
        return false
      }
      if (queryRef.current.length > 0) {
        event.preventDefault()
        event.stopPropagation()
        setQuery('')
        searchInputRef.current?.focus({ preventScroll: true })
        return false
      }
      return true
    },
    onDismiss: () => onOpenChange(false),
  })

  const handlePreview = useCallback(
    (chat: HerdrArchivedChat) => {
      onOpenChange(false)
      onPreview(chat.id)
    },
    [onOpenChange, onPreview],
  )

  const runRowAction = useCallback(
    async (
      chatId: string,
      work: (isStillCurrent: () => boolean) => Promise<void>,
      onError?: () => void,
    ) => {
      const session = openSessionRef.current
      const isStillCurrent = () =>
        mountedRef.current && openSessionRef.current === session
      setBusyId(chatId)
      setActionError(null)
      try {
        await work(isStillCurrent)
      } catch (cause) {
        onError?.()
        if (isStillCurrent()) {
          setActionError(errorMessage(cause))
        }
      } finally {
        if (mountedRef.current) {
          setBusyId((cur) => (cur === chatId ? null : cur))
        }
      }
    },
    [],
  )

  const handleReopen = useCallback(
    async (chat: HerdrArchivedChat) => {
      const bridge = getHerdrBridge()
      const reopen = bridge?.reopenArchivedChat
      if (!bridge || !reopen || !chat.canReopen || busyId) return
      await runRowAction(chat.id, async (isStillCurrent) => {
        const result = await reopen.call(bridge, chat.id)
        if (result.resumed) {
          commitArchivedChatRemoved(chat.id)
          if (isStillCurrent()) {
            onOpenChange(false)
            onReopened(result.terminal, result.reused)
          }
        } else if (isStillCurrent()) {
          setActionError(t('herdr.archive.reopenFailed'))
        }
      })
    },
    [busyId, onOpenChange, onReopened, runRowAction, t],
  )

  const handleRemove = useCallback(
    async (chat: HerdrArchivedChat) => {
      const bridge = getHerdrBridge()
      const forget = bridge?.forgetArchivedChat
      if (!bridge || !forget || busyId) return
      const optimistic = optimisticallyRemoveArchivedChat(chat.id)
      await runRowAction(
        chat.id,
        async () => {
          await forget.call(bridge, chat.id)
          optimistic.commit()
          onForgotten?.(chat.id)
        },
        () => optimistic.rollback(),
      )
    },
    [busyId, onForgotten, runRowAction],
  )

  const handleKeyDown = (event: ReactKeyboardEvent<HTMLElement>) => {
    if (isImeComposingKeyEvent(event, composingRef.current)) {
      return
    }
    if (visibleRows.length === 0) return
    const currentIndex = safeActiveId
      ? visibleRows.findIndex((item) => item.id === safeActiveId)
      : -1

    if (event.key === 'ArrowDown') {
      event.preventDefault()
      const next = visibleRows[(currentIndex + 1) % visibleRows.length]!
      setActiveId(next.id)
      scrollRowIntoView(next.id)
      return
    }
    if (event.key === 'ArrowUp') {
      event.preventDefault()
      const next =
        visibleRows[
          (currentIndex - 1 + visibleRows.length) % visibleRows.length
        ]!
      setActiveId(next.id)
      scrollRowIntoView(next.id)
      return
    }
    if (event.key === 'Enter' && activeChat) {
      const target = event.target as HTMLElement | null
      if (target instanceof HTMLButtonElement) return
      event.preventDefault()
      if (event.shiftKey && activeChat.canReopen) {
        void handleReopen(activeChat)
      } else {
        handlePreview(activeChat)
      }
    }
  }

  const toggleGroup = (key: string) => {
    setCollapsedGroups((prev) => ({
      ...prev,
      [key]: !prev[key],
    }))
  }

  const clearFilters = () => {
    setQuery('')
    setEngineFilter(null)
    searchInputRef.current?.focus({ preventScroll: true })
  }

  const triggerRefresh = () => {
    void refreshArchivedChats({ force: true })
  }

  const hasWarmItems = allItems.length > 0
  const showWarmSpinner = cache.loading && hasWarmItems
  const showColdLoading = cache.loading && !hasWarmItems
  const showColdError = Boolean(cache.error) && !hasWarmItems && !cache.loading
  const inlineError = actionError ?? (hasWarmItems ? cache.error : null)

  return (
    <DialogPrimitive.Root open={open} onOpenChange={onOpenChange}>
      {present ? (
        <DialogPrimitive.Portal forceMount>
          <DialogPrimitive.Overlay
            className="vela-dialog-overlay fixed inset-0 z-50 bg-scrim"
            forceMount
          />
          <DialogPrimitive.Content
            ref={contentRef}
            data-overlay-layer="dialog"
            data-past-archived-dialog="true"
            className="vela-dialog-content fixed top-1/2 left-1/2 z-51 flex h-[min(580px,calc(100dvh-56px))] w-[min(660px,calc(100vw-32px))] -translate-x-1/2 -translate-y-1/2 flex-col overflow-hidden rounded-dialog border border-paper-edge bg-paper text-ink shadow-dialog focus:outline-none"
            forceMount
            {...buildSearchDialogContentHandlers({
              inputRef: searchInputRef,
              openedAtRef,
              composingRef,
              onEscape: (event) => {
                if (queryRef.current.length > 0) {
                  event.preventDefault()
                  setQuery('')
                  searchInputRef.current?.focus({ preventScroll: true })
                }
              },
            })}
            onKeyDown={handleKeyDown}
          >
            <DialogPrimitive.Description className="sr-only">
              {t('herdr.past.description')}
            </DialogPrimitive.Description>

            <header className="flex flex-none flex-col gap-3 border-b border-hairline px-5 pt-4 pb-3">
              <div className="flex items-center justify-between gap-3">
                <div className="flex min-w-0 items-center gap-2">
                  <Archive
                    size={15}
                    className="flex-none text-muted"
                    aria-hidden="true"
                  />
                  <DialogPrimitive.Title className="m-0 truncate text-[15px] leading-[1.3] font-semibold tracking-[-0.015em] text-balance text-ink">
                    {t('herdr.past.title')}
                  </DialogPrimitive.Title>
                  {hasWarmItems ? (
                    <span
                      className="inline-flex flex-none items-center rounded-[var(--vela-radius-pill)] bg-fill-quiet px-2 py-[1px] font-mono text-[11px] font-medium tabular-nums text-subtle"
                      data-past-archived-header-count="true"
                    >
                      {filteredTotal === allItems.length
                        ? allItems.length
                        : `${filteredTotal} / ${allItems.length}`}
                    </span>
                  ) : null}
                  {showWarmSpinner ? (
                    <StatusMark state="loading" size={12} />
                  ) : null}
                </div>

                <div className="flex flex-none items-center gap-1">
                  <button
                    type="button"
                    className="grid size-7 place-items-center rounded-[7px] border-0 bg-transparent p-0 text-muted cursor-default hover:bg-fill-quiet hover:text-ink disabled:opacity-40"
                    disabled={cache.loading}
                    aria-label={t('herdr.past.refreshAria')}
                    title={t('herdr.past.refreshAria')}
                    data-past-archived-refresh="true"
                    onClick={triggerRefresh}
                  >
                    <RotateCcw size={13.5} aria-hidden="true" />
                  </button>
                  <DialogPrimitive.Close
                    className="grid size-7 place-items-center rounded-[var(--vela-radius-round)] border-0 bg-transparent p-0 text-muted cursor-default hover:bg-fill-quiet hover:text-ink active:bg-surface-active"
                    aria-label={t('common.dialog.close')}
                    data-past-archived-close="true"
                  >
                    <X size={16} aria-hidden="true" />
                  </DialogPrimitive.Close>
                </div>
              </div>

              <div className="flex h-[34px] items-center gap-2 rounded-[var(--vela-radius-md)] border border-hairline bg-canvas px-2.5 focus-within:border-line focus-within:ring-2 focus-within:ring-focus-ring/50">
                <Search
                  size={14}
                  className="flex-none text-subtle"
                  aria-hidden="true"
                />
                <input
                  ref={searchInputRef}
                  type="text"
                  role="combobox"
                  aria-expanded="true"
                  aria-controls={listId}
                  aria-activedescendant={
                    safeActiveId ? optionId(safeActiveId) : undefined
                  }
                  aria-label={t('herdr.past.searchAria')}
                  placeholder={t('herdr.past.searchPlaceholder')}
                  className="min-w-0 flex-1 border-0 bg-transparent p-0 text-[13px] text-ink placeholder:text-subtle focus-visible:outline-none focus-visible:shadow-none"
                  data-past-archived-search="true"
                  value={query}
                  onCompositionStart={() => {
                    composingRef.current = true
                  }}
                  onCompositionEnd={() => {
                    composingRef.current = false
                  }}
                  onChange={(event) => setQuery(event.target.value)}
                />
                {query.length > 0 ? (
                  <button
                    type="button"
                    className="grid size-5 flex-none place-items-center rounded-[var(--vela-radius-round)] border-0 bg-transparent p-0 text-subtle cursor-default hover:bg-fill-quiet hover:text-ink"
                    aria-label={t('herdr.past.clearSearchAria')}
                    data-past-archived-clear-search="true"
                    onClick={() => {
                      setQuery('')
                      searchInputRef.current?.focus({ preventScroll: true })
                    }}
                  >
                    <X size={12} aria-hidden="true" />
                  </button>
                ) : null}
              </div>

              {engineCounts.engines.length > 0 ? (
                <fieldset
                  className="m-0 flex flex-wrap items-center gap-1.5 border-0 p-0"
                  aria-label={t('herdr.past.filterEnginesAria')}
                  data-past-archived-engine-pills="true"
                >
                  <button
                    type="button"
                    aria-pressed={engineFilter === null}
                    data-past-archived-engine="all"
                    className={cn(
                      'inline-flex h-[24px] items-center gap-1.5 rounded-[var(--vela-radius-pill)] border-0 px-2.5 text-[11.5px] font-medium cursor-default [transition:background-color_120ms_var(--vela-ease-standard),color_120ms_var(--vela-ease-standard)]',
                      engineFilter === null
                        ? 'bg-nav-selected text-on-nav-selected dark:shadow-[inset_0_0_0_0.5px_var(--vela-nav-selected-edge)]'
                        : 'bg-fill-quiet text-muted hover:bg-sidebar-hover hover:text-ink',
                    )}
                    onClick={() => setEngineFilter(null)}
                  >
                    <span>{t('herdr.past.allEngines')}</span>
                    <span className="font-mono text-[10.5px] tabular-nums opacity-75">
                      {engineCounts.total}
                    </span>
                  </button>
                  {engineCounts.engines.map((pill) => {
                    const selected = engineFilter === pill.engine
                    return (
                      <button
                        key={pill.engine}
                        type="button"
                        aria-pressed={selected}
                        data-past-archived-engine={pill.engine}
                        className={cn(
                          'inline-flex h-[24px] items-center gap-1.5 rounded-[var(--vela-radius-pill)] border-0 px-2.5 text-[11.5px] font-medium cursor-default [transition:background-color_120ms_var(--vela-ease-standard),color_120ms_var(--vela-ease-standard)]',
                          selected
                            ? 'bg-nav-selected text-on-nav-selected dark:shadow-[inset_0_0_0_0.5px_var(--vela-nav-selected-edge)]'
                            : 'bg-fill-quiet text-muted hover:bg-sidebar-hover hover:text-ink',
                        )}
                        onClick={() =>
                          setEngineFilter(selected ? null : pill.engine)
                        }
                      >
                        <AgentIcon engine={pill.engine} size={12} />
                        <span>{pill.label}</span>
                        <span className="font-mono text-[10.5px] tabular-nums opacity-75">
                          {pill.count}
                        </span>
                      </button>
                    )
                  })}
                </fieldset>
              ) : null}
            </header>

            {inlineError ? (
              <div
                className="flex flex-none items-center justify-between gap-2 border-b border-hairline bg-surface-subtle px-5 py-2 text-[12px] text-accent-ink"
                role="alert"
                data-past-archived-inline-error="true"
              >
                <span className="min-w-0 truncate">{inlineError}</span>
                {actionError ? (
                  <button
                    type="button"
                    className="grid size-5 flex-none place-items-center rounded-[var(--vela-radius-sm)] border-0 bg-transparent p-0 text-accent-ink cursor-default hover:bg-fill-quiet"
                    aria-label={t('common.action.close')}
                    onClick={() => setActionError(null)}
                  >
                    <X size={12} aria-hidden="true" />
                  </button>
                ) : (
                  <Button
                    type="button"
                    variant="secondary"
                    size="sm"
                    onClick={triggerRefresh}
                  >
                    <RotateCcw size={12} aria-hidden="true" />
                    <span>{t('common.action.retry')}</span>
                  </Button>
                )}
              </div>
            ) : null}

            <PastArchivedListBody
              listId={listId}
              showColdLoading={showColdLoading}
              showColdError={showColdError}
              errorText={cache.error}
              hasWarmItems={hasWarmItems}
              groups={groups}
              isSearching={isSearching}
              collapsedGroups={collapsedGroups}
              safeActiveId={safeActiveId}
              busyId={busyId}
              nowMs={nowMs}
              optionId={optionId}
              onRetry={triggerRefresh}
              onClearFilters={clearFilters}
              onToggleGroup={toggleGroup}
              onHoverId={(id) => {
                if (activeId !== id) setActiveId(id)
              }}
              onPreview={handlePreview}
              onReopen={(chat) => {
                void handleReopen(chat)
              }}
              onRemove={(chat) => {
                void handleRemove(chat)
              }}
            />

            <footer className="flex h-[32px] flex-none items-center justify-between gap-2 border-t border-hairline px-4 text-[11px] tabular-nums text-subtle">
              <span className="truncate">{t('herdr.past.footerHints')}</span>
              <span className="flex-none">
                {t('herdr.past.countSummary', { count: filteredTotal })}
              </span>
            </footer>
          </DialogPrimitive.Content>
        </DialogPrimitive.Portal>
      ) : null}
    </DialogPrimitive.Root>
  )
}
