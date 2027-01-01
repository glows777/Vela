/**
 * Terminal monospace typography parity suite (`en` ↔ `zh-Hans`) for `verify-surfaces-live.ts`.
 */

import assert from 'node:assert/strict'
import type { Page } from 'playwright'
import type { LiveRun } from '../verify-electron-harness.ts'

export async function verifyTerminalTypography(
  page: Page,
  report: LiveRun['report'],
  snapshot: LiveRun['snapshot'],
): Promise<void> {
  const code = page.locator('[data-terminal-visible=true] .xterm-rows')
  const fonts = []
  for (const locale of ['en', 'zh-Hans', 'en'] as const) {
    await page.evaluate(
      (value) => window.vela.savePreferences({ locale: value }),
      locale,
    )
    await page.waitForFunction(
      (value) => document.documentElement.lang === value,
      locale,
    )
    await code.waitFor()
    await page
      .getByRole('button', {
        name: locale === 'en' ? 'Home' : '首页',
        exact: true,
      })
      .waitFor()
    const family = await code.evaluate((el) => getComputedStyle(el).fontFamily)
    fonts.push({ locale, family })
    report.terminalFonts = fonts
    assert.match(family.split(',')[0]!, /mono|Menlo|Consolas/i)
    assert.equal(family, fonts[0]!.family, `terminal font changed in ${locale}`)
    if (locale === 'zh-Hans') await snapshot('terminal-zh-Hans')
  }
}
