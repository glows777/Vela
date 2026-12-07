import { afterEach, expect, test } from 'bun:test'
import { rmSync } from 'node:fs'
import { fauxHang, fauxText } from '@glows777/vela/testing'
import { cleanupTestVelas, createTestVela } from '../support/vela.ts'

afterEach(cleanupTestVelas)

const waitFor = async (check: () => boolean | Promise<boolean>) => {
  const deadline = Date.now() + 5_000
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error('Timed out')
    await Bun.sleep(5)
  }
}

test('a prompt clientMessageId is persisted on the committed user message', async () => {
  const t = createTestVela({ responses: [fauxText('done')] })
  await t.ready()
  await t.runtime.prompt(t.sessionId, {
    text: 'hello',
    clientMessageId: 'composer-1',
  })
  await t.runtime.waitForIdle(t.sessionId)

  const page = await t.runtime.sessions.messages({ sessionId: t.sessionId })
  const user = page.messages.find((message) => message.role === 'user')
  expect(user?.clientMessageIds).toEqual(['composer-1'])
  expect(user?.text).toBe('hello')
})

test('batched inputs keep every clientMessageId on one committed user message', async () => {
  const t = createTestVela({
    responses: [fauxHang('working'), fauxText('batch answer')],
  })
  await t.ready()
  await t.runtime.prompt(t.sessionId, { text: 'first run' })
  await waitFor(() => t.model.calls.length === 1)

  await t.runtime.prompt(t.sessionId, {
    text: 'batched one',
    clientMessageId: 'batch-1',
  })
  await t.runtime.prompt(t.sessionId, {
    text: 'batched two',
    clientMessageId: 'batch-2',
  })
  await t.runtime.stop(t.sessionId)
  await t.runtime.waitForIdle(t.sessionId)

  const page = await t.runtime.sessions.messages({ sessionId: t.sessionId })
  const batched = page.messages.find(
    (message) =>
      message.role === 'user' && message.text.includes('batched one'),
  )
  expect(batched?.text).toContain('batched two')
  expect(batched?.clientMessageIds).toEqual(['batch-1', 'batch-2'])
})

test('clientMessageIds survive a runtime restart on the same vela.db', async () => {
  const first = createTestVela({ responses: [fauxText('first answer')] })
  await first.ready()
  await first.runtime.prompt(first.sessionId, {
    text: 'remember this',
    clientMessageId: 'reconnect-1',
  })
  await first.runtime.waitForIdle(first.sessionId)
  await first.cleanup({ keepDir: true })

  const second = createTestVela({ cwd: first.cwd })
  try {
    await second.ready()
    const page = await second.runtime.sessions.messages({
      sessionId: second.sessionId,
    })
    expect(page.messages.map((message) => message.clientMessageIds)).toEqual([
      ['reconnect-1'],
      undefined,
    ])
  } finally {
    await second.cleanup()
    rmSync(first.cwd, { recursive: true, force: true })
  }
})
