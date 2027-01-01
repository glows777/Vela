import { afterEach, describe, expect, test } from 'bun:test'
import { chmodSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  allocateScreenHostIpcConfig,
  cleanupScreenHostIpcConfig,
  type ScreenHostIpcConfig,
} from '../../src/main/remote-screen/host-ipc.ts'
import {
  createDefaultScreenHostAdapter,
  createNativeScreenHostAdapter,
  resolveScreenHostBinaryPath,
} from '../../src/main/remote-screen/native-host-adapter.ts'
import {
  decodeScreenBinaryFrame,
  encodeScreenBinaryFrame,
  type ScreenHostMessage,
} from '../../src/shared/screen-protocol.ts'
import { waitFor } from '../herdr-fake-core.ts'
import {
  cleanupTrackedTempDirs,
  makeTrackedTempDir,
} from '../support/fixtures.ts'

const SAMPLE_JPEG = new Uint8Array([
  0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0xff, 0xd9,
])

const trackedDirs: string[] = []
const trackedIpcs: ScreenHostIpcConfig[] = []
const trackedStops: Array<() => Promise<void>> = []

afterEach(async () => {
  await Promise.all(
    trackedStops.splice(0).map((fn) => fn().catch(() => undefined)),
  )
  for (const ipc of trackedIpcs.splice(0)) cleanupScreenHostIpcConfig(ipc)
  cleanupTrackedTempDirs(trackedDirs)
})

function writeStubScript(dir: string, filename: string, body: string): string {
  const path = join(dir, filename)
  writeFileSync(path, body, 'utf8')
  return path
}

const STUB_HELPER_PREAMBLE = `
import { createConnection } from 'node:net'

function packFrame(kind, payloadBuf) {
  const hdr = Buffer.allocUnsafe(5)
  hdr.writeUInt8(kind, 0)
  hdr.writeUInt32BE(payloadBuf.byteLength, 1)
  return Buffer.concat([hdr, payloadBuf])
}

function packJson(obj) {
  return packFrame(0x01, Buffer.from(JSON.stringify(obj), 'utf8'))
}

function connectArgv() {
  const sockIdx = process.argv.indexOf('--socket')
  if (sockIdx >= 0) return createConnection(process.argv[sockIdx + 1])
  const addrIdx = process.argv.indexOf('--addr')
  if (addrIdx >= 0) {
    const [host, port] = process.argv[addrIdx + 1].split(':')
    return createConnection({ host, port: Number(port) })
  }
  throw new Error('Missing --socket or --addr')
}
`

