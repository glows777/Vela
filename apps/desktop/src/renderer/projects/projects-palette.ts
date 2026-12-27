/**
 * Single-core Projects v2 Command Palette (`⌘K`) items:
 * - Jump to any Project v2
 * - Jump to active Project v2 Threads
 * - Contextual commands when inside a Project v2 (`Project Settings`,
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
import { createPaletteTranslators } from '../frame/app-palette-inline-settings.ts'
import type { CommandPaletteItem } from '../frame/command-palette-model.ts'
import { formatHerdrCwd } from '../herdr/view-helpers.ts'
import type { ProjectSettingsV2Tab } from './project-settings-dialog.tsx'
import {
  getProjectsStoreSnapshot,
  resolveEffectiveThreadStatus,
  setProjectOverviewOpen,
} from './projects-store.ts'

export type ProjectsV2PaletteContext = {
  enabled: boolean
  projects: readonly ProjectRecord[]
  activeSlug?: string
  openProjectV2: (slug: string, threadId?: string) => void
  openProjectV2Settings: (slug: string, tab?: ProjectSettingsV2Tab) => void
  handoffProjectV2Main: (slug: string) => void
}

/** True when a Herdr terminal belongs to a Project v2 (excluded from standalone `Agents`). */
export function isProjectV2Terminal(terminal: HerdrTerminal): boolean {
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

export function buildProjectsV2PaletteItems({
  locale,
  ctx,
  herdrTerminals,
}: {
  locale: SupportedLocale
  ctx?: ProjectsV2PaletteContext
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
  const byAddr = new Map(
    (herdrTerminals ?? []).map((term) => [term.address, term]),
  )

  const projectItems: CommandPaletteItem[] = ctx.projects.map((project) => ({
    id: `project-v2:${project.slug}`,
    group: 'Projects',
    label: project.name,
    detail: project.repos[0]
      ? formatHerdrCwd(project.repos[0].path)
      : project.slug,
    iconKind: 'local',
    keywords: `${project.slug} ${project.repos.map((r) => r.path).join(' ')} ${bi('project', 'project', '项目')}`,
    onSelect: () => ctx.openProjectV2(project.slug),
  }))

  const threadItems: CommandPaletteItem[] = []
  for (const project of ctx.projects) {
    const detail = storeSnap.detailsBySlug[project.slug]
    for (const thread of detail?.threads ?? []) {
      if (thread.status === 'done') continue
      threadItems.push({
        id: `project-v2-thread:${project.slug}:${thread.id}`,
        group: 'Sessions',
        label: thread.title,
        detail: `${project.name} · ${thread.engine}`,
        iconKind: 'session',
        tone: threadPaletteTone(thread, byAddr.get(thread.terminalAddress)),
        keywords: `${project.name} ${project.slug} ${thread.branch ?? ''} ${thread.engine}`,
        onSelect: () => ctx.openProjectV2(project.slug, thread.id),
      })
    }
  }

  const activeProject = ctx.activeSlug
    ? ctx.projects.find((p) => p.slug === ctx.activeSlug)
    : undefined

  const contextualCommands: CommandPaletteItem[] = activeProject
    ? [
        {
          id: 'cmd:v2-project-settings',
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
          onSelect: () =>
            ctx.openProjectV2Settings(activeProject.slug, 'general'),
        },
        {
          id: 'cmd:v2-project-memory',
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
          onSelect: () =>
            ctx.openProjectV2Settings(activeProject.slug, 'memory'),
        },
        {
          id: 'cmd:v2-project-repos',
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
          onSelect: () =>
            ctx.openProjectV2Settings(activeProject.slug, 'repositories'),
        },
        {
          id: 'cmd:v2-handoff-main',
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
          onSelect: () => ctx.handoffProjectV2Main(activeProject.slug),
        },
        {
          id: 'cmd:v2-toggle-overview',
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
              getProjectsStoreSnapshot().overviewOpenBySlug[activeProject.slug],
            )
            setProjectOverviewOpen(activeProject.slug, !cur)
          },
        },
      ]
    : []

  return { projectItems, threadItems, contextualCommands }
}
