import { expect, test } from 'bun:test'
import { once } from 'node:events'
import { writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { join } from 'node:path'
import {
  initialSnapshot,
  submitLocalFlow,
} from '../../apps/desktop/src/renderer/store-state.ts'
import type { Message } from '../../apps/desktop/src/shared/bridge.ts'
import {
  connectRuntime,
  startDaemonServer,
} from '../../packages/vela/src/daemon/index.ts'
import {
  ensurePrivateSocketDir,
  resolveDaemonPaths,
} from '../../packages/vela/src/daemon/paths.ts'
import {
  createNdjsonParser,
  DAEMON_PROTOCOL_VERSION,
  encodeWireLine,
} from '../../packages/vela/src/daemon/protocol.ts'
import { openDatabase } from '../../packages/vela/src/db/sqlite.ts'
import { createRuntime } from '../../packages/vela/src/runtime-sdk.ts'
import {
  createFauxModel,
  fauxText,
  fauxToolCall,
} from '../../packages/vela/src/testing/index.ts'
import { waitForImageTurn } from '../support/image-turn.ts'
import { tempDir } from '../support/vela.ts'

const data =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC'
const mimeType = 'image/png'
const bytes = Buffer.from(data, 'base64')
for (const remote of [false, true])
  test(`${remote ? 'daemon' : 'local'} rejects the entire invalid steer before admission and accepts legacy bytes`, async () => {
    const root = tempDir('vela-steer-input-')
    const started = Promise.withResolvers<void>(),
      release = Promise.withResolvers<void>()
    const model = createFauxModel({
      responses: [fauxToolCall('ls', {}), fauxText('ok')],
    })
    let calls = 0
    const options = {
      agentDir: root.path,
      hostEnv: { HOME: root.path },
      defaultModel: {
        ...model,
        async doStream(opts: Parameters<typeof model.doStream>[0]) {
          calls++
          started.resolve()
          await release.promise
          return model.doStream(opts)
        },
      },
    }
    const daemon = remote
      ? await startDaemonServer({
          ...options,
          registerSignalHandlers: false,
          enableLark: false,
          enableWebhooks: false,
        })
      : undefined
    const rt = daemon
      ? await connectRuntime({ ...options, autoStart: false })
      : createRuntime(options)
    const db = openDatabase({ path: join(root.path, 'vela.db') })
    try {
      const location = { environment: 'local', cwd: root.path }
      const { id } = await rt.sessions.create({ location })
      const other = await rt.sessions.create({ location })
      const store = async (
        filename: string,
        sessionId = id,
        messageId?: string,
      ) =>
        (
          await rt.blobs.storeInbound({
            sessionId,
            filename,
            mimeType,
            bytes,
            messageId,
          })
        ).id
      const first = { data, mimeType, blobId: await store('first.png') }
      const second = { data, mimeType, blobId: await store('second.png') }
      const outgoing = await store('out.png')
      db.run("UPDATE blobs SET direction='outbound' WHERE id=?", outgoing)
      await rt.prompt(id, { text: 'begin' })
      await waitForImageTurn(started.promise, 'first built-in request')
      const bound = await store(
        'bound.png',
        id,
        (await rt.sessions.messages({ sessionId: id })).messages[0]!.id,
      )
      const list = () =>
        db.all<{ payload: string; status: string }>(
          'SELECT payload_json AS payload,status FROM inbox_events WHERE session_id=? ORDER BY rowid',
          id,
        )
      const before = list()
      const blobs = await rt.blobs.list(id)
      for (const bad of [
        { data, mimeType },
        { ...second, blobId: '' },
        { ...second, blobId: 'missing' },
        { ...second, blobId: await store('other.png', other.id) },
        { ...second, blobId: bound },
        { ...second, blobId: outgoing },
        { ...second, mimeType: 'image/jpeg' },
        { ...second, data: 'AQID' },
        { ...second, data: `${data}!` },
      ])
        await expect(rt.steer(id, 'bad', [first, bad])).rejects.toThrow(
          /image|blobId/,
        )
      for (const clientMessageId of ['', 'x'.repeat(201)])
        await expect(
          rt.steer(id, 'bad', [first], { clientMessageId }),
        ).rejects.toThrow('clientMessageId')
      expect(list()).toEqual(before)
      expect(await rt.blobs.list(id)).toEqual(blobs)
      expect(calls).toBe(1)
      await rt.steer(id, 'same', [second, first], { clientMessageId: 'both' })
      await rt.steer(id, 'legacy', [{ data, mimeType }])
      release.resolve()
      await rt.waitForIdle(id)
      const rows = list().slice(before.length)
      expect(rows.map((r) => r.status)).toEqual(['done', 'done'])
      expect(JSON.parse(rows[0]!.payload)).toMatchObject({
        clientMessageId: 'both',
        attachments: [
          { blobId: second.blobId, name: 'second.png' },
          { blobId: first.blobId, name: 'first.png' },
        ],
      })
      const users = (
        await rt.sessions.messages({ sessionId: id })
      ).messages.filter((m) => m.role === 'user')
      expect(users.map((m) => m.text)).toEqual(['begin', 'same', 'legacy'])
      expect(users[1]).toMatchObject({
        clientMessageIds: ['both'],
        details: {
          attachments: [
            { blobId: second.blobId, name: 'second.png' },
            { blobId: first.blobId, name: 'first.png' },
          ],
        },
      })
      expect(await rt.blobs.list(id)).toHaveLength(blobs.length + 1)
      expect(calls).toBe(2)
    } finally {
      release.resolve()
      db.close()
      await rt.dispose()
      await daemon?.close()
      root.cleanup()
    }
  }, 15000)

for (const disconnect of [false, true])
  test(`same-protocol daemon ${disconnect ? 'disconnect' : 'unknown method'} never replays an image steer`, async () => {
    const root = tempDir('vela-old-steer-')
    const { agentDir, socketPath } = resolveDaemonPaths(root.path)
    const hello = {
      agentDir,
      socketPath,
      appVersion: '0.12.0',
      protocolVersion: DAEMON_PROTOCOL_VERSION,
      pid: process.pid,
      instanceId: crypto.randomUUID(),
      startedAt: new Date().toISOString(),
    }
    writeFileSync(join(agentDir, 'daemon.owner'), JSON.stringify(hello))
    ensurePrivateSocketDir(socketPath)
    const calls: string[] = []
    const server = createServer((socket) =>
      socket.on(
        'data',
        createNdjsonParser((req) => {
          if (req.type !== 'req') return
          const { method, id } = req
          if (method === 'daemon.hello')
            return void socket.write(
              encodeWireLine({ type: 'res', id, ok: true, result: hello }),
            )
          calls.push(method)
          if (method === 'runtime.steer')
            return void socket.write(
              encodeWireLine({ type: 'res', id, ok: true, result: undefined }),
            )
          if (disconnect) socket.destroy()
          else
            socket.write(
              encodeWireLine({
                type: 'res',
                id,
                ok: false,
                error: { message: `Unknown daemon RPC method: ${method}` },
              }),
            )
        }),
      ),
    )
    server.listen(socketPath)
    await once(server, 'listening')
    try {
      const rt = await connectRuntime({
        agentDir,
        socketPath,
        autoStart: false,
        hostEnv: { HOME: agentDir },
      })
      try {
        await rt.steer('s', 'legacy', [{ data, mimeType }])
        let messages: Message[] = []
        let notice = '',
          unknown = false
        const outcome = await submitLocalFlow({
          sessionId: 's',
          projectId: null,
          text: 'caption',
          attachments: [
            {
              id: 'one',
              name: 'same.png',
              isImage: true,
              mimeType,
              dataBase64: data,
              size: bytes.length,
            },
          ],
          getSnapshot: () => ({
            ...initialSnapshot,
            messages: { s: messages },
          }),
          mergeMessages: (_, rows) => {
            messages = rows
          },
          publish: (patch) => {
            messages = patch.messages!.s!
          },
          onUnknown: () => {
            unknown = true
          },
          formatError: String,
          report: (text) => {
            notice = text
          },
          submit: async () => {
            await rt.steer(
              's',
              'caption',
              [{ data, mimeType, blobId: 'original' }],
              { clientMessageId: 'desk-42' },
            )
            return { outcome: 'posted' }
          },
        })
        expect(outcome).toBe(disconnect ? 'unknown' : 'rejected')
        expect(unknown).toBe(disconnect)
        expect(messages).toHaveLength(disconnect ? 1 : 0)
        expect(notice).toContain(
          disconnect
            ? 'Disconnected'
            : 'Update and restart the Vela background service',
        )
        expect(calls).toEqual(['runtime.steer', 'runtime.steerWithReferences'])
      } finally {
        await rt.dispose()
      }
    } finally {
      await new Promise<void>((resolve, reject) =>
        server.close((err) => (err ? reject(err) : resolve())),
      )
      root.cleanup()
    }
  })
