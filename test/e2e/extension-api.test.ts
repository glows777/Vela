import { afterEach, expect, test } from 'bun:test'
import { join } from 'node:path'
import {
  customMessageIfChanged,
  type ExtensionAPI,
  type ExtensionSession,
  lastCustomMessage,
  ToolExecutionResult,
} from '@glows777/vela/extension-api'
import { z } from 'zod'
import { openDatabase } from '../../packages/vela/src/db/sqlite.ts'
import { SessionStore } from '../../packages/vela/src/driver/session/index.ts'
import {
  type FauxRequest,
  fauxError,
  fauxText,
  fauxToolCall,
} from '../../packages/vela/src/testing/core/index.ts'
import { cleanupTestVelas, createTestVela } from '../support/vela.ts'

afterEach(cleanupTestVelas)

/** The conversation a request sent, one `role: text` line per message (tool parts by name). */
function transcript(req: FauxRequest): string[] {
  return req.prompt
    .filter((message) => message.role !== 'system')
    .map((message) => {
      const parts = message.content as {
        type: string
        text?: string
        toolName?: string
      }[]
      return `${message.role}: ${parts
        .map((part) => part.text ?? `[${part.type} ${part.toolName ?? ''}]`)
        .join('')}`
    })
}

// ---------- Custom messages & entries ----------

test('before_agent_start appends custom messages the model sees as user messages and customMessageIfChanged deduplicates', async () => {
  let noteValue = 'Initial status'
  let seenLast: string | undefined
  let seenMeta: ReturnType<ExtensionSession['customMessageOf']>
  function ext(vela: ExtensionAPI) {
    vela.on('before_agent_start', (_event, ctx) => {
      const prev = lastCustomMessage(ctx.session, 'build')
      seenLast = typeof prev?.content === 'string' ? prev.content : undefined
      if (prev) seenMeta = ctx.session.customMessageOf(prev)
      const message = customMessageIfChanged(ctx.session, 'build', noteValue)
      return message
        ? { message: { ...message, display: true, details: { ok: true } } }
        : undefined
    })
  }
  const t = createTestVela({
    extensions: [ext, '-builtin:memory'],
    responses: [fauxText('one'), fauxText('two'), fauxText('three')],
  })
  await t.run('First question')
  expect(seenLast).toBeUndefined()
  // Like pi (docs/extensions.md): the hook message follows the user message
  expect(transcript(t.model.calls[0]!)).toEqual([
    'user: First question',
    'user: Initial status',
  ])
  expect(
    t.eventsOf('message_committed').find((e) => e.customType === 'build'),
  ).toMatchObject({
    customType: 'build',
    display: true,
  })

  // Unchanged noteValue: customMessageIfChanged returns undefined, so no duplicate message is appended
  await t.run('Second question')
  expect(seenLast).toBe('Initial status')
  expect(seenMeta).toEqual({
    customType: 'build',
    display: true,
    details: { ok: true },
  })
  expect(transcript(t.model.calls[1]!)).toEqual([
    'user: First question',
    'user: Initial status',
    'assistant: one',
    'user: Second question',
  ])

  // Changed noteValue: appended again
  noteValue = 'Updated status'
  await t.run('Third question')
  expect(transcript(t.model.calls[2]!).slice(-2)).toEqual([
    'user: Third question',
    'user: Updated status',
  ])
  const snap = await t.runtime.sessions.inspect(t.sessionId, {
    includeEntries: true,
  })
  expect(snap.entries.filter((e) => e.type === 'custom_message')).toMatchObject(
    [
      {
        customType: 'build',
        content: 'Initial status',
        display: true,
        details: { ok: true },
      },
      {
        customType: 'build',
        content: 'Updated status',
        display: true,
        details: { ok: true },
      },
    ],
  )
})

