import { afterEach, expect, test } from 'bun:test'
import {
  chmodSync,
  mkdirSync,
  readFileSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { join } from 'node:path'
import { fauxText, fauxToolCall, tempDir } from '@glows777/vela/testing'
import { createLocalExecutionEnv } from '../../packages/vela/src/driver/index.ts'
import { cleanupTestVelas, createTestVela } from '../support/vela.ts'

afterEach(cleanupTestVelas)

test('stopping a session cancels an input hook waiting on an external service', async () => {
  const entered = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  const t = createTestVela({
    sessionId: 'close-input',
    responses: [fauxText('unexpected')],
    allowPendingResponses: true,
    extensions: [
      (api) => {
        api.on('input', (_event, ctx) => {
          entered.resolve()
          return new Promise((resolve, reject) => {
            ctx.signal?.addEventListener('abort', () =>
              reject(ctx.signal?.reason ?? new Error('aborted')),
            )
            void release.promise.then(() => resolve({ action: 'continue' }))
          })
        })
      },
    ],
  })
  try {
    await t.ready()
    await t.runtime.prompt('close-input', { text: 'hello' })
    await entered.promise
    const stopped = await Promise.race([
      t.runtime.stop('close-input').then(() => true),
      Bun.sleep(500).then(() => false),
    ])
    expect(stopped).toBe(true)
    await t.runtime.waitForIdle('close-input')
    expect(t.model.calls).toHaveLength(0)
  } finally {
    release.resolve()
    await t.cleanup()
  }
})

test('a throwing bash_output_delta subscriber does not interrupt user bash', async () => {
  const dir = tempDir()
  const t = createTestVela({ cwd: dir.path, sessionId: 'progress' })
  try {
    await t.ready()
    let updates = 0
    const unsub = t.runtime.events.subscribeDeltas((delta) => {
      if (delta.type === 'bash_output_delta') {
        updates++
        throw new Error('view disconnected')
      }
    })
    try {
      const result = await t.runtime.sessions.execBash(
        'progress',
        'printf first; sleep 0.3; printf last',
      )
      expect(updates).toBeGreaterThan(0)
      expect(result).toMatchObject({ output: 'firstlast', exitCode: 0 })
    } finally {
      unsub()
    }
  } finally {
    await t.cleanup()
    dir.cleanup()
  }
})

test('write can update its own new file under a symlinked workspace directory', async () => {
  const dir = tempDir()
  mkdirSync(join(dir.path, 'actual'))
  symlinkSync(join(dir.path, 'actual'), join(dir.path, 'linked'), 'dir')
  const path = 'linked/new/note.txt'
  const t = createTestVela({
    cwd: dir.path,
    sessionId: 'write-through-link',
    responses: [
      fauxToolCall('write', { path, content: 'first' }),
      fauxToolCall('write', { path, content: 'second' }),
      fauxToolCall('write', {
        path: 'actual/new/note.txt',
        content: 'third',
      }),
      fauxText('done'),
    ],
  })
  try {
    await t.run('create and revise note')
    expect(t.model.calls[2]!.toolResults.at(-1)!.output).toContain('Wrote')
    expect(readFileSync(join(dir.path, path), 'utf8')).toBe('third')
  } finally {
    await t.cleanup()
    dir.cleanup()
  }
})

test('default local bash keeps spilled output under the session result root', async () => {
  const dir = tempDir()
  const t = createTestVela({
    cwd: dir.path,
    dataDir: '.data',
    sessionId: 'spill-location',
    responses: [
      fauxToolCall('bash', { command: "printf '%060000d' 0" }),
      fauxText('done'),
    ],
  })
  try {
    await t.run('generate output')
    const output = String(t.model.calls[1]!.toolResults[0]!.output)
    const path = output.match(/Full output: ([^\]\n]+)/)?.[1]
    expect(path).toBeDefined()
    const expectedSpillDir = join(
      t.agentDir,
      'sessions',
      'spill-location',
      'tool-results',
    )
    expect(path!.startsWith(`${expectedSpillDir}/`)).toBe(true)
  } finally {
    await t.cleanup()
    dir.cleanup()
  }
})

test('default session environment uses non-login shell invocation (-c) for model and user bash', async () => {
  const dir = tempDir()
  const shell = join(dir.path, 'shell')
  writeFileSync(shell, '#!/bin/sh\nprintf "%s" "$1"\n')
  chmodSync(shell, 0o755)
  const t = createTestVela({
    cwd: dir.path,
    shellPath: shell,
    sessionId: 'non-login-shell',
    responses: [fauxToolCall('bash', { command: 'ignored' }), fauxText('done')],
  })
  try {
    await t.run('run')
    expect(t.model.calls[1]!.toolResults[0]!.output).toBe('-c')
    expect(
      (await t.runtime.sessions.execBash('non-login-shell', 'ignored')).output,
    ).toBe('-c')
  } finally {
    await t.cleanup()
    dir.cleanup()
  }
})

