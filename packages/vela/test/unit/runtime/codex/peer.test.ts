import { afterEach, expect, test } from 'bun:test'
import {
  openCodex,
  probeCodex,
} from '../../../../src/driver/external/codex/index.ts'
import { items } from '../../../../src/driver/external/codex/items.ts'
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
  expect(updates).toMatchObject([
    { id: 'inline', returnedImages: [{ data: bytes }] },
    { id: 'file', returnedImages: [{ fileId: 'file-123' }] },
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
test('only a proven stale steer returns to Runtime, ambiguous RPC errors stay private', async () => {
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
    if (r.status === 'rejected')
      expect(String(r.reason)).not.toContain('secret-failure')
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
  await expect(peer.prompt(input('exit'), () => {})).rejects.toThrow()
})
