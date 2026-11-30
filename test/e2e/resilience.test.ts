import { afterEach, expect, test } from 'bun:test'
import { APICallError } from '@ai-sdk/provider'
import z from 'zod'
import { openDatabase } from '../../packages/vela/src/db/index.ts'
import { buildSessionContext } from '../../packages/vela/src/driver/session/entries.ts'
import {
  fauxError,
  fauxHang,
  fauxStreamError,
  fauxText,
  fauxToolCall,
} from '../../packages/vela/src/testing/core/index.ts'
import { cleanupTestVelas, createTestVela } from '../support/vela.ts'

afterEach(cleanupTestVelas)

test('a 429 is retried and the turn then succeeds', async () => {
  const t = createTestVela({
    responses: [
      fauxError('429 Too Many Requests'),
      fauxError('503 overloaded'),
      fauxText('Finally worked'),
    ],
  })

  await t.run('hi')

  expect(
    t
      .eventsOf('auto_retry_start')
      .map((e) => [e.attempt, e.maxAttempts, e.errorMessage]),
  ).toEqual([
    [1, 3, '429 Too Many Requests'],
    [2, 3, '503 overloaded'],
  ])
  expect(t.eventsOf('auto_retry_end')).toEqual([
    expect.objectContaining({
      type: 'auto_retry_end',
      success: true,
      attempt: 2,
    }),
  ])
  expect(t.lastAssistantText()).toBe('Finally worked')
  expect(t.eventsOf('run_finished').at(-1)).toMatchObject({
    type: 'run_finished',
    status: 'completed',
  })
  // A failed request leaves no partial message
  expect(t.messages.map((m) => m.role)).toEqual(['user', 'assistant'])
})

test('a provider 429 whose message has no status code is still retried', async () => {
  const t = createTestVela({
    responses: [
      fauxError(
        new APICallError({
          message: 'Rate limit reached for requests',
          statusCode: 429,
          url: 'https://api.example.com/v1/chat/completions',
          requestBodyValues: {},
        }),
      ),
      fauxText('Worked'),
    ],
  })

  await t.run('hi')

  expect(t.eventsOf('auto_retry_start')).toHaveLength(1)
  expect(t.lastAssistantText()).toBe('Worked')
})

test('a stream that breaks midway is retried from scratch', async () => {
  const t = createTestVela({
    responses: [
      fauxStreamError('ECONNRESET', 'Half an ans'),
      fauxText('The full answer'),
    ],
  })

  await t.run('hi')

  expect(t.eventsOf('auto_retry_start')).toHaveLength(1)
  expect(t.lastAssistantText()).toBe('The full answer')
  // The failed attempt is not in history
  expect(t.messages.map((m) => m.role)).toEqual(['user', 'assistant'])
  expect(JSON.stringify(t.messages)).not.toContain('Half an ans')
})

test('a 400 is not retried: the run fails and the user message stays in the saved session', async () => {
  const t = createTestVela({
    responses: [fauxError('400 Bad Request: invalid model')],
  })

  await expect(t.run('hi')).rejects.toThrow('400 Bad Request')

  expect(t.eventsOf('auto_retry_start')).toHaveLength(0)
  expect(t.eventsOf('run_finished').at(-1)).toMatchObject({
    type: 'run_finished',
    status: 'failed',
  })
  const snap = await t.runtime.sessions.inspect(t.sessionId, {
    includeEntries: true,
  })
  expect(snap.isRunning).toBe(false)
  expect(JSON.stringify(snap.entries)).toContain('"hi"')
})

test('retries give up after maxRetries', async () => {
  const t = createTestVela({
    limits: { maxRetries: 2 },
    responses: [fauxError('500 a'), fauxError('500 b'), fauxError('500 c')],
  })

  await expect(t.run('hi')).rejects.toThrow('500 c')
  expect(t.eventsOf('auto_retry_start')).toHaveLength(2)
  expect(t.eventsOf('auto_retry_end')).toEqual([
    expect.objectContaining({
      type: 'auto_retry_end',
      success: false,
      attempt: 2,
      finalError: '500 c',
    }),
  ])
  // The request never produced anything, so only the user message is in history
  expect(t.messages.map((m) => m.role)).toEqual(['user'])
})

