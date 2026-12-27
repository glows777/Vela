import { expect } from 'bun:test'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { connectRuntime, startDaemonServer } from '@glows777/vela'
import { createFauxModel, fauxText, fauxToolCall } from '@glows777/vela/testing'
import type { Page } from 'playwright'
import {
  labeledWidePng,
  waitForImageTurn,
} from '../../../test/support/image-turn.ts'
import {
  DesktopClientIdTracker,
  fetchDesktopMessages,
  submitDesktopMessage,
  toDesktopSession,
} from '../src/main/runtime-bridge.ts'
import { publishDesktopRuntimeEvent } from '../src/main/runtime-events.ts'
import { localCommitMetadata } from '../src/main/runtime-history.ts'
import { readUserImage } from '../src/main/user-images.ts'
import type {
  Event,
  LocalSubmit,
  SettingsState,
  UserImageRequest,
} from '../src/shared/bridge.ts'
import { bluePNG, installImages, redPNG } from './image-draft-renderer.ts'

export async function verifyDaemonImages(
  page: Page,
  settings: SettingsState,
  open: () => Promise<void>,
  mode: 'hold' | 'idle-race' | 'collision' | 'active',
) {
  await using cleanup = new AsyncDisposableStack()
  const root = await mkdtemp(join(tmpdir(), 'vela-image-renderer-'))
  cleanup.defer(() => rm(root, { recursive: true, force: true }))
  const fixtures = join(import.meta.dir, '../../../test/fixtures')
  const pi = mode === 'hold' || mode === 'idle-race'
  const active = mode === 'active'
  const images = pi
    ? [(await readFile(join(fixtures, 'images/wide.png'))).toString('base64')]
    : active
      ? [redPNG, bluePNG]
      : [labeledWidePng('A'), labeledWidePng('B')]
  const filename = pi ? 'screen.png' : 'same.png'
  const caption = mode === 'collision' ? 'same' : ''
  if (pi)
    await writeFile(
      join(root, 'config.json'),
      JSON.stringify({
        drivers: {
          pi: {
            command: process.execPath,
            args: [join(fixtures, 'driver-turns.mjs'), 'pi', join(root, 'log')],
          },
        },
      }),
    )
  const held = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  const model = createFauxModel({
    responses: [active ? fauxToolCall('ls', {}) : fauxText('A'), fauxText('B')],
  })
  const options = {
    agentDir: root,
    ...(!pi && {
      defaultModel: {
        ...model,
        async doStream(opts: Parameters<typeof model.doStream>[0]) {
          if (active) {
            held.resolve()
            await release.promise
          }
          return model.doStream(opts)
        },
      },
    }),
    hostEnv: { HOME: root },
    registerSignalHandlers: false,
    enableLark: false,
    enableWebhooks: false,
    autoStart: false,
  }
  const launch = async () => {
    const server = cleanup.use(new AsyncDisposableStack())
    const daemon = await startDaemonServer(options)
    server.defer(() => daemon.close())
    const runtime = await connectRuntime(options)
    server.defer(() => runtime.dispose())
    return { runtime, server }
  }
  const first = await launch()
  cleanup.defer(() => release.resolve())
  let rt = first.runtime
  const sessionId = 'Alpha'
  const record = await rt.sessions.create({
    id: sessionId,
    kind: 'work',
    driver: pi ? 'pi' : 'vela',
    location: { environment: 'local', cwd: root },
  })
  const session = toDesktopSession(record, {
    channel: 'local',
    chatId: null,
    chatKind: 'direct',
    projectId: 'proj-Alpha',
  })
  const setup = await page.addInitScript(installImages, settings)
  cleanup.defer(() => setup.dispose())
  const name = `image${crypto.randomUUID()}`
  const tracker = new DesktopClientIdTracker()
  let sent = Promise.withResolvers<string>()
  const binding = await page.exposeFunction(
    name,
    async (action: string, input: LocalSubmit & UserImageRequest) => {
      if (action === 'image') return readUserImage(rt, input, [root])
      if (action === 'messages')
        return fetchDesktopMessages(rt, input, new Map())
      const result = await submitDesktopMessage(rt, false, tracker, {
        method: 'submit',
        channel: 'local',
        message: input,
      })
      sent.resolve(input.clientMessageId!)
      return result
    },
  )
  cleanup.defer(() => binding.dispose())
  const script = await page.addInitScript(
    ({ name, root, session }) => {
      const request = Reflect.get(window, name)
      window.vela.legacyProjects = async () => [
        {
          channel: 'local',
          id: 'proj-Alpha',
          name: 'Alpha',
          cwd: root,
          hubSessionId: session.sessionId,
        },
      ]
      window.vela.sessions = async () => [
        { ...session, task: session.sessionId, isHub: true },
      ]
      const listeners = new Set<(event: Event) => void>()
      Reflect.set(window, 'deliverReceipt', (event: Event) => {
        for (const fn of listeners) fn(event)
      })
      window.vela.onEvent = (fn) => {
        listeners.add(fn)
        return () => listeners.delete(fn)
      }
      window.vela.messages = (input) => request('messages', input)
      window.vela.readUserImage = (input) => request('image', input)
      window.vela.submit = (_, input) =>
        request('send', { ...input, projectId: null })
    },
    { name, root, session },
  )
  cleanup.defer(() => script.dispose())
  const visit = async () => {
    await open()
    await page
      .getByLabel('Sidebar')
      .getByRole('button', { name: 'Alpha Local', exact: true })
      .click()
    await page.locator('[data-draft="session:Alpha"]').waitFor()
  }
  const picture = async (id: string, data: string) => {
    const row = page.locator(`[data-reading-id="${id}"]`)
    await row.scrollIntoViewIfNeeded()
    const image = row.locator('img')
    expect(await image.getAttribute('alt')).toBe(filename)
    await image.evaluate((el: HTMLImageElement) => el.decode())
    const trigger = row.getByRole('button', { name: `View ${filename}` })
    await trigger.click()
    const viewer = page.getByRole('dialog', { name: filename, exact: true })
    expect(
      await viewer.getByRole('img').evaluate(async (el: HTMLImageElement) => {
        await el.decode()
        return el.src.split(',')[1]
      }),
    ).toBe(data)
    await page.keyboard.press('Escape')
    await viewer.waitFor({ state: 'hidden' })
    expect(await trigger.evaluate((el) => document.activeElement === el)).toBe(
      true,
    )
    expect(await row.locator('p').innerText()).toBe(caption)
  }
  if (active) {
    await rt.prompt(sessionId, { text: 'begin' })
    await waitForImageTurn(held.promise, 'first built-in turn')
  } else if (pi) {
    const started = Promise.withResolvers<void>()
    const off = rt.events.subscribeDeltas((e) => {
      if (e.type === 'text_delta' && e.delta === '🌱') started.resolve()
    })
    try {
      await rt.prompt(sessionId, { text: mode })
      await waitForImageTurn(started.promise, `Pi ${mode} first delta`)
    } finally {
      off()
    }
  }
  await visit()
  const ids: string[] = []
  const pending = new Map<string, string>()
  const field = page.locator('[data-draft="session:Alpha"]')
  for (const data of images) {
    sent = Promise.withResolvers<string>()
    await field.fill(caption)
    await page.evaluate(
      async ({ filename, data }) => {
        window.imageDraft.inputs[filename] = data
        window.imageDraft.attach([filename])
        await window.imageDraft.finish(filename)
      },
      { filename, data },
    )
    await field.press('Enter')
    const token = await waitForImageTurn(sent.promise, `${mode} submission`)
    await picture(`pending:${token}`, data)
    pending.set(token, data)
    if (active && pending.size < images.length) continue
    release.resolve()
    await waitForImageTurn(rt.waitForIdle(sessionId), `${mode} idle`)
    for (const commit of await rt.events.list({ sessionId })) {
      if (
        commit.type !== 'message_committed' ||
        commit.message.role !== 'user' ||
        ids.includes(commit.messageId)
      )
        continue
      const persistedMeta = await localCommitMetadata(rt, commit)
      if (!persistedMeta) continue
      const token = persistedMeta.clientMessageIds?.[0]
      if (!token || !pending.has(token))
        throw Error(`Unexpected ${mode} receipt`)
      expect(persistedMeta.clientMessageIds).toEqual([token])
      const expected = pending.get(token)!
      pending.delete(token)
      ids.push(commit.messageId)
      const frames: Event[] = []
      publishDesktopRuntimeEvent({
        event: commit,
        info: { session, chatId: null, channel: 'local' },
        clientIdTracker: tracker,
        persistedMeta,
        retryTimersBySession: new Map(),
        isDisposed: () => false,
        publish: (e) => frames.push(e),
      })
      await page.evaluate((frames) => {
        for (const frame of frames) Reflect.get(window, 'deliverReceipt')(frame)
      }, frames)
      await picture(commit.messageId, expected)
    }
    expect(pending.size).toBe(0)
    expect(await page.locator('[data-reading-id^="pending:"]').count()).toBe(0)
    expect(await page.locator('[data-role="user"] img').count()).toBe(
      ids.length,
    )
  }
  expect(ids).toHaveLength(images.length)
  await first.server.disposeAsync()
  rt = (await launch()).runtime
  await visit()
  for (const [index, id] of ids.entries()) await picture(id, images[index]!)
  expect(await page.locator('[data-role="user"] img').count()).toBe(
    images.length,
  )
  expect(
    (await rt.blobs.list(sessionId, 'inbound')).map((b) => b.filename),
  ).toEqual(images.map(() => filename))
  expect(await page.locator('[data-reading-id^="pending:"]').count()).toBe(0)
}
