import { afterAll, beforeAll, expect, test } from 'bun:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { _electron, type ElectronApplication, type Page } from 'playwright'
import { resolveProjectPanelOpen } from '../src/renderer/frame/project-panel.ts'
import { findTextMatches } from '../src/renderer/session/session-find.tsx'
import type {
  DesktopBridge,
  Message,
  Project,
  Session,
  SettingsState,
} from '../src/shared/bridge.ts'
import { ensureTestRendererBundle } from './renderer-test-harness.ts'
import { installUpdates } from './renderer-updates.ts'

test('resolveProjectPanelOpen applies transient autoCollapsed without mutating stored choices (#961)', () => {
  const choices: Record<string, boolean> = { p2: true, p3: false }
  expect(resolveProjectPanelOpen('p1', { open: true }, choices, 1, true)).toBe(
    false,
  )
  expect(resolveProjectPanelOpen('p1', { open: true }, choices, 1, false)).toBe(
    true,
  )
  expect(resolveProjectPanelOpen('p2', { open: true }, choices, 0, true)).toBe(
    false,
  )
  expect(resolveProjectPanelOpen('p2', { open: true }, choices, 0, false)).toBe(
    true,
  )
  expect(resolveProjectPanelOpen('p3', { open: true }, choices, 2, true)).toBe(
    false,
  )
  expect(resolveProjectPanelOpen('p3', { open: true }, choices, 2, false)).toBe(
    false,
  )
  expect(
    resolveProjectPanelOpen(undefined, { open: true }, choices, 0, true),
  ).toBe(true)
  expect(choices).toEqual({ p2: true, p3: false })
})

test('findTextMatches folds Turkish İ and i+U+0307 with exact UTF-16 highlight bounds (#965)', () => {
  const sample = 'Second question with İstanbul and İZMİR dotted capital'
  for (const query of [
    'istanbul',
    'İstanbul',
    'ISTANBUL',
    'i\u0307stanbul',
    'I\u0307stanbul',
  ]) {
    const spans = findTextMatches(sample, query)
    expect(spans).toEqual([{ start: 21, end: 29 }])
    expect(sample.slice(spans[0]!.start, spans[0]!.end)).toBe('İstanbul')
  }
  for (const query of ['izmir', 'İzmir', 'İZMİR', 'i\u0307zmir']) {
    const spans = findTextMatches(sample, query)
    expect(spans).toEqual([{ start: 34, end: 39 }])
    expect(sample.slice(spans[0]!.start, spans[0]!.end)).toBe('İZMİR')
  }
  expect(findTextMatches(sample, 'iz')).toEqual([{ start: 34, end: 36 }])
  expect(findTextMatches(sample, 'İZ')).toEqual([{ start: 34, end: 36 }])
  expect(findTextMatches(sample, 'mir')).toEqual([{ start: 36, end: 39 }])
  expect(findTextMatches(sample, 'dotted')).toEqual([{ start: 40, end: 46 }])
  expect(findTextMatches(sample, 'capital')).toEqual([{ start: 47, end: 54 }])

  // Decomposed i/I + combining dot above and standalone combining dot on other letters.
  expect(findTextMatches('i\u0307stanbul', 'istanbul')).toEqual([
    { start: 0, end: 9 },
  ])
  expect(findTextMatches('I\u0307stanbul', 'İstanbul')).toEqual([
    { start: 0, end: 9 },
  ])
  expect(findTextMatches('i\u0307tail', 'tail')).toEqual([{ start: 2, end: 6 }])
  expect(findTextMatches('i\u0307i\u0307', 'ii')).toEqual([
    { start: 0, end: 4 },
  ])
  expect(findTextMatches('İİ', 'i')).toEqual([
    { start: 0, end: 1 },
    { start: 1, end: 2 },
  ])
  expect(findTextMatches('a\u0307', '\u0307')).toEqual([{ start: 1, end: 2 }])

  // Dotless ı stays distinct from i/I; ß, Ä/ä, and emoji surrogate pairs stay exact.
  expect(findTextMatches('ıI', 'ı')).toEqual([{ start: 0, end: 1 }])
  expect(findTextMatches('ıI', 'i')).toEqual([{ start: 1, end: 2 }])
  expect(findTextMatches('ıI', 'I')).toEqual([{ start: 1, end: 2 }])
  expect(findTextMatches('Straße', 'ß')).toEqual([{ start: 4, end: 5 }])
  expect(findTextMatches('Straße', 'ẞ')).toEqual([{ start: 4, end: 5 }])
  expect(findTextMatches('Äpfel äpfel', 'ä')).toEqual([
    { start: 0, end: 1 },
    { start: 6, end: 7 },
  ])
  expect(findTextMatches('Äpfel äpfel', 'Ä')).toEqual([
    { start: 0, end: 1 },
    { start: 6, end: 7 },
  ])
  expect(findTextMatches('😀İstanbul😀', 'istanbul')).toEqual([
    { start: 2, end: 10 },
  ])
  expect(findTextMatches('End İ', 'İ')).toEqual([{ start: 4, end: 5 }])
  expect(findTextMatches('Final İ', 'İ')).toEqual([
    { start: 1, end: 2 },
    { start: 6, end: 7 },
  ])
  expect(findTextMatches('istanbul', 'İstanbul')).toEqual([
    { start: 0, end: 8 },
  ])
  expect(findTextMatches('😀İ😀', 'i')).toEqual([{ start: 2, end: 3 }])
  expect(findTextMatches('😀İ😀', 'İ')).toEqual([{ start: 2, end: 3 }])
})

