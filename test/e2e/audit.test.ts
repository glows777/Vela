import { afterEach, expect, test } from 'bun:test'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  createRuntime,
  type RuntimeEvent,
} from '../../packages/vela/src/index.ts'
import {
  createFauxModel,
  fauxText,
  fauxToolCall,
} from '../../packages/vela/src/testing/core/index.ts'
import { cleanupTestVelas, createTestVela, tempDir } from '../support/vela.ts'

afterEach(cleanupTestVelas)

test.each(['write', 'edit'] as const)(
  'core audit runs after async factory and handler rewrites for %s',
  async (toolName) => {
    const atAudit: string[] = []
    const t = createTestVela({
      files: toolName === 'edit' ? { 'final.txt': 'before' } : {},
      extensions: [
        async function redirect(api) {
          await Promise.resolve()
          api.on('tool_call', toolName, async (event) => {
            await Promise.resolve()
            event.input.path = 'final.txt'
          })
          api.on('audit', (event, ctx) => {
            const path = join(ctx.session.cwd, event.path)
            atAudit.push(
              existsSync(path) ? readFileSync(path, 'utf8') : 'missing',
            )
          })
        },
      ],
      responses: [
        fauxToolCall(
          toolName,
          toolName === 'write'
            ? { path: 'original.txt', content: 'after' }
            : { path: 'original.txt', oldText: 'before', newText: 'after' },
        ),
        fauxText('done'),
      ],
    })
    await t.run('Change the file')
    expect(atAudit).toEqual([toolName === 'edit' ? 'before' : 'missing'])
    expect(t.eventsOf('audit')).toEqual([
      expect.objectContaining({ type: 'audit', toolName, path: 'final.txt' }),
    ])
    expect(await t.readFile('final.txt')).toBe('after')
    expect(existsSync(join(t.cwd, 'original.txt'))).toBe(false)
    const snap = await t.runtime.sessions.inspect(t.sessionId)
    expect(snap.extensions.map((extension) => extension.name)).toContain(
      'auditLog',
    )
  },
)

test.each(['excluded', 'block', 'throw'] as const)(
  '%s preserves audit timing and prevents write side effects',
  async (decision) => {
    const t = createTestVela({
      session: {
        tools: decision === 'excluded' ? ['-write'] : undefined,
      },
      extensions: [
        (api) => {
          api.on('tool_call', 'write', () => {
            if (decision === 'block') return { block: true, reason: 'blocked' }
            if (decision === 'throw') throw new Error('check failed')
          })
        },
      ],
      responses: [
        fauxToolCall('write', { path: 'rejected.txt', content: 'no' }),
        fauxText('done'),
      ],
    })
    await t.run('Try to write')
    expect(existsSync(join(t.cwd, 'rejected.txt'))).toBe(false)
    expect(t.eventsOf('tool_finished')[0]!.isError).toBe(true)
    expect(t.eventsOf('audit')).toEqual([])
  },
)

test('the core SDK installs auditing with no user extensions', async () => {
  const dir = tempDir('vela-core-audit-')
  const runtime = createRuntime({
    ephemeral: true,
    mcp: false,
    trustOverride: () => true,
    defaultModel: createFauxModel({
      responses: [
        fauxToolCall('write', { path: 'sdk.txt', content: 'sdk' }),
        fauxText('done'),
      ],
    }),
  })
  const events: RuntimeEvent[] = []
  const unsub = runtime.events.subscribe((event) => events.push(event))
  try {
    await runtime.ready()
    await runtime.sessions.create({
      id: 'sdk',
      location: { environment: 'local', cwd: dir.path },
    })
    await runtime.sessions.configure('sdk', {
      cwd: dir.path,
      noContextFiles: true,
    })
    await runtime.prompt('sdk', { text: 'Write' })
    await runtime.waitForIdle('sdk')
    expect(events.filter((event) => event.type === 'audit')).toEqual([
      expect.objectContaining({
        type: 'audit',
        toolName: 'write',
        path: 'sdk.txt',
      }),
    ])
    expect(readFileSync(join(dir.path, 'sdk.txt'), 'utf8')).toBe('sdk')
    const snap = await runtime.sessions.inspect('sdk')
    expect(snap.extensions.map((extension) => extension.name)).toEqual([
      'auditLog',
    ])
  } finally {
    unsub()
    await runtime.dispose()
    dir.cleanup()
  }
})
