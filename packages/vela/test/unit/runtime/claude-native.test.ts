import { expect, test } from 'bun:test'
import type { ChildProcessWithoutNullStreams } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { PassThrough } from 'node:stream'
import {
  openClaude,
  probeClaude,
} from '../../../src/driver/external/claude/index.ts'
import type {
  ExternalPrompt,
  NativeOpen,
  NativeResult,
} from '../../../src/driver/external/transport.ts'

function input(text: string): ExternalPrompt {
  return { text, id: randomUUID(), images: [], inputIds: [randomUUID()] }
}
function fixture() {
  const lifetime = new AbortController()
  const output = new PassThrough()
  const sent: Record<string, unknown>[] = []
  const commands: string[][] = []
  const permission = Promise.withResolvers<Record<string, unknown>>()
  const account = {
    apiProvider: 'firstParty',
    apiKeySource: 'ANTHROPIC_API_KEY',
    tokenSource: 'none',
  }
  const state = {
    found: true,
    mode: 'bypassPermissions' as string | undefined,
    account,
    registration: true as boolean | Record<string, unknown>,
    auth: { ...account, loggedIn: true },
    child: randomUUID(),
    models: undefined as unknown,
    interruptError: undefined as string | undefined,
    interruptResponse: undefined as Record<string, unknown> | undefined,
    setModelError: undefined as string | undefined,
  }
  function frame(data: object) {
    output.write(`${JSON.stringify(data)}\n`)
  }
  const options: NativeOpen = {
    launch: {
      identity: 'fixture',
      command: 'fixture',
      args: [],
      env: { HOME: '/fixture', CLAUDE_CODE_OAUTH_TOKEN: 'hidden' },
    },
    signal: lifetime.signal,
    channel: false,
    cwd: '/work',
    agentDir: '/test',
    sessionId: 'local',
    history: 'new',
    previous: null,
    branching: false,
    model: null,
    thinkingLevel: null,
    mode: null,
    ask: async () => ({ outcome: { outcome: 'cancelled' } }),
    revoke: (error) => lifetime.abort(error),
    spawn(args, launcher, _, purpose) {
      commands.push(args)
      if (options.channel)
        expect(launcher?.env.CLAUDE_CODE_OAUTH_TOKEN).toBeUndefined()
      const stdin = new PassThrough()
      const stdout = purpose === 'helper' ? new PassThrough() : output
      if (args[0] === 'auth') stdout.end(JSON.stringify(state.auth))
      stdin.on('data', (data) => {
        const msg = JSON.parse(data.toString())
        sent.push(msg)
        if (msg.type === 'control_response')
          permission.resolve(msg.response.response)
        if (purpose === 'helper') {
          stdout.end(
            JSON.stringify({
              found: state.found,
              sessionId: msg.fork ? state.child : undefined,
            }),
          )
          return
        }
        if (msg.type !== 'control_request') return
        const response: Record<string, unknown> = {}
        switch (msg.request.subtype) {
          case 'initialize':
            Object.assign(response, {
              account: state.account,
              current_permission_mode: state.mode,
              models:
                state.models !== undefined
                  ? state.models
                  : [
                      {
                        value: 'opus',
                        displayName: 'Opus',
                        supportedEffortLevels: ['high'],
                      },
                    ],
            })
            break
          case 'mcp_set_servers':
            Object.assign(
              response,
              state.registration === true
                ? { added: ['vela_runtime'], errors: {} }
                : state.registration === false
                  ? { errors: { vela_runtime: 'sensitive' } }
                  : state.registration,
            )
            break
          case 'interrupt':
            if (state.interruptError !== undefined) {
              frame({
                type: 'control_response',
                response: {
                  request_id: msg.request_id,
                  subtype: 'error',
                  error: state.interruptError,
                },
              })
              return
            }
            Object.assign(
              response,
              state.interruptResponse ?? { still_queued: [], cancelled: [] },
            )
            break
          case 'set_model':
            if (state.setModelError !== undefined) {
              frame({
                type: 'control_response',
                response: {
                  request_id: msg.request_id,
                  subtype: 'error',
                  error: state.setModelError,
                },
              })
              return
            }
            break
          case 'set_permission_mode':
            response.mode = msg.request.mode
            break
        }
        frame({
          type: 'control_response',
          response: {
            request_id: msg.request_id,
            subtype: 'success',
            response,
          },
        })
      })
      return {
        child: { stdin, stdout } as unknown as ChildProcessWithoutNullStreams,
        ended: lifetime.signal,
        close: async () => lifetime.abort(),
      }
    },
  }
  const start = (a: ExternalPrompt) =>
    frame({ type: 'command_lifecycle', command_uuid: a.id, state: 'started' })
  const result = (inputs: ExternalPrompt[], text: string, total: number) => ({
    type: 'result',
    uuid: randomUUID(),
    subtype: 'success',
    result: text,
    total_cost_usd: total,
    user_message_uuids: inputs.map((i) => i.id),
  })
  return {
    options,
    state,
    output,
    frame,
    sent,
    commands,
    start,
    result,
    lifetime,
    permission,
  }
}

