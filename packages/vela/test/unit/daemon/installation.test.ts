import { afterAll, afterEach, beforeAll, expect, test } from 'bun:test'
import {
  chmodSync,
  constants,
  copyFileSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { parseArgs } from '../../../src/cli/setup.ts'
import { stopDaemon } from '../../../src/daemon/launcher.ts'
import { probeDaemonHello, rpcOnce } from '../../../src/daemon/probe.ts'
import { clientPath } from './installation-client.ts'

// Run the real CLI and server in separate isolated package layouts. Bundle the
// module graph once to avoid depending on a prior build or the global CLI.
const home = realpathSync(mkdtempSync(join(tmpdir(), 'v-owner-')))
const agents = new Set<string>()
const clients = new Set<Bun.Subprocess>()
let desktop: string | undefined
const registry = join(home, '.local/state/vela/installations')
const data = join(home, 'agent')
const socketPath = join(home, 'custom.sock')
const npm = join(home, 'npm/lib/node_modules/@glows777/vela')
const bun = join(home, '.bun/install/global/node_modules/@glows777/vela')
const entry = (root: string) => join(root, 'dist/cli/main.js')
const src = resolve(import.meta.dir, '../../../src')

beforeAll(async () => {
  const fixture = join(home, 'fixture.ts')
  writeFileSync(
    fixture,
    `
    export {currentInstallation, installationUpdateHooks} from ${JSON.stringify(join(src, 'daemon/installation.ts'))}
    if (process.argv[1]?.endsWith('/main.js')) await import(${JSON.stringify(join(src, 'cli/main.ts'))})
  `,
  )
  const build = await Bun.build({ entrypoints: [fixture], target: 'bun' })
  if (!build.success) throw new AggregateError(build.logs, 'CLI bundle failed')
  for (const [root, version, bin] of [
    [npm, '0.13.0', 'npm/bin/vela'],
    [bun, '0.13.1', '.bun/bin/vela'],
  ] as const) {
    mkdirSync(dirname(entry(root)), { recursive: true })
    mkdirSync(join(root, 'dist/daemon'), { recursive: true })
    mkdirSync(dirname(join(home, bin)), { recursive: true })
    writeFileSync(
      join(root, 'package.json'),
      JSON.stringify({
        name: '@glows777/vela',
        version,
        bin: { vela: 'dist/cli/main.js' },
        type: 'module',
      }),
    )
    await Bun.write(
      join(root, 'dist/daemon/installation-identity.js'),
      build.outputs[0]!,
    )
    writeFileSync(entry(root), "import '../daemon/installation-identity.js'")
    writeFileSync(
      join(root, 'dist/daemon/server.js'),
      "import './installation-identity.js'",
    )
    symlinkSync(entry(root), join(home, bin))
  }
}, 30000)

function run(
  script: string,
  args: string[] = [],
  agentDir = data,
  env: Record<string, string> = {},
) {
  agents.add(agentDir)
  const proc = Bun.spawn([process.execPath, script, ...args], {
    cwd: home,
    env: {
      HOME: home,
      TMPDIR: home,
      VELA_DIR: agentDir,
      VELA_OFFLINE: '1',
      ...env,
    },
    timeout: 12000,
    stdout: 'pipe',
    stderr: 'pipe',
  })
  clients.add(proc)
  return Promise.all([proc.exited, proc.stdout.text(), proc.stderr.text()])
    .then(([code, stdout, stderr]) => ({ code, stdout, stderr }))
    .finally(() => clients.delete(proc))
}

async function cli(
  root: string,
  args: string[],
  agentDir = data,
  env?: Record<string, string>,
) {
  const result = await run(entry(root), ['daemon', ...args], agentDir, env)
  if (result.code) throw new Error(result.stderr)
  return result.stdout
}

async function drain() {
  for (const client of clients)
    if (client.exitCode === null) client.kill('SIGKILL')
  await Promise.all([...clients].map((client) => client.exited))
  for (const agentDir of agents) {
    await stopDaemon({
      agentDir,
      socketPath: agentDir === data ? socketPath : undefined,
      timeoutMs: 3000,
      hostEnv: {},
    })
    agents.delete(agentDir)
  }
  if (desktop) {
    rmSync(desktop, { recursive: true, force: true })
    rmSync(join(home, 'desktop-fixture.json'), { force: true })
    desktop = undefined
  }
}
afterEach(drain, 15000)
afterAll(async () => {
  await drain()
  rmSync(home, { recursive: true })
}, 15000)

test('only the exact confirmed command can transfer ownership', () => {
  expect(parseArgs(['daemon', 'transfer', '--confirm']).daemon).toBe('transfer')
  for (const args of [
    ['daemon', 'transfer'],
    ['-p', 'daemon', 'transfer', '--confirm'],
    ['daemon', 'transfer', '--confirm', 'prompt'],
  ]) {
    expect(() => parseArgs(args)).toThrow()
  }
})

test('updater attribution is limited to the packaged worker and never grants launcher identity', async () => {
  for (const script of ['update-worker.js', 'consumer.js']) {
    const path = join(npm, 'dist/cli', script)
    writeFileSync(
      path,
      `import {currentInstallation} from '../daemon/installation-identity.js'
      console.log(JSON.stringify([currentInstallation()?.id,currentInstallation('launch')?.id]))`,
    )
    const result = await run(path)
    expect(result.stderr).toBe('')
    expect(JSON.parse(result.stdout)).toEqual([
      script === 'update-worker.js' ? npm : null,
      null,
    ])
  }
})

test('global CLI owners survive races, swapped files, failed transfer and restart from another client', async () => {
  const starts = await Promise.all(
    [npm, npm].map((root) =>
      cli(root, ['start'], data, { VELA_DAEMON_SOCKET: socketPath }),
    ),
  )
  expect(starts[0]).toBe(starts[1]!)
  expect(await cli(bun, ['start'])).toBe(starts[0]!)
  const status = await cli(bun, ['status'])
  expect(status).toContain('Command: bun')
  expect(status).toContain('Owner: vela / npm')
  expect(status).toContain('version 0.13.0')
  expect(status).toContain(socketPath)
  await cli(bun, ['stop'])
  const path = join(
    registry,
    readdirSync(registry).find((file) => file.endsWith('.json'))!,
  )
  const original = readFileSync(path, 'utf8')
  const forged = JSON.parse(original)
  forged.record.owner.executable = process.execPath
  forged.record.owner.args = ['-e', 'process.exit(42)']
  writeFileSync(path, JSON.stringify(forged))
  expect((await run(entry(bun), ['daemon', 'start'])).stderr).toContain(
    'Invalid Vela service record',
  )
  writeFileSync(path, original)
  const script = readFileSync(entry(npm))
  writeFileSync(entry(npm), "throw Error('substituted')")
  expect((await run(entry(bun), ['daemon', 'start'])).stderr).toContain(
    'Installation files changed',
  )
  writeFileSync(entry(npm), script)
  renameSync(npm, `${npm}-moved`)
  expect((await run(entry(bun), ['daemon', 'start'])).stderr).toContain(
    'Cannot verify npm owner',
  )
  renameSync(`${npm}-moved`, npm)
  await cli(bun, ['start'])
  expect(await cli(bun, ['status'])).toContain('version 0.13.0')
  await cli(bun, ['stop'])
  const before = readFileSync(path, 'utf8')
  writeFileSync(join(data, 'config.json'), '{broken')
  expect(
    (await run(entry(bun), ['daemon', 'transfer', '--confirm'])).code,
  ).toBe(1)
  expect(readFileSync(path, 'utf8')).toBe(before)
  rmSync(join(data, 'config.json'))
  await cli(bun, ['transfer', '--confirm'])
  await cli(npm, ['stop'])
  await cli(npm, ['start'])
  expect(await cli(npm, ['status'])).toContain('version 0.13.1')
  const other = join(home, 'second')
  await cli(bun, ['start'], other)
  await cli(bun, ['stop'], other)
  const result = await run(clientPath, ['inventory', bun])
  expect(result.stderr).toBe('')
  expect(JSON.parse(result.stdout)).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ agentDir: data, socketPath, running: true }),
      expect.objectContaining({ agentDir: other, running: false }),
    ]),
  )
  const updated = await run(clientPath, ['update', bun])
  expect(updated.stderr).toBe('')
  expect(JSON.parse(updated.stdout)).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ agentDir: data, running: true }),
      expect.objectContaining({ agentDir: other, running: false }),
    ]),
  )
  await cli(npm, ['stop'])
  const fromSdk = await run(clientPath, ['start', bun])
  expect(fromSdk.stdout.trim()).toBe('0.13.2')
  await cli(npm, ['stop'])
  chmodSync(registry, 0o755)
  try {
    expect((await run(entry(bun), ['daemon', 'start'])).stderr).toContain(
      'private directory',
    )
  } finally {
    chmodSync(registry, 0o700)
  }
}, 60000)

