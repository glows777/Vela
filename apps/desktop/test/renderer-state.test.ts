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
} from '../src/shared/bridge.ts'
import type { SessionBranchInfo } from '../src/shared/session-branching.ts'
import {
  checkPickerLayout,
  pickerLayoutFixture,
} from './engine-picker-layout.ts'

let scratch: string
let app: ElectronApplication
let page: Page

beforeAll(async () => {
  scratch = await mkdtemp(join(tmpdir(), 'vela-renderer-test-'))
  const desktop = resolve(import.meta.dir, '..')
  // Build in a fresh Bun process so the test runner's loader never handles browser assets.
  await $`bun build src/renderer/main.tsx --target=browser --format=iife --define 'process.env.NODE_ENV="development"' --outdir ${scratch}`
    .cwd(desktop)
    .quiet()
  await Bun.write(
    join(scratch, 'index.html'),
    '<!doctype html><meta charset="utf-8"><link rel="stylesheet" href="main.css"><div id="root"></div><script defer src="main.js"></script>',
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
    args: [
      ...(process.platform === 'linux' ? ['--ozone-platform=headless'] : []),
      `--user-data-dir=${join(scratch, 'profile')}`,
      entry,
    ],
  })
  page = await app.firstWindow()
  await page.setViewportSize({ width: 1280, height: 800 })
  page.setDefaultTimeout(5_000)
}, 60_000)

afterAll(async () => {
  try {
    await app?.close()
  } finally {
    if (scratch) await rm(scratch, { recursive: true, force: true })
  }
})

async function openRenderer() {
  await page.goto(pathToFileURL(join(scratch, 'index.html')).href)
  await page
    .getByRole('button', { name: 'Engine and model', exact: true })
    .waitFor()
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
      onEvent: () => () => {},
    }
    window.vela = bridge as DesktopBridge
  }, initialSettings)
  await openRenderer()
  await script.dispose()

  const sidebar = page.getByLabel('Sidebar')
  const project = sidebar.getByRole('button', { name: 'Gamma Local' })
  const sessions = sidebar.getByRole('region', { name: 'Sessions' })
  const last = sessions.getByRole('button', { name: 'Session 54' })
  await last.waitFor()
  const bottom = await project.evaluate(
    (row) => row.getBoundingClientRect().bottom,
  )
  const top = await sessions.evaluate((el) => el.getBoundingClientRect().top)
  expect(top).toBeGreaterThanOrEqual(bottom)
  await project.click({ trial: true })
  await last.click({ trial: true })
  await sidebar.getByRole('button', { name: 'Settings' }).click({ trial: true })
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
    window.vela = bridge as DesktopBridge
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
  expect(await slider.count()).toBe(0)
  await picker.getByRole('button', { name: 'All', exact: true }).click()
  expect(await slider.getAttribute('max')).toBe('6')
  await picker.getByRole('button', { name: 'Replacement', exact: true }).click()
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
      window.vela = bridge as DesktopBridge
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

test('the picker refreshes local agents and preserves the draft through failed probes and removal', async () => {
  const script = await page.addInitScript((settings) => {
    let catalog = 0
    const probes: boolean[] = []
    Object.assign(window, { probes })
    window.vela = {
      settings: async () => settings,
      channels: async () => [],
      projects: async () => [],
      listDrivers: async () => {
        catalog++
        return [
          { id: 'vela', available: true },
          {
            id: 'pi',
            available: catalog === 3,
            reason:
              catalog === 2
                ? 'Check the pi interpreter.'
                : 'Executable pi is unavailable. Configure drivers.pi.command or install pi.',
          },
          { id: 'codex', available: catalog !== 1 && catalog !== 4 },
          {
            id: 'claude-code',
            available: false,
            reason:
              'Detected claude. Install @agentclientprotocol/claude-agent-acp.',
          },
        ]
      },
      driverModels: async (driver, _session, refresh) => {
        if (driver === 'vela') return { models: [], thinkingLevels: [] }
        if (driver !== 'codex') throw Error('Unexpected probe')
        probes.push(Boolean(refresh))
        if (probes.length === 1)
          throw Error('Authentication required. Check codex credentials.')
        return {
          models: [
            { id: catalog < 5 ? 'native' : 'replacement', name: 'Local model' },
          ],
          thinkingLevels: [],
        }
      },
      onEvent: () => () => {},
    } as Partial<DesktopBridge> as DesktopBridge
  }, initialSettings)
  await openRenderer()
  await script.dispose()
  const input = page.getByRole('textbox', { name: 'Message Vela' })
  await input.fill('Keep this draft')
  const trigger = page.getByRole('button', { name: 'Engine and model' })
  const picker = page.getByRole('dialog', { name: 'Engine and model' })
  const apply = picker.getByRole('button', { name: 'Apply' })
  const retry = picker.getByRole('button', { name: 'Retry' })
  const codex = picker.getByRole('radio', { name: 'Codex' })
  const local = picker.getByRole('button', { name: 'Local model' })
  await trigger.click()
  await picker.getByRole('group', { name: 'Model' }).waitFor()
  expect(await picker.getByRole('radiogroup').count()).toBe(0)
  expect(await picker.getByRole('alert').count()).toBe(0)
  await page.keyboard.press('Escape')
  await picker.waitFor({ state: 'hidden' })
  await trigger.click()
  await picker.getByText('Check the pi interpreter.').waitFor()
  expect(await picker.getByRole('radio').count()).toBe(2)
  await picker.getByText('Codex', { exact: true }).click()
  await picker.getByText(/Authentication required/).waitFor()
  expect(await apply.isDisabled()).toBe(true)
  await retry.click()
  await local.click()
  expect(await codex.isChecked()).toBe(true)
  expect(await picker.getByRole('radio').count()).toBe(3)
  await picker.getByText('Vela', { exact: true }).click()
  await picker.getByText('Codex', { exact: true }).click()
  expect(await local.getAttribute('aria-pressed')).toBe('true')
  await apply.click()
  await picker.waitFor({ state: 'hidden' })
  expect(await trigger.textContent()).toContain('Codex · native')
  await trigger.click()
  await picker.getByText(/Codex is unavailable/).waitFor()
  expect(await codex.isChecked()).toBe(true)
  expect(await apply.isDisabled()).toBe(true)
  await retry.click()
  await picker.getByText(/native is no longer listed/).waitFor()
  expect(await apply.isDisabled()).toBe(true)
  await local.click()
  await apply.click()
  await picker.waitFor({ state: 'hidden' })
  expect(await trigger.textContent()).toContain('Codex · replacement')
  for (let i = 0; i < 2; i++) {
    await trigger.click()
    await local.waitFor()
    await page.keyboard.press('Escape')
    await picker.waitFor({ state: 'hidden' })
  }
  expect(
    await page.evaluate(
      () =>
        (window as Window & typeof globalThis & { probes: boolean[] }).probes,
    ),
  ).toEqual([false, true, false, true, false, false])
  expect(await input.inputValue()).toBe('Keep this draft')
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
