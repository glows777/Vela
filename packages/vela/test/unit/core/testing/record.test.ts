import { afterEach, expect, test } from 'bun:test'
import { statSync } from 'node:fs'
import { join } from 'node:path'
import {
  cleanupTestVelas,
  createTestVela,
  replayScenario,
  tempDir,
} from '@glows777/vela/testing'
import { generateText } from 'ai'
import type { RuntimeEvent } from '../../../../src/runtime-sdk-types.ts'
import {
  createFauxModel,
  type FauxScenario,
  fauxError,
  fauxHang,
  fauxStreamError,
  fauxText,
  fauxToolCall,
} from '../../../../src/testing/core/faux.ts'
import { recordModel } from '../../../../src/testing/core/record.ts'

afterEach(cleanupTestVelas)

/** Record a session with a faux model standing in for the "real model" */
async function record(
  responses: Parameters<typeof createFauxModel>[0],
  inputs: string[],
  files: Record<string, string> = {},
) {
  const dir = tempDir('vela-record-')
  const path = join(dir.path, 'scenario.json')
  const recorder = recordModel(createFauxModel(responses), { path })
  const t = createTestVela({ model: recorder.model, files })
  let currentInput = ''
  t.runtime.events.subscribe((event) => {
    if (event.type === 'run_started') recorder.addInput(currentInput)
  })
  for (const input of inputs) {
    currentInput = input
    await t.run(input).catch(() => {})
  }
  await recorder.flush()
  const scenario = (await Bun.file(path).json()) as FauxScenario
  return { t, path, scenario, dir }
}

const shape = (events: RuntimeEvent[]) =>
  events.map((e) =>
    e.type === 'tool_started' ? `tool_started:${e.toolName}` : e.type,
  )

test('a recorded session replays offline with the same events and answers', async () => {
  const files = { 'notes.txt': 'remember the milk' }
  const { t, path, scenario, dir } = await record(
    {
      responses: [
        fauxToolCall('read', { path: 'notes.txt' }),
        (req) => fauxText(`It says: ${req.toolResults[0]?.output}`),
        fauxText('Second turn'),
      ],
    },
    ['Read notes.txt', 'Say one more thing'],
    files,
  )
  try {
    expect(scenario.inputs).toEqual(['Read notes.txt', 'Say one more thing'])
    expect(scenario.responses).toHaveLength(3)
    expect(scenario.responses[0]!.toolCalls).toMatchObject([
      { name: 'read', input: { path: 'notes.txt' } },
    ])
    expect(scenario.responses[1]!.text).toContain('remember the milk')

    const replay = await replayScenario(path, { files })
    expect(replay.errors).toEqual([undefined, undefined])
    expect(shape(replay.t.events)).toEqual(shape(t.events))
    expect(replay.t.messages.map((m) => m.role)).toEqual(
      t.messages.map((m) => m.role),
    )
    expect(replay.t.lastAssistantText()).toBe('Second turn')
  } finally {
    dir.cleanup()
  }
})

test('request errors, mid-stream errors and retries are recorded as faux errors', async () => {
  const { scenario, path, dir } = await record(
    {
      responses: [
        fauxError('503 Service Unavailable'),
        fauxStreamError('ECONNRESET', 'half a reply'),
        fauxText('Finally worked'),
        fauxError('400 Bad Request'),
      ],
    },
    ['First question', 'Second question'],
  )
  try {
    expect(scenario.responses).toEqual([
      { error: '503 Service Unavailable' },
      { text: 'half a reply', streamError: 'ECONNRESET' },
      expect.objectContaining({ text: 'Finally worked' }),
      { error: '400 Bad Request' },
    ])
    const replay = await replayScenario(path)
    expect(replay.t.eventsOf('auto_retry_start')).toHaveLength(2)
    expect(replay.errors[0]).toBeUndefined()
    expect((replay.errors[1] as Error).message).toContain('400')
  } finally {
    dir.cleanup()
  }
})

test('an aborted request is recorded as hang', async () => {
  const dir = tempDir('vela-record-')
  const path = join(dir.path, 'scenario.json')
  try {
    const recorder = recordModel(
      createFauxModel({
        responses: [fauxHang('Halfway through a thought')],
      }),
      { path },
    )
    const t = createTestVela({ model: recorder.model })
    const running = t.run('Wait')
    while (!t.streamedText()) await Bun.sleep(1)
    await t.runtime.stop(t.sessionId)
    await running.catch(() => {})
    await recorder.flush()
    expect(recorder.scenario().responses).toEqual([
      { text: 'Halfway through a thought', hang: true },
    ])
    expect(recorder.scenario().generate).toBeUndefined()
  } finally {
    dir.cleanup()
  }
})

test('generateText requests are recorded in the generate queue', async () => {
  const dir = tempDir('vela-record-')
  const path = join(dir.path, 'scenario.json')
  try {
    const recorder = recordModel(
      createFauxModel({ responses: [], generate: [fauxText('Summary')] }),
      { path },
    )
    const { text } = await generateText({
      model: recorder.model as Parameters<typeof generateText>[0]['model'],
      prompt: 'x',
    })
    expect(text).toBe('Summary')
    await recorder.flush()
    const scenario = (await Bun.file(path).json()) as FauxScenario
    expect(scenario.responses).toEqual([])
    expect(scenario.generate).toEqual([
      expect.objectContaining({ text: 'Summary' }),
    ])
  } finally {
    dir.cleanup()
  }
})

test('replayScenario needs recorded inputs', async () => {
  const dir = tempDir('vela-record-')
  try {
    const path = join(dir.path, 'no-inputs.json')
    await Bun.write(path, JSON.stringify({ responses: [{ text: 'x' }] }))
    await expect(replayScenario(path)).rejects.toThrow('inputs')
  } finally {
    dir.cleanup()
  }
})

test('the recording is readable only by the current user', async () => {
  const { path, dir } = await record({ responses: [fauxText('hi')] }, ['hello'])
  try {
    expect(statSync(path).mode & 0o777).toBe(0o600)
  } finally {
    dir.cleanup()
  }
})
