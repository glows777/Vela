import { expect, test } from 'bun:test'
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  type CreateRuntimeOptions,
  createRuntime,
  type LocalVelaRuntime,
  type ProviderDefinition,
} from '@glows777/vela'
import { createFauxModel, fauxText, tempDir } from '@glows777/vela/testing'

function setup() {
  const dir = tempDir()
  const a = join(dir.path, 'A')
  const b = join(dir.path, 'B')
  const agentDir = join(dir.path, 'user')
  mkdirSync(agentDir, { recursive: true })
  const writeSettings = (cwd: string, values: object) => {
    mkdirSync(join(cwd, '.vela'), { recursive: true })
    writeFileSync(join(cwd, '.vela/config.json'), JSON.stringify(values))
  }
  writeSettings(a, {
    model: 'fake/a',
    thinkingLevel: 'low',
    limits: { maxRetries: 1 },
    autoCompaction: true,
  })
  writeSettings(b, {
    model: 'fake/b',
    thinkingLevel: 'high',
    limits: { maxRetries: 4, maxInputTokens: 8000 },
    autoCompaction: false,
  })
  const models = Object.fromEntries(
    ['a', 'b', 'manual', 'explicit'].map((id) => [
      id,
      createFauxModel({
        modelId: id,
        responses: Array.from({ length: 20 }, () => fauxText(id)),
      }),
    ]),
  )
  const provider: ProviderDefinition = {
    models: Object.keys(models).map((id) => ({ id, contextWindow: 100_000 })),
    createModel: (id) => models[id]!,
  }
  const hosts: LocalVelaRuntime[] = []
  const host = (options: Partial<CreateRuntimeOptions> = {}) => {
    const runtime = createRuntime({
      agentDir,
      hostEnv: {},
      mcp: false,
      providers: { fake: provider },
      trustOverride: () => true,
      ...options,
    })
    hosts.push(runtime)
    return runtime
  }
  const runTurn = async (
    runtime: LocalVelaRuntime,
    sessionId: string,
    text: string,
  ) => {
    await runtime.prompt(sessionId, { text })
    await runtime.waitForIdle(sessionId)
  }
  return {
    a,
    b,
    dir,
    models,
    host,
    runTurn,
    writeSettings,
    cleanup: async () => {
      for (const runtime of hosts) await runtime.dispose()
      dir.cleanup()
    },
  }
}

test('project defaults route actual A/B requests and preserve project limits after a manual model switch', async () => {
  const t = setup()
  try {
    const runtime = t.host()
    await runtime.ready()
    await runtime.sessions.create({
      id: 'a',
      location: { environment: 'local', cwd: t.a },
    })
    await runtime.sessions.create({
      id: 'b',
      location: { environment: 'local', cwd: t.b },
    })
    await t.runTurn(runtime, 'a', 'from A')
    await t.runTurn(runtime, 'b', 'from B')
    expect((await runtime.sessions.get('a'))?.leafMessageId).toBeTruthy()
    expect(t.models.a!.calls[0]!.lastUserText).toBe('from A')
    expect(t.models.b!.calls[0]!.lastUserText).toBe('from B')
    const snapA = await runtime.sessions.inspect('a')
    const snapB = await runtime.sessions.inspect('b')
    expect(snapA.thinkingLevel).toBe('low')
    expect(snapB.thinkingLevel).toBe('high')
    expect(snapA.limits.maxRetries).toBe(1)
    expect(snapB.limits.maxRetries).toBe(4)
    expect(snapB.limits.maxInputTokens).toBe(8000)

    await runtime.sessions.setModel('b', 'fake/manual')
    await t.runTurn(runtime, 'b', 'manual B')
    expect(t.models.manual!.calls[0]!.lastUserText).toBe('manual B')
    const snapBAfter = await runtime.sessions.inspect('b')
    expect(snapBAfter.limits.maxRetries).toBe(4)
    expect(snapBAfter.limits.maxInputTokens).toBe(8000)
  } finally {
    await t.cleanup()
  }
})

test('manual and explicit session selections beat project defaults before first preparation', async () => {
  const t = setup()
  try {
    const runtime = t.host()
    await runtime.ready()
    await runtime.sessions.create({
      id: 'manual',
      location: { environment: 'local', cwd: t.b },
    })
    await runtime.sessions.setModel('manual', 'fake/manual')
    await runtime.sessions.setThinkingLevel('manual', 'off')
    await t.runTurn(runtime, 'manual', 'manual before prepare')
    expect(t.models.manual!.calls[0]!.lastUserText).toBe(
      'manual before prepare',
    )
    expect((await runtime.sessions.inspect('manual')).thinkingLevel).toBe('off')

    await runtime.sessions.create({
      id: 'explicit',
      location: { environment: 'local', cwd: t.b },
      model: 'fake/explicit',
      thinkingLevel: 'medium',
    })
    await t.runTurn(runtime, 'explicit', 'explicit session')
    expect(t.models.explicit!.calls[0]!.lastUserText).toBe('explicit session')
    expect((await runtime.sessions.inspect('explicit')).thinkingLevel).toBe(
      'medium',
    )
    expect(t.models.b!.calls).toHaveLength(0)
  } finally {
    await t.cleanup()
  }
})

