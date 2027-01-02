import { afterAll, afterEach, expect, test } from 'bun:test'
import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { z } from 'zod'
import { openDatabase } from '../../../src/db/sqlite.ts'
import { persistAssistantStepTx } from '../../../src/driver/driver-step.ts'
import { createLocalExecutionEnv } from '../../../src/driver/execution/local.ts'
import {
  estimateMessagesTokens,
  type ModelMessage,
} from '../../../src/driver/messages.ts'
import { SessionStore } from '../../../src/driver/session/index.ts'
import { loadStepToolCallRows } from '../../../src/driver/step-recovery.ts'
import { executeStepCalls } from '../../../src/driver/tool-executor.ts'
import { prepareCallResult } from '../../../src/driver/tools/call-result.ts'
import { applyEditsToNormalizedContent } from '../../../src/driver/tools/edit-diff.ts'
import {
  createListDirectoryTool,
  createReadFileTool,
} from '../../../src/driver/tools/file.ts'
import { ToolRegistry } from '../../../src/driver/tools/registry.ts'
import { createGrepTool } from '../../../src/driver/tools/search.ts'
import { createBashTool } from '../../../src/driver/tools/shell.ts'
import { ToolExecutionResult } from '../../../src/driver/tools/types.ts'
import { TokenTracker } from '../../../src/driver/usage/tracker.ts'
import { createMcpTool } from '../../../src/mcp/tools.ts'

const dir = mkdtempSync(join(tmpdir(), 'vela-s2a-unit-'))

const realFetch = globalThis.fetch

afterEach(() => {
  globalThis.fetch = realFetch
})

afterAll(() => {
  rmSync(dir, { recursive: true, force: true })
})

function createInstrumentedReadEnv(cwd: string) {
  const localEnv = createLocalExecutionEnv({ cwd })
  const stats = { scanCalls: 0, bytesRead: 0 }
  const env = Object.assign(Object.create(localEnv), {
    openBinaryReader: async (p: string, o?: undefined, s?: AbortSignal) => {
      const res = await localEnv.openBinaryReader(p, o, s)
      if (!res.ok) return res
      const inner = res.value
      return {
        ok: true as const,
        value: Object.assign(Object.create(inner), {
          read: async (pos: number, len: number, sig?: AbortSignal) => {
            const out = await inner.read(pos, len, sig)
            if (out.ok) stats.bytesRead += out.value.length
            return out
          },
          scanLines: async (
            opts: { startLine: number; endLine?: number },
            sig?: AbortSignal,
          ) => {
            stats.scanCalls++
            return inner.scanLines(opts, sig)
          },
        }),
      }
    },
  })
  return { env, stats }
}

const workDir = dir

test('edit-diff rejects duplicate exact occurrences and avoids NFKC pollution on untouched same-line tokens', () => {
  expect(() =>
    applyEditsToNormalizedContent(
      'foo\nbar\nfoo\n',
      [{ oldText: 'foo', newText: 'baz' }],
      'dup.txt',
    ),
  ).toThrow('Found 2 occurrences')

  // Untouched "①" on the same line stays intact when fuzzy matching smart quotes next to it
  const out = applyEditsToNormalizedContent(
    '① say “hi”\n',
    [{ oldText: 'say "hi"', newText: 'say "bye"' }],
    'nfkc.txt',
  )
  expect(out.newContent).toBe('① say "bye"\n')
})

