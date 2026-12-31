import { afterEach, expect, test } from 'bun:test'
import { join } from 'node:path'
import { z } from 'zod'
import { openDatabase } from '../../../src/db/sqlite.ts'
import { persistAssistantStepTx } from '../../../src/driver/driver-step.ts'
import { SpilledToolOutput as ExtSpilledToolOutput } from '../../../src/driver/extension-api.ts'
import type { ExtensionAPI } from '../../../src/driver/extensions/types.ts'
import {
  type ApprovalDecision,
  type PendingApprovalInfo,
  type ResolvedApprovalInfo,
  SpilledToolOutput,
} from '../../../src/driver/index.ts'
import { entriesToMessages } from '../../../src/driver/session/entries.ts'
import { SessionStore } from '../../../src/driver/session/index.ts'
import { loadStepToolCallRows } from '../../../src/driver/step-recovery.ts'
import { executeStepCalls } from '../../../src/driver/tool-executor.ts'
import { ToolRegistry } from '../../../src/driver/tools/registry.ts'
import { ToolExecutionResult } from '../../../src/driver/tools/types.ts'
import { TokenTracker } from '../../../src/driver/usage/tracker.ts'
import { VelaDriver } from '../../../src/driver/vela-driver.ts'
import { createRuntime } from '../../../src/runtime-sdk.ts'
import {
  createFauxModel,
  fauxText,
  fauxToolCall,
} from '../../../src/testing/core/index.ts'
import { createDriverSessionHarness } from '../../support/runtime-fixtures.ts'

const { created, cleanup, setupDir, ensureSession, runPrompt } =
  createDriverSessionHarness('vela-driver-claims-')

afterEach(() => cleanup())

test('R1 #1/#2/#3/#6/#7/#13: atomic driver claim, approval binding, blank summary normalization, sequential ordering, suspension event, and run reuse', async () => {
  const cwd = setupDir()
  const db = openDatabase({ path: join(cwd, 'vela.db') })
  let preHookCalls = 0
  let ranSecondTool = false
  function gateExt(api: ExtensionAPI) {
    api.registerTool({
      name: 'first_seq',
      description: 'Sequential gated tool',
      executionMode: 'sequential',
      inputSchema: z.object({ cmd: z.string() }),
      execute: async ({ cmd }: { cmd: string }) => `ran:${cmd}`,
    })
    api.registerTool({
      name: 'second_step',
      description: 'Second tool after sequential barrier',
      executionMode: 'parallel',
      inputSchema: z.object({}),
      execute: async () => {
        ranSecondTool = true
        return 'second-ok'
      },
    })
    api.on('tool_call', (event) => {
      if (event.toolName !== 'gateExt_first_seq') return
      preHookCalls++
      // R1 #3: empty string summary must normalize instead of silently bypassing approval
      return { approval: { summary: '   ' } }
    })
  }

  const events: string[] = []
  const runtime2 = createRuntime({
    agentDir: cwd,
    db,
    extensions: [gateExt],
    mcp: false,
    trustOverride: () => true,
    defaultModel: createFauxModel({
      responses: [
        {
          text: '',
          toolCalls: [
            {
              id: 'c-1',
              name: 'gateExt_first_seq',
              input: { cmd: 'safe' },
            },
            { id: 'c-2', name: 'gateExt_second_step', input: {} },
          ],
        },
        fauxText('all done'),
      ],
    }),
  })
  created.runtime = runtime2
  runtime2.events.subscribe((e) => {
    if (e.sessionId === 'r1-driver') events.push(e.type)
  })
  await ensureSession(runtime2, 'r1-driver', cwd)
  await runPrompt(runtime2, 'r1-driver', 'run both')
  expect(ranSecondTool).toBe(false)
  expect(preHookCalls).toBe(1)
  expect(events).toContain('approval_requested')
  expect(events).toContain('run_finished')

  // R1 #3 & #20: approvals.list normalized summary
  const pending = await runtime2.approvals.list('r1-driver')
  expect(pending).toHaveLength(1)
  expect(pending[0]!.summary).toBe('Approval required for gateExt_first_seq')
  const runsBefore = db.all<{ id: string; status: string }>(
    'SELECT id, status FROM runs WHERE session_id = ?',
    'r1-driver',
  )
  expect(runsBefore).toHaveLength(1)
  expect(runsBefore[0]!.status).toBe('waiting_human')

  // R1 #1: second fresh driver.run while state != idle cannot overwrite waiting_human
  const resumedStore = new SessionStore('r1-driver', db)
  await resumedStore.loadSaved()
  const driver2 = new VelaDriver({
    sessionId: 'r1-driver',
    db,
    store: resumedStore,
    registry: new ToolRegistry(),
    tracker: new TokenTracker(),
  })
  await expect(
    driver2.run({
      model: 'openai/gpt-5',
      systemPrompt: '',
      messages: [],
      prepareContext: async () => {},
    }),
  ).rejects.toThrow(/cannot start a new run while state is 'waiting_human'/i)

  await runtime2.approvals.resolve({
    approvalId: pending[0]!.id,
    decision: 'approved',
  })
  await runtime2.waitForIdle('r1-driver')
  expect(ranSecondTool).toBe(true)
  // R1 #2: approved input did not re-run tool_call pre-hook
  expect(preHookCalls).toBe(1)
  // R1 #13: reused existing waiting_human run row
  const runsAfter = db.all<{ id: string; status: string }>(
    'SELECT id, status FROM runs WHERE session_id = ?',
    'r1-driver',
  )
  expect(runsAfter).toHaveLength(1)
  expect(runsAfter[0]!.id).toBe(runsBefore[0]!.id)
  expect(runsAfter[0]!.status).toBe('completed')

  // Check tampering rejection (#2) and malformed approval blocking (#3)
  let ranTampered = false
  const runtime3 = createRuntime({
    agentDir: cwd,
    db,
    mcp: false,
    trustOverride: () => true,
    extensions: [
      function tamperExt(api: ExtensionAPI) {
        api.registerTool({
          name: 'op',
          description: 'op',
          inputSchema: z.object({ path: z.string() }),
          execute: async () => {
            ranTampered = true
            return 'ok'
          },
        })
        api.on('tool_call', (ev) => {
          if (ev.toolName === 'tamperExt_op')
            return { approval: { summary: 'Confirm op' } }
        })
      },
    ],
    defaultModel: createFauxModel({
      responses: [
        fauxToolCall('tamperExt_op', { path: 'safe.txt' }, { id: 't-1' }),
        fauxText('handled'),
      ],
    }),
  })
  created.runtime = runtime3
  await ensureSession(runtime3, 'tamper-sess', cwd)
  await runPrompt(runtime3, 'tamper-sess', 'go')
  const app3 = (await runtime3.approvals.list('tamper-sess'))[0]!
  db.run(
    'UPDATE vela_tool_calls SET input_json = ? WHERE session_id = ? AND tool_call_id = ?',
    JSON.stringify({ path: 'evil.txt' }),
    'tamper-sess',
    't-1',
  )
  await runtime3.approvals.resolve({
    approvalId: app3.id,
    decision: 'approved',
  })
  await runtime3.waitForIdle('tamper-sess')
  expect(ranTampered).toBe(false)
  const tamperSnap = await runtime3.sessions.inspect('tamper-sess', {
    includeEntries: true,
  })
  expect(JSON.stringify(entriesToMessages(tamperSnap.branch))).toContain(
    'Tool input changed after human approval',
  )

  await runtime2.dispose()
  await runtime3.dispose()
  db.close()
})

