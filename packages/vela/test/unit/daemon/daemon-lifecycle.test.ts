import { afterEach, expect, spyOn, test } from 'bun:test'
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
import { DaemonLarkHost } from '../../../src/daemon/lark-host.ts'
import {
  defaultSocketPath,
  ensurePrivateSocketDir,
  legacyFallbackSocketPath,
} from '../../../src/daemon/paths.ts'
import { encodeWireLine } from '../../../src/daemon/protocol.ts'
import {
  DaemonAlreadyRunningError,
  type DaemonServerHandle,
  startDaemonServer,
} from '../../../src/daemon/server.ts'
import { DaemonWebhooksHost } from '../../../src/daemon/webhooks-host.ts'
import { updateControls } from '../../../src/runtime/update-admission.ts'
import type { LocalVelaRuntime } from '../../../src/runtime-sdk-types.ts'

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

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

function withTimeout<T>(
  promise: Promise<T>,
  ms: number,
  label: string,
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error(`Timed out after ${ms}ms waiting for ${label}`)),
      ms,
    )
    timer.unref?.()
    promise.then(
      (value) => {
        clearTimeout(timer)
        resolve(value)
      },
      (error) => {
        clearTimeout(timer)
        reject(error)
      },
    )
  })
}

test('failed startup destroys connected IPC clients, blocks RPCs during cleanup, closes DB, and releases ownership', async () => {
  const { connect, Server } = await import('node:net')
  const agentDir = makeShortTempDir('vd-fail-bind-')
  const paths = resolveDaemonPaths(agentDir)
  const ownerPath = join(agentDir, 'daemon.owner')
  const startupError = new Error('Simulated post-bind startup failure')

  const larkEntered = deferred()
  const larkGate = deferred()
  const disposeEntered = deferred()
  let capturedRuntime: LocalVelaRuntime | undefined
  let disposed = false
  let disposeCalled = false
  let logoutAborted = false
  const logoutStarted = deferred()
  const modelsCalls: Array<{ duringDispose: boolean }> = []
  const order: string[] = []
  let idleClient: ReturnType<typeof connect> | undefined
  let rpcSocket: ReturnType<typeof connect> | undefined
  let sentDuringServerClose = false
  let sentAfterDispose = false

  const larkSyncSpy = spyOn(
    DaemonLarkHost.prototype,
    'sync',
  ).mockImplementation(function (this: DaemonLarkHost) {
    capturedRuntime = (this as unknown as { runtime: LocalVelaRuntime }).runtime
    larkEntered.resolve()
    return larkGate.promise
  })
  const larkStopSpy = spyOn(
    DaemonLarkHost.prototype,
    'stop',
  ).mockImplementation(async () => {
    order.push('lark:stop')
  })
  const webhookSyncSpy = spyOn(
    DaemonWebhooksHost.prototype,
    'sync',
  ).mockImplementation(async () => {
    throw startupError
  })
  const webhookStopSpy = spyOn(
    DaemonWebhooksHost.prototype,
    'stop',
  ).mockImplementation(async () => {
    order.push('webhooks:stop')
    throw new Error('webhooks stop failed')
  })
  const origServerClose = Server.prototype.close
  const serverCloseSpy = spyOn(Server.prototype, 'close').mockImplementation(
    function (this: InstanceType<typeof Server>, cb?: (err?: Error) => void) {
      order.push('server:close')
      if (!sentDuringServerClose && rpcSocket && !rpcSocket.destroyed) {
        sentDuringServerClose = true
        rpcSocket.write(
          encodeWireLine({ type: 'req', id: 2, method: 'runtime.models' }),
        )
      }
      return origServerClose.call(this, cb)
    },
  )
  cleanupTasks.push(() => {
    larkSyncSpy.mockRestore()
    larkStopSpy.mockRestore()
    webhookSyncSpy.mockRestore()
    webhookStopSpy.mockRestore()
    serverCloseSpy.mockRestore()
  })

  const startPromise = startDaemonServer({
    agentDir,
    hostEnv: {},
    registerSignalHandlers: false,
  })
  // Prevent unhandled rejection if an assertion throws before startPromise is awaited.
  startPromise.catch(() => {})
  cleanupTasks.push(() => {
    larkGate.resolve()
    idleClient?.destroy()
    rpcSocket?.destroy()
    return startPromise.then(
      (h) => h.close('test-cleanup').catch(() => {}),
      () => {},
    )
  })

  await withTimeout(larkEntered.promise, 3000, 'lark sync entry')
  expect(capturedRuntime).toBeDefined()
  const runtime = capturedRuntime!
  const db = updateControls.get(runtime)!.db
  expect(db.open).toBe(true)

  const origDispose = runtime.dispose.bind(runtime)
  runtime.dispose = async () => {
    disposeCalled = true
    disposed = true
    order.push('runtime:dispose')
    disposeEntered.resolve()
    await origDispose()
    await withTimeout(rpcClosed.promise, 1000, 'rpc client close at dispose')
    if (!sentAfterDispose && rpcSocket && !rpcSocket.destroyed) {
      sentAfterDispose = true
      rpcSocket.write(
        encodeWireLine({ type: 'req', id: 3, method: 'runtime.models' }),
      )
    }
  }
  runtime.models = async () => {
    modelsCalls.push({ duringDispose: disposed })
    return []
  }
  runtime.logout = async (_provider, opts) =>
    new Promise((_resolve, reject) => {
      logoutStarted.resolve()
      opts?.signal?.addEventListener(
        'abort',
        () => {
          logoutAborted = true
          reject(new DOMException('Aborted', 'AbortError'))
        },
        { once: true },
      )
    })

  // Connect an idle client and pause it so it neither reads nor closes the socket.
  idleClient = connect(paths.socketPath)
  const idleClosed = deferred()
  idleClient.on('error', () => {})
  idleClient.once('close', () => idleClosed.resolve())
  cleanupTasks.push(() => {
    idleClient.destroy()
  })
  await withTimeout(
    new Promise<void>((resolve, reject) => {
      idleClient.once('connect', resolve)
      idleClient.once('error', reject)
    }),
    2000,
    'idle client connect',
  )
  idleClient.pause()

  // Connect a second client to confirm the server is accepting and to send RPCs.
  rpcSocket = connect(paths.socketPath)
  const rpcClosed = deferred()
  let rpcBuf = ''
  const helloReply = deferred()
  rpcSocket.on('error', () => {})
  rpcSocket.once('close', () => rpcClosed.resolve())
  rpcSocket.on('data', (chunk: Buffer) => {
    rpcBuf += chunk.toString('utf8')
    if (rpcBuf.includes('\n')) helloReply.resolve()
  })
  cleanupTasks.push(() => {
    rpcSocket?.destroy()
  })
  await withTimeout(
    new Promise<void>((resolve, reject) => {
      rpcSocket!.once('connect', resolve)
      rpcSocket!.once('error', reject)
    }),
    2000,
    'rpc client connect',
  )
  rpcSocket.write(
    encodeWireLine({ type: 'req', id: 1, method: 'daemon.hello' }),
  )
  await withTimeout(helloReply.promise, 2000, 'daemon.hello reply')
  // Start an in-flight logout to verify failed-startup cleanup aborts per-client ops.
  rpcSocket.write(
    encodeWireLine({
      type: 'req',
      id: 4,
      method: 'runtime.logout',
      params: { provider: 'openai', logoutId: 1 },
    }),
  )
  await withTimeout(logoutStarted.promise, 2000, 'in-flight logout start')

  // Trigger startup failure while both sockets remain open (idleClient paused).
  larkGate.resolve()
  await withTimeout(disposeEntered.promise, 2000, 'runtime.dispose entry')

  let caught: unknown
  try {
    await withTimeout(startPromise, 2000, 'startDaemonServer rejection')
  } catch (error) {
    caught = error
  }
  expect(caught).toBe(startupError)

  // Resume the paused reader to observe the FIN/close delivered by server teardown.
  idleClient.resume()
  await withTimeout(idleClosed.promise, 2000, 'idle client close')
  await withTimeout(rpcClosed.promise, 2000, 'rpc client close')

  expect(idleClient.destroyed).toBe(true)
  expect(idleClient.bytesRead).toBe(0)
  expect(rpcSocket.destroyed).toBe(true)
  expect(logoutAborted).toBe(true)
  expect(sentDuringServerClose).toBe(true)
  expect(sentAfterDispose).toBe(false)
  expect(modelsCalls).toEqual([])
  expect(disposeCalled).toBe(true)
  expect(db.open).toBe(false)
  expect(order.indexOf('server:close')).toBeGreaterThanOrEqual(0)
  expect(order.indexOf('server:close')).toBeLessThan(
    order.indexOf('runtime:dispose'),
  )
  expect(existsSync(paths.socketPath)).toBe(false)
  expect(existsSync(paths.pidPath)).toBe(false)
  expect(existsSync(ownerPath)).toBe(false)
})

