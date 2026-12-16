import { afterEach, expect, test } from 'bun:test'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { openDatabase } from '../../../../src/db/index.ts'
import { decide } from '../../../../src/driver/external/codex/approvals.ts'
import {
  openCodex,
  probeCodex,
} from '../../../../src/driver/external/codex/index.ts'
import { items } from '../../../../src/driver/external/codex/items.ts'
import { Refusal } from '../../../../src/driver/external/codex/wire.ts'
import { createRuntime } from '../../../../src/index.ts'
import { closeHarnesses, harness, input } from './harness.ts'

afterEach(closeHarnesses)

function fixture(scenario = 'normal') {
  const { options, launch, target } = harness()
  Object.assign(launch.env, { SCENARIO: scenario })
  return { options, target }
}
test('Codex image generation distinguishes inline bytes and an unresolved file ID', () => {
  const updates: unknown[] = []
  const turn = items(
    () => {},
    (update) => updates.push(update),
  )
  const bytes =
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='
  for (const item of [
    { id: 'inline', result: bytes },
    { id: 'file', fileId: 'file-123', savedPath: '/private/fixture.png' },
  ]) {
    turn.observe({
      method: 'item/completed',
      params: {
        item: { ...item, type: 'imageGeneration', status: 'completed' },
      },
    })
  }
  turn.observe({
    method: 'item/completed',
    params: {
      item: {
        id: 'failure',
        type: 'imageGeneration',
        status: 'failed',
        error: 'Image quota exceeded',
      },
    },
  })
  expect(updates).toMatchObject([
    { id: 'inline', returnedImages: [{ data: bytes }] },
    { id: 'file', returnedImages: [{ fileId: 'file-123' }] },
    { id: 'failure', status: 'failed', output: 'Image quota exceeded' },
  ])
  expect(JSON.stringify(updates)).not.toContain('/private/fixture.png')
  expect(turn.finish().answer).toBe('')
})

test('probe paginates models, efforts and policy without starting a turn', async () => {
  const result = await probeCodex(fixture().options)
  expect(result.models.map((m) => m.thinkingLevels)).toEqual([
    ['off'],
    ['high'],
  ])
  expect(result.thinkingLevels).toEqual(['high'])
  expect(result.modes?.map((m) => m.id)).toEqual(['default', 'read-only'])
  await expect(probeCodex(fixture('repeat').options)).rejects.toThrow('cursor')
})
test('implicit Codex opens require both full access and never before input', async () => {
  for (const scenario of [
    'blocked',
    'blocked-approval',
    'profile-denied',
    'wrong-profile',
    'wrong-approval',
    'wrong-sandbox',
    'missing-policy',
  ]) {
    await expect(openCodex(fixture(scenario).options)).rejects.toThrow(
      /policy|response/,
    )
  }
  await expect(
    openCodex({ ...fixture().options, mode: 'invalid' }),
  ).rejects.toThrow('Unsupported')
})

test('managed providers stop the lookup before spawn and leave real starts alone', async () => {
  for (const scenario of ['forced-provider', 'provider-list']) {
    const { options } = fixture(scenario)
    let spawns = 0
    await expect(
      openCodex({
        ...options,
        previous: 'source',
        history: 'confirmed',
        mode: 'default',
        spawn(...args) {
          spawns++
          return options.spawn(...args)
        },
      }),
    ).rejects.toThrow('managed provider policy')
    expect(spawns).toBe(1)
    expect((await openCodex({ ...options, mode: 'default' })).id).toBe('source')
    expect((await openCodex(options)).id).toBe('source')
  }
})