test('a non-retryable error midway keeps the streamed text in the session but not in the context (like pi); the next prompt works', async () => {
  const t = createTestVela({
    responses: [
      fauxStreamError('400 Bad Request: content policy', 'Half an answer'),
      (req) =>
        fauxText(
          JSON.stringify(req.prompt).includes('Half an answer')
            ? 'resent'
            : 'not resent',
        ),
    ],
  })

  await expect(t.run('hi')).rejects.toThrow('400 Bad Request')
  const snap = await t.runtime.sessions.inspect(t.sessionId, {
    includeEntries: true,
  })
  expect(snap.entries.at(-1)).toMatchObject({
    type: 'message',
    stopReason: 'error',
    message: { content: [{ type: 'text', text: 'Half an answer' }] },
  })
  expect(
    buildSessionContext(snap.entries, snap.leafId).messages.map((m) => m.role),
  ).toEqual(['user'])

  await t.run('go on')
  expect(t.lastAssistantText()).toBe('not resent')
})

test('a content-filtered response fails the run with the provider reason and keeps the streamed text', async () => {
  const t = createTestVela({
    responses: [
      { text: 'Half a filtered ans', finishReason: 'content-filter' },
      (req) =>
        fauxText(
          JSON.stringify(req.prompt).includes('Half a filtered ans')
            ? 'kept in context'
            : 'missing from context',
        ),
    ],
  })

  await expect(t.run('hi')).rejects.toThrow(
    'Provider stopped the response: content_filter',
  )

  expect(t.eventsOf('run_finished').at(-1)).toMatchObject({
    type: 'run_finished',
    status: 'failed',
    error: 'Provider stopped the response: content_filter',
  })
  expect(t.eventsOf('auto_retry_start')).toHaveLength(0)
  const snap = await t.runtime.sessions.inspect(t.sessionId, {
    includeEntries: true,
  })
  expect(snap.isRunning).toBe(false)
  expect(JSON.stringify(snap.entries)).toContain('Half a filtered ans')

  // The text the provider streamed before filtering stays in the context
  await t.run('again')
  expect(t.lastAssistantText()).toBe('kept in context')
})

test('a response cut off by the output limit answers its tool calls with an error and continues (like pi)', async () => {
  const t = createTestVela({
    files: { 'a.txt': 'A' },
    responses: [
      {
        ...fauxToolCall('write', { path: 'a.txt', content: 'trunc' }),
        finishReason: 'length',
      },
      (req) => fauxText(`retrying: ${req.toolResults[0]!.output}`),
      fauxText('second prompt works'),
    ],
  })

  await t.run('write it')

  // The truncated call never ran
  expect(await t.readFile('a.txt')).toBe('A')
  expect(t.eventsOf('tool_finished')).toEqual([
    expect.objectContaining({ toolName: 'write', isError: true }),
  ])
  expect(t.messages.map((m) => m.role)).toEqual([
    'user',
    'assistant',
    'tool',
    'assistant',
  ])
  expect(t.lastAssistantText()).toContain(
    'the response hit the output token limit',
  )
  // The session is still valid
  await t.run('again')
  expect(t.lastAssistantText()).toBe('second prompt works')
})

test('stopping while the model is streaming aborts the run; the next run works', async () => {
  const t = createTestVela({
    responses: [fauxHang('Thinking'), fauxText('Second run works')],
  })

  const running = t.run('Take your time')
  while (!t.streamedText()) await Bun.sleep(1)
  const streamedBeforeStop = t.streamedText()
  await t.runtime.stop(t.sessionId)
  await running

  expect(t.eventsOf('run_finished').at(-1)).toMatchObject({
    type: 'run_finished',
    status: 'stopped',
  })
  const snap = await t.runtime.sessions.inspect(t.sessionId, {
    includeEntries: true,
  })
  expect(snap.isRunning).toBe(false)
  expect(snap.entries.at(-1)).toMatchObject({
    type: 'message',
    stopReason: 'aborted',
    message: { content: [{ type: 'text', text: streamedBeforeStop }] },
  })
  expect(
    buildSessionContext(snap.entries, snap.leafId).messages.map((m) => m.role),
  ).toEqual(['user'])

  await t.run('Again')
  expect(t.lastAssistantText()).toBe('Second run works')
})