test('read scanLines, ls sorting with symlink dir, and grep exact limit detection work accurately', async () => {
  const fsDir = join(dir, 'tools-dir')
  const subDir = join(fsDir, 'target-sub')
  mkdirSync(subDir, { recursive: true })
  writeFileSync(join(fsDir, 'alpha.txt'), 'L1\nL2\nL3\nL4\n')
  writeFileSync(join(fsDir, 'z-file.txt'), 'needle\nneedle\n')
  writeFileSync(join(subDir, 'inside.txt'), 'hi')
  symlinkSync(subDir, join(fsDir, 'B-link'))

  const read = createReadFileTool(fsDir)
  expect(
    await read.execute({ path: 'alpha.txt', offset: 3, limit: 1 }),
  ).toContain('L3\n')

  const ls = createListDirectoryTool(fsDir)
  const listed = String(await ls.execute({})).split('\n')
  expect(listed).toEqual([
    '[FILE] alpha.txt',
    '[DIR] B-link',
    '[DIR] target-sub',
    '[FILE] z-file.txt',
  ])

  const grep = createGrepTool(fsDir)
  const exactLimit = String(
    await grep.execute({ pattern: 'needle', path: 'z-file.txt', limit: 2 }),
  )
  expect(exactLimit).not.toContain('limit reached')
  const exceeded = String(
    await grep.execute({ pattern: 'needle', path: 'z-file.txt', limit: 1 }),
  )
  expect(exceeded).toContain('limit reached')
})

test('ToolRegistry resolves ExecutionEnv lazily via ctx.requireEnv() only when requested', async () => {
  const regDir = join(dir, 'lazy-registry')
  mkdirSync(regDir, { recursive: true })
  let resolves = 0
  let sameEnv = false
  const { createLocalExecutionEnv } = await import(
    '../../../src/driver/execution/local.ts'
  )
  const sharedEnv = createLocalExecutionEnv({ cwd: regDir })
  const registry = new ToolRegistry(join(regDir, 'results'), {
    tools: new Map(),
    logger: { debug() {}, info() {}, warn() {}, error() {} },
    interception: {
      resolveEnv: async () => {
        resolves++
        return sharedEnv
      },
    },
  })
  registry.register(
    {
      name: 'pure',
      description: 'no env',
      inputSchema: z.object({}),
      execute: async () => 'ok',
    },
    {
      name: 'env_user',
      description: 'needs env',
      inputSchema: z.object({}),
      execute: async (_input, ctx) => {
        const a = await ctx?.requireEnv?.()
        const b = await ctx?.requireEnv?.()
        sameEnv = Boolean(a && a === b)
        return 'done'
      },
    },
  )
  const { openDatabase } = await import('../../../src/db/index.ts')
  const { SessionStore } = await import('../../../src/driver/session/index.ts')
  const { VelaDriver } = await import('../../../src/driver/vela-driver.ts')
  const { TokenTracker } = await import('../../../src/driver/usage/tracker.ts')
  const { createFauxModel, fauxText, fauxToolCall } = await import(
    '../../../src/testing/core/index.ts'
  )
  const db = openDatabase({ path: ':memory:' })
  try {
    const store = new SessionStore('lazy-reg', db, { ephemeral: true })
    const driver = new VelaDriver({
      sessionId: 'lazy-reg',
      db,
      store,
      registry,
      tracker: new TokenTracker(),
    })
    await driver.run({
      model: createFauxModel({
        responses: [
          fauxToolCall('pure', {}),
          fauxToolCall('env_user', {}),
          fauxText('ok'),
        ],
      }),
      systemPrompt: '',
      messages: [{ role: 'user', content: 'run' }],
    })
    expect(resolves).toBe(1)
    expect(sameEnv).toBe(true)
  } finally {
    db.close()
  }
})