test('Codex refuses an extra executor connection before starting the helper', async () => {
  for (const key of [
    'CODEX_EXEC_SERVER_URL',
    'CODEX_EXEC_SERVER_NOISE_REGISTRY_URL',
    'CODEX_EXEC_SERVER_NOISE_ENVIRONMENT_ID',
    'CODEX_EXEC_SERVER_NOISE_AUTH_TOKEN',
    'CODEX_EXEC_SERVER_NOISE_CHATGPT_ACCOUNT_ID',
  ]) {
    const { options } = fixture()
    options.launch.env[key] = 'synthetic'
    let spawns = 0
    await expect(
      openCodex({
        ...options,
        mode: 'read-only',
        spawn(...args) {
          spawns++
          return options.spawn(...args)
        },
      }),
    ).rejects.toThrow('local-only')
    expect(spawns).toBe(1)
  }
})

test('cancelling the Codex lookup reaps the helper before the open rejects', async () => {
  const { options } = fixture()
  const cancel = new AbortController()
  const spawned = Promise.withResolvers<ReturnType<typeof options.spawn>>()
  const opening = openCodex({
    ...options,
    mode: 'read-only',
    signal: AbortSignal.any([options.signal, cancel.signal]),
    spawn(...args) {
      const child = options.spawn(...args)
      if (args[3] === 'helper') spawned.resolve(child)
      return child
    },
  })
  const child = await spawned.promise
  cancel.abort(Error('lookup cancelled'))
  await expect(opening).rejects.toThrow('lookup cancelled')
  expect(child.ended.aborted).toBe(true)
  expect(child.child.signalCode ?? child.child.exitCode).not.toBeNull()
})

test('Codex restores explicit policy directly after an isolated lookup and checks the result', async () => {
  for (const scenario of [
    'normal',
    'wrong-roots',
    'wrong-reviewer',
    'wrong-approval',
    'bad-lookup',
    'remote-lookup',
  ]) {
    const { options } = fixture(scenario)
    const children: ReturnType<typeof options.spawn>[] = []
    const peer = openCodex({
      ...options,
      mode: 'default',
      previous: 'source',
      history: 'confirmed',
      spawn(...args) {
        const child = options.spawn(...args)
        children.push(child)
        return child
      },
    })
    if (scenario === 'normal') expect((await peer).id).toBe('source')
    else await expect(peer).rejects.toThrow(/policy|response/)
    expect(children).toHaveLength(2)
    expect(children[1]!.ended.aborted).toBe(true)
  }
})

