/**
 * Single-core multi-host Projects Command Palette (`⌘K`) items:
 * - Jump to any local or remote Project (with quiet host subtitle & search keywords)
 * - Jump to active local or remote Project Threads
 * - Contextual commands when inside a Project (`Project Settings`,
 *   `Project Memory & Instructions`, `Project Repositories`, `Handoff Main`,
 *   `Toggle Overview`)
 */

import type { HerdrTerminal } from '../../shared/herdr.ts'
import type { SupportedLocale } from '../../shared/i18n/index.ts'
import {
  PROJECT_LABEL_KEY,
  type ProjectRecord,
  type ProjectThreadRef,
} from '../../shared/projects.ts'
import type { ProjectKey } from '../../shared/remote-hosts.ts'
import { createPaletteTranslators } from '../frame/app-palette-inline-settings.ts'
import type { CommandPaletteItem } from '../frame/command-palette-model.ts'
import { formatHerdrCwd } from '../herdr/view-helpers.ts'
import type { ProjectSettingsTab } from './project-settings-dialog.tsx'
import {
  getProjectsStoreSnapshot,
  projectRecordKey,
  resolveEffectiveThreadStatus,
  setProjectOverviewOpen,
} from './projects-store.ts'
import {
  getRemoteHostsStoreSnapshot,
  remoteHostDisplayLabel,
} from './remote-hosts-store.ts'

export type ProjectsPaletteContext = {
  enabled: boolean
  projects: readonly ProjectRecord[]
  /** Active composite `ProjectKey` (`<slug>` local, `@<hostId>/<slug>` remote). */
  activeSlug?: ProjectKey
  openProject: (projectKey: ProjectKey, threadId?: string) => void
  openProjectSettings: (
    projectKey: ProjectKey,
    tab?: ProjectSettingsTab,
  ) => void
  handoffProjectMain: (projectKey: ProjectKey) => void
}

/** True when a Herdr terminal belongs to a Project (excluded from standalone `Agents`). */
export function isProjectTerminal(terminal: HerdrTerminal): boolean {
  return Boolean(terminal.labels[PROJECT_LABEL_KEY]?.trim())
}

function threadPaletteTone(
  thread: ProjectThreadRef,
  terminal?: HerdrTerminal,
): 'waiting' | 'running' | 'idle' {
  const status = resolveEffectiveThreadStatus(thread, terminal)
  if (status === 'waiting_human') return 'waiting'
  if (status === 'working') return 'running'
  return 'idle'
}

