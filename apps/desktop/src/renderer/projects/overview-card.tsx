/**
 * Symmetric right floating `Overview` card (`440px`, `14px` radius paper surface;
 * `<= 980px` drawer overlay) with strictly 3 underline tabs (`Threads`, `Library`
 * slot for E3, `Routines` slot for E3) and in-place pure-conversation drill-down.
 */

import { Plus, Search, X } from 'lucide-react'
import { type ReactNode, useState } from 'react'
import type { HerdrTerminal } from '../../shared/herdr.ts'
import type {
  ProjectRecord,
  ProjectThreadRef,
  ProjectThreadTodoSummary,
} from '../../shared/projects.ts'
import { useI18n } from '../i18n.tsx'
import { OverviewThreadsTab } from './overview-threads.tsx'
import { projectStyles as styles } from './project-styles.ts'
import type { ProjectThreadWorktreeMeta } from './projects-worktree-meta.ts'
import { ThreadDrilldown } from './thread-drilldown.tsx'

export type OverviewTabId = 'threads' | 'library' | 'routines'

export function OverviewCard({
  project,
  open,
  activeTab,
  onTabChange,
  threads,
  activeThreadId,
  fullscreenThreadId,
  terminalsByAddress,
  todosByThreadId,
  worktreeMetaById,
  librarySlot,
  routinesSlot,
  onSelectThread,
  onBackToThreads,
  onOpenNewThread,
  onOpenFullscreen,
  onClose,
}: {
  project: ProjectRecord
  open: boolean
  activeTab: OverviewTabId
  onTabChange: (tab: OverviewTabId) => void
  threads: readonly ProjectThreadRef[]
  activeThreadId: string | null
  fullscreenThreadId: string | null
  terminalsByAddress: ReadonlyMap<string, HerdrTerminal>
  todosByThreadId: Readonly<Record<string, ProjectThreadTodoSummary | null>>
  worktreeMetaById: ReadonlyMap<string, ProjectThreadWorktreeMeta>
  librarySlot?: ReactNode
  routinesSlot?: ReactNode
  onSelectThread: (threadId: string) => void
  onBackToThreads: () => void
  onOpenNewThread: () => void
  onOpenFullscreen: (threadId: string) => void
  onClose: () => void
}) {
  const { t } = useI18n()
  const [searchOpen, setSearchOpen] = useState(false)
  const [searchQuery, setSearchQuery] = useState('')

  if (!open) return null

  const activeThread = activeThreadId
    ? (threads.find((item) => item.id === activeThreadId) ?? null)
    : null

  return (
    <>
      <div className={styles.rightScrim} aria-hidden="true" onClick={onClose} />
      <aside
        className={styles.rightWrap}
        data-project-overview="true"
        aria-label={t('projects.v2.overview.aria')}
      >
        <div className={styles.rightCard}>
          {activeThread ? (
            <ThreadDrilldown
              key={activeThread.id}
              projectSlug={project.slug}
              thread={activeThread}
              terminal={terminalsByAddress.get(activeThread.terminalAddress)}
              todoSummary={todosByThreadId[activeThread.id] ?? null}
              fullscreenOpen={fullscreenThreadId === activeThread.id}
              onBack={onBackToThreads}
              onCloseOverview={onClose}
              onOpenFullscreen={() => onOpenFullscreen(activeThread.id)}
            />
          ) : (
            <>
              <header className={styles.rightHead}>
                <div
                  className={styles.rightTabs}
                  role="tablist"
                  aria-label={t('projects.v2.overview.tabsAria')}
                >
                  {(
                    [
                      ['threads', t('projects.v2.overview.tabThreads')],
                      ['library', t('projects.v2.overview.tabLibrary')],
                      ['routines', t('projects.v2.overview.tabRoutines')],
                    ] as const
                  ).map(([id, label]) => (
                    <button
                      key={id}
                      type="button"
                      role="tab"
                      aria-selected={activeTab === id}
                      data-active={activeTab === id ? 'true' : undefined}
                      data-overview-tab={id}
                      className={styles.rightTab}
                      onClick={() => onTabChange(id)}
                    >
                      {label}
                    </button>
                  ))}
                </div>
                <div className={styles.rightHeadActions}>
                  {activeTab === 'threads' ? (
                    <>
                      <button
                        type="button"
                        className={styles.iconBtn}
                        data-active={searchOpen ? 'true' : undefined}
                        aria-label={t('projects.v2.threads.searchToggleAria')}
                        title={t('projects.v2.threads.searchToggleAria')}
                        data-overview-search-toggle="true"
                        onClick={() => {
                          setSearchOpen((prev) => {
                            if (prev) setSearchQuery('')
                            return !prev
                          })
                        }}
                      >
                        <Search size={14} aria-hidden="true" />
                      </button>
                      <button
                        type="button"
                        className={styles.iconBtn}
                        aria-label={t('projects.v2.threads.newThreadAria')}
                        title={t('projects.v2.threads.newThreadAria')}
                        data-overview-new-thread="true"
                        onClick={onOpenNewThread}
                      >
                        <Plus size={14} aria-hidden="true" />
                      </button>
                    </>
                  ) : null}
                  <button
                    type="button"
                    className={styles.iconBtn}
                    aria-label={t('projects.v2.overview.closeAria')}
                    title={t('projects.v2.overview.closeAria')}
                    data-overview-close="true"
                    onClick={onClose}
                  >
                    <X size={14} aria-hidden="true" />
                  </button>
                </div>
              </header>

              {activeTab === 'threads' ? (
                <div className={styles.rightBody} data-overview-body="threads">
                  <OverviewThreadsTab
                    threads={threads}
                    terminalsByAddress={terminalsByAddress}
                    todosByThreadId={todosByThreadId}
                    worktreeMetaById={worktreeMetaById}
                    searchOpen={searchOpen}
                    searchQuery={searchQuery}
                    onSearchQueryChange={setSearchQuery}
                    onOpenThread={onSelectThread}
                  />
                </div>
              ) : activeTab === 'library' ? (
                (librarySlot ?? (
                  <div
                    className="flex flex-1 flex-col items-center justify-center p-6 text-center text-[12.5px] text-subtle"
                    data-overview-slot="library"
                  >
                    <p className="m-0">
                      {t('projects.v2.overview.librarySlotEmpty', {
                        slug: project.slug,
                      })}
                    </p>
                  </div>
                ))
              ) : (
                (routinesSlot ?? (
                  <div
                    className="flex flex-1 flex-col items-center justify-center p-6 text-center text-[12.5px] text-subtle"
                    data-overview-slot="routines"
                  >
                    <p className="m-0">
                      {t('projects.v2.overview.routinesSlotEmpty')}
                    </p>
                  </div>
                ))
              )}
            </>
          )}
        </div>
      </aside>
    </>
  )
}