test('one turn covers both confirmed sends even when completion races steer ACK', async () => {
  const { options } = fixture()
  const peer = await openCodex({
    ...options,
    control: { url: 'http://127.0.0.1:1/mcp', token: 'fake-token' },
  })
  expect(peer.id).toBe('source')
  await expect(peer.set('thought_level', 'high')).rejects.toThrow('Unsupported')
  await peer.set('thought_level', 'off')
  const first = input('start'),
    second = input('steer')
  const deltas: Array<{ kind: string; text: string; commentary?: boolean }> =
      [],
    states: boolean[] = [],
    tools: string[] = []
  const running = peer.prompt(
    first,
    (kind, text, _index, commentary) =>
      deltas.push({ kind, text, ...(commentary ? { commentary } : {}) }),
    (tool) => tools.push(tool.status!),
    {
      result: () => {
        throw Error('Unexpected intermediate answer')
      },
      reasoning: (v) => states.push(v),
    },
  )
  expect(await peer.steer(second)).toBe(true)
  const result = await running
  expect(result).toMatchObject({
    inputIds: [first.id, second.id],
    replyText: 'final',
    resultId: 'active',
    after: 'active',
  })
  expect(result.report?.usage).toEqual({
    inputTokens: 26,
    outputTokens: 16,
    cachedReadTokens: 10,
    cachedWriteTokens: 4,
    thoughtTokens: 2,
    totalTokens: 56,
  })
  expect(states).toEqual([true, false])
  expect(deltas).toEqual([
    { kind: 'text_delta', text: 'checking', commentary: true },
    { kind: 'thinking_delta', text: 'summary' },
    { kind: 'text_delta', text: 'final' },
  ])
  expect(tools).toEqual(['in_progress', 'in_progress', 'completed'])
  expect(await peer.steer(input('late'))).toBe(false)
})
test('only a proven stale steer returns to Runtime, ambiguous RPC errors preserve sanitized detail without secrets', async () => {
  const stale = await openCodex(fixture('inactive').options)
  const running = stale.prompt(input('start'), () => {})
  expect(await stale.steer(input('late'))).toBe(false)
  await running
  const uncertain = await openCodex(fixture('uncertain').options)
  const results = await Promise.allSettled([
    uncertain.prompt(input('start'), () => {}),
    uncertain.steer(input('late')),
  ])
  for (const r of results) {
    expect(r.status).toBe('rejected')
    if (r.status === 'rejected') {
      expect(String(r.reason)).toContain('invalid turn state')
      expect(String(r.reason)).not.toContain('secret-failure')
    }
  }
  const missing = await openCodex(fixture('missing').options)
  const task = missing.prompt(input('start'), () => {})
  expect(await missing.steer(input('steer'))).toBe(true)
  await expect(task).rejects.toThrow('confirming every input')
})
test('fork validates exact paginated prefix and refuses unknown or substituted boundaries', async () => {
  for (const scenario of ['normal', 'tip']) {
    const { options, target } = fixture(scenario)
    const peer = await openCodex(options)
    await expect(peer.branch('wrong', target)).rejects.toThrow('completed')
    if (scenario === 'tip')
      await expect(peer.branch('one', target)).rejects.toThrow('history')
    else expect((await peer.branch('one', target)).file).toBe('child')
  }
})
test('empty MCP tool form requires explicit permission and honors denial', async () => {
  for (const choice of ['accept', 'decline']) {
    const { options } = fixture()
    const peer = await openCodex({
      ...options,
      mode: 'default',
      ask: async (req) => {
        expect(req.kind).toBe('permission')
        expect(req.fields[0]?.question).not.toContain(
          'mcpServer/elicitation/request',
        )
        return { outcome: { outcome: 'selected', optionId: choice } }
      },
    })
    expect((await peer.prompt(input('approval'), () => {})).replyText).toBe(
      choice,
    )
  }
})
test('interrupt withdraws a pending decision, failures and EOF cannot become successful replies', async () => {
  const waiting = Promise.withResolvers<AbortSignal>()
  const peer = await openCodex({
    ...fixture().options,
    ask: async (_, signal) => {
      waiting.resolve(signal!)
      return new Promise((resolve) =>
        signal?.addEventListener('abort', () => resolve({})),
      )
    },
  })
  const run = peer.prompt(input('stop'), () => {})
  const signal = await waiting.promise
  await peer.cancel()
  expect(signal.aborted).toBe(true)
  expect((await run).status).toBe('stopped')
  expect((await peer.prompt(input('fail'), () => {})).status).toBe('failed')
  const detailed = await peer.prompt(input('fail-detail'), () => {})
  expect(detailed.status).toBe('failed')
  expect(detailed.error).toContain('Quota exceeded')
  expect(detailed.error).toContain('retry later')
  expect(detailed.error).not.toContain('sk-proj-secret123456')
  expect(detailed.error).not.toContain('tok-secret-99')
  expect(detailed.error).not.toContain('\n')
  await expect(peer.prompt(input('exit'), () => {})).rejects.toThrow()
  const badTurnPeer = await openCodex(fixture().options)
  const badTurnErr = await badTurnPeer
    .prompt(input('bad-turn'), () => {})
    .catch((error: Error) => error)
  expect(badTurnErr).toBeInstanceOf(Error)
  expect((badTurnErr as Error).name).toBe('Error')
  expect((badTurnErr as Error).message).toContain(
    'Invalid Codex turn/completed frame',
  )
  expect((badTurnErr as Error).message).not.toContain('private-body')
})

