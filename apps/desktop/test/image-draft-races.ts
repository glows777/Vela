import { expect } from 'bun:test'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { Page } from 'playwright'
import type { ComposerAttachment, SettingsState } from '../src/shared/bridge.ts'
import { bluePNG, installImages, redPNG } from './image-draft-renderer.ts'

async function configure(page: Page, scenario: string) {
  await page.evaluate(
    ({ scenario, redPNG, bluePNG }) => {
      const { imageDraft: d, vela } = window
      d.inputs['red.png'] = redPNG
      d.inputs['blue.png'] = bluePNG
      if (scenario === 'reselect')
        vela.chooseFiles = window.imageFiles.chooseFiles
      if (scenario.includes('edit')) {
        let leaf: string | null = 'history'
        const messages = vela.messages
        vela.messages = async (input) => {
          const result = await messages(input)
          result.messages.unshift({
            id: 'earlier',
            sessionId: input.sessionId,
            role: 'user',
            text: 'Earlier',
            createdAt: '2025-12-31T00:00:00Z',
          })
          return result
        }
        vela.branchInfo = async () => ({
          native: true,
          busy: false,
          leafId: leaf,
          canClone: true,
          entries: [
            {
              id: 'earlier',
              role: 'user',
              active: true,
              tipId: 'history',
              parentId: null,
              text: 'Earlier',
            },
          ],
        })
        vela.branchAction = async (_, action) => {
          if (action.kind !== 'navigate') throw Error('Unexpected action')
          leaf = action.exact ? action.entryId : null
          return { leafId: leaf, editorText: 'Earlier' }
        }
      }
    },
    { scenario, redPNG, bluePNG },
  )
}

