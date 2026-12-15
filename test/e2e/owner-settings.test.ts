import { afterEach, expect, test } from 'bun:test'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  connectRuntime,
  createRuntime,
  getDaemonStatus,
  type VelaRuntime,
} from '@glows777/vela'
import { startDaemonServer } from '../../packages/vela/src/daemon/index.ts'
import { openDatabase } from '../../packages/vela/src/db/sqlite.ts'
import { BackgroundJobManager } from '../../packages/vela/src/runtime/background-jobs.ts'

const cleanups: (() => Promise<void> | void)[] = []
afterEach(async () => {
  for (const close of cleanups.splice(0).reverse()) await close()
})
function directory() {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'vela-owner-')))
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}
async function open(agentDir: string, mode: string): Promise<VelaRuntime> {
  const hostEnv = {
    DISPOSABLE_VAR: 'fixture-value-only',
    MCP_URL: 'https://fixture.invalid/private-owner-endpoint',
  }
  if (mode === 'SDK') {
    const runtime = createRuntime({ agentDir, hostEnv, offline: true })
    cleanups.push(() => runtime.dispose())
    return runtime
  }
  const server = await startDaemonServer({
    agentDir,
    hostEnv,
    registerSignalHandlers: false,
    enableWebhooks: false,
    enableLark: false,
  })
  cleanups.push(() => server.close())
  const client = await connectRuntime({ agentDir, hostEnv, autoStart: false })
  cleanups.push(() => client.dispose())
  return client
}

