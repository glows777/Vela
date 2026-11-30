import { afterEach, expect, test } from 'bun:test'
import { join } from 'node:path'
import { createRuntime } from '@glows777/vela'
import { wrapLanguageModel } from 'ai'
import { z } from 'zod'
import { openDatabase } from '../../packages/vela/src/db/sqlite.ts'
import type {
  ProviderDefinition,
  VelaLogger,
} from '../../packages/vela/src/driver/index.ts'
import { describeModel } from '../../packages/vela/src/providers/models/index.ts'
import { DEFAULT_LIMITS } from '../../packages/vela/src/shared/limits.ts'
import {
  createFauxModel,
  fauxText,
  fauxToolCall,
} from '../../packages/vela/src/testing/core/index.ts'
import {
  captureConsole,
  cleanupTestVelas,
  createTestVela,
  tempDir,
} from '../support/vela.ts'

afterEach(cleanupTestVelas)

/** A provider "fake": big has a 32k window and pricing, plain has no thinking; one faux per model */
function fakeProvider() {
  const big = createFauxModel({ modelId: 'big' })
  const plain = createFauxModel({ modelId: 'plain' })
  const provider: ProviderDefinition = {
    models: [
      {
        id: 'big',
        contextWindow: 32_768,
        cost: { input: 1_000_000, output: 0, cacheRead: 0, cacheWrite: 0 },
      },
      { id: 'plain', reasoning: false },
    ],
    createModel: (id) => {
      if (id === 'big') return big
      if (id === 'plain') return plain
      throw new Error(`unknown model ${id}`)
    },
  }
  return { big, plain, providers: { fake: provider } }
}

function warnings() {
  const lines: string[] = []
  const logger: VelaLogger = {
    debug() {},
    info() {},
    warn: (message) => lines.push(message),
    error: (message) => lines.push(message),
  }
  return { lines, logger }
}

test('a model chosen by name uses its provider, metadata and pricing', async () => {
  const { big, providers } = fakeProvider()
  big.push(fauxText('from big', { usage: { input: 3, output: 1 } }))
  const t = createTestVela({ model: 'fake/big', providers })
  await t.ready()

  expect((await t.runtime.models()).map((m) => m.ref)).toEqual([
    'fake/big',
    'fake/plain',
  ])
  const before = await t.runtime.sessions.inspect(t.sessionId)
  expect(before.modelInfo).toMatchObject({
    provider: 'fake',
    id: 'big',
    ref: 'fake/big',
    contextWindow: 32_768,
  })
  expect(before.limits.maxInputTokens).toBe(32_768 - 16_384)
  expect(before.usage.contextWindow).toBe(32_768)

  await t.run('Hello')
  expect(t.lastAssistantText()).toBe('from big')
  // Pricing from models.json beats the built-in price table: 3 input tokens × $1/token
  const after = await t.runtime.sessions.inspect(t.sessionId)
  expect(after.usage.totals.cost).toBeCloseTo(3)
})

test('switching models does not reprice the cache savings of earlier requests', async () => {
  const { big, plain, providers } = fakeProvider()
  big.push(fauxText('a', { usage: { input: 1000, output: 0 } }))
  const t = createTestVela({
    model: 'fake/big',
    providers: {
      fake: {
        ...providers.fake,
        models: [
          providers.fake.models![0]!,
          {
            id: 'plain',
            reasoning: false,
            cost: { input: 4_000_000, output: 0, cacheRead: 0, cacheWrite: 0 },
          },
        ],
      },
    },
  })
  await t.run('one')
  const before = (await t.runtime.sessions.inspect(t.sessionId)).usage.totals
  expect(before.savedCost ?? -1).toBeCloseTo(0)
  await t.runtime.sessions.setModel(t.sessionId, 'fake/plain')
  const after = (await t.runtime.sessions.inspect(t.sessionId)).usage.totals
  expect(after.cost).toBeCloseTo(before.cost ?? -1)
  expect(after.savedCost ?? -1).toBeCloseTo(0)
  expect(plain.calls).toHaveLength(0)
})