test('while running, runtime.steer queues after the current tool step', async () => {
  let tRef!: ReturnType<typeof createTestVela>
  function ext(vela: ExtensionAPI) {
    vela.registerTool({
      name: 'work',
      description: 'Does work',
      inputSchema: z.object({}),
      execute: async () => {
        await tRef.runtime.steer(tRef.sessionId, 'Steered note')
        return 'worked'
      },
    })
  }
  const t = createTestVela({
    extensions: [ext, '-builtin:memory'],
    responses: [fauxToolCall('ext_work', {}), fauxText('done')],
  })
  tRef = t
  await t.run('Do the work')
  // The steered message lands after the tool result (never between a tool call and its result)
  expect(transcript(t.model.calls[1]!)).toEqual([
    'user: Do the work',
    'assistant: [tool-call ext_work]',
    'tool: [tool-result ext_work]',
    'user: Steered note',
  ])
})

test('custom messages and custom entries survive a resume; custom entries never reach the model', async () => {
  const t = createTestVela({
    extensions: ['-builtin:memory'],
    responses: [fauxText('ok')],
  })
  await t.ready()
  const db = openDatabase({ path: join(t.dataDir, 'vela.db') })
  try {
    const store = new SessionStore(t.sessionId, db)
    await store.loadSaved()
    store.appendCustom('counter', { count: 3 })
    store.appendCustomMessage(
      { role: 'user', content: [{ type: 'text', text: 'Saved note' }] },
      { customType: 'note', display: true },
    )
    await store.flush()
  } finally {
    db.close()
  }
  await t.run('hi')
  await t.cleanup({ keepDir: true })

  let resumedMeta: ReturnType<ExtensionSession['customMessageOf']>
  const resumed = createTestVela({
    cwd: t.cwd,
    extensions: [
      '-builtin:memory',
      (vela) => {
        vela.on('before_agent_start', (_e, ctx) => {
          resumedMeta = ctx.session.customMessageOf(ctx.session.messages[0]!)
        })
      },
    ],
    responses: [fauxText('again')],
  })
  await resumed.ready()
  const snap = await resumed.runtime.sessions.inspect(resumed.sessionId, {
    includeEntries: true,
  })
  expect(snap.entries.find((e) => e.type === 'custom')).toMatchObject({
    customType: 'counter',
    data: { count: 3 },
  })
  await resumed.run('more')
  expect(resumedMeta).toEqual({
    customType: 'note',
    display: true,
  })
  expect(transcript(resumed.model.calls[0]!)).toEqual([
    'user: Saved note',
    'user: hi',
    'assistant: ok',
    'user: more',
  ])
  expect(JSON.stringify(resumed.model.calls[0]!.prompt)).not.toContain(
    'counter',
  )
})

test('custom entries alone are not listed in session summaries until a message is committed', async () => {
  const first = createTestVela({ extensions: ['-builtin:memory'] })
  await first.ready()
  const db = openDatabase({ path: join(first.dataDir, 'vela.db') })
  try {
    const store = new SessionStore(first.sessionId, db)
    await store.loadSaved()
    store.appendCustom('state', { n: 1 })
    await store.flush()
    expect(await first.runtime.sessions.listSummaries()).toEqual([])
    store.appendCustomMessage(
      { role: 'user', content: 'Saved note' },
      { customType: 'note', display: false },
    )
    await store.flush()
  } finally {
    db.close()
  }
  await first.cleanup({ keepDir: true })

  const second = createTestVela({
    cwd: first.cwd,
    extensions: ['-builtin:memory'],
  })
  await second.ready()
  const snap = await second.runtime.sessions.inspect(second.sessionId, {
    includeEntries: true,
  })
  expect(
    snap.entries
      .filter((e) => e.type === 'custom' || e.type === 'custom_message')
      .map((e) => e.type),
  ).toEqual(['custom', 'custom_message'])
})