export function buildProjectsPaletteItems({
  locale,
  ctx,
  herdrTerminals,
}: {
  locale: SupportedLocale
  ctx?: ProjectsPaletteContext
  herdrTerminals?: readonly HerdrTerminal[]
}): {
  projectItems: CommandPaletteItem[]
  threadItems: CommandPaletteItem[]
  contextualCommands: CommandPaletteItem[]
} {
  if (!ctx?.enabled) {
    return { projectItems: [], threadItems: [], contextualCommands: [] }
  }

  const { t, tEn, bi } = createPaletteTranslators(locale)
  const storeSnap = getProjectsStoreSnapshot()
  const remoteHosts = getRemoteHostsStoreSnapshot().hosts
  const byAddr = new Map(
    (herdrTerminals ?? []).map((term) => [term.address, term]),
  )

  const projectItems: CommandPaletteItem[] = ctx.projects.map((project) => {
    const projectKey = projectRecordKey(project)
    const hostLabel = remoteHostDisplayLabel(
      project.hostId,
      project.hostName,
      remoteHosts,
    )
    const pathText = project.repos[0]
      ? formatHerdrCwd(project.repos[0].path)
      : project.slug
    const detail = hostLabel ? `${hostLabel} · ${pathText}` : pathText
    return {
      id: `project:${projectKey}`,
      group: 'Projects',
      label: project.name,
      detail,
      iconKind: 'local',
      keywords: [
        project.slug,
        projectKey,
        hostLabel ?? '',
        project.hostId ?? '',
        hostLabel ? bi('remote', 'remote', '远程') : '',
        ...project.repos.map((r) => r.path),
        bi('project', 'project', '项目'),
      ]
        .filter(Boolean)
        .join(' '),
      onSelect: () => ctx.openProject(projectKey),
    }
  })

  const threadItems: CommandPaletteItem[] = []
  for (const project of ctx.projects) {
    const projectKey = projectRecordKey(project)
    const hostLabel = remoteHostDisplayLabel(
      project.hostId,
      project.hostName,
      remoteHosts,
    )
    const detail = storeSnap.detailsByKey[projectKey]
    for (const thread of detail?.threads ?? []) {
      if (thread.status === 'done') continue
      threadItems.push({
        id: `project-thread:${projectKey}:${thread.id}`,
        group: 'Sessions',
        label: thread.title,
        detail: [project.name, hostLabel, thread.engine]
          .filter(Boolean)
          .join(' · '),
        iconKind: 'session',
        tone: threadPaletteTone(thread, byAddr.get(thread.terminalAddress)),
        keywords: [
          project.name,
          project.slug,
          hostLabel ?? '',
          project.hostId ?? '',
          thread.branch ?? '',
          thread.engine,
        ]
          .filter(Boolean)
          .join(' '),
        onSelect: () => ctx.openProject(projectKey, thread.id),
      })
    }
  }

  const activeProject = ctx.activeSlug
    ? ctx.projects.find((p) => projectRecordKey(p) === ctx.activeSlug)
    : undefined
  const activeKey = activeProject ? projectRecordKey(activeProject) : undefined

  const contextualCommands: CommandPaletteItem[] =
    activeProject && activeKey
      ? [
          {
            id: 'cmd:project-settings',
            group: 'Commands',
            label: t('nav.palette.cmd.projectSettings', {
              project: activeProject.name,
            }),
            iconKind: 'settings',
            keywords: bi(
              tEn('nav.palette.cmd.projectSettings', {
                project: activeProject.name,
              }),
              tEn('nav.palette.cmd.projectSettingsKeywords'),
              t('nav.palette.cmd.projectSettingsKeywords'),
            ),
            onSelect: () => ctx.openProjectSettings(activeKey, 'general'),
          },
          {
            id: 'cmd:project-memory',
            group: 'Commands',
            label: t('nav.palette.cmd.projectMemory', {
              project: activeProject.name,
            }),
            iconKind: 'memory',
            keywords: bi(
              tEn('nav.palette.cmd.projectMemory', {
                project: activeProject.name,
              }),
              tEn('nav.palette.cmd.projectMemoryKeywords'),
              t('nav.palette.cmd.projectMemoryKeywords'),
            ),
            onSelect: () => ctx.openProjectSettings(activeKey, 'memory'),
          },
          {
            id: 'cmd:project-repos',
            group: 'Commands',
            label: t('nav.palette.cmd.projectRepositories', {
              project: activeProject.name,
            }),
            iconKind: 'local',
            keywords: bi(
              tEn('nav.palette.cmd.projectRepositories', {
                project: activeProject.name,
              }),
              tEn('nav.palette.cmd.projectRepositoriesKeywords'),
              t('nav.palette.cmd.projectRepositoriesKeywords'),
            ),
            onSelect: () => ctx.openProjectSettings(activeKey, 'repositories'),
          },
          {
            id: 'cmd:project-handoff-main',
            group: 'Commands',
            label: t('nav.palette.cmd.handoffMain', {
              project: activeProject.name,
            }),
            iconKind: 'new',
            keywords: bi(
              tEn('nav.palette.cmd.handoffMain', {
                project: activeProject.name,
              }),
              tEn('nav.palette.cmd.handoffMainKeywords'),
              t('nav.palette.cmd.handoffMainKeywords'),
            ),
            onSelect: () => ctx.handoffProjectMain(activeKey),
          },
          {
            id: 'cmd:project-toggle-overview',
            group: 'Commands',
            label: t('nav.palette.cmd.toggleProjectOverview', {
              project: activeProject.name,
            }),
            iconKind: 'panel',
            keywords: bi(
              tEn('nav.palette.cmd.toggleProjectOverview', {
                project: activeProject.name,
              }),
              tEn('nav.palette.cmd.toggleProjectOverviewKeywords'),
              t('nav.palette.cmd.toggleProjectOverviewKeywords'),
            ),
            onSelect: () => {
              const cur = Boolean(
                getProjectsStoreSnapshot().overviewOpenByKey[activeKey],
              )
              setProjectOverviewOpen(activeKey, !cur)
            },
          },
        ]
      : []

  return { projectItems, threadItems, contextualCommands }
}
