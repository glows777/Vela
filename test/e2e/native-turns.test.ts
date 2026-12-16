import { expect, spyOn, test } from 'bun:test'
import { once } from 'node:events'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fetchActiveToolFinishes } from '../../apps/desktop/src/main/runtime-session-history.ts'
import { createSessionStreamDispatcher } from '../../apps/desktop/src/main/runtime-stream-dispatcher.ts'
import { applyStreamEvent } from '../../apps/desktop/src/renderer/session/stream-state.ts'
import { openDatabase } from '../../packages/vela/src/db/sqlite.ts'
import { items } from '../../packages/vela/src/driver/external/codex/items.ts'
import {
  nativePeers,
  processScope,
} from '../../packages/vela/src/driver/external/peers.ts'
import type {
  ExternalPeer,
  ExternalPrompt,
  NativeEvents,
  NativeOpen,
  NativeResult,
} from '../../packages/vela/src/driver/external/transport.ts'
import type { ChannelAdapterContext } from '../../packages/vela/src/runtime/channels.ts'
import { enrichChannelHistoryPage } from '../../packages/vela/src/runtime/messages.ts'
import { createRuntime } from '../../packages/vela/src/runtime-sdk.ts'
import { tempDir } from '../../packages/vela/src/testing/core/test-vela.ts'
import { waitForImageTurn } from '../support/image-turn.ts'

function answer(inputs: ExternalPrompt[], replyText: string): NativeResult {
  return {
    status: 'completed',
    resultId: crypto.randomUUID(),
    inputIds: inputs.map((i) => i.id),
    replyText,
    report: {
      model: 'fixture',
      cost: { amount: 0.01, currency: 'USD' },
      usage: {
        inputTokens: 11,
        cachedReadTokens: 3,
        cachedWriteTokens: 2,
        outputTokens: 4,
        totalTokens: 20,
      },
    },
  }
}

async function fixture(open: (options: NativeOpen) => Partial<ExternalPeer>) {
  const dir = tempDir('vela-native-')
  const original = nativePeers.codex
  const opens: NativeOpen[] = []
  const sends: ExternalPrompt[] = []
  const steers: ExternalPrompt[] = []
  const db = openDatabase({ path: join(dir.path, 'vela.db') })
  writeFileSync(
    join(dir.path, 'config.json'),
    JSON.stringify({ drivers: { codex: { command: process.execPath } } }),
  )
  nativePeers.codex = {
    async probe() {
      return {
        models: [{ id: 'fixture', name: 'Fixture' }],
        thinkingLevels: [],
      }
    },
    async open(options) {
      opens.push(options)
      const peer = open(options)
      return {
        id: options.previous ?? 'parent',
        async cancel() {},
        async set() {},
        ...peer,
        async prompt(input, delta, tool, events) {
          sends.push(input)
          return (
            peer.prompt?.(input, delta, tool, events) ?? answer([input], 'next')
          )
        },
        async steer(input) {
          steers.push(input)
          return peer.steer?.(input) ?? true
        },
      }
    },
  }
  const start = () =>
    createRuntime({ agentDir: dir.path, db, hostEnv: { HOME: dir.path } })
  let rt = start()
  const project = await rt.projects.create({
    name: 'Native',
    cwd: dir.path,
    defaultDriver: 'codex',
  })
  const id = project.hubSessionId!
  return {
    id,
    project,
    db,
    sends,
    steers,
    opens,
    dir: dir.path,
    get rt() {
      return rt
    },
    async restart() {
      await rt.dispose()
      rt = start()
    },
    async messages() {
      return (await rt.sessions.messages({ sessionId: id })).messages
    },
    async finishes() {
      return (await rt.events.list({ sessionId: id })).filter(
        (e) => e.type === 'run_finished',
      )
    },
    async send(text: string, sessionId = id) {
      await rt.prompt(sessionId, { text })
      await rt.waitForIdle(sessionId)
    },
    async [Symbol.asyncDispose]() {
      if (original) nativePeers.codex = original
      else delete nativePeers.codex
      await rt.dispose()
      db.close()
      dir.cleanup()
    },
  }
}