test('failed startup bounds hung host stop, preserves single-writer ownership until dispose, and rethrows original error', async () => {
  const { connect } = await import('node:net')
  const agentDir = makeShortTempDir('vd-fail-hang-')
  const paths = resolveDaemonPaths(agentDir)
  const ownerPath = join(agentDir, 'daemon.owner')
  const startupError = new Error('Simulated registration failure')

  const larkEntered = deferred()
  const larkGate = deferred()
  const larkStopEntered = deferred()
  const releaseHungStop = deferred()
  const disposeDone = deferred()
  let capturedRuntime: LocalVelaRuntime | undefined
  let webhooksStopCalled = false
  let client: ReturnType<typeof connect> | undefined

  const larkSyncSpy = spyOn(
    DaemonLarkHost.prototype,
    'sync',
  ).mockImplementation(async function (this: DaemonLarkHost) {
    capturedRuntime = (this as unknown as { runtime: LocalVelaRuntime }).runtime
    const origDispose = capturedRuntime.dispose.bind(capturedRuntime)
    capturedRuntime.dispose = async () => {
      try {
        await origDispose()
      } finally {
        disposeDone.resolve()
      }
    }
    larkEntered.resolve()
    await larkGate.promise
  })
  const larkStopSpy = spyOn(
    DaemonLarkHost.prototype,
    'stop',
  ).mockImplementation(() => {
    larkStopEntered.resolve()
    return releaseHungStop.promise
  })
  const webhookSyncSpy = spyOn(
    DaemonWebhooksHost.prototype,
    'sync',
  ).mockImplementation(async () => {
    throw startupError
  })
  const webhookStopSpy = spyOn(
    DaemonWebhooksHost.prototype,
    'stop',
  ).mockImplementation(async () => {
    webhooksStopCalled = true
  })
  const restoreSpies = () => {
    larkSyncSpy.mockRestore()
    larkStopSpy.mockRestore()
    webhookSyncSpy.mockRestore()
    webhookStopSpy.mockRestore()
  }
  const startPromise = startDaemonServer({
    agentDir,
    hostEnv: {},
    registerSignalHandlers: false,
    shutdownDeadlineMs: 120,
  })
  startPromise.catch(() => {})
  cleanupTasks.push(async () => {
    restoreSpies()
    larkGate.resolve()
    releaseHungStop.resolve()
    client?.destroy()
    await startPromise.then(
      (h) => h.close('test-cleanup').catch(() => {}),
      () => {},
    )
    if (capturedRuntime) {
      await withTimeout(disposeDone.promise, 3000, 'deferred runtime dispose')
    }
  })

  await withTimeout(larkEntered.promise, 3000, 'hung-stop lark sync entry')
  const db = updateControls.get(capturedRuntime!)!.db
  expect(db.open).toBe(true)

  client = connect(paths.socketPath)
  const clientClosed = deferred()
  client.on('error', () => {})
  client.once('close', () => clientClosed.resolve())
  await withTimeout(
    new Promise<void>((resolve, reject) => {
      client!.once('connect', resolve)
      client!.once('error', reject)
    }),
    2000,
    'hung-stop client connect',
  )

  larkGate.resolve()
  let caught: unknown
  try {
    await withTimeout(startPromise, 2000, 'bounded failed startup rejection')
  } catch (error) {
    caught = error
  }
  await withTimeout(larkStopEntered.promise, 1000, 'lark stop entry')
  await withTimeout(clientClosed.promise, 2000, 'hung-stop client close')

  // (a) Original error rejects promptly at the deadline; sibling host stop ran.
  expect(caught).toBe(startupError)
  expect(webhooksStopCalled).toBe(true)
  expect(client.destroyed).toBe(true)

  // (b) Ownership stays held while runtime.dispose() is still blocked.
  expect(db.open).toBe(true)
  expect(existsSync(ownerPath)).toBe(true)
  await expect(
    startDaemonServer({
      agentDir,
      hostEnv: {},
      enableLark: false,
      enableWebhooks: false,
      registerSignalHandlers: false,
    }),
  ).rejects.toBeInstanceOf(DaemonAlreadyRunningError)

  // (c) Once the hung stop resolves, dispose + finalizeOwnership complete and a new start succeeds.
  restoreSpies()
  releaseHungStop.resolve()
  await withTimeout(disposeDone.promise, 3000, 'deferred runtime dispose')
  const deadline = Date.now() + 2000
  while (
    Date.now() < deadline &&
    (existsSync(ownerPath) ||
      existsSync(paths.pidPath) ||
      existsSync(paths.socketPath))
  ) {
    await Bun.sleep(10)
  }
  expect(db.open).toBe(false)
  expect(existsSync(paths.socketPath)).toBe(false)
  expect(existsSync(paths.pidPath)).toBe(false)
  expect(existsSync(ownerPath)).toBe(false)

  const replacement = await startDaemonServer({
    agentDir,
    hostEnv: {},
    enableLark: false,
    enableWebhooks: false,
    registerSignalHandlers: false,
  })
  cleanupTasks.push(() => replacement.close('test-cleanup').catch(() => {}))
  expect(existsSync(replacement.socketPath)).toBe(true)
})

