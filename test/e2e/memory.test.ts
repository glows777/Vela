import { afterEach, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { openDatabase } from '../../packages/vela/src/db/sqlite.ts'
import { contextEntries } from '../../packages/vela/src/driver/diagnostics.ts'
import {
  MemoryStore,
  resolveMemoryDirs,
} from '../../packages/vela/src/runtime/memory/index.ts'
import {
  fauxHang,
  fauxSummary,
  fauxText,
  fauxToolCall,
} from '../../packages/vela/src/testing/core/index.ts'
import {
  captureConsole,
  cleanupTestVelas,
  createTestVela,
  type TestVela,
} from '../support/vela.ts'

afterEach(cleanupTestVelas)

const save = {
  action: 'save',
  name: 'favorite-language',
  description: "The user's favorite programming language",
  type: 'user',
  content: 'The user likes TypeScript best',
}

async function projectMemoryDir(t: TestVela): Promise<string> {
  await t.ready()
  const project = (await t.runtime.projects.getByCwd(t.cwd))!
  return resolveMemoryDirs(t.agentDir, project.id).localDir
}

test('a memory saved through the tool shows up in the next prompt and survives a restart', async () => {
  const t = createTestVela({
    responses: [
      (req) => {
        // An empty store adds no message; the rules explain how to save
        expect(req.system).toContain('How to use memory:')
        expect(req.lastUserText).toBe('Remember: TypeScript is my favorite')
        return fauxToolCall('memory', save)
      },
      fauxText('Got it'),
      (req) => {
        expect(req.system).not.toContain(
          "The user's favorite programming language",
        )
        expect(JSON.stringify(req.prompt)).toContain(
          "The user's favorite programming language",
        )
        return fauxText('You like TypeScript')
      },
    ],
  })

  await t.run('Remember: TypeScript is my favorite')
  expect(t.model.calls[1]!.toolResults[0]!.output).toContain('Saved to memory')
  await t.run('What is my favorite language?')
  expect(t.lastAssistantText()).toBe('You like TypeScript')

  const memDir = await projectMemoryDir(t)
  const index = readFileSync(join(memDir, 'MEMORY.md'), 'utf8')
  expect(index).toContain('favorite-language')
  await t.cleanup({ keepDir: true })

  // A new session in the same project shares project memory
  const restarted = createTestVela({
    cwd: t.cwd,
    sessionId: 'after-restart',
    responses: [fauxText('ok')],
  })
  await restarted.run('Hello')
  expect(restarted.model.calls[0]!.system).not.toContain(
    "The user's favorite programming language",
  )
  expect(JSON.stringify(restarted.model.calls[0]!.prompt)).toContain(
    "The user's favorite programming language",
  )
})

test('a saved memory arrives after the cached prefix, and an unchanged index is not repeated', async () => {
  const t = createTestVela({
    faux: { cache: true },
    responses: [
      fauxToolCall('memory', save),
      fauxText('Got it'),
      fauxText('You like TypeScript'),
      fauxToolCall('memory', save),
      fauxText('Still there'),
      fauxText('Yes'),
    ],
  })

  await t.run('Remember: TypeScript is my favorite')
  await t.run('What is my favorite language?')
  const second = t.model.calls[2]!
  expect(second.system).not.toContain(
    "The user's favorite programming language",
  )
  expect(JSON.stringify(second.prompt)).toContain(
    "The user's favorite programming language",
  )
  // The first prompt's whole request is still inside the prefix the second one reads
  const db = openDatabase({ path: join(t.dataDir, 'vela.db'), readonly: true })
  try {
    const usage = db.all<{
      cache_read_tokens: number
      cache_write_tokens: number
    }>(
      'SELECT cache_read_tokens, cache_write_tokens FROM usage_records WHERE session_id = ? ORDER BY created_at ASC',
      t.sessionId,
    )
    expect(usage[0]!.cache_write_tokens).toBeGreaterThan(0)
    expect(usage[2]!.cache_read_tokens).toBeGreaterThanOrEqual(
      usage[0]!.cache_write_tokens,
    )
  } finally {
    db.close()
  }

  // Saving the same memory again renders the same index: no second message
  await t.run('Save the same memory again')
  await t.run('Do you still know it?')
  const snap = await t.runtime.sessions.inspect(t.sessionId, {
    includeEntries: true,
  })
  const memoryMessages = snap.entries.filter(
    (e) => e.type === 'custom_message' && e.customType === 'memory',
  )
  expect(memoryMessages).toHaveLength(1)
})

test('after compaction the memory index is sent again, including after a resume', async () => {
  const t = createTestVela({
    responses: [
      fauxToolCall('memory', save),
      fauxText('Got it'),
      fauxText('Answer 2'),
      fauxText('Answer 3'),
      fauxText('Answer 4'),
      fauxText('Answer 5'),
    ],
    generate: [fauxSummary()],
  })

  await t.run('Remember: TypeScript is my favorite')
  for (const question of [
    'Question 2',
    'Question 3',
    'Question 4',
    'Question 5',
  ])
    await t.run(question)

  await t.runtime.sessions.compact(t.sessionId)
  const snap = await t.runtime.sessions.inspect(t.sessionId, {
    includeEntries: true,
  })
  expect(
    contextEntries(snap.branch).entries.some(
      (e) => e.type === 'custom_message' && e.customType === 'memory',
    ),
  ).toBe(false)
  await t.cleanup({ keepDir: true })

  const resumed = createTestVela({
    cwd: t.cwd,
    responses: [fauxText('Yes')],
  })
  await resumed.run('What is my favorite language?')
  const call = resumed.model.calls[0]!
  expect(call.system).not.toContain("The user's favorite programming language")
  expect(JSON.stringify(call.prompt)).toContain(
    "The user's favorite programming language",
  )
})

test('the model can search and read memories back', async () => {
  const t = createTestVela({
    responses: [
      fauxToolCall('memory', save),
      fauxToolCall('memory', {
        action: 'search',
        query: 'TypeScript',
        filename: '',
      }),
      (req) => {
        expect(req.toolResults[0]!.output).toContain('favorite-language')
        return fauxText('Found it')
      },
    ],
  })
  await t.run('Save it, then find it again')
  expect(t.lastAssistantText()).toBe('Found it')
})

test('the memory tool rejects a save without content', async () => {
  const t = createTestVela({
    responses: [
      fauxToolCall('memory', {
        action: 'save',
        name: 'x',
        type: 'user',
        filename: '',
      }),
      fauxText('OK'),
    ],
  })
  await t.run('Save an empty one')
  expect(t.model.calls[1]!.toolResults[0]!.output).toContain('Save failed')
  expect(new MemoryStore(await projectMemoryDir(t)).list()).toHaveLength(0)
})

test('read and delete need a filename; with one they work', async () => {
  const t = createTestVela({
    responses: [
      [
        fauxToolCall('memory', { action: 'read' }),
        fauxToolCall('memory', { action: 'delete' }),
      ],
      fauxToolCall('memory', save),
      fauxToolCall('memory', { action: 'list' }),
      (req) => {
        const filename =
          req.toolResults[0]!.output.match(/\S+\.md/)?.[0] ??
          'user_favorite-language.md'
        return fauxToolCall('memory', { action: 'delete', filename })
      },
      fauxText('Deleted it'),
    ],
  })
  await t.run('Read, delete, save, list, delete')
  const outputs = t.model.calls[1]!.toolResults.map((r) => r.output).join('\n')
  expect(outputs).toContain('Read failed: filename is required')
  expect(outputs).toContain('Delete failed: filename is required')
  expect(t.model.calls[4]!.toolResults[0]!.output).toContain('Deleted')
  expect(new MemoryStore(await projectMemoryDir(t)).list()).toHaveLength(0)
})

test('deleting the last memory appends an empty-store notice message', async () => {
  const t = createTestVela({
    responses: [
      fauxToolCall('memory', save),
      fauxText('Got it'),
      fauxText('You like TypeScript'),
      fauxToolCall('memory', {
        action: 'delete',
        filename: 'user_favorite-language.md',
      }),
      fauxText('Deleted it'),
      (req) => {
        expect(JSON.stringify(req.prompt)).toContain('No memories stored yet')
        return fauxText('I forgot it')
      },
    ],
  })

  await t.run('Remember: TypeScript is my favorite')
  await t.run('What is my favorite language?')
  await t.run('Forget it')
  await t.run('What do you know now?')
  expect(t.lastAssistantText()).toBe('I forgot it')
})

test('automatic compaction keeps the memory index in the request it summarizes', async () => {
  const t = await withMemory({
    limits: { summaryThreshold: 50_000 },
    responses: [
      fauxText('Answer 0'),
      fauxText('Answer 1'),
      fauxText('Answer 2'),
      // The provider reports a prompt above the threshold, so the next request compacts first
      fauxText('Answer 3', { usage: { input: 60_000 } }),
      fauxText('Answer 4'),
    ],
    generate: [fauxSummary()],
  })
  for (let i = 0; i < 5; i++) await t.run(`Question ${i}`)

  expect(t.eventsOf('compaction_started')).toHaveLength(1)
  // The summary request saw the memory index before the index entry was compacted away
  const generate = t.model.calls.find((c) => c.kind === 'generate')!
  expect(generate.lastUserText).toContain('openai-null-chars')
  // After compaction, the request sent to the model still knows the memory index
  const request = t.model.calls.filter((c) => c.kind === 'stream').at(-1)!
  expect(request.system).not.toContain('openai-null-chars')
  expect(JSON.stringify(request.prompt)).toContain('openai-null-chars')
  expect(t.lastAssistantText()).toBe('Answer 4')
})

// ---------- Native commands ----------

async function withMemory(options: Parameters<typeof createTestVela>[0] = {}) {
  const t = createTestVela(options)
  const memDir = await projectMemoryDir(t)
  new MemoryStore(memDir).save({
    name: 'openai-null-chars',
    description: 'openai API returns null characters',
    type: 'feedback',
    content: 'Body',
  })
  return t
}

const notes = (t: TestVela) =>
  t
    .eventsOf('notify')
    .map((e) => e.message)
    .join('\n')

test('/memory lists memories, /memory search uses BM25, /memory lint reports health', async () => {
  const t = await withMemory()
  await t.run('/memory')
  expect(notes(t)).toContain('1 memories')
  expect(notes(t)).toContain('openai-null-chars')
  await t.run('/memory search null characters')
  expect(notes(t)).toContain('BM25 search')
  await t.run('/memory lint')
  expect(notes(t)).toContain('Memory store is healthy')
  // Commands are not sent to the model
  expect(t.model.calls).toHaveLength(0)
})

test('/dream uses an isolated model call without adding conversation messages', async () => {
  const t = await withMemory({
    generate: [
      fauxText(JSON.stringify({ ops: [], report: 'Memories cleaned up' })),
    ],
  })
  const before = JSON.stringify(t.messages)
  await t.run('/dream')
  expect(t.model.calls).toHaveLength(1)
  expect(t.model.calls[0]!.kind).toBe('generate')
  expect(t.model.calls[0]!.tools).toEqual([])
  expect(JSON.stringify(t.messages)).toBe(before)
  expect(notes(t)).toContain('Memories cleaned up')
  expect((await t.runtime.sessions.inspect(t.sessionId)).isRunning).toBe(false)
})

test('/context shows the fixed memory rules while the index stays a message', async () => {
  const t = await withMemory()
  const snap = await t.runtime.sessions.inspect(t.sessionId, {
    previewPrompt: true,
  })
  expect(snap.promptSnapshot!.extensionSections.memory).toContain(
    'How to use memory:',
  )
  expect(snap.promptSnapshot!.systemPrompt).not.toContain('openai-null-chars')
  const { output } = await captureConsole(() => t.command('/context'))
  const memoryRow = output
    .split('\n')
    .find((line) => line.toLowerCase().includes('memory'))
  expect(memoryRow).toBeDefined()
  expect(memoryRow).not.toMatch(/\b0 tokens/)
  expect(t.model.calls).toHaveLength(0)
})

test('disposing the runtime during /dream stops the model run it started', async () => {
  const t = await withMemory({
    generate: [fauxHang()],
    allowPendingResponses: true,
  })
  const run = t.run('/dream')
  while (t.model.calls.length === 0) await Bun.sleep(1)
  await t.cleanup()
  await run.catch(() => {})
  expect(t.eventsOf('run_finished')).toHaveLength(0)
  expect(t.messages).toHaveLength(0)
})
