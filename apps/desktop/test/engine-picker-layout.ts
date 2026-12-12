import { expect } from 'bun:test'
import type { Locator, Page } from 'playwright'
import type {
  DesktopBridge,
  LocalProject,
  SettingsState,
} from '../src/shared/bridge.ts'

export function pickerLayoutFixture(settings: SettingsState) {
  const project: LocalProject = {
    id: 'local',
    channel: 'local',
    name: 'Fixture',
    cwd: '/fixture',
    workerEngine: { driver: 'claude-code' },
  }
  let fail = true
  const bridge: Partial<DesktopBridge> = {
    settings: async () => ({ ...settings, pinnedWorkspaces: ['/Workspace'] }),
    channels: async () => [{ name: 'local', description: 'Local' }],
    connection: async () => ({ connected: true }),
    projects: async () => [project],
    updateProject: async (_id, patch) => {
      project.workerEngine = patch.workerEngine
      return project
    },
    sessions: async () => [],
    showContextMenu: async () => 'settings',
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
    listDrivers: async () =>
      ['vela', 'claude-code', 'codex', 'pi'].map((id) => ({
        id,
        available: true,
      })),
    driverModels: async (driver) => {
      if (driver === 'codex' && fail) {
        fail = false
        throw Error('Could not load Codex models. Check the CLI and retry.')
      }
      return {
        models: Array.from({ length: 5 }, (_, i) => ({
          id: `model-${i + 1}`,
          name: `Model ${i + 1}`,
        })),
        thinkingLevels: ['off', 'low', 'medium', 'high', 'xhigh', 'max'],
      }
    },
    onEvent: () => () => {},
  }
  window.vela = { ...window.vela, ...bridge }
}

// Measure before interacting. Playwright would scroll a clipped button into view on click.
async function expectFooter(picker: Locator) {
  const bounds = await picker.evaluate((dialog) => {
    const panel = dialog.getBoundingClientRect()
    const footer = dialog.querySelector('footer')!.getBoundingClientRect()
    return {
      visibleTop: Math.max(panel.top, 0),
      visibleBottom: Math.min(panel.bottom, innerHeight),
      footerTop: footer.top,
      footerBottom: footer.bottom,
      overflow: dialog.scrollHeight - dialog.clientHeight,
    }
  })
  expect(bounds.footerTop).toBeGreaterThanOrEqual(bounds.visibleTop)
  expect(bounds.footerBottom).toBeLessThanOrEqual(bounds.visibleBottom)
  expect(bounds.overflow).toBe(0)
}

export async function checkPickerLayout(page: Page) {
  const button = (name: string) =>
    page.getByRole('button', { name, exact: true })
  async function open(name: string) {
    const picker = page.getByRole('dialog', { name, exact: true })
    expect(await picker.isVisible()).toBe(false)
    await button(name).click()
    await picker.getByRole('slider').waitFor()
    await expectFooter(picker)
    return picker
  }
  const composer = await open('Engine and model')
  await composer.getByText('Codex', { exact: true }).click()
  await composer.getByRole('alert').waitFor()
  await expectFooter(composer)
  await composer.getByRole('button', { name: 'Retry' }).click()
  await composer.getByRole('slider').waitFor()
  await expectFooter(composer)
  await page.keyboard.press('Escape')
  await composer.waitFor({ state: 'hidden' })

  await button('Workspace').click({ button: 'right' })
  const workspace = await open('Workspace engine and model')
  await page.keyboard.press('Escape')
  await workspace.waitFor({ state: 'hidden' })
  await page.evaluate(() => {
    const list = window.vela.listDrivers
    window.vela.listDrivers = async () => {
      window.vela.listDrivers = list
      return (await list()).map((entry) =>
        entry.id === 'codex' || entry.id === 'pi'
          ? {
              ...entry,
              available: false,
              reason: `Cannot launch ${entry.id}. Repair the executable permissions or broken symlink.`,
            }
          : entry,
      )
    }
  })
  await open('Workspace engine and model')
  expect(await workspace.getByRole('alert').count()).toBe(2)
  const group = workspace.getByRole('group', { name: 'Model' })
  expect(await group.evaluate((el) => el.clientHeight)).toBeGreaterThanOrEqual(
    28,
  )
  await group.getByRole('button', { name: 'Model 5' }).click()
  await expectFooter(workspace)
  await page.keyboard.press('Escape')
  await workspace.waitFor({ state: 'hidden' })
  await button('Close dialog').click()

  await button('Fixture Local').click({ button: 'right' })
  const name = 'Worker Threads engine and model'
  const worker = await open(name)
  await worker.getByRole('button', { name: 'Use Main Session' }).waitFor()
  await worker.getByRole('button', { name: 'Model 2' }).click()
  await page.keyboard.press('Escape')
  await worker.waitFor({ state: 'hidden' })
  expect(
    await page
      .getByRole('dialog')
      .filter({ has: button(name) })
      .isVisible(),
  ).toBe(true)
  expect(await button(name).textContent()).toBe('Claude Code')
  await open(name)
  expect(
    await worker
      .getByRole('button', { name: 'Engine default' })
      .getAttribute('aria-pressed'),
  ).toBe('true')
  const last = worker.getByRole('button', { name: 'Model 5' })
  await last.click()
  expect(await last.getAttribute('aria-pressed')).toBe('true')
  await worker.getByText('High', { exact: true }).click()
  expect(await worker.getByRole('slider').getAttribute('aria-valuetext')).toBe(
    'High',
  )
  await expectFooter(worker)
  await worker.getByRole('button', { name: 'Apply' }).click()
  await worker.waitFor({ state: 'hidden' })
  expect(await button(name).textContent()).toContain('Claude Code · model-5')

  await page.setViewportSize({ width: 1280, height: 800 })
  const regular = await open(name)
  expect(
    await regular
      .getByRole('group', { name: 'Model' })
      .evaluate((group) => group.clientHeight),
  ).toBe(124)
}
