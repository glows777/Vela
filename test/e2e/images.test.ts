import { afterEach, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import type {
  LanguageModelV4FilePart,
  SharedV4FileData,
} from '@ai-sdk/provider'
import { PhotonImage } from '@silvia-odwyer/photon-node'
import { openDatabase } from '../../packages/vela/src/db/sqlite.ts'
import type { ModelMessage } from '../../packages/vela/src/driver/index.ts'
import { SessionStore } from '../../packages/vela/src/driver/session/index.ts'
import {
  createFauxModel,
  type FauxPromptMessage,
  fauxSummary,
  fauxText,
} from '../../packages/vela/src/testing/core/index.ts'
import { cleanupTestVelas, createTestVela } from '../support/vela.ts'

afterEach(cleanupTestVelas)

const fixture = (name = 'blue.png') => ({
  type: 'image' as const,
  data: readFileSync(
    new URL(`../fixtures/images/${name}`, import.meta.url),
  ).toString('base64'),
  mimeType: 'image/png',
})
const encoded = (data: SharedV4FileData) => {
  if (data.type !== 'data') throw new Error('Expected inline image data')
  return typeof data.data === 'string'
    ? data.data
    : Buffer.from(data.data).toString('base64')
}
const imagesIn = (prompt: FauxPromptMessage[]) =>
  prompt.flatMap((message) =>
    message.role === 'user'
      ? message.content.filter(
          (part): part is LanguageModelV4FilePart =>
            part.type === 'file' &&
            typeof part.mediaType === 'string' &&
            part.mediaType.startsWith('image/'),
        )
      : [],
  )
const alphaContrast = (data: string) => {
  const image = PhotonImage.new_from_byteslice(Buffer.from(data, 'base64'))
  try {
    const raw = image.get_raw_pixels()
    let opaqueDark = 0
    let transparent = 0
    for (let i = 0; i < raw.length; i += 4) {
      const alpha = raw[i + 3] ?? 0
      const rgb = (raw[i] ?? 0) + (raw[i + 1] ?? 0) + (raw[i + 2] ?? 0)
      if (alpha < 16) transparent++
      if (alpha > 200 && rgb < 48) opaqueDark++
    }
    const count = raw.length / 4
    return {
      longest: Math.max(image.get_width(), image.get_height()),
      opaqueDark: opaqueDark / count,
      transparent: transparent / count,
    }
  } finally {
    image.free()
  }
}

async function appendMessages(
  t: ReturnType<typeof createTestVela>,
  messages: ModelMessage[],
): Promise<void> {
  await t.ready()
  const db = openDatabase({ path: join(t.dataDir, 'vela.db') })
  try {
    const store = new SessionStore(t.sessionId, db)
    await store.loadSaved()
    for (const msg of messages) {
      store.appendMessage(msg)
    }
    await store.flush()
  } finally {
    db.close()
  }
  await t.refreshMessages()
}

test('image prompt reaches the provider as an image and history uses one inline base64 shape', async () => {
  const image = fixture()
  const t = createTestVela({ responses: [fauxText('blue')] })
  await t.run('Describe the image', { images: [image] })
  const parts = imagesIn(t.model.calls[0]!.prompt)
  expect(parts).toHaveLength(1)
  expect(parts[0]).toMatchObject({ type: 'file', mediaType: 'image/png' })
  expect(encoded(parts[0]!.data)).toBe(image.data)
  const userMsg = t.messages.find((m) => m.role === 'user')
  expect(userMsg).toEqual({
    role: 'user',
    content: [{ type: 'text', text: 'Describe the image' }, image],
  })
  const snap = await t.runtime.sessions.inspect(t.sessionId, {
    includeEntries: true,
  })
  expect(JSON.stringify(snap.entries)).toContain(image.data)
})

test('oversized prompt image is resized before it reaches the provider', async () => {
  const image = fixture('wide.png')
  const t = createTestVela({ responses: [fauxText('wide')] })
  await t.run('Describe the wide image', { images: [image] })
  const parts = imagesIn(t.model.calls[0]!.prompt)
  expect(parts).toHaveLength(1)
  expect(encoded(parts[0]!.data)).not.toBe(image.data)
  expect(encoded(parts[0]!.data).length).toBeLessThanOrEqual(4.5 * 1024 * 1024)
})

test('resized transparent PNG keeps dark lines distinguishable from the background', async () => {
  const image = fixture('transparent-lines.png')
  const original = PhotonImage.new_from_byteslice(
    Buffer.from(image.data, 'base64'),
  )
  try {
    expect(
      Math.max(original.get_width(), original.get_height()),
    ).toBeGreaterThan(2000)
  } finally {
    original.free()
  }
  const t = createTestVela({ responses: [fauxText('lines')] })
  await t.run('what is in this diagram?', { images: [image] })
  const parts = imagesIn(t.model.calls[0]!.prompt)
  expect(parts).toHaveLength(1)
  const sent = encoded(parts[0]!.data)
  const history = t.messages.find((m) => m.role === 'user')?.content
  const saved = (Array.isArray(history) ? history : []).find(
    (part) => part.type === 'image',
  )
  expect(saved).toMatchObject({
    type: 'image',
    mimeType: 'image/png',
    data: sent,
  })
  expect(parts[0]).toMatchObject({ type: 'file', mediaType: 'image/png' })
  expect(sent).not.toBe(image.data)
  expect(sent.length).toBeLessThanOrEqual(4.5 * 1024 * 1024)
  const seen = alphaContrast(sent)
  expect(seen.longest).toBeLessThanOrEqual(2000)
  expect(seen.opaqueDark).toBeGreaterThan(0.02)
  expect(seen.transparent).toBeGreaterThan(0.5)
})

test('invalid image is dropped with a useful text reason instead of failing the whole prompt', async () => {
  const t = createTestVela({ responses: [fauxText('text reply')] })
  await t.run('Keep my question', {
    images: [{ type: 'image', data: 'not-an-image', mimeType: 'image/png' }],
  })
  expect(imagesIn(t.model.calls[0]!.prompt)).toHaveLength(0)
  expect(t.model.calls[0]!.lastUserText).toContain('Keep my question')
  expect(t.model.calls[0]!.lastUserText).toMatch(
    /image.*(omitted|dropped|failed|invalid)/i,
  )
})

test('non-vision model gets a placeholder; switching back retains the image', async () => {
  const model = createFauxModel({
    responses: [fauxText('text'), fauxText('vision')],
  })
  const t = createTestVela({
    model: 'faux/text',
    providers: {
      faux: {
        models: [
          { id: 'text', input: ['text'] },
          { id: 'vision', input: ['text', 'image'] },
        ],
        createModel: () => model,
      },
    },
  })
  await t.run('Describe this', { images: [fixture()] })
  expect(imagesIn(model.calls[0]!.prompt)).toHaveLength(0)
  expect(model.calls[0]!.lastUserText).toContain(
    '(image omitted: model does not support images)',
  )
  expect(JSON.stringify(t.messages)).toContain(fixture().data)
  await t.runtime.sessions.setModel(t.sessionId, 'faux/vision')
  await t.run('Now look again')
  expect(imagesIn(model.calls[1]!.prompt)).toHaveLength(1)
})

test('resume, clone and a fork including the user entry keep image content', async () => {
  const image = fixture()
  const t = createTestVela({ responses: [fauxText('seen')] })
  await t.run('Remember this picture', { images: [image] })
  const snap = await t.runtime.sessions.inspect(t.sessionId, {
    includeEntries: true,
  })
  const user = snap.entries.find(
    (entry) => entry.type === 'message' && entry.message.role === 'user',
  )!
  const clone = await t.runtime.sessions.clone(t.sessionId, {
    sessionId: 'image-clone',
  })
  const fork = await t.runtime.sessions.fork(t.sessionId, user.id, {
    sessionId: 'image-fork',
    position: 'at',
  })
  const cloneSnap = await t.runtime.sessions.inspect(clone.sessionId!, {
    includeEntries: true,
  })
  const forkSnap = await t.runtime.sessions.inspect(fork.sessionId!, {
    includeEntries: true,
  })
  expect(JSON.stringify(cloneSnap.branch)).toContain(image.data)
  expect(JSON.stringify(forkSnap.branch)).toContain(image.data)
  await t.cleanup({ keepDir: true })

  const resumed = createTestVela({
    cwd: t.cwd,
    responses: [fauxText('remembered')],
  })
  await resumed.run('What did I send?')
  expect(imagesIn(resumed.model.calls[0]!.prompt)).toHaveLength(1)
})

test('saved and appended images are sent as stored, without decoding them again (like pi)', async () => {
  const image = fixture()
  // PNG signature plus a complete IHDR and no pixel data: the decoder would reject it
  const headerOnly = {
    type: 'image' as const,
    data: Buffer.from(image.data, 'base64').subarray(0, 33).toString('base64'),
    mimeType: 'image/png',
  }
  const t = createTestVela({ responses: [fauxText('seen')] })
  await appendMessages(t, [
    {
      role: 'user',
      content: [{ type: 'text', text: 'appended by an extension' }, headerOnly],
    },
  ])
  await t.run('Remember this picture', { images: [image] })
  const sent = (prompt: FauxPromptMessage[]) =>
    imagesIn(prompt).map((part) => encoded(part.data))
  expect(sent(t.model.calls[0]!.prompt)).toEqual([headerOnly.data, image.data])
  await t.cleanup({ keepDir: true })

  const resumed = createTestVela({
    cwd: t.cwd,
    responses: [fauxText('remembered')],
  })
  await resumed.run('What did I send?')
  expect(sent(resumed.model.calls[0]!.prompt)).toEqual([
    headerOnly.data,
    image.data,
  ])
})

test('input hooks transform text while preserving attached images', async () => {
  const t = createTestVela({
    responses: [fauxText('changed')],
    extensions: [
      (v) => {
        v.on('input', (event) => ({
          action: 'transform',
          text: `${event.text} transformed`,
        }))
      },
    ],
  })
  await t.run('input', { images: [fixture()] })
  expect(imagesIn(t.model.calls[0]!.prompt)).toHaveLength(1)
  expect(t.model.calls[0]!.lastUserText).toBe('input transformed')
})

test('queued steer images remain attached in queue order', async () => {
  const t = createTestVela({
    responses: [
      () => {
        void t.runtime.steer(t.sessionId, 'first steering image', [fixture()])
        void t.runtime.steer(t.sessionId, 'second steering image', [fixture()])
        return fauxText('first')
      },
      fauxText('steered'),
    ],
  })
  await t.run('start')
  expect(t.model.calls.map((call) => imagesIn(call.prompt).length)).toEqual([
    0, 2,
  ])
  const userTexts = t.model.calls[1]!.prompt.filter(
    (m) => m.role === 'user',
  ).map((m) =>
    typeof m.content === 'string'
      ? m.content
      : m.content.map((p) => (p.type === 'text' ? p.text : '')).join(''),
  )
  expect(userTexts.slice(-2)).toEqual([
    'first steering image',
    'second steering image',
  ])
})

test('summary compaction never serializes image base64 as text', async () => {
  const image = fixture()
  const t = createTestVela({
    responses: Array.from({ length: 5 }, () => fauxText('A blue rectangle.')),
    generate: [fauxSummary()],
  })
  await t.run('The goal is to identify the blue rectangle.', {
    images: [image],
  })
  for (let i = 0; i < 4; i++)
    await t.run(`Keep the blue rectangle context ${i}`)
  await t.runtime.sessions.compact(t.sessionId)
  const summary = t.model.calls.find((call) => call.kind === 'generate')!
  expect(summary).toBeDefined()
  const texts = summary.prompt.flatMap((m) =>
    typeof m.content === 'string'
      ? [m.content]
      : m.content.filter((p) => p.type === 'text').map((p) => p.text),
  )
  expect(texts.join('\n')).not.toContain(image.data)
  const snap = await t.runtime.sessions.inspect(t.sessionId, {
    includeEntries: true,
  })
  expect(JSON.stringify(snap.entries)).toContain(image.data)
})

test('normalizing before_agent_start custom content preserves display metadata and session entries', async () => {
  const t = createTestVela({
    extensions: [
      (v) => {
        v.on('before_agent_start', () => ({
          message: {
            customType: 'triggered',
            content: [{ type: 'text', text: 'triggered note' }, fixture()],
            display: false,
            details: { saved: 'triggered' },
          },
        }))
      },
    ],
    responses: [fauxText('first')],
  })
  await t.run('start')
  const snap = await t.runtime.sessions.inspect(t.sessionId, {
    includeEntries: true,
  })
  const custom = snap.entries.filter(
    (entry) => entry.type === 'custom_message' && entry.customType !== 'memory',
  )
  expect(custom).toHaveLength(1)
  expect(
    custom.map((entry) => ({
      type: entry.type === 'custom_message' ? entry.customType : '',
      display: entry.type === 'custom_message' ? entry.display : false,
      details: entry.type === 'custom_message' ? entry.details : undefined,
    })),
  ).toEqual([
    { type: 'triggered', display: false, details: { saved: 'triggered' } },
  ])
  expect(
    t
      .eventsOf('message_committed')
      .filter((event) => event.customType && event.customType !== 'memory')
      .map((event) => event.customType),
  ).toEqual(['triggered'])
  expect(imagesIn(t.model.calls[0]!.prompt)).toHaveLength(1)
})

test('text-only requests omit compatible AI SDK image file parts from user and tool history', async () => {
  const model = createFauxModel({ responses: [fauxText('text')] })
  const t = createTestVela({
    model: 'faux/text',
    providers: {
      faux: {
        models: [{ id: 'text', input: ['text'] }],
        createModel: () => model,
      },
    },
  })
  const image = fixture()
  await appendMessages(t, [
    {
      role: 'user',
      content: [{ type: 'file', data: image.data, mediaType: 'image/png' }],
    },
    {
      role: 'assistant',
      content: [
        {
          type: 'tool_call',
          toolName: 'picture',
          toolCallId: 'picture-1',
          input: {},
        },
      ],
    },
    {
      role: 'tool',
      content: [
        {
          type: 'tool_result',
          toolName: 'picture',
          toolCallId: 'picture-1',
          output: {
            type: 'content',
            value: [
              {
                type: 'file',
                data: { type: 'data', data: image.data },
                mediaType: 'image',
              },
            ],
          },
        },
      ],
    },
  ])
  await t.run('Continue')
  const request = JSON.stringify(model.calls[0]!.prompt)
  expect(request).toContain('(image omitted: model does not support images)')
  expect(request.match(/tool image omitted/g)).toHaveLength(1)
  expect(request).not.toContain(image.data)
  expect(request).not.toContain('reference-image-1')
  expect(JSON.stringify(t.messages)).toContain(image.data)
})
