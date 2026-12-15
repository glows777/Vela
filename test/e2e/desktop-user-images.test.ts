import { expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  DesktopClientIdTracker,
  fetchDesktopMessages,
  submitDesktopMessage,
  toDesktopSession,
} from '../../apps/desktop/src/main/runtime-bridge.ts'
import { publishDesktopRuntimeEvent } from '../../apps/desktop/src/main/runtime-events.ts'
import { localCommitMetadata } from '../../apps/desktop/src/main/runtime-history.ts'
import { readUserImage } from '../../apps/desktop/src/main/user-images.ts'
import {
  mergeSessionMessages,
  reconcileLocalMessages,
} from '../../apps/desktop/src/renderer/store-state.ts'
import type { Message } from '../../apps/desktop/src/shared/bridge.ts'
import {
  connectRuntime,
  startDaemonServer,
} from '../../packages/vela/src/daemon/index.ts'
import { openDatabase } from '../../packages/vela/src/db/sqlite.ts'
import { nativePeers } from '../../packages/vela/src/driver/external/peers.ts'
import type { ExternalPrompt } from '../../packages/vela/src/driver/external/transport.ts'
import { BlobStore } from '../../packages/vela/src/runtime/blobs.ts'
import { createRuntime } from '../../packages/vela/src/runtime-sdk.ts'
import type { VelaRuntime } from '../../packages/vela/src/runtime-sdk-types.ts'
import {
  createFauxModel,
  fauxText,
  fauxToolCall,
} from '../../packages/vela/src/testing/index.ts'
import { labeledWidePng, waitForImageTurn } from '../support/image-turn.ts'
import { tempDir } from '../support/vela.ts'

const mimeType = 'image/png'
const red =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC'
const blue =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGNgYPgPAAEDAQAIicLsAAAAAElFTkSuQmCC'

function sender(rt: VelaRuntime, id: string, tracker: DesktopClientIdTracker) {
  return (clientMessageId: string, text: string, data: string) =>
    submitDesktopMessage(rt, false, tracker, {
      method: 'submit',
      channel: 'local',
      message: {
        sessionId: id,
        projectId: null,
        clientMessageId,
        text,
        attachments: [
          {
            id: clientMessageId,
            name: 'same.png',
            isImage: true,
            mimeType,
            dataBase64: data,
            size: Buffer.from(data, 'base64').length,
          },
        ],
      },
    })
}

