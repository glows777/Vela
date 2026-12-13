import { expect, test } from 'bun:test'
import { execFileSync, spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createRuntime } from '@glows777/vela'
import { createFauxModel, fauxText } from '@glows777/vela/testing'
import { openDatabase } from '../../packages/vela/src/db/sqlite.ts'
import { branchMetadata } from '../../packages/vela/src/driver/external/branch-metadata.ts'
import { nativeDecisions } from '../../packages/vela/src/driver/external/decisions.ts'
import { openPi } from '../../packages/vela/src/driver/external/pi.ts'
import { verifyPiFile } from '../../packages/vela/src/driver/external/pi-file.ts'
import { piDialog } from '../../packages/vela/src/driver/external/questions.ts'
import { resolveRuntimeApproval } from '../../packages/vela/src/runtime/approvals.ts'
import { RuntimeEventBus } from '../../packages/vela/src/runtime/event-bus.ts'
import {
  answerQuestion,
  externalQuestion,
  questionInput,
} from '../../packages/vela/src/runtime/external-question.ts'
import { reconcileProjectDefaultsInDb } from '../../packages/vela/src/runtime/project-reconcile.ts'
import { VelaRuntimeEngine } from '../../packages/vela/src/runtime/runtime.ts'

function writeDriverHarness(dir: string) {
  const script = join(dir, 'driver-harness.mjs')
  writeFileSync(
    script,
    `import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { basename, join } from 'node:path'
import { createInterface } from 'node:readline'

const [driver, log, ...args] = process.argv.slice(2)
const pi = driver === 'pi'
const emit = (v) => process.stdout.write(JSON.stringify(v) + '\\n')
const rec = (d) => appendFileSync(log, JSON.stringify({ pid: process.pid, ...d }) + '\\n')
const idx = (flag) => args.indexOf(flag)
const piDir = idx('--session-dir') >= 0 ? args[idx('--session-dir') + 1] : process.cwd()
const isForkStart = idx('--fork') >= 0
let identity = idx('--session') >= 0
  ? args[idx('--session') + 1]
  : isForkStart
    ? join(piDir, 'staged-' + process.pid + '.jsonl')
    : pi
      ? join(piDir, 'pi-' + process.pid + '.jsonl')
      : 'acp-' + process.pid
if (pi && !existsSync(identity)) {
  mkdirSync(piDir, { recursive: true })
  writeFileSync(identity, JSON.stringify({ type: 'session', version: 3, id: basename(identity), cwd: process.cwd() }) + '\\n')
}
let options = [
  { category: 'model', id: 'm', name: 'model', type: 'select', currentValue: 'good', options: [{ name: 'good', value: 'good' }, { name: 'better', value: 'better' }] },
  { category: 'thought_level', id: 't', name: 'thought_level', type: 'select', currentValue: 'low', options: [{ name: 'low', value: 'low' }, { name: 'high', value: 'high' }] },
  { category: 'mode', id: 'md', name: 'mode', type: 'select', currentValue: 'default', options: [{ name: 'default', value: 'default' }, { name: 'plan', value: 'plan' }] },
]
let currentModel = 'good'
let forkN = 0
const entriesPath = (file) => file + '.entries'
if (isForkStart && existsSync(entriesPath(args[idx('--fork') + 1]))) {
  writeFileSync(entriesPath(identity), readFileSync(entriesPath(args[idx('--fork') + 1]), 'utf8'))
}
const readEntries = () => existsSync(entriesPath(identity)) ? JSON.parse(readFileSync(entriesPath(identity), 'utf8')) : []
const writeEntries = (list) => writeFileSync(entriesPath(identity), JSON.stringify(list))
let parkedReq
rec({ launch: true, driver, args, identity, cwd: process.cwd() })
for await (const line of createInterface({ input: process.stdin })) {
  const req = JSON.parse(line)
  const method = req.method ?? req.type
  rec({ method, id: req.id, params: req.params ?? req })
  if (parkedReq && req.id === 'perm-1' && req.result) {
    emit({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: identity, update: { sessionUpdate: 'agent_message_chunk', messageId: 'acp-a1', content: { type: 'text', text: 'after approval' } } } })
    emit({ jsonrpc: '2.0', id: parkedReq.id, result: { stopReason: 'end_turn', usage: { inputTokens: 2, outputTokens: 2, totalTokens: 4 } } })
    parkedReq = undefined
    continue
  }
  if (method === 'get_state') {
    emit({ type: 'response', id: req.id, command: 'get_state', success: true, data: { sessionFile: identity, model: { provider: 'openai', id: currentModel } } })
  } else if (method === 'get_session_stats') {
    emit({ type: 'response', id: req.id, command: 'get_session_stats', success: true, data: { sessionFile: identity, tokens: { input: 2, output: 2, cacheRead: 0, cacheWrite: 0 }, cost: 0.01 } })
  } else if (method === 'get_fork_messages') {
    emit({ type: 'response', id: req.id, command: 'get_fork_messages', success: true, data: { messages: readEntries() } })
  } else if (method === 'set_model') {
    if (req.modelId === 'bad-model') {
      emit({ type: 'response', id: req.id, command: 'set_model', success: false, error: 'Rejected bad-model' })
    } else {
      currentModel = req.modelId
      emit({ type: 'response', id: req.id, command: 'set_model', success: true, data: {} })
    }
  } else if (method === 'get_available_thinking_levels') {
    emit({ type: 'response', id: req.id, command: 'get_available_thinking_levels', success: true, data: { levels: ['low', 'medium', 'high'] } })
  } else if (method === 'set_thinking_level') {
    emit({ type: 'response', id: req.id, command: 'set_thinking_level', success: true, data: {} })
  } else if (method === 'clone' || method === 'fork') {
    forkN++
    const child = join(piDir, 'child-' + process.pid + '-' + forkN + '.jsonl')
    writeFileSync(child, JSON.stringify({ type: 'session', version: 3, id: 'child-' + forkN, cwd: process.cwd(), parentSession: identity }) + '\\n')
    writeFileSync(entriesPath(child), JSON.stringify(readEntries()))
    identity = child
    emit({ type: 'response', id: req.id, command: method, success: true, data: { text: method === 'fork' ? 'edited' : undefined } })
  } else if (method === 'prompt') {
    const next = readEntries()
    next.push({ entryId: 'u' + (next.length + 1) })
    writeEntries(next)
    emit({ type: 'response', id: req.id, command: 'prompt', success: true, data: { disposition: 'started' } })
    if (String(req.message).includes('hold-turn')) {
      setTimeout(() => rec({ stillRunning: true }), 150)
      setTimeout(() => emit({ type: 'agent_settled', aborted: false }), 250)
    } else {
      emit({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'ok', contentIndex: 0 } })
      emit({ type: 'agent_settled', aborted: false })
    }
  } else if (method === 'initialize') {
    emit({ jsonrpc: '2.0', id: req.id, result: { protocolVersion: 1, agentCapabilities: { sessionCapabilities: { resume: {}, options: {}, fork: {} } }, authMethods: [] } })
  } else if (method === 'session/new' || method === 'session/resume') {
    if (method === 'session/resume') identity = req.params.sessionId
    emit({ jsonrpc: '2.0', id: req.id, result: { ...(method === 'session/new' ? { sessionId: identity } : {}), configOptions: options } })
  } else if (method === 'session/set_config_option') {
    if (req.params.value === 'bad-model') {
      emit({ jsonrpc: '2.0', id: req.id, error: { code: -32602, message: 'Bad model' } })
    } else {
      options = options.map((o) => o.id === req.params.configId ? { ...o, currentValue: req.params.value } : o)
      emit({ jsonrpc: '2.0', id: req.id, result: { configOptions: options } })
    }
  } else if (method === 'session/fork') {
    if (req.params.cursorId === 'cur-bad') {
      emit({ jsonrpc: '2.0', id: req.id, error: { code: -32602, message: 'Invalid cursor' } })
    } else {
      emit({ jsonrpc: '2.0', id: req.id, result: { sessionId: identity + '-fork-' + (++forkN) } })
    }
  } else if (method === 'session/prompt') {
    const promptText = req.params.prompt[0]?.text ?? ''
    emit({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: identity, update: { sessionUpdate: 'user_message_chunk', messageId: 'acp-u1', content: { type: 'text', text: promptText } } } })
    emit({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: identity, update: { sessionUpdate: 'cursor_update', cursorId: 'cur-u1-after', anchor: { type: 'user_message', messageId: 'acp-u1', position: 'after' }, capabilities: { fork: {} } } } })
    emit({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: identity, update: { sessionUpdate: 'cursor_update', cursorId: 'cur-bad', anchor: { type: 'user_message', messageId: 'acp-u1', position: 'before' }, capabilities: { fork: {} } } } })
    if (promptText.includes('park-decision')) {
      parkedReq = req
      emit({ jsonrpc: '2.0', id: 'perm-1', method: 'session/request_permission', params: { sessionId: identity, toolCall: { toolCallId: 'c1', title: 'Approve?' }, options: [{ optionId: 'once', name: 'Once', kind: 'allow_once' }] } })
    } else {
      emit({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: identity, update: { sessionUpdate: 'agent_message_chunk', messageId: 'acp-a1', content: { type: 'text', text: 'acp reply' } } } })
      emit({ jsonrpc: '2.0', id: req.id, result: { stopReason: 'end_turn', usage: { inputTokens: 2, outputTokens: 2, totalTokens: 4 } } })
    }
  }
}
`,
  )
  return script
}

