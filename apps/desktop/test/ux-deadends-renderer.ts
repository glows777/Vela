import { expect } from 'bun:test'
import type { Page } from 'playwright'
import type {
  DesktopBridge,
  Event,
  Message,
  Project,
  ResolveApprovalInput,
  Session,
  SettingsState,
} from '../src/shared/bridge.ts'
import { verifyExpandedSheetEscape } from './ux-deadends-sheet-escape.ts'

export type UxDeadendScenario =
  | 'stop-draft-and-queued'
  | 'slash-esc-and-ime'
  | 'lark-thread-menu'
  | 'lark-group-todo-pulse'
  | 'error-card-copy-dismiss'
  | 'approval-age-cancel-refresh'
  | 'native-permission-and-pause'
  | 'quick-waiting-and-unpin-error'
  | 'escape-and-ime-guardrails'

type Recorder = {
  stops: Array<{ channel: string; sessionId?: string; runId: string }>
  submits: string[]
  copied: string[]
  openedLark: string[]
  resolved: ResolveApprovalInput[]
  updatedProjects: Array<{ id: string; name?: string }>
  sessionReads: number
  emit: (event: Event) => void
  setSessions: (next: Session[]) => void
  setNextMenuChoice: (choice: string | null) => void
  setResolveResult: (value: boolean) => void
  setFailSavePreferences: (message: string | null) => void
}

declare global {
  interface Window {
    __uxDeadend?: Recorder
  }
}

const FIVE_DAYS_MS = 5 * 86_400_000

async function waitUntil(
  page: Page,
  predicate: () => boolean,
  label: string,
  timeout = 2_000,
) {
  try {
    await page.waitForFunction(predicate, undefined, { timeout })
  } catch {
    throw new Error(`Timed out waiting for: ${label}`)
  }
}

