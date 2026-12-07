import { useCallback, useEffect, useMemo, useState } from 'react'
import styles from './app.module.css'
import { needsYou, projectName, sessionProjectId } from './format.ts'
import { CommandPalette } from './frame/command-palette.tsx'
import type { CommandPaletteItem } from './frame/command-palette-model.ts'
import { HeaderBar } from './frame/header-bar.tsx'
import { NewProjectDialog } from './frame/new-project.tsx'
import { Sidebar } from './frame/sidebar.tsx'
import { Wordmark } from './frame/wordmark.tsx'
import { Home } from './home/home.tsx'
import type { Panel } from './panel.ts'
import { ProjectPage } from './project/project-page.tsx'
import { QuickChatPage } from './quick/quick-page.tsx'
import { RoutinesPage } from './routines/routines-page.tsx'
import {
  SettingsPage,
  type SettingsSection,
} from './settings/settings-page.tsx'
import { FirstRun } from './setup/first-run.tsx'
import {
  loadProject,
  loadQuickChats,
  removeProject,
  savePreferences,
  setErrorView,
  start,
  useStore,
} from './store.ts'

const isMac = navigator.platform.startsWith('Mac')

type View =
  | { name: 'home' }
  | { name: 'quick' }
  | { name: 'routines' }
  | { name: 'settings' }
  | { name: 'project'; projectId: string }

function isEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false
  return (
    target.isContentEditable ||
    target.tagName === 'INPUT' ||
    target.tagName === 'TEXTAREA' ||
    target.tagName === 'SELECT'
  )
}

function sessionTone(
  state: 'running' | 'queued' | 'waiting' | 'done' | 'stopped',
): 'waiting' | 'running' | 'idle' {
  if (state === 'waiting') return 'waiting'
  if (state === 'running' || state === 'queued') return 'running'
  return 'idle'
}

