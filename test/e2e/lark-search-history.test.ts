import { afterEach, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createRuntime } from '@glows777/vela'
import { DaemonLarkHost } from '../../packages/vela/src/daemon/lark-host.ts'
import {
  createFauxModel,
  fauxText,
  fauxToolCall,
} from '../../packages/vela/src/testing/core/index.ts'
import { fakeLark, historyMessage, larkEvent } from '../support/lark.ts'

const dirs: string[] = []
const disposers: (() => Promise<void>)[] = []

afterEach(async () => {
  for (const dispose of disposers.splice(0).reverse()) {
    await dispose().catch(() => {})
  }
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
})

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  dirs.push(dir)
  return dir
}

async function until(condition: () => boolean) {
  const deadline = Date.now() + 5000
  while (!condition()) {
    if (Date.now() > deadline)
      throw new Error('Timed out waiting for history search')
    await Bun.sleep(5)
  }
}

test('history search bounds pages, matches and characters and uses the logical group in channels and restarted topics', async () => {
  const agentDir = tempDir('vela-search-hist-')
  const fake = fakeLark()
  const calls: {
    chatId: string
    startTime: string
    endTime: string
    pageToken?: string
    limit: number
  }[] = []
  let mode: 'scan' | 'matches' | 'characters' | 'scope' | 'denied' = 'scan'
  fake.transport.searchMessages = async (chatId, options) => {
    calls.push({ chatId, ...options })
    if (mode === 'denied')
      throw new Error('Lark 99991672: history permission denied')
    const page = Number(options.pageToken ?? 0)
    if (mode === 'scope')
      return {
        items: [
          historyMessage(
            `${chatId}-fact`,
            'ou_bob',
            `${chatId} cobalt`,
            '1760000099000',
          ),
        ],
      }
    return {
      items: Array.from({ length: 50 }, (_, index) => {
        const offset = page * 50 + index
        return historyMessage(
          `m-${offset}`,
          'ou_bob',
          mode === 'scan'
            ? offset === 73
              ? 'COBALT chosen'
              : 'other discussion'
            : mode === 'characters'
              ? `cobalt ${'x'.repeat(12000)}`
              : `cobalt ${offset}`,
          String(1760000099000 - offset * 1000),
        )
      }),
      pageToken: String(page + 1),
    }
  }
  const query = {
    keyword: 'cobalt',
    start_time: '2025-10-09T08:00:00Z',
    end_time: '2025-10-09T09:00:00Z',
  }
  const search = () => fauxToolCall('lark_search_history', query)
  const answer = (
    req: import('../../packages/vela/src/testing/core/faux.ts').FauxRequest,
  ) => fauxText(req.toolResults.at(-1)?.output ?? 'missing result')

  const model = createFauxModel({
    responses: [
      search(),
      answer,
      search(),
      answer,
      search(),
      answer,
      search(),
      answer,
      search(),
      answer,
      search(),
      answer,
    ],
  })
  const runtime = createRuntime({
    agentDir,
    defaultModel: model,
    hostEnv: {},
    mcp: false,
  })
  const host = new DaemonLarkHost(runtime, {
    agentDir,
    hostEnv: {},
    logger: { info() {}, warn() {}, error() {}, debug() {} },
    transport: fake.transport,
  })
  disposers.push(async () => {
    await host.stop()
    await runtime.dispose()
  })
  await runtime.ready()
  await host.sync(
    {
      lark: {
        appId: 'bot',
        owners: ['ou_alice'],
        chats: ['oc_group', 'oc_other'],
      },
    },
    true,
  )

  let serial = 0
  async function run(chatId = 'oc_group', topic = false) {
    const count = fake.sent.length
    fake.deliver(
      larkEvent({
        message_id: `search-${++serial}`,
        chat_id: chatId,
        ...(topic ? { root_id: 'root', thread_id: 'thread' } : {}),
      }),
    )
    await until(() => fake.sent.length > count)
    return fake.sent.at(-1)!.text.replace(/^<at[^>]*><\/at> /, '')
  }
  const scan = JSON.parse(await run())
  const request = model.calls[0]!
  expect(request.tools).toEqual(
    expect.arrayContaining([
      'session_start',
      'session_forward',
      'session_message',
      'timers',
      'subscriptions',
      'memory',
      'todo',
      'background_stop',
      'web_fetch',
      'skip_reply',
    ]),
  )
  expect(request.tools).not.toContain('wait_for_input')
  const tools = request.system.split('<tools>')[1]!.split('</tools>')[0]!
  for (const name of request.tools) expect(tools).toContain(`- ${name}: `)
  expect(tools).toContain(
    '- lark_search_history: Search group history by keyword or time range.',
  )
  expect(tools).not.toContain('matchCounts')
  expect(scan.scanned).toBe(250)
  expect(scan.matches).toHaveLength(1)
  expect(scan.matches[0].text).toBe('COBALT chosen')
  expect(scan.truncated).toBe(true)
  expect(scan.scannedRange).toEqual({
    newest: '2025-10-09T08:54:59.000Z',
    oldest: '2025-10-09T08:50:50.000Z',
  })
  expect(scan.coverage).toContain('topic roots')
  expect(scan.coverage).toContain('end_time')
  expect(calls).toHaveLength(5)
  expect(calls.map((call) => call.pageToken)).toEqual([
    undefined,
    '1',
    '2',
    '3',
    '4',
  ])
  expect(
    calls.every(
      (call) =>
        call.chatId === 'oc_group' &&
        call.limit === 50 &&
        call.startTime === String(Date.parse(query.start_time) / 1000) &&
        call.endTime === String(Date.parse(query.end_time) / 1000),
    ),
  ).toBe(true)
  mode = 'matches'
  calls.length = 0
  const matches = JSON.parse(await run())
  expect(matches.matches).toHaveLength(20)
  expect(matches.truncated).toBe(true)
  expect(calls).toHaveLength(1)
  mode = 'characters'
  const characters = JSON.parse(await run())
  expect(characters.matches.length).toBeGreaterThan(0)
  expect(JSON.stringify(characters).length).toBeLessThanOrEqual(20000)
  expect(characters.truncated).toBe(true)
  mode = 'scope'
  calls.length = 0
  const topic = JSON.parse(await run('oc_other', true))
  expect(topic.matches[0].text).toBe('oc_other cobalt')
  expect(calls[0]?.chatId).toBe('oc_other')
  // A fresh physical session id must still resolve the topic's original group.
  fake.deliver(
    larkEvent({
      message_id: 'restart',
      chat_id: 'oc_other',
      root_id: 'root',
      thread_id: 'thread',
      content: '{"text":"!restart"}',
    }),
  )
  await until(() => fake.sent.some((item) => item.text.includes('Restarted')))
  const restarted = JSON.parse(await run('oc_other', true))
  expect(restarted.matches[0].text).toBe('oc_other cobalt')
  expect(calls.every((call) => call.chatId === 'oc_other')).toBe(true)
  const topicBindings = await runtime.bindings.list({ channel: 'lark' })
  expect(
    topicBindings.some(
      (b) =>
        b.externalId === 'oc_other' && b.threadId === 'thread' && b.sessionId,
    ),
  ).toBe(true)
  mode = 'denied'
  expect(await run()).toContain('history permission denied')
})

