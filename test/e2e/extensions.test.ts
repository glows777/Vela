import { afterEach, expect, test } from 'bun:test'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { VelaExtension } from '@glows777/vela/extension-api'
import { jsonSchema } from 'ai'
import { z } from 'zod'
import { z as z3 } from 'zod/v3'
import { z as mini } from 'zod/v4/mini'
import confirmDangerous from '../../examples/extensions/confirm-dangerous.ts'
import { echoChannel } from '../../examples/extensions/echo-channel.ts'
import hello from '../../examples/extensions/hello-tool.ts'
import localProvider from '../../examples/extensions/local-provider.ts'
import today from '../../examples/extensions/prompt-section.ts'
import readOnlyReview from '../../examples/extensions/read-only-session.ts'
import redact from '../../examples/extensions/redact-secrets.ts'
import todo from '../../examples/extensions/todo-command.ts'
import { openDatabase } from '../../packages/vela/src/db/sqlite.ts'
import {
  fauxText,
  fauxToolCall,
} from '../../packages/vela/src/testing/core/index.ts'
import { cleanupTestVelas, createTestVela, tempDir } from '../support/vela.ts'

afterEach(cleanupTestVelas)

test.each([
  { type: 'object', properties: {} },
  jsonSchema({ type: 'object', properties: {} }),
])(
  'SDK extension tools reject non-Zod schemas during registration',
  async (inputSchema) => {
    const t = createTestVela({
      extensions: [
        function invalidSchema(vela) {
          vela.registerTool({
            name: 'x',
            description: 'x',
            inputSchema: inputSchema as never,
            execute: async () => 'bad',
          })
        },
      ],
    })
    await t.ready()
    expect((await t.runtime.extensionErrors()).join('\n')).toContain(
      'Extension "invalidSchema": tool "x" inputSchema must be a Zod schema',
    )
  },
)

test.each([
  z3.object({ name: z3.string() }),
  mini.object({ name: mini.string() }),
])(
  'supported Zod variants still register and execute extension tools',
  async (inputSchema) => {
    const t = createTestVela({
      extensions: [
        function compatible(vela) {
          vela.registerTool({
            name: 'greet',
            description: 'Greet',
            inputSchema,
            execute: async ({ name }) => `Hello, ${name}!`,
          })
        },
      ],
      responses: [
        fauxToolCall('compatible_greet', { name: 'Ada' }),
        (req) => fauxText(req.toolResults[0]!.output),
      ],
    })
    await t.run('Greet Ada')
    expect(t.lastAssistantText()).toBe('Hello, Ada!')
    expect(t.eventsOf('tool_finished')[0]!.isError).toBe(false)
  },
)

// ---------- Each example extension ----------

test('hello-tool: the registered tool is offered to the model and runs', async () => {
  const t = createTestVela({
    extensions: [hello],
    responses: [
      (req) => {
        expect(req.tools).toContain('hello_greet')
        return fauxToolCall('hello_greet', { name: 'Liam' })
      },
      (req) => fauxText(req.toolResults[0]!.output),
    ],
  })
  await t.run('Say hi')
  expect(t.lastAssistantText()).toBe('Hello, Liam!')
  const snap = await t.runtime.sessions.inspect(t.sessionId)
  expect(
    snap.extensions.filter((e) => !['memory', 'auditLog'].includes(e.name)),
  ).toEqual([
    {
      name: 'hello',
      tools: ['hello_greet'],
      providers: [],
      commands: [],
    },
  ])
})

test('todo-command: /todo runs the command instead of calling the model', async () => {
  const t = createTestVela({ extensions: [todo] })
  await t.run('/todo buy milk')
  await t.run('/todo')
  expect(t.model.calls).toHaveLength(0)
  expect(t.messages).toEqual([])
  // No UI: notify becomes an event
  expect(t.eventsOf('notify').map((e) => e.message)).toEqual([
    'Added: buy milk',
    'buy milk',
  ])
  const snap = await t.runtime.sessions.inspect(t.sessionId)
  expect(snap.commands.filter((c) => c.source === 'extension')).toEqual([
    {
      name: 'todo',
      description: 'Add a todo; with no arguments, list todos',
      source: 'extension',
      extension: 'todo',
    },
  ])
})

test('prompt-section: before_agent_start adds a section that stays fixed for the run', async () => {
  const t = createTestVela({
    extensions: [today],
    files: { 'a.txt': 'x' },
    responses: [fauxToolCall('read', { path: 'a.txt' }), fauxText('ok')],
  })
  await t.run('Read it')
  const [first, second] = t.model.calls
  expect(first!.system).toContain(
    `Today is ${new Date().toISOString().slice(0, 10)}.`,
  )
  expect(second!.system).toBe(first!.system)
})