test('Refusal preserves sanitized bounded detail and scopes inactive/missing flags', () => {
  const locked = new Refusal(
    'thread/resume',
    -32600,
    '\u001b[31mThread writer lock busy\u001b[0m\nAuthorization: Bearer topsecret sk-ant-12345678 ghp_abcdef123456 https://user:pass@proxy.local?key=k999&token=t888 x-api-key: xk123',
    'thr-1',
  )
  expect(locked.message).toContain(
    'Codex rejected thread/resume (-32600): Thread writer lock busy',
  )
  expect(locked.message).not.toMatch(/\p{Cc}/u)
  for (const secret of [
    'topsecret',
    'sk-ant-12345678',
    'ghp_abcdef123456',
    'user:pass',
    'k999',
    't888',
    'xk123',
  ])
    expect(locked.message).not.toContain(secret)
  expect(locked.missing).toBe(false)

  const prefix = 'Codex rejected turn/start (-32000): '
  const long = new Refusal('turn/start', -32000, 'x'.repeat(500), 'thr-1')
  expect(long.message.startsWith(prefix)).toBe(true)
  expect(long.message.length).toBeLessThanOrEqual(prefix.length + 300)

  const auth = new Refusal(
    'turn/start',
    -32000,
    '401 Unauthorized: Bearer sk-12345678',
    'thr-1',
  )
  expect(auth.message).toBe(
    'Authentication required. Sign in to Codex on the daemon host.',
  )
  const empty = new Refusal('turn/start', -32000, '  \n\t ', 'thr-1')
  expect(empty.message).toBe(
    'Codex rejected turn/start (-32000). Check CLI compatibility and configuration.',
  )

  expect(
    new Refusal('turn/steer', -32600, 'No Active Turn To Steer', 'thr-1')
      .inactive,
  ).toBe(true)
  expect(
    new Refusal(
      'thread/resume',
      -32600,
      'No Rollout Found For Thread Id THR-1',
      'thr-1',
    ).missing,
  ).toBe(true)
  expect(
    new Refusal(
      'thread/resume',
      -32600,
      'no rollout found for thread id thr-2',
      'thr-1',
    ).missing,
  ).toBe(false)
  expect(
    new Refusal(
      'thread/resume',
      -32600,
      'no rollout found for thread id undefined',
      undefined,
    ).missing,
  ).toBe(false)
})

