import { expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createRuntime, loadConfig } from '@glows777/vela'
import { openDatabase } from '../../packages/vela/src/db/sqlite.ts'

test('creation uses the live SDK driver registry for owner defaults', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'vela-driver-default-'))
  writeFileSync(
    join(dir, 'config.json'),
    JSON.stringify({ defaultDriver: 'team-runner' }),
  )
  const rt = createRuntime({ agentDir: dir })
  try {
    const unknown = /team-runner.*cannot run turns.*vela/i
    await expect(rt.sessions.create()).rejects.toThrow(unknown)
    expect(await rt.sessions.list()).toEqual([])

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
    const hub = await rt.sessions.create({ kind: 'hub', name: 'registered' })
    expect(hub.driver).toBe('team-runner')
    expect((await rt.sessions.create()).driver).toBe('team-runner')
    const typo = /typo.*cannot run turns.*team-runner/i
    await expect(
      rt.sessions.create({ parentSessionId: hub.id, driver: 'typo' }),
    ).rejects.toThrow(typo)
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
      const pattern = new RegExp(`Driver "${retired}" cannot run turns`)
      await expect(rt.sessions.create({ driver: retired })).rejects.toThrow(
        pattern,
      )
    }
    await expect(rt.sessions.create()).rejects.toThrow(
      /Driver "codex" cannot run turns/,
    )

    // Explicit `vela` sessions still create and run even when config.json has an unregistered defaultDriver.
    const velaSession = await rt.sessions.create({
      driver: 'vela',
      name: 'native',
    })
    expect(velaSession.driver).toBe('vela')

    // Legacy rows in existing vela.db open cleanly for read/list/branchInfo, and fail loudly on turn execution.
    const db = openDatabase({ path: join(dir, 'vela.db') })
    try {
      const now = new Date().toISOString()
      db.run(
        `INSERT INTO sessions (id, kind, driver, external_session_id, name, archived, state, created_at, updated_at)
         VALUES ('legacy-codex', 'chat', 'codex', 'thr_legacy', 'Legacy Codex', 0, 'idle', ?, ?)`,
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
    } finally {
      db.close()
    }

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
      'No AgentDriver registered for "codex"',
    )
  } finally {
    await rt.dispose()
    rmSync(dir, { recursive: true, force: true })
  }
})