test('Codex rehydrates command progress and ordered images after a follow-up and retains them across restart', async () => {
  const data =
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='
  const started = Promise.withResolvers<ReturnType<typeof items>>()
  const finish = Promise.withResolvers<NativeResult>()
  await using f = await fixture(() => ({
    async prompt(_input, delta, tool, events) {
      started.resolve(items(delta, tool, events))
      return finish.promise
    },
    async cancel() {
      finish.resolve({ status: 'stopped' })
    },
  }))
  const { id, rt } = f
  await rt.prompt(id, { text: 'Generate an image' })
  const turn = await waitForImageTurn(started.promise, 'the Codex turn')
  const session = await rt.sessions.get(id)
  const runId = (await rt.sessions.status(id)).activeRunId
  if (!session || !runId) throw Error('Expected an active Codex session')
  const complete = (item: Record<string, unknown>) =>
    turn.observe({ method: 'item/completed', params: { item } })
  const command = { type: 'commandExecution', id: 'command', command: 'ls' }
  const commandOutput = (delta: string) =>
    turn.observe({
      method: 'item/commandExecution/outputDelta',
      params: { itemId: command.id, delta },
    })

  complete({ type: 'agentMessage', id: 'before', text: 'Before image' })
  turn.observe({ method: 'item/started', params: { item: command } })
  commandOutput('begin\n')
  {
    const imagesFinished = Promise.withResolvers<void>()
    using _subscription = {
      [Symbol.dispose]: rt.events.subscribe((event) => {
        if (
          event.type === 'tool_finished' &&
          event.runId === runId &&
          event.toolCallId === 'file'
        )
          imagesFinished.resolve()
      }),
    }
    complete({
      type: 'imageGeneration',
      id: 'inline',
      status: 'completed',
      result: data,
    })
    complete({
      type: 'imageGeneration',
      id: 'file',
      status: 'completed',
      fileId: 'file-123',
      savedPath: '/untrusted.png',
    })
    await waitForImageTurn(imagesFinished.promise, 'both image results')
  }
  await rt.prompt(id, { text: 'Follow-up', steerRunId: runId })
  expect(f.steers.map((input) => input.text)).toEqual(['Follow-up'])
  commandOutput('{"phase":1}\n')
  complete({ type: 'agentMessage', id: 'after', text: 'After image' })

  let state: ReturnType<typeof applyStreamEvent> = {
    streams: {},
    messages: {},
    finishedRuns: {},
  }
  const dispatcher = createSessionStreamDispatcher({
    isActive: () => true,
    resolveChannel: async () => 'local',
    isLarkAuthorized: async () => false,
    publish(event) {
      if (event.type === 'stream')
        state = applyStreamEvent({
          ...state,
          channel: event.channel,
          driver: 'codex',
          event: event.value,
        })
    },
  })
  try {
    await dispatcher.hydrateSession(
      id,
      runId,
      () => rt.events.bufferedDeltas(id),
      undefined,
      () => fetchActiveToolFinishes(rt, session, runId),
    )
  } finally {
    dispatcher.dispose()
  }
  const live = state.streams[id]
  expect(live?.blocks).toMatchObject([
    { type: 'text', text: 'Before image', index: 0 },
    { type: 'tool', id: 'command', index: 1 },
    { type: 'tool', id: 'inline', index: 2 },
    { type: 'tool', id: 'file', index: 3 },
    { type: 'text', text: 'After image', index: 4 },
  ])
  const progress = 'begin\n{"phase":1}\n'
  expect(live?.tools).toMatchObject([
    { id: 'command', status: 'running', output: progress },
    {
      id: 'inline',
      status: 'done',
      resultBlocks: [
        {
          type: 'image',
          image: { ref: { kind: 'event', runId, callId: 'inline' } },
        },
      ],
    },
    { id: 'file', status: 'done', resultBlocks: [{ type: 'image' }] },
  ])
  expect(live?.tools[2]?.resultBlocks?.[0]).toEqual({
    type: 'image',
    index: 0,
    image: { name: 'Image' },
  })

  complete({ ...command, status: 'completed', aggregatedOutput: '' })
  finish.resolve(answer([...f.sends, ...f.steers], turn.finish().answer))
  await waitForImageTurn(rt.waitForIdle(id), 'the final Codex receipt')
  const blobs = await rt.blobs.list(id, 'outbound')
  expect(blobs).toHaveLength(1)
  const blob = blobs[0]!
  expect(Buffer.from(await f.rt.blobs.read(blob.id)).toString('base64')).toBe(
    data,
  )
  const events = await f.rt.events.list({ sessionId: f.id })
  expect(events.filter((e) => e.type === 'tool_finished')).toMatchObject([
    {
      toolCallId: 'inline',
      result: [{ type: 'image-ref', blobId: blob.id, width: 1, height: 1 }],
    },
    { toolCallId: 'file', result: [{ type: 'image-ref', fileId: 'file-123' }] },
    { toolCallId: 'command', result: progress },
  ])
  const receipts = events.filter(
    (e) => e.type === 'message_committed' && e.message.role === 'assistant',
  )
  expect(receipts).toHaveLength(1)
  const receipt = receipts[0]
  if (receipt?.type !== 'message_committed')
    throw Error('Assistant commit missing')
  expect(receipt.details?.attachments).toBeUndefined()
  expect(JSON.stringify(events)).not.toContain(data)
  expect(JSON.stringify(events)).not.toContain('/untrusted.png')
  for (const phase of ['committed', 'reopened']) {
    if (phase === 'reopened') await f.restart()
    const stored = (await f.messages()).at(-1)!
    expect(stored.text).toBe('Before image\n\nAfter image')
    expect(stored.details).toMatchObject({
      tools: [
        { id: 'command', output: progress },
        { id: 'inline', output: [{ type: 'image-ref', blobId: blob.id }] },
        { id: 'file', output: [{ type: 'image-ref', fileId: 'file-123' }] },
      ],
      blocks: [
        { type: 'text', text: 'Before image' },
        { type: 'tool', id: 'command' },
        { type: 'tool', id: 'inline' },
        { type: 'tool', id: 'file' },
        { type: 'text', text: 'After image' },
      ],
    })
    expect(JSON.stringify(stored)).not.toContain(data)
    expect(
      await f.rt.sessions.searchMessages({
        query: data.slice(0, 24),
        sessionIds: [f.id],
      }),
    ).toEqual([])
    expect(
      await f.rt.sessions.searchMessages({
        query: 'Before image',
        sessionIds: [f.id],
      }),
    ).toHaveLength(1)
  }
})

