import { expect } from 'bun:test'
import type { Page } from 'playwright'
import { styles as sessionStyles } from '../src/renderer/session/session-view-styles.ts'
import type {
  DesktopBridge,
  Message,
  Project,
  Session,
  SettingsState,
} from '../src/shared/bridge.ts'
import type {
  HerdrAttachOptions,
  HerdrBridge,
  HerdrRunInput,
  HerdrSnapshot,
  HerdrTerminal,
  HerdrTranscriptState,
} from '../src/shared/herdr.ts'

declare global {
  interface Window {
    __motionResizeTest?: {
      attachCalls: HerdrAttachOptions[]
      resizeCalls: Array<{ terminal: string; cols: number; rows: number }>
      runCalls: HerdrRunInput[]
      killCalls: string[]
      emitTerminalPatch(address: string, patch: Partial<HerdrTerminal>): void
      emitConnectionState(connection: HerdrSnapshot['connection']): void
      resolveDeferredTranscript(): void
    }
  }
}

async function settleFrames(page: Page) {
  await page.evaluate(
    () =>
      new Promise<void>((resolve) =>
        requestAnimationFrame(() =>
          requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
        ),
      ),
  )
}

/**
 * End-to-end Playwright verification for 4A (Print & Signal 6-state StatusMark),
 * 6A (unrestricted right drawer drag + persistence + Maximize/Restore + unfocused
 * TerminalPane horizontal scroll + ⌘J Space Terminals drawer with sub-tabs and `+` shell),
 * and 7A (left Sidebar 60fps drag-to-resize + 240px default + double-click reset + persistence).
 */
