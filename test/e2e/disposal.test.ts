import { expect, test } from 'bun:test'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { tempDir } from '@glows777/vela/testing'
import { createLocalExecutionEnv } from '../../packages/vela/src/driver/execution/local.ts'
import { createRuntime } from '../../packages/vela/src/index.ts'
import { createEnvironmentRegistryForTest } from '../../packages/vela/src/runtime/environments.ts'
import {
  createFauxModel,
  fauxText,
} from '../../packages/vela/src/testing/core/index.ts'

function deferred() {
  let resolve!: () => void
  const promise = new Promise<void>((done) => {
    resolve = done
  })
  return { promise, resolve }
}

function causes(error: unknown): unknown[] {
  return error instanceof AggregateError
    ? error.errors.flatMap(causes)
    : [error]
}

test('shutdown hook errors are logged only after all sessions and extension handlers settle', async () => {
  const dir = tempDir()
  const gate = deferred()
  const entered = deferred()
  const sessionFault = new Error('session shutdown failed')
  const extensionFault = new Error('shared shutdown failed')
  const order: string[] = []
  const logged: string[] = []
  const runtime = createRuntime({
    ephemeral: true,
    mcp: false,
    trustOverride: () => true,
    defaultModel: createFauxModel({
      responses: [fauxText('a'), fauxText('b')],
    }),
    logger: {
      debug() {},
      info() {},
      warn() {},
      error(message) {
        logged.push(message)
      },
    },
    extensions: [
      function cleanup(api) {
        api.on('session_shutdown', async (_event, ctx) => {
          if (ctx.session.id === 'slow') {
            entered.resolve()
            await gate.promise
          }
          order.push(`first:${ctx.session.id}`)
          if (ctx.session.id === 'fail') throw sessionFault
        })
        api.on('session_shutdown', (_event, ctx) => {
          order.push(`second:${ctx.session.id}`)
        })
        api.onShutdown(() => {
          order.push('shared:first')
          throw extensionFault
        })
        api.onShutdown(() => {
          order.push('shared:second')
        })
      },
    ],
  })
  try {
    await runtime.ready()
    for (const id of ['fail', 'slow']) {
      await runtime.sessions.create({
        id,
        location: { environment: 'local', cwd: dir.path },
      })
      await runtime.sessions.configure(id, {
        cwd: dir.path,
        noContextFiles: true,
      })
    }
    await runtime.prompt('fail', { text: 'one' })
    await runtime.waitForIdle('fail')
    await runtime.prompt('slow', { text: 'two' })
    await runtime.waitForIdle('slow')
    const first = runtime.dispose()
    expect(runtime.dispose()).toBe(first)
    await entered.promise
    expect(order).not.toContain('shared:first')
    gate.resolve()
    await first
    expect(order).toEqual([
      'first:fail',
      'second:fail',
      'first:slow',
      'second:slow',
      'shared:first',
      'shared:second',
    ])
    expect(logged.join('\n')).toContain('session shutdown failed')
    expect(logged.join('\n')).toContain('shared shutdown failed')
    expect(existsSync(runtime.agentDir)).toBe(false)
    expect(runtime.dispose()).toBe(first)
    expect(order).toHaveLength(6)
  } finally {
    gate.resolve()
    await runtime.dispose().catch(() => {})
    dir.cleanup()
  }
})

test('a rejected session or environment teardown does not skip other close attempts or shared teardown', async () => {
  const dir = tempDir()
  const gate = deferred()
  const entered = deferred()
  const fault = new Error('env cleanup failed')
  let shutdown = false
  const environments = createEnvironmentRegistryForTest({
    dataDir: join(dir.path, 'env-data'),
    environments: { guest: { image: 'fixture' } },
    openDocker: async (_opts, cwd) => {
      const base = createLocalExecutionEnv({ cwd: cwd ?? dir.path })
      return {
        ...base,
        cleanup: async () => {
          throw fault
        },
      }
    },
  })
  const runtime = createRuntime({
    ephemeral: true,
    mcp: false,
    trustOverride: () => true,
    environments,
    defaultModel: createFauxModel({
      responses: [fauxText('one'), fauxText('two')],
    }),
    extensions: [
      function cleanup(api) {
        api.on('session_shutdown', async (_event, ctx) => {
          if (ctx.session.id === 'failed') {
            throw new Error('session close failed')
          }
          if (ctx.session.id === 'slow') {
            entered.resolve()
            await gate.promise
          }
        })
        api.onShutdown(() => {
          shutdown = true
        })
      },
    ],
  })
  try {
    await runtime.ready()
    await runtime.sessions.create({
      id: 'failed',
      location: { environment: 'guest', cwd: dir.path },
    })
    await runtime.sessions.create({
      id: 'slow',
      location: { environment: 'local', cwd: dir.path },
    })
    await runtime.prompt('failed', { text: 'one' })
    await runtime.waitForIdle('failed')
    await runtime.prompt('slow', { text: 'two' })
    await runtime.waitForIdle('slow')

    const result = Promise.allSettled([runtime.dispose()])
    await entered.promise
    expect(shutdown).toBe(false)
    gate.resolve()
    const [settled] = await result
    expect(settled!.status).toBe('rejected')
    if (settled!.status === 'rejected')
      expect(causes(settled!.reason)).toEqual([fault])
    expect(shutdown).toBe(true)
    expect(existsSync(runtime.agentDir)).toBe(false)
  } finally {
    gate.resolve()
    await runtime.dispose().catch(() => {})
    dir.cleanup()
  }
})