/** The frame: a fixed sidebar, command palette, and header bar around Home, Quick chat, or one project. */
export function App() {
  const snapshot = useStore()
  const [view, setView] = useState<View>({ name: 'home' })
  const [creating, setCreating] = useState(false)
  const [paletteOpen, setPaletteOpen] = useState(false)
  const [focusSignal, setFocusSignal] = useState(0)
  const [panel, setPanel] = useState<Panel>({ open: true })
  const [settingsRequest, setSettingsRequest] = useState<{
    section: SettingsSection
    seq: number
  }>({ section: 'general', seq: 0 })

  useEffect(() => {
    void start()
  }, [])

  const navigate = useCallback((next: View) => {
    setErrorView(
      next.name === 'project' ? `project:${next.projectId}` : next.name,
    )
    setView(next)
  }, [])

  const newSession = useCallback(() => {
    navigate({ name: 'home' })
    setFocusSignal((value) => value + 1)
  }, [navigate])

  const project =
    view.name === 'project'
      ? snapshot.projects.find((item) => item.id === view.projectId)
      : undefined

  useEffect(() => {
    if (snapshot.ready && view.name === 'project' && !project) {
      navigate({ name: 'home' })
    }
  }, [snapshot.ready, view.name, project, navigate])

  const openProjectPage = useCallback(
    (projectId: string, sessionId?: string) => {
      navigate({ name: 'project', projectId })
      setPanel((cur) =>
        sessionId ? { open: true, sessionId } : { open: cur.open },
      )
      void loadProject(projectId)
    },
    [navigate],
  )

  const openQuickChat = useCallback(
    (sessionId?: string) => {
      navigate({ name: 'quick' })
      setPanel((cur) =>
        sessionId ? { open: true, sessionId } : { open: cur.open },
      )
      void loadQuickChats()
    },
    [navigate],
  )

  const openSession = useCallback(
    (projectId: string | null, sessionId: string) => {
      if (!projectId) {
        openQuickChat(sessionId)
        return
      }
      openProjectPage(projectId, sessionId)
    },
    [openProjectPage, openQuickChat],
  )

  const openSettingsSection = useCallback(
    (section: SettingsSection) => {
      setSettingsRequest((prev) => ({ section, seq: prev.seq + 1 }))
      navigate({ name: 'settings' })
    },
    [navigate],
  )

  const openModelsSettings = useCallback(
    () => openSettingsSection('models'),
    [openSettingsSection],
  )

  const openLarkSettings = useCallback(
    () => openSettingsSection('lark'),
    [openSettingsSection],
  )

  const openGeneralSettings = useCallback(
    () => openSettingsSection('general'),
    [openSettingsSection],
  )

  const hasSessionsRail = Boolean(project) || view.name === 'quick'
  const ready = snapshot.settings?.setup.required === false

  useEffect(() => {
    if (!ready) return
    const onShortcut = (event: KeyboardEvent) => {
      if (
        event.defaultPrevented ||
        event.isComposing ||
        event.repeat ||
        event.altKey ||
        event.shiftKey ||
        event.metaKey !== isMac ||
        event.ctrlKey === isMac ||
        document.querySelector('[role="dialog"][data-state="open"]')
      ) {
        return
      }
      const key = event.key.toLowerCase()
      if (key === 'k') {
        event.preventDefault()
        setPaletteOpen((open) => !open)
        return
      }
      if (paletteOpen) return
      if (event.key === ',') {
        event.preventDefault()
        openGeneralSettings()
        return
      }
      if (key === 'i' && hasSessionsRail && !isEditableTarget(event.target)) {
        event.preventDefault()
        setPanel((cur) => ({ ...cur, open: !cur.open }))
        return
      }
      if (key === 'n') {
        event.preventDefault()
        newSession()
      }
    }
    window.addEventListener('keydown', onShortcut)
    return () => window.removeEventListener('keydown', onShortcut)
  }, [ready, paletteOpen, hasSessionsRail, newSession, openGeneralSettings])

  const paletteItems = useMemo<CommandPaletteItem[]>(() => {
    const mod = isMac ? '⌘' : 'Ctrl+'
    const projectMap = new Map(snapshot.projects.map((item) => [item.id, item]))
    const projectItems: CommandPaletteItem[] = snapshot.projects.map(
      (item) => ({
        id: `project:${item.id}`,
        group: 'Projects',
        label: projectName(item),
        detail: item.channel === 'local' ? item.cwd : 'Lark',
        iconKind: item.channel === 'lark' ? 'lark' : 'local',
        keywords: item.channel,
        onSelect: () => openProjectPage(item.id),
      }),
    )

    const sessionItems: CommandPaletteItem[] = Object.values(snapshot.sessions)
      .filter((item) => item.channel === 'local' || item.topic !== undefined)
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
      .map((item) => {
        const pid = sessionProjectId(item)
        const owner = pid ? projectMap.get(pid) : undefined
        return {
          id: `session:${item.sessionId}`,
          group: 'Sessions',
          label: item.task || 'New session',
          detail: owner ? projectName(owner) : 'Quick chat',
          iconKind: 'session',
          tone: sessionTone(item.state),
          keywords: item.channel,
          onSelect: () => openSession(pid, item.sessionId),
        }
      })

    const commands: CommandPaletteItem[] = [
      {
        id: 'cmd:new-session',
        group: 'Commands',
        label: 'New session',
        shortcut: `${mod}N`,
        iconKind: 'new',
        keywords: 'create compose chat',
        onSelect: newSession,
      },
      {
        id: 'cmd:new-project',
        group: 'Commands',
        label: 'New project',
        iconKind: 'local',
        keywords: 'folder lark group add',
        onSelect: () => setCreating(true),
      },
      {
        id: 'cmd:home',
        group: 'Commands',
        label: 'Go to Home',
        iconKind: 'home',
        keywords: 'overview dashboard',
        onSelect: () => navigate({ name: 'home' }),
      },
      {
        id: 'cmd:quick',
        group: 'Commands',
        label: 'Open Quick chat',
        iconKind: 'quick',
        keywords: 'scratch chat',
        onSelect: () => openQuickChat(),
      },
      {
        id: 'cmd:routines',
        group: 'Commands',
        label: 'Open Routines',
        iconKind: 'routines',
        keywords: 'schedules timers',
        onSelect: () => navigate({ name: 'routines' }),
      },
      ...(hasSessionsRail
        ? [
            {
              id: 'cmd:toggle-panel',
              group: 'Commands' as const,
              label: panel.open
                ? 'Hide Sessions drawer'
                : 'Show Sessions drawer',
              shortcut: `${mod}I`,
              iconKind: 'panel' as const,
              keywords: 'rail sidebar panel',
              onSelect: () => setPanel((cur) => ({ ...cur, open: !cur.open })),
            },
          ]
        : []),
      {
        id: 'cmd:settings',
        group: 'Commands',
        label: 'Open Settings',
        shortcut: `${mod},`,
        iconKind: 'settings',
        keywords: 'preferences lark models',
        onSelect: openGeneralSettings,
      },
      {
        id: 'cmd:theme-light',
        group: 'Commands',
        label: 'Theme: Light',
        iconKind: 'theme',
        keywords: 'appearance warm light',
        onSelect: () => {
          void savePreferences({ theme: 'light' })
        },
      },
      {
        id: 'cmd:theme-dark',
        group: 'Commands',
        label: 'Theme: Dark',
        iconKind: 'theme',
        keywords: 'appearance dark night',
        onSelect: () => {
          void savePreferences({ theme: 'dark' })
        },
      },
      {
        id: 'cmd:theme-system',
        group: 'Commands',
        label: 'Theme: System',
        iconKind: 'theme',
        keywords: 'appearance auto system',
        onSelect: () => {
          void savePreferences({ theme: 'system' })
        },
      },
    ]

    return [...projectItems, ...sessionItems, ...commands]
  }, [
    snapshot.projects,
    snapshot.sessions,
    hasSessionsRail,
    panel.open,
    navigate,
    newSession,
    openGeneralSettings,
    openProjectPage,
    openQuickChat,
    openSession,
  ])

  const allNeeds = needsYou(snapshot)
  const waiting = project
    ? allNeeds.some(
        (session) =>
          sessionProjectId(session) === project.id &&
          session.channel === project.channel,
      )
    : view.name === 'quick'
      ? allNeeds.some((session) => session.chatKind === 'quick')
      : false

  if (!snapshot.settings)
    return snapshot.error ? (
      <main className={styles.hostError}>
        <Wordmark heading />
        <p role="alert">{snapshot.error}</p>
        <p className={styles.hint}>
          Fix that file and restart Vela. Settings › General shows the folder
          once it opens.
        </p>
      </main>
    ) : (
      <div className={styles.booting} aria-busy="true" />
    )
  if (snapshot.settings.setup.required)
    return <FirstRun settings={snapshot.settings} />

  const mod = isMac ? '⌘' : 'Ctrl+'

  return (
    <div className={styles.app}>
      <Sidebar
        projects={snapshot.projects}
        sessions={snapshot.sessions}
        connections={snapshot.connections}
        needsCount={allNeeds.length}
        current={view.name === 'project' ? view.projectId : view.name}
        onHome={() => navigate({ name: 'home' })}
        onQuick={() => openQuickChat()}
        onRoutines={() => navigate({ name: 'routines' })}
        onProject={openProjectPage}
        onSettings={openGeneralSettings}
        onLarkSettings={openLarkSettings}
        onRemoveProject={(projectId) => {
          void removeProject(projectId).then((removed) => {
            if (
              removed &&
              view.name === 'project' &&
              view.projectId === projectId
            ) {
              navigate({ name: 'home' })
            }
          })
        }}
        newSessionShortcut={`${mod}N`}
        paletteShortcut={`${mod}K`}
        settingsShortcut={`${mod},`}
        onNewSession={newSession}
        onOpenPalette={() => setPaletteOpen(true)}
        onNewProject={() => setCreating(true)}
      />
      <div className={styles.main}>
        <HeaderBar
          project={project}
          homeDir={snapshot.settings?.homeDir}
          title={
            view.name === 'quick'
              ? 'Quick chat'
              : view.name === 'routines'
                ? 'Routines'
                : view.name === 'settings'
                  ? 'Settings'
                  : undefined
          }
          waiting={waiting}
          panelOpen={hasSessionsRail ? panel.open : undefined}
          onTogglePanel={
            hasSessionsRail
              ? () => setPanel((cur) => ({ ...cur, open: !cur.open }))
              : undefined
          }
        />
        <main className={styles.content}>
          {view.name === 'routines' ? (
            <RoutinesPage snapshot={snapshot} />
          ) : view.name === 'settings' ? (
            <SettingsPage
              settings={snapshot.settings}
              requestedSection={settingsRequest}
            />
          ) : view.name === 'quick' ? (
            <QuickChatPage
              snapshot={snapshot}
              panel={panel}
              onPanel={setPanel}
              onUpdateKey={openModelsSettings}
            />
          ) : project ? (
            <ProjectPage
              snapshot={snapshot}
              project={project}
              panel={panel}
              onPanel={setPanel}
              onUpdateKey={openModelsSettings}
            />
          ) : (
            <Home
              snapshot={snapshot}
              focusSignal={focusSignal}
              onOpenProject={openProjectPage}
              onOpenQuick={openQuickChat}
              onOpenSession={openSession}
            />
          )}
        </main>
      </div>
      <CommandPalette
        open={paletteOpen}
        items={paletteItems}
        onOpenChange={setPaletteOpen}
      />
      <NewProjectDialog
        open={creating}
        onOpenChange={setCreating}
        onCreated={(created) => openProjectPage(created.id)}
      />
    </div>
  )
}
