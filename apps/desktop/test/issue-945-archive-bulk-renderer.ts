import { expect } from 'bun:test'
import type { Page } from 'playwright'
import type {
  ContextMenuItem,
  DesktopBridge,
  Event,
  Project,
  Session,
  SettingsState,
} from '../src/shared/bridge.ts'

declare global {
  interface Window {
    archive945?: {
      lastMenuLabels: string[]
      archiveCalls: Array<{ sessionId: string; archived: boolean }>
      deleteCalls: string[]
      chooseMenu(label: string | null): void
      deferArchive(sessionId: string): void
      resolveArchive(sessionId: string): void
      rejectArchive(sessionId: string, message: string): void
      failNextArchive(sessionId: string, message: string): void
      setState(sessionId: string, state: Session['state']): void
      archivedIds(): string[]
      deletedIds(): string[]
    }
  }
}

function makeSession(
  id: string,
  task: string,
  updatedAt: string,
  overrides: Partial<Session> = {},
): Session {
  return {
    channel: 'local',
    sessionId: id,
    source: 'Desktop',
    chatId: null,
    chatKind: 'quick',
    projectId: null,
    task,
    state: 'done',
    hasActivity: true,
    requester: { id: 'local-user', name: 'You' },
    updatedAt,
    ...overrides,
  }
}

function isoMinute(index: number): string {
  const minute = String(index % 60).padStart(2, '0')
  const hour = String(10 + Math.floor(index / 60)).padStart(2, '0')
  return `2026-12-16T${hour}:${minute}:00.000Z`
}