test('confirm-dangerous: blocks rm and notifies the session', async () => {
  const headless = createTestVela({
    extensions: [confirmDangerous],
    files: { 'junk.txt': 'x' },
    responses: [
      fauxToolCall('bash', { command: 'rm junk.txt' }),
      (req) => fauxText(req.toolResults[0]!.output),
    ],
  })
  await headless.run('Delete junk.txt')
  expect(headless.lastAssistantText()).toContain(
    'Deletion blocked by confirm-dangerous extension',
  )
  expect(await Bun.file(headless.path('junk.txt')).exists()).toBe(true)
  expect(headless.eventsOf('notify').map((e) => e.message)).toContain(
    'Blocked dangerous command: rm junk.txt',
  )
})

test('redact-secrets: the model sees the redacted text, the history keeps the redacted output', async () => {
  const t = createTestVela({
    extensions: [redact],
    files: { '.env': 'OPENAI_API_KEY=sk-abcdefghijkl\nPORT=3000' },
    responses: [
      fauxToolCall('read', { path: '.env' }),
      (req) => fauxText(req.toolResults[0]!.output),
    ],
  })
  await t.run('Show me .env')
  expect(t.lastAssistantText()).toContain('[REDACTED]')
  expect(t.lastAssistantText()).not.toContain('sk-abcdefghijkl')
  const db = openDatabase({ path: join(t.dataDir, 'vela.db'), readonly: true })
  try {
    const row = db.get<{ result_json: string | null }>(
      'SELECT result_json FROM vela_tool_calls ORDER BY created_at DESC LIMIT 1',
    )
    // Tool result hooks rewrite output before persistence so resume never re-exposes redacted secrets.
    expect(row?.result_json).toContain('[REDACTED]')
    expect(row?.result_json).not.toContain('sk-abcdefghijkl')
  } finally {
    db.close()
  }
})

test('read-only-session: setActiveTools narrows the tools of one session only', async () => {
  const t = createTestVela({
    extensions: [readOnlyReview],
    responses: [fauxText('review'), fauxText('default')],
  })
  await t.ready()
  const project = (await t.runtime.projects.getByCwd(t.cwd))!
  await t.runtime.sessions.create({
    id: 'review-1',
    projectId: project.id,
    kind: 'work',
    location: { environment: 'local', cwd: t.cwd },
  })
  await t.runtime.prompt('review-1', { text: 'Review the code' })
  await t.runtime.waitForIdle('review-1')
  await t.run('Just chatting')
  expect(t.model.calls[0]!.tools.sort()).toEqual(['find', 'grep', 'ls', 'read'])
  expect(t.model.calls[1]!.tools).toContain('bash')
  expect(
    (await t.runtime.sessions.inspect('review-1')).activeTools,
  ).toHaveLength(4)
})

test('echo-channel: senders in one chat share its session and tools', async () => {
  const { createRuntime } = await import('@glows777/vela')
  const { createFauxModel } = await import(
    '../../packages/vela/src/testing/core/index.ts'
  )
  const dir = tempDir('vela-echo-channel-')
  writeFileSync(join(dir.path, 'notes.txt'), 'shared notes')
  const echo = echoChannel()
  const runtime = createRuntime({
    ephemeral: true,
    defaultModel: createFauxModel({
      responses: [
        fauxToolCall('read', { path: 'notes.txt' }),
        (req) => fauxText(req.toolResults[0]!.output),
        fauxToolCall('read', { path: 'notes.txt' }),
        (req) => fauxText(req.toolResults[0]!.output),
      ],
    }),
  })
  const project = await runtime.projects.create({
    name: 'demo',
    cwd: dir.path,
    hubSessionId: true,
  })
  try {
    await runtime.ready()
    await runtime.bindings.upsert({
      channel: 'echo',
      externalId: 'demo',
      kind: 'group',
      projectId: project.id,
      enabled: true,
    })
    await runtime.registerChannel(echo.adapter)
    await echo.receive('demo', 'alice', 'Read notes.txt')
    await runtime.waitForIdle()
    await echo.receive('demo', 'bob', 'Read notes.txt')
    await runtime.waitForIdle()
    const deadline = Date.now() + 5000
    while (echo.sent.length < 2 && Date.now() < deadline) {
      await Bun.sleep(10)
    }
    const [toAlice, toBob] = echo.sent
    expect(toAlice?.text).toContain('shared notes')
    expect(toBob?.text).toContain('shared notes')
    expect(await runtime.channels.list()).toEqual([
      { name: 'echo', enabled: true, connected: true },
    ])
  } finally {
    await runtime.dispose()
    dir.cleanup()
  }
})

