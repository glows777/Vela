import { expect, test } from 'bun:test'
import type { Page } from 'playwright'
import type { DesktopBridge, Message } from '../src/shared/bridge.ts'
import type {
  HerdrBridge,
  HerdrSnapshot,
  HerdrTerminal,
  HerdrTranscriptState,
} from '../src/shared/herdr.ts'
import {
  initialSettings,
  setupRendererHarness,
} from './renderer-test-harness.ts'

let page: Page
const { openRenderer } = setupRendererHarness((p) => {
  page = p
})

declare global {
  interface Window {
    __msgActionTest?: {
      copied: string[]
      herdrSends: Array<{ terminal: string; text: string }>
      herdrKeys: Array<{ terminal: string; keys: string[] }>
      herdrRewinds: Array<{
        terminal: string
        messageId: string
        mode: string
      }>
      herdrResends: Array<{
        terminal: string
        messageId: string
        text: string
      }>
      herdrBranches: Array<{
        terminal: string
        messageId?: string
        mode: 'after' | 'before'
      }>
      failNextResend: boolean
      nextPreviewUnavailable: boolean
      navigateTerminal: (address: string) => void
    }
  }
}

function makeTerminal(
  address: string,
  engine: string,
  overrides: Partial<HerdrTerminal> = {},
): HerdrTerminal {
  const now = Date.UTC(2026, 11, 20, 12, 0, 0)
  return {
    address,
    machine: null,
    engine,
    name: null,
    title: `${engine} session`,
    labels: { 'herdr.space': 'sp-vela' },
    argv: [engine],
    cwd: '/fixture/vela',
    state: 'live',
    created_ms: now - 300_000,
    finished_ms: null,
    pid: 2000,
    parent: null,
    cols: 120,
    rows: 40,
    keep: true,
    reason: null,
    exit_code: null,
    signal: null,
    turn: 2,
    reported: true,
    status: { state: 'done', app: engine },
    status_ms: now - 5_000,
    records: {},
    foreground: null,
    first_message: null,
    template: null,
    identity: `id-${address}`,
    ...overrides,
  }
}

