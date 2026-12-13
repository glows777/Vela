import { expect, test } from 'bun:test'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createRuntime } from '@glows777/vela'
import { createFauxModel, tempDir } from '@glows777/vela/testing'
import { openDatabase } from '../../packages/vela/src/db/sqlite.ts'

for (const driver of ['vela', 'claude-code', 'codex', 'pi'])
  test(`${driver} preserves transcript IDs and charges two turns once across restart`, async () => {
    const dir = tempDir('vela-external-usage-')
    const fixture = join(import.meta.dir, '../fixtures/driver-turns.mjs')
    writeFileSync(
      join(dir.path, 'config.json'),
      JSON.stringify(
        driver === 'vela'
          ? {}
          : {
              drivers: {
                [driver]: {
                  command: process.execPath,
                  args: [fixture, driver, join(dir.path, 'usage.log')],
                },
              },
            },
      ),
    )
    const start = () =>
      createRuntime({
        agentDir: dir.path,
        hostEnv: { HOME: dir.path },
        defaultModel: createFauxModel({
          responses: [
            {
              text: 'fixture reply',
              reasoning: 'thought',
              usage: { input: 12, output: 3 },
            },
          ],
        }),
      })
    let rt = start()
    try {
      const project = await rt.projects.create({
        name: 'accounting',
        cwd: dir.path,
        defaultDriver: driver,
      })
      const id = project.hubSessionId!
      let firstId = ''
      for (const n of [1, 2]) {
        await rt.prompt(id, {
          text: `accounting ${n}`,
          clientMessageId: `account-${n}`,
        })
        await rt.waitForIdle(id)
        const history = (await rt.sessions.messages({ sessionId: id })).messages
        const replies = history.filter((m) => m.role === 'assistant')
        expect(replies).toHaveLength(n)
        expect(
          history
            .filter((m) => m.role === 'user')
            .flatMap((m) => m.clientMessageIds ?? []),
        ).toEqual(n === 1 ? ['account-1'] : ['account-1', 'account-2'])
        const last = replies.at(-1)!
        expect(JSON.stringify(last.content)).toContain('thought')
        if (driver !== 'vela')
          expect(last.details).toMatchObject({
            tools: [{ id: 'read-1', name: 'read', status: 'completed' }],
          })
        const summary = (await rt.sessions.listSummaries()).find(
          (s) => s.id === id,
        )
        expect(summary?.lastMessage).toBe(last.text)
        if (n === 1) firstId = last.id
        else expect(replies[0]?.id).toBe(firstId)
        const db = openDatabase({
          path: join(dir.path, 'vela.db'),
          readonly: true,
        })
        try {
          const rows = db.all<{ message_id: string; cost_usd: number | null }>(
            'SELECT message_id,cost_usd FROM usage_records WHERE session_id=? ORDER BY rowid',
            id,
          )
          expect(rows.map((r) => r.message_id)).toEqual(
            replies.map((r) => r.id),
          )
          const usage = await rt.projects.usage(project.id)
          expect(usage).toMatchObject({
            runs: n,
            records: n,
            inputTokens: 12 * n,
            outputTokens: 3 * n,
          })
          if (driver === 'codex') {
            expect(usage.unknownCostRecords).toBe(n)
            expect(rows.at(-1)?.cost_usd).toBeNull()
          } else if (driver !== 'vela') {
            expect(usage.knownCostUsd).toBeCloseTo(n * 0.01)
            expect(rows.at(-1)?.cost_usd).toBeCloseTo(0.01)
          }
        } finally {
          db.close()
        }
        if (n === 1) {
          await rt.dispose()
          rt = start()
        }
      }
    } finally {
      await rt.dispose()
      dir.cleanup()
    }
  }, 15000)
