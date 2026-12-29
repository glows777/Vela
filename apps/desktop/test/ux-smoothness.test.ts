import { expect, test } from 'bun:test'
import type { Page } from 'playwright'
import type { DesktopBridge, Message } from '../src/shared/bridge.ts'
import type {
  HerdrSnapshot,
  HerdrTerminal,
  HerdrTranscriptState,
} from '../src/shared/herdr.ts'
import type { HerdrModelState } from '../src/shared/herdr-model.ts'
import {
  initialSettings,
  setupRendererHarness,
} from './renderer-test-harness.ts'

let page: Page

const { openRenderer } = setupRendererHarness((readyPage) => {
  page = readyPage
})

function makeTerm(
  overrides: Partial<HerdrTerminal> & { address: string },
): HerdrTerminal {
  return {
    machine: null,
    engine: 'claude-code',
    name: null,
    title: overrides.address,
    labels: { 'vela.gui': '1' },
    argv: ['claude'],
    cwd: '/Users/tester/code/vela',
    state: 'live',
    created_ms: 1734480000000,
    finished_ms: null,
    pid: 1001,
    parent: null,
    cols: 120,
    rows: 36,
    keep: true,
    reason: null,
    exit_code: null,
    signal: null,
    turn: 6,
    reported: false,
    status: { state: 'idle', app: 'claude-code' },
    status_ms: 1734480100000,
    records: {},
    foreground: {
      pid: 1001,
      name: 'claude',
      argv: ['claude'],
      cwd: '/Users/tester/code/vela',
    },
    first_message: { sent: true, started: true, turn: 1 },
    template: null,
    identity: `ident-${overrides.address}`,
    ...overrides,
  }
}

function makeTranscript(
  address: string,
  count: number,
): HerdrTranscriptState<Message> {
  const messages: Message[] = []
  for (let i = 0; i < count; i++) {
    const isUser = i % 2 === 0
    messages.push({
      id: `${address}-m${i}`,
      sessionId: address,
      role: isUser ? 'user' : 'assistant',
      text: `${address} message #${i}`,
      createdAt: new Date(1734480000000 + i * 30_000).toISOString(),
    })
  }
  return {
    terminal: address,
    binding: {
      kind: 'file',
      engine: 'claude',
      sessionId: `sess-${address}`,
      source: 'label',
    },
    messages,
    hasEarlier: false,
    totalLines: count,
    model: address.includes('remote') ? 'claude-opus-4-5' : 'claude-sonnet-4-5',
    effort: 'high',
    permissionMode: 'default',
    contextUsage: { usedTokens: 96_000, maxTokens: 200_000, percent: 48 },
  }
}

function makeModel(address: string): HerdrModelState {
  const isRemote = address.includes('remote')
  return {
    terminal: address,
    via: 'claude',
    binding: `bind-${address}`,
    capabilities: { model: 'live', effort: 'live', mode: 'live' },
    current: {
      model: isRemote ? 'claude-opus-4-5' : 'claude-sonnet-4-5',
      effort: 'high',
      mode: 'default',
    },
    models: [
      {
        id: 'claude-sonnet-4-5',
        label: 'Sonnet 4.5',
        efforts: ['low', 'medium', 'high'],
      },
      {
        id: 'claude-opus-4-5',
        label: 'Opus 4.5',
        efforts: ['low', 'medium', 'high'],
      },
    ],
    efforts: ['low', 'medium', 'high'],
    modes: [{ id: 'default', label: 'Default' }],
    persistsDefault: false,
  }
}

