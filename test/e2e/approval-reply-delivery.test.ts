import { afterEach, expect, test } from 'bun:test'
import type { ChannelAdapter, ChannelOutboundMessage } from '@glows777/vela'
import { fauxText, fauxToolCall } from '@glows777/vela/testing'
import { cleanupTestVelas, createTestVela } from '../support/vela.ts'

afterEach(cleanupTestVelas)

async function waitUntil(
  check: () => boolean | Promise<boolean>,
  label: string,
  timeoutMs = 15_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await check()) return
    await Bun.sleep(10)
  }
  throw new Error(`Timed out waiting for: ${label}`)
}

test('a delayed first reply keeps its own receipt when the same run answers again after wait_for_input', async () => {
  const t = createTestVela({
    responses: [
      // Step 1 asks for a decision, step 2 asks the question and ends the run. The run then waits
      // on `wait_for_input`, so this reply is enqueued while the run id stays open.
      fauxToolCall('wait_for_input', { reason: 'Need a colour' }),
      fauxText('Which colour should I use?'),
      // The answer resolves the waiting approval and resumes the same run under the same id.
      fauxText('Blue it is.'),
    ],
  })
  const sessionId = t.sessionId
  await t.ready()

  const attempts: ChannelOutboundMessage[] = []
  const delivered: ChannelOutboundMessage[] = []
  const adapter: ChannelAdapter = {
    name: 'lark',
    async start() {},
    async stop() {},
    async deliver(message) {
      attempts.push(message)
      if (attempts.length === 1) {
        // A transient transport failure delays the first reply; its retry is due ~1s later.
        throw new Error('Lark is briefly unavailable')
      }
      delivered.push(message)
      return {
        externalMessageId: delivered.length === 1 ? 'om_first' : 'om_second',
      }
    },
  }
  await t.runtime.registerChannel(adapter)
  await t.runtime.bindings.upsert({
    channel: 'lark',
    externalId: 'oc_group',
    kind: 'direct',
    sessionId,
    enabled: true,
  })

  await t.runtime.prompt(sessionId, { text: 'Ask me which colour to use' })
  await t.runtime.waitForIdle(sessionId)

  expect((await t.runtime.sessions.get(sessionId))?.state).toBe('waiting_human')
  expect(attempts).toHaveLength(1)
  expect(attempts[0]!.text).toBe('Which colour should I use?')

  // Answering resumes the same run: it commits the second assistant message and enqueues its
  // reply before the first reply's retry becomes due.
  await t.runtime.prompt(sessionId, { text: 'Blue' })
  await t.runtime.waitForIdle(sessionId)
  expect(delivered).toHaveLength(0)

  await waitUntil(async () => {
    const page = await t.runtime.sessions.messages({ sessionId })
    return (
      page.messages.filter(
        (message) => message.role === 'assistant' && message.delivery,
      ).length === 2
    )
  }, 'both assistant receipts persisted')

  expect(delivered.map((message) => message.text)).toEqual([
    'Which colour should I use?',
    'Blue it is.',
  ])
  const page = await t.runtime.sessions.messages({ sessionId })
  const question = page.messages.find(
    (message) => message.text === 'Which colour should I use?',
  )
  const answer = page.messages.find((message) => message.text === 'Blue it is.')
  // The delayed first reply writes its receipt to the message it was committed as, not to the
  // later message the resumed run committed under the same run id.
  expect(question?.delivery?.externalMessageId).toBe('om_first')
  expect(question?.delivery?.outboxId).toBe(delivered[0]!.outboxId)
  expect(answer?.delivery?.externalMessageId).toBe('om_second')
  expect(answer?.delivery?.outboxId).toBe(delivered[1]!.outboxId)
  expect(question?.id).not.toBe(answer?.id)
})