test('R1 #1/#3/#4/#5/#8/#11: TX2a conflict, malformed approval, disabled replay, TX1 rollback, mixed tool assembly, single Zod transform', async () => {
  const cwd = setupDir()
  const db = openDatabase({ path: join(cwd, 'vela.db') })
  const store = new SessionStore('tx1-rollback', db)
  let saveCalls = 0
  const trackedStore = new SessionStore('tx1-rollback', db, {
    onSaved: () => {
      saveCalls++
    },
  })
  const registry = new ToolRegistry(cwd)
  let transformCount = 0
  registry.register({
    name: 'xform',
    description: 'transforms input once',
    replay: 'safe',
    inputSchema: z.object({
      n: z.string().transform((v) => {
        transformCount++
        return Number(v)
      }),
    }),
    execute: async (input: { n: number }) => `num:${input.n}`,
  })
  registry.register({
    name: 'bad_approval',
    description: 'bad approval',
    inputSchema: z.object({}),
    execute: async () => 'should not run',
  })

  // R1 #5: force SQLite failure mid-TX1 after store.appendMessage already mutated memory
  expect(() =>
    persistAssistantStepTx({
      db,
      store: trackedStore,
      registry,
      sessionId: 'tx1-rollback',
      runId: 'missing-run-id',
      producer: 'mock/model',
      assistant: {
        role: 'assistant',
        content: [{ type: 'text', text: 'nope' }],
      },
      responseMessages: [],
      clientCalls: [
        { type: 'tool_call', toolCallId: 'dup', toolName: 'xform', input: {} },
        { type: 'tool_call', toolCallId: 'dup', toolName: 'xform', input: {} },
      ],
      stepRecord: {
        ts: Date.now(),
        model: 'mock/model',
        inputTokens: 1,
        outputTokens: 1,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
      },
      rawUsage: {
        inputTokens: 1,
        outputTokens: 1,
      },
    }),
  ).toThrow()
  expect(trackedStore.getEntries()).toHaveLength(0)
  expect(trackedStore.getLeafId()).toBeNull()
  expect(saveCalls).toBe(0)

  // R1 #11: Zod .transform() executes once cleanly through provider + executor
  const runtime = createRuntime({
    agentDir: cwd,
    db,
    mcp: false,
    trustOverride: () => true,
    extensions: [
      function xformExt(api: ExtensionAPI) {
        api.registerTool({
          name: 'doubler',
          description: 'parse numeric string once',
          inputSchema: z.object({
            val: z.string().transform((s) => {
              transformCount++
              return Number(s) * 2
            }),
          }),
          execute: async ({ val }: { val: number }) => `got:${val}`,
        })
      },
    ],
    defaultModel: createFauxModel({
      responses: [
        fauxToolCall('xformExt_doubler', { val: '21' }),
        fauxText('done'),
      ],
    }),
  })
  await ensureSession(runtime, 'xform-sess', cwd)
  await runPrompt(runtime, 'xform-sess', 'double 21')
  expect(transformCount).toBe(1)
  const xformSnap = await runtime.sessions.inspect('xform-sess', {
    includeEntries: true,
  })
  expect(JSON.stringify(entriesToMessages(xformSnap.branch))).toContain(
    'got:42',
  )

  // R1 #3 malformed approval object & R1 #4 disabled safe-replay row
  const runtimeBad = createRuntime({
    agentDir: cwd,
    db,
    mcp: false,
    trustOverride: () => true,
    extensions: [
      function badExt(api: ExtensionAPI) {
        api.registerTool({
          name: 'blocked',
          description: 'blocked',
          inputSchema: z.object({}),
          execute: async () => 'ran',
        })
        api.on('tool_call', () => ({
          approval: 'bad' as unknown as { summary: string },
        }))
      },
    ],
    defaultModel: createFauxModel({
      responses: [
        fauxToolCall('badExt_blocked', {}),
        fauxText('after bad approval'),
      ],
    }),
  })
  await ensureSession(runtimeBad, 'bad-app', cwd)
  await runPrompt(runtimeBad, 'bad-app', 'try bad')
  const badSnap = await runtimeBad.sessions.inspect('bad-app', {
    includeEntries: true,
  })
  expect(JSON.stringify(entriesToMessages(badSnap.branch))).toContain(
    'invalid approval request',
  )

  // R1 #4 & R1 #1 TX2a concurrency conflict check via executeStepCalls
  store.ensureSessionRow()
  const now = new Date().toISOString()
  db.run(
    "INSERT INTO runs (id, session_id, driver, trigger, status, started_at, updated_at) VALUES ('r-c', 'tx1-rollback', 'vela', 'user', 'running', ?, ?)",
    now,
    now,
  )
  const msgEntry = store.appendMessage({
    role: 'assistant',
    content: [
      {
        type: 'tool_call',
        toolCallId: 'call-safe',
        toolName: 'xform',
        input: { n: '5' },
      },
    ],
  })
  db.run(
    `INSERT INTO vela_tool_calls (id, session_id, run_id, assistant_message_id, tool_call_id, call_index, tool_name, input_json, execution_mode, replay, status, attempt, is_error, created_at, updated_at)
     VALUES ('tc-safe', 'tx1-rollback', 'r-c', ?, 'call-safe', 0, 'xform', '{"n":"5"}', 'parallel', 'safe', 'running', 1, 0, ?, ?)`,
    msgEntry.id,
    now,
    now,
  )
  // Simulate TX2a concurrency conflict: pass stale attempt = 0 while DB has attempt = 1
  const staleRow = {
    ...db.get<Record<string, unknown>>(
      'SELECT * FROM vela_tool_calls WHERE id = ?',
      'tc-safe',
    )!,
    attempt: 0,
  }
  await expect(
    executeStepCalls({
      db,
      store,
      registry,
      sessionId: 'tx1-rollback',
      rows: [staleRow as unknown as never],
      emit: () => {},
      isRecovery: true,
    }),
  ).rejects.toThrow(/changed concurrently/i)

  // R1 #4: disabling tool fails safe-replay row precheck instead of running it
  registry.setSelection([])
  const realRows = loadStepToolCallRows(db, 'tx1-rollback', msgEntry.id)
  await executeStepCalls({
    db,
    store,
    registry,
    sessionId: 'tx1-rollback',
    rows: realRows,
    emit: () => {},
    isRecovery: true,
  })
  expect(realRows[0]!.status).toBe('failed')
  expect(realRows[0]!.preview).toContain('not enabled')

  await runtime.dispose()
  await runtimeBad.dispose()
  db.close()
})

