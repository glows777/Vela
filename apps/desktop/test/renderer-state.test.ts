import { afterAll, beforeAll, expect, test } from 'bun:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { $ } from 'bun'
import { _electron, type ElectronApplication, type Page } from 'playwright'
import type {
  DesktopBridge,
  Event,
  Project,
  Session,
  SettingsState,
  StreamEvent,
} from '../src/shared/bridge.ts'
import type { SessionBranchInfo } from '../src/shared/session-branching.ts'
import {
  checkPickerLayout,
  pickerLayoutFixture,
} from './engine-picker-layout.ts'
import { installUpdates, registerUpdateTests } from './renderer-updates.ts'

let scratch: string
let app: ElectronApplication
let page: Page

beforeAll(async () => {
  scratch = await mkdtemp(join(tmpdir(), 'vela-renderer-test-'))
  const desktop = resolve(import.meta.dir, '..')
  // Build via Vite in a fresh process so Tailwind v4 compiles identically to production
  // and Vite's signal handlers never collide with the Bun test runner.
  await $`bunx --no-install vite build --config vite.test-renderer.config.mjs --outDir ${scratch} --mode development --logLevel error`
    .cwd(desktop)
    .quiet()
  await Bun.write(
    join(scratch, 'index.html'),
    '<!doctype html><meta charset="utf-8"><link rel="stylesheet" href="main.css"><div id="root"></div><script defer src="main.js"></script>',
  )
  await Bun.write(
    join(scratch, 'clear.html'),
    '<!doctype html><meta charset="utf-8"><script>for(const k of ["vela:sidebar-groups-collapsed","vela:last-view","vela:composer-drafts"])try{localStorage.removeItem(k)}catch{}</script>',
  )
  await $`bun build ./test/image-draft-main.ts --target=node --format=cjs --external electron --outdir ${scratch}`
    .cwd(desktop)
    .quiet()
  await Bun.write(
    join(scratch, 'preload.cjs'),
    `
const { contextBridge, ipcRenderer, webUtils } = require('electron')
contextBridge.exposeInMainWorld('imageFiles', {
  chooseFiles: () => ipcRenderer.invoke('choose-files'),
  getDroppedFilePath: file => webUtils.getPathForFile(file),
  request: (action, input) => ipcRenderer.invoke('image-test', action, input),
})`,
  )
  const entry = join(scratch, 'electron.cjs')
  await Bun.write(
    entry,
    `const { app, BrowserWindow } = require('electron')
const path = require('node:path')
require('./image-draft-main.js')
app.whenReady().then(() => {
  const window = new BrowserWindow({ show: process.platform === 'linux', width: 1280, height: 800, useContentSize: true, webPreferences: { backgroundThrottling: false, preload: path.join(__dirname, 'preload.cjs') } })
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
  page.setDefaultTimeout(5_000)
}, 60_000)

// Electron and Playwright must both finish closing before the profile is removed.
// On a loaded macOS runner this can exceed Bun's five-second hook deadline.
afterAll(async () => {
  try {
    await app?.close()
  } finally {
    if (scratch) await rm(scratch, { recursive: true, force: true })
  }
}, 15_000)

async function openRenderer() {
  if (page.url().startsWith('file:')) {
    await page.evaluate(() => {
      // Flush any pending debounced draft timer before clearing so the
      // navigation's own pagehide cannot write it back to localStorage.
      window.dispatchEvent(new Event('pagehide'))
      for (const key of [
        'vela:sidebar-groups-collapsed',
        'vela:last-view',
        'vela:composer-drafts',
      ]) {
        localStorage.removeItem(key)
      }
    })
  } else {
    await page.goto(pathToFileURL(join(scratch, 'clear.html')).href)
  }
  await page.goto(pathToFileURL(join(scratch, 'index.html')).href)
  await page
    .getByRole('button', { name: 'Engine and model', exact: true })
    .waitFor({ timeout: 12_000 })
}

const initialSettings: SettingsState = {
  model: 'test-provider/original',
  providers: [
    {
      name: 'test-provider',
      models: [{ id: 'original' }, { id: 'replacement' }],
      credential: 'auth.json',
      custom: true,
    },
  ],
  setup: { required: false },
  theme: 'system',
  chatTextSize: 'default',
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

test('a long workspace list scrolls without covering sidebar projects', async () => {
  const script = await page.addInitScript((settings) => {
    const bridge: Partial<DesktopBridge> = {
      settings: async () => ({ ...settings, pinnedWorkspaces: ['/workspace'] }),
      channels: async () => [{ name: 'local', description: 'Local' }],
      connection: async () => ({ connected: true }),
      projects: async () =>
        ['Alpha', 'Beta', 'Gamma'].map(
          (name): Project => ({
            id: name,
            channel: 'local',
            name,
            cwd: `/${name}`,
          }),
        ),
      sessions: async () =>
        Array.from(
          { length: 54 },
          (_, i): Session => ({
            channel: 'local',
            sessionId: `session-${i}`,
            source: i % 2 ? 'CLI' : 'Desktop',
            chatId: null,
            chatKind: 'quick',
            projectId: null,
            workspaceCwd: '/workspace',
            task: `Session ${i + 1}`,
            state: 'done',
            requester: { id: 'local-user', name: 'You' },
            updatedAt: '2026-01-01T00:00:00Z',
          }),
        ),
      workspaceActivity: async ({ query }) =>
        Array.from({ length: 54 }, (_, i) => ({
          sessionId: `session-${i}`,
          messageId: `message-${i}`,
          createdAt: new Date().toISOString(),
          preview: i === 53 ? 'Hidden phrase' : 'Another message',
        })).filter((row) =>
          row.preview.toLowerCase().includes(query.toLowerCase()),
        ),
      openMessage: async ({ sessionId, messageId }) => ({
        session: (await bridge.sessions!('local')).find(
          (s) => s.sessionId === sessionId,
        )!,
        messages: [
          {
            id: messageId,
            sessionId,
            role: 'user',
            text: 'Hidden phrase',
            createdAt: new Date().toISOString(),
          },
        ],
      }),
      onEvent: () => () => {},
    }
    window.vela = { ...window.vela, ...bridge }
  }, initialSettings)
  await openRenderer()
  await script.dispose()

  const sidebar = page.getByLabel('Sidebar')
  const project = sidebar.getByRole('button', { name: 'Gamma Local' })
  const sessions = sidebar.getByRole('region', { name: 'Sessions' })
  const rendered = sessions.getByRole('button', { name: /^Session \d+$/ })
  await rendered.first().waitFor()
  expect(await rendered.count()).toBe(5)
  for (const n of [10, 15, 20]) {
    await sessions.getByRole('button', { name: 'Show more' }).click()
    await rendered.nth(n - 1).waitFor()
    expect(await rendered.count()).toBe(n)
  }
  expect(
    await sessions.getByRole('button', { name: 'Show more' }).count(),
  ).toBe(0)
  const last = sessions.getByRole('button', { name: 'Session 20', exact: true })
  const bottom = await project.evaluate(
    (row) => row.getBoundingClientRect().bottom,
  )
  const top = await sessions.evaluate((el) => el.getBoundingClientRect().top)
  expect(top).toBeGreaterThanOrEqual(bottom)
  await project.click({ trial: true })
  await last.click({ trial: true })
  await sidebar.getByRole('button', { name: 'Settings' }).click({ trial: true })
  const dialog = page.getByRole('dialog')
  const results = dialog.getByRole('listbox', { name: 'Session results' })
  await sessions.getByRole('button', { name: 'View all', exact: true }).click()
  await results.getByRole('option').last().waitFor()
  expect(await results.getByRole('option').count()).toBe(54)
  await page.keyboard.press('Escape')
  await sessions.getByRole('button', { name: 'Show less' }).click()
  await sessions.getByRole('button', { name: /View all 54/ }).click()
  await dialog.getByText('Calendar', { exact: true }).click()
  const today = dialog.locator('[aria-current=date]')
  await dialog.locator('[aria-current=date][title$="54 sessions"]').waitFor()
  expect(await today.locator('i').count()).toBe(3)
  await today.click()
  await dialog.getByRole('combobox', { name: 'Session source' }).click()
  await dialog.getByRole('option', { name: 'CLI', exact: true }).click()
  expect(await results.getByRole('option').count()).toBe(27)
  const search = dialog.getByLabel('Search titles and messages')
  await search.fill('hidden phrase')
  await dialog.locator('[aria-current=date][title$="1 session"]').waitFor()
  expect(await today.locator('i').count()).toBe(1)
  await search.press('Enter')
  await page.locator('[data-message-id="message-53"]').waitFor()
  const selected = sessions.getByRole('button', { name: /Session 54/ })
  await selected.click({ trial: true })
  expect(await selected.getAttribute('aria-current')).toBe('page')
  // History restores across reloads. Return to Home before the next renderer fixture.
  await sidebar.getByRole('button', { name: 'Home', exact: true }).click()
  await page
    .getByRole('button', { name: 'Engine and model', exact: true })
    .waitFor()
}, 20_000)

test('saving a model in Settings updates the engine picker on its next open', async () => {
  const script = await page.addInitScript((settings) => {
    const bridge: Partial<DesktopBridge> = {
      settings: async () => settings,
      channels: async () => [],
      projects: async () => [],
      listDrivers: async () => [{ id: 'vela', available: true }],
      driverModels: async () => ({
        models: [{ id: settings.model!, name: settings.model! }],
        thinkingLevels: [],
      }),
      saveModel: async ({ provider, model }) => {
        settings.model = `${provider}/${model}`
        return { ...settings }
      },
      onEvent: () => () => {},
    }
    window.vela = { ...window.vela, ...bridge }
  }, initialSettings)
  await openRenderer()
  await script.dispose()
  const engine = page.getByRole('button', {
    name: 'Engine and model',
    exact: true,
  })
  const picker = page.getByRole('dialog', { name: 'Engine and model' })
  await engine.click()
  await picker.getByRole('button', { name: 'test-provider/original' }).waitFor()
  await page.keyboard.press('Escape')
  await picker.waitFor({ state: 'hidden' })

  const sidebar = page.getByLabel('Sidebar')
  await sidebar.getByRole('button', { name: 'Settings', exact: true }).click()
  await page
    .getByLabel('Settings sections')
    .getByRole('button', { name: 'Models' })
    .click()
  await page.getByRole('button', { name: 'Change model' }).click()
  const settings = page.getByRole('dialog', { name: 'Change the model' })
  await settings.getByRole('combobox', { name: 'Model', exact: true }).click()
  await page.getByRole('option', { name: 'replacement', exact: true }).click()
  await settings.getByRole('button', { name: 'Verify and save' }).click()
  await settings.waitFor({ state: 'hidden' })
  await page.getByText('test-provider/replacement', { exact: true }).waitFor()

  await sidebar.getByRole('button', { name: 'Home', exact: true }).click()
  await engine.click()
  await picker
    .getByRole('button', { name: 'test-provider/replacement' })
    .waitFor()
  expect(
    await picker
      .getByRole('button', { name: 'test-provider/original' })
      .count(),
  ).toBe(0)
}, 20_000)

test('thinking levels follow the draft model and stay staged until Apply', async () => {
  const script = await page.addInitScript((settings) => {
    window.vela = {
      ...window.vela,
      settings: async () => settings,
      channels: async () => [],
      projects: async () => [],
      listDrivers: async () => [{ id: 'vela', available: true }],
      driverModels: async () => ({
        thinkingLevels: [],
        models: [
          {
            id: settings.model!,
            name: 'Original',
            thinkingLevels: ['low', 'medium', 'high', 'xhigh', 'max'],
          },
          {
            id: 'test-provider/replacement',
            name: 'Replacement',
            thinkingLevels: ['off', 'high', 'max'],
          },
          {
            id: 'test-provider/all',
            name: 'All',
            thinkingLevels: [
              'off',
              'minimal',
              'low',
              'medium',
              'high',
              'xhigh',
              'max',
            ],
          },
          { id: 'test-provider/fixed', name: 'Fixed', thinkingLevels: ['off'] },
        ],
      }),
      onEvent: () => () => {},
    } as Partial<DesktopBridge> as DesktopBridge
  }, initialSettings)
  await openRenderer()
  await script.dispose()
  const engine = page.getByRole('button', { name: 'Engine and model' })
  const trigger = page.getByRole('button', { name: 'Thinking level' })
  const picker = page.getByRole('dialog', { name: 'Engine and model' })
  const slider = page.getByRole('slider', { name: 'Thinking level' })
  await engine.click()
  await slider.waitFor()
  expect(await slider.getAttribute('aria-valuetext')).toBe('Default')
  expect(await slider.getAttribute('max')).toBe('4')
  await picker.getByRole('button', { name: 'Fixed', exact: true }).click()
  await picker.waitFor({ state: 'hidden' })
  await engine.click()
  await picker.getByRole('group', { name: 'Model' }).waitFor()
  expect(await slider.count()).toBe(0)
  await picker.getByRole('button', { name: 'All', exact: true }).click()
  await picker.waitFor({ state: 'hidden' })
  await engine.click()
  await slider.waitFor()
  expect(await slider.getAttribute('max')).toBe('6')
  await picker.getByRole('button', { name: 'Replacement', exact: true }).click()
  await picker.waitFor({ state: 'hidden' })
  await engine.click()
  await slider.waitFor()
  expect(await slider.getAttribute('max')).toBe('2')
  await picker.getByText('Max', { exact: true }).click()
  expect(await trigger.textContent()).toBe('Thinking')
  expect(await slider.getAttribute('aria-valuetext')).toBe('Max')
  const list = (await picker
    .getByRole('group', { name: 'Model' })
    .boundingBox())!
  const stops = picker.locator('[data-stop]')
  const off = (await stops.first().boundingBox())!
  const max = (await stops.last().boundingBox())!
  expect(off.x).toBeCloseTo(list.x, 0)
  expect(max.x + max.width).toBeCloseTo(list.x + list.width, 0)
  await page.emulateMedia({ colorScheme: 'dark' })
  try {
    const selected = stops.last()
    await page.mouse.move(0, 0)
    const background = () =>
      selected.evaluate((el) => getComputedStyle(el).backgroundColor)
    const mint = await background()
    await selected.hover()
    expect(await background()).toBe(mint)
  } finally {
    await page.emulateMedia({ colorScheme: null })
  }
  await picker.getByRole('button', { name: 'Apply' }).click()
  await picker.waitFor({ state: 'hidden' })
  expect(await trigger.textContent()).toBe('Max')

  const box = (await trigger.boundingBox())!
  const x = box.x + box.width / 2
  const y = box.y + box.height / 2
  await page.mouse.move(x, y)
  await page.mouse.down()
  await page.mouse.move(x - 36, y, { steps: 4 })
  await slider.waitFor()
  expect(await slider.getAttribute('aria-valuetext')).toBe('High')
  await page.mouse.up()
  await slider.waitFor({ state: 'hidden' })
  await trigger.filter({ hasText: 'High' }).waitFor()
  await trigger.click()
  await slider.waitFor()
  const rail = (await slider.boundingBox())!
  await page.mouse.move(rail.x + rail.width / 2, rail.y + 15)
  await page.mouse.down()
  await page.mouse.move(rail.x + rail.width - 4, rail.y + 15, { steps: 5 })
  expect(await slider.getAttribute('aria-valuetext')).toBe('Max')
  expect(await trigger.textContent()).toBe('High')
  await page.keyboard.press('Escape')
  await page.mouse.up()
  await slider.waitFor({ state: 'hidden' })
  expect(await trigger.textContent()).toBe('High')
  await trigger.click()
  await slider.press('Home')
  await slider.press('Enter')
  await slider.waitFor({ state: 'hidden' })
  await trigger.filter({ hasText: 'Off' }).waitFor()

  // Release before the model probe returns, then cancel the pending choice.
  await page.evaluate(() => {
    const load = window.vela.driverModels
    window.vela.driverModels = async (...args) => {
      window.vela.driverModels = load
      await new Promise<void>((resolve) =>
        window.addEventListener('release-probe', () => resolve(), {
          once: true,
        }),
      )
      return load(...args)
    }
  })
  await trigger.hover()
  await page.mouse.down()
  await page.mouse.move(x + 72, y, { steps: 4 })
  await page.mouse.up()
  const quick = page.getByRole('dialog', { name: 'Thinking level' })
  await quick.getByRole('status').waitFor()
  await page.keyboard.press('Escape')
  await quick.waitFor({ state: 'hidden' })
  await page.evaluate(() => window.dispatchEvent(new Event('release-probe')))
  await trigger.click()
  await slider.waitFor()
  expect(await slider.getAttribute('aria-valuetext')).toBe('Off')
}, 20_000)

declare global {
  interface Window {
    branchFixture: {
      requests: string[]
      change(state: Session['state']): void
      restoreThread(): void
      threadDeleted(): boolean
      threadArchived(): boolean
      leafId(): string | null
      setLeaf(leafId: string): void
      deferEdit(): void
      finishEdit(): void
      chooseMenu(label: string): void
    }
  }
}

async function openBranchFixture(project?: Project) {
  const script = await page.addInitScript(
    ({ settings, project }) => {
      const listeners = new Set<(event: Event) => void>()
      const requests: string[] = []
      const session: Session = {
        channel: 'local',
        sessionId: 'branch-session',
        chatId: project?.id ?? null,
        chatKind: project ? 'direct' : 'quick',
        projectId: project?.id ?? null,
        task: 'Branch session',
        state: 'done',
        requester: { id: 'local-user', name: 'You' },
        updatedAt: '2026-01-01T00:00:00Z',
      }
      const info: SessionBranchInfo = {
        native: true,
        busy: false,
        leafId: 'message-1',
        canClone: true,
        entries: [
          {
            id: 'message-1',
            parentId: null,
            tipId: 'message-1',
            role: 'user',
            text: 'First turn',
            active: true,
          },
        ],
      }
      let deleted = false
      let editGate: ReturnType<typeof Promise.withResolvers<void>> | undefined
      let nextMenu: string | undefined
      const hub: Session = {
        ...session,
        sessionId: 'main',
        task: '',
        isHub: true,
      }
      const publish = () => {
        for (const listener of listeners)
          listener({
            type: 'local',
            channel: 'local',
            value: {
              version: 1,
              id: 'thread-updated',
              time: session.updatedAt,
              type: 'session',
              sessionId: session.sessionId,
              data: { ...session },
            },
          })
      }
      const bridge: Partial<DesktopBridge> = {
        settings: async () => settings,
        getProjectInstructions: async () => ({
          path: '/fixture/AGENTS.md',
          content: '',
          exists: true,
          trusted: true,
          environment: 'local',
        }),
        saveProjectInstructions: async (_, content) => ({
          path: '/fixture/AGENTS.md',
          content,
          exists: true,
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
        channels: async () => [{ name: 'local', description: 'Local' }],
        projects: async () => (project ? [project] : []),
        sessions: async () => [
          ...(project ? [hub] : []),
          ...(!deleted ? [session] : []),
        ],
        connection: async () => ({ connected: true }),
        messages: async ({ sessionId }) => ({
          messages:
            sessionId === session.sessionId && info.leafId !== null
              ? [
                  {
                    id: 'message-1',
                    sessionId,
                    role: 'user',
                    text: 'First turn',
                    createdAt: session.updatedAt,
                  },
                ]
              : [],
        }),
        inspectSession: async (sessionId) => ({
          sessionId,
          cwd: '/fixture',
          thinkingLevel: 'off',
          availableThinkingLevels: [],
          usage: { tokens: 0, contextWindow: 0, percent: 0, costTotal: 0 },
          activeTools: [],
          skills: [],
          promptTemplates: [],
          commands: [],
          extensions: [],
          hooks: { pre: [], post: [] },
          runningJobs: [],
          trusted: true,
        }),
        branchInfo: async (id) => {
          requests.push(id)
          return id === session.sessionId
            ? structuredClone(info)
            : { ...info, entries: [] }
        },
        branchAction: async (_id, action) => {
          if (action.kind !== 'navigate')
            throw Error('Expected branch navigation')
          if (action.expectedLeafId !== info.leafId)
            throw Error('The active branch changed. Refresh and try again.')
          const leafId = action.exact ? action.entryId : null
          info.leafId = leafId
          if (!action.exact) await editGate?.promise
          return { editorText: 'First turn', leafId }
        },
        setSessionArchived: async ({ archived }) => {
          session.archived = archived
          publish()
          return { ...session }
        },
        deleteSession: async () => {
          deleted = true
          return true
        },
        // The Thread header's ⋯ menu is native; answer it with the item the test picked.
        showContextMenu: async (items) => {
          const picked = items.find(
            (item) => 'label' in item && item.label === nextMenu,
          )
          nextMenu = undefined
          return picked && 'id' in picked ? picked.id : null
        },
        onEvent: (listener) => {
          listeners.add(listener)
          return () => {
            listeners.delete(listener)
          }
        },
      }
      window.vela = { ...window.vela, ...bridge }
      window.branchFixture = {
        requests,
        change(state) {
          session.state = state
          info.busy = state === 'running'
          publish()
        },
        restoreThread() {
          deleted = false
          session.updatedAt = '2026-01-02T00:00:00Z'
          info.leafId = 'message-1'
          publish()
        },
        threadDeleted: () => deleted,
        threadArchived: () => session.archived === true,
        leafId: () => info.leafId,
        setLeaf(leafId) {
          info.leafId = leafId
        },
        deferEdit() {
          editGate = Promise.withResolvers<void>()
        },
        chooseMenu(label) {
          nextMenu = label
        },
        finishEdit() {
          editGate?.resolve()
          editGate = undefined
        },
      }
    },
    { settings: initialSettings, project },
  )
  await openRenderer()
  await script.dispose()
}

const button = (name: string) => page.getByRole('button', { name, exact: true })

/** Picks one item from the Thread header's ⋯ menu. */
const threadAction = async (label: string) => {
  await page.evaluate((item) => window.branchFixture.chooseMenu(item), label)
  await button('Thread actions').click()
}

test('the open Branch Tree and transcript share branch reads after session updates', async () => {
  await openBranchFixture()
  await page
    .getByLabel('Sidebar')
    .getByRole('button', { name: 'Quick chat', exact: true })
    .click()
  const edit = button('Edit & resend')
  await page
    .getByRole('button', { name: 'Edit & resend', disabled: false })
    .waitFor()
  await page.evaluate(() => {
    window.branchFixture.requests.length = 0
  })
  const composer = page.getByRole('textbox', {
    name: 'Message Vela',
    exact: true,
  })
  await composer.fill('/tree')
  await composer.press('Enter')
  const tree = page.getByRole('list', { name: 'Session branches' })
  await tree.getByRole('button', { name: /First turn/ }).waitFor()
  expect(await page.evaluate(() => window.branchFixture.requests)).toEqual([])

  await page.evaluate(() => window.branchFixture.change('running'))
  await tree
    .getByRole('button', { name: /First turn/, disabled: true })
    .waitFor()
  await page.waitForFunction(
    () => window.branchFixture.requests.length > 0,
    undefined,
    { polling: 50 },
  )
  expect(await edit.isDisabled()).toBe(true)
  expect(await page.evaluate(() => window.branchFixture.requests)).toEqual([
    'branch-session',
  ])
}, 20_000)

async function openFixtureThread() {
  await openBranchFixture({
    id: 'project',
    channel: 'local',
    name: 'Fixture',
    cwd: '/fixture',
    hubSessionId: 'main',
  })
  await page
    .getByLabel('Sidebar')
    .getByRole('button', { name: 'Fixture Local' })
    .click()
  const threads = page.getByRole('complementary', { name: 'Threads' })
  await threads.getByRole('button', { name: 'Branch session' }).click()
  return threads
}

test('a branch edit survives leaving the thread and clears after resolving or deleting it', async () => {
  const threads = await openFixtureThread()
  const thread = threads.getByRole('button', { name: 'Branch session' })
  const edit = threads.getByRole('textbox', { name: 'Edit message' })
  const normal = threads.getByRole('textbox', {
    name: 'Message Vela',
    exact: true,
  })
  const startEdit = () =>
    threads.getByRole('button', { name: 'Edit & resend' }).click()
  await startEdit()
  await edit.fill('Kept while browsing')
  await button('Back to threads').click()
  await thread.click()
  expect(await edit.inputValue()).toBe('Kept while browsing')

  await threadAction('Resolve thread')
  await page.waitForFunction(() => window.branchFixture.threadArchived())
  await normal.waitFor()
  await threadAction('Reopen thread')
  await page.waitForFunction(() => !window.branchFixture.threadArchived())
  expect(await page.evaluate(() => window.branchFixture.leafId())).toBe(
    'message-1',
  )
  expect(await edit.count()).toBe(0)

  await startEdit()
  await edit.fill('Discarded when deleted')
  await threadAction('Delete session')
  await page
    .getByRole('dialog', { name: 'Delete session' })
    .getByRole('button', { name: 'Delete session' })
    .click()
  await edit.waitFor({ state: 'detached' })
  await page.waitForFunction(() => window.branchFixture.threadDeleted())
  await page.evaluate(() => window.branchFixture.restoreThread())
  await thread.click()
  await normal.waitFor()
  expect(await edit.count()).toBe(0)
}, 25_000)

test('resolving an edit preserves a newer active branch', async () => {
  const threads = await openFixtureThread()
  await threads.getByRole('button', { name: 'Edit & resend' }).click()
  const edit = threads.getByRole('textbox', { name: 'Edit message' })
  await edit.waitFor()
  await page.evaluate(() => window.branchFixture.setLeaf('newer-branch'))
  await threadAction('Resolve thread')
  await page.waitForFunction(() => window.branchFixture.threadArchived())
  await threadAction('Reopen thread')
  await page.waitForFunction(() => !window.branchFixture.threadArchived())
  expect(await page.evaluate(() => window.branchFixture.leafId())).toBe(
    'newer-branch',
  )
  expect(await edit.count()).toBe(0)
}, 20_000)

test('resolving waits for pending navigation and reopening keeps the original branch', async () => {
  const threads = await openFixtureThread()
  await page.evaluate(() => window.branchFixture.deferEdit())
  const editAction = threads.getByRole('button', { name: 'Edit & resend' })
  await editAction.click()
  expect(await editAction.isDisabled()).toBe(true)
  await threadAction('Resolve thread')
  await page.evaluate(() => window.branchFixture.finishEdit())
  await page.waitForFunction(() => window.branchFixture.threadArchived())
  await threadAction('Reopen thread')
  await page.waitForFunction(() => !window.branchFixture.threadArchived())
  expect(await page.evaluate(() => window.branchFixture.leafId())).toBe(
    'message-1',
  )
  await threads
    .getByRole('button', { name: 'Edit & resend', disabled: false })
    .waitFor()
  expect(
    await threads.getByRole('textbox', { name: 'Edit message' }).count(),
  ).toBe(0)
}, 20_000)

registerUpdateTests(
  () => page,
  () => pathToFileURL(join(scratch, 'index.html')).href,
  initialSettings,
  openRenderer,
  openFixtureThread,
)

for (const mode of ['hold', 'idle-race', 'collision', 'active'] as const) {
  const driver = mode === 'hold' || mode === 'idle-race' ? 'Pi' : 'Built-in'
  test(`${driver} image history ${mode} renders the original through daemon restart`, async () => {
    const { verifyDaemonImages } = await import('./daemon-image-renderer.ts')
    await verifyDaemonImages(page, initialSettings, openRenderer, mode)
  }, 20000)
}

declare global {
  interface Window {
    externalPreview: {
      requests: string[]
      links: string[]
      deliver(event: Event): void
    }
  }
}

async function installPreviewFixture(failThenTruncate = false) {
  const { redPNG } = await import('./image-draft-renderer.ts')
  return page.addInitScript(
    ({ settings, png, failThenTruncate }) => {
      const listeners = new Set<(event: Event) => void>()
      const requests: string[] = []
      const links: string[] = []
      const bridge: Partial<DesktopBridge> = {
        settings: async () => settings,
        channels: async () => [{ name: 'local', description: 'Local' }],
        connection: async () => ({ connected: true }),
        projects: async () => [],
        sessions: async () =>
          ['Preview Alpha', 'Preview Beta'].map(
            (sessionId): Session => ({
              sessionId,
              channel: 'local',
              chatId: null,
              chatKind: 'quick',
              projectId: null,
              requester: { id: 'owner', name: 'You' },
              engine: { driver: 'codex' },
              state: 'done',
              task: sessionId,
              updatedAt: '2026-12-16T00:00:00Z',
            }),
          ),
        messages: async () => ({ messages: [] }),
        loadExternalImage: async (url) => {
          requests.push(url)
          if (failThenTruncate && requests.length === 1)
            throw Error('Fixture image was unavailable')
          if (failThenTruncate && requests.length === 2)
            return `data:image/png;base64,${png.slice(0, 12)}`
          return `data:image/png;base64,${png}`
        },
        readOutputImage: async () => `data:image/png;base64,${png}`,
        openMessageLink: async (url) => {
          links.push(url)
        },
        onEvent(listener) {
          listeners.add(listener)
          return () => listeners.delete(listener)
        },
      }
      window.vela = { ...window.vela, ...bridge }
      window.externalPreview = {
        requests,
        links,
        deliver(event) {
          for (const listener of listeners) listener(event)
        },
      }
    },
    { settings: initialSettings, png: redPNG, failThenTruncate },
  )
}

const previewRunId = 'preview-run'
const previewSession = (sessionId: string) =>
  page.getByLabel('Sidebar').getByTitle(sessionId, { exact: true })

function deliverPreview(...events: Event[]) {
  return page.evaluate((events) => {
    for (const event of events) window.externalPreview.deliver(event)
  }, events)
}

function previewStream(value: StreamEvent): Event {
  return { type: 'stream', channel: 'local', value }
}

function streamPreviewText(sessionId: string, delta: string, start = false) {
  const ids = { sessionId, runId: previewRunId }
  const events = [
    previewStream({ ...ids, type: 'text_delta', contentIndex: 0, delta }),
  ]
  if (start) events.unshift(previewStream({ ...ids, type: 'run_started' }))
  return deliverPreview(...events)
}

test('an external Markdown preview survives a live delta and stays scoped to its URL and session', async () => {
  const script = await installPreviewFixture()
  const url = 'https://images.example.test/chart'
  const markdown = `| Preview |\n| --- |\n| ![Chart][chart] |\n\n[chart]: ${url}`
  const load = page.getByRole('button', {
    name: 'Load image from images.example.test',
    exact: true,
  })
  const chart = page.getByRole('button', { name: 'View Chart', exact: true })
  const requests = () => page.evaluate(() => window.externalPreview.requests)
  try {
    await openRenderer()
    await previewSession('Preview Alpha').click()
    await streamPreviewText('Preview Alpha', markdown, true)
    await load.waitFor()
    expect(await requests()).toEqual([])
    await load.click()
    await chart.evaluate((button) =>
      button.setAttribute('data-fixture', 'loaded'),
    )

    await streamPreviewText('Preview Alpha', '\n\nContinuation')
    const continuation = page.getByText('Continuation', { exact: true })
    await continuation.click()
    expect(await page.evaluate(() => document.activeElement?.tagName)).toBe(
      'BODY',
    )
    expect(await chart.count()).toBe(1)
    expect(await chart.getAttribute('data-fixture')).toBe('loaded')
    expect(await requests()).toEqual([url])

    await previewSession('Preview Beta').click()
    await streamPreviewText('Preview Beta', markdown, true)
    await load.waitFor()
    expect(await chart.count()).toBe(0)
    expect(await requests()).toEqual([url])
    await load.click()
    await chart.waitFor()

    // Extending the Markdown reference changes the URL of the same image node.
    await streamPreviewText('Preview Beta', '.png')
    await load.waitFor()
    expect(await chart.count()).toBe(0)
    expect(await requests()).toEqual([url, url])
    await load.click()
    await chart.waitFor()
    expect(await requests()).toEqual([url, url, `${url}.png`])
  } finally {
    await script.dispose()
  }
})

test('linked Markdown preview actions stay separate from message links', async () => {
  const script = await installPreviewFixture(true)
  const picture = 'https://images.example.com/a.png'
  const report = 'https://docs.example.com/report'
  const readLinks = () => page.evaluate(() => window.externalPreview.links)
  const linkCounts: number[] = []
  const countLinks = async () => linkCounts.push((await readLinks()).length)
  const load = page.getByRole('button', {
    name: 'Load image from images.example.com',
    exact: true,
  })
  const preview = page.getByRole('button', { name: 'View Screenshot' })
  const dialog = page.getByRole('dialog', { name: 'Screenshot' })
  try {
    await openRenderer()
    await previewSession('Preview Alpha').click()
    await streamPreviewText(
      'Preview Alpha',
      `[![Screenshot](${picture})](${report})\n\n[*Read the report* ![Detail](${picture})](${report})`,
      true,
    )
    const requests = () => page.evaluate(() => window.externalPreview.requests)
    await load.first().waitFor()
    expect(await requests()).toEqual([])
    await load.first().click()
    await page.getByText('Image could not be loaded').waitFor()
    await countLinks()
    await load.first().click()
    const retry = page.getByRole('button', { name: 'Retry', exact: true })
    await retry.waitFor()
    expect(await requests()).toEqual([picture, picture])
    await retry.click()
    await preview.or(retry).first().waitFor()
    expect(await requests()).toEqual([picture, picture, picture])
    await preview.waitFor()
    await countLinks()
    await preview.click()
    const image = dialog.getByRole('img', { name: 'Screenshot' })
    await image.click()
    await countLinks()
    await dialog.getByRole('button', { name: 'Close dialog' }).click()
    await dialog.waitFor({ state: 'hidden' })
    await countLinks()
    await page.getByText('Read the report', { exact: true }).click()
    expect(linkCounts).toEqual([0, 0, 0, 0])
    expect(await readLinks()).toEqual([report])
    expect(await requests()).toEqual([picture, picture, picture])
  } finally {
    await script.dispose()
  }
})

test('a live Codex tool preview stays open through commit and closes on session switch', async () => {
  const script = await installPreviewFixture()
  const ids = { sessionId: 'Preview Alpha', runId: previewRunId }
  const call = { toolName: 'imageGeneration', toolCallId: 'image-call' }
  const name = 'Generated screenshot'
  const messageId = 'preview-answer'
  const time = '2026-12-16T00:00:01Z'
  const liveTurn = page.locator('[data-streaming]')
  const tool = page.locator('[data-tool-name="imageGeneration"]')
  const preview = page.getByRole('button', { name: `View ${name}` })
  const dialog = page.getByRole('dialog', { name })
  const image = dialog.getByRole('img', { name })
  try {
    await openRenderer()
    await previewSession(ids.sessionId).click()
    await deliverPreview(
      previewStream({ ...ids, type: 'run_started' }),
      previewStream({ ...ids, ...call, type: 'tool_started' }),
      previewStream({
        ...ids,
        ...call,
        type: 'tool_finished',
        isError: false,
        resultBlocks: [
          {
            type: 'image',
            index: 0,
            image: {
              name,
              ref: {
                kind: 'event',
                seq: 2,
                runId: ids.runId,
                callId: call.toolCallId,
                item: 0,
              },
            },
          },
        ],
      }),
    )
    await liveTurn.locator(tool).getByRole('button').click()
    await preview.click()
    await image.evaluate(async (node) => {
      await (node as HTMLImageElement).decode()
      node.setAttribute('data-fixture', 'opened-live')
    })
    await deliverPreview(
      {
        type: 'local',
        channel: 'local',
        value: {
          ...ids,
          id: messageId,
          type: 'message',
          time,
          version: 1,
          data: {
            ...ids,
            id: messageId,
            role: 'assistant',
            text: 'Ready after image',
            createdAt: time,
            nativePart: { runId: ids.runId, final: true },
            blocks: [
              { type: 'tool', id: call.toolCallId },
              { type: 'text', text: 'Ready after image' },
            ],
            tools: [
              {
                id: call.toolCallId,
                name: call.toolName,
                status: 'done',
                resultBlocks: [
                  {
                    type: 'image',
                    index: 0,
                    image: {
                      name,
                      ref: {
                        kind: 'native',
                        messageId,
                        callId: call.toolCallId,
                        item: 0,
                      },
                    },
                  },
                ],
              },
            ],
          },
        },
      },
      previewStream({
        ...ids,
        type: 'message_committed',
        role: 'assistant',
        messageId,
      }),
      previewStream({ ...ids, type: 'run_finished' }),
    )
    await page
      .locator(`[data-reading-id="${messageId}"]`)
      .first()
      .waitFor({ state: 'attached' })
    await liveTurn.waitFor({ state: 'detached' })
    expect(await dialog.count()).toBe(1)
    expect(await image.getAttribute('data-fixture')).toBe('opened-live')
    await dialog.getByRole('button', { name: 'Close dialog' }).click()
    await dialog.waitFor({ state: 'hidden' })
    await page.waitForFunction(
      () =>
        document.activeElement?.getAttribute('aria-label') ===
        'Session messages',
    )

    await page.getByRole('button', { name: 'Worked · 1 step' }).click()
    await tool.getByRole('button').click()
    await preview.click()
    await image.waitFor()
    // Switch from outside the modal's focus trap, as an app navigation command would.
    await previewSession('Preview Beta').evaluate((button) =>
      (button as HTMLButtonElement).click(),
    )
    await page.locator('[data-draft="session:Preview Beta"]').waitFor()
    await dialog.waitFor({ state: 'detached' })
  } finally {
    await script.dispose()
  }
})

test('user image history preserves optimistic and committed bytes, scroll position, reload and retry', async () => {
  const { verifyImageHistory } = await import('./user-image-renderer.ts')
  await verifyImageHistory(page, initialSettings, openRenderer)
}, 20000)

for (const text of ['With a screenshot', '']) {
  test(`immediate Enter waits for a pasted image exactly once (${text || 'image only'})`, async () => {
    const { verifyImageDraft } = await import('./image-draft-renderer.ts')
    await verifyImageDraft(page, initialSettings, openRenderer, text)
  }, 15000)
}

test('image drafts keep order through picker, drop, recovery and session changes', async () => {
  const { verifyDraftRecovery } = await import('./image-draft-renderer.ts')
  await verifyDraftRecovery(page, initialSettings, openRenderer)
}, 20000)

test('image drafts respect navigation, follow on send and restore a rejected send after remount', async () => {
  const { verifyDraftNavigation } = await import('./image-draft-renderer.ts')
  await verifyDraftNavigation(page, initialSettings, openRenderer)
}, 20000)

test('image drafts retain picker and dropped bytes across restart, prompt and steer', async () => {
  const { verifyDraftRestart } = await import('./image-draft-renderer.ts')
  await verifyDraftRestart(page, initialSettings, openRenderer, scratch)
}, 20000)

for (const scenario of [
  'prompt',
  'steer',
  'codex',
  'image only',
  'delete',
  'uppercase',
  'restart',
  'plain',
  'text',
  'text plain',
]) {
  test(`image drafts disk drop ${scenario}`, async () => {
    const { verifyDiskDrop } = await import('./image-draft-drop.ts')
    await verifyDiskDrop(page, initialSettings, openRenderer, scratch, scenario)
  }, 15000)
}

for (const origin of ['home', 'quick']) {
  for (const scenario of [
    'ready',
    'reading',
    'sent',
    'empty',
    'accepted',
    'unknown',
    'early',
    'failure',
    'away',
  ]) {
    test(`image drafts creation ${origin} ${scenario}`, async () => {
      const { verifyCreation } = await import('./image-draft-creation.ts')
      await verifyCreation(
        page,
        initialSettings,
        openRenderer,
        origin,
        scenario,
      )
    }, 20000)
  }
}

for (const scenario of [
  'remount',
  'uncertain',
  'accepted',
  'empty quick',
  'edit ready',
  'edit reading',
  'edit receipt',
  'edit remount',
  'edit reject',
  'edit cancel',
  'scroll',
  'scroll edit',
  'scroll project',
  'reject first',
  'reject last',
  'pending reject',
  'pending retry',
  'pending retry images',
  'pending remove',
  'pending fail first',
  'pending accepted',
  'pending uncertain',
  'reselect',
]) {
  test(`image drafts regression ${scenario}`, async () => {
    const { verifyImageRace } = await import('./image-draft-races.ts')
    await verifyImageRace(
      page,
      initialSettings,
      openRenderer,
      scratch,
      scenario,
    )
  }, 20000)
}

test('workspace drafts survive navigation, root edits stay reachable, and deleting drafts requires confirmation', async () => {
  const { verifyWorkspaceDrafts } = await import(
    './workspace-history-renderer.ts'
  )
  await verifyWorkspaceDrafts(page, initialSettings, openRenderer)
}, 30000)

test('Quick chats history searches its own scope before any result cap (#938)', async () => {
  const { verifyQuickChatSearch } = await import(
    './quick-chat-search-renderer.ts'
  )
  await verifyQuickChatSearch(page, initialSettings, openRenderer)
}, 30000)

test('the picker refreshes local agents and preserves the draft through failed probes and removal', async () => {
  const { verifyEnginePickerRefresh } = await import(
    './engine-picker-renderer.ts'
  )
  await verifyEnginePickerRefresh(page, initialSettings, openRenderer)
}, 30_000)

test('the engine picker keeps Apply visible above a scrolling model list at minimum size', async () => {
  const script = await page.addInitScript(pickerLayoutFixture, initialSettings)
  try {
    await page.setViewportSize({ width: 800, height: 600 })
    await openRenderer()
    await checkPickerLayout(page)
  } finally {
    await script.dispose()
    await page.setViewportSize({ width: 1280, height: 800 })
  }
}, 20_000)

for (const chatTextSize of ['small', 'default', 'large', 'xl'] as const) {
  test(`expanded tools, delayed sizing and native handoff preserve the reading position (${chatTextSize})`, async () => {
    const { verifyReading } = await import('./reading-renderer.ts')
    await verifyReading(
      page,
      { ...initialSettings, chatTextSize },
      openRenderer,
    )
  }, 20000)
}

test('one native reply preserves each source jump and fork target', async () => {
  const { verifyNativeReplyTargets } = await import(
    './native-replies-renderer.ts'
  )
  await verifyNativeReplyTargets(page, initialSettings, openRenderer)
}, 20000)

test('idle animations, scroll anchoring, branch indexing, streaming tables, and merged search anchors stay healthy', async () => {
  const { verifyPerfRegressions } = await import(
    './perf-regressions-renderer.ts'
  )
  await verifyPerfRegressions(page, initialSettings, openRenderer)
}, 20000)

test('solid floating sidebar card, fluid widescreen layout, 0-thread drawer default, and alert hierarchy hold (#920)', async () => {
  const { verifyWave1ShellLayout } = await import('./wave1-shell-renderer.ts')
  await verifyWave1ShellLayout(page, initialSettings, openRenderer)
}, 20_000)

for (const scenario of [
  'sidebar-and-home',
  'quick-and-messages',
  'shortcuts-and-persistence',
] as const) {
  test(`Wave 1-2 navigation and daily chat primitives (#921): ${scenario}`, async () => {
    const { verifyWave1Nav } = await import('./wave1-nav-renderer.ts')
    await verifyWave1Nav(page, initialSettings, openRenderer, scenario)
  }, 20_000)
}

test('first run offers installed agents and restores standalone chat without a Vela model', async () => {
  const { verifyInstalledAgentSetup } = await import('./first-run-renderer.ts')
  await verifyInstalledAgentSetup(
    page,
    pathToFileURL(join(scratch, 'index.html')).href,
    initialSettings,
  )
}, 20000)

for (const scenario of [
  'stop-draft-and-queued',
  'slash-esc-and-ime',
  'lark-thread-menu',
  'lark-group-todo-pulse',
  'error-card-copy-dismiss',
  'approval-age-cancel-refresh',
  'native-permission-and-pause',
  'quick-waiting-and-unpin-error',
  'escape-and-ime-guardrails',
] as const) {
  test(`UX dead-ends regression (#912): ${scenario}`, async () => {
    const { verifyUxDeadends } = await import('./ux-deadends-renderer.ts')
    await verifyUxDeadends(page, initialSettings, openRenderer, scenario)
  }, 20_000)
}

for (const scenario of [
  'markdown-and-code',
  'error-and-picker',
  'inspector-and-diff',
  'branch-tree',
] as const) {
  test(`Wave 1-3 reading regression (#922): ${scenario}`, async () => {
    const { verifyWave1Reading } = await import('./wave1-reading-renderer.ts')
    await verifyWave1Reading(page, initialSettings, openRenderer, scenario)
  }, 20_000)
}

for (const scenario of [
  'command-card-and-picker',
  'settings-and-logs',
  'open-in-app-and-routines-undo',
] as const) {
  test(`Wave 1-4 parity regression (#923): ${scenario}`, async () => {
    const { verifyWave1Parity } = await import('./wave1-parity-renderer.ts')
    await verifyWave1Parity(page, initialSettings, openRenderer, scenario)
  }, 20_000)
}

test('Threads drawer choices persist per project across sidebar re-entry and Settings (#934)', async () => {
  const { verifyThreadsDrawerChoice } = await import(
    './threads-drawer-choice-renderer.ts'
  )
  await verifyThreadsDrawerChoice(page, initialSettings, openRenderer)
}, 20_000)

test('Wave 2-3 renderer scaling: tail paging, scroll anchor, find hint, LRU, and selector isolation (#944)', async () => {
  const { verifyRendererScaling } = await import(
    './renderer-scaling-renderer.ts'
  )
  await verifyRendererScaling(page, initialSettings, scratch)
}, 40_000)

for (const scenario of [
  'single-archive',
  'bulk-archive-and-guards',
  'bulk-delete-and-edges',
] as const) {
  test(`standalone session archive and bulk cleanup (#945): ${scenario}`, async () => {
    const { verifyStandaloneArchiveAndBulk } = await import(
      './issue-945-archive-bulk-renderer.ts'
    )
    await verifyStandaloneArchiveAndBulk(
      page,
      initialSettings,
      openRenderer,
      scenario,
    )
  }, 25_000)
}

test('Main session restart modal, failures, read-only history, Lark boundary, and reopen persistence (#906)', async () => {
  const { verifyMainSession } = await import('./main-session-renderer.ts')
  await verifyMainSession(page, initialSettings, openRenderer)
}, 30_000)

test('quiet PR badge stays readable and open find bar clears Show earlier messages at narrow widths (#952, #953)', async () => {
  const { verifyNarrowWidthPolish } = await import(
    './narrow-polish-renderer.ts'
  )
  await verifyNarrowWidthPolish(page, initialSettings, openRenderer)
}, 30_000)

test('streaming code blocks preserve Wrap/scrollLeft on commit and sent user messages animate once (#932, #972)', async () => {
  const { verifyM1Streaming } = await import('./m1-streaming-renderer.ts')
  await verifyM1Streaming(page, initialSettings, openRenderer)
}, 30_000)

test('collapsibles, find bar, jump pill, scroll fade, and NavPill invariants hold (M2/M3)', async () => {
  const { verifyM2M3Motion } = await import('./m2-m3-motion-renderer.ts')
  await verifyM2M3Motion(page, initialSettings, openRenderer)
}, 30_000)