test('grep and find preserve nested relative paths when a search root is a directory symlink', async () => {
  const dir = tempDir()
  mkdirSync(join(dir.path, 'actual', 'nested'), { recursive: true })
  writeFileSync(join(dir.path, 'actual/nested/hit.txt'), 'needle')
  symlinkSync(join(dir.path, 'actual'), join(dir.path, 'linked'), 'dir')
  const t = createTestVela({
    cwd: dir.path,
    sessionId: 'search-link',
    session: { tools: ['+grep', '+find'] },
    responses: [
      fauxToolCall('grep', { pattern: 'needle', path: 'linked' }),
      fauxToolCall('find', { pattern: 'hit.txt', path: 'linked' }),
      fauxText('done'),
    ],
  })
  try {
    await t.run('search linked')
    expect(t.model.calls[1]!.toolResults[0]!.output).toContain(
      'nested/hit.txt:1: needle',
    )
    expect(t.model.calls[2]!.toolResults.at(-1)!.output).toContain(
      'nested/hit.txt',
    )
  } finally {
    await t.cleanup()
    dir.cleanup()
  }
})

test('grep returns real local matches and context through the selected environment', async () => {
  const dir = tempDir()
  writeFileSync(join(dir.path, 'notes.txt'), 'before\nneedle here\nafter\n')
  const t = createTestVela({
    cwd: dir.path,
    sessionId: 'grep-real',
    session: { tools: ['+grep'] },
    responses: [
      fauxToolCall('grep', { pattern: 'needle', path: '.', context: 1 }),
      fauxText('done'),
    ],
  })
  try {
    await t.run('search')
    const output = String(t.model.calls[1]!.toolResults[0]!.output)
    expect(output).toContain('notes.txt:2: needle here')
    expect(output).toContain('notes.txt-1- before')
    expect(output).toContain('notes.txt-3- after')
  } finally {
    await t.cleanup()
    dir.cleanup()
  }
})

test('execution environment publishes a complete file by rename and removes staging on failure', async () => {
  const dir = tempDir()
  const env = createLocalExecutionEnv({ cwd: dir.path })
  try {
    expect((await env.writeFile('draft.part', 'complete')).ok).toBe(true)
    expect((await env.renameFile('draft.part', 'published.txt')).ok).toBe(true)
    expect(await env.readTextFile('published.txt')).toEqual({
      ok: true,
      value: 'complete',
    })
    expect((await env.remove('draft.part', { force: true })).ok).toBe(true)
    expect((await env.remove('published.txt', { force: true })).ok).toBe(true)
    expect(await env.exists('published.txt')).toEqual({
      ok: true,
      value: false,
    })
  } finally {
    await env.cleanup()
    dir.cleanup()
  }
})

test('memory session clone retains private spilled bash output after parent closes', async () => {
  const dir = tempDir()
  const t = createTestVela({
    cwd: dir.path,
    dataDir: '.data',
    ephemeralSessions: true,
    sessionId: 'parent-spill',
  })
  try {
    await t.ready()
    const result = await t.runtime.sessions.execBash(
      'parent-spill',
      "printf '%060000d' 0",
    )
    expect(result.fullOutputPath).toBeDefined()
    if (process.platform !== 'win32') {
      expect(statSync(result.fullOutputPath!).mode & 0o777).toBe(0o600)
    }
    const cloned = await t.runtime.sessions.clone('parent-spill', {
      sessionId: 'child-spill',
    })
    const childSnap = await t.runtime.sessions.inspect(cloned.sessionId!, {
      includeEntries: true,
    })
    const bashEntry = childSnap.branch.find(
      (item) => item.type === 'bash_execution',
    )
    const path =
      bashEntry?.type === 'bash_execution'
        ? bashEntry.fullOutputPath
        : undefined
    expect(path).toBeDefined()
    await t.runtime.sessions.delete('parent-spill')
    expect(readFileSync(path!, 'utf8')).toHaveLength(60000)
  } finally {
    await t.cleanup()
    dir.cleanup()
  }
})

test.each(['missing', 'directory'])(
  'an instruction override linked to a %s target allows the regular AGENTS.md to load',
  async (target) => {
    const dir = tempDir()
    const destination = join(dir.path, target)
    if (target === 'directory') mkdirSync(destination)
    symlinkSync(destination, join(dir.path, 'AGENTS.override.md'), 'dir')
    writeFileSync(join(dir.path, 'AGENTS.md'), 'FALLBACK_INSTRUCTIONS')
    const t = createTestVela({
      cwd: dir.path,
      sessionId: 'linked-instructions',
      responses: [fauxText('done')],
    })
    try {
      await t.run('hello')
      expect(t.model.calls[0]!.system).toContain('FALLBACK_INSTRUCTIONS')
    } finally {
      await t.cleanup()
      dir.cleanup()
    }
  },
)