for (const remote of [false, true])
  for (const mode of ['ready', 'late success', 'late failure'])
    test(`Desktop image steer ${mode} over ${remote ? 'daemon' : 'local'} runtime`, async () => {
      await using cleanup = new AsyncDisposableStack()
      const root = tempDir('vela-steer-identity-')
      cleanup.defer(() => root.cleanup())
      const started = Promise.withResolvers<void>(),
        release = Promise.withResolvers<void>()
      const consumed = Promise.withResolvers<void>(),
        write = Promise.withResolvers<void>()
      const held = Promise.withResolvers<void>()
      const model = createFauxModel({
        responses: [fauxToolCall('ls', {}), fauxText('done'), fauxText('next')],
      })
      const options = {
        agentDir: root.path,
        hostEnv: { HOME: root.path },
        defaultModel: {
          ...model,
          async doStream(opts: Parameters<typeof model.doStream>[0]) {
            if (model.calls.length) consumed.resolve()
            started.resolve()
            await release.promise
            return model.doStream(opts)
          },
        },
      }
      const server = cleanup.use(new AsyncDisposableStack())
      const daemon = remote
        ? await startDaemonServer({
            ...options,
            registerSignalHandlers: false,
            enableLark: false,
            enableWebhooks: false,
          })
        : undefined
      if (daemon) server.defer(() => daemon.close())
      const rt = daemon
        ? await connectRuntime({ ...options, autoStart: false })
        : createRuntime(options)
      server.defer(() => rt.dispose())
      const store = BlobStore.prototype.storeInbound
      const originals: string[] = []
      let copies = 0
      BlobStore.prototype.storeInbound = async function (input) {
        if (
          input.filename === 'steer-image-1.png' &&
          ++copies === 1 &&
          mode !== 'ready'
        ) {
          held.resolve()
          await write.promise
          if (mode === 'late failure')
            throw Error('Synthetic late write failure')
        }
        const blob = await store.call(this, input)
        if (input.filename === 'same.png') originals.push(blob.id)
        return blob
      }
      server.defer(() => {
        release.resolve()
        write.resolve()
        BlobStore.prototype.storeInbound = store
      })
      const { id } = await rt.sessions.create({
        kind: 'work',
        location: { environment: 'local', cwd: root.path },
      })
      const send = sender(rt, id, new DesktopClientIdTracker())
      await rt.prompt(id, { text: 'begin' })
      await waitForImageTurn(started.promise, 'built-in prompt')
      const first = send('red', '', red)
      // On the old path the redundant write can block. On the fixed path the send itself finishes.
      await waitForImageTurn(
        Promise.race([held.promise, first]),
        'first admission or redundant write',
      )
      await send('blue', '', blue)
      release.resolve()
      await waitForImageTurn(consumed.promise, 'consumption of both steers')
      const db = openDatabase({
        path: join(root.path, 'vela.db'),
        readonly: true,
      })
      server.defer(() => db.close())
      const steers = db
        .all<{ status: string; payload_json: string }>(
          'SELECT status, payload_json FROM inbox_events WHERE session_id=? ORDER BY rowid',
          id,
        )
        .slice(1)
      expect(steers.map((r) => r.status)).toEqual(['done', 'done'])
      write.resolve()
      await first
      await rt.waitForIdle(id)
      expect(copies).toBe(0)
      expect(originals).toHaveLength(2)
      for (const [i, row] of steers.entries()) {
        const payload = JSON.parse(row.payload_json)
        expect(payload.imagesPending).toBeUndefined()
        expect(payload.clientMessageId).toBe(['red', 'blue'][i])
        expect(payload.attachments[0].blobId).toBe(originals[i])
      }
      const queued = await rt.blobs.storeInbound({
        sessionId: id,
        filename: 'queued.png',
        mimeType,
        bytes: Buffer.from(red, 'base64'),
      })
      await rt.steer(
        id,
        'queued',
        [{ data: red, mimeType, blobId: queued.id }],
        { clientMessageId: 'queue' },
      )
      await rt.waitForIdle(id)
      const commits = (await rt.events.list({ sessionId: id }))
        .flatMap((e) =>
          e.type === 'message_committed' && e.message.role === 'user'
            ? [e]
            : [],
        )
        .slice(1)
      expect(commits).toHaveLength(3)
      const check = async (runtime: VelaRuntime) => {
        const history = (
          await fetchDesktopMessages(runtime, { sessionId: id }, new Map())
        ).messages
          .filter((m) => m.role === 'user')
          .slice(1)
        expect(history.map((m) => m.id)).toEqual(
          commits.map((e) => e.messageId),
        )
        expect(history.map((m) => m.text)).toEqual(['', '', 'queued'])
        const tokens = ['red', 'blue', 'queue']
        expect(history.map((m) => m.clientMessageId)).toEqual(tokens)
        expect(await runtime.blobs.list(id, 'inbound')).toHaveLength(3)
        for (const [i, event] of commits.entries()) {
          expect(event.details).toBeUndefined()
          const meta = await localCommitMetadata(runtime, event)
          expect(meta?.clientMessageIds).toEqual([tokens[i]!])
          expect(meta?.details).toMatchObject({
            attachments: [
              {
                blobId: [...originals, queued.id][i],
                name: i === 2 ? 'queued.png' : 'same.png',
              },
            ],
          })
          expect(
            await readUserImage(
              runtime,
              { sessionId: id, messageId: event.messageId, index: 0 },
              [root.path],
            ),
          ).toBe(`data:image/png;base64,${i === 1 ? blue : red}`)
        }
      }
      await check(rt)
      await server.disposeAsync()
      const reopened = createRuntime(options)
      cleanup.defer(() => reopened.dispose())
      await reopened.ready()
      await reopened.waitForIdle(id)
      await check(reopened)
      expect(model.calls).toHaveLength(3)
    }, 15000)

