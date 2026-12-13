import { afterEach, expect, test } from 'bun:test'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { APICallError } from '@ai-sdk/provider'
import { createRuntime, type RuntimeEvent } from '@glows777/vela'
import { runPrintMode } from '../../packages/vela/src/cli/print-mode.ts'
import {
  fauxError,
  fauxHang,
  fauxText,
} from '../../packages/vela/src/testing/core/index.ts'
import {
  KEYS,
  seedCliSession,
  startTui,
  stopTuis,
} from '../support/terminal.ts'
import {
  captureConsole,
  cleanupTestVelas,
  createTestVela,
  tempDir,
} from '../support/vela.ts'

afterEach(async () => {
  await stopTuis()
  await cleanupTestVelas()
})

const apiError = (
  statusCode: number | undefined,
  message: string,
  responseBody?: string,
  cause?: unknown,
) =>
  new APICallError({
    statusCode,
    message,
    responseBody,
    cause,
    url: 'https://provider.example/chat/completions',
    requestBodyValues: {},
  })

const cases = [
  {
    name: '401',
    error: apiError(401, 'Invalid key'),
    kind: 'auth',
    hint: 'Check your API key: /login or vela setup.',
    retries: 0,
  },
  {
    name: '403',
    error: apiError(403, 'Access denied'),
    kind: 'auth',
    hint: 'Check your API key: /login or vela setup.',
    retries: 0,
  },
  {
    name: '402',
    error: apiError(402, 'Payment required'),
    kind: 'billing',
    hint: 'Check your provider balance and billing limits.',
    retries: 0,
  },
  {
    name: 'balance body',
    error: apiError(
      400,
      'Request rejected',
      '{"error":{"message":"Insufficient Balance"}}',
    ),
    kind: 'billing',
    hint: 'Check your provider balance and billing limits.',
    retries: 0,
  },
  {
    name: '429 quota body',
    error: apiError(
      429,
      'Quota exhausted',
      '{"error":{"code":"insufficient_quota"}}',
    ),
    kind: 'billing',
    hint: 'Check your provider balance and billing limits.',
    retries: 0,
  },
  {
    name: 'ChatGPT plan limit',
    error: apiError(
      429,
      'Plan limit reached',
      '{"error":{"code":"subscription_sharing_usage_limit_exceeded"}}',
    ),
    kind: 'billing',
    hint: "Check plan usage at https://chatgpt.com/settings/usage; the limit can be the plan's or one set for this app only.",
    retries: 0,
  },
  {
    name: 'ChatGPT plan limit mid-stream',
    error: apiError(
      undefined,
      'Plan limit reached',
      '{"type":"response.failed","response":{"error":{"code":"subscription_sharing_usage_limit_exceeded"}}}',
    ),
    kind: 'billing',
    hint: "Check plan usage at https://chatgpt.com/settings/usage; the limit can be the plan's or one set for this app only.",
    retries: 0,
  },
  {
    name: 'ChatGPT sign-in refused',
    error: apiError(
      401,
      'Subscriber context invalid',
      '{"error":{"code":"subscription_sharing_invalid_user"}}',
    ),
    kind: 'auth',
    hint: 'The ChatGPT sign-in could not be validated, so sign in again.',
    retries: 0,
  },
  {
    name: '429 after retries',
    error: apiError(429, 'Too many requests'),
    kind: 'rate_limit',
    hint: 'Wait a moment and retry, or use another model.',
    retries: 1,
  },
  {
    name: 'network',
    error: new Error('fetch failed: ECONNRESET'),
    kind: 'network',
    hint: 'Check your connection and provider URL, then retry.',
    retries: 1,
  },
  {
    name: 'network cause',
    error: apiError(
      undefined,
      'Cannot connect',
      undefined,
      Object.assign(new Error('socket closed'), { code: 'EPIPE' }),
    ),
    kind: 'network',
    hint: 'Check your connection and provider URL, then retry.',
    retries: 0,
  },
  {
    name: 'context overflow',
    error: apiError(
      400,
      'Request too long',
      '{"error":{"code":"context_length_exceeded"}}',
    ),
    kind: 'context_overflow',
    hint: 'Shorten the conversation or start a new session.',
    retries: 0,
  },
  {
    name: 'Bedrock throttling is not context overflow',
    error: apiError(
      400,
      'Throttling error: Too many tokens, please wait before trying again.',
    ),
    kind: 'provider',
    hint: 'Check the provider status and model settings, then retry.',
    retries: 0,
  },
  {
    name: 'provider',
    error: apiError(503, 'Service unavailable'),
    kind: 'provider',
    hint: 'Check the provider status and model settings, then retry.',
    retries: 1,
  },
  {
    name: 'unknown',
    error: new Error('Unexpected failure'),
    kind: 'unknown',
    hint: 'Check the error above and retry; if it persists, report it.',
    retries: 0,
  },
] as const