export async function verifyImageRace(
  page: Page,
  settings: SettingsState,
  open: () => Promise<void>,
  scratch: string,
  scenario: string,
) {
  const script = await page.addInitScript(installImages, settings)
  const project = scenario === 'scroll project'
  const setup = await page.addInitScript((project) => {
    if (!project) return
    const { vela } = window
    const sessions = vela.sessions
    vela.channels = async () => [
      { name: 'local', description: 'Local' },
      { name: 'lark', description: 'Lark' },
    ]
    vela.projects = async () => [
      {
        id: 'group',
        channel: 'lark',
        sessionId: 'chat',
        name: 'Fixture group',
      },
    ]
    vela.sessions = async (channel, id) =>
      channel === 'lark'
        ? [
            {
              channel,
              chatId: 'group',
              projectId: 'group',
              chatKind: 'group',
              sessionId: 'chat',
              task: 'Fixture',
              state: 'done',
              updatedAt: '2026-01-01T00:00:00Z',
              requester: { id: 'test', name: 'You' },
            },
          ]
        : sessions(channel, id)
  }, project)
  const side = page.getByLabel('Sidebar')
  const visit = () => side.getByTitle('Alpha', { exact: true }).click()
  const home = () =>
    side.getByRole('button', { name: 'Home', exact: true }).click()
  const field = page.locator('textarea[data-draft]')
  const paste = (name: string) =>
    page.evaluate((name) => window.imageDraft.attach([`${name}.png`]), name)
  const finish = (name: string) =>
    page.evaluate((name) => window.imageDraft.finish(`${name}.png`), name)
  const hold = () =>
    page.evaluate(() => {
      window.imageDraft.hold = true
      window.imageDraft.reject = undefined
    })
  const send = () => field.press('Enter')
  const settle = () =>
    page.evaluate(
      () =>
        new Promise<void>((resolve) =>
          requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
        ),
    )
  const saved = () =>
    page.evaluate(() => {
      const { updateFixture: u } = window
      if (!u.canSave()) throw Error('Restart still blocked')
      const { drafts, attachments, edits } = JSON.parse(u.saved!)
      return {
        drafts: Object.fromEntries(drafts),
        files: (Object.fromEntries(attachments)['session:Alpha'] ?? []).map(
          (a: ComposerAttachment) => a.dataBase64,
        ),
        edits,
      }
    })
  const shots = () =>
    page.locator('[aria-label="Attachments"] img').evaluateAll((images) =>
      Promise.all(
        images.map(async (image) => {
          await (image as HTMLImageElement).decode()
          return image.getAttribute('src')!.split(',')[1]
        }),
      ),
    )
  const attempts = () =>
    page.evaluate(() =>
      window.imageDraft.sent.map((s) => [s.sessionId, s.text, s.bytes]),
    )
  try {
    await open()
    await configure(page, scenario)
    if (scenario === 'empty quick') {
      await side
        .getByRole('button', { name: 'Quick chat', exact: true })
        .click()
      await page.locator('[data-draft="quick:empty"]').waitFor()
      await field.fill('new quick')
      await paste('red')
      await send()
      await visit()
      await field.fill('stay here')
      await finish('red')
      await settle()
      expect(await attempts()).toEqual([['Created', 'new quick', [redPNG]]])
      expect(await field.getAttribute('data-draft')).toBe('session:Alpha')
      expect(await field.inputValue()).toBe('stay here')
      return
    }
    if (project)
      await side.getByText('Fixture group', { exact: true }).first().click()
    else await visit()
    await page
      .locator(`[data-draft="${project ? 'project:group' : 'session:Alpha'}"]`)
      .waitFor()
    if (scenario === 'reselect') {
      for (const bytes of [redPNG, bluePNG, bluePNG]) {
        await writeFile(
          join(scratch, 'picked.png'),
          Buffer.from(bytes, 'base64'),
        )
        await page.getByRole('button', { name: 'Attach files' }).click()
        await page
          .getByText('Choose files', { exact: true })
          .waitFor({ state: 'detached' })
        await settle()
      }
      const previews = await shots()
      await send()
      expect([previews, await attempts()]).toEqual([
        [redPNG, bluePNG],
        [['Alpha', '', [redPNG, bluePNG]]],
      ])
      return
    }
    if (scenario.includes('edit')) {
      await field.fill('regular')
      await page
        .getByRole('button', { name: 'Edit & resend', disabled: false })
        .click()
      await page.getByRole('textbox', { name: 'Edit message' }).waitFor()
      await page
        .getByRole('button', { name: 'Cancel edit', disabled: false })
        .waitFor()
    }
    if (scenario.startsWith('scroll')) {
      const box = page.getByLabel(
        project ? 'Project chat' : 'Session messages',
        { exact: true },
      )
      await field.fill('confirm')
      await paste('red')
      await settle()
      await send()
      await page.getByText('Sending when ready…').waitFor()
      await box.hover()
      await page.mouse.wheel(0, -1600)
      await page.getByRole('button', { name: 'Jump to bottom' }).waitFor()
      await settle()
      const offset = () =>
        box.evaluate((box) => {
          const top = box.getBoundingClientRect().top
          const visible = Array.from(box.querySelectorAll('p')).find(
            (p) => p.getBoundingClientRect().top >= top + 10,
          )!
          return [
            visible.textContent,
            visible.getBoundingClientRect().top - top,
          ] as const
        })
      const before = await offset()
      await finish('red')
      await settle()
      const after = await offset()
      expect(await attempts()).toEqual([
        [project ? 'chat' : 'Alpha', 'confirm', [redPNG]],
      ])
      expect(after[0]).toBe(before[0])
      expect(Math.abs(after[1] - before[1])).toBeLessThanOrEqual(1)
      return
    }
    if (scenario.startsWith('edit')) {
      await field.fill('resend')
      await paste('red')
      if (scenario === 'edit receipt') {
        await finish('red')
        await hold()
      }
      if (scenario === 'edit reject')
        await page.evaluate(() => {
          window.imageDraft.rejectNext = true
        })
      await send()
      if (scenario === 'edit cancel') {
        await page.getByRole('button', { name: 'Cancel edit' }).click()
        await page.locator('[data-draft="session:Alpha"]').waitFor()
        await finish('red')
        expect(await attempts()).toEqual([])
        expect(await field.inputValue()).toBe('regular')
        return
      }
      await field.fill('next draft')
      await paste('blue')
      if (scenario !== 'edit reading') await finish('blue')
      if (scenario === 'edit remount') {
        await home()
        await visit()
        await page.getByRole('textbox', { name: 'Edit message' }).waitFor()
      }
      if (scenario === 'edit receipt')
        await page.evaluate(() => window.imageDraft.accept!())
      else await finish('red')
      await settle()
      expect(await attempts()).toEqual([['Alpha', 'resend', [redPNG]]])
      if (scenario === 'edit reject') {
        expect(await field.inputValue()).toBe('resend\nnext draft')
        expect(await shots()).toEqual([redPNG, bluePNG])
        return
      }
      if (scenario === 'edit reading') {
        expect(await page.evaluate(() => window.updateFixture.canSave())).toBe(
          false,
        )
        await finish('blue')
      }
      expect(await field.getAttribute('data-draft')).toBe('session:Alpha')
      expect(await field.inputValue()).toBe('regular\nnext draft')
      expect(await shots()).toEqual([bluePNG])
      expect(await saved()).toMatchObject({
        drafts: { 'session:Alpha': 'regular\nnext draft' },
        files: [bluePNG],
        edits: [],
      })
      await home()
      await visit()
      expect(await field.inputValue()).toBe('regular\nnext draft')
      expect(await shots()).toEqual([bluePNG])
      return
    }
    if (scenario.startsWith('pending')) {
      const imagesOnly = scenario.endsWith('images')
      const red = imagesOnly ? '' : 'red'
      const blue = imagesOnly ? '' : 'blue'
      await field.fill(red)
      await paste('red')
      await finish('red')
      await hold()
      await send()
      await field.fill(blue)
      await paste('blue')
      await send()
      await field.fill('third')
      const sent = [['Alpha', red, [redPNG]]]
      expect(await attempts()).toEqual(sent)
      const failBlue = () =>
        page.evaluate(() => window.imageDraft.finish('blue.png', true))
      const failFirst = scenario === 'pending fail first'
      if (failFirst) await failBlue()
      const recoverRed = !['pending accepted', 'pending uncertain'].includes(
        scenario,
      )
      await page.evaluate((scenario) => {
        const d = window.imageDraft
        if (scenario === 'pending accepted') d.accept!()
        else
          d.reject!(scenario === 'pending uncertain' ? 'ECONNRESET' : 'ENOSPC')
      }, scenario)
      await settle()
      if (!failFirst)
        expect(await field.inputValue()).toBe(
          recoverRed && red ? 'red\nthird' : 'third',
        )
      expect(await page.evaluate(() => window.updateFixture.canSave())).toBe(
        false,
      )
      const remove = scenario === 'pending remove'
      if (remove) {
        await page.getByRole('button', { name: 'Remove blue.png' }).click()
        await finish('blue')
      } else if (failFirst || scenario.includes('retry')) {
        if (!failFirst) await failBlue()
        await page.getByRole('button', { name: 'Retry blue.png' }).click()
        await finish('blue')
      } else {
        await hold()
        await finish('blue')
        await page.waitForFunction(() => !!window.imageDraft.reject)
        sent.push(['Alpha', blue, [bluePNG]])
        await page.evaluate(() => window.imageDraft.reject!('ENOSPC'))
      }
      await settle()
      const text = [recoverRed && red, blue, 'third'].filter(Boolean).join('\n')
      const files = [
        ...(recoverRed ? [redPNG] : []),
        ...(remove ? [] : [bluePNG]),
      ]
      const snapshot = await saved()
      const current = [await field.inputValue(), await shots()]
      await home()
      await visit()
      const reopened = [await field.inputValue(), await shots()]
      expect(await attempts()).toEqual(sent)
      await send()
      expect({
        current,
        reopened,
        snapshot,
        attempts: await attempts(),
      }).toEqual({
        current: [text, files],
        reopened: [text, files],
        snapshot: { drafts: { 'session:Alpha': text }, files, edits: [] },
        attempts: [...sent, ['Alpha', text, files]],
      })
      return
    }
    if (scenario.startsWith('reject')) {
      const rejections = []
      for (const name of ['red', 'blue']) {
        await field.fill(name)
        await paste(name)
        await finish(name)
        await hold()
        await send()
        rejections.push(
          await page.evaluateHandle(() => window.imageDraft.reject!),
        )
      }
      await field.fill('third')
      if (scenario === 'reject last') rejections.reverse()
      for (const reject of rejections) {
        await reject.evaluate((fn) => fn('fixture submission rejected'))
        await settle()
      }
      expect(await field.inputValue()).toBe('red\nblue\nthird')
      expect(await shots()).toEqual([redPNG, bluePNG])
      expect(await saved()).toMatchObject({
        drafts: { 'session:Alpha': 'red\nblue\nthird' },
        files: [redPNG, bluePNG],
      })
      return
    }
    await field.fill('original')
    await paste('red')
    await finish('red')
    await hold()
    await send()
    await page.waitForFunction(() => !!window.imageDraft.reject)
    await home()
    await field.fill('new in B')
    const key = await field.getAttribute('data-draft')
    const blocked = !(await page.evaluate(() => window.updateFixture.canSave()))
    await visit()
    await field.fill('newer')
    await page.evaluate((scenario) => {
      const d = window.imageDraft
      if (scenario === 'accepted') d.accept!()
      else
        d.reject!(
          scenario === 'uncertain'
            ? 'ECONNRESET'
            : 'fixture submission rejected',
        )
    }, scenario)
    await settle()
    const rejected = scenario === 'remount'
    const text = rejected ? 'original\nnewer' : 'newer'
    const files = rejected ? [redPNG] : []
    const snapshot = await saved()
    expect({
      text: await field.inputValue(),
      images: await shots(),
      error: (await page.getByRole('alert').count()) > 0,
      snapshot,
      attempts: await attempts(),
      blocked,
    }).toMatchObject({
      text,
      images: files,
      ...(rejected ? { error: true } : {}),
      snapshot: {
        drafts: { 'session:Alpha': text, [key!]: 'new in B' },
        files,
      },
      attempts: [['Alpha', 'original', [redPNG]]],
      blocked: true,
    })
    if (rejected) {
      await send()
      await settle()
      expect(await attempts()).toEqual([
        ['Alpha', 'original', [redPNG]],
        ['Alpha', text, [redPNG]],
      ])
    }
    await home()
    expect(await field.inputValue()).toBe('new in B')
  } finally {
    await setup.dispose()
    await script.dispose()
  }
}