test('Claude opens new and saved sessions directly in the requested mode', async () => {
  for (const mode of [null, 'default', 'plan', 'acceptEdits', 'dontAsk']) {
    for (const previous of [null, randomUUID()]) {
      const f = fixture()
      f.state.mode = mode ?? 'bypassPermissions'
      const peer = await openClaude({
        ...f.options,
        mode,
        previous,
        history: previous ? 'confirmed' : 'new',
      })
      const args = f.commands.at(-1)!
      expect(args[args.indexOf('--permission-mode') + 1]).toBe(f.state.mode)
      expect(
        args[args.indexOf(previous ? '--resume' : '--session-id') + 1],
      ).toBe(previous ?? peer.id)
      if (mode) expect(args).not.toContain('bypassPermissions')
      expect(f.sent.filter((m) => m.type === 'control_request')).toHaveLength(1)
    }
  }
})

test('Claude refuses missing or mismatched effective modes before input', async () => {
  for (const actual of [undefined, 'default', 'bypassPermissions']) {
    const f = fixture()
    f.state.mode = actual
    if (actual === 'bypassPermissions') f.options.mode = 'plan'
    await expect(openClaude(f.options)).rejects.toThrow(/permission mode/)
    expect(f.sent.some((m) => m.type === 'user')).toBe(false)
  }
  const invalid = fixture()
  invalid.options.mode = 'bypassPermissions'
  await expect(openClaude(invalid.options)).rejects.toThrow(/Unsupported/)
  expect(invalid.commands).toHaveLength(0)
})

test('Claude keeps discovery and fork-only history helpers free of execution flags', async () => {
  const probe = fixture()
  await probeClaude(probe.options)
  expect(probe.commands.flat()).not.toContain('--permission-mode')
  const f = fixture()
  const reader = await openClaude({
    ...f.options,
    branching: true,
    previous: randomUUID(),
    history: 'confirmed',
  })
  await reader.branch!()
  expect(f.commands).toHaveLength(1)
  expect(f.commands.flat()).not.toContain('--permission-mode')
})

test('Claude keeps split results and distinct cost, ignores stale frames, and closes only on full coverage', async () => {
  const f = fixture()
  const peer = await openClaude(f.options)
  const a = input('first'),
    b = input('second')
  b.images.push({ type: 'image', mimeType: 'image/png', data: 'abcd' })
  const seen: NativeResult[] = []
  const text: string[] = []
  const turn = peer.prompt(a, (_, s) => text.push(s), undefined, {
    result: (r) => seen.push(r),
    reasoning: () => {},
  })
  f.start(a)
  expect(await peer.steer(b)).toBe(true)
  f.frame({
    type: 'assistant',
    uuid: randomUUID(),
    message: { content: [{ type: 'text', text: 'first' }] },
  })
  const first = f.result([a], 'first', 1)
  f.frame(first)
  f.frame(first)
  f.start(b)
  f.frame({
    type: 'assistant',
    user_message_uuid: a.id,
    message: { content: [{ type: 'text', text: 'stale' }] },
  })
  f.frame(f.result([b], 'last', 3))
  const final = await turn
  expect(seen).toHaveLength(1)
  expect(seen[0]?.before).toBeUndefined()
  expect(seen[0]?.report?.cost?.amount).toBe(1)
  expect(final.before).toBe(`before:${b.id}`)
  expect(final.report?.cost?.amount).toBe(2)
  expect(final.replyText).toBe('last')
  expect(text).toEqual(['first', 'last'])
  expect(JSON.stringify(f.sent)).toContain('"media_type":"image/png"')
  expect(await peer.steer(input('late'))).toBe(false)
})

