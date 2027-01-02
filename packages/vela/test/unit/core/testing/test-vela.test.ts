import { afterEach, expect, test } from 'bun:test'
import {
  cleanupTestVelas,
  createTestVela,
  fauxError,
  fauxText,
} from '@glows777/vela/testing'

afterEach(cleanupTestVelas)

test('t.messages and t.refreshMessages() retain compaction-preserved custom_message entries matching model context', async () => {
  const marker = 'PRESERVED_MEMORY_MARKER'
  const t = createTestVela({
    responses: [
      fauxText('first reply'),
      fauxError('maximum context length exceeded'),
      fauxText('recovered reply'),
    ],
    generate: [fauxText('## Goal\nCompacted summary')],
    limits: { maxInputTokens: 200, summaryThreshold: 1_000_000 },
    autoCompaction: true,
  })
  await t.ready()
  await t.runtime.memory.save({
    name: 'Release policy',
    type: 'project',
    description: marker,
    content: 'Always verify tests before merging.',
  })

  await t.run(`turn one ${'a'.repeat(500)}`)
  await t.run(`turn two ${'b'.repeat(500)}`)

  expect(t.eventsOf('compaction_finished')).toHaveLength(1)

  // The retried model call receives both the compaction summary and the preserved memory custom_message.
  const retryCall = t.model.calls.at(-1)
  expect(retryCall).toBeDefined()
  expect(JSON.stringify(retryCall?.prompt)).toContain('Compacted summary')
  expect(JSON.stringify(retryCall?.prompt)).toContain(marker)

  // Both t.messages and t.refreshMessages() match the hydrated model context.
  expect(JSON.stringify(t.messages)).toContain('Compacted summary')
  expect(JSON.stringify(t.messages)).toContain(marker)

  const refreshed = await t.refreshMessages()
  expect(JSON.stringify(refreshed)).toContain('Compacted summary')
  expect(JSON.stringify(refreshed)).toContain(marker)

  // Reopening the same session from disk also hydrates preserved entries on ready().
  const cwd = t.cwd
  const sessionId = t.sessionId
  await t.cleanup({ keepDir: true })

  const reopened = createTestVela({
    cwd,
    sessionId,
    allowPendingResponses: true,
  })
  await reopened.ready()
  expect(JSON.stringify(reopened.messages)).toContain('Compacted summary')
  expect(JSON.stringify(reopened.messages)).toContain(marker)
})