test('pricing follows the provider, not a shared model id', async () => {
  const { big, providers } = fakeProvider()
  const priced = createFauxModel({ modelId: 'big' })
  const free = createFauxModel({ modelId: 'big' })
  const usage = { usage: { input: 3, output: 0 } }
  big.push(fauxText('a', usage))
  priced.push(fauxText('b', usage))
  free.push(fauxText('c', usage))
  const t = createTestVela({
    model: 'fake/big',
    providers: {
      ...providers,
      priced: {
        models: [
          {
            id: 'big',
            cost: { input: 2_000_000, output: 0, cacheRead: 0, cacheWrite: 0 },
          },
        ],
        createModel: () => priced,
      },
      // Same model id but no pricing: not in the built-in price table either, so it adds no cost
      free: { createModel: () => free },
    },
  })

  await t.run('one')
  await t.runtime.sessions.setModel(t.sessionId, 'priced/big')
  await t.run('two')
  // Earlier requests keep their price at the time: 3×1 + 3×2
  const afterTwo = await t.runtime.sessions.inspect(t.sessionId)
  expect(afterTwo.usage.totals.cost).toBeCloseTo(9)
  await t.runtime.sessions.setModel(t.sessionId, 'free/big')
  await t.run('three')
  const afterThree = await t.runtime.sessions.inspect(t.sessionId)
  expect(afterThree.usage.totals.cost).toBeCloseTo(9)
  const db = openDatabase({ path: join(t.dataDir, 'vela.db'), readonly: true })
  try {
    const last = db.get<{ cost_usd: number | null }>(
      'SELECT cost_usd FROM usage_records WHERE session_id = ? ORDER BY created_at DESC LIMIT 1',
      t.sessionId,
    )
    expect(last?.cost_usd).toBeNull()
  } finally {
    db.close()
  }
})

test('setModel switches the model for the next prompt and recomputes limits', async () => {
  const { big, plain, providers } = fakeProvider()
  big.push(fauxText('big'))
  plain.push(fauxText('plain'))
  const t = createTestVela({ model: 'fake/big', providers })

  await t.run('one')
  await t.runtime.sessions.setModel(t.sessionId, 'fake/plain')
  await t.runtime.sessions.setThinkingLevel(t.sessionId, 'off')
  const snap = await t.runtime.sessions.inspect(t.sessionId)
  expect(snap.modelInfo?.ref).toBe('fake/plain')
  // plain has no window: back to the default limits
  expect(snap.limits.maxInputTokens).toBe(DEFAULT_LIMITS.maxInputTokens)
  expect(snap.usage.contextWindow).toBe(200_000)
  await t.run('two')

  expect(big.calls.map((c) => c.lastUserText)).toEqual(['one'])
  expect(plain.calls.map((c) => c.lastUserText)).toEqual(['two'])
  // The second model sees the full history
  expect(JSON.stringify(plain.calls[0]!.prompt)).toContain('one')

  await expect(
    t.runtime.sessions.setModel(t.sessionId, 'nope/x'),
  ).rejects.toThrow('No provider named nope')
  await expect(
    t.runtime.sessions.setModel(t.sessionId, 'fake'),
  ).rejects.toThrow('provider/id')
  expect((await t.runtime.sessions.inspect(t.sessionId)).modelInfo?.ref).toBe(
    'fake/plain',
  )
})

test('sessions pick models independently', async () => {
  const { big, plain, providers } = fakeProvider()
  big.push(fauxText('a'))
  plain.push(fauxText('b'))
  const t = createTestVela({ model: 'fake/big', providers })
  await t.ready()
  const other = await t.runtime.sessions.create({
    id: 'other',
    model: 'fake/plain',
    thinkingLevel: 'off',
    location: { environment: 'local', cwd: t.cwd },
  })

  await t.run('ask a')
  await t.runtime.prompt(other.id, { text: 'ask b' })
  await t.runtime.waitForIdle(other.id)
  expect(big.calls).toHaveLength(1)
  expect(plain.calls).toHaveLength(1)
})