for (const scenario of cases) {
  const fixture = () =>
    createTestVela({
      responses: Array.from({ length: scenario.retries + 1 }, () =>
        fauxError(scenario.error),
      ),
      limits: { maxRetries: 1 },
      autoCompaction: false,
    })

  test(`${scenario.name}: SDK keeps the raw error and retry count and adds a kind`, async () => {
    const t = fixture()
    await expect(t.run('hello')).rejects.toThrow(scenario.error.message)
    const end = t.eventsOf('run_finished').at(-1)
    expect(end).toMatchObject({
      status: 'failed',
      errorKind: scenario.kind,
      errorHint: scenario.hint,
    })
    expect(end?.error).toContain(scenario.error.message)
    expect(t.eventsOf('auto_retry_start')).toHaveLength(scenario.retries)
  })

  test(`${scenario.name}: print mode keeps the raw error and adds one hint`, async () => {
    const t = fixture()
    await seedCliSession(t)
    await t.ready()
    const { result, output } = await captureConsole(() =>
      runPrintMode({
        runtime: t.runtime,
        session: t.client,
        messages: ['hello'],
        mode: 'text',
      }),
    )
    expect(result).toBe(1)
    expect(output).toContain(scenario.error.message)
    expect(output.split(scenario.hint)).toHaveLength(2)
  })

  test(`${scenario.name}: TUI keeps the raw error and displays the hint`, async () => {
    const t = fixture()
    await seedCliSession(t)
    await t.ready()
    const tui = await startTui(t, { sessionId: 'default' })
    await tui.started
    tui.terminal.type('hello')
    tui.terminal.press(KEYS.enter)
    await tui.until(() => t.eventsOf('run_finished').length > 0)
    await t.runtime.waitForIdle('default')
    // The TUI wraps long lines at the terminal width, so compare with whitespace collapsed
    const screen = tui.screen().replace(/\s+/g, ' ')
    expect(screen).toContain(scenario.error.message.replace(/\s+/g, ' '))
    expect(screen).toContain(scenario.hint.replace(/\s+/g, ' '))
  })
}

test('createRuntime reports a missing configured provider key with the auth hint', async () => {
  const dir = tempDir('vela-missing-key-')
  const configPath = join(dir.path, 'config.json')
  writeFileSync(
    configPath,
    JSON.stringify({
      providers: {
        keyless: {
          api: 'openai-completions',
          baseUrl: 'http://127.0.0.1:1/v1',
          models: [{ id: 'test-model' }],
        },
      },
    }),
  )
  const runtime = createRuntime({
    agentDir: dir.path,
    defaultModel: 'keyless/test-model',
    mcp: false,
    offline: true,
  })
  try {
    await runtime.ready()
    const session = await runtime.sessions.create({
      location: { environment: 'local', cwd: dir.path },
    })
    const events: RuntimeEvent[] = []
    runtime.events.subscribe((event) => events.push(event))
    await runtime.prompt(session.id, { text: 'hello' })
    await runtime.waitForIdle(session.id)
    expect(events.find((event) => event.type === 'run_finished')).toMatchObject(
      {
        sessionId: session.id,
        status: 'failed',
        error: `Provider keyless has no API key (set apiKey in ${configPath})`,
        errorKind: 'auth',
        errorHint: 'Check your API key: /login or vela setup.',
      },
    )
  } finally {
    await runtime.dispose()
    dir.cleanup()
  }
})

test('successful and aborted runs do not acquire an error kind', async () => {
  const t = createTestVela({ responses: [fauxText('ok'), fauxHang('Waiting')] })
  await t.run('hello')
  const running = t.run('stop')
  const deadline = Date.now() + 2000
  while (!t.streamedText().includes('Waiting')) {
    if (Date.now() > deadline) throw new Error('Faux stream did not start')
    await Bun.sleep(1)
  }
  await t.runtime.stop(t.sessionId)
  await running
  expect(t.eventsOf('run_finished').map((event) => event.status)).toEqual([
    'completed',
    'stopped',
  ])
  for (const end of t.eventsOf('run_finished'))
    expect(end.errorKind).toBeUndefined()
})

for (const followUpFails of [false, true]) {
  test(`print: the first failure keeps its hint after a ${followUpFails ? 'failed' : 'successful'} queued follow-up`, async () => {
    const error = apiError(401, 'Original invalid key')
    const t = createTestVela({
      responses: [
        fauxError(error),
        followUpFails
          ? fauxError(apiError(402, 'Later billing error'))
          : fauxText('Follow-up done'),
      ],
    })
    await seedCliSession(t)
    await t.ready()
    let queued = false
    const unsub = t.runtime.events.subscribe((event) => {
      if (
        event.sessionId === t.sessionId &&
        event.type === 'run_started' &&
        !queued
      ) {
        queued = true
        void t.runtime.steer(t.sessionId, 'Queued steer')
      }
    })
    try {
      const captured = await captureConsole(() =>
        runPrintMode({
          runtime: t.runtime,
          session: t.client,
          messages: ['hello'],
          mode: 'text',
        }),
      )
      expect(captured.result).toBe(1)
      const output = captured.output
      expect(t.model.calls).toHaveLength(2)
      expect(output).toContain('Original invalid key')
      expect(output).toContain('Check your API key: /login or vela setup.')
      expect(output).not.toContain('Check your provider balance')
    } finally {
      unsub()
    }
  })
}
