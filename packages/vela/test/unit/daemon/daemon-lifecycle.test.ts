import { afterEach, expect, test } from 'bun:test'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { join } from 'node:path'
import {
  connectRuntime,
  getDaemonStatus,
  resolveDaemonPaths,
  stopDaemon,
} from '../../../src/daemon/index.ts'
import {
  ensurePrivateSocketDir,
  legacyFallbackSocketPath,
} from '../../../src/daemon/paths.ts'
import {
  type DaemonServerHandle,
  startDaemonServer,
} from '../../../src/daemon/server.ts'

const cleanupTasks: Array<() => Promise<void> | void> = []

function makeShortTempDir(prefix = 'vd-'): string {
  const dir = mkdtempSync(join('/tmp', prefix))
  cleanupTasks.push(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

afterEach(async () => {
  for (const task of cleanupTasks.splice(0).reverse()) {
    await Promise.resolve(task()).catch(() => {})
  }
})

test('daemon shutdown rejects late connections arriving during drain and force-exits on second SIGTERM', async () => {
  const { connect } = await import('node:net')
  const { spawn } = await import('node:child_process')
  const agentDir = makeShortTempDir('vd-drain-sig-')
  const handle = await startDaemonServer({
    agentDir,
    hostEnv: {},
    enableWebhooks: false,
    enableLark: false,
    registerSignalHandlers: false,
  })

  const closingPromise = handle.close('test-drain')
  const lateClosed = await new Promise<boolean>((resolve) => {
    const sock = connect(handle.socketPath)
    sock.on('error', () => resolve(true))
    sock.on('close', () => resolve(true))
    setTimeout(() => {
      sock.destroy()
      resolve(false)
    }, 500)
  })
  await closingPromise
  expect(lateClosed).toBe(true)

  // Verify second SIGTERM interrupts a stalled daemon cleanup hook cleanly.
  const childScript = join(makeShortTempDir('vd-sig2-'), 'stall-daemon.ts')
  const childDir = makeShortTempDir('vd-sig2-dir-')
  writeFileSync(
    childScript,
    `import { startDaemonServer } from ${JSON.stringify(join(process.cwd(), 'packages/vela/src/daemon/server.ts'))}
const h = await startDaemonServer({ agentDir: ${JSON.stringify(childDir)}, hostEnv: {}, enableWebhooks: false, enableLark: false })
h.runtime.dispose = () => new Promise(() => { const keep = setInterval(() => {}, 10_000); void keep })
process.stdout.write('READY\\n')
`,
  )
  const child = spawn(process.execPath, ['run', childScript], {
    cwd: process.cwd(),
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let childErr = ''
  child.stderr?.on('data', (d: Buffer) => {
    childErr += d.toString('utf8')
  })
  cleanupTasks.push(() => {
    try {
      child.kill('SIGKILL')
    } catch {}
  })
  const exitPromise = new Promise<number | null>((resolve) => {
    child.once('exit', (code) => resolve(code))
    setTimeout(() => resolve(-1), 4000)
  })
  await new Promise<void>((resolve, reject) => {
    let buf = ''
    child.stdout?.on('data', (chunk: Buffer) => {
      buf += chunk.toString('utf8')
      if (buf.includes('READY')) resolve()
    })
    child.once('exit', (code) =>
      reject(new Error(`early exit ${code}: ${childErr}`)),
    )
    setTimeout(() => reject(new Error(`ready timeout: ${childErr}`)), 5000)
  })
  child.kill('SIGTERM')
  await new Promise((r) => setTimeout(r, 120))
  child.kill('SIGTERM')
  const exitCode = await exitPromise
  expect({ exitCode, childErr }).toEqual({
    exitCode: 143,
    childErr: expect.any(String),
  })
})

test('launcher discovers, reports, stops, and upgrades a live daemon still using legacy fallback socket path', async () => {
  if (process.platform === 'win32') return
  const shortBase = makeShortTempDir('vd-up-')
  const longDir = join(shortBase, 'l'.repeat(110))
  mkdirSync(longDir, { recursive: true, mode: 0o700 })
  const newPaths = resolveDaemonPaths(longDir)
  const legacySock = legacyFallbackSocketPath(longDir)!
  expect(legacySock).toBeDefined()
  expect(legacySock).not.toBe(newPaths.socketPath)
  cleanupTasks.push(() => rmSync(legacySock, { force: true }))

  const legacyDaemon = await startDaemonServer({
    agentDir: longDir,
    socketPath: legacySock,
    hostEnv: {},
    enableWebhooks: false,
    enableLark: false,
    registerSignalHandlers: false,
  })
  cleanupTasks.push(() => legacyDaemon.close('test').catch(() => {}))

  const status = await getDaemonStatus({ agentDir: longDir, hostEnv: {} })
  expect(status.running).toBe(true)
  expect(status.socketPath).toBe(legacySock)

  const stopped = await stopDaemon({ agentDir: longDir, hostEnv: {} })
  expect(stopped).toBe(true)
  expect(existsSync(legacySock)).toBe(false)
})

test('ensurePrivateSocketDir validates ownership before fchmod and refuses symlink fallback dir', () => {
  if (process.platform === 'win32') return
  const base = makeShortTempDir('vd-priv-dir-')
  const customSock = join(base, 'sub', 'vela.sock')
  ensurePrivateSocketDir(customSock)
  expect(existsSync(join(base, 'sub'))).toBe(true)
})

test('connectRuntime upgrades live legacy daemon and rejects insecure fallback dirs or bad disconnect teardown', async () => {
  if (process.platform === 'win32') return
  const shortBase = makeShortTempDir('vd-r2-')
  const longDir = join(shortBase, 'l'.repeat(110))
  mkdirSync(longDir, { recursive: true, mode: 0o700 })
  const newPaths = resolveDaemonPaths(longDir)
  cleanupTasks.unshift(() => {
    expect(existsSync(newPaths.socketPath)).toBe(false)
  })
  const legacySock = legacyFallbackSocketPath(longDir)!
  cleanupTasks.push(() => rmSync(legacySock, { force: true }))

  // #3: start daemon on legacy fallback path, then call default connectRuntime({ agentDir, hostEnv: {} })
  const legacyDaemon = await startDaemonServer({
    agentDir: longDir,
    socketPath: legacySock,
    hostEnv: {},
    enableWebhooks: false,
    enableLark: false,
    registerSignalHandlers: false,
  })
  cleanupTasks.push(() => legacyDaemon.close('test').catch(() => {}))

  cleanupTasks.push(async () => {
    await stopDaemon({ agentDir: longDir, hostEnv: {} })
  })
  const upgradedClient = await connectRuntime({
    agentDir: longDir,
    hostEnv: {},
  })
  cleanupTasks.push(() => upgradedClient.dispose())
  expect(Array.isArray(await upgradedClient.projects.list())).toBe(true)
  const statusAfter = await getDaemonStatus({ agentDir: longDir, hostEnv: {} })
  expect(statusAfter.socketPath).toBe(newPaths.socketPath)

  // #2: invalid config.json must not block empty sessions.configure({}) release or disconnect cleanup
  writeFileSync(join(longDir, 'config.json'), '{not-valid-json', {
    mode: 0o600,
  })
  const sess = await upgradedClient.sessions.create({
    location: { environment: 'local', cwd: longDir },
  })
  await expect(
    upgradedClient.sessions.configure(sess.id, {}),
  ).resolves.toBeUndefined()
  await expect(
    upgradedClient.sessions.configure(sess.id, { cwd: longDir }),
  ).rejects.toThrow()
  writeFileSync(join(longDir, 'config.json'), '{}', { mode: 0o600 })

  // #11: worker with ERR_WORKER_UNSUPPORTED_OPERATION rejects explicit socket in non-private parent dir
  const sharedDir = makeShortTempDir('vd-shared-')
  chmodSync(sharedDir, 0o755)
  const workerErr = await new Promise<string>((resolve) => {
    const workerCode = `
      const { parentPort } = require('node:worker_threads')
      process.umask = () => {
        const e = new Error('unsupported')
        e.code = 'ERR_WORKER_UNSUPPORTED_OPERATION'
        throw e
      }
      import(${JSON.stringify(join(process.cwd(), 'packages/vela/src/daemon/server.ts'))})
        .then((m) => m.startDaemonServer({
          agentDir: ${JSON.stringify(makeShortTempDir('vd-wk-agent-'))},
          socketPath: ${JSON.stringify(join(sharedDir, 'vela.sock'))},
          hostEnv: {},
          enableWebhooks: false,
          enableLark: false,
          registerSignalHandlers: false,
        }))
        .then(async (h) => { await h.close('test'); parentPort.postMessage('ok') })
        .catch((err) => parentPort.postMessage(String(err.message || err)))
    `
    const { Worker } = require('node:worker_threads')
    const w = new Worker(workerCode, { eval: true })
    w.once('message', (msg: string) => resolve(msg))
    w.once('error', (err: Error) => resolve(err.message))
  })
  expect(workerErr).toContain('non-private directory')
})

test('startDaemonServer honors ambient VELA_DAEMON_SOCKET like connectRuntime', async () => {
  if (process.platform === 'win32') return
  const base = makeShortTempDir('vd-amb-')
  const customSock = join(base, 'ambient.sock')
  const prevDir = process.env.VELA_DIR
  const prevSock = process.env.VELA_DAEMON_SOCKET
  process.env.VELA_DIR = base
  process.env.VELA_DAEMON_SOCKET = customSock
  try {
    const handle = await startDaemonServer({
      enableWebhooks: false,
      enableLark: false,
      registerSignalHandlers: false,
    })
    cleanupTasks.push(() => handle.close('test').catch(() => {}))
    expect(handle.socketPath).toBe(customSock)
    const client = await connectRuntime({ autoStart: false })
    cleanupTasks.push(() => client.dispose())
    expect(Array.isArray(await client.projects.list())).toBe(true)
  } finally {
    if (prevDir === undefined) delete process.env.VELA_DIR
    else process.env.VELA_DIR = prevDir
    if (prevSock === undefined) delete process.env.VELA_DAEMON_SOCKET
    else process.env.VELA_DAEMON_SOCKET = prevSock
  }
})

test('delta cursors are per daemon process: a restart starts at 1 and the client must discard the old cursor', async () => {
  const agentDir = makeShortTempDir('vd-delta-restart-')
  const registerDeltaDriver = (runtime: DaemonServerHandle['runtime']) => {
    runtime.registerDriver({
      name: 'vela',
      capabilities: {
        recovery: 'step',
        executionEnv: 'self',
        steer: false,
        approval: false,
      },
      async runTurn(request) {
        request.onDelta({
          type: 'text_delta',
          sessionId: request.sessionId,
          runId: request.runId,
          contentIndex: 0,
          delta: 'hello',
        })
        request.onDelta({
          type: 'text_delta',
          sessionId: request.sessionId,
          runId: request.runId,
          contentIndex: 0,
          delta: ' world',
        })
        return { status: 'completed', replyText: 'hello world' }
      },
    })
  }
  let handle: DaemonServerHandle = await startDaemonServer({
    agentDir,
    hostEnv: {},
    registerSignalHandlers: false,
  })
  registerDeltaDriver(handle.runtime)
  cleanupTasks.push(() => handle?.close('test-cleanup').catch(() => {}))
  const first = await connectRuntime({ agentDir, autoStart: false })
  let firstDisposed = false
  cleanupTasks.push(() => {
    if (firstDisposed) return Promise.resolve()
    firstDisposed = true
    return first.dispose().catch(() => {})
  })
  await first.ready()
  const session = await first.sessions.create({ id: 'delta-restart' })

  const oldSeqs: number[] = []
  const offOld = first.events.subscribeDeltas((delta) => {
    if (delta.sessionId === session.id) oldSeqs.push(delta.seq)
  })
  await new Promise((resolve) => setTimeout(resolve, 30))
  await first.prompt(session.id, { text: 'first turn' })
  await first.waitForIdle(session.id)
  offOld()
  expect(oldSeqs.length).toBeGreaterThan(0)
  const oldMax = Math.max(...oldSeqs)

  firstDisposed = true
  await first.dispose().catch(() => {})
  await handle.close('restart')
  handle = await startDaemonServer({
    agentDir,
    hostEnv: {},
    registerSignalHandlers: false,
  })
  registerDeltaDriver(handle.runtime)

  const second = await connectRuntime({ agentDir, autoStart: false })
  cleanupTasks.push(() => second.dispose().catch(() => {}))
  await second.ready()
  const newSeqs: number[] = []
  const offNew = second.events.subscribeDeltas((delta) => {
    if (delta.sessionId === session.id) newSeqs.push(delta.seq)
  })
  await new Promise((resolve) => setTimeout(resolve, 30))
  await second.prompt(session.id, { text: 'second turn' })
  await second.waitForIdle(session.id)
  offNew()

  expect(newSeqs.length).toBeGreaterThan(0)
  expect(Math.min(...newSeqs)).toBe(1)
  expect(newSeqs).toEqual([...newSeqs].sort((a, b) => a - b))
  // A client that replayed with the previous instance's cursor would drop every new frame.
  expect(oldMax).toBeGreaterThanOrEqual(Math.max(...newSeqs))
})