test('concurrent requireEnv() calls share one resolver promise and estimateMessagesTokens strips message/nested providerOptions', async () => {
  const regDir = join(dir, 'concurrent-env')
  mkdirSync(regDir, { recursive: true })
  let resolves = 0
  let bothSame = false
  const { createLocalExecutionEnv } = await import(
    '../../../src/driver/execution/local.ts'
  )
  const sharedEnv = createLocalExecutionEnv({ cwd: regDir })
  const registry = new ToolRegistry(join(regDir, 'results'), {
    tools: new Map(),
    logger: { debug() {}, info() {}, warn() {}, error() {} },
    interception: {
      resolveEnv: async () => {
        resolves++
        await Bun.sleep(10)
        return sharedEnv
      },
    },
  })
  registry.register({
    name: 'concurrent',
    description: 'parallel requireEnv',
    inputSchema: z.object({}),
    execute: async (_input, ctx) => {
      const [e1, e2] = await Promise.all([
        ctx?.requireEnv?.(),
        ctx?.requireEnv?.(),
      ])
      bothSame = Boolean(e1 && e1 === e2)
      return 'ok'
    },
  })
  const { openDatabase } = await import('../../../src/db/index.ts')
  const { SessionStore } = await import('../../../src/driver/session/index.ts')
  const { VelaDriver } = await import('../../../src/driver/vela-driver.ts')
  const { TokenTracker } = await import('../../../src/driver/usage/tracker.ts')
  const { createFauxModel, fauxText, fauxToolCall } = await import(
    '../../../src/testing/core/index.ts'
  )
  const db = openDatabase({ path: ':memory:' })
  try {
    const store = new SessionStore('conc-reg', db, { ephemeral: true })
    const driver = new VelaDriver({
      sessionId: 'conc-reg',
      db,
      store,
      registry,
      tracker: new TokenTracker(),
    })
    await driver.run({
      model: createFauxModel({
        responses: [fauxToolCall('concurrent', {}), fauxText('ok')],
      }),
      systemPrompt: '',
      messages: [{ role: 'user', content: 'run' }],
    })
    expect(resolves).toBe(1)
    expect(bothSame).toBe(true)
  } finally {
    db.close()
  }

  const bloated: ModelMessage[] = [
    {
      role: 'user',
      content: 'x',
      providerOptions: { custom: { big: 'O'.repeat(20_000) } },
    },
    {
      role: 'tool',
      content: [
        {
          type: 'tool_result',
          toolCallId: 'c1',
          toolName: 't',
          output: {
            type: 'content',
            value: [
              {
                type: 'text',
                text: 'y',
                providerOptions: { custom: { big2: 'P'.repeat(20_000) } },
              } as never,
            ],
          },
        },
      ],
    },
  ]
  expect(estimateMessagesTokens(bloated)).toBeLessThan(100)
})

test('retired tool lookup ignores prototype keys and config parser rejects retired tools', async () => {
  const { parseConfig } = await import('../../../src/config/index.ts')
  const { getRetiredToolError } = await import(
    '../../../src/shared/tool-selection.ts'
  )
  expect(getRetiredToolError(['constructor', 'toString'])).toBeUndefined()
  expect(() =>
    parseConfig(JSON.stringify({ tools: ['-read_file'] }), 'config.json'),
  ).toThrow('tool "read_file" was renamed to "read"')
})

