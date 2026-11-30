import { afterAll, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { z } from 'zod'
import { openDatabase } from '../../../../src/db/index.ts'
import type {
  VelaEvent,
  VelaEventListener,
} from '../../../../src/driver/agent/events.ts'
import type { ModelMessage } from '../../../../src/driver/messages.ts'
import { SessionStore } from '../../../../src/driver/session/index.ts'
import { ToolRegistry } from '../../../../src/driver/tools/registry.ts'
import { TokenTracker } from '../../../../src/driver/usage/tracker.ts'
import {
  VelaDriver,
  type VelaDriverRunOptions,
} from '../../../../src/driver/vela-driver.ts'
import {
  createFauxModel,
  fauxText,
  fauxToolCall,
} from '../../../../src/testing/core/faux.ts'

const dir = mkdtempSync(join(tmpdir(), 'vela-agent-drain-'))
afterAll(() => rmSync(dir, { recursive: true, force: true }))

function makeRegistry() {
  return new ToolRegistry(join(dir, crypto.randomUUID(), 'tool-results'))
}

async function runDriver(
  runOptions: VelaDriverRunOptions,
  options: { registry?: ToolRegistry; onEvent?: VelaEventListener } = {},
) {
  const db = openDatabase({ path: ':memory:' })
  const sessionId = 'drain'
  const store = new SessionStore(sessionId, db, { ephemeral: true })
  try {
    const driver = new VelaDriver({
      sessionId,
      db,
      store,
      registry: options.registry ?? makeRegistry(),
      tracker: new TokenTracker(),
      onEvent: options.onEvent,
    })
    return await driver.run(runOptions)
  } finally {
    store.releaseTransient()
    db.close()
  }
}

test('drain lets an active tool finish, keeps its real output, and starts no next request or queued input', async () => {
  let draining = false
  let queued = 0
  const events: VelaEvent[] = []
  const messages: ModelMessage[] = [{ role: 'user', content: 'work' }]
  const registry = makeRegistry()
  registry.register({
    name: 'work',
    description: 'work',
    inputSchema: z.object({}),
    execute: async (_, context) => {
      draining = true
      await Bun.sleep(10)
      expect(context?.signal?.aborted).not.toBe(true)
      return 'actual completed output'
    },
  })
  const model = createFauxModel({
    responses: [fauxToolCall('work', {}), fauxText('must not run')],
  })
  await expect(
    runDriver(
      {
        model,
        systemPrompt: '',
        messages,
        isDraining: () => draining,
        takeSteering: () => {
          queued++
          return []
        },
      },
      { registry, onEvent: (event) => events.push(event) },
    ),
  ).rejects.toMatchObject({ name: 'AbortError' })
  expect(model.calls).toHaveLength(1)
  expect(queued).toBe(0)
  expect(JSON.stringify(messages.at(-1))).toContain('actual completed output')
  expect(events.findLast((event) => event.type === 'agent_end')).toMatchObject({
    reason: 'aborted',
  })
})

test('a drain begun during the model response prevents unstarted tools and reports they did not execute', async () => {
  let draining = false
  let executed = false
  const messages: ModelMessage[] = [{ role: 'user', content: 'work' }]
  const registry = makeRegistry()
  registry.register({
    name: 'work',
    description: 'work',
    inputSchema: z.object({}),
    execute: async () => {
      executed = true
      return 'wrong'
    },
  })
  await expect(
    runDriver(
      {
        model: createFauxModel({
          responses: [
            () => {
              draining = true
              return fauxToolCall('work', {})
            },
          ],
        }),
        systemPrompt: '',
        messages,
        isDraining: () => draining,
      },
      { registry },
    ),
  ).rejects.toMatchObject({ name: 'AbortError' })
  expect(executed).toBe(false)
  expect(JSON.stringify(messages.at(-1))).toContain(
    'Tool work was not executed because the session is shutting down',
  )
})

test('a completed final answer can finish during drain', async () => {
  let draining = false
  const events: VelaEvent[] = []
  await runDriver(
    {
      model: createFauxModel({
        responses: [
          () => {
            draining = true
            return fauxText('final answer')
          },
        ],
      }),
      systemPrompt: '',
      messages: [{ role: 'user', content: 'work' }],
      isDraining: () => draining,
    },
    { onEvent: (event) => events.push(event) },
  )
  expect(events.findLast((event) => event.type === 'agent_end')).toMatchObject({
    reason: 'done',
  })
})

test('an already draining run does not start a model request', async () => {
  const model = createFauxModel({ responses: [] })
  await expect(
    runDriver({
      model,
      systemPrompt: '',
      messages: [],
      isDraining: () => true,
    }),
  ).rejects.toMatchObject({ name: 'AbortError' })
  expect(model.calls).toHaveLength(0)
})