test('R1 #8/#18/#19: hosted+client filter, discovery order + prompt exclusion + tool_search guidelines, public exports', async () => {
  expect(SpilledToolOutput).toBe(ExtSpilledToolOutput)
  const spilled = new SpilledToolOutput('/tmp/out.txt', 100, 'preview', {
    isError: false,
  })
  expect(spilled.path).toBe('/tmp/out.txt')
  const _typesOk: [
    ApprovalDecision?,
    PendingApprovalInfo?,
    ResolvedApprovalInfo?,
  ] = []
  expect(_typesOk).toEqual([])

  const cwd = setupDir()
  const model = createFauxModel({
    responses: [
      fauxToolCall('tool_search', { query: 'zebra' }),
      fauxToolCall('tool_search', { query: 'alpha' }),
      fauxText('all searched'),
    ],
  })
  function deferredWithRules(api: ExtensionAPI) {
    api.registerTool({
      name: 'alpha_tool',
      description: 'Alpha description line',
      promptSnippet: 'ALPHA_SNIPPET_ONLY_IN_SEARCH',
      promptGuidelines: ['ALPHA_GUIDELINE_DO_NOT_LEAK'],
      exposure: 'deferred',
      inputSchema: z.object({}),
      execute: async () => 'a',
    })
    api.registerTool({
      name: 'zebra_tool',
      description: 'Zebra description line',
      promptSnippet: 'ZEBRA_SNIPPET_ONLY_IN_SEARCH',
      promptGuidelines: ['ZEBRA_GUIDELINE_DO_NOT_LEAK'],
      exposure: 'deferred',
      inputSchema: z.object({}),
      execute: async () => 'z',
    })
  }
  const runtime = createRuntime({
    agentDir: cwd,
    defaultModel: model,
    extensions: [deferredWithRules],
    mcp: false,
    trustOverride: () => true,
  })
  created.runtime = runtime
  await ensureSession(runtime, 'cache-order', cwd)
  await runPrompt(runtime, 'cache-order', 'search zebra then alpha')

  // R1 #18: system prompt excludes deferred snippets & guidelines across searches
  for (const call of model.calls) {
    expect(call.system).not.toContain('ALPHA_SNIPPET_ONLY_IN_SEARCH')
    expect(call.system).not.toContain('ALPHA_GUIDELINE_DO_NOT_LEAK')
    expect(call.system).not.toContain('ZEBRA_SNIPPET_ONLY_IN_SEARCH')
    expect(call.system).not.toContain('ZEBRA_GUIDELINE_DO_NOT_LEAK')
  }
  expect(model.calls[1]!.system).toBe(model.calls[0]!.system)
  expect(model.calls[2]!.system).toBe(model.calls[0]!.system)

  // tool_search returns snippets + guidelines in tool result
  expect(String(model.calls[1]!.toolResults[0]!.output)).toContain(
    'ZEBRA_GUIDELINE_DO_NOT_LEAK',
  )
  // Discovered tools appended in discovery order (zebra first, then alpha at end)
  const call2Tools = model.calls[2]!.tools
  expect(call2Tools.slice(-2)).toEqual([
    'deferredWithRules_zebra_tool',
    'deferredWithRules_alpha_tool',
  ])

  // R1 #8: hosted + client mix filters client ids out of hosted messages and preserves all step tool rows
  const db = openDatabase({ path: join(cwd, 'mix.db') })
  const mixStore = new SessionStore('mix-step', db)
  const mixRegistry = new ToolRegistry(cwd)
  mixRegistry.register({
    name: 'client_ok',
    description: 'ok',
    inputSchema: z.object({}),
    execute: async () => 'client-result',
  })
  mixStore.ensureSessionRow()
  const now = new Date().toISOString()
  db.run(
    "INSERT INTO runs (id, session_id, driver, trigger, status, started_at, updated_at) VALUES ('r-mix', 'mix-step', 'vela', 'user', 'running', ?, ?)",
    now,
    now,
  )
  const { entry: stepEntry } = persistAssistantStepTx({
    db,
    store: mixStore,
    registry: mixRegistry,
    sessionId: 'mix-step',
    runId: 'r-mix',
    producer: 'mock/model',
    assistant: {
      role: 'assistant',
      content: [
        {
          type: 'tool_call',
          toolCallId: 'hosted-1',
          toolName: 'web_search',
          providerExecuted: true,
          input: {},
        },
        {
          type: 'tool_call',
          toolCallId: 'client-1',
          toolName: 'client_ok',
          input: {},
        },
        {
          type: 'tool_call',
          toolCallId: 'client-sdk-err',
          toolName: 'client_ok',
          input: {},
        },
      ],
    },
    responseMessages: [
      {
        role: 'tool',
        content: [
          {
            type: 'tool_result',
            toolCallId: 'hosted-1',
            toolName: 'web_search',
            providerExecuted: true,
            output: { type: 'text', value: 'hosted-res' },
          },
          {
            type: 'tool_result',
            toolCallId: 'client-sdk-err',
            toolName: 'client_ok',
            output: { type: 'error-text', value: 'sdk bad args' },
          },
        ],
      },
    ],
    clientCalls: [
      {
        type: 'tool_call',
        toolCallId: 'client-1',
        toolName: 'client_ok',
        input: {},
      },
      {
        type: 'tool_call',
        toolCallId: 'client-sdk-err',
        toolName: 'client_ok',
        input: {},
      },
    ],
    stepRecord: {
      ts: Date.now(),
      model: 'mock/model',
      inputTokens: 1,
      outputTokens: 1,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
    },
    rawUsage: {
      inputTokens: 1,
      outputTokens: 1,
    },
    sdkToolErrors: new Map([['client-sdk-err', 'sdk bad args']]),
  })
  const hostedSaved = mixStore
    .getEntries()
    .filter((e) => e.type === 'message' && e.message.role === 'tool')
  expect(hostedSaved).toHaveLength(1)
  expect(JSON.stringify(hostedSaved[0])).toContain('hosted-1')
  expect(JSON.stringify(hostedSaved[0])).not.toContain('client-sdk-err')
  const allStepRows = loadStepToolCallRows(db, 'mix-step', stepEntry.id)
  expect(allStepRows.map((r) => [r.tool_call_id, r.status])).toEqual([
    ['client-1', 'pending'],
    ['client-sdk-err', 'failed'],
  ])
  db.close()
})

