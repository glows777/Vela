import { afterEach, expect, test } from 'bun:test'
import { join } from 'node:path'
import { APICallError } from '@ai-sdk/provider'
import { stripTerminalSequences } from '@earendil-works/pi-tui'
import { openDatabase } from '../../packages/vela/src/db/sqlite.ts'
import {
  estimateMessagesTokens,
  estimateTextTokens,
  type ModelMessage,
} from '../../packages/vela/src/driver/messages.ts'
import {
  createFauxModel,
  fauxError,
  fauxHang,
  fauxSummary,
  fauxText,
  fauxToolCall,
} from '../../packages/vela/src/testing/core/index.ts'
import {
  captureConsole,
  cleanupTestVelas,
  createTestVela,
  type TestVela,
} from '../support/vela.ts'

afterEach(cleanupTestVelas)

/** Estimate how many tokens the request t sends to the model in its current state */
async function requestTokens(t: TestVela): Promise<number> {
  const snap = await t.runtime.sessions.inspect(t.sessionId, {
    previewPrompt: true,
    includeEntries: true,
  })
  const preview = snap.promptSnapshot!
  return (
    estimateTextTokens(preview.systemPrompt) +
    Math.ceil(preview.toolDescriptionChars * 0.3) +
    estimateMessagesTokens(t.messages)
  )
}

async function latestCompactionSummary(t: TestVela): Promise<string> {
  const { entries } = await t.runtime.sessions.tree(t.sessionId)
  const compaction = entries
    .slice()
    .reverse()
    .find((e) => e.type === 'compaction')
  return compaction?.type === 'compaction' ? compaction.summary : ''
}

test('/context assigns zero tokens to an empty history and keeps the estimate private', async () => {
  const t = createTestVela({ extensions: [] })
  const { output } = await captureConsole(() => t.dispatch('/context'))
  expect(t.client.snapshot).toMatchObject({ estimatedMessageTokens: 0 })
  expect(output).toContain('Free space')
  expect(output).not.toContain('Messages:')
  const publicPreview = await t.runtime.sessions.inspect(t.sessionId, {
    previewPrompt: true,
  })
  expect(publicPreview).not.toHaveProperty('estimatedMessageTokens')
})

for (const reason of ['threshold', 'manual'] as const) {
  test(`/context counts effective messages after ${reason} compaction, a follow-up and resume`, async () => {
    const prompts = Array.from(
      { length: 4 },
      (_, i) => `Round ${i} ${'apple '.repeat(3000)}`,
    )
    const summary = 'Earlier decisions about apples. '.repeat(100).trim()
    const t = createTestVela({
      extensions: [],
      limits: { summaryThreshold: 50_000 },
      responses: prompts.map((_, i) =>
        fauxText(`Answer ${i}`, {
          usage: { input: reason === 'threshold' && i === 3 ? 60_000 : 100 },
        }),
      ),
      generate: [fauxText(summary)],
    })
    for (const prompt of prompts) await t.run(prompt)
    if (reason === 'manual') await t.runtime.sessions.compact(t.sessionId)
    expect(t.eventsOf('compaction_finished').map((e) => e.reason)).toEqual([
      reason,
    ])

    const expected: ModelMessage[] = [
      {
        role: 'user',
        content: `[Summary of the earlier conversation]\n${summary}`,
      },
      { role: 'user', content: prompts[3]! },
      { role: 'assistant', content: [{ type: 'text', text: 'Answer 3' }] },
    ]
    async function checkDisplay(session: TestVela) {
      const { output } = await captureConsole(() =>
        session.dispatch('/context'),
      )
      const display = stripTerminalSequences(output)
      const tokens = estimateMessagesTokens(expected)
      const snapshot = session.client.snapshot!
      expect(snapshot).toMatchObject({
        estimatedMessageTokens: tokens,
        entries: [],
        branch: [],
      })
      const preview = snapshot.promptSnapshot!
      const memory = preview.extensionSections.memory?.length ?? 0
      const fixedTokens = [
        preview.systemPromptChars - memory - preview.skillsChars,
        memory,
        preview.skillsChars,
        preview.toolDescriptionChars,
      ].reduce((sum, chars) => sum + Math.ceil(chars / 4), 0)
      const used = fixedTokens + tokens
      const k = (value: number) => `${(value / 1000).toFixed(1)}k`
      expect(display).toContain(`Messages: ${k(tokens)} tokens`)
      expect(display).toContain(
        `${k(used)}/${k(preview.windowTokens)} tokens (${((used / preview.windowTokens) * 100).toFixed(1)}%)`,
      )
      expect(display).toContain(
        `Free space: ${k(snapshot.limits.summaryThreshold - used)}`,
      )
    }
    await checkDisplay(t)
    const followUp = 'Follow up on apples. '.repeat(80)
    t.model.push(fauxText('Done'))
    await t.run(followUp)
    expected.push(
      { role: 'user', content: followUp },
      { role: 'assistant', content: [{ type: 'text', text: 'Done' }] },
    )
    await checkDisplay(t)
    await checkDisplay(
      createTestVela({
        cwd: t.cwd,
        extensions: [],
        limits: { summaryThreshold: 50_000 },
      }),
    )
  })
}