async function installActionsFixture() {
  const terminals: HerdrTerminal[] = [
    makeTerminal('t-claude', 'claude', { title: 'Claude Agent' }),
    makeTerminal('t-codex', 'codex', { title: 'Codex Agent' }),
    makeTerminal('t-pi', 'pi', { title: 'Pi Agent' }),
    makeTerminal('t-vela', 'vela', { title: 'Vela Agent' }),
    makeTerminal('t-agy', 'agy', { title: 'AGY Agent' }),
    makeTerminal('box:t-remote', 'claude', {
      title: 'Remote Claude',
      machine: 'box',
    }),
    makeTerminal('box:t-remote-agy', 'agy', {
      title: 'Remote AGY',
      machine: 'box',
    }),
    makeTerminal('box:t-remote-vela', 'vela', {
      title: 'Remote Vela',
      machine: 'box',
    }),
    makeTerminal('t-busy', 'claude', {
      title: 'Working Claude',
      status: { state: 'working', app: 'claude', msg: 'Running tests' },
    }),
    makeTerminal('t-done', 'claude', {
      title: 'Finished Claude',
      state: 'finished',
      finished_ms: Date.UTC(2026, 11, 20, 12, 5, 0),
      status: { state: 'done', app: 'claude' },
    }),
  ]

  const herdrSnapshot: HerdrSnapshot = {
    connection: 'connected',
    socketPath: '/tmp/herdr.sock',
    version: '0.1.24',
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
            folder: '/fixture/vela',
            tabs: [
              {
                id: 'tab-1',
                name: 'main',
                terminals: terminals.map((t) => t.address),
              },
            ],
          },
        ],
      },
    },
    terminals,
  }

  return page.addInitScript(
    ({ settings, herdrSnapshot }) => {
      const copied: string[] = []
      const herdrSends: Array<{ terminal: string; text: string }> = []
      const herdrKeys: Array<{ terminal: string; keys: string[] }> = []
      const herdrRewinds: Array<{
        terminal: string
        messageId: string
        mode: string
      }> = []
      const herdrResends: Array<{
        terminal: string
        messageId: string
        text: string
      }> = []
      const herdrBranches: Array<{
        terminal: string
        messageId?: string
        mode: 'after' | 'before'
      }> = []
      const navListeners = new Set<(address: string) => void>()
      const snapListeners = new Set<(snap: HerdrSnapshot) => void>()
      const liveSnapshot: HerdrSnapshot = structuredClone(herdrSnapshot)
      const publishSnapshot = () => {
        const clone = structuredClone(liveSnapshot)
        for (const listener of snapListeners) listener(clone)
      }
      const addMockTerminal = (
        baseAddr: string,
        nextAddr: string,
        titleSuffix: string,
      ) => {
        const base =
          liveSnapshot.terminals.find((t) => t.address === baseAddr) ??
          liveSnapshot.terminals[0]!
        const spawned: HerdrTerminal = {
          ...structuredClone(base),
          address: nextAddr,
          title: `${base.title} (${titleSuffix})`,
          identity: `id-${nextAddr}`,
        }
        liveSnapshot.terminals = [
          ...liveSnapshot.terminals.filter((t) => t.address !== nextAddr),
          spawned,
        ]
        transcripts[nextAddr] = structuredClone(transcripts[baseAddr]!)
        transcripts[nextAddr]!.terminal = nextAddr
        publishSnapshot()
        return spawned
      }

      const state = {
        copied,
        herdrSends,
        herdrKeys,
        herdrRewinds,
        herdrResends,
        herdrBranches,
        failNextResend: false,
        nextPreviewUnavailable: false,
        navigateTerminal: (address: string) => {
          for (const listener of navListeners) listener(address)
        },
      }
      window.__msgActionTest = state

      const transcripts: Record<string, HerdrTranscriptState<Message>> = {}
      for (const term of herdrSnapshot.terminals) {
        transcripts[term.address] = {
          terminal: term.address,
          binding: {
            kind: 'file',
            engine: term.engine as 'claude' | 'codex' | 'pi' | 'agy' | 'vela',
            sessionId: `sid-${term.address}`,
            source: 'pid',
          },
          messages: [
            {
              id: `${term.address}-u1`,
              sessionId: term.address,
              role: 'user',
              text: `Prompt for **${term.engine}**`,
              createdAt: '2026-12-20T10:10:00.000Z',
            },
            {
              id: `${term.address}-a1`,
              sessionId: term.address,
              role: 'assistant',
              text: `Reply from **${term.engine}** with \`code\`.`,
              createdAt: '2026-12-20T10:11:00.000Z',
            },
          ],
          hasEarlier: false,
          totalLines: 2,
        }
      }

      const bridge: Partial<DesktopBridge> = {
        settings: async () => ({ ...settings, homeDir: '/fixture/home' }),
        copyMessageCode: async (text) => {
          copied.push(text)
        },
        onEvent: () => () => {},
        onOpenSettings: () => () => {},
        herdr: {
          getSnapshot: async () => structuredClone(liveSnapshot),
          onSnapshot: (listener) => {
            snapListeners.add(listener)
            return () => snapListeners.delete(listener)
          },
          reconnect: async () => {},
          run: async () => liveSnapshot.terminals[0]!,
          get: async (addr) =>
            liveSnapshot.terminals.find((t) => t.address === addr)!,
          kill: async (addr) =>
            liveSnapshot.terminals.find((t) => t.address === addr)!,
          rm: async () => {},
          label: async (addr) =>
            liveSnapshot.terminals.find((t) => t.address === addr)!,
          rename: async (addr) =>
            liveSnapshot.terminals.find((t) => t.address === addr)!,
          markSeen: async () => {},
          markUnread: async () => {},
          setPinned: async (addr) =>
            liveSnapshot.terminals.find((t) => t.address === addr)!,
          send: async (terminal, text) => {
            herdrSends.push({ terminal, text })
            return { turn: 3, started: true, status: 'working' }
          },
          keys: async (terminal, keys) => {
            herdrKeys.push({ terminal, keys })
            return { turn: 3, status: 'idle' }
          },
          interrupt: async () => ({ outcome: 'sent', key: 'ctrl+c' }),
          put: async () => ({ path: '/tmp/file', bytes: 4 }),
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
            throw Error('no machines')
          },
          machineAdd: async () => {
            throw Error('no machines')
          },
          machineRename: async () => {
            throw Error('no machines')
          },
          machineRm: async () => {},
          attach: async (opts) => ({
            terminal:
              herdrSnapshot.terminals.find(
                (t) => t.address === opts.terminal,
              ) ?? herdrSnapshot.terminals[0]!,
            automaticInput: false,
            resizeNotifications: false,
            write: () => {},
            resize: () => {},
            focus: () => {},
            ack: () => {},
            close: async () => {},
          }),
          getTranscript: async (addr) => structuredClone(transcripts[addr]!),
          unwatchTranscript: async () => {},
          loadEarlierTranscript: async (addr) =>
            structuredClone(transcripts[addr]!),
          listTranscriptCandidates: async () => [],
          bindTranscript: async (addr) => structuredClone(transcripts[addr]!),
          onTranscriptUpdate: () => () => {},
          onLivePreview: () => () => {},
          getApproval: async () => null,
          resolveApproval: async () => ({ ok: true, via: 'keys' }),
          setActiveTerminal: async () => {},
          onNavigateTerminal: (listener) => {
            navListeners.add(listener)
            return () => navListeners.delete(listener)
          },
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
            status: 'answered',
            answer: '',
            thread: null,
            via: 'summary',
          }),
          cancelSideChat: async () => {},
          closeSideChat: async () => {},
          getModelControl: async () => null,
          applyModelChange: async () => ({
            ok: false,
            status: 'unsupported',
            message: '',
            state: null,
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
          listRewindPoints: async (addr) => {
            const term = liveSnapshot.terminals.find((t) => t.address === addr)
            if (!term) {
              return {
                supported: false,
                reason: 'terminal_not_found',
                canRestoreConversation: false,
                canRestoreCode: false,
                points: [],
              }
            }
            if (term.machine !== null && term.engine === 'vela') {
              return {
                supported: false,
                reason: 'remote',
                canRestoreConversation: false,
                canRestoreCode: false,
                points: [],
              }
            }
            if (term.engine === 'agy') {
              return {
                supported: true,
                agent: 'agy',
                canRestoreConversation: true,
                canRestoreCode: false,
                points: [
                  {
                    id: `${addr}-u1`,
                    text: `Prompt for **${term.engine}**`,
                    time: '2026-12-20T10:10:00.000Z',
                    canRestoreCode: false,
                    modes: ['both', 'conversation'],
                  },
                ],
              }
            }
            return {
              supported: true,
              agent: term.engine,
              canRestoreConversation: term.engine !== 'vela',
              canRestoreCode: true,
              points: [
                {
                  id: `${addr}-u1`,
                  text: `Prompt for **${term.engine}**`,
                  time: '2026-12-20T10:10:00.000Z',
                  canRestoreCode: true,
                  modes:
                    term.engine === 'vela'
                      ? ['code']
                      : ['both', 'conversation', 'code'],
                  checkpointSource: 'git-shadow',
                },
              ],
            }
          },
          previewRewind: async (_addr, _messageId) => {
            if (state.nextPreviewUnavailable) {
              state.nextPreviewUnavailable = false
              return {
                available: false,
                filesChanged: 0,
                insertions: 0,
                deletions: 0,
                files: [],
              }
            }
            return {
              available: true,
              source: 'git-shadow',
              filesChanged: 1,
              insertions: 1,
              deletions: 1,
              files: [
                {
                  path: 'src/app.ts',
                  status: 'modified',
                  added: 1,
                  removed: 1,
                  rows: [
                    {
                      op: 'context',
                      oldLine: 1,
                      newLine: 1,
                      text: 'const a = 1',
                    },
                    {
                      op: 'remove',
                      oldLine: 2,
                      newLine: null,
                      text: 'const b = 2',
                    },
                    {
                      op: 'add',
                      oldLine: null,
                      newLine: 2,
                      text: 'const b = 1',
                    },
                  ],
                },
              ],
            }
          },
          executeRewind: async (input) => {
            herdrRewinds.push({
              terminal: input.terminal,
              messageId: input.messageId,
              mode: input.mode,
            })
            const base =
              liveSnapshot.terminals.find(
                (t) => t.address === input.terminal,
              ) ?? liveSnapshot.terminals[0]!
            const nextTerm =
              input.mode === 'code' || base.engine === 'agy'
                ? base
                : addMockTerminal(
                    input.terminal,
                    `${input.terminal}-rewound`,
                    'rewound',
                  )
            return {
              ok: true,
              mode: input.mode,
              terminal: nextTerm,
              ...(nextTerm.address !== input.terminal
                ? { replacedTerminal: input.terminal }
                : {}),
              text: `Prompt for **${base.engine}**`,
              filesChanged: input.mode === 'conversation' ? 0 : 1,
            }
          },
          rewindForResend: async (input) => {
            herdrResends.push({
              terminal: input.terminal,
              messageId: input.messageId,
              text: input.text,
            })
            const base = liveSnapshot.terminals.find(
              (t) => t.address === input.terminal,
            )
            if (state.failNextResend) {
              state.failNextResend = false
              return {
                ok: false,
                rewound: false,
                code: 'rewind_failed',
                message: 'Simulated rewind failure',
              }
            }
            if (base?.engine === 'agy') {
              return {
                ok: true,
                terminal: base,
                rewound: true,
                sent: true,
                text: input.text,
              }
            }
            const nextTerm = addMockTerminal(
              input.terminal,
              `${input.terminal}-resend`,
              'resend',
            )
            return {
              ok: true,
              terminal: nextTerm,
              replacedTerminal: input.terminal,
              send: { turn: 3, started: true, status: 'working' },
            }
          },
          branchSession: async (input) => {
            herdrBranches.push({
              terminal: input.terminal,
              messageId: input.messageId,
              mode: input.mode,
            })
            const base =
              liveSnapshot.terminals.find(
                (t) => t.address === input.terminal,
              ) ?? liveSnapshot.terminals[0]!
            const nextTerm = addMockTerminal(
              input.terminal,
              `${input.terminal}-branch-${input.mode}`,
              'branch',
            )
            return {
              ok: true,
              terminal: nextTerm,
              sessionId: `branch-${input.terminal}`,
              ...(input.mode === 'before'
                ? { text: `Prompt for **${base.engine}**` }
                : {}),
            }
          },
        } satisfies HerdrBridge<Message>,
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
      settings: initialSettings,
      herdrSnapshot,
    },
  )
}