test('smooth local/remote/project switching, #983 dialog exit safety, and polish regressions', async () => {
  const pageErrors: string[] = []
  const onPageError = (err: Error) => pageErrors.push(err.message)
  page.on('pageerror', onPageError)

  try {
    const tLocal = makeTerm({
      address: 't-local',
      title: 'Local UI Polish',
      labels: { 'herdr.space': 'sp-local', 'vela.gui': '1' },
      turn: 6,
    })
    const tRemote = makeTerm({
      address: 'gpu-box/t-remote',
      machine: 'gpu-box',
      title: 'Remote Kernel Run',
      cwd: '/srv/ml-engine',
      labels: { 'herdr.space': 'sp-remote', 'vela.gui': '1' },
      foreground: {
        pid: 2001,
        name: 'claude',
        argv: ['claude'],
        cwd: '/srv/ml-engine',
      },
      turn: 8,
    })
    const tUnbound = makeTerm({
      address: 'gpu-box/t-unbound',
      machine: 'gpu-box',
      title: 'Remote Unbound',
      cwd: '/srv/ml-engine',
      labels: { 'herdr.space': 'sp-remote' },
      foreground: {
        pid: 2002,
        name: 'claude',
        argv: ['claude'],
        cwd: '/srv/ml-engine',
      },
      turn: 3,
    })

    const herdrSnapshot: HerdrSnapshot = {
      connection: 'connected',
      socketPath: '/tmp/isolated-herdr.sock',
      version: '0.1.23',
      coreName: 'herdr-core',
      features: ['docs', 'transcripts'],
      terminals: [tLocal, tRemote, tUnbound],
      machines: [
        { name: 'gpu-box', state: 'connected', version: '0.1.23', error: null },
      ],
      docs: {
        '': {
          machine: null,
          version: 1,
          spaces: [
            {
              id: 'sp-local',
              name: 'vela',
              folder: '/Users/tester/code/vela',
              tabs: [
                {
                  id: 'tab-l',
                  name: 'Local UI Polish',
                  terminals: ['t-local'],
                },
              ],
            },
          ],
        },
        'gpu-box': {
          machine: 'gpu-box',
          version: 1,
          spaces: [
            {
              id: 'sp-remote',
              name: 'ml-engine',
              folder: '/srv/ml-engine',
              tabs: [
                {
                  id: 'tab-r',
                  name: 'Remote Kernel Run',
                  terminals: ['gpu-box/t-remote'],
                },
                {
                  id: 'tab-u',
                  name: 'Remote Unbound',
                  terminals: ['gpu-box/t-unbound'],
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

    const transcripts: Record<string, HerdrTranscriptState<Message>> = {
      't-local': makeTranscript('t-local', 14),
      'gpu-box/t-remote': makeTranscript('gpu-box/t-remote', 16),
      'gpu-box/t-unbound': {
        terminal: 'gpu-box/t-unbound',
        binding: { kind: 'unbound', engine: 'claude', reason: 'not_found' },
        messages: [],
        hasEarlier: false,
        totalLines: 0,
      },
    }
    const boundUnboundTranscript = makeTranscript('gpu-box/t-unbound', 2)
    const models: Record<string, HerdrModelState> = {
      't-local': makeModel('t-local'),
      'gpu-box/t-remote': makeModel('gpu-box/t-remote'),
      'gpu-box/t-unbound': makeModel('gpu-box/t-unbound'),
    }

    const sessionMsg: Message = {
      id: 'proj-m1',
      sessionId: 'sess-proj',
      role: 'user',
      text: 'Inspect screenshot',
      createdAt: '2026-12-18T00:00:00Z',
      images: [{ source: 'original', name: 'preview.png' }],
    }
    const tinyPngDataUrl =
      'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8/5+hHgAHggJ/PchI7wAAAABJRU5ErkJggg=='

    await page.addInitScript(
      ({
        settings,
        herdr,
        transcriptMap,
        boundUnbound,
        modelMap,
        projMsg,
        pngUrl,
      }) => {
        const projects = [
          {
            id: 'proj-1',
            channel: 'local',
            cwd: '/Users/tester/code/vela',
            name: 'Vela',
            hubSessionId: 'sess-proj',
          },
        ]
        const sessions = [
          {
            channel: 'local',
            sessionId: 'sess-proj',
            chatId: 'proj-1',
            chatKind: 'direct',
            projectId: 'proj-1',
            isHub: true,
            task: 'Main session',
            state: 'done',
            requester: { id: 'u1', name: 'Tester' },
            updatedAt: '2026-12-18T00:00:00Z',
            hasActivity: true,
          },
        ]
        let currentSettings = { ...settings }
        const noop = () => () => {}
        const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
        let resolveStaleBind: (() => void) | null = null
        let resolveStaleCommands: (() => void) | null = null
        let rejectStaleOpen: (() => void) | null = null
        ;(window as unknown as Record<string, unknown>).__uxRace = {
          settleStale: () => {
            resolveStaleBind?.()
            resolveStaleBind = null
            resolveStaleCommands?.()
            resolveStaleCommands = null
            rejectStaleOpen?.()
            rejectStaleOpen = null
          },
        }
        window.vela = {
          settings: async () => currentSettings,
          savePreferences: async (patch: Record<string, unknown>) => {
            currentSettings = { ...currentSettings, ...patch }
            return currentSettings
          },
          saveModel: async () => currentSettings,
          channels: async () => [
            { name: 'local', description: 'Local' },
            { name: 'lark', description: 'Lark' },
          ],
          connection: async () => ({ connected: true }),
          legacyProjects: async () => projects,
          sessions: async (ch: string, pid?: string) =>
            sessions.filter(
              (s) => s.channel === ch && (!pid || s.projectId === pid),
            ),
          messages: async ({ sessionId }: { sessionId: string }) => {
            await sleep(40)
            return {
              messages: sessionId === 'sess-proj' ? [projMsg] : [],
              earlier: false,
            }
          },
          ensureProjectHub: async ({ projectId }: { projectId: string }) =>
            projects.find((p) => p.id === projectId),
          branchInfo: async () => ({
            native: false,
            busy: false,
            leafId: null,
            canClone: false,
            entries: [],
          }),
          inspectSession: async (sessionId: string) => ({
            sessionId,
            cwd: '/Users/tester/code/vela',
            modelLabel: 'test-provider/original',
            thinkingLevel: 'medium',
            availableThinkingLevels: ['off', 'low', 'medium', 'high'],
            usage: {
              tokens: 0,
              contextWindow: 200_000,
              percent: 0,
              costTotal: 0,
            },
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
            thinkingLevels: ['off', 'low', 'medium', 'high'],
          }),
          listApprovals: async () => [],
          listEnvironments: async () => [],
          listPreviousMainConversations: async (sessionId: string) => ({
            sessionId,
            isActiveEmpty: false,
            latestResetAt: null,
            conversations: [],
          }),
          readUserImage: async () => pngUrl,
          onEvent: noop,
          onNavigateSession: noop,
          onOpenSettings: noop,
          onUpdate: noop,
          onUpdateSnapshot: noop,
          restoreUpdate: async () => undefined,
          update: async () => ({
            version: '0.14.7',
            core: '0.13.3',
            automatic: false,
            phase: 'idle',
            disabled: true,
            message: '',
          }),
          copyMessageCode: async () => undefined,
          showContextMenu: async () => null,
          herdr: {
            getSnapshot: async () => herdr,
            onSnapshot: noop,
            onNavigateTerminal: noop,
            getTranscript: async (addr: string) => {
              await sleep(addr.includes('remote') ? 160 : 50)
              return transcriptMap[addr]
            },
            onTranscriptUpdate: noop,
            onLivePreview: noop,
            unwatchTranscript: async () => undefined,
            getModelControl: async (addr: string) => {
              await sleep(addr.includes('remote') ? 90 : 30)
              return modelMap[addr] ?? null
            },
            listCommands: async (addr: string) => {
              if (addr === 'gpu-box/t-remote') {
                await new Promise<void>((resolve) => {
                  resolveStaleCommands = resolve
                })
                return [
                  {
                    name: 'stale-remote-cmd',
                    description: 'Should never bleed into t-local',
                    source: 'builtin',
                  },
                ]
              }
              return [
                {
                  name: 'compact',
                  description: 'Compact conversation',
                  source: 'builtin',
                },
              ]
            },
            listTranscriptCandidates: async () => [
              {
                engine: 'claude',
                sessionId: 'sess-unbound-1',
                path: '/srv/unbound.jsonl',
                title: 'Unbound session candidate',
              },
            ],
            bindTranscript: async (addr: string) => {
              await new Promise<void>((resolve) => {
                resolveStaleBind = resolve
              })
              transcriptMap[addr] = boundUnbound
              return boundUnbound
            },
            askSideChat: async () => ({
              ok: true,
              answer:
                'Side chat answer scales cleanly.\n\n- The renderer wipes state to null on every switch.\n- Removing key plus adding a renderer LRU cache fixes the flash.',
              via: 'direct',
              thread: { engine: 'claude', id: 'side-1' },
            }),
            attach: async () => ({
              terminal: herdr.terminals[0],
              automaticInput: false,
              resizeNotifications: false,
              write: () => undefined,
              resize: () => undefined,
              focus: () => undefined,
              ack: () => undefined,
              close: async () => undefined,
            }),
            setActiveTerminal: async () => undefined,
            markSeen: async () => undefined,
            openInHerdr: async (addr: string) => {
              if (addr === 'gpu-box/t-unbound') {
                await new Promise<void>((_, reject) => {
                  rejectStaleOpen = () => reject(new Error('Stale open failed'))
                })
              }
            },
            send: async () => undefined,
            interrupt: async () => undefined,
            readAttachmentImage: async () => undefined,
          },
        } as unknown as DesktopBridge
      },
      {
        settings: initialSettings,
        herdr: herdrSnapshot,
        transcriptMap: transcripts,
        boundUnbound: boundUnboundTranscript,
        modelMap: models,
        projMsg: sessionMsg,
        pngUrl: tinyPngDataUrl,
      },
    )

    await openRenderer()
    const sidebar = page.getByLabel('Sidebar', { exact: true })

    // 1. Open Local Claude and verify loaded.
    await sidebar.locator('button[title*="(t-local)"]').click()
    await page.getByText('t-local message #13', { exact: true }).waitFor()
    await page
      .locator('button[aria-label="Model"]')
      .filter({ hasText: 'Sonnet 4.5' })
      .waitFor()

    // Open slash menu in Local Claude to verify cross-chat reset when switching without key remount.
    const composer = page.locator('textarea[data-draft="herdr:t-local"]')
    await composer.fill('/')
    await page
      .locator('[role="listbox"][aria-label="Slash commands"]')
      .waitFor()

    // Helper to record rAF frames across a switch.
    const recordSwitch = async (
      trigger: () => Promise<void>,
      durationMs: number,
    ) => {
      const donePromise = page.evaluate(
        (ms) =>
          new Promise<{
            minOpacity: number
            droppedComposer: boolean
            flashedEmptyStage: boolean
            droppedTermBtn: boolean
            flashedLoading: boolean
            droppedModelBtn: boolean
            droppedEffortBtn: boolean
            composerYs: number[]
          }>((resolve) => {
            const frames: Array<{
              opacity: number
              hasComposer: boolean
              composerY: number
              hasEmpty: boolean
              hasTerm: boolean
              hasLoading: boolean
              hasModel: boolean
              hasEffort: boolean
            }> = []
            const start = performance.now()
            const sample = () => {
              const pane = document.querySelector('#root > div')?.children[1]
              const textarea = document.querySelector('textarea[data-draft]')
              frames.push({
                opacity: pane ? Number(getComputedStyle(pane).opacity) : 1,
                hasComposer: Boolean(textarea),
                composerY: textarea
                  ? Math.round(textarea.getBoundingClientRect().top)
                  : -1,
                hasEmpty: Boolean(
                  document.querySelector('[data-herdr-empty-stage="true"]'),
                ),
                hasTerm: Boolean(
                  document.querySelector(
                    'header [role="radiogroup"][aria-label="View mode"] input[value="terminal"]',
                  ),
                ),
                hasLoading: Boolean(
                  document.body.textContent?.includes('Loading transcript…'),
                ),
                hasModel: Boolean(
                  document.querySelector('button[aria-label="Model"]'),
                ),
                hasEffort: Boolean(
                  document.querySelector(
                    'button[aria-label="Reasoning effort"]',
                  ),
                ),
              })
              if (performance.now() - start < ms) {
                requestAnimationFrame(sample)
              } else {
                resolve({
                  minOpacity: Math.min(...frames.map((f) => f.opacity)),
                  droppedComposer: frames.some((f) => !f.hasComposer),
                  flashedEmptyStage: frames.some((f) => f.hasEmpty),
                  droppedTermBtn: frames.some((f) => !f.hasTerm),
                  flashedLoading: frames.some((f) => f.hasLoading),
                  droppedModelBtn: frames.some((f) => !f.hasModel),
                  droppedEffortBtn: frames.some((f) => !f.hasEffort),
                  composerYs: Array.from(
                    new Set(
                      frames.map((f) => f.composerY).filter((y) => y >= 0),
                    ),
                  ),
                })
              }
            }
            requestAnimationFrame(sample)
          }),
        durationMs,
      )
      await trigger()
      return donePromise
    }

    // 2. Cold Local -> Remote GUI switch (turn=8, 160ms latency): ZERO empty-stage hero flash,
    // ZERO composer drop/jump, ZERO topbar Terminal drop, ZERO pane opacity dip, slash menu cleared.
    const coldSwitch = await recordSwitch(
      () => sidebar.locator('button[title*="(gpu-box/t-remote)"]').click(),
      260,
    )
    await page
      .getByText('gpu-box/t-remote message #15', { exact: true })
      .waitFor()
    await page
      .locator('button[aria-label="Model"]')
      .filter({ hasText: 'Opus 4.5' })
      .waitFor()
    expect(coldSwitch.minOpacity).toBe(1)
    expect(coldSwitch.droppedComposer).toBe(false)
    expect(coldSwitch.flashedEmptyStage).toBe(false)
    expect(coldSwitch.droppedTermBtn).toBe(false)
    expect(coldSwitch.composerYs.length).toBe(1)
    // Slash menu from t-local must not bleed into gpu-box/t-remote.
    expect(
      await page
        .locator('[role="listbox"][aria-label="Slash commands"]')
        .count(),
    ).toBe(0)

    // 3. Warm Remote -> Local switch: Frame-0 instant cache hit (0 loading flash, 0 model/effort drop).
    const warmSwitch = await recordSwitch(
      () => sidebar.locator('button[title*="(t-local)"]').click(),
      140,
    )
    expect(warmSwitch.minOpacity).toBe(1)
    expect(warmSwitch.droppedComposer).toBe(false)
    expect(warmSwitch.flashedEmptyStage).toBe(false)
    expect(warmSwitch.flashedLoading).toBe(false)
    expect(warmSwitch.droppedTermBtn).toBe(false)
    expect(warmSwitch.droppedModelBtn).toBe(false)
    expect(warmSwitch.droppedEffortBtn).toBe(false)
    expect(warmSwitch.composerYs.length).toBe(1)

    // 3b. Cross-agent race guard: in-flight bindTranscript, listCommands, and failing openInHerdr
    // from other agents must never overwrite t-local's messages, slash commands, or notice banner.
    await sidebar.locator('button[title*="(gpu-box/t-unbound)"]').click()
    await page.getByRole('button', { name: 'Bind transcript' }).click()
    await page
      .getByRole('button', { name: /Unbound session candidate/ })
      .click()
    await page.locator('header button[aria-label="More actions"]').click()
    await page.getByRole('menuitem', { name: 'Open in Herdr' }).click()
    await sidebar.locator('button[title*="(t-local)"]').click()
    await page.getByText('t-local message #13', { exact: true }).waitFor()
    await page.evaluate(() => {
      ;(
        window as unknown as { __uxRace?: { settleStale: () => void } }
      ).__uxRace?.settleStale()
    })
    await page.waitForTimeout(60)
    expect(
      await page.getByText('t-local message #13', { exact: true }).count(),
    ).toBe(1)
    expect(
      await page
        .getByText('gpu-box/t-unbound message #1', { exact: true })
        .count(),
    ).toBe(0)
    expect(await page.getByText('Stale open failed').count()).toBe(0)
    const localSlashCheck = page.locator('textarea[data-draft="herdr:t-local"]')
    await localSlashCheck.fill('/')
    const slashBox = page.locator(
      '[role="listbox"][aria-label="Slash commands"]',
    )
    await slashBox.waitFor()
    expect(await slashBox.textContent()).toContain('/compact')
    expect(await slashBox.textContent()).not.toContain('stale-remote-cmd')
    await localSlashCheck.fill('')

    // 4. Verify primitives.css `both` fill-mode on incoming user message animation (#17).
    const fillMode = await page.evaluate(() => {
      const host = document.createElement('div')
      host.className = 'vela-conversation'
      const msg = document.createElement('article')
      msg.dataset.role = 'user'
      msg.dataset.enter = 'true'
      host.appendChild(msg)
      document.body.appendChild(host)
      const mode = getComputedStyle(msg).animationFillMode
      host.remove()
      return mode
    })
    expect(fillMode).toBe('both')

    // 5. Verify XL text-size scales /btw side-chat question font-size to 18px, clamps cleanly at 800x600
    // with unobstructed "Show more" button, and 800x600 topbar title isn't crushed.
    const localComposer = page.locator('textarea[data-draft="herdr:t-local"]')
    await localComposer.fill('/btw Why does switching flash?')
    await localComposer.press('Enter')
    await page
      .getByText('Side chat answer scales cleanly.', { exact: true })
      .waitFor()
    await page.evaluate(() => {
      document.documentElement.style.setProperty(
        '--vela-chat-text-size',
        '18px',
      )
    })
    const sideQSize = await page.evaluate(() => {
      const p = document.querySelector<HTMLElement>('[data-side-chat-card] p')
      return p ? getComputedStyle(p).fontSize : ''
    })
    expect(sideQSize).toBe('18px')

    await page.setViewportSize({ width: 800, height: 600 })
    const showMoreBtn = page
      .locator('[data-side-chat-card]')
      .getByRole('button', { name: 'Show more', exact: true })
    await showMoreBtn.waitFor()
    const narrowCheck = await page.evaluate(() => {
      const h1 = document.querySelector<HTMLElement>('header h1')
      const card = document.querySelector<HTMLElement>('[data-side-chat-card]')
      const form = card?.querySelector<HTMLElement>('form')
      const more = Array.from(card?.querySelectorAll('button') ?? []).find(
        (btn) => btn.textContent?.trim() === 'Show more',
      )
      return {
        titleWidth: h1 ? Math.round(h1.getBoundingClientRect().width) : 0,
        moreBottom: more ? Math.round(more.getBoundingClientRect().bottom) : 0,
        formTop: form ? Math.round(form.getBoundingClientRect().top) : 0,
      }
    })
    expect(narrowCheck.titleWidth).toBeGreaterThanOrEqual(80)
    expect(narrowCheck.moreBottom).toBeGreaterThan(0)
    expect(narrowCheck.moreBottom).toBeLessThanOrEqual(narrowCheck.formTop)
    await page.setViewportSize({ width: 1280, height: 800 })

    // 6. #983 Stress: rapid mid-enter Escape on NewAgentDialog (DialogContent) & CommandPalette.
    const newAgentBtn = sidebar.getByRole('button', {
      name: 'New agent',
      exact: true,
    })
    for (let i = 0; i < 8; i++) {
      await newAgentBtn.click()
      await page.getByRole('dialog').waitFor()
      await page.waitForTimeout(15 + (i % 3) * 10)
      await page.keyboard.press('Escape')
      await page.getByRole('dialog').waitFor({ state: 'detached' })
    }

    const mod = process.platform === 'darwin' ? 'Meta' : 'Control'
    for (let i = 0; i < 6; i++) {
      await page.keyboard.press(`${mod}+k`)
      await page.getByRole('dialog').waitFor()
      await page.waitForTimeout(15 + (i % 2) * 15)
      await page.keyboard.press('Escape')
      await page.getByRole('dialog').waitFor({ state: 'detached' })
    }

    // 7. Reduced-motion synchronous dialog unmount check.
    await page.emulateMedia({ reducedMotion: 'reduce' })
    await page.keyboard.press(`${mod}+k`)
    await page.getByRole('dialog').waitFor()
    await page.keyboard.press('Escape')
    await page.getByRole('dialog').waitFor({ state: 'detached' })
    expect(await page.getByRole('dialog').count()).toBe(0)
    await page.emulateMedia({ reducedMotion: 'no-preference' })

    expect(pageErrors).toEqual([])
  } finally {
    page.off('pageerror', onPageError)
  }
}, 45_000)

test('CommandPalette initial highlight, zero hover flicker, and monotonic scroll tracking (#1318)', async () => {
  const pageErrors: string[] = []
  const onPageError = (err: Error) => pageErrors.push(err.message)
  page.on('pageerror', onPageError)

  const terminals = Array.from({ length: 30 }, (_, idx) =>
    makeTerm({
      address: `remote/t-${idx}`,
      machine: 'gpu-box',
      title: `Session ${idx}`,
      labels: { 'vela.gui': '1' },
      status: { state: idx < 3 ? 'running' : 'idle', app: 'claude-code' },
      status_ms: 1734480100000 - idx * 1000,
    }),
  )
  const herdrSnapshot: HerdrSnapshot = {
    connection: 'connected',
    socketPath: '/tmp/isolated-herdr.sock',
    version: '0.1.23',
    coreName: 'herdr-core',
    features: ['docs', 'transcripts'],
    terminals,
    machines: [
      { name: 'gpu-box', state: 'connected', version: '0.1.23', error: null },
    ],
    docs: {},
    templates: [],
    herdrAppAvailable: true,
    sessionTitles: {},
  }

  const script = await page.addInitScript(
    ({ settings, herdr }) => {
      const noop = () => () => {}
      window.vela = {
        ...window.vela,
        settings: async () => ({
          ...settings,
          theme: 'light',
          themePreset: 'mono',
        }),
        savePreferences: async (patch: Record<string, unknown>) => ({
          ...settings,
          ...patch,
        }),
        saveModel: async () => settings,
        channels: async () => [{ name: 'local', description: 'Local' }],
        connection: async () => ({ connected: true }),
        onEvent: noop,
        onNavigateSession: noop,
        onOpenSettings: noop,
        onUpdate: noop,
        onUpdateSnapshot: noop,
        restoreUpdate: async () => undefined,
        update: async () => ({
          version: '0.16.1',
          core: '0.14.0',
          automatic: false,
          phase: 'idle',
          disabled: true,
          message: '',
        }),
        showContextMenu: async () => null,
        projects: { list: async () => [], onChanged: noop, onEvent: noop },
        herdr: {
          getSnapshot: async () => herdr,
          onSnapshot: noop,
          onNavigateTerminal: noop,
          getTranscript: async () => null,
          onTranscriptUpdate: noop,
          onLivePreview: noop,
          unwatchTranscript: async () => undefined,
          getModelControl: async () => null,
          listCommands: async () => [],
          setActiveTerminal: async () => undefined,
          markSeen: async () => undefined,
          getSettings: async () => ({}),
          onSettings: noop,
        },
      } as unknown as DesktopBridge
    },
    { settings: initialSettings, herdr: herdrSnapshot },
  )

  try {
    await openRenderer()
    const mod = process.platform === 'darwin' ? 'Meta' : 'Control'
    const dialog = page.getByRole('dialog')
    const options = page.locator(
      '[role="dialog"] [role="listbox"] [role="option"]',
    )

    // 1. Opening Cmd+K immediately paints the active highlight aligned on option 0.
    await page.keyboard.press(`${mod}+k`)
    await dialog.waitFor()
    await options.first().waitFor()
    const initial = await page.evaluate(() => {
      const listbox = document.querySelector<HTMLElement>(
        '[role="dialog"] [role="listbox"]',
      )!
      const content = listbox.firstElementChild as HTMLElement
      const highlight = content.firstElementChild as HTMLElement
      const firstOpt = listbox.querySelector<HTMLElement>('[role="option"]')!
      const hlRect = highlight.getBoundingClientRect()
      const optRect = firstOpt.getBoundingClientRect()
      return {
        opacity: Number(getComputedStyle(highlight).opacity),
        height: Math.round(hlRect.height),
        topDelta: Math.abs(hlRect.top - optRect.top),
      }
    })
    expect(initial.opacity).toBe(1)
    expect(initial.height).toBeGreaterThanOrEqual(28)
    expect(initial.topDelta).toBeLessThanOrEqual(1.5)

    // Helper: sample every rAF frame while driving pointer/keyboard navigation.
    const samplePaletteFrames = async (drive: () => Promise<void>) => {
      await page.evaluate(() => {
        const listbox = document.querySelector<HTMLElement>(
          '[role="dialog"] [role="listbox"]',
        )!
        const content = listbox.firstElementChild as HTMLElement
        const highlight = content.firstElementChild as HTMLElement
        const frames: Array<{
          scrollTop: number
          hlTop: number
          hlHeight: number
          hlOpacity: number
          hoveredBg: string | null
          activeBg: string | null
        }> = []
        let active = true
        const tick = () => {
          const hovered = listbox.querySelector<HTMLElement>(
            '[role="option"]:hover',
          )
          const selected = listbox.querySelector<HTMLElement>(
            '[role="option"][aria-selected="true"]',
          )
          const hlRect = highlight.getBoundingClientRect()
          frames.push({
            scrollTop: listbox.scrollTop,
            hlTop: hlRect.top,
            hlHeight: hlRect.height,
            hlOpacity: Number(getComputedStyle(highlight).opacity),
            hoveredBg: hovered
              ? getComputedStyle(hovered).backgroundColor
              : null,
            activeBg: selected
              ? getComputedStyle(selected).backgroundColor
              : null,
          })
          if (active) requestAnimationFrame(tick)
        }
        requestAnimationFrame(tick)
        ;(
          window as unknown as { __stopPaletteSample?: () => typeof frames }
        ).__stopPaletteSample = () => {
          active = false
          return frames
        }
      })
      let frames: Array<{
        scrollTop: number
        hlTop: number
        hlHeight: number
        hlOpacity: number
        hoveredBg: string | null
        activeBg: string | null
      }> = []
      try {
        await drive()
      } finally {
        frames = await page.evaluate(() => {
          const win = window as unknown as {
            __stopPaletteSample?: () => typeof frames
          }
          const collected = win.__stopPaletteSample?.() ?? []
          delete win.__stopPaletteSample
          return collected
        })
      }
      return frames
    }

    // 2. Smooth pointer sweep across rows produces zero secondary :hover backgrounds or opacity drops.
    const b0 = (await options.nth(0).boundingBox())!
    const b7 = (await options.nth(7).boundingBox())!
    const sweepFrames = await samplePaletteFrames(async () => {
      await page.mouse.move(b0.x + 120, b0.y + 16)
      await page.mouse.move(b0.x + 120, b7.y + 16, { steps: 20 })
      await page.waitForTimeout(200)
    })
    expect(sweepFrames.length).toBeGreaterThan(5)
    expect(
      sweepFrames.filter(
        (f) => f.hoveredBg !== null && f.hoveredBg !== 'rgba(0, 0, 0, 0)',
      ),
    ).toEqual([])
    expect(
      sweepFrames.filter(
        (f) => f.activeBg !== null && f.activeBg !== 'rgba(0, 0, 0, 0)',
      ),
    ).toEqual([])
    expect(sweepFrames.some((f) => f.hlOpacity < 0.99 || f.hlHeight < 20)).toBe(
      false,
    )

    // 3. Rapid ArrowDown scrolling while pointer rests inside the palette keeps zero :hover flash
    // and zero backward viewport sawtooth jumps across scroll boundaries.
    const b4 = (await options.nth(4).boundingBox())!
    await page.mouse.move(b4.x + 120, b4.y + 16)
    await page.waitForTimeout(160)
    const scrollFrames = await samplePaletteFrames(async () => {
      for (let i = 0; i < 16; i++) {
        await page.keyboard.press('ArrowDown')
        await page.waitForTimeout(30)
      }
      await page.waitForTimeout(200)
    })
    const maxScrollTop = Math.max(...scrollFrames.map((f) => f.scrollTop))
    expect(maxScrollTop).toBeGreaterThan(100)
    expect(
      scrollFrames.filter(
        (f) => f.hoveredBg !== null && f.hoveredBg !== 'rgba(0, 0, 0, 0)',
      ),
    ).toEqual([])
    let maxBackwardJump = 0
    for (let i = 1; i < scrollFrames.length; i++) {
      const prev = scrollFrames[i - 1]!
      const cur = scrollFrames[i]!
      if (cur.scrollTop > prev.scrollTop) {
        maxBackwardJump = Math.max(maxBackwardJump, prev.hlTop - cur.hlTop)
      }
    }
    expect(maxBackwardJump).toBeLessThanOrEqual(2)

    // 4. Closing while scrolled & reopening immediately resets to option 0 at scrollTop 0 with highlight aligned.
    await page.keyboard.press('Escape')
    await dialog.waitFor({ state: 'detached' })
    await page.keyboard.press(`${mod}+k`)
    await dialog.waitFor()
    await options.first().waitFor()
    const reopened = await page.evaluate(() => {
      const listbox = document.querySelector<HTMLElement>(
        '[role="dialog"] [role="listbox"]',
      )!
      const content = listbox.firstElementChild as HTMLElement
      const highlight = content.firstElementChild as HTMLElement
      const firstOpt = listbox.querySelector<HTMLElement>('[role="option"]')!
      return {
        scrollTop: listbox.scrollTop,
        firstSelected: firstOpt.getAttribute('aria-selected'),
        opacity: Number(getComputedStyle(highlight).opacity),
        topDelta: Math.abs(
          highlight.getBoundingClientRect().top -
            firstOpt.getBoundingClientRect().top,
        ),
      }
    })
    expect(reopened.scrollTop).toBe(0)
    expect(reopened.firstSelected).toBe('true')
    expect(reopened.opacity).toBe(1)
    expect(reopened.topDelta).toBeLessThanOrEqual(1.5)

    await page.keyboard.press('Escape')
    await dialog.waitFor({ state: 'detached' })
    expect(pageErrors).toEqual([])
  } finally {
    await script.dispose()
    page.off('pageerror', onPageError)
  }
}, 45_000)
