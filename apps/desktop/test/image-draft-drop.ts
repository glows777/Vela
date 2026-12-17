import { expect } from 'bun:test'
import { rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { Page } from 'playwright'
import type { SettingsState } from '../src/shared/bridge.ts'
import {
  bluePNG,
  installImages,
  redPNG,
  reloadImageDraft,
} from './image-draft-renderer.ts'

export async function verifyDiskDrop(
  page: Page,
  settings: SettingsState,
  open: () => Promise<void>,
  dir: string,
  scenario: string,
) {
  const image = !scenario.startsWith('text')
  const suffix = image ? (scenario === 'uppercase' ? 'PNG' : 'png') : 'txt'
  const name = `drop.${suffix}${scenario.endsWith('plain') ? '' : ' '}`
  const path = join(dir, name)
  const mode = ['steer', 'codex'].includes(scenario) ? scenario : 'prompt'
  const script = await page.addInitScript(installImages, settings)
  const setup = await page.addInitScript((png) => {
    const { vela, imageFiles, imageDraft } = window
    vela.getDroppedFilePath = imageFiles.getDroppedFilePath
    imageDraft.inputs['paste.png'] = png
    const read = FileReader.prototype.readAsDataURL
    FileReader.prototype.readAsDataURL = function (file: File) {
      if (file.name !== 'paste.png') document.body.dataset.read = file.name
      read.call(this, file)
    }
    window.addEventListener(
      'drop',
      (event) => {
        const file = event.dataTransfer!.files[0]!
        document.body.dataset.drop = JSON.stringify([
          event.isTrusted,
          file.type,
          imageFiles.getDroppedFilePath!(file),
        ])
      },
      { capture: true, once: true },
    )
    vela.submit = async (_, message) => {
      imageDraft.delivered = message.attachments
      return imageFiles.request('submit', { ...message, projectId: null })
    }
  }, redPNG)
  try {
    await writeFile(path, image ? Buffer.from(redPNG, 'base64') : 'note')
    await open()
    await page.evaluate(
      (mode) => window.imageFiles.request('reset', mode),
      mode,
    )
    await page
      .getByLabel('Sidebar')
      .getByRole('button', { name: 'Alpha Local', exact: true })
      .click()
    const field = page.locator('textarea[data-draft="session:Alpha"]')
    const box = (await field.boundingBox())!
    const cdp = await page.context().newCDPSession(page)
    try {
      const data = { items: [], files: [path], dragOperationsMask: 1 }
      for (const type of ['dragEnter', 'dragOver', 'drop'] as const) {
        await cdp.send('Input.dispatchDragEvent', {
          type,
          x: box.x + 15,
          y: box.y + 15,
          data,
        })
      }
    } finally {
      await cdp.detach()
    }
    const [drop, read] = await page.evaluate(async () => {
      const { drop, read } = document.body.dataset
      if (read) await window.imageDraft.finish(read)
      return [JSON.parse(drop!), read]
    })
    expect(drop).toEqual([
      true,
      scenario.endsWith('plain') ? (image ? 'image/png' : 'text/plain') : '',
      path,
    ])
    const previews = () =>
      page.locator('[aria-label="Attachments"] img').evaluateAll((images) =>
        Promise.all(
          images.map(async (image) => {
            await (image as HTMLImageElement).decode()
            return image.getAttribute('src')
          }),
        ),
      )
    const before = await previews()
    if (scenario === 'restart') {
      await writeFile(path, Buffer.from(bluePNG, 'base64'))
      await reloadImageDraft(page, open)
      await field.waitFor()
      expect(await previews()).toEqual(before)
    }
    const text = scenario === 'image only' ? '' : 'send'
    await field.fill(text)
    await page.evaluate(() => window.imageDraft.attach(['paste.png']))
    await field.press('Enter')
    await field.press('Enter')
    const events = () =>
      page.evaluate(() => window.imageFiles.request('events'))
    expect(await events()).toEqual([])
    if (scenario === 'delete') await rm(path)
    else if (image) await writeFile(path, Buffer.from(bluePNG, 'base64'))
    await page.evaluate(() => window.imageDraft.finish('paste.png'))
    await page.waitForFunction(() => window.updateFixture.canSave())
    const calls = await events()
    const data = image ? redPNG : Buffer.from('note').toString('base64')
    expect({ before, read, stored: calls.slice(0, 2) }).toEqual({
      before: image ? [`data:image/png;base64,${redPNG}`] : [],
      read: name,
      stored: [
        ['store', name.trimEnd(), data],
        ['store', 'paste.png', redPNG],
      ],
    })
    expect(calls).toHaveLength(3)
    expect(calls[2]!.slice(0, 2)).toEqual([
      mode === 'steer' ? 'steer' : 'prompt',
      'Alpha',
    ])
    if (mode === 'steer')
      expect(calls[2]![2]).toEqual({
        text,
        images: [redPNG, redPNG].map((data, i) => ({
          data,
          blobId: `id-${i === 0 ? name.trimEnd() : 'paste.png'}`,
          mimeType: 'image/png',
        })),
      })
    else {
      expect(calls[2]![2]).toMatchObject({
        text,
        attachments: [name.trimEnd(), 'paste.png'].map((filename) => ({
          blobId: `id-${filename}`,
        })),
      })
      expect(Reflect.get(calls[2]![2] as object, 'steerRunId')).toBe(
        mode === 'codex' ? 'active' : undefined,
      )
    }
    if (!image) {
      const delivered = await page.evaluate(
        () => window.imageDraft.delivered![0],
      )
      expect(delivered).toMatchObject({ dataBase64: data, isImage: false })
      expect(delivered?.path).toBeUndefined()
    }
  } finally {
    await setup.dispose()
    await script.dispose()
    await rm(path, { force: true })
  }
}