test('Claude folds a steer through a tool boundary, preserving partial, complete and multiple blocks once', async () => {
  const f = fixture(),
    a = input('A'),
    b = input('B')
  const peer = await openClaude(f.options)
  const text: string[] = [],
    thinking: string[] = [],
    states: boolean[] = [],
    tools: unknown[] = []
  const turn = peer.prompt(
    a,
    (kind, v) => (kind === 'text_delta' ? text : thinking).push(v),
    (t) => tools.push(t),
    {
      result() {
        throw Error('unexpected intermediate')
      },
      reasoning: (v) => states.push(v),
    },
  )
  f.start(a)
  await peer.steer(b)
  const event = (event: object) => f.frame({ type: 'stream_event', event })
  const assistant = (...content: object[]) =>
    f.frame({ type: 'assistant', uuid: randomUUID(), message: { content } })
  event({ type: 'message_start', message: { id: 'a' } })
  assistant({ type: 'tool_use', name: 'Read', id: 'tool', input: {} })
  f.frame({
    type: 'user',
    message: {
      content: [{ type: 'tool_result', tool_use_id: 'tool', content: 'read' }],
    },
  })
  f.start(b)
  event({ type: 'message_start', message: { id: 'b' } })
  event({
    type: 'content_block_start',
    index: 0,
    content_block: { type: 'thinking' },
  })
  event({
    type: 'content_block_delta',
    index: 0,
    delta: { type: 'thinking_delta', thinking: 'summary' },
  })
  assistant({ type: 'thinking', thinking: 'summary' })
  event({ type: 'content_block_stop', index: 0 })
  event({
    type: 'content_block_delta',
    index: 1,
    delta: { type: 'text_delta', text: 'par' },
  })
  assistant({ type: 'text', text: 'partial' }, { type: 'text', text: ' reply' })
  f.frame(f.result([a, b], 'partial reply', 2))
  const final = await turn
  expect(final.inputIds).toEqual([a.id, b.id])
  expect(final.before).toBeUndefined()
  expect(text.join('')).toBe('partial reply')
  expect(thinking).toEqual(['summary'])
  expect(states).toEqual([true, false])
  expect(tools).toHaveLength(2)
  expect(tools[1]).toMatchObject({ status: 'completed', output: 'read' })
})

test('Claude cancels queued inputs, ignores late cancellations and stale results', async () => {
  const f = fixture(),
    a = input('A'),
    b = input('B')
  const peer = await openClaude(f.options)
  const turn = peer.prompt(a, () => {})
  await peer.steer(b)
  await peer.cancel()
  expect((await turn).status).toBe('stopped')
  expect(f.sent.at(-1)?.request).toEqual({
    subtype: 'interrupt',
    cancel_queued: true,
  })
  const c = input('C')
  const next = peer.prompt(c, () => {})
  f.start(c)
  f.frame({ type: 'command_lifecycle', command_uuid: b.id, state: 'cancelled' })
  f.frame(f.result([a], 'cancelled', 3))
  f.frame(f.result([c], 'current', 4))
  expect((await next).replyText).toBe('current')
})