test('summary compaction replaces old history with a structured summary and keeps recent messages', async () => {
  const filler = (i: number) => `Question ${i}: ${'Background. '.repeat(100)}`
  const t = createTestVela({
    // Summary triggers on the 5th question, after 4 rounds (8 messages)
    limits: { summaryThreshold: 50_000 },
    responses: [
      fauxText('Answer 0'),
      fauxText('Answer 1'),
      fauxText('Answer 2'),
      // The provider reports the prompt size; the local estimate for this short history is far below it
      fauxText('Answer 3', { usage: { input: 60_000 } }),
      fauxText('Answer 4'),
    ],
    generate: [fauxSummary()],
  })
  for (let i = 0; i < 5; i++) await t.run(filler(i))

  expect(t.eventsOf('compaction_started')).toEqual([
    expect.objectContaining({
      type: 'compaction_started',
      reason: 'threshold',
    }),
  ])
  const summary = t.eventsOf('compaction_finished')[0]
  expect(summary).toMatchObject({
    reason: 'threshold',
  })
  // Token-based KEEP_RECENT_TOKENS (20_000) keeps the most recent turn when history is short and replaces earlier rounds
  expect(summary?.messages).toBeGreaterThanOrEqual(2)
  // Like pi: the summarized messages stay in the session, after them a compaction entry
  const { entries } = await t.runtime.sessions.tree(t.sessionId)
  const compaction = entries.find((e) => e.type === 'compaction')
  expect(compaction).toBeDefined()
  expect(JSON.stringify(entries)).toContain('Question 0')

  // The summary request goes through generateText and sees the compaction control instruction
  const generate = t.model.calls.find((c) => c.kind === 'generate')!
  expect(generate.lastUserText).toContain('<conversation>')
  expect(generate.responseFormat?.type).not.toBe('json')

  // The main request after the summary: the first message is the summary, recent messages are kept as is
  const after = t.model.calls.at(-1)!
  expect(after.kind).toBe('stream')
  const firstUser = after.prompt.find((m) => m.role === 'user')!
  expect(JSON.stringify(firstUser.content)).toContain(
    '[Summary of the earlier conversation]',
  )
  expect(JSON.stringify(firstUser.content)).toContain('Question 0')
  expect(after.lastUserText).toContain('Question 4')
  const savedSummary = await latestCompactionSummary(t)
  expect(savedSummary).toContain('## Goal')

  const db = openDatabase({ path: join(t.dataDir, 'vela.db'), readonly: true })
  try {
    const kinds = db.all<{ kind: string }>(
      'SELECT kind FROM usage_records WHERE session_id = ?',
      t.sessionId,
    )
    expect(kinds.some((r) => r.kind === 'summary')).toBe(true)
  } finally {
    db.close()
  }

  // The summary is saved; a new Vela restores the same context on resume
  const resumed = createTestVela({ cwd: t.cwd, responses: [fauxText('ok')] })
  await resumed.ready()
  expect(await latestCompactionSummary(resumed)).toBe(savedSummary)
  expect(resumed.messages).toEqual(t.messages)
  await resumed.run('continue')
  expect(JSON.stringify(resumed.model.calls[0]!.prompt)).toContain(
    '[Summary of the earlier conversation]',
  )
})

