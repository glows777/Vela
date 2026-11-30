import { expect, test } from 'bun:test'
import { realpathSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { z } from 'zod'
import { openDatabase } from '../../packages/vela/src/db/sqlite.ts'
import {
  fauxText,
  fauxToolCall,
} from '../../packages/vela/src/testing/core/index.ts'
import { createTestVela } from '../support/vela.ts'

test('a TX1 SQLite checkpoint failure aborts before tool execution and rolls back cleanly before follow-up and disk resume', async () => {
  const cwd = realpathSync(
    await mkdtemp(join(tmpdir(), 'vela-checkpoint-failure-')),
  )
  const dataDir = join(cwd, 'data')
  const db = openDatabase({ path: join(dataDir, 'vela.db') })
  const failure = 'checkpoint disk unavailable'
  let executions = 0
  const t = createTestVela({
    cwd,
    dataDir,
    db,
    sessionId: 'failure',
    allowPendingResponses: true,
    responses: [
      [
        fauxToolCall('probe_write', { value: 1 }),
        fauxToolCall('probe_write', { value: 2 }),
      ],
      fauxText('follow-up accepted'),
    ],
    extensions: [
      function probe(api) {
        api.registerTool({
          name: 'write',
          description: 'side effect',
          inputSchema: z.object({ value: z.number() }),
          execute: async () => {
            executions++
            return 'written'
          },
        })
      },
    ],
  })
  try {
    await t.ready()
    db.exec(`
      CREATE TRIGGER fail_tx1_checkpoint BEFORE INSERT ON vela_tool_calls
      BEGIN
        SELECT RAISE(ABORT, '${failure}');
      END;
    `)
    await expect(t.run('write twice')).rejects.toThrow(failure)
    expect(executions).toBe(0)
    expect(t.model.calls).toHaveLength(1)
    expect(
      db.get<{ c: number }>(
        'SELECT COUNT(*) AS c FROM vela_tool_calls WHERE session_id = ?',
        'failure',
      )!.c,
    ).toBe(0)
    db.exec('DROP TRIGGER fail_tx1_checkpoint;')
    await t.run('continue normally')
    expect(t.model.calls).toHaveLength(2)
    expect(t.lastAssistantText()).toBe('follow-up accepted')
    expect(executions).toBe(0)
    await t.cleanup({ keepDir: true })
    db.close()

    const restored = createTestVela({
      cwd,
      dataDir,
      sessionId: 'failure',
      responses: [fauxText('resumed')],
    })
    try {
      await restored.ready()
      expect(restored.messages.length).toBeGreaterThanOrEqual(2)
      await restored.run('another ordinary prompt')
      expect(restored.lastAssistantText()).toBe('resumed')
      expect(executions).toBe(0)
    } finally {
      await restored.cleanup({ keepDir: true })
    }
  } finally {
    await t.cleanup({ keepDir: true }).catch(() => {})
    if (db.open) db.close()
    await rm(cwd, { recursive: true, force: true })
  }
})
