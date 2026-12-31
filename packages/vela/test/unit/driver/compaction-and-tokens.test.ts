import { afterAll, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createOpenAI } from '@ai-sdk/openai'
import type { LanguageModelV4 } from '@ai-sdk/provider'
import { openDatabase } from '../../../src/db/sqlite.ts'
import {
  findCompactionCut,
  KEEP_RECENT_TOKENS,
  summarize,
} from '../../../src/driver/context/compressor.ts'
import { ContextManager } from '../../../src/driver/context/manager.ts'
import { createRequestSnapshot } from '../../../src/driver/context/request.ts'
import {
  isToolResultError,
  toolResultOutputToText,
} from '../../../src/driver/context/tool-result-output.ts'
import {
  estimateMessagesTokens,
  estimateTextTokens,
  type ModelMessage,
  stripOpaqueFields,
} from '../../../src/driver/messages.ts'
import {
  preamble,
  SystemPromptBuilder,
} from '../../../src/driver/prompt/index.ts'
import { entriesToMessages } from '../../../src/driver/session/entries.ts'
import { SessionStore } from '../../../src/driver/session/index.ts'
import { TokenTracker } from '../../../src/driver/usage/tracker.ts'
import { createRuntime } from '../../../src/runtime-sdk.ts'
import { createFauxModel, fauxText } from '../../../src/testing/core/faux.ts'

const EMPTY_TOOLS = { sdkTools: {}, toolDefinitions: [], hasHostedTools: false }

const dir = mkdtempSync(join(tmpdir(), 'vela-s2b-compaction-'))

afterAll(() => rmSync(dir, { recursive: true, force: true }))

test('KEEP_RECENT_TOKENS is 20_000 (#536 #1) and findCompactionCut supports multi-turn and split-turn cuts', () => {
  expect(KEEP_RECENT_TOKENS).toBe(20_000)

  const multiTurn: ModelMessage[] = [
    { role: 'user', content: 'old question' },
    { role: 'assistant', content: 'old answer' },
    { role: 'user', content: `recent turn ${'r'.repeat(85_000)}` },
    { role: 'assistant', content: 'recent answer' },
  ]
  const multiCut = findCompactionCut(multiTurn)
  expect(multiCut).toEqual({
    cutIndex: 2,
    turnStartIndex: 2,
    isSplitTurn: false,
  })

  // Single oversized turn: splits at an assistant boundary with isSplitTurn = true (#536 #5)
  const bigTurn: ModelMessage[] = [
    { role: 'user', content: 'huge single task' },
    {
      role: 'assistant',
      content: [
        {
          type: 'tool_call',
          toolCallId: 'tc1',
          toolName: 'bash',
          input: { command: 'ls' },
        },
      ],
    },
    {
      role: 'tool',
      content: [
        {
          type: 'tool_result',
          toolCallId: 'tc1',
          toolName: 'bash',
          output: { type: 'text', value: 'ok' },
        },
      ],
    },
    { role: 'assistant', content: `later step ${'x'.repeat(85_000)}` },
    { role: 'assistant', content: 'final tail' },
  ]
  const splitCut = findCompactionCut(bigTurn)
  expect(splitCut.isSplitTurn).toBe(true)
  expect(splitCut.turnStartIndex).toBe(0)
  expect(splitCut.cutIndex).toBe(3)
})

