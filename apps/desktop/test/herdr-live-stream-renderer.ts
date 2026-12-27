import { expect } from 'bun:test'
import type { Page } from 'playwright'
import type {
  DesktopBridge,
  Message,
  Project,
  Session,
  SettingsState,
} from '../src/shared/bridge.ts'
import type {
  HerdrBridge,
  HerdrLivePreview,
  HerdrSnapshot,
  HerdrTerminal,
  HerdrTranscriptState,
} from '../src/shared/herdr.ts'

declare global {
  interface Window {
    __liveStreamTest?: {
      emitLivePreview(preview: HerdrLivePreview): void
      emitTranscript(state: HerdrTranscriptState<Message>): void
      emitTerminalPatch(address: string, patch: Partial<HerdrTerminal>): void
      livePreviewSubscriberCount(): number
    }
  }
}

/**
 * End-to-end Electron Playwright verification for Herdr Live Streaming Text (v0.14.6):
 * - Layer 1 live PTY preview streaming + settling hold + seamless Layer 1 -> Layer 2 Markdown handoff
 * - Multi-step tool turn header dedup (no duplicate speaker header) + empty launch hero hide
 * - Layer 2 sudden single-chunk JSONL burst adaptive reveal (`agy`)
 * - All 4 instant-0ms-snap guardrails (initial mount, session switch, `loadEarlier`, `!follow`, `prefers-reduced-motion`)
 */
