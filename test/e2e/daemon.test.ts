import { afterEach, expect, setDefaultTimeout, test } from 'bun:test'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { connectRuntime } from '@glows777/vela'
import { createFauxModel, fauxText, fauxToolCall } from '@glows777/vela/testing'
import {
  resolveDaemonPaths,
  startDaemonServer,
  stopDaemon,
} from '../../packages/vela/src/daemon/index.ts'
import {
  INITIAL_SCHEMA_SQL,
  SCHEMA_VERSION,
} from '../../packages/vela/src/db/schema.ts'
import { openDatabase } from '../../packages/vela/src/db/sqlite.ts'
import { canonicalLocalPath } from '../../packages/vela/src/db/trust.ts'
import { startTui, stopTuis } from '../support/terminal.ts'

setDefaultTimeout(30_000)

const ROOT = resolve(import.meta.dir, '../..')
const ENTRY = join(ROOT, 'packages/vela/src/cli/main.ts')

const cleanupDirs: string[] = []
const trackedAgentDirs = new Set<string>()

function makeShortDir(prefix = 'vd-e2e-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  cleanupDirs.push(dir)
  return dir
}

async function runCli(
  args: string[],
  options: {
    cwd?: string
    agentDir: string
    env?: Record<string, string>
  },
): Promise<{ code: number; stdout: string; stderr: string }> {
  trackedAgentDirs.add(options.agentDir)
  const proc = Bun.spawn(['bun', ENTRY, ...args], {
    cwd: options.cwd ?? ROOT,
    env: {
      PATH: process.env.PATH ?? '',
      HOME: options.agentDir,
      VELA_DIR: options.agentDir,
      ...(!options.env?.HOME ? { VELA_TEST_ROOT: options.agentDir } : {}),
      ...options.env,
    },
    stdout: 'pipe',
    stderr: 'pipe',
    stdin: 'ignore',
  })
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ])
  return { code, stdout, stderr }
}

