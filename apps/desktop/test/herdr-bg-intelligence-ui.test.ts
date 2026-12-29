import { afterEach, describe, expect, test } from 'bun:test'
import type { Page } from 'playwright'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { AssistantBody } from '../src/renderer/components/assistant-body.tsx'
import { StepSummaryContext } from '../src/renderer/components/step-summary-context.ts'
import { resolveSettledStepSummaryLabel } from '../src/renderer/components/tool-summary.ts'
import { HerdrSuggestionChip } from '../src/renderer/herdr/herdr-suggestion-chip.tsx'
import { applyLocalePreference } from '../src/renderer/i18n.tsx'
import { UtilityModelRow } from '../src/renderer/settings/utility-model-section.tsx'
import type {
  DesktopBridge,
  Message,
  SettingsState,
} from '../src/shared/bridge.ts'
import type {
  HerdrReplySuggestionsState,
  HerdrSnapshot,
  HerdrStepSummaryUpdate,
  HerdrTerminal,
  HerdrTranscriptState,
} from '../src/shared/herdr.ts'
import {
  initialSettings,
  setupRendererHarness,
} from './renderer-test-harness.ts'

afterEach(() => {
  applyLocalePreference('en', undefined, false)
})

describe('Slice 4 Desktop UI components (static SSR)', () => {
  test('HerdrSuggestionChip renders up to 3 chips with Claude primary marker and hides when empty', () => {
    const emptyHtml = renderToStaticMarkup(
      createElement(HerdrSuggestionChip, {
        suggestion: null,
        suggestions: [],
        onSend: () => {},
        onEdit: () => {},
      }),
    )
    expect(emptyHtml).not.toContain('data-reply-chip=')

    const html = renderToStaticMarkup(
      createElement(HerdrSuggestionChip, {
        suggestion: 'Continue with Wave 2',
        suggestions: ['Run full quality checks', 'Open PR now', 'Ignored 4th'],
        primaryIsClaude: true,
        onSend: () => {},
        onEdit: () => {},
      }),
    )
    expect(html).toContain('data-claude-suggestion="true"')
    expect(html).toContain('Continue with Wave 2')
    expect(html).toContain('Run full quality checks')
    expect(html).toContain('Open PR now')
    expect(html).not.toContain('Ignored 4th')
  })

  test('AssistantBody & resolveSettledStepSummaryLabel render localized settled summaries and fall back cleanly when live or absent', () => {
    const meta = {
      segmentKey: 'herdr:0123456789abcdef',
      localizedSummary: {
        en: 'Verified desktop protocol tests',
        zh: '验证了桌面端协议测试',
      },
    }
    expect(
      resolveSettledStepSummaryLabel({
        meta,
        locale: 'en',
        live: false,
        isCollapsedRollup: true,
      }),
    ).toBe('Verified desktop protocol tests')
    expect(
      resolveSettledStepSummaryLabel({
        meta,
        locale: 'zh-Hans',
        live: false,
        isCollapsedRollup: true,
      }),
    ).toBe('验证了桌面端协议测试')
    // Live/streaming step groups MUST never display LLM summary.
    expect(
      resolveSettledStepSummaryLabel({
        meta,
        locale: 'en',
        live: true,
        isCollapsedRollup: true,
      }),
    ).toBeNull()

    const msg: Message = {
      id: 'a-settled',
      sessionId: 't-1',
      role: 'assistant',
      text: 'All checks passed.',
      createdAt: '2026-12-28T06:00:00.000Z',
      tools: [
        {
          id: 'tool-1',
          name: 'Bash',
          input: { command: 'bun run protocol:check' },
          output: 'ok',
          status: 'done',
          durationMs: 420,
        },
      ],
      blocks: [
        { type: 'tool', id: 'tool-1' },
        { type: 'text', text: 'All checks passed.' },
      ],
    }

    const enHtml = renderToStaticMarkup(
      createElement(
        StepSummaryContext.Provider,
        { value: new Map() },
        createElement(AssistantBody, {
          message: msg,
          stepGroupMeta: meta,
        }),
      ),
    )
    expect(enHtml).toContain('Verified desktop protocol tests')

    applyLocalePreference('zh-Hans', undefined, false)
    const zhHtml = renderToStaticMarkup(
      createElement(
        StepSummaryContext.Provider,
        { value: new Map() },
        createElement(AssistantBody, {
          message: msg,
          stepGroupMeta: meta,
        }),
      ),
    )
    expect(zhHtml).toContain('验证了桌面端协议测试')

    // Live context override updates summary seamlessly.
    applyLocalePreference('en', undefined, false)
    const liveOverrideMap = new Map([
      [
        meta.segmentKey,
        {
          en: 'Ran protocol & i18n checks',
          zh: '运行了协议与多语言检查',
        },
      ],
    ])
    const liveHtml = renderToStaticMarkup(
      createElement(
        StepSummaryContext.Provider,
        { value: liveOverrideMap },
        createElement(AssistantBody, {
          message: msg,
          stepGroupMeta: { segmentKey: meta.segmentKey },
        }),
      ),
    )
    expect(liveHtml).toContain('Ran protocol &amp; i18n checks')

    // Absent summary falls back cleanly to deterministic label.
    const fallbackHtml = renderToStaticMarkup(
      createElement(
        StepSummaryContext.Provider,
        { value: new Map() },
        createElement(AssistantBody, { message: msg }),
      ),
    )
    expect(fallbackHtml).not.toContain('undefined')
    expect(fallbackHtml).toContain('1 command')
  })

  test('UtilityModelRow renders default, off, and authenticated ~/.vela models only', () => {
    const settings: SettingsState = {
      ...initialSettings,
      utilityModel: 'deepseek/deepseek-flash',
      providers: [
        {
          name: 'deepseek',
          credential: 'auth.json',
          custom: false,
          models: [{ id: 'deepseek-flash' }, { id: 'deepseek-chat' }],
        },
        {
          name: 'unauth-provider',
          custom: false,
          models: [{ id: 'secret-model' }],
        },
      ],
    }
    const html = renderToStaticMarkup(
      createElement(UtilityModelRow, {
        settings,
        saving: false,
        onSelect: () => {},
      }),
    )
    expect(html).toContain('data-utility-model-section="true"')
    expect(html).toContain('Background utility model')
    expect(html).toContain('deepseek/deepseek-flash')
    expect(html).not.toContain('unauth-provider/secret-model')
  })
})