test('verifyPiFile handles unflushed children strictly by expectedDir and parent identity', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'vela-pifile-'))
  const other = mkdtempSync(join(tmpdir(), 'vela-pifile-other-'))
  try {
    const cwd = realpathSync(dir)
    const parent = join(dir, 'parent.jsonl')
    writeFileSync(
      parent,
      `${JSON.stringify({ type: 'session', version: 3, id: 'p1', cwd })}\n`,
    )
    await expect(verifyPiFile(parent, parent, cwd)).rejects.toThrow(
      'matches parent',
    )
    const unflushed = join(dir, 'child-unflushed.jsonl')
    await expect(verifyPiFile(parent, unflushed, cwd)).rejects.toThrow(
      'reopenable child',
    )
    await verifyPiFile(parent, unflushed, cwd, {
      allowUnflushed: true,
      expectedDir: dir,
    })
    await expect(
      verifyPiFile(parent, join(other, 'escaped.jsonl'), cwd, {
        allowUnflushed: true,
        expectedDir: dir,
      }),
    ).rejects.toThrow('differs from expected root')
  } finally {
    rmSync(dir, { recursive: true, force: true })
    rmSync(other, { recursive: true, force: true })
  }
})

test.if(Boolean(Bun.which('pi')))(
  'real pi CLI fork before first user entry produces an unflushed path accepted by verifyPiFile and reopenable',
  async () => {
    const dir = mkdtempSync(join(tmpdir(), 'vela-real-pi-'))
    const piBin = Bun.which('pi')!
    const cwd = realpathSync(dir)
    const parent = join(dir, 'parent.jsonl')
    const now = new Date().toISOString()
    writeFileSync(
      parent,
      `${[
        JSON.stringify({
          type: 'session',
          version: 3,
          id: randomUUID(),
          timestamp: now,
          cwd,
        }),
        JSON.stringify({
          type: 'message',
          id: 'u1',
          parentId: null,
          timestamp: now,
          message: {
            role: 'user',
            content: [{ type: 'text', text: 'hello pi' }],
            timestamp: Date.now(),
          },
        }),
      ].join('\n')}\n`,
    )
    const child = spawn(
      piBin,
      ['--mode', 'rpc', '--session-dir', dir, '--session', parent],
      { cwd, stdio: ['pipe', 'pipe', 'pipe'] },
    )
    let childPath: string | undefined
    try {
      const peer = await openPi(child, parent)
      expect(await peer.forkMessages!()).toEqual(['u1'])
      const forked = await peer.branch!('u1', cwd)
      childPath = forked.file
      expect(childPath).toBeTruthy()
      expect(existsSync(childPath!)).toBe(false)
      await verifyPiFile(parent, childPath!, cwd, {
        allowUnflushed: true,
        expectedDir: dir,
      })
    } finally {
      child.kill()
      await new Promise((resolve) => child.once('close', resolve))
    }
    const reopen = spawn(
      piBin,
      ['--mode', 'rpc', '--session-dir', dir, '--session', childPath!],
      { cwd, stdio: ['pipe', 'pipe', 'pipe'] },
    )
    try {
      const reopened = await openPi(reopen, childPath!)
      expect(reopened.id).toBe(childPath!)
    } finally {
      reopen.kill()
      await new Promise((resolve) => reopen.once('close', resolve))
      rmSync(dir, { recursive: true, force: true })
    }
  },
  20_000,
)

