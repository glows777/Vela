// Run after desktop:package. Pass a local package and an unpacked 0.12.x npm release.
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import {
  connectRuntime,
  type DaemonHello,
  getDaemonStatus,
  stopDaemon,
} from '@glows777/vela'
import { _electron, type ElectronApplication } from 'playwright'
import { DAEMON_PROTOCOL_VERSION } from '../../../packages/vela/src/daemon/protocol.ts'
import { MIGRATIONS } from '../../../packages/vela/src/db/migrations.ts'
import { VelaDatabase } from '../../../packages/vela/src/db/sqlite.ts'
import { verificationEnv } from './verification-env.ts'

assert(
  process.argv[2] && process.argv[3],
  'Pass a local Desktop app and an unpacked released npm package',
)
const root = resolve(import.meta.dir, '../../..')
const scratch = realpathSync(mkdtempSync('/tmp/v-isolation-'))
const home = join(scratch, 'home')
mkdirSync(home)
const env = {
  PATH: process.env.PATH!,
  HOME: home,
  VELA_MODEL: 'mock',
  VELA_OFFLINE: '1',
  VELA_HERDR_SOCKET: 'off',
  VELA_OPEN_ARTIFACTS: 'off',
  VELA_DESKTOP_DISABLE_NOTIFICATIONS: '1',
}
const prod = join(home, '.vela')
const apps = new Set<ElectronApplication>()
const dirs = new Set<string>([prod])
const mac = process.platform === 'darwin'
const app = realpathSync(process.argv[2])
const executablePath = join(app, mac ? 'Contents/MacOS/Vela' : 'Vela')
const cli = join(
  app,
  mac ? 'Contents/Resources' : 'resources',
  'app.asar.unpacked/.vite/build/cli.mjs',
)
const desktop = [executablePath, cli]
const source = (dir: string) => [
  process.execPath,
  join(dir, 'packages/vela/src/cli/main.ts'),
]
const dist = ['node', join(root, 'packages/vela/dist/cli/main.js')]
function run(
  cmd: string[],
  action: string,
  extra: NodeJS.ProcessEnv = {},
  failure = false,
) {
  const result = spawnSync(cmd[0]!, [...cmd.slice(1), 'daemon', action], {
    cwd: cmd === release || cmd[0] === 'node' ? root : scratch,
    env: {
      ...env,
      ...(cmd === desktop ? { ELECTRON_RUN_AS_NODE: '1' } : {}),
      ...extra,
    },
    encoding: 'utf8',
    timeout: 30000,
  })
  if (result.error) throw result.error
  assert.equal(result.status, failure ? 1 : 0, result.stderr + result.stdout)
  return failure ? result.stderr : result.stdout
}
function read(dir: string): DaemonHello {
  return JSON.parse(readFileSync(join(dir, 'daemon.pid'), 'utf8'))
}
function directory(cmd: string[]) {
  const status = run(cmd, 'status')
  assert.match(status, /Environment: Vela Dev/)
  const dir = status.match(/Directory: (.+)/)?.[1]
  assert(dir?.startsWith(`${join(home, '.vela-dev')}/`))
  dirs.add(dir!)
  return dir!
}
async function until(check: () => boolean | Promise<boolean>) {
  const deadline = Date.now() + 20000
  while (!(await check())) {
    if (Date.now() > deadline)
      throw Error('Fixture did not reach expected state')
    await Bun.sleep(100)
  }
}
async function job(dir: string, connect = connectRuntime) {
  const cwd = mkdtempSync(join(scratch, 'job-'))
  const scenario = join(cwd, 'job.json')
  writeFileSync(
    scenario,
    JSON.stringify({
      responses: [
        {
          toolCalls: [
            {
              name: 'bash',
              input: {
                command:
                  'echo $$ > started; while [ ! -f release ]; do sleep 0.1; done; echo $$ > done',
                run_in_background: true,
              },
            },
          ],
        },
        { text: 'Started' },
        { text: 'Delivered' },
      ],
    }),
  )
  const client = await connect({
    agentDir: dir,
    hostEnv: {},
    autoStart: false,
  })
  try {
    const { id } = await client.sessions.create({
      location: { environment: 'local', cwd },
    })
    await client.sessions.configure(id, {
      model: `faux:${scenario}`,
      cwd,
      extensions: ['builtin:background'],
    })
    await client.prompt(id, { text: 'Start' })
    await client.waitForIdle(id)
    await until(() => existsSync(join(cwd, 'started')))
    assert.equal((await client.sessions.status(id)).runningJobs, 1)
    return async () => {
      writeFileSync(join(cwd, 'release'), '')
      await until(async () => !(await client.sessions.status(id)).runningJobs)
      assert.equal(
        readFileSync(join(cwd, 'done'), 'utf8'),
        readFileSync(join(cwd, 'started'), 'utf8'),
      )
      await client.waitForIdle(id)
      await client.dispose()
    }
  } catch (error) {
    await client.dispose()
    throw error
  }
}
async function launch(dir: string, test?: string) {
  const profile = join(dir, 'electron')
  const instance = await _electron.launch({
    executablePath,
    args: [`--user-data-dir=${profile}`],
    env: {
      ...env,
      ...(test
        ? { ...verificationEnv(test), HOME: join(test, 'home'), VELA_DIR: dir }
        : {}),
    },
    timeout: 30000,
  })
  apps.add(instance)
  const page = await instance.firstWindow({ timeout: 30000 })
  await page.waitForLoadState('networkidle', { timeout: 30000 })
  assert.equal(
    await page.evaluate(async () => (await window.vela.settings()).folder),
    dir,
  )
  assert.deepEqual(
    await instance.evaluate(({ app }) => [
      app.getName(),
      app.getPath('userData'),
      process.env.VELA_DIR,
    ]),
    [test ? 'Vela Test' : 'Vela Dev', profile, dir],
  )
  const state = await page.evaluate(() => window.vela.update('status'))
  assert(state.disabled && !state.automatic)
  return instance
}
async function close(instance: ElectronApplication) {
  const child = instance.process()
  const timeout = setTimeout(() => child.kill('SIGKILL'), 15000)
  try {
    await instance.close()
    await until(() => child.exitCode !== null || child.signalCode !== null)
    assert.equal(
      child.exitCode,
      0,
      `Unexpected Desktop exit: ${child.signalCode}`,
    )
  } finally {
    clearTimeout(timeout)
    apps.delete(instance)
  }
}
const released = join(scratch, 'released')
const release = ['node', join(released, 'dist/cli/main.js')]
try {
  const pkg = realpathSync(process.argv[3])
  cpSync(join(pkg, 'dist'), join(released, 'dist'), { recursive: true })
  cpSync(join(pkg, 'package.json'), join(released, 'package.json'))
  symlinkSync(
    join(root, 'packages/vela/node_modules'),
    join(released, 'node_modules'),
  )
  run(release, 'start')
  const installed = join(scratch, 'installed')
  cpSync(join(root, 'packages/vela/dist'), join(installed, 'dist'), {
    recursive: true,
  })
  cpSync(
    join(root, 'packages/vela/package.json'),
    join(installed, 'package.json'),
  )
  symlinkSync(
    join(root, 'packages/vela/node_modules'),
    join(installed, 'node_modules'),
  )
  const current = ['node', join(installed, 'dist/cli/main.js')]
  const before = read(prod)
  console.log('Released service', before)
  const schema = (path: string) => {
    const db = new DatabaseSync(path, { readOnly: true })
    try {
      return db.prepare('PRAGMA user_version').get()?.user_version
    } finally {
      db.close()
    }
  }
  const version = schema(join(prod, 'vela.db'))
  if (before.protocolVersion === DAEMON_PROTOCOL_VERSION) {
    assert.match(run(current, 'start'), new RegExp(`pid ${before.pid}`))
  } else {
    assert.match(run(current, 'start', {}, true), /protocol version mismatch/i)
  }
  assert.deepEqual(read(prod), before)
  const custom = join(home, 'custom')
  dirs.add(custom)
  run(current, 'start', { VELA_DIR: custom })
  assert.equal(read(custom).environment, 'Vela')
  const aliasProd = join(home, 'alias-prod')
  symlinkSync(custom, aliasProd)
  assert.match(
    run(source(root), 'stop', { VELA_DIR: aliasProd }, true),
    /VELA_DIR/,
  )
  assert.match(run(desktop, 'start', { VELA_DIR: aliasProd }, true), /VELA_DIR/)
  assert.match(run(current, 'status', { VELA_DIR: custom }), /running/)
  run(current, 'stop', { VELA_DIR: custom })
  // Exercise the old service with its own SDK. Never override protocol checks.
  const releasedSdk = await import(join(released, 'dist/index.js'))
  const finish = await job(prod, releasedSdk.connectRuntime)
  if (before.protocolVersion !== DAEMON_PROTOCOL_VERSION) {
    assert.match(run(current, 'start', {}, true), /protocol version mismatch/i)
    assert.deepEqual(read(prod), before)
  }
  const dev = directory(source(root))
  assert.equal(directory(desktop), dev)
  assert.equal(directory(dist), dev)
  const alias = join(scratch, 'alias')
  symlinkSync(root, alias)
  assert.equal(directory(source(alias)), dev)
  for (const overrides of [
    { VELA_DIR: prod },
    { VELA_DAEMON_SOCKET: before.socketPath },
  ])
    assert.match(
      run(source(root), 'stop', overrides, true),
      /VELA_DIR|VELA_DAEMON_SOCKET/,
    )
  assert(!existsSync(dev))
  mkdirSync(join(home, '.vela-dev'))
  symlinkSync(prod, dev)
  assert.match(run(source(root), 'stop', {}, true), /VELA_DIR/)
  rmSync(dev)
  mkdirSync(dev)
  symlinkSync(join(prod, 'vela.db'), join(dev, 'vela.db'))
  assert.match(run(desktop, 'start', {}, true), /linked Vela state/)
  rmSync(join(dev, 'vela.db'))
  assert.deepEqual(readdirSync(dev), [])
  run(source(root), 'start')
  const first = read(dev)
  const gui = await launch(dev)
  for (const cmd of [dist, desktop, source(alias)]) run(cmd, 'start')
  assert.deepEqual(read(dev), first)
  console.log('Source first', first)
  run(source(root), 'stop')
  await until(
    () => existsSync(join(dev, 'daemon.pid')) && read(dev).pid !== first.pid,
  )
  const second = read(dev)
  for (const cmd of [source(root), dist, desktop]) run(cmd, 'start')
  assert.deepEqual(read(dev), second)
  console.log('Desktop reconnect', second)
  await close(gui)
  run(desktop, 'stop')
  const cold = await launch(dev)
  const third = read(dev)
  for (const cmd of [source(root), dist, desktop]) run(cmd, 'start')
  assert.deepEqual(read(dev), third)
  console.log('Desktop first', third)
  await close(cold)

  // Two real linked worktrees in a disposable repository. Never edit the user's checkout.
  const a = join(scratch, 'a'),
    b = join(scratch, 'b')
  const git = (...args: string[]) =>
    execFileSync('git', args, { cwd: scratch, env })
  git('init', '-q', a)
  git(
    '-C',
    a,
    '-c',
    'user.name=Test',
    '-c',
    'user.email=test@localhost',
    'commit',
    '-qm',
    'Fixture',
    '--allow-empty',
  )
  git('-C', a, 'worktree', 'add', '--detach', b)
  for (const tree of [a, b]) {
    for (const path of [
      'packages/vela/src',
      'packages/vela/package.json',
      'bun.lock',
      'apps/desktop/src/main/daemon.ts',
      'apps/desktop/vite.daemon.config.mjs',
    ])
      cpSync(join(root, path), join(tree, path), { recursive: true })
    symlinkSync(
      join(root, 'packages/vela/node_modules'),
      join(tree, 'packages/vela/node_modules'),
    )
    directory(source(tree))
    run(source(tree), 'start')
  }
  const one = directory(source(a)),
    two = directory(source(b))
  assert.notEqual(one, two)
  const old = read(one),
    other = read(two)
  const complete = await job(one)
  const handler = join(a, 'packages/vela/src/daemon/server-handlers.ts')
  const original = readFileSync(handler, 'utf8')
  assert(original.includes('uptimeMs: Math.max'))
  writeFileSync(
    handler,
    original.replace('uptimeMs: Math.max', 'uptimeMs: 123456 + Math.max'),
  )
  assert.match(run(source(a), 'start', {}, true), /pending.*background job/)
  assert.deepEqual(read(one), old)
  await complete()
  run(source(a), 'start')
  const fresh = read(one)
  assert(
    (await getDaemonStatus({ agentDir: one, hostEnv: {} })).uptimeMs! >= 123456,
  )
  assert.notEqual(fresh.build, old.build)
  assert.notEqual(fresh.instanceId, old.instanceId)
  assert.equal(fresh.appVersion, old.appVersion)
  assert.deepEqual(read(two), other)
  console.log('Linked worktrees and refresh', old, fresh, other)
  const tests = await Promise.all(
    [1, 2].map(async () => {
      const test = mkdtempSync(join(scratch, 'test-'))
      mkdirSync(join(test, 'home'))
      const dir = join(test, 'data')
      dirs.add(dir)
      const instance = await launch(dir, test)
      assert.equal(read(dir).environment, 'Vela Test')
      return { dir, test, instance, hello: read(dir) }
    }),
  )
  const [x, y] = tests
  assert.notEqual(x!.hello.pid, y!.hello.pid)
  await close(x!.instance)
  await close(await launch(x!.dir, x!.test))
  assert.deepEqual(read(x!.dir), x!.hello)
  await stopDaemon({ agentDir: x!.dir, hostEnv: {} })
  assert.deepEqual(read(y!.dir), y!.hello)
  console.log('Concurrent Test', x!.hello, y!.hello)
  assert.deepEqual(read(prod), before)
  await finish()
  assert.deepEqual(read(prod), before)
  assert.equal(schema(join(prod, 'vela.db')), version)
  console.log('Released job completed, schema unchanged', version)
  const legacyHome = join(scratch, 'legacy')
  const data = join(legacyHome, '.vela')
  const path = join(data, 'vela.db')
  mkdirSync(data, { recursive: true })
  const db = new VelaDatabase(new DatabaseSync(path), path)
  for (const migration of MIGRATIONS.slice(0, 3)) migration.migrate(db)
  db.exec('PRAGMA user_version = 3')
  db.close()
  const originalDb = readFileSync(path)
  const isolated = join(legacyHome, '.vela-dev', dev.split('/').at(-1)!)
  dirs.add(isolated)
  dirs.add(data)
  run(desktop, 'start', { HOME: legacyHome })
  assert.match(read(isolated).build!, /\//)
  run(desktop, 'stop', { HOME: legacyHome })
  assert.deepEqual(readFileSync(path), originalDb)
  assert.deepEqual(readdirSync(data), ['vela.db'])
  run(current, 'start', { HOME: legacyHome })
  assert.equal(schema(path), 4)
  assert.equal(
    readdirSync(data).filter((name) => name.includes('bak-')).length,
    1,
  )
  console.log(
    'Cold Vite startup preserved schema 3. The release backed it up and migrated to schema 4.',
  )
} finally {
  await cleanupRun()
}
async function cleanupRun() {
  const cleanup = await Promise.allSettled([...apps].map(close))
  cleanup.push(
    ...(await Promise.allSettled(
      [...dirs].map(async (agentDir) => {
        await stopDaemon({ agentDir, hostEnv: {} })
      }),
    )),
  )
  const failures = cleanup.filter((result) => result.status === 'rejected')
  if (failures.length)
    throw new AggregateError(failures, `Cleanup failed for ${scratch}`)
  rmSync(scratch, { recursive: true, force: true })
}
