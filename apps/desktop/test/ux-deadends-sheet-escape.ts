import { expect } from 'bun:test'
import type { Locator, Page } from 'playwright'

async function settle(page: Page) {
  await page.evaluate(
    () =>
      new Promise<void>((resolve) => {
        requestAnimationFrame(() => requestAnimationFrame(() => resolve()))
      }),
  )
}

async function expectOpenSheet(sheet: Locator, page: Page) {
  await settle(page)
  expect(await sheet.getAttribute('data-state')).toBe('open')
  expect(await sheet.isVisible()).toBe(true)
}

/**
 * Expanded thread sheet Escape guardrails (#926): inline rename owns Escape without closing
 * the sheet, IME composition keeps the sheet open, Escape outside rename closes it, and the
 * standalone Rename session dialog still closes on Escape.
 */
export async function verifyExpandedSheetEscape(
  page: Page,
  sidebar: Locator,
  drawer: Locator,
) {
  await drawer.getByRole('button', { name: 'Expand thread' }).click()
  const sheet = page.getByRole('dialog')
  await sheet.waitFor()
  const openRename = async () => {
    await sheet.getByRole('button', { name: 'Thread actions' }).click()
    const input = sheet.getByLabel('Session name')
    await input.waitFor()
    return input
  }

  // Pressing Escape while inline-renaming cancels only the rename and leaves the sheet open.
  const renameInput = await openRename()
  await renameInput.press('Escape')
  await renameInput.waitFor({ state: 'detached' })
  await expectOpenSheet(sheet, page)

  // Escape during IME composition or Process keydown leaves both rename and sheet open.
  const composingInput = await openRename()
  await composingInput.dispatchEvent('keydown', {
    key: 'Escape',
    isComposing: true,
    bubbles: true,
  })
  await expectOpenSheet(sheet, page)
  expect(await composingInput.isVisible()).toBe(true)

  await composingInput.dispatchEvent('keydown', {
    key: 'Process',
    bubbles: true,
  })
  await expectOpenSheet(sheet, page)
  expect(await composingInput.isVisible()).toBe(true)

  await composingInput.press('Escape')
  await composingInput.waitFor({ state: 'detached' })
  await expectOpenSheet(sheet, page)

  // Outside inline rename with no popover open, Escape still closes the expanded sheet.
  await sheet.focus()
  await page.keyboard.press('Escape')
  await sheet.waitFor({ state: 'hidden' })

  // Rename session dialog opened via /name still closes on Escape.
  const drawerComposer = drawer.getByLabel('Message Vela')
  await drawerComposer.fill('/name ')
  await drawerComposer.press('Enter')
  const renameDialog = page.getByRole('dialog', { name: 'Rename session' })
  await renameDialog.waitFor()
  const standaloneInput = renameDialog.getByLabel('Session name', {
    exact: true,
  })
  await standaloneInput.waitFor()
  await standaloneInput.press('Escape')
  await renameDialog.waitFor({ state: 'hidden' })
  void sidebar
}