describe('NativeScreenHostAdapter (L2 UDS/loopback IPC contract)', () => {
  test('resolves binary path in strict priority: env > packaged resources > dev path', () => {
    const dir = makeTrackedTempDir(trackedDirs, 'vela-sh-resolve-')
    const envBin = join(dir, 'env-host')
    const pkgRes = join(dir, 'Resources')
    const pkgBinDir = join(pkgRes, 'bin')
    const pkgBin = join(pkgBinDir, 'vela-screen-host')
    const devBin = join(dir, 'dev-host')

    writeFileSync(envBin, '#!/bin/sh\nexit 0\n')
    writeFileSync(devBin, '#!/bin/sh\nexit 0\n')
    chmodSync(envBin, 0o755)
    chmodSync(devBin, 0o755)

    // Priority 1: VELA_SCREEN_HOST_BIN
    expect(
      resolveScreenHostBinaryPath({
        env: { VELA_SCREEN_HOST_BIN: envBin },
        resourcesPath: pkgRes,
        devBinaryPath: devBin,
      }),
    ).toBe(envBin)

    // Non-executable env override returns null instead of falling through silently
    const nonExec = join(dir, 'non-exec')
    writeFileSync(nonExec, 'data')
    chmodSync(nonExec, 0o644)
    expect(
      resolveScreenHostBinaryPath({
        env: { VELA_SCREEN_HOST_BIN: nonExec },
        resourcesPath: pkgRes,
        devBinaryPath: devBin,
      }),
    ).toBeNull()

    // Priority 2: packaged resources/bin/vela-screen-host
    Bun.spawnSync(['mkdir', '-p', pkgBinDir])
    writeFileSync(pkgBin, '#!/bin/sh\nexit 0\n')
    chmodSync(pkgBin, 0o755)
    expect(
      resolveScreenHostBinaryPath({
        env: {},
        resourcesPath: pkgRes,
        devBinaryPath: devBin,
      }),
    ).toBe(pkgBin)

    // Priority 3: dev binary path when packaged path is absent
    expect(
      resolveScreenHostBinaryPath({
        env: {},
        resourcesPath: join(dir, 'MissingResources'),
        devBinaryPath: devBin,
      }),
    ).toBe(devBin)

    // Returns null when nothing is present
    expect(
      resolveScreenHostBinaryPath({
        env: {},
        resourcesPath: join(dir, 'MissingResources'),
        devBinaryPath: join(dir, 'missing-dev'),
      }),
    ).toBeNull()
  })

  test('rejects wrong IPC token without leaking secret and never passes token in CLI argv', async () => {
    const dir = makeTrackedTempDir(trackedDirs, 'vela-sh-auth-', {
      realpath: true,
    })
    const argvDumpPath = join(dir, 'argv.json')
    const stub = writeStubScript(
      dir,
      'bad-token-stub.mjs',
      `
import { writeFileSync } from 'node:fs'
${STUB_HELPER_PREAMBLE}
writeFileSync(${JSON.stringify(argvDumpPath)}, JSON.stringify({ argv: process.argv, hasEnvToken: Boolean(process.env.VELA_SCREEN_IPC_TOKEN) }))
const sock = connectArgv()
sock.on('connect', () => {
  sock.write(packJson({ type: 'hello', token: '0'.repeat(64), version: '0.18.0', pid: process.pid }))
})
`,
    )

    const ipc = allocateScreenHostIpcConfig('unix', dir)
    trackedIpcs.push(ipc)
    const adapter = createNativeScreenHostAdapter({
      binaryPath: process.execPath,
      extraArgs: ['run', stub],
      handshakeTimeoutMs: 3_000,
    })
    trackedStops.push(() => adapter.stop())

    let errMsg = ''
    try {
      await adapter.start(ipc, {
        onMessage: () => {},
        onBinaryFrame: () => {},
        onError: () => {},
        onExit: () => {},
      })
    } catch (err) {
      errMsg = err instanceof Error ? err.message : String(err)
    }

    expect(errMsg).toContain('token verification failed')
    expect(errMsg).not.toContain(ipc.ephemeralToken)

    const recorded = JSON.parse(await Bun.file(argvDumpPath).text()) as {
      argv: string[]
      hasEnvToken: boolean
    }
    expect(recorded.hasEnvToken).toBe(true)
    expect(recorded.argv.join(' ')).not.toContain(ipc.ephemeralToken)
  })

  test('handles coalesced + byte-split JSON and 9-byte BE binary JPEG frames and bidirectional commands over UDS', async () => {
    const dir = makeTrackedTempDir(trackedDirs, 'vela-sh-frames-', {
      realpath: true,
    })
    const wire1 = encodeScreenBinaryFrame({
      seq: 1,
      width: 1280,
      height: 720,
      jpeg: SAMPLE_JPEG,
    })
    const wire2 = encodeScreenBinaryFrame({
      seq: 2,
      width: 1920,
      height: 1080,
      jpeg: SAMPLE_JPEG,
    })

    const stub = writeStubScript(
      dir,
      'stream-stub.mjs',
      `
${STUB_HELPER_PREAMBLE}
const token = process.env.VELA_SCREEN_IPC_TOKEN || ''
const wire1 = Buffer.from(${JSON.stringify([...wire1])})
const wire2 = Buffer.from(${JSON.stringify([...wire2])})
const sock = connectArgv()

const statusMsg = {
  type: 'msg',
  message: {
    type: 'status',
    displayId: 1,
    width: 1920,
    height: 1080,
    scale: 2,
    mode: 'display',
    locked: false,
    displays: [{ id: 1, name: 'Main', width: 1920, height: 1080, scale: 2, primary: true }],
    windows: true,
    phoneDisplay: { active: false, supported: false },
    privacyScreen: { state: 'unsupported', supported: false, reason: 'not_implemented_yet' },
    audio: false,
    codecs: ['h265_444', 'h265', 'h264_high', 'h264_conhigh', 'jpeg'],
  },
}

sock.on('connect', () => {
  // 1. Coalesce hello + status + binary JPEG frame 1 in a single write() call.
  const coalesced = Buffer.concat([
    packJson({ type: 'hello', token, version: '0.18.0', pid: process.pid }),
    packJson(statusMsg),
    packFrame(0x02, wire1),
  ])
  sock.write(coalesced)

  // 2. Split binary JPEG frame 2 + targeted rtc_offer across tiny 4-byte chunks.
  const splitBuf = Buffer.concat([
    packFrame(0x02, wire2),
    packJson({
      type: 'msg',
      targetViewerId: 'viewer-42',
      message: { type: 'rtc_offer', sdp: 'v=0\\r\\n', codec: 'h264_high', motionChannelId: 100 },
    }),
  ])
  let offset = 0
  const drip = () => {
    if (offset >= splitBuf.length) return
    sock.write(splitBuf.subarray(offset, offset + 4))
    offset += 4
    setTimeout(drip, 2)
  }
  setTimeout(drip, 10)
})

let rx = Buffer.alloc(0)
sock.on('data', (chunk) => {
  rx = Buffer.concat([rx, chunk])
  while (rx.length >= 5) {
    const len = rx.readUInt32BE(1)
    if (rx.length < 5 + len) break
    const payload = rx.subarray(5, 5 + len).toString('utf8')
    rx = rx.subarray(5 + len)
    const env = JSON.parse(payload)
    if (env.type === 'shutdown') {
      sock.end(() => process.exit(0))
      return
    }
    if (env.type === 'cmd' && env.message?.type === 'unlock') {
      sock.write(packJson({
        type: 'msg',
        targetViewerId: env.viewerId,
        message: { type: 'unlock_result', status: 'error', message: 'unlock_not_implemented_yet' },
      }))
    }
  }
})
`,
    )

    const ipc = allocateScreenHostIpcConfig('unix', dir)
    trackedIpcs.push(ipc)
    const adapter = createNativeScreenHostAdapter({
      binaryPath: process.execPath,
      extraArgs: ['run', stub],
    })
    trackedStops.push(() => adapter.stop())

    const messages: Array<{ msg: ScreenHostMessage; viewerId?: string }> = []
    const frames: ReturnType<typeof decodeScreenBinaryFrame>[] = []
    const errors: Error[] = []

    await adapter.start(ipc, {
      onMessage: (msg, viewerId) =>
        messages.push({ msg: msg as ScreenHostMessage, viewerId }),
      onBinaryFrame: (wire) => frames.push(decodeScreenBinaryFrame(wire)),
      onError: (err) => errors.push(err),
      onExit: () => {},
    })

    await waitFor(
      () =>
        frames.length === 2 && messages.some((m) => m.msg.type === 'rtc_offer'),
      3_000,
      'coalesced and byte-split frames received',
    )

    expect(errors).toEqual([])
    expect(frames[0]!.seq).toBe(1)
    expect(frames[0]!.width).toBe(1280)
    expect(frames[1]!.seq).toBe(2)
    expect(frames[1]!.width).toBe(1920)
    const offer = messages.find((m) => m.msg.type === 'rtc_offer')
    expect(offer?.viewerId).toBe('viewer-42')

    await adapter.sendCommand('viewer-42', {
      type: 'unlock',
      password: 'never-echoed-secret',
    })
    await waitFor(
      () => messages.some((m) => m.msg.type === 'unlock_result'),
      2_000,
      'unlock_result received',
    )
    const unlockRes = messages.find((m) => m.msg.type === 'unlock_result')
    expect(unlockRes?.viewerId).toBe('viewer-42')
    expect(unlockRes?.msg).toEqual({
      type: 'unlock_result',
      status: 'error',
      message: 'unlock_not_implemented_yet',
    })

    await adapter.stop()
  })

  test('supports loopback transport, probePermissions (valid + fail-loud), and SIGKILL fallback on unresponsive child', async () => {
    const dir = makeTrackedTempDir(trackedDirs, 'vela-sh-ops-', {
      realpath: true,
    })
    const pidFile = join(dir, 'stub.pid')

    const stub = writeStubScript(
      dir,
      'ops-stub.mjs',
      `
import { writeFileSync } from 'node:fs'
${STUB_HELPER_PREAMBLE}
if (process.argv.includes('--probe-permissions')) {
  if (process.env.STUB_BAD_PROBE === '1') {
    console.log('not-json')
    process.exit(0)
  }
  console.log(JSON.stringify({ screenRecording: 'granted', accessibility: 'denied' }))
  process.exit(0)
}
writeFileSync(${JSON.stringify(pidFile)}, String(process.pid))
process.on('SIGTERM', () => { /* intentionally ignore SIGTERM to exercise SIGKILL fallback */ })
const token = process.env.VELA_SCREEN_IPC_TOKEN || ''
const sock = connectArgv()
sock.on('connect', () => {
  sock.write(packJson({ type: 'hello', token, version: '0.18.0', pid: process.pid }))
})
setInterval(() => {}, 10_000)
`,
    )

    const adapter = createNativeScreenHostAdapter({
      binaryPath: process.execPath,
      extraArgs: ['run', stub],
      waitForInitialStatus: false,
      gracefulShutdownMs: 60,
      sigkillTimeoutMs: 120,
    })
    trackedStops.push(() => adapter.stop())

    const perms = await adapter.probePermissions!()
    expect(perms).toEqual({
      screenRecording: 'granted',
      accessibility: 'denied',
    })

    // Invalid probe output must fail loudly.
    const prevBad = process.env.STUB_BAD_PROBE
    process.env.STUB_BAD_PROBE = '1'
    try {
      await expect(adapter.probePermissions!()).rejects.toThrow('invalid JSON')
    } finally {
      if (prevBad === undefined) delete process.env.STUB_BAD_PROBE
      else process.env.STUB_BAD_PROBE = prevBad
    }

    // Start over loopback transport, then stop() -> SIGKILL cleans up unresponsive child cleanly.
    const ipc = allocateScreenHostIpcConfig('loopback')
    trackedIpcs.push(ipc)
    await adapter.start(ipc, {
      onMessage: () => {},
      onBinaryFrame: () => {},
      onError: () => {},
      onExit: () => {},
    })

    const stubPid = Number(await Bun.file(pidFile).text())
    expect(Number.isInteger(stubPid) && stubPid > 0).toBe(true)

    const t0 = Date.now()
    await adapter.stop()
    expect(Date.now() - t0).toBeLessThan(2_000)

    // Verify zero zombie / surviving stub process.
    let alive = true
    try {
      process.kill(stubPid, 0)
    } catch {
      alive = false
    }
    expect(alive).toBe(false)
  })

  test('clears child reference after unsolicited host exit so the same adapter can restart cleanly', async () => {
    const dir = makeTrackedTempDir(trackedDirs, 'vela-sh-restart-', {
      realpath: true,
    })
    const stub = writeStubScript(
      dir,
      'self-exit-stub.mjs',
      `
${STUB_HELPER_PREAMBLE}
const token = process.env.VELA_SCREEN_IPC_TOKEN || ''
const sock = connectArgv()
sock.on('connect', () => {
  sock.write(packJson({ type: 'hello', token, version: '0.18.0', pid: process.pid }))
  setTimeout(() => {
    sock.end(() => process.exit(0))
  }, 40)
})
`,
    )

    const adapter = createNativeScreenHostAdapter({
      binaryPath: process.execPath,
      extraArgs: ['run', stub],
      waitForInitialStatus: false,
    })
    trackedStops.push(() => adapter.stop())

    const exits: Array<{ code: number | null; signal: string | null }> = []
    const ipc1 = allocateScreenHostIpcConfig('unix', dir)
    trackedIpcs.push(ipc1)
    await adapter.start(ipc1, {
      onMessage: () => {},
      onBinaryFrame: () => {},
      onError: () => {},
      onExit: (code, signal) => exits.push({ code, signal }),
    })

    await waitFor(() => exits.length === 1, 2_000, 'first unsolicited exit')
    expect(exits[0]).toEqual({ code: 0, signal: null })

    // Restarting the same adapter instance must succeed without throwing "already running".
    const ipc2 = allocateScreenHostIpcConfig('unix', dir)
    trackedIpcs.push(ipc2)
    await adapter.start(ipc2, {
      onMessage: () => {},
      onBinaryFrame: () => {},
      onError: () => {},
      onExit: (code, signal) => exits.push({ code, signal }),
    })
    await waitFor(() => exits.length === 2, 2_000, 'second unsolicited exit')
    expect(exits[1]).toEqual({ code: 0, signal: null })
  })

  test('resolves dev binary across both Vite-bundled (.vite/build) and source (src/main/remote-screen) layouts and selects default adapter cleanly', () => {
    const dir = makeTrackedTempDir(trackedDirs, 'vela-sh-layout-')
    const desktopRoot = join(dir, 'desktop')
    const nativeBinDir = join(desktopRoot, 'native/screen-host/bin')
    const nativeBin = join(nativeBinDir, 'vela-screen-host')
    const viteBuildDir = join(desktopRoot, '.vite/build')
    const sourceModuleDir = join(desktopRoot, 'src/main/remote-screen')
    Bun.spawnSync(['mkdir', '-p', nativeBinDir, viteBuildDir, sourceModuleDir])
    writeFileSync(nativeBin, '#!/bin/sh\nexit 0\n')
    chmodSync(nativeBin, 0o755)

    // 2 levels deep (.vite/build/main.mjs)
    expect(
      resolveScreenHostBinaryPath({
        env: {},
        resourcesPath: join(dir, 'no-resources'),
        moduleDir: viteBuildDir,
      }),
    ).toBe(nativeBin)

    // 3 levels deep (src/main/remote-screen/native-host-adapter.ts)
    expect(
      resolveScreenHostBinaryPath({
        env: {},
        resourcesPath: join(dir, 'no-resources'),
        moduleDir: sourceModuleDir,
      }),
    ).toBe(nativeBin)

    // createDefaultScreenHostAdapter selects native on darwin when binary exists, unavailable otherwise
    const darwinAdapter = createDefaultScreenHostAdapter({
      platform: 'darwin',
      env: {},
      resourcesPath: join(dir, 'no-resources'),
      moduleDir: viteBuildDir,
    })
    expect(typeof darwinAdapter.probePermissions).toBe('function')

    const linuxAdapter = createDefaultScreenHostAdapter({
      platform: 'linux',
      env: {},
      resourcesPath: join(dir, 'no-resources'),
      moduleDir: viteBuildDir,
    })
    expect(linuxAdapter.probePermissions).toBeUndefined()

    const missingBinAdapter = createDefaultScreenHostAdapter({
      platform: 'darwin',
      env: { VELA_SCREEN_HOST_BIN: join(dir, 'missing-bin') },
      resourcesPath: join(dir, 'no-resources'),
      moduleDir: join(dir, 'empty/a/b'),
    })
    expect(missingBinAdapter.probePermissions).toBeUndefined()
  })

  test('cleans up server state when start() fails during listen/config validation so subsequent start() succeeds', async () => {
    const dir = makeTrackedTempDir(trackedDirs, 'vela-sh-listen-fail-', {
      realpath: true,
    })
    const stub = writeStubScript(
      dir,
      'ok-stub.mjs',
      `
${STUB_HELPER_PREAMBLE}
const token = process.env.VELA_SCREEN_IPC_TOKEN || ''
const sock = connectArgv()
sock.on('connect', () => {
  sock.write(packJson({ type: 'hello', token, version: '0.18.0', pid: process.pid }))
})
setInterval(() => {}, 10_000)
`,
    )
    const adapter = createNativeScreenHostAdapter({
      binaryPath: process.execPath,
      extraArgs: ['run', stub],
      waitForInitialStatus: false,
    })
    trackedStops.push(() => adapter.stop())

    const callbacks = {
      onMessage: () => {},
      onBinaryFrame: () => {},
      onError: () => {},
      onExit: () => {},
    }

    // 1. Missing socketPath must reject AND reset server state.
    await expect(
      adapter.start(
        { transport: 'unix', ephemeralToken: 'a'.repeat(64) },
        callbacks,
      ),
    ).rejects.toThrow('requires socketPath')

    // 2. Unwritable / non-existent parent directory listen() failure must reject AND reset server state.
    await expect(
      adapter.start(
        {
          transport: 'unix',
          socketPath: join(dir, 'no-such-parent/h.sock'),
          ephemeralToken: 'b'.repeat(64),
        },
        callbacks,
      ),
    ).rejects.toThrow()

    // 3. Subsequent valid start() on the SAME adapter instance must succeed cleanly.
    const validIpc = allocateScreenHostIpcConfig('unix', dir)
    trackedIpcs.push(validIpc)
    await adapter.start(validIpc, callbacks)
    await adapter.stop()
  })
})