test('provider-reported usage above the summary threshold summarizes even when the local estimate is below it', async () => {
  const threshold = 50_000
  const t = createTestVela({
    // Only the provider's number crosses the threshold; chars × 0.3 stays far below it
    limits: { summaryThreshold: threshold },
    responses: [
      fauxText('Answer 0'),
      fauxText('Answer 1'),
      fauxText('Answer 2'),
      // The provider reports a prompt far larger than the local estimate
      fauxText('Answer 3', { usage: { input: 60_000 } }),
      fauxText('Answer 4'),
    ],
    generate: [fauxSummary()],
  })
  for (let i = 0; i < 3; i++) await t.run(`Question ${i}`)
  expect(await requestTokens(t)).toBeLessThan(threshold)
  expect(t.eventsOf('compaction_started')).toEqual([])

  await t.run('Question 3')
  // Post-turn compaction (#536 #8) runs right after Answer 3 reports usage above threshold.
  expect(t.eventsOf('compaction_started')).toEqual([
    expect.objectContaining({
      type: 'compaction_started',
      reason: 'threshold',
    }),
  ])
  await t.run('Question 4')

  expect(t.eventsOf('compaction_started')).toEqual([
    expect.objectContaining({
      type: 'compaction_started',
      reason: 'threshold',
    }),
  ])
  const summary = t.eventsOf('compaction_finished')[0]
  // tokensBefore is what the provider reported, not the smaller local estimate
  expect(summary?.tokensBefore).toBeGreaterThanOrEqual(60_000)
  expect(summary?.messages).toBeGreaterThanOrEqual(2)
  expect(t.lastAssistantText()).toBe('Answer 4')
})

test('a model switch drops the size the previous model reported', async () => {
  const before = createFauxModel({ modelId: 'before' })
  const after = createFauxModel({ modelId: 'after' })
  before.push(
    fauxText('Answer 0'),
    fauxText('Answer 1'),
    fauxText('Answer 2'),
    fauxText('Answer 3', { usage: { input: 60_000 } }),
  )
  after.push(fauxText('Answer 4'))
  const t = createTestVela({
    model: 'switch/before',
    providers: {
      switch: {
        models: [{ id: 'before' }, { id: 'after' }],
        createModel: (id) => (id === 'before' ? before : after),
      },
    },
    autoCompaction: false,
    limits: { summaryThreshold: 50_000 },
  })
  for (let i = 0; i < 4; i++) await t.run(`Question ${i}`)
  expect(
    (await t.runtime.sessions.inspect(t.sessionId)).usage.tokens,
  ).toBeGreaterThan(50_000)

  await t.runtime.sessions.setModel(t.sessionId, 'switch/after')
  expect(
    (await t.runtime.sessions.inspect(t.sessionId)).usage.tokens,
  ).toBeLessThan(50_000)

  // Re-enable auto-compaction via a fresh runtime on the same directory: the old model's report no longer triggers a summary
  await t.cleanup({ keepDir: true })
  const next = createTestVela({
    cwd: t.cwd,
    model: 'switch/after',
    providers: {
      switch: {
        models: [{ id: 'before' }, { id: 'after' }],
        createModel: (id) => (id === 'before' ? before : after),
      },
    },
    limits: { summaryThreshold: 50_000 },
  })
  try {
    await next.run('Question 4')
    expect(next.eventsOf('compaction_started')).toEqual([])
    expect(next.lastAssistantText()).toBe('Answer 4')
  } finally {
    await next.cleanup()
  }
})

test('an incomplete summary leaves history untouched: post-turn auto-compaction logs without failing completed turn; manual compact rejects', async () => {
  const t = createTestVela({
    limits: { summaryThreshold: 50_000 },
    responses: [
      fauxText('Answer 0'),
      fauxText('Answer 1'),
      fauxText('Answer 2'),
      fauxText('Answer 3', { usage: { input: 60_000 } }),
    ],
    generate: [
      fauxText('## Goal\nPartial summary', { finishReason: 'length' }),
      fauxText('## Goal\nPartial summary', { finishReason: 'length' }),
    ],
  })
  for (let i = 0; i < 3; i++)
    await t.run(`Question ${i}: ${'Background. '.repeat(100)}`)
  const before = JSON.stringify(t.messages)

  await t.run(`Question 3: ${'Background. '.repeat(100)}`)

  expect(t.eventsOf('compaction_failed')).toEqual([
    expect.objectContaining({
      type: 'compaction_failed',
      reason: 'threshold',
      errorMessage: expect.stringContaining('original history kept'),
    }),
  ])
  expect(JSON.stringify(t.messages.slice(0, 6))).toBe(before)
  expect(await latestCompactionSummary(t)).toBe('')

  await expect(t.runtime.sessions.compact(t.sessionId)).rejects.toThrow(
    'original history kept',
  )
  expect(await latestCompactionSummary(t)).toBe('')
})