for (const mode of ['split', 'equal', 'merged'])
  test(`native channel steer delivers one logical reply for ${mode} results`, async () => {
    const split = mode !== 'merged'
    const last = mode === 'equal' ? 'first' : 'last'
    const started = Promise.withResolvers<NativeEvents>()
    const finish = Promise.withResolvers<NativeResult>()
    await using f = await fixture(() => ({
      async prompt(_input, delta, tool, events) {
        delta('thinking_delta', 'summary', 0)
        tool?.({
          id: 'tool',
          name: 'test',
          status: 'completed',
          input: { private: 'fixture' },
          output: 'fixture body',
        })
        events!.reasoning(true)
        started.resolve(events!)
        return finish.promise
      },
    }))
    const { id, rt, db } = f
    let channel!: ChannelAdapterContext
    const replies: string[] = []
    const activity: boolean[] = []
    rt.events.subscribeDeltas((e) => {
      if (e.type === 'reasoning_state') activity.push(e.active)
    })
    await rt.registerChannel({
      name: 'fixture',
      async start(ctx) {
        channel = ctx
      },
      async stop() {},
      async deliver(message) {
        replies.push(message.text)
        return { externalMessageId: 'sent' }
      },
    })
    await rt.bindings.upsert({
      channel: 'fixture',
      kind: 'group',
      projectId: f.project.id,
      externalId: 'group',
    })
    const send = (key: string) =>
      channel.ingestWithReceipt!({
        channel: 'fixture',
        kind: 'group',
        externalChatId: 'group',
        requireExistingSession: true,
        dedupeKey: key,
        messageId: key,
        senderId: 'user',
        senderName: 'User',
        text: 'same',
        wake: true,
        timestamp: new Date().toISOString(),
      })
    const a = await send('A')
    const events = await started.promise
    const runId = db.get<{ id: string }>(
      "SELECT id FROM runs WHERE status='running'",
    )!.id
    const b = await send('B')
    expect(
      await channel.steerInboxEvent!(id, b.inboxEventId!, 'same', runId),
    ).toBe(true)
    expect(
      await channel.steerInboxEvent!(id, b.inboxEventId!, 'same', runId),
    ).toBe(false)
    expect(f.sends[0]!.inputIds).toEqual([a.inboxEventId!])
    expect(f.steers[0]!.inputIds).toEqual([b.inboxEventId!])
    if (split) {
      const first = answer(f.sends, 'first')
      events.result(first)
      events.result(first)
      expect((await f.messages()).at(-1)?.text).toBe('first')
      expect(await f.finishes()).toHaveLength(0)
      expect(db.all('SELECT * FROM outbox')).toHaveLength(0)
    }
    finish.resolve(answer(split ? f.steers : [...f.sends, ...f.steers], last))
    await rt.waitForIdle(id)
    expect(activity).toEqual([true, false])
    expect(replies).toEqual([split ? `first\n\n${last}` : last])
    expect(await f.finishes()).toMatchObject([{ status: 'completed' }])
    expect(db.all('SELECT id FROM outbox')).toHaveLength(1)
    expect(
      db.all(
        "SELECT id FROM inbox_events WHERE run_id=? AND status='done'",
        runId,
      ),
    ).toHaveLength(2)
    const count = split ? 2 : 1
    expect(await rt.projects.usage(f.project.id)).toMatchObject({
      records: count,
      runs: 1,
      inputTokens: 11 * count,
      outputTokens: 4 * count,
      cacheReadTokens: 3 * count,
      cacheWriteTokens: 2 * count,
      knownCostUsd: 0.01 * count,
    })
    expect(
      (await f.messages())
        .filter((m) => m.role === 'assistant')
        .map((m) => m.text),
    ).toEqual(split ? ['first', last] : [last])
    const parts = (await f.messages()).filter((m) => m.role === 'assistant')
    expect(parts.at(-1)?.delivery?.messageId).toBe(parts.at(-1)?.id)
    const live = (await rt.events.list({ sessionId: id })).filter(
      (e) => e.type === 'message_committed' && e.message.role === 'assistant',
    )
    expect(live[0]).toMatchObject({
      details: { nativePart: { final: !split }, tools: [{ id: 'tool' }] },
    })
    expect(JSON.stringify(live)).not.toContain('fixture body')
    expect(JSON.stringify(live)).not.toContain('private')
    const actual = replies[0]!
    const [row] = enrichChannelHistoryPage(db, id, {
      messages: [
        {
          ...parts.at(-1)!,
          id: 'sent',
          text: actual,
          details: undefined,
          delivery: undefined,
        },
      ],
    }).messages
    expect(row).toMatchObject({
      text: actual,
      details: {
        nativePart: { final: true, messageIds: parts.map((p) => p.id) },
        tools: [{ id: 'tool' }],
      },
      content: [
        { type: 'thinking', text: 'summary' },
        { type: 'text', text: actual },
      ],
    })
    expect(parts.at(-1)?.details).toMatchObject({ nativePart: { final: true } })
    if (split)
      expect(parts[0]?.details).toMatchObject({ nativePart: { final: false } })
  })