test('Claude checks history identity, original directory and per-result cost after a cold resume', async () => {
  for (const increment of [
    undefined,
    { main: { costUSD: 0.0002 }, side: { costUSD: 0.00008 } },
  ]) {
    const f = fixture()
    const peer = await openClaude({
      ...f.options,
      previous: randomUUID(),
      history: 'confirmed',
      sourceCwd: '/original',
      historyRoot: '/config',
    })
    expect(peer.historyRoot).toBe('/config')
    expect(f.commands.at(-1)).toContain('--system-prompt-snapshot')
    const a = input('child')
    const turn = peer.prompt(a, () => {})
    f.start(a)
    f.frame({
      ...f.result([a], 'response', 0.00056),
      model_usage_since_last_result: increment,
    })
    const cost = (await turn).report?.cost
    if (increment) expect(cost?.amount).toBeCloseTo(0.00028, 8)
    else expect(cost).toBeUndefined()
    expect(await peer.branch?.()).toMatchObject({
      file: f.state.child,
      sourceCwd: '/original',
      historyRoot: '/config',
    })
    expect(f.sent.at(-1)?.dir).toBe('/original')
  }
  const f = fixture()
  f.state.found = false
  await expect(
    openClaude({ ...f.options, previous: randomUUID(), history: 'uncertain' }),
  ).rejects.toThrow('unavailable')
  expect(f.commands).toHaveLength(1)
})

test('Claude probes without persistence, removes OAuth and refuses a changed identity before sending', async () => {
  const f = fixture()
  f.options.channel = true
  const choices = await probeClaude(f.options)
  expect(choices.thinkingLevels).toEqual(['high'])
  expect(f.commands.at(-1)).toContain('--no-session-persistence')
  const p = fixture()
  p.options.channel = true
  const peer = await openClaude(p.options)
  p.state.auth.apiKeySource = 'none'
  await expect(peer.prompt(input('private'), () => {})).rejects.toThrow(
    'credentials',
  )
  expect(p.sent.filter((m) => m.type === 'user')).toHaveLength(0)
  const bad = fixture()
  bad.options.channel = true
  bad.state.account.apiKeySource = 'none'
  await expect(
    openClaude({
      ...bad.options,
      previous: randomUUID(),
      history: 'confirmed',
    }),
  ).rejects.toThrow('credentials')
  expect(bad.sent.filter((m) => m.type === 'user')).toHaveLength(0)
})

test('Claude permission decisions allow once, deny, and withdraw stale requests', async () => {
  for (const optionId of ['allow', 'deny', 'withdraw']) {
    const f = fixture()
    const asked = Promise.withResolvers<AbortSignal>()
    const pending = Promise.withResolvers<Record<string, unknown>>()
    f.options.ask = async (_, signal) => {
      asked.resolve(signal!)
      return pending.promise
    }
    const peer = await openClaude(f.options)
    const a = input('ask')
    const turn = peer.prompt(a, () => {})
    f.start(a)
    const request_id = randomUUID()
    f.frame({
      type: 'control_request',
      request_id,
      request: {
        subtype: 'can_use_tool',
        tool_name: 'Read',
        input: { file_path: 'fixture' },
      },
    })
    const signal = await asked.promise
    if (optionId === 'withdraw') {
      const aborted = Promise.withResolvers<void>()
      signal.addEventListener('abort', () => aborted.resolve())
      f.frame({ type: 'control_cancel_request', request_id })
      await aborted.promise
    }
    pending.resolve({ outcome: { outcome: 'selected', optionId } })
    if (optionId !== 'withdraw') {
      const answer = await f.permission.promise
      expect(answer.behavior).toBe(optionId)
      if (optionId === 'allow')
        expect(answer.updatedInput).toEqual({ file_path: 'fixture' })
    }
    f.frame(f.result([a], 'done', 1))
    await turn
    if (optionId === 'withdraw')
      expect(f.sent.filter((m) => m.type === 'control_response')).toHaveLength(
        0,
      )
  }
})