test('thinking levels map to the reasoning call option', async () => {
  const { big, plain, providers } = fakeProvider()
  big.push(fauxText('1'), fauxText('2'), fauxText('3'), fauxText('4'))
  plain.push(fauxText('5'))
  const t = createTestVela({ model: 'fake/big', providers })

  await t.run('default')
  await t.runtime.sessions.setThinkingLevel(t.sessionId, 'high')
  await t.run('high')
  await t.runtime.sessions.setThinkingLevel(t.sessionId, 'max')
  await t.run('max')
  await t.runtime.sessions.setThinkingLevel(t.sessionId, 'off')
  await t.run('off')
  // A model declared without thinking: off sends no reasoning
  await t.runtime.sessions.setModel(t.sessionId, 'fake/plain')
  await t.run('plain')

  expect(big.calls.map((c) => c.reasoning)).toEqual([
    'medium',
    'high',
    'max',
    'none',
  ])
  expect(plain.calls[0]!.reasoning).toBeUndefined()
  await expect(
    t.runtime.sessions.setThinkingLevel(t.sessionId, 'huge' as never),
  ).rejects.toThrow()
})

test('a thinking level changed during a run keeps the current run consistent and applies on the next turn', async () => {
  const { big, providers } = fakeProvider()
  big.push(
    fauxToolCall('thinking_switch', {}),
    fauxText('done'),
    fauxText('next'),
  )
  let changeLevel: () => Promise<unknown> = async () => {}
  const t = createTestVela({
    model: 'fake/big',
    providers,
    extensions: [
      function thinking(vela) {
        vela.registerTool({
          name: 'switch',
          description: 'Change the thinking level',
          inputSchema: z.object({}),
          execute: async () => {
            await changeLevel()
            return 'changed'
          },
        })
      },
    ],
  })
  changeLevel = () => t.runtime.sessions.setThinkingLevel(t.sessionId, 'high')

  await t.run('change it while the tool runs')
  await t.run('next prompt')

  expect(big.calls.map((c) => c.reasoning)).toEqual([
    'medium',
    'medium',
    'high',
  ])
})

test('the Vela-level thinking level is the default for new sessions', async () => {
  const { big, providers } = fakeProvider()
  big.push(fauxText('ok'))
  const t = createTestVela({
    model: 'fake/big',
    providers,
    thinkingLevel: 'low',
  })
  await t.ready()
  expect((await t.runtime.sessions.inspect(t.sessionId)).thinkingLevel).toBe(
    'low',
  )
  await t.run('hi')
  expect(big.calls[0]!.reasoning).toBe('low')
})

test('a resumed session restores its model and thinking level', async () => {
  const dir = tempDir()
  try {
    const first = fakeProvider()
    const a = createTestVela({
      cwd: dir.path,
      model: 'fake/big',
      providers: first.providers,
    })
    await a.ready()
    await a.runtime.sessions.setModel(a.sessionId, 'fake/plain')
    await a.runtime.sessions.setThinkingLevel(a.sessionId, 'off')
    first.plain.push(fauxText('saved'))
    await a.run('save')
    await a.cleanup()

    const second = fakeProvider()
    second.plain.push(fauxText('resumed'))
    const b = createTestVela({
      cwd: dir.path,
      model: 'fake/big',
      providers: second.providers,
    })
    await b.ready()
    const snap = await b.runtime.sessions.inspect(b.sessionId)
    expect(snap.modelInfo?.ref).toBe('fake/plain')
    expect(snap.thinkingLevel).toBe('off')
    await b.run('continue')
    expect(second.plain.calls).toHaveLength(1)
    expect(second.big.calls).toHaveLength(0)
    await b.cleanup()
  } finally {
    dir.cleanup()
  }
})

