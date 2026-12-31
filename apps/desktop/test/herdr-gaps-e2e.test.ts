import { expect, test } from 'bun:test'
import type { Page } from 'playwright'
import type { ContextMenuItem } from '../src/shared/bridge.ts'
import type {
  HerdrMachine,
  HerdrMachineAddInput,
  HerdrMachineRenameInput,
  HerdrSettings,
  HerdrSpaceRenameInput,
  HerdrTerminal,
  HerdrTranscriptState,
} from '../src/shared/herdr.ts'
import { captureThemePair } from './herdr-ui-renderer.ts'
import {
  initialSettings,
  setupRendererHarness,
} from './renderer-test-harness.ts'
import {
  makeTerminal as makeBaseTerminal,
  makeSnapshot,
} from './support/fixtures.ts'
import { installHerdrUiBridge } from './support/herdr-ui-bridge.ts'

declare global {
  interface Window {
    __herdrGapsTest?: {
      machineAddCalls: HerdrMachineAddInput[]
      machineRenameCalls: HerdrMachineRenameInput[]
      machineRmCalls: string[]
      renameSpaceCalls: HerdrSpaceRenameInput[]
      saveSettingsCalls: Array<Partial<HerdrSettings>>
      killCalls: string[]
      rmCalls: string[]
      attachCalls: string[]
      readScreenCalls: string[]
      lastContextMenuItems: ContextMenuItem[]
      setNextContextMenuAction(action: string | null): void
    }
  }
}

function makeTerminal(
  address: string,
  overrides: Partial<HerdrTerminal> = {},
): HerdrTerminal {
  return makeBaseTerminal(address, {
    labels: { 'herdr.space': 'sp-vela', 'herdr.seen': '1', 'vela.gui': '1' },
    cwd: '/fixture/vela',
    pid: 4200,
    foreground: {
      pid: 4200,
      name: 'claude',
      argv: ['claude'],
      cwd: '/fixture/vela',
    },
    ...overrides,
  })
}

let page: Page
const { openRenderer } = setupRendererHarness((readyPage) => {
  page = readyPage
})