afterEach(async () => {
  const dirs = [...trackedAgentDirs]
  trackedAgentDirs.clear()
  await Promise.all(dirs.map((agentDir) => stopDaemon({ agentDir })))
  for (const dir of cleanupDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('vela daemon start / status / stop manages a single resident daemon PID', async () => {
  const agentDir = makeShortDir('vd-ctrl-')

  const initial = await runCli(['daemon', 'status'], { agentDir })
  expect(initial.code).toBe(0)
  expect(initial.stdout).toContain('Vela daemon stopped')

  const started = await runCli(['daemon', 'start'], { agentDir })
  expect(started.code).toBe(0)
  expect(backups(agentDir)).toEqual([])
  const pidMatch = started.stdout.match(/pid (\d+)/)
  expect(pidMatch).not.toBeNull()
  const pid = Number(pidMatch![1])

  const status = await runCli(['daemon', 'status'], { agentDir })
  expect(status.code).toBe(0)
  expect(status.stdout).toContain(`pid ${pid}`)

  // Second start is idempotent and keeps the same resident daemon PID
  const startedAgain = await runCli(['daemon', 'start'], { agentDir })
  expect(startedAgain.code).toBe(0)
  expect(startedAgain.stdout).toContain(`pid ${pid}`)

  const stopped = await runCli(['daemon', 'stop'], { agentDir })
  expect(stopped.code).toBe(0)
  expect(stopped.stdout).toContain('Vela daemon stopped')

  const after = await runCli(['daemon', 'status'], { agentDir })
  expect(after.code).toBe(0)
  expect(after.stdout).toContain('Vela daemon stopped')
})

test.skipIf(process.platform === 'win32')(
  'daemon status reports an unreachable custom owner without following its PID file',
  async () => {
    const agentDir = makeShortDir('vd-status-')
    const paths = resolveDaemonPaths(agentDir)
    const socketPath = join(agentDir, 'custom.sock')
    const env = { VELA_DAEMON_SOCKET: socketPath }
    const daemon = await startDaemonServer({
      agentDir,
      socketPath,
      hostEnv: {},
      enableLark: false,
      registerSignalHandlers: false,
    })
    try {
      for (const override of [undefined, join(agentDir, 'wrong.sock')]) {
        const status = await runCli(['daemon', 'status'], {
          agentDir,
          env: override ? { VELA_DAEMON_SOCKET: override } : {},
        })
        expect(status.code).toBe(1)
        expect(status.stdout).toBe('')
        expect(status.stderr).toContain(paths.agentDir)
        expect(status.stderr).toContain(override ?? paths.socketPath)
        expect(status.stderr).toContain('VELA_DAEMON_SOCKET')
        expect(status.stderr).toContain(`pid ${daemon.hello.pid}`)
        expect(status.stderr).not.toContain('at getDaemonStatus')
      }
      const restored = await runCli(['daemon', 'status'], { agentDir, env })
      expect(restored.code).toBe(0)
      expect(restored.stdout).toContain(`pid ${daemon.hello.pid}`)
      expect(restored.stdout).toContain(socketPath)
      expect(JSON.parse(readFileSync(paths.pidPath, 'utf8'))).toEqual(
        daemon.hello,
      )
    } finally {
      await daemon.close()
    }
    const cold = await runCli(['daemon', 'status'], { agentDir, env })
    expect(cold.code).toBe(0)
    expect(cold.stdout).toContain(`Vela daemon stopped (socket ${socketPath})`)
  },
)

test('saving terminal thinking visibility preserves the prompt snapshot of another daemon session', async () => {
  const agentDir = makeShortDir('vd-pref-')
  const cwd = makeShortDir('vd-project-')
  const displayCwd = makeShortDir('vd-display-')
  const instructions = join(cwd, 'AGENTS.md')
  writeFileSync(instructions, 'PINNED_INSTRUCTIONS')
  const model = createFauxModel({
    responses: [fauxText('First'), fauxText('Second'), fauxText('Fresh')],
  })
  const daemon = await startDaemonServer({
    agentDir,
    hostEnv: {},
    defaultModel: model,
    registerSignalHandlers: false,
    enableLark: false,
  })
  const client = await connectRuntime({ agentDir, autoStart: false })
  try {
    await client.trust.approve(cwd, true)
    const location = { environment: 'local', cwd }
    const talk = async (id: string, text: string) => {
      await client.prompt(id, { text })
      await client.waitForIdle(id)
    }
    await client.sessions.create({ id: 'pinned', location })
    await talk('pinned', 'Pin the project resources')
    const pinnedMessages = await client.sessions.messages({
      sessionId: 'pinned',
    })
    const firstUserMsg = pinnedMessages.messages.find(
      (m) => m.role === 'user' && m.text.includes('Pin the project resources'),
    )
    expect(firstUserMsg).toBeDefined()
    const window = await client.sessions.messages({
      sessionId: 'pinned',
      aroundMessageId: firstUserMsg!.id,
      limit: 1,
    })
    expect(window.messages.map((m) => m.id)).toEqual([firstUserMsg!.id])
    expect(model.calls[0]!.system).toContain('PINNED_INSTRUCTIONS')
    writeFileSync(instructions, 'UPDATED_INSTRUCTIONS')

    const tui = await startTui(client, { cwd: displayCwd })
    await tui.started
    tui.terminal.press('\x14')
    await tui.until('Thinking blocks hidden')
    await tui.mode.shutdown()
    // daemon status waits for any filesystem-triggered config reload.
    const status = await runCli(['daemon', 'status'], { agentDir })
    expect(status.stdout).toContain(`pid ${daemon.hello.pid}`)

    await talk('pinned', 'Continue the prepared session')
    expect(model.calls[1]!.system).toBe(model.calls[0]!.system)
    expect(JSON.stringify(model.calls[1]!.tools)).toBe(
      JSON.stringify(model.calls[0]!.tools),
    )
    await client.sessions.create({ id: 'fresh', location })
    await talk('fresh', 'Read project resources for a new session')
    expect(model.calls[2]!.system).toContain('UPDATED_INSTRUCTIONS')
  } finally {
    await stopTuis()
    await client.dispose()
    await daemon.close()
  }
})

test('vela daemon start with an unmigrated v0.8 settings.json prints the upgrade hint without a stack trace', async () => {
  const agentDir = makeShortDir('vd-legacy-')
  writeFileSync(join(agentDir, 'settings.json'), '{"defaultModel":"x/y"}')

  const started = await runCli(['daemon', 'start'], { agentDir })
  expect(started.code).toBe(1)
  expect(started.stderr).toContain('docs/upgrading.md')
  expect(started.stderr).not.toContain('at ensureDaemonRunning')
  expect(started.stderr).not.toMatch(/^Bun v/m)
})

test('vela daemon start identifies the incompatible CLI and database without stale startup errors', async () => {
  const agentDir = makeShortDir()
  const path = join(agentDir, 'vela.db')
  const db = new DatabaseSync(path)
  db.exec(`PRAGMA user_version = ${SCHEMA_VERSION + 1}`)
  db.close()
  writeFileSync(join(agentDir, 'daemon.log'), '[daemon] stale config error\n')

  const started = await runCli(['daemon', 'start'], { agentDir })
  expect(started.code).toBe(1)
  expect(started.stderr).toContain(path)
  expect(started.stderr).toContain(`schema version ${SCHEMA_VERSION + 1}`)
  expect(started.stderr).toContain(`supported version ${SCHEMA_VERSION}`)
  expect(started.stderr).toContain(ENTRY)
  expect(started.stderr).toContain('npm install')
  expect(started.stderr).toContain('pre-upgrade backup')
  expect(started.stderr).not.toContain('stale config error')
  expect(started.stderr).not.toContain('exited with code')
  expect(backups(agentDir)).toEqual([])
})

function seedReleaseDatabase(path: string): DatabaseSync {
  const db = new DatabaseSync(path)
  db.exec('PRAGMA journal_mode = WAL')
  db.exec(INITIAL_SCHEMA_SQL)
  db.exec('PRAGMA user_version = 1')
  db.exec('PRAGMA wal_autocheckpoint = 0')
  db.exec('PRAGMA wal_checkpoint(TRUNCATE)')
  db.exec("INSERT INTO trusted_paths VALUES ('/saved', 1, 'before')")
  return db
}

function backups(agentDir: string): string[] {
  return readdirSync(agentDir).filter((file) => file.startsWith('vela.db.bak-'))
}

test('source startup isolates the release database and refuses explicit migration', async () => {
  const home = makeShortDir()
  const agentDir = join(home, '.vela')
  mkdirSync(agentDir)
  const path = join(agentDir, 'vela.db')
  const db = seedReleaseDatabase(path)
  try {
    const started = await runCli(['daemon', 'start'], {
      agentDir,
      env: { HOME: home, VELA_DIR: '' },
    })
    expect(started.code, started.stderr).toBe(0)
    const dev = join(
      home,
      '.vela-dev',
      readdirSync(join(home, '.vela-dev'))[0]!,
    )
    trackedAgentDirs.add(dev)
    expect(existsSync(join(dev, 'vela.db'))).toBe(true)
    const refused = await runCli(['daemon', 'start'], {
      agentDir,
      env: { HOME: home },
    })
    expect(refused.code).toBe(1)
    expect(refused.stderr).toContain('Vela Dev')
    expect(refused.stderr).toContain(canonicalLocalPath(agentDir))
    expect(refused.stderr).toContain('VELA_DIR')
    expect(db.prepare('PRAGMA user_version').get()?.user_version).toBe(1)
    expect(backups(agentDir)).toEqual([])
  } finally {
    db.close()
  }
})

test('vela daemon start backs up the pre-migration schema and committed WAL data once', async () => {
  const agentDir = makeShortDir()
  const db = seedReleaseDatabase(join(agentDir, 'vela.db'))
  try {
    const started = await runCli(['daemon', 'start'], { agentDir })
    expect(started.code).toBe(0)
    expect(db.prepare('PRAGMA user_version').get()?.user_version).toBe(
      SCHEMA_VERSION,
    )
    const files = backups(agentDir)
    expect(files).toHaveLength(1)
    expect(
      readdirSync(agentDir).filter((name) => name.startsWith('.vela-bak-')),
    ).toEqual([])
    const backupPath = join(agentDir, files[0]!)
    expect(statSync(backupPath).mode & 0o777).toBe(0o600)
    const recovered = new DatabaseSync(backupPath, { readOnly: true })
    try {
      expect(
        recovered.prepare('PRAGMA integrity_check').get()?.integrity_check,
      ).toBe('ok')
      expect(recovered.prepare('PRAGMA user_version').get()?.user_version).toBe(
        1,
      )
      expect(
        recovered.prepare('SELECT path FROM trusted_paths').get()?.path,
      ).toBe('/saved')
    } finally {
      recovered.close()
    }
    expect((await runCli(['daemon', 'stop'], { agentDir })).code).toBe(0)
    expect((await runCli(['daemon', 'start'], { agentDir })).code).toBe(0)
    expect(backups(agentDir)).toEqual(files)
  } finally {
    db.close()
  }
})

test('retired commands `vela serve` and `--mode rpc` exit with code 2 and migration guidance', async () => {
  const agentDir = makeShortDir('vd-ret-')

  const serveRes = await runCli(['serve'], { agentDir })
  expect(serveRes.code).toBe(2)
  expect(serveRes.stderr).toContain('vela daemon start')
  expect(serveRes.stderr).toContain('connectRuntime()')

  const rpcRes = await runCli(['--mode', 'rpc', 'hello'], { agentDir })
  expect(rpcRes.code).toBe(2)
  expect(rpcRes.stderr).toContain('connectRuntime()')
  expect(rpcRes.stderr).toContain('--mode json')

  expect(existsSync(join(agentDir, 'daemon.pid'))).toBe(false)
})

test('CLI -p and --mode json reuse resident daemon PID and isolate per-session env & --no-session', async () => {
  const agentDir = makeShortDir('vd-share-')
  const workDir = makeShortDir('vd-work-')
  const scenarioPath = join(workDir, 'reply.json')
  const recordPath = join(workDir, 'rec.json')
  writeFileSync(
    scenarioPath,
    JSON.stringify({
      responses: [{ text: 'from faux one' }, { text: 'from faux two' }],
    }),
  )

  const daemonStart = await runCli(['daemon', 'start'], { agentDir })
  expect(daemonStart.code).toBe(0)
  const daemonPid = Number(daemonStart.stdout.match(/pid (\d+)/)![1])

  // 1. -p with transient VELA_MODEL + VELA_RECORD
  const pRes = await runCli(['-p', 'first prompt'], {
    cwd: workDir,
    agentDir,
    env: {
      VELA_MODEL: `faux:${scenarioPath}`,
      VELA_RECORD: recordPath,
    },
  })
  expect(pRes.code).toBe(0)
  expect(pRes.stdout.trim()).toBe('from faux one')
  expect(existsSync(recordPath)).toBe(true)

  // 2. --mode json emits v0.9 RuntimeEvent NDJSON and reuses the same daemon PID
  const jRes = await runCli(['--mode', 'json', 'second prompt'], {
    cwd: workDir,
    agentDir,
    env: { VELA_MODEL: `faux:${scenarioPath}` },
  })
  expect(jRes.code).toBe(0)
  const events = jRes.stdout
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line) as { type: string; status?: string })
  expect(events[0]?.type).toBe('session')
  expect(events.some((e) => e.type === 'run_started')).toBe(true)
  expect(events.some((e) => e.type === 'message_committed')).toBe(true)
  expect(
    events.some((e) => e.type === 'run_finished' && e.status === 'completed'),
  ).toBe(true)

  const statusAfter = await runCli(['daemon', 'status'], { agentDir })
  expect(statusAfter.stdout).toContain(`pid ${daemonPid}`)

  // 3. Transient env did not leak onto daemon defaults or config.json/auth.json
  expect(existsSync(join(agentDir, 'config.json'))).toBe(false)
  expect(existsSync(join(agentDir, 'auth.json'))).toBe(false)
  const noModelRes = await runCli(['-p', 'should fail without model'], {
    cwd: workDir,
    agentDir,
    env: { VELA_MODEL: '' },
  })
  expect(noModelRes.code).toBe(1)

  // 4. --no-session does not start a daemon or write vela.db
  const isolatedAgentDir = makeShortDir('vd-eph-')
  const ephRes = await runCli(['--no-session', '-p', 'ephemeral check'], {
    cwd: workDir,
    agentDir: isolatedAgentDir,
    env: { VELA_MODEL: `faux:${scenarioPath}` },
  })
  expect(ephRes.code).toBe(0)
  expect(ephRes.stdout.trim()).toBe('from faux one')
  expect(existsSync(join(isolatedAgentDir, 'vela.db'))).toBe(false)
  expect(existsSync(join(isolatedAgentDir, 'daemon.pid'))).toBe(false)
})

test('-c continues the latest non-channel session matching canonical cwd', async () => {
  const agentDir = makeShortDir('vd-cont-')
  const dirA = makeShortDir('vd-cwd-a-')
  const dirB = makeShortDir('vd-cwd-b-')
  const scenarioPath = join(dirA, 's.json')
  writeFileSync(
    scenarioPath,
    JSON.stringify({
      responses: [
        { text: 'answer A' },
        { text: 'answer B' },
        { text: 'continued A' },
      ],
    }),
  )

  const rA = await runCli(['--session', 'sess-a', '-p', 'in A'], {
    cwd: dirA,
    agentDir,
    env: { VELA_MODEL: `faux:${scenarioPath}` },
  })
  expect(rA.code).toBe(0)

  const rB = await runCli(['--session', 'sess-b', '-p', 'in B'], {
    cwd: dirB,
    agentDir,
    env: { VELA_MODEL: `faux:${scenarioPath}` },
  })
  expect(rB.code).toBe(0)

  // Insert a newer channel session in dirA that `-c` must exclude
  const db = openDatabase({ path: join(agentDir, 'vela.db') })
  try {
    const now = new Date(Date.now() + 60_000).toISOString()
    db.run(
      `INSERT INTO sessions (id, project_id, kind, driver, name, archived, location_json, discovered_tools_json, state, followup_streak, created_at, updated_at)
       VALUES (?, NULL, 'chat', 'vela', NULL, 0, ?, '[]', 'idle', 0, ?, ?)`,
      'channel-newer',
      JSON.stringify({ environment: 'local', cwd: canonicalLocalPath(dirA) }),
      now,
      now,
    )
    db.run(
      `INSERT INTO channel_bindings (id, channel, external_id, thread_id, kind, project_id, session_id, enabled, created_at, updated_at)
       VALUES ('b1', 'lark', 'chat-1', NULL, 'direct', NULL, 'channel-newer', 1, ?, ?)`,
      now,
      now,
    )
  } finally {
    db.close()
  }

  const contA = await runCli(['-c', '--mode', 'json', 'follow up A'], {
    cwd: dirA,
    agentDir,
    env: { VELA_MODEL: `faux:${scenarioPath}` },
  })
  expect(contA.code).toBe(0)
  const sessionHeader = JSON.parse(contA.stdout.trim().split('\n')[0]!) as {
    type: string
    id: string
  }
  expect(sessionHeader.type).toBe('session')
  expect(sessionHeader.id).toBe('sess-a')
  expect(readFileSync(scenarioPath, 'utf8')).toContain('answer A')
})

test.skipIf(process.platform === 'win32')(
  'CLI and SDK reuse a compatible daemon on the legacy socket while its background job finishes',
  async () => {
    const dir = makeShortDir('vd-skew-')
    const agentDir = canonicalLocalPath(dir)
    const cwd = makeShortDir('vd-job-')
    const daemon = await startDaemonServer({
      agentDir,
      socketPath: join(agentDir, 'vela.sock'),
      appVersion: '0.12.1',
      hostEnv: { PATH: process.env.PATH, HOME: dir },
      enableLark: false,
      registerSignalHandlers: false,
      defaultModel: createFauxModel({
        responses: [
          fauxToolCall('bash', {
            command:
              'echo $$ > job.pid.tmp && mv job.pid.tmp job.pid; while [ ! -f release ]; do sleep 0.05; done; echo "finished $$" > job.out',
            run_in_background: true,
          }),
          fauxText('Started'),
          fauxText('Delivered'),
        ],
      }),
    })
    try {
      const { runtime } = daemon
      const { id } = await runtime.sessions.create({
        location: { environment: 'local', cwd },
      })
      await runtime.sessions.configure(id, {
        extensions: ['builtin:background'],
      })
      await runtime.prompt(id, { text: 'Start job' })
      await runtime.waitForIdle(id)
      const pidPath = join(cwd, 'job.pid')
      const deadline = Date.now() + 5000
      while (!existsSync(pidPath) && Date.now() < deadline) await Bun.sleep(10)
      const pid = Number(readFileSync(pidPath, 'utf8'))
      expect(pid).toBeGreaterThan(0)
      const started = await runCli(['daemon', 'start'], { agentDir })
      expect(started.stdout).toContain(daemon.socketPath)
      const response = await runCli(['-p', 'Another session'], {
        agentDir,
        cwd,
        env: { VELA_MODEL: 'mock' },
      })
      expect(response.code).toBe(0)
      const client = await connectRuntime({ agentDir })
      try {
        expect((await client.sessions.status(id)).runningJobs).toBe(1)
        expect(JSON.parse(readFileSync(daemon.pidPath, 'utf8'))).toEqual(
          daemon.hello,
        )
        process.kill(pid, 0)
        writeFileSync(join(cwd, 'release'), '')
        const done = Date.now() + 5000
        while (
          (await client.sessions.status(id)).runningJobs &&
          Date.now() < done
        )
          await Bun.sleep(10)
        expect(readFileSync(join(cwd, 'job.out'), 'utf8').trim()).toBe(
          `finished ${pid}`,
        )
      } finally {
        await client.dispose()
      }
    } finally {
      await daemon.close()
    }
  },
)