test("a fork keeps the copied branch model and thinking level, not the parent's current ones", async () => {
  const a = createFauxModel({ modelId: 'a' })
  const b = createFauxModel({ modelId: 'b' })
  const t = createTestVela({
    model: 'p/a',
    thinkingLevel: 'low',
    providers: { p: { createModel: (id) => (id === 'b' ? b : a) } },
  })
  a.push(fauxText('first'), fauxText('fork answer'))
  b.push(fauxText('second'))
  await t.run('one')
  const entries = (
    await t.runtime.sessions.inspect(t.sessionId, { includeEntries: true })
  ).entries
  const first = entries.find(
    (entry) => entry.type === 'message' && entry.message.role === 'assistant',
  )
  await t.runtime.sessions.setModel(t.sessionId, 'p/b')
  await t.runtime.sessions.setThinkingLevel(t.sessionId, 'high')
  await t.run('two')

  const forked = await t.runtime.sessions.fork(t.sessionId, first!.id, {
    position: 'at',
    sessionId: 'forked',
  })
  const forkSnap = await t.runtime.sessions.inspect(forked.sessionId!)
  expect(forkSnap.modelInfo?.ref).toBe('p/a')
  expect(forkSnap.thinkingLevel).toBe('low')
  await t.runtime.prompt(forked.sessionId!, { text: 'three' })
  await t.runtime.waitForIdle(forked.sessionId!)
  expect(a.calls).toHaveLength(2)
  expect(a.calls[1]!.reasoning).toBe('low')
  expect(b.calls).toHaveLength(1)
})

test('a clone takes the model and thinking level chosen after the last message', async () => {
  const a = createFauxModel({ modelId: 'a' })
  const b = createFauxModel({ modelId: 'b' })
  const t = createTestVela({
    model: 'p/a',
    thinkingLevel: 'low',
    providers: { p: { createModel: (id) => (id === 'b' ? b : a) } },
  })
  a.push(fauxText('first'))
  b.push(fauxText('clone answer'))
  await t.run('one')
  await t.runtime.sessions.setModel(t.sessionId, 'p/b')
  await t.runtime.sessions.setThinkingLevel(t.sessionId, 'high')

  const cloned = await t.runtime.sessions.clone(t.sessionId, {
    sessionId: 'cloned',
  })
  const snap = await t.runtime.sessions.inspect(cloned.sessionId!)
  expect(snap.modelInfo?.ref).toBe('p/b')
  expect(snap.thinkingLevel).toBe('high')
  await t.runtime.prompt(cloned.sessionId!, { text: 'two' })
  await t.runtime.waitForIdle(cloned.sessionId!)
  expect(a.calls).toHaveLength(1)
  expect(b.calls).toHaveLength(1)
  expect(b.calls[0]!.reasoning).toBe('high')
})

test('the thinking level is clamped to what the model supports', async () => {
  const { big, plain, providers } = fakeProvider()
  plain.push(fauxText('plain'))
  big.push(fauxText('big'))
  const t = createTestVela({ model: 'fake/plain', providers })
  await t.ready()
  const initial = await t.runtime.sessions.inspect(t.sessionId)
  expect(initial.availableThinkingLevels).toEqual(['off'])
  expect(await t.runtime.sessions.setThinkingLevel(t.sessionId, 'high')).toBe(
    'off',
  )
  expect((await t.runtime.sessions.inspect(t.sessionId)).thinkingLevel).toBe(
    'off',
  )
  await t.run('Hello')
  expect(plain.calls[0]!.reasoning).toBeUndefined()
  // Switching to a model with thinking allows setting high
  await t.runtime.sessions.setModel(t.sessionId, 'fake/big')
  await t.runtime.sessions.setThinkingLevel(t.sessionId, 'high')
  expect((await t.runtime.sessions.inspect(t.sessionId)).thinkingLevel).toBe(
    'high',
  )
  await t.run('Again')
  expect(big.calls[0]!.reasoning).toBe('high')
})