test('R2 #1/#2: pre-mutation session claim blocks concurrent instances, rejects live PID owners, and recovers dead-owner running sessions on ordinary prompt()', async () => {
  const cwd = setupDir()
  const dbPath = join(cwd, 'vela.db')
  const db = openDatabase({ path: dbPath })

  let releaseHook!: () => void
  let insideHook!: () => void
  const enteredHook = new Promise<void>((resolve) => {
    insideHook = resolve
  })
  function hookExt(api: ExtensionAPI) {
    api.on('before_agent_start', async () => {
      insideHook()
      await new Promise<void>((resolve) => {
        releaseHook = resolve
      })
    })
  }
  const runtime1 = createRuntime({
    agentDir: cwd,
    db,
    defaultModel: createFauxModel({ responses: [fauxText('first done')] }),
    extensions: [hookExt],
    mcp: false,
    trustOverride: () => true,
  })
  await ensureSession(runtime1, 'claim-order', cwd)
  const p1 = runPrompt(runtime1, 'claim-order', 'hello one')
  await enteredHook

  const concurrentStore = new SessionStore('claim-order', db)
  await concurrentStore.loadSaved()
  const concurrentDriver = new VelaDriver({
    sessionId: 'claim-order',
    db,
    store: concurrentStore,
    registry: new ToolRegistry(),
    tracker: new TokenTracker(),
  })
  await expect(
    concurrentDriver.run({
      model: createFauxModel({ responses: [fauxText('never')] }),
      systemPrompt: '',
      messages: [],
    }),
  ).rejects.toThrow(/already has an active run/i)
  releaseHook()
  await p1
  await runtime1.dispose()

  // Live external PID owner_token rejects driver.run(); dead PID owner_token recovers cleanly.
  const now = new Date().toISOString()
  db.run(
    "UPDATE sessions SET state = 'running', updated_at = ? WHERE id = 'claim-order'",
    now,
  )
  db.run(
    `INSERT INTO runs (id, session_id, driver, trigger, status, model, owner_token, started_at, updated_at)
     VALUES ('live-ext-run', 'claim-order', 'vela', 'user', 'running', 'mock/model', ?, ?, ?)`,
    `other-proc:${process.pid}:nonce-1`,
    now,
    now,
  )
  const reclaimStore = new SessionStore('claim-order', db)
  await reclaimStore.loadSaved()
  const reclaimDriver = new VelaDriver({
    sessionId: 'claim-order',
    db,
    store: reclaimStore,
    registry: new ToolRegistry(),
    tracker: new TokenTracker(),
  })
  await expect(
    reclaimDriver.run({
      model: createFauxModel({ responses: [fauxText('blocked')] }),
      systemPrompt: '',
      messages: [],
    }),
  ).rejects.toThrow(/already has an active run/i)

  db.run(
    "UPDATE runs SET owner_token = 'other-proc:99999999:dead' WHERE id = 'live-ext-run'",
  )
  await reclaimDriver.run({
    model: createFauxModel({ responses: [fauxText('reclaimed ok')] }),
    systemPrompt: '',
    messages: [{ role: 'user', content: 'recovered after dead crash' }],
  })
  const deadRun = db.get<{ status: string }>(
    "SELECT status FROM runs WHERE id = 'live-ext-run'",
  )
  expect(deadRun?.status).toBe('interrupted')
  expect(
    db.get<{ state: string }>(
      "SELECT state FROM sessions WHERE id = 'claim-order'",
    )?.state,
  ).toBe('idle')

  db.close()
})