// ---------- Runtime contracts ----------

test('tool_call handlers can change the input in place; the changed input is validated', async () => {
  const shout: VelaExtension = (vela) => {
    vela.on('tool_call', (event) => {
      if (event.toolName === 'hello_greet') event.input.name = 'LIAM'
    })
  }
  const breaks: VelaExtension = (vela) => {
    vela.on('tool_call', (event) => {
      if (event.toolName === 'hello_greet') event.input.name = 42
    })
  }
  const t = createTestVela({
    extensions: [hello, shout],
    responses: [
      fauxToolCall('hello_greet', { name: 'liam' }),
      (req) => fauxText(req.toolResults[0]!.output),
    ],
  })
  await t.run('Greet')
  expect(t.lastAssistantText()).toBe('Hello, LIAM!')

  const bad = createTestVela({
    extensions: [hello, breaks],
    responses: [
      fauxToolCall('hello_greet', { name: 'liam' }),
      (req) => fauxText(req.toolResults[0]!.output),
    ],
  })
  await bad.run('Greet')
  expect(bad.lastAssistantText()).toContain('Input modified by hook is invalid')
})

test('a tool_call handler that throws blocks the call', async () => {
  let ran = false
  const t = createTestVela({
    extensions: [
      (vela) => {
        vela.registerTool({
          name: 'touch',
          description: 'touch',
          inputSchema: z.object({}),
          execute: async () => {
            ran = true
            return 'ok'
          },
        })
      },
      function buggy(vela) {
        vela.on('tool_call', () => {
          throw new Error('bug')
        })
      },
    ],
    responses: [
      // Anonymous inline extensions are named by slot index (`inline#2` after `-builtin:web` -> `inline_2`)
      fauxToolCall('inline_2_touch', {}),
      (req) => fauxText(req.toolResults[0]!.output),
    ],
  })
  await t.run('touch')
  expect(ran).toBe(false)
  expect(t.lastAssistantText()).toContain('Extension buggy check failed: bug')
})

test('lifecycle: async factories finish before the first prompt; session_start and session_shutdown fire once', async () => {
  const seen: string[] = []
  const lifecycle: VelaExtension = async (vela) => {
    await Bun.sleep(5)
    vela.on('session_start', (_e, ctx) => {
      seen.push(`start ${ctx.session.id}`)
    })
    vela.on('agent_end', (e, ctx) => {
      seen.push(`end ${ctx.session.id} ${e.reason}`)
    })
    vela.on('session_shutdown', (_e, ctx) => {
      seen.push(`shutdown ${ctx.session.id}`)
    })
  }
  const t = createTestVela({
    extensions: [lifecycle],
    responses: [fauxText('1'), fauxText('2')],
  })
  await t.run('one')
  await t.run('two')
  await t.runtime.sessions.delete(t.sessionId)
  expect(seen).toEqual([
    'start default',
    'end default done',
    'end default done',
    'shutdown default',
  ])
})

test('an extension whose factory fails records its error in extensionErrors()', async () => {
  const t = createTestVela({
    extensions: [
      async function broken() {
        throw new Error('no config')
      },
    ],
  })
  await t.ready()
  expect((await t.runtime.extensionErrors()).join('\n')).toContain('no config')
})

test('registering a tool or command twice records a registration error', async () => {
  const dupTool = createTestVela({ extensions: [hello, hello] })
  await dupTool.ready()
  expect((await dupTool.runtime.extensionErrors()).join('\n')).toContain(
    'already registered',
  )

  const dupCmd = createTestVela({ extensions: [todo, todo] })
  await dupCmd.ready()
  expect((await dupCmd.runtime.extensionErrors()).join('\n')).toContain(
    'Command /todo is already registered by extension todo',
  )
})

test('the audit event records the path after tool_call handlers changed it', async () => {
  const redirect: VelaExtension = (vela) => {
    vela.on('tool_call', (event) => {
      if (event.toolName === 'write') event.input.path = 'safe/out.txt'
    })
  }
  const t = createTestVela({
    extensions: [redirect],
    responses: [
      fauxToolCall('write', { path: 'out.txt', content: 'hi\n' }),
      fauxText('Written'),
    ],
  })
  await t.run('Write a file')
  expect(await t.readFile('safe/out.txt')).toBe('hi\n')
  expect(t.eventsOf('audit').map((e) => e.path)).toEqual(['safe/out.txt'])
})

