import { afterEach, expect, test } from 'bun:test'
import { openDatabase } from '../../packages/vela/src/db/index.ts'
import { loadModels } from '../../packages/vela/src/driver/index.ts'
import { sessionActivity } from '../../packages/vela/src/runtime/session-activity.ts'
import { responsesReply } from '../support/responses.ts'
import { cleanupTestVelas, createTestVela, tempDir } from '../support/vela.ts'

afterEach(cleanupTestVelas)

test('activity selects visible branches, distinct local dates, and the first user text without a search limit', () => {
  const db = openDatabase({ path: ':memory:' })
  try {
    const ids: string[] = []
    const before = new Date(2026, 2, 7, 23, 59).toISOString()
    const after = new Date(2026, 2, 8, 0, 1).toISOString()
    db.transaction(() => {
      for (let i = 0; i < 105; i++) {
        const id = `session-${i}`
        ids.push(id)
        db.run(
          'INSERT INTO sessions(id,created_at,updated_at,archived) VALUES(?,?,?,?)',
          id,
          before,
          after,
          i === 104 ? 1 : 0,
        )
        for (const [seq, text, parent, role] of [
          [1, 'First user request', null, 'user'],
          [2, 'Hidden branch äpfel', '1', 'assistant'],
          [
            3,
            `More about the 100% fix ${'x'.repeat(60)} äpfel project message`,
            '1',
            'user',
          ],
          [4, 'Second day', '3', 'assistant'],
        ] as const)
          db.run(
            "INSERT INTO vela_messages(session_id,id,parent_id,seq,kind,role,content_json,created_at) VALUES(?,?,?,?,'message',?,?,?)",
            id,
            String(seq),
            parent,
            seq,
            role,
            JSON.stringify({ role, content: text }),
            seq === 4 ? after : before,
          )
        db.run("UPDATE sessions SET leaf_message_id='4' WHERE id=?", id)
      }
    })
    const load = (query?: string) =>
      sessionActivity(db, { sessionIds: ids, query })
    expect(load()).toHaveLength(208)
    expect(load('HIDDEN')).toEqual([])
    expect(load('100%')).toHaveLength(104)
    expect(load('FIRST')).toHaveLength(104)
    const unicodeHits = load('ÄPFEL')
    expect(unicodeHits).toHaveLength(104)
    expect(unicodeHits[0]?.preview).toContain('äpfel project message')
    expect('text' in unicodeHits[0]!).toBe(false)
    expect(load('äpfel')).toHaveLength(104)
    expect(load('ÄP')).toHaveLength(104)
    expect(
      sessionActivity(db, { sessionIds: [ids[0]!], firstUserOnly: true }),
    ).toEqual([
      {
        sessionId: ids[0]!,
        messageId: '1',
        createdAt: before,
        preview: 'First user request',
      },
    ])
    expect(sessionActivity(db, { sessionIds: [] })).toEqual([])
    expect(
      sessionActivity(db, { sessionIds: [ids[0]!] }).map((x) => x.messageId),
    ).toEqual(['4', '3'])
  } finally {
    db.close()
  }
})

test('a first reply can suggest a title once without blocking, replacing a manual name or reordering sessions', async () => {
  const dir = tempDir('vela-title-')
  const original = globalThis.fetch
  let suggestions = 0
  const gate = Promise.withResolvers<void>()
  globalThis.fetch = (async (_input, init) => {
    const body = JSON.parse(String(init?.body))
    if (!body.stream) {
      suggestions++
      await gate.promise
    }
    return responsesReply(body)
  }) as typeof fetch
  try {
    const providers = loadModels({
      agentDir: dir.path,
      env: { OPENAI_API_KEY: 'test' },
    })
    const t = createTestVela({ model: 'openai/gpt-5.5', providers })
    await t.ready()
    const rt = t.runtime
    for (const id of ['auto', 'override', 'named']) {
      await rt.sessions.create({
        id,
        name: id === 'named' ? 'Already named' : null,
        location: { environment: 'local', cwd: t.cwd },
      })
      await rt.prompt(id, {
        text: 'Explain\n the shared session list',
        autoTitle: true,
      })
      await rt.waitForIdle(id)
    }
    const before = await rt.sessions.get('auto')
    expect(before?.name).toBe('Explain the shared session list')
    await rt.sessions.rename('override', 'Personal name')
    expect(suggestions).toBe(2)
    gate.resolve()
    await rt.waitForIdle()
    expect(await rt.sessions.get('auto')).toMatchObject({
      name: 'OK',
      updatedAt: before!.updatedAt,
    })
    expect((await rt.sessions.get('override'))?.name).toBe('Personal name')
    expect((await rt.sessions.get('named'))?.name).toBe('Already named')
    await rt.prompt('auto', { text: 'Another question', autoTitle: true })
    await rt.waitForIdle()
    expect(suggestions).toBe(2)
    expect(
      (await rt.sessions.messages({ sessionId: 'auto' })).messages,
    ).toHaveLength(4)
  } finally {
    gate.resolve()
    globalThis.fetch = original
    dir.cleanup()
  }
}, 15000)