test('branchMetadata disambiguates before/after pairs by role and invalidates stale cursors', () => {
  const db = openDatabase({ path: ':memory:' })
  try {
    const sid = 'sess-meta'
    const now = new Date().toISOString()
    db.run(
      'INSERT INTO sessions (id, kind, driver, archived, created_at, updated_at) VALUES (?, ?, ?, 0, ?, ?)',
      sid,
      'chat',
      'claude-code',
      now,
      now,
    )
    db.run(
      "INSERT INTO vela_messages (id, session_id, seq, kind, role, content_json, details_json, created_at) VALUES (?, ?, 1, 'message', ?, ?, ?, ?)",
      'm-user',
      sid,
      'user',
      '[]',
      JSON.stringify({ acpMessageId: 'native-u1' }),
      now,
    )
    db.run(
      "INSERT INTO vela_messages (id, session_id, seq, kind, role, content_json, details_json, created_at) VALUES (?, ?, 2, 'message', ?, ?, ?, ?)",
      'm-asst',
      sid,
      'assistant',
      '[]',
      JSON.stringify({ acpMessageId: 'native-a1' }),
      now,
    )
    db.run(
      'UPDATE sessions SET external_session_id = ? WHERE id = ?',
      'nat-1',
      sid,
    )
    let notifications = 0
    const meta = branchMetadata(db, sid, () => {
      notifications++
    })
    const sendCursor = (
      cursorId: string,
      type: 'user_message' | 'agent_message',
      messageId: string,
      position: 'before' | 'after',
    ) =>
      meta.cursor('nat-1', {
        cursorId,
        anchor: { type, messageId, position },
        capabilities: { fork: true },
      } as never)
    sendCursor('c-u-before', 'user_message', 'native-u1', 'before')
    sendCursor('c-u-after', 'user_message', 'native-u1', 'after')
    sendCursor('c-a-before', 'agent_message', 'native-a1', 'before')
    sendCursor('c-a-after', 'agent_message', 'native-a1', 'after')
    expect(meta.point('m-user')).toEqual({
      piId: null,
      cursor: 'c-u-before',
      position: 'before',
    })
    expect(meta.point('m-asst')).toEqual({
      piId: null,
      cursor: 'c-a-after',
      position: 'after',
    })

    const countBeforeInvalid = notifications
    meta.invalidateCursor('nat-1', 'c-u-before')
    expect(notifications).toBe(countBeforeInvalid + 1)
    expect(meta.point('m-user')).toEqual({
      piId: null,
      cursor: 'c-u-after',
      position: 'after',
    })

    // Same-position ambiguity must still resolve to null
    sendCursor('c-a-after-dup', 'agent_message', 'native-a1', 'after')
    expect(meta.point('m-asst')).toEqual({
      piId: null,
      cursor: null,
      position: null,
    })
  } finally {
    db.close()
  }
})

