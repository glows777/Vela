import { expect, test } from 'bun:test'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  createRuntime,
  type ProviderDefinition,
  stopDaemon,
  type ThinkingLevel,
} from '@glows777/vela'
import { createFauxModel, fauxText, tempDir } from '@glows777/vela/testing'
import { openDatabase } from '../../packages/vela/src/db/index.ts'
import { saveTrust } from '../../packages/vela/src/db/trust.ts'
import { KEYS, startTui, stopTuis } from '../support/terminal.ts'

function project(cwd: string, label: string, thinking: ThinkingLevel) {
  mkdirSync(join(cwd, '.vela', 'declared-skills', label), { recursive: true })
  mkdirSync(join(cwd, '.vela', 'declared-prompts'), { recursive: true })
  writeFileSync(
    join(cwd, '.vela', 'declared-skills', label, 'SKILL.md'),
    `---\nname: ${label.toLowerCase()}\ndescription: ${label}_DECLARED_SKILL\n---\n${label} body`,
  )
  writeFileSync(
    join(cwd, '.vela', 'declared-prompts', 'project.md'),
    `${label}_DECLARED_PROMPT`,
  )
  writeFileSync(
    join(cwd, '.vela', 'config.json'),
    JSON.stringify({
      thinkingLevel: thinking,
      skills: ['./declared-skills'],
      prompts: ['./declared-prompts'],
    }),
  )
}

function setup(
  denied = false,
  explicit?: ThinkingLevel,
  providers?: Record<string, ProviderDefinition>,
) {
  const dir = tempDir()
  const a = join(dir.path, 'A')
  const b = join(dir.path, 'B')
  const agentDir = join(dir.path, 'user')
  mkdirSync(agentDir, { recursive: true })
  project(a, 'A', 'low')
  project(b, 'B', 'high')
  const model = createFauxModel({
    responses: Array.from({ length: 12 }, () => fauxText('done')),
  })
  const runtime = createRuntime({
    agentDir,
    hostEnv: {},
    mcp: false,
    defaultModel: model,
    defaultThinkingLevel: explicit,
    providers,
    trustOverride: (loc) => !(denied && loc.cwd === b),
  })
  const runTurn = async (sessionId: string, text: string) => {
    await runtime.prompt(sessionId, { text })
    await runtime.waitForIdle(sessionId)
  }
  return { dir, a, b, agentDir, model, runtime, runTurn }
}

test('startup A opens B with B declared resources and thinking; A request prefix stays byte-identical', async () => {
  const t = setup()
  try {
    await t.runtime.ready()
    await t.runtime.sessions.create({
      id: 'a',
      location: { environment: 'local', cwd: t.a },
    })
    await t.runTurn('a', '/project')
    const first = t.model.calls[0]!
    expect(first.lastUserText).toBe('A_DECLARED_PROMPT')
    expect(first.system).toContain('A_DECLARED_SKILL')

    await t.runtime.sessions.create({
      id: 'b',
      location: { environment: 'local', cwd: t.b },
    })
    await t.runTurn('b', '/project')
    expect(t.model.calls[1]!.lastUserText).toBe('B_DECLARED_PROMPT')
    expect(t.model.calls[1]!.system).toContain('B_DECLARED_SKILL')
    expect(t.model.calls[1]!.system).not.toContain('A_DECLARED_SKILL')
    expect((await t.runtime.sessions.inspect('b')).thinkingLevel).toBe('high')

    await t.runTurn('a', 'continue A')
    expect(t.model.calls[2]!.system).toBe(first.system)
    expect(JSON.stringify(t.model.calls[2]!.tools)).toBe(
      JSON.stringify(first.tools),
    )
    expect((await t.runtime.sessions.inspect('a')).thinkingLevel).toBe('low')
    expect(t.model.calls.map((call) => call.reasoning)).toEqual([
      'low',
      'high',
      'low',
    ])
  } finally {
    await t.runtime.dispose()
    t.dir.cleanup()
  }
})

test('denied B receives neither project A nor B settings/resources', async () => {
  const t = setup(true)
  try {
    await t.runtime.ready()
    await t.runtime.sessions.create({
      id: 'denied',
      location: { environment: 'local', cwd: t.b },
    })
    await t.runTurn('denied', '/project')
    expect(t.model.calls[0]!.lastUserText).toBe('/project')
    expect(t.model.calls[0]!.system).not.toContain('A_DECLARED_SKILL')
    expect(t.model.calls[0]!.system).not.toContain('B_DECLARED_SKILL')
    expect((await t.runtime.sessions.inspect('denied')).thinkingLevel).toBe(
      'medium',
    )
  } finally {
    await t.runtime.dispose()
    t.dir.cleanup()
  }
})