let page: Page
const { openRenderer } = setupRendererHarness((p) => {
  page = p
})

declare global {
  interface Window {
    __bgIntelTest?: {
      sentTexts: Array<{ terminal: string; text: string }>
      utilityModelCalls: Array<string | null>
      emitReplySuggestions: (state: HerdrReplySuggestionsState) => void
      emitStepSummary: (update: HerdrStepSummaryUpdate) => void
      setTerminalStatus: (state: 'idle' | 'working' | 'blocked') => void
      advanceIdleTurnPending: () => void
    }
  }
}

describe('Slice 4 full-window Electron renderer flows', () => {
  test('renders ReplyChips above composer, settled LLM step summary, live pushes, and Settings utility selector', async () => {
    const segmentKey = 'herdr:abcdef0123456789'
    const terminal: HerdrTerminal = {
      address: 't-codex',
      machine: null,
      engine: 'codex',
      name: 't-codex',
      title: 'Background Intelligence Verification',
      labels: { 'vela.gui_launch': '1', 'herdr.space': 'sp-vela' },
      argv: ['codex'],
      cwd: '/workspace/vela',
      state: 'live',
      created_ms: 1_700_000_000_000,
      finished_ms: null,
      pid: 4100,
      parent: null,
      cols: 120,
      rows: 40,
      keep: true,
      reason: null,
      exit_code: null,
      signal: null,
      turn: 1,
      reported: true,
      status: { state: 'idle', app: 'codex' },
      status_ms: 1_700_000_005_000,
      records: {},
      foreground: {
        pid: 4100,
        name: 'codex',
        argv: ['codex'],
        cwd: '/workspace/vela',
      },
      first_message: { sent: true, started: true, turn: 1 },
      template: null,
      identity: 'id-t-codex',
    }
    const assistantMsg: Message = {
      id: 'm-assistant-1',
      sessionId: 't-codex',
      role: 'assistant',
      text: 'All tests and Swift checks passed cleanly. Want me to push the branch and open a PR?',
      createdAt: '2026-12-28T06:00:03.000Z',
      tools: [
        {
          id: 'tc-1',
          name: 'Read',
          input: { file_path: 'apps/desktop/src/main/herdr/utility-model.ts' },
          output: 'ok',
          status: 'done',
          durationMs: 120,
        },
        {
          id: 'tc-2',
          name: 'Bash',
          input: { command: 'bun run protocol:check && bun run i18n:check' },
          output: 'all passed',
          status: 'done',
          durationMs: 950,
        },
      ],
      blocks: [
        { type: 'tool', id: 'tc-1' },
        { type: 'tool', id: 'tc-2' },
        {
          type: 'text',
          text: 'All tests and Swift checks passed cleanly. Want me to push the branch and open a PR?',
        },
      ],
    }
    const transcript: HerdrTranscriptState<Message> = {
      terminal: 't-codex',
      binding: {
        kind: 'file',
        engine: 'codex',
        sessionId: 'sess-codex-1',
        source: 'pid',
      },
      messages: [
        {
          id: 'm-user-1',
          sessionId: 't-codex',
          role: 'user',
          text: 'Verify Wave 2 background intelligence',
          createdAt: '2026-12-28T06:00:00.000Z',
        },
        assistantMsg,
      ],
      canonicalTurns: [
        {
          id: 'm-user-1',
          mergedMessageIds: ['m-user-1'],
          message: {
            id: 'm-user-1',
            sessionId: 't-codex',
            role: 'user',
            text: 'Verify Wave 2 background intelligence',
            createdAt: '2026-12-28T06:00:00.000Z',
          },
          segments: [
            {
              kind: 'markdown',
              id: 'seg-u1',
              text: 'Verify Wave 2 background intelligence',
            },
          ],
        },
        {
          id: 'm-assistant-1',
          mergedMessageIds: ['m-assistant-1'],
          message: assistantMsg,
          segments: [
            {
              kind: 'steps',
              id: 'seg-steps-1',
              group: {
                id: 'sg-1',
                summaryLabel: '2 commands',
                segmentKey,
                thoughtCount: 0,
                commandCount: 2,
                errorCount: 0,
                runningCount: 0,
                items: [
                  { kind: 'tool', id: 'ti-1', tool: assistantMsg.tools![0]! },
                  { kind: 'tool', id: 'ti-2', tool: assistantMsg.tools![1]! },
                ],
              },
            },
            {
              kind: 'markdown',
              id: 'seg-md-1',
              text: assistantMsg.text,
            },
          ],
        },
      ],
      hasEarlier: false,
      totalLines: 2,
    }
    const snapshot: HerdrSnapshot = {
      connection: 'connected',
      socketPath: '/tmp/herdr-slice4-ui.sock',
      version: '0.1.23',
      coreName: 'default',
      features: ['automatic_input'],
      herdrAppAvailable: false,
      sessionTitles: {},
      machines: [],
      templates: [],
      docs: {
        '': {
          machine: null,
          version: 1,
          spaces: [
            {
              id: 'sp-vela',
              name: 'vela',
              folder: '/workspace/vela',
              tabs: [{ id: 'tab-1', name: '1', terminals: ['t-codex'] }],
            },
          ],
        },
      },
      terminals: [terminal],
    }
    const settings: SettingsState = {
      ...initialSettings,
      model: 'deepseek/deepseek-chat',
      providers: [
        {
          name: 'deepseek',
          credential: 'auth.json',
          custom: false,
          models: [{ id: 'deepseek-flash' }, { id: 'deepseek-chat' }],
        },
      ],
    }

    await page.addInitScript(
      (arg) => {
        const {
          initialSnapshot,
          initialTranscript,
          settings: initSettings,
        } = arg as {
          initialSnapshot: HerdrSnapshot
          initialTranscript: HerdrTranscriptState<Message>
          settings: SettingsState
        }
        let currentSnapshot = initialSnapshot
        let currentUtilityModel: string | undefined = initSettings.utilityModel
        let holdReplyFetch = false
        const snapshotListeners = new Set<(s: HerdrSnapshot) => void>()
        const replyListeners = new Set<
          (s: HerdrReplySuggestionsState) => void
        >()
        const summaryListeners = new Set<(u: HerdrStepSummaryUpdate) => void>()
        const sentTexts: Array<{ terminal: string; text: string }> = []
        const utilityModelCalls: Array<string | null> = []

        window.__bgIntelTest = {
          sentTexts,
          utilityModelCalls,
          emitReplySuggestions(state) {
            for (const fn of replyListeners) fn(state)
          },
          emitStepSummary(update) {
            for (const fn of summaryListeners) fn(update)
          },
          setTerminalStatus(statusState) {
            currentSnapshot = {
              ...currentSnapshot,
              terminals: currentSnapshot.terminals.map((t) => ({
                ...t,
                status: { state: statusState, app: 'codex' },
                status_ms: Date.now(),
              })),
            }
            for (const fn of snapshotListeners) fn(currentSnapshot)
          },
          advanceIdleTurnPending() {
            holdReplyFetch = true
            currentSnapshot = {
              ...currentSnapshot,
              terminals: currentSnapshot.terminals.map((t) => ({
                ...t,
                turn: t.turn + 1,
                status: { state: 'idle', app: 'codex' },
                status_ms: Date.now() + 10,
              })),
            }
            for (const fn of snapshotListeners) fn(currentSnapshot)
          },
        }

        const directModelsState = () => ({
          model: initSettings.model,
          thinkingLevel: initSettings.thinkingLevel,
          defaultDriver: initSettings.defaultDriver,
          ...(currentUtilityModel ? { utilityModel: currentUtilityModel } : {}),
          providers: initSettings.providers,
          folder: initSettings.folder,
          files: initSettings.files,
          hasAvailableModel: true,
          drivers: [],
        })

        const currentSettings = () => ({
          ...initSettings,
          homeDir: '/fixture/home',
          ...(currentUtilityModel ? { utilityModel: currentUtilityModel } : {}),
        })

        const bridge: Partial<DesktopBridge> = {
          settings: async () => currentSettings(),
          savePreferences: async (patch) => ({
            ...currentSettings(),
            ...patch,
          }),
          channels: async () => [{ name: 'local', description: 'Local' }],
          connection: async (channel) => ({
            channel,
            connected: channel === 'local',
          }),
          legacyProjects: async () => [
            {
              id: 'proj-vela',
              channel: 'local',
              name: 'Vela',
              cwd: '/workspace/vela',
              hubSessionId: 'hub-vela',
            },
          ],
          sessions: async () => [
            {
              channel: 'local',
              sessionId: 'hub-vela',
              source: 'Desktop',
              chatId: 'proj-vela',
              chatKind: 'direct',
              projectId: 'proj-vela',
              isHub: true,
              task: '',
              state: 'idle',
              requester: { id: 'local-user', name: 'You' },
              updatedAt: '2026-12-28T06:00:00.000Z',
            },
          ],
          messages: async () => ({ messages: [] }),
          inspectSession: async (sessionId) => ({
            sessionId,
            cwd: '/workspace/vela',
            modelLabel: 'deepseek/deepseek-chat',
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
          listDrivers: async () => [
            { id: 'vela', label: 'Vela', available: true },
          ],
          driverModels: async () => ({
            driver: 'vela',
            models: [{ id: 'deepseek/deepseek-chat', name: 'DeepSeek Chat' }],
            thinkingLevels: ['off'],
          }),
          listApprovals: async () => [],
          listEnvironments: async () => [],
          listRoutines: async () => ({ timezone: 'UTC', routines: [] }),
          listMemory: async () => [],
          branchInfo: async () => ({
            native: false,
            busy: false,
            leafId: null,
            canClone: false,
            entries: [],
          }),
          forkPreview: async () => null,
          onEvent: () => () => {},
          onStatus: () => () => {},
          onFocus: () => () => {},
          onStateChanged: () => () => {},
          onNavigateSession: () => () => {},
          onOpenSettings: () => () => {},
          chooseFiles: async () => [],
          modelsConfig: {
            getState: async () => directModelsState(),
            save: async () => directModelsState(),
            verify: async () => ({ ok: true }),
            login: async () => directModelsState(),
            logout: async () => directModelsState(),
            removeProvider: async () => directModelsState(),
            listDrivers: async () => [
              { id: 'vela', label: 'Vela', available: true },
              { id: 'claude', label: 'Claude', available: true },
              { id: 'codex', label: 'Codex', available: true },
            ],
            setDefaultDriver: async () => directModelsState(),
            setUtilityModel: async (next: string | null) => {
              utilityModelCalls.push(next)
              currentUtilityModel = next ?? undefined
              return directModelsState()
            },
            listVelaModels: async () => [],
          },
          herdr: {
            getSnapshot: async () => currentSnapshot,
            onSnapshot: (fn: (s: HerdrSnapshot) => void) => {
              snapshotListeners.add(fn)
              return () => snapshotListeners.delete(fn)
            },
            reconnect: async () => {},
            get: async () => currentSnapshot.terminals[0]!,
            markSeen: async () => {},
            setActiveTerminal: async () => {},
            onNavigateTerminal: () => () => {},
            getSettings: async () => ({
              suppressWhenHerdrFrontmost: true,
              bypassPermissionsByDefault: true,
              injectHostContext: false,
              notifyOnTurnComplete: true,
              mutedTerminals: [],
              mutedSpaces: [],
            }),
            saveSettings: async (p: unknown) => p,
            getTranscript: async () => initialTranscript,
            onTranscriptUpdate: () => () => {},
            onLivePreview: () => () => {},
            unwatchTranscript: async () => {},
            listTranscriptCandidates: async () => [],
            bindTranscript: async () => initialTranscript,
            loadEarlierTranscript: async () => initialTranscript,
            listCommands: async () => [],
            getModelControl: async () => null,
            applyModelChange: async () => ({
              ok: false,
              code: 'unsupported',
              message: 'n/a',
            }),
            getReplySuggestions: async () => {
              if (holdReplyFetch) {
                return await new Promise<HerdrReplySuggestionsState>(() => {})
              }
              return {
                terminal: 't-codex',
                turnHash: 'hash-1',
                chips: ['Push and open a PR', 'Run desktop:verify first'],
                pending: false,
              }
            },
            onReplySuggestions: (
              fn: (s: HerdrReplySuggestionsState) => void,
            ) => {
              replyListeners.add(fn)
              return () => replyListeners.delete(fn)
            },
            getStepSummaries: async () => ({ summaries: {}, pending: [] }),
            onStepSummary: (fn: (u: HerdrStepSummaryUpdate) => void) => {
              summaryListeners.add(fn)
              return () => summaryListeners.delete(fn)
            },
            send: async (t: string, text: string) => {
              sentTexts.push({ terminal: t, text })
              return { ok: true }
            },
            readScreen: async () => ({ text: '', cols: 120, rows: 40 }),
            listFiles: async () => [],
            getApproval: async () => null,
            getQueueState: async () => ({ terminal: 't-codex', items: [] }),
            onQueueUpdate: () => () => {},
            listArchivedChats: async () => [],
            listRewindPoints: async () => [],
            listWorktrees: async () => ({ isGitRepo: false, worktrees: [] }),
          } as unknown as DesktopBridge['herdr'],
          workspaceInspector: {
            gitStatus: async () => ({
              isRepo: true,
              branch: 'main',
              ahead: 0,
              behind: 0,
              files: [],
              totalAdditions: 0,
              totalDeletions: 0,
            }),
          } as DesktopBridge['workspaceInspector'],
        }
        window.vela = { ...window.vela, ...bridge } as DesktopBridge
      },
      {
        initialSnapshot: snapshot,
        initialTranscript: transcript,
        settings,
      },
    )
    await openRenderer()

    // Click our Codex session in the sidebar so the chat stage mounts.
    const sidebar = page.getByLabel('Sidebar')
    await sidebar
      .getByRole('button', { name: /Background Intelligence/ })
      .click()

    // ReplyChips appear above composer once async getReplySuggestions resolves.
    await page.getByText('Push and open a PR').waitFor({ state: 'visible' })
    await page
      .getByText('Run desktop:verify first')
      .waitFor({ state: 'visible' })
    const chips = page.locator('[data-reply-chip="true"]')
    expect(await chips.count()).toBe(2)

    // Live step-group summary push replaces deterministic label smoothly without reload.
    await page.evaluate((key) => {
      window.__bgIntelTest?.emitStepSummary({
        terminal: 't-codex',
        segmentKey: key,
        summary: {
          en: 'Verified utility model & protocol checks',
          zh: '验证了辅助模型与协议检查',
        },
      })
    }, segmentKey)
    await page
      .getByText('Verified utility model & protocol checks')
      .waitFor({ state: 'visible' })

    // Right-click chip fills composer for editing instead of sending immediately.
    await chips.nth(1).click({ button: 'right' })
    const textarea = page.locator('textarea').first()
    expect(await textarea.inputValue()).toBe('Run desktop:verify first')
    await textarea.fill('')

    // Left-click chip sends immediately.
    await chips.nth(0).click()
    const sent = await page.evaluate(
      () => window.__bgIntelTest?.sentTexts ?? [],
    )
    expect(sent).toEqual([{ terminal: 't-codex', text: 'Push and open a PR' }])

    // Rapid consecutive idle turn resets stale turnHash filter so next-turn push arrives while fetch is pending.
    await page.evaluate(() => {
      window.__bgIntelTest?.advanceIdleTurnPending()
    })
    await page.waitForTimeout(30)
    await page.evaluate(() => {
      window.__bgIntelTest?.emitReplySuggestions({
        terminal: 't-codex',
        turnHash: 'hash-2',
        chips: ['Merge PR now'],
        pending: false,
      })
    })
    await page.getByText('Merge PR now').waitFor({ state: 'visible' })

    // Transitioning terminal to `working` immediately hides ReplyChips.
    await page.evaluate(() => {
      window.__bgIntelTest?.setTerminalStatus('working')
    })
    await page
      .locator('[data-reply-chip="true"]')
      .first()
      .waitFor({ state: 'detached' })

    // Open Settings › Agents & Models and verify UtilityModelRow persists selection.
    await sidebar.getByRole('button', { name: 'Settings', exact: true }).click()
    await page
      .getByRole('button', { name: 'Agents & Models', exact: true })
      .click()
    await page
      .locator('[data-utility-model-section="true"]')
      .waitFor({ state: 'visible' })
    await page
      .locator('[data-utility-model-section="true"]')
      .scrollIntoViewIfNeeded()
    const trigger = page.locator('#settings-utility-model')
    await trigger.click()
    await page.getByRole('option', { name: 'Off' }).click()
    const utilityCalls = await page.evaluate(
      () => window.__bgIntelTest?.utilityModelCalls ?? [],
    )
    expect(utilityCalls).toEqual(['off'])
  }, 25_000)
})
