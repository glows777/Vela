import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
} from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { resolveDaemonPaths } from '../../packages/vela/src/daemon/paths.ts'
import {
  isPidAlive,
  probeDaemonHello,
  rpcOnce,
} from '../../packages/vela/src/daemon/probe.ts'
import { assertUpdateAllowed } from '../../packages/vela/src/daemon/update-fence.ts'
import {
  cancelUpdate,
  readUpdate,
  runUpdate,
  type UpdatePlan,
  type UpdateService,
} from '../../packages/vela/src/updates/coordinator.ts'
import { fakeLark, larkEvent } from './lark.ts'

export const entry = import.meta.path
const root = homedir()
const installationId = join(root, 'install')
const a = join(root, 'a')
const b = join(root, 'b')
const off = join(root, 'off')
const socket = (dir: string) => resolveDaemonPaths(dir).socketPath
const env = (dir: string) => ({
  HOME: root,
  PATH: process.env.PATH,
  VELA_DIR: dir,
})
const rpc = (dir: string, method: string, params: unknown = {}) =>
  rpcOnce(socket(dir), method, params, 5000)
const status = () => readUpdate(installationId)!
const children: Bun.Subprocess[] = []
const executable = process.execPath

async function until(fn: () => unknown, what: string) {
  const deadline = Date.now() + 15000
  while (!(await fn())) {
    if (Date.now() > deadline)
      throw Error(`Timed out waiting for ${what} (${JSON.stringify(status())})`)
    await Bun.sleep(25)
  }
}

async function daemon(
  dir: string,
  version: string,
  job: boolean,
  broken: boolean,
) {
  const { startDaemonServer } = await import(
    '../../packages/vela/src/daemon/server.ts'
  )
  const { createFauxModel, fauxText, fauxToolCall } = await import(
    '../../packages/vela/src/testing/core/index.ts'
  )
  const fake = fakeLark()
  if (broken)
    fake.transport.start = async () => {
      throw Error('Disconnected test transport')
    }
  const model = createFauxModel({
    responses: [
      ...(job
        ? [
            fauxToolCall('bash', {
              command:
                'while test ! -f proceed; do sleep 0.1; done; echo finished > done',
              run_in_background: true,
              timeout: 30,
            }),
          ]
        : []),
      ...Array.from({ length: 8 }, () => () => {
        appendFileSync(join(dir, 'calls'), `${version}\n`)
        return fauxText('done')
      }),
    ],
  })
  const server = await startDaemonServer({
    agentDir: dir,
    appVersion: version,
    defaultModel: model,
    enableWebhooks: false,
    larkTransport: fake.transport,
    onClosed: () => process.exit(0),
  })
  if (!(await server.runtime.sessions.get('test'))) {
    const location = { environment: 'local', cwd: dir }
    await server.runtime.trust.approve(dir, true)
    await server.runtime.sessions.create({ id: 'test', location })
  }
  if (job)
    await server.runtime.sessions.configure('test', {
      extensions: ['builtin:background'],
    })
  process.on('SIGUSR2', () => fake.deliver(larkEvent({ message_id: 'late' })))
  writeFileSync(join(dir, `ready-${process.pid}`), '')
}

function child(dir: string, version: string, token = '', mode = '') {
  const proc = Bun.spawn([executable, entry, 'daemon', dir, version, mode], {
    env: { ...env(dir), VELA_UPDATE_TOKEN: token },
    stderr: 'pipe',
    stdout: 'ignore',
  })
  children.push(proc)
  return proc
}

async function start(dir: string, version = '1', token = '', mode = '') {
  const proc = child(dir, version, token, mode)
  await until(
    () => proc.exitCode !== null || existsSync(join(dir, `ready-${proc.pid}`)),
    `startup at ${dir}`,
  )
  if (proc.exitCode !== null)
    throw Error(await new Response(proc.stderr).text())
  return proc
}

function query(dir: string, sql: string) {
  const db = new DatabaseSync(join(dir, 'vela.db'), {
    readOnly: !sql.includes('user_version'),
  })
  try {
    return db.prepare(sql).get()?.n
  } finally {
    db.close()
  }
}