test('Codex command progress preserves literal lines and one final result', async () => {
  const started = Promise.withResolvers<ReturnType<typeof items>>()
  const finish = Promise.withResolvers<NativeResult>()
  await using f = await fixture(() => ({
    async prompt(_input, delta, tool, events) {
      started.resolve(items(delta, tool, events))
      return finish.promise
    },
    async cancel() {
      finish.resolve({ status: 'stopped' })
    },
  }))
  const { id, rt } = f
  const chunks = ['begin\n', '{"phase":1}\n', 'progress\n']
  const prefix = Array<string>(2100).fill('old line\n')
  await rt.prompt(id, { text: 'start' })
  const turn = await started.promise
  const command = { type: 'commandExecution', id: 'command', command: 'ls' }
  turn.observe({ method: 'item/started', params: { item: command } })
  for (const delta of [...prefix, ...chunks]) {
    turn.observe({
      method: 'item/commandExecution/outputDelta',
      params: { itemId: command.id, delta },
    })
  }
  const buffered = await rt.events.bufferedDeltas(id)
  expect(buffered.map((frame) => frame.type)).toEqual([
    'toolcall_end',
    'tool_output_delta',
  ])
  expect(buffered.at(-1)).toMatchObject({
    toolCallId: command.id,
    delta: JSON.stringify({
      content: [
        {
          type: 'text',
          text: (prefix.join('') + chunks.join('')).slice(-12_000),
        },
      ],
    }),
  })

  const aggregate = [...prefix, ...chunks, 'end\n'].join('')
  const completed = {
    method: 'item/completed',
    params: {
      item: { ...command, status: 'completed', aggregatedOutput: aggregate },
    },
  }
  turn.observe(completed)
  turn.observe(completed)
  expect(
    (await rt.events.list({ sessionId: id })).filter(
      (e) => e.type === 'tool_finished',
    ),
  ).toMatchObject([{ toolCallId: command.id, result: aggregate }])
  finish.resolve(answer(f.sends, 'Final answer'))
  await rt.waitForIdle(id)
  expect(await rt.events.bufferedDeltas(id)).toEqual([])
  expect((await f.messages()).at(-1)).toMatchObject({
    text: 'Final answer',
    details: { tools: [{ id: command.id, output: aggregate }] },
  })
})

