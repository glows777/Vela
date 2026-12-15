import { afterEach, expect, test } from 'bun:test'
import { join } from 'node:path'
import { openDatabase } from '../../packages/vela/src/db/sqlite.ts'
import {
  fauxText,
  fauxToolCall,
} from '../../packages/vela/src/testing/core/index.ts'
import { cleanupTestVelas, createTestVela } from '../support/vela.ts'

afterEach(cleanupTestVelas)

test('plain text reply streams, ends the loop and saves the session', async () => {
  const t = createTestVela({
    responses: [fauxText('Hi, this is Vela.')],
  })

  await t.run('hello')

  expect(t.eventTypes()).toEqual([
    'run_started',
    'message_committed',
    'message_committed',
    'run_finished',
  ])
  expect(t.events[0]).toMatchObject({
    type: 'run_started',
    sessionId: 'default',
    trigger: 'user',
  })
  expect(t.eventsOf('message_committed').map((e) => e.message.role)).toEqual([
    'user',
    'assistant',
  ])
  expect(
    t.deltas.filter((d) => d.type === 'text_delta').length,
  ).toBeGreaterThan(0)
  expect(t.eventsOf('message_committed')[1]).toMatchObject({
    type: 'message_committed',
    message: {
      role: 'assistant',
      content: [{ type: 'text', text: 'Hi, this is Vela.' }],
    },
  })
  expect(t.streamedText()).toBe('Hi, this is Vela.')
  expect(t.eventsOf('run_finished').at(-1)).toMatchObject({
    type: 'run_finished',
    status: 'completed',
  })
  expect(t.messages.map((m) => m.role)).toEqual(['user', 'assistant'])
  expect(t.lastAssistantText()).toBe('Hi, this is Vela.')

  const db = openDatabase({ path: join(t.dataDir, 'vela.db'), readonly: true })
  try {
    const msgs = db.all<{ content_json: string }>(
      "SELECT content_json FROM vela_messages WHERE session_id = 'default'",
    )
    expect(JSON.stringify(msgs)).toContain('Hi, this is Vela')
    const usage = db.all<{ id: string }>('SELECT id FROM usage_records')
    expect(usage.length).toBeGreaterThan(0)
  } finally {
    db.close()
  }
})

test('the model receives the system prompt, the tool list and the user message', async () => {
  const t = createTestVela({ responses: [fauxText('ok')] })
  await t.run('What tools are there?')

  const [req] = t.model.calls
  expect(req!.kind).toBe('stream')
  expect(req!.lastUserText).toBe('What tools are there?')
  expect(req!.system.length).toBeGreaterThan(0)
  expect(req!.tools).toEqual(expect.arrayContaining(['read', 'bash', 'memory']))
  expect(req!.system).toContain('Be concise in your responses.')
  expect(req!.system).toContain(
    'Show file paths clearly when working with files.',
  )
  expect(req!.system).toContain('<model>\nYou are powered by the model ')
  expect(req!.system).toContain('<cwd>')
  expect(req!.system).not.toContain('<env>')
  expect(req!.system).not.toContain('Current date:')
  expect(req!.system).not.toContain('\ntimezone:')
})

test('multi-turn: the second request carries the first exchange', async () => {
  const t = createTestVela({
    responses: [
      fauxText('Got it, your name is Sam.'),
      (req) => {
        const history = JSON.stringify(req.prompt)
        return fauxText(
          history.includes('My name is Sam')
            ? 'Your name is Sam.'
            : "I don't know.",
        )
      },
    ],
  })

  await t.run('My name is Sam')
  await t.run('What is my name?')

  expect(t.lastAssistantText()).toBe('Your name is Sam.')
  expect(t.messages.map((m) => m.role)).toEqual([
    'user',
    'assistant',
    'user',
    'assistant',
  ])
  expect(t.model.calls).toHaveLength(2)
})

test('a tool call is executed relative to cwd and its result goes back to the model', async () => {
  const t = createTestVela({
    files: { 'notes/a.txt': 'hello from a.txt\n' },
    responses: [
      fauxToolCall('read', { path: 'notes/a.txt' }),
      (req) =>
        fauxText(
          `Got: ${req.toolResults[0]?.output.includes('hello from a.txt') ? 'hello' : '??'}`,
        ),
    ],
  })

  await t.run('Read notes/a.txt')

  expect(t.eventTypes()).toEqual([
    'run_started',
    'message_committed',
    'message_committed',
    'tool_started',
    'tool_finished',
    'message_committed',
    'message_committed',
    'run_finished',
  ])
  expect(t.eventsOf('message_committed').map((e) => e.message.role)).toEqual([
    'user',
    'assistant',
    'tool',
    'assistant',
  ])
  expect(t.eventsOf('tool_started')[0]).toMatchObject({
    toolName: 'read',
    input: { path: 'notes/a.txt' },
  })
  expect(t.eventsOf('tool_finished')[0]).toMatchObject({
    toolName: 'read',
    isError: false,
    durationMs: expect.any(Number),
  })
  expect(t.lastAssistantText()).toBe('Got: hello')
  expect(t.messages.map((m) => m.role)).toEqual([
    'user',
    'assistant',
    'tool',
    'assistant',
  ])
})