test('service managers keep authority after shutdown, including stale PID metadata', async () => {
  const managed = join(home, 'managed')
  const socket = join(managed, 'vela-ipc.sock')
  const proc = Bun.spawn([process.execPath, entry(npm), 'daemon', 'run'], {
    cwd: home,
    env: { HOME: home, VELA_DIR: managed, INVOCATION_ID: 'test-manager' },
    stdout: 'ignore',
    stderr: 'pipe',
  })
  try {
    const deadline = Date.now() + 10000
    // An owner lock precedes the listener. Status intentionally rejects that gap.
    while (Date.now() < deadline && proc.exitCode === null) {
      if ((await probeDaemonHello(socket))?.pid === proc.pid) break
      await Bun.sleep(30)
    }
    const status = await cli(bun, ['status'], managed)
    expect(status).toContain('Vela daemon running')
    expect(status).toContain('Owner: external')
    await rpcOnce(socket, 'daemon.stop', undefined, 3000)
    expect(await proc.exited).toBe(0)
    writeFileSync(
      join(managed, 'daemon.pid'),
      JSON.stringify({ pid: process.pid, instanceId: 'stale' }),
    )
    expect((await run(clientPath, ['inventory', npm])).stderr).toContain(
      'Cannot verify Vela daemon owner',
    )
    for (const args of [['start'], ['transfer', '--confirm']]) {
      expect(
        (await run(entry(bun), ['daemon', ...args], managed)).stderr,
      ).toContain('externally managed')
    }
  } finally {
    if (proc.exitCode === null) proc.kill()
    await proc.exited
  }
}, 20000)

