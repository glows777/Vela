import { expect, test } from 'bun:test'
import type { Page } from 'playwright'
import type {
  DesktopBridge,
  DesktopPreferences,
  Message,
  SettingsState,
} from '../src/shared/bridge.ts'
import type {
  HerdrSnapshot,
  HerdrTerminal,
  HerdrTranscriptState,
} from '../src/shared/herdr.ts'
import type { MobileBridgeState } from '../src/shared/mobile-bridge.ts'
import type {
  LibraryTreeResult,
  ProjectRecord,
} from '../src/shared/projects.ts'
import {
  initialSettings,
  setupRendererHarness,
} from './renderer-test-harness.ts'

type A5bTestHarness = {
  sendCalls: Array<{ terminal: string; text: string }>
  dragCalls: string[]
  prefPatches: Partial<DesktopPreferences>[]
  setTerminalState(
    address: string,
    state: 'idle' | 'working' | 'error',
    opts?: { turn?: number; msg?: string },
  ): void
}

declare global {
  interface Window {
    __a5bTest?: A5bTestHarness
  }
}

function makeTerminal(
  address: string,
  overrides: Partial<HerdrTerminal> = {},
): HerdrTerminal {
  return {
    address,
    machine: address.includes('/') ? address.split('/')[0]! : null,
    engine: 'claude',
    name: null,
    title: address,
    labels: { 'herdr.space': 'sp-a5b', 'vela.gui': '1' },
    argv: ['claude'],
    cwd: '/fixture/local-repo',
    state: 'live',
    created_ms: 1_700_000_000_000,
    finished_ms: null,
    pid: 6100,
    parent: null,
    cols: 120,
    rows: 40,
    keep: true,
    reason: null,
    exit_code: null,
    signal: null,
    turn: 4,
    reported: true,
    status: { state: 'idle', app: 'claude' },
    status_ms: 1_700_000_000_000,
    records: {},
    foreground: null,
    first_message: null,
    template: null,
    identity: `id-${address}`,
    ...overrides,
  }
}

let page: Page
const { openRenderer } = setupRendererHarness((p) => {
  page = p
})

