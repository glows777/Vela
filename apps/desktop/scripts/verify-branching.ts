import assert from 'node:assert/strict'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { VelaRuntime } from '@glows777/vela'
import type { Page } from 'playwright'
import { verifyShortBranchScroll } from './verify-branch-scroll.ts'

/** Exercise real owner IPC and daemon state while the managed standalone session is visible. */
export async function verifyBranching(page: Page, rt: VelaRuntime, id: string) {
  const button = (name: string) =>
    page.getByRole('button', { name, exact: true })
  const composer = page.getByRole('textbox', { name: 'Message Vela' })
  await rt.waitForIdle(id)
  const old = await rt.sessions.tree(id)
  await composer.fill('saved draft')
  await composer.evaluate((field) => {
    const data = new DataTransfer()
    data.items.add(
      new File(['draft only'], 'draft.txt', { type: 'text/plain' }),
    )
    field.dispatchEvent(
      new DragEvent('drop', { bubbles: true, dataTransfer: data }),
    )
  })
  await button('Remove draft.txt').waitFor()
  await button('Edit & resend').first().click()
  const edit = page.getByRole('textbox', { name: 'Edit message' })
  await edit.waitFor()
  assert.equal(await edit.inputValue(), 'Prepare checkout')
  assert.equal((await rt.sessions.tree(id)).leafId, null)
  await button('Cancel edit').click()
  await composer.waitFor()
  assert.equal(await composer.inputValue(), 'saved draft')
  assert.equal((await rt.sessions.tree(id)).leafId, old.leafId)
  await button('Remove draft.txt').waitFor()
  await button('Edit & resend').first().click()
  await edit.fill('Alternate root')
  await edit.press('Enter')
  await page.getByText('Alternate reply.', { exact: true }).waitFor()
  await rt.waitForIdle(id)
  await button('Previous branch').evaluate((button) =>
    (button as HTMLButtonElement).click(),
  )
  await page.getByText('Checkout ready.', { exact: true }).last().waitFor()
  assert.equal(await composer.inputValue(), 'saved draft')
  await verifyShortBranchScroll(page, async () => {
    await rt.sessions.setLabel(id, old.leafId!, 'scroll check')
    await rt.sessions.setLabel(id, old.leafId!, undefined)
  })
  await button('Remove draft.txt').click()
  await composer.fill('/tree')
  await composer.press('Enter')
  const tree = page.getByRole('tabpanel', { name: 'Branch Tree' })
  await tree.waitFor().catch(async (cause) => {
    throw Error(
      `Branch Tree did not open: ${await page.locator('body').ariaSnapshot()}`,
      { cause },
    )
  })
  if (process.env.VELA_DESKTOP_EVIDENCE)
    await page.screenshot({
      path: `${process.env.VELA_DESKTOP_EVIDENCE}/d2-u1c-branch-tree.png`,
    })
  await tree
    .getByRole('listitem')
    .filter({ hasText: 'Prepare checkout' })
    .getByRole('button', { name: 'Add bookmark' })
    .click()
  await tree.getByLabel('Bookmark for Prepare checkout').fill('original')
  await tree.getByLabel('Bookmark for Prepare checkout').press('Enter')
  await button('Close inspector').click()
  const saved = await rt.sessions.branchInfo(id)
  assert(
    saved.entries.some(
      (e) => e.text === 'Prepare checkout' && e.label === 'original',
    ),
  )
  await composer.fill('/clone')
  await composer.press('Enter')
  const clone = page.getByRole('dialog', { name: 'Fork to new session' })
  await clone
    .getByRole('button', { name: 'Current tip', pressed: true })
    .waitFor()
  await clone.getByText(/uncommitted changes stay/i).waitFor()
  await page.keyboard.press('Escape')
  await clone.waitFor({ state: 'hidden' })
  await composer.fill('/fork')
  await composer.press('Enter')
  const dialog = page.getByRole('dialog', { name: 'Fork to new session' })
  await dialog.waitFor()
  await dialog.getByText('Prepare checkout', { exact: true }).click()
  await dialog.getByText(/uncommitted changes stay/i).waitFor()
  if (process.env.VELA_DESKTOP_EVIDENCE)
    await page.screenshot({
      path: `${process.env.VELA_DESKTOP_EVIDENCE}/d2-u1c-fork.png`,
    })
  const fork = dialog.getByRole('button', { name: 'Fork', exact: true })
  const source = (await rt.sessions.get(id))!
  await writeFile(
    join(source.location!.cwd, 'u1c-confirmation.txt'),
    'source only',
    { flag: 'wx' },
  )
  await fork.click()
  await dialog.getByRole('alert').filter({ hasText: 'confirm again' }).waitFor()
  await dialog.getByText(/u1c-confirmation\.txt/).waitFor()
  assert.equal(
    (await rt.sessions.list()).filter((s) => s.parentSessionId === id).length,
    0,
  )
  await fork.click()
  await dialog.waitFor({ state: 'hidden' })
  const children = (await rt.sessions.list({ includeArchived: true })).filter(
    (s) => s.parentSessionId === id,
  )
  assert.equal(children.length, 1)
  await page.getByRole('textbox', { name: 'Message Vela' }).waitFor()
  await page.waitForFunction(
    () =>
      document.querySelector<HTMLTextAreaElement>(
        'textarea[aria-label="Message Vela"]',
      )?.value === 'Prepare checkout',
  )
  console.log(
    'Desktop branching passed: first-message edit and cancel, draft text and attachment restoration, root sibling switch, persisted bookmark, /tree, /clone, /fork, stale checkout reconfirmation and isolated child.',
  )
  assert(
    children[0]!.worktreeId &&
      children[0]!.worktreeId !== (await rt.sessions.get(id))!.worktreeId,
  )
}