test('levels missing from a thinkingLevelMap move to the nearest supported one', async () => {
  const model = createFauxModel({ modelId: 'mapped' })
  const t = createTestVela({
    model: 'fake/mapped',
    providers: {
      fake: {
        models: [
          {
            id: 'mapped',
            reasoning: true,
            thinkingLevelMap: { off: null, minimal: null, xhigh: 'xhigh' },
          },
        ],
        createModel: () => model,
      },
    },
  })
  await t.ready()
  expect(
    (await t.runtime.sessions.inspect(t.sessionId)).availableThinkingLevels,
  ).toEqual(['low', 'medium', 'high', 'xhigh'])
  expect(await t.runtime.sessions.setThinkingLevel(t.sessionId, 'off')).toBe(
    'low',
  )
  expect((await t.runtime.sessions.inspect(t.sessionId)).thinkingLevel).toBe(
    'low',
  )
  expect(await t.runtime.sessions.setThinkingLevel(t.sessionId, 'max')).toBe(
    'xhigh',
  )
  expect((await t.runtime.sessions.inspect(t.sessionId)).thinkingLevel).toBe(
    'xhigh',
  )
})

test('a saved model that no longer resolves reports modelError on inspect', async () => {
  const dir = tempDir()
  try {
    const first = fakeProvider()
    first.plain.push(fauxText('saved'))
    const a = createTestVela({
      cwd: dir.path,
      model: 'fake/plain',
      thinkingLevel: 'off',
      providers: first.providers,
    })
    await a.ready()
    await a.runtime.sessions.setModel(a.sessionId, 'fake/plain')
    await a.run('save')
    await a.cleanup()

    const { logger } = warnings()
    const b = createTestVela({ cwd: dir.path, logger })
    await b.ready()
    const snap = await b.runtime.sessions.inspect(b.sessionId)
    expect(snap.modelError).toContain('No provider named fake')
    await b.cleanup()
  } finally {
    dir.cleanup()
  }
})

test('a model passed as an object is not saved with the session', async () => {
  const dir = tempDir()
  try {
    const a = createTestVela({ cwd: dir.path, responses: [fauxText('x')] })
    await a.run('hi')
    const row = openDatabase({
      path: `${a.dataDir}/vela.db`,
      readonly: true,
    })
    try {
      expect(
        row.get<{ model: string | null }>(
          "SELECT model FROM sessions WHERE id = 'default'",
        )?.model,
      ).toBeNull()
    } finally {
      row.close()
    }
    await a.cleanup()
  } finally {
    dir.cleanup()
  }
})

test('without a chosen model, the first provider with a credential supplies the model', async () => {
  const { big, providers } = fakeProvider()
  big.push(fauxText('ok'))
  const db = openDatabase({ path: ':memory:' })
  const none = createRuntime({
    ephemeral: true,
    extensions: ['-builtin:memory'],
    mcp: false,
  })
  const runtime = createRuntime({
    ephemeral: true,
    providers,
    extensions: ['-builtin:memory'],
    mcp: false,
    db,
  })
  try {
    await none.ready()
    await runtime.ready()
    const sNone = await none.sessions.create()
    const eventsNone: Array<{ type: string; status?: string; error?: string }> =
      []
    none.events.subscribe((e) => eventsNone.push(e))
    await none.prompt(sNone.id, { text: 'hi' })
    await none.waitForIdle(sNone.id)
    expect(eventsNone.find((e) => e.type === 'run_finished')).toMatchObject({
      status: 'failed',
      error: expect.stringContaining('No model configured'),
    })

    const session = await runtime.sessions.create()
    await runtime.prompt(session.id, { text: 'hi' })
    await runtime.waitForIdle(session.id)
    const snap = await runtime.sessions.inspect(session.id)
    expect(snap.modelInfo?.ref).toBe('fake/big')
    expect(big.calls).toHaveLength(1)
  } finally {
    await none.dispose()
    await runtime.dispose()
    db.close()
  }
})

