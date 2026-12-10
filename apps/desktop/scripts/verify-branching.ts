import assert from 'node:assert/strict'
import type { VelaRuntime } from '@glows777/vela'
import type { Page } from 'playwright'

/** Exercise real owner IPC and daemon state while the managed standalone session is visible. */
export async function verifyBranching(page: Page, rt: VelaRuntime, id: string) {
  const button = (name: string) =>
    page.getByRole('button', { name, exact: true })
  const composer = page.getByRole('textbox', { name: 'Message Vela' })
  const old = await rt.sessions.tree(id)
  await composer.fill('saved draft')
  await button('Edit & resend').first().click()
  const edit = page.getByRole('textbox', { name: 'Edit message' })
  await edit.waitFor()
  assert.equal(await edit.inputValue(), 'Prepare checkout')
  assert.equal((await rt.sessions.tree(id)).leafId, null)
  await button('Cancel edit').click()
  await composer.waitFor()
  assert.equal(await composer.inputValue(), 'saved draft')
  assert.equal((await rt.sessions.tree(id)).leafId, old.leafId)
  await button('Edit & resend').first().click()
  await edit.fill('Alternate root')
  await edit.press('Enter')
  await page.getByText('Alternate reply.', { exact: true }).waitFor()
  await button('Previous branch').click()
  await page.getByText('Checkout ready.', { exact: true }).last().waitFor()
  assert.equal(await composer.inputValue(), 'saved draft')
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
      path: `${process.env.VELA_DESKTOP_EVIDENCE}/u1c-branch-tree.png`,
    })
  await tree.getByLabel('Bookmark for Prepare checkout').fill('original')
  await tree.getByLabel('Bookmark for Prepare checkout').press('Enter')
  await button('Close inspector').click()
  await composer.fill('/fork')
  await composer.press('Enter')
  const dialog = page.getByRole('dialog', { name: 'Fork to new session' })
  await dialog.waitFor()
  await dialog.getByText('Prepare checkout', { exact: true }).click()
  await dialog.getByText(/uncommitted changes stay/i).waitFor()
  if (process.env.VELA_DESKTOP_EVIDENCE)
    await page.screenshot({
      path: `${process.env.VELA_DESKTOP_EVIDENCE}/u1c-fork.png`,
    })
  await dialog.getByRole('button', { name: 'Fork', exact: true }).click()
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
    'Desktop branching verified through daemon IPC: root edit, cancel, sibling switch, bookmark and isolated managed fork.',
  )
  assert(
    children[0]!.worktreeId &&
      children[0]!.worktreeId !== (await rt.sessions.get(id))!.worktreeId,
  )
}