function plan(dirs: string[]): UpdatePlan {
  return {
    installationId,
    fromVersion: '1',
    targetVersion: '2',
    candidateId: 'pinned',
    pollMs: 50,
    waitMs: 20000,
    readyMs: 5000,
    verify: async () => {
      assert.equal(readFileSync(installationId, 'utf8'), '1')
    },
    installedVersion: async () => readFileSync(installationId, 'utf8'),
    async inventory() {
      const services: UpdateService[] = []
      for (const agentDir of dirs) {
        const socketPath = socket(agentDir)
        const hello = await probeDaemonHello(socketPath, 1000)
        services.push({
          agentDir,
          socketPath,
          installationId,
          manager: 'vela',
          running: !!hello,
          hello,
        })
      }
      return services
    },
    async install() {
      appendFileSync(join(root, 'installs'), 'x')
      writeFileSync(installationId, '2')
    },
    async restart(s, token, version) {
      await start(s.agentDir, version, token)
    },
  }
}

const prompt = (dir: string, key: string) =>
  rpc(dir, 'runtime.prompt', {
    sessionId: 'test',
    input: { text: key, dedupeKey: key },
  })
async function busy() {
  const first = await start(a)
  const second = await start(b, '1', '', 'job')
  await prompt(b, 'background')
  await rpc(b, 'runtime.waitForIdle')
  assert.equal(
    query(b, "SELECT count(*) n FROM background_jobs WHERE status='running'"),
    1,
  )
  const p = plan([a, b, off])
  const timeout = await runUpdate({ ...p, waitMs: 0 })
  assert.match(timeout.message, /background job/)
  assert.ok(isPidAlive(second.pid))
  const pending = runUpdate(p)
  await until(() => status()?.message.includes('background job'), 'busy')
  const duplicate = await runUpdate(p)
  assert.equal(duplicate.id, status().id)
  assert.equal(cancelUpdate(installationId, timeout.id), false)
  assert.equal(cancelUpdate(installationId, duplicate.id), true)
  assert.equal((await pending).phase, 'cancelled')
  assert.ok(isPidAlive(first.pid) && isPidAlive(second.pid))
  await prompt(a, 'accepted')
  await rpc(a, 'runtime.waitForIdle')
  let inventories = 0
  const update = runUpdate({
    ...p,
    async inventory() {
      const current = await p.inventory()
      if (++inventories === 2) {
        await assert.rejects(prompt(a, 'rejected'), /switching versions/)
        process.kill(first.pid, 'SIGUSR2')
        await until(
          () =>
            query(
              a,
              "SELECT count(*) n FROM inbox_events WHERE source='channel' AND status='pending'",
            ) === 1,
          'late input',
        )
      }
      return current
    },
    async install() {
      assert.ok(!isPidAlive(first.pid) && !isPidAlive(second.pid))
      assert.throws(
        () => assertUpdateAllowed(join(root, 'new'), installationId),
        /in progress/,
      )
      for (const dir of [a, off]) {
        const competing = child(dir, '1', 'wrong')
        assert.notEqual(await competing.exited, 0)
        assert.match(
          await new Response(competing.stderr).text(),
          /update in progress/,
        )
      }
      await p.install()
    },
  })
  await until(
    () =>
      status().phase === 'waiting' &&
      status().message.includes('background job'),
    'second wait',
  )
  writeFileSync(join(b, 'proceed'), '')
  const outcome = await update
  assert.equal(outcome.phase, 'completed', outcome.message)
  assert.deepEqual(outcome.running, [a, b])
  assert.equal(readFileSync(join(b, 'done'), 'utf8').trim(), 'finished')
  assert.equal(await probeDaemonHello(socket(off)), undefined)
  await rpc(a, 'runtime.waitForIdle')
  assert.equal(
    query(
      a,
      "SELECT count(*) n FROM inbox_events WHERE status='done' AND source IN ('user','channel')",
    ),
    2,
  )
  assert.equal(
    query(a, "SELECT count(*) n FROM runs WHERE status='completed'"),
    2,
  )
  assert.equal(
    query(a, "SELECT count(*) n FROM inbox_events WHERE dedupe_key='rejected'"),
    0,
  )
  assert.equal(readFileSync(join(a, 'calls'), 'utf8'), '1\n2\n')
  assert.equal(readFileSync(join(root, 'installs'), 'utf8'), 'x')
}