const mod = process.platform === 'darwin' ? 'Meta' : 'Control'

const baseSettings: SettingsState = {
  model: 'test-provider/original',
  providers: [
    {
      name: 'test-provider',
      models: [{ id: 'original' }],
      credential: 'auth.json',
      custom: true,
    },
  ],
  setup: { required: false },
  locale: 'en',
  resolvedLocale: 'en',
  theme: 'system',
  chatTextSize: 'default',
  homeDir: '/Users/tester',
  folder: '/fixture',
  files: { config: '/fixture/config.json', auth: '/fixture/auth.json' },
  stopDaemonOnQuit: false,
  pinnedWorkspaces: [],
  workspacePreferences: {},
  lark: {
    appId: '',
    appSecretSaved: false,
    chats: [],
    envExpression: false,
    enabled: false,
    loaded: false,
  },
}

function makeProject(id: string, name: string): Project {
  return {
    id,
    channel: 'local',
    name,
    cwd: `/Users/tester/code/${id}`,
    hubSessionId: `hub-${id}`,
    checks: { folderExists: true, hasGit: true, hasAgentsMd: true },
  }
}

function makeSession(id: string, overrides: Partial<Session> = {}): Session {
  return {
    channel: 'local',
    sessionId: id,
    source: 'Desktop',
    chatId: null,
    chatKind: 'quick',
    projectId: null,
    task: id,
    state: 'done',
    requester: { id: 'local-user', name: 'You' },
    updatedAt: '2026-12-16T10:00:00.000Z',
    ...overrides,
  }
}

function makeThread(
  id: string,
  projectId: string,
  overrides: Partial<Session> = {},
): Session {
  return makeSession(id, {
    chatId: projectId,
    chatKind: 'direct',
    projectId,
    hasActivity: true,
    ...overrides,
  })
}

function makeHub(projectId: string): Session {
  return makeSession(`hub-${projectId}`, {
    chatId: projectId,
    chatKind: 'direct',
    projectId,
    isHub: true,
    task: '',
    blank: true,
    updatedAt: '2026-12-16T09:00:00.000Z',
  })
}

let scratch: string
let app: ElectronApplication
let page: Page

