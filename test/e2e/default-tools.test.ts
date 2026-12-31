import { afterEach, expect, spyOn, test } from 'bun:test'
import { join } from 'node:path'
import {
  cleanupTestVelas,
  createFauxModel,
  createTestVela,
  fauxText,
  fauxToolCall,
  tempDir,
} from '@glows777/vela/testing'
import {
  createRuntime,
  type RuntimeSessionOverride,
} from '../../packages/vela/src/index.ts'

afterEach(cleanupTestVelas)

/** Tools declared on the first request of a standalone session. */
async function requestTools(
  session: Pick<
    RuntimeSessionOverride,
    'tools' | 'noExtensions' | 'extensions'
  > = {},
  owner: string[] = [],
  workspace: string[] = [],
  trusted = true,
): Promise<string[]> {
  const dir = tempDir()
  const agentDir = join(dir.path, 'owner')
  await Bun.write(
    join(agentDir, 'config.json'),
    JSON.stringify({ extensions: owner }),
  )
  await Bun.write(
    join(dir.path, '.vela/config.json'),
    JSON.stringify({ extensions: workspace }),
  )
  const model = createFauxModel({ responses: [fauxText('ok')] })
  const runtime = createRuntime({
    agentDir,
    hostEnv: {},
    mcp: false,
    trustOverride: () => trusted,
    defaultModel: model,
  })
  try {
    await runtime.ready()
    await runtime.sessions.create({
      id: 'default',
      location: { environment: 'local', cwd: dir.path },
    })
    await runtime.sessions.configure('default', {
      cwd: dir.path,
      ...session,
    })
    await runtime.prompt('default', { text: 'hi' })
    await runtime.waitForIdle('default')
    return model.calls[0]!.tools
  } finally {
    await runtime.dispose()
    dir.cleanup()
  }
}

const core = ['read', 'bash', 'edit', 'write']

test('standalone requests declare exactly four tools with or without extensions', async () => {
  expect(await requestTools()).toEqual(core)
  expect(await requestTools({ noExtensions: true })).toEqual(core)
})

test('builtin switches follow owner, trusted workspace, then session order', async () => {
  const owner = ['builtin:search', '+builtin:memory', '-builtin:todo']
  const workspace = ['-builtin:memory', '+builtin:todo', '-builtin:search']
  expect(await requestTools({}, owner, workspace, false)).toEqual([
    ...core,
    'ls',
    'grep',
    'find',
    'memory',
  ])
  expect(await requestTools({}, owner, workspace)).toEqual([...core, 'todo'])
  expect(
    await requestTools(
      { extensions: ['-builtin:todo', 'builtin:memory'] },
      owner,
      workspace,
    ),
  ).toEqual([...core, 'memory'])
  expect(
    await requestTools(
      { noExtensions: true, extensions: ['builtin:automation'] },
      owner,
      workspace,
    ),
  ).toEqual([...core, 'timers'])
  expect(await requestTools({ extensions: ['builtin:collaboration'] })).toEqual(
    [...core, 'wait_for_input', 'send_file'],
  )
  expect(await requestTools({ tools: ['+memory', '+web_fetch'] })).toEqual([
    ...core,
    'memory',
    'web_fetch',
  ])
})

test('`+name` turns a default-off tool back on and `-name` turns a default tool off', async () => {
  expect(await requestTools({ noExtensions: true, tools: ['+grep'] })).toEqual([
    ...core,
    'grep',
  ])
  expect(await requestTools({ tools: ['-bash'] })).toEqual([
    'read',
    'edit',
    'write',
  ])
})

test('shared exclusions apply only where a collaboration tool is available', async () => {
  const dir = tempDir()
  const agentDir = join(dir.path, 'owner')
  await Bun.write(
    join(agentDir, 'config.json'),
    JSON.stringify({
      extensions: ['-builtin:memory'],
      tools: ['-session_start', '-wait_for_input', '-memory'],
    }),
  )
  const model = createFauxModel({ responses: [fauxText('ok'), fauxText('ok')] })
  const runtime = createRuntime({
    agentDir,
    defaultModel: model,
    mcp: false,
    hostEnv: {},
  })
  try {
    await runtime.ready()
    const hubSession = await runtime.sessions.create({
      kind: 'hub',
      name: 'shared',
      location: { environment: 'local', cwd: dir.path },
    })
    const plain = await runtime.sessions.create({
      location: { environment: 'local', cwd: dir.path },
    })
    for (const id of [plain.id, hubSession.id]) {
      await runtime.sessions.inspect(id)
      await runtime.sessions.configure(id, {
        excludeTools: ['session_mess*', 'skip_reply'],
      })
      await runtime.prompt(id, { text: 'hi' })
      await runtime.waitForIdle(id)
    }
    expect(model.calls[0]!.tools).toEqual(core)
    const hub = model.calls[1]!.tools
    expect(hub).toContain('session_forward')
    for (const name of [
      'session_start',
      'wait_for_input',
      'session_message',
      'skip_reply',
      'memory',
    ])
      expect(hub).not.toContain(name)
    for (const override of [
      { tools: ['-session_strat'] },
      { excludeTools: ['session_strat'] },
    ]) {
      await expect(
        runtime.sessions.configure(plain.id, override),
      ).rejects.toThrow('Unknown tool: session_strat')
    }
    for (const name of ['session_start', 'memory']) {
      await expect(
        runtime.sessions.configure(plain.id, { tools: [`+${name}`] }),
      ).rejects.toThrow(`Unknown tool: ${name}`)
    }
  } finally {
    await runtime.dispose()
    dir.cleanup()
  }
})

