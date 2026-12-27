import { expect, test } from 'bun:test'
import type { Page } from 'playwright'
import type { DesktopBridge, SettingsState } from '../src/shared/bridge.ts'
import type { DesktopUpdate } from '../src/shared/update.ts'

type UpdateBridge = Pick<
  DesktopBridge,
  'restoreUpdate' | 'onUpdate' | 'update' | 'onUpdateSnapshot'
>

declare global {
  interface Window {
    updateFixture: {
      installs: number
      ready: boolean
      snapshot(): boolean
      canSave(): boolean
      saved?: string
      finish(phase: 'failed' | 'cancelled'): void
    }
  }
}

// Runs in each fresh page. Merge in either order with the scenario-specific bridge.
export function installUpdates() {
  const listeners = new Set<Parameters<UpdateBridge['onUpdate']>[0]>()
  let save: Parameters<UpdateBridge['onUpdateSnapshot']>[0] | undefined
  let state: DesktopUpdate = {
    version: '1.0.0',
    core: '1.0.0',
    automatic: true,
    phase: 'idle',
    message: 'No pending update.',
  }
  function publish(
    phase: DesktopUpdate['phase'],
    message: string,
    open = false,
  ) {
    state = { ...state, phase, message }
    for (const listener of listeners) listener(state, open)
  }
  window.updateFixture = {
    installs: 0,
    ready: false,
    canSave() {
      if (!save) throw Error('Missing snapshot handler')
      try {
        this.saved = save()
        return true
      } catch {
        return false
      } finally {
        document.body.inert = false
      }
    },
    snapshot() {
      if (!save) throw Error('Missing snapshot handler')
      try {
        save()
        return true
      } catch {
        publish('failed', 'Save or close open editors before restarting.', true)
        return false
      }
    },
    finish(phase) {
      publish(phase, 'Update stopped.')
    },
  }
  const updates: UpdateBridge = {
    restoreUpdate: async () => undefined,
    onUpdate(listener) {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    onUpdateSnapshot(callback) {
      save = callback
      return () => {
        save = undefined
      }
    },
    async update(action) {
      if (action === 'ready') window.updateFixture.ready = true
      if (action === 'check') {
        state = {
          ...state,
          target: '1.1.0',
          targetCore: '1.0.0',
          digest: 'verified',
        }
        publish('available', 'Ready for confirmation.', true)
      } else if (typeof action === 'object' && 'install' in action) {
        if (action.install !== 'verified')
          throw Error('Unexpected update target')
        window.updateFixture.installs++
        publish('waiting', 'Waiting for a background job.')
      } else if (action === 'cancel') window.updateFixture.finish('cancelled')
      return state
    },
  }
  window.vela = {
    listPreviousMainConversations: async (sessionId) => ({
      sessionId,
      isActiveEmpty: false,
      latestResetAt: null,
      conversations: [],
    }),
    ...updates,
    ...window.vela,
  }
}

function installUpdateSettings(settings: SettingsState) {
  const bridge: Partial<DesktopBridge> = {
    settings: async () => settings,
    channels: async () => [{ name: 'local', description: 'Local' }],
    legacyProjects: async () => [],
    sessions: async () => [],
    connection: async () => ({ connected: true }),
    terminal: async () => ({
      command: 'vela',
      target: '/fixture/bin/vela',
      installed: false,
    }),
    listMemory: async () => [],
    lintMemory: async () => [],
    saveLark: async (input) => {
      if ('appId' in input)
        settings.lark = { ...settings.lark, appId: input.appId }
      return { ...settings }
    },
    onEvent: () => () => {},
  }
  window.vela = { ...window.vela, ...bridge }
}

export function registerUpdateTests(
  getPage: () => Page,
  rendererURL: () => string,
  initialSettings: SettingsState,
  openRenderer: () => Promise<void>,
  openFixtureThread: () => Promise<unknown>,
) {
  const button = (name: string) =>
    getPage().getByRole('button', { name, exact: true })
  test('saved settings allow one update and an unsaved Memory edit during the idle wait blocks restart', async () => {
    const page = getPage()
    const script = await page.addInitScript(
      installUpdateSettings,
      initialSettings,
    )
    await openRenderer()
    await script.dispose()
    const sidebar = page.getByLabel('Sidebar')
    await sidebar.getByRole('button', { name: 'Settings', exact: true }).click()
    await page
      .getByLabel('Settings sections')
      .getByRole('button', { name: 'Lark' })
      .click()
    await page.getByLabel('App ID', { exact: true }).fill('test-app')
    await page.getByLabel('App secret', { exact: true }).fill('fixture-only')
    await button('Save credentials').click()
    await page.getByText('Saved', { exact: true }).waitFor()
    await page.evaluate(() => window.vela.update('check'))
    await button('Update and restart when idle').click()
    await page.getByText('Waiting for a background job.').waitFor()
    expect(await page.evaluate(() => window.updateFixture.installs)).toBe(1)
    await page.keyboard.press('Escape')
    await page.getByRole('dialog').waitFor({ state: 'hidden' })
    expect(await page.evaluate(() => window.updateFixture.snapshot())).toBe(
      true,
    )
    expect(await page.evaluate(() => document.body.inert)).toBe(true)
    await page.evaluate(() => window.updateFixture.finish('failed'))
    await page.waitForFunction(() => !document.body.inert)
    await page.evaluate(() => window.vela.update('check'))
    await button('Update and restart when idle').click()
    await page.getByText('Waiting for a background job.').waitFor()
    await page.keyboard.press('Escape')
    await sidebar.getByRole('button', { name: 'Memory', exact: true }).click()
    await button('New note').click()
    const note = page.getByLabel('Note content')
    await note.fill('Keep this note')
    expect(await page.evaluate(() => window.updateFixture.snapshot())).toBe(
      false,
    )
    await page
      .getByText('Save or close open editors before restarting.')
      .waitFor()
    await page.keyboard.press('Escape')
    expect(await note.inputValue()).toBe('Keep this note')
    expect(await note.isEditable()).toBe(true)
  }, 20_000)

  test('unsaved Instructions block confirmation and a saved editor permits restart', async () => {
    const page = getPage()
    await openFixtureThread()
    await button('Project Settings').click()
    await button('Instructions').click()
    const editor = page.getByLabel('Project AGENTS.md instructions')
    await editor.fill('Project instructions')
    await page.evaluate(() => window.vela.update('check'))
    await button('Update and restart when idle').click()
    await page
      .getByText('Save or close open editors before updating.')
      .waitFor()
    expect(await page.evaluate(() => window.updateFixture.installs)).toBe(0)
    await page.keyboard.press('Escape')
    await editor.press('ControlOrMeta+s')
    await page.getByText(/✓ Saved/).waitFor()
    await page.evaluate(() => window.vela.update('check'))
    await button('Update and restart when idle').click()
    await page.getByText('Waiting for a background job.').waitFor()
    await page.keyboard.press('Escape')
    await editor.fill('Edited while waiting')
    expect(await page.evaluate(() => window.updateFixture.snapshot())).toBe(
      false,
    )
    expect(await editor.inputValue()).toBe('Edited while waiting')
  }, 20_000)

  test('a broken restart snapshot does not print draft contents or report readiness', async () => {
    const page = getPage()
    const script = await page.addInitScript(() => {
      window.vela = {
        ...window.vela,
        restoreUpdate: async () => '{invalid: "private-fixture-marker"}',
      }
    })
    let exposed = false
    const observe = (message: { text(): string }) => {
      if (message.text().includes('private-fixture-marker')) exposed = true
    }
    page.on('console', observe)
    try {
      await page.goto(rendererURL())
      await page.getByText(/Unable to restore Desktop drafts/).waitFor()
      expect(await page.getByText(/private-fixture-marker/).count()).toBe(0)
      expect(exposed).toBe(false)
      expect(await page.evaluate(() => window.updateFixture.ready)).toBe(false)
    } finally {
      page.off('console', observe)
      await script.dispose()
    }
  }, 20_000)
}
