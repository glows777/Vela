import { expect, test } from 'bun:test'
import { readdirSync, readFileSync, unlinkSync } from 'node:fs'
import { join } from 'node:path'
import { desktopMessageSearch } from '../../apps/desktop/src/main/message-search.ts'
import {
  DesktopClientIdTracker,
  fetchDesktopMessages,
  submitDesktopMessage,
  toDesktopSession,
} from '../../apps/desktop/src/main/runtime-bridge.ts'
import { publishDesktopRuntimeEvent } from '../../apps/desktop/src/main/runtime-events.ts'
import { localCommitMetadata } from '../../apps/desktop/src/main/runtime-history.ts'
import { handleBranchRequest } from '../../apps/desktop/src/main/session-branching.ts'
import { readUserImage } from '../../apps/desktop/src/main/user-images.ts'
import { mergeSessionMessages } from '../../apps/desktop/src/renderer/store-state.ts'
import type { Message } from '../../apps/desktop/src/shared/bridge.ts'
import {
  connectRuntime,
  startDaemonServer,
} from '../../packages/vela/src/daemon/index.ts'
import { openDatabase } from '../../packages/vela/src/db/sqlite.ts'
import { SessionStore } from '../../packages/vela/src/driver/session/index.ts'
import { createRuntime } from '../../packages/vela/src/runtime-sdk.ts'
import type { VelaRuntime } from '../../packages/vela/src/runtime-sdk-types.ts'
import {
  createFauxModel,
  fauxText,
  fauxToolCall,
} from '../../packages/vela/src/testing/index.ts'
import { waitForImageTurn } from '../support/image-turn.ts'
import { tempDir } from '../support/vela.ts'

const images = ['wide', 'blue'].map((name) =>
  readFileSync(join(import.meta.dir, `../fixtures/images/${name}.png`)),
)
const mimeType = 'image/png'
const name = 'same.png'

async function launch(
  cleanup: AsyncDisposableStack,
  cwd: string,
  remote: boolean,
  defaultModel: ReturnType<typeof createFauxModel>,
) {
  const options = { agentDir: cwd, hostEnv: { HOME: cwd }, defaultModel }
  if (remote) {
    const daemon = await startDaemonServer({
      ...options,
      registerSignalHandlers: false,
      enableLark: false,
      enableWebhooks: false,
    })
    cleanup.defer(() => daemon.close())
  }
  const rt = remote
    ? await connectRuntime({ ...options, autoStart: false })
    : createRuntime(options)
  cleanup.defer(() => rt.dispose())
  await rt.ready()
  return rt
}

async function users(rt: VelaRuntime, sessionId: string) {
  return (await rt.sessions.messages({ sessionId })).messages.filter(
    (m) => m.role === 'user',
  )
}

test('a fork reuses the verified materialized image for repeated slots and rejects a foreign reference', async () => {
  await using cleanup = new AsyncDisposableStack()
  const root = tempDir('vela-fork-files-')
  cleanup.defer(() => root.cleanup())
  const rt = await launch(
    cleanup,
    root.path,
    false,
    createFauxModel({ responses: [fauxText('ok')] }),
  )
  const location = { environment: 'local', cwd: root.path }
  const { id: sessionId } = await rt.sessions.create({ kind: 'work', location })
  const source = await rt.blobs.storeInbound({
    sessionId,
    filename: name,
    mimeType,
    bytes: images[0]!,
  })
  const attachment = { blobId: source.id, name, mimeType }
  await rt.prompt(sessionId, {
    text: 'image',
    attachments: [attachment, { ...attachment, inlineOnly: true }],
  })
  await rt.waitForIdle(sessionId)
  const clone = async () => (await rt.sessions.clone(sessionId)).sessionId!
  const child = await clone()
  const copies = await rt.blobs.list(child)
  expect(copies).toHaveLength(1)
  const [row] = await users(rt, child)
  expect(row!.text).toContain(copies[0]!.storagePath)
  expect(row!.details).toMatchObject({
    attachments: [{ blobId: copies[0]!.id }, { blobId: copies[0]!.id }],
  })
  const other = await rt.sessions.create({ kind: 'work', location })
  const db = openDatabase({ path: join(root.path, 'vela.db') })
  try {
    db.run('UPDATE blobs SET session_id=? WHERE id=?', other.id, source.id)
    const unavailable = await clone()
    expect(await rt.blobs.list(unavailable)).toHaveLength(0)
    expect(
      JSON.stringify((await users(rt, unavailable))[0]!.details),
    ).not.toContain(source.id)
  } finally {
    db.close()
  }
})