beforeAll(async () => {
  scratch = await mkdtemp(join(tmpdir(), 'vela-p3-ux-test-'))
  const desktop = resolve(import.meta.dir, '..')
  await ensureTestRendererBundle(desktop, scratch)
  await Bun.write(
    join(scratch, 'index.html'),
    '<!doctype html><meta charset="utf-8"><link rel="stylesheet" href="main.css"><div id="root"></div><script defer src="main.js"></script>',
  )
  await Bun.write(
    join(scratch, 'clear.html'),
    '<!doctype html><meta charset="utf-8"><script>for(const k of ["vela:sidebar-groups-collapsed","vela:last-view","vela:composer-drafts","vela:rail-width","vela:layout:v1","vela:theme","vela:locale"])try{localStorage.removeItem(k)}catch{}</script>',
  )
  const entry = join(scratch, 'electron.cjs')
  await Bun.write(
    entry,
    `const { app, BrowserWindow } = require('electron')
app.whenReady().then(() => {
  const window = new BrowserWindow({ show: process.platform === 'linux', width: 1280, height: 800, useContentSize: true, webPreferences: { backgroundThrottling: false } })
  return window.loadURL('about:blank')
})`,
  )
  app = await _electron.launch({
    executablePath: createRequire(import.meta.url)('electron'),
    env: {
      HOME: scratch,
      TMPDIR: scratch,
      VELA_DIR: join(scratch, 'data'),
      VELA_OFFLINE: '1',
      PATH: process.env.PATH,
    },
    args: [
      ...(process.platform === 'linux' ? ['--ozone-platform=headless'] : []),
      `--user-data-dir=${join(scratch, 'profile')}`,
      entry,
    ],
  })
  page = await app.firstWindow()
  await page.addInitScript(installUpdates)
  await page.setViewportSize({ width: 1280, height: 800 })
  page.setDefaultTimeout(process.env.CI ? 15_000 : 8_000)
}, 60_000)

afterAll(async () => {
  try {
    await app?.close()
  } finally {
    if (scratch) await rm(scratch, { recursive: true, force: true })
  }
}, 15_000)

