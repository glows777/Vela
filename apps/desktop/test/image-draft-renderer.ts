import { expect } from 'bun:test'
import { webcrypto } from 'node:crypto'
import { rm, truncate, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { Page } from 'playwright'
import {
  MAX_ATTACHMENT_BYTES,
  pickAttachments,
} from '../src/main/runtime-attachments.ts'
import { prepareRestart, readDrafts } from '../src/main/updates/restart.ts'
import type {
  ComposerAttachment,
  DesktopBridge,
  Session,
  SettingsState,
} from '../src/shared/bridge.ts'

// Two 1x1 RGB PNGs, both 69 bytes.
export const redPNG =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC'
export const bluePNG =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGNgYPgPAAEDAQAIicLsAAAAAElFTkSuQmCC'

type Sent = {
  sessionId: string
  text: string
  files: string[]
  bytes: string[]
}
declare global {
  interface Window {
    imageFiles: Pick<DesktopBridge, 'chooseFiles' | 'getDroppedFilePath'> & {
      request(action: 'events'): Promise<[string, string, unknown][]>
      request(
        action: 'submit',
        input: unknown,
      ): ReturnType<DesktopBridge['submit']>
      request(action: 'delete', input: unknown): Promise<boolean>
      request(action: 'reset' | 'release', input?: string): Promise<void>
    }
    imageDraft: {
      sent: Sent[]
      attach: (names: string[], drop?: boolean) => void
      finish: (name: string, fail?: boolean) => Promise<void>
      inputs: Record<string, string>
      pick: (names: string[]) => void
      rejectNext?: boolean
      hold?: boolean
      reject?: (reason: string) => void
      accept?: () => void
      delivered?: ComposerAttachment[]
    }
  }
}

export function installImages(settings: SettingsState) {
  const sent: Sent[] = []
  const inputs: Record<string, string> = {}
  const reads = new Map<string, (fail: boolean) => Promise<void>>()
  // Hold the start of Chromium's actual reader. Nothing touches the OS clipboard.
  const read = FileReader.prototype.readAsDataURL
  FileReader.prototype.readAsDataURL = function (file: File) {
    reads.set(file.name, async (fail) => {
      const done = new Promise<void>((resolve) =>
        this.addEventListener('loadend', () => resolve(), { once: true }),
      )
      read.call(this, file)
      if (fail) this.abort()
      await done
    })
  }
  const projects = [
    {
      channel: 'local' as const,
      id: 'proj-Alpha',
      name: 'Alpha',
      cwd: '/fixture/alpha',
      hubSessionId: 'Alpha',
    },
    {
      channel: 'local' as const,
      id: 'proj-Beta',
      name: 'Beta',
      cwd: '/fixture/beta',
      hubSessionId: 'Beta',
    },
  ]
  const session = (sessionId: string): Session => ({
    channel: 'local',
    sessionId,
    chatKind: 'direct',
    chatId: null,
    projectId: `proj-${sessionId}`,
    isHub: sessionId === 'Alpha' || sessionId === 'Beta',
    requester: { id: 'owner', name: 'You' },
    state: 'done',
    task: sessionId,
    updatedAt: '2026-01-01T00:00:00Z',
  })
  const bridge: Partial<DesktopBridge> = {
    settings: async () => settings,
    channels: async () => [{ name: 'local', description: 'Local' }],
    legacyProjects: async () => projects,
    connection: async () => ({ connected: true }),
    sessions: async () => [session('Alpha'), session('Beta')],
    createSession: async () => session('Created'),
    messages: async ({ sessionId }) => ({
      messages: [
        {
          id: 'history',
          sessionId,
          role: 'assistant',
          text: Array.from({ length: 80 }, (_, i) => `Paragraph ${i}`).join(
            '\n\n',
          ),
          createdAt: '2026-01-01T00:00:00Z',
        },
      ],
    }),
    inspectSession: async (sessionId) => ({
      sessionId,
      cwd: '/fixture',
      thinkingLevel: 'off',
      availableThinkingLevels: [],
      usage: { tokens: 0, contextWindow: 0, percent: 0, costTotal: 0 },
      activeTools: [],
      skills: [],
      promptTemplates: [],
      commands: [],
      extensions: [],
      hooks: { pre: [], post: [] },
      runningJobs: [],
      trusted: true,
    }),
    branchInfo: async () => ({
      native: false,
      busy: false,
      leafId: null,
      canClone: true,
      entries: [],
    }),
    onEvent: () => () => {},
    getDroppedFilePath: (file) =>
      file.name === 'drop.png' ? '/fixture/drop.png' : undefined,
    chooseFiles: () =>
      new Promise((resolve) => {
        window.imageDraft.pick = (names) =>
          resolve(
            names.map((name) => ({
              id: crypto.randomUUID(),
              name,
              isImage: true,
              mimeType: 'image/png',
              size: atob(inputs[name]!).length,
              path: `/fixture/${name}`,
              dataBase64: inputs[name],
            })),
          )
      }),
    submit: async (_, message) => {
      if (!('sessionId' in message) || !message.sessionId)
        throw Error('Missing target')
      const files: ComposerAttachment[] = message.attachments ?? []
      window.imageDraft.delivered = files
      sent.push({
        sessionId: message.sessionId,
        text: message.text,
        files: files.map((f) => f.name),
        bytes: files.map((f) => f.dataBase64!),
      })
      if (window.imageDraft.hold) {
        window.imageDraft.hold = false
        await new Promise<void>((resolve, reject) => {
          window.imageDraft.accept = resolve
          window.imageDraft.reject = (reason) => reject(Error(reason))
        })
      }
      if (window.imageDraft.rejectNext) {
        window.imageDraft.rejectNext = false
        throw Error('Submission rejected')
      }
      return { outcome: 'posted' }
    },
  }
  window.vela = { ...window.vela, ...bridge }
  window.imageDraft = {
    sent,
    inputs,
    pick: () => {
      throw Error('No open picker')
    },
    attach(names, drop = false) {
      const data = new DataTransfer()
      for (const name of names) {
        const canvas = document.createElement('canvas')
        canvas.width = 40
        canvas.height = 28
        const ctx = canvas.getContext('2d')!
        ctx.fillStyle = `hsl(${Object.keys(inputs).length * 65 + 170} 60% 38%)`
        ctx.fillRect(0, 0, 40, 28)
        const encoded = inputs[name] ?? canvas.toDataURL().split(',')[1]!
        inputs[name] = encoded
        data.items.add(
          new File(
            [Uint8Array.from(atob(encoded), (c) => c.charCodeAt(0))],
            name,
            { type: 'image/png' },
          ),
        )
      }
      const field = (
        document.activeElement?.matches?.('textarea[data-draft]')
          ? document.activeElement
          : document.querySelector('textarea[data-draft]')
      )!
      field.dispatchEvent(
        drop
          ? new DragEvent('drop', {
              bubbles: true,
              cancelable: true,
              dataTransfer: data,
            })
          : new ClipboardEvent('paste', {
              bubbles: true,
              cancelable: true,
              clipboardData: data,
            }),
      )
    },
    async finish(name, fail = false) {
      const release = reads.get(name)
      if (!release) throw Error(`No reader for ${name}`)
      reads.delete(name)
      await release(fail)
      await new Promise((resolve) => requestAnimationFrame(resolve))
    },
  }
}

export async function verifyImageDraft(
  page: Page,
  settings: SettingsState,
  open: () => Promise<void>,
  text: string,
) {
  const script = await page.addInitScript(installImages, settings)
  try {
    await open()
    await page
      .getByLabel('Sidebar')
      .getByRole('button', { name: 'Alpha Local', exact: true })
      .click()
    const field = page.locator('textarea[data-draft="session:Alpha"]')
    await field.fill(text)
    const result = await field.evaluate(async (field) => {
      const d = window.imageDraft
      d.attach(['shot.png'])
      for (let i = 0; i < 2; i++)
        field.dispatchEvent(
          new KeyboardEvent('keydown', {
            bubbles: true,
            cancelable: true,
            key: 'Enter',
          }),
        )
      const early = d.sent.length
      await d.finish('shot.png')
      return {
        early,
        sent: d.sent.map((s) => [
          s.sessionId,
          s.text,
          s.files,
          s.bytes[0] === d.inputs['shot.png'],
        ]),
        remaining: document.querySelectorAll('[aria-label="Attachments"] li')
          .length,
      }
    })
    expect(result).toEqual({
      early: 0,
      sent: [['Alpha', text, ['shot.png'], true]],
      remaining: 0,
    })
    const bubble = page.locator('[data-role="user"]')
    expect(await bubble.locator('p').innerText()).toBe(text)
    expect(
      await bubble.locator('img').evaluate(async (img) => {
        await img.decode()
        return img.src.split(',')[1] === window.imageDraft.inputs['shot.png']
      }),
    ).toBe(true)
  } finally {
    await script.dispose()
  }
}

export async function verifyDraftRecovery(
  page: Page,
  settings: SettingsState,
  open: () => Promise<void>,
) {
  const script = await page.addInitScript(installImages, settings)
  const button = (name: string) =>
    page.getByRole('button', { name, exact: true })
  const field = (name: string) =>
    page.locator(`textarea[data-draft="session:${name}"]`)
  const visit = async (name: string) => {
    await page
      .getByLabel('Sidebar')
      .getByRole('button', { name: `${name} Local`, exact: true })
      .click()
    await field(name).waitFor()
  }
  const alpha = field('Alpha')
  const names = () =>
    page
      .getByRole('list', { name: 'Attachments' })
      .locator('li')
      .evaluateAll((items) =>
        items.map((i) => i.querySelector('span')!.textContent),
      )
  const sent = () =>
    page.evaluate(() =>
      window.imageDraft.sent.map((s) => [
        s.sessionId,
        s.text,
        s.files,
        s.bytes.every(
          (bytes, i) => bytes === window.imageDraft.inputs[s.files[i]!],
        ),
      ]),
    )
  const finish = (name: string, fail = false) =>
    page.evaluate(({ name, fail }) => window.imageDraft.finish(name, fail), {
      name,
      fail,
    })
  try {
    await open()
    await visit('Alpha')
    const paste = (type: string) =>
      alpha.evaluate(
        (field, { type, redPNG }) => {
          const data = new DataTransfer()
          data.setData('text/plain', 'clipboard text')
          data.items.add(
            new File(
              [Uint8Array.from(atob(redPNG), (c) => c.charCodeAt(0))],
              'clip.PNG ',
              { type },
            ),
          )
          return field.dispatchEvent(
            new ClipboardEvent('paste', {
              bubbles: true,
              cancelable: true,
              clipboardData: data,
            }),
          )
        },
        { type, redPNG },
      )
    // Explicit non-image MIME leaves ordinary paste to Chromium, even with an image suffix.
    expect(await paste('text/plain')).toBe(true)
    expect(await names()).toEqual([])
    expect(await paste('')).toBe(false)
    await finish('clip.PNG ')
    expect(
      await page.locator('[aria-label="Attachments"] img').getAttribute('src'),
    ).toBe(`data:image/png;base64,${redPNG}`)
    await button('Remove clip.PNG').click()
    await button('Remove clip.PNG').waitFor({ state: 'detached' })
    await alpha.fill('first')
    await page.evaluate(() =>
      window.imageDraft.attach(['slow.png', 'fast.png']),
    )
    await button('Attach files').click()
    await page.evaluate(() => window.imageDraft.attach(['drop.png'], true))
    await finish('fast.png')
    await finish('drop.png')
    expect(await names()).toEqual([
      'slow.png',
      'fast.png',
      'Choose files',
      'drop.png',
    ])
    await alpha.press('Enter')
    await alpha.press('Enter')
    await alpha.fill('next')
    await page.evaluate(() => {
      const d = window.imageDraft
      d.inputs['pick.png'] = d.inputs['fast.png']!
      d.pick(['pick.png'])
      d.attach(['next.png'])
    })
    await finish('next.png')
    expect(await names()).toEqual([
      'slow.png',
      'fast.png',
      'pick.png',
      'drop.png',
      'next.png',
    ])
    expect(
      await page
        .getByRole('list', { name: 'Attachments' })
        .locator('img')
        .evaluateAll(async (images) =>
          Promise.all(
            images.map(async (image) => {
              await image.decode()
              return [
                image.alt,
                image.naturalWidth,
                image.naturalHeight,
                image.src.split(',')[1] === window.imageDraft.inputs[image.alt],
              ]
            }),
          ),
        ),
    ).toEqual(
      ['fast.png', 'pick.png', 'drop.png', 'next.png'].map((name) => [
        name,
        40,
        28,
        true,
      ]),
    )
    expect(await sent()).toEqual([])
    await visit('Beta')
    await field('Beta').fill('other')
    const chat = page.getByLabel('Session messages', { exact: true })
    const position = await chat.evaluate((box) => {
      box.scrollTop -= 32
      return box.scrollTop
    })
    await finish('slow.png')
    expect(await chat.evaluate((box) => box.scrollTop)).toBe(position)
    expect(await sent()).toEqual([
      [
        'Alpha',
        'first',
        ['slow.png', 'fast.png', 'pick.png', 'drop.png'],
        true,
      ],
    ])
    expect(await field('Beta').inputValue()).toBe('other')
    expect(await names()).toEqual([])
    await visit('Alpha')
    expect(await alpha.inputValue()).toBe('next')
    expect(await names()).toEqual(['next.png'])
    await page.evaluate(() =>
      window.imageDraft.attach(['remove.png', 'retry.png']),
    )
    await button('Send').click()
    await button('Remove remove.png').click()
    await finish('remove.png')
    await button('Remove remove.png').waitFor({ state: 'detached' })
    expect(await alpha.inputValue()).toBe('next')
    expect(await names()).toEqual(['next.png', 'retry.png'])
    await alpha.press('Enter')
    await alpha.fill('newer')
    await finish('retry.png', true)
    expect(await alpha.inputValue()).toBe('next\nnewer')
    await alpha.press('Enter')
    expect(await sent()).toHaveLength(1)
    await button('Retry retry.png').click()
    await finish('retry.png')
    expect(await sent()).toHaveLength(1)
    await alpha.fill('/hotkeys')
    await alpha.press('Enter')
    await button('Dismiss command output').click()
    expect(await names()).toEqual(['next.png', 'retry.png'])
    await alpha.fill('confirmed')
    await page.evaluate(() => {
      window.imageDraft.rejectNext = true
    })
    await alpha.press('Enter')
    await button('Remove retry.png').waitFor()
    expect(await alpha.inputValue()).toBe('confirmed')
    expect(await names()).toEqual(['next.png', 'retry.png'])
    await alpha.press('Enter')
    expect((await sent()).slice(1)).toEqual(
      Array(2).fill(['Alpha', 'confirmed', ['next.png', 'retry.png'], true]),
    )
    expect(await names()).toEqual([])
    await page.evaluate(() => window.imageDraft.attach(['blocked.png']))
    await visit('Beta')
    expect(await page.evaluate(() => window.updateFixture.snapshot())).toBe(
      false,
    )
  } finally {
    await script.dispose()
  }
}

export async function verifyDraftNavigation(
  page: Page,
  settings: SettingsState,
  open: () => Promise<void>,
) {
  const script = await page.addInitScript(installImages, settings)
  const side = page.getByLabel('Sidebar')
  const alpha = page.locator('textarea[data-draft="session:Alpha"]')
  const home = page.locator('textarea[data-draft^="home:"]')
  const select = async () => {
    await side.getByRole('button', { name: 'Alpha Local', exact: true }).click()
    await alpha.waitFor()
  }
  try {
    await open()
    await home.fill('new session')
    const homeKey = await home.getAttribute('data-draft')
    await page.evaluate(() => window.imageDraft.attach(['new.png']))
    await home.press('Enter')
    await select()
    await alpha.fill('original')
    await page.evaluate(() => window.imageDraft.finish('new.png'))
    expect(
      await page.evaluate(() =>
        window.imageDraft.sent.map((s) => [s.sessionId, s.text, s.files]),
      ),
    ).toEqual([['Created', 'new session', ['new.png']]])
    expect(await alpha.isVisible()).toBe(true)
    expect(await alpha.inputValue()).toBe('original')
    const transcript = page.getByRole('region', { name: 'Session messages' })
    expect(
      await transcript.evaluate((box) => {
        box.scrollTop -= 32
        return box.scrollHeight - box.scrollTop - box.clientHeight
      }),
    ).toBeCloseTo(32, 0)
    await page.evaluate(async () => {
      const d = window.imageDraft
      d.attach(['red.png'])
      await d.finish('red.png')
      d.hold = true
    })
    await alpha.press('Enter')
    await page.waitForFunction(() => !!window.imageDraft.reject)
    expect(
      await transcript.evaluate(
        (box) => box.scrollHeight - box.scrollTop - box.clientHeight,
      ),
    ).toBeLessThanOrEqual(2)
    await side.getByRole('button', { name: 'Home', exact: true }).click()
    await home.fill('new in B')
    expect(await page.evaluate(() => window.updateFixture.canSave())).toBe(
      false,
    )
    await select()
    await alpha.fill('newer')
    await page.evaluate(() =>
      window.imageDraft.reject!('fixture submission rejected'),
    )
    await page.getByRole('button', { name: 'Remove red.png' }).waitFor()
    expect(await alpha.inputValue()).toBe('original\nnewer')
    await page
      .getByRole('alert')
      .filter({ hasText: 'restored draft' })
      .waitFor()
    const snapshot = await page.evaluate(() => window.updateFixture.canSave())
    expect(snapshot).toBe(true)
    const saved = await page.evaluate(() => {
      const { drafts, attachments } = JSON.parse(window.updateFixture.saved!)
      return [
        drafts,
        attachments[0][0],
        attachments[0][1][0].dataBase64 === window.imageDraft.inputs['red.png'],
      ]
    })
    expect(saved[0]).toContainEqual(['session:Alpha', 'original\nnewer'])
    expect(saved[0]).toContainEqual([homeKey, 'new in B'])
    expect(saved.slice(1)).toEqual(['session:Alpha', true])
    await page.evaluate(() => {
      window.imageDraft.hold = true
      window.imageDraft.reject = undefined
    })
    await alpha.press('Enter')
    await page.waitForFunction(() => !!window.imageDraft.reject)
    await alpha.fill('latest')
    await page.evaluate(() => window.imageDraft.reject!('ECONNRESET'))
    await page.waitForFunction(() => window.updateFixture.canSave())
    expect(await alpha.inputValue()).toBe('latest')
    expect(await page.getByRole('list', { name: 'Attachments' }).count()).toBe(
      0,
    )
    expect(await page.evaluate(() => window.imageDraft.sent.length)).toBe(3)
  } finally {
    await script.dispose()
  }
}

export async function reloadImageDraft(page: Page, open: () => Promise<void>) {
  const json = await page.evaluate(() => {
    if (!window.updateFixture.canSave())
      throw Error('Ready images blocked restart')
    return window.updateFixture.saved!
  })
  // Exercise the encrypted restart path with an ephemeral key, never the system keyring.
  const key = await webcrypto.subtle.generateKey(
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt'],
  )
  const algorithm = {
    name: 'AES-GCM',
    iv: webcrypto.getRandomValues(new Uint8Array(12)),
  }
  const storage = {
    isAsyncEncryptionAvailable: async () => true,
    getSelectedStorageBackend: () => 'gnome_libsecret' as const,
    encryptStringAsync: async (value: string) =>
      Buffer.from(
        await webcrypto.subtle.encrypt(algorithm, key, Buffer.from(value)),
      ),
    decryptStringAsync: async (value: Buffer) => ({
      result: Buffer.from(
        await webcrypto.subtle.decrypt(algorithm, key, new Uint8Array(value)),
      ).toString(),
      shouldReEncrypt: false,
    }),
  }
  const restart = await prepareRestart(
    { version: '1', coreVersion: '1', sha256: '' },
    json,
    storage,
  )
  expect(restart.encrypted).toBeTruthy()
  const restore = await page.addInitScript(
    (saved) => {
      window.vela = { ...window.vela, restoreUpdate: async () => saved }
    },
    await readDrafts(restart, storage),
  )
  try {
    await open()
  } finally {
    await restore.dispose()
  }
}

export async function verifyDraftRestart(
  page: Page,
  settings: SettingsState,
  open: () => Promise<void>,
  dir: string,
) {
  const picker = join(dir, 'picked.png')
  const drop = join(dir, 'drop.png')
  const script = await page.addInitScript(installImages, settings)
  const alpha = page.locator('textarea[data-draft="session:Alpha"]')
  try {
    await open()
    await page
      .getByLabel('Sidebar')
      .getByRole('button', { name: 'Alpha Local', exact: true })
      .click()
    await alpha.waitFor()
    const png = [redPNG, bluePNG]
    const red = Buffer.from(redPNG, 'base64')
    const blue = Buffer.from(bluePNG, 'base64')
    expect([red.length, blue.length]).toEqual([69, 69])
    await writeFile(picker, red)
    await writeFile(drop, blue)
    await page.evaluate(() => {
      window.vela.chooseFiles = window.imageFiles.chooseFiles
      window.vela.getDroppedFilePath = window.imageFiles.getDroppedFilePath
      const input = document.createElement('input')
      input.type = 'file'
      input.hidden = true
      input.id = 'drop-source'
      document.body.append(input)
    })
    await page.getByRole('button', { name: 'Attach files' }).click()
    await page.locator('#drop-source').setInputFiles(drop)
    expect(
      await alpha.evaluate((field) => {
        const data = new DataTransfer()
        data.items.add(
          document.querySelector<HTMLInputElement>('#drop-source')!.files![0]!,
        )
        field.dispatchEvent(
          new DragEvent('drop', { bubbles: true, dataTransfer: data }),
        )
        return window.vela.getDroppedFilePath!(data.files[0]!)
      }),
    ).toBe(drop)
    await page.evaluate(() => window.imageDraft.finish('drop.png'))
    const previews = () =>
      page
        .locator('[aria-label="Attachments"] img')
        .evaluateAll(async (images) =>
          Promise.all(
            images.map(async (image) => {
              await (image as HTMLImageElement).decode()
              return image.getAttribute('src')!.split(',')[1]
            }),
          ),
        )
    expect(await previews()).toEqual(png.slice(0, 2))
    await writeFile(picker, blue)
    await rm(drop)
    await reloadImageDraft(page, open)
    await alpha.waitFor()
    expect(await previews()).toEqual(png.slice(0, 2))
    await rm(picker)
    await writeFile(drop, red)
    await alpha.press('Enter')
    const attachments = await page.evaluate(() => window.imageDraft.delivered!)
    expect(attachments.map((f) => f.dataBase64)).toEqual(png)
    for (const mode of ['prompt', 'steer', 'codex']) {
      const events = await page.evaluate(async (mode) => {
        const { request } = window.imageFiles
        await request('reset', mode)
        await request('submit', {
          sessionId: 'Alpha',
          text: '',
          attachments: window.imageDraft.delivered,
        })
        return request('events')
      }, mode)
      expect(events.slice(0, 2)).toEqual([
        ['store', 'picked.png', redPNG],
        ['store', 'drop.png', bluePNG],
      ])
      expect(events).toHaveLength(3)
      expect(events[2]!.slice(0, 2)).toEqual([
        mode === 'steer' ? 'steer' : 'prompt',
        'Alpha',
      ])
      const input = events[2]![2]
      if (mode === 'steer')
        expect(input).toEqual({
          text: '',
          images: png.slice(0, 2).map((data, i) => ({
            data,
            mimeType: 'image/png',
            blobId: `id-${attachments[i]!.name}`,
          })),
        })
      else {
        expect(input).toMatchObject({
          text: '',
          attachments: attachments.map(({ name }) => ({
            blobId: `id-${name}`,
            name,
            mimeType: 'image/png',
            inlineOnly: true,
          })),
        })
        expect(Reflect.get(input as object, 'steerRunId')).toBe(
          mode === 'codex' ? 'active' : undefined,
        )
      }
    }
    await truncate(drop, MAX_ATTACHMENT_BYTES)
    expect((await pickAttachments([drop]))[0]?.size).toBe(MAX_ATTACHMENT_BYTES)
    await truncate(drop, MAX_ATTACHMENT_BYTES + 1)
    await expect(pickAttachments([drop])).rejects.toThrow('20 MiB')
  } finally {
    await script.dispose()
    await rm(drop, { force: true })
    await rm(picker, { force: true })
  }
}
