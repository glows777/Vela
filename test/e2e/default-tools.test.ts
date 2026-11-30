import { afterEach, expect, test } from 'bun:test'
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

/** The tools the first request of a bare Runtime session (no extensions, no project) declares. */
async function requestTools(
  session?: Pick<RuntimeSessionOverride, 'tools'>,
): Promise<string[]> {
  const dir = tempDir()
  const model = createFauxModel({ responses: [fauxText('ok')] })
  const runtime = createRuntime({
    ephemeral: true,
    mcp: false,
    trustOverride: () => true,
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
      noExtensions: true,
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

test('a session declares core file/shell tools, runtime control tools and tool_search by default', async () => {
  expect(await requestTools()).toEqual([
    'read',
    'write',
    'edit',
    'bash',
    'timers',
    'subscriptions',
    'wait_for_input',
    'send_file',
    'tool_search',
  ])
})

test('`+name` turns a default-off tool back on and `-name` turns a default tool off', async () => {
  expect(await requestTools({ tools: ['+grep'] })).toEqual([
    'read',
    'write',
    'edit',
    'grep',
    'bash',
    'timers',
    'subscriptions',
    'wait_for_input',
    'send_file',
    'tool_search',
  ])
  expect(await requestTools({ tools: ['-bash'] })).toEqual([
    'read',
    'write',
    'edit',
    'timers',
    'subscriptions',
    'wait_for_input',
    'send_file',
    'tool_search',
  ])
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