test('session.compact() summarizes old history on demand, with an optional focus', async () => {
  const t = createTestVela({
    responses: Array.from({ length: 4 }, (_, i) => fauxText(`Answer ${i}`)),
    generate: [fauxSummary()],
  })
  for (let i = 0; i < 4; i++) await t.run(`Question ${i}`)

  await t.runtime.sessions.compact(t.sessionId, 'Keep question 0')

  const compact = t.eventsOf('compaction_finished')[0]
  expect(compact).toMatchObject({ reason: 'manual' })
  expect(compact?.messages).toBeGreaterThanOrEqual(2)
  const generate = t.model.calls.find((c) => c.kind === 'generate')!
  expect(generate.lastUserText).toContain('Keep question 0')
  // Manual compaction sends only the dropped messages, without tool definitions
  const stream = t.model.calls.filter((c) => c.kind === 'stream').at(-1)!
  expect(generate.tools).toEqual([])
  expect(generate.inputTokens).toBeLessThan(stream.inputTokens)
  expect(JSON.stringify(generate.prompt)).toContain('Question 0')
  expect(await latestCompactionSummary(t)).toContain('## Goal')
  const { entries } = await t.runtime.sessions.tree(t.sessionId)
  expect(JSON.stringify(entries)).toContain('Question 0')
  expect((await t.runtime.sessions.inspect(t.sessionId)).isRunning).toBe(false)
})

test('session.compact() refuses while a task is running', async () => {
  const t = createTestVela({ responses: [fauxHang('thinking')] })
  const running = t.run('Think it over slowly')
  while (!t.streamedText()) await Bun.sleep(1)

  await expect(t.runtime.sessions.compact(t.sessionId)).rejects.toThrow(
    /is running/,
  )
  await t.runtime.stop(t.sessionId)
  await running
  expect(t.eventsOf('run_finished').at(-1)?.status).toBe('stopped')
})

test('when the provider says the context is too long, Vela compacts once and sends the step again (like pi)', async () => {
  const overflow = 'prompt is too long: 213462 tokens > 200000 maximum'
  const t = createTestVela({
    responses: [
      ...Array.from({ length: 4 }, (_, i) => fauxText(`Answer ${i}`)),
      fauxError(`400 ${overflow}`),
      fauxText('fits now'),
    ],
    generate: [fauxSummary()],
  })
  for (let i = 0; i < 4; i++) await t.run(`Question ${i}`)

  await t.run('Question 4')

  expect(t.lastAssistantText()).toBe('fits now')
  // The step was sent again with the compacted history
  const streams = t.model.calls.filter((c) => c.kind === 'stream')
  expect(streams.at(-1)!.prompt.length).toBeLessThan(
    streams.at(-2)!.prompt.length,
  )
  expect(t.eventsOf('compaction_finished')).toEqual([
    expect.objectContaining({
      reason: 'overflow',
      tokensBefore: expect.any(Number),
      tokensAfter: expect.any(Number),
    }),
  ])
  // Not a retry: the failed request ends as an error, compaction runs, then the same step is sent again
  expect(t.eventsOf('auto_retry_start')).toHaveLength(0)
  expect(await latestCompactionSummary(t)).toContain('## Goal')
  expect(t.messages.at(-2)).toEqual({ role: 'user', content: 'Question 4' })
})

test('hosted search still recovers an explicitly rejected oversized request', async () => {
  const { openai } = await import('@ai-sdk/openai')
  const model = Object.assign(
    createFauxModel({
      responses: [
        ...Array.from({ length: 4 }, (_, i) => fauxText(`Answer ${i}`)),
        fauxError(
          new APICallError({
            message: 'prompt is too long: 213462 tokens > 200000 maximum',
            url: 'https://example.test',
            requestBodyValues: {},
            statusCode: 400,
          }),
        ),
        fauxText('fits now'),
      ],
      generate: [fauxSummary()],
    }),
    { hostedTools: async () => ({ web_search: openai.tools.webSearch({}) }) },
  )
  const t = createTestVela({ model, extensions: ['builtin:web'] })
  for (let i = 0; i < 4; i++) await t.run(`Question ${i}`)
  await t.run('Question 4')
  expect(t.lastAssistantText()).toBe('fits now')
  expect(t.eventsOf('compaction_finished')).toEqual([
    expect.objectContaining({ reason: 'overflow' }),
  ])
})

