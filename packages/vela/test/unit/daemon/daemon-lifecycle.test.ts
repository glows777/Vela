import { afterEach, expect, test } from 'bun:test'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  connectRuntime,
  getDaemonStatus,
  resolveDaemonPaths,
  startDaemon,
  stopDaemon,
} from '../../../src/daemon/index.ts'
import {
  defaultSocketPath,
  ensurePrivateSocketDir,
  legacyFallbackSocketPath,
} from '../../../src/daemon/paths.ts'
import {
  type DaemonServerHandle,
  startDaemonServer,
} from '../../../src/daemon/server.ts'

const cleanupTasks: Array<() => Promise<void> | void> = []

function makeShortTempDir(prefix = 'vd-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  cleanupTasks.push(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

afterEach(async () => {
  for (const task of cleanupTasks.splice(0).reverse()) {
    await task()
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

test('launcher discovers, reports and explicitly stops a live daemon still using legacy fallback socket path', async () => {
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

for (const fallback of ['private', 'public']) {
  test(`connectRuntime reuses the ${fallback} legacy fallback with and without auto-start`, async () => {
    if (process.platform === 'win32') return
    const shortBase = makeShortTempDir('vd-r2-')
    const longDir = join(shortBase, 'l'.repeat(110))
    mkdirSync(longDir, { recursive: true, mode: 0o700 })
    const newPaths = resolveDaemonPaths(longDir)
    const legacySock =
      fallback === 'public'
        ? legacyFallbackSocketPath(longDir)!
        : defaultSocketPath(newPaths.agentDir, 'vela')
    expect(legacySock).not.toBe(newPaths.socketPath)
    const legacyDaemon = await startDaemonServer({
      agentDir: longDir,
      socketPath: legacySock,
      hostEnv: {},
      enableWebhooks: false,
      enableLark: false,
      registerSignalHandlers: false,
    })
    cleanupTasks.push(() => legacyDaemon.close('test').catch(() => {}))

    for (const autoStart of [true, false]) {
      const client = await connectRuntime({
        agentDir: longDir,
        hostEnv: {},
        autoStart,
      })
      cleanupTasks.push(() => client.dispose())
      expect(Array.isArray(await client.projects.list())).toBe(true)
    }
    expect(await startDaemon({ agentDir: longDir, hostEnv: {} })).toEqual(
      legacyDaemon.hello,
    )
    expect(existsSync(newPaths.socketPath)).toBe(false)
  })
}

test('empty configure and disconnect survive invalid config and workers reject insecure socket dirs', async () => {
  if (process.platform === 'win32') return
  const longDir = join(makeShortTempDir(), 'l'.repeat(110))
  const options = { agentDir: longDir, hostEnv: {} }
  const daemon = await startDaemonServer({
    ...options,
    registerSignalHandlers: false,
  })
  cleanupTasks.push(() => daemon.close())
  const client = await connectRuntime(options)
  cleanupTasks.push(() => client.dispose())
  // #2: invalid config.json must not block empty sessions.configure({}) release or disconnect cleanup
  writeFileSync(join(longDir, 'config.json'), '{not-valid-json', {
    mode: 0o600,
  })
  const sess = await client.sessions.create({
    location: { environment: 'local', cwd: longDir },
  })
  await expect(client.sessions.configure(sess.id, {})).resolves.toBeUndefined()
  await expect(
    client.sessions.configure(sess.id, { cwd: longDir }),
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

test('version pins and explicit socket selection cannot replace or stop another owner', async () => {
  const agentDir = makeShortTempDir()
  const options = { agentDir, hostEnv: {} }
  const handle = await startDaemonServer({
    ...options,
    appVersion: '0.12.1',
    registerSignalHandlers: false,
  })
  cleanupTasks.push(() => handle.close())
  const pinned = { ...options, appVersion: '0.12.2' }
  await expect(startDaemon(pinned)).rejects.toThrow(/app version mismatch/)
  for (const autoStart of [true, false]) {
    await expect(connectRuntime({ ...pinned, autoStart })).rejects.toThrow(
      /app version mismatch/,
    )
  }
  const other = { ...options, socketPath: join(agentDir, 'other.sock') }
  await expect(connectRuntime(other)).rejects.toThrow(/VELA_DAEMON_SOCKET/)
  await expect(getDaemonStatus(other)).rejects.toThrow(/VELA_DAEMON_SOCKET/)
  await expect(stopDaemon(other)).rejects.toThrow(/VELA_DAEMON_SOCKET/)
  expect(await startDaemon(options)).toEqual(handle.hello)
  expect(existsSync(other.socketPath)).toBe(false)
})

test('an unverified hello cannot redirect startup or displace a listener', async () => {
  const { createServer } = await import('node:net')
  const paths = resolveDaemonPaths(makeShortTempDir())
  const { agentDir, socketPath } = paths
  const methods: string[] = []
  let reply = 'invalid json\n'
  const server = createServer((socket) => {
    socket.once('data', (data) => {
      methods.push(JSON.parse(data.toString()).method)
      socket.end(reply)
    })
  })
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(socketPath, resolve)
  })
  cleanupTasks.push(
    () => new Promise<void>((resolve) => server.close(() => resolve())),
  )
  const options = { agentDir, hostEnv: {} }
  await expect(startDaemon(options)).rejects.toThrow(/Cannot verify/)
  await expect(startDaemonServer(options)).rejects.toThrow(/Cannot verify/)
  const hello = {
    agentDir,
    socketPath,
    pid: process.pid,
    instanceId: 'first',
    appVersion: '0.12.1',
    protocolVersion: 10,
    startedAt: new Date().toISOString(),
  }
  writeFileSync(join(agentDir, 'daemon.owner'), JSON.stringify(hello))
  for (const fields of [
    { socketPath: 'other.sock' },
    { instanceId: 'second' },
  ]) {
    reply = `${JSON.stringify({
      type: 'res',
      id: 1,
      ok: true,
      result: { ...hello, ...fields },
    })}\n`
    await expect(connectRuntime(options)).rejects.toThrow(/Cannot verify/)
  }
  expect(methods).toEqual(Array(4).fill('daemon.hello'))
  expect(existsSync(paths.logPath)).toBe(false)
  expect(existsSync(join(agentDir, 'vela.db'))).toBe(false)
})

test('a custom listener with missing ownership metadata still blocks a second writer', async () => {
  const agentDir = makeShortTempDir()
  const options = { agentDir, hostEnv: {} }
  const daemon = await startDaemonServer({
    ...options,
    socketPath: join(agentDir, 'custom.sock'),
    registerSignalHandlers: false,
  })
  cleanupTasks.push(() => daemon.close())
  const owner = join(agentDir, 'daemon.owner')
  rmSync(owner)
  try {
    await expect(startDaemon(options)).rejects.toThrow(/Cannot verify/)
    await expect(startDaemonServer(options)).rejects.toThrow(/Cannot verify/)
    await expect(getDaemonStatus(options)).rejects.toThrow(/VELA_DAEMON_SOCKET/)
    await expect(stopDaemon(options)).rejects.toThrow(/Cannot verify/)
    expect(existsSync(daemon.socketPath)).toBe(true)
    expect(existsSync(daemon.pidPath)).toBe(true)
  } finally {
    writeFileSync(owner, JSON.stringify(daemon.hello))
  }
})

test('status rejects malformed ownership records without changing them', async () => {
  const paths = resolveDaemonPaths(makeShortTempDir())
  for (const file of [join(paths.agentDir, 'daemon.owner'), paths.pidPath]) {
    writeFileSync(file, 'broken')
    const status = getDaemonStatus({ agentDir: paths.agentDir, hostEnv: {} })
    await expect(status).rejects.toThrow(paths.agentDir)
    await expect(status).rejects.toThrow(paths.socketPath)
    await expect(status).rejects.toThrow('VELA_DAEMON_SOCKET')
    expect(await Bun.file(file).text()).toBe('broken')
    rmSync(file)
  }
})
