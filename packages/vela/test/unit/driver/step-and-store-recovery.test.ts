import { afterAll, expect, test } from 'bun:test'
import {
  linkSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { APICallError, type LanguageModelV4 } from '@ai-sdk/provider'
import { z } from 'zod'
import { openDatabase } from '../../../src/db/sqlite.ts'
import { persistAssistantStepTx } from '../../../src/driver/driver-step.ts'
import { createLocalExecutionEnv } from '../../../src/driver/execution/local.ts'
import type { ModelMessage } from '../../../src/driver/messages.ts'
import { queryBranchRows } from '../../../src/driver/session/db-store.ts'
import { exportSavedSession } from '../../../src/driver/session/export.ts'
import { SessionStore } from '../../../src/driver/session/index.ts'
import { ToolRegistry } from '../../../src/driver/tools/registry.ts'
import { TokenTracker } from '../../../src/driver/usage/tracker.ts'
import { VelaDriver } from '../../../src/driver/vela-driver.ts'
import { createFauxModel, fauxText } from '../../../src/testing/core/faux.ts'

const workDir = mkdtempSync(join(tmpdir(), 'vela-s2-fix-unit-'))

afterAll(() => rmSync(workDir, { recursive: true, force: true }))

test('VelaDriver: hosted store.idOf preserved, waiting_human guard throws loudly, draining ends interrupted, and dead-owner reclaims interrupted', async () => {
  const db = openDatabase({ path: ':memory:' })
  try {
    const store = new SessionStore('drv-1', db)
    const registry = new ToolRegistry(join(workDir, 'drv-spill'))
    store.appendMessage({ role: 'user', content: 'start' })
    const now = new Date().toISOString()
    db.run(
      "INSERT INTO runs (id, session_id, driver, trigger, status, started_at, updated_at) VALUES ('r-h', 'drv-1', 'vela', 'user', 'running', ?, ?)",
      now,
      now,
    )
    const { hostedMessages } = persistAssistantStepTx({
      db,
      store,
      registry,
      sessionId: 'drv-1',
      runId: 'r-h',
      producer: 'mock/m',
      assistant: {
        role: 'assistant',
        content: [
          {
            type: 'tool_call',
            toolCallId: 'w1',
            toolName: 'web_search',
            input: { q: 'vela' },
            providerExecuted: true,
          },
        ],
      },
      responseMessages: [
        {
          role: 'tool',
          content: [
            {
              type: 'tool_result',
              toolCallId: 'w1',
              toolName: 'web_search',
              providerExecuted: true,
              output: { type: 'text', value: 'result' },
            },
          ],
        },
      ],
      clientCalls: [],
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
    expect(hostedMessages).toHaveLength(1)
    expect(store.idOf(hostedMessages[0]!)).toBeDefined()

    // !allowWaitingHuman refuses waiting_human
    const sWait = new SessionStore('drv-wait', db)
    sWait.ensureSessionRow()
    db.run("UPDATE sessions SET state = 'waiting_human' WHERE id = 'drv-wait'")
    const drvWait = new VelaDriver({
      sessionId: 'drv-wait',
      db,
      store: sWait,
      registry,
      tracker: new TokenTracker(),
    })
    await expect(
      drvWait.run({
        model: createFauxModel({ responses: [fauxText('hi')] }),
        systemPrompt: '',
        messages: [],
        allowWaitingHuman: false,
      }),
    ).rejects.toThrow("state is 'waiting_human'")

    // Dead owner reclaim marks old run as interrupted
    const sDead = new SessionStore('drv-dead', db)
    sDead.appendMessage({ role: 'user', content: 'old' })
    db.run(
      "INSERT INTO runs (id, session_id, owner_token, driver, trigger, status, started_at, updated_at) VALUES ('r-dead', 'drv-dead', 'dead:99999999:uuid', 'vela', 'user', 'running', ?, ?)",
      now,
      now,
    )
    const drvDead = new VelaDriver({
      sessionId: 'drv-dead',
      db,
      store: sDead,
      registry,
      tracker: new TokenTracker(),
    })
    await drvDead.run({
      model: createFauxModel({ responses: [fauxText('recovered')] }),
      systemPrompt: '',
      messages: [{ role: 'user', content: 'old' }],
    })
    expect(
      db.get<{ status: string }>("SELECT status FROM runs WHERE id = 'r-dead'")
        ?.status,
    ).toBe('interrupted')
  } finally {
    db.close()
  }
})

test('driver-step: aborted partial stream excluded, overflow/retry work with attached hosted tool, and failed overflow compaction emits single turn_end', async () => {
  // 1) Aborted mid-stream partial text is excluded from active context while started hosted search converts to portable text
  const abortStreamModel: LanguageModelV4 = {
    specificationVersion: 'v4',
    provider: 'mock',
    modelId: 'm',
    supportedUrls: {},
    doGenerate: async () => {
      throw new Error('unused')
    },
    doStream: async () =>
      ({
        stream: new ReadableStream({
          start(controller) {
            controller.enqueue({ type: 'text-start', id: 't-partial' })
            controller.enqueue({
              type: 'text-delta',
              id: 't-partial',
              delta: 'halfway text',
            })
            controller.enqueue({
              type: 'error',
              error: new Error('stream cut mid-flight'),
            })
            controller.close()
          },
        }),
      }) as never,
  }
  const hostedAbortStreamModel: LanguageModelV4 = {
    specificationVersion: 'v4',
    provider: 'mock',
    modelId: 'm',
    supportedUrls: {},
    doGenerate: async () => {
      throw new Error('unused')
    },
    doStream: async () =>
      ({
        stream: new ReadableStream({
          start(controller) {
            controller.enqueue({
              type: 'tool-call',
              toolCallId: 'ws-abort',
              toolName: 'web_search',
              input: '{}',
              providerExecuted: true,
            })
            controller.enqueue({
              type: 'error',
              error: new Error('hosted cut mid-flight'),
            })
            controller.close()
          },
        }),
      }) as never,
  }
  // 2) Failed overflow compaction emits a single turn_end and does not retry
  let calls = 0
  let compactCalls = 0
  const overflowFailModel: LanguageModelV4 = {
    specificationVersion: 'v4',
    provider: 'mock',
    modelId: 'm',
    supportedUrls: {},
    doGenerate: async () => {
      throw new Error('unused')
    },
    doStream: async () => {
      calls++
      throw Object.assign(new Error('model_context_window_exceeded'), {
        responseBody: JSON.stringify({
          error: { code: 'context_length_exceeded' },
        }),
      })
    },
  }
  const db = openDatabase({ path: ':memory:' })
  try {
    const abortStore = new SessionStore('drv-abort-hosted', db)
    const abortMsgs: ModelMessage[] = [{ role: 'user', content: 'hi' }]
    abortStore.appendMessage(abortMsgs[0]!)
    const abortDriver = new VelaDriver({
      sessionId: 'drv-abort-hosted',
      db,
      store: abortStore,
      registry: new ToolRegistry(join(workDir, 'abort-spill')),
      tracker: new TokenTracker(),
    })
    await expect(
      abortDriver.run({
        model: abortStreamModel,
        systemPrompt: '',
        messages: abortMsgs,
        limits: { maxRetries: 0, retryBaseMs: 0 },
      }),
    ).rejects.toThrow('stream cut mid-flight')
    expect(abortStore.buildContext().messages).toHaveLength(1)

    const hostedAbortStore = new SessionStore('drv-abort-hosted-search', db)
    const hostedAbortMsgs: ModelMessage[] = [{ role: 'user', content: 'hi' }]
    hostedAbortStore.appendMessage(hostedAbortMsgs[0]!)
    await expect(
      new VelaDriver({
        sessionId: 'drv-abort-hosted-search',
        db,
        store: hostedAbortStore,
        registry: new ToolRegistry(join(workDir, 'abort-hosted-spill')),
        tracker: new TokenTracker(),
      }).run({
        model: hostedAbortStreamModel,
        systemPrompt: '',
        messages: hostedAbortMsgs,
        limits: { maxRetries: 0, retryBaseMs: 0 },
      }),
    ).rejects.toThrow('hosted cut mid-flight')
    const hostedCtx = hostedAbortStore.buildContext().messages
    expect(hostedCtx).toHaveLength(2)
    expect(JSON.stringify(hostedCtx[1])).toContain('Provider search:')
    expect(JSON.stringify(hostedCtx[1])).not.toContain('tool_call')

    const store = new SessionStore('drv-ovf', db)
    const tracker = new TokenTracker()
    const turnEnds: unknown[] = []
    const driver = new VelaDriver({
      sessionId: 'drv-ovf',
      db,
      store,
      registry: new ToolRegistry(join(workDir, 'ovf-spill')),
      tracker,
      onEvent: (e) => {
        if (e.type === 'turn_end') turnEnds.push(e)
      },
    })
    const initialMessages: ModelMessage[] = [{ role: 'user', content: 'hello' }]
    store.appendMessage(initialMessages[0]!)
    await expect(
      driver.run({
        model: overflowFailModel,
        systemPrompt: '',
        messages: initialMessages,
        limits: { retryBaseMs: 0 },
        compactOnOverflow: async () => {
          compactCalls++
          throw new Error('compact exploded')
        },
      }),
    ).rejects.toThrow('compact exploded')
    expect(compactCalls).toBe(1)
    expect(calls).toBe(1)
    expect(turnEnds).toHaveLength(1)

    // Overflow with idle hosted tool recovers when compactOnOverflow succeeds
    let callsOk = 0
    const modelOk = {
      specificationVersion: 'v4',
      provider: 'mock',
      modelId: 'm',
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
      doStream: async () => {
        callsOk++
        if (callsOk === 1) {
          throw new APICallError({
            message: 'model_context_window_exceeded',
            url: 'https://example.invalid/v1/responses',
            requestBodyValues: {},
            statusCode: 400,
            responseBody: JSON.stringify({
              error: { code: 'context_length_exceeded' },
            }),
          })
        }
        return {
          stream: new ReadableStream({
            start(controller) {
              controller.enqueue({ type: 'text-start', id: 't1' })
              controller.enqueue({
                type: 'text-delta',
                id: 't1',
                delta: 'recovered-after-compact',
              })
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
    const storeOk = new SessionStore('drv-ovf-ok', db)
    const ovfMsgs: ModelMessage[] = [{ role: 'user', content: 'retry me' }]
    storeOk.appendMessage(ovfMsgs[0]!)
    let compacted = 0
    const hostedReg = new ToolRegistry(join(workDir, 'ovf-ok-spill'))
    hostedReg.register({
      name: 'web_search',
      description: 'hosted search',
      hostedOnly: true,
      inputSchema: z.object({ query: z.string() }),
      execute: async () => 'unused',
    })
    const driverOk = new VelaDriver({
      sessionId: 'drv-ovf-ok',
      db,
      store: storeOk,
      registry: hostedReg,
      tracker: new TokenTracker(),
    })
    const okRes = await driverOk.run({
      model: modelOk,
      systemPrompt: '',
      messages: ovfMsgs,
      limits: { maxRetries: 1, retryBaseMs: 0 },
      compactOnOverflow: async () => {
        compacted++
      },
    })
    expect(okRes.reason).toBe('done')
    expect(compacted).toBe(1)
    expect(callsOk).toBe(2)
  } finally {
    db.close()
  }
})

test('SessionStore, seedFrom, cycle CTE guard, and createVela cleanup on init failure', async () => {
  const db = openDatabase({ path: ':memory:' })
  try {
    // 1) flush() persists buffered custom entries on unstarted session
    const s = new SessionStore('buf-1', db)
    s.appendCustom('pending-note', { k: 1 })
    expect(
      db.get('SELECT id FROM sessions WHERE id = ?', 'buf-1'),
    ).toBeUndefined()
    await s.flush()
    expect(
      db.get('SELECT id FROM sessions WHERE id = ?', 'buf-1'),
    ).toBeDefined()
    expect(
      db.all('SELECT kind FROM vela_messages WHERE session_id = ?', 'buf-1'),
    ).toEqual([{ kind: 'custom' }])

    // 2) syncDiscoveredToolsInTx does not mutate memory when DB throws
    s.syncDiscoveredToolsInTx(['tool_ok'])
    expect(s.loadedTools()).toEqual(['tool_ok'])
    expect(() =>
      s.runInTransaction(() => {
        s.syncDiscoveredToolsInTx(['tool_rolled_back'])
        throw new Error('tx-abort')
      }),
    ).toThrow('tx-abort')
    expect(s.loadedTools()).toEqual(['tool_ok'])

    // 3) queryBranchRows handles cyclic parent_id without infinite recursion
    const cyc = new SessionStore('cyc-1', db)
    cyc.ensureSessionRow()
    const now = new Date().toISOString()
    db.run('PRAGMA foreign_keys = OFF')
    db.run(
      `INSERT INTO vela_messages (session_id, id, parent_id, seq, kind, role, content_json, include_in_context, created_at)
       VALUES ('cyc-1', 'm1', 'm2', 1, 'message', 'user', '"a"', 1, ?),
              ('cyc-1', 'm2', 'm1', 2, 'message', 'assistant', '"b"', 1, ?)`,
      now,
      now,
    )
    db.run('PRAGMA foreign_keys = ON')
    const branchRows = queryBranchRows(db, 'cyc-1', 'm2')
    expect(branchRows.map((r) => r.id)).toEqual(['m1', 'm2'])

    // 4) buildContext() returns latestAssistantUsage and seedFrom preserves usage & rewrites JSON paths
    const parentUploadDir = join(workDir, 'parent-uploads')
    const childUploadDir = join(workDir, 'child-uploads')
    const envDir = join(workDir, 'seed-env')
    mkdirSync(parentUploadDir, { recursive: true })
    mkdirSync(envDir, { recursive: true })
    const parentFile = join(envDir, 'upload.txt')
    writeFileSync(parentFile, 'uploaded content')

    const parentStore = new SessionStore('seed-parent', db, {
      blobsDir: parentUploadDir,
    })
    const wrapEnv = (id: string, sub: string) => {
      const base = createLocalExecutionEnv({ cwd: envDir })
      return new Proxy(base, {
        get(target, prop) {
          if (prop === 'id') return id
          if (prop === 'absolutePath') {
            return (p: string, sig?: AbortSignal) =>
              p.startsWith('~/')
                ? base.absolutePath(join(envDir, sub, p.slice(2)), sig)
                : base.absolutePath(p, sig)
          }
          const val = Reflect.get(target, prop, target)
          return typeof val === 'function' ? val.bind(target) : val
        },
      })
    }
    const remoteLikeEnv = wrapEnv('docker:test', 'home-parent')
    const materializedPath = await parentStore.materializeUpload(
      remoteLikeEnv,
      { name: 'upload.txt', hostPath: parentFile },
    )
    parentStore.appendMessage({
      role: 'user',
      content: `check [file: upload.txt, saved at ${materializedPath}]`,
    })
    parentStore.appendMessage(
      {
        role: 'assistant',
        content: [
          {
            type: 'tool_call',
            toolCallId: 'tc-u',
            toolName: 'read',
            input: { path: materializedPath },
          },
        ],
      },
      { inputTokens: 120, outputTokens: 30 },
    )
    parentStore.appendMessage({
      role: 'tool',
      content: [
        {
          type: 'tool_result',
          toolCallId: 'tc-u',
          toolName: 'read',
          output: { type: 'json', value: { resolved: materializedPath } },
        },
      ],
    })
    expect(parentStore.buildContext().latestAssistantUsage?.inputTokens).toBe(
      120,
    )

    const childStore = new SessionStore('seed-child', db, {
      blobsDir: childUploadDir,
    })
    const childEnv = wrapEnv('docker:child', 'home-child')
    await childStore.seedFrom(
      parentStore.getBranch(),
      { id: parentStore.id, store: parentStore },
      async () => childEnv,
    )
    const childContext = childStore.buildContext()
    expect(childContext.latestAssistantUsage?.inputTokens).toBe(120)
    const serializedChild = JSON.stringify(childContext.messages)
    expect(serializedChild).not.toContain(materializedPath)
  } finally {
    db.close()
  }

  // Only this test's runtimes allocate in its temporary directory.
  const badAgentDir = mkdtempSync(join(workDir, 'bad-agent-'))
  writeFileSync(join(badAgentDir, 'config.json'), '{ malformed')
  const scratch = mkdtempSync(join(workDir, 'runtime-temp-'))
  const result = Bun.spawnSync(
    [
      process.execPath,
      '--eval',
      `
      import { throws } from 'node:assert/strict'
      import { readdirSync } from 'node:fs'
      import { tmpdir } from 'node:os'
      import { createRuntime } from ${JSON.stringify(new URL('../../../src/runtime-sdk.ts', import.meta.url).href)}
      throws(() => createRuntime({ agentDir: process.argv[1], ephemeralSessions: true }))
      const runtime = createRuntime({
        ephemeral: true,
        mcp: false,
        extensions: [() => { throw Error('ext-boom') }],
      })
      try {
        await runtime.ready()
        const transient = readdirSync(tmpdir()).filter((name) => name.startsWith('vela-'))
        if (!transient.length) throw Error('Expected runtime to allocate a transient directory')
        console.log((await runtime.extensionErrors()).join(' '))
      } finally {
        await runtime.dispose()
      }
    `,
      badAgentDir,
    ],
    {
      env: { ...process.env, TMPDIR: scratch, TMP: scratch, TEMP: scratch },
    },
  )
  expect(result.exitCode, result.stderr.toString()).toBe(0)
  expect(result.stdout.toString()).toContain('ext-boom')
  expect(
    readdirSync(scratch).filter((name) => name.startsWith('vela-')),
  ).toEqual([])
})

test('Round 1 Codex P1/P2 fixes: crash waiting_human preservation, flush rollback, hosted raw overflow, auto_retry_end, export guard', async () => {
  // 1) Crash recovery: ordinary prompt() hitting an unresolved prior-run approval leaves sessions.state = waiting_human
  const db = openDatabase({ path: ':memory:' })
  try {
    const crashStore = new SessionStore('crash-wh', db)
    crashStore.appendMessage({ role: 'user', content: 'run approved tool' })
    const asstMsg: ModelMessage = {
      role: 'assistant',
      content: [
        { type: 'tool_call', toolCallId: 'c1', toolName: 'risky', input: {} },
      ],
    }
    const asstEntry = crashStore.appendMessage(asstMsg)
    const now = new Date().toISOString()
    db.run(
      "INSERT INTO runs (id, session_id, driver, trigger, status, started_at, updated_at) VALUES ('old-run', 'crash-wh', 'vela', 'user', 'running', ?, ?)",
      now,
      now,
    )
    db.run(
      `INSERT INTO vela_tool_calls (id, session_id, run_id, assistant_message_id, tool_call_id, call_index, tool_name, input_json, execution_mode, replay, status, attempt, created_at, updated_at)
       VALUES ('row-wh', 'crash-wh', 'old-run', ?, 'c1', 0, 'risky', '{}', 'sequential', 'none', 'awaiting_approval', 0, ?, ?)`,
      asstEntry.id,
      now,
      now,
    )
    db.run(
      `INSERT INTO approvals (id, session_id, run_id, tool_call_row_id, tool_call_id, tool_name, summary, status, created_at)
       VALUES ('appr-wh', 'crash-wh', 'old-run', 'row-wh', 'c1', 'risky', 'need ok', 'pending', ?)`,
      now,
    )
    const reg = new ToolRegistry(join(workDir, 'crash-wh-spill'))
    reg.register({
      name: 'risky',
      description: 'risky',
      inputSchema: z.object({}),
      execute: async () => 'ok',
    })
    const drv = new VelaDriver({
      sessionId: 'crash-wh',
      db,
      store: crashStore,
      registry: reg,
      tracker: new TokenTracker(),
    })
    await expect(
      drv.run({
        model: createFauxModel({ responses: [fauxText('unused')] }),
        systemPrompt: '',
        messages: crashStore.buildContext().messages,
        recoverPending: true,
        allowWaitingHuman: false,
      }),
    ).rejects.toThrow('awaiting human approval')
    const sess = db.get<{ state: string; waiting_reason: string | null }>(
      'SELECT state, waiting_reason FROM sessions WHERE id = ?',
      'crash-wh',
    )
    expect(sess).toEqual({ state: 'waiting_human', waiting_reason: 'approval' })
    expect(
      db.all<{ status: string }>(
        "SELECT status FROM runs WHERE session_id = 'crash-wh' AND id != 'old-run'",
      ),
    ).toEqual([{ status: 'failed' }])

    // 2) SessionStore.flush() rolls back in-memory started/checked on DB error so retry persists
    const txFail = new SessionStore('flush-rb', db)
    txFail.appendCustom('note', { a: 1 })
    db.exec(`
      CREATE TRIGGER fail_msg_once BEFORE INSERT ON vela_messages
      WHEN NEW.session_id = 'flush-rb'
      BEGIN
        SELECT RAISE(ABORT, 'disk-io-fail');
      END;
    `)
    await expect(txFail.flush()).rejects.toThrow('disk-io-fail')
    expect(
      db.get('SELECT id FROM sessions WHERE id = ?', 'flush-rb'),
    ).toBeUndefined()
    db.exec('DROP TRIGGER fail_msg_once')
    await txFail.flush()
    expect(
      db.all<{ kind: string }>(
        'SELECT kind FROM vela_messages WHERE session_id = ?',
        'flush-rb',
      ),
    ).toEqual([{ kind: 'custom' }])

    // 3) Raw model_context_window_exceeded after hosted tool started does NOT compact/retry;
    //    transient retry ending in raw overflow emits auto_retry_end(false)
    let hostedRawCalls = 0
    const hostedRawModel = {
      specificationVersion: 'v4',
      provider: 'mock',
      modelId: 'm-hosted-raw',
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
      doStream: async () => {
        hostedRawCalls++
        return {
          stream: new ReadableStream({
            start(controller) {
              controller.enqueue({
                type: 'tool-call',
                toolCallId: 'ws-1',
                toolName: 'web_search',
                input: '{}',
                providerExecuted: true,
              })
              controller.enqueue({
                type: 'tool-result',
                toolCallId: 'ws-1',
                toolName: 'web_search',
                result: { ok: true },
              })
              controller.enqueue({
                type: 'finish',
                finishReason: {
                  unified: 'other',
                  raw: 'model_context_window_exceeded',
                },
                usage: { inputTokens: 10, outputTokens: 5 },
              })
              controller.close()
            },
          }),
        } as never
      },
    } as unknown as LanguageModelV4
    let hostedCompactCount = 0
    const hostedRawStore = new SessionStore('drv-hosted-raw', db)
    const hostedRawMsgs: ModelMessage[] = [{ role: 'user', content: 'search' }]
    hostedRawStore.appendMessage(hostedRawMsgs[0]!)
    const hostedRawReg = new ToolRegistry(join(workDir, 'hosted-raw-spill'))
    hostedRawReg.register({
      name: 'web_search',
      description: 'hosted search',
      hostedOnly: true,
      inputSchema: z.object({ query: z.string() }),
      execute: async () => 'unused',
    })
    await expect(
      new VelaDriver({
        sessionId: 'drv-hosted-raw',
        db,
        store: hostedRawStore,
        registry: hostedRawReg,
        tracker: new TokenTracker(),
      }).run({
        model: hostedRawModel,
        systemPrompt: '',
        messages: hostedRawMsgs,
        compactOnOverflow: async () => {
          hostedCompactCount++
        },
      }),
    ).rejects.toThrow('model_context_window_exceeded')
    expect(hostedCompactCount).toBe(0)
    expect(hostedRawCalls).toBe(1)

    let retryThenRawCalls = 0
    const retryRawEvents: string[] = []
    const retryRawEnds: Array<{ success: boolean; attempt: number }> = []
    const retryThenRawModel = {
      specificationVersion: 'v4',
      provider: 'mock',
      modelId: 'm-retry-raw',
      supportedUrls: {},
      doGenerate: async () => {
        throw new Error('unused')
      },
      doStream: async () => {
        retryThenRawCalls++
        if (retryThenRawCalls === 1) throw new Error('ECONNRESET')
        return {
          stream: new ReadableStream({
            start(controller) {
              controller.enqueue({
                type: 'finish',
                finishReason: {
                  unified: 'other',
                  raw: 'model_context_window_exceeded',
                },
                usage: { inputTokens: 10, outputTokens: 1 },
              })
              controller.close()
            },
          }),
        } as never
      },
    } as unknown as LanguageModelV4
    const retryRawStore = new SessionStore('drv-retry-raw', db)
    const retryRawMsgs: ModelMessage[] = [{ role: 'user', content: 'hi' }]
    retryRawStore.appendMessage(retryRawMsgs[0]!)
    await expect(
      new VelaDriver({
        sessionId: 'drv-retry-raw',
        db,
        store: retryRawStore,
        registry: new ToolRegistry(join(workDir, 'retry-raw-spill')),
        tracker: new TokenTracker(),
        onEvent: (e) => {
          retryRawEvents.push(e.type)
          if (e.type === 'auto_retry_end') {
            retryRawEnds.push({ success: e.success, attempt: e.attempt })
          }
        },
      }).run({
        model: retryThenRawModel,
        systemPrompt: '',
        messages: retryRawMsgs,
        limits: { maxRetries: 1, retryBaseMs: 0 },
      }),
    ).rejects.toThrow('model_context_window_exceeded')
    expect(retryRawEnds).toEqual([{ success: false, attempt: 1 }])
    expect(retryRawEvents).toContain('auto_retry_start')

    // 4) Waiting human `turn_end` carries completed earlier sequential toolResults
    const stepWhStore = new SessionStore('step-wh-res', db)
    const whMsgs: ModelMessage[] = [{ role: 'user', content: 'two steps' }]
    stepWhStore.appendMessage(whMsgs[0]!)
    const whReg = new ToolRegistry(join(workDir, 'step-wh-spill'))
    whReg.register({
      name: 'fast_ok',
      description: 'succeeds first',
      executionMode: 'sequential',
      inputSchema: z.object({}),
      execute: async () => 'fast-output',
    })
    whReg.register({
      name: 'need_ok',
      description: 'waits approval',
      executionMode: 'sequential',
      inputSchema: z.object({}),
      execute: async () => 'approved-output',
    })
    whReg.setInterception({
      before: async (toolName, input) =>
        toolName === 'need_ok'
          ? { block: false, input, approval: { summary: 'confirm' } }
          : { block: false, input },
    })
    let whTurnEnd: { toolResults: unknown[] } | undefined
    const whRes = await new VelaDriver({
      sessionId: 'step-wh-res',
      db,
      store: stepWhStore,
      registry: whReg,
      tracker: new TokenTracker(),
      onEvent: (e) => {
        if (e.type === 'turn_end') whTurnEnd = { toolResults: e.toolResults }
      },
    }).run({
      model: createFauxModel({
        responses: [
          {
            toolCalls: [
              { name: 'fast_ok', input: {}, id: 'tc-fast' },
              { name: 'need_ok', input: {}, id: 'tc-need' },
            ],
          },
        ],
      }),
      systemPrompt: '',
      messages: whMsgs,
    })
    expect(whRes.reason).toBe('waiting_human')
    expect(whTurnEnd?.toolResults).toHaveLength(1)
  } finally {
    db.close()
  }

  // 5) exportSavedSession refuses overwriting vela.db, -wal, -shm, or a symlink alias
  const exportDir = join(workDir, 'export-guard')
  mkdirSync(exportDir, { recursive: true })
  const guardDbPath = join(exportDir, 'vela.db')
  const guardDb = openDatabase({ path: guardDbPath })
  try {
    const s = new SessionStore('exp-guard', guardDb)
    s.appendMessage({ role: 'user', content: 'hello' })
  } finally {
    guardDb.close()
  }
  const dbAlias = join(exportDir, 'db-alias.html')
  symlinkSync(guardDbPath, dbAlias)
  const dbHardlink = join(exportDir, 'db-hardlink.html')
  linkSync(guardDbPath, dbHardlink)
  for (const dangerous of [
    guardDbPath,
    `${guardDbPath}-wal`,
    `${guardDbPath}-shm`,
    dbAlias,
    dbHardlink,
  ]) {
    await expect(
      exportSavedSession({
        dataDir: exportDir,
        sessionId: 'exp-guard',
        outputPath: dangerous,
        baseCwd: exportDir,
      }),
    ).rejects.toThrow('Refusing to overwrite database file')
  }
})