test('Slice A5b end-to-end in Electron: Tab ghost suggestion, Cmd/Ctrl+Alt+Up/Down turn jump, empty Enter continue, local file drag-out, and Settings power toggles', async () => {
  const longParagraph = Array.from(
    { length: 14 },
    (_, i) =>
      `Paragraph line ${i + 1}: verifying turn-to-turn scroll alignment across multiple turns.`,
  ).join('\n\n')

  const localMessages: Message[] = [
    {
      id: 'u1',
      sessionId: 'sess-local',
      role: 'user',
      text: 'First user prompt for turn jump',
      createdAt: '2026-12-28T08:00:00.000Z',
    },
    {
      id: 'a1',
      sessionId: 'sess-local',
      role: 'assistant',
      text: `First answer.\n\n${longParagraph}`,
      createdAt: '2026-12-28T08:00:10.000Z',
    },
    {
      id: 'u2',
      sessionId: 'sess-local',
      role: 'user',
      text: 'Second user prompt with attachment\n/tmp/herdr-core/files/t-local/notes.txt',
      createdAt: '2026-12-28T08:01:00.000Z',
    },
    {
      id: 'a2',
      sessionId: 'sess-local',
      role: 'assistant',
      text: `Second answer.\n\n${longParagraph}`,
      createdAt: '2026-12-28T08:01:10.000Z',
    },
    {
      id: 'u3',
      sessionId: 'sess-local',
      role: 'user',
      text: 'Third user prompt — generate report',
      createdAt: '2026-12-28T08:02:00.000Z',
    },
    {
      id: 'a3',
      sessionId: 'sess-local',
      role: 'assistant',
      text: 'Generated the deliverable at `reports/summary.pdf`. Want me to run the test suite next?',
      createdAt: '2026-12-28T08:02:10.000Z',
    },
  ]

  const remoteMessages: Message[] = [
    {
      id: 'ru1',
      sessionId: 'sess-remote',
      role: 'user',
      text: 'Remote attachment\n/tmp/herdr-core/files/t-remote/remote.txt',
      createdAt: '2026-12-28T08:03:00.000Z',
    },
    {
      id: 'ra1',
      sessionId: 'sess-remote',
      role: 'assistant',
      text: 'Wrote remote file `reports/remote.pdf`.',
      createdAt: '2026-12-28T08:03:10.000Z',
    },
  ]

  const snapshot: HerdrSnapshot = {
    connection: 'connected',
    socketPath: '/tmp/herdr-a5b.sock',
    version: '0.1.0',
    coreName: 'herdr-test',
    features: ['automatic_input'],
    terminals: [
      makeTerminal('t-local', {
        title: 'Local A5b Agent',
        cwd: '/fixture/local-repo',
      }),
      makeTerminal('ssh-box/t-remote', {
        machine: 'ssh-box',
        title: 'Remote A5b Agent',
        cwd: '/srv/remote-repo',
        labels: { 'herdr.space': 'sp-remote', 'vela.gui': '1' },
      }),
    ],
    machines: [
      {
        name: 'ssh-box',
        state: 'connected',
        version: '0.1.0',
        error: null,
        target: 'dev@ssh-box',
        via: null,
        session: null,
        temporary: false,
      },
    ],
    docs: {
      '': {
        machine: null,
        version: 1,
        spaces: [
          {
            id: 'sp-a5b',
            name: 'Local Repo',
            folder: '/fixture/local-repo',
            tabs: [
              { id: 'tab-1', name: 'Local A5b Agent', terminals: ['t-local'] },
            ],
          },
        ],
      },
      'ssh-box': {
        machine: 'ssh-box',
        version: 1,
        spaces: [
          {
            id: 'sp-remote',
            name: 'Remote Repo',
            folder: '/srv/remote-repo',
            tabs: [
              {
                id: 'tab-r1',
                name: 'Remote A5b Agent',
                terminals: ['ssh-box/t-remote'],
              },
            ],
          },
        ],
      },
    },
    templates: [],
    herdrAppAvailable: true,
    sessionTitles: {},
  }

  const projectRecord: ProjectRecord = {
    schemaVersion: 1,
    id: 'proj-demo',
    slug: 'demo-proj',
    name: 'Demo Project',
    goal: 'Verify A5b library drag-out',
    repos: [
      {
        id: 'repo-1',
        path: '/fixture/local-repo',
        machine: null,
        defaultBranch: 'main',
      },
    ],
    engineDefaults: {
      coordinator: { engine: 'claude' },
      defaultThread: { engine: 'codex' },
    },
    useAccountMemory: false,
    p2pEnabled: false,
    autoSleepIdleThreads: false,
    worktreeSetupScript: '.vela/worktree-setup.sh',
    pinned: false,
    archived: false,
    mainTerminalAddress: null,
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_000_000,
  }

  const libraryTree: LibraryTreeResult = {
    rootPath: '/fixture/.vela/projects/demo-proj/library',
    totalFiles: 1,
    totalFolders: 1,
    linkedFolderCount: 0,
    brokenLinkedFolders: 0,
    nodes: [
      {
        path: 'Artifacts',
        name: 'Artifacts',
        kind: 'directory',
        sizeBytes: 0,
        updatedAt: 1_700_000_000_000,
        readOnly: true,
        children: [],
      },
      {
        path: 'brief.md',
        name: 'brief.md',
        kind: 'file',
        sizeBytes: 4096,
        updatedAt: 1_700_000_000_000,
        mimeType: 'text/markdown',
        fileCategory: 'docs',
        readOnly: false,
      },
    ],
  }

  await page.addInitScript(
    ({
      baseSettings,
      initSnapshot,
      localMsgs,
      remoteMsgs,
      proj,
      libTree,
    }: {
      baseSettings: SettingsState
      initSnapshot: HerdrSnapshot
      localMsgs: Message[]
      remoteMsgs: Message[]
      proj: ProjectRecord
      libTree: LibraryTreeResult
    }) => {
      let currentSettings: SettingsState = {
        ...baseSettings,
        keepAwakeWhileAgentsWork: true,
        keepAwakeForMobile: false,
      }
      let currentSnapshot: HerdrSnapshot = structuredClone(initSnapshot)
      const sendCalls: Array<{ terminal: string; text: string }> = []
      const dragCalls: string[] = []
      const prefPatches: Partial<DesktopPreferences>[] = []
      const eventListeners = new Set<(event: unknown) => void>()
      const snapListeners = new Set<(snap: HerdrSnapshot) => void>()

      const transcripts: Record<string, HerdrTranscriptState<Message>> = {
        't-local': {
          terminal: 't-local',
          binding: {
            kind: 'file',
            engine: 'claude',
            sessionId: 'sess-local',
            source: 'label',
          },
          messages: localMsgs,
          hasEarlier: false,
          totalLines: localMsgs.length,
        },
        'ssh-box/t-remote': {
          terminal: 'ssh-box/t-remote',
          binding: {
            kind: 'file',
            engine: 'claude',
            sessionId: 'sess-remote',
            source: 'label',
          },
          messages: remoteMsgs,
          hasEarlier: false,
          totalLines: remoteMsgs.length,
        },
      }

      const mobileState: MobileBridgeState = {
        enabled: false,
        status: 'stopped',
        localBindAddress: '127.0.0.1:4747',
        port: 4747,
        serverId: 'srv-1',
        serverName: 'Test Mac',
        connectedClients: 0,
        endpoint: null,
        endpointVia: null,
        pairingUri: null,
        qrMatrix: null,
        token: null,
        tailscale: {
          status: 'not_configured',
          httpsUrl: null,
          httpsPort: 8443,
          canDisable: false,
        },
        notifications: {
          barkEnabled: false,
          barkUrl: '',
          barkGroup: 'Vela',
          larkEnabled: false,
          larkWebhookUrl: '',
          larkHasSecret: false,
          notifyOnBlocked: true,
          notifyOnTurnComplete: false,
        },
      }

      const bridge: Partial<DesktopBridge> = {
        settings: async () => structuredClone(currentSettings),
        savePreferences: async (patch) => {
          prefPatches.push(patch)
          currentSettings = { ...currentSettings, ...patch }
          for (const fn of eventListeners)
            fn({ type: 'settings', value: structuredClone(currentSettings) })
          return structuredClone(currentSettings)
        },
        showContextMenu: async () => null,
        revealPath: async () => {},
        startFileDrag: (filePath: string) => {
          dragCalls.push(filePath)
        },
        getTerminalProfile: async () => ({
          configuredApp: 'auto',
          appearanceMode: 'system',
          detectedDefaultApp: {
            id: 'terminal',
            name: 'Terminal',
            available: true,
          },
          resolvedApp: { id: 'terminal', name: 'Terminal', available: true },
          resolutionSource: 'fallback',
          installedApps: [
            { id: 'terminal', name: 'Terminal', available: true },
          ],
          profile: null,
        }),
        getTerminalBundledFonts: async () => [],
        onEvent: (listener) => {
          eventListeners.add(listener as (event: unknown) => void)
          return () =>
            eventListeners.delete(listener as (event: unknown) => void)
        },
        herdr: {
          getSnapshot: async () => structuredClone(currentSnapshot),
          onSnapshot: (listener: (snap: HerdrSnapshot) => void) => {
            snapListeners.add(listener)
            return () => snapListeners.delete(listener)
          },
          markSeen: async () => {},
          send: async (terminal: string, text: string) => {
            sendCalls.push({ terminal, text })
            return { turn: 5, started: true, status: 'working' }
          },
          interrupt: async () => ({ outcome: 'interrupted', key: 'esc' }),
          setActiveTerminal: async () => {},
          setDraftTerminals: async () => {},
          getTranscript: async (address: string) =>
            transcripts[address] ?? transcripts['t-local']!,
          unwatchTranscript: async () => {},
          onTranscriptUpdate: () => () => {},
          onLivePreview: () => () => {},
          onNavigateTerminal: () => () => {},
          getApproval: async () => null,
          listCommands: async () => [],
          getReplySuggestions: async (address: string) =>
            address === 't-local'
              ? {
                  terminal: address,
                  turnHash: 'hash-1',
                  chips: ['Run the test suite now', 'Review the diff'],
                  source: 'heuristic',
                }
              : {
                  terminal: address,
                  turnHash: 'hash-r',
                  chips: [],
                  source: 'none',
                },
          onReplySuggestions: () => () => {},
          getStepSummaries: async () => ({}),
          onStepSummary: () => () => {},
          getModelControl: async () => null,
          getPermissionState: async () => ({
            terminal: 't-local',
            tier: 'ask',
            canSwitch: false,
          }),
          inspectWorktree: async () => ({
            isWorktree: false,
            branch: 'main',
            dirty: false,
            unpushedCount: 0,
            landed: false,
          }),
        } as unknown as DesktopBridge['herdr'],
        projects: {
          listProjects: async () => [proj],
          info: async () => ({
            project: proj,
            instructions: '',
            activeWork: '',
            threads: [
              {
                id: 'th-1',
                title: 'Sample thread',
                terminalAddress: 't-local',
                engine: 'claude',
                machine: null,
                status: 'ready_for_review',
                pinned: false,
                createdAt: 1_700_000_000_000,
                updatedAt: 1_700_000_000_000,
              },
            ],
            pendingProposals: [],
            pendingP2PApprovals: [],
            p2pGrants: [],
          }),
          library: async (input: { action: string; path?: string }) =>
            input.action === 'readFile'
              ? {
                  path: input.path ?? 'brief.md',
                  name: 'brief.md',
                  source: 'managed',
                  mimeType: 'text/markdown',
                  isBinary: false,
                  encoding: 'utf8',
                  content: 'Preview text',
                  offset: 0,
                  bytesRead: 12,
                  totalBytes: 12,
                  nextOffset: 12,
                  hasMore: false,
                  truncated: false,
                  updatedAt: 1_700_000_000_000,
                }
              : libTree,
          onEvent: () => () => {},
        } as unknown as DesktopBridge['projects'],
        mobileBridge: {
          getState: async () => structuredClone(mobileState),
          refresh: async () => structuredClone(mobileState),
          setEnabled: async (enabled: boolean) => ({ ...mobileState, enabled }),
          onState: () => () => {},
        } as unknown as DesktopBridge['mobileBridge'],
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
          readFile: async (_target: unknown, relPath: string) => ({
            path: relPath,
            size: 2048,
            binary: true,
            truncated: false,
            content: '',
            lineCount: 0,
          }),
        } as unknown as DesktopBridge['workspaceInspector'],
        integrations: {
          getBadge: async () => ({ outdatedCount: 0, brokenCount: 0 }),
        } as unknown as DesktopBridge['integrations'],
      }

      ;(window as unknown as { vela: DesktopBridge }).vela = {
        ...(window as unknown as { vela?: Partial<DesktopBridge> }).vela,
        ...bridge,
      } as DesktopBridge
      window.__a5bTest = {
        sendCalls,
        dragCalls,
        prefPatches,
        setTerminalState(address, state, opts) {
          currentSnapshot = {
            ...currentSnapshot,
            terminals: currentSnapshot.terminals.map((t) =>
              t.address === address
                ? {
                    ...t,
                    turn: opts?.turn ?? t.turn,
                    status: {
                      state,
                      app: 'claude',
                      ...(opts?.msg ? { msg: opts.msg } : {}),
                    },
                  }
                : t,
            ),
          }
          for (const fn of snapListeners) fn(structuredClone(currentSnapshot))
        },
      }
    },
    {
      baseSettings: initialSettings,
      initSnapshot: snapshot,
      localMsgs: localMessages,
      remoteMsgs: remoteMessages,
      proj: projectRecord,
      libTree: libraryTree,
    },
  )

  const pageErrors: string[] = []
  const onPageError = (err: Error) => pageErrors.push(err.stack ?? err.message)
  page.on('pageerror', onPageError)

  try {
    await openRenderer()

    const sidebar = page.getByLabel('Sidebar')
    const agents = sidebar.getByRole('region', { name: 'Agents' })
    await agents.waitFor({ timeout: 10_000 })
    await agents.getByRole('button', { name: /Local A5b Agent/ }).click()
    const composer = page.locator('textarea[data-draft="herdr:t-local"]')
    await composer.waitFor({ state: 'visible' })

    // --- Item 3: Inline ghost suggestion (`<suggestion>   Tab`) + bare Tab accept ---
    await page.waitForFunction(() => {
      const el = document.querySelector<HTMLTextAreaElement>(
        'textarea[data-draft="herdr:t-local"]',
      )
      return el?.placeholder === 'Run the test suite now   Tab'
    })
    await composer.focus()
    await page.keyboard.press('Tab')
    expect(await composer.inputValue()).toBe('Run the test suite now')
    expect(await composer.getAttribute('data-ghost-suggestion')).toBeNull()
    await page.keyboard.press('Tab')
    const activeTagAfterTab = await page.evaluate(
      () => document.activeElement?.tagName ?? '',
    )
    expect(activeTagAfterTab).not.toBe('TEXTAREA')
    await composer.focus()
    await composer.fill('')
    await page.waitForFunction(() => {
      const el = document.querySelector<HTMLTextAreaElement>(
        'textarea[data-draft="herdr:t-local"]',
      )
      return (
        el?.getAttribute('data-ghost-suggestion') === 'Run the test suite now'
      )
    })

    // --- Item 4: Cmd+Option+Up/Down (Ctrl+Alt+Up/Down on Linux) turn navigation ---
    const scrollBox = page.locator('[data-conversation-scroll="true"]').first()
    await scrollBox.evaluate((el) => {
      el.scrollTop = el.scrollHeight
    })
    const initialScrollTop = await scrollBox.evaluate((el) => el.scrollTop)
    expect(initialScrollTop).toBeGreaterThan(100)

    const turnShortcutUp =
      process.platform === 'darwin' ? 'Meta+Alt+ArrowUp' : 'Control+Alt+ArrowUp'
    const turnShortcutDown =
      process.platform === 'darwin'
        ? 'Meta+Alt+ArrowDown'
        : 'Control+Alt+ArrowDown'

    await composer.focus()
    await page.keyboard.press(turnShortcutUp)
    await page.waitForFunction((prev) => {
      const box = document.querySelector<HTMLElement>(
        '[data-conversation-scroll="true"]',
      )
      return Boolean(box && box.scrollTop < prev - 10)
    }, initialScrollTop)
    const afterFirstUp = await scrollBox.evaluate((el) => el.scrollTop)
    await page.keyboard.press(turnShortcutUp)
    await page.waitForFunction((prev) => {
      const box = document.querySelector<HTMLElement>(
        '[data-conversation-scroll="true"]',
      )
      return Boolean(box && box.scrollTop < prev - 10)
    }, afterFirstUp)
    await page.keyboard.press(turnShortcutDown)
    await page.keyboard.press(turnShortcutDown)
    await page.keyboard.press(turnShortcutDown)
    await page.waitForFunction(() => {
      const box = document.querySelector<HTMLElement>(
        '[data-conversation-scroll="true"]',
      )
      return Boolean(
        box && box.scrollHeight - box.clientHeight - box.scrollTop <= 8,
      )
    })

    // --- Item 6 (Herdr Chat): Local deliverable & attachment cards drag-out vs Remote SSH ---
    const localFileBtn = page.locator(
      '[data-herdr-file-card="reports/summary.pdf"] button[draggable="true"]',
    )
    await localFileBtn.waitFor({ state: 'visible' })
    expect(await localFileBtn.getAttribute('data-draggable-file')).toBe(
      '/fixture/local-repo/reports/summary.pdf',
    )
    await localFileBtn.dispatchEvent('dragstart')
    const localAttachmentChip = page.locator(
      'button[data-herdr-attachment-chip="true"][draggable="true"]',
    )
    await localAttachmentChip.waitFor({ state: 'visible' })
    await localAttachmentChip.dispatchEvent('dragstart')

    await page.getByText('Remote A5b Agent').first().click()
    await page
      .locator('[data-herdr-file-card="reports/remote.pdf"]')
      .waitFor({ state: 'visible' })
    expect(
      await page
        .locator(
          '[data-herdr-file-card="reports/remote.pdf"] [draggable="true"]',
        )
        .count(),
    ).toBe(0)
    expect(
      await page
        .locator('button[data-herdr-attachment-chip="true"][draggable="true"]')
        .count(),
    ).toBe(0)

    // --- Item 5: Empty Enter to continue errored AND Stop-interrupted turns (with real turn increment) ---
    await page.getByText('Local A5b Agent').first().click()
    await composer.waitFor({ state: 'visible' })
    await page.evaluate(() => {
      window.__a5bTest?.setTerminalState('t-local', 'error', {
        msg: 'Upstream stream error',
      })
    })
    await page.waitForFunction(() => {
      const el = document.querySelector<HTMLTextAreaElement>(
        'textarea[data-draft="herdr:t-local"]',
      )
      return (
        el?.getAttribute('data-enter-continue') === 'true' &&
        el.placeholder === 'Press Enter to continue, or type a message'
      )
    })
    await composer.focus()
    await page.keyboard.press('Enter')
    await page.waitForFunction(
      () => (window.__a5bTest?.sendCalls.length ?? 0) === 1,
    )
    // Simulate real herdr-core Stop: { turn: 4, working } -> Cmd+. -> { turn: 5, idle } latches Enter-to-continue!
    await page.evaluate(() => {
      window.__a5bTest?.setTerminalState('t-local', 'working', { turn: 4 })
    })
    await page.keyboard.press(
      process.platform === 'darwin' ? 'Meta+.' : 'Control+.',
    )
    await page.evaluate(() => {
      window.__a5bTest?.setTerminalState('t-local', 'idle', { turn: 5 })
    })
    await page.waitForFunction(() => {
      const el = document.querySelector<HTMLTextAreaElement>(
        'textarea[data-draft="herdr:t-local"]',
      )
      return el?.getAttribute('data-enter-continue') === 'true'
    })
    await composer.focus()
    await page.keyboard.press('Enter')
    await page.waitForFunction(
      () => (window.__a5bTest?.sendCalls.length ?? 0) === 2,
    )
    expect(
      await page.evaluate(() => window.__a5bTest?.sendCalls ?? []),
    ).toEqual([
      { terminal: 't-local', text: 'Continue' },
      { terminal: 't-local', text: 'Continue' },
    ])

    // --- Item 6 (Project Library): Local file draggable, directory NOT draggable, click still previews ---
    await page.getByText('Demo Project').first().click()
    await page.getByRole('tab', { name: 'Library' }).click()
    const libFileBtn = page.locator(
      'button[data-library-activate="brief.md"][draggable="true"]',
    )
    await libFileBtn.waitFor({ state: 'visible' })
    expect(await libFileBtn.getAttribute('data-draggable-file')).toBe(
      '/fixture/.vela/projects/demo-proj/library/brief.md',
    )
    expect(
      await page
        .locator('button[data-library-activate="Artifacts"][draggable="true"]')
        .count(),
    ).toBe(0)
    await libFileBtn.dispatchEvent('dragstart')
    await libFileBtn.click()
    await page.getByText('Preview text').waitFor({ state: 'visible' })
    await page.keyboard.press('Escape')

    expect(
      await page.evaluate(() => window.__a5bTest?.dragCalls ?? []),
    ).toEqual([
      '/fixture/local-repo/reports/summary.pdf',
      '/tmp/herdr-core/files/t-local/notes.txt',
      '/fixture/.vela/projects/demo-proj/library/brief.md',
    ])

    // --- Item 1 Settings UI: General + Mobile keep-awake toggles ---
    await page.getByRole('button', { name: 'Settings', exact: true }).click()
    const agentsSwitch = page.locator('[data-keep-awake-agents-switch="true"]')
    await agentsSwitch.waitFor({ state: 'visible' })
    expect(await agentsSwitch.getAttribute('aria-checked')).toBe('true')
    await agentsSwitch.click()
    await page.waitForFunction(
      () =>
        window.__a5bTest?.prefPatches.some(
          (p) => p.keepAwakeWhileAgentsWork === false,
        ) === true,
    )

    await page.getByRole('button', { name: 'Mobile', exact: true }).click()
    const mobileSwitch = page.locator('[data-keep-awake-mobile-switch="true"]')
    await mobileSwitch.waitFor({ state: 'visible' })
    expect(await mobileSwitch.getAttribute('aria-checked')).toBe('false')
    await mobileSwitch.click()
    await page.waitForFunction(
      () =>
        window.__a5bTest?.prefPatches.some(
          (p) => p.keepAwakeForMobile === true,
        ) === true,
    )

    expect(pageErrors).toEqual([])
  } catch (err) {
    if (pageErrors.length > 0) {
      throw new Error(
        `Page errors during A5b E2E:\n${pageErrors.join('\n---\n')}\nOriginal error: ${err instanceof Error ? err.message : String(err)}`,
      )
    }
    throw err
  } finally {
    page.off('pageerror', onPageError)
  }
}, 90_000)
