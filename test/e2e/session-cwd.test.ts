import { expect, test } from 'bun:test'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createRuntime, type ProviderDefinition } from '@glows777/vela'
import {
  createFauxModel,
  fauxText,
  fauxToolCall,
  tempDir,
} from '@glows777/vela/testing'
import { openDatabase } from '../../packages/vela/src/db/sqlite.ts'

test('SDK sessions use independent cwd for tools and context, preserving application resources and lifecycle', async () => {
  const dir = tempDir()
  const host = join(dir.path, 'host')
  const a = join(dir.path, 'a')
  const b = join(dir.path, 'b')
  for (const [path, name] of [
    [host, 'HOST'],
    [a, 'ALPHA'],
    [b, 'BETA'],
  ] as const) {
    mkdirSync(path)
    writeFileSync(join(path, 'same.txt'), name)
    writeFileSync(join(path, 'AGENTS.md'), `Instructions for ${name}`)
  }
  for (const [path, name] of [
    [host, 'host-skill'],
    [a, 'local-skill'],
  ] as const) {
    const skill = join(path, '.skills', name)
    mkdirSync(skill, { recursive: true })
    writeFileSync(
      join(skill, 'SKILL.md'),
      `---\nname: ${name}\ndescription: Fixture skill\n---\nFixture`,
    )
  }
  mkdirSync(join(host, '.vela', 'prompts'), { recursive: true })
  writeFileSync(join(host, '.vela', 'prompts', 'hello.md'), 'Host template $1')
  mkdirSync(join(a, '.vela', 'prompts'), { recursive: true })
  writeFileSync(join(a, '.vela', 'prompts', 'hello.md'), 'Alpha template $1')

  const modelA = createFauxModel({ modelId: 'a', responses: [] })
  const modelB = createFauxModel({ modelId: 'b', responses: [] })
  const provider: ProviderDefinition = {
    models: [{ id: 'a' }, { id: 'b' }],
    createModel: (id) => (id === 'a' ? modelA : modelB),
  }
  const agentDir = join(host, '.data')
  const runtime = createRuntime({
    agentDir,
    hostEnv: {},
    mcp: false,
    defaultModel: 'fake/a',
    providers: { fake: provider },
    trustOverride: () => true,
  })
  try {
    await runtime.ready()
    const sa = await runtime.sessions.create({
      id: 'a',
      location: { environment: 'local', cwd: a },
      model: 'fake/a',
    })
    const sb = await runtime.sessions.create({
      id: 'b',
      location: { environment: 'local', cwd: b },
      model: 'fake/b',
    })
    await runtime.sessions.configure('a', { tools: ['+ls', '+grep', '+find'] })
    await runtime.sessions.configure('b', { tools: ['+ls', '+grep', '+find'] })
    expect((await runtime.sessions.inspect('a')).cwd).toBe(a)
    expect((await runtime.sessions.inspect('b')).cwd).toBe(b)

    for (const [sessionId, model, name, path] of [
      [sa.id, modelA, 'ALPHA', a],
      [sb.id, modelB, 'BETA', b],
    ] as const) {
      model.push(
        fauxToolCall('read', { path: 'same.txt' }),
        fauxToolCall('write', { path: 'result.txt', content: name }),
        fauxToolCall('edit', {
          path: 'result.txt',
          edits: [{ oldText: name, newText: `${name}!` }],
        }),
        fauxToolCall('ls', { path: '.' }),
        fauxToolCall('grep', { pattern: name, path: '.' }),
        fauxToolCall('find', { pattern: 'result.txt', path: '.' }),
        fauxToolCall('bash', { command: 'cat result.txt' }),
        fauxText('done'),
      )
      await runtime.prompt(sessionId, {
        text: 'Read, write, edit, list, search and run a command in this workspace',
      })
      await runtime.waitForIdle(sessionId)
      expect(model.calls[0]!.system).toContain(path)
      expect(model.calls[0]!.system).toContain(`Instructions for ${name}`)
      expect(model.calls[0]!.system).not.toContain('Instructions for HOST')
      expect(model.calls[0]!.system).not.toContain('host-skill')
      if (name === 'ALPHA')
        expect(model.calls[0]!.system).toContain('local-skill')
      else expect(model.calls[0]!.system).not.toContain('local-skill')
      expect(model.calls[1]!.toolResults[0]!.output).toBe(name)
      expect(model.calls[4]!.toolResults.at(-1)!.output).toContain('result.txt')
      expect(model.calls[5]!.toolResults.at(-1)!.output).toContain(name)
      expect(model.calls[6]!.toolResults.at(-1)!.output).toContain('result.txt')
      expect(model.calls[7]!.toolResults.at(-1)!.output).toContain(`${name}!`)
      expect(readFileSync(join(path, 'result.txt'), 'utf8')).toBe(`${name}!`)
      expect(
        (await runtime.sessions.execBash(sessionId, 'cat same.txt')).output,
      ).toBe(name)
      const db = openDatabase({
        path: join(runtime.agentDir, 'vela.db'),
        readonly: true,
      })
      try {
        const row = db.get<{ location_json: string | null }>(
          'SELECT location_json FROM sessions WHERE id = ?',
          sessionId,
        )
        expect(JSON.parse(row!.location_json!)).toMatchObject({ cwd: path })
      } finally {
        db.close()
      }
    }

    expect(runtime.agentDir).toBe(join(host, '.data'))
    expect(
      await runtime.sessions.export('a', 'jsonl', 'export.jsonl', host),
    ).toBe(join(host, 'export.jsonl'))
    expect(
      await runtime.sessions.export('b', 'html', 'export.html', host),
    ).toBe(join(host, 'export.html'))

    modelA.push(fauxText('template'))
    await runtime.prompt('a', { text: '/hello check' })
    await runtime.waitForIdle('a')
    expect(modelA.calls.at(-1)!.lastUserText).toBe('Alpha template check')

    const cloned = await runtime.sessions.clone('a', { sessionId: 'clone' })
    expect(cloned.sessionId).toBe('clone')
    expect(
      (await runtime.sessions.execBash('clone', 'cat same.txt')).output,
    ).toBe('ALPHA')
    await runtime.dispose()

    const reopened = createRuntime({
      agentDir,
      hostEnv: {},
      mcp: false,
      defaultModel: 'fake/a',
      providers: { fake: provider },
      trustOverride: () => true,
    })
    try {
      await reopened.ready()
      await reopened.sessions.configure('a', { cwd: host })
      expect(
        (await reopened.sessions.execBash('a', 'cat same.txt')).output,
      ).toBe('ALPHA')
      modelA.push(fauxText('default'))
      await reopened.prompt('a', { text: 'Which instructions apply?' })
      await reopened.waitForIdle('a')
      expect(modelA.calls.at(-1)!.system).toContain('Instructions for ALPHA')

      await reopened.sessions.create({
        id: 'disabled',
        location: { environment: 'local', cwd: a },
      })
      await reopened.sessions.configure('disabled', { noContextFiles: true })
      modelA.push(fauxText('no context'))
      await reopened.prompt('disabled', { text: 'Hello' })
      await reopened.waitForIdle('disabled')
      expect(modelA.calls.at(-1)!.system).toContain(a)
      expect(modelA.calls.at(-1)!.system).not.toContain(
        'Instructions for ALPHA',
      )
    } finally {
      await reopened.dispose()
    }
  } finally {
    await runtime.dispose()
    dir.cleanup()
  }
})
