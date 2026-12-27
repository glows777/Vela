import { expect } from 'bun:test'
import type { Page } from 'playwright'
import type {
  DesktopBridge,
  Event,
  Message,
  Project,
  Session,
  SettingsState,
} from '../src/shared/bridge.ts'
import type {
  MainSessionPreflight,
  MainSessionRestartResult,
  PreviousMainBranch,
  PreviousMainConversation,
  PreviousMainConversationList,
  PreviousMainConversationPage,
} from '../src/shared/main-session.ts'

interface FixtureControl {
  setNextRestart(
    mode:
      | { kind: 'ok'; emitEvent?: boolean; result: MainSessionRestartResult }
      | {
          kind: 'error'
          message: string
          nextPreflight?: MainSessionPreflight
        },
  ): void
  deferNextRestart(): void
  releaseRestart(): void
  emit(event: Event): void
  counts(): {
    restarts: Array<{ sessionId: string; fingerprint: string }>
    preflights: string[]
    lists: string[]
    branchActions: number
  }
  setLocalRestarted(): void
  setLarkRestarted(): void
}

declare global {
  interface Window {
    __mainSessionFixture?: FixtureControl
  }
}

const STORAGE_KEY = '__test_main_session_906_state'

function msg(
  id: string,
  sessionId: string,
  role: 'user' | 'assistant',
  text: string,
  createdAt = '2026-12-16T09:00:00.000Z',
): Message {
  return { id, sessionId, role, text, createdAt }
}

