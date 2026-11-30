import { afterEach, expect, test } from 'bun:test'
import { tempDir } from '@glows777/vela/testing'
import { openDatabase } from '../../packages/vela/src/db/sqlite.ts'
import { SessionStore } from '../../packages/vela/src/driver/session/index.ts'
import {
  type ChannelAdapter,
  createRuntime,
  type LocalVelaRuntime,
} from '../../packages/vela/src/index.ts'
import {
  createFauxModel,
  fauxText,
} from '../../packages/vela/src/testing/core/index.ts'

const opened: { runtime: LocalVelaRuntime; cleanup(): void }[] = []
afterEach(async () => {
  for (const { runtime, cleanup } of opened.splice(0)) {
    await runtime.dispose().catch(() => {})
    cleanup()
  }
})

test('storage success observers cannot turn committed batches into duplicate history', async () => {
  const dir = tempDir('vela-decoupling-')
  const db = openDatabase({ path: ':memory:' })
  const errors: string[] = []
  let saved = 0
  const logger = {
    debug() {},
    info() {},
    warn() {},
    error(message: string) {
      errors.push(message)
    },
  }
  const store = new SessionStore('observer', db, {
    cwd: dir.path,
    logger,
    onSaved() {
      saved++
      throw new Error('observer failed')
    },
  })
  const runtime = createRuntime({
    db,
    ephemeral: true,
    mcp: false,
    trustOverride: () => true,
    defaultModel: createFauxModel({ responses: [fauxText('saved')] }),
    logger,
  })
  opened.push({ runtime, cleanup: dir.cleanup })
  try {
    store.appendMessage({ role: 'user', content: 'seed' })
    expect(saved).toBeGreaterThan(0)
    await runtime.ready()
    await runtime.prompt('observer', { text: 'write once' })
    await runtime.waitForIdle('observer')
    const msgCount = () =>
      db.get<{ c: number }>(
        'SELECT COUNT(*) AS c FROM vela_messages WHERE session_id = ?',
        'observer',
      )!.c
    const before = msgCount()
    const count = saved
    await store.flush()
    await store.flush()
    expect(msgCount()).toBe(before)
    expect(saved).toBe(count)
    expect(
      db.all<{ id: string }>(
        'SELECT id FROM sessions WHERE id = ?',
        'observer',
      ),
    ).toHaveLength(1)
    expect(errors.join('\n')).toContain('observer failed')
  } finally {
    store.releaseTransient()
    if (db.open) db.close()
  }
})

test('explicit save failure rejects while retaining the live session', async () => {
  const dir = tempDir('vela-decoupling-')
  const db = openDatabase({ path: ':memory:' })
  const runtime = createRuntime({
    db,
    ephemeral: true,
    mcp: false,
    trustOverride: () => true,
    defaultModel: createFauxModel({ responses: [fauxText('saved')] }),
  })
  opened.push({ runtime, cleanup: dir.cleanup })
  try {
    await runtime.ready()
    await runtime.sessions.create({
      id: 'save',
      location: { environment: 'local', cwd: dir.path },
    })
    await runtime.prompt('save', { text: 'start' })
    await runtime.waitForIdle('save')
    const { entries } = await runtime.sessions.tree('save')
    const entryId = entries[0]!.id
    db.exec(`
      CREATE TRIGGER block_pending_write BEFORE UPDATE OF label ON vela_messages
      WHEN NEW.label = 'pending'
      BEGIN
        SELECT RAISE(ABORT, 'storage unavailable');
      END;
    `)
    await expect(
      runtime.sessions.setLabel('save', entryId, 'pending'),
    ).rejects.toThrow('storage unavailable')
    expect((await runtime.sessions.list()).map((s) => s.id)).toContain('save')
    db.exec('DROP TRIGGER block_pending_write;')
    await runtime.sessions.setLabel('save', entryId, 'pending')
    const updated = await runtime.sessions.tree('save')
    expect(updated.entries[0]?.label).toBe('pending')
  } finally {
    await runtime.dispose().catch(() => {})
    if (db.open) db.close()
  }
})

test('channel stop precedes session/shared shutdown and failure does not skip either', async () => {
  const dir = tempDir('vela-decoupling-')
  const order: string[] = []
  const errors: string[] = []
  const runtime = createRuntime({
    ephemeral: true,
    mcp: false,
    trustOverride: () => true,
    defaultModel: createFauxModel({ responses: [fauxText('ok')] }),
    logger: {
      debug() {},
      info() {},
      warn() {},
      error(msg) {
        errors.push(msg)
      },
    },
    extensions: [
      function lifecycle(api) {
        api.on('session_shutdown', () => {
          order.push('session')
        })
        api.onShutdown(() => {
          order.push('shared')
        })
      },
    ],
  })
  opened.push({ runtime, cleanup: dir.cleanup })
  const adapter: ChannelAdapter = {
    name: 'probe',
    async start() {},
    async stop() {
      order.push('before')
      throw new Error('before failed')
    },
    async deliver() {
      return { externalMessageId: '1' }
    },
  }
  await runtime.ready()
  await runtime.registerChannel(adapter)
  await runtime.sessions.create({
    id: 'lifecycle',
    location: { environment: 'local', cwd: dir.path },
  })
  await runtime.prompt('lifecycle', { text: 'open' })
  await runtime.waitForIdle('lifecycle')
  const disposing = runtime.dispose()
  expect(runtime.dispose()).toBe(disposing)
  await disposing
  expect(order).toEqual(['before', 'session', 'shared'])
  expect(errors.join('\n')).toContain('before failed')
})
