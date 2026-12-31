import { afterAll, afterEach, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { LanguageModelV4 } from '@ai-sdk/provider'
import { jsonSchema, type ToolSet, tool } from 'ai'
import { StepMessage } from '../../../src/driver/agent/step.ts'
import { loadModels, memoryCredentialStore } from '../../../src/driver/index.ts'
import { applyEditsToNormalizedContent } from '../../../src/driver/tools/edit-diff.ts'
import { ModelRegistry } from '../../../src/providers/models/index.ts'

const dir = mkdtempSync(join(tmpdir(), 'vela-s2a-unit-'))

const realFetch = globalThis.fetch

afterEach(() => {
  globalThis.fetch = realFetch
})

afterAll(() => {
  rmSync(dir, { recursive: true, force: true })
})

test('StepMessage deep-merges nested providerMetadata and throttles incremental tool JSON parsing', async () => {
  const events: unknown[] = []
  const step = new StepMessage((e) => events.push(e))
  step.textStart('t1', {
    openai: { phase: 'commentary', nested: { a: 1 } },
  })
  step.textDelta('t1', 'hi', {
    openai: { itemId: 'msg_1', nested: { b: 2 } },
  })
  step.textEnd('t1', { anthropic: { cacheControl: { type: 'ephemeral' } } })

  expect(step.snapshot().content[0]).toEqual({
    type: 'text',
    text: 'hi',
    providerOptions: {
      openai: { phase: 'commentary', itemId: 'msg_1', nested: { a: 1, b: 2 } },
      anthropic: { cacheControl: { type: 'ephemeral' } },
    },
  })

  step.toolCallStart('tc1', 'read')
  await step.toolCallDelta('tc1', '{"a":1')
  expect((step.snapshot().content[1] as { input: unknown }).input).toEqual({
    a: 1,
  })
  // Immediate second delta within 50ms skips re-parsing partial JSON
  await step.toolCallDelta('tc1', ',"b":2}')
  expect((step.snapshot().content[1] as { input: unknown }).input).toEqual({
    a: 1,
  })
  const toolDeltaUpdates = events.filter(
    (e) =>
      (e as { assistantMessageEvent?: { type?: string } }).assistantMessageEvent
        ?.type === 'toolcall_delta',
  )
  expect(toolDeltaUpdates).toHaveLength(2)
  step.toolCallEnd({
    toolCallId: 'tc1',
    toolName: 'read',
    input: { a: 1, b: 2 },
  })
  expect(step.toolCalls[0]?.input).toEqual({ a: 1, b: 2 })
})

test('streamProviderStep preserves split reasoning/text metadata in both checkpoints and finalStep', async () => {
  const { streamProviderStep } = await import(
    '../../../src/providers/runtime.ts'
  )
  const { createFauxModel } = await import('../../../src/testing/core/index.ts')
  const faux = createFauxModel({
    responses: [
      {
        reasoning: 'plan',
        toolCalls: [{ name: 'ping', input: {} }],
      },
    ],
  })
  const orig = faux.doStream.bind(faux)
  faux.doStream = async (opts) => {
    const res = await orig(opts)
    return {
      ...res,
      stream: res.stream.pipeThrough(
        new TransformStream({
          transform(part, controller) {
            if (part.type === 'reasoning-start') {
              controller.enqueue({
                ...part,
                providerMetadata: {
                  openai: { reasoningEncryptedContent: 'enc-secret' },
                },
              })
              return
            }
            if (part.type === 'reasoning-end') {
              controller.enqueue({
                ...part,
                providerMetadata: { openai: { itemId: 'rs_split' } },
              })
              return
            }
            controller.enqueue(part)
          },
        }),
      ),
    }
  }
  const { stream, getFinalStep } = streamProviderStep({
    model: faux,
    system: 's',
    messages: [{ role: 'user', content: 'hi' }],
    tools: {
      sdkTools: {
        ping: tool({ inputSchema: jsonSchema({ type: 'object' }) }),
      },
      toolDefinitions: [],
      hasHostedTools: false,
    },
  })
  for await (const _ of stream) {
  }
  const finalStep = await getFinalStep()
  const finalAssistant = finalStep.messages[0]
  expect(finalAssistant?.role).toBe('assistant')
  if (!finalAssistant) throw new Error('expected finalAssistant')
  const finalThinking = (
    finalAssistant.content as Array<{
      type: string
      providerOptions?: unknown
    }>
  ).find((p) => p.type === 'thinking')
  expect(finalThinking?.providerOptions).toEqual({
    openai: { reasoningEncryptedContent: 'enc-secret', itemId: 'rs_split' },
  })
})

test('store:false Responses output strips itemIds so later API-key store:true replay emits no item_reference', async () => {
  const { streamProviderStep } = await import(
    '../../../src/providers/runtime.ts'
  )
  const cfgDir = join(dir, 'stateless-to-stored')
  mkdirSync(cfgDir, { recursive: true })
  writeFileSync(
    join(cfgDir, 'config.json'),
    JSON.stringify({
      providers: {
        oauthStateless: {
          api: 'openai-responses',
          baseUrl: 'https://example.test/v1',
          apiKey: 'test',
          compat: { store: false },
          models: [{ id: 'r1', reasoning: true }],
        },
        apiStored: {
          api: 'openai-responses',
          baseUrl: 'https://example.test/v1',
          apiKey: 'test',
          compat: { store: true },
          models: [{ id: 'r1', reasoning: true }],
        },
      },
    }),
  )
  const requests: Record<string, unknown>[] = []
  globalThis.fetch = (async (_url, init) => {
    const body = JSON.parse(String(init?.body))
    requests.push(body)
    if (requests.length === 1) {
      const reasoningItem = {
        id: 'rs_stateless',
        type: 'reasoning',
        encrypted_content: 'enc-stateless',
        summary: [{ type: 'summary_text', text: 'thought' }],
      }
      const messageItem = {
        id: 'msg_stateless',
        type: 'message',
        role: 'assistant',
        phase: 'final_answer',
        content: [{ type: 'output_text', text: 'answer', annotations: [] }],
      }
      const response = {
        id: 'resp_1',
        created_at: 1,
        model: body.model,
        status: 'completed',
        output: [reasoningItem, messageItem],
        usage: { input_tokens: 5, output_tokens: 5 },
      }
      const events = [
        { type: 'response.created', response },
        {
          type: 'response.output_item.added',
          output_index: 0,
          item: { ...reasoningItem, summary: [] },
        },
        {
          type: 'response.reasoning_summary_text.delta',
          output_index: 0,
          item_id: 'rs_stateless',
          summary_index: 0,
          delta: 'thought',
        },
        {
          type: 'response.output_item.done',
          output_index: 0,
          item: reasoningItem,
        },
        {
          type: 'response.output_item.added',
          output_index: 1,
          item: messageItem,
        },
        {
          type: 'response.output_text.delta',
          output_index: 1,
          item_id: 'msg_stateless',
          delta: 'answer',
        },
        {
          type: 'response.output_item.done',
          output_index: 1,
          item: messageItem,
        },
        { type: 'response.completed', response },
      ]
      return new Response(
        events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(''),
        { headers: { 'content-type': 'text/event-stream' } },
      )
    }
    const doneMsg = {
      id: 'msg_2',
      type: 'message',
      role: 'assistant',
      phase: 'final_answer',
      content: [{ type: 'output_text', text: 'ok', annotations: [] }],
    }
    const doneResponse = {
      id: 'resp_2',
      created_at: 2,
      model: body.model,
      status: 'completed',
      output: [doneMsg],
      usage: { input_tokens: 5, output_tokens: 2 },
    }
    return new Response(
      [
        { type: 'response.created', response: doneResponse },
        { type: 'response.output_item.added', output_index: 0, item: doneMsg },
        {
          type: 'response.output_text.delta',
          output_index: 0,
          item_id: 'msg_2',
          delta: 'ok',
        },
        { type: 'response.output_item.done', output_index: 0, item: doneMsg },
        { type: 'response.completed', response: doneResponse },
      ]
        .map((event) => `data: ${JSON.stringify(event)}\n\n`)
        .join(''),
      { headers: { 'content-type': 'text/event-stream' } },
    )
  }) as typeof fetch

  const registry = new ModelRegistry(
    loadModels({ agentDir: cfgDir }),
    memoryCredentialStore({}),
  )
  const stateless = registry.resolve('oauthStateless/r1').model
  const { stream, getFinalStep } = streamProviderStep({
    model: stateless,
    system: 's',
    messages: [{ role: 'user', content: 'q1' }],
    tools: { sdkTools: {}, toolDefinitions: [], hasHostedTools: false },
  })
  for await (const _ of stream) {
  }
  const saved = (await getFinalStep()).messages
  const stored = registry.resolve('apiStored/r1').model
  const next = streamProviderStep({
    model: stored,
    system: 's',
    messages: [
      { role: 'user', content: 'q1' },
      ...saved,
      { role: 'user', content: 'q2' },
    ],
    tools: { sdkTools: {}, toolDefinitions: [], hasHostedTools: false },
  })
  for await (const _ of next.stream) {
  }
  await next.getFinalStep()
  const serialized = JSON.stringify(requests[1]?.input ?? [])
  expect(serialized).not.toContain('item_reference')
  expect(serialized).not.toContain('rs_stateless')
  expect(serialized).not.toContain('msg_stateless')
  expect(serialized).toContain('enc-stateless')
})

test('streamProviderStep aligns start and end metadata when preceded by empty text blocks', async () => {
  const { streamProviderStep } = await import(
    '../../../src/providers/runtime.ts'
  )
  const { createFauxModel } = await import('../../../src/testing/core/index.ts')
  const faux = createFauxModel({
    responses: [{ text: 'ok', toolCalls: [{ name: 'ping', input: {} }] }],
  })
  const orig = faux.doStream.bind(faux)
  faux.doStream = async (opts) => {
    const res = await orig(opts)
    return {
      ...res,
      stream: res.stream.pipeThrough(
        new TransformStream({
          transform(part, controller) {
            if (part.type === 'text-start') {
              controller.enqueue({ type: 'text-start', id: 'empty-text' })
              controller.enqueue({ type: 'text-end', id: 'empty-text' })
              controller.enqueue({
                ...part,
                providerMetadata: { openai: { phase: 'commentary' } },
              })
              return
            }
            if (part.type === 'text-end') {
              controller.enqueue({
                ...part,
                providerMetadata: { openai: { itemId: 'msg_real' } },
              })
              return
            }
            controller.enqueue(part)
          },
        }),
      ),
    }
  }
  const { stream, getFinalStep } = streamProviderStep({
    model: faux,
    system: 's',
    messages: [{ role: 'user', content: 'hi' }],
    tools: {
      sdkTools: {
        ping: tool({
          description: 'ping',
          inputSchema: jsonSchema({ type: 'object', properties: {} }),
        }),
      },
      toolDefinitions: [],
      hasHostedTools: false,
    },
  })
  for await (const _ of stream) {
  }
  const finalStep = await getFinalStep()
  const finalAssistant = finalStep.messages[0]
  if (!finalAssistant) throw new Error('expected finalAssistant')
  const finalText = (
    finalAssistant.content as Array<{ type: string; providerOptions?: unknown }>
  ).find((p) => p.type === 'text')
  expect(finalText?.providerOptions).toEqual({
    openai: { phase: 'commentary', itemId: 'msg_real' },
  })
})

test('azure store:false strips azure.itemId and replays stateless hosted web_search without item_reference', async () => {
  const cfgDir = join(dir, 'azure-stateless')
  mkdirSync(cfgDir, { recursive: true })
  writeFileSync(
    join(cfgDir, 'config.json'),
    JSON.stringify({
      providers: {
        azure: {
          api: 'openai-responses',
          baseUrl: 'https://example.test/v1',
          apiKey: 'test',
          compat: { store: false, hostedTools: ['web_search'] },
          models: [{ id: 'gpt-5' }],
        },
        azureStored: {
          api: 'openai-responses',
          baseUrl: 'https://example.test/v1',
          apiKey: 'test',
          compat: { store: true, hostedTools: ['web_search'] },
          models: [{ id: 'gpt-5' }],
        },
      },
    }),
  )
  const requests: Record<string, unknown>[] = []
  globalThis.fetch = (async (_url, init) => {
    const body = JSON.parse(String(init?.body)) as Record<string, unknown>
    requests.push(body)
    if (requests.length === 1) {
      return Response.json({
        id: 'resp_az_1',
        created_at: 1,
        model: 'gpt-5',
        status: 'completed',
        output: [
          {
            id: 'ws_stateless',
            type: 'web_search_call',
            status: 'completed',
            action: { type: 'search', query: 'vela release' },
          },
          {
            id: 'msg_unstored',
            type: 'message',
            role: 'assistant',
            phase: 'final_answer',
            content: [
              { type: 'output_text', text: 'searched', annotations: [] },
            ],
          },
        ],
        usage: { input_tokens: 5, output_tokens: 4 },
      })
    }
    return Response.json({
      id: 'resp_az_2',
      created_at: 2,
      model: 'gpt-5',
      status: 'completed',
      output: [
        {
          id: 'msg_2',
          type: 'message',
          role: 'assistant',
          content: [{ type: 'output_text', text: 'ok', annotations: [] }],
        },
      ],
      usage: { input_tokens: 6, output_tokens: 2 },
    })
  }) as typeof fetch
  const reg = new ModelRegistry(
    loadModels({ agentDir: cfgDir }),
    memoryCredentialStore({}),
  )
  const { generateText } = await import('ai')
  const { fromAiResponseMessage, toAiModelMessages } = await import(
    '../../../src/providers/messages.ts'
  )
  const stateless = reg.resolve('azure/gpt-5').model as LanguageModelV4
  const hosted = await (
    stateless as unknown as {
      hostedTools: () => Promise<ToolSet>
    }
  ).hostedTools()
  const first = await generateText({
    model: stateless,
    prompt: 'search vela',
    tools: hosted,
    maxRetries: 0,
  })
  const saved = first.response.messages.map((m) =>
    fromAiResponseMessage(m as never),
  )
  const stored = reg.resolve('azureStored/gpt-5').model as LanguageModelV4
  await generateText({
    model: stored,
    messages: toAiModelMessages([
      { role: 'user', content: 'search vela' },
      ...saved,
      { role: 'user', content: 'follow up' },
    ]) as never,
    maxRetries: 0,
  })
  const wire = JSON.stringify(requests[1]?.input ?? [])
  expect(wire).not.toContain('item_reference')
  expect(wire).not.toContain('msg_unstored')
  expect(wire).not.toContain('ws_stateless')
  expect(wire).not.toContain('"vela"')
  expect(wire).toContain('Provider web_search')
})

test('withProviderHooks preserves custom anthropic protocol classification and edit-diff catches ligatures & overlaps', async () => {
  const { withProviderHooks } = await import('../../../src/providers/hooks.ts')
  const { isAnthropicMessagesModel } = await import(
    '../../../src/providers/models-config.ts'
  )
  const { streamProviderStep } = await import(
    '../../../src/providers/runtime.ts'
  )
  const cfgDir = join(dir, 'hooked-anthropic')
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
  let bodyMessages: unknown
  globalThis.fetch = (async (_url, init) => {
    bodyMessages = JSON.parse(String(init?.body)).messages
    return new Response(JSON.stringify({ error: { message: 'stop' } }), {
      status: 400,
      headers: { 'content-type': 'application/json' },
    })
  }) as typeof fetch
  const reg = new ModelRegistry(
    loadModels({ agentDir: cfgDir }),
    memoryCredentialStore({}),
  )
  const hooked = withProviderHooks(reg.resolve('company/claude-custom').model, {
    has: () => false,
    beforeRequest: async (p) => p,
    afterResponse: async () => {},
    streamEvent: () => {},
  })
  expect(isAnthropicMessagesModel(hooked)).toBe(true)
  const { stream } = streamProviderStep({
    model: hooked,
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
  const wire = JSON.stringify(bodyMessages ?? [])
  expect(wire).not.toContain('"a:b"')
  expect(wire).toContain('"a_b"')

  expect(() =>
    applyEditsToNormalizedContent(
      'o\uFB03ce',
      [{ oldText: 'ic', newText: 'X' }],
      'ligature.txt',
    ),
  ).toThrow('Could not find')
  expect(() =>
    applyEditsToNormalizedContent(
      'aaa',
      [{ oldText: 'aa', newText: 'X' }],
      'overlap.txt',
    ),
  ).toThrow('Found 2 occurrences')
  expect(() =>
    applyEditsToNormalizedContent(
      'a\u2014a\u2014a',
      [{ oldText: 'a-a', newText: 'X' }],
      'overlap-fuzzy.txt',
    ),
  ).toThrow('Found 2 occurrences')
})
