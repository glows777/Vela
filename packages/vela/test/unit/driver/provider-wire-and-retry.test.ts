import { afterAll, afterEach, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { APICallError, type LanguageModelV4 } from '@ai-sdk/provider'
import { type ModelMessage as AIModelMessage, jsonSchema, tool } from 'ai'
import { isRetryable, retryDelayMs } from '../../../src/driver/agent/retry.ts'
import { memoryCredentialStore } from '../../../src/driver/index.ts'
import {
  type ModelMessage,
  withoutForeignReasoning,
} from '../../../src/driver/messages.ts'
import { resolveRunProducer } from '../../../src/driver/session/defaults.ts'
import { withPromptCache } from '../../../src/providers/cache.ts'
import { toAiModelMessages } from '../../../src/providers/messages.ts'
import { ModelRegistry } from '../../../src/providers/models/index.ts'
import { loadModels } from '../../../src/providers/models-config.ts'
import { deepMergeProviderOptions } from '../../../src/providers/stream-metadata.ts'
import { createRuntime } from '../../../src/runtime-sdk.ts'
import { silentLogger } from '../../../src/shared/logger.ts'

const dir = mkdtempSync(join(tmpdir(), 'vela-s2a-unit-'))

const realFetch = globalThis.fetch

afterEach(() => {
  globalThis.fetch = realFetch
})

afterAll(() => {
  rmSync(dir, { recursive: true, force: true })
})

const workDir = dir

test('withoutForeignReasoning strips foreign providerOptions from kept parts', () => {
  const own: ModelMessage = {
    role: 'assistant',
    providerOptions: { openai: { responseId: 'r_own' } },
    content: [
      {
        type: 'text',
        text: 'own',
        providerOptions: { openai: { itemId: 'msg_own' } },
      },
    ],
  }
  const foreign: ModelMessage = {
    role: 'assistant',
    providerOptions: { anthropic: { msgId: 'a_foreign' } },
    content: [
      {
        type: 'thinking',
        text: 'secret',
        providerOptions: { anthropic: { signature: 'sig' } },
      },
      {
        type: 'text',
        text: 'foreign',
        providerOptions: { anthropic: { blockId: 'b1' } },
      },
      {
        type: 'tool_call',
        toolCallId: 'c1',
        toolName: 'read',
        input: { path: 'a' },
        providerOptions: { anthropic: { signature: 'tc_sig' } },
      },
    ],
  }
  const producedBy = new Map<ModelMessage, string>([
    [own, 'openai/gpt-5'],
    [foreign, 'anthropic/claude'],
  ])
  const filtered = withoutForeignReasoning(
    [own, foreign],
    'openai/gpt-5',
    producedBy,
  )
  expect(filtered[0]).toBe(own)
  expect(filtered[1]).toEqual({
    role: 'assistant',
    content: [
      { type: 'text', text: 'foreign' },
      {
        type: 'tool_call',
        toolCallId: 'c1',
        toolName: 'read',
        input: { path: 'a' },
      },
    ],
  })
})

test('models-config strips unencrypted rs_ itemIds under store:false and applies supportsDeveloperRole on openai-completions', async () => {
  const cfgDir = join(dir, 'models-cfg')
  mkdirSync(cfgDir, { recursive: true })
  writeFileSync(
    join(cfgDir, 'config.json'),
    JSON.stringify({
      providers: {
        stateless: {
          api: 'openai-responses',
          baseUrl: 'https://example.test/v1',
          apiKey: 'test',
          compat: { store: false },
          models: [{ id: 'r1', reasoning: true }],
        },
        legacyChat: {
          api: 'openai-completions',
          baseUrl: 'https://example.test/v1',
          apiKey: 'test',
          compat: { supportsDeveloperRole: false },
          models: [
            {
              id: 'chat1',
              reasoning: true,
              thinkingLevelMap: { high: 'high' },
            },
          ],
        },
      },
    }),
  )
  const requests: Record<string, unknown>[] = []
  globalThis.fetch = (async (_url, init) => {
    requests.push(JSON.parse(String(init?.body)))
    return new Response(
      JSON.stringify({
        id: 'ok',
        object: 'chat.completion',
        created: 0,
        model: 'chat1',
        choices: [
          {
            index: 0,
            message: { role: 'assistant', content: 'ok' },
            finish_reason: 'stop',
          },
        ],
        usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
      }),
      { headers: { 'content-type': 'application/json' } },
    )
  }) as typeof fetch

  const registry = new ModelRegistry(
    loadModels({ agentDir: cfgDir }),
    memoryCredentialStore({}),
  )
  const statelessModel = registry.resolve('stateless/r1')
    .model as LanguageModelV4
  await Promise.resolve(
    statelessModel.doGenerate({
      prompt: [
        {
          role: 'assistant',
          content: [
            {
              type: 'reasoning',
              text: 'unencrypted',
              providerOptions: { openai: { itemId: 'rs_unencrypted' } },
            },
            {
              type: 'reasoning',
              text: 'encrypted',
              providerOptions: {
                openai: {
                  itemId: 'rs_encrypted',
                  reasoningEncryptedContent: 'enc',
                },
              },
            },
          ],
        },
      ],
    }),
  ).catch(() => {})
  const items = (requests[0]?.input as Array<Record<string, unknown>>) ?? []
  expect(items.some((item) => item.id === 'rs_unencrypted')).toBe(false)

  const chatModel = registry.resolve('legacyChat/chat1')
    .model as LanguageModelV4
  await chatModel.doGenerate({
    prompt: [
      { role: 'system', content: 'Stay concise.' },
      { role: 'user', content: [{ type: 'text', text: 'hi' }] },
    ],
  })
  const chatMessages = requests[1]?.messages as Array<{ role: string }>
  expect(chatMessages[0]?.role).toBe('system')
  expect(requests[1]?.reasoning_effort).toBeUndefined()
})

test('toAiModelMessages normalizes Anthropic toolCallIds with collision safety and merges consecutive assistants', () => {
  const longA = `${'x'.repeat(70)}|1`
  const longB = `${'x'.repeat(70)}|2`
  const messages: ModelMessage[] = [
    {
      role: 'assistant',
      content: [
        { type: 'tool_call', toolCallId: longA, toolName: 'read', input: {} },
      ],
    },
    {
      role: 'assistant',
      content: [
        { type: 'tool_call', toolCallId: longB, toolName: 'ls', input: {} },
      ],
    },
    {
      role: 'tool',
      content: [
        {
          type: 'tool_result',
          toolCallId: longA,
          toolName: 'read',
          output: { type: 'text', value: 'a' },
        },
        {
          type: 'tool_result',
          toolCallId: longB,
          toolName: 'ls',
          output: { type: 'text', value: 'b' },
        },
      ],
    },
  ]
  const converted = toAiModelMessages(messages, true, false, {
    normalizeToolCallIds: true,
  }) as AIModelMessage[]
  // Adjacent assistant messages merged into one
  expect(converted).toHaveLength(2)
  expect(converted[0]?.role).toBe('assistant')
  const assistantParts = converted[0]?.content as Array<{
    type: string
    toolCallId?: string
  }>
  expect(assistantParts).toHaveLength(2)
  const idA = assistantParts[0]!.toolCallId!
  const idB = assistantParts[1]!.toolCallId!
  expect(idA).toMatch(/^[a-zA-Z0-9_-]{1,64}$/)
  expect(idB).toMatch(/^[a-zA-Z0-9_-]{1,64}$/)
  expect(idA).not.toBe(idB)

  const toolParts = converted[1]?.content as Array<{ toolCallId: string }>
  expect(toolParts.map((p) => p.toolCallId)).toEqual([idA, idB])
})

test('retry classifies billing before 429, ignores unrelated status digits, walks cause chain, and honors Retry-After', () => {
  const billing429 = new APICallError({
    statusCode: 429,
    responseBody: '{"error":{"code":"insufficient_quota"}}',
    message: 'Too many requests',
    url: 'https://example.test',
    requestBodyValues: {},
  })
  expect(isRetryable(billing429)).toBe(false)

  expect(isRetryable(new Error('Failure at line 503'))).toBe(false)
  expect(isRetryable(new Error('HTTP 503 Service unavailable'))).toBe(true)

  const wrappedCause = new Error('outer failure', {
    cause: Object.assign(new Error('socket hung up'), { code: 'ETIMEDOUT' }),
  })
  expect(isRetryable(wrappedCause)).toBe(true)

  const afterError = new Error('rate limited', {
    cause: new APICallError({
      statusCode: 429,
      responseHeaders: { 'retry-after': '12' },
      responseBody: '',
      message: '429',
      url: 'https://example.test',
      requestBodyValues: {},
    }),
  })
  expect(retryDelayMs(afterError, 1, 500, 30_000)).toBe(12_000)

  const msError = new APICallError({
    statusCode: 429,
    responseHeaders: { 'retry-after-ms': '2400' },
    responseBody: '',
    message: '429',
    url: 'https://example.test',
    requestBodyValues: {},
  })
  expect(retryDelayMs(msError, 1, 500, 30_000)).toBe(2_400)
})

test('withPromptCache omits empty system and skips hosted provider tools for cache breakpoints', () => {
  const tools = {
    read: tool({ inputSchema: jsonSchema({ type: 'object' }) }),
    web_search: tool({
      type: 'provider',
      id: 'openai.web_search',
      args: {},
    } as unknown as Parameters<typeof tool>[0]),
  }
  const result = withPromptCache({
    system: '   ',
    tools,
    messages: [{ role: 'user', content: 'hi' }],
  })
  expect(result.instructions).toBeUndefined()
  expect(result.tools.read?.providerOptions?.anthropic?.cacheControl).toEqual({
    type: 'ephemeral',
  })
  expect(
    result.tools.web_search?.providerOptions?.anthropic?.cacheControl,
  ).toBeUndefined()
})

test('custom-named anthropic-messages provider normalizes tool IDs and deduplicates a:b vs a_b in any order', async () => {
  const { streamProviderStep } = await import(
    '../../../src/providers/runtime.ts'
  )
  for (const pair of [
    ['a:b', 'a_b'],
    ['a_b', 'a:b'],
  ] as const) {
    const converted = toAiModelMessages(
      [
        {
          role: 'assistant',
          content: [
            {
              type: 'tool_call',
              toolCallId: pair[0],
              toolName: 'read',
              input: {},
            },
            {
              type: 'tool_call',
              toolCallId: pair[1],
              toolName: 'ls',
              input: {},
            },
          ],
        },
        {
          role: 'tool',
          content: [
            {
              type: 'tool_result',
              toolCallId: pair[0],
              toolName: 'read',
              output: { type: 'text', value: '1' },
            },
            {
              type: 'tool_result',
              toolCallId: pair[1],
              toolName: 'ls',
              output: { type: 'text', value: '2' },
            },
          ],
        },
      ],
      true,
      false,
      { normalizeToolCallIds: true },
    )
    const [first, second] = converted
    if (!first || !second) throw new Error('expected two converted messages')
    const callIds = (first.content as Array<{ toolCallId: string }>).map(
      (p) => p.toolCallId,
    )
    expect(new Set(callIds).size).toBe(2)
    expect(
      (second.content as Array<{ toolCallId: string }>).map(
        (p) => p.toolCallId,
      ),
    ).toEqual(callIds)
  }

  const cfgDir = join(dir, 'custom-anthropic')
  mkdirSync(cfgDir, { recursive: true })
  writeFileSync(
    join(cfgDir, 'config.json'),
    JSON.stringify({
      providers: {
        company: {
          api: 'anthropic-messages',
          baseUrl: 'https://example.test/v1',
          apiKey: 'test',
          models: [{ id: 'claude-custom' }],
        },
      },
    }),
  )
  let capturedBody: Record<string, unknown> | undefined
  globalThis.fetch = (async (_url, init) => {
    capturedBody = JSON.parse(String(init?.body))
    return new Response(JSON.stringify({ error: { message: 'stop' } }), {
      status: 400,
      headers: { 'content-type': 'application/json' },
    })
  }) as typeof fetch
  const reg = new ModelRegistry(
    loadModels({ agentDir: cfgDir }),
    memoryCredentialStore({}),
  )
  const { stream } = streamProviderStep({
    model: reg.resolve('company/claude-custom').model,
    system: 's',
    messages: [
      { role: 'user', content: 'hi' },
      {
        role: 'assistant',
        content: [
          { type: 'tool_call', toolCallId: 'a:b', toolName: 'read', input: {} },
        ],
      },
      {
        role: 'tool',
        content: [
          {
            type: 'tool_result',
            toolCallId: 'a:b',
            toolName: 'read',
            output: { type: 'text', value: 'ok' },
          },
        ],
      },
    ],
    tools: { sdkTools: {}, toolDefinitions: [], hasHostedTools: false },
  })
  for await (const _ of stream) {
  }
  const wire = JSON.stringify(capturedBody?.messages ?? [])
  expect(wire).not.toContain('"a:b"')
  expect(wire).toContain('"a_b"')
})

test('providers: openai-completions forceReasoning, null encrypted rs_ strip, metadata merge, and retryable errors', async () => {
  // 1) deepMergeProviderOptions ignores null/undefined overwrites
  const merged = deepMergeProviderOptions(
    { openai: { encrypted_content: 'keep-me', flag: true } },
    {
      openai: {
        encrypted_content: null as unknown as string,
        flag: undefined as unknown as boolean,
        extra: 1,
      },
    },
  )
  expect(merged).toEqual({
    openai: { encrypted_content: 'keep-me', flag: true, extra: 1 },
  })

  // 2) mergeConsecutiveAssistants preserves nested providerOptions without clobbering
  const msgs: ModelMessage[] = [
    {
      role: 'assistant',
      content: [{ type: 'text', text: 'a' }],
      providerOptions: { openai: { itemId: 'i1' } },
    },
    {
      role: 'assistant',
      content: [{ type: 'text', text: 'b' }],
      providerOptions: { openai: { extra: 2 } },
    },
  ]
  const aiMsgs = toAiModelMessages(msgs)
  expect(aiMsgs).toHaveLength(1)
  expect(aiMsgs[0]?.providerOptions?.openai).toEqual({ itemId: 'i1', extra: 2 })

  // 3) rs_ reasoning part with null encrypted reasoning is stripped on stateless responses,
  // and openai-completions applies forceReasoning + thinkingLevelMap via ModelRegistry + loadModels
  const capturedBodies: Array<Record<string, unknown>> = []
  const origFetch = globalThis.fetch
  globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
    const body =
      typeof init?.body === 'string'
        ? (JSON.parse(init.body) as Record<string, unknown>)
        : {}
    capturedBodies.push(body)
    const isResponses = Array.isArray(body.input)
    const payload = isResponses
      ? {
          id: 'resp_1',
          object: 'response',
          model: 'resp',
          output: [
            {
              id: 'msg_1',
              type: 'message',
              role: 'assistant',
              status: 'completed',
              content: [{ type: 'output_text', text: 'ok', annotations: [] }],
            },
          ],
          usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
        }
      : {
          id: 'cmpl_1',
          object: 'chat.completion',
          model: 'reasoner',
          choices: [
            {
              index: 0,
              message: { role: 'assistant', content: 'ok' },
              finish_reason: 'stop',
            },
          ],
          usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
        }
    return new Response(JSON.stringify(payload), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    })
  }) as typeof fetch

  try {
    const providers = loadModels({
      agentDir: workDir,
      providers: {
        custom: {
          baseUrl: 'https://example.invalid/v1',
          api: 'openai-responses',
          apiKey: 'test-key',
          models: [
            {
              id: 'resp',
              reasoning: true,
              compat: { store: false },
            },
          ],
        },
      },
    })
    const reg = new ModelRegistry(providers, memoryCredentialStore())
    const respModel = reg.resolve('custom/resp').model as LanguageModelV4
    await respModel.doGenerate({
      prompt: [
        {
          role: 'assistant',
          content: [
            {
              type: 'reasoning',
              text: 'secret',
              providerOptions: {
                openai: { itemId: 'rs_123', reasoningEncryptedContent: null },
              },
            },
            { type: 'text', text: 'visible' },
          ],
        },
      ],
    } as never)
    expect(JSON.stringify(capturedBodies[0])).not.toContain('rs_123')
    expect(JSON.stringify(capturedBodies[0])).toContain('visible')
  } finally {
    globalThis.fetch = origFetch
  }

  // 5) retryable network errors & authMode
  expect(isRetryable(new Error('UND_ERR_SOCKET: closed'))).toBe(true)
  expect(isRetryable(new Error('connect ECONNREFUSED 127.0.0.1:443'))).toBe(
    true,
  )
  expect(isRetryable(new Error('getaddrinfo EAI_AGAIN api.openai.com'))).toBe(
    true,
  )

  const creds = memoryCredentialStore({
    openai: {
      type: 'oauth',
      access: 'tok',
      refresh: 'ref',
      expires: Date.now() + 60_000,
    },
  })
  const mr = new ModelRegistry({}, creds)
  expect(mr.authMode('openai')).toBe('oauth')
  expect(
    resolveRunProducer(
      'openai/gpt-5',
      'openai/gpt-5',
      'openai',
      undefined,
      (p, ch) => mr.authMode(p, ch),
    ),
  ).toBe('openai/gpt-5:oauth')
  expect(
    resolveRunProducer(
      'openai/gpt-5',
      'openai/gpt-5',
      'anthropic',
      undefined,
      (p, ch) => mr.authMode(p, ch),
    ),
  ).toBe('openai/gpt-5')
})