test('an overflow recovers by summarizing only the dropped messages, without tool definitions (like pi)', async () => {
  const question = (i: number) =>
    `Question ${i}: ${'Background. '.repeat(1500)}`
  const t = createTestVela({
    // Only the provider's size limit drives compaction here
    limits: {
      summaryThreshold: 1e9,
      maxInputTokens: 1e9,
    },
    responses: [
      ...Array.from({ length: 6 }, (_, i) => fauxText(`Answer ${i}`)),
      fauxText('fits now'),
    ],
    generate: [fauxSummary()],
  })
  for (let i = 0; i < 6; i++) await t.run(question(i))

  // The provider now rejects anything larger than the request that just fit
  t.model.maxRequestTokens = t.model.calls.at(-1)!.inputTokens - 1

  await t.run(question(6))

  expect(t.lastAssistantText()).toBe('fits now')
  const rejected = t.model.calls.at(-3)!
  const summary = t.model.calls.at(-2)!
  expect(rejected.kind).toBe('stream')
  expect(summary.kind).toBe('generate')
  // The summary request is smaller than the one the provider just rejected, so it gets through
  expect(summary.tools).toEqual([])
  expect(summary.inputTokens).toBeLessThan(rejected.inputTokens)
  // Only the dropped messages are sent as source material, not the retained ones
  const prompt = JSON.stringify(summary.prompt)
  expect(prompt).toContain(question(0).slice(0, 40))
  expect(prompt).not.toContain(question(5).slice(0, 40))
  expect(t.eventsOf('compaction_finished')).toEqual([
    expect.objectContaining({ reason: 'overflow' }),
  ])
})

test('the summary does not repeat the dropped text, so a long session of short turns can still recover', async () => {
  const question = (i: number) => `Question ${i}: ${'Background. '.repeat(15)}`
  const t = createTestVela({
    // This scenario scripts compaction only; dream has its own generate-call scenarios.
    extensionConfig: { memory: { dream: false } },
    limits: {
      summaryThreshold: 1e9,
      maxInputTokens: 1e9,
    },
    responses: [
      ...Array.from({ length: 40 }, (_, i) => fauxText(`Answer ${i}`)),
      fauxText('fits now'),
    ],
    generate: [fauxSummary()],
  })
  for (let i = 0; i < 40; i++) await t.run(question(i))

  t.model.maxRequestTokens = t.model.calls.at(-1)!.inputTokens - 1

  await t.run(question(40))

  expect(t.lastAssistantText()).toBe('fits now')
  const rejected = t.model.calls.at(-3)!
  const summary = t.model.calls.at(-2)!
  expect(summary.tools).toEqual([])
  expect(summary.inputTokens).toBeLessThan(rejected.inputTokens)
})

test('a second overflow in the same step fails the run with the provider error', async () => {
  const overflow = '400 prompt is too long: 213462 tokens > 200000 maximum'
  const t = createTestVela({
    responses: [
      ...Array.from({ length: 4 }, (_, i) => fauxText(`Answer ${i}`)),
      fauxError(overflow),
      fauxError(overflow),
    ],
    generate: [fauxSummary()],
  })
  for (let i = 0; i < 4; i++) await t.run(`Question ${i}`)

  await expect(t.run('Question 4')).rejects.toThrow('prompt is too long')
  expect(t.eventsOf('compaction_finished')).toEqual([
    expect.objectContaining({ reason: 'overflow' }),
  ])
  expect(t.eventsOf('run_finished').at(-1)).toMatchObject({ status: 'failed' })
})

const loopFiles = {
  'first.txt': `first result ${'a'.repeat(20_000)}`,
  'second.txt': `second result ${'b'.repeat(20_000)}`,
}
const readBoth = () => [
  fauxToolCall('read', { path: 'first.txt' }),
  fauxToolCall('read', { path: 'second.txt' }),
  fauxText('both read'),
]