test('/model lists and switches models; /thinking sets the level for the session', async () => {
  const { providers } = fakeProvider()
  const t = createTestVela({ model: 'fake/big', providers })

  const list = await captureConsole(() => t.command('/model'))
  expect(list.output).toContain('Current: fake/big')
  expect(list.output).toContain('* fake/big (33k)')
  expect(list.output).toContain('fake/plain (no thinking)')

  const bad = await captureConsole(() => t.command('/model nope/x'))
  expect(bad.output).toContain('No provider named nope')
  await captureConsole(() => t.command('/model fake/plain'))
  expect((await t.runtime.sessions.inspect(t.sessionId)).modelInfo?.ref).toBe(
    'fake/plain',
  )

  const clamped = await captureConsole(() => t.command('/thinking high'))
  expect(clamped.output).toContain(
    'fake/plain does not support high; using off',
  )
  await captureConsole(() => t.command('/model fake/big'))
  await captureConsole(() => t.command('/thinking high'))
  expect((await t.runtime.sessions.inspect(t.sessionId)).thinkingLevel).toBe(
    'high',
  )
  const wrong = await captureConsole(() => t.command('/thinking huge'))
  expect(wrong.output).toContain('Must be one of')
  expect((await t.runtime.sessions.inspect(t.sessionId)).thinkingLevel).toBe(
    'high',
  )
  expect(wrong.output).not.toContain('default')
})

test('an extension provider reads its /login credential per request, and an expiring OAuth token is refreshed once', async () => {
  const model = createFauxModel({ modelId: 'm' })
  model.push(fauxText('one'), fauxText('two'))
  const tokens: (string | undefined)[] = []
  let refreshes = 0
  const provider: ProviderDefinition = {
    oauth: {
      name: 'Sign in with Fake',
      login: async () => ({
        type: 'oauth',
        access: 'a1',
        refresh: 'r1',
        expires: Date.now() + 1000,
      }),
      async refresh(credential) {
        refreshes++
        return { ...credential, access: 'a2', expires: Date.now() + 3_600_000 }
      },
    },
    authSource: (credential) => credential && 'auth.json',
    createModel: (_id, ctx) =>
      wrapLanguageModel({
        model: model as never,
        middleware: {
          specificationVersion: 'v4',
          transformParams: async ({ params }) => {
            const credential = await ctx.credential()
            tokens.push(
              credential?.type === 'oauth' ? credential.access : undefined,
            )
            return params
          },
        },
      }),
  }
  const t = createTestVela({ providers: { fake: provider } })
  await t.ready()
  // Nothing from fake is available before signing in
  expect(await t.runtime.models()).toEqual([])
  expect(
    (await t.runtime.models({ all: true })).filter(
      (m) => m.provider === 'fake',
    ),
  ).toEqual([])
  await t.runtime.login('fake', 'oauth', {
    signal: new AbortController().signal,
    prompt: async () => '',
    notify: () => {},
  })
  await t.runtime.sessions.setModel(t.sessionId, 'fake/m')
  await t.run('first')
  await t.run('second')
  // The stored token expired within 5 minutes: refreshed before the first request, then reused
  expect(tokens).toEqual(['a2', 'a2'])
  expect(refreshes).toBe(1)
  expect(await t.runtime.logout('fake')).toEqual({ removed: true })
  expect(await t.runtime.logout('fake')).toEqual({ removed: false })
})

