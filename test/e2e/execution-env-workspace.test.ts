import { afterEach, expect, test } from 'bun:test'
import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createRuntime } from '@glows777/vela'
import { createFauxModel, fauxText, tempDir } from '@glows777/vela/testing'
import { createLocalExecutionEnv } from '../../packages/vela/src/driver/index.ts'
import { SkillLoader } from '../../packages/vela/src/driver/skills/loader.ts'
import { MockEnvironmentRegistry } from '../support/mock-environment-registry.ts'
import { cleanupTestVelas, createTestVela } from '../support/vela.ts'

afterEach(cleanupTestVelas)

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