test('a tool loop compacts before the next request crosses the window and continues in the same run', async () => {
  const window = 9_000
  const events: unknown[] = []
  const t = createTestVela({
    session: { tools: ['read'], systemPrompt: 'Read both files.' },
    files: loopFiles,
    limits: { summaryThreshold: 7_500, maxInputTokens: window },
    faux: { maxRequestTokens: window },
    responses: readBoth(),
    generate: [fauxText('First file inspected.')],
    extensions: [
      (vela) => {
        vela.on('compaction_start', (event) => {
          events.push(event)
        })
        vela.on('compaction_end', (event) => {
          events.push(event)
        })
        vela.on('context', ({ messages }) => {
          if (String(messages[0]?.content).includes('First file inspected.'))
            messages.push({ role: 'user', content: 'Continue after summary.' })
        })
      },
    ],
  })
  await t.run('Inspect both')
  expect(t.model.calls.map((call) => call.kind)).toEqual([
    'stream',
    'stream',
    'generate',
    'stream',
  ])
  for (const call of t.model.calls)
    expect(call.inputTokens).toBeLessThanOrEqual(window)
  const [, second, summary, resumed] = t.model.calls
  expect(second!.toolResults[0]!.output).toContain(loopFiles['first.txt'])
  expect(JSON.stringify(summary!.prompt)).toContain('first result')
  expect(JSON.stringify(resumed!.prompt)).not.toContain('first result')
  expect(JSON.stringify(resumed!.prompt)).toContain(loopFiles['second.txt'])
  expect(resumed!.lastUserText).toBe('Continue after summary.')
  expect(t.lastAssistantText()).toBe('both read')
  expect(t.eventsOf('run_started')).toHaveLength(1)
  expect(t.eventsOf('run_finished').map((e) => e.status)).toEqual(['completed'])
  const { entries } = await t.runtime.sessions.tree(t.sessionId)
  const checkpoints = entries.filter((entry) => entry.type === 'compaction')
  expect(checkpoints).toHaveLength(1)
  const { firstKeptEntryId, tokensBefore, summary: saved } = checkpoints[0]!
  expect(tokensBefore).toBeGreaterThan(window)
  expect(saved).toContain('First file inspected.')
  expect(events).toMatchObject([
    { type: 'compaction_start', reason: 'threshold' },
    {
      type: 'compaction_end',
      reason: 'threshold',
      aborted: false,
      willRetry: false,
      result: { firstKeptEntryId, tokensBefore, summary: saved },
    },
  ])
  expect(t.eventsOf('compaction_finished')).toMatchObject([
    { reason: 'threshold', tokensBefore },
  ])
  const replay = await t.refreshMessages()
  expect(replay.map((message) => message.role)).toEqual([
    'user',
    'assistant',
    'tool',
    'assistant',
  ])
  expect(replay[0]!.content).toContain(saved)
  expect(JSON.stringify(replay[2])).toContain(loopFiles['second.txt'])
})

for (const autoCompaction of [true, false]) {
  test(`a tool loop ${autoCompaction ? 'below threshold' : 'with compaction disabled'} preserves every request prefix`, async () => {
    let transforms = 0
    const t = createTestVela({
      session: { tools: ['read'], systemPrompt: 'Read both files.' },
      extensions: [
        (vela) => {
          vela.on('context', () => {
            transforms++
          })
        },
      ],
      files: loopFiles,
      autoCompaction,
      limits: { summaryThreshold: autoCompaction ? 20_000 : 1 },
      faux: { cache: true },
      responses: readBoth(),
      generate: [],
    })
    await t.run('Inspect both')
    expect(transforms).toBe(3)
    expect(t.eventsOf('compaction_started')).toEqual([])
    expect(t.model.calls.map((call) => call.kind)).toEqual([
      'stream',
      'stream',
      'stream',
    ])
    for (const [index, previous] of t.model.calls.slice(0, -1).entries()) {
      const next = t.model.calls[index + 1]!
      expect(next.system).toBe(previous.system)
      expect(next.tools).toEqual(previous.tools)
      // Only the last message carries the moving Anthropic cache breakpoint.
      expect(previous.prompt.at(-1)!.providerOptions).toEqual({
        anthropic: { cacheControl: { type: 'ephemeral' } },
      })
      expect(next.prompt.slice(0, previous.prompt.length)).toEqual([
        ...previous.prompt.slice(0, -1),
        { ...previous.prompt.at(-1)!, providerOptions: undefined },
      ])
    }
    for (const text of Object.values(loopFiles))
      expect(JSON.stringify(t.model.calls[2]!.prompt)).toContain(text)
  })
}