async function drafts() {
  const first = await start(a, '1', '', 'job')
  await prompt(a, 'background')
  await rpc(a, 'runtime.waitForIdle')
  let dirty = false
  const updating = runUpdate({
    ...plan([a]),
    async beforeStop() {
      assert.equal(status().phase, 'waiting')
      if (dirty) throw Error('Finish editing before restarting.')
    },
  })
  await until(
    () => status()?.message.includes('background job'),
    'waiting for idle',
  )
  dirty = true
  writeFileSync(join(a, 'proceed'), '')
  const result = await updating
  assert.equal(result.phase, 'failed')
  assert.match(result.message, /Finish editing/)
  assert.equal((await probeDaemonHello(socket(a)))?.pid, first.pid)
  assert.equal(existsSync(join(root, 'installs')), false)
  await prompt(a, 'after blocked snapshot')
  await rpc(a, 'runtime.waitForIdle')
}

async function partial() {
  const first = await start(a)
  const second = await start(b)
  const p = plan([a, b, off])
  let count = 0
  const result = await runUpdate({
    ...p,
    async inventory() {
      const services = await p.inventory()
      if (++count === 2) await rpc(b, 'update.release', { id: status().id })
      return services
    },
  })
  assert.equal(result.phase, 'failed')
  assert.match(result.message, /admission expired/)
  assert.equal(result.installed, '1')
  assert.deepEqual(result.running.sort(), [a, b])
  assert.ok(!isPidAlive(first.pid))
  assert.equal((await probeDaemonHello(socket(b)))?.pid, second.pid)
  assert.equal((await probeDaemonHello(socket(a)))?.appVersion, '1')
  assert.equal(existsSync(join(root, 'installs')), false)
  await prompt(a, 'after restoration')
  await prompt(b, 'retained')
  await Promise.all([a, b].map((dir) => rpc(dir, 'runtime.waitForIdle')))
}

async function recovery() {
  await start(a)
  const initiator = Bun.spawn([executable, entry, 'initiator'], {
    env: env(a),
    stderr: 'inherit',
  })
  assert.equal(await initiator.exited, 0)
  await until(() => status()?.phase === 'installing', 'detached installer')
  writeFileSync(join(root, 'exit'), '')
  await until(() => status().phase === 'interrupted', 'interruption')
  const p = plan([a])
  const recovered = await runUpdate(p)
  assert.equal(recovered.phase, 'completed', recovered.message)
  assert.deepEqual(recovered.running, [a])
  assert.equal((await probeDaemonHello(socket(a)))?.appVersion, '2')
  assert.equal(readFileSync(join(root, 'installs'), 'utf8'), 'x')
}