test('approvals and externalQuestion support trimmed optionId, unique label fallback, safe withdrawn and non-positive timeout', async () => {
  const db = openDatabase({ path: ':memory:' })
  try {
    const now = new Date().toISOString()
    db.run(
      'INSERT INTO sessions (id, kind, archived, created_at, updated_at) VALUES (?, ?, 0, ?, ?)',
      's1',
      'chat',
      now,
      now,
    )
    db.run(
      'INSERT INTO runs (id, session_id, trigger, status, started_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)',
      'r1',
      's1',
      'user',
      'waiting_human',
      now,
      now,
    )
    const q = {
      kind: 'select' as const,
      request: 'Pick weekday',
      fields: [
        {
          key: 'weekday',
          question: 'Pick weekday',
          type: 'string' as const,
          required: true,
          options: [
            { id: 'mon', label: 'Monday' },
            { id: 'fri', label: 'Friday' },
          ],
        },
      ],
      index: 0,
      group: 'g1',
      answers: {},
    }
    const input = questionInput(q)
    db.run(
      'INSERT INTO approvals (id, session_id, run_id, tool_name, summary, input_json, status, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      'a1',
      's1',
      'r1',
      'wait_for_input',
      'Pick weekday',
      JSON.stringify(input),
      'pending',
      now,
    )
    const parsed = externalQuestion(input)!
    expect(answerQuestion(parsed, 'approved', undefined, 'Friday')).toEqual({
      response: {
        value: 'fri',
      },
    })

    const { approval: resolved } = resolveRuntimeApproval(
      db,
      new RuntimeEventBus(db),
      {
        approvalId: 'a1',
        decision: 'approved',
        optionId: ' fri ',
      },
    )
    expect(resolved.status).toBe('approved')
    expect(resolved.decisionReason).toBe('Friday')
  } finally {
    db.close()
  }

  // piDialog ignores non-positive/NaN timeouts instead of throwing RangeError
  for (const timeout of [0, -5, Number.NaN]) {
    const out = await piDialog(
      { method: 'confirm', title: 'Proceed?', timeout },
      async () => ({ action: 'allow', field: 'confirm', value: 'true' }),
    )
    expect(out).toEqual({ action: 'allow', field: 'confirm', value: 'true' })
  }

  // nativeDecisions withdrawn ignores concurrent resolution
  const dir = mkdtempSync(join(tmpdir(), 'vela-decisions-withdrawn-'))
  try {
    const engine = new VelaRuntimeEngine({
      db: openDatabase({ path: ':memory:' }),
      agentDir: dir,
    })
    const sid = engine.sessions.create({ kind: 'chat' }).id
    const now2 = new Date().toISOString()
    engine.db.run(
      'INSERT INTO runs (id, session_id, trigger, status, owner_token, started_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
      'r1',
      sid,
      'user',
      'running',
      'tok-1',
      now2,
      now2,
    )
    const ac = new AbortController()
    const runRef: Parameters<
      ReturnType<typeof nativeDecisions>['ask']
    >[0] extends never
      ? never
      : {
          runId: string
          sessionId: string
          projectId: string | null
          ownerToken: string
          abortSignal: AbortSignal
          state: 'running'
          trigger: 'user'
          inputs: never[]
          onEvent: () => void
          onDelta: () => void
          onTerminalCommitInTx: () => void
        } = {
      runId: 'r1',
      sessionId: sid,
      projectId: null,
      ownerToken: 'tok-1',
      abortSignal: ac.signal,
      state: 'running',
      trigger: 'user',
      inputs: [],
      onEvent: () => {},
      onDelta: () => {},
      onTerminalCommitInTx: () => {},
    }
    const dec = nativeDecisions(engine, ac.signal, () => runRef as never)
    const abortAsk = new AbortController()
    const wait = dec.ask(
      {
        kind: 'confirm',
        request: 'allow?',
        fields: [
          { key: 'c', question: 'Choice', type: 'boolean', required: true },
        ],
      },
      abortAsk.signal,
    )
    void wait.catch(() => {})
    const [pending] = engine.listPendingApprovals(sid)
    expect(pending).toBeTruthy()
    engine.resolveApproval({
      approvalId: pending!.id,
      decision: 'approved',
      reason: 'true',
    })
    expect(() => abortAsk.abort()).not.toThrow()
    ac.abort()
    await engine.dispose()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('external driver controls enforce busy guards, blank persistence, mode lifecycle, bad-model recovery, and config refresh', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'vela-ext-reg-'))
  const work = join(dir, 'repo')
  const wt = join(dir, 'wt')
  mkdirSync(work, { recursive: true })
  mkdirSync(wt, { recursive: true })
  const log = join(dir, 'harness.jsonl')
  const script = writeDriverHarness(dir)
  const writeCfg = (extra: Record<string, unknown> = {}) =>
    writeFileSync(
      join(dir, 'config.json'),
      JSON.stringify({
        drivers: {
          pi: { command: process.execPath, args: [script, 'pi', log] },
          codex: {
            command: process.execPath,
            args: [
              join(import.meta.dir, '../fixtures/driver-turns.mjs'),
              'codex',
              log,
            ],
          },
        },
        ...extra,
      }),
    )
  writeCfg()

  const db = openDatabase({ path: join(dir, 'vela.db') })
  const rt = await createRuntime({
    agentDir: dir,
    db,
    hostEnv: {},
    defaultModel: createFauxModel({ responses: [fauxText('ok')] }),
  })
  try {
    // Blank pi session: format check & persists without spawning / setting externalSessionId
    const piBlank = await rt.sessions.create({
      kind: 'chat',
      driver: 'pi',
      location: { environment: 'local', cwd: work },
    })
    await expect(rt.sessions.setModel(piBlank.id, 'no-slash')).rejects.toThrow(
      'provider/modelId',
    )
    await rt.sessions.setModel(piBlank.id, 'openai/gpt-5')
    await rt.sessions.setThinkingLevel(piBlank.id, 'medium')
    expect(existsSync(log)).toBe(false)
    const reloadedBlank = (await rt.sessions.get(piBlank.id))!
    expect(reloadedBlank.externalSessionId).toBeNull()
    expect(reloadedBlank.model).toBe('openai/gpt-5')
    expect(reloadedBlank.thinkingLevel).toBe('medium')

    // Blank codex session: setMode persists in kv_meta without spawning, then setDriver('pi') still allowed & clears mode
    await rt.sessions.setDriver(piBlank.id, 'codex', { model: 'bad-model' })
    await rt.sessions.setMode(piBlank.id, 'read-only')
    expect(existsSync(log)).toBe(false)
    expect(
      db.get<{ value_json: string }>(
        'SELECT value_json FROM kv_meta WHERE key = ?',
        `external-mode:${piBlank.id}`,
      )?.value_json,
    ).toBe('"read-only"')
    await rt.sessions.setDriver(piBlank.id, 'pi')
    const afterSwitch = (await rt.sessions.get(piBlank.id))!
    expect(afterSwitch.driver).toBe('pi')
    expect(
      db.get(
        'SELECT 1 FROM kv_meta WHERE key = ?',
        `external-mode:${piBlank.id}`,
      ),
    ).toBeUndefined()

    // Mode persists across restart/open and clears on sessions.reset
    const codexModeSess = await rt.sessions.create({
      kind: 'chat',
      driver: 'codex',
      location: { environment: 'local', cwd: work },
    })
    await rt.sessions.setMode(codexModeSess.id, 'read-only')
    await rt.prompt(codexModeSess.id, { text: 'hello' })
    await rt.waitForIdle(codexModeSess.id)
    const launchesBeforeReset = readFileSync(log, 'utf8')
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l))
    expect(
      launchesBeforeReset.some(
        (e) =>
          e.req?.method === 'thread/settings/update' &&
          e.req.params.sandboxPolicy?.type === 'readOnly',
      ),
    ).toBe(true)
    await rt.sessions.reset(codexModeSess.id)
    expect(
      db.get(
        'SELECT 1 FROM kv_meta WHERE key = ?',
        `external-mode:${codexModeSess.id}`,
      ),
    ).toBeUndefined()

    // Recovery after bad persisted model (skipModel)
    const badPi = await rt.sessions.create({
      kind: 'chat',
      driver: 'pi',
      model: 'openai/bad-model',
      location: { environment: 'local', cwd: work },
    })
    await rt.prompt(badPi.id, { text: 'hi' })
    await rt.waitForIdle(badPi.id)
    expect(
      JSON.stringify(await rt.events.list({ sessionId: badPi.id })),
    ).toContain('Rejected bad-model')
    await rt.sessions.setModel(badPi.id, 'openai/good')
    expect((await rt.sessions.get(badPi.id))?.model).toBe('openai/good')
    await rt.prompt(badPi.id, { text: 'recover' })
    await rt.waitForIdle(badPi.id)
    const badPiMsgs = await rt.sessions.messages({
      sessionId: badPi.id,
      recent: true,
    })
    expect(badPiMsgs.messages.some((m) => m.role === 'assistant')).toBe(true)

    // Busy rejection on setModel while run is active
    const busyPi = await rt.sessions.create({
      kind: 'chat',
      driver: 'pi',
      location: { environment: 'local', cwd: work },
    })
    const activePrompt = rt.prompt(busyPi.id, { text: 'hold-turn' })
    await new Promise((r) => setTimeout(r, 80))
    await expect(
      rt.sessions.setModel(busyPi.id, 'openai/better'),
    ).rejects.toThrow('Session is busy')
    await activePrompt
    await rt.waitForIdle(busyPi.id)

    const wtProj = await rt.projects.create({ name: 'wt-proj', cwd: work })

    // Project creation with external defaultDriver on Docker location must fail immediately
    await expect(
      rt.projects.create({
        name: 'docker-codex',
        defaultDriver: 'codex',
        defaultLocation: { environment: 'docker-project', cwd: '/workspace' },
        hubSessionId: false,
      }),
    ).rejects.toThrow('Docker environment docker-project')

    // Reconciling a vela project to Docker preserves external topic locations while updating the vela hub
    writeCfg({ defaultDriver: 'vela' })
    const mixedProj = await rt.projects.create({
      name: 'mixed-reconcile',
      defaultDriver: 'vela',
      defaultLocation: { environment: 'local', cwd: work },
    })
    const codexTopic = await rt.sessions.create({
      projectId: mixedProj.id,
      kind: 'topic',
      driver: 'codex',
      location: { environment: 'local', cwd: work },
    })
    const dockerLoc = {
      environment: 'docker-project',
      cwd: '/workspace',
    } as const
    const updatedMixed = await rt.projects.update(mixedProj.id, {
      defaultLocation: dockerLoc,
    })
    reconcileProjectDefaultsInDb(db, updatedMixed, { location: true })
    expect((await rt.sessions.get(mixedProj.hubSessionId!))?.location).toEqual(
      dockerLoc,
    )
    expect((await rt.sessions.get(codexTopic.id))?.location).toEqual({
      environment: 'local',
      cwd: work,
    })

    // config.json defaultDriver refresh before projects.create, projects.update, sessions.create, sessions.setDriver
    writeCfg({ defaultDriver: 'codex' })
    const refreshedProj = await rt.projects.create({ name: 'cfg-refreshed' })
    expect(refreshedProj.defaultDriver).toBe('codex')
    expect(wtProj.defaultDriver).toBe('vela')
    const refreshedChat = await rt.sessions.create({ kind: 'chat' })
    expect(refreshedChat.driver).toBe('codex')
    await rt.sessions.setDriver(refreshedChat.id, 'pi')
    expect((await rt.sessions.get(refreshedChat.id))?.driver).toBe('pi')
    await rt.projects.update(wtProj.id, { defaultDriver: 'codex' })
    expect((await rt.projects.get(wtProj.id))?.defaultDriver).toBe('codex')
  } finally {
    await rt.dispose()
    db.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('waiting_human parked turn emits branch_changed and ACP -32602 invalidates stale cursor before fallback fork', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'vela-ext-park-'))
  const work = join(dir, 'repo')
  mkdirSync(work, { recursive: true })
  const log = join(dir, 'harness.jsonl')
  const script = writeDriverHarness(dir)
  writeFileSync(
    join(dir, 'config.json'),
    JSON.stringify({
      drivers: {
        'claude-code': {
          command: process.execPath,
          args: [script, 'claude-code', log],
        },
      },
    }),
  )
  const db = openDatabase({ path: join(dir, 'vela.db') })
  const rt = await createRuntime({
    agentDir: dir,
    db,
    hostEnv: {},
    defaultModel: createFauxModel({ responses: [fauxText('ok')] }),
  })
  try {
    const acpBranch = await rt.sessions.create({
      kind: 'chat',
      driver: 'claude-code',
      location: { environment: 'local', cwd: work },
    })
    await rt.prompt(acpBranch.id, { text: 'park-decision' })
    await rt.waitForIdle(acpBranch.id)
    const [perm] = await rt.approvals.list(acpBranch.id)
    expect(perm).toBeTruthy()
    await rt.approvals.resolve({
      approvalId: perm!.id,
      decision: 'approved',
      optionId: 'once',
    })
    await rt.waitForIdle(acpBranch.id)
    const evs = await rt.events.list({ sessionId: acpBranch.id })
    expect(evs.some((e) => e.type === 'branch_changed')).toBe(true)
    const msgs = await rt.sessions.messages({
      sessionId: acpBranch.id,
      recent: true,
    })
    const userMsg = msgs.messages.find((m) => m.role === 'user')!
    const forkErr = await rt.sessions.fork(acpBranch.id, userMsg.id).then(
      () => undefined,
      (error: Error) => error.message,
    )
    expect(forkErr).toMatch(/Invalid cursor|-32602/)
    // Cursor cur-bad was invalidated and sync flipped to cur-u1-after
    const validFork = await rt.sessions.fork(acpBranch.id, userMsg.id, {
      position: 'at',
    })
    expect(validFork.cancelled).toBe(false)
  } finally {
    await rt.dispose()
    db.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('pi staged worktree clone avoids double fork and fork removes intermediate staged file', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'vela-staged-pi-'))
  const repo = join(dir, 'repo')
  mkdirSync(repo, { recursive: true })
  execFileSync('git', ['init', '-b', 'main'], { cwd: repo })
  execFileSync('git', ['config', 'user.email', 'test@example.com'], {
    cwd: repo,
  })
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repo })
  writeFileSync(join(repo, 'README.md'), 'init\n')
  execFileSync('git', ['add', 'README.md'], { cwd: repo })
  execFileSync('git', ['commit', '-m', 'init'], { cwd: repo })

  const log = join(dir, 'staged.jsonl')
  const script = writeDriverHarness(dir)
  writeFileSync(
    join(dir, 'config.json'),
    JSON.stringify({
      drivers: {
        pi: { command: process.execPath, args: [script, 'pi', log] },
      },
    }),
  )
  const db = openDatabase({ path: join(dir, 'vela.db') })
  const rt = await createRuntime({
    agentDir: dir,
    db,
    hostEnv: {},
    defaultModel: createFauxModel({ responses: [fauxText('ok')] }),
  })
  try {
    const project = await rt.projects.create({ name: 'wt-proj', cwd: repo })
    const sess = await rt.sessions.create({
      projectId: project.id,
      kind: 'topic',
      driver: 'pi',
      worktree: true,
    })
    expect(sess.worktreeId).toBeTruthy()
    await rt.prompt(sess.id, { text: 'seed' })
    await rt.waitForIdle(sess.id)

    const piRoot = join(dir, 'pi-sessions')
    const cloneResult = await rt.sessions.clone(sess.id)
    expect(cloneResult.cancelled).toBe(false)
    const clonedChild = (await rt.sessions.get(cloneResult.sessionId!))!
    const cloneStageDir = join(clonedChild.externalSessionId!, '..')
    expect(
      readdirSync(cloneStageDir).filter((f) => f.endsWith('.jsonl')).length,
    ).toBe(1)

    const logLines = readFileSync(log, 'utf8')
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l))
    // staged clone must NOT invoke RPC clone method after --fork launch
    expect(logLines.some((entry) => entry.method === 'clone')).toBe(false)

    const msgs = await rt.sessions.messages({
      sessionId: sess.id,
      recent: true,
    })
    const userMsg = msgs.messages.find((m) => m.role === 'user')!
    const forkResult = await rt.sessions.fork(sess.id, userMsg.id)
    expect(forkResult.cancelled).toBe(false)
    const forkedChild = (await rt.sessions.get(forkResult.sessionId!))!
    const forkStageDir = join(forkedChild.externalSessionId!, '..')
    // intermediate staged-<pid>.jsonl was cleaned up, leaving only final child
    expect(
      readdirSync(forkStageDir).filter((f) => f.endsWith('.jsonl')),
    ).toEqual([forkedChild.externalSessionId!.split('/').pop()!])
    expect(existsSync(piRoot)).toBe(true)
  } finally {
    await rt.dispose()
    db.close()
    rmSync(dir, { recursive: true, force: true })
  }
})