for (const mode of [
  'accepted',
  'rejected',
  'uncertain',
  'incomplete',
  'stale',
  'stop',
  'failed',
])
  test(`native desktop image steer: ${mode}`, async () => {
    const started = Promise.withResolvers<void>()
    const finish = Promise.withResolvers<NativeResult>()
    await using f = await fixture(() => ({
      async prompt(input) {
        if (input.images.length) return answer([input], 'next')
        started.resolve()
        return finish.promise
      },
      async cancel() {
        finish.resolve({ status: 'stopped' })
      },
      async steer() {
        if (mode === 'uncertain') throw Error('lost receipt')
        return mode !== 'rejected'
      },
    }))
    const { id, rt, db } = f
    await rt.prompt(id, { text: 'start' })
    await started.promise
    const runId = db.get<{ id: string }>(
      "SELECT id FROM runs WHERE status='running'",
    )!.id
    const blob = await rt.blobs.storeInbound({
      sessionId: id,
      filename: 'image.png',
      mimeType: 'image/png',
      bytes: Uint8Array.of(1, 2, 3),
    })
    const input = {
      text: '',
      attachments: [
        {
          blobId: blob.id,
          name: blob.filename,
          mimeType: 'image/png',
          inlineOnly: true,
        },
      ],
      steerRunId: mode === 'stale' ? 'old' : runId,
      dedupeKey: 'one',
      clientMessageId: 'one',
    }
    if (mode === 'uncertain')
      await expect(rt.prompt(id, input)).rejects.toThrow('uncertain')
    else expect((await rt.prompt(id, input)).inserted).toBe(true)
    expect((await rt.prompt(id, input)).inserted).toBe(false)
    if (mode === 'stop') await rt.stop(id)
    if (mode === 'failed')
      finish.resolve({ status: 'failed', error: 'rejected' })
    else
      finish.resolve(
        answer(
          mode === 'accepted' ? [...f.sends, ...f.steers] : f.sends,
          'one',
        ),
      )
    await rt.waitForIdle(id)
    const queued = mode === 'rejected' || mode === 'stale'
    expect(f.sends).toHaveLength(queued ? 2 : 1)
    expect(
      (await rt.events.list({ sessionId: id })).some(
        (e) =>
          e.type === 'message_committed' &&
          JSON.stringify(e.details)?.includes('image.png'),
      ),
    ).toBe(true)
    expect(f.steers).toHaveLength(mode === 'stale' ? 0 : 1)
    expect((queued ? f.sends[1] : f.steers[0])?.images[0]?.data).toBe('AQID')
    expect(
      (await f.messages()).filter((m) => m.clientMessageIds?.includes('one')),
    ).toHaveLength(1)
    expect(
      db.all(
        "SELECT id FROM inbox_events WHERE dedupe_key='one' AND status='done'",
      ),
    ).toHaveLength(1)
    expect((await f.finishes()).map((e) => e.status)).toEqual(
      queued
        ? ['completed', 'completed']
        : [
            mode === 'accepted'
              ? 'completed'
              : mode === 'stop'
                ? 'stopped'
                : mode === 'failed'
                  ? 'failed'
                  : 'interrupted',
          ],
    )
  })

test('native cold fork binds verified history without inheriting project credentials', async () => {
  const points: (string | undefined)[] = []
  await using f = await fixture((options) => ({
    historyRoot: options.agentDir,
    async prompt(input) {
      return {
        ...answer([input], 'reply'),
        before: 'before-user',
        after: 'after-answer',
      }
    },
    async branch(point) {
      points.push(point)
      return { cancelled: false, file: 'child', sourceCwd: options.cwd }
    },
  }))
  const { id } = f
  await f.send('parent')
  const info = await f.rt.sessions.branchInfo(id)
  expect(info.canClone).toBe(true)
  expect(info.entries.map((e) => e.forkPosition)).toEqual(['before', 'at'])
  const [user, assistant] = info.entries
  await expect(f.rt.sessions.fork(id, 'missing')).rejects.toThrow(
    'unique native',
  )
  await expect(
    f.rt.sessions.fork(id, user!.id, { position: 'at' }),
  ).rejects.toThrow('unique native')
  expect(f.opens).toHaveLength(1)
  const fork = await f.rt.sessions.fork(id, assistant!.id, { position: 'at' })
  expect(points).toEqual(['after-answer'])
  expect(f.opens[1]?.branching).toBe(true)
  expect(f.opens[1]?.control).toBeUndefined()
  expect((await f.rt.sessions.get(id))?.externalSessionId).toBe('parent')
  const first = f.opens[0]!
  const auth = async () =>
    (
      await fetch(first.control!.url, {
        headers: { authorization: `Bearer ${first.control!.token}` },
      })
    ).status
  expect(await auth()).toBe(405)
  first.revoke(Error('expired'))
  expect(await auth()).toBe(401)
  await f.restart()
  await f.send('child', fork.sessionId!)
  expect(f.opens.at(-1)).toMatchObject({
    previous: 'child',
    history: 'confirmed',
    historyRoot: first.agentDir,
    sourceCwd: first.cwd,
  })
  expect(f.opens.at(-1)?.control?.guidance).not.toEqual(first.control?.guidance)
  expect(f.opens.at(-1)?.control?.token).not.toEqual(first.control?.token)
  expect(
    (await f.rt.sessions.messages({ sessionId: fork.sessionId! })).messages.map(
      (m) => m.text,
    ),
  ).toEqual(['child', 'reply'])
  await f.send('same boundary')
  // The first send after child completion also carries the child status note.
  await f.send('same boundary, single input')
  expect(
    (await f.rt.sessions.branchInfo(id)).entries.every((e) => !e.forkPosition),
  ).toBe(true)
  await expect(f.rt.sessions.fork(id, user!.id)).rejects.toThrow(
    'unique native',
  )
  expect(points).toHaveLength(1)
})

