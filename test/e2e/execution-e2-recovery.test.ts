import { afterEach, expect, spyOn, test } from 'bun:test'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { join } from 'node:path'
import { createRuntime } from '@glows777/vela'
import {
  createFauxModel,
  fauxText,
  fauxToolCall,
  tempDir,
} from '@glows777/vela/testing'
import { z } from 'zod'
import { createSessionLocalExecutionEnv } from '../../packages/vela/src/driver/execution/local.ts'
import {
  createLocalExecutionEnv,
  type ExecutionEnv,
  type ExecutionLocation,
} from '../../packages/vela/src/driver/index.ts'
import { loadEnvironmentSkills } from '../../packages/vela/src/driver/skills/environment-skills.ts'
import { SkillLoader } from '../../packages/vela/src/driver/skills/loader.ts'
import { EnvironmentRegistry } from '../../packages/vela/src/runtime/index.ts'
import { cleanupTestVelas, createTestVela } from '../support/vela.ts'

afterEach(cleanupTestVelas)

class MockEnvironmentRegistry extends EnvironmentRegistry {
  private readonly adapters = new Set<ExecutionEnv>()

  constructor(
    dataDir: string,
    private readonly resolver: (target: {
      sessionId: string
      location: ExecutionLocation
    }) => ExecutionEnv | undefined | Promise<ExecutionEnv | undefined>,
  ) {
    super({ dataDir, environments: { sandbox: { image: 'mock' } } })
  }

  override async resolve(target: {
    sessionId: string
    location: ExecutionLocation
  }): Promise<ExecutionEnv | undefined> {
    const adapter = await this.resolver(target)
    if (adapter) this.adapters.add(adapter)
    return adapter
  }

  override async dispose() {
    await super.dispose()
    await Promise.all([...this.adapters].map((adapter) => adapter.cleanup()))
    this.adapters.clear()
  }
}

test.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
  'an unreadable workspace skill reports its path and leaves the session and neighboring skill usable',
  async () => {
    const dir = tempDir()
    const warnings: string[] = []
    for (const name of ['broken', 'working']) {
      const base = join(dir.path, '.vela/skills', name)
      mkdirSync(base, { recursive: true })
      writeFileSync(
        join(base, 'SKILL.md'),
        `---\nname: ${name}\ndescription: test ${name}\n---\nbody`,
      )
    }
    const bad = join(dir.path, '.vela/skills/broken/SKILL.md')
    chmodSync(bad, 0o000)
    const env = createLocalExecutionEnv({ cwd: dir.path })
    await loadEnvironmentSkills(env, dir.path, undefined, false, (diag) =>
      warnings.push(`${diag.path}: ${diag.message}`),
    )
    await env.cleanup()
    const t = createTestVela({
      cwd: dir.path,
      responses: [fauxText('ok')],
    })
    try {
      await t.run('hi')
      expect(t.model.calls[0]!.system).toContain('test working')
      expect(t.model.calls[0]!.system).not.toContain('test broken')
      expect(warnings.join(' ')).toContain(bad)
    } finally {
      await t.cleanup()
      dir.cleanup()
    }
  },
)

test('stopping a pending skill expansion prevents the model turn', async () => {
  const dir = tempDir()
  const base = join(dir.path, '.skills/example')
  mkdirSync(base, { recursive: true })
  const file = join(base, 'SKILL.md')
  writeFileSync(
    file,
    '---\nname: example\ndescription: example skill\n---\nbody',
  )
  const entered = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  let hold = false
  const t = createTestVela({
    cwd: dir.path,
    sessionId: 'stopped-skill',
    session: { location: { environment: 'sandbox', cwd: dir.path } },
    responses: [fauxText('unexpected')],
    allowPendingResponses: true,
    environments: new MockEnvironmentRegistry(
      join(dir.path, '.vela-data'),
      ({ location }) => {
        const env = createLocalExecutionEnv({ cwd: location.cwd })
        const read = env.readTextFile.bind(env)
        env.readTextFile = async (path, signal) => {
          if (hold && path === file) {
            entered.resolve()
            await Promise.race([
              release.promise,
              new Promise<void>((resolve) =>
                signal?.addEventListener('abort', () => resolve(), {
                  once: true,
                }),
              ),
            ])
            if (signal?.aborted) {
              return {
                ok: false,
                error: Object.assign(new Error('Aborted'), {
                  code: 'aborted' as const,
                }),
              }
            }
          }
          return read(path, signal)
        }
        return env
      },
    ),
  })
  try {
    await t.ready()
    hold = true
    await t.runtime.prompt('stopped-skill', { text: '/skill:example' })
    await entered.promise
    await t.runtime.stop('stopped-skill')
    release.resolve()
    await t.runtime.waitForIdle('stopped-skill')
    expect(t.eventsOf('run_finished').at(-1)?.status).toBe('stopped')
    expect(t.model.calls).toHaveLength(0)
  } finally {
    release.resolve()
    await t.cleanup()
    dir.cleanup()
  }
})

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