test('project settings edit leaves an open session pinned and applies to a new session', async () => {
  const t = setup()
  try {
    await t.runtime.ready()
    await t.runtime.sessions.create({
      id: 'old',
      location: { environment: 'local', cwd: t.a },
    })
    await t.runTurn('old', '/project')
    const first = t.model.calls[0]!
    project(t.a, 'UPDATED', 'high')
    // Change the declared location, not an already-read template's contents alone.
    const settings = {
      thinkingLevel: 'high',
      skills: ['./declared-skills/UPDATED'],
      prompts: ['./declared-prompts'],
    }
    writeFileSync(join(t.a, '.vela/config.json'), JSON.stringify(settings))

    await t.runTurn('old', '/project')
    expect(t.model.calls[1]!.lastUserText).toBe('A_DECLARED_PROMPT')
    expect(t.model.calls[1]!.system).toBe(first.system)
    expect((await t.runtime.sessions.inspect('old')).thinkingLevel).toBe('low')

    await t.runtime.sessions.create({
      id: 'fresh',
      location: { environment: 'local', cwd: t.a },
    })
    await t.runTurn('fresh', '/project')
    expect(t.model.calls[2]!.lastUserText).toBe('UPDATED_DECLARED_PROMPT')
    expect(t.model.calls[2]!.system).toContain('UPDATED_DECLARED_SKILL')
    expect(t.model.calls[2]!.system).not.toContain('A_DECLARED_SKILL')
    expect((await t.runtime.sessions.inspect('fresh')).thinkingLevel).toBe(
      'high',
    )
    expect(t.model.calls.map((call) => call.reasoning)).toEqual([
      'low',
      'low',
      'high',
    ])
  } finally {
    await t.runtime.dispose()
    t.dir.cleanup()
  }
})

test('saved, manual and explicit thinking choices outrank the session project default on resume', async () => {
  const t = setup()
  try {
    await t.runtime.ready()
    await t.runtime.sessions.create({
      id: 'saved',
      location: { environment: 'local', cwd: t.b },
    })
    await t.runtime.sessions.setThinkingLevel('saved', 'medium')
    await t.runTurn('saved', 'save the manual choice')
    await t.runtime.dispose()

    const second = createRuntime({
      agentDir: t.agentDir,
      hostEnv: {},
      mcp: false,
      defaultModel: t.model,
      trustOverride: () => true,
    })
    try {
      await second.ready()
      await second.prompt('saved', { text: '/project' })
      await second.waitForIdle('saved')
      const snap = await second.sessions.inspect('saved')
      expect(snap.cwd).toBe(t.b)
      expect(snap.thinkingLevel).toBe('medium')
      expect(t.model.calls[1]!.lastUserText).toBe('B_DECLARED_PROMPT')

      await second.sessions.setThinkingLevel('saved', 'low')
      await second.prompt('saved', { text: 'manual choice now' })
      await second.waitForIdle('saved')
      expect((await second.sessions.inspect('saved')).thinkingLevel).toBe('low')
    } finally {
      await second.dispose()
    }

    const third = createRuntime({
      agentDir: t.agentDir,
      hostEnv: {},
      mcp: false,
      defaultModel: t.model,
      trustOverride: () => true,
    })
    try {
      await third.ready()
      await third.sessions.configure('saved', { thinkingLevel: 'high' })
      await third.prompt('saved', { text: 'explicit choice' })
      await third.waitForIdle('saved')
      expect((await third.sessions.inspect('saved')).thinkingLevel).toBe('high')
    } finally {
      await third.dispose()
    }

    expect(t.model.calls.map((call) => call.reasoning)).toEqual([
      'medium',
      'medium',
      'low',
      'high',
    ])
  } finally {
    await t.runtime.dispose()
    t.dir.cleanup()
  }
})