test('split-turn compaction formats <current-turn-prefix> and incremental compaction uses <previous-summary> with capped output tokens and no snapshot footer (#536 #2-#7)', async () => {
  const model = createFauxModel({
    responses: [
      fauxText(
        '## Goal\nFinish task.\n\n## Constraints & Preferences\n- (none)\n\n## Progress\n### Done\n- [x] Step 1\n### In Progress\n- [ ] Step 2\n### Blocked\n- (none)\n\n## Key Decisions\n- Split turn cleanly.\n\n## Next Steps\n1. Finish step 2.\n\n## Critical Context\n- none',
      ),
      fauxText(
        '## Goal\nFinish task.\n\n## Constraints & Preferences\n- (none)\n\n## Progress\n### Done\n- [x] Step 1\n- [x] Step 2\n### In Progress\n- [ ] (none)\n### Blocked\n- (none)\n\n## Key Decisions\n- Merged incrementally.\n\n## Next Steps\n1. Done.\n\n## Critical Context\n- none',
      ),
    ],
  })

  const store = new SessionStore('s2b-split', dir)
  const tracker = new TokenTracker()
  let seenMaxOutputTokens: number | undefined
  const origGenerate = model.doGenerate.bind(model)
  model.doGenerate = (opts) => {
    seenMaxOutputTokens = opts.maxOutputTokens
    return origGenerate(opts)
  }

  const firstHistory: ModelMessage[] = [
    { role: 'user', content: 'Single oversized turn root' },
    { role: 'assistant', content: 'Prefix assistant analysis' },
    { role: 'assistant', content: `Tail chunk ${'t'.repeat(85_000)}` },
  ]
  const firstRequest = createRequestSnapshot(
    model,
    'Regular execution agent',
    EMPTY_TOOLS,
    firstHistory,
  )
  firstRequest.maxOutputTokens = 32_000
  const first = await summarize(firstRequest, store, tracker)
  const gen1 = model.calls[0]!
  expect(gen1.tools).toEqual([])
  expect(seenMaxOutputTokens).toBe(8_192)
  expect(JSON.stringify(gen1.prompt[0])).toContain(
    'context summarization assistant',
  )
  const user1 = JSON.stringify(gen1.prompt[1])
  expect(user1).toContain('<current-turn-prefix>')
  expect(user1).toContain('Prefix assistant analysis')
  expect(first.summary).not.toContain('Earlier tool output:')
  expect(first.summary).not.toContain('/snapshots/through-')

  // Second compaction: incremental merge into <previous-summary>
  const secondHistory: ModelMessage[] = [
    ...first.messages,
    { role: 'user', content: `Follow-up ${'f'.repeat(85_000)}` },
    { role: 'assistant', content: 'Done now.' },
  ]
  await summarize(
    await createRequestSnapshot(
      model,
      'Regular execution agent',
      EMPTY_TOOLS,
      secondHistory,
    ),
    store,
    tracker,
  )
  const gen2 = model.calls[1]!
  const user2 = JSON.stringify(gen2.prompt[1])
  expect(user2).toContain('<previous-summary>')
  expect(user2).toContain(
    'Merge the new conversation messages above into the <previous-summary>',
  )
})

test('PR #569 P2 #5: pre-API setEstimatedTokens preserves contextHookDeltaTokens; post-turn compactIfNeeded triggers (#536 #8)', async () => {
  const store = new SessionStore('s2b-p2-5', dir)
  const tracker = new TokenTracker()
  const model = createFauxModel({
    responses: [
      fauxText(
        '## Goal\nCompacted\n\n## Constraints & Preferences\n- (none)\n\n## Progress\n### Done\n- [x] Yes\n### In Progress\n- [ ] (none)\n### Blocked\n- (none)\n\n## Key Decisions\n- (none)\n\n## Next Steps\n1. Continue\n\n## Critical Context\n- (none)',
      ),
    ],
  })
  const events: string[] = []
  const manager = new ContextManager(
    store,
    tracker,
    undefined,
    (event) => events.push(event.type),
    { summaryThreshold: 12_000, maxInputTokens: 25_000 },
  )

  const messages: ModelMessage[] = [
    { role: 'user', content: `old ${'o'.repeat(40_000)}` },
    { role: 'assistant', content: 'ok' },
    { role: 'user', content: `recent ${'n'.repeat(20_000)}` },
  ]
  for (const m of messages) store.appendMessage(m)
  manager.restore({
    messages,
    timestamps: new Map(),
    summary: '',
  })
  const snapshot = createRequestSnapshot(model, 'sys', EMPTY_TOOLS, messages)
  snapshot.maxOutputTokens = 4_096
  tracker.setContextDelta(400)
  await manager.prepare(snapshot)
  // +400 delta tokens from context hook preserved (not reset by setEstimatedTokens(tokens, true))
  expect(tracker.contextDelta).toBe(400)

  // Post-turn threshold compaction triggers compactIfNeeded()
  const ran = await manager.compactIfNeeded(snapshot)
  expect(ran).toBe(true)
  expect(events).toContain('compaction_end')
})