test('explicit session overrides and host limits beat project defaults, while saved model and thinking remain selections on resume', async () => {
  const t = setup()
  try {
    const first = t.host({
      limits: { maxRetries: 7 },
      autoCompaction: true,
    })
    await first.ready()
    await first.sessions.create({
      id: 'saved',
      location: { environment: 'local', cwd: t.b },
    })
    await first.sessions.configure('saved', {
      model: 'fake/explicit',
      thinkingLevel: 'medium',
    })
    await t.runTurn(first, 'saved', 'host explicit')
    expect(t.models.explicit!.calls[0]!.lastUserText).toBe('host explicit')
    const snapFirst = await first.sessions.inspect('saved')
    expect(snapFirst.thinkingLevel).toBe('medium')
    expect(snapFirst.limits.maxRetries).toBe(7)
    expect(snapFirst.limits.maxInputTokens).toBe(8000)

    await first.sessions.setModel('saved', 'fake/manual')
    await first.sessions.setThinkingLevel('saved', 'off')
    await t.runTurn(first, 'saved', 'save choice')
    await first.dispose()

    const second = t.host()
    await second.ready()
    await t.runTurn(second, 'saved', 'after resume')
    const snapResumed = await second.sessions.inspect('saved')
    expect(snapResumed.cwd).toBe(t.b)
    expect(snapResumed.modelInfo?.ref).toBe('fake/manual')
    expect(snapResumed.thinkingLevel).toBe('off')
    expect(t.models.manual!.calls.at(-1)!.lastUserText).toBe('after resume')
    expect(t.models.b!.calls).toHaveLength(0)
    await second.dispose()

    const third = t.host()
    await third.ready()
    await third.sessions.configure('saved', {
      model: 'fake/explicit',
      thinkingLevel: 'low',
    })
    await t.runTurn(third, 'saved', 'explicit resume selection')
    const snapOverridden = await third.sessions.inspect('saved')
    expect(snapOverridden.modelInfo?.ref).toBe('fake/explicit')
    expect(snapOverridden.thinkingLevel).toBe('low')
    expect(t.models.explicit!.calls.at(-1)!.lastUserText).toBe(
      'explicit resume selection',
    )
  } finally {
    await t.cleanup()
  }
})

test('updating group defaults affects work sessions created afterwards, not prepared or pending work sessions', async () => {
  const t = setup()
  try {
    const runtime = t.host()
    await runtime.ready()
    const hubB = await runtime.sessions.create({
      kind: 'hub',
      name: 'B',
      location: { environment: 'local', cwd: t.b },
    })
    const rootB = await runtime.bindings.upsert({
      channel: 'lark',
      externalId: 'oc_defaults_b',
      kind: 'group',
      sessionId: hubB.id,
      enabled: true,
      config: { cwd: t.b },
    })
    await runtime.sessions.create({
      id: 'prepared',
      parentSessionId: hubB.id,
      kind: 'work',
    })
    await runtime.sessions.create({
      id: 'pending',
      parentSessionId: hubB.id,
      kind: 'work',
    })
    await t.runTurn(runtime, 'prepared', 'before defaults')

    await runtime.bindings.upsert({
      ...rootB,
      config: {
        cwd: t.b,
        defaultModel: 'fake/explicit',
        defaultThinkingLevel: 'off',
      },
    })
    await runtime.sessions.create({
      id: 'fresh',
      parentSessionId: hubB.id,
      kind: 'work',
    })

    await t.runTurn(runtime, 'prepared', 'old prepared')
    await t.runTurn(runtime, 'pending', 'old pending')
    await t.runTurn(runtime, 'fresh', 'new defaults')
    expect(t.models.b!.calls.map((call) => call.lastUserText)).toEqual([
      'before defaults',
      'old prepared',
      'old pending',
    ])
    expect(t.models.explicit!.calls.map((call) => call.lastUserText)).toEqual([
      'new defaults',
    ])
    expect((await runtime.sessions.inspect('prepared')).thinkingLevel).toBe(
      'high',
    )
    expect((await runtime.sessions.inspect('pending')).thinkingLevel).toBe(
      'high',
    )
    expect((await runtime.sessions.inspect('fresh')).thinkingLevel).toBe('off')
  } finally {
    await t.cleanup()
  }
})

test('local project shellPath selects the real A/B shell wrapper for SDK bash', async () => {
  const t = setup()
  try {
    const marker = join(t.dir.path, 'shells.log')
    for (const [cwd, label] of [
      [t.a, 'A'],
      [t.b, 'B'],
    ] as const) {
      const wrapper = join(cwd, 'shell-wrapper')
      writeFileSync(
        wrapper,
        `#!/bin/sh\nprintf '%s\\n' '${label}' >> '${marker}'\nexec /bin/bash "$@"\n`,
      )
      chmodSync(wrapper, 0o755)
      t.writeSettings(cwd, {
        model: `fake/${label.toLowerCase()}`,
        shellPath: wrapper,
      })
    }
    const runtime = t.host()
    await runtime.ready()
    await runtime.sessions.create({
      id: 'shell-a',
      location: { environment: 'local', cwd: t.a },
    })
    await runtime.sessions.create({
      id: 'shell-b',
      location: { environment: 'local', cwd: t.b },
    })
    const resultA = await runtime.sessions.execBash('shell-a', 'pwd')
    const resultB = await runtime.sessions.execBash('shell-b', 'pwd')
    expect(resultA.output.trim()).toBe(t.a)
    expect(resultB.output.trim()).toBe(t.b)
    expect(readFileSync(marker, 'utf8').trim().split('\n')).toEqual(['A', 'B'])
  } finally {
    await t.cleanup()
  }
})