for (const remote of [false, true]) {
  const mode = remote ? 'daemon' : 'local'
  test(`${mode} Desktop fork and clone own only the included originals after parent removal`, async () => {
    await using cleanup = new AsyncDisposableStack()
    const root = tempDir('vela-fork-images-')
    cleanup.defer(() => root.cleanup())
    const cwd = root.path
    const model = createFauxModel({ responses: [fauxText('A'), fauxText('B')] })
    const server = cleanup.use(new AsyncDisposableStack())
    const rt = await launch(server, cwd, remote, model)
    const { id: sessionId } = await rt.sessions.create({
      kind: 'work',
      location: { environment: 'local', cwd },
    })
    const tracker = new DesktopClientIdTracker()
    for (const [i, bytes] of images.entries()) {
      await submitDesktopMessage(rt, false, tracker, {
        method: 'submit',
        channel: 'local',
        message: {
          sessionId,
          projectId: null,
          text: i ? '' : 'caption',
          clientMessageId: `send-${i}`,
          attachments: [
            {
              id: `file-${i}`,
              name,
              isImage: true,
              mimeType,
              dataBase64: bytes.toString('base64'),
              size: bytes.length,
            },
          ],
        },
      })
      await rt.waitForIdle(sessionId)
    }
    const parent = await users(rt, sessionId)
    const originals = await rt.blobs.list(sessionId, 'inbound')
    expect(parent).toHaveLength(2)
    expect(originals).toHaveLength(2)
    const branch = await handleBranchRequest(rt, {
      method: 'branchInfo',
      sessionId,
    })
    if (!branch || !('entries' in branch)) throw Error('Missing branch info')
    const point = branch.entries.find((e) => e.id === parent[1]!.id)!
    expect(point.forkPosition).toBe('before')
    const fork = async (before = false) => {
      const preview = await handleBranchRequest(rt, {
        method: 'forkPreview',
        sessionId,
      })
      if (preview && !('worktreeId' in preview)) throw Error('Invalid preview')
      const result = await handleBranchRequest(rt, {
        method: 'branchAction',
        sessionId,
        action: {
          kind: 'fork',
          expectedCheckout: preview,
          ...(before && { entryId: point.id, position: point.forkPosition }),
        },
      })
      if (!result || !('sessionId' in result) || !result.sessionId)
        throw Error('Missing fork')
      return result.sessionId
    }
    const forkId = await fork(true)
    const cloneId = await fork()
    const verify = async (runtime: VelaRuntime, id: string, count: number) => {
      const rows = await users(runtime, id)
      expect(rows.map((row) => row.content)).toEqual(
        parent.slice(0, count).map((row) => row.content),
      )
      const history: Message[] = []
      let cursor: string | undefined
      const seen = new Set<string>()
      do {
        const page = await fetchDesktopMessages(
          runtime,
          { sessionId: id, limit: 1, cursor },
          new Map(),
        )
        history.push(...page.messages.filter((m) => m.role === 'user'))
        cursor = page.nextCursor
        if (cursor) {
          expect(seen.has(cursor)).toBe(false)
          seen.add(cursor)
        }
      } while (cursor)
      expect(history.map((m) => m.id)).toEqual(rows.map((row) => row.id))
      const blobs = await runtime.blobs.list(id, 'inbound')
      for (const [i, row] of rows.entries()) {
        const input = { sessionId: id, messageId: row.id, projectId: null }
        const opened = await desktopMessageSearch(
          runtime,
          { method: 'openMessage', input },
          [cwd],
        )
        if (Array.isArray(opened)) throw Error('Missing opened window')
        expect(opened.messages.find((m) => m.id === row.id)?.images).toEqual(
          history[i]!.images,
        )
        expect(history[i]!.images).toEqual([{ source: 'original', name }])
        const url = await readUserImage(runtime, { ...input, index: 0 }, [cwd])
        expect(
          url === `data:${mimeType};base64,${images[i]!.toString('base64')}`,
        ).toBe(true)
        const copy = blobs.find((b) => b.sha256 === originals[i]!.sha256)!
        expect(copy.sessionId).toBe(id)
        if (id !== sessionId) expect(copy.id).not.toBe(originals[i]!.id)
        expect(row.details).toMatchObject({
          attachments: [{ blobId: copy.id, name, mimeType }],
        })
      }
      expect(blobs).toHaveLength(count)
    }
    await verify(rt, sessionId, 2)
    await verify(rt, forkId, 1)
    await verify(rt, cloneId, 2)
    const db = openDatabase({ path: join(cwd, 'vela.db') })
    try {
      const files = () =>
        readdirSync(join(cwd, 'blobs'), { recursive: true }).sort()
      const before = files()
      const records = () => db.all('SELECT id FROM blobs ORDER BY id')
      const saved = records()
      db.run(
        "CREATE TRIGGER refuse_clone BEFORE INSERT ON sessions WHEN NEW.id='refuse' BEGIN SELECT RAISE(ABORT,'refused clone'); END",
      )
      await expect(
        rt.sessions.clone(sessionId, { sessionId: 'refuse' }),
      ).rejects.toThrow('refused clone')
      expect(records()).toEqual(saved)
      expect(files()).toEqual(before)
    } finally {
      db.close()
    }
    unlinkSync(originals[0]!.storagePath)
    const missingId = await fork()
    expect(await rt.sessions.delete(sessionId)).toBe(true)
    await server.disposeAsync()
    const reopened = await launch(cleanup, cwd, remote, model)
    expect(await reopened.sessions.get(sessionId)).toBeUndefined()
    await verify(reopened, forkId, 1)
    await verify(reopened, cloneId, 2)
    const missing = await users(reopened, missingId)
    expect(missing[0]!.content).toEqual(parent[0]!.content)
    expect(missing[0]!.details).toMatchObject({
      attachments: [{ name, mimeType }],
    })
    expect(JSON.stringify(missing[0]!.details)).not.toContain(originals[0]!.id)
    expect(
      (
        await fetchDesktopMessages(
          reopened,
          { sessionId: missingId },
          new Map(),
        )
      ).messages[0]!.images,
    ).toEqual([{ source: 'original', name }])
    expect(
      await readUserImage(
        reopened,
        { sessionId: missingId, messageId: missing[0]!.id, index: 0 },
        [cwd],
      ),
    ).toBeUndefined()
    expect(await reopened.blobs.list(missingId)).toHaveLength(1)
    const remaining = await readUserImage(
      reopened,
      { sessionId: missingId, messageId: missing[1]!.id, index: 0 },
      [cwd],
    )
    expect(
      remaining === `data:${mimeType};base64,${images[1]!.toString('base64')}`,
    ).toBe(true)
  }, 15000)

  for (const image of [true, false])
    test(`${mode} ${image ? 'image' : 'text'} steer isolates a short ID collision across sessions`, async () => {
      await using cleanup = new AsyncDisposableStack()
      const root = tempDir('vela-steer-collision-')
      cleanup.defer(() => root.cleanup())
      const cwd = root.path
      const model = createFauxModel({
        responses: [
          fauxText('first'),
          fauxToolCall('ls', {}),
          fauxText('done'),
        ],
      })
      const start = Promise.withResolvers<void>(),
        release = Promise.withResolvers<void>()
      const server = cleanup.use(new AsyncDisposableStack())
      const rt = await launch(server, cwd, remote, {
        ...model,
        async doStream(opts) {
          if (model.calls.length === 1) {
            start.resolve()
            await release.promise
          }
          return model.doStream(opts)
        },
      })
      server.defer(() => release.resolve())
      const create = async () =>
        (
          await rt.sessions.create({
            kind: 'work',
            location: { environment: 'local', cwd },
          })
        ).id
      const store = (sessionId: string, index: number) =>
        rt.blobs.storeInbound({
          sessionId,
          filename: name,
          mimeType,
          bytes: images[index]!,
        })
      const parent = await create()
      const wide = await store(parent, 0)
      await rt.prompt(parent, {
        text: 'alpha',
        clientMessageId: 'token-A',
        attachments: [{ blobId: wide.id, name, mimeType, inlineOnly: true }],
      })
      await rt.waitForIdle(parent)
      const copy = (await rt.sessions.clone(parent)).sessionId!
      const messageId = (await users(rt, parent))[0]!.id
      const other = await create()
      const snapshot = () => {
        const db = openDatabase({ path: join(cwd, 'vela.db'), readonly: true })
        try {
          return db.all(
            'SELECT session_id,details_json FROM vela_messages WHERE session_id IN (?,?) AND id=? ORDER BY session_id',
            parent,
            copy,
            messageId,
          )
        } finally {
          db.close()
        }
      }
      const before = snapshot()
      expect(before).toHaveLength(2)
      await rt.prompt(other, { text: 'start' })
      await waitForImageTurn(start.promise, 'held unrelated turn')
      const blue = image ? await store(other, 1) : undefined
      await rt.steer(
        other,
        'beta',
        blue
          ? [{ blobId: blue.id, mimeType, data: images[1]!.toString('base64') }]
          : undefined,
        { clientMessageId: 'token-B' },
      )
      // Only the next synchronous user append gets the parent's legal short ID.
      const append = SessionStore.prototype.appendMessage
      SessionStore.prototype.appendMessage = function (message, extra) {
        if (message.role !== 'user') return append.call(this, message, extra)
        SessionStore.prototype.appendMessage = append
        const uuid = crypto.randomUUID
        crypto.randomUUID = () => `${messageId}-0000-4000-8000-000000000000`
        try {
          return append.call(this, message, extra)
        } finally {
          crypto.randomUUID = uuid
        }
      }
      try {
        release.resolve()
        await rt.waitForIdle(other)
      } finally {
        SessionStore.prototype.appendMessage = append
      }
      const check = async (runtime: VelaRuntime) => {
        expect((await users(runtime, other))[1]!.id).toBe(messageId)
        expect(snapshot()).toEqual(before)
        for (const sessionId of [parent, copy, other]) {
          const [row] = (
            await runtime.sessions.messages({
              sessionId,
              aroundMessageId: messageId,
              limit: 1,
            })
          ).messages
          const beta = sessionId === other
          expect(row!.clientMessageIds).toEqual([beta ? 'token-B' : 'token-A'])
          const url = await readUserImage(
            runtime,
            { sessionId, messageId, index: 0 },
            [cwd],
          )
          if (beta && !blue) {
            expect(row!.details).not.toHaveProperty('attachments')
            expect(url).toBeUndefined()
          } else {
            const [owned] = await runtime.blobs.list(sessionId, 'inbound')
            expect(row!.details).toMatchObject({
              attachments: [{ blobId: owned!.id }],
            })
            expect(
              url ===
                `data:${mimeType};base64,${images[beta ? 1 : 0]!.toString('base64')}`,
            ).toBe(true)
          }
        }
      }
      await check(rt)
      await server.disposeAsync()
      await check(await launch(cleanup, cwd, remote, model))
    }, 15000)

  test(`${mode} live image steers with a reused token keep both committed IDs`, async () => {
    await using cleanup = new AsyncDisposableStack()
    const root = tempDir('vela-image-token-')
    cleanup.defer(() => root.cleanup())
    const model = createFauxModel({
      responses: [fauxToolCall('ls', {}), fauxText('done')],
    })
    const start = Promise.withResolvers<void>(),
      release = Promise.withResolvers<void>()
    const rt = await launch(cleanup, root.path, remote, {
      ...model,
      async doStream(opts) {
        start.resolve()
        await release.promise
        return model.doStream(opts)
      },
    })
    cleanup.defer(() => release.resolve())
    const record = await rt.sessions.create({
      kind: 'work',
      location: { environment: 'local', cwd: root.path },
    })
    const sessionId = record.id
    await rt.prompt(sessionId, { text: 'start' })
    await waitForImageTurn(start.promise, 'first request')
    for (const bytes of images) {
      const blob = await rt.blobs.storeInbound({
        sessionId,
        filename: name,
        mimeType,
        bytes,
      })
      await rt.steer(
        sessionId,
        'same',
        [{ data: bytes.toString('base64'), mimeType, blobId: blob.id }],
        { clientMessageId: 'desk' },
      )
    }
    release.resolve()
    await rt.waitForIdle(sessionId)
    const rows = (await users(rt, sessionId)).slice(1)
    expect(rows.map((r) => r.clientMessageIds)).toEqual([['desk'], ['desk']])
    const session = toDesktopSession(record, {
      channel: 'local',
      chatId: null,
      projectId: null,
      chatKind: 'quick',
    })
    const tracker = new DesktopClientIdTracker()
    let live: Message[] = []
    for (const event of await rt.events.list({ sessionId })) {
      if (
        event.type !== 'message_committed' ||
        !rows.some((r) => r.id === event.messageId)
      )
        continue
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
    }
    expect(live.map((m) => m.id)).toEqual(rows.map((r) => r.id))
    for (const [i, m] of live.entries()) {
      expect(m.images).toEqual([{ source: 'original', name }])
      const url = await readUserImage(
        rt,
        { sessionId, messageId: m.id, index: 0 },
        [root.path],
      )
      expect(
        url === `data:${mimeType};base64,${images[i]!.toString('base64')}`,
      ).toBe(true)
    }
    expect(mergeSessionMessages(live, live)).toEqual(live)
  }, 15000)
}