test('an unrelated SDK consumer starting the global CLI cannot create an owner', async () => {
  const agentDir = join(home, 'sdk')
  const consumer = join(home, 'consumer.ts')
  writeFileSync(
    consumer,
    `
    import {ensureDaemonRunning} from ${JSON.stringify(join(src, 'daemon/launcher.ts'))}
    await ensureDaemonRunning({daemonCommand:{command:process.execPath,args:[${JSON.stringify(entry(npm))},'daemon','run']}})
  `,
  )
  try {
    const result = await run(consumer, [], agentDir, {
      VELA_UPDATE_TOKEN: 'inherited',
    })
    expect(result.stderr).toBe('')
    expect(result.code).toBe(0)
    expect(await cli(bun, ['status'], agentDir)).toContain(
      'Owner: unregistered',
    )
  } finally {
    await cli(bun, ['stop'], agentDir)
  }
}, 15000)

test('confirmed live transfer drains, rolls back a failed replacement, and verifies the next writer', async () => {
  const live = join(home, 'live')
  const socket = join(live, 'vela-ipc.sock')
  await cli(npm, ['start'], live)
  try {
    const first = await probeDaemonHello(socket)
    expect(first?.appVersion).toBe('0.13.0')
    const script = readFileSync(entry(bun), 'utf8')
    writeFileSync(
      entry(bun),
      `if(process.argv.includes('run')) process.exit(23); await import('../daemon/installation-identity.js')`,
    )
    try {
      const failure = await run(
        entry(bun),
        ['daemon', 'transfer', '--confirm'],
        live,
      )
      expect(failure.code).toBe(1)
      expect(failure.stderr).toContain('Previous installation restored')
      expect(await cli(bun, ['status'], live)).toContain('Owner: vela / npm')
      const restored = await probeDaemonHello(socket)
      expect(restored?.appVersion).toBe(first?.appVersion)
      expect(restored?.instanceId).not.toBe(first?.instanceId)
    } finally {
      writeFileSync(entry(bun), script)
    }
    expect(await cli(bun, ['transfer', '--confirm'], live)).toContain(
      'owner: bun',
    )
    expect(await cli(npm, ['status'], live)).toContain('Owner: vela / bun')
    const next = await probeDaemonHello(socket)
    expect(next?.appVersion).toBe(
      JSON.parse(readFileSync(join(bun, 'package.json'), 'utf8')).version,
    )
    expect(next?.instanceId).not.toBe(first?.instanceId)
  } finally {
    await cli(npm, ['stop'], live)
  }
}, 45000)