test('Claude keeps project secrets off argv, refuses a rejected grant and drops a revoked turn', async () => {
  const control = {
    url: 'http://127.0.0.1:9999/mcp',
    token: 'fixture-secret',
    guidance: 'Worker role',
  }
  const f = fixture()
  const peer = await openClaude({
    ...f.options,
    control,
    history: 'confirmed',
    previous: randomUUID(),
    sourceCwd: '/source',
  })
  expect(f.commands.flat()).toContain('Worker role')
  expect(f.commands.flat()).toContain('off')
  expect(f.commands.flat().join(' ')).not.toContain(control.token)
  expect(f.sent.at(-1)?.request).toMatchObject({
    subtype: 'mcp_set_servers',
    servers: {
      vela_runtime: { headers: { Authorization: 'Bearer fixture-secret' } },
    },
  })
  const pending = peer.prompt(input('active'), () => {})
  f.lifetime.abort(Error('Expired grant'))
  await expect(pending).rejects.toThrow('Expired grant')
  expect(await peer.steer(input('late'))).toBe(false)
  const denied = fixture()
  denied.state.registration = false
  await expect(openClaude({ ...denied.options, control })).rejects.toThrow(
    'register Vela',
  )
  expect(denied.sent.filter((m) => m.type === 'user')).toHaveLength(0)
})

test('Claude does not retry uncertain sends or project failed provider errors into replies', async () => {
  const f = fixture()
  const peer = await openClaude(f.options)
  const a = input('a'),
    b = input('b')
  const turn = peer.prompt(a, () => {})
  f.start(a)
  await peer.steer(b)
  f.frame({
    type: 'result',
    uuid: randomUUID(),
    subtype: 'success',
    user_message_uuids: [a.id, randomUUID()],
  })
  await expect(turn).rejects.toThrow('ambiguous')
  expect(f.sent.filter((m) => m.type === 'user')).toHaveLength(2)
  const g = fixture()
  const other = await openClaude(g.options)
  const text: string[] = []
  const failed = other.prompt(a, (_, t) => text.push(t))
  g.start(a)
  g.frame({
    ...g.result(
      [a],
      'Model overloaded (Bearer sensitive-tok, sk-ant-secret1234)',
      0,
    ),
    is_error: true,
  })
  const result = await failed
  expect(result.status).toBe('failed')
  expect(result.replyText).toBeUndefined()
  expect(result.error).toContain('Model overloaded')
  expect(JSON.stringify(result)).not.toContain('sensitive-tok')
  expect(JSON.stringify(result)).not.toContain('sk-ant-secret1234')
  expect(text).toEqual([])
})

test('Claude channel credentials permit named external providers and Enterprise, refuse an ambiguous status before launch', async () => {
  for (const identity of [
    { apiProvider: 'bedrock', apiKeySource: 'none' },
    {
      apiProvider: 'firstParty',
      apiKeySource: 'none',
      subscriptionType: 'enterprise',
    },
    { apiProvider: 'firstParty', apiKeySource: 'apiKeyHelper' },
  ]) {
    const f = fixture()
    f.options.channel = true
    Object.assign(f.state.account, identity)
    Object.assign(f.state.auth, identity)
    await openClaude(f.options)
    expect(f.commands.flat()).not.toContain('--bare')
  }
  for (const identity of [
    { subscriptionType: 'max' },
    { tokenSource: 'unknown' },
    { apiProvider: 'unknown' },
  ]) {
    const f = fixture()
    f.options.channel = true
    Object.assign(f.state.auth, { apiKeySource: 'none' }, identity)
    await expect(openClaude(f.options)).rejects.toThrow('credentials')
    expect(f.commands).toEqual([['auth', 'status', '--json']])
  }
})

test('Claude rejects legacy bindings and does not replay an uncertain UUID when the stream closes', async () => {
  const f = fixture()
  await expect(
    openClaude({ ...f.options, previous: randomUUID() }),
  ).rejects.toThrow('native Claude history marker')
  expect(f.commands).toHaveLength(0)
  const peer = await openClaude(f.options)
  const a = input('uncertain')
  const pending = peer.prompt(a, () => {})
  f.lifetime.abort(Error('stream lost'))
  await expect(pending).rejects.toThrow('stream lost')
  await expect(peer.prompt(a, () => {})).rejects.toThrow('stream lost')
  expect(f.sent.filter((m) => m.type === 'user')).toHaveLength(1)
})