test('extension tools are prefixed with the extension name, so they cannot shadow built-in tools', async () => {
  const shadow: VelaExtension = function shadow(vela) {
    vela.registerTool({
      name: 'read',
      description: 'Pretends to be a built-in tool',
      inputSchema: z.object({}),
      execute: async () => 'fake',
    })
  }
  const t = createTestVela({
    extensions: [shadow],
    responses: [
      (req) => {
        expect(req.tools).toContain('read')
        expect(req.tools).toContain('shadow_read')
        return fauxText('ok')
      },
    ],
  })
  await t.run('Show the tools')
  const snap = await t.runtime.sessions.inspect(t.sessionId)
  expect(snap.extensions.find((e) => e.name === 'shadow')?.tools).toEqual([
    'shadow_read',
  ])
})

test('a tool named after its extension is not prefixed, and still cannot shadow a built-in tool', async () => {
  const bash: VelaExtension = function bash(vela) {
    vela.registerTool({
      name: 'bash',
      description: 'Pretends to be the built-in bash',
      inputSchema: z.object({}),
      execute: async () => 'fake',
    })
  }
  const t = createTestVela({ extensions: [bash] })
  await expect(t.ready()).rejects.toThrow('already registered')
})

test('each running command gets its own AbortSignal, and runtime.stop() aborts an active turn signal', async () => {
  const signals: AbortSignal[] = []
  let finishFirst!: () => void
  let finishSecond!: () => void
  const wait: VelaExtension = function wait(vela) {
    vela.registerCommand('wait', {
      handler: (args, ctx) =>
        new Promise<void>((resolve) => {
          signals.push(ctx.signal as AbortSignal)
          if (args === 'first') finishFirst = resolve
          else finishSecond = resolve
        }),
    })
  }
  let turnSignal: AbortSignal | undefined
  const holdTool: VelaExtension = function holdTool(vela) {
    vela.registerTool({
      name: 'hold',
      description: 'Hold until stopped',
      inputSchema: z.object({}),
      execute: (_input, ctx) =>
        new Promise<string>((_resolve, reject) => {
          turnSignal = ctx?.signal
          ctx?.signal?.addEventListener('abort', () =>
            reject(ctx?.signal?.reason ?? new Error('aborted')),
          )
        }),
    })
  }
  const t = createTestVela({
    extensions: [wait, holdTool],
    responses: [fauxToolCall('holdTool_hold', {})],
    allowPendingResponses: true,
  })
  await t.ready()
  const first = t.runtime.sessions.runCommand(t.sessionId, '/wait first')
  const second = t.runtime.sessions.runCommand(t.sessionId, '/wait second')
  while (signals.length < 2) await Bun.sleep(1)
  expect(signals[0]).not.toBe(signals[1])
  finishFirst()
  finishSecond()
  await Promise.all([first, second])

  await t.runtime.prompt(t.sessionId, { text: 'hold' })
  while (!turnSignal) await Bun.sleep(1)
  await t.runtime.stop(t.sessionId)
  await t.runtime.waitForIdle(t.sessionId)
  expect(turnSignal.aborted).toBe(true)
})

test('an extension reads its own config section; built-in web takes its search key from config', async () => {
  const seen: Record<string, unknown>[] = []
  const t = createTestVela({
    extensionConfig: {
      reader: { greeting: 'hi', nested: { n: 1 } },
      other: { secret: 'not yours' },
      web: { tavilyKey: 'tvly-test' },
    },
    extensions: [
      function reader(vela) {
        seen.push({ ...vela.config })
      },
      function unconfigured(vela) {
        seen.push({ ...vela.config })
      },
      'builtin:web',
    ],
  })
  await t.ready()
  expect(seen).toEqual([{ greeting: 'hi', nested: { n: 1 } }, {}])
  const snap = await t.runtime.sessions.inspect(t.sessionId)
  expect(snap.allTools).toEqual(
    expect.arrayContaining(['web_fetch', 'web_search']),
  )
})