test('R1 #9/#16/#17: non-initial oversized turn splits at assistant boundary, compaction halts loadSaved calibration scan, and post-turn compact error warns without rejecting prompt', async () => {
  // R1 #9: oversized turn 2 must split inside turn 2 instead of rewinding to turn 2's user message
  const multiOversized: ModelMessage[] = [
    { role: 'user', content: 'turn 1 question' },
    { role: 'assistant', content: 'turn 1 answer' },
    { role: 'user', content: 'turn 2 oversized start' },
    {
      role: 'assistant',
      content: [
        {
          type: 'tool_call',
          toolCallId: 'tc2',
          toolName: 'bash',
          input: { command: 'pwd' },
        },
      ],
    },
    {
      role: 'tool',
      content: [
        {
          type: 'tool_result',
          toolCallId: 'tc2',
          toolName: 'bash',
          output: { type: 'text', value: 'z'.repeat(85_000) },
        },
      ],
    },
    { role: 'assistant', content: `big assistant step ${'y'.repeat(85_000)}` },
    { role: 'assistant', content: 'final tail' },
  ]
  const cut = findCompactionCut(multiOversized)
  expect(cut.isSplitTurn).toBe(true)
  expect(cut.turnStartIndex).toBe(2)
  expect(cut.cutIndex).toBe(5)

  // R1 #16: computeLatestAssistantUsage stops at compaction boundary so pre-compaction tokens don't miscalibrate
  const store = new SessionStore('comp-scan', dir)
  store.appendMessage({ role: 'user', content: 'pre' })
  const asst = store.appendMessage(
    { role: 'assistant', content: 'pre answer' },
    { inputTokens: 190_000, outputTokens: 500 },
  )
  const keptMsg: ModelMessage = { role: 'user', content: 'kept follow up' }
  store.appendMessage(keptMsg)
  store.appendCompaction(
    { role: 'user', content: 'summary msg' },
    'Compacted',
    keptMsg,
    190_500,
  )
  const loaded = await store.loadSaved()
  expect(loaded?.latestAssistantUsage).toBeUndefined()
  expect(asst.type).toBe('message')

  // R1 #17: post-turn compactIfNeeded failure warns instead of rejecting already-completed prompt()
  const warnings: string[] = []
  const cdir = mkdtempSync(join(tmpdir(), 'vela-s2b-postcomp-'))
  try {
    const runtime = createRuntime({
      agentDir: cdir,
      limits: { summaryThreshold: 500 },
      mcp: false,
      trustOverride: () => true,
      defaultModel: createFauxModel({
        responses: [
          fauxText('first turn done', { usage: { input: 100, output: 20 } }),
          fauxText(`done ${'w'.repeat(4_000)}`, {
            usage: { input: 600, output: 1000 },
          }),
        ],
        generate: [{ error: 'transient summary 503' }],
      }),
      logger: {
        debug: () => {},
        info: () => {},
        warn: (msg) => warnings.push(msg),
        error: () => {},
      },
    })
    const finishedStatuses: string[] = []
    runtime.events.subscribe((ev) => {
      if (ev.type === 'run_finished' && ev.sessionId === 'post-comp') {
        finishedStatuses.push(ev.status)
      }
    })
    await runtime.ready()
    await runtime.sessions.create({
      id: 'post-comp',
      location: { environment: 'local', cwd: cdir },
    })
    await runtime.prompt('post-comp', { text: 'turn 1' })
    await runtime.waitForIdle('post-comp')
    await runtime.prompt('post-comp', { text: 'trigger post-turn compact' })
    await runtime.waitForIdle('post-comp')
    expect(finishedStatuses).toEqual(['completed', 'completed'])
    expect(warnings.some((w) => w.includes('auto-compaction skipped'))).toBe(
      true,
    )
    await runtime.dispose()
  } finally {
    rmSync(cdir, { recursive: true, force: true })
  }
})

test('weighted token estimation uses 0.25 ASCII, 1.2 CJK, 0.5 non-ASCII and strips opaque fields', () => {
  expect(estimateTextTokens('abcd')).toBe(1)
  expect(estimateTextTokens('你好世界')).toBe(5) // ceil(4 * 1.2) = 5
  expect(estimateTextTokens('éé')).toBe(1) // ceil(2 * 0.5) = 1

  const input: ModelMessage[] = [
    {
      role: 'assistant',
      content: [
        {
          type: 'text',
          text: 'ok',
          providerOptions: {
            openai: { itemId: 'msg_1', opaque: 'x'.repeat(2000) },
          },
        },
        {
          type: 'tool_result',
          toolCallId: 'c1',
          toolName: 'web_search',
          output: {
            type: 'json',
            value: {
              nested: {
                encrypted_content: 'E'.repeat(4000),
                encryptedContent: 'F'.repeat(4000),
                title: 'kept',
              },
            },
          },
        },
      ],
    },
  ]
  const stripped = stripOpaqueFields(input)
  expect(JSON.stringify(stripped)).not.toContain('encrypted_content')
  expect(JSON.stringify(stripped)).not.toContain('encryptedContent')
  // Original object stays intact while estimate stays tiny
  expect(JSON.stringify(input)).toContain('encrypted_content')
  expect(estimateMessagesTokens(input)).toBeLessThan(100)
})