for (const remote of [false, true])
  test(`Desktop original images survive normalization and restart over ${remote ? 'daemon' : 'local'} runtime`, async () => {
    const root = tempDir('vela-images-')
    const agentDir = join(root.path, 'data')
    const model = createFauxModel({ responses: [fauxText('A'), fauxText('B')] })
    const options = {
      agentDir,
      defaultModel: model,
      hostEnv: { HOME: root.path },
    }
    const daemon = remote
      ? await startDaemonServer({
          ...options,
          registerSignalHandlers: false,
          enableLark: false,
          enableWebhooks: false,
        })
      : undefined
    let rt = daemon
      ? await connectRuntime({ ...options, autoStart: false })
      : createRuntime(options)
    let closed = false
    try {
      const { id } = await rt.sessions.create({
        kind: 'work',
        location: { environment: 'local', cwd: root.path },
      })
      const tracker = new DesktopClientIdTracker()
      const send = sender(rt, id, tracker)
      const a = labeledWidePng('A'),
        b = labeledWidePng('B')
      await send('A', 'same', a)
      await rt.waitForIdle(id)
      await send('B', 'same', b)
      await rt.waitForIdle(id)
      const expected = [a, b]
      const verify = async () => {
        const messages = (
          await rt.sessions.messages({ sessionId: id })
        ).messages.filter((m) => m.role === 'user')
        expect(messages.map((m) => m.clientMessageIds)).toEqual([['A'], ['B']])
        expect(messages[0]!.content).toEqual(messages[1]!.content)
        const content = messages[0]!.content
        const image =
          Array.isArray(content) &&
          content.find((part) => part.type === 'image')
        expect(image?.type).toBe('image')
        expect(
          createHash('sha256')
            .update(Buffer.from(image.data, 'base64'))
            .digest('hex'),
        ).toStartWith('6408c37d4602')
        expect(JSON.stringify(content)).not.toContain(a)
        const history = (
          await fetchDesktopMessages(rt, { sessionId: id }, new Map())
        ).messages.filter((m) => m.role === 'user')
        expect(history.map((m) => m.id)).toEqual(messages.map((m) => m.id))
        expect(history.map((m) => m.text)).toEqual(['same', 'same'])
        expect(await rt.blobs.list(id, 'inbound')).toHaveLength(2)
        for (const [index, m] of messages.entries()) {
          expect(history[index]?.images).toHaveLength(1)
          expect(
            await readUserImage(
              rt,
              { sessionId: id, messageId: m.id, index: 0 },
              [root.path],
            ),
          ).toBe(`data:image/png;base64,${expected[index]}`)
        }
        return history
      }
      const before = await verify()
      expect(model.calls).toHaveLength(2)
      const commits = (await rt.events.list({ sessionId: id })).flatMap((e) =>
        e.type === 'message_committed' && e.message.role === 'user' ? [e] : [],
      )
      expect(commits.map((e) => e.messageId)).toEqual(before.map((m) => m.id))
      for (const [i, event] of commits.entries()) {
        expect(event.details).toBeUndefined()
        expect(
          (await localCommitMetadata(rt, event))?.clientMessageIds,
        ).toEqual(before[i]?.clientMessageIds)
      }
      await rt.dispose()
      await daemon?.close()
      closed = true
      rt = createRuntime(options)
      expect(await verify()).toEqual(before)
      const last = commits.at(-1)!
      const target = { sessionId: id, messageId: last.messageId, index: 0 }
      const { leafId } = await rt.sessions.tree(id)
      await rt.sessions.navigateTree(id, last.messageId)
      expect(await localCommitMetadata(rt, last)).toBeNull()
      expect(await readUserImage(rt, target, [root.path])).toBeUndefined()
      await rt.sessions.navigateTree(id, leafId!, { exact: true })
      expect(await readUserImage(rt, target, [root.path])).toBe(
        `data:image/png;base64,${b}`,
      )
    } finally {
      await rt.dispose()
      if (!closed) await daemon?.close()
      root.cleanup()
    }
  }, 15000)

test('invalid selected.png keeps the model omission and returns the original only for its owning row', async () => {
  const root = tempDir('vela-invalid-input-')
  const model = createFauxModel({ responses: [fauxText('ok')] })
  const rt = createRuntime({
    agentDir: root.path,
    hostEnv: { HOME: root.path },
    defaultModel: model,
  })
  try {
    const { id } = await rt.sessions.create({
      kind: 'work',
      location: { environment: 'local', cwd: root.path },
    })
    const bytes = Buffer.from('Not a PNG')
    const blob = await rt.blobs.storeInbound({
      sessionId: id,
      filename: 'selected.png',
      mimeType,
      bytes,
    })
    await rt.prompt(id, {
      text: '',
      clientMessageId: 'invalid',
      attachments: [
        { blobId: blob.id, name: blob.filename, mimeType, inlineOnly: true },
      ],
    })
    await rt.waitForIdle(id)
    const omitted = '(image omitted: unsupported or invalid image format)'
    expect(model.calls[0]!.lastUserText).toContain(omitted)
    const commit = (await rt.events.list({ sessionId: id })).find(
      (e) => e.type === 'message_committed' && e.message.role === 'user',
    )
    if (commit?.type !== 'message_committed') throw Error('Missing user commit')
    expect((await localCommitMetadata(rt, commit))?.clientMessageIds).toEqual([
      'invalid',
    ])
    const { messages } = await fetchDesktopMessages(
      rt,
      { sessionId: id },
      new Map(),
    )
    expect(messages[0]).toMatchObject({
      images: [{ source: 'original', name: 'selected.png' }],
    })
    expect(
      await readUserImage(
        rt,
        { sessionId: id, messageId: commit.messageId, index: 0 },
        [root.path],
      ),
    ).toBe(`data:${mimeType};base64,${bytes.toString('base64')}`)
  } finally {
    await rt.dispose()
    root.cleanup()
  }
})

