import { afterAll, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { LanguageModelV4 } from '@ai-sdk/provider'
import { z } from 'zod'
import { openDatabase } from '../../../src/db/sqlite.ts'
import { summarize } from '../../../src/driver/context/compressor.ts'
import { createRequestSnapshot } from '../../../src/driver/context/request.ts'
import { createLocalExecutionEnv } from '../../../src/driver/execution/local.ts'
import type { ModelMessage } from '../../../src/driver/messages.ts'
import { entriesToMessages } from '../../../src/driver/session/entries.ts'
import { SessionStore } from '../../../src/driver/session/index.ts'
import { loadStepToolCallRows } from '../../../src/driver/step-recovery.ts'
import { executeStepCalls } from '../../../src/driver/tool-executor.ts'
import { ToolRegistry } from '../../../src/driver/tools/registry.ts'
import { TokenTracker } from '../../../src/driver/usage/tracker.ts'
import { VelaDriver } from '../../../src/driver/vela-driver.ts'
import { createRuntime } from '../../../src/runtime-sdk.ts'
import { createFauxModel, fauxText } from '../../../src/testing/core/faux.ts'

const workDir = mkdtempSync(join(tmpdir(), 'vela-s2-fix-unit-'))

afterAll(() => rmSync(workDir, { recursive: true, force: true }))

test('Round 1 Codex P2 fixes: steer after async before-hook, per-wave resolveEnv, entriesToMessages, branch-scoped compressor failures, default-model calibration reset, inspectSession hooks', async () => {
  const db = openDatabase({ path: ':memory:' })
  try {
    // 1) Steer arriving during async interception.before skips call & avoids approval + resolveEnv runs per wave
    const store = new SessionStore('steer-wave', db)
    const msg: ModelMessage = {
      role: 'assistant',
      content: [
        {
          type: 'tool_call',
          toolCallId: 's1',
          toolName: 'wave_tool',
          input: {},
        },
        {
          type: 'tool_call',
          toolCallId: 's2',
          toolName: 'wave_tool',
          input: {},
        },
      ],
    }
    const asstEntry = store.appendMessage(msg)
    const now = new Date().toISOString()
    db.run(
      "INSERT INTO runs (id, session_id, driver, trigger, status, started_at, updated_at) VALUES ('r-sw', 'steer-wave', 'vela', 'user', 'running', ?, ?)",
      now,
      now,
    )
    const reg = new ToolRegistry(join(workDir, 'sw-spill'))
    let envCalls = 0
    reg.register({
      name: 'wave_tool',
      description: 'runs sequentially across waves',
      executionMode: 'sequential',
      inputSchema: z.object({}),
      execute: async (_i, ctx) => {
        await ctx?.requireEnv?.()
        return 'ran'
      },
    })
    const localEnv = createLocalExecutionEnv({ cwd: workDir })
    reg.setInterception({
      resolveEnv: async () => {
        envCalls++
        return localEnv
      },
    })
    db.run(
      `INSERT INTO vela_tool_calls (id, session_id, run_id, assistant_message_id, tool_call_id, call_index, tool_name, input_json, execution_mode, replay, status, attempt, created_at, updated_at)
       VALUES ('sw-1', 'steer-wave', 'r-sw', ?, 's1', 0, 'wave_tool', '{}', 'sequential', 'none', 'pending', 0, ?, ?),
              ('sw-2', 'steer-wave', 'r-sw', ?, 's2', 1, 'wave_tool', '{}', 'sequential', 'none', 'pending', 0, ?, ?)`,
      asstEntry.id,
      now,
      now,
      asstEntry.id,
      now,
      now,
    )
    await executeStepCalls({
      db,
      store,
      registry: reg,
      sessionId: 'steer-wave',
      rows: loadStepToolCallRows(db, 'steer-wave', asstEntry.id),
      emit: () => {},
    })
    expect(envCalls).toBe(2)

    const steerStore = new SessionStore('steer-async', db)
    const asstSteer = steerStore.appendMessage({
      role: 'assistant',
      content: [
        { type: 'tool_call', toolCallId: 'st1', toolName: 'gated', input: {} },
      ],
    })
    db.run(
      "INSERT INTO runs (id, session_id, driver, trigger, status, started_at, updated_at) VALUES ('r-st', 'steer-async', 'vela', 'user', 'running', ?, ?)",
      now,
      now,
    )
    db.run(
      `INSERT INTO vela_tool_calls (id, session_id, run_id, assistant_message_id, tool_call_id, call_index, tool_name, input_json, execution_mode, replay, status, attempt, created_at, updated_at)
       VALUES ('st-1', 'steer-async', 'r-st', ?, 'st1', 0, 'gated', '{}', 'sequential', 'none', 'pending', 0, ?, ?)`,
      asstSteer.id,
      now,
      now,
    )
    let steered = false
    const stReg = new ToolRegistry(join(workDir, 'st-spill'))
    stReg.register({
      name: 'gated',
      description: 'gated tool',
      inputSchema: z.object({}),
      execute: async () => 'should-not-run',
    })
    stReg.setInterception({
      before: async (_name, input) => {
        steered = true
        return { block: false, input, approval: { summary: 'confirm' } }
      },
    })
    const stRes = await executeStepCalls({
      db,
      store: steerStore,
      registry: stReg,
      sessionId: 'steer-async',
      rows: loadStepToolCallRows(db, 'steer-async', asstSteer.id),
      emit: () => {},
      shouldSkipForSteer: () => steered,
    })
    expect(stRes.waitingHuman).toBe(false)
    expect(
      loadStepToolCallRows(db, 'steer-async', asstSteer.id)[0]?.status,
    ).toBe('skipped')

    // 2) entriesToMessages filters out superseded compaction entries inside kept slices
    const compactedMsgs = entriesToMessages([
      {
        type: 'message',
        id: 'e1',
        parentId: null,
        timestamp: now,
        message: { role: 'user', content: 'kept before old compaction' },
      },
      {
        type: 'compaction',
        id: 'c-old',
        parentId: 'e1',
        timestamp: now,
        summary: 'OLD SUPERSEDED SUMMARY',
        firstKeptEntryId: 'e1',
        tokensBefore: 100,
      },
      {
        type: 'message',
        id: 'e2',
        parentId: 'c-old',
        timestamp: now,
        message: { role: 'user', content: 'after old compaction' },
      },
      {
        type: 'compaction',
        id: 'c-new',
        parentId: 'e2',
        timestamp: now,
        summary: 'LATEST ACTIVE SUMMARY',
        firstKeptEntryId: 'e1',
        tokensBefore: 200,
      },
    ])
    const serialized = JSON.stringify(compactedMsgs)
    expect(serialized).toContain('LATEST ACTIVE SUMMARY')
    expect(serialized).not.toContain('OLD SUPERSEDED SUMMARY')

    // 3) Failed DB tool call on another branch with same tool_call_id does not suppress summarized branch write
    const compStore = new SessionStore('comp-scoped', db)
    const rootMsg: ModelMessage = { role: 'user', content: 'go' }
    compStore.appendMessage(rootMsg)
    const branchB = compStore.appendMessage({
      role: 'assistant',
      content: [
        {
          type: 'tool_call',
          toolCallId: 'shared-call-id',
          toolName: 'write',
          input: { path: 'failed-other.ts' },
        },
      ],
    })
    db.run(
      "INSERT INTO runs (id, session_id, driver, trigger, status, started_at, updated_at) VALUES ('r-cs', 'comp-scoped', 'vela', 'user', 'completed', ?, ?)",
      now,
      now,
    )
    db.run(
      `INSERT INTO vela_tool_calls (id, session_id, run_id, assistant_message_id, tool_call_id, call_index, tool_name, input_json, execution_mode, replay, status, attempt, is_error, created_at, updated_at)
       VALUES ('cs-fail', 'comp-scoped', 'r-cs', ?, 'shared-call-id', 0, 'write', '{}', 'parallel', 'none', 'failed', 1, 1, ?, ?)`,
      branchB.id,
      now,
      now,
    )
    compStore.branch(compStore.getEntries()[0]!.id)
    const okWriteMsg: ModelMessage = {
      role: 'assistant',
      content: [
        {
          type: 'tool_call',
          toolCallId: 'shared-call-id',
          toolName: 'write',
          input: { path: 'good-branch.ts' },
        },
      ],
    }
    const okToolMsg: ModelMessage = {
      role: 'tool',
      content: [
        {
          type: 'tool_result',
          toolCallId: 'shared-call-id',
          toolName: 'write',
          output: { type: 'text', value: 'ok' },
        },
      ],
    }
    const okEntry = compStore.appendMessage(okWriteMsg)
    compStore.appendMessage(okToolMsg)
    db.run(
      `INSERT INTO vela_tool_calls (id, session_id, run_id, assistant_message_id, tool_call_id, call_index, tool_name, input_json, execution_mode, replay, status, attempt, is_error, created_at, updated_at)
       VALUES ('cs-ok', 'comp-scoped', 'r-cs', ?, 'shared-call-id', 0, 'write', '{}', 'parallel', 'none', 'completed', 1, 0, ?, ?)`,
      okEntry.id,
      now,
      now,
    )
    const summaryReq = await createRequestSnapshot(
      createFauxModel({ generate: [fauxText('Done summary')] }),
      '',
      { sdkTools: {}, toolDefinitions: [], hasHostedTools: false },
      [rootMsg, okWriteMsg, okToolMsg],
    )
    const summaryOut = await summarize(
      summaryReq,
      compStore,
      new TokenTracker(),
      100_000,
      undefined,
      0,
    )
    expect(summaryOut.summary).toContain(
      '<modified-files>\ngood-branch.ts\n</modified-files>',
    )
  } finally {
    db.close()
  }

  // 4) createRuntime model/thinking defaults and runtime.sessions.inspect({ previewPrompt: true })
  let hostedToolUnblocked = ''
  const mkMockProviders = (getHostedName: () => string) => ({
    mock: {
      models: [
        { id: 'a', name: 'a', contextWindow: 100_000, reasoning: true },
        { id: 'b', name: 'b', contextWindow: 200_000 },
      ],
      createModel: (id: string) =>
        Object.assign(createFauxModel({ modelId: id }), {
          hostedTools: async () => {
            const toolName = getHostedName()
            return id === 'a' && toolName
              ? {
                  [toolName]: {
                    type: 'provider',
                    id: 'p.h',
                    name: toolName,
                    args: {},
                  },
                }
              : {}
          },
        }),
    },
  })
  const v = createRuntime({
    ephemeral: true,
    defaultModel: 'mock/a',
    defaultThinkingLevel: 'high',
    providers: mkMockProviders(() => hostedToolUnblocked),
    mcp: false,
    extensions: [
      (api) => {
        hostedToolUnblocked = api.registerTool({
          name: 'hosted_sample',
          description: 'A hosted tool gated by model',
          hostedOnly: true,
          inputSchema: z.object({}),
          execute: async () => 'x',
        })
      },
    ],
  })
  try {
    await v.ready()
    await v.sessions.create({ id: 'inspect-s', kind: 'work' })
    await v.sessions.configure('inspect-s', {
      tools: [hostedToolUnblocked],
    })
    const unblocked = await v.sessions.inspect('inspect-s', {
      previewPrompt: true,
    })
    expect(unblocked.thinkingLevel).toBe('high')
    expect(unblocked.promptSnapshot!.toolDescriptionChars).toBeGreaterThan(2)
    expect(unblocked.usage.contextWindow).toBe(100_000)

    await v.sessions.setThinkingLevel('inspect-s', 'low')
    expect((await v.sessions.inspect('inspect-s')).thinkingLevel).toBe('low')

    await v.sessions.setModel('inspect-s', 'mock/b')
    const switched = await v.sessions.inspect('inspect-s', {
      previewPrompt: true,
    })
    expect(switched.modelInfo?.ref).toBe('mock/b')
    expect(switched.usage.contextWindow).toBe(200_000)
    expect(switched.promptSnapshot!.toolDescriptionChars).toBe(2)
  } finally {
    await v.dispose()
  }
})

test('Round 2 Codex P2 fixes: chained approvals in continueInterrupted, steer during input validation, hosted turn_end, retry producer refresh, ancestor-trimmed entriesToMessages, same-branch transcript failures', async () => {
  const db = openDatabase({ path: ':memory:' })
  try {
    // 1) Public Runtime SDK approvals.resolve cleanly suspends on a second sequential approval
    let gateTool = ''
    const ranCalls: string[] = []
    const chainedFaux = createFauxModel({
      responses: [
        () => ({
          toolCalls: [
            { name: gateTool, input: { step: 'first' }, id: 'ch-1' },
            { name: gateTool, input: { step: 'second' }, id: 'ch-2' },
          ],
        }),
        fauxText('both done'),
      ],
    })
    const chainedStatuses: string[] = []
    const chainedRuntime = createRuntime({
      db,
      ephemeral: true,
      defaultModel: 'mock/chained',
      mcp: false,
      trustOverride: () => true,
      providers: {
        mock: {
          models: [{ id: 'chained', name: 'chained' }],
          createModel: () => chainedFaux,
        },
      },
      extensions: [
        (api) => {
          gateTool = api.registerTool({
            name: 'chain_gate',
            description: 'sequential gated tool',
            executionMode: 'sequential',
            inputSchema: z.object({ step: z.string() }),
            execute: async ({ step }) => {
              ranCalls.push(step)
              return `ok:${step}`
            },
          })
          api.on('tool_call', gateTool, () => ({
            approval: { summary: 'approve step' },
          }))
        },
      ],
    })
    try {
      chainedRuntime.events.subscribe((ev) => {
        if (ev.type === 'run_finished' && ev.sessionId === 'chained-wh') {
          chainedStatuses.push(ev.status)
        }
      })
      await chainedRuntime.ready()
      await chainedRuntime.sessions.create({ id: 'chained-wh', kind: 'work' })
      await chainedRuntime.prompt('chained-wh', {
        text: 'run two gated calls',
      })
      await chainedRuntime.waitForIdle('chained-wh')
      const p1 = await chainedRuntime.approvals.list('chained-wh')
      expect(p1).toHaveLength(1)
      await chainedRuntime.approvals.resolve({
        approvalId: p1[0]!.id,
        decision: 'approved',
      })
      await chainedRuntime.waitForIdle('chained-wh')
      expect(ranCalls).toEqual(['first'])
      expect(chainedStatuses).toEqual(['waiting_human', 'waiting_human'])
      const p2 = await chainedRuntime.approvals.list('chained-wh')
      expect(p2).toHaveLength(1)
      await chainedRuntime.approvals.resolve({
        approvalId: p2[0]!.id,
        decision: 'approved',
      })
      await chainedRuntime.waitForIdle('chained-wh')
      expect(ranCalls).toEqual(['first', 'second'])
      expect(chainedStatuses).toEqual([
        'waiting_human',
        'waiting_human',
        'completed',
      ])
    } finally {
      await chainedRuntime.dispose()
    }

    // 2) Steer queued while async validateInput runs after interception.before mutates input skips call
    const valStore = new SessionStore('steer-val', db)
    const now = new Date().toISOString()
    const asstVal = valStore.appendMessage({
      role: 'assistant',
      content: [
        {
          type: 'tool_call',
          toolCallId: 'sv-1',
          toolName: 'val_gate',
          input: { flag: false },
        },
      ],
    })
    db.run(
      "INSERT INTO runs (id, session_id, driver, trigger, status, started_at, updated_at) VALUES ('r-sv', 'steer-val', 'vela', 'user', 'running', ?, ?)",
      now,
      now,
    )
    db.run(
      `INSERT INTO vela_tool_calls (id, session_id, run_id, assistant_message_id, tool_call_id, call_index, tool_name, input_json, execution_mode, replay, status, attempt, created_at, updated_at)
       VALUES ('sv-row', 'steer-val', 'r-sv', ?, 'sv-1', 0, 'val_gate', '{"flag":false}', 'sequential', 'none', 'pending', 0, ?, ?)`,
      asstVal.id,
      now,
      now,
    )
    let steerArrived = false
    const valReg = new ToolRegistry(join(workDir, 'sv-spill'))
    valReg.register({
      name: 'val_gate',
      description: 'async refine schema',
      inputSchema: z.object({ flag: z.boolean() }).refine(async (val) => {
        if (val.flag) steerArrived = true
        return true
      }),
      execute: async () => 'must-not-run',
    })
    valReg.setInterception({
      before: async () => ({
        block: false,
        input: { flag: true },
        approval: { summary: 'confirm' },
      }),
    })
    const valRes = await executeStepCalls({
      db,
      store: valStore,
      registry: valReg,
      sessionId: 'steer-val',
      rows: loadStepToolCallRows(db, 'steer-val', asstVal.id),
      emit: () => {},
      shouldSkipForSteer: () => steerArrived,
    })
    expect(valRes.waitingHuman).toBe(false)
    expect(loadStepToolCallRows(db, 'steer-val', asstVal.id)[0]?.status).toBe(
      'skipped',
    )

    // 3) Waiting human turn_end preserves completed hosted web_search toolResult alongside pending local call
    const hostedWhStore = new SessionStore('hosted-wh-turnend', db)
    const hMsgs: ModelMessage[] = [
      { role: 'user', content: 'search then edit' },
    ]
    hostedWhStore.appendMessage(hMsgs[0]!)
    const hReg = new ToolRegistry(join(workDir, 'hwh-spill'))
    hReg.register({
      name: 'web_search',
      description: 'hosted search',
      hostedOnly: true,
      inputSchema: z.object({ query: z.string() }),
      execute: async () => 'unused',
    })
    hReg.register({
      name: 'local_gate',
      description: 'local approval tool',
      executionMode: 'sequential',
      inputSchema: z.object({}),
      execute: async () => 'done',
    })
    hReg.setInterception({
      before: async (toolName, input) =>
        toolName === 'local_gate'
          ? { block: false, input, approval: { summary: 'ok?' } }
          : { block: false, input },
    })
    let hostedTurnResults: Array<{ toolCallId: string; toolName: string }> = []
    const hostedWhModel = {
      specificationVersion: 'v4',
      provider: 'mock',
      modelId: 'm-hwh',
      supportedUrls: {},
      hostedTools: async () => ({
        web_search: {
          type: 'provider',
          id: 'openai.web_search',
          name: 'web_search',
          args: {},
        },
      }),
      doGenerate: async () => {
        throw new Error('unused')
      },
      doStream: async () => ({
        stream: new ReadableStream({
          start(controller) {
            controller.enqueue({
              type: 'tool-call',
              toolCallId: 'ws-h1',
              toolName: 'web_search',
              input: '{"query":"vela"}',
              providerExecuted: true,
            })
            controller.enqueue({
              type: 'tool-result',
              toolCallId: 'ws-h1',
              toolName: 'web_search',
              result: { hits: ['v1'] },
            })
            controller.enqueue({
              type: 'tool-call',
              toolCallId: 'loc-1',
              toolName: 'local_gate',
              input: '{}',
            })
            controller.enqueue({
              type: 'finish',
              finishReason: { unified: 'tool-calls', raw: 'tool_calls' },
              usage: { inputTokens: 10, outputTokens: 5 },
            })
            controller.close()
          },
        }),
      }),
    } as unknown as LanguageModelV4
    const hRes = await new VelaDriver({
      sessionId: 'hosted-wh-turnend',
      db,
      store: hostedWhStore,
      registry: hReg,
      tracker: new TokenTracker(),
      onEvent: (ev) => {
        if (ev.type === 'turn_end') {
          hostedTurnResults = ev.toolResults.map((r) => ({
            toolCallId: r.toolCallId,
            toolName: r.toolName,
          }))
        }
      },
    }).run({
      model: hostedWhModel,
      systemPrompt: '',
      messages: hMsgs,
    })
    expect(hRes.reason).toBe('waiting_human')
    expect(hostedTurnResults).toEqual([
      { toolCallId: 'ws-h1', toolName: 'web_search' },
    ])

    // 4) Credential switch during auto_retry_start updates transformContext producer and persisted produced_by
    const retryProdStore = new SessionStore('retry-prod', db)
    const priorMsg: ModelMessage = { role: 'user', content: 'hello' }
    retryProdStore.appendMessage(priorMsg)
    const rpMsgs: ModelMessage[] = [priorMsg]
    let isOAuth = true
    let rpAttempts = 0
    const seenProducers: string[] = []
    const retryProdModel = {
      specificationVersion: 'v4',
      provider: 'mock',
      modelId: 'm-rp',
      supportedUrls: {},
      doGenerate: async () => {
        throw new Error('unused')
      },
      doStream: async () => {
        rpAttempts++
        if (rpAttempts === 1) throw new Error('ECONNRESET')
        return {
          stream: new ReadableStream({
            start(controller) {
              controller.enqueue({ type: 'text-start', id: 't1' })
              controller.enqueue({ type: 'text-delta', id: 't1', delta: 'ok' })
              controller.enqueue({ type: 'text-end', id: 't1' })
              controller.enqueue({
                type: 'finish',
                finishReason: { unified: 'stop', raw: 'stop' },
                usage: { inputTokens: 5, outputTokens: 2 },
              })
              controller.close()
            },
          }),
        } as never
      },
    } as unknown as LanguageModelV4
    await new VelaDriver({
      sessionId: 'retry-prod',
      db,
      store: retryProdStore,
      registry: new ToolRegistry(join(workDir, 'rp-spill')),
      tracker: new TokenTracker(),
      onEvent: (ev) => {
        if (ev.type === 'auto_retry_start') isOAuth = false
      },
    }).run({
      model: retryProdModel,
      producer: () => (isOAuth ? 'mock/m-rp:oauth' : 'mock/m-rp'),
      systemPrompt: '',
      messages: rpMsgs,
      limits: { maxRetries: 1, retryBaseMs: 0 },
      transformContext: async (msgs, producer) => {
        seenProducers.push(producer)
        return msgs
      },
    })
    expect(seenProducers).toEqual(['mock/m-rp:oauth', 'mock/m-rp'])
    expect(
      db.get<{ produced_by: string | null }>(
        "SELECT produced_by FROM vela_messages WHERE session_id = 'retry-prod' AND role = 'assistant' ORDER BY seq DESC LIMIT 1",
      )?.produced_by,
    ).toBe('mock/m-rp')

    // 5) entriesToMessages filters superseded compaction even when firstKeptEntryId precedes the slice
    const branchSliceMsgs = entriesToMessages([
      {
        type: 'message',
        id: 'b1',
        parentId: 'common-ancestor',
        timestamp: now,
        message: { role: 'user', content: 'branch turn 1' },
      },
      {
        type: 'compaction',
        id: 'c-superseded',
        parentId: 'b1',
        timestamp: now,
        summary: 'OLD BRANCH CHECKPOINT',
        firstKeptEntryId: 'common-ancestor',
        tokensBefore: 50,
      },
      {
        type: 'message',
        id: 'b2',
        parentId: 'c-superseded',
        timestamp: now,
        message: { role: 'user', content: 'branch turn 2' },
      },
      {
        type: 'compaction',
        id: 'c-latest',
        parentId: 'b2',
        timestamp: now,
        summary: 'LATEST BRANCH CHECKPOINT',
        firstKeptEntryId: 'common-ancestor',
        tokensBefore: 100,
      },
    ])
    const branchText = JSON.stringify(branchSliceMsgs)
    expect(branchText).toContain('LATEST BRANCH CHECKPOINT')
    expect(branchText).toContain('branch turn 1')
    expect(branchText).toContain('branch turn 2')
    expect(branchText).not.toContain('OLD BRANCH CHECKPOINT')

    // 6) In-memory/transcript summarize() scopes failed tool_result by matching call instance
    const sameBranchStore = new SessionStore('same-branch-id', db)
    const sbReq = await createRequestSnapshot(
      createFauxModel({ generate: [fauxText('Same branch summary')] }),
      '',
      { sdkTools: {}, toolDefinitions: [], hasHostedTools: false },
      [
        {
          role: 'assistant',
          content: [
            {
              type: 'tool_call',
              toolCallId: 'dup-id',
              toolName: 'write',
              input: { path: 'failed.ts' },
            },
          ],
        },
        {
          role: 'tool',
          content: [
            {
              type: 'tool_result',
              toolCallId: 'dup-id',
              toolName: 'write',
              output: { type: 'error-text', value: 'disk full' },
            },
          ],
        },
        {
          role: 'assistant',
          content: [
            {
              type: 'tool_call',
              toolCallId: 'dup-id',
              toolName: 'write',
              input: { path: 'success.ts' },
            },
          ],
        },
        {
          role: 'tool',
          content: [
            {
              type: 'tool_result',
              toolCallId: 'dup-id',
              toolName: 'write',
              output: { type: 'text', value: 'wrote success.ts' },
            },
          ],
        },
      ],
    )
    const sbOut = await summarize(
      sbReq,
      sameBranchStore,
      new TokenTracker(),
      100_000,
      undefined,
      0,
    )
    expect(sbOut.summary).toContain(
      '<modified-files>\nsuccess.ts\n</modified-files>',
    )
    expect(sbOut.summary).not.toContain('failed.ts')
  } finally {
    db.close()
  }
})