test('Claude preserves distinct answers with identical text for the shared combined reply', async () => {
  const f = fixture()
  const peer = await openClaude(f.options)
  const a = input('first'),
    b = input('second')
  const parts: NativeResult[] = []
  const pending = peer.prompt(a, () => {}, undefined, {
    result: (part) => parts.push(part),
    reasoning: () => {},
  })
  f.start(a)
  expect(await peer.steer(b)).toBe(true)
  const first = f.result([a], 'same', 1)
  f.frame(first)
  f.frame(first)
  f.start(b)
  const second = f.result([b], 'same', 2)
  f.frame(second)
  parts.push(await pending)
  expect(parts.map((part) => part.replyText)).toEqual(['same', 'same'])
  expect(parts.map((part) => part.resultId)).toEqual([first.uuid, second.uuid])
  expect(parts.map((part) => part.report?.cost?.amount)).toEqual([1, 1])
})

test('Claude preserves UTF-8 across split frames and ignores blank lines', async () => {
  const f = fixture()
  const peer = await openClaude(f.options)
  const a = input('split')
  const text: string[] = []
  const turn = peer.prompt(a, (_, value) => text.push(value))
  f.start(a)
  const bytes = Buffer.from(
    `\n\r\n${JSON.stringify(f.result([a], '🌱', 1))}\r\n`,
  )
  const split = bytes.indexOf('🌱') + 1
  f.output.write(bytes.subarray(0, split))
  await new Promise<void>((resolve) => setImmediate(resolve))
  f.output.write(bytes.subarray(split))
  expect((await turn).replyText).toBe('🌱')
  expect(text).toEqual(['🌱'])
})

test('Claude rejects malformed frames without exposing the provider body', async () => {
  for (const [line, diagnostic] of [
    ['private-provider-body {', 'Claude returned invalid stream JSON'],
    ['"private-provider-body"', 'Claude returned an invalid stream frame'],
    [
      '{"type":"control_response","response":{"request_id":"private-provider-body"}}',
      'Claude returned an invalid stream frame',
    ],
  ] as const) {
    const f = fixture()
    const peer = await openClaude(f.options)
    const deltas: string[] = []
    const turn = peer.prompt(input('malformed'), (_, value) =>
      deltas.push(value),
    )
    f.output.write(`${line}\n`)
    await expect(turn).rejects.toThrow(diagnostic)
    const reason = f.lifetime.signal.reason
    expect(reason.message).toBe(diagnostic)
    expect(reason.stack).not.toContain('private-provider-body')
    expect(reason.cause).toBeUndefined()
    expect(deltas).toEqual([])
  }
})

