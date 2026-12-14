import { expect } from 'bun:test'
import type { Page } from 'playwright'
import type { DesktopBridge, SettingsState } from '../src/shared/bridge.ts'

export async function verifyEnginePickerRefresh(
  page: Page,
  initialSettings: SettingsState,
  openRenderer: () => Promise<void>,
) {
  const script = await page.addInitScript((settings) => {
    let catalog = 0
    const probes: boolean[] = []
    Object.assign(window, { probes })
    window.vela = {
      ...window.vela,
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
                ? 'Cannot launch drivers.pi launcher. Check the interpreter in its shebang.'
                : undefined,
          },
          {
            id: 'codex',
            available: ![1, 4, 8].includes(catalog),
            reason:
              catalog === 8
                ? 'Check the configured drivers.codex launcher. Its executable was not found.'
                : undefined,
          },
          { id: 'claude-code', available: false },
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
  await picker
    .getByText(
      'Cannot launch drivers.pi launcher. Check the interpreter in its shebang.',
      { exact: true },
    )
    .waitFor()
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
  await picker
    .getByText(
      'Codex is unavailable on the daemon host. Check its installation or choose another engine.',
      { exact: true },
    )
    .waitFor()
  expect(await codex.isDisabled()).toBe(true)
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
  await trigger.click()
  await picker
    .getByText(
      'Check the configured drivers.codex launcher. Its executable was not found.',
      { exact: true },
    )
    .waitFor()
  expect(await codex.isChecked()).toBe(true)
  expect(await codex.isDisabled()).toBe(true)
  expect(await apply.isDisabled()).toBe(true)
  expect(await retry.isEnabled()).toBe(true)
  await page.keyboard.press('Escape')
  await picker.waitFor({ state: 'hidden' })
  expect(
    await page.evaluate(
      () =>
        (window as Window & typeof globalThis & { probes: boolean[] }).probes,
    ),
  ).toEqual([false, true, false, true, false, false])
  expect(await input.inputValue()).toBe('Keep this draft')
}