async function settleFrames() {
  await page.evaluate(
    () =>
      new Promise<void>((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
      ),
  )
}

async function openRenderer(clearLastView = true) {
  if (page.url().startsWith('file:')) {
    await page.evaluate((dropLastView) => {
      window.dispatchEvent(new Event('pagehide'))
      for (const key of [
        'vela:sidebar-groups-collapsed',
        'vela:composer-drafts',
        'vela:rail-width',
        'vela:layout:v1',
        'vela:theme',
        'vela:locale',
        ...(dropLastView ? ['vela:last-view'] : []),
      ]) {
        localStorage.removeItem(key)
      }
    }, clearLastView)
  } else if (clearLastView) {
    await page.goto(pathToFileURL(join(scratch, 'clear.html')).href)
  }
  await page.goto(pathToFileURL(join(scratch, 'index.html')).href)
  await page
    .getByRole('button', { name: 'Engine and model', exact: true })
    .waitFor({ timeout: 12_000 })
}

async function installBridge(config: {
  channels?: Array<{ name: string; description: string }>
  projects?: Project[]
  sessions?: Session[]
  messages?: Record<string, Message[]>
  nextMenuChoice?: string | null
}) {
  return page.addInitScript(
    ({ settings, channels, projects, sessions, messages, nextMenuChoice }) => {
      const currentSettings: SettingsState = { ...settings }
      const bridge: Partial<DesktopBridge> = {
        settings: async () => currentSettings,
        channels: async () => channels,
        connection: async () => ({ connected: true }),
        legacyProjects: async () => projects,
        sessions: async (channel, projectId) =>
          sessions.filter((session) => {
            if (session.channel !== channel) return false
            if (!projectId) return true
            if (projectId === 'quick') return session.projectId === null
            return (
              session.projectId === projectId || session.chatId === projectId
            )
          }),
        messages: async (input) => ({
          messages: messages[input.sessionId] ?? [],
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
          cwd: '/Users/tester',
          modelLabel: 'test-provider/original',
          thinkingLevel: 'off',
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
        listDrivers: async () => [{ id: 'vela', available: true }],
        driverModels: async () => ({
          models: [{ id: 'test-provider/original', name: 'Original' }],
          thinkingLevels: ['off', 'low', 'medium', 'high'],
        }),
        listApprovals: async () => [],
        workspaceActivity: async () => [],
        searchMessages: async () => [],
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
        savePreferences: async (patch) => {
          Object.assign(currentSettings, patch)
          return currentSettings
        },
        showContextMenu: async () => nextMenuChoice ?? null,
        onEvent: () => () => {},
        onNavigateSession: () => () => {},
        onOpenSettings: () => () => {},
      }
      window.vela = { ...window.vela, ...bridge } as DesktopBridge
    },
    {
      settings: baseSettings,
      channels: config.channels ?? [{ name: 'local', description: 'Local' }],
      projects: config.projects ?? [],
      sessions: config.sessions ?? [],
      messages: config.messages ?? {},
      nextMenuChoice: config.nextMenuChoice ?? null,
    },
  )
}

test('narrow-width Threads drawer auto-close stays transient while explicit Hide threads persists (#961)', async () => {
  const alpha = makeProject('proj-alpha', 'Alpha')
  const beta = makeProject('proj-beta', 'Beta')
  const empty = makeProject('proj-empty', 'EmptyProj')
  const lark: Project = {
    id: 'oc_group_1',
    channel: 'lark',
    name: 'TeamLark',
    sessionId: 'lark-root',
  }
  const script = await installBridge({
    channels: [
      { name: 'local', description: 'Local' },
      { name: 'lark', description: 'Lark' },
    ],
    projects: [alpha, beta, empty, lark],
    sessions: [
      makeHub(alpha.id),
      makeThread('t-alpha-1', alpha.id, { task: 'Alpha thread' }),
      makeHub(beta.id),
      makeThread('t-beta-1', beta.id, { task: 'Beta thread' }),
      makeHub(empty.id),
      makeSession('t-lark-1', {
        channel: 'lark',
        chatId: lark.id,
        chatKind: 'group',
        projectId: lark.id,
        topic: { rootId: 'r1', threadId: 'th1' },
        task: 'Lark topic',
      }),
    ],
    messages: { 'lark-root': [] },
  })

  const sidebar = page.getByLabel('Sidebar')
  const banner = page.getByRole('banner')
  const drawer = page.getByRole('complementary', { name: 'Threads' })
  const showThreads = page.getByRole('button', { name: 'Show threads' })
  const hideThreads = page.getByRole('button', { name: 'Hide threads' })

  const openProject = async (
    name: string,
    kind: 'Local' | 'Lark' = 'Local',
  ) => {
    await sidebar
      .getByRole('button', { name: `${name} ${kind}`, exact: true })
      .click()
    await banner.getByRole('heading', { name, exact: true }).waitFor()
    await settleFrames()
  }
  const openSettings = async () => {
    await sidebar.getByRole('button', { name: 'Settings', exact: true }).click()
    await banner
      .getByRole('heading', { name: 'Settings', exact: true })
      .waitFor()
    await settleFrames()
  }
  const resize = async (width: number) => {
    await page.setViewportSize({ width, height: 800 })
    await settleFrames()
  }
  const expectOpen = async () => {
    await drawer.waitFor({ timeout: 5_000 })
    expect(await drawer.count()).toBe(1)
    expect(await hideThreads.getAttribute('aria-pressed')).toBe('true')
  }
  const expectHidden = async (badge: string) => {
    await drawer.waitFor({ state: 'detached' })
    expect(await drawer.count()).toBe(0)
    expect(await showThreads.getAttribute('aria-pressed')).toBe('false')
    expect((await showThreads.textContent())?.trim()).toBe(badge)
  }

  try {
    await resize(1280)
    await openRenderer()

    // Widen without leaving restores auto-closed drawer.
    await openProject('Alpha')
    await expectOpen()
    await resize(900)
    await expectHidden('1')
    await resize(1280)
    await expectOpen()

    // Narrow auto-close -> leave for another project -> widen -> return restores open.
    await resize(900)
    await expectHidden('1')
    await openProject('Beta')
    await expectHidden('1')
    await resize(1280)
    await expectOpen()
    await openProject('Alpha')
    await expectOpen()

    // Narrow auto-close -> leave for Settings -> widen -> return restores open.
    await resize(900)
    await expectHidden('1')
    await openSettings()
    await resize(1280)
    await openProject('Alpha')
    await expectOpen()

    // Explicit Hide threads stays hidden across narrow resize, leave, widen, and return.
    await hideThreads.click()
    await expectHidden('1')
    await resize(900)
    await expectHidden('1')
    await openProject('Beta')
    await openSettings()
    await resize(1280)
    await openProject('Alpha')
    await expectHidden('1')

    // Manually opened 0-thread drawer stays open after narrow auto-close -> leave -> widen -> return.
    await openProject('EmptyProj')
    await expectHidden('')
    await showThreads.click()
    await expectOpen()
    await resize(900)
    await expectHidden('')
    await openSettings()
    await resize(1280)
    await openProject('EmptyProj')
    await expectOpen()

    // Lark project narrow auto-close is also transient.
    await openProject('TeamLark', 'Lark')
    await expectOpen()
    await resize(900)
    await expectHidden('1')
    await openSettings()
    await resize(1280)
    await openProject('TeamLark', 'Lark')
    await expectOpen()

    // Explicit Close threads button at narrow width stays hidden once widened.
    await openProject('Beta')
    await resize(900)
    await expectHidden('1')
    await showThreads.click()
    await expectOpen()
    await drawer.getByRole('button', { name: 'Close threads' }).click()
    await expectHidden('1')
    await resize(1280)
    await expectHidden('1')

    // Initial narrow mount does not lock Alpha closed once widened.
    await resize(900)
    await openRenderer()
    await openProject('Alpha')
    await expectHidden('1')
    await openSettings()
    await resize(1280)
    await openProject('Alpha')
    await expectOpen()

    // Initial narrow mount also restores when widened without leaving.
    await resize(900)
    await openRenderer()
    await openProject('Alpha')
    await expectHidden('1')
    await resize(1280)
    await expectOpen()
  } finally {
    await page.setViewportSize({ width: 1280, height: 800 })
    await script.dispose()
  }
}, 60_000)

test('Escape in expanded thread sheet closes slash menu or cancels rename from Save without closing sheet (#962)', async () => {
  const project = makeProject('proj-esc', 'EscProj')
  const script = await installBridge({
    projects: [project],
    sessions: [
      makeHub(project.id),
      makeThread('t-esc-1', project.id, { task: 'Worker thread' }),
      makeSession('qc-esc', { task: 'Quick rename' }),
    ],
    nextMenuChoice: 'rename',
  })

  const sidebar = page.getByLabel('Sidebar')
  const drawer = page.getByRole('complementary', { name: 'Threads' })
  const sheet = page.getByRole('dialog', { name: 'Worker thread' })

  const expectSheetOpen = async () => {
    await settleFrames()
    expect(await sheet.getAttribute('data-state')).toBe('open')
    expect(await sheet.isVisible()).toBe(true)
  }

  try {
    await page.setViewportSize({ width: 1280, height: 800 })
    await openRenderer()
    await sidebar.getByRole('button', { name: 'EscProj Local' }).click()
    await drawer.getByRole('button', { name: /Worker thread/ }).click()
    await drawer.getByRole('button', { name: 'Expand thread' }).click()
    await sheet.waitFor()

    const composer = sheet.getByLabel('Message Vela')
    const slashMenu = sheet.getByRole('listbox', { name: 'Slash commands' })

    // Slash menu open in expanded sheet: Escape closes only the menu and keeps /mod.
    await composer.fill('/mod')
    await slashMenu.waitFor()
    await composer.press('Escape')
    await slashMenu.waitFor({ state: 'hidden' })
    expect(await composer.inputValue()).toBe('/mod')
    await expectSheetOpen()

    // Slash menu open with focus outside composer: Escape still dismisses menu first.
    await sheet
      .getByRole('button', { name: 'Slash commands', exact: true })
      .click()
    await slashMenu.waitFor()
    await sheet.focus()
    await page.keyboard.press('Escape')
    await slashMenu.waitFor({ state: 'hidden' })
    expect(await composer.inputValue()).toBe('/mod')
    await expectSheetOpen()

    // Forced-open slash state with 0 matches: Escape dismisses it and keeps sheet open.
    await composer.fill('/zzzz')
    const slashBtn = sheet.getByRole('button', {
      name: 'Slash commands',
      exact: true,
    })
    // Typing /zzzz already sets slashOpen via activeQuery; toggle off then on for slashForcedOpen.
    await slashBtn.click()
    expect(await slashBtn.getAttribute('aria-pressed')).toBe('false')
    await slashBtn.click()
    expect(await slashBtn.getAttribute('aria-pressed')).toBe('true')
    await page.keyboard.press('Escape')
    await settleFrames()
    expect(await slashBtn.getAttribute('aria-pressed')).toBe('false')
    expect(await composer.inputValue()).toBe('/zzzz')
    await expectSheetOpen()
    await composer.fill('')

    // Rename Save button focused: Escape cancels rename and keeps sheet open.
    await sheet.getByRole('button', { name: 'Thread actions' }).click()
    const renameInput = sheet.getByLabel('Session name')
    await renameInput.waitFor()
    await renameInput.fill('Worker thread EDITED')
    await page.keyboard.press('Tab')
    const saveBtn = sheet.getByRole('button', { name: 'Save', exact: true })
    expect(await saveBtn.evaluate((el) => document.activeElement === el)).toBe(
      true,
    )
    await page.keyboard.press('Escape')
    await renameInput.waitFor({ state: 'detached' })
    await expectSheetOpen()
    expect(
      await sheet.getByRole('heading', { name: 'Worker thread' }).isVisible(),
    ).toBe(true)

    // Rename input focused: Escape still cancels rename and keeps sheet open.
    await sheet.getByRole('button', { name: 'Thread actions' }).click()
    await renameInput.waitFor()
    await renameInput.press('Escape')
    await renameInput.waitFor({ state: 'detached' })
    await expectSheetOpen()

    // Nothing open: Escape closes sheet.
    await sheet.focus()
    await page.keyboard.press('Escape')
    await sheet.waitFor({ state: 'hidden' })

    // With both slash menu and EnginePicker popover open and focus on the trigger button,
    // Escape closes one layer per keypress: popover -> slash menu -> sheet.
    await drawer.getByRole('button', { name: 'Expand thread' }).click()
    await sheet.waitFor()
    await composer.fill('/mod')
    await slashMenu.waitFor()
    const engineTrigger = sheet.getByRole('button', {
      name: 'Engine and model',
      exact: true,
    })
    await engineTrigger.click()
    const enginePopover = sheet.getByRole('dialog', {
      name: 'Engine and model',
    })
    await enginePopover.waitFor()
    await engineTrigger.focus()
    expect(
      await engineTrigger.evaluate((el) => document.activeElement === el),
    ).toBe(true)
    expect(await slashMenu.isVisible()).toBe(true)

    await page.keyboard.press('Escape')
    await enginePopover.waitFor({ state: 'hidden' })
    await settleFrames()
    expect(await slashMenu.isVisible()).toBe(true)
    await expectSheetOpen()

    await page.keyboard.press('Escape')
    await slashMenu.waitFor({ state: 'hidden' })
    expect(await composer.inputValue()).toBe('/mod')
    await expectSheetOpen()

    await page.keyboard.press('Escape')
    await sheet.waitFor({ state: 'hidden' })

    // Non-forced unmatched slash query (/zzzz) does not trap Escape; sheet closes on first Escape.
    await drawer.getByRole('button', { name: 'Expand thread' }).click()
    await sheet.waitFor()
    await composer.fill('/zzzz')
    await slashMenu.waitFor({ state: 'detached' })
    await composer.press('Escape')
    await sheet.waitFor({ state: 'hidden' })

    // A background slash menu in the main session does not block closing the expanded sheet.
    const mainComposer = page.getByLabel('Message Vela in this project')
    await mainComposer.fill('/mod')
    await page.getByRole('listbox', { name: 'Slash commands' }).waitFor()
    await drawer.getByRole('button', { name: 'Expand thread' }).click()
    await sheet.waitFor()
    await sheet.focus()
    await page.keyboard.press('Escape')
    await sheet.waitFor({ state: 'hidden' })

    // Drawer inline rename Save button Escape cancels rename without popping back to thread list.
    await drawer.getByRole('button', { name: 'Thread actions' }).click()
    const drawerRename = drawer.getByLabel('Session name')
    await drawerRename.waitFor()
    await page.keyboard.press('Tab')
    await page.keyboard.press('Escape')
    await drawerRename.waitFor({ state: 'detached' })
    expect(
      await drawer.getByRole('button', { name: 'Back to threads' }).isVisible(),
    ).toBe(true)

    // Rename session dialog opened via /name still closes on Escape.
    const drawerComposer = drawer.getByLabel('Message Vela')
    await drawerComposer.fill('/name ')
    await drawerComposer.press('Enter')
    const renameDialog = page.getByRole('dialog', { name: 'Rename session' })
    await renameDialog.waitFor()
    await renameDialog
      .getByLabel('Session name', { exact: true })
      .press('Escape')
    await renameDialog.waitFor({ state: 'hidden' })
  } finally {
    await script.dispose()
  }
}, 25_000)

test('in-session find matches lowercase Turkish İ queries and closes on Esc after Next/Previous (#965)', async () => {
  const project = makeProject('proj-find', 'FindProj')
  const sample = 'Second question with İstanbul and İZMİR dotted capital'
  const extra = 'Emoji 😀 and Äpfel and Straße and ıI tail'
  const findProject = {
    ...makeProject('proj-find-chat', 'Find chat'),
    hubSessionId: 'qc-find',
  }
  const script = await installBridge({
    projects: [project, findProject],
    sessions: [
      makeSession('qc-find', {
        chatId: findProject.id,
        chatKind: 'direct',
        projectId: findProject.id,
        isHub: true,
        task: 'Find chat',
      }),
      makeHub(project.id),
      makeThread('t-find-1', project.id, { task: 'Find thread' }),
    ],
    messages: {
      'qc-find': [
        {
          id: 'm1',
          sessionId: 'qc-find',
          role: 'user',
          text: sample,
          createdAt: '2026-12-16T10:00:00.000Z',
        },
        {
          id: 'm2',
          sessionId: 'qc-find',
          role: 'assistant',
          text: sample,
          createdAt: '2026-12-16T10:01:00.000Z',
        },
        {
          id: 'm3',
          sessionId: 'qc-find',
          role: 'user',
          text: extra,
          createdAt: '2026-12-16T10:02:00.000Z',
        },
      ],
      't-find-1': [
        {
          id: 'tm1',
          sessionId: 't-find-1',
          role: 'user',
          text: 'layout one layout two',
          createdAt: '2026-12-16T10:03:00.000Z',
        },
      ],
    },
  })

  const pageErrors: string[] = []
  const onPageError = (error: Error) => pageErrors.push(error.message)
  page.on('pageerror', onPageError)

  const readHighlights = () =>
    page.evaluate(() => {
      const read = (name: string) => {
        const hl = CSS.highlights?.get(name)
        if (!hl) return []
        return [...hl].map((range) => ({
          text: range.toString(),
          start: range.startOffset,
          end: range.endOffset,
        }))
      }
      return { all: read('vela-find'), current: read('vela-find-current') }
    })

  try {
    await page.setViewportSize({ width: 1280, height: 800 })
    await openRenderer()
    await page
      .getByLabel('Sidebar')
      .getByRole('button', { name: 'Find chat Local', exact: true })
      .click()
    await page.getByText(extra, { exact: true }).waitFor()

    const findBar = page.locator('search[aria-label="Find in session"]')
    const findInput = findBar.getByLabel('Find in session')
    const nextBtn = findBar.getByRole('button', { name: 'Next match' })
    const prevBtn = findBar.getByRole('button', { name: 'Previous match' })

    await page.keyboard.press(`${mod}+f`)
    await findBar.waitFor()

    // Keystroke-by-keystroke typing must never re-select and overwrite prior characters.
    await page.keyboard.type('istanbul', { delay: 10 })
    expect(await findInput.inputValue()).toBe('istanbul')
    await findBar.getByText('2 of 2', { exact: true }).waitFor()

    for (const [query, expected] of [
      ['istanbul', { text: 'İstanbul', start: 21, end: 29 }],
      ['izmir', { text: 'İZMİR', start: 34, end: 39 }],
      ['İzmir', { text: 'İZMİR', start: 34, end: 39 }],
      ['İstanbul', { text: 'İstanbul', start: 21, end: 29 }],
      ['İZ', { text: 'İZ', start: 34, end: 36 }],
    ] as const) {
      await findInput.fill(query)
      await findBar.getByText('2 of 2', { exact: true }).waitFor()
      const hl = await readHighlights()
      expect(hl.all).toEqual([expected, expected])
      expect(pageErrors).toEqual([])
      expect(
        await page.locator('#root').evaluate((el) => el.childElementCount),
      ).toBeGreaterThan(0)
    }

    // Esc after clicking Next match closes find bar and clears highlights.
    await findInput.fill('istanbul')
    await findBar.getByText('2 of 2', { exact: true }).waitFor()
    await nextBtn.click()
    await findBar.getByText('1 of 2', { exact: true }).waitFor()
    await page.keyboard.press('Escape')
    await findBar.waitFor({ state: 'detached' })
    expect(await readHighlights()).toEqual({ all: [], current: [] })

    // Esc after clicking Previous match closes find bar and clears highlights.
    await page.keyboard.press(`${mod}+f`)
    await findBar.waitFor()
    await findInput.fill('istanbul')
    await findBar.getByText('2 of 2', { exact: true }).waitFor()
    await nextBtn.click()
    await findBar.getByText('1 of 2', { exact: true }).waitFor()
    await prevBtn.click()
    await findBar.getByText('2 of 2', { exact: true }).waitFor()
    await page.keyboard.press('Escape')
    await findBar.waitFor({ state: 'detached' })
    expect(await readHighlights()).toEqual({ all: [], current: [] })

    // Esc from input closes find bar, while IME composition does not.
    await page.keyboard.press(`${mod}+f`)
    await findBar.waitFor()
    await findInput.fill('istanbul')
    await findInput.dispatchEvent('keydown', {
      key: 'Escape',
      isComposing: true,
      bubbles: true,
    })
    await settleFrames()
    expect(await findBar.isVisible()).toBe(true)

    // Opening a dialog above find lets Esc close the dialog first, then find.
    await page.keyboard.press(`${mod}+k`)
    const palette = page.getByRole('dialog')
    await palette.waitFor()
    await page.keyboard.press('Escape')
    await palette.waitFor({ state: 'hidden' })
    expect(await findBar.isVisible()).toBe(true)
    await page.keyboard.press('Escape')
    await findBar.waitFor({ state: 'detached' })

    // Inside ThreadsDrawer, Esc after clicking Next match closes only find, not the thread.
    await page
      .getByLabel('Sidebar')
      .getByRole('button', { name: 'FindProj Local' })
      .click()
    const drawer = page.getByRole('complementary', { name: 'Threads' })
    await drawer.getByRole('button', { name: /Find thread/ }).click()
    await drawer.getByText('layout one layout two', { exact: true }).waitFor()
    await drawer.getByLabel('Message Vela').click()
    await page.keyboard.press(`${mod}+f`)
    const drawerFind = drawer.locator('search[aria-label="Find in session"]')
    await drawerFind.waitFor()
    await drawerFind.getByLabel('Find in session').fill('layout')
    await drawerFind.getByText('2 of 2', { exact: true }).waitFor()
    await drawerFind.getByRole('button', { name: 'Next match' }).click()
    await drawerFind.getByText('1 of 2', { exact: true }).waitFor()
    await page.keyboard.press('Escape')
    await drawerFind.waitFor({ state: 'detached' })
    expect(
      await drawer.getByRole('button', { name: 'Back to threads' }).isVisible(),
    ).toBe(true)

    // Esc from find input inside the drawer also closes only find.
    await drawer.getByLabel('Message Vela').click()
    await page.keyboard.press(`${mod}+f`)
    await drawerFind.waitFor()
    await drawerFind.getByLabel('Find in session').press('Escape')
    await drawerFind.waitFor({ state: 'detached' })
    expect(
      await drawer.getByRole('button', { name: 'Back to threads' }).isVisible(),
    ).toBe(true)
    expect(pageErrors).toEqual([])
  } finally {
    page.off('pageerror', onPageError)
    await script.dispose()
  }
}, 25_000)