for (const mode of ['SDK', 'daemon']) {
  test(`${mode} edits scoped memory and workspace instructions and preserves historical usage`, async () => {
    const agentDir = directory()
    const cwd = directory()
    const runtime = await open(agentDir, mode)
    const { id, hubSessionId } = await runtime.projects.create({
      name: 'Atlas',
      cwd,
    })
    const note = {
      name: 'Guide',
      description: 'Workspace guide',
      type: 'project' as const,
      content: 'See guide.md',
    }
    const filename = await runtime.memory.save(note, { projectId: id })
    expect(await runtime.memory.list()).toEqual([])
    expect(await runtime.memory.get(filename, null)).toBeNull()
    await expect(runtime.memory.list('missing')).rejects.toThrow(/project/i)
    expect(await runtime.memory.lint(id)).toHaveLength(1)
    writeFileSync(join(cwd, 'guide.md'), 'Guide')
    expect(await runtime.memory.lint(id)).toEqual([])
    expect(
      await runtime.memory.save(
        { ...note, name: 'Edition', type: 'reference' },
        { projectId: id, targetFilename: filename },
      ),
    ).toBe(filename)
    expect(await runtime.memory.list(id)).toHaveLength(1)
    expect(await runtime.memory.get(filename, id)).toMatchObject({
      name: 'Edition',
      type: 'reference',
    })
    for (const targetFilename of ['sub/note.md', 'MEMORY.md', '']) {
      await expect(
        runtime.memory.save(note, { projectId: id, targetFilename }),
      ).rejects.toThrow()
    }
    await runtime.memory.save(note)
    expect(await runtime.memory.delete(filename, id)).toBe(true)
    expect(await runtime.memory.list()).toHaveLength(1)

    const before = await runtime.projects.getInstructions(id)
    expect(before).toEqual({
      path: join(cwd, 'AGENTS.md'),
      exists: false,
      content: '',
      environment: 'local',
      trusted: false,
    })
    expect(
      await runtime.projects.saveInstructions(id, 'First edition'),
    ).toEqual({ ...before, exists: true, content: 'First edition' })
    expect(await runtime.trust.check(cwd)).toBeUndefined()
    await runtime.trust.approve(cwd, true)
    expect(await runtime.projects.getInstructions(id)).toMatchObject({
      trusted: true,
      content: 'First edition',
    })

    const dataDir = directory()
    const group = await runtime.projects.create({ name: 'Group', dataDir })
    await runtime.bindings.upsert({
      channel: 'fixture',
      externalId: 'group',
      kind: 'group',
      projectId: group.id,
    })
    await expect(runtime.projects.getInstructions(group.id)).rejects.toThrow()
    mkdirSync(join(dataDir, 'workspace'))
    const groupFile = await runtime.projects.saveInstructions(
      group.id,
      'Group only',
    )
    expect(groupFile.path).toBe(join(dataDir, 'workspace', 'AGENTS.md'))
    expect(readFileSync(groupFile.path, 'utf8')).toBe('Group only')
    writeFileSync(join(dataDir, 'workspace', 'guide.md'), 'Group guide')
    await runtime.memory.save(note, { projectId: group.id })
    expect(await runtime.memory.lint(group.id)).toEqual([])
    const unavailable = await runtime.projects.create({
      name: 'Remote',
      cwd,
      defaultLocation: { environment: 'absent', cwd },
    })
    await expect(
      runtime.projects.saveInstructions(unavailable.id, 'Remote only'),
    ).rejects.toThrow()
    expect(readFileSync(before.path, 'utf8')).toBe('First edition')

    const child = await runtime.sessions.create({ projectId: id })
    const other = await runtime.sessions.create()
    const db = openDatabase({ path: join(agentDir, 'vela.db') })
    try {
      for (const [key, projectId, sessionId, cost] of [
        ['hub', id, hubSessionId, 0.25],
        ['child', id, child.id, null],
        ['legacy', null, hubSessionId, 0.5],
        ['else', null, other.id, 5],
      ] as const) {
        db.run(
          "INSERT INTO usage_records(id,project_id,session_id,kind,model,input_tokens,cost_usd,created_at) VALUES(?,?,?,'main','test',10,?,?)",
          key,
          projectId,
          sessionId,
          cost,
          new Date().toISOString(),
        )
      }
    } finally {
      db.close()
    }
    await runtime.sessions.delete(child.id)
    expect(await runtime.projects.usage(id)).toMatchObject({
      records: 3,
      inputTokens: 30,
      knownCostUsd: 0.75,
      unknownCostRecords: 1,
    })
    expect((await runtime.settings.get()).logPath).toBe(
      join(agentDir, 'daemon.log'),
    )
    expect((await getDaemonStatus({ agentDir, hostEnv: {} })).logPath).toBe(
      join(agentDir, 'daemon.log'),
    )
  })

  test(`${mode} restricts environment mutations and returns an owner-only catalog`, async () => {
    const agentDir = directory()
    const credentials = {
      TOKEN: { value: '$DISPOSABLE_VAR', origins: ['https://example.test'] },
    }
    const configPath = join(agentDir, 'config.json')
    writeFileSync(
      configPath,
      JSON.stringify({
        environments: {
          owned: {
            image: 'fixture:one',
            network: 'restricted',
            allow: ['example.test'],
            credentials,
          },
        },
        mcpServers: {
          demo: { command: 'unused-fixture', args: ['private-arg'] },
          legacy: { type: 'sse', url: 'https://example.test/sse' },
          dormant: {
            enabled: false,
            url: '$DISABLED_URL',
            headers: { Authorization: '$SETTING_NOT_NEEDED' },
          },
          remote: {
            url: `\${MCP_URL}`,
            headers: { Authorization: '$DISPOSABLE_VAR' },
          },
        },
      }),
    )
    mkdirSync(join(agentDir, 'prompts'))
    writeFileSync(join(agentDir, 'prompts', 'check.md'), 'private prompt body')
    const runtime = await open(agentDir, mode)
    mkdirSync(join(agentDir, 'skills', 'triage'), { recursive: true })
    writeFileSync(
      join(agentDir, 'skills', 'triage', 'SKILL.md'),
      '---\nname: triage\ndescription: Triage reports\n---\nprivate skill body',
    )
    const catalog = await runtime.environments.catalog()
    expect(catalog.skills).toContainEqual({
      name: 'triage',
      description: 'Triage reports',
    })
    expect(catalog.prompts).toContainEqual({ name: 'check' })
    expect(catalog.mcp).toContainEqual({ name: 'demo', transport: 'stdio' })
    expect(catalog.mcp).toContainEqual({ name: 'remote', transport: 'http' })
    expect(catalog.mcp).toContainEqual({ name: 'legacy', transport: 'sse' })
    expect(catalog.mcp).toContainEqual({ name: 'dormant', transport: 'http' })
    expect(catalog.builtinTools.some((tool) => tool.name === 'read')).toBe(true)
    expect(JSON.stringify(catalog)).not.toMatch(
      /private prompt body|private skill body|private-arg|unused-fixture|private-owner-endpoint|Authorization|fixture-value-only/,
    )
    const list = await runtime.environments.list()
    expect(list.find((entry) => entry.name === 'owned')?.credentials).toEqual([
      {
        name: 'TOKEN',
        reference: '$DISPOSABLE_VAR',
        origins: ['https://example.test'],
        present: true,
      },
    ])
    expect(JSON.stringify(list)).not.toContain('fixture-value-only')
    await expect(
      runtime.environments.save('owned', {
        image: 'fixture',
        credentials,
      } as never),
    ).rejects.toThrow(/credentials/i)
    await expect(
      runtime.environments.save('bad', {
        image: 'fixture',
        network: 'invalid',
      } as never),
    ).rejects.toThrow()
    await runtime.environments.save('owned', {
      image: 'fixture:two',
      network: 'restricted',
      allow: ['example.test'],
    })
    expect(
      JSON.parse(readFileSync(configPath, 'utf8')).environments.owned
        .credentials,
    ).toEqual(credentials)
    await expect(runtime.environments.delete('owned')).rejects.toThrow(
      /credential/i,
    )
    await expect(runtime.environments.delete('local')).rejects.toThrow(/local/i)
    await runtime.environments.save('unused', { image: 'fixture' })
    const location = { environment: 'unused', cwd: '/workspace' }
    const project = await runtime.projects.create({
      name: 'Referenced',
      defaultLocation: location,
      hubSessionId: false,
    })
    await expect(runtime.environments.delete('unused')).rejects.toThrow(
      /project/i,
    )
    await runtime.projects.update(project.id, { defaultLocation: null })
    const session = await runtime.sessions.create({ location })
    await expect(runtime.environments.delete('unused')).rejects.toThrow(
      /session/i,
    )
    await runtime.sessions.setArchived(session.id, true)
    const db = openDatabase({ path: join(agentDir, 'vela.db') })
    try {
      const now = new Date().toISOString()
      db.run(
        "INSERT INTO runs(id,session_id,trigger,status,started_at,updated_at) VALUES('queued',?,'user','queued',?,?)",
        session.id,
        now,
        now,
      )
      await expect(runtime.environments.delete('unused')).rejects.toThrow(
        /1 runs/,
      )
      db.run("UPDATE runs SET status = 'completed' WHERE id = 'queued'")
      const jobs = new BackgroundJobManager(db)
      const job = jobs.recordStart({
        sessionId: session.id,
        command: 'fixture',
        commandHead: 'fixture',
        location,
      })
      await expect(runtime.environments.delete('unused')).rejects.toThrow(
        /1 background jobs/,
      )
      jobs.recordFinish({ id: job.id, status: 'completed', silent: true })
    } finally {
      db.close()
    }
    await runtime.environments.delete('unused')
    expect(
      (await runtime.environments.list()).some(
        (entry) => entry.name === 'unused',
      ),
    ).toBe(false)
    expect(existsSync(configPath)).toBe(true)
    for (const url of ['$ABSENT_OWNER_ENDPOINT', 'private-invalid-endpoint']) {
      const config = JSON.parse(readFileSync(configPath, 'utf8'))
      config.mcpServers.remote.url = url
      writeFileSync(configPath, JSON.stringify(config))
      const failure = await runtime.environments.catalog().then(
        () => '',
        (err: Error) => err.message,
      )
      expect(failure).toMatch(/owner MCP.+remote/i)
      expect(failure).not.toMatch(
        /private-invalid-endpoint|private-arg|Authorization|fixture-value-only/,
      )
    }
  })
}