test('Codex permission prompts format plain-text command/action/reason without raw protocol methods (#931)', async () => {
  const signal = new AbortController().signal
  const captured: Array<{
    kind: string
    request: unknown
    question: string
    options?: Array<{ id: string; label: string }>
  }> = []
  const ask =
    (optionId: 'accept' | 'decline') =>
    async (req: {
      kind: string
      request: unknown
      fields: Array<{
        question: string
        options?: Array<{ id: string; label: string }>
      }>
    }) => {
      captured.push({
        kind: req.kind,
        request: req.request,
        question: req.fields[0]!.question,
        options: req.fields[0]!.options,
      })
      return { outcome: { outcome: 'selected', optionId } }
    }

  expect(
    await decide(
      {
        method: 'item/commandExecution/requestApproval',
        params: {
          itemId: 'cmd-1',
          command: 'rm -rf build-cache',
          reason: 'needs write access',
        },
      },
      ask('accept'),
      signal,
    ),
  ).toEqual({ decision: 'accept' })

  expect(
    await decide(
      {
        method: 'item/fileChange/requestApproval',
        params: {
          itemId: 'fc-1',
          grantRoot: '/repo/app',
          reason: 'update config',
        },
      },
      ask('decline'),
      signal,
    ),
  ).toEqual({ decision: 'decline' })

  expect(
    await decide(
      {
        method: 'item/permissions/requestApproval',
        params: {
          itemId: 'perm-1',
          reason: 'fetch docs',
          permissions: { network: { enabled: true } },
        },
      },
      ask('accept'),
      signal,
    ),
  ).toEqual({ permissions: { network: { enabled: true } }, scope: 'turn' })

  expect(
    await decide(
      {
        method: 'mcpServer/elicitation/request',
        params: {
          mode: 'form',
          serverName: 'vela_runtime',
          message: 'Allow task?',
          requestedSchema: { type: 'object', properties: {} },
          _meta: { codex_approval_kind: 'mcp_tool_call' },
        },
      },
      ask('accept'),
      signal,
    ),
  ).toEqual({ action: 'accept', content: {} })

  const rawMethods = [
    'item/commandExecution/requestApproval',
    'item/fileChange/requestApproval',
    'item/permissions/requestApproval',
    'mcpServer/elicitation/request',
  ]
  for (const entry of captured) {
    expect(entry.kind).toBe('permission')
    for (const raw of rawMethods) {
      expect(entry.question).not.toContain(raw)
    }
  }
  expect(captured[0]!.request).toEqual({
    method: 'item/commandExecution/requestApproval',
    itemId: 'cmd-1',
  })
  expect(captured[0]!.question).toContain('rm -rf build-cache')
  expect(captured[0]!.question).toContain('needs write access')
  expect(captured[0]!.options).toEqual([
    { id: 'accept', label: 'Allow once' },
    { id: 'decline', label: 'Deny' },
  ])
  expect(captured[1]!.question).toContain('/repo/app')
  expect(captured[1]!.question).toContain('update config')
  expect(captured[2]!.question).toContain('fetch docs')
  expect(captured[2]!.options).toEqual([
    { id: 'accept', label: 'Allow for this turn' },
    { id: 'decline', label: 'Deny' },
  ])
  expect(captured[3]!.question).toContain('vela_runtime')
  expect(captured[3]!.question).toContain('Allow task?')

  // Array command and missing optional fields still produce clean plain text.
  captured.length = 0
  await decide(
    {
      method: 'item/commandExecution/requestApproval',
      params: { command: ['git', 'status'], reason: '   ' },
    },
    ask('accept'),
    signal,
  )
  expect(captured[0]!.question).toContain('git status')
  expect(captured[0]!.question).not.toContain('Reason:')
})

