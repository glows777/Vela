import { afterEach, expect, test } from 'bun:test'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  createJsonSchema,
  defineJsonSchemaTool,
} from '../../packages/vela/src/extension-api.ts'
import { createRuntime } from '../../packages/vela/src/index.ts'
import {
  createFauxModel,
  fauxText,
  fauxToolCall,
  tempDir,
} from '../../packages/vela/src/testing/core/index.ts'

const cleanups: (() => void | Promise<void>)[] = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

test('core assembly supports memory and schema tools without installing a channel runtime', async () => {
  const dir = tempDir('vela-core-entries-')
  cleanups.push(() => dir.cleanup())
  const model = createFauxModel({
    responses: [
      fauxToolCall('schema_echo', { text: 'public' }),
      fauxText('ok'),
    ],
  })
  const runtime = createRuntime({
    ephemeral: true,
    mcp: false,
    trustOverride: () => true,
    defaultModel: model,
    extensions: [
      'builtin:memory',
      function schema(api) {
        api.registerTool(
          defineJsonSchemaTool({
            name: 'echo',
            description: 'echo',
            inputSchema: createJsonSchema({
              type: 'object',
              properties: { text: { type: 'string' } },
              required: ['text'],
              additionalProperties: false,
            }),
            async execute(input: { text: string }) {
              return input.text
            },
          }),
        )
      },
    ],
  })
  cleanups.push(() => runtime.dispose())
  await runtime.ready()
  expect(await runtime.channels.list()).toEqual([])
  await runtime.sessions.create({
    id: 'core',
    location: { environment: 'local', cwd: dir.path },
  })
  await runtime.sessions.configure('core', {
    cwd: dir.path,
    noContextFiles: true,
  })
  await runtime.prompt('core', { text: 'echo' })
  await runtime.waitForIdle('core')
  expect(model.calls[0]?.tools).toContain('memory')
  expect(model.calls[0]?.tools).toContain('schema_echo')
  expect(JSON.stringify(model.calls[1]?.prompt)).toContain('public')
  expect(model.pending()).toBe(0)
})

test('the SDK testing entry and replay use a core-only assembly', async () => {
  const { createTestVela, replayScenario } = await import(
    '../../packages/vela/src/testing/core/index.ts'
  )
  const fixture = createTestVela({ responses: [fauxText('core fixture')] })
  cleanups.push(() => fixture.cleanup())
  expect(await fixture.runtime.channels.list()).toEqual([])
  await fixture.run('offline')
  expect(fixture.lastAssistantText()).toBe('core fixture')
  const path = join(fixture.cwd, 'replay.json')
  writeFileSync(
    path,
    JSON.stringify({ inputs: ['replay'], responses: [{ text: 'replayed' }] }),
  )
  const { t, errors } = await replayScenario(path)
  cleanups.push(() => t.cleanup())
  expect(await t.runtime.channels.list()).toEqual([])
  expect(errors).toEqual([undefined])
  expect(t.lastAssistantText()).toBe('replayed')
})

test('ordinary inspection does not run extension hooks and removed channel publisher stays absent', async () => {
  const core = await import('../../packages/vela/src/driver/index.ts')
  const root = await import('../../packages/vela/src/index.ts')
  const dir = tempDir('vela-core-inspect-')
  cleanups.push(() => dir.cleanup())
  let previews = 0
  const runtime = createRuntime({
    ephemeral: true,
    mcp: false,
    trustOverride: () => true,
    defaultModel: createFauxModel(),
    extensions: [
      function preview(api) {
        api.on('before_agent_start', (event) => {
          previews++
          event.sections.probe = 'preview'
        })
      },
    ],
  })
  cleanups.push(() => runtime.dispose())
  await runtime.ready()
  await runtime.sessions.create({
    id: 'preview',
    location: { environment: 'local', cwd: dir.path },
  })
  await runtime.sessions.configure('preview', {
    cwd: dir.path,
    noContextFiles: true,
  })
  await runtime.sessions.inspect('preview')
  expect(previews).toBe(0)
  const snapshot = await runtime.sessions.inspect('preview', {
    previewPrompt: true,
  })
  expect(snapshot.promptSnapshot).toBeDefined()
  expect(previews).toBe(0)
  expect('publishChannelEvent' in core).toBe(false)
  expect('publishChannelEvent' in root).toBe(false)
})

test('JSON Schema construction requires the SDK wrapper and leaves ordinary schema registration strict', async () => {
  const { defineJsonSchemaTool: defineSchemaTool } = await import(
    '../../packages/vela/src/driver/tools/json-schema.ts'
  )
  expect(() =>
    defineSchemaTool({
      name: 'invalid',
      description: 'unwrapped',
      // @ts-expect-error raw JSON Schema is not an AI SDK schema wrapper
      inputSchema: { type: 'object' },
      async execute() {
        return ''
      },
    }),
  ).toThrow('createJsonSchema()')
})

test('extension author journey: custom tool + tool_call lifecycle hook + onShutdown against createRuntime()', async () => {
  const dir = tempDir('vela-ext-author-')
  cleanups.push(() => dir.cleanup())
  const observedHooks: string[] = []
  let shutdownCalled = false

  const model = createFauxModel({
    responses: [
      fauxToolCall('author_greet', { target: 'Vela' }),
      fauxText('Greeted Vela'),
    ],
  })
  const runtime = createRuntime({
    agentDir: dir.path,
    hostEnv: {},
    mcp: false,
    trustOverride: () => true,
    defaultModel: model,
    extensions: [
      function author(vela) {
        vela.registerTool(
          defineJsonSchemaTool({
            name: 'greet',
            description: 'Return a custom greeting',
            inputSchema: createJsonSchema({
              type: 'object',
              properties: { target: { type: 'string' } },
              required: ['target'],
              additionalProperties: false,
            }),
            async execute(input: { target: string }) {
              return `Hello, ${input.target}!`
            },
          }),
        )
        vela.on('tool_call', (event) => {
          observedHooks.push(`tool_call:${event.toolName}`)
        })
        vela.onShutdown(() => {
          shutdownCalled = true
        })
      },
    ],
  })

  await runtime.ready()
  expect(await runtime.extensionErrors()).toEqual([])
  const session = await runtime.sessions.create({
    location: { environment: 'local', cwd: dir.path },
  })
  await runtime.prompt(session.id, { text: 'Please greet Vela' })
  await runtime.waitForIdle(session.id)

  expect(observedHooks).toEqual(['tool_call:author_greet'])
  expect(JSON.stringify(model.calls[1]?.prompt)).toContain('Hello, Vela!')
  expect(model.pending()).toBe(0)
  await runtime.dispose()
  expect(shutdownCalled).toBe(true)
})