test('switching models drops an earlier model reasoning and keeps its own', async () => {
  const a = createFauxModel({ modelId: 'a' })
  const b = createFauxModel({ modelId: 'b' })
  const providers = {
    fake: {
      createModel: (id: string) => {
        if (id === 'a') return a
        if (id === 'b') return b
        throw new Error(`unknown model ${id}`)
      },
    },
  }
  a.push({ text: 'from a', reasoning: 'thinking of a' })
  b.push(fauxText('from b'))
  b.push(fauxText('from b after a resume'))
  a.push(fauxText('from a again'))
  const t = createTestVela({ model: 'fake/a', providers })

  await t.run('one')
  await t.runtime.sessions.setModel(t.sessionId, 'fake/b')
  await t.run('two')
  await t.cleanup({ keepDir: true })

  // A resumed session still knows which model wrote the reasoning of its history
  const resumed = createTestVela({ cwd: t.cwd, model: 'fake/b', providers })
  await resumed.run('three')
  await resumed.runtime.sessions.setModel(resumed.sessionId, 'fake/a')
  await resumed.run('four')

  const reasoningIn = (model: typeof a) =>
    model.calls.flatMap((call) =>
      call.prompt.flatMap((message) =>
        Array.isArray(message.content)
          ? message.content.flatMap((part) =>
              part.type === 'reasoning' ? [part.text] : [],
            )
          : [],
      ),
    )
  // The other model never receives it; the model that wrote it still gets it back
  expect(reasoningIn(b)).toEqual([])
  expect(reasoningIn(a)).toEqual(['thinking of a'])
})

test('a model switched during a run keeps the reasoning with the model of that run', async () => {
  const a = createFauxModel({ modelId: 'a' })
  const b = createFauxModel({ modelId: 'b' })
  let release!: () => void
  const blocked = new Promise<void>((resolve) => {
    release = resolve
  })
  const providers = {
    fake: {
      models: [{ id: 'a' }, { id: 'b', reasoning: false }],
      createModel: (id: string) => {
        if (id === 'a') return a
        if (id === 'b') return b
        throw new Error(`unknown model ${id}`)
      },
    },
  }
  a.push({
    reasoning: 'thinking of a',
    toolCalls: [{ name: 'wait_tool', input: {} }],
  })
  a.push(fauxText('from a'))
  const t = createTestVela({
    model: 'fake/a',
    providers,
    extensions: [
      function wait(vela) {
        vela.registerTool({
          name: 'tool',
          description: 'waits until the test lets it finish',
          inputSchema: z.object({}),
          execute: async () => {
            await blocked
            return 'done'
          },
        })
      },
    ],
  })

  const running = t.run('go')
  while (t.eventsOf('tool_started').length === 0) await Bun.sleep(1)
  // The run continues with the model it started with
  await t.runtime.sessions.setModel(t.sessionId, 'fake/b')
  release()
  await running

  // The second step still goes to A, and A gets its own reasoning back
  expect(JSON.stringify(a.calls[1]!.prompt).includes('thinking of a')).toBe(
    true,
  )
  // B has no thinking, but A, which serves this run, keeps the level it was started with
  expect(a.calls.map((c) => c.reasoning)).toEqual(['medium', 'medium'])
  // Both assistant messages of the run belong to A, not to the model chosen meanwhile
  const producer = describeModel(a).ref
  const snap = await t.runtime.sessions.inspect(t.sessionId, {
    includeEntries: true,
  })
  const producedBy = snap.entries.flatMap((entry) =>
    entry.type === 'message' && entry.message.role === 'assistant'
      ? [entry.producedBy]
      : [],
  )
  expect(producedBy).toEqual([producer, producer])
  // So the model chosen during the run does not get that run's reasoning afterwards
  b.push(fauxText('from b'))
  await t.run('after')
  expect(JSON.stringify(b.calls[0]!.prompt).includes('thinking of a')).toBe(
    false,
  )
})

test('selecting the same model ref again keeps its own reasoning', async () => {
  const a = createFauxModel({ modelId: 'a' })
  const providers = {
    fake: {
      createModel: (id: string) => {
        if (id === 'a') return a
        throw new Error(`unknown model ${id}`)
      },
    },
  }
  a.push({ text: 'from a', reasoning: 'thinking of a' })
  a.push(fauxText('from a again'))
  const t = createTestVela({ model: 'fake/a', providers })

  await t.run('one')
  await t.runtime.sessions.setModel(t.sessionId, 'fake/a')
  await t.run('two')

  expect(JSON.stringify(a.calls[1]!.prompt)).toContain('thinking of a')
})
