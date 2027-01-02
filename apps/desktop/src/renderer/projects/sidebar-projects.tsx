/**
 * Left floating sidebar `PROJECTS` section with multi-host aggregation:
 * - Zero-noise when 0 remote hosts are configured (100% identical to single-host layout).
 * - When >= 1 remote host exists: local projects stay directly at the top under
 *   `PROJECTS`; each remote host renders a quiet collapsible sub-header row
 *   (`<hostName>` + status dot + collapsed Pack A StatusMark + hover `+` button)
 *   with nested single-row project pills using Pack A `<StatusMark />` indicators.
 * - Right-click menu honestly gates local-only `Delete…` on remote projects.
 */

import { ChevronRight, Folder, Monitor, Pin, Plus } from 'lucide-react'
import { useEffect, useMemo, useState } from 'react'
import type { HerdrTerminal } from '../../shared/herdr.ts'
import type { TranslateFn } from '../../shared/i18n/index.ts'
import type { ProjectRecord } from '../../shared/projects.ts'
import {
  createDefaultRemoteHostStatus,
  isLocalProjectHostId,
  type ProjectKey,
  type RemoteHostSummary,
} from '../../shared/remote-hosts.ts'
import { RenameFieldDialog } from '../conversation-chrome/rename-field-dialog.tsx'
import { errorMessage } from '../errors.ts'
import {
  MAX_SIDEBAR_JUMP_TARGETS,
  registerSidebarJumpTargets,
} from '../frame/sidebar-jump.ts'
import { styles as sidebarStyles } from '../frame/sidebar-styles.ts'
import { useI18n } from '../i18n.tsx'
import { cn } from '../ui/cn.ts'
import { Collapsible } from '../ui/collapsible.tsx'
import { NavPill } from '../ui/nav-pill.tsx'
import { StatusMark } from '../ui/status-mark.tsx'
import { vela } from '../vela.ts'
import { DeleteProjectDialog } from './project-crud-dialogs.tsx'
import { archiveProject, updateProject } from './projects-actions.ts'
import {
  computeProjectThreadCounts,
  mergeProjectStatusMark,
  type ProjectHerdrStatusContext,
  type ProjectSidebarStatusMark,
  projectRecordKey,
  refreshRemoteHostProjects,
  resolveProjectSidebarStatusMark,
  shallowEqual,
  useProjectsSelector,
} from './projects-store.ts'
import { RemoteHostStatusDot } from './remote-host-strip.tsx'
import { useRemoteHostsSelector } from './remote-hosts-store.ts'

const SIDEBAR_PILL_ID = 'sidebar-nav-pill'
const REMOTE_HOSTS_COLLAPSED_KEY = 'vela:projects-sidebar-hosts-collapsed'

function loadCollapsedHosts(): Record<string, boolean> {
  if (typeof localStorage === 'undefined') return {}
  try {
    const parsed: unknown = JSON.parse(
      localStorage.getItem(REMOTE_HOSTS_COLLAPSED_KEY) ?? '',
    )
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return {}
    }
    return Object.fromEntries(
      Object.entries(parsed).filter(([, val]) => typeof val === 'boolean'),
    ) as Record<string, boolean>
  } catch {
    return {}
  }
}

function saveCollapsedHosts(next: Record<string, boolean>): void {
  if (typeof localStorage === 'undefined') return
  try {
    localStorage.setItem(REMOTE_HOSTS_COLLAPSED_KEY, JSON.stringify(next))
  } catch {
    // Ignore storage quota or security errors.
  }
}

function buildFallbackHostSummary(
  hostId: string,
  hostName?: string,
): RemoteHostSummary {
  return {
    id: hostId,
    name: hostName || hostId,
    baseUrl: '',
    serverId: hostId,
    source: 'manual',
    addedAt: 0,
    updatedAt: 0,
    status: { ...createDefaultRemoteHostStatus(), state: 'connected' },
    hasToken: true,
    tokenStorage: 'safeStorage',
  }
}

function projectStatusSrLabel(
  mark: ProjectSidebarStatusMark,
  waitingCount: number,
  t: TranslateFn,
): string {
  if (mark === 'blocked') {
    return waitingCount > 0
      ? t('projects.sidebar.statusSr.waitingCount', { count: waitingCount })
      : t('herdr.sidebar.statusSr.blocked')
  }
  if (mark === 'working') return t('herdr.sidebar.statusSr.working')
  return t('herdr.sidebar.statusSr.thinking')
}

