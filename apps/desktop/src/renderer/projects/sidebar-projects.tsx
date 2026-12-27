/**
 * Left floating sidebar `PROJECTS` v2 section.
 *
 * Strictly 1 row per Project:
 * - Folder icon + project name + single right status indicator:
 *   - Red accent numeric badge when `Waiting on you > 0`
 *   - Quiet green dot when `Working > 0` (and `Waiting on you === 0`)
 *   - Blank otherwise
 * - NEVER flattens child threads into the left sidebar!
 * - Right-click menu: Open, Pin/Unpin, Rename, Project Settings, Archive, Delete
 *   (Delete runs `inspectWorktree` dirty/unmerged safety check).
 */

import { Folder, Pin, Plus } from 'lucide-react'
import { useEffect, useState } from 'react'
import type { HerdrTerminal } from '../../shared/herdr.ts'
import type { ProjectRecord } from '../../shared/projects.ts'
import { errorMessage } from '../errors.ts'
import {
  MAX_SIDEBAR_JUMP_TARGETS,
  registerSidebarJumpTargets,
} from '../frame/sidebar-jump.ts'
import { styles as sidebarStyles } from '../frame/sidebar-styles.ts'
import { RenameFieldDialog } from '../herdr/rename-field-dialog.tsx'
import { useI18n } from '../i18n.tsx'
import { cn } from '../ui/cn.ts'
import { NavPill } from '../ui/nav-pill.tsx'
import { vela } from '../vela.ts'
import { DeleteProjectV2Dialog } from './project-crud-dialogs.tsx'
import { archiveProjectV2, updateProjectV2 } from './projects-actions.ts'
import {
  computeProjectThreadCounts,
  shallowEqual,
  useProjectsSelector,
} from './projects-store.ts'

const SIDEBAR_PILL_ID = 'sidebar-nav-pill'