test('a throwing before_agent_start handler is logged and skipped without blocking the prompt', async () => {
  const errors: string[] = []
  function ext(vela: ExtensionAPI) {
    vela.on('before_agent_start', () => {
      throw new Error('hook boom')
    })
  }
  const t = createTestVela({
    extensions: [ext, '-builtin:memory'],
    logger: {
      debug() {},
      info() {},
      warn() {},
      error: (msg) => errors.push(msg),
    },
    responses: [fauxText('ok')],
  })
  await t.run('first')
  expect(t.lastAssistantText()).toBe('ok')
  expect(errors.join('\n')).toContain('hook boom')
  expect(transcript(t.model.calls[0]!)).toEqual(['user: first'])
})

// ---------- context / input ----------

test('context handlers change what a request sends, not the history', async () => {
  function ext(vela: ExtensionAPI) {
    vela.on('context', (event) => {
      event.messages.push({ role: 'user', content: 'Injected per request' })
      const first = event.messages[0]!
      if (typeof first.content === 'string') first.content = 'Rewritten'
    })
    vela.on('context', (event) => ({
      messages: event.messages.filter((m) => m.content !== 'drop me'),
    }))
  }
  const t = createTestVela({
    extensions: [ext, '-builtin:memory'],
    responses: [fauxText('one'), fauxText('two')],
  })
  await t.run('drop me')
  expect(transcript(t.model.calls[0]!)).toEqual([
    'user: Rewritten',
    'user: Injected per request',
  ])
  await t.run('second')
  expect(t.messages.map((m) => m.content)).toEqual([
    'drop me',
    [{ type: 'text', text: 'one' }],
    'second',
    [{ type: 'text', text: 'two' }],
  ])
})

test('input handlers transform or handle input, after extension commands and before templates', async () => {
  const seen: string[] = []
  function ext(vela: ExtensionAPI) {
    vela.registerCommand('ping', {
      handler: (_args, ctx) => ctx.notify('pong'),
    })
    vela.on('input', (event) => {
      seen.push(`${event.source}:${event.text}`)
      if (event.text === 'skip') return { action: 'handled' }
      if (event.text.startsWith('shout '))
        return { action: 'transform', text: event.text.slice(6).toUpperCase() }
      if (event.text.startsWith('greet '))
        return { action: 'transform', text: `/greet ${event.text.slice(6)}` }
    })
    vela.on('input', (event) => {
      seen.push(`second:${event.text}`)
    })
  }
  const t = createTestVela({
    extensions: [ext],
    files: { '.vela/prompts/greet.md': 'Hello $1 from the template' },
    responses: [
      (req) => fauxText(req.lastUserText),
      (req) => fauxText(req.lastUserText),
    ],
  })
  await t.run('/ping')
  await t.run('skip')
  await t.run('shout hello')
  await t.run('greet Liam')
  // /ping ran as a command without input handlers; `skip` stopped at the first handler;
  // `greet Liam` transformed into `/greet Liam` before prompt template expansion.
  expect(seen).toEqual([
    'interactive:skip',
    'interactive:shout hello',
    'second:HELLO',
    'interactive:greet Liam',
    'second:/greet Liam',
  ])
  expect(t.model.calls.map((c) => c.lastUserText)).toEqual([
    'HELLO',
    'Hello Liam from the template',
  ])
})

// ---------- provider hooks ----------

test('provider hooks see and change requests, response headers and raw stream chunks', async () => {
  const headers: Record<string, string>[] = []
  const raw: unknown[] = []
  function ext(vela: ExtensionAPI) {
    vela.on('before_provider_request', (event) => {
      event.params.headers = { ...event.params.headers, 'x-trace': 'abc' }
    })
    vela.on('before_provider_request', (event) => ({
      ...event.params,
      maxOutputTokens: 123,
    }))
    vela.on('after_provider_response', (event) => {
      headers.push(event.headers)
    })
    vela.on('provider_stream_event', (event) => {
      raw.push(event.data)
      expect(event.provider).toBe('faux')
    })
  }
  const t = createTestVela({
    extensions: [ext],
    responses: [fauxText('streamed answer')],
  })
  await t.run('hi')
  expect(t.model.calls[0]!.headers).toMatchObject({ 'x-trace': 'abc' })
  expect(headers).toEqual([{ 'x-faux-request': '1' }])
  expect(raw.length).toBeGreaterThan(0)
  // Raw chunks were requested for the hook only: the answer streams as usual
  expect(t.lastAssistantText()).toBe('streamed answer')
  expect(t.streamedText()).toBe('streamed answer')
})