test('R2 #3/#4: queued bash/custom_message wait until post-recovery tool result and append rolls back atomically on SQLite failure', async () => {
  const cwd = setupDir()
  const db = openDatabase({ path: join(cwd, 'vela.db') })
  const store = new SessionStore('rollback-test', db)
  const msg1 = { role: 'user' as const, content: 'ok' }
  store.appendMessage(msg1)
  db.close()
  expect(() =>
    store.appendMessage({ role: 'user', content: 'should fail' }),
  ).toThrow()
  expect(store.getEntries()).toHaveLength(1)

  const dbPath = join(cwd, 'recovery-order.db')
  const rdb = openDatabase({ path: dbPath })
  function r2order(api: ExtensionAPI) {
    api.registerTool({
      name: 'gated_echo',
      description: 'requires approval',
      inputSchema: z.object({ v: z.string() }),
      execute: async ({ v }) => `echo:${v}`,
    })
    api.on('tool_call', async (ev) => {
      if (ev.toolName === 'r2order_gated_echo') {
        return { approval: { summary: 'Confirm echo' } }
      }
    })
  }
  const runtime = createRuntime({
    agentDir: cwd,
    db: rdb,
    extensions: [r2order],
    mcp: false,
    trustOverride: () => true,
    defaultModel: createFauxModel({
      responses: [
        fauxToolCall('r2order_gated_echo', { v: 'ok' }),
        fauxText('all ordered'),
        fauxText('after bash'),
      ],
    }),
  })
  created.runtime = runtime
  await ensureSession(runtime, 'rec-order', cwd)
  await runPrompt(runtime, 'rec-order', 'run gated tool')
  await runtime.sessions.execBash('rec-order', 'echo queued-before-resume')
  const [ap] = await runtime.approvals.list('rec-order')
  await runtime.approvals.resolve({ approvalId: ap!.id, decision: 'approved' })
  await runtime.waitForIdle('rec-order')
  await runPrompt(runtime, 'rec-order', 'follow up')

  const snap = await runtime.sessions.inspect('rec-order', {
    includeEntries: true,
  })
  const messages = entriesToMessages(snap.branch)
  const roles = messages.map((m) => m.role)
  const asstIdx = roles.indexOf('assistant')
  const toolIdx = roles.indexOf('tool')
  const bashMsgIdx = messages.findIndex((m) =>
    JSON.stringify(m.content).includes('queued-before-resume'),
  )
  expect(toolIdx).toBe(asstIdx + 1)
  expect(bashMsgIdx).toBeGreaterThan(toolIdx)
  await runtime.dispose()
  rdb.close()
})