test('Herdr client gaps E2E: remote machines, mute/notifications, sidebar sort + space menu, ⌘F find, ⌥⌘] attention jump, and finished terminal lifecycle', async () => {
  const shotDir = process.env.VELA_HERDR_GAPS_SHOT_DIR
  const mod = process.platform === 'darwin' ? 'Meta' : 'Control'
  const pageErrors: string[] = []
  const onPageError = (error: Error) => pageErrors.push(error.message)
  page.on('pageerror', onPageError)

  const initialMachines: HerdrMachine[] = [
    {
      name: 'gpu-box',
      target: 'dev@gpu-box',
      id: 'id-gpu-box',
      host: 'gpu-box',
      version: '0.1.23',
      state: 'connected',
      session: null,
      temporary: false,
      via: false,
      since_ms: null,
      why: null,
      keeps_running_after_logout: false,
      logout_linger_user: 'dev',
    },
    {
      name: 'buildbox',
      target: 'ci@buildbox',
      id: 'id-buildbox',
      host: 'buildbox',
      version: '0.1.23',
      state: 'needs_login',
      session: 'ci',
      temporary: true,
      via: false,
      since_ms: 1_700_000_005_000,
      why: 'SSH key passphrase required',
      keeps_running_after_logout: null,
      logout_linger_user: null,
    },
  ]

  const terminals: HerdrTerminal[] = [
    makeTerminal('t-claude', {
      title: 'Audit auth flow',
      status: { state: 'working', app: 'claude-code', msg: 'Editing auth.ts' },
      status_ms: 1_700_000_050_000,
    }),
    makeTerminal('t-blocked', {
      title: 'Deploy migration',
      labels: { 'herdr.space': 'sp-alpha', 'herdr.seen': '1', 'vela.gui': '1' },
      cwd: '/fixture/alpha-api',
      status: { state: 'blocked', kind: 'permission', msg: 'Run db:migrate?' },
      status_ms: 1_700_000_060_000,
    }),
    makeTerminal('t-unread', {
      engine: 'codex',
      argv: ['codex'],
      title: 'Fix cache race',
      labels: { 'herdr.space': 'sp-alpha', 'herdr.seen': '0', 'vela.gui': '1' },
      cwd: '/fixture/alpha-api',
      turn: 3,
      status: { state: 'idle', app: 'codex' },
      status_ms: 1_700_000_040_000,
    }),
    makeTerminal('t-shell', {
      engine: null,
      title: 'zsh',
      argv: ['/bin/zsh'],
      status: null,
      labels: { 'herdr.space': 'sp-vela' },
      foreground: {
        pid: 4300,
        name: 'zsh',
        argv: ['-zsh'],
        cwd: '/fixture/vela',
      },
    }),
    makeTerminal('t-fin-bound', {
      title: 'Finished release check',
      state: 'finished',
      exit_code: 0,
      finished_ms: 1_700_000_030_000,
      status: { state: 'done', app: 'claude-code' },
    }),
    makeTerminal('t-fin-shell', {
      engine: null,
      title: 'Finished build script',
      argv: ['/bin/zsh', '-c', 'bun run build'],
      state: 'finished',
      exit_code: 0,
      finished_ms: 1_700_000_020_000,
      status: null,
      labels: { 'herdr.space': 'sp-vela' },
      foreground: null,
    }),
  ]

  const herdrSnapshot = makeSnapshot(terminals, {
    socketPath: '/tmp/herdr-gaps-e2e.sock',
    version: '0.1.23',
    coreName: 'default',
    herdrAppAvailable: true,
    machines: initialMachines,
    docs: {
      '': {
        machine: null,
        version: 1,
        spaces: [
          {
            id: 'sp-vela',
            name: 'vela-app',
            folder: '/fixture/vela',
            tabs: [
              { id: 'tab-1', name: '1', terminals: ['t-claude', 't-shell'] },
            ],
          },
          {
            id: 'sp-alpha',
            name: 'alpha-api',
            folder: '/fixture/alpha-api',
            tabs: [
              {
                id: 'tab-2',
                name: '1',
                terminals: ['t-blocked', 't-unread'],
              },
            ],
          },
        ],
      },
    },
  })

  const script = await installHerdrUiBridge(
    page,
    {
      settings: initialSettings,
      snapshot: herdrSnapshot,
      defaultBypassPermissions: true,
    },
    () => {
      const tb = window.__velaTestBridge!
      const machineAddCalls: HerdrMachineAddInput[] = []
      const machineRenameCalls: HerdrMachineRenameInput[] = []
      const machineRmCalls: string[] = []
      const renameSpaceCalls: HerdrSpaceRenameInput[] = []
      const saveSettingsCalls: Array<Partial<HerdrSettings>> = []
      const killCalls: string[] = []
      const rmCalls: string[] = []
      const attachCalls: string[] = []
      const readScreenCalls: string[] = []
      let lastContextMenuItems: ContextMenuItem[] = []
      let nextContextMenuAction: string | null = null
      let herdrSettings: HerdrSettings = {
        suppressWhenHerdrFrontmost: true,
        bypassPermissionsByDefault: true,
        notifyOnTurnComplete: true,
        mutedTerminals: [],
        mutedSpaces: [],
      }

      window.__herdrGapsTest = {
        machineAddCalls,
        machineRenameCalls,
        machineRmCalls,
        renameSpaceCalls,
        saveSettingsCalls,
        killCalls,
        rmCalls,
        attachCalls,
        readScreenCalls,
        get lastContextMenuItems() {
          return lastContextMenuItems
        },
        setNextContextMenuAction(action) {
          nextContextMenuAction = action
        },
      }

      const makeTranscript = (addr: string): HerdrTranscriptState<unknown> => {
        if (addr === 't-shell' || addr === 't-fin-shell') {
          return {
            terminal: addr,
            binding: { kind: 'unbound', engine: 'shell', reason: 'shell' },
            messages: [],
            hasEarlier: false,
            totalLines: 0,
          }
        }
        return {
          terminal: addr,
          binding: {
            kind: 'file',
            engine: addr === 't-unread' ? 'codex' : 'claude',
            sessionId: `sess-${addr}`,
            source: 'pid',
          },
          messages: [
            {
              id: `m-${addr}-1`,
              sessionId: `sess-${addr}`,
              role: 'user',
              text: 'Please audit our authentication token refresh flow.',
              createdAt: '2026-12-18T10:00:00.000Z',
            },
            {
              id: `m-${addr}-2`,
              sessionId: `sess-${addr}`,
              role: 'assistant',
              text: 'Completed authentication audit: rotated refresh tokens cleanly and added regression coverage.',
              createdAt: '2026-12-18T10:01:00.000Z',
            },
          ],
          hasEarlier: false,
          totalLines: 2,
        }
      }

      const baseAttach = tb.herdrBridge.attach as (opts: {
        terminal: string
      }) => Promise<unknown>

      tb.patchHerdr({
        kill: async (addr: string) => {
          killCalls.push(addr)
          const snap = structuredClone(tb.getSnapshot())
          const idx = snap.terminals.findIndex((t) => t.address === addr)
          if (idx >= 0) {
            snap.terminals[idx] = {
              ...snap.terminals[idx]!,
              state: 'finished',
              reason: 'killed',
            }
            tb.emitSnapshot(snap)
            return structuredClone(snap.terminals[idx]!)
          }
          return structuredClone(snap.terminals[0]!)
        },
        rm: async (addr: string) => {
          rmCalls.push(addr)
          const snap = structuredClone(tb.getSnapshot())
          snap.terminals = snap.terminals.filter((t) => t.address !== addr)
          tb.emitSnapshot(snap)
        },
        renameSpace: async (input: HerdrSpaceRenameInput) => {
          renameSpaceCalls.push(structuredClone(input))
          const snap = structuredClone(tb.getSnapshot())
          const space = snap.docs['']?.spaces.find(
            (s) => s.id === input.spaceId,
          )
          if (space) {
            space.name = input.name.trim() || 'vela-app'
            tb.emitSnapshot(snap)
          }
        },
        readScreen: async (addr: string) => {
          readScreenCalls.push(addr)
          return {
            text: '$ bun run build\nBuild succeeded in 1.4s\n',
            complete: true,
            how: 'screen',
            why: null,
          }
        },
        machineConnect: async (name: string) => {
          const snap = structuredClone(tb.getSnapshot())
          const found = snap.machines.find((m) => m.name === name)!
          found.state = 'connected'
          tb.emitSnapshot(snap)
          return structuredClone(found)
        },
        machineAdd: async (input: HerdrMachineAddInput) => {
          machineAddCalls.push(structuredClone(input))
          const snap = structuredClone(tb.getSnapshot())
          const name = input.name || input.target || 'remote'
          const created: HerdrMachine = {
            name,
            target: input.target || input.via || name,
            id: `id-${name}`,
            host: name,
            version: '0.1.23',
            state: 'connected',
            session: input.session ?? null,
            temporary: Boolean(input.temporary),
            via: Boolean(input.via),
            since_ms: null,
            why: null,
            keeps_running_after_logout: null,
            logout_linger_user: null,
          }
          snap.machines = [...snap.machines, created]
          tb.emitSnapshot(snap)
          return structuredClone(created)
        },
        machineRename: async (input: HerdrMachineRenameInput) => {
          machineRenameCalls.push(structuredClone(input))
          const snap = structuredClone(tb.getSnapshot())
          const found = snap.machines.find((m) => m.name === input.machine)!
          found.name = input.newName
          tb.emitSnapshot(snap)
          return structuredClone(found)
        },
        machineRm: async (name: string) => {
          machineRmCalls.push(name)
          const snap = structuredClone(tb.getSnapshot())
          snap.machines = snap.machines.filter((m) => m.name !== name)
          tb.emitSnapshot(snap)
        },
        attach: async (opts: { terminal: string }) => {
          attachCalls.push(opts.terminal)
          return baseAttach(opts)
        },
        getTranscript: async (addr: string) => makeTranscript(addr),
        loadEarlierTranscript: async (addr: string) => makeTranscript(addr),
        bindTranscript: async (addr: string) => makeTranscript(addr),
        getSettings: async () => structuredClone(herdrSettings),
        saveSettings: async (patch: Partial<HerdrSettings>) => {
          saveSettingsCalls.push(structuredClone(patch))
          herdrSettings = { ...herdrSettings, ...patch }
          return structuredClone(herdrSettings)
        },
      })

      tb.patchBridge({
        showContextMenu: async (items: ContextMenuItem[]) => {
          lastContextMenuItems = items
          const action = nextContextMenuAction
          nextContextMenuAction = null
          return action
        },
      })

      localStorage.removeItem('vela:herdr-sidebar-sort')
      localStorage.removeItem('vela:theme')
    },
  )

  try {
    await openRenderer()
    const sidebar = page.locator('aside[aria-label="Sidebar"]')
    const agents = sidebar.locator('section[aria-label="Agents"]')
    await agents.getByRole('button', { name: /Audit auth flow/ }).waitFor()

    // 1. Settings > Devices & Mobile: remote machine add / rename / remove + linger & needs_login hints,
    // plus Settings > Notifications: turn-complete toggle.
    await sidebar.getByRole('button', { name: /Herdr/ }).click()
    await page.locator('[data-settings-tab="devices"]').click()
    await page.getByText('gpu-box', { exact: true }).waitFor()
    await page.getByText('sudo loginctl enable-linger -- dev').waitFor()
    await page.getByText('hc machine login buildbox').waitFor()
    await captureThemePair(page, shotDir, 'herdr-settings-machines')

    await page.getByRole('button', { name: 'Add machine' }).click()
    const addForm = page.locator('[data-herdr-machine-add-form]')
    await addForm.waitFor()
    await addForm.getByLabel('SSH target').fill('dev@edge-1')
    await addForm.getByLabel('Name', { exact: true }).fill('edge')
    await addForm.locator('button[type="submit"]').click()
    await page.getByText('edge', { exact: true }).waitFor()

    await page.getByRole('button', { name: 'Rename edge' }).click()
    const renameMachineDlg = page.getByRole('dialog', {
      name: 'Rename machine',
    })
    await renameMachineDlg.waitFor()
    // Trigger validation error, cancel, and reopen same machine -> draft & error must reset cleanly.
    await renameMachineDlg.getByLabel('Machine name').fill('   ')
    await renameMachineDlg.getByRole('button', { name: 'Save' }).click()
    await renameMachineDlg.getByText('Enter a machine name.').waitFor()
    await renameMachineDlg.getByRole('button', { name: 'Cancel' }).click()
    await renameMachineDlg.waitFor({ state: 'hidden' })

    await page.getByRole('button', { name: 'Rename edge' }).click()
    await renameMachineDlg.waitFor()
    expect(await renameMachineDlg.getByLabel('Machine name').inputValue()).toBe(
      'edge',
    )
    expect(
      await renameMachineDlg.getByText('Enter a machine name.').count(),
    ).toBe(0)
    await renameMachineDlg.getByLabel('Machine name').fill('edge-prod')
    await renameMachineDlg.getByRole('button', { name: 'Save' }).click()
    await renameMachineDlg.waitFor({ state: 'hidden' })
    await page.getByText('edge-prod', { exact: true }).waitFor()

    await page.getByRole('button', { name: 'Remove edge-prod' }).click()
    const rmDlg = page.getByRole('dialog', { name: 'Remove machine' })
    await rmDlg.waitFor()
    await rmDlg.getByRole('button', { name: 'Remove machine' }).click()
    await rmDlg.waitFor({ state: 'hidden' })
    expect(await page.getByText('edge-prod', { exact: true }).count()).toBe(0)

    await page.locator('[data-settings-tab="notifications"]').click()
    const turnSwitch = page.getByRole('switch', {
      name: 'Notify when an agent finishes a turn',
    })
    expect(await turnSwitch.getAttribute('aria-checked')).toBe('true')
    await turnSwitch.click()
    expect(await turnSwitch.getAttribute('aria-checked')).toBe('false')
    await turnSwitch.click()
    expect(await turnSwitch.getAttribute('aria-checked')).toBe('true')

    // 2. Sidebar sort switcher (By status / By name / By space) + ⌘F find inside HerdrChatView.
    await agents.getByRole('button', { name: /Audit auth flow/ }).click()
    await page.getByText('Completed authentication audit:').waitFor()

    await page.keyboard.press(`${mod}+f`)
    const findInput = page.getByRole('textbox', { name: 'Find in session' })
    await findInput.waitFor()
    await findInput.fill('authentication')
    await page.getByText('2 of 2', { exact: true }).waitFor()
    await page.keyboard.press('Enter')
    await page.getByText('1 of 2', { exact: true }).waitFor()

    const sortCombo = agents.getByRole('combobox', { name: 'Sort agents' })
    await sortCombo.click()
    await page.getByRole('option', { name: 'By status' }).click()
    await agents.locator('[data-status-section="waiting"]').waitFor()
    await agents.locator('[data-status-section="running"]').waitFor()
    await agents.locator('[data-status-section="unread"]').waitFor()
    const statusTermsToggle = agents.getByRole('button', { name: /Terminals/ })
    await statusTermsToggle.waitFor()
    expect(await statusTermsToggle.getAttribute('aria-expanded')).toBe('false')
    await captureThemePair(page, shotDir, 'herdr-sidebar-status-find')

    await findInput.focus()
    await page.keyboard.press('Escape')
    await findInput.waitFor({ state: 'hidden' })

    // Typeahead ignores non-matching keys when closed and matches short labels ('r' -> Recent).
    await sortCombo.focus()
    await page.keyboard.press('x')
    expect(await sortCombo.getAttribute('aria-expanded')).toBe('false')
    await page.keyboard.press('r')
    await page.getByRole('option', { name: 'By recent' }).waitFor()
    expect(await sortCombo.getAttribute('aria-expanded')).toBe('true')
    await page.keyboard.press('Enter')
    expect(await sortCombo.getAttribute('data-sort-mode')).toBe('time')
    const earlierSection = agents.locator('[data-time-section="earlier"]')
    await earlierSection.waitFor()
    const recentOrder = await earlierSection
      .locator('ul button[data-agent-status] > [data-agent-icon] + span')
      .allTextContents()
    expect(recentOrder).toEqual([
      'Deploy migration',
      'Audit auth flow',
      'Fix cache race',
    ])
    // Collapse and re-expand Recent L2 bucket cleanly and persist to localStorage.
    const earlierToggle = earlierSection.getByRole('button', {
      name: /Earlier/,
    })
    await earlierToggle.click()
    expect(await earlierToggle.getAttribute('aria-expanded')).toBe('false')
    expect(
      await page.evaluate(() =>
        JSON.parse(
          localStorage.getItem('vela:herdr-sidebar-collapsed') ?? '{}',
        ),
      ),
    ).toMatchObject({ '__time__:earlier': true })
    await earlierToggle.click()
    expect(await earlierToggle.getAttribute('aria-expanded')).toBe('true')

    // Explicitly opening Recent > Terminals survives selecting a terminal and clicking away,
    // and stays isolated from Status > Terminals collapse state.
    const timeTermsToggle = agents
      .locator('[data-terminals-section="true"]')
      .getByRole('button', { name: /Terminals/ })
    expect(await timeTermsToggle.getAttribute('aria-expanded')).toBe('false')
    await timeTermsToggle.click()
    expect(await timeTermsToggle.getAttribute('aria-expanded')).toBe('true')
    await agents
      .locator('[data-terminals-section="true"]')
      .getByRole('button', { name: /zsh/ })
      .click()
    await earlierSection
      .getByRole('button', { name: /Audit auth flow/ })
      .click()
    expect(await timeTermsToggle.getAttribute('aria-expanded')).toBe('true')
    expect(
      await page.evaluate(() =>
        JSON.parse(
          localStorage.getItem('vela:herdr-sidebar-collapsed') ?? '{}',
        ),
      ),
    ).toMatchObject({ __time_terminals__: false })
    await sortCombo.click()
    await page.getByRole('option', { name: 'By status' }).click()
    expect(
      await agents
        .getByRole('button', { name: /Terminals/ })
        .getAttribute('aria-expanded'),
    ).toBe('false')

    // Sort By name places alpha-api before vela-app.
    await sortCombo.click()
    await page.getByRole('option', { name: 'By name' }).click()
    const spaceOrder = await agents
      .locator('[data-space-toggle]')
      .allTextContents()
    expect(spaceOrder).toEqual(['alpha-api', 'vela-app'])
    await sortCombo.click()
    await page.getByRole('option', { name: 'By space' }).click()

    // 3. Space context menu: Mute + Rename space (`herdr-app do space.rename`) + Agent Mute reflected in Settings.
    await page.evaluate(() =>
      window.__herdrGapsTest?.setNextContextMenuAction('mute-space'),
    )
    await agents
      .locator('[data-space-id="sp-vela"] [data-space-toggle]')
      .click({ button: 'right' })
    const spaceMenuIds = await page.evaluate(() =>
      (window.__herdrGapsTest?.lastContextMenuItems ?? []).map((item) =>
        'id' in item ? item.id : 'sep',
      ),
    )
    expect(spaceMenuIds).toEqual([
      'new-agent',
      'new-agent-worktree',
      'new-terminal',
      'rename-space',
      'mute-space',
      'sep',
      'open-folder-terminal',
      'copy-folder',
      'sep',
      'close-all',
    ])
    await agents
      .locator('[aria-label="vela-app notifications muted"]')
      .waitFor()

    // Muted space syncs immediately into Settings > Notifications and can be unmuted cleanly.
    await sidebar.getByRole('button', { name: /Herdr/ }).click()
    await page.locator('[data-settings-tab="notifications"]').click()
    const mutedSection = page.locator('[data-herdr-muted-list]')
    await mutedSection.waitFor()
    await mutedSection.getByText('Muted spaces & agents (1)').waitFor()
    await mutedSection.getByRole('button', { name: 'Unmute all' }).click()
    await mutedSection.waitFor({ state: 'hidden' })
    expect(
      await agents
        .locator('[aria-label="vela-app notifications muted"]')
        .count(),
    ).toBe(0)

    await page.evaluate(() =>
      window.__herdrGapsTest?.setNextContextMenuAction('rename-space'),
    )
    await agents
      .locator('[data-space-id="sp-vela"] [data-space-toggle]')
      .click({ button: 'right' })
    const renameSpaceDlg = page.getByRole('dialog', { name: 'Rename space' })
    await renameSpaceDlg.waitFor()
    await renameSpaceDlg.getByLabel('Space name').fill('Vela Core')
    await renameSpaceDlg.getByRole('button', { name: 'Save' }).click()
    await renameSpaceDlg.waitFor({ state: 'hidden' })
    await agents.getByText('Vela Core', { exact: true }).waitFor()

    // 4. Jump to next needing input via ⌥⌘] (macOS) / Alt+Ctrl+] (non-Mac).
    await page.keyboard.press(`${mod}+Alt+BracketRight`)
    await page.locator('[data-herdr-terminal="t-blocked"]').waitFor()
    await page.keyboard.press(`${mod}+Alt+BracketRight`)
    await page.locator('[data-herdr-terminal="t-unread"]').waitFor()

    // 5. Finished bound agent opened via ⌘K renders read-only banner + Finished pill, no live Composer or Terminal attach.
    await page.keyboard.press(`${mod}+k`)
    const palette = page.getByRole('dialog', { name: 'Command palette' })
    await palette.waitFor()
    await palette.getByRole('combobox').fill('Finished release check')
    await palette
      .getByRole('option', { name: /Finished release check/ })
      .click()
    await page.locator('[data-herdr-finished-bar="t-fin-bound"]').waitFor()
    await page.getByText('Finished · exit 0').waitFor()
    expect(await page.locator('form.vela-composer-anchor').count()).toBe(0)
    expect(
      await page
        .locator('main header [role="radiogroup"][aria-label="View mode"]')
        .count(),
    ).toBe(0)
    expect(
      await page
        .locator('main header')
        .getByRole('button', { name: /Terminal/ })
        .count(),
    ).toBe(0)
    await captureThemePair(page, shotDir, 'herdr-finished-agent')

    // 6. Finished unbound shell renders read-only readScreen output (zero attach calls) and Remove invokes bridge.rm.
    await page.keyboard.press(`${mod}+k`)
    await palette.waitFor()
    await palette.getByRole('combobox').fill('Finished build script')
    await palette.getByRole('option', { name: /Finished build script/ }).click()
    await page.locator('[data-herdr-finished-screen="t-fin-shell"]').waitFor()
    await page.getByText('Build succeeded in 1.4s').waitFor()
    await page
      .locator('[data-herdr-finished-bar="t-fin-shell"]')
      .getByRole('button', { name: 'Remove' })
      .click()
    await page
      .locator('[data-herdr-finished-bar="t-fin-shell"]')
      .waitFor({ state: 'hidden' })

    const calls = await page.evaluate(() => ({
      machineAdd: window.__herdrGapsTest?.machineAddCalls ?? [],
      machineRename: window.__herdrGapsTest?.machineRenameCalls ?? [],
      machineRm: window.__herdrGapsTest?.machineRmCalls ?? [],
      renameSpace: window.__herdrGapsTest?.renameSpaceCalls ?? [],
      rm: window.__herdrGapsTest?.rmCalls ?? [],
      attach: window.__herdrGapsTest?.attachCalls ?? [],
      readScreen: window.__herdrGapsTest?.readScreenCalls ?? [],
    }))
    expect(calls.machineAdd).toEqual([{ target: 'dev@edge-1', name: 'edge' }])
    expect(calls.machineRename).toEqual([
      { machine: 'edge', newName: 'edge-prod' },
    ])
    expect(calls.machineRm).toEqual(['edge-prod'])
    expect(calls.renameSpace).toEqual([
      { spaceId: 'sp-vela', name: 'Vela Core' },
    ])
    expect(calls.rm).toEqual(['t-fin-shell'])
    // Only the explicitly opened `zsh` (`t-shell`) terminal attaches a live PTY; AI agents stay GUI-only.
    expect(calls.attach.filter((addr) => addr !== 't-shell')).toEqual([])
    expect(calls.readScreen).toContain('t-fin-shell')
    expect(pageErrors).toEqual([])
  } finally {
    page.off('pageerror', onPageError)
    await script.dispose()
  }
}, 60_000)