test('stopping while a tool runs cancels the tool and records it as failed', async () => {
  let started!: () => void
  const toolStarted = new Promise<void>((resolve) => {
    started = resolve
  })
  const t = createTestVela({
    extensions: [
      function slow(vela) {
        vela.registerTool({
          name: 'slow',
          description: 'slow',
          inputSchema: z.object({}),
          execute: (_input, context) =>
            new Promise<string>((resolve) => {
              started()
              context?.signal?.addEventListener(
                'abort',
                () => resolve('stopped early'),
                {
                  once: true,
                },
              )
            }),
        })
      },
    ],
    responses: [
      fauxToolCall('slow', {}),
      (req) =>
        fauxText(
          JSON.stringify(req.prompt).includes('Operation aborted')
            ? 'saw the abort'
            : 'missing',
        ),
    ],
  })

  const running = t.run('Run a slow tool')
  await toolStarted
  while (!t.eventTypes().includes('tool_started')) await Bun.sleep(1)
  const types = t.eventTypes()
  expect(types.lastIndexOf('message_committed')).toBeLessThan(
    types.indexOf('tool_started'),
  )
  await t.runtime.stop(t.sessionId)
  await running

  expect(t.eventsOf('run_finished').at(-1)).toMatchObject({
    type: 'run_finished',
    status: 'stopped',
  })
  // The model was called only once: no new turn starts after a stop
  expect(t.model.calls).toHaveLength(1)
  const db = openDatabase({ path: `${t.dataDir}/vela.db`, readonly: true })
  try {
    const row = db.get<{ status: string; is_error: number }>(
      'SELECT status, is_error FROM vela_tool_calls ORDER BY created_at DESC LIMIT 1',
    )
    expect(row).toMatchObject({ status: 'failed', is_error: 1 })
  } finally {
    db.close()
  }
  expect(t.messages.map((m) => m.role)).toEqual(['user', 'assistant', 'tool'])
  expect(t.eventsOf('tool_finished')).toEqual([
    expect.objectContaining({
      toolName: 'slow',
      isError: true,
    }),
  ])
  await t.run('what happened?')
  expect(t.lastAssistantText()).toBe('saw the abort')
})

test('a second prompt while one is in flight is durably queued and runs after the first finishes', async () => {
  const gate = Promise.withResolvers<void>()
  const entered = Promise.withResolvers<void>()
  const t = createTestVela({
    extensions: [
      function pause(vela) {
        vela.registerTool({
          name: 'pause',
          description: 'waits on gate',
          inputSchema: z.object({}),
          execute: async () => {
            entered.resolve()
            await gate.promise
            return 'unpaused'
          },
        })
      },
    ],
    responses: [
      fauxToolCall('pause', {}),
      fauxText('first finished'),
      fauxText('second finished'),
    ],
  })
  await t.ready()
  await t.runtime.prompt(t.sessionId, { text: 'first' })
  await entered.promise
  const second = await t.runtime.prompt(t.sessionId, { text: 'second' })
  expect(second.inserted).toBe(true)
  gate.resolve()
  await t.runtime.waitForIdle(t.sessionId)
  await t.refreshMessages()
  expect(t.eventsOf('run_finished').map((e) => e.status)).toEqual([
    'completed',
    'completed',
  ])
  expect(t.lastAssistantText()).toBe('second finished')
})

test('there is no turn limit: the loop runs until the model stops calling tools (same as pi)', async () => {
  const t = createTestVela({
    responses: [
      ...Array.from({ length: 20 }, (_, i) =>
        fauxToolCall('find', { pattern: `*${i}` }),
      ),
      fauxText('All done'),
    ],
  })

  await t.run('Keep working')

  expect(t.model.calls).toHaveLength(21)
  expect(t.eventsOf('tool_finished')).toHaveLength(20)
  expect(t.eventsOf('run_finished').at(-1)).toMatchObject({
    type: 'run_finished',
    status: 'completed',
  })
})

test('a request over maxInputTokens is still sent to the provider (no local pre-flight throw)', async () => {
  const t = createTestVela({
    limits: { maxInputTokens: 10 },
    responses: [fauxText('handled by provider')],
  })
  await t.run('hi')
  expect(t.model.calls).toHaveLength(1)
  expect(t.lastAssistantText()).toBe('handled by provider')
})
