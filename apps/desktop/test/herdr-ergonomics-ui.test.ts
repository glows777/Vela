import { describe, expect, test } from 'bun:test'
import type { Page } from 'playwright'
import type { DesktopPreferences, Message } from '../src/shared/bridge.ts'
import type { MobileBridgeState } from '../src/shared/mobile-bridge.ts'
import type {
  LibraryTreeResult,
  ProjectRecord,
} from '../src/shared/projects.ts'
import {
  initialSettings,
  setupRendererHarness,
} from './renderer-test-harness.ts'
import {
  makeTerminal as makeBaseTerminal,
  makeLocalSpaceDocs,
  makeProject,
  makeSnapshot,
} from './support/fixtures.ts'
import { installHerdrUiBridge } from './support/herdr-ui-bridge.ts'

type ErgonomicsHarness = {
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
    __ergonomicsTest?: ErgonomicsHarness
  }
}

let page: Page
const { openRenderer } = setupRendererHarness((p) => {
  page = p
})

describe('Herdr ergonomics Electron E2E', () => {
  test('Tab ghost suggestion, Cmd/Ctrl+Alt+Up/Down turn jump, empty Enter continue, local file drag-out, and Settings power toggles', async () => {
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

    const snapshot = makeSnapshot(
      [
        makeBaseTerminal('t-local', {
          title: 'Local Ergonomics Agent',
          cwd: '/fixture/local-repo',
          labels: { 'herdr.space': 'sp-ergo', 'vela.gui': '1' },
          turn: 4,
          status: { state: 'idle', app: 'claude' },
        }),
        makeBaseTerminal('ssh-box/t-remote', {
          machine: 'ssh-box',
          title: 'Remote Ergonomics Agent',
          cwd: '/srv/remote-repo',
          labels: { 'herdr.space': 'sp-remote', 'vela.gui': '1' },
          turn: 4,
          status: { state: 'idle', app: 'claude' },
        }),
      ],
      {
        socketPath: '/tmp/herdr-ergo.sock',
        version: '0.1.0',
        coreName: 'herdr-test',
        herdrAppAvailable: true,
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
          ...makeLocalSpaceDocs(['t-local'], {
            spaceId: 'sp-ergo',
            spaceName: 'Local Repo',
            folder: '/fixture/local-repo',
            tabName: 'Local Ergonomics Agent',
          }),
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
                    name: 'Remote Ergonomics Agent',
                    terminals: ['ssh-box/t-remote'],
                  },
                ],
              },
            ],
          },
        },
      },
    )

    const projectRecord = makeProject('demo-proj', 'Demo Project', {
      id: 'proj-demo',
      goal: 'Verify library drag-out',
      repos: [
        {
          id: 'repo-1',
          path: '/fixture/local-repo',
          machine: null,
          defaultBranch: 'main',
        },
      ],
      useAccountMemory: false,
      p2pEnabled: false,
      autoSleepIdleThreads: false,
      worktreeSetupScript: '.vela/worktree-setup.sh',
      createdAt: 1_700_000_000_000,
      updatedAt: 1_700_000_000_000,
    })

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

    const handle = await installHerdrUiBridge(
      page,
      {
        settings: {
          ...initialSettings,
          keepAwakeWhileAgentsWork: true,
          keepAwakeForMobile: false,
        },
        snapshot,
        transcripts: {
          't-local': {
            terminal: 't-local',
            binding: {
              kind: 'file',
              engine: 'claude',
              sessionId: 'sess-local',
              source: 'label',
            },
            messages: localMessages,
            hasEarlier: false,
            totalLines: localMessages.length,
          },
          'ssh-box/t-remote': {
            terminal: 'ssh-box/t-remote',
            binding: {
              kind: 'file',
              engine: 'claude',
              sessionId: 'sess-remote',
              source: 'label',
            },
            messages: remoteMessages,
            hasEarlier: false,
            totalLines: remoteMessages.length,
          },
        },
      },
      ({
        proj,
        libTree,
      }: {
        proj: ProjectRecord
        libTree: LibraryTreeResult
      }) => {
        const b = window.__velaTestBridge!
        const sendCalls: Array<{ terminal: string; text: string }> = []
        const dragCalls: string[] = []
        const prefPatches: Partial<DesktopPreferences>[] = []
        const eventListeners = new Set<(event: unknown) => void>()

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

        b.patchBridge({
          savePreferences: async (patch: Partial<DesktopPreferences>) => {
            prefPatches.push(patch)
            const next = { ...b.getSettings(), ...patch }
            b.setSettings(next)
            for (const fn of eventListeners)
              fn({ type: 'settings', value: structuredClone(next) })
            return structuredClone(next)
          },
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
          onEvent: (listener: (event: unknown) => void) => {
            eventListeners.add(listener)
            return () => eventListeners.delete(listener)
          },
          projects: {
            listProjects: async () => [proj],
            info: async () => ({
              project: proj,
              instructions: '',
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
          },
          mobileBridge: {
            getState: async () => structuredClone(mobileState),
            refresh: async () => structuredClone(mobileState),
            setEnabled: async (enabled: boolean) => ({
              ...mobileState,
              enabled,
            }),
            onState: () => () => {},
          },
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
          },
          integrations: {
            getBadge: async () => ({ outdatedCount: 0, brokenCount: 0 }),
          },
        })

        b.patchHerdr({
          send: async (terminal: string, text: string) => {
            sendCalls.push({ terminal, text })
            return { turn: 5, started: true, status: 'working' }
          },
          interrupt: async () => ({ outcome: 'interrupted', key: 'esc' }),
          setDraftTerminals: async () => {},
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
          getStepSummaries: async () => ({}),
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
        })

        window.__ergonomicsTest = {
          sendCalls,
          dragCalls,
          prefPatches,
          setTerminalState(address, state, opts) {
            const snap = b.getSnapshot()
            b.emitSnapshot({
              ...snap,
              terminals: snap.terminals.map((t) =>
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
            })
          },
        }
      },
      { proj: projectRecord, libTree: libraryTree },
    )

    const pageErrors: string[] = []
    const onPageError = (err: Error) =>
      pageErrors.push(err.stack ?? err.message)
    page.on('pageerror', onPageError)

    try {
      await openRenderer()

      const sidebar = page.getByLabel('Sidebar')
      const agents = sidebar.getByRole('region', { name: 'Agents' })
      await agents.waitFor({ timeout: 10_000 })
      await agents
        .getByRole('button', { name: /Local Ergonomics Agent/ })
        .click()
      const composer = page.locator('textarea[data-draft="herdr:t-local"]')
      await composer.waitFor({ state: 'visible' })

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

      const scrollBox = page
        .locator('[data-conversation-scroll="true"]')
        .first()
      await scrollBox.evaluate((el) => {
        el.scrollTop = el.scrollHeight
      })
      const initialScrollTop = await scrollBox.evaluate((el) => el.scrollTop)
      expect(initialScrollTop).toBeGreaterThan(100)

      const turnShortcutUp =
        process.platform === 'darwin'
          ? 'Meta+Alt+ArrowUp'
          : 'Control+Alt+ArrowUp'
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

      await page.getByText('Remote Ergonomics Agent').first().click()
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
          .locator(
            'button[data-herdr-attachment-chip="true"][draggable="true"]',
          )
          .count(),
      ).toBe(0)

      await page.getByText('Local Ergonomics Agent').first().click()
      await composer.waitFor({ state: 'visible' })
      await page.evaluate(() => {
        window.__ergonomicsTest?.setTerminalState('t-local', 'error', {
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
        () => (window.__ergonomicsTest?.sendCalls.length ?? 0) === 1,
      )
      await page.evaluate(() => {
        window.__ergonomicsTest?.setTerminalState('t-local', 'working', {
          turn: 4,
        })
      })
      await page.keyboard.press(
        process.platform === 'darwin' ? 'Meta+.' : 'Control+.',
      )
      await page.evaluate(() => {
        window.__ergonomicsTest?.setTerminalState('t-local', 'idle', {
          turn: 5,
        })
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
        () => (window.__ergonomicsTest?.sendCalls.length ?? 0) === 2,
      )
      expect(
        await page.evaluate(() => window.__ergonomicsTest?.sendCalls ?? []),
      ).toEqual([
        { terminal: 't-local', text: 'Continue' },
        { terminal: 't-local', text: 'Continue' },
      ])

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
          .locator(
            'button[data-library-activate="Artifacts"][draggable="true"]',
          )
          .count(),
      ).toBe(0)
      await libFileBtn.dispatchEvent('dragstart')
      await libFileBtn.click()
      await page.getByText('Preview text').waitFor({ state: 'visible' })
      await page.keyboard.press('Escape')

      expect(
        await page.evaluate(() => window.__ergonomicsTest?.dragCalls ?? []),
      ).toEqual([
        '/fixture/local-repo/reports/summary.pdf',
        '/tmp/herdr-core/files/t-local/notes.txt',
        '/fixture/.vela/projects/demo-proj/library/brief.md',
      ])

      await page.getByRole('button', { name: 'Settings', exact: true }).click()
      const agentsSwitch = page.locator(
        '[data-keep-awake-agents-switch="true"]',
      )
      await agentsSwitch.waitFor({ state: 'visible' })
      expect(await agentsSwitch.getAttribute('aria-checked')).toBe('true')
      await agentsSwitch.click()
      await page.waitForFunction(
        () =>
          window.__ergonomicsTest?.prefPatches.some(
            (p) => p.keepAwakeWhileAgentsWork === false,
          ) === true,
      )

      const mobileSwitch = page.locator(
        '[data-keep-awake-mobile-switch="true"]',
      )
      await mobileSwitch.waitFor({ state: 'visible' })
      expect(await mobileSwitch.getAttribute('aria-checked')).toBe('false')
      await mobileSwitch.click()
      await page.waitForFunction(
        () =>
          window.__ergonomicsTest?.prefPatches.some(
            (p) => p.keepAwakeForMobile === true,
          ) === true,
      )

      expect(pageErrors).toEqual([])
    } finally {
      page.off('pageerror', onPageError)
      await handle.dispose()
    }
  }, 90_000)
})
