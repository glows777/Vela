import { afterEach, expect, test } from 'bun:test'
import {
  fauxError,
  fauxHang,
  fauxText,
  fauxToolCall,
} from '../../packages/vela/src/testing/core/index.ts'
import { cleanupTestVelas, createTestVela } from '../support/vela.ts'

afterEach(cleanupTestVelas)

// Messages steered during a run (as in pi). Faux response functions run when the request
// arrives, so steering inside them deterministically simulates "the user typed again while the model was running".

test('steer is injected after the current step, before the next model request', async () => {
  const t = createTestVela({
    files: { 'a.txt': 'A' },
    responses: [
      () => {
        void t.runtime.steer(t.sessionId, 'Read b instead')
        return fauxToolCall('read', { path: 'a.txt' })
      },
      fauxText('OK'),
    ],
  })

  await t.run('Read a')

  // Second request: the steer message follows right after the tool result
  expect(t.model.calls[1]!.lastUserText).toBe('Read b instead')
  expect(t.messages.map((m) => m.role)).toEqual([
    'user',
    'assistant',
    'tool',
    'user',
    'assistant',
  ])
  expect(t.eventsOf('run_started')).toHaveLength(1)
  expect(t.eventsOf('run_finished').map((e) => e.status)).toEqual(['completed'])
})

test('a steer that arrives on the final answer keeps the loop going', async () => {
  const t = createTestVela({
    responses: [
      () => {
        void t.runtime.steer(t.sessionId, 'Add one more line')
        return fauxText('First line')
      },
      fauxText('Second line'),
    ],
  })

  await t.run('Say something')

  expect(t.model.calls).toHaveLength(2)
  expect(t.lastAssistantText()).toBe('Second line')
  expect(t.eventsOf('run_finished').map((e) => e.status)).toEqual(['completed'])
})

test('multiple steers queued during a step are injected together before the next model request', async () => {
  const t = createTestVela({
    responses: [
      () => {
        void t.runtime.steer(t.sessionId, 'three')
        void t.runtime.steer(t.sessionId, 'four')
        return fauxText('d')
      },
      fauxText('e'),
    ],
  })

  await t.run('Again')
  expect(t.model.calls).toHaveLength(2)
  expect(t.model.calls.at(-1)!.prompt.slice(-2)).toMatchObject([
    { role: 'user', content: [{ type: 'text', text: 'three' }] },
    { role: 'user', content: [{ type: 'text', text: 'four' }] },
  ])
})

test('prompt() and steer() while running queue inputs; clearQueue() clears both before stop()', async () => {
  const t = createTestVela({
    responses: [fauxHang('Thinking')],
    allowPendingResponses: true,
  })
  const running = t.run('Think slowly')
  while (!t.streamedText()) await Bun.sleep(1)

  await t.runtime.prompt(t.sessionId, { text: 'Queued turn' })
  await t.runtime.steer(t.sessionId, 'Interject')
  expect(
    (await t.runtime.sessions.inspect(t.sessionId)).queuedSteering,
  ).toEqual(['Queued turn', 'Interject'])

  // Clear the queue before stopping (as TUI / CLI do)
  expect(await t.runtime.sessions.clearQueue(t.sessionId)).toEqual({
    steering: ['Queued turn', 'Interject'],
  })
  await t.runtime.stop(t.sessionId)
  await running
  expect((await t.runtime.sessions.inspect(t.sessionId)).isRunning).toBe(false)
  expect(t.eventsOf('run_finished').at(-1)?.status).toBe('stopped')
})

test('stop() aborts the active run and preserves unconsumed steer messages in the queue', async () => {
  const t = createTestVela({
    responses: [fauxHang('Thinking')],
    allowPendingResponses: true,
  })
  const running = t.run('Think slowly')
  while (!t.streamedText()) await Bun.sleep(1)
  await t.runtime.steer(t.sessionId, 'Do this later')

  await t.runtime.stop(t.sessionId)
  await running

  expect(t.model.calls).toHaveLength(1)
  expect(t.eventsOf('run_finished').at(-1)?.status).toBe('stopped')
  expect(
    (await t.runtime.sessions.inspect(t.sessionId)).queuedSteering,
  ).toEqual(['Do this later'])
})

test('queued steer messages still run in a new turn after the active turn fails', async () => {
  const t = createTestVela({
    responses: [
      () => {
        void t.runtime.steer(t.sessionId, 'Different question')
        return fauxError('400 Bad Request')
      },
      fauxText('OK'),
    ],
  })

  await t.ready()
  await t.runtime.prompt(t.sessionId, { text: 'Bad request' })
  const deadline = Date.now() + 3000
  while (t.eventsOf('run_finished').length < 2 && Date.now() < deadline) {
    await Bun.sleep(5)
  }
  await t.runtime.waitForIdle(t.sessionId)
  await t.refreshMessages()

  expect(t.eventsOf('run_finished').map((e) => e.status)).toEqual([
    'failed',
    'completed',
  ])
  expect(t.eventsOf('run_finished')[0]?.error).toContain('400 Bad Request')
  expect(t.lastAssistantText()).toBe('OK')
})

test('steer on an idle session behaves like prompt()', async () => {
  const t = createTestVela({ responses: [fauxText('one'), fauxText('two')] })
  await t.ready()

  await t.runtime.steer(t.sessionId, 'Hello')
  await t.runtime.waitForIdle(t.sessionId)
  await t.runtime.steer(t.sessionId, 'Bye')
  await t.runtime.waitForIdle(t.sessionId)

  expect(t.model.calls.map((c) => c.lastUserText)).toEqual(['Hello', 'Bye'])
})

test('thinking text from the model is streamed as thinking_delta updates', async () => {
  const t = createTestVela({
    responses: [{ reasoning: 'Let me think first', text: 'Answer' }],
  })

  await t.run('Question')

  expect(
    t.deltas
      .flatMap((e) => (e.type === 'thinking_delta' ? [e.delta] : []))
      .join(''),
  ).toBe('Let me think first')
  expect(t.streamedText()).toBe('Answer')
})

test('an extension command can stop the running task without waiting on itself', async () => {
  const t = createTestVela({
    responses: [fauxHang('Thinking')],
    allowPendingResponses: true,
    extensions: [
      (vela) =>
        vela.registerCommand('stop', {
          handler: async (_args, ctx) => {
            await t.runtime.stop(ctx.session.id)
            ctx.notify('stopped')
          },
        }),
    ],
  })
  const running = t.run('Think slowly')
  while (!t.streamedText()) await Bun.sleep(1)

  await t.run('/stop')
  await running

  expect(t.eventsOf('run_finished').map((e) => e.status)).toEqual(['stopped'])
  expect(t.eventsOf('notify').map((e) => e.message)).toEqual(['stopped'])
})

test('compact() rejects while a prompt turn holds the session', async () => {
  const t = createTestVela({
    responses: [fauxHang('Thinking')],
    allowPendingResponses: true,
  })
  const running = t.run('Think slowly')
  while (!t.streamedText()) await Bun.sleep(1)

  await expect(t.runtime.sessions.compact(t.sessionId)).rejects.toThrow(
    /running/i,
  )
  await t.runtime.stop(t.sessionId)
  await running
})