test('only an unsent provisional identity can change, never a confirmed or legacy session', async () => {
  let replacement = 'provisional'
  await using f = await fixture(() => ({
    id: replacement,
    async set() {
      if (replacement === 'provisional')
        throw Error('fixture configuration failed')
    },
  }))
  await f.rt.sessions.setModel(f.id, 'fixture')
  await f.send('unsent')
  expect(f.sends).toHaveLength(0)
  replacement = 'saved'
  await f.send('real')
  expect(f.opens[1]).toMatchObject({
    previous: 'provisional',
    history: 'unsent',
  })
  expect(f.sends).toHaveLength(1)
  await f.restart()
  replacement = 'wrong'
  await f.send('forbidden')
  expect(f.opens.at(-1)?.history).toBe('confirmed')
  expect((await f.rt.sessions.get(f.id))?.externalSessionId).toBe('saved')
  expect((await f.finishes()).at(-1)?.error).toContain('identity changed')
  f.db.run('DELETE FROM kv_meta WHERE key=?', `native-session:${f.id}`)
  await f.send('legacy')
  expect((await f.finishes()).at(-1)?.error).toContain('Legacy')
  expect(f.opens).toHaveLength(3)
  expect(f.sends).toHaveLength(1)
})

for (const restart of [true, false])
  test(`native permission ${restart ? 'resumes after restart' : 'parks a live turn'} and keeps queued input separate`, async () => {
    const responses: unknown[] = []
    await using f = await fixture((options) => ({
      async prompt(input) {
        if (input.text === 'ask') {
          const response = await options.ask({
            kind: 'permission',
            request: { action: 'test' },
            fields: [
              {
                key: 'action',
                type: 'string',
                required: true,
                question: 'Allow?',
                options: [{ id: 'once', label: 'Once' }],
              },
            ],
          })
          responses.push(response)
        }
        return answer([input], 'finished')
      },
    }))
    await f.send('ask')
    const [approval] = await f.rt.approvals.list(f.id)
    expect(approval?.summary).toBe('Allow?')
    expect((await f.finishes()).map((e) => e.status)).toEqual(['waiting_human'])
    if (restart) await f.restart()
    await f.rt.approvals.resolve({
      approvalId: approval!.id,
      decision: 'approved',
      optionId: 'once',
    })
    await f.rt.waitForIdle(f.id)
    expect((await f.finishes()).map((e) => e.status)).toEqual([
      'waiting_human',
      'completed',
    ])
    if (restart) {
      expect(f.sends[1]?.text).toContain('Human decision continuation')
      expect(f.sends[1]?.text).toContain('once')
      expect(responses).toHaveLength(0)
    } else {
      expect(responses).toEqual([
        { outcome: { outcome: 'selected', optionId: 'once' } },
      ])
      expect(f.sends).toHaveLength(1)
    }
    expect(await f.rt.projects.usage(f.project.id)).toMatchObject({
      records: 1,
    })
  })

test('silent usage is charged once and an orphaned sent row cannot replay after restart', async () => {
  await using f = await fixture(() => ({
    async prompt(input) {
      return { ...answer([input], 'hidden'), silent: true }
    },
  }))
  await f.send('quiet')
  expect((await f.messages()).map((m) => m.text)).toEqual(['quiet'])
  expect(await f.rt.projects.usage(f.project.id)).toMatchObject({
    records: 1,
    knownCostUsd: 0.01,
  })
  const runId = (await f.finishes())[0]!.runId
  f.db.run(
    "UPDATE runs SET status='running',owner_token=NULL,finished_at=NULL WHERE id=?",
    runId,
  )
  f.db.run("UPDATE sessions SET state='running' WHERE id=?", f.id)
  f.db.run(
    "UPDATE inbox_events SET status='processing',processed_at=NULL WHERE run_id=?",
    runId,
  )
  await f.restart()
  await f.rt.recover()
  await f.rt.waitForIdle(f.id)
  expect(f.sends).toHaveLength(1)
  expect((await f.finishes()).at(-1)?.status).toBe('interrupted')
  expect(await f.rt.projects.usage(f.project.id)).toMatchObject({ records: 1 })
})