test('packaged entries share the resolver, keep same-core builds distinct and never register a translocated launch', async () => {
  if (process.platform !== 'darwin' && process.platform !== 'linux') return
  const mac = process.platform === 'darwin'
  // The resolver intentionally treats system temporary directories as transient.
  const parent = realpathSync(
    mkdtempSync(join(import.meta.dir, '.desktop-test-')),
  )
  desktop = parent
  // Desktop rejects system temp paths. Bind this one external fixture to the
  // run before launching anything so a lost worker can be reconciled.
  const runId = process.env.VELA_TEST_RUN_ID
  if (runId) {
    writeFileSync(join(parent, 'run.id'), runId, { flag: 'wx' })
    writeFileSync(
      join(home, 'desktop-fixture.json'),
      JSON.stringify({ parent, runId, inode: lstatSync(parent).ino }),
      { flag: 'wx' },
    )
  }
  const root = join(parent, 'Vela.app')
  const agentDir = join(home, 'desktop')
  const executable = mac ? 'Contents/MacOS/Vela' : 'Vela'
  const resources = mac ? 'Contents/Resources' : 'resources'
  const buildDir = join(resources, 'app.asar.unpacked/.vite/build')
  const dir = join(root, buildDir)
  const manifest = join(dir, 'desktop.json')
  const worker = join(dir, 'desktop-update.mjs')
  const fixture = join(home, 'desktop.ts')
  try {
    mkdirSync(dir, { recursive: true })
    mkdirSync(dirname(join(root, executable)), { recursive: true })
    copyFileSync(
      process.execPath,
      join(root, executable),
      constants.COPYFILE_FICLONE,
    )
    writeFileSync(join(root, resources, 'app.asar'), 'fixture')
    const version = (version: string) =>
      writeFileSync(
        manifest,
        JSON.stringify({ version, coreVersion: '0.13.0' }),
      )
    version('1.0.0')
    writeFileSync(
      fixture,
      `
      import {currentInstallation} from ${JSON.stringify(join(src, 'daemon/installation.ts'))}
      import {resolve} from 'node:path'
      Object.defineProperty(process.versions,'electron',{value:'fixture'})
      Object.defineProperty(process,'execPath',{value:resolve(import.meta.dir,'../../../..',${JSON.stringify(mac ? 'MacOS/Vela' : 'Vela')})})
      if (process.argv[1].endsWith('/desktop-update.mjs')) {
        console.log(JSON.stringify([currentInstallation()?.id,currentInstallation('launch')?.id]))
      } else if (process.argv[1].endsWith('/daemon.mjs')) {
        const {startDaemonServer}=await import(${JSON.stringify(join(src, 'daemon/server.ts'))})
        await startDaemonServer({hostEnv:process.env,enableLark:false,enableWebhooks:false,onClosed:()=>process.exit(0)})
      } else await import(${JSON.stringify(join(src, 'cli/main.ts'))})
    `,
    )
    const bundle = await Bun.build({
      entrypoints: [fixture],
      target: 'bun',
      define: { __VELA_SDK_VERSION__: '"0.13.0"' },
    })
    if (!bundle.success) throw new AggregateError(bundle.logs)
    for (const file of ['cli.mjs', 'daemon.mjs', 'desktop-update.mjs'])
      await Bun.write(join(dir, file), bundle.outputs[0]!)
    const attributed = await run(worker)
    expect(attributed.stderr).toBe('')
    expect(JSON.parse(attributed.stdout)).toEqual([join(root, resources), null])
    const cliPath = join(dir, 'cli.mjs')
    const started = await run(cliPath, ['daemon', 'start'], agentDir)
    expect(started.stderr).toBe('')
    expect(await cli(npm, ['status'], agentDir)).toContain(
      'Owner: vela / desktop',
    )
    await cli(npm, ['stop'], agentDir)
    version('1.0.1')
    expect(
      (await run(entry(npm), ['daemon', 'start'], agentDir)).stderr,
    ).toContain('Installation files changed')
    version('1.0.0')
    await cli(npm, ['start'], agentDir)
    expect(await cli(npm, ['transfer', '--confirm'], agentDir)).toContain(
      'owner: npm',
    )
    await cli(npm, ['stop'], agentDir)
    const moved = join(parent, 'AppTranslocation', 'Vela.app')
    mkdirSync(dirname(moved))
    renameSync(root, moved)
    const temporary = join(home, 'transient')
    try {
      const result = await run(
        join(moved, buildDir, 'cli.mjs'),
        ['daemon', 'start'],
        temporary,
      )
      expect(result.stderr).toBe('')
      expect(result.code).toBe(0)
      expect(await cli(npm, ['status'], temporary)).toContain(
        'Owner: unregistered',
      )
    } finally {
      await cli(npm, ['stop'], temporary)
    }
  } finally {
    await cli(npm, ['stop'], agentDir)
  }
}, 40000)