test('real CLI launched from A resumes B and uses B declared prompt and default tools', async () => {
  const dir = tempDir()
  const a = join(dir.path, 'A')
  const b = join(dir.path, 'B')
  const home = join(dir.path, 'home')
  mkdirSync(home)
  project(a, 'A', 'low')
  project(b, 'B', 'high')
  for (const [cwd, name] of [
    [a, 'bash'],
    [b, 'read'],
  ] as const) {
    const file = join(cwd, '.vela/config.json')
    const original = JSON.parse(readFileSync(file, 'utf8'))
    writeFileSync(file, JSON.stringify({ ...original, tools: [name] }))
  }
  writeFileSync(join(b, 'report.txt'), 'B_TOOL_READ_PROOF')
  writeFileSync(
    join(home, 'config.json'),
    JSON.stringify({ dataDir: join(dir.path, 'data') }),
  )
  const db = openDatabase({ path: join(home, 'vela.db') })
  try {
    saveTrust(db, a, true, home)
    saveTrust(db, b, true, home)
  } finally {
    db.close()
  }
  writeFileSync(
    join(home, 'scenario.json'),
    JSON.stringify({
      responses: [
        { toolCalls: [{ name: 'read', input: { path: 'report.txt' } }] },
        { text: 'done' },
      ],
    }),
  )
  const run = async (cwd: string, message: string) => {
    const child = Bun.spawn(
      [
        process.execPath,
        new URL('../../packages/vela/src/cli/main.ts', import.meta.url)
          .pathname,
        '--session',
        'saved-b',
        '--mode',
        'json',
        message,
      ],
      {
        cwd,
        env: {
          PATH: process.env.PATH ?? '',
          HOME: home,
          VELA_TEST_ROOT: home,
          VELA_DIR: home,
          VELA_MODEL: `faux:${join(home, 'scenario.json')}`,
        },
        stdout: 'pipe',
        stderr: 'pipe',
      },
    )
    const [stdout, stderr, code] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ])
    expect({ code, stderr }).toMatchObject({ code: 0 })
    return stdout
  }
  try {
    expect(await run(b, '/project')).toContain('B_DECLARED_PROMPT')
    const output = await run(a, '/project')
    expect(output).toContain('B_DECLARED_PROMPT')
    expect(output).not.toContain('A_DECLARED_PROMPT')
    expect(output).toContain('B_TOOL_READ_PROOF')
    expect(JSON.parse(output.split('\n')[0]!)).toMatchObject({
      type: 'session',
      cwd: b,
    })
  } finally {
    await stopDaemon({ agentDir: home }).catch(() => {})
    dir.cleanup()
  }
}, 30000)

test('TUI model cycling uses the active project instead of startup A', async () => {
  const fakeProvider: ProviderDefinition = {
    models: ['a', 'b', 'start'].map((id) => ({ id })),
    createModel: (id) => createFauxModel({ modelId: id }),
  }
  const t = setup(false, undefined, { fake: fakeProvider })
  try {
    await t.runtime.ready()
    writeFileSync(
      join(t.b, '.vela/config.json'),
      JSON.stringify({
        enabledModels: ['fake/b', 'fake/start'],
      }),
    )
    await t.runtime.sessions.create({
      id: 'model-picker',
      location: { environment: 'local', cwd: t.b },
      model: 'fake/start',
    })
    const tui = await startTui(
      { runtime: t.runtime, cwd: t.a },
      {
        sessionId: 'model-picker',
        resume: true,
        enabledModels: ['fake/a', 'fake/start'],
      },
    )
    await tui.started
    tui.terminal.press(KEYS.ctrlP)
    await tui.until(() => tui.screen().includes('fake/b'))
    expect(
      (await t.runtime.sessions.inspect('model-picker')).modelInfo?.ref,
    ).toBe('fake/b')
    tui.terminal.press(KEYS.ctrlP)
    await tui.until(() => tui.screen().includes('fake/start'))
    expect(
      (await t.runtime.sessions.inspect('model-picker')).modelInfo?.ref,
    ).toBe('fake/start')
  } finally {
    await stopTuis()
    await t.runtime.dispose()
    t.dir.cleanup()
  }
})

test('TUI rejects invalid project tools on resume without leaving the active session', async () => {
  const t = setup()
  try {
    await t.runtime.ready()
    await t.runtime.sessions.create({
      id: 'saved-b',
      location: { environment: 'local', cwd: t.b },
    })
    await t.runTurn('saved-b', 'A saved message in B')

    const tui = await startTui(
      { runtime: t.runtime, cwd: t.b },
      {
        sessionId: 'active-b',
        configure: async (session) => {
          await session.configure({ cwd: t.b })
          return true
        },
      },
    )
    await tui.started

    const settings = join(t.b, '.vela/config.json')
    writeFileSync(settings, JSON.stringify({ tools: ['stale_project_tool'] }))

    tui.submit('/resume')
    await tui.until('Resume Session')
    tui.terminal.press(KEYS.enter)
    await tui.until('Unknown tool: stale_project_tool')
    expect(tui.exited()).toBe(false)
    expect(tui.screen()).toContain('session active-b')

    writeFileSync(settings, JSON.stringify({ tools: ['read'] }))
    tui.submit('/resume')
    await tui.until('Resume Session')
    tui.terminal.press(KEYS.enter)
    await tui.until('Resumed session saved-b')
    expect((await t.runtime.sessions.inspect('saved-b')).activeTools).toContain(
      'read',
    )
  } finally {
    await stopTuis()
    await t.runtime.dispose()
    t.dir.cleanup()
  }
})
