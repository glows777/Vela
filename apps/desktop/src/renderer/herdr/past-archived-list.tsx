/**
 * Workspace-grouped list body and interactive rows for `PastArchivedDialog`.
 */

import {
  Archive,
  ArchiveRestore,
  ChevronRight,
  EyeOff,
  Folder,
  MessageSquareDashed,
  RotateCcw,
  Search,
  Server,
  Trash2,
} from 'lucide-react'
import type { HerdrArchivedChat } from '../../shared/herdr.ts'
import { AgentIcon } from '../components/agent-icon.tsx'
import { useI18n } from '../i18n.tsx'
import { Button } from '../ui/button.tsx'
import { cn } from '../ui/cn.ts'
import { Collapsible } from '../ui/collapsible.tsx'
import { StatusMark } from '../ui/status-mark.tsx'
import { formatHerdrRelativeTime } from './herdr-sidebar-sort.ts'
import {
  isPastSessionChat,
  type PastArchivedWorkspaceGroup,
} from './past-archived-model.ts'
import { formatHerdrCwd } from './view-helpers.ts'

export function PastArchivedListBody({
  listId,
  showColdLoading,
  showColdError,
  errorText,
  hasWarmItems,
  groups,
  isSearching,
  collapsedGroups,
  safeActiveId,
  busyId,
  nowMs,
  optionId,
  onRetry,
  onClearFilters,
  onToggleGroup,
  onHoverId,
  onPreview,
  onReopen,
  onRemove,
}: {
  listId: string
  showColdLoading: boolean
  showColdError: boolean
  errorText: string | null
  hasWarmItems: boolean
  groups: readonly PastArchivedWorkspaceGroup[]
  isSearching: boolean
  collapsedGroups: Readonly<Record<string, boolean>>
  safeActiveId: string | null
  busyId: string | null
  nowMs: number
  optionId: (archiveId: string) => string
  onRetry: () => void
  onClearFilters: () => void
  onToggleGroup: (key: string) => void
  onHoverId: (archiveId: string) => void
  onPreview: (chat: HerdrArchivedChat) => void
  onReopen: (chat: HerdrArchivedChat) => void
  onRemove: (chat: HerdrArchivedChat) => void
}) {
  const { t } = useI18n()

  return (
    <div
      id={listId}
      role="listbox"
      aria-label={t('herdr.past.listAria')}
      className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-3 py-2.5"
      data-past-archived-list="true"
    >
      {showColdLoading ? (
        <div
          className="flex h-full flex-col items-center justify-center gap-2.5 p-8 text-center text-[13px] text-muted"
          role="status"
          aria-busy="true"
        >
          <StatusMark state="loading" size={16} />
          <span>{t('herdr.past.loading')}</span>
        </div>
      ) : showColdError ? (
        <div className="flex h-full flex-col items-center justify-center gap-2.5 p-8 text-center">
          <MessageSquareDashed
            size={22}
            className="text-subtle"
            aria-hidden="true"
          />
          <p className="m-0 text-[13.5px] font-medium text-ink">
            {t('herdr.past.loadFailed')}
          </p>
          <p className="m-0 max-w-[380px] text-[12px] text-muted">
            {errorText}
          </p>
          <Button
            type="button"
            variant="secondary"
            size="sm"
            data-past-archived-retry="true"
            onClick={onRetry}
          >
            <RotateCcw size={13} aria-hidden="true" />
            <span>{t('common.action.retry')}</span>
          </Button>
        </div>
      ) : !hasWarmItems ? (
        <div className="flex h-full flex-col items-center justify-center gap-2 p-8 text-center">
          <Archive size={22} className="text-subtle" aria-hidden="true" />
          <p className="m-0 text-[13.5px] font-medium text-ink">
            {t('herdr.past.emptyTitle')}
          </p>
          <p className="m-0 max-w-[380px] text-[12px] text-muted">
            {t('herdr.past.emptyHint')}
          </p>
        </div>
      ) : groups.length === 0 ? (
        <div className="flex h-full flex-col items-center justify-center gap-2.5 p-8 text-center">
          <Search size={20} className="text-subtle" aria-hidden="true" />
          <p className="m-0 text-[13px] text-muted">
            {t('herdr.past.noMatches')}
          </p>
          <Button
            type="button"
            variant="secondary"
            size="sm"
            data-past-archived-clear-filters="true"
            onClick={onClearFilters}
          >
            {t('herdr.past.clearFilters')}
          </Button>
        </div>
      ) : (
        groups.map((group) => {
          const isCollapsed =
            !isSearching && Boolean(collapsedGroups[group.key])
          const formattedPath = formatHerdrCwd(group.cwd)
          return (
            <section
              key={group.key}
              className="mb-2 last:mb-0"
              aria-label={group.label}
              data-past-archived-group={group.key}
              data-past-archived-machine={group.machine ?? 'local'}
            >
              <button
                type="button"
                className="flex w-full items-center gap-1.5 rounded-[7px] border-0 bg-transparent px-2 py-1.5 text-left text-[11.5px] font-semibold text-muted cursor-default [transition:background-color_120ms_var(--vela-ease-standard),color_120ms_var(--vela-ease-standard)] hover:bg-fill-quiet hover:text-ink"
                aria-expanded={!isCollapsed}
                data-past-archived-group-toggle={group.key}
                onClick={() => onToggleGroup(group.key)}
              >
                <ChevronRight
                  size={12}
                  className="flex-none text-subtle [transition:transform_180ms_var(--vela-ease-standard)] data-[open=true]:[transform:rotate(90deg)]"
                  data-open={!isCollapsed}
                  aria-hidden="true"
                />
                <Folder
                  size={12}
                  className="flex-none text-subtle"
                  aria-hidden="true"
                />
                <span className="max-w-[200px] flex-none truncate text-ink">
                  {group.label}
                </span>
                {group.machine ? (
                  <span
                    className="inline-flex flex-none items-center gap-1 rounded-[5px] bg-fill-quiet px-1.5 py-[1px] font-mono text-[10px] font-medium text-muted"
                    data-past-archived-machine-badge={group.machine}
                  >
                    <Server size={9.5} aria-hidden="true" />
                    <span>{group.machine}</span>
                  </span>
                ) : null}
                {formattedPath ? (
                  <span className="hidden min-w-0 flex-1 truncate font-mono text-[10.5px] font-normal text-subtle sm:inline">
                    {formattedPath}
                  </span>
                ) : null}
                <span className="ml-auto flex-none font-mono text-[10.5px] font-medium tabular-nums text-subtle">
                  {group.items.length}
                </span>
              </button>

              <Collapsible open={!isCollapsed}>
                <ul className="m-0 mt-0.5 flex list-none flex-col gap-[2px] p-0">
                  {group.items.map((chat) => {
                    const isPast = isPastSessionChat(chat)
                    const isActive = safeActiveId === chat.id
                    const busy = busyId === chat.id
                    const rel = formatHerdrRelativeTime(
                      chat.archivedAt,
                      nowMs,
                      t,
                    )
                    return (
                      <li
                        key={chat.id}
                        className="group/past-row relative min-w-0"
                        data-past-archived-item={chat.id}
                        data-past-archived-source={isPast ? 'past' : 'archived'}
                        data-active={isActive ? 'true' : undefined}
                      >
                        <button
                          id={optionId(chat.id)}
                          type="button"
                          role="option"
                          aria-selected={isActive}
                          tabIndex={-1}
                          className={cn(
                            'flex min-h-[38px] w-full min-w-0 items-center gap-2.5 rounded-[9px] border-0 px-2.5 py-1.5 text-left cursor-default [transition:background-color_100ms_var(--vela-ease-standard)]',
                            chat.canReopen
                              ? 'group-hover/past-row:pr-[122px] group-focus-within/past-row:pr-[122px] group-data-[active=true]/past-row:pr-[122px]'
                              : 'group-hover/past-row:pr-[42px] group-focus-within/past-row:pr-[42px] group-data-[active=true]/past-row:pr-[42px]',
                            isActive
                              ? 'bg-nav-selected text-on-nav-selected dark:shadow-[inset_0_0_0_0.5px_var(--vela-nav-selected-edge)]'
                              : 'bg-transparent text-ink hover:bg-fill-quiet',
                          )}
                          onPointerMove={() => onHoverId(chat.id)}
                          onClick={() => onPreview(chat)}
                        >
                          <AgentIcon
                            engine={chat.engine}
                            size={15}
                            className="flex-none"
                          />
                          <span className="flex min-w-0 flex-1 items-center gap-1.5">
                            <span className="min-w-0 truncate text-[13px] font-medium">
                              {chat.title}
                            </span>
                            {isPast ? (
                              <span
                                className={cn(
                                  'inline-flex flex-none items-center rounded-[var(--vela-radius-pill)] border px-1.5 py-[1px] text-[10px] font-medium leading-tight',
                                  isActive
                                    ? 'border-hairline bg-paper/75 text-inherit'
                                    : 'border-hairline bg-fill-quiet text-muted',
                                )}
                                data-past-tag="true"
                              >
                                {t('herdr.archive.pastBadge')}
                              </span>
                            ) : null}
                          </span>
                          <span
                            className={cn(
                              'flex-none font-mono text-[11px] tabular-nums [transition:opacity_100ms_var(--vela-ease-standard)] group-hover/past-row:opacity-0 group-focus-within/past-row:opacity-0 group-data-[active=true]/past-row:opacity-0',
                              isActive
                                ? 'text-on-nav-selected-hint'
                                : 'text-subtle',
                            )}
                          >
                            {rel}
                          </span>
                        </button>

                        <div className="pointer-events-none absolute right-2 top-1/2 z-[2] flex -translate-y-1/2 items-center gap-1 opacity-0 [transition:opacity_100ms_var(--vela-ease-standard)] group-hover/past-row:pointer-events-auto group-hover/past-row:opacity-100 group-focus-within/past-row:pointer-events-auto group-focus-within/past-row:opacity-100 group-data-[active=true]/past-row:pointer-events-auto group-data-[active=true]/past-row:opacity-100">
                          {chat.canReopen ? (
                            <button
                              type="button"
                              disabled={busyId !== null}
                              data-past-archived-action="reopen"
                              aria-label={t('herdr.archive.reopen')}
                              title={t('herdr.archive.reopen')}
                              className="inline-flex h-[24px] items-center gap-1 rounded-[var(--vela-radius-pill)] border border-hairline bg-paper px-2 text-[11px] font-medium text-ink cursor-default shadow-[0_1px_2px_rgba(0,0,0,0.04)] hover:border-line hover:bg-canvas disabled:opacity-45"
                              onClick={(event) => {
                                event.stopPropagation()
                                onReopen(chat)
                              }}
                            >
                              {busy ? (
                                <StatusMark state="loading" size={11} />
                              ) : (
                                <ArchiveRestore
                                  size={11.5}
                                  aria-hidden="true"
                                />
                              )}
                              <span>{t('herdr.archive.reopen')}</span>
                            </button>
                          ) : null}
                          <button
                            type="button"
                            disabled={busyId !== null}
                            data-past-archived-action={
                              isPast ? 'hide' : 'forget'
                            }
                            aria-label={
                              isPast
                                ? t('herdr.archive.hide')
                                : t('herdr.archive.forget')
                            }
                            title={
                              isPast
                                ? t('herdr.archive.hideTooltip')
                                : t('herdr.archive.forgetTooltip')
                            }
                            className={cn(
                              'grid size-[24px] place-items-center rounded-[7px] border border-hairline bg-paper p-0 text-muted cursor-default shadow-[0_1px_2px_rgba(0,0,0,0.04)] hover:border-line hover:bg-canvas disabled:opacity-45',
                              isPast
                                ? 'hover:text-ink'
                                : 'hover:text-accent-ink',
                            )}
                            onClick={(event) => {
                              event.stopPropagation()
                              onRemove(chat)
                            }}
                          >
                            {isPast ? (
                              <EyeOff size={12} aria-hidden="true" />
                            ) : (
                              <Trash2 size={12} aria-hidden="true" />
                            )}
                          </button>
                        </div>
                      </li>
                    )
                  })}
                </ul>
              </Collapsible>
            </section>
          )
        })
      )}
    </div>
  )
}