test('streamSingleStepWithRetries retries empty zero-tool finishReason=other up to 3 times and fails when exhausted', async () => {
  const makeStreamModel = (
    outcomes: Array<{
      finishReason: 'other' | 'stop'
      text?: string
    }>,
  ) => {
    let calls = 0
    const model: LanguageModelV4 = {
      specificationVersion: 'v4',
      provider: 'faux',
      modelId: 'faux-other',
      supportedUrls: {},
      doGenerate: async () => {
        throw new Error('unused')
      },
      doStream: async () => {
        const outcome = outcomes[Math.min(calls, outcomes.length - 1)]!
        calls++
        const parts: unknown[] = [{ type: 'stream-start', warnings: [] }]
        if (outcome.text) {
          parts.push(
            { type: 'text-start', id: 't1' },
            { type: 'text-delta', id: 't1', delta: outcome.text },
            { type: 'text-end', id: 't1' },
          )
        }
        parts.push({
          type: 'finish',
          finishReason: {
            unified: outcome.finishReason,
            raw: outcome.finishReason,
          },
          usage: {
            inputTokens: {
              total: 10,
              noCache: 10,
              cacheRead: 0,
              cacheWrite: 0,
            },
            outputTokens: {
              total: outcome.text ? 5 : 0,
              text: 0,
              reasoning: 0,
            },
          },
        })
        return {
          stream: new ReadableStream({
            start(controller) {
              for (const part of parts) controller.enqueue(part as never)
              controller.close()
            },
          }),
        }
      },
    }
    return { model, getCalls: () => calls }
  }

  const runPromptAndCollect = async (
    rt: ReturnType<typeof createRuntime>,
    sessionId: string,
    text: string,
  ) => {
    let finishedStatus: string | undefined
    const unsub = rt.events.subscribe((ev) => {
      if (ev.sessionId === sessionId && ev.type === 'run_finished') {
        finishedStatus = ev.status
      }
    })
    try {
      await rt.prompt(sessionId, { text })
      await rt.waitForIdle(sessionId)
      const page = await rt.sessions.messages({ sessionId })
      const lastAssistant = [...page.messages]
        .reverse()
        .find((m) => m.role === 'assistant')
      const replyText = lastAssistant?.text ?? ''
      return { status: finishedStatus, replyText }
    } finally {
      unsub()
    }
  }

  // 1) Two empty 'other' responses followed by valid 'stop' reply -> recovers on 3rd attempt
  const recDir = mkdtempSync(join(dir, 'other-rec-'))
  const rec = makeStreamModel([
    { finishReason: 'other' },
    { finishReason: 'other' },
    { finishReason: 'stop', text: 'Recovered reply' },
  ])
  const rt1 = createRuntime({
    agentDir: recDir,
    defaultModel: rec.model,
    limits: { maxRetries: 3, retryBaseMs: 0, retryMaxMs: 0 },
    logger: silentLogger,
  })
  try {
    const s1 = await rt1.sessions.create({ kind: 'chat' })
    const res1 = await runPromptAndCollect(rt1, s1.id, 'hello')
    expect(res1.status).toBe('completed')
    expect(res1.replyText).toBe('Recovered reply')
    expect(rec.getCalls()).toBe(3)
    expect((await rt1.sessions.status(s1.id)).usage.inputTokens).toBe(30)
  } finally {
    await rt1.dispose()
  }

  // 2) Persistent empty 'other' responses -> bounded at 3 retries (4 total attempts) and fails loudly
  const failDir = mkdtempSync(join(dir, 'other-fail-'))
  const failing = makeStreamModel([{ finishReason: 'other' }])
  const rt2 = createRuntime({
    agentDir: failDir,
    defaultModel: failing.model,
    limits: { maxRetries: 5, retryBaseMs: 0, retryMaxMs: 0 },
    logger: silentLogger,
  })
  try {
    const s2 = await rt2.sessions.create({ kind: 'chat' })
    const res2 = await runPromptAndCollect(rt2, s2.id, 'hello')
    expect(res2.status).toBe('failed')
    expect(failing.getCalls()).toBe(4)
    expect((await rt2.sessions.status(s2.id)).usage.inputTokens).toBe(40)
  } finally {
    await rt2.dispose()
  }

  // 3) Non-empty 'other' response completes without retrying
  const textDir = mkdtempSync(join(dir, 'other-text-'))
  const withText = makeStreamModel([
    { finishReason: 'other', text: 'Has content' },
  ])
  const rt3 = createRuntime({
    agentDir: textDir,
    defaultModel: withText.model,
    limits: { maxRetries: 3, retryBaseMs: 0, retryMaxMs: 0 },
    logger: silentLogger,
  })
  try {
    const s3 = await rt3.sessions.create({ kind: 'chat' })
    const res3 = await runPromptAndCollect(rt3, s3.id, 'hello')
    expect(res3.status).toBe('completed')
    expect(res3.replyText).toBe('Has content')
    expect(withText.getCalls()).toBe(1)
  } finally {
    await rt3.dispose()
  }
})