test('a message above the summary threshold is sent when nothing can be summarized', async () => {
  const text = `one big message ${'z'.repeat(12000)}`
  const t = createTestVela({
    limits: {
      summaryThreshold: 6000,
      maxInputTokens: 100000,
    },
    responses: [fauxText('fits')],
  })

  await t.run(text)

  expect(t.lastAssistantText()).toBe('fits')
  expect(t.eventsOf('compaction_started')).toEqual([])
  expect(t.eventsOf('compaction_finished')).toEqual([])
  expect(t.model.calls.map((call) => call.lastUserText)).toEqual([text])
})

test('an overflow with nothing to compact fails and says why', async () => {
  const t = createTestVela({
    responses: [
      fauxError('400 prompt is too long: 213462 tokens > 200000 maximum'),
    ],
  })

  await expect(t.run('hi')).rejects.toThrow(
    /prompt is too long: 213462 tokens > 200000 maximum \(compacting the context to recover failed: /,
  )
})

test('the hard cap trusts reported usage over a larger local envelope', async () => {
  const t = createTestVela({
    limits: { maxInputTokens: 20_000, summaryThreshold: 15_000 },
    responses: [
      fauxText('history recorded', { usage: { input: 5_000, output: 10 } }),
      fauxText('still fits', { usage: { input: 10_000, output: 10 } }),
    ],
  })
  await t.run('a'.repeat(50_000))
  expect(
    (await t.runtime.sessions.inspect(t.sessionId)).usage.tokens,
  ).toBeLessThan(6_000)

  await t.run('b'.repeat(30_000))

  expect(await requestTokens(t)).toBeGreaterThan(20_000)
  expect(t.lastAssistantText()).toBe('still fits')
  expect(t.eventsOf('compaction_started')).toHaveLength(0)
})

test('encrypted reasoning is sent without counting its payload toward an unanchored cap', async () => {
  const blob = 'opaque'.repeat(15_000)
  const t = createTestVela({
    limits: { maxInputTokens: 20_000, summaryThreshold: 15_000 },
    responses: [fauxText('still fits')],
    extensions: [
      (vela) => {
        vela.on('context', ({ messages }) => {
          messages.unshift({
            role: 'assistant',
            content: [
              {
                type: 'thinking',
                text: 'thinking',
                providerOptions: {
                  openai: { reasoningEncryptedContent: blob },
                },
              },
            ],
          })
        })
      },
    ],
  })
  await t.ready()
  expect((await t.runtime.sessions.inspect(t.sessionId)).usage.tokens).toBe(0)

  await t.run('Continue')

  expect(t.lastAssistantText()).toBe('still fits')
  expect(JSON.stringify(t.model.calls[0]?.prompt)).toContain(blob)
  expect(t.eventsOf('compaction_started')).toHaveLength(0)
})

test('provider overflow compaction and requests above local maxInputTokens never pre-flight throw', async () => {
  const t = createTestVela({
    limits: { maxInputTokens: 20_000, summaryThreshold: 15_000 },
    generate: [fauxSummary()],
    responses: [
      ...Array.from({ length: 5 }, () =>
        fauxText('Seed reply', { usage: { input: 0, output: 0 } }),
      ),
      fauxError('400 prompt is too long: 213462 tokens > 200000 maximum'),
      fauxText('fits after compaction', {
        usage: { input: 10_000, output: 10 },
      }),
    ],
    extensions: [
      (vela) => {
        vela.on('context', ({ messages }) => {
          const hasOldTopic = messages.some(
            (message) => message.content === 'Old topic',
          )
          if (messages.at(-1)?.content === 'Continue' && !hasOldTopic)
            messages.push({ role: 'user', content: 'z'.repeat(100_000) })
        })
      },
    ],
  })
  await t.run('Old topic')
  for (let i = 0; i < 4; i++) await t.run(`New topic ${i}`)
  const callsBefore = t.model.calls.length

  await t.run('Continue')
  expect(t.lastAssistantText()).toBe('fits after compaction')
  expect(t.eventsOf('compaction_started')).toEqual([
    expect.objectContaining({ type: 'compaction_started', reason: 'overflow' }),
  ])
  expect(t.model.calls.slice(callsBefore).map((call) => call.kind)).toEqual([
    'stream',
    'generate',
    'stream',
  ])
  expect(t.eventsOf('run_finished')).toHaveLength(
    t.eventsOf('run_started').length,
  )
})