test('history reports exact returned sender counts and ISO times without implying thread-reply coverage', async () => {
  const agentDir = tempDir('vela-search-counts-')
  const fake = fakeLark()
  fake.transport.searchMessages = async () => ({
    items: [
      {
        ...historyMessage('bot-result', 'bot', 'cobalt', '1792342356643'),
        sender: { id: 'bot', sender_type: 'app' },
      },
      historyMessage('human', 'ou_alice', 'cobalt', '1792340069462'),
      {
        ...historyMessage('unknown', 'unclassified', 'cobalt', '1792340069000'),
        sender: undefined,
      },
      historyMessage('nonmatch', 'ou_bob', 'other', '1792340068000'),
    ],
  })
  const model = createFauxModel({
    responses: [
      fauxToolCall('lark_search_history', { keyword: 'cobalt' }),
      (req) => fauxText(req.toolResults.at(-1)!.output),
    ],
  })
  const runtime = createRuntime({
    agentDir,
    defaultModel: model,
    hostEnv: {},
    mcp: false,
  })
  const host = new DaemonLarkHost(runtime, {
    agentDir,
    hostEnv: {},
    logger: { info() {}, warn() {}, error() {}, debug() {} },
    transport: fake.transport,
  })
  disposers.push(async () => {
    await host.stop()
    await runtime.dispose()
  })
  await runtime.ready()
  await host.sync(
    {
      lark: {
        appId: 'bot',
        owners: ['ou_alice'],
        chats: ['oc_group'],
      },
    },
    true,
  )
  fake.deliver(larkEvent({ root_id: 'root', thread_id: 'thread' }))
  await until(() => fake.sent.length === 1)
  const result = JSON.parse(fake.sent[0]!.text.replace(/^<at[^>]*><\/at> /, ''))
  expect(result.matchCounts).toEqual({ total: 3, user: 1, app: 1, unknown: 1 })
  expect(
    result.matches.map((item: { senderType?: string }) => item.senderType),
  ).toEqual(['app', 'user', undefined])
  expect(result.matches[0].createTime).toBe('2026-10-18T16:52:36.643Z')
  expect(result.scannedRange.oldest).toBe('2026-10-18T16:14:28.000Z')
  expect(result.coverage).toContain('not evidence of indexing delay')
  expect(result.scanned).toBe(4)
})