async function externalHistory(
  rt: VelaRuntime,
  id: string,
  cwd: string,
  tracker: DesktopClientIdTracker,
  expected: [string, string, string][],
) {
  const session = toDesktopSession((await rt.sessions.get(id))!, {
    channel: 'local',
    chatId: null,
    chatKind: 'quick',
    projectId: null,
  })
  const events = (await rt.events.list({ sessionId: id })).flatMap((e) =>
    e.type === 'message_committed' && e.message.role === 'user' ? [e] : [],
  )
  const rows = (
    await fetchDesktopMessages(rt, { sessionId: id }, new Map())
  ).messages.filter((m) => m.role === 'user' && m.images?.length)
  expect(rows.map((m) => m.clientMessageId)).toEqual(
    expected.map(([token]) => token),
  )
  expect(await rt.blobs.list(id, 'inbound')).toHaveLength(expected.length)
  let live: Message[] = expected.map(([clientMessageId, text, data]) => ({
    id: `pending:${clientMessageId}`,
    sessionId: id,
    clientMessageId,
    role: 'user',
    text,
    createdAt: new Date().toISOString(),
    images: [
      {
        source: 'draft',
        name: 'same.png',
        preview: `data:${mimeType};base64,${data}`,
      },
    ],
  }))
  for (const [index, [token, text, data]] of expected.entries()) {
    const row = rows[index]!
    expect(row.id).toStartWith('external-input-')
    expect(row.text).toBe(text)
    expect(
      await readUserImage(rt, { sessionId: id, messageId: row.id, index: 0 }, [
        cwd,
      ]),
    ).toBe(`data:${mimeType};base64,${data}`)
    const event = events.find((e) => e.messageId === row.id)!
    expect(event.details).toEqual({
      clientMessageIds: [token],
      attachments: [{ name: 'same.png' }],
    })
    publishDesktopRuntimeEvent({
      event,
      info: { session, chatId: null, channel: 'local' },
      clientIdTracker: tracker,
      persistedMeta: (await localCommitMetadata(rt, event))!,
      retryTimersBySession: new Map(),
      isDisposed: () => false,
      publish(e) {
        if (e.type === 'local' && e.value.type === 'message')
          live = mergeSessionMessages(live, [e.value.data])
      },
    })
    expect(live).toHaveLength(expected.length)
    expect(live.find((m) => m.id === row.id)).toMatchObject({
      text,
      images: row.images,
      clientMessageId: token,
    })
  }
  expect(live.map((m) => m.id)).toEqual(rows.map((m) => m.id))
  expect(reconcileLocalMessages(live, rows)).toEqual(rows)
  return rows
}