test('short-lived helpers leave the main peer live and disposal closes running children', async () => {
  const dir = tempDir('vela-helper-')
  const exits: Error[] = []
  const scope = processScope(
    {
      identity: 'fixture',
      command: process.execPath,
      args: [],
      env: { HOME: dir.path },
    },
    dir.path,
    (error) => exits.push(error),
  )
  try {
    const helper = scope.spawn(
      ['-e', 'process.exit(0)'],
      undefined,
      undefined,
      'helper',
    )
    await once(helper.child, 'close')
    let closedAgain = false
    helper.close = async () => {
      closedAgain = true
    }
    expect(exits).toHaveLength(0)
    const main = scope.spawn(['-e', 'setInterval(()=>{},1000)'])
    const running = scope.spawn(
      ['-e', 'setInterval(()=>{},1000)'],
      undefined,
      undefined,
      'helper',
    )
    await scope.close()
    expect(main.ended.aborted).toBe(true)
    expect(running.ended.aborted).toBe(true)
    expect(closedAgain).toBe(false)
    expect(() => scope.spawn([])).toThrow('closed')
  } finally {
    await scope.close()
    dir.cleanup()
  }
})

for (const mode of ['resume', 'stop', 'fail', 'reject', 'interrupt']) {
  test(`native split reply and queue survive ${mode} at the approval boundary`, async () => {
    const started = Promise.withResolvers<void>()
    const proceed = Promise.withResolvers<void>()
    const receipt = Promise.withResolvers<boolean>()
    const finish = Promise.withResolvers<NativeResult>()
    let steer: ExternalPrompt | undefined
    await using f = await fixture((options) => ({
      async prompt(input, _delta, _tool, events) {
        if (input.text !== 'A')
          return answer(
            [input],
            input.text === 'queued' ? 'separate' : 'B result',
          )
        started.resolve()
        await proceed.promise
        if (mode === 'interrupt')
          return { status: 'interrupted', error: 'interrupted' }
        if (mode !== 'reject') events!.result(answer([input], 'A result'))
        if (mode === 'stop' || mode === 'fail') return finish.promise
        await options.ask({
          kind: 'permission',
          request: { action: 'read' },
          fields: [
            {
              key: 'permission',
              question: 'Allow?',
              type: 'string',
              required: true,
              options: [{ id: 'once', label: 'Once' }],
            },
          ],
        })
        return answer([mode === 'reject' ? input : steer!], 'finished')
      },
      async steer(input) {
        steer = input
        proceed.resolve()
        return receipt.promise
      },
      async cancel() {
        finish.resolve({ status: 'stopped' })
      },
    }))
    const { id, db } = f
    await f.rt.bindings.upsert({
      channel: 'fixture',
      kind: 'direct',
      sessionId: id,
      externalId: 'local',
    })
    await f.rt.prompt(id, { text: 'A' })
    await started.promise
    const runId = db.get<{ id: string }>(
      "SELECT id FROM runs WHERE status='running'",
    )!.id
    const sending = f.rt.prompt(id, {
      text: 'B',
      steerRunId: runId,
      clientMessageId: 'B',
    })
    await proceed.promise
    const outgoing = () =>
      db
        .all<{ body: string }>(
          `SELECT json_extract(payload_json,'$.text') AS body FROM outbox WHERE run_id=? ORDER BY rowid`,
          runId,
        )
        .map((r) => r.body)
    if (mode === 'stop' || mode === 'fail') {
      receipt.resolve(true)
      await sending
      if (mode === 'stop') await f.rt.stop(id)
      else finish.resolve({ status: 'failed', error: 'failure' })
      await f.rt.waitForIdle(id)
      expect(outgoing()).toEqual([])
      expect((await f.finishes()).map((e) => e.status)).toEqual([
        mode === 'stop' ? 'stopped' : 'failed',
      ])
      expect(await f.rt.projects.usage(f.project.id)).toMatchObject({
        records: 1,
      })
      return
    }
    if (mode !== 'interrupt') {
      await f.rt.waitForIdle(id)
      expect((await f.finishes()).map((e) => e.status)).toEqual([
        'waiting_human',
      ])
      expect(outgoing()).not.toContain('A result')
    }
    receipt.resolve(mode === 'resume')
    await sending
    if (mode !== 'interrupt') {
      if (mode === 'resume') {
        await f.rt.prompt(id, { text: 'queued', steerRunId: runId })
        await f.restart()
      }
      const [card] = await f.rt.approvals.list(id)
      await f.rt.approvals.resolve({
        approvalId: card!.id,
        decision: 'approved',
        optionId: 'once',
      })
    }
    await f.rt.waitForIdle()
    expect(
      (await f.messages()).filter((m) => m.clientMessageIds?.includes('B')),
    ).toHaveLength(1)
    if (mode === 'resume') {
      expect(outgoing().at(-1)).toBe('A result\n\nB result')
      expect(f.sends.at(-1)?.text).toBe('queued')
      expect(
        db.all('SELECT id FROM usage_records WHERE run_id=?', runId),
      ).toHaveLength(2)
    } else {
      expect(f.sends.map((i) => i.text)).toEqual(['A', 'B'])
      expect(f.steers).toHaveLength(1)
    }
  })
}