async function mountFixture(
  page: Page,
  initialSettings: SettingsState,
  openRenderer: () => Promise<void>,
  workspaceCwd: string,
  sessions: Session[],
  projects: Project[] = [],
) {
  const script = await page.addInitScript(
    ({ baseSettings, cwd, initialSessions, projectList }) => {
      const listeners = new Set<(event: Event) => void>()
      const records = new Map<string, Session>(
        initialSessions.map((session) => [session.sessionId, { ...session }]),
      )
      const deleted = new Set<string>()
      const archiveCalls: Array<{ sessionId: string; archived: boolean }> = []
      const deleteCalls: string[] = []
      const lastMenuLabels: string[] = []
      const deferred = new Map<
        string,
        ReturnType<typeof Promise.withResolvers<void>>
      >()
      const failOnce = new Map<string, string>()
      let nextMenu: string | null = null

      const publishSession = (session: Session) => {
        for (const listener of listeners) {
          listener({
            type: 'local',
            channel: 'local',
            value: {
              version: 1,
              id: `evt-${session.sessionId}-${Date.now()}`,
              time: session.updatedAt,
              type: 'session',
              sessionId: session.sessionId,
              data: { ...session },
            },
          })
        }
      }

      const bridge: Partial<DesktopBridge> = {
        settings: async () => ({
          ...baseSettings,
          homeDir: '/Users/tester',
          pinnedWorkspaces: [cwd],
        }),
        channels: async () => [{ name: 'local', description: 'Local' }],
        connection: async () => ({ connected: true }),
        projects: async () => projectList,
        sessions: async (channel, projectId) =>
          [...records.values()].filter((session) => {
            if (deleted.has(session.sessionId)) return false
            if (session.channel !== channel) return false
            if (session.archived && !session.projectId) return false
            if (!projectId) return true
            if (projectId === 'quick') return session.projectId === null
            return (
              session.projectId === projectId || session.chatId === projectId
            )
          }),
        messages: async ({ sessionId }) => ({
          messages: records.has(sessionId)
            ? [
                {
                  id: `msg-${sessionId}`,
                  sessionId,
                  role: 'user',
                  text: `Transcript for ${records.get(sessionId)?.task || sessionId}`,
                  createdAt: '2026-12-16T10:00:00.000Z',
                },
              ]
            : [],
        }),
        branchInfo: async () => ({
          native: false,
          busy: false,
          leafId: null,
          canClone: false,
          entries: [],
        }),
        inspectSession: async (sessionId) => ({
          sessionId,
          cwd,
          modelLabel: 'test-provider/original',
          thinkingLevel: 'off',
          availableThinkingLevels: ['off'],
          usage: { tokens: 0, contextWindow: 1000, percent: 0, costTotal: 0 },
          activeTools: [],
          skills: [],
          promptTemplates: [],
          commands: [],
          extensions: [],
          hooks: { pre: [], post: [] },
          runningJobs: [],
          trusted: true,
        }),
        workspaceActivity: async ({ cwd: targetCwd, quick }) =>
          [...records.values()]
            .filter(
              (session) =>
                !deleted.has(session.sessionId) &&
                !session.archived &&
                session.projectId === null &&
                (quick
                  ? !session.workspaceCwd
                  : session.workspaceCwd === targetCwd),
            )
            .map((session) => ({
              sessionId: session.sessionId,
              messageId: `msg-${session.sessionId}`,
              createdAt: session.updatedAt,
              preview: `Preview for ${session.task}`,
            })),
        searchMessages: async ({ query }) => {
          const needle = query.toLowerCase()
          return [...records.values()]
            .filter(
              (session) =>
                !deleted.has(session.sessionId) &&
                session.task.toLowerCase().includes(needle),
            )
            .map((session) => ({
              sessionId: session.sessionId,
              projectId: session.projectId,
              messageId: `msg-${session.sessionId}`,
              snippet: `Transcript for ${session.task}`,
              sessionTitle: session.task,
              archived: session.archived === true,
            }))
        },
        setSessionArchived: async ({ sessionId, archived }) => {
          archiveCalls.push({ sessionId, archived })
          const gate = deferred.get(sessionId)
          if (gate) await gate.promise
          const failMessage = failOnce.get(sessionId)
          if (failMessage) {
            failOnce.delete(sessionId)
            throw new Error(failMessage)
          }
          const target = records.get(sessionId)
          if (!target) return undefined
          if (target.isHub && archived) {
            throw new Error('Cannot archive a project Main session')
          }
          target.archived = archived
          return { ...target }
        },
        deleteSession: async ({ sessionId }) => {
          deleteCalls.push(sessionId)
          deleted.add(sessionId)
          return true
        },
        showContextMenu: async (items: ContextMenuItem[]) => {
          lastMenuLabels.length = 0
          for (const item of items) {
            if ('label' in item) lastMenuLabels.push(item.label)
          }
          const picked = nextMenu
            ? items.find((item) => 'label' in item && item.label === nextMenu)
            : undefined
          nextMenu = null
          return picked && 'id' in picked ? picked.id : null
        },
        onEvent: (listener) => {
          listeners.add(listener)
          return () => {
            listeners.delete(listener)
          }
        },
      }
      window.vela = { ...window.vela, ...bridge } as DesktopBridge
      window.archive945 = {
        lastMenuLabels,
        archiveCalls,
        deleteCalls,
        chooseMenu(label) {
          nextMenu = label
        },
        deferArchive(sessionId) {
          deferred.set(sessionId, Promise.withResolvers<void>())
        },
        resolveArchive(sessionId) {
          deferred.get(sessionId)?.resolve()
          deferred.delete(sessionId)
        },
        rejectArchive(sessionId, message) {
          deferred.get(sessionId)?.reject(new Error(message))
          deferred.delete(sessionId)
        },
        failNextArchive(sessionId, message) {
          failOnce.set(sessionId, message)
        },
        setState(sessionId, state) {
          const target = records.get(sessionId)
          if (!target) return
          target.state = state
          publishSession(target)
        },
        archivedIds: () =>
          [...records.values()]
            .filter((session) => session.archived)
            .map((session) => session.sessionId)
            .sort(),
        deletedIds: () => [...deleted].sort(),
      }
    },
    {
      baseSettings: initialSettings,
      cwd: workspaceCwd,
      initialSessions: sessions,
      projectList: projects,
    },
  )
  await openRenderer()
  await script.dispose()
}

const mod = process.platform === 'darwin' ? 'Meta' : 'Control'

