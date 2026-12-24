import { expect } from 'bun:test'
import type { Page } from 'playwright'
import type { SettingsState } from '../src/shared/bridge.ts'
import { bluePNG, installImages } from './image-draft-renderer.ts'

export async function verifyComposerDraftRestore(
  page: Page,
  settings: SettingsState,
  open: () => Promise<void>,
) {
  const script = await page.addInitScript(installImages, settings)
  const sidebar = page.getByLabel('Sidebar')
  const alpha = page.locator('textarea[data-draft="session:Alpha"]')
  const attachments = page.locator('[aria-label="Attachments"]')
  const notice = page.locator('[data-composer-restore-notice="true"]')
  const dismiss = page.getByRole('button', {
    name: 'Dismiss attachment notice',
  })
  try {
    await open()
    await sidebar
      .getByRole('button', { name: 'Alpha Local', exact: true })
      .click()
    await alpha.waitFor()
    await alpha.fill('text with attachment')
    await page.evaluate(() => window.imageDraft.attach(['blue-attach.png']))
    await page.evaluate(() => window.imageDraft.finish('blue-attach.png'))
    await attachments.waitFor()
    await page.waitForFunction(() =>
      localStorage.getItem('vela:composer-drafts')?.includes('blue-attach.png'),
    )
    const before = await page.evaluate(() =>
      localStorage.getItem('vela:composer-drafts'),
    )
    expect(before).toContain('text with attachment')
    expect(before).not.toContain(bluePNG)
    expect(before).not.toContain('/fixture/')

    // Normal restart: reload without an update restoreUpdate snapshot.
    await page.reload()
    await alpha.waitFor()
    expect(await alpha.inputValue()).toBe('text with attachment')
    expect(await attachments.count()).toBe(0)
    await notice.waitFor()
    expect(await notice.textContent()).toContain(
      'An attachment was not restored after restart: blue-attach.png. Re-attach it before sending.',
    )

    await dismiss.click()
    await notice.waitFor({ state: 'detached' })
    const afterDismiss = await page.evaluate(() =>
      localStorage.getItem('vela:composer-drafts'),
    )
    expect(afterDismiss).toContain('text with attachment')
    expect(afterDismiss).not.toContain('blue-attach.png')

    await page.reload()
    await alpha.waitFor()
    expect(await notice.count()).toBe(0)

    // Attachment-only dropped draft also shows the notice, and re-attaching clears it.
    await page.evaluate(() => {
      localStorage.setItem(
        'vela:composer-drafts',
        JSON.stringify({
          version: 2,
          drafts: {},
          attachments: { 'session:Alpha': ['only.png'] },
        }),
      )
    })
    await page.reload()
    await alpha.waitFor()
    await notice.waitFor()
    expect(await notice.textContent()).toContain('only.png')
    expect(await alpha.inputValue()).toBe('')
    await page.evaluate(() => window.imageDraft.attach(['replacement.png']))
    await page.evaluate(() => window.imageDraft.finish('replacement.png'))
    await attachments.waitFor()
    await notice.waitFor({ state: 'detached' })
  } finally {
    await page
      .evaluate(() => {
        window.dispatchEvent(new Event('pagehide'))
        localStorage.removeItem('vela:composer-drafts')
      })
      .catch(() => {})
    await script.dispose()
  }
}