test('one Hub completion note contains the ordered parts and ignores stale frames', async () => {
  const started = Promise.withResolvers<NativeEvents>()
  const finish = Promise.withResolvers<NativeResult>()
  await using f = await fixture(() => ({
    async prompt(_input, _delta, _tool, events) {
      started.resolve(events!)
      return finish.promise
    },
  }))
  const child = await f.rt.sessions.create({
    projectId: f.project.id,
    kind: 'work',
    driver: 'codex',
  })
  await f.rt.prompt(child.id, { text: 'start' })
  const events = await started.promise
  await f.rt.steer(child.id, 'continue')
  const first = answer(f.sends, 'first body')
  events.result(first)
  const last = answer(f.steers, 'last body')
  finish.resolve(last)
  await f.rt.waitForIdle()
  expect(() => events.result(last)).toThrow('Unexpected intermediate')
  const notes = f.db.all<{ body: string }>(
    `SELECT json_extract(payload_json,'$.text') AS body FROM inbox_events WHERE session_id=? AND source='handoff'`,
    f.id,
  )
  expect(notes).toHaveLength(1)
  expect(notes[0]?.body).toContain('first body last body')
  expect(f.db.all('SELECT id FROM usage_records')).toHaveLength(2)
})

test('external turn preserves per-part durationMs across intermediate and final projections', async () => {
  let now = 1_700_000_001_000
  const clock = spyOn(Date, 'now').mockImplementation(() => now)
  const started = Promise.withResolvers<NativeEvents>()
  const finish = Promise.withResolvers<NativeResult>()
  try {
    await using f = await fixture(() => ({
      async prompt(_input, _delta, _tool, events) {
        started.resolve(events!)
        return finish.promise
      },
    }))
    await f.rt.prompt(f.id, { text: 'start' })
    const events = await started.promise
    await f.rt.steer(f.id, 'continue')
    now += 1200
    events.result(answer(f.sends, 'first part'))
    now += 2500
    finish.resolve(answer(f.steers, 'second part'))
    await f.rt.waitForIdle(f.id)
    const assistant = (await f.messages()).filter((m) => m.role === 'assistant')
    expect(assistant).toHaveLength(2)
    expect((assistant[0]?.details as { durationMs?: number })?.durationMs).toBe(
      1200,
    )
    expect((assistant[1]?.details as { durationMs?: number })?.durationMs).toBe(
      2500,
    )
  } finally {
    clock.mockRestore()
  }
})

test('a steer hint cannot start a Vela session or an unregistered driver', async () => {
  await using f = await fixture(() => ({}))
  const session = await f.rt.sessions.create({ driver: 'vela', kind: 'chat' })
  await expect(
    f.rt.prompt(session.id, { text: 'stale', steerRunId: 'wrong' }),
  ).rejects.toThrow('hosted external session')
  expect(
    f.db.all('SELECT id FROM inbox_events WHERE session_id=?', session.id),
  ).toHaveLength(0)
})

test('unknown send outcome interrupts once and cannot silently replace the saved identity', async () => {
  let replace = false
  await using f = await fixture(() => ({
    id: replace ? 'other' : 'original',
    async prompt() {
      throw Error('lost response')
    },
  }))
  await f.send('uncertain')
  expect((await f.finishes()).map((e) => e.status)).toEqual(['interrupted'])
  replace = true
  await f.restart()
  await f.send('new prompt')
  expect(f.opens.at(-1)?.history).toBe('uncertain')
  expect((await f.finishes()).at(-1)?.error).toContain('identity changed')
  expect(f.sends).toHaveLength(1)
})
