import { afterEach, expect, test } from 'bun:test'
import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createRuntime } from '@glows777/vela'
import { createFauxModel, fauxText, tempDir } from '@glows777/vela/testing'
import { SkillLoader } from '../../packages/vela/src/driver/skills/loader.ts'
import { cleanupTestVelas, createTestVela } from '../support/vela.ts'

afterEach(cleanupTestVelas)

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
  const runtime = createRuntime({
    agentDir,
    defaultModel: model,
    mcp: false,
    trustOverride: (loc) => loc.cwd !== denied,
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
      location: { environment: 'local', cwd: b },
    })
    await runtime.prompt('b', { text: 'hello' })
    await runtime.waitForIdle('b')
    const second = model.calls[1]!.system
    expect(second).toContain('<rules>')
    expect(second).toContain('B_DISK_APPEND')
    expect(second).not.toContain('A_REPLACEMENT')

    writeFileSync(join(b, '.vela/SYSTEM.md'), 'LATE_REPLACEMENT')
    await runtime.prompt('b', { text: 'again' })
    await runtime.waitForIdle('b')
    expect(model.calls[2]!.system).toBe(second)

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
  const t = createTestVela({
    cwd: dir.path,
    sessionId: 'inspection',
    responses: [fauxText('one'), fauxText('two')],
  })
  try {
    await t.ready()
    await t.runtime.sessions.configure('inspection', {
      loadUntrustedContextFiles: true,
    })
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