test('TokenTracker calibrates from input + output tokens and includes tool/hook deltas', () => {
  const tracker = new TokenTracker()
  tracker.updateFromAPI(1000, 250, 100)
  expect(tracker.estimatedTokens).toBe(1250)

  tracker.syncToolTokens(160)
  tracker.setContextDelta(40)
  tracker.addMessage({ role: 'user', content: 'x'.repeat(40) }) // +10 ASCII tokens
  expect(tracker.estimatedTokens).toBe(1250 + 60 + 40 + 10)
  expect(tracker.reportedContextTokens).toBe(1360)

  tracker.updateFromAPI(2000, 100, 160)
  expect(tracker.estimatedTokens).toBe(2100)
})

test('summarize bounds oversized tool inputs and outputs in sourceText()', async () => {
  const requests: string[] = []
  const model = createOpenAI({
    apiKey: 'synthetic-key',
    baseURL: 'https://example.test/v1',
    fetch: (async (_url, init) => {
      const body = String(init?.body)
      requests.push(body)
      return new Response(
        JSON.stringify({
          id: 'sum',
          object: 'chat.completion',
          created: 0,
          model: 'test-model',
          choices: [
            {
              index: 0,
              message: {
                role: 'assistant',
                content:
                  '## Goal\nDone.\n\n## Constraints & Preferences\n- (none)\n\n## Progress\n### Done\n- [x] ok\n\n## Key Decisions\n- (none)\n\n## Next Steps\n1. Continue.\n\n## Critical Context\n- (none)',
              },
              finish_reason: 'stop',
            },
          ],
          usage: { prompt_tokens: 50, completion_tokens: 20, total_tokens: 70 },
        }),
        { headers: { 'content-type': 'application/json' } },
      )
    }) as typeof fetch,
  }).chat('test-model')

  const storeDir = join(dir, 'sum-store')
  mkdirSync(storeDir, { recursive: true })
  const store = new SessionStore('sum', storeDir)
  const history: ModelMessage[] = [
    {
      role: 'assistant',
      content: [
        {
          type: 'tool_call',
          toolCallId: 'c1',
          toolName: 'bash',
          input: { command: 'A'.repeat(20_000) },
        },
      ],
    },
    {
      role: 'tool',
      content: [
        {
          type: 'tool_result',
          toolCallId: 'c1',
          toolName: 'bash',
          output: { type: 'text', value: 'B'.repeat(40_000) },
        },
      ],
    },
    ...Array.from({ length: 6 }, (_, i) => ({
      role: (i % 2 === 0 ? 'user' : 'assistant') as 'user' | 'assistant',
      content: `recent-${i}`,
    })),
  ]
  const builder = new SystemPromptBuilder({
    sections: [{ name: 'preamble', render: preamble() }],
  })
  const snapshot = createRequestSnapshot(
    model,
    builder.build({ deferredToolSummary: '', sessionId: 'sum' }),
    { sdkTools: {}, toolDefinitions: [], hasHostedTools: false },
    history,
  )
  await summarize(snapshot, store, new TokenTracker())
  expect(requests).toHaveLength(1)
  expect(requests[0]!).toContain('truncated ')
  expect(requests[0]!.length).toBeLessThan(20_000)
})