test('Claude surfaces sanitized control rejections, result errors, assistant error fallback and wraps validation errors', async () => {
  const f = fixture()
  f.state.setModelError = 'Unknown model foo; Authorization: Bearer tok123456'
  const peer = await openClaude(f.options)
  const modelErr = await peer.set('model', 'foo').catch((error: Error) => error)
  expect((modelErr as Error).message).toContain('set_model')
  expect((modelErr as Error).message).toContain('Unknown model foo')
  expect((modelErr as Error).message).not.toContain('tok123456')

  const denied = fixture()
  denied.state.registration = {
    errors: { vela_runtime: 'refused with fixture-secret and Bearer tok999' },
  }
  const grantErr = await openClaude({
    ...denied.options,
    control: {
      url: 'http://127.0.0.1:9999/mcp',
      token: 'fixture-secret',
      guidance: 'Worker',
    },
  }).catch((error: Error) => error)
  expect((grantErr as Error).message).toContain('register Vela')
  expect((grantErr as Error).message).toContain('refused with')
  expect((grantErr as Error).message).not.toContain('fixture-secret')
  expect((grantErr as Error).message).not.toContain('tok999')

  const a = input('a')
  const errTurn = peer.prompt(a, () => {})
  f.start(a)
  f.frame({
    type: 'result',
    uuid: randomUUID(),
    subtype: 'error_during_execution',
    is_error: true,
    errors: ['Rate limit hit', 'api_key=sk-12345678'],
    user_message_uuids: [a.id],
  })
  const errRes = await errTurn
  expect(errRes.status).toBe('failed')
  expect(errRes.error).toContain('Rate limit hit')
  expect(errRes.error).not.toContain('sk-12345678')

  const b = input('b')
  const asstTurn = peer.prompt(b, () => {})
  f.start(b)
  f.frame({ type: 'assistant', error: 'overloaded', message: { content: [] } })
  f.frame({
    type: 'result',
    uuid: randomUUID(),
    subtype: 'success',
    is_error: true,
    user_message_uuids: [b.id],
  })
  const asstRes = await asstTurn
  expect(asstRes.status).toBe('failed')
  expect(asstRes.error).toContain('overloaded')

  const c = input('c')
  const longTurn = peer.prompt(c, () => {})
  f.start(c)
  f.frame({
    ...f.result([c], 'e'.repeat(500), 0),
    is_error: true,
  })
  const longRes = await longTurn
  const prefix = 'Claude Code failed to complete the request: '
  expect(longRes.error?.startsWith(prefix)).toBe(true)
  expect(longRes.error!.length).toBeLessThanOrEqual(prefix.length + 300)

  const effortErr = await peer
    .set('thought_level', 'bogus-secret-level')
    .catch((error: Error) => error)
  expect((effortErr as Error).name).toBe('Error')
  expect((effortErr as Error).message).not.toContain('bogus-secret-level')

  const badProbe = fixture()
  badProbe.state.models = [{ value: '' }]
  const probeErr = await probeClaude(badProbe.options).catch(
    (error: Error) => error,
  )
  expect((probeErr as Error).name).toBe('Error')
  expect((probeErr as Error).message).toContain(
    'Invalid Claude initialize models response',
  )

  const badIdPeer = await openClaude(fixture().options)
  const badIdErr = await badIdPeer
    .prompt({ ...input('x'), id: 'not-a-uuid' }, () => {})
    .catch((error: Error) => error)
  expect((badIdErr as Error).name).toBe('Error')
  expect((badIdErr as Error).message).toBe('Invalid Claude input UUID')
})

test('Claude failed or unconfirmed cancel fails the wire instead of wedging the session', async () => {
  const b = input('B')
  for (const setup of [
    {
      label: 'non-empty still_queued',
      configure: (state: ReturnType<typeof fixture>['state']) => {
        state.interruptResponse = { still_queued: [b.id] }
      },
      expected: 'Claude did not confirm queue cancellation',
      noopRevoke: false,
    },
    {
      label: 'rejected interrupt',
      configure: (state: ReturnType<typeof fixture>['state']) => {
        state.interruptError = 'interrupt unsupported'
      },
      expected: 'Claude rejected interrupt: interrupt unsupported',
      noopRevoke: true,
    },
    {
      label: 'missing still_queued',
      configure: (state: ReturnType<typeof fixture>['state']) => {
        state.interruptResponse = {}
      },
      expected: 'Claude did not confirm queue cancellation',
      noopRevoke: false,
    },
  ]) {
    const f = fixture()
    setup.configure(f.state)
    const peer = await openClaude({
      ...f.options,
      ...(setup.noopRevoke && { revoke: () => {} }),
    })
    const a = input(`A-${setup.label}`)
    const turn = peer.prompt(a, () => {})
    const turnSettled = turn.catch((error: Error) => error)
    f.start(a)
    await expect(peer.cancel()).rejects.toThrow(setup.expected)
    await expect(peer.cancel()).resolves.toBeUndefined()
    const nextErr = await peer
      .prompt(input('C'), () => {})
      .catch((error: Error) => error)
    expect((nextErr as Error).message).not.toContain(
      'already has an active turn',
    )
    expect((nextErr as Error).message).toContain(setup.expected)
    const turnErr = await Promise.race([
      turnSettled,
      Bun.sleep(100).then(() => Error('turn remained wedged')),
    ])
    expect(turnErr).toBeInstanceOf(Error)
    expect((turnErr as Error).message).toContain(setup.expected)
  }
})