export function SidebarProjects({
  current,
  showJumpBadges,
  herdrTerminals,
  herdrContext,
  onSelectProject,
  onNewProject,
  onOpenRemoteScreen,
  onOpenProjectSettings,
  onProjectRemoved,
}: {
  current: string
  showJumpBadges: boolean
  herdrTerminals?: readonly HerdrTerminal[]
  herdrContext?: ProjectHerdrStatusContext
  onSelectProject: (projectKey: ProjectKey) => void
  onNewProject: (hostId?: string) => void
  onOpenRemoteScreen?: (hostId: string) => void
  onOpenProjectSettings?: (projectKey: ProjectKey) => void
  onProjectRemoved?: (projectKey: ProjectKey) => void
}) {
  const { t } = useI18n()
  const slice = useProjectsSelector(
    (snap) => ({
      projects: snap.projects,
      detailsByKey: snap.detailsByKey,
      hostErrorsByHostId: snap.hostErrorsByHostId,
    }),
    shallowEqual,
  )
  const remoteHosts = useRemoteHostsSelector((snap) => snap.hosts, shallowEqual)
  const [collapsedHosts, setCollapsedHosts] =
    useState<Record<string, boolean>>(loadCollapsedHosts)
  const [renameTarget, setRenameTarget] = useState<ProjectRecord | null>(null)
  const [deleteTarget, setDeleteTarget] = useState<ProjectRecord | null>(null)
  const [actionError, setActionError] = useState<string | null>(null)

  const { localProjects, remoteGroups, remoteHostsById, orderedProjects } =
    useMemo(() => {
      const local: ProjectRecord[] = []
      const remoteByHost = new Map<string, ProjectRecord[]>()
      for (const project of slice.projects) {
        if (isLocalProjectHostId(project.hostId)) {
          local.push(project)
        } else {
          const hid = project.hostId!
          const bucket = remoteByHost.get(hid)
          if (bucket) bucket.push(project)
          else remoteByHost.set(hid, [project])
        }
      }

      const hostMap = new Map<string, RemoteHostSummary>()
      const groups: Array<{
        host: RemoteHostSummary
        projects: ProjectRecord[]
      }> = []
      for (const host of remoteHosts) {
        hostMap.set(host.id, host)
        groups.push({ host, projects: remoteByHost.get(host.id) ?? [] })
      }
      for (const [hostId, projects] of remoteByHost) {
        if (hostMap.has(hostId)) continue
        const fallback = buildFallbackHostSummary(hostId, projects[0]?.hostName)
        hostMap.set(hostId, fallback)
        groups.push({ host: fallback, projects })
      }

      const ordered: ProjectRecord[] = [...local]
      for (const group of groups) {
        if (!collapsedHosts[group.host.id]) {
          ordered.push(...group.projects)
        }
      }

      return {
        localProjects: local,
        remoteGroups: groups,
        remoteHostsById: hostMap,
        orderedProjects: ordered,
      }
    }, [slice.projects, remoteHosts, collapsedHosts])

  const jumpIndexByKey = useMemo(() => {
    const map = new Map<ProjectKey, number>()
    orderedProjects
      .slice(0, MAX_SIDEBAR_JUMP_TARGETS)
      .forEach((project, idx) => {
        map.set(projectRecordKey(project), idx + 1)
      })
    return map
  }, [orderedProjects])

  useEffect(() => {
    registerSidebarJumpTargets(
      'projects',
      orderedProjects.slice(0, MAX_SIDEBAR_JUMP_TARGETS).map((project) => {
        const key = projectRecordKey(project)
        return {
          key: `project:${key}`,
          activate: () => onSelectProject(key),
        }
      }),
    )
    return () => registerSidebarJumpTargets('projects', [])
  }, [orderedProjects, onSelectProject])

  const toggleHostCollapsed = (hostId: string) => {
    setCollapsedHosts((prev) => {
      const next = { ...prev, [hostId]: !prev[hostId] }
      saveCollapsedHosts(next)
      return next
    })
  }

  const getProjectStatus = (project: ProjectRecord) => {
    const key = projectRecordKey(project)
    const detail = slice.detailsByKey[key]
    const pendingP2P = (detail?.pendingP2PApprovals ?? []).filter(
      (r) => r.status === 'pending',
    ).length
    const threads = detail?.threads ?? []
    const mainAddr =
      detail?.project.mainTerminalAddress ?? project.mainTerminalAddress
    return {
      counts: computeProjectThreadCounts(
        threads,
        herdrTerminals,
        pendingP2P,
        mainAddr,
      ),
      statusMark: resolveProjectSidebarStatusMark(
        threads,
        herdrTerminals,
        pendingP2P,
        mainAddr,
        herdrContext,
      ),
    }
  }

  const handleContextMenu = async (project: ProjectRecord) => {
    const projectKey = projectRecordKey(project)
    const isRemote = !isLocalProjectHostId(project.hostId)
    const hostSummary = isRemote
      ? remoteHostsById.get(project.hostId!)
      : undefined
    const hostConnected =
      !isRemote || !hostSummary || hostSummary.status.state === 'connected'

    const action = await vela.showContextMenu([
      { id: 'open', label: t('nav.sidebar.contextOpenProject') },
      {
        id: 'pin',
        label: project.pinned
          ? t('projects.sidebar.unpin')
          : t('projects.sidebar.pin'),
        enabled: hostConnected,
      },
      {
        id: 'rename',
        label: t('projects.sidebar.rename'),
        enabled: hostConnected,
      },
      ...(onOpenProjectSettings
        ? [{ id: 'settings', label: t('nav.sidebar.contextProjectSettings') }]
        : []),
      { type: 'separator' },
      {
        id: 'archive',
        label: t('projects.sidebar.archive'),
        enabled: hostConnected,
      },
      // `deleteProject` is strictly `local-electron-only` per Bridge ACL.
      ...(!isRemote
        ? [{ id: 'delete', label: t('projects.sidebar.delete') }]
        : []),
    ])
    if (!action) return
    setActionError(null)
    try {
      if (action === 'open') onSelectProject(projectKey)
      else if (action === 'pin') {
        await updateProject(projectKey, { pinned: !project.pinned })
      } else if (action === 'rename') {
        setRenameTarget(project)
      } else if (action === 'settings') {
        onOpenProjectSettings?.(projectKey)
      } else if (action === 'archive') {
        await archiveProject(projectKey)
        onProjectRemoved?.(projectKey)
      } else if (action === 'delete' && !isRemote) {
        setDeleteTarget(project)
      }
    } catch (cause) {
      setActionError(errorMessage(cause))
    }
  }

  const renderProjectRow = (project: ProjectRecord) => {
    const projectKey = projectRecordKey(project)
    const { counts, statusMark } = getProjectStatus(project)
    const statusSr = statusMark
      ? projectStatusSrLabel(statusMark, counts.waiting, t)
      : null
    const baseTitle = project.repos[0]?.path || project.name
    const rowTitle = statusSr ? `${baseTitle} · ${statusSr}` : baseTitle
    const isCurrent = current === `project:${projectKey}`
    const jumpIndex = jumpIndexByKey.get(projectKey)
    const showJump = showJumpBadges && jumpIndex !== undefined

    return (
      <li key={projectKey}>
        <button
          type="button"
          className={cn(sidebarStyles.row, sidebarStyles.rowPill)}
          data-sidebar-project={projectKey}
          data-project-status-mark={statusMark ?? 'idle'}
          data-sidebar-jump-index={jumpIndex}
          aria-current={isCurrent ? 'page' : undefined}
          title={rowTitle}
          onClick={() => onSelectProject(projectKey)}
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
          {statusSr ? (
            <span className={sidebarStyles.srOnly}>{statusSr}</span>
          ) : null}
          {project.pinned ? (
            <Pin
              size={10}
              className="relative z-[1] flex-none text-subtle opacity-70"
              aria-label={t('projects.sidebar.pinnedAria')}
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
          ) : statusMark ? (
            <StatusMark
              state={statusMark}
              size={statusMark === 'thinking' ? 12 : 13}
              tone={statusMark === 'blocked' ? 'accent' : 'live'}
              className={
                statusMark === 'blocked'
                  ? sidebarStyles.statusMarkBlocked
                  : sidebarStyles.statusMark
              }
            />
          ) : null}
        </button>
      </li>
    )
  }

  const hostStatusLabel = (host: RemoteHostSummary): string => {
    if (host.status.projectsError) return host.status.projectsError
    switch (host.status.state) {
      case 'connected':
        return t('projects.remote.statusConnected')
      case 'connecting':
        return t('projects.remote.statusConnecting')
      case 'reconnecting':
        return t('projects.remote.statusReconnecting')
      case 'auth_required':
        return t('projects.remote.statusAuthRequired')
      default:
        return t('projects.remote.statusOffline')
    }
  }

  const hasRemoteGroups = remoteGroups.length > 0
  const isCompletelyEmpty = localProjects.length === 0 && !hasRemoteGroups

  return (
    <section
      className={sidebarStyles.projects}
      aria-label={t('nav.sidebar.projects')}
      data-sidebar-projects="true"
    >
      <div
        className={sidebarStyles.sectionHead}
        data-empty={isCompletelyEmpty ? 'true' : undefined}
      >
        <h2 className={sidebarStyles.label}>{t('nav.sidebar.projects')}</h2>
        <button
          type="button"
          className={sidebarStyles.add}
          aria-label={t('nav.sidebar.newProject')}
          data-sidebar-new-project="true"
          onClick={() => onNewProject()}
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

      {isCompletelyEmpty ? (
        <p className={sidebarStyles.empty}>{t('nav.sidebar.noProjects')}</p>
      ) : (
        <>
          {localProjects.length > 0 ? (
            <ul className={sidebarStyles.list}>
              {localProjects.map(renderProjectRow)}
            </ul>
          ) : null}

          {hasRemoteGroups
            ? remoteGroups.map(({ host, projects: hostProjects }) => {
                const isCollapsed = Boolean(collapsedHosts[host.id])
                const isConnected = host.status.state === 'connected'
                let hostWaiting = 0
                let hostStatusMark: ProjectSidebarStatusMark | null = null
                if (isCollapsed) {
                  for (const item of hostProjects) {
                    const status = getProjectStatus(item)
                    hostWaiting += status.counts.waiting
                    hostStatusMark = mergeProjectStatusMark(
                      hostStatusMark,
                      status.statusMark,
                    )
                  }
                }
                const hostStatusSr = hostStatusMark
                  ? projectStatusSrLabel(hostStatusMark, hostWaiting, t)
                  : null
                const statusText = hostStatusLabel(host)
                const hostBaseTitle = host.baseUrl
                  ? `${host.name} · ${statusText} (${host.baseUrl})`
                  : `${host.name} · ${statusText}`
                const hostTitle = hostStatusSr
                  ? `${hostBaseTitle} · ${hostStatusSr}`
                  : hostBaseTitle
                const hostRefreshError = slice.hostErrorsByHostId[host.id]
                const emptyText =
                  isConnected && !host.status.projectsError && !hostRefreshError
                    ? t('projects.remote.noProjectsOnHost')
                    : statusText

                return (
                  <div
                    key={host.id}
                    className="flex flex-col gap-[2px] min-w-0 mt-[6px] first:mt-[2px]"
                    data-sidebar-remote-host={host.id}
                    data-remote-host-state={host.status.state}
                  >
                    <div className="group/host relative flex items-center gap-[2px] min-h-[24px] pr-[4px] pl-[4px] rounded-[7px] [transition:background-color_120ms_var(--vela-ease-standard)] hover:bg-sidebar-hover">
                      <button
                        type="button"
                        className="flex flex-1 items-center gap-[6px] min-w-0 h-[24px] px-[2px] border-0 bg-transparent text-left cursor-default"
                        aria-expanded={!isCollapsed}
                        aria-label={t('projects.remote.toggleHostAria', {
                          host: host.name,
                        })}
                        title={hostTitle}
                        data-sidebar-remote-host-toggle={host.id}
                        data-remote-host-status-mark={hostStatusMark ?? 'idle'}
                        onClick={() => toggleHostCollapsed(host.id)}
                      >
                        <ChevronRight
                          size={11}
                          className={cn(
                            'flex-none text-subtle [transition:transform_180ms_var(--vela-ease-standard)]',
                            !isCollapsed && 'rotate-90',
                          )}
                          aria-hidden="true"
                        />
                        <RemoteHostStatusDot state={host.status.state} />
                        <span className="min-w-0 flex-1 truncate font-mono text-[11px] font-semibold text-subtle">
                          {host.name}
                        </span>
                        {hostStatusSr ? (
                          <span className={sidebarStyles.srOnly}>
                            {hostStatusSr}
                          </span>
                        ) : null}
                        {hostStatusMark ? (
                          <StatusMark
                            state={hostStatusMark}
                            size={hostStatusMark === 'thinking' ? 11 : 12}
                            tone={
                              hostStatusMark === 'blocked' ? 'accent' : 'live'
                            }
                            className={sidebarStyles.statusMark}
                          />
                        ) : null}
                      </button>
                      {isConnected && onOpenRemoteScreen ? (
                        <button
                          type="button"
                          className="grid flex-none place-items-center size-[20px] p-0 border-0 rounded-[5px] bg-transparent text-subtle opacity-65 group-hover/host:opacity-100 focus-visible:opacity-100 hover:bg-sidebar-selected hover:text-ink cursor-default [transition:opacity_120ms_var(--vela-ease-standard),background-color_120ms_var(--vela-ease-standard)]"
                          aria-label={t('projects.remote.openScreenAria', {
                            host: host.name,
                          })}
                          title={t('projects.remote.openScreenAria', {
                            host: host.name,
                          })}
                          data-sidebar-remote-screen={host.id}
                          onClick={() => onOpenRemoteScreen(host.id)}
                        >
                          <Monitor size={12} aria-hidden="true" />
                        </button>
                      ) : null}
                      <button
                        type="button"
                        className="grid flex-none place-items-center size-[20px] p-0 border-0 rounded-[5px] bg-transparent text-subtle opacity-0 group-hover/host:opacity-100 focus-visible:opacity-100 hover:bg-sidebar-selected hover:text-ink disabled:opacity-35 cursor-default [transition:opacity_120ms_var(--vela-ease-standard),background-color_120ms_var(--vela-ease-standard)]"
                        disabled={!isConnected}
                        aria-label={t('projects.remote.newProjectAria', {
                          host: host.name,
                        })}
                        title={
                          isConnected
                            ? t('projects.remote.newProjectAria', {
                                host: host.name,
                              })
                            : statusText
                        }
                        data-sidebar-new-remote-project={host.id}
                        onClick={() => onNewProject(host.id)}
                      >
                        <Plus size={12} aria-hidden="true" />
                      </button>
                    </div>

                    <Collapsible open={!isCollapsed}>
                      {hostRefreshError ? (
                        <div
                          className="mx-[6px] mb-[4px] flex items-center justify-between gap-1.5 rounded-[7px] bg-need-soft px-2 py-1 text-[11px] text-accent-ink"
                          role="alert"
                          data-sidebar-remote-host-error={host.id}
                        >
                          <span
                            className="min-w-0 truncate"
                            title={hostRefreshError}
                          >
                            {hostRefreshError}
                          </span>
                          <button
                            type="button"
                            className="flex-none border-0 bg-transparent px-1 py-0.5 text-[11px] font-medium text-accent-ink underline underline-offset-2 hover:opacity-80 cursor-default"
                            data-sidebar-remote-host-retry={host.id}
                            onClick={() =>
                              void refreshRemoteHostProjects(host.id)
                            }
                          >
                            {t('common.action.retry')}
                          </button>
                        </div>
                      ) : null}
                      {hostProjects.length === 0 ? (
                        hostRefreshError ? null : (
                          <p
                            className="m-0 py-[3px] pl-[22px] pr-[10px] text-[11px] text-subtle truncate"
                            data-sidebar-remote-host-empty={host.id}
                          >
                            {emptyText}
                          </p>
                        )
                      ) : (
                        <ul
                          className={cn(sidebarStyles.list, 'pl-[8px]')}
                          data-sidebar-remote-host-list={host.id}
                        >
                          {hostProjects.map(renderProjectRow)}
                        </ul>
                      )}
                    </Collapsible>
                  </div>
                )
              })
            : null}
        </>
      )}

      <RenameFieldDialog
        open={renameTarget !== null}
        targetKey={renameTarget ? projectRecordKey(renameTarget) : null}
        initialValue={renameTarget?.name ?? ''}
        autoSelect
        title={t('projects.rename.title')}
        fieldLabel={t('projects.rename.fieldLabel')}
        fieldNote=""
        placeholder={t('projects.newProject.namePlaceholder')}
        onOpenChange={(open) => {
          if (!open) setRenameTarget(null)
        }}
        onSave={async (nextName) => {
          if (!renameTarget) return false
          await updateProject(projectRecordKey(renameTarget), {
            name: nextName,
          })
          return undefined
        }}
      />

      <DeleteProjectDialog
        project={deleteTarget}
        threads={
          deleteTarget
            ? (slice.detailsByKey[projectRecordKey(deleteTarget)]?.threads ??
              [])
            : []
        }
        onCancel={() => setDeleteTarget(null)}
        onDeleted={(key) => {
          setDeleteTarget(null)
          onProjectRemoved?.(key)
        }}
      />
    </section>
  )
}
