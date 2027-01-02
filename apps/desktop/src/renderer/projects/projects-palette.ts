/**
 * Single-core multi-host Projects Command Palette (`⌘K`) items:
 * jump to local/remote Projects, jump to active Threads, and contextual commands.
 */

import type { HerdrTerminal } from '../../shared/herdr.ts'
import type { SupportedLocale } from '../../shared/i18n/index.ts'
import {
  PROJECT_LABEL_KEY,
  type ProjectRecord,
  type ProjectThreadRef,
} from '../../shared/projects.ts'
import type { ProjectKey } from '../../shared/remote-hosts.ts'
import { formatHerdrCwd } from '../conversation-chrome/helpers.ts'
import { createPaletteTranslators } from '../frame/app-palette-inline-settings.ts'
import type { CommandPaletteItem } from '../frame/command-palette-model.ts'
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
  activeSlug?: ProjectKey
  openProject: (projectKey: ProjectKey, threadId?: string) => void
  openProjectSettings: (
    projectKey: ProjectKey,
    tab?: ProjectSettingsTab,
  ) => void
  handoffProjectMain: (projectKey: ProjectKey) => void
  flushProjectMemory?: (projectKey: ProjectKey) => void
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
  return status === 'waiting_human'
    ? 'waiting'
    : status === 'working'
      ? 'running'
      : 'idle'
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

  const projectItems: CommandPaletteItem[] = []
  const threadItems: CommandPaletteItem[] = []
  for (const project of ctx.projects) {
    const projectKey = projectRecordKey(project)
    const hostLabel = remoteHostDisplayLabel(
      project.hostId,
      project.hostName,
      remoteHosts,
    )
    const pathText = project.repos[0]
      ? formatHerdrCwd(project.repos[0].path)
      : project.slug
    projectItems.push({
      id: `project:${projectKey}`,
      group: 'Projects',
      label: project.name,
      detail: hostLabel ? `${hostLabel} · ${pathText}` : pathText,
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
    })
    for (const thread of storeSnap.detailsByKey[projectKey]?.threads ?? []) {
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

  const contextualSpecs =
    activeProject && activeKey
      ? ([
          [
            'cmd:project-settings',
            'nav.palette.cmd.projectSettings',
            'nav.palette.cmd.projectSettingsKeywords',
            'settings',
            () => ctx.openProjectSettings(activeKey, 'general'),
          ],
          [
            'cmd:project-memory',
            'nav.palette.cmd.projectMemory',
            'nav.palette.cmd.projectMemoryKeywords',
            'memory',
            () => ctx.openProjectSettings(activeKey, 'memory'),
          ],
          [
            'cmd:project-repos',
            'nav.palette.cmd.projectRepositories',
            'nav.palette.cmd.projectRepositoriesKeywords',
            'local',
            () => ctx.openProjectSettings(activeKey, 'repositories'),
          ],
          [
            'cmd:project-handoff-main',
            'nav.palette.cmd.handoffMain',
            'nav.palette.cmd.handoffMainKeywords',
            'new',
            () => ctx.handoffProjectMain(activeKey),
          ],
          ...(ctx.flushProjectMemory
            ? ([
                [
                  'cmd:project-flush-memory',
                  'nav.palette.cmd.flushMemoryCompact',
                  'nav.palette.cmd.flushMemoryCompactKeywords',
                  'memory',
                  () => ctx.flushProjectMemory!(activeKey),
                ],
              ] as const)
            : []),
          [
            'cmd:project-toggle-overview',
            'nav.palette.cmd.toggleProjectOverview',
            'nav.palette.cmd.toggleProjectOverviewKeywords',
            'panel',
            () =>
              setProjectOverviewOpen(
                activeKey,
                !getProjectsStoreSnapshot().overviewOpenByKey[activeKey],
              ),
          ],
        ] as const)
      : []

  const contextualCommands: CommandPaletteItem[] = contextualSpecs.map(
    ([id, labelKey, kwKey, iconKind, onSelect]) => ({
      id,
      group: 'Commands',
      label: t(labelKey, { project: activeProject!.name }),
      iconKind,
      keywords: bi(
        tEn(labelKey, { project: activeProject!.name }),
        tEn(kwKey),
        t(kwKey),
      ),
      onSelect,
    }),
  )

  return { projectItems, threadItems, contextualCommands }
}
