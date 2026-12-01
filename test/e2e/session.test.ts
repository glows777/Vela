import { afterEach, expect, test } from 'bun:test'
import { rmSync } from 'node:fs'
import { join } from 'node:path'
import { openDatabase } from '../../packages/vela/src/db/sqlite.ts'
import {
  fauxHang,
  fauxText,
  fauxToolCall,
} from '../../packages/vela/src/testing/core/index.ts'
import {
  cleanupTestVelas,
  createTestVela,
  type TestVela,
  tempDir,
} from '../support/vela.ts'

afterEach(cleanupTestVelas)

function savedRoles(t: TestVela): string[] {
  if (!t.exists('vela.db')) return []
  const db = openDatabase({ path: join(t.dataDir, 'vela.db'), readonly: true })
  try {
    return db
      .all<{ content_json: string }>(
        "SELECT content_json FROM vela_messages WHERE session_id = 'default' AND kind = 'message' ORDER BY seq",
      )
      .map((row) => (JSON.parse(row.content_json) as { role: string }).role)
  } finally {
    db.close()
  }
}

test('a resumed Vela continues the saved conversation', async () => {
  const first = createTestVela({ responses: [fauxText('First answer')] })
  await first.run('hello')
  await first.cleanup({ keepDir: true })

  const second = createTestVela({
    cwd: first.cwd,
    responses: [
      (req) =>
        fauxText(
          JSON.stringify(req.prompt).includes('First answer')
            ? 'I remember'
            : "I don't remember",
        ),
    ],
  })
  try {
    await second.ready()
    expect(second.messages.map((m) => m.role)).toEqual(['user', 'assistant'])
    await second.run('Do you remember?')
    expect(second.lastAssistantText()).toBe('I remember')
  } finally {
    await second.cleanup()
    rmSync(first.cwd, { recursive: true, force: true })
  }
})

test('each message is written as it enters the history, so a killed process keeps the finished steps (like pi)', async () => {
  const t = createTestVela({
    files: { 'a.txt': 'A' },
    responses: [fauxToolCall('read', { path: 'a.txt' }), fauxHang('…')],
  })
  const running = t.run('Read a.txt')
  // The second request is still running: the first step is already on disk
  while (savedRoles(t).length < 3) await Bun.sleep(1)
  expect(savedRoles(t)).toEqual(['user', 'assistant', 'tool'])
  await t.runtime.stop(t.sessionId)
  await running
  expect(t.eventsOf('run_finished').at(-1)?.status).toBe('stopped')
})

test('ephemeralSessions keeps an in-memory session isolated from on-disk saved history', async () => {
  const first = createTestVela({ responses: [fauxText('First answer')] })
  await first.run('hello')
  await first.cleanup({ keepDir: true })
  const second = createTestVela({
    cwd: first.cwd,
    ephemeralSessions: true,
    responses: [fauxText('Isolated answer')],
  })
  try {
    await second.ready()
    expect(second.messages).toEqual([])
    await second.run('hi')
    expect(second.lastAssistantText()).toBe('Isolated answer')

    const reopened = createTestVela({ cwd: first.cwd })
    await reopened.ready()
    expect(JSON.stringify(reopened.messages)).toContain('First answer')
    expect(JSON.stringify(reopened.messages)).not.toContain('Isolated answer')
    await reopened.cleanup({ keepDir: true })
  } finally {
    await second.cleanup()
    rmSync(first.cwd, { recursive: true, force: true })
  }
})

test('an empty data dir reports no saved session summaries until a turn runs', async () => {
  const t = createTestVela()
  await t.ready()
  expect(await t.runtime.sessions.listSummaries()).toEqual([])
  expect(t.messages).toEqual([])
})

test('sessions with different ids are stored separately', async () => {
  const dir = tempDir()
  try {
    const a = createTestVela({
      cwd: dir.path,
      sessionId: 'a',
      responses: [fauxText('A')],
    })
    await a.run('in a')
    await a.cleanup({ keepDir: true })

    const b = createTestVela({
      cwd: dir.path,
      sessionId: 'b',
      responses: [fauxText('B')],
    })
    await b.run('in b')
    await b.cleanup({ keepDir: true })

    const db = openDatabase({
      path: join(dir.path, '.vela-data/vela.db'),
      readonly: true,
    })
    try {
      const aRows = db.all<{ content_json: string }>(
        "SELECT content_json FROM vela_messages WHERE session_id = ? AND kind = 'message'",
        'a',
      )
      const bRows = db.all<{ content_json: string }>(
        "SELECT content_json FROM vela_messages WHERE session_id = ? AND kind = 'message'",
        'b',
      )
      expect(aRows.length).toBeGreaterThan(0)
      expect(bRows.length).toBeGreaterThan(0)
      expect(JSON.stringify(aRows)).not.toContain('in b')
    } finally {
      db.close()
    }

    const again = createTestVela({ cwd: dir.path, sessionId: 'a' })
    await again.ready()
    expect(JSON.stringify(again.messages)).toContain('in a')
    expect(JSON.stringify(again.messages)).not.toContain('in b')
  } finally {
    await cleanupTestVelas()
    dir.cleanup()
  }
})

test('dataDir keeps sessions, memory and usage out of the working directory', async () => {
  const t = createTestVela({
    dataDir: '.vela-data',
    responses: [fauxText('ok')],
  })
  await t.run('hi')

  expect(t.exists('vela.db')).toBe(true)
  expect(t.dataDir).toBe(t.path('.vela-data'))
  const top = Array.from(
    new Bun.Glob('*').scanSync({ cwd: t.cwd, onlyFiles: false, dot: true }),
  )
  expect(top.sort()).toEqual(['.vela-data'])
})

test('token usage is appended to the usage log for every model step', async () => {
  const t = createTestVela({
    responses: [
      fauxText('a', { usage: { input: 100, output: 10 } }),
      fauxText('b', { usage: { input: 120, output: 12 } }),
    ],
  })
  await t.run('1')
  await t.run('2')

  const db = openDatabase({ path: join(t.dataDir, 'vela.db'), readonly: true })
  try {
    const rows = db.all<{ model: string; output_tokens: number }>(
      'SELECT model, output_tokens FROM usage_records ORDER BY created_at',
    )
    expect(rows).toHaveLength(2)
    expect(rows.map((r) => r.output_tokens)).toEqual([10, 12])
    expect(rows.map((r) => r.model)).toEqual(['faux', 'faux'])
  } finally {
    db.close()
  }
  expect((await t.runtime.sessions.status(t.sessionId)).usage).toMatchObject({
    inputTokens: 220,
    outputTokens: 22,
  })
})

test('prompt cache simulation: a stable system prompt is read from cache on the next request', async () => {
  const t = createTestVela({
    faux: { cache: true },
    responses: [fauxText('a'), fauxText('b')],
  })
  await t.run('1')
  await t.run('2')
  const db = openDatabase({ path: join(t.dataDir, 'vela.db'), readonly: true })
  try {
    const usage = db.all<{
      cache_write_tokens: number
      cache_read_tokens: number
    }>(
      'SELECT cache_write_tokens, cache_read_tokens FROM usage_records ORDER BY created_at',
    )
    expect(usage[0]!.cache_write_tokens).toBeGreaterThan(0)
    expect(t.model.calls[1]!.system).toBe(t.model.calls[0]!.system)
    // The closing JSON delimiters of the first request are outside the shared prefix.
    expect(
      Math.abs(usage[1]!.cache_read_tokens - usage[0]!.cache_write_tokens),
    ).toBeLessThanOrEqual(1)
  } finally {
    db.close()
  }
})
