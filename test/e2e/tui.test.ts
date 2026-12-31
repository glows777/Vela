import { afterEach, expect, spyOn, test } from 'bun:test'
import { once } from 'node:events'
import { existsSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { Worker } from 'node:worker_threads'
import {
  getCapabilities,
  setCapabilities,
  stripTerminalSequences,
} from '@earendil-works/pi-tui'
import { createRuntime } from '@glows777/vela'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { PhotonImage } from '@silvia-odwyer/photon-node'
import z from 'zod'
import todo from '../../examples/extensions/todo-command.ts'
import type { CliSessionClient } from '../../packages/vela/src/cli/runtime-client.ts'
import { openDatabase } from '../../packages/vela/src/db/sqlite.ts'
import type { ProviderDefinition } from '../../packages/vela/src/driver/index.ts'
import { entriesToMessages } from '../../packages/vela/src/driver/session/entries.ts'
import { SessionStore } from '../../packages/vela/src/driver/session/index.ts'
import { createRuntimeMcpAdapter } from '../../packages/vela/src/mcp/index.ts'
import {
  createFauxModel,
  fauxHang,
  fauxStreamError,
  fauxSummary,
  fauxText,
  fauxToolCall,
} from '../../packages/vela/src/testing/core/index.ts'
import {
  KEYS,
  seedCliSession,
  startTui,
  stopTuis,
} from '../support/terminal.ts'
import { cleanupTestVelas, createTestVela, tempDir } from '../support/vela.ts'

afterEach(async () => {
  await stopTuis()
  await cleanupTestVelas()
})

function tuiSession(
  tui: Awaited<ReturnType<typeof startTui>>,
): CliSessionClient {
  return Reflect.get(tui.mode, 'session') as CliSessionClient
}

async function waitTurnIdle(
  t: ReturnType<typeof createTestVela>,
  tui: Awaited<ReturnType<typeof startTui>>,
  sessionId = 'tui',
  minRuns = 1,
) {
  await tui.until(() => {
    const evs = t.eventsIn(sessionId)
    const started = evs.filter((e) => e.type === 'run_started').length
    const finished = evs.filter((e) => e.type === 'run_finished').length
    return started >= minRuns && finished >= started
  })
  await t.runtime.waitForIdle(sessionId)
  await tuiSession(tui)
    .refresh()
    .catch(() => {})
}

async function seedSessionStore(
  t: ReturnType<typeof createTestVela>,
  sessionId: string,
  fn: (store: SessionStore) => void,
) {
  if (sessionId === t.sessionId) await seedCliSession(t)
  await t.ready()
  const db = openDatabase({ path: join(t.dataDir, 'vela.db') })
  try {
    const store = new SessionStore(sessionId, db, { cwd: t.cwd })
    await store.loadSaved()
    fn(store)
    store.ensureSessionRow()
    await store.flush()
  } finally {
    db.close()
  }
}

// Interactive mode (pi-tui) runs in a fake terminal: keys go straight to the TUI, and assertions check the rendered screen text.

for (const secret of [false, true]) {
  for (const allowEmpty of [false, true]) {
    for (const key of [KEYS.enter, KEYS.escape]) {
      test(`input dialog secret=${secret} allowEmpty=${allowEmpty} key=${JSON.stringify(key)} preserves cancellation semantics`, async () => {
        const t = createTestVela()
        const tui = await startTui(t)
        await tui.started
        const answer = tui.mode.input(
          'Boundary input',
          undefined,
          undefined,
          secret,
          allowEmpty,
        )
        await tui.until('Boundary input')
        tui.terminal.type('   ')
        tui.terminal.press(key)
        expect(await answer).toBe(
          allowEmpty && key === KEYS.enter ? '' : undefined,
        )
      })
    }
  }
}

const pasteImageKey = process.platform === 'win32' ? '\x1bv' : '\x16'
/** Vela shows Option instead of Alt on macOS */
const altLabel = process.platform === 'darwin' ? 'Option' : 'Alt'
const blueImage = () =>
  readFileSync(new URL('../fixtures/images/blue.png', import.meta.url))

test('clipboard insertion leaves Enter independent of the read', async () => {
  let release!: (image: Uint8Array) => void
  const clipboard = new Promise<Uint8Array>((resolve) => {
    release = resolve
  })
  const t = createTestVela({
    responses: [fauxText('Submitted before clipboard finished')],
  })
  const tui = await startTui(t, { readClipboardImage: () => clipboard })
  await tui.started
  tui.terminal.type('Send now')
  tui.terminal.press(pasteImageKey)
  tui.terminal.press(KEYS.enter)
  await tui.until('Submitted before clipboard finished')
  expect(t.model.calls[0]!.lastUserText).toBe('Send now')
  release(blueImage())
  await tui.until(() =>
    Reflect.get(tui.mode, 'editor').getText().includes('vela-clipboard-'),
  )
  expect(t.model.calls).toHaveLength(1)
})

test('a clipboard image read that finishes after shutdown does not write to the deleted temp directory', async () => {
  let release!: (image: Uint8Array) => void
  let started!: () => void
  const readStarted = new Promise<void>((resolve) => {
    started = resolve
  })
  const clipboard = new Promise<Uint8Array>((resolve) => {
    release = resolve
  })
  const t = createTestVela()
  const tui = await startTui(t, {
    readClipboardImage: () => {
      started()
      return clipboard
    },
  })
  await tui.started

  tui.terminal.press(pasteImageKey)
  await readStarted
  await tui.mode.shutdown()
  release(blueImage())
  await Promise.resolve()
  await Promise.resolve()

  expect(Reflect.get(Reflect.get(tui.mode, 'draft'), 'dir')).toBeUndefined()
  expect(tui.screen()).not.toContain('Clipboard paste failed')
})

type ImageTui = Awaited<ReturnType<typeof startTui>>
const graphics = (tui: ImageTui) =>
  tui.mode.tui.getScreenLines().filter((line) => line.includes('\x1b_G'))
const jpeg = () =>
  readFileSync(new URL('../fixtures/images/quadrants.jpg', import.meta.url))

function imageTest(
  name: string,
  run: () => Promise<void>,
  protocol: 'kitty' | 'iterm2' | null = 'kitty',
) {
  test(name, async () => {
    const saved = getCapabilities()
    setCapabilities({ ...saved, images: protocol })
    try {
      await run()
    } finally {
      await stopTuis()
      setCapabilities(saved)
    }
  })
}

function pngPixels(line: string) {
  const data = line
    .split('\x1b_G')
    .slice(1)
    .map((chunk) => chunk.split(';')[1]!.split('\x1b')[0])
    .join('')
  const bytes = Buffer.from(data, 'base64')
  expect(bytes.subarray(1, 4).toString()).toBe('PNG')
  const decoded = PhotonImage.new_from_byteslice(bytes)
  try {
    return { width: decoded.get_width(), pixels: decoded.get_raw_pixels() }
  } finally {
    decoded.free()
  }
}

imageTest(
  'Kitty draft follows owned paths in editor order and sends only text',
  async () => {
    const t = createTestVela({ responses: [fauxText('path received')] })
    const inputs = [blueImage(), jpeg()]
    const tui = await startTui(t, {
      readClipboardImage: async () => inputs.shift(),
    })
    await tui.started
    const editor = Reflect.get(tui.mode, 'editor')
    tui.terminal.type('describe')
    tui.terminal.press(pasteImageKey)
    await tui.until(() => editor.getText().includes('vela-clipboard-'))
    const first = editor.getText().slice('describe '.length).trim()
    tui.terminal.press(pasteImageKey)
    await tui.until(() => editor.getText().includes('.jpeg'))
    const second = editor.getText().slice(`describe ${first} `.length).trim()
    tui.mode.tui.renderNow(true)
    const check = async (index: number) => {
      await tui.viewportUntil(() => graphics(tui).length === 1)
      const { width, pixels } = pngPixels(graphics(tui)[0]!)
      expect(width).toBe(128)
      const start = (width * 32 + index * 64 + 32) * 4
      expect([...pixels.slice(start, start + 3)]).toEqual([36, 121, 201])
    }
    await check(0)
    editor.setText(`${second} ${first}`)
    tui.mode.tui.renderNow(true)
    await check(1)
    editor.setText(`${first}.bak ${second}`)
    tui.mode.tui.renderNow(true)
    await tui.viewportUntil(() => graphics(tui).length === 1)
    expect(pngPixels(graphics(tui)[0]!).width).toBe(64)
    editor.setText(`describe ${second}`)
    tui.terminal.press(KEYS.enter)
    await tui.viewportUntil('path received')
    expect(graphics(tui)).toHaveLength(0)
    expect(t.model.calls[0]!.lastUserText).toBe(`describe ${second}`)
    expect(JSON.stringify(t.model.calls[0]!.prompt)).not.toContain('image/jpeg')
    expect(readFileSync(second)).toEqual(jpeg())
    await tui.mode.shutdown()
    expect([first, second].some((path) => existsSync(path))).toBe(false)
  },
)

imageTest(
  'switch during a clipboard image read discards the old session insertion',
  async () => {
    const t = createTestVela()
    const read = Promise.withResolvers<Uint8Array>()
    let started = false
    const tui = await startTui(t, {
      readClipboardImage: () => {
        started = true
        return read.promise
      },
    })
    await tui.started
    tui.terminal.press(pasteImageKey)
    await tui.until(() => started)
    await tui.mode.submit('/new')
    expect(tuiSession(tui).id).toBe('tui-new-1')
    read.resolve(blueImage())
    await read.promise
    tui.mode.tui.renderNow(true)
    expect(Reflect.get(tui.mode, 'editor').getText()).toBe('')
    expect(Reflect.get(Reflect.get(tui.mode, 'draft'), 'dir')).toBeUndefined()
    expect(graphics(tui)).toHaveLength(0)
  },
)

imageTest(
  'Kitty real read and MCP keep ordered pictures and one fold count live and on resume',
  async () => {
    const server = new McpServer({ name: 'pictures', version: '1' })
    const png = blueImage().toString('base64')
    server.registerTool(
      'pair',
      { description: 'two pictures', inputSchema: {} },
      async () => ({
        content: [
          { type: 'text', text: 'caption A\x1b]52;c;hidden\x07' },
          { type: 'image', mimeType: 'image/png', data: png },
          { type: 'text', text: 'caption B' },
          {
            type: 'image',
            mimeType: 'image/jpeg',
            data: jpeg().toString('base64'),
          },
          { type: 'text', text: 'caption C' },
        ],
      }),
    )
    const [client, side] = InMemoryTransport.createLinkedPair()
    await server.connect(side)
    const mcpCfg = { pictures: { command: 'unused', exposure: 'direct' } }
    const t = createTestVela({
      sessionId: 'tui',
      files: { '.vela/config.json': JSON.stringify({ mcpServers: mcpCfg }) },
      mcpAdapter: createRuntimeMcpAdapter({
        createTransport: async () => client,
      }),
      responses: [
        fauxToolCall('read', { path: 'blue.png' }),
        fauxToolCall('mcp__pictures__pair', {}),
        fauxText('pictures ready'),
      ],
    })
    writeFileSync(t.path('blue.png'), blueImage())
    for (const resume of [false, true]) {
      const tui = await startTui(t, { resume })
      let writes = ''
      tui.terminal.capture = (data) => {
        writes += data
      }
      tui.terminal.resize(100, 160)
      await tui.started
      if (!resume) tui.submit('show pictures')
      await tui.viewportUntil('pictures ready')
      await waitTurnIdle(t, tui)
      expect(tui.screen()).toContain(
        'read 1 file, called 1 MCP tool · 3 images',
      )
      expect(graphics(tui)).toHaveLength(0)
      clickRow(tui, screenRow(tui, '3 images'))
      await tui.viewportUntil(() => graphics(tui).length === 3)
      const ordered = tui.mode.tui
        .getScreenLines()
        .flatMap((line) =>
          line.includes('\x1b_G')
            ? ['image']
            : (stripTerminalSequences(line).match(/caption [ABC]/g) ?? []),
        )
      expect(ordered).toEqual([
        'image',
        'caption A',
        'image',
        'caption B',
        'image',
        'caption C',
      ])
      expect(graphics(tui)[1]).toContain(png)
      pngPixels(graphics(tui)[2]!)
      expect(tui.screen()).not.toContain(png.slice(0, 32))
      expect(writes).not.toContain('hidden')
      const start = screenRow(tui, 'caption A') + 1
      const end = screenRow(tui, 'caption C') + 1
      tui.terminal.press(`\x1b[<0;1;${start}M`)
      tui.terminal.press(`\x1b[<32;20;${end}M`)
      tui.terminal.press(`\x1b[<0;20;${end}m`)
      const copied = Buffer.from(
        writes.split('\x1b]52;c;').at(-1)!.split('\x07')[0]!,
        'base64',
      ).toString()
      expect(copied).toContain('caption B')
      expect(copied).not.toContain(png.slice(0, 32))
      tui.terminal.press('\x1b[102;6u')
      tui.terminal.type(png.slice(0, 32))
      await tui.viewportUntil('No matches')
      tui.terminal.press(KEYS.escape)
      tui.terminal.resize(36, 18)
      await tui.viewportUntil((rows) => rows.length === 18)
      tui.terminal.press(KEYS.pageUp)
      await tui.viewportUntil(() => graphics(tui).length > 0)
      for (const line of graphics(tui))
        expect(Number(/c=(\d+)/.exec(line)?.[1])).toBeLessThanOrEqual(34)
      tui.terminal.resize(100, 160)
      await tui.viewportUntil(() => graphics(tui).length === 3)
      writes = ''
      clickRow(tui, screenRow(tui, '3 images'))
      await tui.viewportUntil(() => !graphics(tui).length)
      expect(writes).toContain('a=d,d=a')
      tui.terminal.press(KEYS.ctrlO)
      await tui.viewportUntil(() => graphics(tui).length === 3)
      writes = ''
      await tui.mode.shutdown()
      expect(writes).toContain('a=d,d=A')
      expect(writes).not.toContain(png)
    }
  },
)

for (const protocol of ['kitty', 'iterm2', null] as const) {
  imageTest(
    `image-only message, attachment and clipboard honor effective ${protocol} capabilities`,
    async () => {
      const t = createTestVela({
        responses: [fauxText('image received'), fauxText('second received')],
      })
      const tui = await startTui(t, {
        readClipboardImage: async () => blueImage(),
      })
      let writes = ''
      tui.terminal.capture = (data) => {
        writes += data
      }
      await tui.started
      const effective = protocol === 'kitty' ? 'kitty' : null
      expect(getCapabilities().images).toBe(effective)
      const image = {
        type: 'image' as const,
        mimeType: 'image/png',
        data: blueImage().toString('base64'),
      }
      await tui.mode.submit('', [image])
      await tui.viewportUntil('image received')
      await waitTurnIdle(t, tui)
      await tui.mode.submit('with caption', [image])
      await tui.viewportUntil('second received')
      tui.terminal.resize(90, 110)
      tui.terminal.press(pasteImageKey)
      await tui.viewportUntil('vela-clipboard-')
      if (effective) await tui.viewportUntil(() => graphics(tui).length === 3)
      else {
        expect(tui.screen().match(/\[image png /g)).toHaveLength(2)
        expect(writes).not.toContain('\x1b]1337;File=')
        expect(graphics(tui)).toHaveLength(0)
      }
      expect(tui.screen()).not.toContain(image.data)
      tui.terminal.press(KEYS.ctrlC)
      await tui.viewportUntil(
        (rows) => !rows.join('').includes('vela-clipboard-'),
      )
      expect(graphics(tui)).toHaveLength(effective ? 2 : 0)
      await tui.mode.shutdown()
      expect(getCapabilities().images).toBe(protocol)
    },
    protocol,
  )
}

for (const action of ['submit', 'switch', 'clear'] as const) {
  imageTest(
    `a delayed draft conversion cannot undo ${action} or decode overflow`,
    async () => {
      const t = createTestVela({
        responses: action === 'submit' ? [fauxText('sent before decode')] : [],
      })
      const tui = await startTui(t, {
        readClipboardImage: async () => blueImage(),
      })
      await tui.started
      const editor = Reflect.get(tui.mode, 'editor')
      const pending: { worker: Worker; tiles: Uint8Array[] }[] = []
      const send = Worker.prototype.postMessage
      const pause = spyOn(Worker.prototype, 'postMessage').mockImplementation(
        function (this: Worker, job) {
          pending.push({ worker: this, tiles: job.tiles })
        },
      )
      try {
        tui.terminal.resize(14, 100)
        for (let i = 1; i <= 3; i++) {
          tui.terminal.press(pasteImageKey)
          await tui.until(
            () => editor.getText().split('vela-clipboard-').length === i + 1,
          )
        }
        const text = editor.getText().trim()
        tui.mode.tui.renderNow(true)
        expect(pending.length).toBe(1)
        const release = async () => {
          const { worker, tiles } = pending.shift()!
          const reply = once(worker, 'message')
          send.call(worker, { tiles })
          await reply
        }
        if (pending[0]!.tiles.length === 1) await release()
        expect(pending[0]!.tiles.length).toBe(2)
        if (action === 'switch') {
          await tui.mode.submit('/new')
          expect(tuiSession(tui).id).toBe('tui-new-1')
        } else if (action === 'clear') tui.terminal.press(KEYS.ctrlC)
        else {
          tui.terminal.press(KEYS.enter)
          await waitTurnIdle(t, tui)
          expect(t.model.calls[0]!.lastUserText).toBe(text)
        }
        await release()
        tui.mode.tui.renderNow(true)
        expect(graphics(tui)).toHaveLength(0)
        expect(pending).toHaveLength(0)
      } finally {
        pause.mockRestore()
      }
    },
  )
}

imageTest(
  'resumed inline files, malformed images and custom items stay ordered without leaking bytes',
  async () => {
    const t = createTestVela({ sessionId: 'tui' })
    const data = blueImage().toString('base64')
    const corrupt = blueImage().subarray(0, 35).toString('base64')
    await seedSessionStore(t, 'tui', (store) => {
      store.appendMessage({
        role: 'assistant',
        content: [
          {
            type: 'tool_call',
            toolCallId: 'result',
            toolName: 'read',
            input: { path: 'x' },
          },
        ],
      })
      store.appendMessage({
        role: 'tool',
        content: [
          {
            type: 'tool_result',
            toolCallId: 'result',
            toolName: 'read',
            output: {
              type: 'content',
              isError: true,
              value: [
                {
                  type: 'file',
                  mediaType: 'image/png',
                  data: { type: 'data', data },
                },
                { type: 'custom', providerOptions: {} },
                { type: 'image', mimeType: 'image/png', data: corrupt },
                {
                  type: 'file',
                  mediaType: 'image/png',
                  data: { type: 'url', url: 'https://example.invalid/no.png' },
                },
                { type: 'text', text: 'after invalid' },
                {
                  type: 'image',
                  mimeType: 'image/webp',
                  data: readFileSync(
                    new URL(
                      '../fixtures/images/quadrants.webp',
                      import.meta.url,
                    ),
                  ).toString('base64'),
                },
              ],
            },
          },
        ],
      })
      store.appendMessage({
        role: 'assistant',
        content: '![no fetch](https://example.invalid/no.png)',
      })
    })
    const tui = await startTui(t, { resume: true })
    tui.terminal.resize(100, 120)
    await tui.started
    await tui.viewportUntil('3 images')
    expect(graphics(tui)).toHaveLength(0)
    tui.terminal.press(KEYS.ctrlO)
    await tui.viewportUntil(() => graphics(tui).length === 2)
    expect(tui.screen()).toContain('[image png 35B]')
    expect(tui.screen()).toContain('after invalid')
    expect(tui.screen()).not.toContain(corrupt)
    expect(tui.screen()).not.toContain(data)
    pngPixels(graphics(tui)[1]!)
  },
)

for (const shape of ['native', 'mixed'] as const) {
  test(`resumed ${shape} tool image content never renders base64, including expanded output`, async () => {
    const data = blueImage().toString('base64')
    const t = createTestVela({ sessionId: 'tool-image-history' })
    await seedSessionStore(t, 'tool-image-history', (store) => {
      store.appendMessage({
        role: 'assistant',
        content: [
          {
            type: 'tool_call',
            toolCallId: 'picture',
            toolName: 'read',
            input: { path: 'picture.png' },
          },
        ],
      })
      store.appendMessage({
        role: 'tool',
        content: [
          {
            type: 'tool_result',
            toolCallId: 'picture',
            toolName: 'read',
            output: {
              type: 'content',
              value:
                shape === 'native'
                  ? [
                      {
                        type: 'file',
                        mediaType: 'image/png',
                        data: { type: 'data', data },
                      },
                    ]
                  : [
                      { type: 'image', mimeType: 'image/png', data },
                      { type: 'custom', providerOptions: {} },
                    ],
            } as never,
          },
        ],
      })
    })
    const tui = await startTui(t, {
      sessionId: 'tool-image-history',
      resume: true,
    })
    await tui.started
    expect(tui.screen()).toContain('[image png ')
    expect(tui.screen()).not.toContain(data.slice(0, 40))
  })
}

test('resumed hosted search renders its completed result', async () => {
  const t = createTestVela({ sessionId: 'hosted-search-history' })
  await seedSessionStore(t, 'hosted-search-history', (store) => {
    store.appendMessage({
      role: 'assistant',
      content: [
        {
          type: 'tool_call',
          toolCallId: 'hosted',
          toolName: 'web_search',
          input: { query: 'example' },
          providerExecuted: true,
        },
        {
          type: 'tool_result',
          toolCallId: 'hosted',
          toolName: 'web_search',
          output: { type: 'text', value: 'Hosted result evidence' },
        },
      ],
    })
  })
  const tui = await startTui(t, {
    sessionId: 'hosted-search-history',
    resume: true,
  })
  await tui.started
  expect(tui.screen()).toContain('Hosted result evidence')
})

test('ordinary JSON tool results keep file metadata in resumed history', async () => {
  const t = createTestVela({ sessionId: 'file-metadata' })
  await seedSessionStore(t, 'file-metadata', (store) => {
    store.appendMessage({
      role: 'assistant',
      content: [
        {
          type: 'tool_call',
          toolCallId: 'metadata',
          toolName: 'inspect',
          input: {},
        },
      ],
    })
    store.appendMessage({
      role: 'tool',
      content: [
        {
          type: 'tool_result',
          toolCallId: 'metadata',
          toolName: 'inspect',
          output: {
            type: 'json',
            value: { type: 'file', path: 'report.txt', size: 37 },
          },
        },
      ],
    })
  })
  const tui = await startTui(t, {
    sessionId: 'file-metadata',
    resume: true,
  })
  await tui.started
  expect(tui.screen()).toContain('report.txt')
  expect(tui.screen()).toContain('37')
  expect(tui.screen()).not.toContain('[image]')
})

for (const phase of ['live', 'resumed'] as const) {
  test(`${phase} tool JSON preserves image discriminators without image payloads`, async () => {
    const records = [
      {
        type: 'image',
        url: 'https://example.test/catalog/blue',
        caption: 'Blue catalog item',
      },
      {
        type: 'image',
        data: 'catalog-record-42',
        caption: 'Record without image MIME type',
      },
      {
        type: 'image',
        mimeType: 'image/png',
        caption: 'Metadata without payload',
      },
      {
        type: 'image',
        mimeType: 'image/png',
        data: { record: 42 },
        caption: 'Structured catalog record',
      },
      {
        type: 'image',
        image: 'catalog-reference-42',
        caption: 'Image property is domain metadata',
      },
    ]
    const payload = blueImage().toString('base64')
    const attachment = {
      type: 'image',
      mimeType: 'image/png',
      data: payload,
      caption: 'Embedded attachment metadata',
    }
    function catalog(
      vela: import('../../packages/vela/src/driver/extensions/types.ts').ExtensionAPI,
    ) {
      vela.registerTool({
        name: 'inspect',
        description: 'Return catalog metadata',
        inputSchema: z.object({}),
        execute: async () => ({ records, attachment }),
      })
    }
    const t = createTestVela({
      sessionId: 'tui',
      extensions: [catalog],
      responses:
        phase === 'live'
          ? [fauxToolCall('catalog_inspect', {}), fauxText('Catalog received')]
          : [fauxText('History continued')],
    })
    if (phase === 'resumed') {
      await seedSessionStore(t, 'tui', (store) => {
        store.appendMessage({
          role: 'assistant',
          content: [
            {
              type: 'tool_call',
              toolCallId: 'catalog',
              toolName: 'catalog_inspect',
              input: {},
            },
          ],
        })
        store.appendMessage({
          role: 'tool',
          content: [
            {
              type: 'tool_result',
              toolCallId: 'catalog',
              toolName: 'catalog_inspect',
              output: { type: 'json', value: { records, attachment } },
            },
          ],
        })
      })
    }
    const tui = await startTui(t, { resume: phase === 'resumed' })
    await tui.started
    tui.submit(
      phase === 'live'
        ? 'Inspect the catalog'
        : 'Continue saved catalog history',
    )
    await tui.until(() => t.model.pending() === 0)
    await waitTurnIdle(t, tui, 'tui', 1)
    if (phase === 'live') tui.terminal.press(KEYS.ctrlO)
    const screen = tui.screen()
    for (const record of records) expect(screen).toContain(record.caption)
    expect(screen).toContain('https://example.test/catalog/blue')
    expect(screen).toContain('catalog-record-42')
    expect(screen).toContain(attachment.caption)
    expect(screen).not.toContain(payload.slice(0, 32))
    expect(screen.match(/\[image/g)).toHaveLength(1)
    expect(screen).not.toContain('· 1 image')
  })
}

test('clipboard image paste inserts a private temp path, read sends the image, and shutdown removes it', async () => {
  const image = blueImage()
  let file = ''
  const t = createTestVela({
    responses: [
      (req) => {
        file = req.lastUserText.trim().slice('Describe '.length)
        expect(readFileSync(file)).toEqual(image)
        if (process.platform !== 'win32')
          expect(statSync(file).mode & 0o777).toBe(0o600)
        return fauxToolCall('read', { path: file })
      },
      (req) => {
        expect(JSON.stringify(req.prompt)).toContain('"mediaType":"image/png"')
        return fauxText('Clipboard image read')
      },
    ],
  })
  const tui = await startTui(t, { readClipboardImage: async () => image })
  await tui.started
  tui.terminal.type('Describe ')
  tui.terminal.press(pasteImageKey)
  await tui.until(() =>
    tui.mode.tui.render(100).join('').includes('vela-clipboard-'),
  )
  tui.terminal.press(KEYS.enter)
  await tui.until('Clipboard image read')
  tui.terminal.press(KEYS.ctrlO)
  expect(tui.screen()).toContain('[image png ')
  expect(tui.screen()).not.toContain(image.toString('base64'))
  tui.submit('/hotkeys')
  await tui.until(process.platform === 'win32' ? 'Alt+V paste' : 'Ctrl+V paste')
  await tui.mode.shutdown()
  expect(existsSync(file)).toBe(false)
})

test('ordinary bracketed text paste stays literal and does not query the image clipboard', async () => {
  let reads = 0
  const t = createTestVela({
    responses: [(req) => fauxText(`Received: ${req.lastUserText}`)],
  })
  const tui = await startTui(t, {
    readClipboardImage: async () => {
      reads++
      return undefined
    },
  })
  await tui.started
  tui.terminal.press('\x1b[200~héllo\nsecond line\x1b[201~')
  tui.terminal.press(KEYS.enter)
  await tui.until('Received: héllo')
  expect(t.model.calls[0]!.lastUserText).toBe('héllo\nsecond line')
  expect(reads).toBe(0)
})

test('an empty image clipboard leaves the editor text intact', async () => {
  let reads = 0
  const t = createTestVela({ responses: [fauxText('Text still works')] })
  const tui = await startTui(t, {
    readClipboardImage: async () => {
      reads++
      return undefined
    },
    readClipboardText: async () => undefined,
  })
  await tui.started
  tui.terminal.type('keep this')
  tui.terminal.press(pasteImageKey)
  await tui.until(() => reads === 1)
  tui.terminal.press(KEYS.enter)
  await tui.until('Text still works')
  expect(t.model.calls[0]!.lastUserText).toBe('keep this')
})

test('clipboard file paths are pasted as their paths and skip the image and text branches', async () => {
  const reads: string[] = []
  const t = createTestVela({
    responses: [(req) => fauxText(`Received: ${req.lastUserText}`)],
  })
  const tui = await startTui(t, {
    readClipboardFilePaths: async () => [
      '/tmp/report.pdf',
      '/tmp/two words.png',
    ],
    readClipboardImage: async () => {
      reads.push('image')
      return blueImage()
    },
    readClipboardText: async () => {
      reads.push('text')
      return 'clipboard text'
    },
  })
  await tui.started
  tui.terminal.type('read ')
  tui.terminal.press(pasteImageKey)
  await tui.until(() =>
    Reflect.get(tui.mode, 'editor').getText().includes('/tmp/two words.png'),
  )
  expect(reads).toEqual([])
  expect(tui.screen()).toContain('/tmp/report.pdf')
  tui.terminal.press(KEYS.enter)
  await tui.until('Received: read')
  expect(t.model.calls[0]!.lastUserText).toBe(
    'read /tmp/report.pdf\n/tmp/two words.png',
  )
})

test('a clipboard file path with a control character is refused with the paste notice', async () => {
  const reads: string[] = []
  const t = createTestVela({
    responses: [(req) => fauxText(`Received: ${req.lastUserText}`)],
  })
  const tui = await startTui(t, {
    readClipboardFilePaths: async () => ['/tmp/\x1b[31mred.png'],
    readClipboardImage: async () => {
      reads.push('image')
      return undefined
    },
    readClipboardText: async () => {
      reads.push('text')
      return 'clipboard text'
    },
  })
  await tui.started
  tui.terminal.type('keep this')
  tui.terminal.press(pasteImageKey)
  await tui.until(
    'Clipboard paste failed: Clipboard file path contains control characters',
  )
  expect(reads).toEqual([])
  expect(Reflect.get(tui.mode, 'editor').getText()).toBe('keep this')
  tui.terminal.press(KEYS.enter)
  await tui.until('Received: keep this')
  expect(t.model.calls[0]!.lastUserText).toBe('keep this')
})

test('in bash mode clipboard files are shell-quoted and space-separated', async () => {
  const t = createTestVela()
  const tui = await startTui(t, {
    readClipboardFilePaths: async () => ['/tmp/two words.png', "/tmp/it's.png"],
  })
  await tui.started
  tui.terminal.type('!ls ')
  tui.terminal.press(pasteImageKey)
  await tui.until(() =>
    Reflect.get(tui.mode, 'editor').getText().includes('two words.png'),
  )
  expect(Reflect.get(tui.mode, 'editor').getText()).toBe(
    `!ls '/tmp/two words.png' '/tmp/it'\\''s.png'`,
  )
  expect(t.model.calls).toHaveLength(0)
})

test('clipboard text fallback inserts literal text at the cursor and waits for Enter', async () => {
  const t = createTestVela({ responses: [fauxText('Clipboard text received')] })
  const tui = await startTui(t, {
    readClipboardImage: async () => undefined,
    readClipboardText: async () => 'héllo\nsecond line',
  })
  await tui.started
  tui.terminal.type('before after')
  for (let i = 0; i < 5; i++) tui.terminal.press('\x1b[D')
  tui.terminal.press(pasteImageKey)
  await tui.until('héllo')
  expect(t.model.calls).toHaveLength(0)
  tui.terminal.press(KEYS.enter)
  await tui.until('Clipboard text received')
  expect(t.model.calls[0]!.lastUserText).toBe('before héllo\nsecond lineafter')
})

test('a clipboard read failure shows a notice and keeps the editor usable', async () => {
  const t = createTestVela({ responses: [fauxText('Recovered')] })
  const tui = await startTui(t, {
    readClipboardImage: async () => {
      throw new Error('Clipboard disconnected')
    },
  })
  await tui.started
  tui.terminal.type('keep this')
  tui.terminal.press(pasteImageKey)
  await tui.until('Clipboard disconnected')
  tui.terminal.press(KEYS.enter)
  await tui.until('Recovered')
  expect(t.model.calls[0]!.lastUserText).toBe('keep this')
})

test('resumed image-only history has a short placeholder and never displays base64', async () => {
  const image = {
    type: 'image' as const,
    data: blueImage().toString('base64'),
    mimeType: 'image/png',
  }
  const t = createTestVela({
    sessionId: 'saved-images',
    responses: [fauxText('Saved image')],
  })
  await seedCliSession(t)
  await t.run('', { images: [image] })
  const tui = await startTui(t, {
    sessionId: 'saved-images',
    resume: true,
  })
  await tui.started
  expect(tui.screen()).toContain('[image png ')
  expect(tui.screen()).not.toContain(image.data)
  expect(tui.screen()).toContain('Saved image')
})

test('a prompt shows the user message, tool calls with results and the streamed answer', async () => {
  const t = createTestVela({
    files: { 'a.txt': 'hello from a' },
    responses: [
      fauxToolCall('read', { path: 'a.txt' }),
      fauxText('**The file** says hello'),
    ],
  })
  const tui = await startTui(t)
  await tui.started

  tui.submit('read a.txt')
  await tui.until('The file says hello')

  expect(tui.screen()).toContain('▸ read 1 file')
  tui.terminal.press(KEYS.ctrlO)
  const screen = tui.screen()
  expect(screen).toContain('read a.txt')
  expect(screen).toContain('hello from a')
  // Footer: session, model, thinking
  expect(screen).toContain('tui')
  expect(screen).toMatch(/faux.* · medium/)
  await waitTurnIdle(t, tui, 'tui', 1)
  expect(tui.screen()).not.toContain('Esc to interrupt)')
})

test('long streaming output follows the bottom, then preserves the reading position when scrolled up', async () => {
  const answer = (label: string) =>
    Array.from(
      { length: 36 },
      (_, index) => `**${label}-${index}** ${'streamed detail '.repeat(4)}`,
    ).join('\n\n')
  const t = createTestVela({
    responses: [
      fauxText(answer('first'), { reasoning: answer('thinking') }),
      fauxText(answer('second'), { reasoning: answer('second-thinking') }),
    ],
    faux: { chunkSize: 64 },
  })
  const tui = await startTui(t)
  await tui.started

  const viewport = tui.mode.tui as unknown as {
    mode: string
    viewportTop: number
    isFollowingOutput: boolean
    getScreenLines(): string[]
    scrollBy(lines: number): void
    scrollToBottom(): void
  }

  tui.submit('first long answer')
  await waitTurnIdle(t, tui, 'tui', 1)
  tui.mode.tui.renderNow(true)

  expect(viewport.mode).toBe('fullscreen')
  expect(viewport.isFollowingOutput).toBe(true)
  expect(viewport.getScreenLines().join('\n')).toContain('first-35')
  const bottom = viewport.viewportTop
  expect(bottom).toBeGreaterThan(0)

  viewport.scrollBy(-8)
  tui.mode.tui.renderNow(true)
  const readingPosition = viewport.viewportTop
  expect(readingPosition).toBeLessThan(bottom)
  expect(viewport.isFollowingOutput).toBe(false)

  tui.submit('second long answer')
  await waitTurnIdle(t, tui, 'tui', 2)
  tui.mode.tui.renderNow(true)

  expect(viewport.viewportTop).toBe(readingPosition)
  expect(viewport.isFollowingOutput).toBe(false)

  viewport.scrollToBottom()
  tui.mode.tui.renderNow(true)
  expect(viewport.isFollowingOutput).toBe(true)
})

test('a retried response keeps its partial text marked as failed, and the retry is a status line that clears (like pi)', async () => {
  const t = createTestVela({
    // A backoff long enough to see the line before the attempt resumes
    limits: { retryBaseMs: 800 },
    responses: [
      fauxStreamError('ECONNRESET', 'Half an ans'),
      fauxText('The full answer'),
    ],
  })
  const tui = await startTui(t)
  await tui.started

  tui.submit('hi')
  await tui.until('Request failed, retrying')
  await tui.until('The full answer')

  const screen = tui.screen()
  expect(screen).toContain('Half an ans')
  expect(screen).toContain('(response failed)')
  // The retry was a wait, not a chat message: it is gone once the attempt resumed (#566)
  expect(screen).not.toContain('Request failed, retrying')
  expect(screen.indexOf('Half an ans')).toBeLessThan(
    screen.indexOf('The full answer'),
  )
  await waitTurnIdle(t, tui, 'tui', 1)
  expect(tui.screen()).not.toContain('Request failed, retrying')
})

test('the status line goes back to thinking once the compaction ended (like pi)', async () => {
  const t = createTestVela({
    // Summarize before every request that has an earlier turn to replace
    limits: { summaryThreshold: 10 },
    responses: [
      fauxText('Answer 0', { usage: { input: 60_000 } }),
      fauxText('Answer 1', { usage: { input: 60_000 } }),
      fauxText('Answer 2', { usage: { input: 60_000 } }),
      fauxText('Answer 3', { usage: { input: 60_000 } }),
      // The request after the summary never answers, so the line stays as the summary left it
      fauxHang(),
    ],
    generate: [fauxSummary()],
    allowPendingResponses: true,
  })
  const tui = await startTui(t)
  await tui.started

  // A summary needs an earlier turn to replace (the last 6 messages stay), so build up history first
  for (let i = 0; i < 4; i++) {
    tui.submit(`question ${i}`)
    await tui.until(`Answer ${i}`)
    await waitTurnIdle(t, tui, 'tui', i + 1)
  }
  await tui.until(() => t.eventsOf('compaction_finished').length > 0)

  tui.submit('question 4')
  const spinner = () =>
    tui
      .screen()
      .split('\n')
      .find((line) => line.includes('(Esc to interrupt)'))
  // The summary is done: the request is what the line must describe (#570)
  await tui.until(() => spinner()?.includes('Thinking…') ?? false)
  expect(spinner()).not.toContain('Compacting')
})

test('Esc during post-turn compaction lets the next /compact run once idle', async () => {
  const t = createTestVela({
    limits: { summaryThreshold: 50_000 },
    responses: [
      fauxText('Earlier answer'),
      fauxText('Final answer', { usage: { input: 60_000 } }),
    ],
    generate: [fauxHang(), fauxSummary()],
  })
  await seedCliSession(t)
  await t.run('Earlier question')
  const tui = await startTui(t, { sessionId: t.sessionId, resume: true })
  await tui.started
  tui.submit('Final question')
  await tui.until(() => t.eventsOf('compaction_started').length === 1)
  await tui.until('Compacting context…')
  expect((await tuiSession(tui).refresh()).isRunning).toBe(true)
  tui.submit('/context')
  await tui.until('Estimated usage by category')
  tui.submit('/compact')
  await tui.until('A task is running')

  tui.terminal.press(KEYS.escape)
  await tui.until('Compaction failed: Compaction aborted')
  expect(tui.screen()).not.toContain('Compacting context…')
  await t.runtime.waitForIdle(t.sessionId)
  tui.submit('/compact')
  await tui.until('Manually compacted')
})

for (const action of ['interrupt', 'question', 'approval']) {
  test(`Esc consumed by ${action} does not count toward the idle Esc pair`, async () => {
    const t = createTestVela({
      extensions: action === 'question' ? ['builtin:collaboration'] : [],
      responses:
        action === 'interrupt'
          ? [fauxHang('Still working')]
          : action === 'approval'
            ? [fauxToolCall('read', { path: 'file.txt' })]
            : [
                fauxToolCall('wait_for_input', {
                  question: 'Which day?',
                  options: [
                    { id: 'mon', label: 'Monday' },
                    { id: 'fri', label: 'Friday' },
                  ],
                }),
                fauxText('Which day?'),
              ],
      toolApprovalCheck: (name) =>
        name === 'read' ? { requireApproval: true } : undefined,
    })
    const tui = await startTui(t)
    await tui.started
    tui.submit('Start')
    if (action === 'approval') {
      await tui.until('Approve tool "read"?')
      tui.terminal.press(KEYS.escape)
      await tui.until('Approval left pending')
    } else if (action === 'question') await tui.until('1. Monday')
    else await tui.until('Still working')

    tui.terminal.press(KEYS.escape)
    await tui.until('Interrupted')
    await waitTurnIdle(t, tui)
    const tree = spyOn(t.runtime.sessions, 'tree')
    tui.terminal.press(KEYS.escape)
    await Promise.resolve()
    expect(tree).not.toHaveBeenCalled()
    tui.terminal.press(KEYS.escape)
    await tui.until('Session Tree')
    expect(tree).toHaveBeenCalledTimes(1)
  })
}

test('Enter while running steers, Esc puts the queue back and aborts', async () => {
  const t = createTestVela({
    responses: [fauxHang('Let me see')],
    allowPendingResponses: true,
  })
  const tui = await startTui(t)
  await tui.started
  tui.submit('Take your time')
  await tui.until('Let me see')
  const session = tuiSession(tui)
  expect(session.isRunning).toBe(true)
  const clearQueue = spyOn(t.runtime.sessions, 'clearQueue')
  tui.terminal.press(KEYS.escape + KEYS.escape)
  expect(clearQueue).not.toHaveBeenCalled()

  tui.submit('one more thing')
  tui.submit('do this later')
  await tui.until('Steering: do this later')
  expect(session.snapshot?.queuedSteering).toEqual([
    'one more thing',
    'do this later',
  ])

  tui.terminal.press(KEYS.escape)
  await tui.until('Interrupted')
  await waitTurnIdle(t, tui, 'tui', 1)
  expect(session.snapshot?.queuedSteering ?? []).toEqual([])
  // The queued messages are back in the editor
  expect(tui.screen()).toContain('one more thing')
  expect(tui.screen()).toContain('do this later')
  tui.terminal.press(KEYS.escape)
  tui.terminal.press(KEYS.escape)
  expect(Reflect.get(tui.mode, 'editor').getText()).toBe(
    'one more thing\n\ndo this later',
  )
})

test('a steer typed while the model streams is answered in the same run', async () => {
  let tui!: Awaited<ReturnType<typeof startTui>>
  const t = createTestVela({
    responses: [
      () => {
        tui.submit('also this')
        return fauxText('first reply')
      },
      fauxText('second reply'),
    ],
  })
  tui = await startTui(t)
  await tui.started
  tui.submit('say something')
  await tui.until('second reply')
  expect(t.model.calls.map((c) => c.lastUserText)).toEqual([
    'say something',
    'also this',
  ])
})

test('the startup banner is text only and leaves the extension list to /extensions', async () => {
  const t = createTestVela({ extensions: [todo] })
  const tui = await startTui(t)
  await tui.started

  const banner = tui.screen()
  expect(banner).toMatch(/^ Vela v\S+ · session tui\n Esc interrupt /m)
  expect(banner).not.toContain('Extensions:')

  tui.submit('/extensions')
  // The same list is one command away
  await tui.until('[extensions]\n   todo\n     Commands: /todo')
})

test('the startup banner scrolls with the transcript and comes back on PageUp', async () => {
  // More markdown list rows than the 40-row fake terminal has room for below the dock
  const answer = Array.from({ length: 80 }, (_, i) => `- row ${i + 1}`)
    .concat('- THE END')
    .join('\n')
  const t = createTestVela({ responses: [fauxText(answer)] })
  const tui = await startTui(t)
  await tui.started
  // The banner is the transcript's first block, so it opens on screen like a pinned header did
  await tui.viewportUntil('Vela v')

  tui.submit('write the list')
  await tui.until('THE END')
  await tui.viewportUntil((rows) => rows.join('\n').includes('THE END'))
  const bottom = tui.viewport()
  // The newest output pushed the banner out of view, while the editor and footer stay docked
  expect(bottom.join('\n')).not.toContain('Vela v')
  expect(bottom.join('\n')).toMatch(/↑\d/)

  // Scrolling up reaches the banner again (one PageUp is one screen, so a few are needed)
  const showsBanner = () => tui.viewport().join('\n').includes('Vela v')
  for (let page = 0; page < 10 && !showsBanner(); page++) {
    tui.terminal.press(KEYS.pageUp)
    await Bun.sleep(40)
  }
  expect(tui.viewport().join('\n')).toContain('Vela v')

  // Ctrl+End returns to the latest output and follows it again
  tui.terminal.press(KEYS.ctrlEnd)
  await tui.viewportUntil((rows) => rows.join('\n').includes('THE END'))
  expect(tui.viewport().join('\n')).not.toContain('Vela v')
})

test('slash commands: CLI command output, extension commands and /hotkeys go to the chat', async () => {
  const t = createTestVela({ extensions: [todo] })
  const tui = await startTui(t)
  await tui.started

  tui.submit('/extensions')
  // Output a command prints line by line is joined into one block without blank lines
  await tui.until('[extensions]\n   todo\n     Commands: /todo')
  tui.submit('/todo buy milk')
  await tui.until('buy milk')
  tui.submit('/hotkeys')
  await tui.until(`${altLabel}+Up move queued messages back to the editor`)
  expect(tui.screen()).toContain('Esc twice')
})

test('the queue shortcut moves queued messages back into the editor, and the hint names the platform key', async () => {
  const t = createTestVela({
    responses: [fauxHang('Working on it')],
    allowPendingResponses: true,
  })
  const tui = await startTui(t)
  await tui.started
  tui.submit('take your time')
  await tui.until('Working on it')

  tui.submit('steer this')
  tui.submit('do this later')
  await tui.until('Steering: do this later')
  await tui.until(`${altLabel}+Up to edit queued messages`)

  tui.terminal.press(KEYS.altUp)
  await tui.until(
    () => (tuiSession(tui).snapshot?.queuedSteering.length ?? 0) === 0,
  )
  const editor = Reflect.get(tui.mode, 'editor') as { getText(): string }
  expect(editor.getText()).toContain('steer this')
  expect(editor.getText()).toContain('do this later')

  tui.terminal.press(KEYS.escape)
  await tui.until('Interrupted')
})

test('terminal control sequences in tool output are not written to the terminal', async () => {
  const t = createTestVela({
    files: { 'a.txt': 'x\x1b]0;PWNED\x07y\x1b[31mred\x1b]52;c;ZXZpbA==\x07' },
    responses: [fauxToolCall('read', { path: 'a.txt' }), fauxText('done')],
  })
  const tui = await startTui(t)
  await tui.started
  tui.submit('read a.txt')
  await tui.until('done')
  tui.terminal.press(KEYS.ctrlO)
  const raw = tui.mode.tui.render(100).join('\n')
  expect(raw).not.toContain(']0;PWNED')
  expect(raw).not.toContain(']52;')
  expect(tui.screen()).toContain('xyred')
})

test('SIGTERM shuts the TUI down like Ctrl+D', async () => {
  const t = createTestVela()
  const tui = await startTui(t)
  await tui.started
  process.emit('SIGTERM')
  await tui.mode.exited
  expect(tui.exited()).toBe(true)
  expect(process.listenerCount('SIGTERM')).toBe(0)
})

test('slash commands still run while the agent is busy instead of being steered', async () => {
  const t = createTestVela({
    responses: [fauxHang('Let me see')],
    allowPendingResponses: true,
  })
  const tui = await startTui(t)
  await tui.started
  tui.submit('Take your time')
  await tui.until('Let me see')
  tui.submit('/usage')
  await tui.until('Usage Summary')
  expect(tuiSession(tui).snapshot?.queuedSteering ?? []).toEqual([])
})

test('first-run setup replaces the model hint while it runs and restores it when cancelled', async () => {
  const t = createTestVela({})
  const agentDir = tempDir('vela-setup-hint-')
  try {
    const tui = await startTui(t, {
      configure: () => false,
      hasUsableModel: () => false,
      agentDir: agentDir.path,
    })
    await tui.until('Choose a provider')
    expect(tui.screen()).not.toContain('/model provider/id')
    tui.terminal.press(KEYS.escape)
    await tui.until('/model provider/id')
    await tui.started
  } finally {
    agentDir.cleanup()
  }
})

test('a setup wizard that fails restores the model hint', async () => {
  const t = createTestVela({})
  const agentDir = tempDir('vela-setup-failure-')
  try {
    const tui = await startTui(t, {
      configure: () => false,
      hasUsableModel: () => false,
      agentDir: agentDir.path,
    })
    await tui.until('Choose a provider')
    tui.terminal.press(KEYS.enter)
    await tui.until('API key')
    tui.terminal.press(KEYS.escape)
    await tui.until('/model provider/id')
    await tui.started
  } finally {
    agentDir.cleanup()
  }
})

test('model and thinking selectors; Shift+Tab cycles thinking', async () => {
  const big = createFauxModel({ modelId: 'big' })
  const plain = createFauxModel({ modelId: 'plain' })
  const provider: ProviderDefinition = {
    models: [{ id: 'big', contextWindow: 32_768 }, { id: 'plain' }],
    createModel: (id) => (id === 'big' ? big : plain),
  }
  const t = createTestVela({ model: 'fake/big', providers: { fake: provider } })
  const tui = await startTui(t)
  await tui.started
  const session = tuiSession(tui)

  tui.terminal.press(KEYS.ctrlL)
  await tui.until('Select Model')
  expect(tui.screen()).toContain('fake/big ✓')
  // The cursor starts on the current model
  tui.terminal.press(KEYS.down)
  tui.terminal.press(KEYS.enter)
  await tui.until('Model: fake/plain')
  expect(session.modelInfo?.ref).toBe('fake/plain')

  tui.submit('/thinking')
  await tui.until('Thinking level')
  tui.terminal.press(KEYS.down)
  tui.terminal.press(KEYS.enter)
  await tui.until(() => session.thinkingLevel === 'high')

  tui.terminal.press(KEYS.shiftTab)
  await tui.until(() => session.thinkingLevel === 'xhigh')
})

test('the model picker filters as you type; Ctrl+P cycles through enabledModels', async () => {
  const models = ['big', 'plain', 'other'].map((id) =>
    createFauxModel({ modelId: id }),
  )
  const provider: ProviderDefinition = {
    models: [{ id: 'big' }, { id: 'plain' }, { id: 'other' }],
    createModel: (id) => models.find((m) => m.modelId === id) as never,
  }
  const t = createTestVela({ model: 'fake/big', providers: { fake: provider } })
  const tui = await startTui(t, { enabledModels: ['fake/big', 'oth*'] })
  await tui.started
  const session = tuiSession(tui)

  tui.terminal.press(KEYS.ctrlL)
  await tui.until('Select Model')
  tui.terminal.type('pla')
  await tui.until(() => !tui.screen().includes('fake/other'))
  tui.terminal.press(KEYS.enter)
  await tui.until('Model: fake/plain')

  // plain is not in enabledModels: cycling starts from the first scoped model
  tui.terminal.press(KEYS.ctrlP)
  await tui.until(() => session.modelInfo?.ref === 'fake/big')
  tui.terminal.press(KEYS.ctrlP)
  await tui.until(() => session.modelInfo?.ref === 'fake/other')
  tui.terminal.press(KEYS.ctrlP)
  await tui.until(() => session.modelInfo?.ref === 'fake/big')
})

test('Ctrl+S saves the selected model as the user default for fresh sessions', async () => {
  const dir = tempDir()
  const agentDir = join(dir.path, 'profile')
  const configPath = join(agentDir, 'config.json')
  const config = { model: 'fake/big', thinkingLevel: 'high' }
  await Bun.write(configPath, JSON.stringify(config))
  const runtime = createRuntime({
    agentDir,
    hostEnv: {},
    mcp: false,
    providers: {
      fake: {
        models: [{ id: 'big' }, { id: 'plain' }],
        createModel: (id) => createFauxModel({ modelId: id }),
      },
    },
  })
  try {
    const tui = await startTui(runtime, { cwd: dir.path })
    await tui.started

    tui.terminal.press(KEYS.ctrlL)
    await tui.until('Select Model')
    expect(tui.screen()).toContain('Ctrl+S switch & save default')
    expect(tui.screen()).toContain('Current: fake/big')
    expect(tui.screen()).toContain('User default: fake/big')
    tui.terminal.press(KEYS.down)
    tui.terminal.press(KEYS.enter)
    await tui.until('Model: fake/plain')
    expect(await Bun.file(configPath).json()).toEqual(config)

    tui.submit('/model')
    await tui.until('Select Model')
    expect(tui.screen()).toContain('Current: fake/plain')
    expect(tui.screen()).toContain('User default: fake/big')
    tui.terminal.press('\x13') // Ctrl+S on the already active model
    await tui.until('Saved user default: fake/plain')
    expect(await Bun.file(configPath).json()).toEqual({
      ...config,
      model: 'fake/plain',
    })

    await runtime.sessions.create({
      id: 'fresh',
      location: { environment: 'local', cwd: dir.path },
    })
    expect((await runtime.sessions.inspect('fresh')).modelInfo?.ref).toBe(
      'fake/plain',
    )
  } finally {
    await stopTuis()
    await runtime.dispose()
    dir.cleanup()
  }
})

test('the thinking picker saves a startup level only on Ctrl+S', async () => {
  const dir = tempDir()
  const agentDir = join(dir.path, 'profile')
  const configPath = join(agentDir, 'config.json')
  const config = { model: 'fixture/plain', thinkingLevel: 'low' }
  await Bun.write(configPath, JSON.stringify(config))
  await Bun.write(
    join(dir.path, '.vela/config.json'),
    JSON.stringify({ model: 'fixture/reasoner' }),
  )
  const runtime = createRuntime({
    trustOverride: () => true,
    agentDir,
    hostEnv: {},
    mcp: false,
    providers: {
      fixture: {
        models: [
          { id: 'plain', reasoning: false },
          { id: 'reasoner', reasoning: true },
        ],
        createModel: (id) => createFauxModel({ modelId: id }),
      },
    },
  })
  try {
    const tui = await startTui(runtime, { cwd: dir.path })
    await tui.started
    tui.submit('/thinking')
    await tui.until('Thinking level')
    expect(tui.screen()).toContain('Ctrl+S switch & save default')
    tui.terminal.press(KEYS.down)
    tui.terminal.press(KEYS.enter)
    await tui.until('thinking: medium')
    expect(await Bun.file(configPath).json()).toEqual(config)

    tui.submit('/thinking')
    await tui.until('Thinking level')
    expect(tui.screen()).toContain('Current: medium')
    expect(tui.screen()).toContain('User default: low')
    tui.terminal.press('\x13')
    await tui.until('Saved user default: medium')
    expect(await Bun.file(configPath).json()).toEqual({
      ...config,
      thinkingLevel: 'medium',
    })
    tui.submit('/new')
    await tui.until('tui-new-1')
    expect((await runtime.sessions.inspect('tui-new-1')).thinkingLevel).toBe(
      'medium',
    )

    await stopTuis()
    const plain = await startTui(runtime, { cwd: agentDir, sessionId: 'plain' })
    await plain.started
    plain.submit('/thinking')
    await plain.until('Thinking level')
    expect(plain.screen()).toContain('Current: off')
    expect(plain.screen()).toContain('User default: medium')
    expect(plain.screen()).toContain('off ✓')
    plain.terminal.press(KEYS.escape)
    expect(await Bun.file(configPath).json()).toEqual({
      ...config,
      thinkingLevel: 'medium',
    })
  } finally {
    await stopTuis()
    await runtime.dispose()
    dir.cleanup()
  }
})

test('the thinking picker keeps the session level when saving the user default fails', async () => {
  const t = createTestVela()
  const tui = await startTui(t)
  await tui.started
  tui.submit('/thinking')
  await tui.until('Thinking level')
  await Bun.write(t.dataPath('settings.json'), '{}')
  tui.terminal.press(KEYS.down)
  tui.terminal.press('\x13')
  await tui.until('Could not save user default')
  expect(tui.screen()).toContain('Switched this session to high')
  expect(tui.screen()).not.toContain('Saved user default')
  expect((await t.runtime.sessions.inspect('tui')).thinkingLevel).toBe('high')
  expect(t.exists('config.json')).toBe(false)
})

test('the model picker reports a failed save and keeps the switched session model', async () => {
  const t = createTestVela({
    model: 'fake/big',
    providers: {
      fake: {
        models: [{ id: 'big' }, { id: 'plain' }],
        createModel: (id) => createFauxModel({ modelId: id }),
      },
    },
  })
  const tui = await startTui(t)
  await tui.started
  tui.submit('/model')
  await tui.until('Select Model')
  // A legacy file appears while the picker is open, so saving a new config is refused.
  await Bun.write(t.dataPath('settings.json'), '{}')
  tui.terminal.type('plain')
  tui.terminal.press('\x13') // Ctrl+S
  await tui.until('Could not save user default')
  expect(tui.screen()).toContain('Switched this session to fake/plain')
  expect(tui.screen()).not.toContain('Saved user default')
  expect(tuiSession(tui).modelInfo?.ref).toBe('fake/plain')
  expect(t.exists('config.json')).toBe(false)
})

test('/login stores an API key or runs an OAuth sign-in; /logout removes it', async () => {
  const opened: string[] = []
  const provider: ProviderDefinition = {
    apiKeyLogin: true,
    oauth: {
      name: 'Sign in with Fake',
      async login(interaction) {
        interaction.notify({
          type: 'auth_url',
          url: 'https://fake.example/auth',
        })
        const code = await interaction.prompt({
          type: 'manual_code',
          message: 'Paste the code',
        })
        return {
          type: 'oauth',
          access: code,
          refresh: 'r',
          expires: Date.now() + 3_600_000,
        }
      },
    },
    authSource: (credential) => credential && 'auth.json',
    createModel: () => createFauxModel(),
  }
  const t = createTestVela({ providers: { fake: provider } })
  const tui = await startTui(t, { openBrowser: (url) => opened.push(url) })
  await tui.started

  tui.submit('/login fake')
  await tui.until('Sign in to fake')
  // Second option: enter an API key
  tui.terminal.press(KEYS.down)
  tui.terminal.press(KEYS.enter)
  await tui.until('API key for fake')
  // The key is masked while typed
  tui.terminal.type('sk-test')
  await tui.until('*******')
  expect(tui.screen()).not.toContain('sk-test')
  tui.terminal.press(KEYS.enter)
  await tui.until('Signed in to fake')
  expect(tui.screen()).not.toContain('sk-test')
  expect(
    (await t.runtime.loginProviders()).find((p) => p.provider === 'fake'),
  ).toEqual({
    provider: 'fake',
    oauth: 'Sign in with Fake',
    apiKey: true,
    source: 'auth.json',
  })

  tui.submit('/login fake')
  await tui.until('Sign in to fake')
  tui.terminal.press(KEYS.enter)
  await tui.until('Paste the code')
  expect(opened).toEqual(['https://fake.example/auth'])
  expect(tui.screen()).toContain('https://fake.example/auth')
  tui.submit('the-token')
  await tui.until(() => tui.screen().split('Signed in to fake').length === 3)

  tui.submit('/logout fake')
  await tui.until('Removed the stored credential for fake')
  expect(
    (await t.runtime.loginProviders()).find((p) => p.provider === 'fake')
      ?.source,
  ).toBeUndefined()

  // Esc cancels a sign-in
  tui.submit('/login fake')
  await tui.until('Sign in to fake')
  tui.terminal.press(KEYS.enter)
  await tui.until('Paste the code')
  tui.terminal.press(KEYS.escape)
  await tui.until('Login cancelled')
})

test('/name, /new and /resume switch between saved sessions', async () => {
  const t = createTestVela({
    responses: [fauxText('answer in the first session')],
  })
  const tui = await startTui(t, { sessionId: 'first' })
  await tui.started
  tui.submit('Hi there')
  await tui.until('answer in the first session')
  await waitTurnIdle(t, tui, 'first', 1)
  tui.submit('/name greeting')
  await tui.until('Session name: greeting')

  tui.submit('/new')
  await tui.until('session tui-new-1')
  expect(tui.screen()).not.toContain('answer in the first session')

  tui.submit('/resume')
  await tui.until('Resume Session')
  expect(tui.screen()).toContain('greeting')
  tui.terminal.press(KEYS.enter)
  await tui.until('Resumed session greeting')
  // The history is drawn again
  expect(tui.screen()).toContain('answer in the first session')
  expect(tui.screen()).toContain('Hi there')
})

test('-r picks a standalone workspace session and excludes group and channel threads in the same folder', async () => {
  const t = createTestVela({
    responses: ['old answer', 'group answer', 'channel answer'].map((s) =>
      fauxText(s),
    ),
  })
  await t.ready()
  const runTurn = async (id: string, text: string) => {
    await t.runtime.prompt(id, { text })
    await t.runtime.waitForIdle(id)
  }
  const location = { environment: 'local' as const, cwd: t.cwd }
  await t.runtime.sessions.create({ id: 'old', kind: 'work', location })
  await runTurn('old', 'old question')
  const hub = await t.runtime.sessions.create({ kind: 'hub', location })
  await t.runtime.sessions.create({
    id: 'group-topic',
    kind: 'topic',
    parentSessionId: hub.id,
    location,
  })
  await runTurn('group-topic', 'group-only question')
  await t.runtime.sessions.create({ id: 'bound', location })
  await runTurn('bound', 'channel-only question')
  await t.runtime.bindings.upsert({
    channel: 'fixture',
    externalId: 'dm',
    sessionId: 'bound',
    kind: 'direct',
  })
  const tui = await startTui(t, { pick: true })
  await tui.until('Resume Session')
  expect(tui.screen()).not.toContain('group-only question')
  expect(tui.screen()).not.toContain('channel-only question')
  tui.terminal.press(KEYS.enter)
  await tui.started
  await tui.until('old answer')
  expect(tui.screen()).toContain('session old')
})

test('Ctrl+C clears the editor, twice exits; Ctrl+D on an empty editor exits', async () => {
  const t = createTestVela()
  const tui = await startTui(t)
  await tui.started
  tui.terminal.type('draft')
  await tui.until('draft')
  tui.terminal.press(KEYS.ctrlC)
  await tui.until(() => !tui.screen().includes('draft'))
  expect(tui.exited()).toBe(false)

  tui.terminal.press(KEYS.ctrlD)
  await tui.mode.exited
  expect(tui.exited()).toBe(true)
})

test('@ suggests files in the working directory (fd found on PATH, like pi)', async () => {
  const t = createTestVela({ files: { 'src/alpha-file.ts': 'export {}\n' } })
  const tui = await startTui(t)
  await tui.started

  tui.terminal.type('read @alpha')
  await tui.until('src/alpha-file.ts')
})

test('switching session updates command and file completion to its workspace', async () => {
  const t = createTestVela({
    files: {
      'other/.vela/prompts/othercmd.md': 'Only in the other session',
      'other/scope-file.txt': 'content',
    },
  })
  await t.ready()
  await t.runtime.sessions.create({
    id: 'tui-new-1',
    location: { environment: 'local', cwd: join(t.cwd, 'other') },
  })
  const tui = await startTui(t)
  await tui.started
  tui.submit('/new')
  await tui.until('session tui-new-1')
  tui.terminal.type('/otherc')
  await tui.until('Only in the other session')
  tui.terminal.press(KEYS.ctrlC)
  tui.terminal.type('read @scope-file')
  await tui.until('scope-file.txt')
  expect(tui.screen()).not.toContain('other/scope-file.txt')
})

test('/ suggests prompt templates (with their argument hint) and skills as skill:<name>', async () => {
  const t = createTestVela({
    files: {
      '.vela/prompts/fixbug.md':
        '---\ndescription: Fix a bug\nargument-hint: <file>\n---\nFix $1',
    },
    skills: [
      { name: 'reviewer', description: 'Review a change', body: 'Review' },
    ],
  })
  const tui = await startTui(t)
  await tui.started

  tui.terminal.type('/fixb')
  await tui.until('<file> — Fix a bug')
  tui.terminal.press(KEYS.ctrlC)
  tui.terminal.type('/skill:rev')
  await tui.until('skill:reviewer')
})

test('idle Esc pairs require consecutive presses under 500 ms in the same empty editor', async () => {
  const t = createTestVela()
  const tui = await startTui(t)
  await tui.started
  const tree = spyOn(t.runtime.sessions, 'tree')
  const esc = () => tui.terminal.press(KEYS.escape)
  const before = tui.screen()
  esc()
  expect(tui.screen()).toBe(before)
  tui.terminal.press(KEYS.down)
  esc()
  tui.terminal.press(KEYS.pageUp)
  esc()
  tui.terminal.type('x')
  tui.terminal.press('\x7f')
  esc()
  await tui.mode.submit('/new')
  esc()
  const answer = tui.mode.input('Cancel me')
  await tui.until('Cancel me')
  esc()
  expect(await answer).toBeUndefined()
  esc()
  tui.terminal.type('/tre')
  await tui.until('Move to another point')
  esc()
  expect(tui.screen()).not.toContain('Move to another point')
  esc()
  esc()
  expect(Reflect.get(tui.mode, 'editor').getText()).toBe('/tre')
  tui.terminal.press(KEYS.ctrlC)
  tui.terminal.type('!echo unsent')
  // Legacy Alt+Esc sends the same bytes as two batched Esc presses.
  tui.terminal.press(KEYS.escape + KEYS.escape)
  expect(Reflect.get(tui.mode, 'editor').getText()).toBe('!echo unsent')
  esc()
  esc()
  tui.terminal.press('\x1b[27;1:2u') // Kitty auto-repeat is not a second press.
  await Promise.resolve()
  expect(tree).not.toHaveBeenCalled()

  const clock = spyOn(performance, 'now')
  try {
    clock.mockReturnValue(1000)
    esc()
    clock.mockReturnValue(1500)
    esc()
    await Promise.resolve()
    expect(tree).not.toHaveBeenCalled()
    tui.terminal.press('\x1b[27;1:3u') // Key release between two presses.
    clock.mockReturnValue(1999)
    esc()
  } finally {
    clock.mockRestore()
  }
  await tui.until('No messages in this session yet')
  expect(tree).toHaveBeenCalledTimes(1)
  expect(tree).toHaveBeenCalledWith('tui-new-1')
  tui.terminal.press(KEYS.escape + KEYS.escape)
  await tui.until(
    () => tui.screen().match(/No messages in this session yet/g)?.length === 2,
  )
  expect(tree).toHaveBeenCalledTimes(2)
  expect(t.model.calls).toHaveLength(0)
})

test('/tree moves to an earlier message and puts it back in the editor; /fork and /clone switch to a copy', async () => {
  const t = createTestVela({
    responses: [fauxText('first answer'), fauxText('second answer')],
  })
  const tui = await startTui(t, { sessionId: 'tree' })
  await tui.started
  tui.submit('first question')
  await tui.until('first answer')
  await waitTurnIdle(t, tui, 'tree', 1)
  tui.submit('second question')
  await tui.until('second answer')
  await waitTurnIdle(t, tui, 'tree', 2)

  const before = await t.runtime.sessions.tree('tree')
  tui.terminal.press(KEYS.escape)
  tui.terminal.press(KEYS.escape)
  await tui.until('Session Tree')
  expect(tui.screen()).toMatch(/second answer.*← current/)
  tui.terminal.press(KEYS.up)
  tui.terminal.press(KEYS.escape)
  await tui.until(() => !tui.screen().includes('Session Tree'))
  expect(await t.runtime.sessions.tree('tree')).toEqual(before)
  expect(t.model.calls).toHaveLength(2)
  tui.terminal.press(KEYS.escape)
  tui.terminal.press(KEYS.up)
  expect(Reflect.get(tui.mode, 'editor').getText()).toBe('second question')
  tui.terminal.press(KEYS.down)

  tui.submit('/tree')
  await tui.until('Session Tree')
  expect(tui.screen()).toContain('← current')
  // Up from the leaf (second answer) to the second question
  tui.terminal.press(KEYS.up)
  tui.terminal.press(KEYS.enter)
  await tui.until('Move here')
  tui.terminal.press(KEYS.enter)
  await tui.until('Moved in the session tree')
  expect(tui.screen()).not.toContain('second answer')
  expect(
    entriesToMessages((await t.runtime.sessions.tree('tree')).branch),
  ).toHaveLength(2)
  expect(tui.screen()).toContain('second question')

  tui.terminal.press(KEYS.ctrlC)
  tui.submit('/clone')
  await tui.until('Cloned to a new session')
  expect(tui.screen()).toContain('session tui-new-1')
  expect(tui.screen()).toContain('first answer')
  expect((await t.runtime.sessions.get('tui-new-1'))?.parentSessionId).toBe(
    'tree',
  )

  tui.submit('/fork')
  await tui.until('Fork from before')
  tui.terminal.press(KEYS.enter)
  await tui.until('Forked to a new session')
  expect(tui.screen()).toContain('session tui-new-2')
  expect(
    entriesToMessages((await t.runtime.sessions.tree('tui-new-2')).branch),
  ).toEqual([])
})

test('custom messages show as a labeled block only with display: true (like pi)', async () => {
  function shownExt(
    vela: import('../../packages/vela/src/driver/extensions/types.ts').ExtensionAPI,
  ) {
    vela.on('before_agent_start', () => ({
      message: {
        customType: 'reminder',
        content: 'Shown reminder',
        display: true,
      },
    }))
  }
  function hiddenExt(
    vela: import('../../packages/vela/src/driver/extensions/types.ts').ExtensionAPI,
  ) {
    vela.on('before_agent_start', () => ({
      message: {
        customType: 'hidden',
        content: 'Hidden context',
        display: false,
      },
    }))
  }
  const t = createTestVela({
    extensions: [shownExt, hiddenExt],
    responses: [fauxText('Noted')],
  })
  const tui = await startTui(t)
  await tui.started

  tui.submit('hello')
  await tui.until('Noted')
  const screen = tui.screen()
  expect(screen).toContain('[reminder]')
  expect(screen).toContain('Shown reminder')
  expect(screen).not.toContain('Hidden context')
})

test('a resumed session shows custom messages the same way', async () => {
  const t = createTestVela()
  await seedSessionStore(t, 'saved', (store) => {
    store.appendCustomMessage(
      { role: 'user', content: 'Shown reminder' },
      { customType: 'reminder', display: true },
    )
    store.appendCustomMessage(
      { role: 'user', content: 'Hidden context' },
      { customType: 'hidden', display: false },
    )
  })

  const tui = await startTui(t, { sessionId: 'saved', resume: true })
  await tui.started
  await tui.until('Resumed session')
  const screen = tui.screen()
  expect(screen).toContain('[reminder]')
  expect(screen).toContain('Shown reminder')
  expect(screen).not.toContain('Hidden context')
})

test('a folded turn shows paused reasoning and totals across sequential shell calls, then resumes reasoning', async () => {
  const first = Promise.withResolvers<void>()
  const second = Promise.withResolvers<void>()
  let calls = 0
  const t = createTestVela({
    extensions: [
      function gate(vela) {
        vela.on('tool_call', async () => {
          calls += 1
          await (calls === 1 ? first.promise : second.promise)
        })
      },
    ],
    responses: [
      fauxToolCall(
        'bash',
        { command: 'echo first' },
        { reasoning: 'First plan' },
      ),
      fauxToolCall(
        'bash',
        { command: 'echo second' },
        { reasoning: 'Second plan' },
      ),
      { reasoning: 'Consider the results', hang: true },
    ],
    allowPendingResponses: true,
  })
  const tui = await startTui(t)
  await tui.started
  try {
    tui.submit('run two commands, then think')
    await tui.until(() => calls === 1)
    expect(tui.screen()).toMatch(/▸ Thought for \d+s, 1 shell command/)
    first.resolve()
    await tui.until(() => calls === 2)
    expect(tui.screen()).toMatch(/▸ Thought for \d+s, 2 shell commands/)
    expect(
      t.eventsIn('tui').filter((event) => event.type === 'tool_finished'),
    ).toHaveLength(1)
    second.resolve()
    await tui.until('▸ Thinking for')
    expect(tui.screen()).toMatch(/▸ Thinking for \d+s, 2 shell commands/)
    expect(tui.screen()).toMatch(/Thinking… \(Esc to interrupt\)/)
    expect(tui.screen()).not.toContain('Running bash…')
    expect(tui.screen()).not.toContain('Consider the results')
    await t.runtime.stop('tui')
    await waitTurnIdle(t, tui)
    expect(tui.screen()).toMatch(/▾ Thought for \d+s, ran 2 shell commands/)
  } finally {
    first.resolve()
    second.resolve()
    await t.runtime.stop('tui')
  }
})

test('the tool spinner waits for parallel siblings before returning to thinking', async () => {
  const first = Promise.withResolvers<void>()
  const second = Promise.withResolvers<void>()
  const t = createTestVela({
    extensions: [
      function gate(vela) {
        for (const [name, release] of [
          ['first', first.promise],
          ['second', second.promise],
        ] as const) {
          vela.registerTool({
            name,
            description: 'Wait for a controlled release',
            inputSchema: z.object({}),
            executionMode: 'parallel',
            execute: async () => {
              await release
              return 'released'
            },
          })
        }
      },
    ],
    responses: [
      [fauxToolCall('gate_first', {}), fauxToolCall('gate_second', {})],
      fauxHang(),
    ],
    allowPendingResponses: true,
  })
  const tui = await startTui(t)
  await tui.started
  try {
    tui.submit('run two parallel calls')
    await tui.viewportUntil('Running gate_second…')
    second.resolve()
    await tui.viewportUntil('Running gate_first…')
    first.resolve()
    await tui.viewportUntil('Thinking… (Esc to interrupt)')
  } finally {
    first.resolve()
    second.resolve()
    await t.runtime.stop('tui')
  }
})

test('a running turn keeps its bash output folded; opening the turn shows it streaming with a live clock', async () => {
  const t = createTestVela({
    responses: [
      fauxToolCall('bash', {
        command: 'seq 1 12; echo out$((1+1)); sleep 1; echo end$((2+2))',
      }),
      fauxText('all done'),
    ],
  })
  const tui = await startTui(t)
  await tui.started

  tui.submit('count')
  // While it runs the turn is one line and no output shows (the command line itself reads
  // `out$((1+1))`, so `out2` and `4` can only come from the output)
  await tui.until('▸ 1 shell command')
  expect(tui.screen()).not.toContain('out2')
  expect(tui.screen()).not.toContain('end4')
  // Opening the turn streams the partial output and a live clock
  tui.terminal.press(KEYS.ctrlO)
  await tui.until('out2')
  expect(tui.screen()).not.toContain('end4')
  await tui.until('Elapsed')
  await tui.until('all done')

  const screen = tui.screen()
  expect(screen).toContain('$ seq 1 12')
  expect(screen).toContain('end4')
  expect(screen).toMatch(/Took \d+\.\ds/)
})

/** Click a screen row the way a terminal sends it (SGR press + release on the same cell). */
function clickRow(
  tui: Awaited<ReturnType<typeof startTui>>,
  row: number,
): void {
  tui.mode.tui.renderNow(true)
  tui.terminal.press(`\x1b[<0;2;${row + 1}M`)
  tui.terminal.press(`\x1b[<0;2;${row + 1}m`)
}

/** The 0-based screen row holding `text`, after flushing the current frame */
function screenRow(
  tui: Awaited<ReturnType<typeof startTui>>,
  text: string,
): number {
  tui.mode.tui.renderNow(true)
  const row = tui.mode.tui
    .getScreenLines()
    .map((line) => stripTerminalSequences(line))
    .findIndex((line) => line.includes(text))
  if (row === -1) throw new Error(`No screen row for: ${text}`)
  return row
}

test('a turn folds its thinking and tool calls into one line above the answer', async () => {
  const t = createTestVela({
    files: { 'a.txt': 'needle in the haystack\n' },
    responses: [
      fauxToolCall(
        'read',
        { path: 'a.txt' },
        { reasoning: 'Read the haystack' },
      ),
      fauxToolCall('bash', { command: 'echo done' }, { reasoning: 'Check it' }),
      fauxToolCall('ls', { path: '.' }, { reasoning: 'List the folder' }),
      fauxText('Found it', { reasoning: 'Wrap up' }),
    ],
  })
  const tui = await startTui(t, {
    configure: async (s) => {
      await s.configure({ cwd: t.cwd, tools: ['+ls'] })
      return true
    },
  })
  await tui.started

  tui.submit('find the needle')
  await tui.until('Found it')
  await waitTurnIdle(t, tui, 'tui', 1)
  const screen = tui.screen()
  expect(screen).toMatch(
    /▸ Thought for \d+s, read 1 file, listed 1 directory, ran 1 shell command/,
  )
  expect(screen).toContain('Found it')
  expect(screen).not.toContain('Read the haystack')
  expect(screen).not.toContain('needle in the haystack')
  expect(screen).not.toContain('$ echo done')

  // Ctrl+O opens every turn, and closes it again
  tui.terminal.press(KEYS.ctrlO)
  expect(tui.screen()).toContain('Read the haystack')
  expect(tui.screen()).toContain('$ echo done')
  expect(tui.screen()).toContain('needle in the haystack')
  tui.terminal.press(KEYS.ctrlO)
  expect(tui.screen()).not.toContain('Read the haystack')
  expect(tui.screen()).toContain('Found it')
})

test('the running spinner sits one blank line under the turn line, not two', async () => {
  const t = createTestVela({
    responses: [{ reasoning: 'Weigh the options', hang: true }],
    allowPendingResponses: true,
  })
  const tui = await startTui(t)
  await tui.started

  tui.submit('say something')
  await tui.until('(Esc to interrupt)')
  await tui.until('▸ Thinking for')
  const lines = tui.screen().split('\n')
  const fold = lines.findIndex((line) =>
    line.trimStart().startsWith('▸ Thinking for'),
  )
  const spinner = lines.findIndex((line) => line.includes('(Esc to interrupt)'))
  expect(fold).toBeGreaterThanOrEqual(0)
  // The loader draws its own blank line: an extra spacer left a two-row gap above it
  expect(lines[fold + 1]?.trim()).toBe('')
  expect(spinner).toBe(fold + 2)
})

test('clicking a turn line opens that turn alone; Ctrl+O still opens all of them', async () => {
  const t = createTestVela({
    responses: [
      fauxToolCall(
        'bash',
        { command: 'echo first' },
        { reasoning: 'First turn thinking' },
      ),
      fauxText('First answer'),
      fauxToolCall(
        'bash',
        { command: 'echo second' },
        { reasoning: 'Second turn thinking' },
      ),
      fauxText('Second answer'),
    ],
  })
  const tui = await startTui(t)
  await tui.started

  tui.submit('one')
  await tui.until('First answer')
  await waitTurnIdle(t, tui, 'tui', 1)
  tui.submit('two')
  await tui.until('Second answer')
  await waitTurnIdle(t, tui, 'tui', 2)
  expect(tui.screen()).not.toContain('First turn thinking')

  clickRow(tui, screenRow(tui, 'ran 1 shell command'))
  expect(tui.screen()).toContain('First turn thinking')
  expect(tui.screen()).toContain('$ echo first')
  expect(tui.screen()).not.toContain('Second turn thinking')

  tui.terminal.press(KEYS.ctrlO)
  expect(tui.screen()).toContain('Second turn thinking')
})

test('text before a tool call folds away; the turn keeps its last text', async () => {
  const t = createTestVela({
    responses: [
      {
        reasoning: 'Plan it',
        text: 'Let me look first',
        toolCalls: [{ name: 'bash', input: { command: 'echo took' } }],
      },
      fauxText('All done'),
    ],
  })
  const tui = await startTui(t)
  await tui.started

  tui.submit('go')
  await tui.until('All done')
  expect(tui.screen()).not.toContain('Let me look first')
  expect(tui.screen()).toContain('All done')
  tui.terminal.press(KEYS.ctrlO)
  expect(tui.screen()).toContain('Let me look first')
})

test('Ctrl+T hides thinking inside an open turn, and the fold stays open', async () => {
  const t = createTestVela({
    responses: [
      fauxToolCall(
        'bash',
        { command: 'echo hi' },
        { reasoning: 'Think about it' },
      ),
      fauxText('Answered'),
    ],
  })
  const tui = await startTui(t)
  await tui.started

  tui.submit('go')
  await tui.until('Answered')
  tui.terminal.press(KEYS.ctrlO)
  expect(tui.screen()).toContain('Think about it')
  tui.terminal.press('\x14')
  expect(tui.screen()).not.toContain('Think about it')
  expect(tui.screen()).toContain('$ echo hi')
  tui.terminal.press('\x14')
  expect(tui.screen()).toContain('Think about it')
})

test('Ctrl+T remembers thinking visibility for resumed and new turns across terminal launches', async () => {
  const t = createTestVela({
    responses: [
      { reasoning: 'First thought', text: 'First answer' },
      { reasoning: 'Second thought', text: 'Second answer' },
    ],
  })
  const config = { thinkingLevel: 'medium', tools: ['+grep'] }
  const profile = Bun.file(t.dataPath('config.json'))
  const preferences = Bun.file(t.dataPath('cli-preferences.json'))
  await Bun.write(profile, JSON.stringify(config))
  const first = await startTui(t)
  await first.started
  first.submit('First turn')
  await first.until('First answer')
  await waitTurnIdle(t, first)
  first.terminal.press(KEYS.ctrlO)
  expect(first.screen()).toContain('First thought')
  first.terminal.press('\x14')
  expect(await preferences.json()).toEqual({ hideThinkingBlock: true })
  await first.mode.shutdown()

  const reopened = await startTui(t, { resume: true })
  await reopened.started
  expect(reopened.screen()).toContain('First answer')
  reopened.terminal.press(KEYS.ctrlO)
  expect(reopened.screen()).not.toContain('First thought')
  reopened.submit('Second turn')
  await reopened.until('Second answer')
  await waitTurnIdle(t, reopened, 'tui', 2)
  expect(reopened.screen()).not.toContain('Second thought')
  reopened.terminal.press('\x14')
  expect(reopened.screen()).toContain('First thought')
  expect(reopened.screen()).toContain('Second thought')
  expect(await preferences.json()).toEqual({ hideThinkingBlock: false })
  expect(await profile.text()).toBe(JSON.stringify(config))
})

test('a failed tool call stays inside its turn in live and resumed sessions', async () => {
  const t = createTestVela({
    responses: [
      fauxToolCall('bash', { command: 'exit 7' }),
      fauxText('The command exited'),
    ],
  })
  for (const resume of [false, true]) {
    const tui = await startTui(t, { resume })
    await tui.started
    if (!resume) {
      tui.submit('run the command')
      await waitTurnIdle(t, tui)
    }
    await tui.until('The command exited')
    expect(tui.screen()).toContain('▸ ran 1 shell command')
    expect(tui.screen()).not.toContain('$ exit 7')
    expect(tui.screen()).not.toContain('Command exited with code 7')

    tui.terminal.press(KEYS.ctrlO)
    expect(tui.screen()).toContain('$ exit 7')
    expect(tui.screen()).toContain('Command exited with code 7')
    await tui.mode.shutdown()
  }
})

for (const initiallyExpanded of [false, true]) {
  test(`an upstream error preserves the fold and Ctrl+O when expanded=${initiallyExpanded}`, async () => {
    const error = 'connection lost mid-reply (unexpected EOF)'
    const t = createTestVela({
      files: { 'output.txt': 'Tool output before failure' },
      responses: [
        fauxToolCall('read', { path: 'output.txt' }),
        { reasoning: 'Checking the output', streamError: error },
      ],
      limits: { maxRetries: 0 },
    })
    const tui = await startTui(t)
    await tui.started
    if (initiallyExpanded) tui.terminal.press(KEYS.ctrlO)
    tui.submit('inspect the file')
    await waitTurnIdle(t, tui)

    function expectFold(expanded: boolean) {
      const screen = tui.screen()
      expect(screen).toContain(`Error: ${error}`)
      expect(screen).toContain('Check the error above and retry')
      expect(screen).toContain(`${expanded ? '▾' : '▸'} Thought for`)
      expect(screen.includes('Tool output before failure')).toBe(expanded)
      expect(screen.includes('Checking the output')).toBe(expanded)
    }
    expectFold(initiallyExpanded)
    tui.terminal.press(KEYS.ctrlO)
    expectFold(!initiallyExpanded)
    tui.terminal.press(KEYS.ctrlO)
    expectFold(initiallyExpanded)
  })
}

test('resuming a failed turn keeps its tool output collapsible and its error visible', async () => {
  const error = 'connection lost mid-reply (unexpected EOF)'
  const t = createTestVela({
    responses: [
      fauxToolCall('bash', { command: 'echo fold-me' }),
      { reasoning: 'Checking the output', streamError: error },
      fauxText('Follow-up answer'),
    ],
    limits: { maxRetries: 0 },
  })
  const live = await startTui(t)
  await live.started
  live.submit('run the command')
  await waitTurnIdle(t, live)
  live.submit('follow up')
  await waitTurnIdle(t, live, 'tui', 2)
  await live.mode.shutdown()

  const tui = await startTui(t, { resume: true })
  await tui.started
  const screen = tui.screen()
  expect(screen).toContain('▸ ran 1 shell command')
  expect(screen).not.toContain('$ echo fold-me')
  expect(screen).toContain(`Error: ${error}`)
  expect(screen).toContain('Check the error above and retry')
  expect(screen.indexOf(error)).toBeLessThan(screen.indexOf('follow up'))
  tui.terminal.press(KEYS.ctrlO)
  expect(tui.screen()).toContain('$ echo fold-me')
  tui.terminal.press(KEYS.ctrlO)
  expect(tui.screen()).not.toContain('$ echo fold-me')
  expect(tui.screen()).toContain(error)
})

test('a thinking-only turn opens initially and can be folded by key or click', async () => {
  const t = createTestVela({
    responses: [{ reasoning: 'Only thinking here' }],
  })
  const tui = await startTui(t)
  await tui.started

  tui.submit('just think')
  await waitTurnIdle(t, tui)
  expect(tui.screen()).toContain('Only thinking here')
  tui.terminal.press(KEYS.ctrlO)
  expect(tui.screen()).toContain('▸ Thought for')
  expect(tui.screen()).not.toContain('Only thinking here')
  clickRow(tui, screenRow(tui, 'Thought for'))
  expect(tui.screen()).toContain('Only thinking here')
  clickRow(tui, screenRow(tui, 'Thought for'))
  expect(tui.screen()).not.toContain('Only thinking here')
})

test('the first Ctrl+O folds an interrupted read and the next opens all turns', async () => {
  const t = createTestVela({
    files: { 'notes.txt': 'first line\nsecond line\n' },
    responses: [
      { reasoning: 'Earlier thought', text: 'Earlier answer' },
      fauxToolCall(
        'read',
        { path: 'notes.txt' },
        { reasoning: 'Inspect notes' },
      ),
      fauxHang(),
      { reasoning: 'Later thought', text: 'Later answer' },
    ],
  })
  const tui = await startTui(t)
  await tui.started
  tui.submit('first')
  await waitTurnIdle(t, tui)
  tui.submit('read notes')
  await tui.until(() => t.model.calls.length === 3)
  tui.terminal.press(KEYS.escape)
  await tui.until('Interrupted')
  await waitTurnIdle(t, tui, 'tui', 2)

  function expectRead(open: boolean, thinking = open) {
    const screen = tui.screen()
    expect(screen).toContain('Earlier answer')
    expect(screen).toContain('read 1 file')
    expect(screen).toContain('Interrupted')
    expect(screen.includes('second line')).toBe(open)
    expect(screen.includes('Inspect notes')).toBe(thinking)
  }
  expectRead(true)
  expect(tui.screen()).not.toContain('Earlier thought')
  tui.terminal.press(KEYS.ctrlO)
  expectRead(false)
  expect(tui.screen()).not.toContain('Earlier thought')
  tui.terminal.press(KEYS.ctrlO)
  expectRead(true)
  expect(tui.screen()).toContain('Earlier thought')
  tui.terminal.press('\x14')
  expectRead(true, false)
  tui.terminal.press('\x14')
  expectRead(true)

  clickRow(tui, screenRow(tui, 'read 1 file'))
  expectRead(false)
  expect(tui.screen()).toContain('Earlier thought')
  tui.submit('last')
  await waitTurnIdle(t, tui, 'tui', 3)
  expect(tui.screen()).toContain('Later thought')
  clickRow(tui, screenRow(tui, 'read 1 file'))
  expectRead(true)
  expect(tui.screen()).toContain('Later thought')
  tui.terminal.press(KEYS.ctrlO)
  expectRead(false)
  expect(tui.screen()).not.toContain('Later thought')
  expect(tui.screen()).toContain('Later answer')
})

test('a tool-only interruption can be folded live and after resume', async () => {
  const t = createTestVela({
    files: { 'a.txt': 'saved tool output' },
    responses: [fauxToolCall('read', { path: 'a.txt' }), fauxHang()],
  })
  for (const resume of [false, true]) {
    const tui = await startTui(t, { resume })
    await tui.started
    if (!resume) {
      tui.submit('read')
      await tui.until(() => t.model.calls.length === 2)
      tui.terminal.press(KEYS.escape)
      await tui.until('Interrupted')
      await waitTurnIdle(t, tui)
    }
    expect(tui.screen()).toContain('saved tool output')
    tui.terminal.press(KEYS.ctrlO)
    expect(tui.screen()).toContain('▸ read 1 file')
    expect(tui.screen()).not.toContain('saved tool output')
    tui.terminal.press(KEYS.ctrlO)
    expect(tui.screen()).toContain('saved tool output')
    clickRow(tui, screenRow(tui, 'read 1 file'))
    expect(tui.screen()).not.toContain('saved tool output')
    tui.terminal.press(KEYS.ctrlO)
    expect(tui.screen()).toContain('saved tool output')
    await tui.mode.shutdown()
  }
})

test('a resumed turn shows that it thought, with no recorded duration', async () => {
  const t = createTestVela({ sessionId: 'saved-thinking' })
  await seedSessionStore(t, 'saved-thinking', (store) => {
    store.appendMessage({
      role: 'assistant',
      content: [{ type: 'thinking', text: 'Saved thinking' }],
    })
    store.appendMessage({
      role: 'assistant',
      content: [{ type: 'text', text: 'Saved answer' }],
    })
  })

  const tui = await startTui(t, {
    sessionId: 'saved-thinking',
    resume: true,
  })
  await tui.started
  await tui.until('Saved answer')
  expect(tui.screen()).toContain('▸ Thought')
  expect(tui.screen()).not.toContain('Saved thinking')
})

test('a ! command during a run keeps the turn in one fold', async () => {
  const t = createTestVela({
    responses: [
      fauxToolCall('bash', { command: 'echo first' }),
      fauxText('Answered'),
    ],
    faux: { chunkDelayMs: 60 },
  })
  const tui = await startTui(t)
  await tui.started

  tui.submit('go')
  await tui.until(() => tuiSession(tui).isRunning)
  tui.submit('!echo manual-output')
  await tui.until('manual-output')
  await tui.until('Answered')
  await waitTurnIdle(t, tui, 'tui', 1)

  // The prompt keeps one fold; the manual command's output sits outside it
  const screen = tui.screen()
  expect(
    screen.match(/[▸▾] (?:Thought|ran|read|called|searched|listed|edited)/g),
  ).toHaveLength(1)
  expect(screen).toContain('ran 1 shell command')
  expect(screen).toContain('$ echo manual-output')
})

test('edit shows the diff of its change', async () => {
  const t = createTestVela({
    files: { 'a.txt': 'one\ntwo\nthree\n' },
    responses: [
      fauxToolCall('edit', {
        path: 'a.txt',
        edits: [{ oldText: 'two', newText: 'TWO' }],
      }),
      fauxText('edited'),
    ],
  })
  const tui = await startTui(t)
  await tui.started

  tui.submit('edit it')
  await tui.until('edited')
  expect(tui.screen()).toContain('▸ edited 1 file')

  tui.terminal.press(KEYS.ctrlO)
  const screen = tui.screen()
  expect(screen).toContain('edit a.txt')
  expect(screen).toContain('-2 two')
  expect(screen).toContain('+2 TWO')
  expect(screen).toContain(' 1 one')
  // The model's summary line is replaced by the diff
  expect(screen).not.toContain('Successfully replaced')
})

test('a write and an edit are counted in the fold, never announced as [audit] notices', async () => {
  const t = createTestVela({
    files: { 'a.txt': 'one\n' },
    responses: [
      fauxToolCall('write', { path: 'b.txt', content: 'two' }),
      fauxToolCall('edit', {
        path: 'a.txt',
        edits: [{ oldText: 'one', newText: 'ONE' }],
      }),
      fauxText('written'),
    ],
  })
  const tui = await startTui(t)
  await tui.started

  tui.submit('write then edit')
  await tui.until('written')
  expect(tui.screen()).toContain('▸ edited 2 files')
  expect(tui.screen()).not.toContain('[audit]')

  tui.terminal.press(KEYS.ctrlO)
  const screen = tui.screen()
  expect(screen).toContain('write b.txt')
  expect(screen).toContain('edit a.txt')
  expect(screen).not.toContain('[audit]')
})

test('/copy copies the last answer to the clipboard (like pi)', async () => {
  const t = createTestVela({
    responses: [
      fauxText('The **answer**'),
      fauxToolCall('read', { path: 'missing.txt' }),
      fauxText(''),
    ],
  })
  const copied: string[] = []
  const tui = await startTui(t, {
    copyToClipboard: async (text) => {
      copied.push(text)
    },
  })
  await tui.started

  tui.submit('/copy')
  await tui.until('No answer to copy yet')

  tui.submit('question')
  await tui.until('answer')
  await waitTurnIdle(t, tui, 'tui', 1)
  // A later step with only a tool call and no text doesn't hide the last answer
  tui.submit('again')
  await waitTurnIdle(t, tui, 'tui', 2)
  tui.submit('/copy')
  await tui.until('Copied the last answer to the clipboard')
  expect(copied).toEqual(['The **answer**'])
})

test('!cmd runs a shell command in its own block and sends the output with the next message; !!cmd does not send it (like pi)', async () => {
  const t = createTestVela({
    responses: [(req) => fauxText(`model saw: ${JSON.stringify(req.prompt)}`)],
  })
  const tui = await startTui(t)
  await tui.started

  tui.submit('!echo vis$((1+1))')
  await tui.until('vis2')
  await tui.until(() => !tuiSession(tui).isBashRunning)
  tui.submit('!!echo hid$((2+2)); exit 4')
  await tui.until('(exit 4)')
  const screen = tui.screen()
  expect(screen).toContain('$ echo vis$((1+1))')
  expect(screen).toContain('hid4')

  tui.submit('hello')
  await tui.until('model saw')
  await waitTurnIdle(t, tui, 'tui', 1)
  const answer = entriesToMessages(
    (await t.runtime.sessions.tree('tui')).branch,
  ).at(-1)
  expect(JSON.stringify(answer)).toContain('vis2')
  expect(JSON.stringify(answer)).not.toContain('hid4')
})

test('a ! command started after Ctrl+O follows the expanded setting', async () => {
  const t = createTestVela()
  const tui = await startTui(t)
  await tui.started

  tui.terminal.press(KEYS.ctrlO)
  tui.submit('!seq 1 25')
  await tui.until('seq 1 25')
  await tui.until(() => !tuiSession(tui).isBashRunning)
  const screen = tui.screen()
  expect(screen).not.toContain('earlier lines')
  expect(screen).toMatch(/^\s*2$/m)
})

test('Esc cancels a running ! command', async () => {
  const t = createTestVela()
  const tui = await startTui(t)
  await tui.started

  tui.submit('!echo waiting; sleep 10')
  await tui.until('waiting')
  expect(tui.screen()).toContain('Esc to cancel')
  tui.terminal.press(KEYS.escape)
  await tui.until('(cancelled)')
  await tui.until(() => !tuiSession(tui).isBashRunning)
  const tree = spyOn(t.runtime.sessions, 'tree')
  tui.terminal.press(KEYS.escape)
  await Promise.resolve()
  expect(tree).not.toHaveBeenCalled()
})

test('a resumed session shows edit diffs and ! commands again', async () => {
  const t = createTestVela({
    sessionId: 'saved',
    files: { 'a.txt': 'one\ntwo\n' },
    responses: [
      fauxToolCall('edit', {
        path: 'a.txt',
        edits: [{ oldText: 'two', newText: 'TWO' }],
      }),
      fauxText('edited'),
    ],
  })
  await seedCliSession(t)
  await t.run('edit it')
  await t.runtime.sessions.execBash('saved', 'echo from-bang')

  const tui = await startTui(t, { sessionId: 'saved', resume: true })
  await tui.started
  await tui.until('Resumed session')
  tui.terminal.press(KEYS.ctrlO)
  const screen = tui.screen()
  expect(screen).toContain('+2 TWO')
  expect(screen).toContain('$ echo from-bang')
  expect(screen).toContain('from-bang')
})

test('a resumed session shows only the current branch of the tree, with its ! commands and branch summary', async () => {
  const t = createTestVela({
    sessionId: 'saved',
    responses: [fauxText('first answer'), fauxText('left answer')],
    generate: [fauxSummary()],
  })
  await seedCliSession(t)
  await t.run('first question')
  await t.run('left question')
  const first = (await t.runtime.sessions.tree('saved')).branch.find(
    (entry) => entry.type === 'message' && entry.message.role === 'assistant',
  )!
  await t.runtime.sessions.navigateTree('saved', first.id, { summarize: true })
  await t.runtime.sessions.execBash('saved', 'echo on-branch')

  const tui = await startTui(t, { sessionId: 'saved', resume: true })
  await tui.started
  await tui.until('Resumed session')
  const screen = tui.screen()
  expect(screen).toContain('first answer')
  expect(screen).toContain('Summary of the conversation branch you left')
  expect(screen).toContain('$ echo on-branch')
  expect(screen).not.toContain('left answer')
})

test('Ctrl+B moves the running bash call to the background; the footer counts it and /tasks lists it', async () => {
  const t = createTestVela({
    responses: [
      fauxToolCall('bash', {
        command:
          'X=OUT; echo "READY-$X"; until [ -f go ]; do sleep 0.02; done; echo "DONE-$X"',
      }),
      fauxText('Still working while it runs.'),
      (request) =>
        fauxText(
          `The exit arrived: ${request.lastUserText.includes('DONE-OUT')}`,
        ),
    ],
  })
  const tui = await startTui(t)
  await tui.started
  tui.terminal.type('start a slow check')
  tui.terminal.press(KEYS.enter)
  // The turn folds its process: open it to watch the command's output
  tui.terminal.press(KEYS.ctrlO)
  await tui.until('READY-OUT')
  tui.terminal.press(KEYS.ctrlB)
  // The row settles with the job's id, the footer counts it, and the run keeps going.
  await tui.until('Command was manually moved to the background with ID: bg-1.')
  await tui.until('1 background task · bg-1')
  await tui.until('Still working while it runs.')
  // The editor still takes input while the job runs.
  tui.terminal.type('typed while it runs')
  expect(Reflect.get(tui.mode, 'editor').getText()).toBe('typed while it runs')
  tui.terminal.press(KEYS.ctrlC)
  tui.submit('/tasks')
  await tui.until(() => /bg-1 · running[\s\S]*READY-OUT/.test(tui.screen()))
  // The exit starts its own turn; the footer drops the count and the list is empty.
  await Bun.write(t.path('go'), '')
  await tui.until('The exit arrived: true', 5000)
  await tui.until(() => !tui.screen().includes('background task · bg-1'))
  await waitTurnIdle(t, tui, 'tui', 2)
  tui.submit('/tasks')
  await tui.until('bg-1 · exited (0)')
  tui.terminal.press(KEYS.ctrlB)
  await tui.until('No foreground command to background')
})

test('Ctrl+B before the first prompt says nothing is running instead of refusing the session', async () => {
  const t = createTestVela()
  const tui = await startTui(t)
  await tui.started
  tui.terminal.press(KEYS.ctrlB)
  await tui.until('No foreground command to background')
  expect(tui.screen()).not.toContain('Background commands are not enabled')
})