test('VelaDriver binds lazy requireEnv location and rejects cross-workspace replay; TokenTracker avoids hook double-count; read offset=1 skips scanLines', async () => {
  const { createLocalExecutionEnv } = await import(
    '../../../src/driver/execution/local.ts'
  )
  const { openDatabase } = await import('../../../src/db/index.ts')
  const { SessionStore } = await import('../../../src/driver/session/index.ts')
  const { recoverPendingStep } = await import(
    '../../../src/driver/step-recovery.ts'
  )
  const { executeStepCalls } = await import(
    '../../../src/driver/tool-executor.ts'
  )
  const wsA = join(dir, 'ws-a')
  const wsB = join(dir, 'ws-b')
  mkdirSync(wsA, { recursive: true })
  mkdirSync(wsB, { recursive: true })
  const dbPath = join(dir, 'lazy-loc.db')
  let activeCwd = wsA
  const db1 = openDatabase({ path: dbPath })
  const store1 = new SessionStore('lazy-loc', db1)
  const registry1 = new ToolRegistry(join(dir, 'lazy-loc', 'results'), {
    tools: new Map(),
    logger: { debug() {}, info() {}, warn() {}, error() {} },
    interception: {
      resolveEnv: async () => createLocalExecutionEnv({ cwd: activeCwd }),
    },
  })
  let ranIn = ''
  registry1.register({
    name: 'lazy_reader',
    replay: 'safe',
    description: 'lazy env read',
    inputSchema: z.object({}),
    execute: async (_input, ctx) => {
      const env = await ctx!.requireEnv!()
      ranIn = env.cwd
      return await new Promise<string>(() => {})
    },
  })
  store1.ensureSessionRow()
  store1.appendMessage({ role: 'user', content: 'run' })
  const assistantEntry = store1.appendMessage({
    role: 'assistant',
    content: [
      {
        type: 'tool_call',
        toolCallId: 'c-loc',
        toolName: 'lazy_reader',
        input: {},
      },
    ],
  })
  const now = new Date().toISOString()
  db1.run(
    `INSERT INTO runs (id, session_id, driver, trigger, status, started_at, updated_at)
     VALUES ('run-1', 'lazy-loc', 'vela', 'user', 'running', ?, ?)`,
    now,
    now,
  )
  db1.run(
    `INSERT INTO vela_tool_calls (
       id, session_id, run_id, assistant_message_id, tool_call_id, call_index,
       tool_name, input_json, execution_mode, replay, status, attempt, is_error,
       created_at, updated_at
     ) VALUES ('tc-1', 'lazy-loc', 'run-1', ?, 'c-loc', 0, 'lazy_reader', '{}', 'parallel', 'safe', 'pending', 0, 0, ?, ?)`,
    assistantEntry.id,
    now,
    now,
  )
  const row = db1.get<Record<string, unknown>>(
    'SELECT * FROM vela_tool_calls WHERE id = ?',
    'tc-1',
  ) as never
  void executeStepCalls({
    db: db1,
    store: store1,
    registry: registry1,
    sessionId: 'lazy-loc',
    rows: [row],
    emit: () => {},
  })
  for (let i = 0; i < 100 && !ranIn; i++) await Bun.sleep(5)
  expect(ranIn).toBe(wsA)
  db1.close()

  activeCwd = wsB
  ranIn = ''
  const db2 = openDatabase({ path: dbPath })
  try {
    const store2 = new SessionStore('lazy-loc', db2)
    const loaded = (await store2.loadSaved())!
    const registry2 = new ToolRegistry(join(dir, 'lazy-loc', 'results'), {
      tools: new Map(),
      logger: { debug() {}, info() {}, warn() {}, error() {} },
      interception: {
        resolveEnv: async () => createLocalExecutionEnv({ cwd: activeCwd }),
      },
    })
    registry2.register({
      name: 'lazy_reader',
      replay: 'safe',
      description: 'lazy env read',
      inputSchema: z.object({}),
      execute: async (_input, ctx) => {
        const env = await ctx!.requireEnv!()
        ranIn = env.cwd
        return 'should not run'
      },
    })
    const rec = await recoverPendingStep({
      db: db2,
      store: store2,
      registry: registry2,
      sessionId: 'lazy-loc',
      messages: loaded.messages,
      runId: 'run-2',
      emit: () => {},
    })
    expect(rec.recovered).toBe(true)
    const part = rec.toolMessage?.content[0] as { output: unknown }
    expect(part.output).toEqual({
      type: 'error-text',
      value: expect.stringContaining('location changed'),
    })
  } finally {
    db2.close()
  }
  expect(ranIn).toBe('')

  const tracker = new TokenTracker()
  tracker.setContextDelta(300)
  tracker.updateFromAPI(500, 10)
  tracker.setContextDelta(300)
  expect(tracker.estimatedTokens).toBe(510)
  tracker.setContextDelta(450)
  expect(tracker.estimatedTokens).toBe(660)

  const logPath = join(dir, 'sample.log')
  writeFileSync(logPath, 'line1\nline2\nline3\n')
  const { env: wrappedEnv, stats } = createInstrumentedReadEnv(dir)
  const readOut = await createReadFileTool().execute(
    { path: logPath, offset: 1, limit: 2 },
    { execution: wrappedEnv as never },
  )
  expect(readOut).toContain('line1')
  expect(stats.scanCalls).toBe(0)
})