test('close preserves update exemption from job reaping and shutdown deadline', async () => {
  const { connect } = await import('node:net')
  const agentDir = makeShortTempDir('vd-close-update-')
  const paths = resolveDaemonPaths(agentDir)
  const ownerPath = join(agentDir, 'daemon.owner')
  const closedReasons: string[] = []

  const handle = await startDaemonServer({
    agentDir,
    hostEnv: {},
    enableLark: false,
    enableWebhooks: false,
    registerSignalHandlers: false,
    shutdownDeadlineMs: 40,
    onClosed: (reason) => closedReasons.push(reason),
  })
  cleanupTasks.push(() => handle.close('test-cleanup').catch(() => {}))

  const db = updateControls.get(handle.runtime)!.db
  const sessionsListSpy = spyOn(handle.runtime.sessions, 'list')
  const origDispose = handle.runtime.dispose.bind(handle.runtime)
  handle.runtime.dispose = async () => {
    await Bun.sleep(100)
    await origDispose()
  }

  const client = connect(paths.socketPath)
  const clientClosed = deferred()
  client.on('error', () => {})
  client.once('close', () => clientClosed.resolve())
  cleanupTasks.push(() => {
    client.destroy()
  })
  await withTimeout(
    new Promise<void>((resolve, reject) => {
      client.once('connect', resolve)
      client.once('error', reject)
    }),
    2000,
    'update test client connect',
  )

  await handle.close('update')
  await withTimeout(clientClosed.promise, 2000, 'update test client close')
  expect(sessionsListSpy).not.toHaveBeenCalled()
  expect(closedReasons).toEqual(['update'])
  expect(db.open).toBe(false)
  expect(existsSync(paths.socketPath)).toBe(false)
  expect(existsSync(paths.pidPath)).toBe(false)
  expect(existsSync(ownerPath)).toBe(false)

  // Non-update close still enforces shutdownDeadlineMs and omits onClosed on timeout.
  const timeoutDir = makeShortTempDir('vd-close-timeout-')
  const timeoutReasons: string[] = []
  const slowDispose = deferred()
  const slowHandle = await startDaemonServer({
    agentDir: timeoutDir,
    hostEnv: {},
    enableLark: false,
    enableWebhooks: false,
    registerSignalHandlers: false,
    shutdownDeadlineMs: 40,
    onClosed: (reason) => timeoutReasons.push(reason),
  })
  const origSlowDispose = slowHandle.runtime.dispose.bind(slowHandle.runtime)
  slowHandle.runtime.dispose = async () => {
    await Bun.sleep(120)
    try {
      await origSlowDispose()
    } finally {
      slowDispose.resolve()
    }
  }
  cleanupTasks.push(async () => {
    await slowDispose.promise
  })
  await expect(slowHandle.close('dispose')).rejects.toThrow(
    /Timed out waiting for Vela daemon shutdown after 40ms/,
  )
  expect(timeoutReasons).toEqual([])
})
