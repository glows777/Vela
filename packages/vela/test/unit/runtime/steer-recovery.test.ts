import { afterEach, expect, test } from 'bun:test'
import { cpSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { waitForImageTurn } from '../../../../../test/support/image-turn.ts'
import { openDatabase } from '../../../src/db/sqlite.ts'
import { BlobStore } from '../../../src/runtime/blobs.ts'
import type { ChannelAdapter } from '../../../src/runtime/channels.ts'
import { createRuntime } from '../../../src/runtime-sdk.ts'
import {
  createFauxModel,
  fauxError,
  fauxHang,
  fauxText,
  fauxToolCall,
} from '../../../src/testing/core/index.ts'

const dirs: string[] = []

const origStoreInbound = BlobStore.prototype.storeInbound

const origReadOwnedBytes = BlobStore.prototype.readOwnedBytes

afterEach(() => {
  BlobStore.prototype.storeInbound = origStoreInbound
  BlobStore.prototype.readOwnedBytes = origReadOwnedBytes
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
})

const bluePng = () =>
  readFileSync(
    new URL('../../../../../test/fixtures/images/blue.png', import.meta.url),
  ).toString('base64')

test('Condition C: channel steerInboxEvent reuses its existing inbox row without creating a second row or duplicating inspect().queuedSteering', async () => {
  const agentDir = mkdtempSync(join(tmpdir(), 'vela-s5b-lark-steer-'))
  dirs.push(agentDir)
  let ctxRef: Parameters<ChannelAdapter['start']>[0] | undefined
  let firstCallStarted = false
  const model = createFauxModel({
    responses: [
      () => {
        firstCallStarted = true
        return fauxHang('thinking')
      },
      fauxText('done'),
    ],
  })
  const runtime = createRuntime({
    agentDir,
    defaultModel: 'faux/test',
    providers: {
      faux: {
        models: [{ id: 'test', input: ['text'] }],
        createModel: () => model,
      },
    },
  })
  await runtime.ready()
  await runtime.registerChannel({
    name: 'lark',
    async start(ctx) {
      ctxRef = ctx
    },
    async stop() {},
    async deliver() {
      return { externalMessageId: 'out' }
    },
  })
  try {
    const hub = await runtime.sessions.create({
      kind: 'hub',
      name: 'lark-group',
      location: { environment: 'local', cwd: agentDir },
    })
    await runtime.bindings.upsert({
      sessionId: hub.id,
      channel: 'lark',
      externalId: 'oc_group',
      kind: 'group',
      enabled: true,
      config: { cwd: agentDir },
    })
    const receipt = await ctxRef!.ingestWithReceipt!({
      channel: 'lark',
      dedupeKey: 'lark:om_1',
      externalChatId: 'oc_group',
      kind: 'group',
      messageId: 'om_1',
      senderId: 'ou_1',
      senderName: 'Alice',
      text: 'Initial task',
      mentioned: true,
      timestamp: new Date().toISOString(),
    })
    const sessionId = receipt.sessionId!
    while (!firstCallStarted) await Bun.sleep(5)

    // Ingest a second message with wake=false (like Lark thread/card steer) and steer it via steerInboxEvent
    const steerReceipt = await ctxRef!.ingestWithReceipt!({
      channel: 'lark',
      dedupeKey: 'lark:om_2',
      externalChatId: 'oc_group',
      kind: 'group',
      messageId: 'om_2',
      senderId: 'ou_1',
      senderName: 'Alice',
      text: 'LARK_STEER_ONCE',
      mentioned: true,
      wake: false,
      timestamp: new Date().toISOString(),
    })
    expect(steerReceipt.inboxEventId).toBeDefined()
    const steered = await ctxRef!.steerInboxEvent!(
      sessionId,
      steerReceipt.inboxEventId!,
      'LARK_STEER_ONCE',
    )
    expect(steered).toBe(true)

    const db = openDatabase({ path: join(agentDir, 'vela.db'), readonly: true })
    try {
      const rows = db.all<{ id: string; source: string; status: string }>(
        `SELECT id, source, status FROM inbox_events WHERE session_id = ? AND payload_json LIKE '%LARK_STEER_ONCE%'`,
        sessionId,
      )
      expect(rows).toHaveLength(1)
      expect(rows[0]!.id).toBe(steerReceipt.inboxEventId!)
      expect(rows[0]!.source).toBe('channel')
      expect(rows[0]!.status).toBe('pending')
    } finally {
      db.close()
    }

    const snap = await runtime.sessions.inspect(sessionId)
    expect(snap.queuedSteering).toEqual(['LARK_STEER_ONCE'])
    ctxRef!.discardInboxEvent!(steerReceipt.inboxEventId!)
    expect((await runtime.sessions.inspect(sessionId)).queuedSteering).toEqual(
      [],
    )
    await runtime.stop(sessionId)
    await runtime.waitForIdle(sessionId)
  } finally {
    await runtime.dispose()
  }
})

test('P1: live-owned steers are ignored by runtime.recover() and stay paused after stop()', async () => {
  const agentDir = mkdtempSync(join(tmpdir(), 'vela-s5b-live-recover-'))
  dirs.push(agentDir)
  let firstCallStarted = false
  const model = createFauxModel({
    responses: [
      () => {
        firstCallStarted = true
        return fauxHang('thinking')
      },
      fauxText('unexpected second run'),
    ],
  })
  const runtime = createRuntime({
    agentDir,
    defaultModel: 'faux/test',
    providers: {
      faux: {
        models: [{ id: 'test', input: ['text'] }],
        createModel: () => model,
      },
    },
  })
  await runtime.ready()
  try {
    const session = await runtime.sessions.create({
      id: 'live-rec',
      location: { environment: 'local', cwd: agentDir },
    })
    await runtime.prompt(session.id, { text: 'Hold' })
    while (!firstCallStarted) await Bun.sleep(5)

    await runtime.steer(session.id, 'LIVE_STEER_KEEP_PAUSED')
    await runtime.recover()
    await runtime.stop(session.id)
    await runtime.waitForIdle(session.id)

    expect(model.calls).toHaveLength(1)
    expect((await runtime.sessions.inspect(session.id)).queuedSteering).toEqual(
      ['LIVE_STEER_KEEP_PAUSED'],
    )
  } finally {
    await runtime.dispose()
  }
})

test('P1/P2: image steer arriving while flush awaits an earlier blob write falls back cleanly and runs', async () => {
  const agentDir = mkdtempSync(join(tmpdir(), 'vela-s5b-flush-race-'))
  dirs.push(agentDir)
  let releaseFirstBlob!: () => void
  let releaseSecondBlob!: () => void
  let firstBlobStarted = false
  let secondBlobStarted = false
  let storeCalls = 0
  BlobStore.prototype.storeInbound = async function (opts) {
    storeCalls++
    if (storeCalls === 1) {
      firstBlobStarted = true
      await new Promise<void>((resolve) => {
        releaseFirstBlob = resolve
      })
    } else if (storeCalls === 2) {
      secondBlobStarted = true
      await new Promise<void>((resolve) => {
        releaseSecondBlob = resolve
      })
    }
    return await origStoreInbound.call(this, opts)
  }

  let allowFirstError!: () => void
  let firstRequestArrived = false
  let agentEnded = false
  const innerModel = createFauxModel({
    responses: [
      fauxError('400 Fail turn'),
      fauxText('Handled 1'),
      fauxText('Handled 2'),
    ],
  })
  const model: typeof innerModel = {
    ...innerModel,
    async doStream(opts) {
      if (!firstRequestArrived) {
        firstRequestArrived = true
        await new Promise<void>((resolve) => {
          allowFirstError = resolve
        })
      }
      return innerModel.doStream(opts)
    },
  }
  const runtime = createRuntime({
    agentDir,
    defaultModel: 'faux/test',
    extensions: [
      (api) => {
        api.on('agent_end', () => {
          agentEnded = true
        })
      },
    ],
    providers: {
      faux: {
        models: [{ id: 'test', input: ['text', 'image'] }],
        createModel: () => model,
      },
    },
  })
  let runFinishedCount = 0
  runtime.events.subscribe((ev) => {
    if (ev.type === 'run_finished') runFinishedCount++
  })
  await runtime.ready()
  try {
    const session = await runtime.sessions.create({
      id: 'flush-race',
      location: { environment: 'local', cwd: agentDir },
    })
    await runtime.prompt(session.id, { text: 'Initial' })
    while (!firstRequestArrived) await Bun.sleep(5)

    const img = { data: bluePng(), mimeType: 'image/png' }
    const s1 = runtime.steer(session.id, 'FIRST_IMG', [img])
    while (!firstBlobStarted) await Bun.sleep(5)

    // Unconfirmed image steer must not leak base64 into inspect().queuedSteering
    expect((await runtime.sessions.inspect(session.id)).queuedSteering).toEqual(
      [],
    )

    // Let the first turn fail so flushSessionSteering closes admission and awaits s1
    allowFirstError()
    while (!agentEnded) await Bun.sleep(1)
    await Bun.sleep(5)

    // Hold s2's blob write open until AFTER the first run finishes completely
    const s2 = runtime.steer(session.id, 'SECOND_IMG', [img])
    while (!secondBlobStarted) await Bun.sleep(1)
    releaseFirstBlob()
    while (runFinishedCount < 1) await Bun.sleep(1)
    releaseSecondBlob()

    await Promise.all([s1, s2])
    await runtime.waitForIdle(session.id)

    const laterPrompts = JSON.stringify(
      model.calls.slice(1).map((c) => c.prompt),
    )
    expect(laterPrompts).toContain('FIRST_IMG')
    expect(laterPrompts).toContain('SECOND_IMG')
  } finally {
    await runtime.dispose()
  }
})

test('P1: concurrent steer arriving while Stop drains an image write stays paused and does not start a turn', async () => {
  const agentDir = mkdtempSync(join(tmpdir(), 'vela-s5b-stop-drain-'))
  dirs.push(agentDir)
  let releaseFirstBlob!: () => void
  let firstBlobStarted = false
  BlobStore.prototype.storeInbound = async function (opts) {
    firstBlobStarted = true
    await new Promise<void>((resolve) => {
      releaseFirstBlob = resolve
    })
    return await origStoreInbound.call(this, opts)
  }

  let firstRequestArrived = false
  let agentEnded = false
  const innerModel = createFauxModel({
    responses: [fauxHang('thinking'), fauxText('should not run after stop')],
  })
  const model: typeof innerModel = {
    ...innerModel,
    async doStream(opts) {
      firstRequestArrived = true
      return innerModel.doStream(opts)
    },
  }
  const runtime = createRuntime({
    agentDir,
    defaultModel: 'faux/test',
    extensions: [
      (api) => {
        api.on('agent_end', () => {
          agentEnded = true
        })
      },
    ],
    providers: {
      faux: {
        models: [{ id: 'test', input: ['text', 'image'] }],
        createModel: () => model,
      },
    },
  })
  await runtime.ready()
  try {
    const session = await runtime.sessions.create({
      id: 'stop-drain',
      location: { environment: 'local', cwd: agentDir },
    })
    await runtime.prompt(session.id, { text: 'Initial' })
    while (!firstRequestArrived) await Bun.sleep(5)

    const img = { data: bluePng(), mimeType: 'image/png' }
    const s1 = runtime.steer(session.id, 'IMG_BEFORE_STOP', [img])
    while (!firstBlobStarted) await Bun.sleep(5)

    const stopPromise = runtime.stop(session.id)
    while (!agentEnded) await Bun.sleep(1)
    await Bun.sleep(5)

    const s2 = runtime.steer(session.id, 'TEXT_DURING_STOP')
    releaseFirstBlob()
    await Promise.all([stopPromise, s1, s2])
    await runtime.waitForIdle(session.id)

    expect(model.calls).toHaveLength(1)
    expect((await runtime.sessions.inspect(session.id)).queuedSteering).toEqual(
      ['IMG_BEFORE_STOP', 'TEXT_DURING_STOP'],
    )
  } finally {
    await runtime.dispose()
  }
})

test('image-only steers retain their own originals across a late blob write and restart', async () => {
  const agentDir = mkdtempSync(join(tmpdir(), 'vela-steer-originals-'))
  dirs.push(agentDir)
  const sessionId = 'originals'
  const mimeType = 'image/png'
  const red =
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC'
  const blue =
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGNgYPgPAAEDAQAIicLsAAAAAElFTkSuQmCC'
  const release = Promise.withResolvers<void>()
  const consumed = Promise.withResolvers<void>()
  const ids: string[] = []
  BlobStore.prototype.storeInbound = async function (input) {
    const index = ids.length
    ids.push('')
    if (index === 1) await release.promise
    const blob = await origStoreInbound.call(this, input)
    ids[index] = blob.id
    return blob
  }
  const inner = createFauxModel({
    responses: [fauxToolCall('ls', {}), fauxText('Done')],
  })
  let first: Promise<void> | undefined
  const model: typeof inner = {
    ...inner,
    async doStream(opts) {
      if (!first) {
        first = runtime.steer(sessionId, '', [{ data: red, mimeType }])
        await runtime.steer(sessionId, '', [{ data: blue, mimeType }])
      } else consumed.resolve()
      return inner.doStream(opts)
    },
  }
  const start = () =>
    createRuntime({
      agentDir,
      defaultModel: 'faux/test',
      providers: {
        faux: {
          models: [{ id: 'test', input: ['text', 'image'] }],
          createModel: () => model,
        },
      },
    })
  let runtime = start()
  await runtime.ready()
  const users = async () =>
    (await runtime.sessions.messages({ sessionId })).messages.filter(
      (row) => row.role === 'user',
    )
  try {
    await runtime.sessions.create({
      id: sessionId,
      location: { environment: 'local', cwd: agentDir },
    })
    const original = readFileSync(
      new URL('../../../../../test/fixtures/images/wide.png', import.meta.url),
    )
    const mixed = await runtime.blobs.storeInbound({
      sessionId,
      filename: 'wide.png',
      mimeType,
      bytes: original,
    })
    await runtime.prompt(sessionId, {
      text: 'mixed',
      attachments: [
        { blobId: mixed.id, name: mixed.filename, mimeType, inlineOnly: true },
      ],
    })
    await waitForImageTurn(consumed.promise, 'both image steers to be consumed')
    const live = await users()
    expect(live.map((row) => row.text)).toEqual(['mixed', '', ''])
    expect(ids[1]).toBe('')
    expect(ids[2]).toBeTruthy()
    release.resolve()
    await first
    await runtime.waitForIdle(sessionId)
    expect(inner.calls).toHaveLength(2)
    const committed = await users()
    const receipts = (await runtime.events.list({ sessionId })).flatMap((e) =>
      e.type === 'message_committed' && e.message.role === 'user' ? [e] : [],
    )
    expect(receipts.map((e) => e.messageId)).toEqual(live.map((row) => row.id))
    expect(receipts.map((e) => e.details)).toEqual([
      undefined,
      undefined,
      undefined,
    ])
    await runtime.dispose()
    runtime = start()
    await runtime.ready()
    const reopened = await users()
    expect(reopened).toEqual(committed)
    expect(reopened.map((row) => row.id)).toEqual(live.map((row) => row.id))
    const refs = reopened.map((row) =>
      (
        row.details as { attachments?: { blobId: string }[] } | undefined
      )?.attachments?.map((a) => a.blobId),
    )
    expect(refs).toEqual(ids.map((id) => [id]))
    const db = openDatabase({ path: join(agentDir, 'vela.db'), readonly: true })
    try {
      const steers = db.all<{ status: string; payload_json: string }>(
        `SELECT status, payload_json FROM inbox_events
         WHERE session_id = ? AND json_extract(payload_json, '$.steer') = 1`,
        sessionId,
      )
      expect(steers).toHaveLength(2)
      for (const steer of steers) {
        expect(steer.status).toBe('done')
        expect(JSON.parse(steer.payload_json).imagesPending).toBeUndefined()
      }
    } finally {
      db.close()
    }
    expect(live.map((row) => row.details)).toEqual(
      reopened.map((row) => row.details),
    )
    expect(JSON.stringify(reopened[0]!.content)).not.toContain(
      original.toString('base64'),
    )
    const bytes = await Promise.all(
      ids.map(async (id) =>
        Buffer.from(await runtime.blobs.read(id)).toString('base64'),
      ),
    )
    expect(bytes).toEqual([original.toString('base64'), red, blue])
  } finally {
    release.resolve()
    await runtime.dispose()
  }
}, 15000)

test('P1: blob write failure after step already consumed the image steer does not reject steer()', async () => {
  const agentDir = mkdtempSync(join(tmpdir(), 'vela-s5b-late-blob-fail-'))
  dirs.push(agentDir)
  let releaseBlobFail!: () => void
  let blobStarted = false
  BlobStore.prototype.storeInbound = async () => {
    blobStarted = true
    await new Promise<void>((resolve) => {
      releaseBlobFail = resolve
    })
    throw new Error('disk full')
  }

  const probe = { sawImage: false }
  const runtimeRef: { rt?: ReturnType<typeof createRuntime> } = {}
  const model = createFauxModel({
    responses: [
      () => {
        void steerDuringStep()
        return fauxToolCall('ls', {})
      },
      (req) => {
        probe.sawImage = JSON.stringify(req.prompt).includes(
          'CONSUMED_IMG_STEER',
        )
        return fauxText('Done')
      },
    ],
  })
  let steerPromise!: Promise<void>
  function steerDuringStep() {
    steerPromise = runtimeRef.rt!.steer('late-fail', 'CONSUMED_IMG_STEER', [
      { data: bluePng(), mimeType: 'image/png' },
    ])
  }
  const runtime = createRuntime({
    agentDir,
    defaultModel: 'faux/test',
    providers: {
      faux: {
        models: [{ id: 'test', input: ['text', 'image'] }],
        createModel: () => model,
      },
    },
  })
  runtimeRef.rt = runtime
  await runtime.ready()
  try {
    await runtime.sessions.create({
      id: 'late-fail',
      location: { environment: 'local', cwd: agentDir },
    })
    await runtime.prompt('late-fail', { text: 'Go' })
    while (!blobStarted || !probe.sawImage) await Bun.sleep(5)
    expect(probe.sawImage).toBe(true)

    releaseBlobFail()
    await expect(steerPromise).resolves.toBeUndefined()
    await runtime.waitForIdle('late-fail')
  } finally {
    await runtime.dispose()
  }
})

test('P2: crash after saveEffectiveHookInput before user message commit restores transformed text and image on resume', async () => {
  const agentDir1 = mkdtempSync(join(tmpdir(), 'vela-s5b-hook-crash1-'))
  const agentDir2 = mkdtempSync(join(tmpdir(), 'vela-s5b-hook-crash2-'))
  dirs.push(agentDir1, agentDir2)

  let readStarted = false
  let releaseRead!: () => void
  const readStall = new Promise<void>((resolve) => {
    releaseRead = resolve
  })
  BlobStore.prototype.readOwnedBytes = async () => {
    readStarted = true
    await readStall
    throw new Error('simulated crash abort')
  }

  let hookCalls1 = 0
  const model1 = createFauxModel({
    responses: [fauxText('should not run in runtime1')],
  })
  const runtime1 = createRuntime({
    agentDir: agentDir1,
    defaultModel: 'faux/test',
    extensions: [
      (api) => {
        api.on('input', (ev) => {
          hookCalls1 += 1
          return {
            action: 'transform',
            text: ev.text.replace('RAW_HOOK_INPUT', 'TRANSFORMED_HOOK_INPUT'),
          }
        })
      },
    ],
    providers: {
      faux: {
        models: [{ id: 'test', input: ['text', 'image'] }],
        createModel: () => model1,
      },
    },
  })
  await runtime1.ready()
  try {
    const session = await runtime1.sessions.create({
      id: 'hook-crash-before-msg',
      location: { environment: 'local', cwd: agentDir1 },
    })
    const pngBytes = readFileSync(
      new URL('../../../../../test/fixtures/images/blue.png', import.meta.url),
    )
    const blob = await runtime1.blobs.storeInbound({
      sessionId: session.id,
      filename: 'blue.png',
      mimeType: 'image/png',
      bytes: pngBytes,
    })
    await runtime1.prompt(session.id, {
      text: 'RAW_HOOK_INPUT',
      attachments: [
        {
          blobId: blob.id,
          name: 'blue.png',
          mimeType: 'image/png',
          inlineOnly: true,
        },
      ],
    })
    while (!readStarted) await Bun.sleep(5)

    // Snapshot the live SQLite DB and blobs right before user message commit (without waiting for dispose cleanup).
    const liveDb = openDatabase({ path: join(agentDir1, 'vela.db') })
    try {
      liveDb.run(
        `VACUUM INTO '${join(agentDir2, 'vela.db').replace(/'/g, "''")}'`,
      )
    } finally {
      liveDb.close()
    }
    cpSync(join(agentDir1, 'blobs'), join(agentDir2, 'blobs'), {
      recursive: true,
    })

    const snapDb = openDatabase({
      path: join(agentDir2, 'vela.db'),
      readonly: true,
    })
    try {
      const userRows = snapDb.all<{ id: string }>(
        `SELECT id FROM vela_messages WHERE session_id = ? AND kind = 'message' AND role = 'user'`,
        session.id,
      )
      expect(userRows).toHaveLength(0)
      const metaRows = snapDb.all<{ key: string; value_json: string }>(
        `SELECT key, value_json FROM kv_meta WHERE key LIKE 'run_input_meta:%'`,
      )
      expect(metaRows).toHaveLength(1)
      expect(metaRows[0]!.value_json).toContain('TRANSFORMED_HOOK_INPUT')
    } finally {
      snapDb.close()
    }
    expect(hookCalls1).toBe(1)
    expect(model1.calls).toHaveLength(0)
  } finally {
    releaseRead()
    await runtime1.dispose()
  }

  BlobStore.prototype.readOwnedBytes = origReadOwnedBytes

  const hookInputsSeen2: string[] = []
  const model2 = createFauxModel({
    responses: [fauxText('Resumed first reply'), fauxText('Follow-up reply')],
  })
  const runtime2 = createRuntime({
    agentDir: agentDir2,
    defaultModel: 'faux/test',
    extensions: [
      (api) => {
        api.on('input', (ev) => {
          hookInputsSeen2.push(ev.text)
          return { action: 'transform', text: ev.text }
        })
      },
    ],
    providers: {
      faux: {
        models: [{ id: 'test', input: ['text', 'image'] }],
        createModel: () => model2,
      },
    },
  })
  await runtime2.ready()
  try {
    // Trigger normal SDK resume via prompt() without calling recover().
    await runtime2.prompt('hook-crash-before-msg', {
      text: 'WAKE_AFTER_CRASH',
    })
    await runtime2.waitForIdle('hook-crash-before-msg')

    expect(hookInputsSeen2).toEqual(['WAKE_AFTER_CRASH'])
    expect(model2.calls).toHaveLength(2)
    const firstReqJson = JSON.stringify(model2.calls[0]!.prompt)
    expect(firstReqJson).toContain('TRANSFORMED_HOOK_INPUT')
    expect(firstReqJson).toContain('"type":"file"')

    const finalDb = openDatabase({
      path: join(agentDir2, 'vela.db'),
      readonly: true,
    })
    try {
      const userRows = finalDb.all<{ content_json: string }>(
        `SELECT content_json FROM vela_messages WHERE session_id = 'hook-crash-before-msg' AND kind = 'message' AND role = 'user' ORDER BY seq`,
      )
      expect(
        userRows.some((r) => r.content_json.includes('TRANSFORMED_HOOK_INPUT')),
      ).toBe(true)
    } finally {
      finalDb.close()
    }
  } finally {
    await runtime2.dispose()
  }
})