/** Verifies #906 Desktop UI: entry points, preflight modal, races/failures, read-only history, Lark timeline preservation, and reopen persistence. */
export async function verifyMainSession(
  page: Page,
  initialSettings: SettingsState,
  openRenderer: () => Promise<void>,
) {
  const localProject: Project = {
    id: 'proj-alpha',
    channel: 'local',
    name: 'Alpha',
    cwd: '/fixture/alpha',
    hubSessionId: 'hub-local',
    checks: { folderExists: true, hasGit: true, hasAgentsMd: true },
  }
  const larkProject: Project = {
    id: 'oc_ops_group',
    channel: 'lark',
    name: 'Ops Group',
    sessionId: 'hub-lark',
  }

  const branchABranches: PreviousMainBranch[] = [
    {
      tipId: 'tip-a',
      label: null,
      messageCount: 2,
      firstAt: '2026-12-16T08:00:00.000Z',
      lastAt: '2026-12-16T08:01:00.000Z',
      preview: 'Answer on branch A',
      isRecordedTip: true,
    },
    {
      tipId: 'tip-b',
      label: 'Branch B label',
      messageCount: 2,
      firstAt: '2026-12-16T08:00:00.000Z',
      lastAt: '2026-12-16T08:02:00.000Z',
      preview: 'Answer on branch B',
      isRecordedTip: false,
    },
  ]
  const legacyBranches: PreviousMainBranch[] = [
    {
      tipId: 'leg-a',
      label: 'Legacy A',
      messageCount: 1,
      firstAt: '2026-12-15T08:00:00.000Z',
      lastAt: '2026-12-15T08:00:00.000Z',
      preview: 'Legacy A reply',
      isRecordedTip: false,
    },
    {
      tipId: 'leg-b',
      label: 'Legacy B',
      messageCount: 1,
      firstAt: '2026-12-15T08:05:00.000Z',
      lastAt: '2026-12-15T08:05:00.000Z',
      preview: 'Legacy B reply',
      isRecordedTip: false,
    },
  ]
  const localConvs: PreviousMainConversation[] = [
    {
      rootId: 'root-ba',
      recordedTipId: 'tip-a',
      hasRecordedTip: true,
      resetAt: '2026-12-16T12:00:00.000Z',
      firstAt: '2026-12-16T08:00:00.000Z',
      lastAt: '2026-12-16T08:02:00.000Z',
      messageCount: 2,
      preview: 'Question on branch root',
      branches: branchABranches,
    },
    {
      rootId: 'root-legacy',
      recordedTipId: null,
      hasRecordedTip: false,
      resetAt: null,
      firstAt: '2026-12-15T08:00:00.000Z',
      lastAt: '2026-12-15T08:05:00.000Z',
      messageCount: 2,
      preview: 'Older unrecorded conversation',
      branches: legacyBranches,
    },
  ]
  const larkConv: PreviousMainConversation = {
    rootId: 'lark-root-1',
    recordedTipId: 'lark-tip-1',
    hasRecordedTip: true,
    resetAt: '2026-12-16T12:10:00.000Z',
    firstAt: '2026-12-16T09:00:00.000Z',
    lastAt: '2026-12-16T09:01:00.000Z',
    messageCount: 2,
    preview: 'Old Lark prompt',
    branches: [
      {
        tipId: 'lark-tip-1',
        label: null,
        messageCount: 2,
        firstAt: '2026-12-16T09:00:00.000Z',
        lastAt: '2026-12-16T09:01:00.000Z',
        preview: 'Old Lark model turn from DB',
        isRecordedTip: true,
      },
    ],
  }

  const initialPersisted = {
    localRestarted: false,
    larkRestarted: false,
  }

  const pagesByKey: Record<string, PreviousMainConversationPage<Message>> = {
    'hub-local:root-ba:default': {
      rootId: 'root-ba',
      tipId: 'tip-a',
      recordedTipId: 'tip-a',
      hasRecordedTip: true,
      branches: branchABranches,
      messages: [
        msg('ba-u', 'hub-local', 'user', 'Question on branch root'),
        msg('ba-a', 'hub-local', 'assistant', 'Answer on branch A'),
      ],
    },
    'hub-local:root-ba:tip-a': {
      rootId: 'root-ba',
      tipId: 'tip-a',
      recordedTipId: 'tip-a',
      hasRecordedTip: true,
      branches: branchABranches,
      messages: [
        msg('ba-u', 'hub-local', 'user', 'Question on branch root'),
        msg('ba-a', 'hub-local', 'assistant', 'Answer on branch A'),
      ],
    },
    'hub-local:root-ba:tip-b': {
      rootId: 'root-ba',
      tipId: 'tip-b',
      recordedTipId: 'tip-a',
      hasRecordedTip: true,
      branches: branchABranches,
      messages: [
        msg('ba-u', 'hub-local', 'user', 'Question on branch root'),
        msg('ba-b', 'hub-local', 'assistant', 'Answer on branch B'),
      ],
    },
    'hub-local:root-legacy:default': {
      rootId: 'root-legacy',
      tipId: null,
      recordedTipId: null,
      hasRecordedTip: false,
      branches: legacyBranches,
      messages: [],
    },
    'hub-local:root-legacy:leg-a': {
      rootId: 'root-legacy',
      tipId: 'leg-a',
      recordedTipId: null,
      hasRecordedTip: false,
      branches: legacyBranches,
      messages: [msg('la-1', 'hub-local', 'assistant', 'Legacy A reply')],
    },
    'hub-lark:lark-root-1:default': {
      rootId: 'lark-root-1',
      tipId: 'lark-tip-1',
      recordedTipId: 'lark-tip-1',
      hasRecordedTip: true,
      branches: larkConv.branches,
      messages: [
        msg('lk-u', 'hub-lark', 'user', 'Old Lark prompt'),
        msg('lk-a', 'hub-lark', 'assistant', 'Old Lark model turn from DB'),
      ],
    },
  }

  const busyPreflight: MainSessionPreflight = {
    sessionId: 'hub-local',
    projectId: 'proj-alpha',
    channel: 'local',
    fingerprint: 'fp-1',
    isFresh: false,
    hasActiveWork: true,
    activeRunId: 'run-1',
    queuedInputs: 2,
    pendingApprovals: 1,
    runningJobs: 1,
    pendingFollowups: 3,
  }
  const idleLarkPreflight: MainSessionPreflight = {
    sessionId: 'hub-lark',
    projectId: 'oc_ops_group',
    channel: 'lark',
    fingerprint: 'fp-lark-1',
    isFresh: false,
    hasActiveWork: false,
    activeRunId: null,
    queuedInputs: 0,
    pendingApprovals: 0,
    runningJobs: 0,
    pendingFollowups: 0,
  }

  const script = await page.addInitScript(
    ({
      storageKey,
      baseSettings,
      projects,
      defaults,
      localConvs,
      larkConv,
      pagesByKey,
      busyPreflight,
      idleLarkPreflight,
    }) => {
      const readPersisted = () => {
        try {
          const raw = localStorage.getItem(storageKey)
          if (raw) return JSON.parse(raw) as typeof defaults
        } catch {}
        return { ...defaults }
      }
      const writePersisted = (next: typeof defaults) => {
        localStorage.setItem(storageKey, JSON.stringify(next))
      }

      const persisted = readPersisted()
      const settings: SettingsState = {
        ...baseSettings,
        homeDir: '/fixture',
        lark: { ...baseSettings.lark, enabled: true },
      }
      const listeners = new Set<(event: Event) => void>()
      const restarts: Array<{ sessionId: string; fingerprint: string }> = []
      const preflights: string[] = []
      const lists: string[] = []
      let branchActions = 0
      const preflightBySession: Record<string, MainSessionPreflight> = {
        'hub-local': { ...busyPreflight },
        'hub-lark': { ...idleLarkPreflight },
      }
      let nextRestart:
        | { kind: 'ok'; emitEvent?: boolean; result: MainSessionRestartResult }
        | {
            kind: 'error'
            message: string
            nextPreflight?: MainSessionPreflight
          } = {
        kind: 'error',
        message: 'Unexpected restart call',
      }
      let restartGate: PromiseWithResolvers<void> | undefined

      const currentSessions = (): Session[] => [
        {
          channel: 'local',
          sessionId: 'hub-local',
          source: 'Desktop',
          chatId: 'proj-alpha',
          chatKind: 'direct',
          projectId: 'proj-alpha',
          isHub: true,
          blank: persisted.localRestarted,
          task: '',
          state: persisted.localRestarted ? 'done' : 'running',
          requester: { id: 'local-user', name: 'You' },
          updatedAt: persisted.localRestarted
            ? '2026-12-16T12:00:00.000Z'
            : '2026-12-16T09:00:00.000Z',
        },
        ...(persisted.larkRestarted
          ? []
          : [
              {
                channel: 'lark' as const,
                sessionId: 'hub-lark',
                chatId: 'oc_ops_group',
                chatKind: 'group' as const,
                projectId: 'oc_ops_group',
                isHub: true,
                task: '',
                state: 'done' as const,
                requester: { id: 'lark', name: 'Lark' },
                updatedAt: '2026-12-16T09:01:00.000Z',
              },
            ]),
      ]

      const emit = (event: Event) => {
        for (const listener of listeners) listener(event)
      }

      const bridge: Partial<DesktopBridge> = {
        settings: async () => settings,
        channels: async () => [
          { name: 'local', description: 'Local' },
          { name: 'lark', description: 'Lark' },
        ],
        connection: async () => ({ connected: true }),
        legacyProjects: async () => projects,
        sessions: async (channel, projectId) =>
          currentSessions().filter((s) => {
            if (s.channel !== channel) return false
            if (!projectId) return true
            if (projectId === 'quick') return s.projectId === null
            return s.projectId === projectId || s.chatId === projectId
          }),
        messages: async ({ sessionId }) => {
          if (sessionId === 'hub-local') {
            return {
              messages: persisted.localRestarted
                ? []
                : [
                    {
                      id: 'loc-1',
                      sessionId: 'hub-local',
                      role: 'user',
                      text: 'Initial local turn',
                      createdAt: '2026-12-16T09:00:00.000Z',
                    },
                  ],
            }
          }
          if (sessionId === 'hub-lark') {
            return {
              messages: [
                {
                  id: 'om-tl-1',
                  sessionId: 'hub-lark',
                  role: 'user',
                  senderName: 'Alice',
                  text: 'Group timeline message stays visible',
                  createdAt: '2026-12-16T09:00:00.000Z',
                },
              ],
            }
          }
          return { messages: [] }
        },
        branchInfo: async () => ({
          native: true,
          busy: false,
          leafId: persisted.localRestarted ? null : 'loc-1',
          canClone: false,
          entries: [],
        }),
        branchAction: async () => {
          branchActions += 1
          return { editorText: '', leafId: null }
        },
        inspectSession: async (sessionId) => ({
          sessionId,
          cwd: '/fixture/alpha',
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
        listDrivers: async () => [{ id: 'vela', available: true }],
        driverModels: async () => ({
          models: [{ id: 'test-provider/original', name: 'Original' }],
          thinkingLevels: ['off'],
        }),
        listApprovals: async () => [],
        workspaceActivity: async () => [],
        searchMessages: async () => [],
        getProjectInstructions: async () => ({
          path: '/fixture/alpha/AGENTS.md',
          content: '',
          exists: true,
          trusted: true,
          environment: 'local',
        }),
        getProjectUsage: async () => ({
          runs: 0,
          records: 0,
          inputTokens: 0,
          outputTokens: 0,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          knownCostUsd: 0,
          unknownCostRecords: 0,
        }),
        listEnvironments: async () => [],
        listRoutines: async () => [],
        listMemory: async () => [],
        savePreferences: async (patch) => {
          Object.assign(settings, patch)
          return settings
        },
        mainSessionPreflight: async (sessionId) => {
          preflights.push(sessionId)
          return { ...preflightBySession[sessionId]! }
        },
        restartMainSession: async (sessionId, expectedFingerprint) => {
          restarts.push({ sessionId, fingerprint: expectedFingerprint })
          if (restartGate) {
            await restartGate.promise
            restartGate = undefined
          }
          const plan = nextRestart
          if (plan.kind === 'error') {
            if (plan.nextPreflight) {
              preflightBySession[sessionId] = { ...plan.nextPreflight }
            }
            throw new Error(plan.message)
          }
          if (sessionId === 'hub-local') {
            persisted.localRestarted = true
            writePersisted(persisted)
          } else if (sessionId === 'hub-lark') {
            persisted.larkRestarted = true
            writePersisted(persisted)
          }
          if (plan.emitEvent) {
            if (sessionId === 'hub-lark') {
              emit({
                type: 'session_reset',
                channel: 'lark',
                sessionId: 'hub-lark',
              })
            } else {
              emit({
                type: 'local',
                channel: 'local',
                value: {
                  version: 1,
                  id: 'ev-reset',
                  time: '2026-12-16T12:00:00.000Z',
                  type: 'session_reset',
                  sessionId,
                  data: {},
                },
              })
            }
          }
          return plan.result
        },
        listPreviousMainConversations: async (
          sessionId,
        ): Promise<PreviousMainConversationList> => {
          lists.push(sessionId)
          if (sessionId === 'hub-local') {
            return persisted.localRestarted
              ? {
                  sessionId,
                  isActiveEmpty: true,
                  latestResetAt: '2026-12-16T12:00:00.000Z',
                  conversations: localConvs,
                }
              : {
                  sessionId,
                  isActiveEmpty: false,
                  latestResetAt: null,
                  conversations: [],
                }
          }
          if (sessionId === 'hub-lark') {
            return persisted.larkRestarted
              ? {
                  sessionId,
                  isActiveEmpty: true,
                  latestResetAt: '2026-12-16T12:10:00.000Z',
                  conversations: [larkConv],
                }
              : {
                  sessionId,
                  isActiveEmpty: false,
                  latestResetAt: null,
                  conversations: [],
                }
          }
          return {
            sessionId,
            isActiveEmpty: true,
            latestResetAt: null,
            conversations: [],
          }
        },
        readPreviousMainConversation: async (input) => {
          const key = `${input.sessionId}:${input.rootId}:${input.tipId ?? 'default'}`
          const found = pagesByKey[key]
          if (!found) throw new Error(`Missing fixture page ${key}`)
          return found
        },
        onEvent: (listener) => {
          listeners.add(listener)
          return () => listeners.delete(listener)
        },
        onNavigateSession: () => () => {},
        onOpenSettings: () => () => {},
      }

      window.vela = { ...window.vela, ...bridge } as DesktopBridge
      window.__mainSessionFixture = {
        setNextRestart: (mode) => {
          nextRestart = mode
        },
        deferNextRestart: () => {
          restartGate = Promise.withResolvers<void>()
        },
        releaseRestart: () => {
          restartGate?.resolve()
        },
        emit,
        counts: () => ({
          restarts: [...restarts],
          preflights: [...preflights],
          lists: [...lists],
          branchActions,
        }),
        setLocalRestarted: () => {
          persisted.localRestarted = true
          writePersisted(persisted)
        },
        setLarkRestarted: () => {
          persisted.larkRestarted = true
          writePersisted(persisted)
        },
      }
    },
    {
      storageKey: STORAGE_KEY,
      baseSettings: initialSettings,
      projects: [localProject, larkProject],
      defaults: initialPersisted,
      localConvs,
      larkConv,
      pagesByKey,
      busyPreflight,
      idleLarkPreflight,
    },
  )

  const mod = process.platform === 'darwin' ? 'Meta' : 'Control'
  const sidebar = page.getByLabel('Sidebar')
  const banner = page.getByRole('banner')
  const dialog = page.getByRole('dialog', { name: 'Start a new Main session?' })

  try {
    await page.setViewportSize({ width: 1280, height: 800 })
    await openRenderer()
    await page.evaluate((k) => localStorage.removeItem(k), STORAGE_KEY)

    // Open Local project: header button visible, Previous Main hidden at N=0
    await sidebar
      .getByRole('button', { name: 'Alpha Local', exact: true })
      .click()
    await page.getByText('Initial local turn', { exact: true }).waitFor()
    await banner.getByRole('button', { name: 'New Main session…' }).waitFor()
    expect(
      await banner
        .getByRole('button', { name: /Previous Main conversations/ })
        .count(),
    ).toBe(0)

    // Entry point 1: Command palette -> Escape cancels with zero restart RPC
    await page.keyboard.press(`${mod}+k`)
    const search = page.getByRole('combobox', {
      name: 'Command palette search',
    })
    await search.waitFor()
    await search.fill('New Main session')
    await page.getByText('New Main session… · Alpha', { exact: true }).click()
    await dialog.waitFor()
    await dialog.getByText('1 running', { exact: true }).waitFor()
    await page.keyboard.press('Escape')
    await dialog.waitFor({ state: 'hidden' })
    expect(
      (await page.evaluate(() => window.__mainSessionFixture!.counts()))
        .restarts,
    ).toEqual([])

    // Entry point 2: Project Settings -> General -> Coordinator -> Cancel button
    await banner
      .getByRole('button', { name: 'Project Settings', exact: true })
      .click()
    const settingsDialog = page.getByRole('dialog', { name: 'General' })
    await settingsDialog.waitFor()
    await settingsDialog
      .getByRole('button', { name: 'New Main session…' })
      .click()
    await dialog.waitFor()
    await dialog.getByRole('button', { name: 'Cancel', exact: true }).click()
    await dialog.waitFor({ state: 'hidden' })
    expect(
      (await page.evaluate(() => window.__mainSessionFixture!.counts()))
        .restarts,
    ).toEqual([])

    // Entry point 3: Header button -> verify preflight counts & active confirm label
    await banner.getByRole('button', { name: 'New Main session…' }).click()
    await dialog.waitFor()
    await dialog.getByText('1 running', { exact: true }).waitFor()
    const impact = dialog.getByLabel('Current Main session impact')
    await impact.getByText('2', { exact: true }).waitFor()
    await impact.getByText('3', { exact: true }).waitFor()
    const stopConfirm = dialog.getByRole('button', {
      name: 'Stop active work and start new Main session',
      exact: true,
    })
    await stopConfirm.waitFor()

    // Fingerprint mismatch keeps modal open, displays error, refreshes counts, keeps old message
    await page.evaluate(
      (updated) =>
        window.__mainSessionFixture!.setNextRestart({
          kind: 'error',
          message: 'Main session changed. Review again.',
          nextPreflight: updated,
        }),
      { ...busyPreflight, fingerprint: 'fp-2', queuedInputs: 5 },
    )
    await stopConfirm.click()
    await dialog
      .getByRole('alert')
      .filter({ hasText: 'Main session changed. Review again.' })
      .waitFor()
    await impact.getByText('5', { exact: true }).waitFor()
    expect(await dialog.isVisible()).toBe(true)

    // Non-mismatch failure preserves old coordinator & message
    await page.evaluate(() =>
      window.__mainSessionFixture!.setNextRestart({
        kind: 'error',
        message: 'Driver close failed',
      }),
    )
    await stopConfirm.click()
    await dialog
      .getByRole('alert')
      .filter({ hasText: 'Driver close failed' })
      .waitFor()
    await dialog.getByRole('button', { name: 'Cancel', exact: true }).click()
    await dialog.waitFor({ state: 'hidden' })
    expect(
      await page.getByText('Initial local turn', { exact: true }).count(),
    ).toBe(1)

    // Re-open & confirm with deferred response: repeat click disabled -> only 1 RPC
    await banner.getByRole('button', { name: 'New Main session…' }).click()
    await dialog.waitFor()
    await stopConfirm.waitFor()
    const beforeSuccess = (
      await page.evaluate(() => window.__mainSessionFixture!.counts())
    ).restarts.length
    await page.evaluate(() => {
      window.__mainSessionFixture!.deferNextRestart()
      window.__mainSessionFixture!.setNextRestart({
        kind: 'ok',
        emitEvent: false,
        result: {
          restarted: true,
          sessionId: 'hub-local',
          resetAt: '2026-12-16T12:00:00.000Z',
          droppedInboxCount: 3,
          droppedInboxIds: ['i1', 'i2', 'i3'],
          heldInboxCount: 1,
          heldInboxIds: ['i4'],
        },
      })
    })
    await stopConfirm.click()
    expect(await stopConfirm.isDisabled()).toBe(true)
    await stopConfirm.click({ force: true })
    await page.evaluate(() => window.__mainSessionFixture!.releaseRestart())
    await dialog.waitFor({ state: 'hidden' })
    const afterSuccess = await page.evaluate(() =>
      window.__mainSessionFixture!.counts(),
    )
    expect(afterSuccess.restarts.length).toBe(beforeSuccess + 1)
    expect(afterSuccess.restarts.at(-1)?.fingerprint).toBe('fp-2')

    // Local boundary card notes dropped + held counts, old message cleared, header count = 2
    const boundary = page.getByRole('region', { name: 'New Main conversation' })
    await boundary.waitFor()
    await boundary
      .getByText(/Previous conversation is kept in read-only history\./)
      .waitFor()
    await boundary
      .getByText(/3 confirmed queued inputs were dropped\./)
      .waitFor()
    await boundary
      .getByText(
        /1 input received after confirmation was held for the new Main session\./,
      )
      .waitFor()
    expect(
      await page.getByText('Initial local turn', { exact: true }).count(),
    ).toBe(0)
    await banner
      .getByRole('button', { name: 'Previous Main conversations (2)' })
      .waitFor()

    // Read-only history view: B -> A recorded tip defaults to A, other branch B browsable, no composer
    await banner
      .getByRole('button', { name: 'Previous Main conversations (2)' })
      .click()
    const history = page.getByRole('region', {
      name: 'Previous Main conversations',
    })
    await history.waitFor()
    await history
      .getByText(
        'Read-only previous Main conversation · not part of the current model context',
      )
      .waitFor()
    expect(await page.locator('textarea').count()).toBe(0)

    await history
      .getByRole('button', { name: /Question on branch root/ })
      .click()
    await history
      .getByText('Last active when this conversation was replaced')
      .waitFor()
    await history.getByText('Answer on branch A', { exact: true }).waitFor()
    expect(
      await history.getByText('Answer on branch B', { exact: true }).count(),
    ).toBe(0)
    await history.getByText('Other branches in this conversation').waitFor()
    await history.getByRole('button', { name: /Branch B label/ }).click()
    await history.getByText('Answer on branch B', { exact: true }).waitFor()
    await history
      .getByText('Viewing another branch from this conversation')
      .waitFor()
    expect(
      await history
        .getByText('Last active when this conversation was replaced')
        .count(),
    ).toBe(0)
    await history.getByRole('button', { name: 'Show replaced branch' }).click()
    await history
      .getByText('Last active when this conversation was replaced')
      .waitFor()

    // Legacy root with no recorded tip lists both branches equally, neither pre-selected
    await history.getByRole('button', { name: 'All previous (2)' }).click()
    await history
      .getByRole('button', { name: /Older unrecorded conversation/ })
      .click()
    await history
      .getByText(
        'Active tip was not recorded for this older conversation; showing all branches, not an exact reconstruction of what was active.',
      )
      .waitFor()
    const legA = history.getByRole('button', { name: /Legacy A/ })
    const legB = history.getByRole('button', { name: /Legacy B/ })
    expect(await legA.getAttribute('aria-pressed')).toBe('false')
    expect(await legB.getAttribute('aria-pressed')).toBe('false')
    await legA.click()
    await history.getByText('Legacy A reply', { exact: true }).waitFor()
    expect(await legA.getAttribute('aria-pressed')).toBe('true')
    expect(
      (await page.evaluate(() => window.__mainSessionFixture!.counts()))
        .branchActions,
    ).toBe(0)

    // Back to active Main session restores boundary & composer
    await history
      .getByRole('button', { name: 'Back to active Main session' })
      .click()
    await boundary.waitFor()
    expect(await page.locator('textarea').count()).toBeGreaterThanOrEqual(1)

    // Live session_reset event clears injected message and reloads previous list
    const listsBeforeLive = (
      await page.evaluate(() => window.__mainSessionFixture!.counts())
    ).lists.length
    await page.evaluate(() => {
      window.__mainSessionFixture!.emit({
        type: 'local',
        channel: 'local',
        value: {
          version: 1,
          id: 'ev-msg-live',
          time: '2026-12-16T12:01:00.000Z',
          type: 'message',
          sessionId: 'hub-local',
          data: {
            id: 'live-1',
            sessionId: 'hub-local',
            role: 'user',
            text: 'Temporary message before live reset',
            createdAt: '2026-12-16T12:01:00.000Z',
          },
        },
      })
    })
    await page
      .getByText('Temporary message before live reset', { exact: true })
      .waitFor()
    await page.evaluate(() => {
      window.__mainSessionFixture!.emit({
        type: 'local',
        channel: 'local',
        value: {
          version: 1,
          id: 'ev-reset-live',
          time: '2026-12-16T12:02:00.000Z',
          type: 'session_reset',
          sessionId: 'hub-local',
          data: {},
        },
      })
    })
    await boundary.waitFor()
    expect(
      await page
        .getByText('Temporary message before live reset', { exact: true })
        .count(),
    ).toBe(0)
    await page.waitForFunction(
      (prev) => window.__mainSessionFixture!.counts().lists.length > prev,
      listsBeforeLive,
    )

    // Lark project: group timeline preserved, fresh status shown, previous list reads DB transcript
    await sidebar.getByRole('button', { name: /Ops Group/ }).click()
    await page
      .getByText('Group timeline message stays visible', { exact: true })
      .waitFor()
    await banner.getByRole('button', { name: 'New Main session…' }).click()
    await dialog.waitFor()
    await dialog
      .getByText(/The Lark group timeline remains unchanged\./)
      .waitFor()
    const idleConfirm = dialog.getByRole('button', {
      name: 'Start new Main session',
      exact: true,
    })
    await page.evaluate(() =>
      window.__mainSessionFixture!.setNextRestart({
        kind: 'ok',
        emitEvent: true,
        result: {
          restarted: true,
          sessionId: 'hub-lark',
          resetAt: '2026-12-16T12:10:00.000Z',
          droppedInboxCount: 0,
          droppedInboxIds: [],
          heldInboxCount: 0,
          heldInboxIds: [],
        },
      }),
    )
    await idleConfirm.click()
    await dialog.waitFor({ state: 'hidden' })
    await page
      .getByText('Group timeline message stays visible', { exact: true })
      .waitFor()
    await page
      .getByRole('status')
      .filter({
        hasText:
          'Main session: new conversation — next group message starts the model context',
      })
      .waitFor()
    await banner
      .getByRole('button', { name: 'Previous Main conversations (1)' })
      .click()
    await history
      .getByText(
        'Previous Main conversations (model transcript) — read-only; the group timeline is unchanged and these turns are not sent to the model.',
      )
      .waitFor()
    await history.getByRole('button', { name: /Old Lark prompt/ }).click()
    await history
      .getByText('Old Lark model turn from DB', { exact: true })
      .waitFor()

    // Reopen check: Local & Lark boundary + Previous Main remain discoverable after fresh renderer load
    await openRenderer()
    await sidebar
      .getByRole('button', { name: 'Alpha Local', exact: true })
      .click()
    await boundary.waitFor()
    await banner
      .getByRole('button', { name: 'Previous Main conversations (2)' })
      .waitFor()

    await sidebar.getByRole('button', { name: /Ops Group/ }).click()
    await page
      .getByText('Group timeline message stays visible', { exact: true })
      .waitFor()
    await page
      .getByRole('status')
      .filter({
        hasText:
          'Main session: new conversation — next group message starts the model context',
      })
      .waitFor()
    await banner
      .getByRole('button', { name: 'Previous Main conversations (1)' })
      .waitFor()
  } finally {
    await page
      .evaluate((k) => localStorage.removeItem(k), STORAGE_KEY)
      .catch(() => {})
    await script.dispose()
  }
}