async function installFixture(
  page: Page,
  initialSettings: SettingsState,
  config: {
    projects?: Project[]
    sessions: Session[]
    messages?: Record<string, Message[]>
    pinnedWorkspaces?: string[]
    channels?: Array<{ name: string; description: string }>
    nextMenuChoice?: string | null
    resolveResult?: boolean
    failSavePreferences?: string | null
    preserveStandalone?: boolean
  },
) {
  return page.addInitScript(
    ({ initialSettings, config }) => {
      const settings: SettingsState = {
        ...initialSettings,
        pinnedWorkspaces: config.pinnedWorkspaces ?? [],
      }
      const promoted = new Map<string, Project>()
      const promote = (item: Session): Session => {
        if (
          config.preserveStandalone ||
          item.channel !== 'local' ||
          item.projectId !== null
        ) {
          return item
        }
        const projectId = `proj-${item.sessionId}`
        if (!promoted.has(item.sessionId)) {
          promoted.set(item.sessionId, {
            channel: 'local',
            id: projectId,
            name: item.task || item.sessionId,
            cwd: `/fixture/${item.sessionId}`,
            hubSessionId: item.sessionId,
          })
        }
        return {
          ...item,
          projectId,
          chatId: projectId,
          chatKind: 'direct',
          isHub: true,
        }
      }
      let currentSessions: Session[] = config.sessions.map(promote)
      let nextMenuChoice = config.nextMenuChoice ?? null
      let resolveResult = config.resolveResult ?? true
      let failSavePreferences = config.failSavePreferences ?? null
      const listeners = new Set<(event: Event) => void>()

      const recorder: Recorder = {
        stops: [],
        submits: [],
        copied: [],
        openedLark: [],
        resolved: [],
        updatedProjects: [],
        sessionReads: 0,
        emit: (event) => {
          const normalized =
            event.type === 'local' && event.value.type === 'session'
              ? {
                  ...event,
                  value: { ...event.value, data: promote(event.value.data) },
                }
              : event
          for (const listener of listeners) listener(normalized)
        },
        setSessions: (next) => {
          currentSessions = next.map(promote)
        },
        setNextMenuChoice: (choice) => {
          nextMenuChoice = choice
        },
        setResolveResult: (value) => {
          resolveResult = value
        },
        setFailSavePreferences: (message) => {
          failSavePreferences = message
        },
      }
      window.__uxDeadend = recorder

      const bridge: Partial<DesktopBridge> = {
        settings: async () => ({ ...settings }),
        savePreferences: async (patch) => {
          if (failSavePreferences) throw new Error(failSavePreferences)
          Object.assign(settings, patch)
          return { ...settings }
        },
        channels: async () =>
          config.channels ?? [{ name: 'local', description: 'Local' }],
        connection: async () => ({ connected: true }),
        legacyProjects: async () => [
          ...(config.projects ?? []),
          ...promoted.values(),
        ],
        sessions: async (channel, projectId) => {
          recorder.sessionReads += 1
          return currentSessions.filter((item) => {
            if (item.channel !== channel) return false
            if (!projectId) return true
            if (projectId === 'quick') return item.projectId === null
            return item.projectId === projectId || item.chatId === projectId
          })
        },
        messages: async (input) => ({
          messages: config.messages?.[input.sessionId] ?? [],
        }),
        branchInfo: async () => ({
          native: false,
          busy: false,
          leafId: null,
          canClone: false,
          entries: [],
        }),
        previewWorktree: async () => ({
          id: 'wt-1',
          branch: 'feat/alert',
          baseRef: 'main',
          head: 'abc1234',
          linkedPrUrl: null,
          status: 'active',
          mergeState: 'unknown',
          changedPaths: [],
          atRiskLocalFiles: [],
        }),
        inspectSession: async (sessionId) => ({
          sessionId,
          cwd: '/fixture',
          modelLabel: 'test-provider/original',
          thinkingLevel: 'medium',
          availableThinkingLevels: ['off', 'low', 'medium', 'high'],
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
        runSessionCommand: async () => ({ handled: false, notices: [] }),
        listDrivers: async () => [{ id: 'vela', available: true }],
        driverModels: async () => ({
          models: [{ id: 'test-provider/original', name: 'Original' }],
          thinkingLevels: ['off', 'low', 'medium', 'high'],
        }),
        listApprovals: async () =>
          currentSessions
            .map((item) => item.pendingApproval)
            .filter((item): item is NonNullable<typeof item> => Boolean(item)),
        resolveApproval: async (input) => {
          recorder.resolved.push(input)
          return resolveResult
        },
        stop: async (channel, target, runId) => {
          recorder.stops.push({ channel, sessionId: target.sessionId, runId })
          return true
        },
        submit: async (_channel, message) => {
          recorder.submits.push(message.text)
          return { outcome: 'posted', sessionId: 's-sub' }
        },
        copyMessageCode: async (text) => {
          recorder.copied.push(text)
        },
        showContextMenu: async () => nextMenuChoice,
        openLarkChat: async (chatId) => {
          recorder.openedLark.push(chatId)
        },
        updateProject: async (projectId, patch) => {
          recorder.updatedProjects.push({ id: projectId, name: patch.name })
          const base = (config.projects ?? []).find((p) => p.id === projectId)
          return {
            ...(base ?? {
              id: projectId,
              channel: 'local' as const,
              cwd: '/fixture/proj',
              name: 'Alpha',
            }),
            ...(patch.name ? { name: patch.name } : {}),
          }
        },
        getProjectInstructions: async () => ({
          path: '/fixture/proj/AGENTS.md',
          content: '',
          exists: false,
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
        onEvent: (listener) => {
          listeners.add(listener)
          return () => listeners.delete(listener)
        },
      }
      window.vela = { ...window.vela, ...bridge }
    },
    { initialSettings, config },
  )
}

function makeSession(
  sessionId: string,
  overrides: Partial<Session> = {},
): Session {
  return {
    channel: 'local',
    sessionId,
    chatId: null,
    chatKind: 'quick',
    projectId: null,
    task: sessionId,
    state: 'done',
    requester: { id: 'owner', name: 'You' },
    updatedAt: '2026-12-16T03:00:00.000Z',
    ...overrides,
  }
}

export async function verifyUxDeadends(
  page: Page,
  initialSettings: SettingsState,
  openRenderer: () => Promise<void>,
  scenario: UxDeadendScenario,
) {
  const sidebar = page.getByLabel('Sidebar')
  const mod = process.platform === 'darwin' ? 'Meta' : 'Control'

  if (scenario === 'stop-draft-and-queued') {
    const running = makeSession('qc-run', {
      task: 'Running chat',
      state: 'running',
      runId: 'run-1',
    })
    const queued = makeSession('qc-queued', {
      task: 'Queued chat',
      state: 'queued',
      runId: 'run-q',
      updatedAt: '2026-12-16T02:00:00.000Z',
    })
    const script = await installFixture(page, initialSettings, {
      sessions: [running, queued],
    })
    try {
      await openRenderer()
      await sidebar.getByRole('button', { name: 'Running chat' }).click()
      const composer = page.getByLabel('Message Vela')
      const stopBtn = page.locator('[data-composer-stop="true"]')
      const sendBtn = page.getByRole('button', { name: 'Send', exact: true })
      await stopBtn.waitFor()
      await composer.fill('Draft steer while running')
      await sendBtn.waitFor()
      expect(await stopBtn.count()).toBe(1)
      expect(await stopBtn.isVisible()).toBe(true)
      await stopBtn.click()
      await waitUntil(
        page,
        () => (window.__uxDeadend?.stops.length ?? 0) === 1,
        'stop call while typing draft',
      )

      await sidebar.getByRole('button', { name: 'Queued chat' }).click()
      await stopBtn.waitFor()
      await composer.fill('Wait for queue')
      await composer.dispatchEvent('keydown', {
        key: '.',
        metaKey: process.platform === 'darwin',
        ctrlKey: process.platform !== 'darwin',
        isComposing: true,
        bubbles: true,
      })
      await page.keyboard.press(`${mod}+k`)
      await page.getByRole('dialog').waitFor()
      await page.keyboard.press(`${mod}+.`)
      await page.keyboard.press('Escape')
      await page.getByRole('dialog').waitFor({ state: 'hidden' })
      expect(
        await page.evaluate(() => window.__uxDeadend?.stops.length ?? 0),
      ).toBe(1)

      await composer.focus()
      await page.keyboard.press(`${mod}+.`)
      await waitUntil(
        page,
        () => window.__uxDeadend?.stops.at(-1)?.runId === 'run-q',
        'shortcut stop call on queued run',
      )
    } finally {
      await script.dispose()
    }
    return
  }

  if (scenario === 'slash-esc-and-ime') {
    const script = await installFixture(page, initialSettings, {
      sessions: [makeSession('qc-slash', { task: 'Slash chat' })],
    })
    try {
      await openRenderer()
      await sidebar.getByRole('button', { name: 'Slash chat' }).click()
      const composer = page.getByLabel('Message Vela')
      const menu = page.getByRole('listbox', { name: 'Slash commands' })

      await composer.fill('/mod')
      await menu.waitFor()
      await composer.press('Escape')
      await menu.waitFor({ state: 'hidden' })
      expect(await composer.inputValue()).toBe('/mod')

      await composer.press('Enter')
      await waitUntil(
        page,
        () => window.__uxDeadend?.submits.at(-1) === '/mod',
        'submit /mod after dismissing slash menu',
      )
      expect(await page.evaluate(() => window.__uxDeadend?.submits)).toEqual([
        '/mod',
      ])

      await composer.fill('/mod')
      await menu.waitFor()
      await composer.press('Escape')
      await menu.waitFor({ state: 'hidden' })
      await page
        .getByRole('button', { name: 'Slash commands', exact: true })
        .click()
      await menu.waitFor()

      await composer.fill('/')
      await menu.waitFor()
      await composer.press('Escape')
      await menu.waitFor({ state: 'hidden' })
      expect(await composer.inputValue()).toBe('')

      await composer.fill('hello ime')
      await composer.dispatchEvent('keydown', {
        key: 'Enter',
        isComposing: true,
        bubbles: true,
      })
      await composer.dispatchEvent('keydown', {
        key: 'Process',
        bubbles: true,
      })
      expect(await composer.inputValue()).toBe('hello ime')
      expect(
        await page.evaluate(() => window.__uxDeadend?.submits.length ?? 0),
      ).toBe(1)
    } finally {
      await script.dispose()
    }
    return
  }

  if (scenario === 'lark-thread-menu') {
    const larkProject: Project = {
      id: 'oc_group_1',
      channel: 'lark',
      name: 'Team Lark',
      sessionId: 'lark-root',
    }
    const topic = makeSession('lark-topic-1', {
      channel: 'lark',
      chatId: 'oc_group_1',
      chatKind: 'group',
      projectId: 'oc_group_1',
      topic: { rootId: 'msg-root', threadId: 'omt_1' },
      worktreeId: 'wt-1',
      task: 'Investigate alert',
    })
    const script = await installFixture(page, initialSettings, {
      channels: [
        { name: 'local', description: 'Local' },
        { name: 'lark', description: 'Lark' },
      ],
      projects: [larkProject],
      sessions: [topic],
      nextMenuChoice: 'lark',
    })
    try {
      await openRenderer()
      await sidebar.getByRole('button', { name: 'Team Lark Lark' }).click()
      const drawer = page.getByRole('complementary', { name: 'Threads' })
      await drawer
        .getByRole('button', { name: 'Investigate alert', exact: true })
        .click()
      await drawer.getByRole('button', { name: 'Thread actions' }).click()
      await waitUntil(
        page,
        () => (window.__uxDeadend?.openedLark.length ?? 0) === 1,
        'openLarkChat from thread actions menu',
      )
      expect(await page.evaluate(() => window.__uxDeadend?.openedLark)).toEqual(
        ['oc_group_1'],
      )
    } finally {
      await script.dispose()
    }
    return
  }

  if (scenario === 'lark-group-todo-pulse') {
    const larkProject: Project = {
      id: 'oc_group_1',
      channel: 'lark',
      name: 'Team Lark',
      sessionId: 'lark-root',
    }
    const rootSession = makeSession('lark-root', {
      channel: 'lark',
      chatId: 'oc_group_1',
      chatKind: 'group',
      projectId: 'oc_group_1',
      task: 'Team Lark',
      state: 'running',
      runId: 'run-group',
    })
    const todoMessage = (
      id: string,
      toolId: string,
      text: string,
      createdAt: string,
    ): Message => ({
      id,
      sessionId: 'lark-root',
      role: 'assistant',
      text: '',
      createdAt,
      tools: [
        {
          id: toolId,
          name: 'todo',
          status: 'done',
          input: { items: [{ text, status: 'in_progress' }] },
        },
      ],
    })
    const script = await installFixture(page, initialSettings, {
      channels: [
        { name: 'local', description: 'Local' },
        { name: 'lark', description: 'Lark' },
      ],
      projects: [larkProject],
      sessions: [rootSession],
      messages: {
        'lark-root': [
          todoMessage(
            'm-todo-old',
            'todo-old',
            'Older committed task',
            '2026-12-16T03:00:01.000Z',
          ),
          todoMessage(
            'm-todo-new',
            'todo-new',
            'Latest committed task',
            '2026-12-16T03:00:02.000Z',
          ),
        ],
      },
    })
    try {
      await openRenderer()
      await sidebar.getByRole('button', { name: 'Team Lark Lark' }).click()
      const chat = page.getByLabel('Project chat', { exact: true })
      await chat.getByText('Latest committed task', { exact: true }).waitFor()
      const cards = chat.locator('[data-tool-name="todo"]')
      expect(await cards.count()).toBe(2)
      expect(await cards.nth(0).getAttribute('data-active')).toBeNull()
      expect(await cards.nth(1).getAttribute('data-active')).toBe('true')

      await page.evaluate(() => {
        const emit = window.__uxDeadend!.emit
        const base = {
          type: 'stream' as const,
          channel: 'lark' as const,
          value: {
            sessionId: 'lark-root',
            runId: 'run-group',
          },
        }
        emit({ ...base, value: { ...base.value, type: 'run_started' } })
        for (const [toolCallId, text] of [
          ['todo-live-1', 'Live task one'],
          ['todo-live-2', 'Live task two'],
        ] as const) {
          emit({
            ...base,
            value: {
              ...base.value,
              type: 'tool_started',
              toolCallId,
              toolName: 'todo',
              input: { items: [{ text, status: 'in_progress' }] },
            },
          })
          emit({
            ...base,
            value: {
              ...base.value,
              type: 'tool_finished',
              toolCallId,
              toolName: 'todo',
              isError: false,
            },
          })
        }
      })
      await chat.getByText('Live task two', { exact: true }).waitFor()
      await waitUntil(
        page,
        () =>
          document.querySelectorAll(
            '[aria-label="Project chat"] [data-tool-name="todo"][data-active="true"]',
          ).length === 1,
        'exactly the newest live todo is active in the Lark group',
      )
      const activeCard = chat.locator(
        '[data-tool-name="todo"][data-active="true"]',
      )
      expect(await activeCard.count()).toBe(1)
      expect(await activeCard.textContent()).toContain('Live task two')
      expect(await activeCard.textContent()).not.toContain('Live task one')
      expect(await activeCard.textContent()).not.toContain(
        'Latest committed task',
      )

      await page.evaluate(
        (session) => {
          window.__uxDeadend!.emit({
            type: 'session',
            channel: 'lark',
            value: { session },
          })
        },
        { ...rootSession, state: 'waiting' },
      )
      await waitUntil(
        page,
        () =>
          document.querySelectorAll(
            '[aria-label="Project chat"] [data-tool-name="todo"][data-active="true"]',
          ).length === 0,
        'waiting clears active todo cards in the Lark group',
      )
    } finally {
      await script.dispose()
    }
    return
  }

  if (scenario === 'error-card-copy-dismiss') {
    const failed = makeSession('qc-err', {
      task: 'Broken chat',
      state: 'stopped',
      lastFailure: {
        runId: 'run-err-1',
        message: 'Upstream timeout after 30s',
        errorKind: 'unknown',
        errorHint:
          'Check the error above and retry; if it persists, report it.',
        retryText: 'retry me',
      },
    })
    const other = makeSession('qc-other', {
      task: 'Other chat',
      updatedAt: '2026-12-16T01:00:00.000Z',
    })
    const script = await installFixture(page, initialSettings, {
      sessions: [failed, other],
    })
    try {
      await openRenderer()
      await sidebar.getByRole('button', { name: 'Broken chat' }).click()
      const alert = page.getByRole('alert')
      await alert
        .getByText('Vela stopped on an error.', { exact: true })
        .waitFor()
      await alert.getByText('Upstream timeout after 30s').waitFor()
      expect(await alert.locator('details').count()).toBe(0)
      expect(await alert.textContent()).not.toContain('Check the error above')

      await alert.getByRole('button', { name: 'Copy', exact: true }).click()
      await alert.getByRole('button', { name: 'Copied', exact: true }).waitFor()
      expect(await page.evaluate(() => window.__uxDeadend?.copied)).toEqual([
        'Upstream timeout after 30s',
      ])

      await alert.getByRole('button', { name: 'Dismiss', exact: true }).click()
      await alert.waitFor({ state: 'detached' })

      await sidebar.getByRole('button', { name: 'Other chat' }).click()
      await sidebar.getByRole('button', { name: 'Broken chat' }).click()
      await page.getByLabel('Message Vela').waitFor()
      expect(await alert.count()).toBe(0)

      const longMessage = [
        'Line 1: outer failure',
        'Line 2: provider rejected request',
        'Line 3: at send (/app/client.ts:12)',
        'Line 4: at run (/app/worker.ts:88)',
        'Line 5: stack tail',
      ].join('\n')
      await page.evaluate(
        ({ msg, base }) => {
          window.__uxDeadend?.emit({
            type: 'local',
            value: {
              version: 1,
              id: 'ev-err-2',
              time: '2026-12-16T03:05:00.000Z',
              sessionId: 'qc-err',
              runId: 'run-err-2',
              type: 'session',
              data: {
                ...base,
                state: 'stopped',
                updatedAt: '2026-12-16T03:05:00.000Z',
                lastFailure: {
                  runId: 'run-err-2',
                  message: msg,
                  errorKind: 'provider',
                },
              },
            },
          })
        },
        { msg: longMessage, base: failed },
      )
      await alert.waitFor()
      expect(await alert.locator('details').count()).toBe(1)
      await alert.getByRole('button', { name: 'Copy', exact: true }).click()
      await alert.getByRole('button', { name: 'Copied', exact: true }).waitFor()
      expect(await page.evaluate(() => window.__uxDeadend?.copied.at(-1))).toBe(
        longMessage,
      )
    } finally {
      await script.dispose()
    }
    return
  }

  if (scenario === 'native-permission-and-pause') {
    const now = '2026-12-16T16:00:00.000Z'
    const cmdApproval = {
      id: 'apr-cmd',
      sessionId: 'qc-codex',
      runId: 'run-codex',
      toolName: 'wait_for_input',
      kind: 'tool_approval' as const,
      replyMode: 'choice' as const,
      summary:
        'Allow Codex to run rm -rf build-cache?\nReason: needs write access',
      question:
        'Allow Codex to run rm -rf build-cache?\nReason: needs write access',
      options: [
        { id: 'accept', label: 'Allow once' },
        { id: 'decline', label: 'Deny' },
      ],
      createdAt: now,
    }
    const permApproval = {
      id: 'apr-perm',
      sessionId: 'qc-perm',
      runId: 'run-perm',
      toolName: 'wait_for_input',
      kind: 'tool_approval' as const,
      replyMode: 'choice' as const,
      summary: 'Allow Codex additional permissions for this turn?',
      question: 'Allow Codex additional permissions for this turn?',
      options: [
        { id: 'accept', label: 'Allow for this turn' },
        { id: 'decline', label: 'Deny' },
      ],
      createdAt: now,
    }
    const denyApproval = {
      id: 'apr-deny',
      sessionId: 'qc-deny',
      runId: 'run-deny',
      toolName: 'wait_for_input',
      kind: 'tool_approval' as const,
      replyMode: 'choice' as const,
      summary: 'Allow Codex to edit files in /repo?',
      question: 'Allow Codex to edit files in /repo?',
      options: [
        { id: 'accept', label: 'Allow once' },
        { id: 'decline', label: 'Deny' },
      ],
      createdAt: now,
    }
    const cancelApproval = {
      id: 'apr-cancel',
      sessionId: 'qc-cancel',
      runId: 'run-cancel',
      toolName: 'wait_for_input',
      kind: 'tool_approval' as const,
      replyMode: 'choice' as const,
      summary: 'Allow Codex to run echo hi?',
      question: 'Allow Codex to run echo hi?',
      options: [
        { id: 'accept', label: 'Allow once' },
        { id: 'decline', label: 'Deny' },
      ],
      createdAt: now,
    }
    const codexSession = makeSession('qc-codex', {
      task: 'Codex inspect',
      state: 'running',
      runId: 'run-codex',
      engine: { driver: 'codex' },
    })
    const permSession = makeSession('qc-perm', {
      task: 'Codex perms',
      state: 'waiting',
      waitingRunId: 'run-perm',
      engine: { driver: 'codex' },
      pendingApproval: permApproval,
    })
    const denySession = makeSession('qc-deny', {
      task: 'Codex deny',
      state: 'waiting',
      waitingRunId: 'run-deny',
      engine: { driver: 'codex' },
      pendingApproval: denyApproval,
    })
    const cancelSession = makeSession('qc-cancel', {
      task: 'Codex cancel',
      state: 'waiting',
      waitingRunId: 'run-cancel',
      engine: { driver: 'codex' },
      pendingApproval: cancelApproval,
    })
    const otherSession = makeSession('qc-other', {
      task: 'Other chat',
      state: 'done',
    })
    const script = await installFixture(page, initialSettings, {
      sessions: [
        codexSession,
        permSession,
        denySession,
        cancelSession,
        otherSession,
      ],
    })
    try {
      await openRenderer()
      // Home labels native permission requests as "Tool approval", never "Approval for wait_for_input".
      const needsSection = page.getByRole('region', { name: 'Needs you' })
      await needsSection
        .getByText(/Tool approval/)
        .first()
        .waitFor()
      expect(await needsSection.textContent()).not.toContain('wait_for_input')

      // Verify Allow for this turn, Deny, and Cancel send explicit optionIds / cancelled decision.
      const clickChoice = async (
        task: string,
        button: string,
        expected: ResolveApprovalInput,
      ) => {
        await sidebar.getByRole('button', { name: task }).click()
        const card = page.getByRole('region', { name: 'Tool approval request' })
        await card
          .getByText('Needs you · Tool approval', { exact: true })
          .waitFor()
        await card.getByRole('button', { name: button, exact: true }).click()
        await page.waitForFunction(
          (id) => window.__uxDeadend?.resolved.at(-1)?.approvalId === id,
          expected.approvalId,
          { timeout: 2_000 },
        )
        expect(
          await page.evaluate(() => window.__uxDeadend?.resolved.at(-1)),
        ).toEqual(expected)
      }
      await clickChoice('Codex perms', 'Allow for this turn', {
        approvalId: 'apr-perm',
        decision: 'approved',
        optionId: 'accept',
      })
      await clickChoice('Codex deny', 'Deny', {
        approvalId: 'apr-deny',
        decision: 'approved',
        optionId: 'decline',
      })
      await clickChoice('Codex cancel', 'Cancel', {
        approvalId: 'apr-cancel',
        decision: 'cancelled',
      })

      // Stream reply + finished command + second reply, then pause on Codex command approval.
      await sidebar.getByRole('button', { name: 'Codex inspect' }).click()
      const waitingCodex = {
        ...codexSession,
        state: 'waiting' as const,
        runId: undefined,
        waitingRunId: 'run-codex',
        pendingApproval: cmdApproval,
      }
      await page.evaluate(
        ([waiting, other]) => {
          const emit = window.__uxDeadend!.emit
          const turn = { sessionId: 'qc-codex', runId: 'run-codex' }
          emit({
            type: 'stream',
            channel: 'local',
            value: { ...turn, type: 'run_started' },
          })
          emit({
            type: 'stream',
            channel: 'local',
            value: {
              ...turn,
              type: 'text_delta',
              contentIndex: 0,
              seq: 1,
              delta: 'First answer: I will list the files.',
            },
          })
          emit({
            type: 'stream',
            channel: 'local',
            value: {
              ...turn,
              type: 'toolcall_end',
              contentIndex: 1,
              seq: 2,
              toolCallId: 'cmd-1',
              toolName: 'commandExecution',
              input: 'ls -la && cat status.json',
            },
          })
          emit({
            type: 'stream',
            channel: 'local',
            value: {
              ...turn,
              type: 'tool_started',
              toolCallId: 'cmd-1',
              toolName: 'commandExecution',
              input: 'ls -la && cat status.json',
            },
          })
          emit({
            type: 'stream',
            channel: 'local',
            value: {
              ...turn,
              type: 'tool_finished',
              toolCallId: 'cmd-1',
              toolName: 'commandExecution',
              isError: false,
              durationMs: 3600,
              output: 'status.json',
            },
          })
          emit({
            type: 'stream',
            channel: 'local',
            value: {
              ...turn,
              type: 'text_delta',
              contentIndex: 2,
              seq: 3,
              delta: 'Second answer: listing done, still thinking.',
            },
          })
          emit({
            type: 'stream',
            channel: 'local',
            value: { ...turn, type: 'reasoning_state', seq: 4, active: true },
          })
          window.__uxDeadend!.setSessions([waiting, other])
          emit({
            type: 'local',
            channel: 'local',
            value: {
              version: 1,
              id: 'e-wait',
              time: waiting.updatedAt,
              sessionId: 'qc-codex',
              type: 'session',
              data: waiting,
            },
          })
          emit({
            type: 'stream',
            channel: 'local',
            value: { ...turn, type: 'run_finished', suspended: true },
          })
        },
        [waitingCodex, otherSession] as const,
      )

      const main = page.locator('main')
      const cmdCard = main.getByRole('region', {
        name: 'Tool approval request',
      })
      await cmdCard
        .getByText('Needs you · Tool approval', { exact: true })
        .waitFor()
      const checkPaused = async () => {
        await main.getByText('First answer: I will list the files.').waitFor()
        await main
          .getByText('Second answer: listing done, still thinking.')
          .waitFor()
        await main.locator('[data-tool-status="done"]').waitFor()
        const text = (await main.textContent()) ?? ''
        expect(text).toContain('rm -rf build-cache')
        expect(text).toContain('needs write access')
        expect(text).not.toContain('item/commandExecution/requestApproval')
        expect(text).not.toContain('wait_for_input')
        expect(text).not.toContain('Thinking…')
        expect(text).not.toContain('Waiting for response')
        expect(await main.locator('[data-typing]').count()).toBe(0)
      }
      await checkPaused()

      // Leave conversation and reopen while waiting: earlier reply and command row stay visible.
      await sidebar.getByRole('button', { name: 'Other chat' }).click()
      await sidebar.getByRole('button', { name: 'Codex inspect' }).click()
      await checkPaused()

      // Click Allow once and resume: earlier content + new text remain visible without duplication.
      await cmdCard
        .getByRole('button', { name: 'Allow once', exact: true })
        .click()
      await waitUntil(
        page,
        () => window.__uxDeadend?.resolved.at(-1)?.approvalId === 'apr-cmd',
        'allow once command',
      )
      expect(
        await page.evaluate(() => window.__uxDeadend?.resolved.at(-1)),
      ).toEqual({
        approvalId: 'apr-cmd',
        decision: 'approved',
        optionId: 'accept',
      })
      await page.evaluate((running) => {
        const emit = window.__uxDeadend!.emit
        const turn = { sessionId: 'qc-codex', runId: 'run-codex' }
        emit({
          type: 'local',
          channel: 'local',
          value: {
            version: 1,
            id: 'e-run',
            time: running.updatedAt,
            sessionId: 'qc-codex',
            type: 'session',
            data: running,
          },
        })
        emit({
          type: 'stream',
          channel: 'local',
          value: { ...turn, type: 'run_started' },
        })
        emit({
          type: 'stream',
          channel: 'local',
          value: {
            ...turn,
            type: 'text_delta',
            contentIndex: 3,
            seq: 5,
            delta: 'Fourth answer: after approval resumed.',
          },
        })
      }, codexSession)
      await main.getByText('Fourth answer: after approval resumed.').waitFor()
      await sidebar.getByRole('button', { name: 'Other chat' }).click()
      await sidebar.getByRole('button', { name: 'Codex inspect' }).click()
      await main.getByText('Fourth answer: after approval resumed.').waitFor()
      const resumedText = (await main.textContent()) ?? ''
      expect(
        resumedText.split('First answer: I will list the files.').length - 1,
      ).toBe(1)
      expect(
        resumedText.split('Second answer: listing done, still thinking.')
          .length - 1,
      ).toBe(1)
      expect(
        resumedText.split('Fourth answer: after approval resumed.').length - 1,
      ).toBe(1)
      expect(await main.locator('[data-tool-status="done"]').count()).toBe(1)
    } finally {
      await script.dispose()
    }
    return
  }

  if (scenario === 'approval-age-cancel-refresh') {
    const staleCreatedAt = new Date(Date.now() - FIVE_DAYS_MS).toISOString()
    const toolSession = makeSession('qc-tool', {
      task: 'Deploy task',
      state: 'waiting',
      waitingRunId: 'run-tool',
      pendingApproval: {
        id: 'apr-tool',
        sessionId: 'qc-tool',
        runId: 'run-tool',
        toolName: 'bash',
        kind: 'tool_approval',
        summary: 'Run deploy script',
        input: { command: './deploy.sh' },
        createdAt: staleCreatedAt,
      },
    })
    const questionSession = makeSession('qc-q', {
      task: 'Question task',
      state: 'waiting',
      waitingRunId: 'run-question',
      updatedAt: '2026-12-16T02:00:00.000Z',
      pendingApproval: {
        id: 'apr-q',
        sessionId: 'qc-q',
        runId: 'run-question',
        toolName: 'wait_for_input',
        kind: 'question',
        summary: 'Pick a target',
        question: 'Which environment?',
        createdAt: staleCreatedAt,
      },
    })
    const toolCancelSession = makeSession('qc-tool-cancel', {
      task: 'Cancel deploy',
      state: 'waiting',
      waitingRunId: 'run-tool-cancel',
      updatedAt: '2026-12-16T01:00:00.000Z',
      pendingApproval: {
        id: 'apr-tool-cancel',
        sessionId: 'qc-tool-cancel',
        runId: 'run-tool-cancel',
        toolName: 'bash',
        kind: 'tool_approval',
        summary: 'Run cleanup script',
        createdAt: staleCreatedAt,
      },
    })
    const script = await installFixture(page, initialSettings, {
      sessions: [toolSession, questionSession, toolCancelSession],
    })
    try {
      await openRenderer()
      const needsSection = page.getByRole('region', { name: 'Needs you' })
      await needsSection
        .getByText(/5d ago/)
        .first()
        .waitFor()

      await sidebar.getByRole('button', { name: 'Question task' }).click()
      const qCard = page.getByRole('region', { name: 'Question from Vela' })
      await qCard.getByText(/5d ago/).waitFor()
      await qCard.getByRole('button', { name: 'Cancel', exact: true }).click()
      await waitUntil(
        page,
        () => window.__uxDeadend?.resolved.at(-1)?.approvalId === 'apr-q',
        'cancel question approval',
      )
      expect(
        await page.evaluate(() => window.__uxDeadend?.resolved.at(-1)),
      ).toEqual({ approvalId: 'apr-q', decision: 'cancelled' })

      await sidebar.getByRole('button', { name: 'Cancel deploy' }).click()
      const cancelCard = page.getByRole('region', {
        name: 'Tool approval request',
      })
      await cancelCard
        .getByRole('button', { name: 'Cancel', exact: true })
        .click()
      await waitUntil(
        page,
        () =>
          window.__uxDeadend?.resolved.at(-1)?.approvalId === 'apr-tool-cancel',
        'cancel tool approval',
      )
      expect(
        await page.evaluate(() => window.__uxDeadend?.resolved.at(-1)),
      ).toEqual({ approvalId: 'apr-tool-cancel', decision: 'cancelled' })

      await sidebar.getByRole('button', { name: 'Deploy task' }).click()
      const tCard = page.getByRole('region', { name: 'Tool approval request' })
      await tCard.getByText(/5d ago/).waitFor()
      const note = tCard.getByLabel('Optional note')
      await note.fill('Looks good')
      await note.press('Enter')
      expect(
        await page.evaluate(() => window.__uxDeadend?.resolved.length ?? 0),
      ).toBe(2)

      await page.evaluate(
        (doneSession) => {
          window.__uxDeadend?.setResolveResult(false)
          window.__uxDeadend?.setSessions([doneSession])
        },
        makeSession('qc-tool', { task: 'Deploy task', state: 'done' }),
      )
      const readsBefore = await page.evaluate(
        () => window.__uxDeadend?.sessionReads ?? 0,
      )
      await note.press(`${mod}+Enter`)
      await waitUntil(
        page,
        () => window.__uxDeadend?.resolved.at(-1)?.approvalId === 'apr-tool',
        'Cmd/Ctrl+Enter approve tool approval',
      )
      expect(
        await page.evaluate(() => window.__uxDeadend?.resolved.at(-1)),
      ).toEqual({
        approvalId: 'apr-tool',
        decision: 'approved',
        reason: 'Looks good',
      })
      await page.waitForFunction(
        (before) => (window.__uxDeadend?.sessionReads ?? 0) > before,
        readsBefore,
        { timeout: 2_000 },
      )
      await tCard.waitFor({ state: 'detached' })
    } finally {
      await script.dispose()
    }
    return
  }

  if (scenario === 'quick-waiting-and-unpin-error') {
    const project: Project = {
      id: 'proj-alpha',
      channel: 'local',
      name: 'Alpha',
      cwd: '/fixture/alpha',
      hubSessionId: 'hub-alpha',
    }
    const hub = makeSession('hub-alpha', {
      chatId: 'proj-alpha',
      chatKind: 'direct',
      projectId: 'proj-alpha',
      isHub: true,
      task: 'Main',
    })
    const qcWaiting = makeSession('qc-wait', {
      task: 'Waiting quick',
      state: 'waiting',
      waitingReason: 'Need input',
    })
    const qcIdle = makeSession('qc-idle', {
      task: 'Idle quick',
      state: 'done',
      updatedAt: '2026-12-16T01:00:00.000Z',
    })
    const script = await installFixture(page, initialSettings, {
      projects: [project],
      sessions: [hub, qcWaiting, qcIdle],
      preserveStandalone: true,
    })
    try {
      await openRenderer()
      // Standalone waiting sessions must not create ghost red dots on Home or Sidebar.
      await page.getByText('Nothing needs you right now.').waitFor()
      const homeRow = sidebar.getByRole('button', { name: 'Home', exact: true })
      expect(await homeRow.textContent()).toBe('Home')

      await sidebar.getByRole('button', { name: 'Alpha Local' }).click()
      await page.getByLabel('Message Vela').waitFor()
      const banner = page.getByRole('banner')
      expect(await banner.getByText(/Waiting for you|Needs you/).count()).toBe(
        0,
      )
    } finally {
      await script.dispose()
    }
    return
  }

  const project: Project = {
    id: 'proj-esc',
    channel: 'local',
    name: 'EscProj',
    cwd: '/fixture/esc',
    hubSessionId: 'hub-esc',
  }
  const hub = makeSession('hub-esc', {
    chatId: 'proj-esc',
    chatKind: 'direct',
    projectId: 'proj-esc',
    isHub: true,
    task: 'Main',
  })
  const thread = makeSession('thread-esc', {
    chatId: 'proj-esc',
    chatKind: 'direct',
    projectId: 'proj-esc',
    task: 'Worker thread',
  })
  const quickChat = makeSession('qc-esc', {
    task: 'Quick rename',
    updatedAt: '2026-12-16T01:00:00.000Z',
  })
  const script = await installFixture(page, initialSettings, {
    projects: [project],
    sessions: [hub, thread, quickChat],
    nextMenuChoice: 'rename',
  })
  try {
    await openRenderer()
    await sidebar.getByRole('button', { name: 'EscProj Local' }).click()
    const drawer = page.getByRole('complementary', { name: 'Threads' })
    await drawer.getByRole('button', { name: /Worker thread/ }).click()
    const drawerComposer = drawer.getByLabel('Message Vela')
    await drawerComposer.click()
    await drawerComposer.press('Escape')
    expect(
      await drawer.getByRole('button', { name: 'Back to threads' }).isVisible(),
    ).toBe(true)

    await drawer.getByRole('button', { name: 'Thread actions' }).click()
    const renameInput = drawer.getByLabel('Session name')
    await renameInput.waitFor()
    await renameInput.dispatchEvent('keydown', {
      key: 'Escape',
      isComposing: true,
      bubbles: true,
    })
    expect(await renameInput.isVisible()).toBe(true)
    await renameInput.press('Escape')
    await renameInput.waitFor({ state: 'detached' })
    expect(
      await drawer.getByRole('button', { name: 'Back to threads' }).isVisible(),
    ).toBe(true)

    await page.getByRole('button', { name: 'Project Settings' }).click()
    const nameInput = page.getByLabel('Name', { exact: true })
    await nameInput.fill('Renamed')
    await nameInput.dispatchEvent('keydown', {
      key: 'Enter',
      isComposing: true,
      bubbles: true,
    })
    expect(
      await page.evaluate(
        () => window.__uxDeadend?.updatedProjects.length ?? 0,
      ),
    ).toBe(0)
    await page.getByRole('button', { name: 'Close dialog' }).click()
    await page.getByRole('dialog').waitFor({ state: 'hidden' })

    await verifyExpandedSheetEscape(page, sidebar, drawer)

    // Outside inputs, Escape still pops back to the thread list and then closes the drawer.
    await drawer.getByRole('button', { name: 'Back to threads' }).focus()
    await page.keyboard.press('Escape')
    await drawer
      .getByRole('heading', { name: 'Threads', exact: true })
      .waitFor()
    await page.keyboard.press('Escape')
    await drawer.waitFor({ state: 'detached' })
  } finally {
    await script.dispose()
  }
}