async function failure(mode: string) {
  await start(a)
  if (mode === 'multi-rollback') await start(b)
  const p = plan(mode === 'multi-rollback' ? [a, b] : [a])
  const committed: string[] = []
  const spawned: number[] = []
  let rogue: Bun.Subprocess | undefined
  const result = await runUpdate({
    ...p,
    readyMs: 1500,
    async restart(s, token, version) {
      if (version === '1') return p.restart(s, token, version)
      if (mode === 'offline' || mode === 'uncommitted') {
        spawned.push((await start(s.agentDir, version, token, 'broken')).pid)
        return
      }
      if (mode === 'multi-rollback') {
        const proc = await start(
          s.agentDir,
          version,
          token,
          s.agentDir === b ? 'broken' : '',
        )
        spawned.push(proc.pid)
        return
      }
      if (mode === 'newer-live') {
        spawned.push((await start(s.agentDir, version, token, 'broken')).pid)
        const db = new DatabaseSync(join(a, 'vela.db'))
        db.exec('PRAGMA user_version=999')
        db.close()
        return
      }
      if (mode === 'unverified-owner') {
        rogue = Bun.spawn([executable, '-e', 'setInterval(() => {}, 10000)'], {
          stdin: 'ignore',
          stdout: 'ignore',
          stderr: 'ignore',
        })
        children.push(rogue)
        writeFileSync(
          join(a, 'daemon.owner'),
          JSON.stringify({ pid: rogue.pid, instanceId: 'unrelated-owner' }),
        )
        throw Error('Replacement launch failed')
      }
      if (mode === 'newer') {
        const db = new DatabaseSync(join(a, 'vela.db'))
        db.exec('PRAGMA user_version=999')
        db.close()
      }
      throw Error('Replacement launch failed')
    },
    async commit(_services, version) {
      committed.push(version)
    },
    ...(mode === 'uncommitted'
      ? {}
      : {
          async rollback() {
            writeFileSync(installationId, '1')
          },
        }),
  })
  assert.equal(result.phase, 'failed')
  assert.ok(!committed.includes('2'), `unexpected commit of 2: ${committed}`)
  for (const pid of spawned) {
    assert.equal(isPidAlive(pid), false, `replacement pid ${pid} still alive`)
  }
  if (mode === 'rollback' || mode === 'offline' || mode === 'multi-rollback') {
    if (mode === 'offline' || mode === 'multi-rollback')
      assert.match(result.message, /not connected/)
    assert.match(result.message, /restored/)
    assert.equal(result.intervention, undefined)
    assert.equal(result.installed, '1')
    assert.deepEqual(committed, ['1'])
    assert.equal((await probeDaemonHello(socket(a)))?.appVersion, '1')
    if (mode === 'multi-rollback')
      assert.equal((await probeDaemonHello(socket(b)))?.appVersion, '1')
  } else if (mode === 'newer' || mode === 'newer-live') {
    assert.match(result.message, /schema version 999/)
    assert.equal(result.installed, '2')
    assert.deepEqual(result.running, [])
    assert.match(result.intervention ?? '', /vela daemon transfer --confirm/)
    assert.match(result.intervention ?? '', /database schema/i)
    assert.equal(
      query(a, 'SELECT user_version n FROM pragma_user_version'),
      999,
    )
  } else if (mode === 'uncommitted') {
    assert.match(result.message, /not connected/)
    assert.equal(result.installed, '2')
    assert.deepEqual(result.running, [])
    assert.match(result.intervention ?? '', /vela daemon transfer --confirm/)
    assert.match(result.intervention ?? '', /registration was not committed/i)
    assert.doesNotMatch(result.intervention ?? '', /database compatibility/i)
  } else if (mode === 'unverified-owner') {
    assert.ok(
      rogue && isPidAlive(rogue.pid),
      `unverified owner must not be killed (${result.message})`,
    )
    assert.equal(result.installed, '2')
    assert.match(result.message, /unverified daemon owner/i)
    assert.match(result.intervention ?? '', /vela daemon transfer --confirm/)
  }
}

async function main(mode: string) {
  assert.match(
    root,
    /^\/(private\/)?tmp\/(?:vt-[a-zA-Z0-9]{6}\/tmp\/)?v-update-[a-zA-Z0-9]{6}$/,
  )
  if (mode === 'daemon')
    return daemon(
      process.argv[3]!,
      process.argv[4]!,
      process.argv[5] === 'job',
      process.argv[5] === 'broken',
    )
  if (mode === 'initiator') {
    spawn(executable, [entry, 'helper'], {
      env: env(a),
      detached: true,
      stdio: 'ignore',
    }).unref()
    return
  }
  if (mode === 'helper') {
    const p = plan([a])
    await runUpdate({
      ...p,
      async install() {
        await until(() => existsSync(join(root, 'exit')), 'initiator exit')
        await p.install()
        process.exit(33)
      },
    })
    return
  }
  for (const dir of [a, b, off]) {
    mkdirSync(dir)
    writeFileSync(
      join(dir, 'config.json'),
      JSON.stringify({
        lark: { appId: 'fake', owners: ['ou_alice'], chats: ['oc_group'] },
      }),
    )
  }
  writeFileSync(installationId, '1')
  try {
    if (mode === 'busy') await busy()
    else if (mode === 'drafts') await drafts()
    else if (mode === 'partial') await partial()
    else if (mode === 'recovery') await recovery()
    else await failure(mode)
  } finally {
    for (const proc of children)
      if (proc.exitCode === null) proc.kill('SIGTERM')
    await Promise.all(children.map((proc) => proc.exited))
  }
}
if (import.meta.main) await main(process.argv[2]!)