export function SidebarProjectsV2({
  current,
  showJumpBadges,
  herdrTerminals,
  onSelectProject,
  onNewProject,
  onOpenProjectSettings,
  onProjectRemoved,
}: {
  current: string
  showJumpBadges: boolean
  herdrTerminals?: readonly HerdrTerminal[]
  onSelectProject: (slug: string) => void
  onNewProject: () => void
  onOpenProjectSettings?: (slug: string) => void
  onProjectRemoved?: (slug: string) => void
}) {
  const { t } = useI18n()
  const slice = useProjectsSelector(
    (snap) => ({
      projects: snap.projects,
      detailsBySlug: snap.detailsBySlug,
    }),
    shallowEqual,
  )
  const [renameTarget, setRenameTarget] = useState<ProjectRecord | null>(null)
  const [deleteTarget, setDeleteTarget] = useState<ProjectRecord | null>(null)
  const [actionError, setActionError] = useState<string | null>(null)

  useEffect(() => {
    registerSidebarJumpTargets(
      'projects',
      slice.projects.slice(0, MAX_SIDEBAR_JUMP_TARGETS).map((project) => ({
        key: `project-v2:${project.slug}`,
        activate: () => onSelectProject(project.slug),
      })),
    )
    return () => registerSidebarJumpTargets('projects', [])
  }, [slice.projects, onSelectProject])

  const handleContextMenu = async (project: ProjectRecord) => {
    const action = await vela.showContextMenu([
      { id: 'open', label: t('nav.sidebar.contextOpenProject') },
      {
        id: 'pin',
        label: project.pinned
          ? t('projects.v2.sidebar.unpin')
          : t('projects.v2.sidebar.pin'),
      },
      { id: 'rename', label: t('projects.v2.sidebar.rename') },
      ...(onOpenProjectSettings
        ? [{ id: 'settings', label: t('nav.sidebar.contextProjectSettings') }]
        : []),
      { type: 'separator' },
      { id: 'archive', label: t('projects.v2.sidebar.archive') },
      { id: 'delete', label: t('projects.v2.sidebar.delete') },
    ])
    if (!action) return
    setActionError(null)
    try {
      if (action === 'open') onSelectProject(project.slug)
      else if (action === 'pin') {
        await updateProjectV2(project.slug, { pinned: !project.pinned })
      } else if (action === 'rename') {
        setRenameTarget(project)
      } else if (action === 'settings') {
        onOpenProjectSettings?.(project.slug)
      } else if (action === 'archive') {
        await archiveProjectV2(project.slug)
        onProjectRemoved?.(project.slug)
      } else if (action === 'delete') {
        setDeleteTarget(project)
      }
    } catch (cause) {
      setActionError(errorMessage(cause))
    }
  }

  return (
    <section
      className={sidebarStyles.projects}
      aria-label={t('nav.sidebar.projects')}
      data-sidebar-projects-v2="true"
    >
      <div
        className={sidebarStyles.sectionHead}
        data-empty={slice.projects.length === 0 ? 'true' : undefined}
      >
        <h2 className={sidebarStyles.label}>{t('nav.sidebar.projects')}</h2>
        <button
          type="button"
          className={sidebarStyles.add}
          aria-label={t('nav.sidebar.newProject')}
          data-sidebar-new-project-v2="true"
          onClick={onNewProject}
        >
          <Plus size={14} aria-hidden="true" />
        </button>
      </div>

      {actionError ? (
        <p
          className="m-0 mx-[6px] mb-1 px-2 py-1 rounded-[7px] bg-need-soft text-accent-ink text-[11.5px]"
          role="alert"
          data-sidebar-projects-error="true"
        >
          {actionError}
        </p>
      ) : null}

      {slice.projects.length === 0 ? (
        <p className={sidebarStyles.empty}>{t('nav.sidebar.noProjects')}</p>
      ) : (
        <ul className={sidebarStyles.list}>
          {slice.projects.map((project, index) => {
            const detail = slice.detailsBySlug[project.slug]
            const pendingP2P = (detail?.pendingP2PApprovals ?? []).filter(
              (r) => r.status === 'pending',
            ).length
            const counts = computeProjectThreadCounts(
              detail?.threads ?? [],
              herdrTerminals,
              pendingP2P,
              detail?.project.mainTerminalAddress ??
                project.mainTerminalAddress,
            )
            const isCurrent = current === `project-v2:${project.slug}`
            const jumpIndex =
              index < MAX_SIDEBAR_JUMP_TARGETS ? index + 1 : undefined
            const showJump = showJumpBadges && jumpIndex !== undefined

            return (
              <li key={project.slug}>
                <button
                  type="button"
                  className={cn(sidebarStyles.row, sidebarStyles.rowPill)}
                  data-sidebar-project-v2={project.slug}
                  data-sidebar-jump-index={jumpIndex}
                  aria-current={isCurrent ? 'page' : undefined}
                  title={project.repos[0]?.path || project.name}
                  onClick={() => onSelectProject(project.slug)}
                  onContextMenu={(event) => {
                    event.preventDefault()
                    void handleContextMenu(project)
                  }}
                >
                  {isCurrent ? (
                    <NavPill
                      layoutId={SIDEBAR_PILL_ID}
                      dependency={current}
                      className={sidebarStyles.navPill}
                    />
                  ) : null}
                  <span className={sidebarStyles.icon} aria-hidden="true">
                    <Folder size={15} />
                  </span>
                  <span className={sidebarStyles.rowLabel}>{project.name}</span>
                  {project.pinned ? (
                    <Pin
                      size={10}
                      className="relative z-[1] flex-none text-subtle opacity-70"
                      aria-label={t('projects.v2.sidebar.pinnedAria')}
                    />
                  ) : null}
                  {showJump ? (
                    <span
                      className={sidebarStyles.jumpBadge}
                      data-sidebar-jump-badge={jumpIndex}
                      aria-hidden="true"
                    >
                      {jumpIndex}
                    </span>
                  ) : counts.waiting > 0 ? (
                    <span
                      className={sidebarStyles.badge}
                      data-project-waiting-badge={counts.waiting}
                      aria-hidden="true"
                    >
                      {counts.waiting}
                    </span>
                  ) : counts.working > 0 ? (
                    <span
                      className={cn(
                        sidebarStyles.dot,
                        sidebarStyles.dot_running,
                      )}
                      data-project-working-dot="true"
                      aria-hidden="true"
                    />
                  ) : null}
                </button>
              </li>
            )
          })}
        </ul>
      )}

      <RenameFieldDialog
        open={renameTarget !== null}
        targetKey={renameTarget?.slug ?? null}
        initialValue={renameTarget?.name ?? ''}
        autoSelect
        title={t('projects.v2.rename.title')}
        fieldLabel={t('projects.v2.rename.fieldLabel')}
        fieldNote=""
        placeholder={t('projects.v2.newProject.namePlaceholder')}
        onOpenChange={(open) => {
          if (!open) setRenameTarget(null)
        }}
        onSave={async (nextName) => {
          if (!renameTarget) return false
          await updateProjectV2(renameTarget.slug, { name: nextName })
          return undefined
        }}
      />

      <DeleteProjectV2Dialog
        project={deleteTarget}
        threads={
          deleteTarget
            ? (slice.detailsBySlug[deleteTarget.slug]?.threads ?? [])
            : []
        }
        onCancel={() => setDeleteTarget(null)}
        onDeleted={(slug) => {
          setDeleteTarget(null)
          onProjectRemoved?.(slug)
        }}
      />
    </section>
  )
}