test('without provider_stream_event handlers no raw chunks are requested', async () => {
  const t = createTestVela({ responses: [fauxText('plain')] })
  await t.run('hi')
  expect(t.lastAssistantText()).toBe('plain')
})

test('an extension tool returning ToolExecutionResult gives the model its text and UIs its details', async () => {
  function ext(vela: ExtensionAPI) {
    vela.registerTool({
      name: 'count',
      description: 'Counts',
      inputSchema: z.object({ fail: z.boolean() }),
      execute: async ({ fail }: { fail: boolean }) =>
        fail
          ? new ToolExecutionResult({ n: 0 }, 'Nothing to count', {
              isError: true,
            })
          : new ToolExecutionResult({ n: 3 }, 'Counted 3'),
    })
  }
  const t = createTestVela({
    extensions: [ext],
    responses: [
      fauxToolCall('ext_count', { fail: false }),
      fauxToolCall('ext_count', { fail: true }),
      fauxText('done'),
    ],
  })
  await t.run('Count')
  const [ok, failed] = t.eventsOf('tool_finished')
  expect(ok).toMatchObject({
    isError: false,
    result: 'Counted 3',
    details: { n: 3 },
  })
  // An error result carries no details (like the built-in tools)
  expect(failed).toMatchObject({ isError: true })
  expect(failed!.details).toBeUndefined()
  expect(JSON.stringify(t.model.calls[1]!.prompt)).toContain('Counted 3')
  expect(JSON.stringify(t.model.calls[1]!.prompt)).not.toContain('"n":3')
})

test('t.messages is the context the model receives, including hook messages', async () => {
  const t = createTestVela({
    extensions: [
      (vela: ExtensionAPI) => {
        vela.on('before_agent_start', () => ({
          message: { customType: 'note', content: 'Hook note', display: false },
        }))
      },
      '-builtin:memory',
    ],
    responses: [fauxText('ok')],
  })
  await t.run('Question')
  expect(
    t.messages.map((m) =>
      typeof m.content === 'string' ? `${m.role}: ${m.content}` : m.role,
    ),
  ).toEqual(transcript(t.model.calls[0]!).concat('assistant'))
})

test("t.run() reports its own prompt's failure, not a queued follow-up's success", async () => {
  let t!: ReturnType<typeof createTestVela>
  t = createTestVela({
    limits: { maxRetries: 0 },
    responses: [
      () => {
        void t.runtime.steer(t.sessionId, 'Follow-up')
        return fauxError('400 Bad Request')
      },
      fauxText('OK'),
    ],
  })
  await expect(t.run('First')).rejects.toThrow('400')
})

test('t.run() reports a failure of its run after an approval resumes it', async () => {
  let t!: ReturnType<typeof createTestVela>
  t = createTestVela({
    limits: { maxRetries: 0 },
    responses: [
      fauxToolCall('bash', { command: 'echo hi' }),
      fauxError('400 Bad Request'),
    ],
    toolApprovalCheck: (toolName) =>
      toolName === 'bash' ? { requireApproval: true } : undefined,
  })
  const unsub = t.runtime.events.subscribe((event) => {
    if (event.type !== 'run_finished' || event.status !== 'waiting_human')
      return
    void t.runtime.approvals.list(t.sessionId).then(([approval]) =>
      t.runtime.approvals.resolve({
        approvalId: approval!.id,
        decision: 'approved',
      }),
    )
  })
  try {
    await expect(t.run('go')).rejects.toThrow('400')
  } finally {
    unsub()
  }
})