test('standalone, Hub, bound topic and DM keep role-scoped requests across restart', async () => {
  const dir = tempDir()
  const location = { environment: 'local', cwd: dir.path }
  const ids = ['plain', '', 'topic', 'dm']
  const model = createFauxModel({
    responses: Array.from({ length: 12 }, () => fauxText('ok')),
  })
  const requests = spyOn(model, 'doStream')
  try {
    for (const restart of [false, true]) {
      const runtime = createRuntime({
        agentDir: join(dir.path, 'owner'),
        defaultModel: model,
        mcp: false,
        hostEnv: {},
        extensions: [
          function select(api) {
            api.on('session_start', (_, { session }) => {
              if (session.id === 'topic')
                session.setActiveTools([
                  ...session.getActiveTools(),
                  'session_start',
                  'session_forward',
                ])
            })
          },
        ],
      })
      try {
        await runtime.ready()
        if (!restart) {
          const hubSession = await runtime.sessions.create({
            kind: 'hub',
            name: 'bound',
            location,
          })
          ids[1] = hubSession.id
          for (const id of ['plain', 'dm'])
            await runtime.sessions.create({ id, location })
          await runtime.sessions.create({
            id: 'topic',
            location,
            parentSessionId: hubSession.id,
            kind: 'topic',
          })
          const room = {
            channel: 'lark',
            kind: 'group',
            externalId: 'room',
          } as const
          await runtime.bindings.upsert({
            ...room,
            sessionId: ids[1],
            config: {
              cwd: dir.path,
              defaultTools: ['read', 'memory', 'timers'],
            },
          })
          await runtime.bindings.upsert({
            ...room,
            sessionId: 'topic',
            threadId: 'thread',
          })
          await runtime.bindings.upsert({
            channel: 'lark',
            sessionId: 'dm',
            kind: 'direct',
            externalId: 'dm',
          })
        }
        for (const id of restart ? ids : [...ids, ...ids]) {
          await runtime.prompt(id, { text: 'hi' })
          await runtime.waitForIdle(id)
        }
      } finally {
        await runtime.dispose()
      }
    }
    expect(model.calls).toHaveLength(12)
    const [plain, hub, topic, dm] = model.calls.map((c) => c.tools)
    expect(plain).toEqual(core)
    const shared = [
      'read',
      'memory',
      'session_list',
      'session_read',
      'session_message',
      'timers',
    ]
    expect(hub).toEqual([
      'read',
      'memory',
      'session_start',
      'session_forward',
      ...shared.slice(2),
      'skip_reply',
    ])
    expect(topic).toEqual([...shared, 'wait_for_input', 'skip_reply'])
    expect(dm).toEqual([
      ...core,
      'background_output',
      'background_stop',
      'todo',
      'memory',
      'web_fetch',
      'timers',
      'wait_for_input',
      'send_file',
      'skip_reply',
    ])
    for (const [i, call] of requests.mock.calls.entries()) {
      expect(call[0].tools).toEqual(
        requests.mock.calls[i % ids.length]![0].tools,
      )
      expect(model.calls[i]!.system).toBe(model.calls[i % ids.length]!.system)
    }
  } finally {
    requests.mockRestore()
    dir.cleanup()
  }
})

test('tool modifiers leave tools registered by extensions alone', async () => {
  const t = createTestVela({
    responses: [fauxText('ok')],
    session: { tools: ['+grep'] },
  })
  await t.run('hi')
  expect(t.model.calls[0]!.tools).toContain('memory')
  expect(t.model.calls[0]!.tools).toContain('grep')
  expect(t.model.calls[0]!.tools).not.toContain('find')
})

test('a model call to a default-off tool fails and names the tools it can call', async () => {
  const t = createTestVela({
    responses: [
      fauxToolCall('grep', { pattern: 'x' }),
      fauxText('grep is off'),
    ],
  })
  await t.run('search')
  const [end] = t.eventsOf('tool_finished')
  expect(end).toMatchObject({ toolName: 'grep', isError: true })
  expect(String(end?.result)).toContain("unavailable tool 'grep'")
  expect(String(end?.result)).toContain('read')
  expect(String(end?.result)).not.toMatch(/\bls\b/)
})