test('Codex turn/start refusal surfaces sanitized rejection and preserves binding history while drops and steer refusals stay uncertain', async () => {
  const { options, launch } = harness()
  const cwd = options.cwd
  const agentDir = join(cwd, 'vela')
  const stateFile = join(cwd, 'codex-state.json')
  const tokenFile = join(cwd, 'control-token.txt')
  mkdirSync(agentDir, { recursive: true })
  writeFileSync(
    join(agentDir, 'config.json'),
    JSON.stringify({
      drivers: {
        codex: {
          command: launch.command,
          args: launch.args,
          env: {
            ...launch.env,
            SCENARIO: 'runtime-refusal',
            STATE_FILE: stateFile,
            TOKEN_FILE: tokenFile,
          },
        },
      },
    }),
  )
  const runtime = createRuntime({ agentDir, hostEnv: launch.env })
  const readHistory = (sessionId: string) => {
    const db = openDatabase({ path: join(agentDir, 'vela.db'), readonly: true })
    try {
      const row = db.get<{ value_json: string }>(
        'SELECT value_json FROM kv_meta WHERE key = ?',
        `native-session:${sessionId}`,
      )
      return row
        ? (JSON.parse(row.value_json) as { history: string }).history
        : undefined
    } finally {
      db.close()
    }
  }
  const latestRunFinished = async (sessionId: string) => {
    const events = await runtime.events.list({
      sessionId,
      types: ['run_finished'],
    })
    return events.at(-1) as
      | { type: 'run_finished'; status: string; error?: string }
      | undefined
  }
  try {
    const project = await runtime.projects.create({
      name: 'Codex refusal',
      cwd,
      defaultDriver: 'codex',
    })
    const sessionId = project.hubSessionId!

    // Pre-turn refusal before any completed turn restores history to 'unsent'.
    await runtime.prompt(sessionId, { text: 'refuse-first' })
    await runtime.waitForIdle(sessionId)
    expect(await latestRunFinished(sessionId)).toMatchObject({
      type: 'run_finished',
      status: 'failed',
      error:
        'Codex rejected turn/start (-32000): stream disconnected: upstream returned 503 overloaded',
    })
    expect(readHistory(sessionId)).toBe('unsent')

    // Next turn succeeds even when thread/turns/list is empty and thread/resume reports no rollout.
    await runtime.prompt(sessionId, { text: 'ok-1' })
    await runtime.waitForIdle(sessionId)
    expect(await latestRunFinished(sessionId)).toMatchObject({
      status: 'completed',
    })
    expect(readHistory(sessionId)).toBe('confirmed')

    // Post-turn refusal sanitizes credentials + control token without stray ']' and keeps history 'confirmed'.
    await runtime.prompt(sessionId, { text: 'refuse-secret' })
    await runtime.waitForIdle(sessionId)
    const controlToken = readFileSync(tokenFile, 'utf8')
    expect(controlToken.length).toBeGreaterThan(0)
    const secretFinish = await latestRunFinished(sessionId)
    expect(secretFinish).toMatchObject({
      status: 'failed',
      error:
        "Codex rejected turn/start (-32600): lock busy; credential=[redacted] aws_secret_access_key=[redacted] secret_key=[redacted] token '[redacted]' Authorization: Bearer [redacted]",
    })
    expect(secretFinish?.error).not.toContain(controlToken)
    expect(readHistory(sessionId)).toBe('confirmed')

    // Refusal immediately followed by process exit still reports the rejection.
    await runtime.prompt(sessionId, { text: 'refuse-and-exit' })
    await runtime.waitForIdle(sessionId)
    expect(await latestRunFinished(sessionId)).toMatchObject({
      status: 'failed',
      error: 'Codex rejected turn/start (-32000): capacity exhausted',
    })
    expect(readHistory(sessionId)).toBe('confirmed')

    // Subsequent turn continues cleanly on the confirmed thread.
    await runtime.prompt(sessionId, { text: 'ok-2' })
    await runtime.waitForIdle(sessionId)
    expect(await latestRunFinished(sessionId)).toMatchObject({
      status: 'completed',
    })
    expect(readHistory(sessionId)).toBe('confirmed')

    // A non-start Refusal (turn/steer) remains uncertain delivery.
    await runtime.prompt(sessionId, { text: 'hold-for-steer' })
    const deadline = Date.now() + 5000
    while (
      !(JSON.parse(readFileSync(stateFile, 'utf8')) as { startedTurn?: string })
        .startedTurn
    ) {
      if (Date.now() > deadline) throw Error('Timed out waiting for turn start')
      await Bun.sleep(10)
    }
    await runtime.steer(sessionId, 'late').catch(() => {})
    await runtime.waitForIdle(sessionId)
    const steerFinish = await latestRunFinished(sessionId)
    expect(steerFinish?.status).toBe('interrupted')
    expect(steerFinish?.error).toMatch(
      /^Native (input delivery could not be confirmed|connection closed before completion)\. Check session history before retrying\.$/,
    )
    expect(steerFinish?.error).not.toContain('invalid turn state')
    expect(readHistory(sessionId)).toBe('uncertain')

    // A dropped connection mid-turn/start stays UncertainDeliveryError and leaves history 'uncertain'.
    const dropped = await runtime.sessions.create({
      projectId: project.id,
      driver: 'codex',
      location: { environment: 'local', cwd },
    })
    await runtime.prompt(dropped.id, { text: 'drop-mid-start' })
    await runtime.waitForIdle(dropped.id)
    const dropFinish = await latestRunFinished(dropped.id)
    expect(dropFinish?.status).toBe('interrupted')
    expect(dropFinish?.error).toMatch(
      /^Native (input delivery could not be confirmed|connection closed before completion)\. Check session history before retrying\.$/,
    )
    expect(readHistory(dropped.id)).toBe('uncertain')
  } finally {
    await runtime.dispose()
  }
}, 15000)