test('a first turn cannot omit workspace instructions while its environment is offline and retries once available', async () => {
  const dir = tempDir()
  writeFileSync(join(dir.path, 'AGENTS.md'), 'mandatory workspace context')
  let online = false
  const model = createFauxModel({ responses: [fauxText('ok')] })
  const runtime = createRuntime({
    ephemeral: true,
    agentDir: join(dir.path, '.vela-data'),
    defaultModel: model,
    mcp: false,
    trustOverride: () => true,
    environments: new MockEnvironmentRegistry(
      join(dir.path, '.vela-data'),
      ({ location }) =>
        online ? createLocalExecutionEnv({ cwd: location.cwd }) : undefined,
    ),
  })
  try {
    await runtime.ready()
    await runtime.sessions.create({
      id: 'unavailable',
      location: { environment: 'sandbox', cwd: dir.path },
    })
    const events: Array<{ type: string; status?: string; error?: string }> = []
    runtime.events.subscribe((e) => events.push(e))
    await runtime.prompt('unavailable', { text: 'hi' })
    await runtime.waitForIdle('unavailable')
    expect(events.find((e) => e.type === 'run_finished')).toMatchObject({
      status: 'failed',
      error: expect.stringContaining('unavailable'),
    })
    expect(model.calls).toHaveLength(0)

    online = true
    await runtime.prompt('unavailable', { text: 'hi' })
    await runtime.waitForIdle('unavailable')
    expect(model.calls[0]!.system).toContain('mandatory workspace context')
  } finally {
    await runtime.dispose()
    dir.cleanup()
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

test('read uses the selected execution environment instead of reading the host', async () => {
  const dir = tempDir()
  writeFileSync(join(dir.path, 'marker.txt'), 'host-only marker')
  let reads = 0
  const t = createTestVela({
    cwd: dir.path,
    sessionId: 'boundary',
    session: { location: { environment: 'sandbox', cwd: dir.path } },
    responses: [fauxToolCall('read', { path: 'marker.txt' }), fauxText('done')],
    environments: new MockEnvironmentRegistry(
      join(dir.path, '.vela-data'),
      ({ location }) => {
        const env = createLocalExecutionEnv({ cwd: location.cwd })
        env.openBinaryReader = async () => {
          reads++
          return {
            ok: false,
            error: Object.assign(new Error('environment denied read'), {
              code: 'permission_denied' as const,
            }),
          }
        }
        return env
      },
    ),
  })
  try {
    await t.run('read marker')
    expect(reads).toBe(1)
    expect(t.model.calls[1]!.toolResults[0]!.output).not.toContain(
      'host-only marker',
    )
  } finally {
    await t.cleanup()
    dir.cleanup()
  }
})

test('write does not write to the host when its environment denies the write', async () => {
  const dir = tempDir()
  let writes = 0
  const t = createTestVela({
    cwd: dir.path,
    sessionId: 'boundary-write',
    session: { location: { environment: 'sandbox', cwd: dir.path } },
    responses: [
      fauxToolCall('write', {
        path: 'forbidden.txt',
        content: 'host side effect',
      }),
      fauxText('done'),
    ],
    environments: new MockEnvironmentRegistry(
      join(dir.path, '.vela-data'),
      ({ location }) => {
        const env = createLocalExecutionEnv({ cwd: location.cwd })
        env.writeFile = async () => {
          writes++
          return {
            ok: false,
            error: Object.assign(new Error('environment denied write'), {
              code: 'permission_denied' as const,
            }),
          }
        }
        return env
      },
    ),
  })
  try {
    await t.run('write a file')
    expect(writes).toBe(1)
    expect(existsSync(join(dir.path, 'forbidden.txt'))).toBe(false)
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

test('edit leaves the host untouched when its environment refuses edits', async () => {
  const dir = tempDir()
  const file = join(dir.path, 'edit.txt')
  writeFileSync(file, 'original')
  let reads = 0
  let prepared = false
  const t = createTestVela({
    cwd: dir.path,
    sessionId: 'boundary-edit',
    session: { location: { environment: 'sandbox', cwd: dir.path } },
    responses: [
      fauxToolCall('edit', {
        path: 'edit.txt',
        edits: [{ oldText: 'original', newText: 'changed' }],
      }),
      fauxText('done'),
    ],
    environments: new MockEnvironmentRegistry(
      join(dir.path, '.vela-data'),
      ({ location }) => {
        const env = createLocalExecutionEnv({ cwd: location.cwd })
        if (!prepared) return env
        env.readTextFile = async () => {
          reads++
          return {
            ok: false,
            error: Object.assign(new Error('environment denied edit'), {
              code: 'permission_denied' as const,
            }),
          }
        }
        return env
      },
    ),
  })
  try {
    await t.ready()
    prepared = true
    await t.run('edit it')
    expect(reads).toBe(1)
    expect(readFileSync(file, 'utf8')).toBe('original')
  } finally {
    await t.cleanup()
    dir.cleanup()
  }
})

test('ls uses the selected environment instead of listing the host', async () => {
  const dir = tempDir()
  writeFileSync(join(dir.path, 'private.txt'), 'host only')
  let listings = 0
  let prepared = false
  const t = createTestVela({
    cwd: dir.path,
    sessionId: 'boundary-list',
    session: {
      location: { environment: 'sandbox', cwd: dir.path },
      tools: ['+ls'],
    },
    responses: [fauxToolCall('ls', { path: '.' }), fauxText('done')],
    environments: new MockEnvironmentRegistry(
      join(dir.path, '.vela-data'),
      ({ location }) => {
        const env = createLocalExecutionEnv({ cwd: location.cwd })
        if (!prepared) return env
        env.listDir = async () => {
          listings++
          return {
            ok: false,
            error: Object.assign(new Error('environment denied listing'), {
              code: 'permission_denied' as const,
            }),
          }
        }
        return env
      },
    ),
  })
  try {
    await t.ready()
    prepared = true
    await t.run('list files')
    expect(listings).toBe(1)
    expect(t.model.calls[1]!.toolResults[0]!.output).not.toContain(
      'private.txt',
    )
  } finally {
    await t.cleanup()
    dir.cleanup()
  }
})

test('bash never starts a host command when its environment denies execution', async () => {
  const dir = tempDir()
  const marker = join(dir.path, 'bash-host-marker')
  let execs = 0
  const t = createTestVela({
    cwd: dir.path,
    sessionId: 'boundary-bash',
    session: { location: { environment: 'sandbox', cwd: dir.path } },
    responses: [
      fauxToolCall('bash', { command: 'touch bash-host-marker' }),
      fauxText('done'),
    ],
    environments: new MockEnvironmentRegistry(
      join(dir.path, '.vela-data'),
      ({ location }) => {
        const env = createLocalExecutionEnv({ cwd: location.cwd })
        env.exec = async () => {
          execs++
          return {
            ok: false,
            error: Object.assign(new Error('environment unavailable'), {
              code: 'unavailable' as const,
            }),
          }
        }
        return env
      },
    ),
  })
  try {
    await t.run('run bash')
    expect(execs).toBe(1)
    expect(existsSync(marker)).toBe(false)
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

test('user bash cannot execute on host when the selected environment rejects it', async () => {
  const dir = tempDir()
  const marker = join(dir.path, 'user-bash-host-marker')
  let execs = 0
  const t = createTestVela({
    cwd: dir.path,
    sessionId: 'user-bash-boundary',
    session: { location: { environment: 'sandbox', cwd: dir.path } },
    environments: new MockEnvironmentRegistry(
      join(dir.path, '.vela-data'),
      ({ location }) => {
        const env = createLocalExecutionEnv({ cwd: location.cwd })
        env.exec = async () => {
          execs++
          return {
            ok: false,
            error: Object.assign(new Error('environment unavailable'), {
              code: 'unavailable' as const,
            }),
          }
        }
        return env
      },
    ),
  })
  try {
    await t.ready()
    await expect(
      t.runtime.sessions.execBash(
        'user-bash-boundary',
        'touch user-bash-host-marker',
      ),
    ).rejects.toThrow('environment unavailable')
    expect(execs).toBe(1)
    expect(existsSync(marker)).toBe(false)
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

test('grep uses the execution environment instead of host search', async () => {
  const dir = tempDir()
  writeFileSync(join(dir.path, 'secret.txt'), 'host-secret-token')
  let execs = 0
  const t = createTestVela({
    cwd: dir.path,
    sessionId: 'grep-boundary',
    session: {
      location: { environment: 'sandbox', cwd: dir.path },
      tools: ['+grep'],
    },
    responses: [
      fauxToolCall('grep', { pattern: 'host-secret-token', path: '.' }),
      fauxText('done'),
    ],
    environments: new MockEnvironmentRegistry(
      join(dir.path, '.vela-data'),
      ({ location }) => {
        const env = createLocalExecutionEnv({ cwd: location.cwd })
        env.exec = async () => {
          execs++
          return {
            ok: false,
            error: Object.assign(new Error('environment denied search'), {
              code: 'unavailable' as const,
            }),
          }
        }
        return env
      },
    ),
  })
  try {
    await t.run('search')
    expect(execs).toBe(1)
    expect(t.model.calls[1]!.toolResults[0]!.output).not.toContain(
      'host-secret-token',
    )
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

test('find does not run the host binary when the selected environment rejects execution', async () => {
  const dir = tempDir()
  const fd = join(dir.path, 'fd')
  const marker = join(dir.path, 'fd-host-marker')
  writeFileSync(fd, `#!/bin/sh\ntouch "${marker}"\n`)
  chmodSync(fd, 0o755)
  const previous = process.env.PATH
  process.env.PATH = `${dir.path}:${previous ?? ''}`
  let execs = 0
  const t = createTestVela({
    cwd: dir.path,
    sessionId: 'find-boundary',
    session: {
      location: { environment: 'sandbox', cwd: dir.path },
      tools: ['+find'],
    },
    responses: [fauxToolCall('find', { pattern: '*' }), fauxText('done')],
    environments: new MockEnvironmentRegistry(
      join(dir.path, '.vela-data'),
      ({ location }) => {
        const env = createLocalExecutionEnv({ cwd: location.cwd })
        env.exec = async () => {
          execs++
          return {
            ok: false,
            error: Object.assign(new Error('environment denied find'), {
              code: 'unavailable' as const,
            }),
          }
        }
        return env
      },
    ),
  })
  try {
    await t.run('find')
    expect(execs).toBe(1)
    expect(existsSync(marker)).toBe(false)
  } finally {
    process.env.PATH = previous
    await t.cleanup()
    dir.cleanup()
  }
})

test('background commands use their session environment, not host spawn', async () => {
  const dir = tempDir()
  const marker = join(dir.path, 'bg-host-marker')
  let execs = 0
  const t = createTestVela({
    cwd: dir.path,
    sessionId: 'bg-boundary',
    session: { location: { environment: 'sandbox', cwd: dir.path } },
    responses: [
      fauxToolCall('bash', {
        command: 'touch bg-host-marker',
        run_in_background: true,
      }),
      fauxText('done'),
      fauxText('failure received'),
    ],
    allowPendingResponses: true,
    environments: new MockEnvironmentRegistry(
      join(dir.path, '.vela-data'),
      ({ location }) => {
        const env = createLocalExecutionEnv({ cwd: location.cwd })
        env.exec = async () => {
          execs++
          return {
            ok: false,
            error: Object.assign(new Error('environment denied background'), {
              code: 'unavailable' as const,
            }),
          }
        }
        return env
      },
    ),
  })
  try {
    await t.run('start')
    await Bun.sleep(80)
    await t.runtime.waitForIdle('bg-boundary')
    expect(execs).toBe(1)
    expect(existsSync(marker)).toBe(false)
  } finally {
    await t.cleanup()
    dir.cleanup()
  }
})

test('model and user bash report partial effects on a real local spill failure', async () => {
  const dir = tempDir()
  const root = join(dir.path, 'blocked-root')
  writeFileSync(root, 'ordinary file')
  const command = 'echo started >> runs; seq 1 2100'
  const t = createTestVela({
    cwd: dir.path,
    sessionId: 'failed-spill',
    session: { location: { environment: 'sandbox', cwd: dir.path } },
    responses: [fauxToolCall('bash', { command }), fauxText('stopped')],
    environments: new MockEnvironmentRegistry(
      join(dir.path, '.vela-data'),
      ({ location }) =>
        createSessionLocalExecutionEnv({ cwd: location.cwd, tempRoot: root }),
    ),
  })
  try {
    await t.run('run once')
    expect(t.model.calls[1]!.toolResults[0]!.output).toContain(
      'Do not automatically rerun',
    )
    await expect(
      t.runtime.sessions.execBash('failed-spill', command),
    ).rejects.toThrow('may have had partial effects')
    expect(readFileSync(join(dir.path, 'runs'), 'utf8')).toBe(
      'started\nstarted\n',
    )
  } finally {
    await t.cleanup()
    dir.cleanup()
  }
})

test.skipIf(process.platform === 'win32')(
  'a denied group signal preserves a spill error and cleanup attempts every tracked group',
  async () => {
    const dir = tempDir()
    const blocked = join(dir.path, 'ordinary-file')
    writeFileSync(blocked, '')
    const env = createSessionLocalExecutionEnv({
      cwd: dir.path,
      tempRoot: blocked,
    })
    let cleaning = false
    const groups = new Set<number>()
    const attempts: number[] = []
    const kill = process.kill.bind(process)
    const spy = spyOn(process, 'kill').mockImplementation((pid, signal) => {
      if (groups.has(pid)) {
        // Keep just our two groups on the adapter's cleanup list after the shells exit.
        if (signal === 0) {
          if (!cleaning) return true
          throw Object.assign(new Error('retired group'), {
            code: process.platform === 'darwin' ? 'EPERM' : 'ESRCH',
          })
        }
        if ((cleaning && signal === 'SIGTERM') || signal === 'SIGKILL') {
          attempts.push(pid)
          throw Object.assign(new Error('group kill denied'), { code: 'EPERM' })
        }
      }
      return kill(pid, signal)
    })
    const recordGroup = (text: string) => groups.add(-Number(text.trim()))
    try {
      const command = ['sh', '-c', 'echo $$']
      const first = await env.exec(command, { onOutput: recordGroup })
      expect(first.ok).toBe(true)
      const spill = await env.exec(command, {
        onOutput: recordGroup,
        spill: { afterBytes: 0, afterLines: 0 },
      })
      expect(spill).toMatchObject({
        ok: false,
        error: {
          code: 'unknown',
          message: expect.stringContaining(
            'Failed to preserve complete shell output',
          ),
        },
      })
      expect(groups.size).toBe(2)
      expect(attempts.splice(0)).toEqual([...groups].slice(1))
      cleaning = true
      await env.cleanup()
      expect(attempts).toEqual([...groups])
    } finally {
      spy.mockRestore()
      dir.cleanup()
    }
  },
)

test.each([false, true])(
  'failed spill retains tool history even when cleanup disconnects (%p)',
  async (disconnect) => {
    const dir = tempDir()
    let writes = 0
    let removals = 0
    const t = createTestVela({
      cwd: dir.path,
      sessionId: 'report-boundary',
      session: { location: { environment: 'sandbox', cwd: dir.path } },
      responses: [fauxToolCall('ext_large_report', {}), fauxText('done')],
      extensions: [
        function ext(api) {
          api.registerTool({
            name: 'large_report',
            description: 'test',
            inputSchema: z.object({}),
            maxResultChars: 100,
            execute: async () => 'report-data'.repeat(100),
          })
        },
      ],
      environments: new MockEnvironmentRegistry(
        join(dir.path, '.vela-data'),
        ({ location }) => {
          const env = createLocalExecutionEnv({ cwd: location.cwd })
          const remove = env.remove.bind(env)
          env.remove = async (...args) => {
            removals++
            if (disconnect) throw new Error('adapter disconnected')
            return remove(...args)
          }
          env.writeFile = async () => {
            writes++
            return {
              ok: false,
              error: Object.assign(new Error('storage denied'), {
                code: 'permission_denied' as const,
              }),
            }
          }
          return env
        },
      ),
    })
    try {
      await t.run('report')
      expect(writes).toBe(1)
      expect(removals).toBe(1)
      const output = String(t.model.calls[1]!.toolResults[0]!.output)
      expect(output).toContain('could not be saved')
      expect(output).not.toContain('Full output:')
      if (disconnect) expect(output).toContain('could not be removed')
    } finally {
      await t.cleanup()
      dir.cleanup()
    }
  },
)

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

test.each([false, true])(
  'memory session clone retains private spilled bash output after parent closes (custom local factory %p)',
  async (custom) => {
    const dir = tempDir()
    const t = createTestVela({
      cwd: dir.path,
      dataDir: '.data',
      ephemeralSessions: true,
      sessionId: 'parent-spill',
      ...(custom
        ? {
            session: { location: { environment: 'sandbox', cwd: dir.path } },
            environments: new MockEnvironmentRegistry(
              join(dir.path, '.data'),
              ({ location }) => createLocalExecutionEnv({ cwd: location.cwd }),
            ),
          }
        : {}),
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
  },
)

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

test('workspace AGENTS instructions come from the selected session environment', async () => {
  const dir = tempDir()
  writeFileSync(join(dir.path, 'AGENTS.md'), 'HOST_CONTEXT_ONLY')
  let reads = 0
  const t = createTestVela({
    cwd: dir.path,
    sessionId: 'context-boundary',
    session: { location: { environment: 'sandbox', cwd: dir.path } },
    responses: [fauxText('done')],
    environments: new MockEnvironmentRegistry(
      join(dir.path, '.vela-data'),
      ({ location }) => {
        const env = createLocalExecutionEnv({ cwd: location.cwd })
        const read = env.readTextFile.bind(env)
        env.readTextFile = async (path, signal) => {
          if (path.endsWith('/AGENTS.md')) {
            reads++
            return { ok: true, value: 'ENV_CONTEXT_ONLY' }
          }
          return read(path, signal)
        }
        return env
      },
    ),
  })
  try {
    await t.run('hello')
    expect(reads).toBeGreaterThan(0)
    expect(t.model.calls[0]!.system).toContain('ENV_CONTEXT_ONLY')
    expect(t.model.calls[0]!.system).not.toContain('HOST_CONTEXT_ONLY')
  } finally {
    await t.cleanup()
    dir.cleanup()
  }
})

test('trusted session system files follow A and B independently and stay fixed between wakes', async () => {
  const dir = tempDir()
  const agentDir = join(dir.path, 'user')
  const a = join(dir.path, 'A')
  const b = join(dir.path, 'B')
  const denied = join(dir.path, 'denied')
  for (const cwd of [a, b, denied])
    mkdirSync(join(cwd, '.vela'), { recursive: true })
  mkdirSync(agentDir)
  writeFileSync(join(agentDir, 'APPEND_SYSTEM.md'), 'USER_APPEND')
  writeFileSync(join(a, '.vela/SYSTEM.md'), 'A_REPLACEMENT')
  writeFileSync(join(b, '.vela/APPEND_SYSTEM.md'), 'B_DISK_APPEND')
  writeFileSync(join(denied, '.vela/SYSTEM.md'), 'DENIED_REPLACEMENT')
  const model = createFauxModel({
    responses: Array.from({ length: 4 }, () => fauxText('done')),
  })
  let bReads = 0
  const runtime = createRuntime({
    agentDir,
    defaultModel: model,
    mcp: false,
    trustOverride: (loc) => loc.cwd !== denied,
    environments: new MockEnvironmentRegistry(agentDir, ({ location }) => {
      const env = createLocalExecutionEnv({ cwd: location.cwd })
      const read = env.readTextFile.bind(env)
      env.readTextFile = (path, signal) => {
        if (path === join(b, '.vela/APPEND_SYSTEM.md')) {
          bReads++
          return Promise.resolve({ ok: true, value: 'B_ENV_APPEND' })
        }
        return read(path, signal)
      }
      return env
    }),
  })
  try {
    await runtime.ready()
    await runtime.sessions.create({
      id: 'a',
      location: { environment: 'local', cwd: a },
    })
    await runtime.prompt('a', { text: 'hello' })
    await runtime.waitForIdle('a')
    const first = model.calls[0]!.system
    expect(first).toContain('A_REPLACEMENT')
    expect(first).toContain('USER_APPEND')
    expect(first).not.toContain('<rules>')

    await runtime.sessions.create({
      id: 'b',
      location: { environment: 'sandbox', cwd: b },
    })
    await runtime.prompt('b', { text: 'hello' })
    await runtime.waitForIdle('b')
    const second = model.calls[1]!.system
    expect(second).toContain('<rules>')
    expect(second).toContain('B_ENV_APPEND')
    expect(second).not.toContain('A_REPLACEMENT')

    writeFileSync(join(b, '.vela/SYSTEM.md'), 'LATE_REPLACEMENT')
    await runtime.prompt('b', { text: 'again' })
    await runtime.waitForIdle('b')
    expect(model.calls[2]!.system).toBe(second)
    expect(bReads).toBe(1)

    await runtime.sessions.create({
      id: 'denied',
      location: { environment: 'local', cwd: denied },
    })
    await runtime.prompt('denied', { text: 'hello' })
    await runtime.waitForIdle('denied')
    expect(model.calls[3]!.system).toContain('USER_APPEND')
    expect(model.calls[3]!.system).not.toContain('DENIED_REPLACEMENT')
  } finally {
    await runtime.dispose()
    dir.cleanup()
  }
})

test('workspace skill metadata comes from the selected session environment', async () => {
  const dir = tempDir()
  const skill = join(dir.path, '.skills', 'example')
  mkdirSync(skill, { recursive: true })
  writeFileSync(
    join(skill, 'SKILL.md'),
    '---\nname: example\ndescription: HOST_SKILL_ONLY\n---\nHost body',
  )
  let reads = 0
  const t = createTestVela({
    cwd: dir.path,
    sessionId: 'skill-boundary',
    session: { location: { environment: 'sandbox', cwd: dir.path } },
    responses: [fauxText('done')],
    environments: new MockEnvironmentRegistry(
      join(dir.path, '.vela-data'),
      ({ location }) => {
        const env = createLocalExecutionEnv({ cwd: location.cwd })
        const read = env.readTextFile.bind(env)
        env.readTextFile = async (path, signal) => {
          if (path.endsWith('/.skills/example/SKILL.md')) {
            reads++
            return {
              ok: true,
              value:
                '---\nname: example\ndescription: ENV_SKILL_ONLY\n---\nEnv body',
            }
          }
          return read(path, signal)
        }
        return env
      },
    ),
  })
  try {
    await t.run('hello')
    expect(reads).toBeGreaterThan(0)
    expect(t.model.calls[0]!.system).toContain('ENV_SKILL_ONLY')
    expect(t.model.calls[0]!.system).not.toContain('HOST_SKILL_ONLY')
    t.model.push(fauxText('done'))
    await t.run('/skill:example extra')
    expect(t.model.calls[1]!.lastUserText).toContain('Env body')
    expect(t.model.calls[1]!.lastUserText).not.toContain('Host body')
  } finally {
    await t.cleanup()
    dir.cleanup()
  }
})

test('explicit host skills remain available alongside another session workspace', async () => {
  const dir = tempDir()
  const host = join(dir.path, 'host')
  const workspace = join(dir.path, 'workspace')
  mkdirSync(join(host, 'shared'), { recursive: true })
  mkdirSync(join(workspace, '.skills', 'local'), { recursive: true })
  writeFileSync(
    join(host, 'shared', 'SKILL.md'),
    '---\nname: shared\ndescription: Explicit host skill\n---\nShared body',
  )
  writeFileSync(
    join(workspace, '.skills', 'local', 'SKILL.md'),
    '---\nname: local\ndescription: Workspace skill\n---\nLocal body',
  )
  const model = createFauxModel({ responses: [fauxText('done')] })
  const runtime = createRuntime({
    ephemeral: true,
    defaultModel: model,
    mcp: false,
    skills: new SkillLoader([host]).load(),
    trustOverride: () => true,
  })
  try {
    await runtime.ready()
    await runtime.sessions.create({
      id: 'explicit-and-workspace',
      location: { environment: 'local', cwd: workspace },
    })
    await runtime.prompt('explicit-and-workspace', { text: 'hello' })
    await runtime.waitForIdle('explicit-and-workspace')
    expect(model.calls[0]!.system).toContain('Explicit host skill')
    expect(model.calls[0]!.system).toContain('Workspace skill')
  } finally {
    await runtime.dispose()
    dir.cleanup()
  }
})

test('workspace prompt template comes from the selected session environment', async () => {
  const dir = tempDir()
  const prompts = join(dir.path, '.vela', 'prompts')
  mkdirSync(prompts, { recursive: true })
  writeFileSync(join(prompts, 'hello.md'), 'HOST_TEMPLATE_ONLY')
  let reads = 0
  const t = createTestVela({
    cwd: dir.path,
    sessionId: 'template-boundary',
    session: { location: { environment: 'sandbox', cwd: dir.path } },
    responses: [fauxText('done')],
    environments: new MockEnvironmentRegistry(
      join(dir.path, '.vela-data'),
      ({ location }) => {
        const env = createLocalExecutionEnv({ cwd: location.cwd })
        const read = env.readTextFile.bind(env)
        env.readTextFile = async (path, signal) => {
          if (path.endsWith('/.vela/prompts/hello.md')) {
            reads++
            return { ok: true, value: 'ENV_TEMPLATE_ONLY $1' }
          }
          return read(path, signal)
        }
        return env
      },
    ),
  })
  try {
    await t.run('/hello world')
    expect(reads).toBeGreaterThan(0)
    expect(t.model.calls[0]!.lastUserText).toContain('ENV_TEMPLATE_ONLY world')
    expect(t.model.calls[0]!.lastUserText).not.toContain('HOST_TEMPLATE_ONLY')
  } finally {
    await t.cleanup()
    dir.cleanup()
  }
})

test('Runtime keeps host contextFiles host-side while reading workspace instructions from env', async () => {
  const dir = tempDir()
  const workspace = join(dir.path, 'workspace')
  const agentDir = join(dir.path, 'agent')
  mkdirSync(workspace, { recursive: true })
  mkdirSync(agentDir, { recursive: true })
  writeFileSync(join(agentDir, 'AGENTS.md'), 'USER_INSTRUCTIONS')
  writeFileSync(join(workspace, 'AGENTS.md'), 'HOST_WORKSPACE_INSTRUCTIONS')
  const model = createFauxModel({ responses: [fauxText('done')] })
  const runtime = createRuntime({
    agentDir,
    defaultModel: model,
    mcp: false,
    contextFiles: [
      { path: join(agentDir, 'AGENTS.md'), content: 'USER_INSTRUCTIONS' },
    ],
    trustOverride: () => true,
    environments: new MockEnvironmentRegistry(agentDir, ({ location }) => {
      const env = createLocalExecutionEnv({ cwd: location.cwd })
      const read = env.readTextFile.bind(env)
      env.readTextFile = async (path, signal) =>
        path === join(workspace, 'AGENTS.md')
          ? { ok: true, value: 'ENV_WORKSPACE_INSTRUCTIONS' }
          : read(path, signal)
      return env
    }),
  })
  try {
    await runtime.ready()
    await runtime.sessions.create({
      id: 'cli-resources',
      location: { environment: 'sandbox', cwd: workspace },
    })
    await runtime.prompt('cli-resources', { text: 'hello' })
    await runtime.waitForIdle('cli-resources')
    expect(model.calls[0]!.system).toContain('USER_INSTRUCTIONS')
    expect(model.calls[0]!.system).toContain('ENV_WORKSPACE_INSTRUCTIONS')
    expect(model.calls[0]!.system).not.toContain('HOST_WORKSPACE_INSTRUCTIONS')
  } finally {
    await runtime.dispose()
    dir.cleanup()
  }
})

test('untrusted workspace does not load workspace skills or templates', async () => {
  const dir = tempDir()
  const workspace = join(dir.path, 'workspace')
  const agentDir = join(dir.path, 'agent')
  mkdirSync(join(workspace, '.skills', 'untrusted'), { recursive: true })
  mkdirSync(join(workspace, '.vela', 'prompts'), { recursive: true })
  mkdirSync(agentDir, { recursive: true })
  writeFileSync(
    join(workspace, '.skills', 'untrusted', 'SKILL.md'),
    '---\nname: untrusted\ndescription: UNTRUSTED_SKILL\n---\nUntrusted body',
  )
  writeFileSync(
    join(workspace, '.vela', 'prompts', 'untrusted.md'),
    'UNTRUSTED_TEMPLATE',
  )
  const t = createTestVela({
    cwd: workspace,
    agentDir,
    sessionId: 'untrusted',
    trustOverride: () => false,
    responses: [fauxText('done')],
  })
  try {
    await t.run('/untrusted')
    expect(t.model.calls[0]!.system).not.toContain('UNTRUSTED_SKILL')
    expect(t.model.calls[0]!.lastUserText).toBe('/untrusted')
  } finally {
    await t.cleanup()
    dir.cleanup()
  }
})

test('trusted workspace loads its skills and templates through env', async () => {
  const dir = tempDir()
  const workspace = join(dir.path, 'workspace')
  const agentDir = join(dir.path, 'agent')
  mkdirSync(join(workspace, '.skills', 'project'), { recursive: true })
  mkdirSync(join(workspace, '.vela', 'prompts'), { recursive: true })
  mkdirSync(agentDir, { recursive: true })
  writeFileSync(
    join(workspace, '.skills', 'project', 'SKILL.md'),
    '---\nname: project\ndescription: PROJECT_SKILL\n---\nProject body',
  )
  writeFileSync(
    join(workspace, '.vela', 'prompts', 'project.md'),
    'PROJECT_TEMPLATE',
  )
  const t = createTestVela({
    cwd: workspace,
    agentDir,
    sessionId: 'trusted',
    trustOverride: () => true,
    responses: [fauxText('done')],
  })
  try {
    await t.run('/project')
    expect(t.model.calls[0]!.system).toContain('PROJECT_SKILL')
    expect(t.model.calls[0]!.lastUserText).toBe('PROJECT_TEMPLATE')
  } finally {
    await t.cleanup()
    dir.cleanup()
  }
})

test('trusted workspace discovers ancestor .agents skills through the environment up to git root', async () => {
  const dir = tempDir()
  const root = join(dir.path, 'project')
  const workspace = join(root, 'nested')
  const agentDir = join(dir.path, 'agent')
  mkdirSync(join(root, '.git'), { recursive: true })
  mkdirSync(join(root, '.agents', 'skills', 'parent'), { recursive: true })
  mkdirSync(workspace, { recursive: true })
  mkdirSync(agentDir, { recursive: true })
  writeFileSync(
    join(root, '.agents', 'skills', 'parent', 'SKILL.md'),
    '---\nname: parent\ndescription: PARENT_SKILL\n---\nParent body',
  )
  const t = createTestVela({
    cwd: workspace,
    agentDir,
    sessionId: 'ancestor',
    trustOverride: () => true,
    responses: [fauxText('done')],
  })
  try {
    await t.run('hello')
    expect(t.model.calls[0]!.system).toContain('PARENT_SKILL')
  } finally {
    await t.cleanup()
    dir.cleanup()
  }
})

test('workspace skill discovery follows symlinks and tolerates malformed neighbors', async () => {
  const dir = tempDir()
  const realSkill = join(dir.path, 'shared-skill')
  const skills = join(dir.path, '.skills')
  mkdirSync(realSkill, { recursive: true })
  mkdirSync(skills, { recursive: true })
  writeFileSync(
    join(realSkill, 'SKILL.md'),
    '---\nname: linked\ndescription: LINKED_SKILL\n---\nLinked body',
  )
  writeFileSync(join(skills, 'bad.md'), '---\ninvalid: [\n---\nno')
  symlinkSync(realSkill, join(skills, 'link'), 'dir')
  symlinkSync(join(realSkill, 'SKILL.md'), join(skills, 'alias.md'), 'file')
  const warnings: string[] = []
  const t = createTestVela({
    cwd: dir.path,
    sessionId: 'linked-skills',
    logger: { ...console, warn: (message) => warnings.push(message) },
    responses: [fauxText('done')],
  })
  try {
    await t.run('hello')
    expect(t.model.calls[0]!.system).toContain('LINKED_SKILL')
    expect(warnings.join(' ')).not.toContain('already used')
  } finally {
    await t.cleanup()
    dir.cleanup()
  }
})

test('session inspection and subsequent wakes share one cached workspace prompt', async () => {
  const dir = tempDir()
  const instructions = join(dir.path, 'AGENTS.md')
  writeFileSync(instructions, 'cache fixture')
  let loads = 0
  const t = createTestVela({
    cwd: dir.path,
    sessionId: 'inspection',
    session: { location: { environment: 'sandbox', cwd: dir.path } },
    responses: [fauxText('one'), fauxText('two')],
    environments: new MockEnvironmentRegistry(
      join(dir.path, '.vela-data'),
      ({ location }) => {
        const env = createLocalExecutionEnv({ cwd: location.cwd })
        const read = env.readTextFile.bind(env)
        env.readTextFile = (path, signal) => {
          if (path === instructions) loads++
          return read(path, signal)
        }
        return env
      },
    ),
  })
  try {
    await t.ready()
    // ready() warmed the cache; drop it so both inspections start cold and concurrently
    await t.runtime.sessions.configure('inspection', {
      loadUntrustedContextFiles: true,
    })
    loads = 0
    const [first, second] = (
      await Promise.all([
        t.runtime.sessions.inspect('inspection', { previewPrompt: true }),
        t.runtime.sessions.inspect('inspection', { previewPrompt: true }),
      ])
    ).map((inspection) => inspection.promptSnapshot!)
    await t.run('one')
    await t.run('two')
    expect(first!.systemPrompt).toBe(second!.systemPrompt)
    expect(t.model.calls[0]!.system).toBe(t.model.calls[1]!.system)
    expect(loads).toBe(1)
  } finally {
    await t.cleanup()
    dir.cleanup()
  }
})

test('a workspace prompt template can link to a shared Markdown file', async () => {
  const dir = tempDir()
  const prompts = join(dir.path, '.vela', 'prompts')
  mkdirSync(prompts, { recursive: true })
  const target = join(dir.path, 'shared.md')
  writeFileSync(target, 'Shared prompt for $1')
  symlinkSync(target, join(prompts, 'review.md'))
  const t = createTestVela({
    cwd: dir.path,
    sessionId: 'linked-template',
    responses: [fauxText('done')],
  })
  try {
    await t.run('/review code')
    expect(t.model.calls[0]!.lastUserText).toBe('Shared prompt for code')
  } finally {
    await t.cleanup()
    dir.cleanup()
  }
})