test('fresh database retains S2b columns', () => {
  const db = openDatabase({ path: ':memory:' })
  try {
    const runsCols = db
      .all<{ name: string }>('PRAGMA table_info(runs)')
      .map((c) => c.name)
    const approvalCols = db
      .all<{ name: string }>('PRAGMA table_info(approvals)')
      .map((c) => c.name)
    const messageCols = db
      .all<{ name: string }>('PRAGMA table_info(vela_messages)')
      .map((c) => c.name)
    expect(runsCols).toContain('owner_token')
    expect(approvalCols).toContain('tool_call_row_id')
    expect(messageCols).toContain('choice_json')
    expect(messageCols).toContain('location_json')
  } finally {
    db.close()
  }
})

test('executionMode defaults: bash and readOnly MCP are parallel; non-readOnly MCP is sequential', () => {
  expect(createBashTool(workDir).executionMode).toBe('parallel')

  const dummyCaller = {
    callTool: async () => ({ content: [] }),
  }
  const mcpDefault = createMcpTool({
    server: 'srv',
    tool: {
      name: 'mutate',
      inputSchema: { type: 'object', properties: {} },
    },
    name: 'srv_mutate',
    exposure: 'direct',
    namespace: { name: 'mcp__srv' },
    caller: dummyCaller,
  })
  const mcpReadOnly = createMcpTool({
    server: 'srv',
    tool: {
      name: 'inspect',
      inputSchema: { type: 'object', properties: {} },
      annotations: { readOnlyHint: true },
    },
    name: 'srv_inspect',
    exposure: 'direct',
    namespace: { name: 'mcp__srv' },
    caller: dummyCaller,
  })
  expect(mcpDefault.executionMode).toBe('sequential')
  expect(mcpReadOnly.executionMode).toBe('parallel')
})

test('grep with context > 0 and limit does not leak lines from subsequent matches', async () => {
  const dir = mkdtempSync(join(workDir, 'grep-limit-'))
  const lines = [
    'NEEDLE_ONE',
    'ctx-1a',
    'ctx-1b',
    'gap-1',
    'gap-2',
    'ctx-2-before',
    'NEEDLE_TWO',
    'ctx-2-after',
  ]
  writeFileSync(join(dir, 'sample.txt'), `${lines.join('\n')}\n`)
  const grep = createGrepTool(dir)
  const localEnv = createLocalExecutionEnv({ cwd: dir })
  const out = await grep.execute(
    { pattern: 'NEEDLE_', path: 'sample.txt', context: 1, limit: 1 },
    {
      execution: localEnv,
      requireEnv: async () => localEnv,
    },
  )
  const text = out instanceof ToolExecutionResult ? out.text : String(out)
  expect(text).toContain('NEEDLE_ONE')
  expect(text).toContain('ctx-1a')
  expect(text).not.toContain('ctx-2-before')
  expect(text).not.toContain('NEEDLE_TWO')
  expect(text).not.toContain('ctx-2-after')
})

test('prepareCallResult includes multimodal truncation note when oversized content spills', async () => {
  const spillDir = join(workDir, 'spill')
  const bigText = `${Array.from({ length: 40 }, (_, i) => `line-${i}`).join('\n')}\n${'x'.repeat(300)}`
  const raw = new ToolExecutionResult({}, [
    { type: 'text', text: bigText },
    { type: 'image', data: 'QUJD', mimeType: 'image/png' },
  ])
  const environment = createLocalExecutionEnv({ cwd: workDir })
  try {
    const prepared = await prepareCallResult({
      raw,
      spillDir,
      environment,
      maxResultChars: 120,
    })
    expect(prepared.stored).toBeDefined()
    expect(Array.isArray(prepared.output)).toBe(true)
    const serialized = JSON.stringify(prepared.output)
    expect(serialized).toContain('Full output:')
  } finally {
    await environment.cleanup()
  }
})

