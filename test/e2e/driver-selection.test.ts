import { expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createRuntime, loadConfig } from '@glows777/vela'
import { openDatabase } from '../../packages/vela/src/db/sqlite.ts'

test('creation uses the live SDK driver registry for owner and project defaults', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'vela-driver-default-'))
  writeFileSync(
    join(dir, 'config.json'),
    JSON.stringify({ defaultDriver: 'team-runner' }),
  )
  const rt = createRuntime({ agentDir: dir })
  try {
    const unknown = /team-runner.*cannot run turns.*vela/i
    await expect(rt.sessions.create()).rejects.toThrow(unknown)
    await expect(
      rt.projects.create({ name: 'invalid', hubSessionId: false }),
    ).rejects.toThrow(unknown)
    expect(await rt.sessions.list()).toEqual([])
    expect(await rt.projects.list()).toEqual([])

    rt.registerDriver({
      name: 'team-runner',
      capabilities: {
        approval: false,
        steer: false,
        recovery: 'turn',
        executionEnv: 'self',
      },
      async runTurn() {
        return { status: 'completed' }
      },
    })
    const project = await rt.projects.create({ name: 'registered' })
    expect(project.defaultDriver).toBe('team-runner')
    expect((await rt.sessions.get(project.hubSessionId!))?.driver).toBe(
      'team-runner',
    )
    expect((await rt.sessions.create()).driver).toBe('team-runner')
    const typo = /typo.*cannot run turns.*team-runner/i
    await expect(
      rt.sessions.create({ projectId: project.id, driver: 'typo' }),
    ).rejects.toThrow(typo)
    await expect(
      rt.projects.update(project.id, { defaultDriver: 'typo' }),
    ).rejects.toThrow(typo)
    expect((await rt.projects.get(project.id))?.defaultDriver).toBe(
      'team-runner',
    )
    await expect(
      rt.projects.create({
        name: 'invalid worker',
        config: { threadDriver: 'typo' },
      }),
    ).rejects.toThrow(typo)
    expect(await rt.projects.list()).toHaveLength(1)
    expect(await rt.sessions.list()).toHaveLength(2)
  } finally {
    await rt.dispose()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('retired headless external drivers fail loudly while legacy vela.db rows remain readable', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'vela-retired-drivers-'))
  const file = join(dir, 'config.json')
  writeFileSync(
    file,
    JSON.stringify({ drivers: { codex: { command: '/usr/local/bin/codex' } } }),
  )
  expect(() => loadConfig({ agentDir: dir, cwd: dir })).toThrow(
    /top-level "drivers".*retired/i,
  )

  const projectDir = join(dir, 'project')
  mkdirSync(join(projectDir, '.vela'), { recursive: true })
  writeFileSync(file, JSON.stringify({ model: 'openai/gpt-5.5' }))
  writeFileSync(
    join(projectDir, '.vela', 'config.json'),
    JSON.stringify({
      drivers: { pi: { command: '/usr/local/bin/pi' } },
      thinkingLevel: 'low',
    }),
  )
  expect(
    loadConfig({ agentDir: dir, cwd: projectDir, trusted: true }).settings
      .thinkingLevel,
  ).toBe('low')

  writeFileSync(file, JSON.stringify({ defaultDriver: 'codex' }))
  const rt = createRuntime({ agentDir: dir })
  try {
    for (const retired of ['claude-code', 'codex', 'pi']) {
      const pattern = new RegExp(
        `Headless external driver "${retired}" was retired`,
      )
      await expect(rt.sessions.create({ driver: retired })).rejects.toThrow(
        pattern,
      )
      await expect(
        rt.projects.create({
          name: `bad-${retired}`,
          defaultDriver: retired,
          hubSessionId: false,
        }),
      ).rejects.toThrow(pattern)
    }
    await expect(rt.sessions.create()).rejects.toThrow(
      /Headless external driver "codex" was retired/,
    )

    // Explicit `vela` sessions still create and run even when config.json has a retired defaultDriver.
    const velaSession = await rt.sessions.create({
      driver: 'vela',
      name: 'native',
    })
    expect(velaSession.driver).toBe('vela')
    await expect(rt.sessions.setDriver(velaSession.id, 'pi')).rejects.toThrow(
      /Headless external driver "pi" was retired/,
    )

    // Legacy rows in existing vela.db open cleanly for read/list/branchInfo, and fail loudly on turn execution.
    const db = openDatabase({ path: join(dir, 'vela.db') })
    try {
      const now = new Date().toISOString()
      db.run(
        `INSERT INTO sessions (id, project_id, kind, driver, external_session_id, name, archived, state, created_at, updated_at)
         VALUES ('legacy-codex', NULL, 'chat', 'codex', 'thr_legacy', 'Legacy Codex', 0, 'idle', ?, ?)`,
        now,
        now,
      )
      db.run(
        `INSERT INTO vela_messages (session_id, id, seq, kind, role, content_json, created_at)
         VALUES ('legacy-codex', 'm1', 1, 'message', 'user', '{"role":"user","content":"hello"}', ?)`,
        now,
      )
      db.run(
        "UPDATE sessions SET leaf_message_id = 'm1' WHERE id = 'legacy-codex'",
      )
      db.run(
        `INSERT INTO projects (id, name, cwd, default_driver, config_json, archived, created_at, updated_at)
         VALUES ('legacy-proj', 'Legacy Project', NULL, 'codex', '{"threadDriver":"codex"}', 0, ?, ?)`,
        now,
        now,
      )
    } finally {
      db.close()
    }

    // Legacy projects with retired defaultDriver / config.threadDriver can still be renamed, migrated, or archived.
    expect(
      await rt.projects.update('legacy-proj', { name: 'Renamed Legacy' }),
    ).toMatchObject({ name: 'Renamed Legacy', defaultDriver: 'codex' })
    expect(
      await rt.projects.update('legacy-proj', { defaultDriver: 'vela' }),
    ).toMatchObject({ defaultDriver: 'vela' })
    expect(
      await rt.projects.update('legacy-proj', { archived: true }),
    ).toMatchObject({ archived: true })
    await expect(
      rt.projects.update('legacy-proj', { config: { threadDriver: 'pi' } }),
    ).rejects.toThrow(/Headless external driver "pi" was retired/)
    expect(
      await rt.projects.update('legacy-proj', {
        config: { threadDriver: 'vela' },
      }),
    ).toMatchObject({ config: { threadDriver: 'vela' } })

    const legacy = await rt.sessions.get('legacy-codex')
    expect(legacy).toMatchObject({
      id: 'legacy-codex',
      driver: 'codex',
      externalSessionId: 'thr_legacy',
    })
    const info = await rt.sessions.branchInfo('legacy-codex')
    expect(info.native).toBe(false)
    expect(info.canClone).toBe(false)
    expect(info.entries.map((entry) => entry.id)).toEqual(['m1'])
    const page = await rt.sessions.messages({ sessionId: 'legacy-codex' })
    expect(page.messages).toHaveLength(1)

    await rt.prompt('legacy-codex', { text: 'try to continue' })
    await rt.waitForIdle('legacy-codex')
    const events = await rt.events.list({ sessionId: 'legacy-codex' })
    const failed = events.find((e) => e.type === 'run_finished')
    expect(failed?.type === 'run_finished' && failed.status).toBe('failed')
    expect(failed?.type === 'run_finished' && failed.error).toContain(
      'Headless external driver "codex" was retired',
    )
  } finally {
    await rt.dispose()
    rmSync(dir, { recursive: true, force: true })
  }
})