export async function verifyHerdrLiveStream(
  page: Page,
  initialSettings: SettingsState,
  openRenderer: () => Promise<void>,
) {
  const now = Date.UTC(2026, 11, 18, 12, 0, 0)
  const project: Project = {
    id: 'proj-ls',
    channel: 'local',
    name: 'LiveStream',
    cwd: '/fixture/live-stream',
    hubSessionId: 'hub-ls',
  }
  const hubSession: Session = {
    channel: 'local',
    sessionId: 'hub-ls',
    chatId: project.id,
    chatKind: 'direct',
    projectId: project.id,
    isHub: true,
    task: '',
    state: 'done',
    hasActivity: true,
    requester: { id: 'local-user', name: 'You' },
    updatedAt: '2026-12-18T11:55:00.000Z',
  }

  const baseTerminal = (
    address: string,
    overrides: Partial<HerdrTerminal>,
  ): HerdrTerminal => ({
    address,
    machine: null,
    engine: 'claude',
    name: null,
    title: '',
    labels: {},
    argv: ['claude'],
    cwd: '/fixture/live-stream',
    state: 'live',
    created_ms: now - 300_000,
    finished_ms: null,
    pid: 3100,
    parent: null,
    cols: 120,
    rows: 40,
    keep: true,
    reason: null,
    exit_code: null,
    signal: null,
    turn: 1,
    reported: true,
    status: { state: 'idle', app: 'claude-code' },
    status_ms: now - 5_000,
    records: {},
    foreground: {
      pid: 3100,
      name: 'claude',
      argv: ['claude'],
      cwd: '/fixture/live-stream',
    },
    first_message: null,
    template: null,
    identity: `id-${address}`,
    ...overrides,
  })

  const claudeHistoryMsg: Message = {
    id: 'c-hist-a1',
    sessionId: 'sess-claude',
    role: 'assistant',
    text: 'Initial historical reply in Claude session that must appear at 0ms with zero reveal animation.',
    createdAt: '2026-12-18T11:50:00.000Z',
  }
  const earlierMsg: Message = {
    id: 'c-old-a0',
    sessionId: 'sess-claude',
    role: 'assistant',
    text: 'Archived older message loaded via loadEarlier must never animate.',
    createdAt: '2026-12-18T11:40:00.000Z',
  }
  const agyHistoryText =
    'Historical Antigravity analysis already persisted on disk before opening this session. '.repeat(
      14,
    )
  const agyHistoryMessages: Message[] = [
    ...Array.from({ length: 11 }, (_, i) => ({
      id: `a-hist-pad-${i}`,
      sessionId: 'sess-agy',
      role: (i % 2 === 0 ? 'user' : 'assistant') as 'user' | 'assistant',
      text: `Earlier conversation turn ${i + 1} adding enough vertical height to test scroll-up !follow snap cleanly.`,
      createdAt: '2026-12-18T11:45:00.000Z',
    })),
    {
      id: 'a-hist-a1',
      sessionId: 'sess-agy',
      role: 'assistant',
      text: agyHistoryText,
      createdAt: '2026-12-18T11:52:00.000Z',
    },
  ]

  const terminals: HerdrTerminal[] = [
    baseTerminal('t-claude', {
      title: 'Claude Stream',
      labels: { 'herdr.space': 'sp-ls', 'herdr.tab': 'tab-1' },
    }),
    baseTerminal('t-agy', {
      engine: 'agy',
      title: 'Agy Burst',
      argv: ['agy'],
      status: { state: 'idle', app: 'agy' },
      foreground: {
        pid: 3101,
        name: 'agy',
        argv: ['agy'],
        cwd: '/fixture/live-stream',
      },
      labels: { 'herdr.space': 'sp-ls', 'herdr.tab': 'tab-2' },
    }),
    baseTerminal('t-empty', {
      engine: 'claude',
      title: 'Empty Launch',
      labels: {
        'herdr.space': 'sp-ls',
        'herdr.tab': 'tab-3',
        'vela.gui': '1',
      },
      status: { state: 'working', app: 'claude-code' },
    }),
  ]

  const initialSnapshot: HerdrSnapshot = {
    connection: 'connected',
    socketPath: '/tmp/fake-live-stream.sock',
    version: '0.1.23',
    coreName: 'herdr-core',
    features: [],
    terminals,
    machines: [],
    docs: {
      '': {
        machine: null,
        version: 1,
        spaces: [
          {
            id: 'sp-ls',
            name: 'LiveStream',
            folder: '/fixture/live-stream',
            tabs: [
              { id: 'tab-1', name: 'Claude Stream', terminals: ['t-claude'] },
              { id: 'tab-2', name: 'Agy Burst', terminals: ['t-agy'] },
              { id: 'tab-3', name: 'Empty Launch', terminals: ['t-empty'] },
            ],
          },
        ],
      },
    },
    templates: [],
    herdrAppAvailable: false,
    sessionTitles: {},
  }

  const transcripts: Record<string, HerdrTranscriptState<Message>> = {
    't-claude': {
      terminal: 't-claude',
      binding: {
        kind: 'file',
        engine: 'claude',
        sessionId: 'sess-claude',
        source: 'label',
      },
      messages: [
        {
          id: 'c-hist-u1',
          sessionId: 'sess-claude',
          role: 'user',
          text: 'Summarize the repo',
          createdAt: '2026-12-18T11:49:00.000Z',
        },
        claudeHistoryMsg,
      ],
      hasEarlier: true,
      totalLines: 20,
    },
    't-agy': {
      terminal: 't-agy',
      binding: {
        kind: 'file',
        engine: 'agy',
        sessionId: 'sess-agy',
        source: 'lock',
      },
      messages: agyHistoryMessages,
      hasEarlier: false,
      totalLines: 14,
    },
    't-empty': {
      terminal: 't-empty',
      binding: {
        kind: 'pending',
        engine: 'claude',
        reason: 'awaiting_transcript',
      },
      messages: [],
      hasEarlier: false,
      totalLines: 0,
    },
  }

  await page.addInitScript(
    ({
      settings,
      project,
      hubSession,
      initialSnapshot,
      transcripts,
      earlierMsg,
    }) => {
      let currentSnapshot = structuredClone(initialSnapshot)
      const currentTranscripts = structuredClone(transcripts)
      const snapshotListeners = new Set<(snap: HerdrSnapshot) => void>()
      const transcriptListeners = new Set<
        (state: HerdrTranscriptState<Message>) => void
      >()
      const livePreviewListeners = new Set<
        (preview: HerdrLivePreview) => void
      >()

      window.__liveStreamTest = {
        emitLivePreview(preview) {
          for (const listener of livePreviewListeners) listener(preview)
        },
        emitTranscript(state) {
          currentTranscripts[state.terminal] = structuredClone(state)
          for (const listener of transcriptListeners)
            listener(structuredClone(state))
        },
        emitTerminalPatch(address, patch) {
          currentSnapshot = {
            ...currentSnapshot,
            terminals: currentSnapshot.terminals.map((t) =>
              t.address === address ? { ...t, ...patch } : t,
            ),
          }
          for (const listener of snapshotListeners) {
            listener(structuredClone(currentSnapshot))
          }
        },
        livePreviewSubscriberCount() {
          return livePreviewListeners.size
        },
      }

      const herdr = {
        getSnapshot: async () => structuredClone(currentSnapshot),
        onSnapshot(listener) {
          snapshotListeners.add(listener)
          return () => snapshotListeners.delete(listener)
        },
        reconnect: async () => {},
        run: async () => currentSnapshot.terminals[0]!,
        get: async (addr) =>
          currentSnapshot.terminals.find((t) => t.address === addr) ??
          currentSnapshot.terminals[0]!,
        kill: async () => currentSnapshot.terminals[0]!,
        rm: async () => {},
        label: async () => currentSnapshot.terminals[0]!,
        rename: async () => currentSnapshot.terminals[0]!,
        markSeen: async () => {},
        markUnread: async () => {},
        setPinned: async () => currentSnapshot.terminals[0]!,
        send: async () => ({ turn: 2, started: true, status: 'working' }),
        keys: async () => ({ turn: 2, status: 'working' }),
        interrupt: async () => ({ outcome: 'sent', key: 'escape' }),
        put: async (_t, name) => ({ path: `/tmp/${name}`, bytes: 1 }),
        readAttachmentImage: async () => undefined,
        readScreen: async () => ({
          text: '',
          complete: true,
          how: 'screen',
          why: null,
        }),
        openInHerdr: async () => {},
        renameSpace: async () => {},
        machineConnect: async () => {
          throw new Error('unused')
        },
        machineAdd: async () => {
          throw new Error('unused')
        },
        machineRename: async () => {
          throw new Error('unused')
        },
        machineRm: async () => {},
        attach: async () => ({
          terminal: currentSnapshot.terminals[0]!,
          automaticInput: true,
          resizeNotifications: false,
          write: () => {},
          resize: () => {},
          focus: () => {},
          ack: () => {},
          close: async () => {},
        }),
        getTranscript: async (addr) =>
          structuredClone(
            currentTranscripts[addr] ?? currentTranscripts['t-claude']!,
          ),
        unwatchTranscript: async () => {},
        loadEarlierTranscript: async (addr) => {
          const cur = currentTranscripts[addr]!
          const next: HerdrTranscriptState<Message> = {
            ...cur,
            messages: [earlierMsg, ...cur.messages],
            hasEarlier: false,
          }
          currentTranscripts[addr] = next
          return structuredClone(next)
        },
        listTranscriptCandidates: async () => [],
        bindTranscript: async (addr) =>
          structuredClone(currentTranscripts[addr]!),
        onTranscriptUpdate(listener) {
          transcriptListeners.add(listener)
          return () => transcriptListeners.delete(listener)
        },
        onLivePreview(listener) {
          livePreviewListeners.add(listener)
          return () => livePreviewListeners.delete(listener)
        },
        getApproval: async () => null,
        resolveApproval: async () => ({
          ok: true as const,
          via: 'keys' as const,
        }),
        setActiveTerminal: async () => {},
        onNavigateTerminal: () => () => {},
        getSettings: async () => ({
          suppressWhenHerdrFrontmost: true,
          bypassPermissionsByDefault: true,
          notifyOnTurnComplete: true,
          mutedTerminals: [],
          mutedSpaces: [],
        }),
        saveSettings: async () => ({
          suppressWhenHerdrFrontmost: true,
          bypassPermissionsByDefault: true,
          notifyOnTurnComplete: true,
          mutedTerminals: [],
          mutedSpaces: [],
        }),
        askSideChat: async () => ({
          ok: false as const,
          code: 'side_question_unsupported' as const,
          message: 'unused',
        }),
        cancelSideChat: async () => {},
        closeSideChat: async () => {},
        getModelControl: async () => null,
        applyModelChange: async () => ({
          ok: false as const,
          code: 'unsupported' as const,
          message: 'unused',
        }),
        listCommands: async () => [],
        enqueueMessage: async (input) => ({
          id: 'hq-mock',
          text: input.text,
          createdAt: Date.now(),
          attachments: [],
        }),
        steerMessage: async () => ({
          dispatched: true,
          steered: false,
          engine: null,
          uploadedPaths: [],
        }),
        sendQueuedNow: async () => ({
          dispatched: false,
          steered: false,
          uploadedPaths: [],
        }),
        takeQueuedMessage: async () => null,
        removeQueuedMessage: async () => false,
        clearQueue: async () => {},
      } as HerdrBridge<Message>

      const bridge: Partial<DesktopBridge> = {
        settings: async () => ({ ...settings, homeDir: '/fixture/home' }),
        savePreferences: async (patch) => ({ ...settings, ...patch }),
        channels: async () => [{ name: 'local', description: 'Local' }],
        connection: async (channel) => ({
          channel,
          connected: channel === 'local',
        }),
        legacyProjects: async () => [project],
        sessions: async (channel, projectId) =>
          [hubSession].filter((s) => {
            if (s.channel !== channel) return false
            if (!projectId) return true
            return s.projectId === projectId || s.chatId === projectId
          }),
        messages: async () => ({ messages: [] }),
        branchInfo: async () => ({
          native: false,
          busy: false,
          leafId: null,
          canClone: false,
          entries: [],
        }),
        inspectSession: async (sessionId) => ({
          sessionId,
          cwd: '/fixture/live-stream',
          modelLabel: 'test-provider/original',
          thinkingLevel: 'off',
          availableThinkingLevels: ['off', 'low', 'medium', 'high'],
          usage: { tokens: 10, contextWindow: 1000, percent: 1, costTotal: 0 },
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
          models: [{ id: 'test-provider/original', name: 'Original' }],
          thinkingLevels: ['off', 'low', 'medium', 'high'],
        }),
        listApprovals: async () => [],
        listEnvironments: async () => [],
        listRoutines: async () => ({ timezone: 'UTC', routines: [] }),
        listMemory: async () => [],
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
        onEvent: () => () => {},
        onNavigateSession: () => () => {},
        onOpenSettings: () => () => {},
        herdr,
      }
      window.vela = { ...window.vela, ...bridge } as DesktopBridge
    },
    {
      settings: initialSettings,
      project,
      hubSession,
      initialSnapshot,
      transcripts,
      earlierMsg,
    },
  )

  try {
    await openRenderer()

    // 1. Open Claude Stream -> initial history renders at 0ms with ZERO reveal animation
    await page
      .getByRole('button', { name: /Claude Stream/ })
      .first()
      .click()
    await page.getByText(claudeHistoryMsg.text).waitFor()
    expect(await page.locator('[data-revealing="true"]').count()).toBe(0)
    expect(await page.locator('[data-live-preview="true"]').count()).toBe(0)

    // Verify loadEarlier prepends older history with ZERO animation
    const fallbackBtn = page.getByRole('button', {
      name: 'Show earlier messages',
    })
    if (await fallbackBtn.isVisible().catch(() => false)) {
      await fallbackBtn.click()
    } else {
      await page.evaluate(() => {
        const scroller = document.querySelector(
          'section[aria-label^="Transcript for"]',
        )
        if (scroller) scroller.scrollTop = 0
      })
    }
    await page.getByText(earlierMsg.text).waitFor()
    expect(await page.locator('[data-revealing="true"]').count()).toBe(0)

    // 2. Layer 1 live PTY streaming -> Settling Hold -> Seamless Layer 1->Layer 2 Markdown handoff
    const prefix240 =
      'Amberlake opens beside a long quiet valley where the westbound train pauses every morning and the platform overlooks fresh water and narrow footpaths leading toward the timber bridge across the river where villagers gather at dawn for fresh bread.'
    const committed340 = `${prefix240.replace('Amberlake', '**Amberlake**')} The ferry bell rings twice before sunrise as fog lifts cleanly over the silent northern hills and harbor.`

    await page.evaluate((prefix) => {
      const api = window.__liveStreamTest!
      api.emitTerminalPatch('t-claude', {
        turn: 2,
        status: { state: 'working', app: 'claude-code' },
      })
      api.emitLivePreview({
        terminal: 't-claude',
        engine: 'claude',
        text: prefix,
        phase: 'streaming',
        baseTotalLines: 20,
        baseLastMessageId: 'c-hist-a1',
        turn: 2,
        updatedAt: Date.now(),
      })
    }, prefix240)

    const previewEl = page.locator('[data-live-preview="true"]')
    await previewEl.waitFor()
    // Wait until Layer 1 pacer finishes revealing the 240-char preview
    await page.waitForFunction(
      (expected) =>
        document
          .querySelector('[data-live-preview="true"]')
          ?.textContent?.includes(expected),
      'villagers gather at dawn for fresh bread.',
    )

    // Transition working -> idle (settling phase): preview MUST stay visible (zero blank flash!)
    await page.evaluate((prefix) => {
      const api = window.__liveStreamTest!
      api.emitTerminalPatch('t-claude', {
        status: { state: 'idle', app: 'claude-code' },
      })
      api.emitLivePreview({
        terminal: 't-claude',
        engine: 'claude',
        text: prefix,
        phase: 'settling',
        baseTotalLines: 20,
        baseLastMessageId: 'c-hist-a1',
        turn: 2,
        updatedAt: Date.now(),
      })
    }, prefix240)
    expect(await previewEl.isVisible()).toBe(true)

    // Commit JSONL message FIRST, clear preview SECOND -> verify zero duplicate & seamless handoff (>= 220 chars!)
    const handoffCheck = await page.evaluate(
      ({ claudeHistoryMsg, earlierMsg, committed340 }) => {
        const api = window.__liveStreamTest!
        api.emitTranscript({
          terminal: 't-claude',
          binding: {
            kind: 'file',
            engine: 'claude',
            sessionId: 'sess-claude',
            source: 'label',
          },
          messages: [
            earlierMsg,
            {
              id: 'c-hist-u1',
              sessionId: 'sess-claude',
              role: 'user',
              text: 'Summarize the repo',
              createdAt: '2026-12-18T11:49:00.000Z',
            },
            claudeHistoryMsg,
            {
              id: 'c-u2',
              sessionId: 'sess-claude',
              role: 'user',
              text: 'Describe Amberlake',
              createdAt: '2026-12-18T12:00:01.000Z',
            },
            {
              id: 'c-a2',
              sessionId: 'sess-claude',
              role: 'assistant',
              text: committed340,
              createdAt: '2026-12-18T12:00:03.000Z',
            },
          ],
          hasEarlier: false,
          totalLines: 22,
        })
        api.emitLivePreview({
          terminal: 't-claude',
          engine: 'claude',
          text: null,
          phase: 'settling',
          baseTotalLines: 22,
          baseLastMessageId: 'c-a2',
          turn: 2,
          updatedAt: Date.now(),
        })
        return true
      },
      { claudeHistoryMsg, earlierMsg, committed340 },
    )
    expect(handoffCheck).toBe(true)

    // Wait for committed row to appear & finish seamlessly with zero duplicate preview
    await page.waitForFunction(() => {
      const preview = document.querySelector('[data-live-preview="true"]')
      const row = document.querySelector('[data-reading-id="c-a2"]')
      return !preview && Boolean(row)
    })
    const initialCommittedLen = await page.evaluate(() => {
      const row = document.querySelector(
        '[data-reading-id="c-a2"] [data-reading-text]',
      )
      return row?.textContent?.length ?? 0
    })
    // Proves seamless handoff from Layer 1 (~240 chars), never reset to 0!
    expect(initialCommittedLen).toBeGreaterThanOrEqual(220)

    await page.waitForFunction(
      () =>
        document
          .querySelector('[data-reading-id="c-a2"]')
          ?.textContent?.includes('silent northern hills and harbor.') &&
        !document.querySelector('[data-revealing="true"]'),
    )
    // Verify zero duplicate occurrence of the prefix in the DOM
    const occurrences = await page.evaluate(
      () =>
        (
          document.body.innerText.match(
            /villagers gather at dawn for fresh bread\./g,
          ) ?? []
        ).length,
    )
    expect(occurrences).toBe(1)

    // 3. Multi-step tool turn: open trailing assistant turn shows live preview with NO duplicate header
    await page.evaluate(
      ({ earlierMsg, claudeHistoryMsg, committed340 }) => {
        const api = window.__liveStreamTest!
        api.emitTranscript({
          terminal: 't-claude',
          binding: {
            kind: 'file',
            engine: 'claude',
            sessionId: 'sess-claude',
            source: 'label',
          },
          messages: [
            earlierMsg,
            claudeHistoryMsg,
            {
              id: 'c-a2',
              sessionId: 'sess-claude',
              role: 'assistant',
              text: committed340,
              createdAt: '2026-12-18T12:00:03.000Z',
            },
            {
              id: 'c-u3',
              sessionId: 'sess-claude',
              role: 'user',
              text: 'Run tests',
              createdAt: '2026-12-18T12:01:00.000Z',
            },
            {
              id: 'c-a3-tool',
              sessionId: 'sess-claude',
              role: 'assistant',
              text: '',
              tools: [
                {
                  id: 'tool-1',
                  name: 'Bash',
                  input: { command: 'bun test' },
                  status: 'running',
                },
              ],
              blocks: [{ type: 'tool', id: 'tool-1' }],
              createdAt: '2026-12-18T12:01:01.000Z',
            },
          ],
          hasEarlier: false,
          totalLines: 24,
        })
        api.emitLivePreview({
          terminal: 't-claude',
          engine: 'claude',
          text: 'All 62 checks passed cleanly.',
          phase: 'streaming',
          baseTotalLines: 24,
          baseLastMessageId: 'c-a3-tool',
          turn: 3,
          updatedAt: Date.now(),
        })
      },
      { earlierMsg, claudeHistoryMsg, committed340 },
    )
    await previewEl.waitFor()
    expect(
      await page
        .locator('[data-live-preview="true"] [data-turn-header]')
        .count(),
    ).toBe(0)

    // 4. Empty GUI-launched session hides empty launch hero once Layer 1 preview arrives
    await page
      .getByRole('button', { name: /Empty Launch/ })
      .first()
      .click()
    await page
      .getByText(/Starting Claude…|Start a conversation/)
      .first()
      .waitFor()
    await page.evaluate(() => {
      window.__liveStreamTest!.emitLivePreview({
        terminal: 't-empty',
        engine: 'claude',
        text: 'First live reply before JSONL exists!',
        phase: 'streaming',
        baseTotalLines: 0,
        baseLastMessageId: null,
        turn: 1,
        updatedAt: Date.now(),
      })
    })
    await page.waitForFunction(() =>
      document
        .querySelector('[data-live-preview="true"]')
        ?.textContent?.includes('First live reply before JSONL exists!'),
    )

    // 5. Switch to Agy Burst -> historical long reply snaps at 0ms, sudden single-chunk JSONL animates smoothly
    await page
      .getByRole('button', { name: /Agy Burst/ })
      .first()
      .click()
    await page.waitForFunction(() =>
      Boolean(document.querySelector('[data-reading-id="a-hist-a1"]')),
    )
    expect(await page.locator('[data-revealing="true"]').count()).toBe(0)

    const agyBurst1 =
      'Antigravity single-chunk burst verification paragraph with smooth 60fps reveal pacing. '.repeat(
        18,
      )
    await page.evaluate(
      ({ agyHistoryMessages, agyBurst1 }) => {
        window.__liveStreamTest!.emitTranscript({
          terminal: 't-agy',
          binding: {
            kind: 'file',
            engine: 'agy',
            sessionId: 'sess-agy',
            source: 'lock',
          },
          messages: [
            ...agyHistoryMessages,
            {
              id: 'a-u2',
              sessionId: 'sess-agy',
              role: 'user',
              text: 'Explain architecture',
              createdAt: '2026-12-18T12:02:00.000Z',
            },
            {
              id: 'a-burst-1',
              sessionId: 'sess-agy',
              role: 'assistant',
              text: agyBurst1,
              createdAt: '2026-12-18T12:02:02.000Z',
            },
          ],
          hasEarlier: false,
          totalLines: 16,
        })
      },
      { agyHistoryMessages, agyBurst1 },
    )
    // Verify it enters active reveal first (partial < full), then completes cleanly!
    await page.locator('[data-revealing="true"]').waitFor()
    const midRevealLen = await page.evaluate(
      () =>
        document.querySelector(
          '[data-reading-id="a-burst-1"] [data-reading-text]',
        )?.textContent?.length ?? 0,
    )
    expect(midRevealLen).toBeGreaterThan(0)
    expect(midRevealLen).toBeLessThan(agyBurst1.length)
    await page.waitForFunction((expectedLen) => {
      const text =
        document.querySelector(
          '[data-reading-id="a-burst-1"] [data-reading-text]',
        )?.textContent ?? ''
      return (
        text.length >= expectedLen - 5 &&
        !document.querySelector('[data-revealing="true"]')
      )
    }, agyBurst1.trim().length)

    // 6. !follow instant 0ms snap: start a long reveal, scroll up via upward wheel -> releases follow & snaps immediately!
    const agyBurst2 =
      'Second long single-chunk reply that must snap immediately when the user scrolls upward away from bottom. '.repeat(
        20,
      )
    await page.evaluate(
      ({ agyHistoryMessages, agyBurst1, agyBurst2 }) => {
        window.__liveStreamTest!.emitTranscript({
          terminal: 't-agy',
          binding: {
            kind: 'file',
            engine: 'agy',
            sessionId: 'sess-agy',
            source: 'lock',
          },
          messages: [
            ...agyHistoryMessages,
            {
              id: 'a-u2',
              sessionId: 'sess-agy',
              role: 'user',
              text: 'Explain architecture',
              createdAt: '2026-12-18T12:02:00.000Z',
            },
            {
              id: 'a-burst-1',
              sessionId: 'sess-agy',
              role: 'assistant',
              text: agyBurst1,
              createdAt: '2026-12-18T12:02:02.000Z',
            },
            {
              id: 'a-u3',
              sessionId: 'sess-agy',
              role: 'user',
              text: 'Follow up question',
              createdAt: '2026-12-18T12:02:04.000Z',
            },
            {
              id: 'a-burst-2',
              sessionId: 'sess-agy',
              role: 'assistant',
              text: agyBurst2,
              createdAt: '2026-12-18T12:02:05.000Z',
            },
          ],
          hasEarlier: false,
          totalLines: 17,
        })
      },
      { agyHistoryMessages, agyBurst1, agyBurst2 },
    )
    await page.locator('[data-revealing="true"]').waitFor()
    const releasedImmediately = await page.evaluate(() => {
      const scroller = document.querySelector(
        'section[aria-label^="Transcript for"]',
      )
      const wrap = scroller?.parentElement
      if (!scroller || !wrap) return false
      scroller.dispatchEvent(
        new WheelEvent('wheel', {
          deltaY: -40,
          bubbles: true,
          cancelable: true,
        }),
      )
      const releasedOnWheel = wrap.getAttribute('data-following') === 'false'
      scroller.scrollTop = 0
      scroller.dispatchEvent(new Event('scroll'))
      return releasedOnWheel
    })
    expect(releasedImmediately).toBe(true)
    await page.waitForFunction((expectedLen) => {
      const text =
        document.querySelector(
          '[data-reading-id="a-burst-2"] [data-reading-text]',
        )?.textContent ?? ''
      return (
        !document.querySelector('[data-revealing="true"]') &&
        text.length >= expectedLen - 5
      )
    }, agyBurst2.trim().length)

    // 7. prefers-reduced-motion: reduce -> 0ms snap immediately on brand-new burst
    await page.getByRole('button', { name: 'Jump to bottom' }).click()
    await page.emulateMedia({ reducedMotion: 'reduce' })
    const agyBurst3 =
      'Reduced motion reply must appear in full at 0ms with zero reveal animation. '.repeat(
        14,
      )
    await page.evaluate(
      ({ agyHistoryMessages, agyBurst1, agyBurst2, agyBurst3 }) => {
        window.__liveStreamTest!.emitTranscript({
          terminal: 't-agy',
          binding: {
            kind: 'file',
            engine: 'agy',
            sessionId: 'sess-agy',
            source: 'lock',
          },
          messages: [
            ...agyHistoryMessages,
            {
              id: 'a-u2',
              sessionId: 'sess-agy',
              role: 'user',
              text: 'Explain architecture',
              createdAt: '2026-12-18T12:02:00.000Z',
            },
            {
              id: 'a-burst-1',
              sessionId: 'sess-agy',
              role: 'assistant',
              text: agyBurst1,
              createdAt: '2026-12-18T12:02:02.000Z',
            },
            {
              id: 'a-u3',
              sessionId: 'sess-agy',
              role: 'user',
              text: 'Follow up question',
              createdAt: '2026-12-18T12:02:04.000Z',
            },
            {
              id: 'a-burst-2',
              sessionId: 'sess-agy',
              role: 'assistant',
              text: agyBurst2,
              createdAt: '2026-12-18T12:02:05.000Z',
            },
            {
              id: 'a-u4',
              sessionId: 'sess-agy',
              role: 'user',
              text: 'Reduced motion check',
              createdAt: '2026-12-18T12:02:08.000Z',
            },
            {
              id: 'a-burst-3',
              sessionId: 'sess-agy',
              role: 'assistant',
              text: agyBurst3,
              createdAt: '2026-12-18T12:02:09.000Z',
            },
          ],
          hasEarlier: false,
          totalLines: 18,
        })
      },
      { agyHistoryMessages, agyBurst1, agyBurst2, agyBurst3 },
    )
    await page.waitForFunction((expectedLen) => {
      const text =
        document.querySelector(
          '[data-reading-id="a-burst-3"] [data-reading-text]',
        )?.textContent ?? ''
      return text.length >= expectedLen - 5
    }, agyBurst3.trim().length)
    expect(await page.locator('[data-revealing="true"]').count()).toBe(0)

    // 8. Cached A -> B -> A backgroundRefresh snaps at 0ms (no replay), AND rAF restarts cleanly
    //    when a new live preview chunk arrives in the exact same frame a prior chunk finishes!
    await page.emulateMedia({ reducedMotion: 'no-preference' })
    await page
      .getByRole('button', { name: /Claude Stream/ })
      .first()
      .click()
    await page.waitForFunction(() =>
      Boolean(document.querySelector('[data-reading-id="c-a3-tool"]')),
    )
    const bgReply =
      'Background turn finished while viewing another tab must appear at 0ms without replaying. '.repeat(
        6,
      )
    await page.evaluate(
      ({ earlierMsg, claudeHistoryMsg, bgReply }) => {
        window.__liveStreamTest!.emitTranscript({
          terminal: 't-claude',
          binding: {
            kind: 'file',
            engine: 'claude',
            sessionId: 'sess-claude',
            source: 'label',
          },
          messages: [
            earlierMsg,
            claudeHistoryMsg,
            {
              id: 'c-bg-u',
              sessionId: 'sess-claude',
              role: 'user',
              text: 'Background prompt',
              createdAt: '2026-12-18T12:03:00.000Z',
            },
            {
              id: 'c-bg-a',
              sessionId: 'sess-claude',
              role: 'assistant',
              text: bgReply,
              createdAt: '2026-12-18T12:03:02.000Z',
            },
          ],
          hasEarlier: false,
          totalLines: 26,
          backgroundRefresh: true,
        })
      },
      { earlierMsg, claudeHistoryMsg, bgReply },
    )
    await page.waitForFunction(
      (expectedLen) =>
        (document.querySelector(
          '[data-reading-id="c-bg-a"] [data-reading-text]',
        )?.textContent?.length ?? 0) >=
        expectedLen - 5,
      bgReply.trim().length,
    )
    expect(await page.locator('[data-revealing="true"]').count()).toBe(0)

    // Ensure bottom-follow is active on `t-claude` before testing rAF same-frame restart.
    const jumpBtn = page.getByRole('button', { name: 'Jump to bottom' })
    if (await jumpBtn.isVisible().catch(() => false)) {
      await jumpBtn.click()
    } else {
      await page.evaluate(() => {
        const scroller = document.querySelector(
          'section[aria-label^="Transcript for"]',
        )
        if (scroller) {
          scroller.scrollTop = scroller.scrollHeight
          scroller.dispatchEvent(new Event('scroll'))
        }
      })
    }

    // Same-frame done + new chunk rAF restart check: chunk1 finishes in 1 frame, chunk2 pushes
    // inside the very same rAF tick -> must NOT freeze!
    await page.evaluate(() => {
      const api = window.__liveStreamTest!
      const origRaf = window.requestAnimationFrame.bind(window)
      let injected = false
      window.requestAnimationFrame = (cb) =>
        origRaf((ts) => {
          cb(ts + 50)
          if (!injected) {
            injected = true
            api.emitLivePreview({
              terminal: 't-claude',
              engine: 'claude',
              text: 'Short burst followed immediately by a batched continuation chunk that must finish cleanly!',
              phase: 'streaming',
              baseTotalLines: 26,
              baseLastMessageId: 'c-bg-a',
              turn: 4,
              updatedAt: Date.now(),
            })
            window.requestAnimationFrame = origRaf
          }
        })
      api.emitLivePreview({
        terminal: 't-claude',
        engine: 'claude',
        text: 'Short burst',
        phase: 'streaming',
        baseTotalLines: 26,
        baseLastMessageId: 'c-bg-a',
        turn: 4,
        updatedAt: Date.now(),
      })
    })
    await page.waitForFunction(() =>
      document
        .querySelector('[data-live-preview="true"]')
        ?.textContent?.includes(
          'batched continuation chunk that must finish cleanly!',
        ),
    )

    // Pi live thinking -> thinking+prose -> committed Thought + seamless prose handoff:
    // Clear previous Claude preview first, then verify live ThinkingBlock expands & preserves open state across commit.
    await page.evaluate(() => {
      const api = window.__liveStreamTest!
      api.emitLivePreview({
        terminal: 't-claude',
        engine: 'claude',
        text: null,
        thinking: null,
        phase: 'settling',
        baseTotalLines: 26,
        baseLastMessageId: 'c-bg-a',
        turn: 4,
        updatedAt: Date.now(),
      })
      api.emitLivePreview({
        terminal: 't-claude',
        engine: 'pi',
        text: '',
        thinking: 'Step 1: checking primes 2, 3, 5, 7 for 97.',
        phase: 'streaming',
        baseTotalLines: 26,
        baseLastMessageId: 'c-bg-a',
        turn: 5,
        updatedAt: Date.now(),
      })
    })
    const liveTurn = page.locator('[data-live-preview="true"]')
    await liveTurn.waitFor()
    const liveThinking = liveTurn.locator('[data-thinking-active="true"]')
    await liveThinking.waitFor()
    // Expand the live ThinkingBlock and verify live reasoning text renders immediately.
    await liveThinking.getByRole('button').click()
    await liveThinking
      .getByText('Step 1: checking primes 2, 3, 5, 7 for 97.')
      .waitFor()

    // Now prose streams below thinking: ThinkingBlock becomes Thought (`active=false`) while prose streams.
    await page.evaluate(() => {
      window.__liveStreamTest!.emitLivePreview({
        terminal: 't-claude',
        engine: 'pi',
        text: '97 is prime because no prime up to 7 divides it.',
        thinking: 'Step 1: checking primes 2, 3, 5, 7 for 97.',
        phase: 'streaming',
        baseTotalLines: 26,
        baseLastMessageId: 'c-bg-a',
        turn: 5,
        updatedAt: Date.now(),
      })
    })
    await liveTurn.locator('[data-thinking-active="false"]').waitFor()
    await page.waitForFunction(() =>
      document
        .querySelector('[data-live-preview="true"]')
        ?.textContent?.includes(
          '97 is prime because no prime up to 7 divides it.',
        ),
    )

    // Commit pi message_end (thinking + text) and clear live preview: expanded Thought state must hand off cleanly.
    await page.evaluate(
      ({ earlierMsg, claudeHistoryMsg, bgReply }) => {
        const api = window.__liveStreamTest!
        api.emitTranscript({
          terminal: 't-claude',
          binding: {
            kind: 'file',
            engine: 'pi',
            sessionId: 'sess-claude',
            source: 'label',
          },
          messages: [
            earlierMsg,
            claudeHistoryMsg,
            {
              id: 'c-bg-u',
              sessionId: 'sess-claude',
              role: 'user',
              text: 'Background prompt',
              createdAt: '2026-12-18T12:03:00.000Z',
            },
            {
              id: 'c-bg-a',
              sessionId: 'sess-claude',
              role: 'assistant',
              text: bgReply,
              createdAt: '2026-12-18T12:03:02.000Z',
            },
            {
              id: 'pi-u',
              sessionId: 'sess-claude',
              role: 'user',
              text: 'Why is 97 prime?',
              createdAt: '2026-12-18T12:03:50.000Z',
            },
            {
              id: 'pi-final-a',
              sessionId: 'sess-claude',
              role: 'assistant',
              text: '97 is prime because no prime up to 7 divides it. Verified completely.',
              blocks: [
                {
                  type: 'thinking',
                  text: 'Step 1: checking primes 2, 3, 5, 7 for 97.',
                },
                {
                  type: 'text',
                  text: '97 is prime because no prime up to 7 divides it. Verified completely.',
                },
              ],
              createdAt: '2026-12-18T12:04:00.000Z',
            },
          ],
          hasEarlier: false,
          totalLines: 27,
        })
        api.emitLivePreview({
          terminal: 't-claude',
          engine: 'pi',
          text: null,
          thinking: null,
          phase: 'settling',
          baseTotalLines: 27,
          baseLastMessageId: 'pi-final-a',
          turn: 5,
          updatedAt: Date.now(),
        })
      },
      { earlierMsg, claudeHistoryMsg, bgReply },
    )
    await liveTurn.waitFor({ state: 'hidden' })
    const committedThoughtBtn = page
      .locator(
        '[data-reading-id="pi-final-a"] [data-thinking-session="sess-claude"] button',
      )
      .first()
    await committedThoughtBtn.waitFor()
    expect(await committedThoughtBtn.getAttribute('aria-expanded')).toBe('true')
    await page.waitForFunction(() =>
      document
        .querySelector('[data-reading-id="pi-final-a"]')
        ?.textContent?.includes('Verified completely.'),
    )

    // 7. Hidden thinking label ("Thinking...") entering settling without prose must not leave a dangling empty header.
    await page.evaluate(() => {
      window.__liveStreamTest!.emitLivePreview({
        terminal: 't-claude',
        engine: 'pi',
        text: '',
        thinking: 'Thinking...',
        phase: 'settling',
        baseTotalLines: 27,
        baseLastMessageId: 'pi-final-a',
        turn: 6,
        updatedAt: Date.now(),
      })
    })
    await page.waitForTimeout(80)
    expect(await page.locator('[data-live-preview="true"]').count()).toBe(0)

    // 8. R1 regressions:
    //    (a) Herdr multi-step turn with completed tool (rollup: false -> true) auto-collapses when final answer lands,
    //        and re-expanding the settled step block NEVER replays `data-live-enter="true"` on remounted tools.
    //    (b) Live Bash drawer allows 260px height, dynamic rail growth triggers top mask, and clicking a tool unlocks full height.
    //    (c) Expanded & focused live ThinkingBlock hands off open state AND focus to committed ActivityStepBlock.
    //    (d) Smooth follow in Conversation survives -1px subpixel jitter while keeping `data-following="true"`.
    const baseMsgs = [
      earlierMsg,
      claudeHistoryMsg,
      {
        id: 'c-r1-u1',
        sessionId: 'sess-claude',
        role: 'user' as const,
        text: 'Run R1 step checks',
        createdAt: '2026-12-18T12:05:00.000Z',
      },
    ]

    // 8a. Step 1: tool already done (answerBlocks empty -> live=false, rollup=false, open=true)
    await page.evaluate((msgs) => {
      window.__liveStreamTest!.emitTranscript({
        terminal: 't-claude',
        binding: {
          kind: 'file',
          engine: 'claude',
          sessionId: 'sess-claude',
          source: 'label',
        },
        messages: [
          ...msgs,
          {
            id: 'c-r1-step1',
            sessionId: 'sess-claude',
            role: 'assistant',
            text: '',
            tools: [
              {
                id: 'r1-tool-1',
                name: 'read',
                input: { path: 'src/a.ts' },
                output: 'export const a = 1',
                status: 'done',
              },
            ],
            blocks: [{ type: 'tool', id: 'r1-tool-1' }],
            createdAt: '2026-12-18T12:05:01.000Z',
          },
        ],
        hasEarlier: false,
        totalLines: 29,
      })
    }, baseMsgs)
    const r1Turn = page.locator('[data-reading-id="c-r1-step1"]')
    const r1StepBtn = r1Turn.locator('[data-step-block="true"] > button')
    await r1StepBtn.waitFor()
    expect(await r1StepBtn.getAttribute('aria-expanded')).toBe('true')

    // Step 2: final answer lands on same merged `first.id` (rollup: false -> true) -> MUST auto-collapse!
    await page.evaluate((msgs) => {
      window.__liveStreamTest!.emitTranscript({
        terminal: 't-claude',
        binding: {
          kind: 'file',
          engine: 'claude',
          sessionId: 'sess-claude',
          source: 'label',
        },
        messages: [
          ...msgs,
          {
            id: 'c-r1-step1',
            sessionId: 'sess-claude',
            role: 'assistant',
            text: '',
            tools: [
              {
                id: 'r1-tool-1',
                name: 'read',
                input: { path: 'src/a.ts' },
                output: 'export const a = 1',
                status: 'done',
              },
            ],
            blocks: [{ type: 'tool', id: 'r1-tool-1' }],
            createdAt: '2026-12-18T12:05:01.000Z',
          },
          {
            id: 'c-r1-step2',
            sessionId: 'sess-claude',
            role: 'assistant',
            text: 'R1 final answer landed cleanly.',
            blocks: [{ type: 'text', text: 'R1 final answer landed cleanly.' }],
            createdAt: '2026-12-18T12:05:04.000Z',
          },
        ],
        hasEarlier: false,
        totalLines: 30,
      })
    }, baseMsgs)
    await page.waitForFunction(() => {
      const btn = document.querySelector(
        '[data-reading-id="c-r1-step1"] [data-turn-rollup="true"] > button',
      )
      return btn?.getAttribute('aria-expanded') === 'false'
    })
    // Wait for collapse unmount, then re-expand and verify zero `data-live-enter="true"` replay!
    await page.waitForFunction(
      () =>
        !document.querySelector(
          '[data-reading-id="c-r1-step1"] [data-tool-name="read"]',
        ),
    )
    await r1StepBtn.click()
    await r1Turn.locator('[data-tool-name="read"]').waitFor()
    expect(await r1Turn.locator('[data-live-enter="true"]').count()).toBe(0)

    // Codex P2 regression: expanding the ActivityStepBlock + ToolCard on the trailing assistant turn
    // and then appending a new user message MUST preserve DOM identity, expanded state, and focus!
    const r1ToolBtn = r1Turn.locator('[data-tool-name="read"] > button')
    await r1ToolBtn.click()
    await r1ToolBtn.focus()
    expect(await r1ToolBtn.getAttribute('aria-expanded')).toBe('true')
    await page.evaluate(() => {
      const node = document.querySelector('[data-reading-id="c-r1-step1"]')
      ;(window as unknown as { __r1PrevTail?: Element | null }).__r1PrevTail =
        node
    })
    await page.evaluate((msgs) => {
      window.__liveStreamTest!.emitTranscript({
        terminal: 't-claude',
        binding: {
          kind: 'file',
          engine: 'claude',
          sessionId: 'sess-claude',
          source: 'label',
        },
        messages: [
          ...msgs,
          {
            id: 'c-r1-step1',
            sessionId: 'sess-claude',
            role: 'assistant',
            text: '',
            tools: [
              {
                id: 'r1-tool-1',
                name: 'read',
                input: { path: 'src/a.ts' },
                output: 'export const a = 1',
                status: 'done',
              },
            ],
            blocks: [{ type: 'tool', id: 'r1-tool-1' }],
            createdAt: '2026-12-18T12:05:01.000Z',
          },
          {
            id: 'c-r1-step2',
            sessionId: 'sess-claude',
            role: 'assistant',
            text: 'R1 final answer landed cleanly.',
            blocks: [{ type: 'text', text: 'R1 final answer landed cleanly.' }],
            createdAt: '2026-12-18T12:05:04.000Z',
          },
          {
            id: 'c-r1-followup-u',
            sessionId: 'sess-claude',
            role: 'user',
            text: 'Follow-up after inspecting expanded tool',
            createdAt: '2026-12-18T12:05:06.000Z',
          },
        ],
        hasEarlier: false,
        totalLines: 31,
      })
    }, baseMsgs)
    await page.locator('[data-reading-id="c-r1-followup-u"]').waitFor()
    const preserved = await page.evaluate(() => {
      const node = document.querySelector('[data-reading-id="c-r1-step1"]')
      const prev = (window as unknown as { __r1PrevTail?: Element | null })
        .__r1PrevTail
      const stepBtn = node?.querySelector('[data-turn-rollup="true"] > button')
      const toolBtn = node?.querySelector('[data-tool-name="read"] > button')
      return {
        sameNode: Boolean(node && node === prev),
        stepExpanded: stepBtn?.getAttribute('aria-expanded'),
        toolExpanded: toolBtn?.getAttribute('aria-expanded'),
        toolFocused: Boolean(toolBtn && document.activeElement === toolBtn),
      }
    })
    expect(preserved).toEqual({
      sameNode: true,
      stepExpanded: 'true',
      toolExpanded: 'true',
      toolFocused: true,
    })

    // 8b. Live Bash drawer (260px max-height) + ResizeObserver dynamic mask + tool click unlocks full height
    await page.evaluate((msgs) => {
      window.__liveStreamTest!.emitTranscript({
        terminal: 't-claude',
        binding: {
          kind: 'file',
          engine: 'claude',
          sessionId: 'sess-claude',
          source: 'label',
        },
        messages: [
          ...msgs,
          {
            id: 'c-r1-live-bash',
            sessionId: 'sess-claude',
            role: 'assistant',
            text: '',
            thinking: 'Long reasoning line\n'.repeat(12),
            tools: [
              {
                id: 'r1-bash-live',
                name: 'bash',
                input: { command: 'bun test' },
                output:
                  'PASS line 1\nPASS line 2\nPASS line 3\nPASS line 4\nPASS line 5',
                status: 'running',
              },
            ],
            blocks: [
              { type: 'thinking', text: 'Long reasoning line\n'.repeat(12) },
              { type: 'tool', id: 'r1-bash-live' },
            ],
            createdAt: '2026-12-18T12:05:10.000Z',
          },
        ],
        hasEarlier: false,
        totalLines: 31,
      })
    }, baseMsgs)
    const bashWin = page.locator(
      '[data-reading-id="c-r1-live-bash"] .vela-step-live-window',
    )
    await bashWin.waitFor()
    await page.waitForFunction(
      () =>
        document
          .querySelector(
            '[data-reading-id="c-r1-live-bash"] .vela-step-live-window',
          )
          ?.getAttribute('data-masked') === 'true',
    )
    const bashWinMaxH = await bashWin.evaluate(
      (el) => getComputedStyle(el).maxHeight,
    )
    expect(bashWinMaxH).toBe('260px')
    // Clicking the tool row inside the masked rail immediately unlocks full height (`data-full="true"`).
    await page
      .locator(
        '[data-reading-id="c-r1-live-bash"] [data-tool-name="bash"] > button',
      )
      .click()
    await page.waitForFunction(
      () =>
        document
          .querySelector(
            '[data-reading-id="c-r1-live-bash"] .vela-step-live-window',
          )
          ?.getAttribute('data-full') === 'true',
    )

    // 8c. Expanded & focused live ThinkingBlock hands off open state AND focus to committed ActivityStepBlock.
    await page.evaluate(() => {
      window.__liveStreamTest!.emitLivePreview({
        terminal: 't-claude',
        engine: 'pi',
        text: '',
        thinking: 'Checking tool handoff and focus transfer.',
        phase: 'streaming',
        baseTotalLines: 31,
        baseLastMessageId: 'c-r1-live-bash',
        turn: 7,
        updatedAt: Date.now(),
      })
    })
    const handoffThinkingBtn = page
      .locator(
        '[data-live-preview="true"] [data-thinking-active="true"] button',
      )
      .first()
    await handoffThinkingBtn.waitFor()
    await handoffThinkingBtn.click()
    await handoffThinkingBtn.focus()
    expect(await handoffThinkingBtn.getAttribute('aria-expanded')).toBe('true')

    await page.evaluate((msgs) => {
      const api = window.__liveStreamTest!
      api.emitTranscript({
        terminal: 't-claude',
        binding: {
          kind: 'file',
          engine: 'pi',
          sessionId: 'sess-claude',
          source: 'label',
        },
        messages: [
          ...msgs,
          {
            id: 'c-r1-handoff-u',
            sessionId: 'sess-claude',
            role: 'user',
            text: 'Check handoff into step block',
            createdAt: '2026-12-18T12:05:20.000Z',
          },
          {
            id: 'c-r1-handoff-a',
            sessionId: 'sess-claude',
            role: 'assistant',
            text: 'Committed answer with thinking and tool.',
            thinking: 'Checking tool handoff and focus transfer.',
            tools: [
              {
                id: 'r1-handoff-tool',
                name: 'read',
                input: { path: 'src/b.ts' },
                output: 'ok',
                status: 'done',
              },
            ],
            blocks: [
              {
                type: 'thinking',
                text: 'Checking tool handoff and focus transfer.',
              },
              { type: 'tool', id: 'r1-handoff-tool' },
              {
                type: 'text',
                text: 'Committed answer with thinking and tool.',
              },
            ],
            createdAt: '2026-12-18T12:05:22.000Z',
          },
        ],
        hasEarlier: false,
        totalLines: 33,
      })
      api.emitLivePreview({
        terminal: 't-claude',
        engine: 'pi',
        text: null,
        thinking: null,
        phase: 'settling',
        baseTotalLines: 33,
        baseLastMessageId: 'c-r1-handoff-a',
        turn: 7,
        updatedAt: Date.now(),
      })
    }, baseMsgs)
    await page
      .locator('[data-live-preview="true"]')
      .waitFor({ state: 'hidden' })
    const handoffStepBtn = page
      .locator(
        '[data-reading-id="c-r1-handoff-a"] [data-turn-rollup="true"] > button',
      )
      .first()
    await handoffStepBtn.waitFor()
    expect(await handoffStepBtn.getAttribute('aria-expanded')).toBe('true')
    const focusedOnStepBtn = await handoffStepBtn.evaluate(
      (btn) => document.activeElement === btn,
    )
    expect(focusedOnStepBtn).toBe(true)

    // 8d. Smooth follow survives -1px subpixel jitter & downward scroll while `smoothRaf` is active (`distanceFromBottom > 4`).
    const paddedMsgs = Array.from({ length: 14 }, (_, i) => ({
      id: `c-r1-pad-${i}`,
      sessionId: 'sess-claude',
      role: (i % 2 === 0 ? 'user' : 'assistant') as 'user' | 'assistant',
      text: `Padding message ${i + 1} so transcript overflows viewport height cleanly for smooth-follow verification.`,
      createdAt: `2026-12-18T12:06:${String(i).padStart(2, '0')}.000Z`,
    }))
    await page.evaluate((msgs) => {
      window.__liveStreamTest!.emitTranscript({
        terminal: 't-claude',
        binding: {
          kind: 'file',
          engine: 'claude',
          sessionId: 'sess-claude',
          source: 'label',
        },
        messages: msgs,
        hasEarlier: false,
        totalLines: 50,
        backgroundRefresh: true,
      })
    }, paddedMsgs)
    await page.waitForFunction(() => {
      const scroller = document.querySelector<HTMLElement>(
        'section[aria-label^="Transcript for"]',
      )
      return Boolean(
        scroller && scroller.scrollHeight > scroller.clientHeight + 50,
      )
    })
    const jitterState = await page.evaluate(async () => {
      const scroller = document.querySelector<HTMLElement>(
        'section[aria-label^="Transcript for"]',
      )!
      const wrap = scroller.parentElement!
      scroller.scrollTop = scroller.scrollHeight
      scroller.dispatchEvent(new Event('scroll'))
      await new Promise<void>((r) => requestAnimationFrame(() => r()))

      // Emit a 2-line streaming preview (height delta ~50px -> starts `smoothRaf`, leaving `distanceFromBottom > 4`).
      window.__liveStreamTest!.emitLivePreview({
        terminal: 't-claude',
        engine: 'claude',
        text: 'First line of smooth follow check that starts rAF easing.\n\nSecond paragraph adding height.',
        phase: 'streaming',
        baseTotalLines: 50,
        baseLastMessageId: 'c-r1-pad-13',
        turn: 8,
        updatedAt: Date.now(),
      })
      // Wait 1 microtask/frame for React commit + MutationObserver -> `startSmoothFollow()`
      await new Promise<void>((r) => setTimeout(r, 8))
      const gapBeforeJitter =
        scroller.scrollHeight - scroller.clientHeight - scroller.scrollTop
      // Simulate a -1px subpixel rounding jitter AND a +2px downward nudge while smoothRaf is active.
      scroller.scrollTop = Math.max(0, scroller.scrollTop - 1)
      scroller.dispatchEvent(new Event('scroll'))
      const afterJitter = wrap.getAttribute('data-following')
      scroller.scrollTop = scroller.scrollTop + 2
      scroller.dispatchEvent(new Event('scroll'))
      const afterDown = wrap.getAttribute('data-following')

      // Wait for smoothRaf to settle at bottom cleanly.
      await new Promise<void>((r) => setTimeout(r, 200))
      const finalGap =
        scroller.scrollHeight - scroller.clientHeight - scroller.scrollTop
      window.__liveStreamTest!.emitLivePreview({
        terminal: 't-claude',
        engine: 'claude',
        text: null,
        phase: 'settling',
        baseTotalLines: 50,
        baseLastMessageId: 'c-r1-pad-13',
        turn: 8,
        updatedAt: Date.now(),
      })
      return { gapBeforeJitter, afterJitter, afterDown, finalGap }
    })
    expect(jitterState.afterJitter, JSON.stringify(jitterState)).toBe('true')
    expect(jitterState.afterDown, JSON.stringify(jitterState)).toBe('true')
    expect(
      jitterState.finalGap,
      JSON.stringify(jitterState),
    ).toBeLessThanOrEqual(4)

    // 8e. Continuous rapid streaming growth does not lag > 4px behind the bottom fold.
    const sustainedResult = await page.evaluate(async () => {
      const scroller = document.querySelector<HTMLElement>(
        'section[aria-label^="Transcript for"]',
      )!
      scroller.scrollTop = scroller.scrollHeight
      scroller.dispatchEvent(new Event('scroll'))
      await new Promise<void>((r) => requestAnimationFrame(() => r()))

      let text = 'Rapid line 1.'
      let firstNearBottomHeight: number | null = null
      let lastNearBottomHeight: number | null = null
      for (let i = 2; i <= 14; i++) {
        text += `\n\nRapid paragraph ${i} adding sustained height.`
        window.__liveStreamTest!.emitLivePreview({
          terminal: 't-claude',
          engine: 'claude',
          text,
          phase: 'streaming',
          baseTotalLines: 50,
          baseLastMessageId: 'c-r1-pad-13',
          turn: 9,
          updatedAt: Date.now(),
        })
        await new Promise<void>((r) => setTimeout(r, 24))
        const distance =
          scroller.scrollHeight - scroller.clientHeight - scroller.scrollTop
        if (distance <= 4) {
          if (firstNearBottomHeight === null) {
            firstNearBottomHeight = scroller.scrollHeight
          }
          lastNearBottomHeight = scroller.scrollHeight
        }
      }
      window.__liveStreamTest!.emitLivePreview({
        terminal: 't-claude',
        engine: 'claude',
        text: null,
        phase: 'settling',
        baseTotalLines: 50,
        baseLastMessageId: 'c-r1-pad-13',
        turn: 9,
        updatedAt: Date.now(),
      })
      return {
        firstNearBottomHeight,
        lastNearBottomHeight,
        growthWhileNearBottom:
          firstNearBottomHeight !== null && lastNearBottomHeight !== null
            ? lastNearBottomHeight - firstNearBottomHeight
            : 0,
      }
    })
    expect(
      sustainedResult.growthWhileNearBottom,
      JSON.stringify(sustainedResult),
    ).toBeGreaterThanOrEqual(32)

    // 9. Slice A2 live Electron checks:
    //    (a) 300ms 0->1 ink fade timing + cubic-bezier(0.23, 1, 0.32, 1) and reduced-motion instant snap.
    const inkStyle = await page.evaluate(() => {
      const span = document.createElement('span')
      span.className = 'vela-ink-chunk'
      document.body.appendChild(span)
      const cs = getComputedStyle(span)
      const out = {
        name: cs.animationName,
        duration: cs.animationDuration,
        timing: cs.animationTimingFunction,
      }
      span.remove()
      return out
    })
    expect(inkStyle).toEqual({
      name: 'vela-ink-in',
      duration: '0.3s',
      timing: 'cubic-bezier(0.23, 1, 0.32, 1)',
    })

    //    (b) JumpToBottom unseen count badge & working live dot while scrolled up (!following),
    //        clearing cleanly on jump-to-bottom.
    await page.evaluate(() => {
      const scroller = document.querySelector<HTMLElement>(
        'section[aria-label^="Transcript for"]',
      )!
      scroller.scrollTop = 0
      scroller.dispatchEvent(new Event('scroll'))
      window.__liveStreamTest!.emitTerminalPatch('t-claude', {
        status: { state: 'working', app: 'claude-code' },
      })
    })
    const jumpLiveDot = page.locator('[data-jump-live-dot="true"]')
    await jumpLiveDot.waitFor()
    await page.evaluate((msgs) => {
      window.__liveStreamTest!.emitTranscript({
        terminal: 't-claude',
        binding: {
          kind: 'file',
          engine: 'claude',
          sessionId: 'sess-claude',
          source: 'label',
        },
        messages: [
          ...msgs,
          {
            id: 'c-a2-unseen-1',
            sessionId: 'sess-claude',
            role: 'assistant',
            text: 'First unseen arrival while reading older messages.',
            createdAt: '2026-12-18T12:07:01.000Z',
          },
          {
            id: 'c-a2-unseen-2',
            sessionId: 'sess-claude',
            role: 'assistant',
            text: 'Second unseen arrival while still scrolled up.',
            createdAt: '2026-12-18T12:07:02.000Z',
          },
        ],
        hasEarlier: false,
        totalLines: 52,
      })
    }, paddedMsgs)
    const jumpBadge = page.locator('[data-jump-badge="true"]')
    await jumpBadge.waitFor()
    expect(await jumpBadge.textContent()).toBe('2')
    expect(
      await jumpBadge.evaluate((el) => getComputedStyle(el).fontVariantNumeric),
    ).toContain('tabular-nums')
    await page.getByRole('button', { name: 'Jump to bottom' }).click()
    await jumpBadge.waitFor({ state: 'detached' })
    await page.evaluate(() => {
      window.__liveStreamTest!.emitTerminalPatch('t-claude', {
        status: { state: 'idle', app: 'claude-code' },
      })
    })

    //    (c) Streaming height floor holds height without upward bounce when a multi-step
    //        thinking/tool turn collapses on final answer, then releases over 200ms ease-out.
    const floorMsgs = [
      ...paddedMsgs,
      {
        id: 'c-a2-floor-u',
        sessionId: 'sess-claude',
        role: 'user' as const,
        text: 'Inspect floor non-bounce',
        createdAt: '2026-12-18T12:08:00.000Z',
      },
      {
        id: 'c-a2-floor-step',
        sessionId: 'sess-claude',
        role: 'assistant' as const,
        text: '',
        thinking: 'Detailed reasoning line.\n'.repeat(10),
        tools: [
          {
            id: 'floor-tool-1',
            name: 'read',
            input: { path: 'src/floor.ts' },
            output: 'export const ok = true',
            status: 'done' as const,
          },
          {
            id: 'floor-tool-2',
            name: 'bash',
            input: { command: 'bun test' },
            output: 'all passed',
            status: 'done' as const,
          },
        ],
        blocks: [
          {
            type: 'thinking' as const,
            text: 'Detailed reasoning line.\n'.repeat(10),
          },
          { type: 'tool' as const, id: 'floor-tool-1' },
          { type: 'tool' as const, id: 'floor-tool-2' },
        ],
        createdAt: '2026-12-18T12:08:01.000Z',
      },
    ]
    await page.evaluate((msgs) => {
      window.__liveStreamTest!.emitTranscript({
        terminal: 't-claude',
        binding: {
          kind: 'file',
          engine: 'claude',
          sessionId: 'sess-claude',
          source: 'label',
        },
        messages: msgs,
        hasEarlier: false,
        totalLines: 54,
      })
    }, floorMsgs)
    await page.locator('[data-reading-id="c-a2-floor-step"]').waitFor()
    const floorCheck = await page.evaluate(async (msgs) => {
      const scroller = document.querySelector<HTMLElement>(
        'section[aria-label^="Transcript for"]',
      )!
      scroller.scrollTop = scroller.scrollHeight
      scroller.dispatchEvent(new Event('scroll'))
      await new Promise<void>((r) => requestAnimationFrame(() => r()))

      // Emit final answer merging into c-a2-floor-step: ActivityStepBlock collapses while
      // the answer reveals over 700ms -> height floor must engage and release cleanly after settle.
      window.__liveStreamTest!.emitTranscript({
        terminal: 't-claude',
        binding: {
          kind: 'file',
          engine: 'claude',
          sessionId: 'sess-claude',
          source: 'label',
        },
        messages: [
          ...msgs,
          {
            id: 'c-a2-floor-ans',
            sessionId: 'sess-claude',
            role: 'assistant',
            text: 'Short final answer after collapsing the multi-step reasoning block cleanly.',
            blocks: [
              {
                type: 'text',
                text: 'Short final answer after collapsing the multi-step reasoning block cleanly.',
              },
            ],
            createdAt: '2026-12-18T12:08:03.000Z',
          },
        ],
        hasEarlier: false,
        totalLines: 55,
      })

      let sawHolding = false
      let sawReleasing = false
      let minFloorHeight = Number.POSITIVE_INFINITY
      const start = performance.now()
      while (performance.now() - start < 1400) {
        const host = document
          .querySelector<HTMLElement>('[data-reading-id="c-a2-floor-step"]')
          ?.closest<HTMLElement>('[data-transcript-item="true"]')
        const state = host?.dataset.heightFloor
        if (state === 'holding') {
          sawHolding = true
          minFloorHeight = Math.min(
            minFloorHeight,
            parseFloat(
              host?.style.getPropertyValue('--vela-floor-height') || '0',
            ),
          )
        }
        if (state === 'releasing') sawReleasing = true
        if (
          sawHolding &&
          !state &&
          !document.querySelector('[data-revealing="true"]')
        ) {
          break
        }
        await new Promise<void>((r) => requestAnimationFrame(() => r()))
      }
      const finalHost = document
        .querySelector<HTMLElement>('[data-reading-id="c-a2-floor-step"]')
        ?.closest<HTMLElement>('[data-transcript-item="true"]')
      return {
        sawHolding,
        sawReleasing,
        minFloorHeight,
        finalFloorAttr: finalHost?.dataset.heightFloor ?? null,
      }
    }, floorMsgs)
    expect(floorCheck.sawHolding, JSON.stringify(floorCheck)).toBe(true)
    expect(
      floorCheck.minFloorHeight,
      JSON.stringify(floorCheck),
    ).toBeGreaterThan(40)
    expect(floorCheck.finalFloorAttr, JSON.stringify(floorCheck)).toBeNull()

    //    (d) Disclosure cursor-lock: clicking the historical step header near the bottom
    //        keeps its viewport `top` anchored across the 200ms expand transition (no jump!).
    const cursorLockDrift = await page.evaluate(async () => {
      const scroller = document.querySelector<HTMLElement>(
        'section[aria-label^="Transcript for"]',
      )!
      scroller.scrollTop = scroller.scrollHeight
      scroller.dispatchEvent(new Event('scroll'))
      await new Promise<void>((r) => requestAnimationFrame(() => r()))
      const btn = document.querySelector<HTMLButtonElement>(
        '[data-reading-id="c-a2-floor-step"] [data-step-block="true"] > button',
      )!
      const beforeTop = btn.getBoundingClientRect().top
      btn.click()
      let maxDrift = 0
      const start = performance.now()
      while (performance.now() - start < 260) {
        const drift = Math.abs(btn.getBoundingClientRect().top - beforeTop)
        if (drift > maxDrift) maxDrift = drift
        await new Promise<void>((r) => requestAnimationFrame(() => r()))
      }
      return {
        expanded: btn.getAttribute('aria-expanded'),
        maxDrift,
      }
    })
    expect(cursorLockDrift.expanded).toBe('true')
    expect(
      cursorLockDrift.maxDrift,
      JSON.stringify(cursorLockDrift),
    ).toBeLessThanOrEqual(2)

    //    (e) Round 2 regressions:
    //        (i) Returning to a scrolled-up (!following) terminal must NOT count existing history as unseen.
    await page.evaluate(() => {
      const scroller = document.querySelector<HTMLElement>(
        'section[aria-label^="Transcript for"]',
      )!
      scroller.scrollTop = 0
      scroller.dispatchEvent(new Event('scroll'))
    })
    await page.getByRole('button', { name: 'Jump to bottom' }).waitFor()
    // Switch away to Agy Burst and return to scrolled-up Claude Stream -> 0 unseen badge!
    await page
      .getByRole('button', { name: /Agy Burst/ })
      .first()
      .click()
    await page.waitForFunction(() =>
      Boolean(document.querySelector('[data-reading-id="a-hist-a1"]')),
    )
    await page
      .getByRole('button', { name: /Claude Stream/ })
      .first()
      .click()
    await page.getByRole('button', { name: 'Jump to bottom' }).waitFor()
    expect(await page.locator('[data-jump-badge="true"]').count()).toBe(0)

    //        (ii) Attribute-only `data-revealing` removal on leaf completion reconciles `streaming`
    //             and clears `data-height-floor` even without a concurrent childList mutation.
    await page.getByRole('button', { name: 'Jump to bottom' }).click()
    await page.evaluate((msgs) => {
      window.__liveStreamTest!.emitTranscript({
        terminal: 't-claude',
        binding: {
          kind: 'file',
          engine: 'claude',
          sessionId: 'sess-claude',
          source: 'label',
        },
        messages: [
          ...msgs,
          {
            id: 'c-a2-attr-u',
            sessionId: 'sess-claude',
            role: 'user',
            text: 'Attribute-only reveal completion check',
            createdAt: '2026-12-18T12:08:10.000Z',
          },
          {
            id: 'c-a2-attr-only',
            sessionId: 'sess-claude',
            role: 'assistant',
            text: 'Leaf reveal completion without createdAt timestamp still reconciles streaming observer cleanly.',
            createdAt: '',
          },
        ],
        hasEarlier: false,
        totalLines: 56,
      })
    }, floorMsgs)
    await page.waitForFunction(() => {
      const row = document.querySelector('[data-reading-id="c-a2-attr-only"]')
      const host = row?.closest<HTMLElement>('[data-transcript-item="true"]')
      return (
        Boolean(row?.textContent?.includes('reconciles streaming observer')) &&
        !document.querySelector('[data-revealing="true"]') &&
        !host?.dataset.heightFloor
      )
    })
  } finally {
    await page.emulateMedia({ reducedMotion: 'no-preference' })
  }
}