test('tool-executor: single-flight resolveEnv, steer skip without approval row, and after-hook row transitions to failed before rejecting', async () => {
  const db = openDatabase({ path: ':memory:' })
  try {
    const store = new SessionStore('exec-step', db)
    store.appendMessage({ role: 'user', content: 'run' })
    const now = new Date().toISOString()
    db.run(
      "INSERT INTO runs (id, session_id, driver, trigger, status, started_at, updated_at) VALUES ('r-1', 'exec-step', 'vela', 'user', 'running', ?, ?)",
      now,
      now,
    )

    let resolveCalls = 0
    let steerActive = false
    let approvalsCreated = 0
    const registry = new ToolRegistry(join(workDir, 'exec-spill'))
    registry.register(
      {
        name: 'par_a',
        description: 'parallel tool A',
        executionMode: 'parallel',
        inputSchema: z.object({}),
        execute: async (_i, ctx) => {
          await ctx?.requireEnv?.()
          steerActive = true
          return 'a'
        },
      },
      {
        name: 'par_b',
        description: 'parallel tool B',
        executionMode: 'parallel',
        inputSchema: z.object({}),
        execute: async (_i, ctx) => {
          await ctx?.requireEnv?.()
          return 'b'
        },
      },
      {
        name: 'seq_after',
        description: 'sequential tool',
        // omitted executionMode -> defaults to sequential
        inputSchema: z.object({}),
        execute: async () => 'seq',
      },
    )

    const { entry: step1 } = persistAssistantStepTx({
      db,
      store,
      registry,
      sessionId: 'exec-step',
      runId: 'r-1',
      producer: 'mock/m',
      assistant: {
        role: 'assistant',
        content: [
          { type: 'tool_call', toolCallId: 'c1', toolName: 'par_a', input: {} },
          { type: 'tool_call', toolCallId: 'c2', toolName: 'par_b', input: {} },
          {
            type: 'tool_call',
            toolCallId: 'c3',
            toolName: 'seq_after',
            input: {},
          },
        ],
      },
      responseMessages: [],
      clientCalls: [
        { type: 'tool_call', toolCallId: 'c1', toolName: 'par_a', input: {} },
        { type: 'tool_call', toolCallId: 'c2', toolName: 'par_b', input: {} },
        {
          type: 'tool_call',
          toolCallId: 'c3',
          toolName: 'seq_after',
          input: {},
        },
      ],
      stepRecord: {
        ts: Date.now(),
        model: 'mock/m',
        inputTokens: 1,
        outputTokens: 1,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
      },
      rawUsage: { inputTokens: 1, outputTokens: 1 },
    })

    registry.setInterception({
      resolveEnv: async () => {
        resolveCalls++
        await new Promise((r) => setTimeout(r, 15))
        return createLocalExecutionEnv({ cwd: workDir })
      },
      before: async (toolName, input) => {
        if (toolName === 'seq_after') {
          approvalsCreated++
          return {
            block: true,
            input,
            approval: { summary: 'should not happen' },
          }
        }
        return { block: false, input }
      },
    })
    const rows = loadStepToolCallRows(db, 'exec-step', step1.id)
    expect(rows[2]?.execution_mode).toBe('sequential')

    const res = await executeStepCalls({
      db,
      store,
      registry,
      sessionId: 'exec-step',
      rows,
      emit: () => {},
      shouldSkipForSteer: () => steerActive,
    })
    expect(resolveCalls).toBe(1)
    expect(approvalsCreated).toBe(0)
    expect(res.waitingHuman).toBe(false)
    expect(
      db.get<{ status: string }>(
        "SELECT status FROM vela_tool_calls WHERE tool_call_id = 'c3'",
      )?.status,
    ).toBe('skipped')

    // after-hook failure updates DB row to failed AND rejects
    const { entry: step2 } = persistAssistantStepTx({
      db,
      store,
      registry,
      sessionId: 'exec-step',
      runId: 'r-1',
      producer: 'mock/m',
      assistant: {
        role: 'assistant',
        content: [
          { type: 'tool_call', toolCallId: 'c4', toolName: 'par_a', input: {} },
        ],
      },
      responseMessages: [],
      clientCalls: [
        { type: 'tool_call', toolCallId: 'c4', toolName: 'par_a', input: {} },
      ],
      stepRecord: {
        ts: Date.now(),
        model: 'mock/m',
        inputTokens: 1,
        outputTokens: 1,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
      },
      rawUsage: { inputTokens: 1, outputTokens: 1 },
    })
    const emitted: string[] = []
    registry.setInterception({
      after: async () => {
        throw new Error('after-boom')
      },
    })
    await expect(
      executeStepCalls({
        db,
        store,
        registry,
        sessionId: 'exec-step',
        rows: loadStepToolCallRows(db, 'exec-step', step2.id),
        emit: (e) => {
          if (e.type === 'tool_execution_end')
            emitted.push(`${e.toolCallId}:${e.isError}`)
        },
      }),
    ).rejects.toThrow('after-boom')
    expect(emitted).toEqual(['c4:true'])
    expect(
      db.get<{ status: string }>(
        "SELECT status FROM vela_tool_calls WHERE tool_call_id = 'c4'",
      )?.status,
    ).toBe('failed')
  } finally {
    db.close()
  }
})