export async function verifyMotionAndResize(
  page: Page,
  initialSettings: SettingsState,
  openRenderer: () => Promise<void>,
) {
  const mod = process.platform === 'darwin' ? 'Meta' : 'Control'
  const now = Date.UTC(2026, 11, 18, 12, 0, 0)

  const project: Project = {
    id: 'proj-mr',
    channel: 'local',
    name: 'CraftProj',
    cwd: '/fixture/vela',
    hubSessionId: 'hub-mr',
  }
  const sessions: Session[] = [
    {
      channel: 'local',
      sessionId: 'hub-mr',
      chatId: project.id,
      chatKind: 'direct',
      projectId: project.id,
      isHub: true,
      task: '',
      state: 'done',
      hasActivity: true,
      requester: { id: 'local-user', name: 'You' },
      updatedAt: '2026-12-18T11:55:00.000Z',
    },
    {
      channel: 'local',
      sessionId: 'thread-running',
      chatId: project.id,
      chatKind: 'direct',
      projectId: project.id,
      task: 'Run build checks',
      state: 'running',
      requester: { id: 'local-user', name: 'You' },
      updatedAt: '2026-12-18T11:58:00.000Z',
    },
    {
      channel: 'local',
      sessionId: 'thread-waiting',
      chatId: project.id,
      chatKind: 'direct',
      projectId: project.id,
      task: 'Confirm deploy',
      state: 'waiting',
      waitingReason: 'Approve deployment?',
      requester: { id: 'local-user', name: 'You' },
      updatedAt: '2026-12-18T11:59:00.000Z',
    },
  ]

  const baseTerminal = (
    address: string,
    overrides: Partial<HerdrTerminal>,
  ): HerdrTerminal => ({
    address,
    machine: null,
    engine: 'agy',
    name: null,
    title: '',
    labels: {},
    argv: ['agy'],
    cwd: '/fixture/vela',
    state: 'live',
    created_ms: now - 300_000,
    finished_ms: null,
    pid: 2100,
    parent: null,
    cols: 140,
    rows: 40,
    keep: true,
    reason: null,
    exit_code: null,
    signal: null,
    turn: 2,
    reported: true,
    status: { state: 'working', app: 'agy', title: 'Antigravity CLI · Polish' },
    status_ms: now - 15_000,
    records: {},
    foreground: null,
    first_message: null,
    template: null,
    identity: `id-${address}`,
    ...overrides,
  })

  const initialHerdr: HerdrSnapshot = {
    connection: 'connected',
    socketPath: '/tmp/herdr-mr.sock',
    version: '0.1.23',
    coreName: 'default',
    features: ['automatic_input'],
    herdrAppAvailable: true,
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
            name: 'vela-app',
            folder: '/fixture/vela',
            tabs: [{ id: 'tab-1', name: '1', terminals: ['t1'] }],
          },
        ],
      },
    },
    terminals: [
      baseTerminal('t1', {
        title: 'Polish motion and resize',
        engine: 'agy',
        status: {
          state: 'working',
          app: 'agy',
          title: 'Antigravity CLI · Polish',
        },
      }),
      baseTerminal('t31', {
        engine: null,
        status: null,
        title: '',
        argv: ['node', '/usr/local/bin/nr', 'dev'],
        foreground: {
          pid: 3100,
          name: 'node',
          argv: ['node', '/usr/local/bin/nr', 'dev'],
          cwd: '/fixture/vela',
        },
        cols: 120,
        rows: 36,
      }),
      baseTerminal('t30', {
        engine: null,
        status: null,
        title: '',
        argv: ['/bin/zsh', '-l'],
        foreground: {
          pid: 3000,
          name: 'zsh',
          argv: ['-zsh'],
          cwd: '/fixture/vela',
        },
        cols: 120,
        rows: 36,
      }),
    ],
  }

  const script = await page.addInitScript(
    ({ baseSettings, proj, sessionList, herdrSeed }) => {
      const settings: SettingsState = { ...baseSettings }
      let herdrState: HerdrSnapshot = structuredClone(herdrSeed)
      const herdrListeners = new Set<(snap: HerdrSnapshot) => void>()
      const transcriptListeners = new Set<
        (state: HerdrTranscriptState<unknown>) => void
      >()
      const attachCalls: HerdrAttachOptions[] = []
      const attachHandlers = new Map<
        string,
        (
          event:
            | { type: 'data'; data: Uint8Array }
            | { type: 'resize'; cols: number; rows: number }
            | { type: 'closed'; reason: Record<string, unknown> | null },
        ) => void
      >()
      const resizeCalls: Array<{
        terminal: string
        cols: number
        rows: number
      }> = []
      const runCalls: HerdrRunInput[] = []
      const killCalls: string[] = []
      let spawnSeq = 40
      let resolveTranscript: (() => void) | undefined

      const emitHerdr = () => {
        const snap = structuredClone(herdrState)
        for (const fn of herdrListeners) fn(snap)
      }

      const t1Transcript: HerdrTranscriptState<Message> = {
        terminal: 't1',
        binding: {
          kind: 'file',
          engine: 'agy',
          sessionId: 'sess-t1',
          source: 'label',
        },
        messages: [
          {
            id: 'ht-u1',
            sessionId: 'sess-t1',
            role: 'user',
            text: 'Check status icons and drawer sizing.',
            createdAt: '2026-12-18T11:55:00.000Z',
          },
          {
            id: 'ht-a1',
            sessionId: 'sess-t1',
            role: 'assistant',
            text: 'Ready to inspect.',
            thinking: 'Completed reasoning should use a static spark.',
            createdAt: '2026-12-18T11:55:05.000Z',
          },
        ],
        hasEarlier: false,
        totalLines: 2,
      }

      const hubMessages: Message[] = [
        {
          id: 'hm-1',
          sessionId: 'hub-mr',
          role: 'user',
          text: 'Show thought mark',
          createdAt: '2026-12-18T11:50:00.000Z',
        },
        {
          id: 'hm-2',
          sessionId: 'hub-mr',
          role: 'assistant',
          text: 'Done.',
          thinking: 'Static thought check.',
          createdAt: '2026-12-18T11:50:05.000Z',
        },
      ]

      window.__motionResizeTest = {
        attachCalls,
        resizeCalls,
        runCalls,
        killCalls,
        emitTerminalPatch(address, patch) {
          herdrState = {
            ...herdrState,
            terminals: herdrState.terminals.map((t) =>
              t.address === address ? { ...t, ...patch } : t,
            ),
          }
          emitHerdr()
          if (patch.cols !== undefined || patch.rows !== undefined) {
            const updated = herdrState.terminals.find(
              (t) => t.address === address,
            )
            if (updated) {
              attachHandlers.get(address)?.({
                type: 'resize',
                cols: updated.cols,
                rows: updated.rows,
              })
            }
          }
        },
        emitConnectionState(connection) {
          herdrState = { ...herdrState, connection }
          emitHerdr()
        },
        resolveDeferredTranscript() {
          resolveTranscript?.()
          resolveTranscript = undefined
        },
      }

      const herdrBridge: HerdrBridge<Message> = {
        getSnapshot: async () => structuredClone(herdrState),
        onSnapshot(listener) {
          herdrListeners.add(listener)
          return () => {
            herdrListeners.delete(listener)
          }
        },
        reconnect: async () => {},
        onNavigateTerminal: () => () => {},
        setActiveTerminal: async () => {},
        markSeen: async () => {},
        markUnread: async () => {},
        setPinned: async (address) =>
          herdrState.terminals.find((t) => t.address === address) ??
          herdrState.terminals[0]!,
        rename: async (address) =>
          herdrState.terminals.find((t) => t.address === address) ??
          herdrState.terminals[0]!,
        openInHerdr: async () => {},
        renameSpace: async () => {},
        machineConnect: async (machine) => ({
          name: machine,
          target: machine,
          id: `m-${machine}`,
          host: machine,
          version: '0.1.23',
          state: 'connected',
          session: 'default',
          temporary: false,
          via: false,
          since_ms: Date.now(),
          why: null,
        }),
        machineAdd: async (input) => ({
          name: input.name ?? input.target ?? 'remote',
          target: input.target ?? input.via ?? 'remote',
          id: 'm-new',
          host: input.name ?? 'remote',
          version: '0.1.23',
          state: 'connected',
          session: input.session ?? null,
          temporary: Boolean(input.temporary),
          via: Boolean(input.via),
          since_ms: null,
          why: null,
        }),
        machineRename: async (input) => ({
          name: input.newName,
          target: input.newName,
          id: `m-${input.newName}`,
          host: input.newName,
          version: '0.1.23',
          state: 'connected',
          session: null,
          temporary: false,
          via: false,
          since_ms: null,
          why: null,
        }),
        machineRm: async () => {},
        run: async (input) => {
          runCalls.push(input)
          const addr = `t${++spawnSeq}`
          const created: HerdrTerminal = {
            ...herdrState.terminals[2]!,
            address: addr,
            name: null,
            title: '',
            cwd: input.cwd ?? '/fixture/vela',
            labels: input.spaceId ? { 'herdr.space': input.spaceId } : {},
            identity: `id-${addr}`,
          }
          herdrState = {
            ...herdrState,
            terminals: [...herdrState.terminals, created],
          }
          emitHerdr()
          return structuredClone(created)
        },
        get: async (address) =>
          herdrState.terminals.find((t) => t.address === address) ??
          herdrState.terminals[0]!,
        kill: async (address) => {
          killCalls.push(address)
          const target = herdrState.terminals.find((t) => t.address === address)
          herdrState = {
            ...herdrState,
            terminals: herdrState.terminals.filter(
              (t) => t.address !== address,
            ),
          }
          emitHerdr()
          return target ?? herdrState.terminals[0]!
        },
        rm: async () => {},
        label: async (address) =>
          herdrState.terminals.find((t) => t.address === address) ??
          herdrState.terminals[0]!,
        send: async () => ({ turn: 3, status: 'working' }),
        keys: async () => ({ turn: 3, status: 'working' }),
        interrupt: async () => ({ outcome: 'sent', key: 'ctrl+c' }),
        put: async (_terminal, filename) => ({
          path: `/tmp/${filename}`,
          bytes: 4,
        }),
        readAttachmentImage: async () => undefined,
        readScreen: async () => ({ text: '', complete: true }),
        attach: async (opts, onEvent) => {
          attachCalls.push(opts)
          attachHandlers.set(opts.terminal, onEvent)
          const found = herdrState.terminals.find(
            (t) => t.address === opts.terminal,
          )
          const cols = found?.cols ?? 140
          const rows = found?.rows ?? 40
          queueMicrotask(() => {
            onEvent({
              type: 'data',
              data: new TextEncoder().encode(`${'X'.repeat(115)} END_COL\r\n`),
            })
          })
          return {
            terminal: {
              address: opts.terminal,
              cols,
              rows,
            },
            write: () => {},
            resize: (nextCols, nextRows) => {
              resizeCalls.push({
                terminal: opts.terminal,
                cols: nextCols,
                rows: nextRows,
              })
            },
            focus: () => {},
            ack: () => {},
            close: async () => {
              if (attachHandlers.get(opts.terminal) === onEvent) {
                attachHandlers.delete(opts.terminal)
              }
            },
          }
        },
        getTranscript: async (terminal) => {
          if (terminal === 't1') {
            await new Promise<void>((resolve) => {
              resolveTranscript = resolve
            })
            return structuredClone(t1Transcript)
          }
          return {
            terminal,
            binding: { kind: 'unbound', engine: 'shell', reason: 'shell' },
            messages: [],
            hasEarlier: false,
            totalLines: 0,
          }
        },
        unwatchTranscript: async () => {},
        loadEarlierTranscript: async () => structuredClone(t1Transcript),
        listTranscriptCandidates: async () => [],
        bindTranscript: async () => structuredClone(t1Transcript),
        onTranscriptUpdate(listener) {
          transcriptListeners.add(listener)
          return () => {
            transcriptListeners.delete(listener)
          }
        },
        onLivePreview: () => () => {},
        getApproval: async () => null,
        resolveApproval: async () => ({ turn: 3, status: 'working' }),
        getSettings: async () => ({
          suppressWhenHerdrFrontmost: true,
          bypassPermissionsByDefault: true,
          notifyOnTurnComplete: true,
          mutedTerminals: [],
          mutedSpaces: [],
        }),
        saveSettings: async (patch) => ({
          suppressWhenHerdrFrontmost: patch.suppressWhenHerdrFrontmost ?? true,
          bypassPermissionsByDefault: patch.bypassPermissionsByDefault ?? true,
          notifyOnTurnComplete: patch.notifyOnTurnComplete ?? true,
          mutedTerminals: patch.mutedTerminals ?? [],
          mutedSpaces: patch.mutedSpaces ?? [],
        }),
        getModelControl: async (terminal) =>
          terminal === 't1'
            ? {
                terminal: 't1',
                via: 'agy',
                binding: 'file:agy:sess-t1',
                capabilities: {
                  model: 'live',
                  effort: 'live',
                  mode: 'live',
                },
                models: [
                  {
                    id: 'claude-sonnet-4-6',
                    label: 'Claude Sonnet 4.6',
                    efforts: ['low', 'medium', 'high'],
                    defaultEffort: 'medium',
                  },
                ],
                efforts: ['low', 'medium', 'high'],
                defaultEffort: 'medium',
                modes: [
                  { id: 'default', label: 'Default' },
                  { id: 'plan', label: 'Plan' },
                ],
                current: {
                  model: 'claude-sonnet-4-6',
                  effort: 'medium',
                  mode: 'default',
                },
              }
            : null,
        applyModelChange: async () => ({
          ok: true,
          mode: 'live',
          message: 'ok',
        }),
        askSideChat: async () => ({
          requestId: 'sc-1',
          answer: 'ok',
          source: 'session',
        }),
        cancelSideChat: async () => {},
        closeSideChat: async () => {},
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
      }

      const bridge: Partial<DesktopBridge> = {
        settings: async () => ({ ...settings, homeDir: '/fixture/home' }),
        savePreferences: async (patch) => {
          const { terminalFontSize, ...rest } = patch
          Object.assign(settings, rest)
          if (terminalFontSize === null) {
            delete (settings as Record<string, unknown>).terminalFontSize
          } else if (typeof terminalFontSize === 'number') {
            ;(settings as Record<string, unknown>).terminalFontSize =
              terminalFontSize
          }
          return { ...settings, homeDir: '/fixture/home' }
        },
        channels: async () => [{ name: 'local', description: 'Local' }],
        connection: async (channel) => ({
          channel,
          connected: channel === 'local',
        }),
        legacyProjects: async () => [proj],
        sessions: async (channel, projectId) =>
          sessionList.filter((s: Session) => {
            if (s.channel !== channel) return false
            if (!projectId) return true
            return s.projectId === projectId || s.chatId === projectId
          }),
        messages: async ({ sessionId }) => ({
          messages: sessionId === 'hub-mr' ? hubMessages : [],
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
          cwd: '/fixture/vela',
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
        copyMessageCode: async () => {},
        workspaceInspector: {
          gitStatus: async () => ({
            isRepo: true,
            branch: 'main',
            ahead: 2,
            behind: 0,
            files: [
              {
                path: 'src/app.ts',
                status: 'M' as const,
                staged: false,
                additions: 12,
                deletions: 4,
                binary: false,
              },
            ],
            totalAdditions: 12,
            totalDeletions: 4,
          }),
          gitDiff: async (_target, options) => ({
            path: options.path,
            text: `--- a/${options.path}\n+++ b/${options.path}\n@@ -1,2 +1,3 @@\n const a = 1\n+const b = 2\n`,
            binary: false,
            truncated: false,
          }),
          stage: async () => ({
            isRepo: true,
            branch: 'main',
            ahead: 2,
            behind: 0,
            files: [],
            totalAdditions: 0,
            totalDeletions: 0,
          }),
          unstage: async () => ({
            isRepo: true,
            branch: 'main',
            ahead: 2,
            behind: 0,
            files: [],
            totalAdditions: 0,
            totalDeletions: 0,
          }),
          discard: async () => ({
            isRepo: true,
            branch: 'main',
            ahead: 2,
            behind: 0,
            files: [],
            totalAdditions: 0,
            totalDeletions: 0,
          }),
          commit: async () => ({
            sha: 'abc1234',
            status: {
              isRepo: true,
              branch: 'main',
              ahead: 3,
              behind: 0,
              files: [],
              totalAdditions: 0,
              totalDeletions: 0,
            },
          }),
          push: async () => ({ summary: 'Pushed to origin/main' }),
          gitLog: async () => ({
            isRepo: true,
            branch: 'main',
            ahead: 2,
            behind: 0,
            commits: [
              {
                sha: 'abc1234567890',
                shortSha: 'abc1234',
                subject: 'Refine motion and resize',
                author: 'Dev',
                relativeTime: '5m ago',
                unpushed: true,
              },
            ],
          }),
          gitCommitDetail: async (_target, sha) => ({
            commit: {
              sha,
              shortSha: sha.slice(0, 7),
              subject: 'Refine motion and resize',
              author: 'Dev',
              relativeTime: '5m ago',
              unpushed: true,
            },
            files: [
              {
                path: 'src/app.ts',
                status: 'M' as const,
                additions: 12,
                deletions: 4,
                binary: false,
              },
            ],
          }),
          gitCommitDiff: async (_target, _sha, path) => ({
            path,
            text: `--- a/${path}\n+++ b/${path}\n@@ -1 +1,2 @@\n const a = 1\n+const b = 2\n`,
            binary: false,
            truncated: false,
          }),
          listDir: async (_target, dir) => ({
            rootName: 'vela',
            dir: dir ?? '',
            entries: [
              { name: 'src', path: 'src', kind: 'dir' as const },
              {
                name: 'README.md',
                path: 'README.md',
                kind: 'file' as const,
                size: 120,
              },
            ],
            truncated: false,
          }),
          searchFiles: async () => ({
            rootName: 'vela',
            entries: [
              {
                name: 'app.ts',
                path: 'src/app.ts',
                kind: 'file' as const,
                size: 256,
              },
            ],
            truncated: false,
          }),
          readFile: async (_target, path) => ({
            path,
            content: 'export const ready = true\n',
            size: 26,
            binary: false,
            truncated: false,
            lineCount: 1,
          }),
        },
        herdr: herdrBridge,
      }
      window.vela = { ...window.vela, ...bridge } as DesktopBridge
    },
    {
      baseSettings: initialSettings,
      proj: project,
      sessionList: sessions,
      herdrSeed: initialHerdr,
    },
  )

  try {
    await page.setViewportSize({ width: 1280, height: 800 })
    await openRenderer()
    await settleFrames(page)

    // --- 7A: Left Sidebar Smooth Drag-to-Resize + 240px Default + Persistence + Reset ---
    const sidebar = page.getByLabel('Sidebar', { exact: true })
    const sidebarBox0 = (await sidebar.boundingBox())!
    expect(Math.round(sidebarBox0.width)).toBe(240)

    // Narrow 800x600 keeps exact 220px default when unresized.
    await page.setViewportSize({ width: 800, height: 600 })
    await page.waitForFunction(
      () =>
        Math.round(
          document
            .querySelector('aside[aria-label="Sidebar"]')
            ?.getBoundingClientRect().width ?? 0,
        ) === 220,
    )
    await page.setViewportSize({ width: 1280, height: 800 })
    await page.waitForFunction(
      () =>
        Math.round(
          document
            .querySelector('aside[aria-label="Sidebar"]')
            ?.getBoundingClientRect().width ?? 0,
        ) === 240,
    )

    const sidebarResizer = page.getByRole('separator', {
      name: 'Resize sidebar',
    })
    const srBox = (await sidebarResizer.boundingBox())!
    await page.mouse.move(srBox.x + srBox.width / 2, srBox.y + srBox.height / 2)
    await page.mouse.down()
    await page.mouse.move(
      srBox.x + srBox.width / 2 + 100,
      srBox.y + srBox.height / 2,
    )
    await settleFrames(page)

    const midDrag = await page.evaluate(() => {
      const app = document.querySelector<HTMLElement>('[data-sidebar-resizing]')
      return {
        resizing: app?.getAttribute('data-sidebar-resizing'),
        transition: app ? getComputedStyle(app).transitionProperty : null,
      }
    })
    expect(midDrag.resizing).toBe('true')
    expect(midDrag.transition).toBe('none')

    await page.mouse.up()
    await settleFrames(page)

    expect(Math.round((await sidebar.boundingBox())!.width)).toBe(340)
    expect(
      await page.evaluate(() => localStorage.getItem('vela:sidebar-width')),
    ).toBe('340')

    // Reload preserves dragged sidebar width.
    await page.reload()
    await page.getByLabel('Sidebar', { exact: true }).waitFor()
    await settleFrames(page)
    expect(Math.round((await sidebar.boundingBox())!.width)).toBe(340)

    const waitSidebarWidth = (expected: number) =>
      page.waitForFunction(
        (target) =>
          Math.round(
            document
              .querySelector('aside[aria-label="Sidebar"]')
              ?.getBoundingClientRect().width ?? 0,
          ) === target,
        expected,
      )

    // Keyboard ArrowRight / ArrowLeft / Home on sidebar resizer.
    await sidebarResizer.focus()
    await page.keyboard.press('ArrowRight')
    expect(await sidebarResizer.getAttribute('aria-valuenow')).toBe('356')
    await waitSidebarWidth(356)
    await page.keyboard.press('ArrowLeft')
    expect(await sidebarResizer.getAttribute('aria-valuenow')).toBe('340')
    await waitSidebarWidth(340)
    await page.keyboard.press('Home')
    expect(await sidebarResizer.getAttribute('aria-valuenow')).toBe('240')
    await waitSidebarWidth(240)
    expect(
      await page.evaluate(() => localStorage.getItem('vela:sidebar-width')),
    ).toBeNull()

    // Drag to 300px then double-click resets cleanly back to 240px.
    const srBox2 = (await sidebarResizer.boundingBox())!
    await page.mouse.move(srBox2.x + srBox2.width / 2, srBox2.y + 80)
    await page.mouse.down()
    await page.mouse.move(srBox2.x + srBox2.width / 2 + 60, srBox2.y + 80)
    await page.mouse.up()
    await settleFrames(page)
    expect(Math.round((await sidebar.boundingBox())!.width)).toBe(300)
    await sidebarResizer.dblclick()
    expect(await sidebarResizer.getAttribute('aria-valuenow')).toBe('240')
    await waitSidebarWidth(240)
    expect(
      await page.evaluate(() => localStorage.getItem('vela:sidebar-width')),
    ).toBeNull()

    // --- 4A: Static collapsed Thought + StateMark running/waiting/done ---
    await sidebar.getByRole('button', { name: 'CraftProj Local' }).click()
    await page.getByRole('button', { name: 'Thought' }).waitFor()
    const thoughtCheck = await page.evaluate(() => {
      const btn = [
        ...document.querySelectorAll<HTMLButtonElement>('button'),
      ].find((el) => el.textContent?.includes('Thought'))!
      const mark = btn.querySelector<HTMLElement>(
        '[data-status-mark="thought"]',
      )
      const svg = mark?.querySelector('svg')
      return {
        hasThoughtMark: Boolean(mark),
        hasThinkingMatrix: Boolean(
          btn.querySelector('[data-thinking-mark], .vela-thinking-mark'),
        ),
        markAnim: mark ? getComputedStyle(mark).animationName : null,
        svgAnim: svg ? getComputedStyle(svg).animationName : null,
      }
    })
    expect(thoughtCheck).toEqual({
      hasThoughtMark: true,
      hasThinkingMatrix: false,
      markAnim: 'none',
      svgAnim: 'none',
    })

    // Threads drawer shows working (running) and blocked (waiting) StateMarks.
    const threads = page.getByRole('complementary', { name: 'Threads' })
    await threads.waitFor()
    expect(
      await threads.locator('[data-status-mark="working"]').count(),
    ).toBeGreaterThan(0)
    expect(
      await threads.locator('[data-status-mark="blocked"]').count(),
    ).toBeGreaterThan(0)

    // Verify compiled SessionTopbar running pill renders high-contrast mint SVG (`--vela-mint`)
    // on the dark `--vela-inverse` pill background (regression guard for WCAG 3:1 contrast).
    const runningPillContrast = await page.evaluate((stateClass) => {
      const pill = document.createElement('p')
      pill.className = stateClass
      pill.dataset.state = 'running'
      const mark = document.createElement('span')
      mark.className = 'vela-status-mark vela-status-mark-working text-teal'
      mark.dataset.statusMark = 'working'
      const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg')
      mark.appendChild(svg)
      pill.appendChild(mark)
      document.body.appendChild(pill)
      const probe = document.createElement('span')
      probe.style.color = 'var(--vela-mint)'
      probe.style.backgroundColor = 'var(--vela-inverse)'
      document.body.appendChild(probe)
      const result = {
        svgColor: getComputedStyle(svg).color,
        mintColor: getComputedStyle(probe).color,
        pillBg: getComputedStyle(pill).backgroundColor,
        inverseBg: getComputedStyle(probe).backgroundColor,
      }
      pill.remove()
      probe.remove()
      return result
    }, sessionStyles.state)
    expect(runningPillContrast.svgColor).toBe(runningPillContrast.mintColor)
    expect(runningPillContrast.pillBg).toBe(runningPillContrast.inverseBg)

    // --- 4A + 6A: Open Herdr agent t1 -> Loading mark -> Thinking vs Working -> Drawer ---
    await sidebar
      .getByRole('button', { name: /Polish motion and resize/ })
      .click()
    await page.getByText('Loading transcript…', { exact: true }).waitFor()
    const loadingMarkCheck = await page.evaluate(() => {
      const row = document.querySelector<HTMLElement>('[aria-busy="true"]')
      return {
        hasLoadingMark: Boolean(
          row?.querySelector('[data-status-mark="loading"]'),
        ),
        hasThinkingMatrix: Boolean(row?.querySelector('[data-thinking-mark]')),
      }
    })
    expect(loadingMarkCheck).toEqual({
      hasLoadingMark: true,
      hasThinkingMatrix: false,
    })

    // Resolve transcript -> verify HerdrLiveStatusRow thinking -> working transition.
    await page.evaluate(() =>
      window.__motionResizeTest?.resolveDeferredTranscript(),
    )
    await page.getByText('Ready to inspect.', { exact: true }).waitFor()
    await page
      .locator('[role="status"] [data-status-mark="thinking"]')
      .waitFor()
    expect(
      await page
        .locator('[role="status"] [data-thinking-mark="active"]')
        .count(),
    ).toBeGreaterThan(0)

    await page.evaluate(() =>
      window.__motionResizeTest?.emitTerminalPatch('t1', {
        status: { state: 'working', app: 'agy', msg: 'Running bun test' },
      }),
    )
    await page.getByText('Running bun test', { exact: true }).waitFor()
    const liveWorkingCheck = await page.evaluate(() => {
      const mark = document.querySelector<HTMLElement>(
        '[role="status"] [data-status-mark="working"]',
      )
      const svg = mark?.querySelector('svg')
      return {
        hasWorkingMark: Boolean(mark),
        hasThinkingInRow: Boolean(
          mark
            ?.closest('[role="status"]')
            ?.querySelector('[data-thinking-mark]'),
        ),
        svgAnimation: svg ? getComputedStyle(svg).animationName : null,
      }
    })
    expect(liveWorkingCheck).toEqual({
      hasWorkingMark: true,
      hasThinkingInRow: false,
      svgAnimation: 'vela-busy-spin',
    })

    // --- 6A: Right Inspector Drawer Wide Drag + 4B Adaptive Split + Maximize/Restore + Main-Stage Terminal Mode ---
    await page.locator('[data-inspector-trigger="change"]').click()
    const changesDrawer = page.getByRole('complementary', {
      name: 'Changes drawer',
    })
    await changesDrawer.waitFor()
    await settleFrames(page)

    // Default width 448px -> stacked (< 580px).
    expect(Math.round((await changesDrawer.boundingBox())!.width)).toBe(448)
    expect(await changesDrawer.getAttribute('data-drawer-wide')).toBe('false')
    expect(
      await changesDrawer.locator('[data-layout="stacked"]').count(),
    ).toBeGreaterThanOrEqual(1)

    // Drag right drawer wider past 580px -> 648px switches to wide side-by-side split and persists width.
    // Wait for the motion.aside slide-in (x: 20 -> 0) to settle before grabbing the 5px resizer.
    await page.waitForFunction(() => {
      const el = document.querySelector<HTMLElement>(
        'aside[aria-label="Changes drawer"]',
      )
      if (!el) return false
      const tx = new DOMMatrixReadOnly(getComputedStyle(el).transform).m41
      return Math.abs(tx) < 0.5
    })
    const drawerResizer = changesDrawer.getByRole('separator', {
      name: 'Resize drawer',
    })
    const drBox = (await drawerResizer.boundingBox())!
    await page.mouse.move(drBox.x + drBox.width / 2, drBox.y + 120)
    await page.mouse.down()
    await page.mouse.move(drBox.x + drBox.width / 2 - 200, drBox.y + 120)
    await page.mouse.up()
    await settleFrames(page)
    expect(Math.round((await changesDrawer.boundingBox())!.width)).toBe(648)
    expect(await changesDrawer.getAttribute('data-drawer-wide')).toBe('true')
    expect(
      await changesDrawer.locator('[data-layout="wide"]').count(),
    ).toBeGreaterThanOrEqual(1)
    expect(
      await page.evaluate(() => localStorage.getItem('vela.herdr.drawerWidth')),
    ).toBe('648')

    // Double-click drag handle resets cleanly to 448px, returns to stacked layout, and clears localStorage.
    await drawerResizer.dblclick()
    await settleFrames(page)
    expect(Math.round((await changesDrawer.boundingBox())!.width)).toBe(448)
    expect(await changesDrawer.getAttribute('data-drawer-wide')).toBe('false')
    expect(
      await page.evaluate(() => localStorage.getItem('vela.herdr.drawerWidth')),
    ).toBeNull()

    // Expand drawer (Maximize2) -> hides <main>, fills 100% of shell (~1040px), wide layout active!
    await changesDrawer.getByRole('button', { name: 'Expand drawer' }).click()
    await settleFrames(page)
    const expandedMetrics = await page.evaluate(() => {
      const main = document.querySelector<HTMLElement>('main')
      const aside = document.querySelector<HTMLElement>(
        'aside[aria-label="Changes drawer"]',
      )
      return {
        mainDisplay: main ? getComputedStyle(main).display : null,
        drawerWidth: aside
          ? Math.round(aside.getBoundingClientRect().width)
          : 0,
        maximizedAttr: aside?.getAttribute('data-drawer-maximized'),
        wideAttr: aside?.getAttribute('data-drawer-wide'),
      }
    })
    expect(expandedMetrics.mainDisplay).toBe('none')
    expect(expandedMetrics.maximizedAttr).toBe('true')
    expect(expandedMetrics.wideAttr).toBe('true')
    expect(expandedMetrics.drawerWidth).toBeGreaterThanOrEqual(1000)

    // Restore split view (Minimize2) -> restores <main> and 448px split cleanly.
    await changesDrawer
      .getByRole('button', { name: 'Restore split view' })
      .click()
    await settleFrames(page)
    expect(
      await page.evaluate(
        () => getComputedStyle(document.querySelector('main')!).display,
      ),
    ).not.toBe('none')
    expect(Math.round((await changesDrawer.boundingBox())!.width)).toBe(448)

    // Switch main stage to Terminal mode via [ Chat | Terminal ] while Changes drawer stays open side-by-side!
    const viewModeGroup = page.getByRole('radiogroup', { name: 'View mode' })
    await viewModeGroup.getByText('Terminal', { exact: true }).click()
    const termStage = page.locator('[data-herdr-terminal-stage="true"]')
    await termStage.waitFor()
    await termStage.locator('[data-terminal-status="attached"]').waitFor()
    await settleFrames(page)
    expect(await changesDrawer.isVisible()).toBe(true)
    expect(await page.locator('form.vela-composer-anchor').count()).toBe(0)

    // Unfocused 140-col PTY surfaces the compact floating controls pill (`Shrink to fit` default);
    // switching to `Original width` supports smooth horizontal scroll with 0 RESIZE.
    const controls = termStage.locator('[data-terminal-controls="true"]')
    const widthTrigger = termStage.locator(
      '[data-terminal-width-trigger="true"]',
    )
    await controls.waitFor()
    await widthTrigger.click()
    await termStage.locator('[data-terminal-width-option="original"]').click()
    await settleFrames(page)

    const unfocusedScroll = await termStage
      .getByRole('application', { name: 'Terminal' })
      .evaluate((el) => {
        const before = el.scrollLeft
        el.scrollLeft = 100
        return {
          fitted: el.getAttribute('data-terminal-fitted'),
          focused: el.getAttribute('data-terminal-focused'),
          overflowX: getComputedStyle(el).overflowX,
          scrollWidth: el.scrollWidth,
          clientWidth: el.clientWidth,
          before,
          after: el.scrollLeft,
        }
      })
    expect(unfocusedScroll.fitted).toBe('false')
    expect(unfocusedScroll.focused).toBe('false')
    expect(unfocusedScroll.overflowX).toBe('auto')
    expect(unfocusedScroll.scrollWidth).toBeGreaterThan(
      unfocusedScroll.clientWidth,
    )
    expect(unfocusedScroll.after).toBeGreaterThan(0)
    expect(await controls.isVisible()).toBe(true)

    // Clicking terminal focuses without resizing PTY or hiding controls.
    await termStage.getByRole('application', { name: 'Terminal' }).click()
    await settleFrames(page)
    expect(await controls.isVisible()).toBe(true)
    const focusedNotFitted = await termStage
      .getByRole('application', { name: 'Terminal' })
      .evaluate((el) => ({
        fitted: el.getAttribute('data-terminal-fitted'),
        focused: el.getAttribute('data-terminal-focused'),
        resizes:
          window.__motionResizeTest?.resizeCalls.filter(
            (c) => c.terminal === 't1',
          ).length ?? 0,
      }))
    expect(focusedNotFitted).toEqual({
      fitted: 'false',
      focused: 'true',
      resizes: 0,
    })

    // Explicitly selecting `Wrap to window` resets scrollLeft to 0, fits columns, and sends RESIZE.
    await widthTrigger.click()
    await termStage.locator('[data-terminal-width-option="wrap"]').click()
    await settleFrames(page)
    const fittedCheck = await termStage
      .getByRole('application', { name: 'Terminal' })
      .evaluate((el) => ({
        fitted: el.getAttribute('data-terminal-fitted'),
        focused: el.getAttribute('data-terminal-focused'),
        scrollLeft: el.scrollLeft,
      }))
    expect(fittedCheck).toEqual({
      fitted: 'true',
      focused: 'true',
      scrollLeft: 0,
    })
    const splitResize = await page.evaluate(
      () =>
        window.__motionResizeTest?.resizeCalls
          .filter((c) => c.terminal === 't1')
          .at(-1) ?? null,
    )
    expect(splitResize).not.toBeNull()

    // Re-entering Terminal mode via [ Chat | Terminal ] keeps the live attach stream alive
    // without re-attaching; if another viewer resizes to 140 cols while hidden, Vela yields
    // (`fitted = false`, `RESIZE(0, 0)`), and selecting `Wrap to window` re-fits immediately.
    const t1AttachesBeforeKeepAlive = await page.evaluate(
      () =>
        window.__motionResizeTest?.attachCalls.filter(
          (c) => c.terminal === 't1',
        ).length ?? 0,
    )
    await viewModeGroup.getByText('Chat', { exact: true }).click()
    await termStage.waitFor({ state: 'hidden' })
    await page.evaluate(() =>
      window.__motionResizeTest?.emitTerminalPatch('t1', { cols: 140 }),
    )
    await viewModeGroup.getByText('Terminal', { exact: true }).click()
    await termStage.waitFor()
    await termStage.locator('[data-terminal-status="attached"]').waitFor()
    await settleFrames(page)
    expect(
      await page.evaluate(
        () =>
          window.__motionResizeTest?.attachCalls.filter(
            (c) => c.terminal === 't1',
          ).length ?? 0,
      ),
    ).toBe(t1AttachesBeforeKeepAlive)
    expect(await widthTrigger.getAttribute('data-terminal-width-yielded')).toBe(
      'true',
    )
    const resizeCountBeforePill = await page.evaluate(
      () =>
        window.__motionResizeTest?.resizeCalls.filter(
          (c) => c.terminal === 't1',
        ).length ?? 0,
    )
    await widthTrigger.click()
    await termStage.locator('[data-terminal-width-option="wrap"]').click()
    await settleFrames(page)
    expect(await widthTrigger.getAttribute('data-terminal-width-yielded')).toBe(
      'false',
    )
    expect(
      await termStage
        .getByRole('application', { name: 'Terminal' })
        .getAttribute('data-terminal-fitted'),
    ).toBe('true')
    const resizeCountAfterPill = await page.evaluate(
      () =>
        window.__motionResizeTest?.resizeCalls.filter(
          (c) => c.terminal === 't1',
        ).length ?? 0,
    )
    expect(resizeCountAfterPill).toBeGreaterThan(resizeCountBeforePill)

    // Closing Changes drawer gives main-stage Terminal full width and refits wider!
    await changesDrawer.getByRole('button', { name: 'Close drawer' }).click()
    await changesDrawer.waitFor({ state: 'detached' })
    await settleFrames(page)
    const expandedResize = await page.evaluate(
      () =>
        window.__motionResizeTest?.resizeCalls
          .filter((c) => c.terminal === 't1')
          .at(-1) ?? null,
    )
    expect(expandedResize!.cols).toBeGreaterThan(splitResize!.cols)

    // External resize while hidden yields (`fitted = false`) and preserves Shrink to fit readability.
    await viewModeGroup.getByText('Chat', { exact: true }).click()
    await termStage.waitFor({ state: 'hidden' })
    await page.evaluate(() =>
      window.__motionResizeTest?.emitTerminalPatch('t1', { cols: 60 }),
    )
    await viewModeGroup.getByText('Terminal', { exact: true }).click()
    await termStage.waitFor()
    await termStage.locator('[data-terminal-status="attached"]').waitFor()
    await settleFrames(page)
    expect(
      await termStage
        .getByRole('application', { name: 'Terminal' })
        .getAttribute('data-terminal-fitted'),
    ).toBe('false')
    expect(await controls.isVisible()).toBe(true)

    await page.evaluate(() =>
      window.__motionResizeTest?.emitTerminalPatch('t1', {
        cols: 60,
        rows: 20,
      }),
    )
    await settleFrames(page)
    expect(await controls.isVisible()).toBe(true)
    await page.evaluate(() =>
      window.__motionResizeTest?.emitTerminalPatch('t1', {
        cols: 140,
        rows: 40,
      }),
    )

    // Switch back to Chat mode via [ Chat | Terminal ] segmented control.
    await viewModeGroup.getByText('Chat', { exact: true }).click()
    await termStage.waitFor({ state: 'hidden' })

    // --- 6A Addendum (#282 + 2A): ⌘J Main-Stage Space Terminals + Sub-Tabs + `+` New Shell + `×` Close ---
    const attachesBeforeCmdJ = await page.evaluate(
      () => window.__motionResizeTest?.attachCalls.length ?? 0,
    )
    const composer = page.getByRole('textbox', {
      name: 'Message Polish motion and resize',
    })
    await composer.focus()
    await page.keyboard.press(`${mod}+j`)
    await termStage.waitFor()
    await settleFrames(page)

    // Smart initial tab on ⌘J picks first space terminal (`t31` = `nr dev`) on Frame 0 with zero wasted t1 attach!
    const tablist = termStage.getByRole('tablist', {
      name: 'Workspace terminals',
    })
    await tablist.waitFor()
    expect(
      await tablist.locator('[data-drawer-terminal-tab="t1"]').textContent(),
    ).toContain('Antigravity')
    expect(
      await tablist
        .locator('[data-drawer-terminal-tab="t31"]')
        .getAttribute('aria-selected'),
    ).toBe('true')
    expect(
      await tablist.locator('[data-drawer-terminal-tab="t30"]').textContent(),
    ).toContain('zsh')
    // Healthy connected state stays silent (no redundant Connected badge).
    expect(
      await termStage.getByText('Connected', { exact: true }).count(),
    ).toBe(0)
    expect(await termStage.locator('[data-drawer-connection]').count()).toBe(0)
    const attachesAfterCmdJ = await page.evaluate(
      (start) =>
        (window.__motionResizeTest?.attachCalls.slice(start) ?? []).map(
          (c) => c.terminal,
        ),
      attachesBeforeCmdJ,
    )
    expect(attachesAfterCmdJ.length).toBeGreaterThanOrEqual(1)
    expect(new Set(attachesAfterCmdJ)).toEqual(new Set(['t31']))

    // Switch tab to `zsh` (`t30`) attaches TerminalPane to `t30`.
    await tablist.locator('[data-drawer-terminal-tab="t30"]').click()
    await termStage
      .locator('[data-terminal-address="t30"][data-terminal-status="attached"]')
      .waitFor()

    // Narrow 800x600 craft check with right inspector drawer open:
    // (1) in Chat mode, model/effort/mode toolbar wraps cleanly with readable Default mode label,
    // (2) in Terminal mode, spawning a 4th+ tab in narrow 300px main stage auto-scrolls the active tab pill inside tablist!
    await page.setViewportSize({ width: 800, height: 600 })
    await page.locator('[data-inspector-trigger="change"]').click()
    await changesDrawer.waitFor()
    await viewModeGroup.locator('label', { hasText: 'Chat' }).click()
    await settleFrames(page)

    const narrowToolbarCheck = await page.evaluate(() => {
      const modelBtn = document.querySelector<HTMLButtonElement>(
        'button[aria-label="Model"]',
      )
      const modeBtn = document.querySelector<HTMLButtonElement>(
        'button[role="combobox"][aria-label="Mode"]',
      )
      const modelSpan = modelBtn?.querySelector<HTMLElement>(
        ':scope > span:not([data-agent-icon])',
      )
      const modeSpan = modeBtn?.querySelector<HTMLElement>('span.truncate')
      return {
        modelText: modelSpan?.textContent?.trim() ?? '',
        modelLabelWidth: Math.round(
          modelSpan?.getBoundingClientRect().width ?? 0,
        ),
        modeText: modeSpan?.textContent?.trim() ?? '',
        modeLabelWidth: Math.round(
          modeSpan?.getBoundingClientRect().width ?? 0,
        ),
      }
    })
    expect(narrowToolbarCheck.modelText).toBe('Claude Sonnet 4.6')
    expect(narrowToolbarCheck.modelLabelWidth).toBeGreaterThanOrEqual(40)
    expect(narrowToolbarCheck.modeText).toBe('Default')
    expect(narrowToolbarCheck.modeLabelWidth).toBeGreaterThanOrEqual(30)

    // Switch back to Terminal mode at narrow 800x600 with Changes drawer still open!
    await viewModeGroup.locator('label', { hasText: 'Terminal' }).click()
    await termStage.waitFor()
    await settleFrames(page)

    // `+` New terminal in workspace sits OUTSIDE role="tablist" (always reachable), guards
    // rapid double-click, and auto-scrolls the newly active tab into view when narrow!
    const newTermBtn = termStage.getByRole('button', {
      name: 'New terminal in workspace',
    })
    expect(
      await newTermBtn.evaluate((btn) =>
        Boolean(btn.closest('[role="tablist"]')),
      ),
    ).toBe(false)
    await newTermBtn.evaluate((btn) => {
      ;(btn as HTMLButtonElement).click()
      ;(btn as HTMLButtonElement).click()
    })
    await termStage
      .locator('[data-terminal-address="t41"][data-terminal-status="attached"]')
      .waitFor()
    await settleFrames(page)

    const narrowActiveTabRect = await tablist.evaluate((list) => {
      const active = list.querySelector<HTMLElement>(
        '[data-drawer-terminal-tab="t41"]',
      )
      const item =
        active?.closest<HTMLElement>('[data-drawer-tab-item]') ?? active
      const listRect = list.getBoundingClientRect()
      const itemRect = item?.getBoundingClientRect()
      return {
        selected: active?.getAttribute('aria-selected'),
        overflows: list.scrollWidth > list.clientWidth,
        scrollLeft: list.scrollLeft,
        inView: Boolean(
          itemRect &&
            itemRect.left >= listRect.left - 1 &&
            itemRect.right <= listRect.right + 1,
        ),
      }
    })
    expect(narrowActiveTabRect.selected).toBe('true')
    expect(narrowActiveTabRect.overflows).toBe(true)
    expect(narrowActiveTabRect.scrollLeft).toBeGreaterThan(0)
    expect(narrowActiveTabRect.inView).toBe(true)

    await changesDrawer.getByRole('button', { name: 'Close drawer' }).click()
    await changesDrawer.waitFor({ state: 'detached' })
    await page.setViewportSize({ width: 1280, height: 800 })
    await settleFrames(page)

    expect(
      await page.evaluate(() => window.__motionResizeTest?.runCalls ?? []),
    ).toEqual([
      {
        cwd: '/fixture/vela',
        spaceId: 'sp-vela',
        argv: ['zsh'],
        keep: true,
      },
    ])

    // Unavailable / disabled connection states show accurate labels and disable `+`.
    await page.evaluate(() =>
      window.__motionResizeTest?.emitConnectionState('unavailable'),
    )
    await termStage.getByText('Unavailable', { exact: true }).waitFor()
    expect(await newTermBtn.isDisabled()).toBe(true)
    await page.evaluate(() =>
      window.__motionResizeTest?.emitConnectionState('disabled'),
    )
    await termStage.getByText('Disabled', { exact: true }).waitFor()
    expect(await newTermBtn.isDisabled()).toBe(true)
    await page.evaluate(() =>
      window.__motionResizeTest?.emitConnectionState('connected'),
    )
    await termStage
      .locator('[data-drawer-connection]')
      .waitFor({ state: 'detached' })
    expect(
      await termStage.getByText('Connected', { exact: true }).count(),
    ).toBe(0)
    expect(await newTermBtn.isDisabled()).toBe(false)

    // Click `×` on `nr dev` opens ConfirmDialog and confirming calls `herdr.kill('t31')`.
    await termStage
      .getByRole('button', { name: 'Close nr dev', exact: true })
      .click({ force: true })
    const confirmDlg = page.getByRole('dialog', { name: 'Close terminal' })
    await confirmDlg.waitFor()
    await confirmDlg.getByRole('button', { name: 'Close terminal' }).click()
    await confirmDlg.waitFor({ state: 'hidden' })
    expect(
      await page.evaluate(() => window.__motionResizeTest?.killCalls ?? []),
    ).toEqual(['t31'])

    // Pressing ⌘J again returns to Chat mode cleanly (even while focused in terminal)!
    await page.keyboard.press(`${mod}+j`)
    await termStage.waitFor({ state: 'hidden' })
    await settleFrames(page)

    const wideToolbarSingleLine = await page.evaluate(() => {
      const modelRect = document
        .querySelector('button[aria-label="Model"]')
        ?.getBoundingClientRect()
      const modeRect = document
        .querySelector('button[role="combobox"][aria-label="Mode"]')
        ?.getBoundingClientRect()
      return {
        hasBoth: Boolean(modelRect && modeRect),
        rowDelta:
          modelRect && modeRect ? Math.abs(modelRect.top - modeRect.top) : 999,
      }
    })
    expect(wideToolbarSingleLine.hasBoth).toBe(true)
    expect(wideToolbarSingleLine.rowDelta).toBeLessThanOrEqual(2)
  } finally {
    await script.dispose()
    await page.setViewportSize({ width: 1280, height: 800 })
    await page.evaluate(() => {
      localStorage.removeItem('vela:sidebar-width')
      localStorage.removeItem('vela.herdr.drawerWidth')
    })
  }
}