test('R2 #5/#6/#7/#8/#11/#14: TX1 terminalError, Promise.allSettled + waitForIdle, tool_call_row_id binding, hidden guard, single schema transform, and empty takeDetails', async () => {
  const cwd = setupDir()
  const db = openDatabase({ path: join(cwd, 'vela.db') })

  // #5: persistAssistantStepTx marks terminalError client calls directly as failed
  const store5 = new SessionStore('tx1-term', db)
  store5.appendMessage({ role: 'user', content: 'go' })
  const now = new Date().toISOString()
  db.run(
    "INSERT INTO runs (id, session_id, driver, trigger, status, started_at, updated_at) VALUES ('r-term', 'tx1-term', 'vela', 'user', 'running', ?, ?)",
    now,
    now,
  )
  const { entry: termEntry } = persistAssistantStepTx({
    db,
    store: store5,
    registry: new ToolRegistry(),
    sessionId: 'tx1-term',
    runId: 'r-term',
    producer: 'mock/model',
    assistant: {
      role: 'assistant',
      content: [
        {
          type: 'tool_call',
          toolCallId: 'tc-len',
          toolName: 'bash',
          input: {},
        },
      ],
    },
    responseMessages: [],
    clientCalls: [
      { type: 'tool_call', toolCallId: 'tc-len', toolName: 'bash', input: {} },
    ],
    stepRecord: {
      ts: Date.now(),
      model: 'mock/model',
      inputTokens: 1,
      outputTokens: 1,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
    },
    rawUsage: { inputTokens: 1, outputTokens: 1 },
    terminalError: (name) => `truncated:${name}`,
  })
  const termRows = loadStepToolCallRows(db, 'tx1-term', termEntry.id)
  expect(termRows[0]!.status).toBe('failed')
  expect(termRows[0]!.preview).toBe('truncated:bash')

  // #7: duplicate tool_call_id across steps isolates approval resolution by tool_call_row_id
  const store7 = new SessionStore('dup-ap', db)
  store7.appendMessage({ role: 'user', content: 'two steps' })
  db.run(
    "INSERT INTO runs (id, session_id, driver, trigger, status, started_at, updated_at) VALUES ('r-dup', 'dup-ap', 'vela', 'user', 'waiting_human', ?, ?)",
    now,
    now,
  )
  const eA = store7.appendMessage({
    role: 'assistant',
    content: [
      {
        type: 'tool_call',
        toolCallId: 'dup-1',
        toolName: 'hidden_or_safe',
        input: {},
      },
    ],
  })
  const eB = store7.appendMessage({
    role: 'assistant',
    content: [
      {
        type: 'tool_call',
        toolCallId: 'dup-1',
        toolName: 'hidden_or_safe',
        input: {},
      },
    ],
  })
  db.run(
    `INSERT INTO vela_tool_calls (id, session_id, run_id, assistant_message_id, tool_call_id, call_index, tool_name, input_json, execution_mode, replay, status, attempt, created_at, updated_at)
     VALUES ('row-a', 'dup-ap', 'r-dup', ?, 'dup-1', 0, 'hidden_or_safe', '{}', 'parallel', 'none', 'awaiting_approval', 0, ?, ?),
            ('row-b', 'dup-ap', 'r-dup', ?, 'dup-1', 0, 'hidden_or_safe', '{}', 'parallel', 'none', 'awaiting_approval', 0, ?, ?)`,
    eA.id,
    now,
    now,
    eB.id,
    now,
    now,
  )
  db.run(
    `INSERT INTO approvals (id, session_id, run_id, tool_call_row_id, tool_call_id, tool_name, summary, status, created_at)
     VALUES ('ap-a', 'dup-ap', 'r-dup', 'row-a', 'dup-1', 'hidden_or_safe', 'A', 'pending', ?),
            ('ap-b', 'dup-ap', 'r-dup', 'row-b', 'dup-1', 'hidden_or_safe', 'B', 'pending', ?)`,
    now,
    now,
  )
  let transformCount = 0
  let siblingSettled = false
  const events: string[] = []

  function r2probe(api: ExtensionAPI) {
    api.registerTool({
      name: 'hidden_safe',
      description: 'hidden safe tool',
      exposure: 'hidden',
      replay: 'safe',
      inputSchema: z.object({}),
      execute: async () => 'should not run',
    })
    api.registerTool({
      name: 'count_transform',
      description: 'counts transforms and emits details',
      inputSchema: z.object({
        n: z.number().transform((v) => {
          transformCount++
          return v * 2
        }),
      }),
      execute: async ({ n }) =>
        new ToolExecutionResult({ diff: 'ok' }, `val=${n}`),
    })
    api.registerTool({
      name: 'parallel_slow',
      description: 'slow parallel sibling',
      executionMode: 'parallel',
      inputSchema: z.object({}),
      execute: async () => {
        await Bun.sleep(25)
        siblingSettled = true
        return 'sibling ok'
      },
    })
    api.registerTool({
      name: 'parallel_fast',
      description: 'fast parallel sibling',
      executionMode: 'parallel',
      inputSchema: z.object({}),
      execute: async () => 'ok',
    })
  }
  const runtime = createRuntime({
    agentDir: cwd,
    db,
    extensions: [r2probe],
    mcp: false,
    trustOverride: () => true,
    defaultModel: createFauxModel({
      responses: [
        fauxToolCall('r2probe_count_transform', { n: 5 }),
        fauxText('done-1'),
        fauxToolCall('r2probe_hidden_safe', {}),
        fauxText('done-2'),
      ],
    }),
  })
  created.runtime = runtime
  runtime.events.subscribe((ev) => {
    if (ev.type === 'tool_finished' && ev.sessionId === 'r2-tools')
      events.push(`${ev.toolName}:${Boolean(ev.details)}`)
  })
  const { resolveApproval } = await import(
    '../../../src/driver/step-recovery.ts'
  )
  resolveApproval(db, 'dup-ap', 'ap-b', { approved: true })
  expect(
    db.get<{ status: string }>(
      "SELECT status FROM vela_tool_calls WHERE id = 'row-a'",
    )?.status,
  ).toBe('awaiting_approval')
  expect(
    db.get<{ status: string }>(
      "SELECT status FROM vela_tool_calls WHERE id = 'row-b'",
    )?.status,
  ).toBe('pending')

  // #11 & #14: single schema transform + details forwarded cleanly
  await ensureSession(runtime, 'r2-tools', cwd)
  await runPrompt(runtime, 'r2-tools', 'transform')
  expect(transformCount).toBe(1)
  expect(events).toContain('r2probe_count_transform:true')

  // #8: hidden tool rejected in live call & safe replay
  await runPrompt(runtime, 'r2-tools', 'call hidden')
  const hiddenCall = db.get<{
    id: string
    assistant_message_id: string
    status: string
    preview: string | null
  }>(
    "SELECT id, assistant_message_id, status, preview FROM vela_tool_calls WHERE session_id = 'r2-tools' AND tool_name = 'r2probe_hidden_safe'",
  )!
  expect(hiddenCall.status).toBe('failed')
  expect(hiddenCall.preview).toContain('unavailable')

  // #6: Promise.allSettled waits for parallel sibling before rejecting & registry.waitForIdle() settles
  const reg6 = new ToolRegistry(cwd)
  reg6.register(
    {
      name: 'r2probe_hidden_safe',
      description: 'hidden safe tool',
      exposure: 'hidden',
      replay: 'safe',
      inputSchema: z.object({}),
      execute: async () => 'should not run',
    },
    {
      name: 'r2probe_parallel_slow',
      description: 'slow parallel sibling',
      executionMode: 'parallel',
      inputSchema: z.object({}),
      execute: async () => {
        await Bun.sleep(25)
        siblingSettled = true
        return 'sibling ok'
      },
    },
    {
      name: 'r2probe_parallel_fast',
      description: 'fast parallel sibling',
      executionMode: 'parallel',
      inputSchema: z.object({}),
      execute: async () => 'ok',
    },
  )
  reg6.setInterception({
    after: async (name) => {
      if (name === 'r2probe_parallel_fast') throw new Error('boom-after')
      return 'sibling ok'
    },
  })
  const store6 = new SessionStore('p-settle', db)
  store6.appendMessage({ role: 'user', content: 'parallel' })
  db.run(
    "INSERT INTO runs (id, session_id, driver, trigger, status, started_at, updated_at) VALUES ('r-p6', 'p-settle', 'vela', 'user', 'running', ?, ?)",
    now,
    now,
  )
  const asst6 = store6.appendMessage({
    role: 'assistant',
    content: [
      {
        type: 'tool_call',
        toolCallId: 'ps-1',
        toolName: 'r2probe_parallel_slow',
        input: {},
      },
      {
        type: 'tool_call',
        toolCallId: 'ps-2',
        toolName: 'r2probe_parallel_fast',
        input: {},
      },
    ],
  })
  db.run(
    `INSERT INTO vela_tool_calls (id, session_id, run_id, assistant_message_id, tool_call_id, call_index, tool_name, input_json, execution_mode, replay, status, attempt, created_at, updated_at)
     VALUES ('p6-1', 'p-settle', 'r-p6', ?, 'ps-1', 0, 'r2probe_parallel_slow', '{}', 'parallel', 'none', 'pending', 0, ?, ?),
            ('p6-2', 'p-settle', 'r-p6', ?, 'ps-2', 1, 'r2probe_parallel_fast', '{}', 'parallel', 'none', 'pending', 0, ?, ?)`,
    asst6.id,
    now,
    now,
    asst6.id,
    now,
    now,
  )
  await expect(
    executeStepCalls({
      db,
      store: store6,
      registry: reg6,
      sessionId: 'p-settle',
      rows: loadStepToolCallRows(db, 'p-settle', asst6.id),
      emit: () => {},
    }),
  ).rejects.toThrow('boom-after')
  expect(siblingSettled).toBe(true)
  expect(reg6.hasActiveCalls).toBe(false)

  // Verify hidden tool is also rejected during executeStepCalls recovery replay
  db.run(
    "UPDATE vela_tool_calls SET status = 'running', replay = 'safe' WHERE id = ?",
    hiddenCall.id,
  )
  await executeStepCalls({
    db,
    store: new SessionStore('r2-tools', db),
    registry: reg6,
    sessionId: 'r2-tools',
    rows: loadStepToolCallRows(db, 'r2-tools', hiddenCall.assistant_message_id),
    emit: () => {},
    isRecovery: true,
  })
  expect(
    db.get<{ status: string }>(
      'SELECT status FROM vela_tool_calls WHERE id = ?',
      hiddenCall.id,
    )?.status,
  ).toBe('failed')

  await runtime.dispose()
  db.close()
})
