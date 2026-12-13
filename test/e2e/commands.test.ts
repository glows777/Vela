import { afterEach, expect, test } from 'bun:test'
import { mkdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { stripTerminalSequences } from '@earendil-works/pi-tui'
import { z } from 'zod'
import { createCliDispatcher } from '../../packages/vela/src/cli/dispatcher.ts'
import { CliSessionClient } from '../../packages/vela/src/cli/runtime-client.ts'
import type {
  ProviderDefinition,
  VelaExtension,
} from '../../packages/vela/src/index.ts'
import {
  createFauxModel,
  fauxText,
  fauxToolCall,
} from '../../packages/vela/src/testing/core/index.ts'
import { seedCliSession, startTui, stopTuis } from '../support/terminal.ts'
import {
  captureConsole,
  cleanupTestVelas,
  createTestVela,
  tempDir,
} from '../support/vela.ts'

afterEach(async () => {
  await stopTuis()
  await cleanupTestVelas()
})

/** The version `--version` prints: the CLI package manifest. */
const VERSION = (
  JSON.parse(
    readFileSync(
      new URL('../../packages/vela/package.json', import.meta.url),
      'utf8',
    ),
  ) as { version: string }
).version

test('/status reports the session, model and context usage', async () => {
  const t = createTestVela({
    responses: [fauxText('ok', { usage: { input: 1000, output: 20 } })],
  })
  await t.ready()
  await t.runtime.sessions.rename(t.sessionId, 'refactor')
  await t.run('hi')

  const snap = await t.runtime.sessions.inspect(t.sessionId)
  const { output } = await captureConsole(async () => {
    expect(await t.command('/status')).toBe(true)
    expect(await t.dispatch('/status extra')).toBe(false)
  })
  const plain = stripTerminalSequences(output)
  expect(plain).toContain('[status]')
  expect(plain).toContain(`Version: ${VERSION}`)
  expect(plain).toContain(`Session: refactor (${t.sessionId})`)
  expect(plain).toContain(`Path: ${join(t.dataDir, 'vela.db')}`)
  expect(plain).toContain(`Cwd: ${t.cwd}`)
  expect(plain).toContain(`Model: ${snap.modelInfo!.ref}`)
  expect(plain).toContain(`Thinking: ${snap.thinkingLevel}`)
  expect(plain).toContain('Messages: 2')
  expect(plain).toMatch(
    new RegExp(`Context: .+ tokens \\(${snap.usage.percent}% of .+\\)`),
  )
  expect(plain).toMatch(/Usage: ↑1\.0k ↓20 \(1 step\)/)
  expect(plain).not.toMatch(/Usage:.*\$/)
  expect(t.exists('vela.db')).toBe(true)
})

test('/status on a fresh session shows identity and omits usage totals', async () => {
  const t = createTestVela({ thinkingLevel: 'low' })
  await t.ready()
  await t.runtime.bindings.upsert({
    channel: 'lark',
    externalId: 'oc_fresh',
    kind: 'direct',
    sessionId: t.sessionId,
  })
  const { output } = await captureConsole(async () => {
    expect(await t.command('/status')).toBe(true)
  })
  expect(output).toContain(`Session: ${t.sessionId}\n`)
  const destination = join(t.dataDir, 'vela.db')
  expect(output).toContain(
    `Path: not written yet (will save to ${destination})`,
  )
  expect(output).not.toContain(`Path: ${destination}`)
  expect(await t.runtime.sessions.listSummaries()).toEqual([])
  expect(output).toContain('Thinking: low')
  expect(output).toContain('Channel: lark')
  expect(output).toContain('Messages: 0')
  expect(output).toContain('Context:')
  expect(output).not.toContain('Usage:')
  expect(output).not.toContain('Forked from:')
})

test('/status names a forked session and includes the cost of a priced model', async () => {
  const faux = createFauxModel({
    modelId: 'priced',
    responses: [fauxText('ok', { usage: { input: 1_000_000, output: 1000 } })],
  })
  const provider: ProviderDefinition = {
    models: [
      {
        id: 'priced',
        contextWindow: 200_000,
        cost: { input: 1, output: 5, cacheRead: 0.1, cacheWrite: 1.25 },
      },
    ],
    createModel: () => faux,
  }
  const t = createTestVela({
    model: 'fake/priced',
    providers: { fake: provider },
  })
  await t.run('hi')
  const { entries } = await t.runtime.sessions.tree(t.sessionId)
  const user = entries.find(
    (entry) => entry.type === 'message' && entry.message.role === 'user',
  )
  if (!user) throw new Error('missing user entry')
  const forked = await t.runtime.sessions.fork(t.sessionId, user.id, {
    sessionId: 'copy',
  })
  if (!forked.sessionId) throw new Error('fork failed')
  const copyClient = new CliSessionClient(t.runtime, forked.sessionId)
  try {
    const snap = await t.runtime.sessions.inspect(t.sessionId)
    const { output } = await captureConsole(async () => {
      expect(await t.command('/status')).toBe(true)
      expect(
        await createCliDispatcher(t.runtime)('/status', {
          ...t.ctx,
          session: copyClient,
        }),
      ).not.toBe(false)
    })
    expect(output).toContain('Model: fake/priced')
    expect(output).toContain('Usage: ↑1.0M ↓1.0k $1.0050 (1 step)')
    expect(output).toContain('Session: copy')
    expect(output).toContain('Forked from: default')
    expect(output).toContain(`(${snap.usage.percent}% of 200.0k)`)
  } finally {
    copyClient.dispose()
  }
})

test('/status says a memory session is not saved instead of inventing a file path', async () => {
  const t = createTestVela({
    ephemeralSessions: true,
    responses: [fauxText('ok', { usage: { input: 1000, output: 20 } })],
  })
  await t.run('hi')
  const { output } = await captureConsole(async () => {
    expect(await t.command('/status')).toBe(true)
  })
  expect(output).toContain('Path: in-memory (not saved)')
  expect(output).not.toContain('.jsonl')
  expect(output).not.toContain('vela.db')
  expect(output).toContain('Messages: 2')
  expect(output).toMatch(/Usage: ↑1\.0k ↓20 \(1 step\)/)
})

test('/status strips control sequences from the working directory and session path', async () => {
  const root = tempDir()
  const cwd = join(root.path, 'work-\u001b[31mPATH_REPRO\u001b[0m')
  mkdirSync(cwd)
  const t = createTestVela({ cwd, dataDir: 'data-\u001b[32mDIR\u001b[0m' })
  try {
    await t.ready()
    const snap = await t.runtime.sessions.inspect(t.sessionId)
    const where = snap.persistence
    expect(where.type).toBe('file')
    if (where.type !== 'file') return
    expect(where.path).toContain('\u001b[32mDIR\u001b[0m')
    expect(t.cwd).toContain('\u001b[31mPATH_REPRO\u001b[0m')
    const { output } = await captureConsole(async () => {
      expect(await t.command('/status')).toBe(true)
    })
    const shownCwd = t.cwd
      .replaceAll('\u001b[31m', '')
      .replaceAll('\u001b[0m', '')
    expect(output).toContain(`Cwd: ${shownCwd}`)
    expect(output).toContain(`data-DIR/vela.db`)
    expect(output).not.toContain('\u001b')
    expect(output).not.toContain('in-memory')
  } finally {
    await t.cleanup()
    root.cleanup()
  }
})

test('/status strips control and ANSI sequences from session metadata', async () => {
  const t = createTestVela({ model: 'bad\u001b[31mx' })
  await t.ready()
  await t.runtime.sessions.rename(
    t.sessionId,
    'na\u001b[32mme\u0007\u001b]52;c;AQID\u0007',
  )
  await t.runtime.bindings.upsert({
    channel: 'ch\u001b[33mannel',
    externalId: 'chat_1',
    kind: 'direct',
    sessionId: t.sessionId,
  })
  const { output } = await captureConsole(async () => {
    expect(await t.command('/status')).toBe(true)
  })
  expect(output).toContain(`Session: name (${t.sessionId})`)
  expect(output).toContain('Channel: channel')
  expect(output).toContain(
    'Model: (unavailable: Model must be provider/id, got "badx")',
  )
  expect(output).toContain('[status]')
  expect(output).not.toContain('\u001b')
  expect(output).not.toContain('\u0007')
})

test('/status reports an unavailable model instead of failing', async () => {
  const t = createTestVela({ model: 'missing/nope', providers: {} })
  const { output } = await captureConsole(async () => {
    expect(await t.command('/status')).toBe(true)
  })
  expect(output).toContain(
    'Model: (unavailable: No provider named missing (available: ',
  )
  expect(output).toContain('Context:')
  expect(output).toContain('Thinking:')
})

test('in the TUI, /status cost matches the footer for the same session', async () => {
  const faux = createFauxModel({
    modelId: 'priced',
    responses: [fauxText('ok', { usage: { input: 1_000_000, output: 1000 } })],
  })
  const provider: ProviderDefinition = {
    models: [
      {
        id: 'priced',
        contextWindow: 200_000,
        cost: { input: 1, output: 5, cacheRead: 0.1, cacheWrite: 1.25 },
      },
    ],
    createModel: () => faux,
  }
  const t = createTestVela({
    model: 'fake/priced',
    providers: { fake: provider },
  })
  await seedCliSession(t)
  await t.run('hi')
  const tui = await startTui(t, { sessionId: t.sessionId })
  try {
    await tui.started
    tui.submit('/status')
    await tui.until('[status]')
    const screen = tui.screen()
    expect(screen).toContain('Usage: ↑1.0M ↓1.0k $1.0050 (1 step)')
    expect(screen).toContain('$1.0050')
    expect(screen.match(/\$1\.0050/g)?.length).toBeGreaterThanOrEqual(2)
    expect(screen).not.toMatch(/\$1\.005(?!0)/)
  } finally {
    await stopTuis()
  }
})

test('the TUI header names the CLI version', async () => {
  const t = createTestVela()
  await seedCliSession(t)
  await t.ready()
  const tui = await startTui(t, { sessionId: t.sessionId })
  try {
    await tui.started
    expect(tui.screen()).toContain(`Vela v${VERSION} · session ${t.sessionId}`)
  } finally {
    await stopTuis()
  }
})

test('in the TUI, /status prints the session overview into the chat', async () => {
  const t = createTestVela({
    responses: [fauxText('ok', { usage: { input: 1000, output: 20 } })],
  })
  await seedCliSession(t)
  await t.run('hi')
  const tui = await startTui(t, { sessionId: t.sessionId })
  try {
    await tui.started
    tui.submit('/status')
    await tui.until('[status]')
    const screen = tui.screen()
    expect(screen).toContain(`Version: ${VERSION}`)
    expect(screen).toContain(`Session: ${t.sessionId}`)
    expect(screen).toContain('Model: faux/faux')
    expect(screen).toContain('Context:')
    expect(screen).toContain('Usage:')
    expect(screen).toContain('1 step')
  } finally {
    await stopTuis()
  }
})

test('/context and /usage report the conversation after a run', async () => {
  const t = createTestVela({
    responses: [fauxText('ok', { usage: { input: 1234, output: 56 } })],
  })
  await t.run('hi')

  const { output } = await captureConsole(async () => {
    expect(await t.command('/context')).toBe(true)
    expect(await t.command('/usage')).toBe(true)
  })
  expect(output).toContain('System prompt')
  expect(output).toContain('Usage Summary')
  expect(output).toContain('1 step total')
  expect(output).toMatch(/Input\s+1\.2k tokens/)
})

test('text without a leading / is never a command: the CLI dispatcher leaves it for the model', async () => {
  const t = createTestVela()
  for (const text of [
    'status',
    'context',
    'usage',
    'sim',
    'defend',
    'cache on',
    'cache off',
    'skill list',
    'exit',
  ])
    expect(await t.dispatch(text)).toBe(false)
})

test('in the TUI, bare words like exit and status are sent to the model', async () => {
  const t = createTestVela({
    responses: [fauxText('Not leaving'), fauxText('All good')],
  })
  await t.ready()
  const tui = await startTui(t)
  try {
    await tui.started
    tui.submit('exit')
    await tui.until('Not leaving')
    tui.submit('status')
    await tui.until('All good')
    expect(tui.exited()).toBe(false)
    expect(t.model.calls.map((c) => c.lastUserText)).toEqual(['exit', 'status'])
  } finally {
    await stopTuis()
  }
})

test('/context counts the skills index and shows the real summary threshold as the autocompact buffer', async () => {
  const t = createTestVela({
    skills: [
      {
        name: 'deploy',
        description: 'Ship the app to production'.repeat(20),
        body: 'steps',
      },
    ],
    limits: { summaryThreshold: 100_000 },
  })
  await t.ready()
  const snap = await t.runtime.sessions.inspect(t.sessionId)
  const window = snap.modelInfo?.contextWindow ?? snap.usage.contextWindow
  const { output } = await captureConsole(() => t.command('/context'))
  const plain = stripTerminalSequences(output)
  // The skills index sits in the system prompt; it used to be reported as 0 (and the row hidden)
  expect(plain).toMatch(/◉ Skills: \d+ tokens/)
  // The buffer is the window above the summary threshold, not a fixed 5% of the window
  const buffer = window - 100_000
  expect(plain).toContain(
    `Autocompact buffer: ${(buffer / 1000).toFixed(1)}k (${((buffer / window) * 100).toFixed(1)}%)`,
  )
})

test('an extension registers tools the model can call, listed by /extensions', async () => {
  const db: VelaExtension = function db(vela) {
    vela.registerTool({
      name: 'list_tables',
      description: 'List the tables',
      inputSchema: z.object({}),
      execute: async () => 'users, posts',
    })
  }
  const t = createTestVela({
    extensions: [db],
    responses: [
      (req) => {
        expect(req.tools).toContain('db_list_tables')
        return fauxToolCall('db_list_tables', {})
      },
      (req) =>
        fauxText(
          req.toolResults[0]!.output.includes('users')
            ? 'There is a users table'
            : '?',
        ),
    ],
  })

  await t.run('Which tables are there?')
  expect(t.lastAssistantText()).toBe('There is a users table')

  const { output } = await captureConsole(() => t.dispatch('/extensions'))
  expect(output).toContain('db')
  expect(output).toContain('db_list_tables')
})