for (const accept of [true, false])
  test(`Codex ${accept ? 'accepts' : 'queues'} separate Desktop image steers`, async () => {
    const root = tempDir('vela-codex-images-')
    const prior = nativePeers.codex
    const start = Promise.withResolvers<void>(),
      release = Promise.withResolvers<void>()
    const steers: ExternalPrompt[] = [],
      prompts: ExternalPrompt[] = []
    nativePeers.codex = {
      async probe() {
        return { models: [], thinkingLevels: [] }
      },
      async open() {
        return {
          id: 'fixture',
          async set() {},
          async cancel() {
            release.resolve()
          },
          async steer(input) {
            steers.push(input)
            return accept
          },
          async prompt(input) {
            prompts.push(input)
            if (prompts.length === 1) {
              start.resolve()
              await release.promise
            }
            return {
              status: 'completed',
              resultId: crypto.randomUUID(),
              inputIds: [
                input.id,
                ...(prompts.length === 1 && accept
                  ? steers.map((s) => s.id)
                  : []),
              ],
              replyText: 'ok',
            }
          },
        }
      },
    }
    const options = { agentDir: root.path, hostEnv: { HOME: root.path } }
    writeFileSync(
      join(root.path, 'config.json'),
      JSON.stringify({ drivers: { codex: { command: process.execPath } } }),
    )
    let rt = createRuntime(options)
    try {
      const { id } = await rt.sessions.create({
        kind: 'work',
        driver: 'codex',
        location: { environment: 'local', cwd: root.path },
      })
      const tracker = new DesktopClientIdTracker(),
        send = sender(rt, id, tracker)
      await rt.prompt(id, { text: 'hold' })
      await waitForImageTurn(start.promise, 'Codex first prompt')
      await send('red', '', red)
      await send('blue', '', blue)
      release.resolve()
      await rt.waitForIdle(id)
      expect(steers.map((s) => s.images.map((i) => i.data))).toEqual([
        [red],
        [blue],
      ])
      expect(prompts.map((p) => p.images.map((i) => i.data))).toEqual(
        accept ? [[]] : [[], [red, blue]],
      )
      await send('mixed', 'caption', red)
      await rt.waitForIdle(id)
      const expected: [string, string, string][] = [
        ['red', '', red],
        ['blue', '', blue],
        ['mixed', 'caption', red],
      ]
      const before = await externalHistory(rt, id, root.path, tracker, expected)
      await rt.dispose()
      rt = createRuntime(options)
      expect(
        await externalHistory(
          rt,
          id,
          root.path,
          new DesktopClientIdTracker(),
          expected,
        ),
      ).toEqual(before)
    } finally {
      release.resolve()
      await rt.dispose()
      if (prior) nativePeers.codex = prior
      else delete nativePeers.codex
      root.cleanup()
    }
  }, 15000)

for (const mode of ['hold', 'idle-race'])
  test(`Pi ${mode} keeps the original Desktop image and receipt through daemon restart`, async () => {
    const root = tempDir('vela-pi-images-')
    const log = join(root.path, 'requests.jsonl')
    writeFileSync(
      join(root.path, 'config.json'),
      JSON.stringify({
        drivers: {
          pi: {
            command: process.execPath,
            args: [
              join(import.meta.dir, '../fixtures/driver-turns.mjs'),
              'pi',
              log,
            ],
          },
        },
      }),
    )
    const options = {
      agentDir: root.path,
      hostEnv: { HOME: root.path },
      registerSignalHandlers: false,
      enableLark: false,
      enableWebhooks: false,
    }
    let daemon = await startDaemonServer(options)
    let rt = await connectRuntime({ ...options, autoStart: false })
    try {
      const { id } = await rt.sessions.create({
        kind: 'work',
        driver: 'pi',
        location: { environment: 'local', cwd: root.path },
      })
      const tracker = new DesktopClientIdTracker(),
        send = sender(rt, id, tracker)
      const started = Promise.withResolvers<void>()
      const unsubscribe = rt.events.subscribeDeltas((e) => {
        if (e.type === 'text_delta' && e.delta === '🌱') started.resolve()
      })
      try {
        await rt.prompt(id, { text: mode })
        await waitForImageTurn(started.promise, `Pi ${mode} first delta`)
      } finally {
        unsubscribe()
      }
      const data = labeledWidePng('P')
      await waitForImageTurn(send('pi', '', data), `Pi ${mode} submission`)
      await waitForImageTurn(rt.waitForIdle(id), `Pi ${mode} idle`)
      const calls = readFileSync(log, 'utf8')
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line).req)
        .filter((req) => ['prompt', 'steer', 'clear_queue'].includes(req?.type))
      expect(calls.map((r) => r.type)).toEqual(
        mode === 'hold'
          ? ['prompt', 'steer']
          : ['prompt', 'steer', 'clear_queue', 'prompt'],
      )
      expect(
        calls.map(
          (req) => req.images?.map((i: { data: string }) => i.data) ?? [],
        ),
      ).toEqual(mode === 'hold' ? [[], [data]] : [[], [data], [], [data]])
      const expected: [string, string, string][] = [['pi', '', data]]
      const before = await externalHistory(rt, id, root.path, tracker, expected)
      await rt.dispose()
      await daemon.close()
      daemon = await startDaemonServer(options)
      rt = await connectRuntime({ ...options, autoStart: false })
      expect(
        await externalHistory(
          rt,
          id,
          root.path,
          new DesktopClientIdTracker(),
          expected,
        ),
      ).toEqual(before)
    } finally {
      await rt.dispose()
      await daemon.close()
      root.cleanup()
    }
  }, 15000)