test('compaction & TokenTracker: cut avoids prior summary loop and mid-turn splits, isBranchSummary skips previous-summary, failed tool paths excluded, and model switch resets hook delta', async () => {
  // 1) findCompactionCut skips short user[0] and avoids prior [summary]
  const withPriorSummary: ModelMessage[] = [
    { role: 'user', content: '[summary]\nprior' },
    { role: 'user', content: 'turn 1 question' },
    { role: 'assistant', content: 'turn 1 answer' },
    { role: 'user', content: `turn 2 ${'z'.repeat(85_000)}` },
    { role: 'assistant', content: 'turn 2 answer' },
  ]
  const cut = findCompactionCut(withPriorSummary)
  expect(cut?.turnStartIndex).toBe(3)
  expect(cut?.isSplitTurn).toBe(false)

  // 2) summarize with isBranchSummary: true ignores removed[0] as <previous-summary>, and excludes failed/truncated file calls
  const db = openDatabase({ path: ':memory:' })
  try {
    const store = new SessionStore('comp-excl', db)
    store.appendMessage({ role: 'user', content: 'hi' })
    const now = new Date().toISOString()
    db.run(
      "INSERT INTO runs (id, session_id, driver, trigger, status, started_at, updated_at) VALUES ('r-c', 'comp-excl', 'vela', 'user', 'completed', ?, ?)",
      now,
      now,
    )
    const msgs: ModelMessage[] = [
      { role: 'user', content: 'Old summary text that is NOT a compaction' },
      {
        role: 'assistant',
        content: [
          {
            type: 'tool_call',
            toolCallId: 'ok-read',
            toolName: 'read',
            input: { path: 'good.ts' },
          },
          {
            type: 'tool_call',
            toolCallId: 'fail-write',
            toolName: 'write',
            input: { path: 'failed.ts', content: 'x' },
          },
        ],
      },
      {
        role: 'tool',
        content: [
          {
            type: 'tool_result',
            toolCallId: 'ok-read',
            toolName: 'read',
            output: { type: 'text', value: 'good content' },
          },
          {
            type: 'tool_result',
            toolCallId: 'fail-write',
            toolName: 'write',
            output: { type: 'execution-denied', reason: 'nope' },
          },
        ],
      },
    ]
    let capturedPrompt = ''
    const capModel: LanguageModelV4 = {
      specificationVersion: 'v4',
      provider: 'mock',
      modelId: 'm',
      supportedUrls: {},
      doGenerate: async (params) => {
        capturedPrompt = JSON.stringify(params.prompt)
        return {
          content: [{ type: 'text', text: 'branch summary' }],
          finishReason: { unified: 'stop', raw: 'stop' },
          usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
          warnings: [],
        } as never
      },
      doStream: async () => {
        throw new Error('unused')
      },
    }
    const req = createRequestSnapshot(
      capModel,
      '',
      { sdkTools: {}, toolDefinitions: [], hasHostedTools: false },
      msgs,
    )
    const summaryRes = await summarize(
      req,
      store,
      new TokenTracker(),
      100_000,
      undefined,
      0,
    )
    expect(capturedPrompt).not.toContain('<previous-summary>')
    expect(summaryRes.summary).toContain('<read-files>')
    expect(summaryRes.summary).toContain('good.ts')
    expect(summaryRes.summary).not.toContain('failed.ts')
    expect(summaryRes.summary).not.toContain('<modified-files>')
  } finally {
    db.close()
  }

  // 3) entriesToMessages respects internal compaction entry
  const contextMsgs = entriesToMessages([
    {
      type: 'message',
      id: 'u1',
      parentId: null,
      timestamp: '2026-01-01T00:00:00Z',
      message: { role: 'user', content: 'dropped' },
    },
    {
      type: 'message',
      id: 'u2',
      parentId: 'u1',
      timestamp: '2026-01-01T00:00:01Z',
      message: { role: 'user', content: 'kept before' },
    },
    {
      type: 'compaction',
      id: 'c1',
      parentId: 'u2',
      timestamp: '2026-01-01T00:00:02Z',
      summary: 'kept summary',
      firstKeptEntryId: 'u2',
      tokensBefore: 100,
    },
    {
      type: 'message',
      id: 'u3',
      parentId: 'c1',
      timestamp: '2026-01-01T00:00:03Z',
      message: { role: 'user', content: 'kept follow' },
    },
  ])
  expect(JSON.stringify(contextMsgs)).not.toContain('dropped')
  expect(JSON.stringify(contextMsgs)).toContain('kept summary')
  expect(JSON.stringify(contextMsgs)).toContain('kept before')
  expect(JSON.stringify(contextMsgs)).toContain('kept follow')

  // 4) TokenTracker setModel resets contextHookDeltaTokens on switch, keeps on same model
  const tracker = new TokenTracker()
  tracker.setEstimatedTokens(500)
  tracker.setContextDelta(120)
  expect(tracker.estimatedTokens).toBe(620)
  tracker.restoreCalibration(400, 100, [])
  expect(tracker.reportedContextTokens).toBe(500)
  tracker.setContextDelta(180)
  expect(tracker.reportedContextTokens).toBe(560)
  tracker.setModel(100_000, undefined, { keepCalibration: true })
  expect(tracker.reportedContextTokens).toBe(560)
  expect(tracker.estimatedTokens).toBe(560)
  tracker.setModel(200_000, undefined, { keepCalibration: false })
  expect(tracker.reportedContextTokens).toBeUndefined()
  expect(tracker.estimatedTokens).toBe(500)

  // 5) toolResultOutputToText strips opaque fields and detects errors
  const opaqueOut = {
    type: 'error-json' as const,
    value: {
      err: 'bad',
      encrypted_content: 'xx',
      nested: { encryptedContent: 'yy' },
    },
  }
  expect(isToolResultError(opaqueOut)).toBe(true)
  expect(isToolResultError({ type: 'execution-denied', reason: 'no' })).toBe(
    true,
  )
  expect(isToolResultError({ type: 'content', isError: true, value: [] })).toBe(
    true,
  )
  expect(toolResultOutputToText(opaqueOut)).toBe('{"err":"bad","nested":{}}')
})