test('Herdr Chat: native GUI RewindDialog, /rewind interception, destructive Retry/Edit, Create Branch, and 5-engine matrix', async () => {
  const script = await installActionsFixture()
  try {
    await page.setViewportSize({ width: 1024, height: 720 })
    await openRenderer()
    const sidebar = page.getByLabel('Sidebar')

    // 1. Claude live idle: Edit & resend banner, Cancel restores prior draft, failure keeps edited draft, success rewinds & restores prior draft.
    await sidebar.getByRole('button', { name: /Claude Agent/ }).click()
    const claudeUser = page.locator('[data-reading-id="t-claude-u1"]')
    const claudeAsst = page.locator('[data-reading-id="t-claude-a1"]')
    await claudeAsst.waitFor()

    const claudeComposer = page.locator('textarea[data-draft="herdr:t-claude"]')
    await claudeComposer.fill('Existing unsent note')
    await claudeUser.hover()
    await claudeUser.getByRole('button', { name: 'Edit & resend' }).click()
    const editBanner = page.locator('[data-herdr-edit-banner="true"]')
    await editBanner.waitFor()
    expect(await claudeComposer.inputValue()).toBe('Prompt for **claude**')

    // Switch to Codex: banner must NOT leak onto Codex; switch back to Claude: Cancel restores prior draft.
    await sidebar.getByRole('button', { name: /Codex Agent/ }).click()
    await page.locator('[data-reading-id="t-codex-a1"]').waitFor()
    expect(await editBanner.count()).toBe(0)
    await sidebar.getByRole('button', { name: /Claude Agent/ }).click()
    await editBanner.waitFor()
    await editBanner
      .getByRole('button', { name: 'Cancel editing message' })
      .click()
    await editBanner.waitFor({ state: 'detached' })
    expect(await claudeComposer.inputValue()).toBe('Existing unsent note')

    // Failed Edit & resend keeps edited draft and shows explicit error notice without calling plain herdr.send.
    await claudeUser.hover()
    await claudeUser.getByRole('button', { name: 'Edit & resend' }).click()
    await editBanner.waitFor()
    await claudeComposer.fill('Edited Claude prompt')
    await page.evaluate(() => {
      window.__msgActionTest!.failNextResend = true
    })
    await claudeComposer.press('Enter')
    await page.getByText('Simulated rewind failure').waitFor()
    expect(await claudeComposer.inputValue()).toBe('Edited Claude prompt')
    expect(
      await page.evaluate(() => window.__msgActionTest!.herdrSends.length),
    ).toBe(0)

    // Cancel restores prior note, then clear draft for Reply test.
    await editBanner
      .getByRole('button', { name: 'Cancel editing message' })
      .click()
    await editBanner.waitFor({ state: 'detached' })
    expect(await claudeComposer.inputValue()).toBe('Existing unsent note')
    await claudeComposer.fill('')

    // Reply attaches chip and prepends blockquote on send.
    await claudeAsst.hover()
    await claudeAsst.getByRole('button', { name: 'Reply to message' }).click()
    const chip = page.locator('[data-reply-quote="true"]')
    await chip.waitFor()
    expect(await chip.textContent()).toContain('Replying to Claude')
    await claudeComposer.fill('Can you elaborate?')
    await claudeComposer.press('Enter')
    await page.waitForFunction(
      () => window.__msgActionTest!.herdrSends.length === 1,
    )
    expect(
      await page.evaluate(() => window.__msgActionTest!.herdrSends[0]),
    ).toEqual({
      terminal: 't-claude',
      text: '> Reply from claude with code.\n\nCan you elaborate?',
    })

    // 2. Native GUI HerdrRewindDialog opened from message `Rewind to here`:
    // displays 3 mode cards, live diff preview, gates Restore behind safety checkbox, renders in all 3 themes,
    // executes rewind, navigates to rewound terminal, and restores prompt into Composer.
    await claudeAsst.hover()
    await claudeAsst.getByRole('button', { name: 'Rewind to here' }).click()
    const rewindDialog = page.getByRole('dialog', { name: 'Rewind' })
    await rewindDialog.waitFor()
    const previewBox = rewindDialog.locator('[data-rewind-preview="true"]')
    await previewBox.waitFor()
    expect(await previewBox.textContent()).toContain('1 file will change')
    expect(await previewBox.textContent()).toContain('src/app.ts')
    expect(await previewBox.textContent()).toContain('const b = 1')

    expect(
      await rewindDialog
        .getByRole('radio', { name: /Restore code and conversation/ })
        .count(),
    ).toBe(1)
    expect(
      await rewindDialog
        .getByRole('radio', { name: /Restore conversation only/ })
        .count(),
    ).toBe(1)
    expect(
      await rewindDialog
        .getByRole('radio', { name: /Restore code only/ })
        .count(),
    ).toBe(1)

    // Theme parity check (light, dark, high-contrast) while dialog is open.
    for (const theme of ['light', 'dark', 'high-contrast'] as const) {
      await page.evaluate((t) => {
        document.documentElement.dataset.theme = t
      }, theme)
      const box = (await rewindDialog.boundingBox())!
      expect(box.width).toBeGreaterThan(360)
      expect(box.x).toBeGreaterThanOrEqual(8)
    }
    await page.evaluate(() => {
      delete document.documentElement.dataset.theme
    })

    const confirmSubmitBtn = rewindDialog.getByRole('button', {
      name: 'Restore 1 file & rewind',
    })
    expect(await confirmSubmitBtn.isDisabled()).toBe(true)
    await rewindDialog.getByText('Confirm modifying 1 workspace file').click()
    expect(await confirmSubmitBtn.isDisabled()).toBe(false)
    await confirmSubmitBtn.click()
    await rewindDialog.waitFor({ state: 'hidden' })

    const rewoundComposer = page.locator(
      'textarea[data-draft="herdr:t-claude-rewound"]',
    )
    await rewoundComposer.waitFor()
    expect(await rewoundComposer.inputValue()).toBe('Prompt for **claude**')
    expect(
      await page.evaluate(() => window.__msgActionTest!.herdrRewinds),
    ).toEqual([
      { terminal: 't-claude', messageId: 't-claude-u1', mode: 'both' },
    ])

    // 3. Codex: `/rewind` typed in Composer intercepts and opens native HerdrRewindDialog without calling herdr.send.
    // Also verify unavailable preview (available: false, no error) shows explicit alert rather than "No changes".
    await sidebar.getByRole('button', { name: /Codex Agent/ }).click()
    const codexAsst = page.locator('[data-reading-id="t-codex-a1"]')
    await codexAsst.waitFor()
    await page.evaluate(() => {
      window.__msgActionTest!.nextPreviewUnavailable = true
    })
    const codexComposer = page.locator('textarea[data-draft="herdr:t-codex"]')
    await codexComposer.fill('/rewind')
    await codexComposer.press('Enter')
    await rewindDialog.waitFor()
    await rewindDialog.locator('[data-rewind-point="t-codex-u1"]').click()
    const codexPreview = rewindDialog.locator('[data-rewind-preview="true"]')
    await codexPreview.getByRole('alert').waitFor()
    expect(await codexPreview.textContent()).toContain(
      'No code snapshot for this turn',
    )
    expect(await codexPreview.textContent()).not.toContain('has not changed')
    expect(
      await rewindDialog
        .getByRole('button', { name: 'Rewind', exact: true })
        .isDisabled(),
    ).toBe(true)
    expect(
      await page.evaluate(() => window.__msgActionTest!.herdrSends.length),
    ).toBe(1)
    await page.keyboard.press('Escape')
    await rewindDialog.waitFor({ state: 'hidden' })

    // Assistant Retry on Codex calls true destructive `rewindForResend` (NOT herdr.send).
    await codexAsst.hover()
    await codexAsst.getByRole('button', { name: 'Retry message' }).click()
    await page.locator('textarea[data-draft="herdr:t-codex-resend"]').waitFor()
    expect(
      await page.evaluate(() => window.__msgActionTest!.herdrResends.at(-1)),
    ).toEqual({
      terminal: 't-codex',
      messageId: 't-codex-u1',
      text: 'Prompt for **codex**',
    })
    expect(
      await page.evaluate(() => window.__msgActionTest!.herdrSends.length),
    ).toBe(1)

    // 4. pi (`before` on user -> prefills composer): Create Branch in ⋯ menu;
    //    Vela honestly omits Create Branch in single-core Desktop (use /fork or /tree in Terminal).
    await sidebar.getByRole('button', { name: /Pi Agent/ }).click()
    const piUser = page.locator('[data-reading-id="t-pi-u1"]')
    await piUser.waitFor()
    await piUser.hover()
    await piUser.getByRole('button', { name: 'More message actions' }).click()
    await page
      .getByRole('menu', { name: 'Message actions' })
      .getByRole('menuitem', { name: 'Create Branch' })
      .click()
    const piBranchComposer = page.locator(
      'textarea[data-draft="herdr:t-pi-branch-before"]',
    )
    await piBranchComposer.waitFor()
    expect(await piBranchComposer.inputValue()).toBe('Prompt for **pi**')

    await sidebar.getByRole('button', { name: /Vela Agent/ }).click()
    const velaUser = page.locator('[data-reading-id="t-vela-u1"]')
    const velaAsst = page.locator('[data-reading-id="t-vela-a1"]')
    await velaAsst.waitFor()
    // Vela honestly omits Retry, Edit & resend, and Create Branch while keeping code-only Rewind to here.
    expect(
      await velaUser.getByRole('button', { name: 'Retry message' }).count(),
    ).toBe(0)
    expect(
      await velaUser.getByRole('button', { name: 'Edit & resend' }).count(),
    ).toBe(0)
    expect(
      await velaUser.getByRole('button', { name: 'Rewind to here' }).count(),
    ).toBe(1)
    await velaAsst.hover()
    await velaAsst.getByRole('button', { name: 'More message actions' }).click()
    const velaMenu = page.getByRole('menu', { name: 'Message actions' })
    await velaMenu.waitFor()
    expect(
      await velaMenu.getByRole('menuitem', { name: 'Create Branch' }).count(),
    ).toBe(0)
    await page.keyboard.press('Escape')
    await velaMenu.waitFor({ state: 'hidden' })
    expect(
      await page.evaluate(() => window.__msgActionTest!.herdrBranches),
    ).toEqual([{ terminal: 't-pi', messageId: 't-pi-u1', mode: 'before' }])

    // 5. AGY live idle: native GUI Rewind works (including `both` without Git diff preview);
    //    Create Branch honestly omitted; Retry surfaces explicit Git-repo error when non-git without silent herdr.send.
    await sidebar.getByRole('button', { name: /AGY Agent/ }).click()
    const agyUser = page.locator('[data-reading-id="t-agy-u1"]')
    await agyUser.waitFor()
    expect(
      await agyUser.getByRole('button', { name: 'Rewind to here' }).count(),
    ).toBe(1)
    await agyUser.hover()
    await agyUser.getByRole('button', { name: 'More message actions' }).click()
    const agyMenu = page.getByRole('menu', { name: 'Message actions' })
    await agyMenu.waitFor()
    expect(
      await agyMenu.getByRole('menuitem', { name: 'Create Branch' }).count(),
    ).toBe(0)
    await page.keyboard.press('Escape')
    await agyMenu.waitFor({ state: 'hidden' })

    // Open RewindDialog on non-git AGY point (`modes: ['both', 'conversation']`, `canRestoreCode: false`):
    // shows native notice, enables both `both` and `conversation` modes without Git, and allows submitting without a Git preview.
    await agyUser.hover()
    await agyUser.getByRole('button', { name: 'Rewind to here' }).click()
    await rewindDialog.waitFor()
    expect(await rewindDialog.textContent()).toContain(
      'Antigravity reverts both conversation and its own file edits directly',
    )
    expect(
      await rewindDialog
        .getByRole('radio', { name: /Restore conversation only/ })
        .getAttribute('aria-disabled'),
    ).not.toBe('true')
    const agyRewindSubmit = rewindDialog.getByRole('button', {
      name: 'Rewind',
      exact: true,
    })
    expect(await agyRewindSubmit.isDisabled()).toBe(false)
    await agyRewindSubmit.click()
    await rewindDialog.waitFor({ state: 'hidden' })
    expect(
      await page.evaluate(() => window.__msgActionTest!.herdrRewinds.at(-1)),
    ).toEqual({ terminal: 't-agy', messageId: 't-agy-u1', mode: 'both' })

    // Retry on non-git AGY runs in-place chat-only rewindForResend cleanly without calling plain herdr.send.
    await agyUser.hover()
    await agyUser.getByRole('button', { name: 'Retry message' }).click()
    await page.waitForFunction(
      () => window.__msgActionTest!.herdrResends.at(-1)?.terminal === 't-agy',
    )
    expect(
      await page.evaluate(() => window.__msgActionTest!.herdrResends.at(-1)),
    ).toEqual({
      terminal: 't-agy',
      messageId: 't-agy-u1',
      text: 'Prompt for **agy**',
    })
    expect(
      await page.evaluate(() => window.__msgActionTest!.herdrSends.length),
    ).toBe(1)

    // 5b. Remote SSH parity:
    //     - Remote Claude exposes Copy, Reply, Retry, Edit & resend, Rewind to here, Create Branch, and `/rewind`.
    //     - Remote AGY exposes Copy, Reply, Retry, Edit & resend, Rewind to here, and omits Create Branch.
    //     - Remote Vela keeps Copy & Reply and honestly omits all destructive actions and `/rewind`.
    await page.evaluate(() =>
      window.__msgActionTest!.navigateTerminal('box:t-remote'),
    )
    const remoteUser = page.locator('[data-reading-id="box:t-remote-u1"]')
    await remoteUser.waitFor()
    expect(
      await remoteUser.getByRole('button', { name: 'Copy message' }).count(),
    ).toBe(1)
    expect(
      await remoteUser
        .getByRole('button', { name: 'Reply to message' })
        .count(),
    ).toBe(1)
    expect(
      await remoteUser.getByRole('button', { name: 'Retry message' }).count(),
    ).toBe(1)
    expect(
      await remoteUser.getByRole('button', { name: 'Edit & resend' }).count(),
    ).toBe(1)
    expect(
      await remoteUser.getByRole('button', { name: 'Rewind to here' }).count(),
    ).toBe(1)
    await remoteUser.hover()
    await remoteUser
      .getByRole('button', { name: 'More message actions' })
      .click()
    const remoteClaudeMenu = page.getByRole('menu', { name: 'Message actions' })
    await remoteClaudeMenu.waitFor()
    expect(
      await remoteClaudeMenu
        .getByRole('menuitem', { name: 'Create Branch' })
        .count(),
    ).toBe(1)
    await page.keyboard.press('Escape')
    await remoteClaudeMenu.waitFor({ state: 'hidden' })

    const remoteClaudeComposer = page.locator(
      'textarea[data-draft="herdr:box:t-remote"]',
    )
    await remoteClaudeComposer.fill('/rewind')
    await remoteClaudeComposer.press('Enter')
    await rewindDialog.waitFor()
    expect(
      await page.evaluate(() => window.__msgActionTest!.herdrSends.length),
    ).toBe(1)
    await page.keyboard.press('Escape')
    await rewindDialog.waitFor({ state: 'hidden' })

    await page.evaluate(() =>
      window.__msgActionTest!.navigateTerminal('box:t-remote-agy'),
    )
    const remoteAgyUser = page.locator(
      '[data-reading-id="box:t-remote-agy-u1"]',
    )
    await remoteAgyUser.waitFor()
    expect(
      await remoteAgyUser
        .getByRole('button', { name: 'Retry message' })
        .count(),
    ).toBe(1)
    expect(
      await remoteAgyUser
        .getByRole('button', { name: 'Edit & resend' })
        .count(),
    ).toBe(1)
    expect(
      await remoteAgyUser
        .getByRole('button', { name: 'Rewind to here' })
        .count(),
    ).toBe(1)
    await remoteAgyUser.hover()
    await remoteAgyUser
      .getByRole('button', { name: 'More message actions' })
      .click()
    const remoteAgyMenu = page.getByRole('menu', { name: 'Message actions' })
    await remoteAgyMenu.waitFor()
    expect(
      await remoteAgyMenu
        .getByRole('menuitem', { name: 'Create Branch' })
        .count(),
    ).toBe(0)
    await page.keyboard.press('Escape')
    await remoteAgyMenu.waitFor({ state: 'hidden' })

    await page.evaluate(() =>
      window.__msgActionTest!.navigateTerminal('box:t-remote-vela'),
    )
    const remoteVelaUser = page.locator(
      '[data-reading-id="box:t-remote-vela-u1"]',
    )
    await remoteVelaUser.waitFor()
    expect(
      await remoteVelaUser
        .getByRole('button', { name: 'Copy message' })
        .count(),
    ).toBe(1)
    expect(
      await remoteVelaUser
        .getByRole('button', { name: 'Reply to message' })
        .count(),
    ).toBe(1)
    expect(
      await remoteVelaUser
        .getByRole('button', { name: 'Retry message' })
        .count(),
    ).toBe(0)
    expect(
      await remoteVelaUser
        .getByRole('button', { name: 'Edit & resend' })
        .count(),
    ).toBe(0)
    expect(
      await remoteVelaUser
        .getByRole('button', { name: 'Rewind to here' })
        .count(),
    ).toBe(0)
    await remoteVelaUser.hover()
    await remoteVelaUser
      .getByRole('button', { name: 'More message actions' })
      .click()
    const remoteVelaMenu = page.getByRole('menu', { name: 'Message actions' })
    await remoteVelaMenu.waitFor()
    expect(
      await remoteVelaMenu
        .getByRole('menuitem', { name: 'Create Branch' })
        .count(),
    ).toBe(0)
    await page.keyboard.press('Escape')
    await remoteVelaMenu.waitFor({ state: 'hidden' })

    // 6. Working terminal: Copy & Reply present; Retry, Edit, Rewind omitted.
    await sidebar.getByRole('button', { name: /Working Claude/ }).click()
    const busyUser = page.locator('[data-reading-id="t-busy-u1"]')
    await busyUser.waitFor()
    expect(
      await busyUser.getByRole('button', { name: 'Copy message' }).count(),
    ).toBe(1)
    expect(
      await busyUser.getByRole('button', { name: 'Reply to message' }).count(),
    ).toBe(1)
    expect(
      await busyUser.getByRole('button', { name: 'Retry message' }).count(),
    ).toBe(0)
    expect(
      await busyUser.getByRole('button', { name: 'Edit & resend' }).count(),
    ).toBe(0)
    expect(
      await busyUser.getByRole('button', { name: 'Rewind to here' }).count(),
    ).toBe(0)

    // 7. Finished terminal: Copy MD & Copy Plain Text enabled; Reply, Retry, Edit, Rewind omitted.
    await page.evaluate(() =>
      window.__msgActionTest!.navigateTerminal('t-done'),
    )
    const doneAsst = page.locator('[data-reading-id="t-done-a1"]')
    await doneAsst.waitFor()
    await doneAsst.hover()
    expect(
      await doneAsst.getByRole('button', { name: 'Copy message' }).count(),
    ).toBe(1)
    expect(
      await doneAsst.getByRole('button', { name: 'Reply to message' }).count(),
    ).toBe(0)
    expect(
      await doneAsst.getByRole('button', { name: 'Retry message' }).count(),
    ).toBe(0)
    expect(
      await doneAsst.getByRole('button', { name: 'Rewind to here' }).count(),
    ).toBe(0)
    await doneAsst.getByRole('button', { name: 'More message actions' }).click()
    await page
      .getByRole('menu', { name: 'Message actions' })
      .getByRole('menuitem', { name: 'Copy as Plain Text' })
      .click()
    expect(
      await page.evaluate(() => window.__msgActionTest!.copied.at(-1)),
    ).toBe('Reply from claude with code.')
  } finally {
    await script.dispose()
  }
}, 60_000)