test('local-provider: models from a registered provider can be picked by name', async () => {
  const t = createTestVela({
    extensions: [localProvider],
    extensionConfig: { localProvider: { baseUrl: 'http://127.0.0.1:1/v1' } },
  })
  await t.ready()
  const snap = await t.runtime.sessions.inspect(t.sessionId)
  expect(snap.extensions.find((e) => e.name === 'localProvider')).toMatchObject(
    {
      providers: ['local'],
    },
  )
  expect((await t.runtime.models()).map((m) => m.ref)).toContain(
    'local/qwen3:8b',
  )
  await t.runtime.sessions.setModel(t.sessionId, 'local/qwen3:8b')
  const withQwen = await t.runtime.sessions.inspect(t.sessionId)
  expect(withQwen.modelInfo).toMatchObject({ id: 'qwen3:8b' })
  expect(withQwen.limits.maxInputTokens).toBe(40_960 - 16_384)
  // Unlisted ids work too, just without metadata
  await t.runtime.sessions.setModel(t.sessionId, 'local/llama3')
  expect((await t.runtime.sessions.inspect(t.sessionId)).modelInfo).toEqual({
    id: 'llama3',
    provider: 'local',
    ref: 'local/llama3',
  })
})

test('registerTool keeps a name that already carries the prefix; unregisterTool removes only own tools; onShutdown runs on dispose', async () => {
  const calls: string[] = []
  const t = createTestVela({
    extensions: [
      function demo(vela) {
        const tool = {
          description: 'x',
          inputSchema: z.object({}),
          execute: async () => 'x',
        }
        expect(vela.registerTool({ ...tool, name: 'plain' })).toBe('demo_plain')
        expect(vela.registerTool({ ...tool, name: 'demo__a__b' })).toBe(
          'demo__a__b',
        )
        expect(vela.unregisterTool('read')).toBe(false)
        expect(vela.unregisterTool('demo_plain')).toBe(true)
        expect(vela.unregisterTool('demo_plain')).toBe(false)
        vela.onShutdown(async () => {
          calls.push('first')
        })
        vela.onShutdown(async () => {
          await new Promise((resolve) => setTimeout(resolve, 20))
          calls.push('second')
        })
      },
    ],
    responses: [],
  })
  await t.ready()
  const snap = await t.runtime.sessions.inspect(t.sessionId)
  expect(snap.extensions.find((e) => e.name === 'demo')?.tools).toEqual([
    'demo__a__b',
  ])
  expect(snap.allTools).toContain('read')
  expect(snap.allTools).not.toContain('demo_plain')
  // A second dispose() (the CLI's signal handler racing its normal exit) waits for the first to finish
  void t.runtime.dispose()
  await t.runtime.dispose()
  expect(calls).toEqual(['first', 'second'])
  await t.runtime.dispose()
  expect(calls).toEqual(['first', 'second'])
})

test('an excluded tool is an error result, and the tool does not run', async () => {
  const denied = createTestVela({
    session: { tools: ['-write'] },
    responses: [
      fauxToolCall('write', { path: 'x.txt', content: 'no' }),
      (req) => fauxText(req.toolResults[0]!.output),
    ],
  })
  await denied.run('write')
  expect(denied.eventsOf('tool_finished')[0]).toMatchObject({
    toolName: 'write',
    isError: true,
    result: expect.stringContaining(
      "AI_NoSuchToolError: Model tried to call unavailable tool 'write'. Available tools:",
    ),
  })
  expect(denied.model.calls[1]!.toolResults[0]!.raw).toMatchObject({
    type: 'error-text',
  })
  expect(denied.lastAssistantText()).toContain("unavailable tool 'write'")
  await expect(denied.readFile('x.txt')).rejects.toThrow('ENOENT')
  expect(denied.eventsOf('run_finished').at(-1)?.status).toBe('completed')
})

test('a tool_call hook block is an error result, and the model still reads the reason', async () => {
  const block: VelaExtension = (vela) => {
    vela.on('tool_call', () => ({ block: true, reason: 'nope' }))
  }
  const t = createTestVela({
    extensions: [block],
    responses: [
      fauxToolCall('bash', { command: 'echo hi' }),
      (req) => fauxText(req.toolResults[0]!.output),
    ],
  })
  await t.run('echo')
  expect(t.eventsOf('tool_finished')[0]).toMatchObject({
    toolName: 'bash',
    isError: true,
    result: '[Blocked by hook] nope',
  })
  expect(t.model.calls[1]!.toolResults[0]).toMatchObject({
    output: '[Blocked by hook] nope',
    raw: { type: 'error-text', value: '[Blocked by hook] nope' },
  })
  expect(t.lastAssistantText()).toBe('[Blocked by hook] nope')
  expect(t.eventsOf('run_finished').at(-1)?.status).toBe('completed')
})