test('manual /compact registers activeAbort so runtime.stop cancels it and releases session lock', async () => {
  const workDir = mkdtempSync(join(dir, 'manual-compact-stop-'))
  let compactStarted = false
  let compactAborted = false
  let streamTurn = 0
  const model: LanguageModelV4 = {
    specificationVersion: 'v4',
    provider: 'faux',
    modelId: 'faux-compact-abort',
    supportedUrls: {},
    doGenerate: async (params) => {
      compactStarted = true
      return await new Promise((_resolve, reject) => {
        const onAbort = () => {
          compactAborted = true
          reject(
            params.abortSignal?.reason ??
              new DOMException('Aborted', 'AbortError'),
          )
        }
        if (params.abortSignal?.aborted) {
          onAbort()
          return
        }
        params.abortSignal?.addEventListener('abort', onAbort, { once: true })
      })
    },
    doStream: async () => {
      streamTurn++
      const body = streamTurn === 1 ? 'reply '.repeat(180) : 'short ok'
      return {
        stream: new ReadableStream({
          start(controller) {
            controller.enqueue({ type: 'stream-start', warnings: [] } as never)
            controller.enqueue({ type: 'text-start', id: 't1' } as never)
            controller.enqueue({
              type: 'text-delta',
              id: 't1',
              delta: body,
            } as never)
            controller.enqueue({ type: 'text-end', id: 't1' } as never)
            controller.enqueue({
              type: 'finish',
              finishReason: { unified: 'stop', raw: 'stop' },
              usage: {
                inputTokens: {
                  total: 20,
                  noCache: 20,
                  cacheRead: 0,
                  cacheWrite: 0,
                },
                outputTokens: { total: 40, text: 40, reasoning: 0 },
              },
            } as never)
            controller.close()
          },
        }),
      }
    },
  }

  const rt = createRuntime({
    agentDir: workDir,
    defaultModel: model,
    limits: { maxInputTokens: 200 },
  })
  try {
    const session = await rt.sessions.create({ kind: 'chat' })
    await rt.prompt(session.id, { text: 'turn one '.repeat(120) })
    await rt.waitForIdle(session.id)
    await rt.prompt(session.id, { text: 'turn two '.repeat(80) })
    await rt.waitForIdle(session.id)

    const compactPromise = rt.sessions.compact(session.id)
    const deadline = Date.now() + 2_000
    while (!compactStarted && Date.now() < deadline) {
      await Bun.sleep(10)
    }
    expect(compactStarted).toBe(true)

    const stopped = await rt.stop(session.id)
    expect(stopped).toBe(true)
    await expect(compactPromise).rejects.toThrow()
    expect(compactAborted).toBe(true)

    // Session lock & activeAbort are released immediately: next prompt succeeds cleanly
    await rt.prompt(session.id, { text: 'after stop' })
    await rt.waitForIdle(session.id)
    expect((await rt.sessions.get(session.id))?.state).toBe('idle')
  } finally {
    await rt.dispose()
  }
})