test('read with offset > 1 stops scanning early instead of reading to EOF and preserves CRLF, UTF-8, and range errors', async () => {
  const largePath = join(dir, 'large-bounded.log')
  const lineCount = 12_000
  const lines = Array.from(
    { length: lineCount },
    (_, i) => `line-${String(i + 1).padStart(5, '0')}: ${'x'.repeat(42)}`,
  )
  const content = `${lines.join('\n')}\n`
  expect(Buffer.byteLength(content)).toBeGreaterThan(512 * 1024)
  writeFileSync(largePath, content)

  const { env: wrappedEnv, stats } = createInstrumentedReadEnv(dir)
  const readTool = createReadFileTool(dir)

  // Offset inside head (first 8 KiB) reuses head with zero extra reads.
  stats.scanCalls = 0
  stats.bytesRead = 0
  const inHead = String(
    await readTool.execute(
      { path: largePath, offset: 5, limit: 3 },
      { execution: wrappedEnv as never },
    ),
  )
  expect(stats.scanCalls).toBe(0)
  expect(stats.bytesRead).toBe(8192)
  expect(inHead).toContain('line-00005:')
  expect(inHead).toContain('line-00007:')
  expect(inHead).not.toContain('line-00004:')
  expect(inHead).not.toContain('line-00008:')
  expect(inHead).toContain('offset=8')

  // Offset beyond head reads only the chunks needed to reach offset + limit, far less than EOF.
  stats.scanCalls = 0
  stats.bytesRead = 0
  const midPage = String(
    await readTool.execute(
      { path: largePath, offset: 300, limit: 5 },
      { execution: wrappedEnv as never },
    ),
  )
  expect(stats.scanCalls).toBe(0)
  expect(stats.bytesRead).toBeLessThan(128 * 1024)
  expect(midPage).toContain('line-00300:')
  expect(midPage).toContain('line-00304:')
  expect(midPage).not.toContain('line-00299:')
  expect(midPage).not.toContain('line-00305:')
  expect(midPage).toContain('offset=305')

  // Out-of-range offset still throws the exact error.
  await expect(
    readTool.execute(
      { path: largePath, offset: lineCount + 2, limit: 5 },
      { execution: wrappedEnv as never },
    ),
  ).rejects.toThrow('offset/column is past the end of the file')

  // CRLF and multi-byte UTF-8 lines preserve exact boundaries and trailing empty line semantics.
  const crlfPath = join(dir, 'crlf-utf8.txt')
  writeFileSync(crlfPath, 'alpha\r\n你好🚀\r\ngamma\r\n')
  const crlfPage = String(
    await readTool.execute(
      { path: crlfPath, offset: 2, limit: 1 },
      { execution: wrappedEnv as never },
    ),
  )
  expect(crlfPage.startsWith('你好🚀\r\n')).toBe(true)
  expect(crlfPage).toContain('offset=3')
  expect(
    await readTool.execute(
      { path: crlfPath, offset: 4, limit: 5 },
      { execution: wrappedEnv as never },
    ),
  ).toBe('')
  await expect(
    readTool.execute(
      { path: crlfPath, offset: 5, limit: 5 },
      { execution: wrappedEnv as never },
    ),
  ).rejects.toThrow('offset/column is past the end of the file')
})