/** Verifies single-session archive across sidebar, WorkspaceHistory, and Cmd+K, plus bulk cleanup (#945). */
export async function verifyStandaloneArchiveAndBulk(
  page: Page,
  initialSettings: SettingsState,
  openRenderer: () => Promise<void>,
  scenario:
    | 'single-archive'
    | 'bulk-archive-and-guards'
    | 'bulk-delete-and-edges',
) {
  const cwd = '/Users/tester/code/alpha'
  const sidebar = page.getByLabel('Sidebar')
  const sessionsRegion = sidebar.getByRole('region', { name: 'Sessions' })

  try {
    if (scenario === 'single-archive') {
      const project: Project = {
        id: 'proj-main',
        channel: 'local',
        name: 'AlphaProj',
        cwd: '/Users/tester/code/alpha-proj',
        hubSessionId: 'hub-main',
      }
      await mountFixture(
        page,
        initialSettings,
        openRenderer,
        cwd,
        [
          makeSession('hub-main', '', isoMinute(1), {
            chatId: project.id,
            chatKind: 'direct',
            projectId: project.id,
            isHub: true,
          }),
          makeSession('q-1', 'Quick First', isoMinute(30)),
          makeSession('q-2', 'Quick Second', isoMinute(20)),
          makeSession('q-3', 'Quick Third', isoMinute(10)),
          makeSession('w-1', 'Workspace One', isoMinute(25), {
            workspaceCwd: cwd,
          }),
          makeSession('w-2', 'Workspace Two', isoMinute(15), {
            workspaceCwd: cwd,
          }),
        ],
        [project],
      )

      // Open active quick chat q-1, then archive from sidebar with a pending RPC gate.
      await sessionsRegion.getByTitle('Quick First', { exact: true }).click()
      await page
        .getByText('Transcript for Quick First', { exact: true })
        .waitFor()
      await page.evaluate(() => {
        window.archive945!.deferArchive('q-1')
        window.archive945!.chooseMenu('Archive session')
      })
      await sessionsRegion
        .getByTitle('Quick First', { exact: true })
        .click({ button: 'right' })

      // Disappears immediately from sidebar before RPC resolves, while the open
      // conversation stays visible instead of flashing the empty Quick chat draft (#981).
      await sessionsRegion
        .getByTitle('Quick First', { exact: true })
        .waitFor({ state: 'detached' })
      expect(
        await page
          .getByText('Transcript for Quick First', { exact: true })
          .isVisible(),
      ).toBe(true)
      expect(
        await page
          .getByText(
            'Ask Vela anything right away — no project folder required.',
          )
          .count(),
      ).toBe(0)
      const menuLabels = await page.evaluate(
        () => window.archive945!.lastMenuLabels,
      )
      expect(menuLabels).toContain('Archive session')

      // Resolving navigates cleanly to the next visible standalone session (q-2).
      await page.evaluate(() => window.archive945!.resolveArchive('q-1'))
      await page
        .getByText('Transcript for Quick Second', { exact: true })
        .waitFor()
      expect(
        await sessionsRegion
          .getByTitle('Quick Second', { exact: true })
          .getAttribute('aria-current'),
      ).toBe('page')

      // Rejecting archive on active q-2 rolls it back, keeps it active, and shows a visible error.
      await page.evaluate(() => {
        window.archive945!.failNextArchive('q-2', 'Archive RPC failed')
        window.archive945!.chooseMenu('Archive session')
      })
      await sessionsRegion
        .getByTitle('Quick Second', { exact: true })
        .click({ button: 'right' })
      await page.getByText('Archive RPC failed').waitFor()
      await sessionsRegion.getByTitle('Quick Second', { exact: true }).waitFor()
      await page
        .getByText('Transcript for Quick Second', { exact: true })
        .waitFor()

      // Archive q-2 via Cmd+K with a pending RPC gate while q-3 remains:
      // sidebar drops q-2, main view keeps q-2 visible (no empty draft flash), then moves to q-3 (#981).
      await page.evaluate(() => window.archive945!.deferArchive('q-2'))
      await page.keyboard.press(`${mod}+k`)
      const palette = page.getByRole('dialog', { name: /Command/i })
      const paletteInput = palette.getByRole('combobox')
      await paletteInput.fill('archive')
      await palette
        .getByRole('option', { name: /Archive current session/ })
        .click()
      await sessionsRegion
        .getByTitle('Quick Second', { exact: true })
        .waitFor({ state: 'detached' })
      expect(
        await page
          .getByText('Transcript for Quick Second', { exact: true })
          .isVisible(),
      ).toBe(true)
      expect(
        await page
          .getByText(
            'Ask Vela anything right away — no project folder required.',
          )
          .count(),
      ).toBe(0)
      await page.evaluate(() => window.archive945!.resolveArchive('q-2'))
      await page
        .getByText('Transcript for Quick Third', { exact: true })
        .waitFor()

      // Archive the last quick chat q-3 via Cmd+K -> lands on empty quick chat state.
      await page.keyboard.press(`${mod}+k`)
      await paletteInput.fill('archive')
      await palette
        .getByRole('option', { name: /Archive current session/ })
        .click()
      await sessionsRegion
        .getByTitle('Quick Third', { exact: true })
        .waitFor({ state: 'detached' })
      await page
        .getByText('Ask Vela anything right away — no project folder required.')
        .waitFor()

      // Archived quick chat stays searchable via Cmd+K message search.
      await page.keyboard.press(`${mod}+k`)
      await paletteInput.fill('Quick First')
      await palette.getByRole('option', { name: /Quick First/ }).waitFor()
      await page.keyboard.press('Escape')
      await palette.waitFor({ state: 'hidden' })

      // Project Main hub never exposes Archive current session in Cmd+K or sidebar context menu.
      await sidebar.getByRole('button', { name: 'AlphaProj Local' }).click()
      await page
        .getByRole('heading', { name: 'AlphaProj', exact: true })
        .waitFor()
      await page.keyboard.press(`${mod}+k`)
      await paletteInput.fill('archive')
      expect(
        await palette
          .getByRole('option', { name: /Archive current session/ })
          .count(),
      ).toBe(0)
      await page.keyboard.press('Escape')
      await palette.waitFor({ state: 'hidden' })
      await page.evaluate(() => window.archive945!.chooseMenu(null))
      await sidebar
        .getByRole('button', { name: 'AlphaProj Local' })
        .click({ button: 'right' })
      const projectMenu = await page.evaluate(
        () => window.archive945!.lastMenuLabels,
      )
      expect(projectMenu).not.toContain('Archive session')

      // Single-session archive from WorkspaceHistory: error stays inline and rolls back; success removes and advances active session.
      await sessionsRegion.getByTitle('Workspace One', { exact: true }).click()
      await page
        .getByText('Transcript for Workspace One', { exact: true })
        .waitFor()
      await sessionsRegion
        .getByRole('button', { name: 'View all 2 sessions in alpha' })
        .click()
      const history = page.getByRole('dialog', { name: 'alpha' })
      await history.getByRole('option', { name: /Workspace One/ }).waitFor()

      await page.evaluate(() => {
        window.archive945!.failNextArchive('w-1', 'History archive denied')
        window.archive945!.chooseMenu('Archive session')
      })
      await history
        .getByRole('button', { name: 'Actions for Workspace One' })
        .click()
      await history
        .getByRole('alert')
        .filter({ hasText: 'History archive denied' })
        .waitFor()
      expect(
        await history.getByRole('option', { name: /Workspace One/ }).count(),
      ).toBe(1)

      await page.evaluate(() =>
        window.archive945!.chooseMenu('Archive session'),
      )
      await history
        .getByRole('button', { name: 'Actions for Workspace One' })
        .click()
      await history
        .getByRole('option', { name: /Workspace One/ })
        .waitFor({ state: 'detached' })
      expect(await history.isVisible()).toBe(true)
      await page.keyboard.press('Escape')
      await history.waitFor({ state: 'hidden' })
      await page
        .getByText('Transcript for Workspace Two', { exact: true })
        .waitFor()
      expect(
        await page.evaluate(() => window.archive945!.archivedIds()),
      ).toEqual(['q-1', 'q-2', 'q-3', 'w-1'])
      return
    }

    if (scenario === 'bulk-archive-and-guards') {
      const idleSessions = Array.from({ length: 10 }, (_, idx) =>
        makeSession(
          `idle-${idx + 1}`,
          `Idle Chat ${idx + 1}`,
          isoMinute(idx + 1),
          {
            workspaceCwd: cwd,
          },
        ),
      )
      await mountFixture(page, initialSettings, openRenderer, cwd, [
        ...idleSessions,
        makeSession('run-1', 'Running Chat', isoMinute(40), {
          workspaceCwd: cwd,
          state: 'running',
        }),
        makeSession('queue-1', 'Queued Chat', isoMinute(39), {
          workspaceCwd: cwd,
          state: 'queued',
        }),
        makeSession('wait-1', 'Waiting Chat', isoMinute(38), {
          workspaceCwd: cwd,
          state: 'waiting',
        }),
        makeSession('wt-1', 'Worktree Chat', isoMinute(37), {
          workspaceCwd: cwd,
          worktreeId: 'worktree-99',
        }),
      ])

      await sessionsRegion
        .getByRole('button', { name: 'View all 14 sessions in alpha' })
        .click()
      const history = page.getByRole('dialog', { name: 'alpha' })
      await history.getByRole('option', { name: /Idle Chat 10/ }).waitFor()

      await history.getByRole('button', { name: 'Select', exact: true }).click()
      const toolbar = history.getByRole('region', {
        name: 'Bulk session actions',
      })
      await toolbar.waitFor()
      expect(await toolbar.getByText('0 selected').count()).toBe(1)

      // Toolbar fits inside the 628px dialog without horizontal overflow.
      const [dialogBox, toolbarBox] = await Promise.all([
        history.boundingBox(),
        toolbar.boundingBox(),
      ])
      expect(toolbarBox!.x + toolbarBox!.width).toBeLessThanOrEqual(
        dialogBox!.x + dialogBox!.width + 0.5,
      )

      // Disabled checkboxes carry clear tooltips for all four ineligible categories.
      for (const title of [
        'Running Chat',
        'Queued Chat',
        'Waiting Chat',
        'Worktree Chat',
      ]) {
        const box = history.getByRole('checkbox', { name: `Select ${title}` })
        expect(await box.isDisabled()).toBe(true)
        expect(
          (await box.getAttribute('title'))?.trim().length,
        ).toBeGreaterThan(0)
      }

      await toolbar.getByRole('button', { name: 'Select visible' }).click()
      await toolbar.getByText('10 selected').waitFor()
      await toolbar.getByRole('button', { name: 'Clear visible' }).waitFor()
      expect(
        await history
          .getByRole('checkbox', { name: 'Select Running Chat' })
          .isChecked(),
      ).toBe(false)

      // Gate the first archive to confirm no blocking dialog opens and controls lock during run.
      await page.evaluate(() => window.archive945!.deferArchive('idle-10'))
      await toolbar.getByRole('button', { name: 'Archive selected' }).click()
      expect(await page.getByRole('dialog').count()).toBe(1)
      await page.waitForFunction(
        () =>
          window.archive945!.archiveCalls.some(
            (call) => call.sessionId === 'idle-10',
          ),
        undefined,
        { polling: 20 },
      )
      expect(
        await toolbar
          .getByRole('button', { name: 'Archive selected' })
          .isDisabled(),
      ).toBe(true)
      expect(
        await toolbar
          .getByRole('button', { name: 'Delete selected' })
          .isDisabled(),
      ).toBe(true)
      expect(
        await toolbar.getByRole('button', { name: 'Cancel' }).isDisabled(),
      ).toBe(true)

      await page.evaluate(() => window.archive945!.resolveArchive('idle-10'))
      await history
        .getByRole('status')
        .filter({
          hasText:
            'Archived 10 sessions. Skipped 4 active or worktree sessions.',
        })
        .waitFor()
      await toolbar.waitFor({ state: 'detached' })
      expect(await history.getByRole('option').count()).toBe(4)
      expect(
        await page.evaluate(() => window.archive945!.archivedIds()),
      ).toEqual(idleSessions.map((session) => session.sessionId).sort())
      return
    }

    // Scenario: bulk-delete-and-edges
    await mountFixture(page, initialSettings, openRenderer, cwd, [
      makeSession('e-1', 'Edge One', isoMinute(10), { workspaceCwd: cwd }),
      makeSession('e-2', 'Edge Two', isoMinute(9), { workspaceCwd: cwd }),
      makeSession('p-1', 'Partial One', isoMinute(8), { workspaceCwd: cwd }),
      makeSession('p-2', 'Partial Two', isoMinute(7), { workspaceCwd: cwd }),
      makeSession('p-3', 'Partial Three', isoMinute(6), { workspaceCwd: cwd }),
      makeSession('d-1', 'Delete One', isoMinute(5), { workspaceCwd: cwd }),
      makeSession('d-2', 'Delete Two', isoMinute(4), { workspaceCwd: cwd }),
      makeSession('keep-1', 'Keep Me', isoMinute(1), { workspaceCwd: cwd }),
    ])

    await sessionsRegion
      .getByRole('button', { name: 'View all 8 sessions in alpha' })
      .click()
    const history = page.getByRole('dialog', { name: 'alpha' })
    await history.getByRole('option', { name: /Edge One/ }).waitFor()
    await history.getByRole('button', { name: 'Select', exact: true }).click()
    const toolbar = history.getByRole('region', {
      name: 'Bulk session actions',
    })

    // Live state transition between checking and clicking skips the newly active session.
    await history.getByRole('checkbox', { name: 'Select Edge One' }).click()
    await history.getByRole('checkbox', { name: 'Select Edge Two' }).click()
    await toolbar.getByText('2 selected').waitFor()
    await page.evaluate(() => window.archive945!.setState('e-2', 'running'))
    await toolbar.getByRole('button', { name: 'Archive selected' }).click()
    await history
      .getByRole('status')
      .filter({
        hasText: 'Archived 1 session. Skipped 1 active or worktree session.',
      })
      .waitFor()
    expect(await page.evaluate(() => window.archive945!.archivedIds())).toEqual(
      ['e-1'],
    )

    // Partial failure keeps only the failed session selected so the user can retry or inspect.
    await history.getByRole('button', { name: 'Select', exact: true }).click()
    await history.getByRole('checkbox', { name: 'Select Partial One' }).click()
    await history.getByRole('checkbox', { name: 'Select Partial Two' }).click()
    await history
      .getByRole('checkbox', { name: 'Select Partial Three' })
      .click()
    await page.evaluate(() =>
      window.archive945!.failNextArchive('p-2', 'Disk full'),
    )
    await toolbar.getByRole('button', { name: 'Archive selected' }).click()
    await history
      .getByRole('alert')
      .filter({
        hasText:
          'Archived 2 sessions. Failed to archive 1 session (Disk full).',
      })
      .waitFor()
    await toolbar.getByText('1 selected').waitFor()
    expect(
      await history
        .getByRole('checkbox', { name: 'Select Partial Two' })
        .isChecked(),
    ).toBe(true)

    // Escape exits select mode first and clears selection without closing WorkspaceHistory.
    await page.keyboard.press('Escape')
    await toolbar.waitFor({ state: 'detached' })
    expect(await history.isVisible()).toBe(true)
    await history.getByRole('button', { name: 'Select', exact: true }).click()
    await toolbar.getByText('0 selected').waitFor()

    // Bulk delete requires ConfirmDialog; Cancel does nothing, Confirm deletes all selected.
    await page.keyboard.press('Escape')
    await page.keyboard.press('Escape')
    await history.waitFor({ state: 'hidden' })
    await sessionsRegion.getByTitle('Delete One', { exact: true }).click()
    await page.getByText('Transcript for Delete One', { exact: true }).waitFor()
    await sessionsRegion
      .getByRole('button', { name: 'View all 5 sessions in alpha' })
      .click()
    await history.getByRole('option', { name: /Delete One/ }).waitFor()
    await history.getByRole('button', { name: 'Select', exact: true }).click()
    await history.getByRole('checkbox', { name: 'Select Partial Two' }).click()
    await history.getByRole('checkbox', { name: 'Select Delete One' }).click()
    await history.getByRole('checkbox', { name: 'Select Delete Two' }).click()
    await toolbar.getByRole('button', { name: 'Delete selected' }).click()

    const confirm = page.getByRole('dialog', { name: 'Delete 3 sessions' })
    await confirm.waitFor()
    expect(await page.evaluate(() => window.archive945!.deleteCalls)).toEqual(
      [],
    )
    await confirm.getByRole('button', { name: 'Cancel' }).click()
    await confirm.waitFor({ state: 'detached' })
    expect(await page.evaluate(() => window.archive945!.deleteCalls)).toEqual(
      [],
    )
    await toolbar.getByText('3 selected').waitFor()

    await toolbar.getByRole('button', { name: 'Delete selected' }).click()
    await confirm.getByRole('button', { name: 'Delete 3 sessions' }).click()
    await confirm.waitFor({ state: 'detached' })
    await history
      .getByRole('status')
      .filter({ hasText: 'Deleted 3 sessions.' })
      .waitFor()
    expect(await page.evaluate(() => window.archive945!.deletedIds())).toEqual([
      'd-1',
      'd-2',
      'p-2',
    ])
    await page.keyboard.press('Escape')
    await history.waitFor({ state: 'hidden' })
    // Active deleted session navigated away to the next visible session in alpha (Edge Two).
    await page.getByText('Transcript for Edge Two', { exact: true }).waitFor()
  } finally {
    await page.evaluate(() => {
      delete window.archive945
      for (const key of [
        'vela:sidebar-groups-collapsed',
        'vela:last-view',
        'vela:composer-drafts',
      ]) {
        try {
          localStorage.removeItem(key)
        } catch {
          // Ignore storage cleanup errors on about:blank.
        }
      }
    })
    await page.goto('about:blank')
  }
}
