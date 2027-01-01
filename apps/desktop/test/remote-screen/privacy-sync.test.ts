import { afterEach, describe, expect, test } from 'bun:test'
import type {
  ScreenHostAdapterCallbacks,
  ScreenHostCommandMeta,
} from '../../src/main/remote-screen/host-ipc.ts'
import {
  createScreenHostSupervisor,
  type ScreenHostSupervisor,
} from '../../src/main/remote-screen/supervisor.ts'
import type {
  ScreenHostMessage,
  ScreenViewerMessage,
} from '../../src/shared/screen-protocol.ts'
import {
  cleanupTrackedTempDirs,
  makeTrackedTempDir,
} from '../support/fixtures.ts'

function buildStatus(
  privacyScreen: Extract<
    ScreenHostMessage,
    { type: 'status' }
  >['privacyScreen'],
  locked = false,
): Extract<ScreenHostMessage, { type: 'status' }> {
  return {
    type: 'status',
    displayId: 1,
    width: 1920,
    height: 1080,
    scale: 2,
    mode: locked ? 'locked' : 'display',
    locked,
    displays: [],
    windows: true,
    phoneDisplay: { active: false, supported: true },
    privacyScreen,
    audio: false,
    codecs: ['h264_high'],
  }
}

const activeSupervisors: ScreenHostSupervisor[] = []
const tempDirs: string[] = []

afterEach(async () => {
  for (const sup of activeSupervisors.splice(0)) {
    await sup.dispose()
  }
  cleanupTrackedTempDirs(tempDirs)
})

describe('ScreenHostSupervisor bidirectional privacy curtain sync', () => {
  test('syncs host-driven on/off/unsupported states, drives renew-only heartbeat loop, and halts on local_escape, ttl_expired, and lock', async () => {
    const runtimeDir = makeTrackedTempDir(tempDirs, 'vela-screen-priv-sync-')
    const commands: Array<{
      viewerId: string
      message: ScreenViewerMessage
      meta?: ScreenHostCommandMeta
    }> = []
    let cbs: ScreenHostAdapterCallbacks | null = null

    const sup = createScreenHostSupervisor({
      runtimeDir,
      privacyTtlMs: 240,
      adapter: {
        async start(_ipc, callbacks) {
          cbs = callbacks
          callbacks.onMessage(
            buildStatus({ state: 'off', supported: true, ttlMs: 8000 }),
          )
        },
        sendCommand(viewerId, message, meta) {
          commands.push({ viewerId, message, meta })
        },
        async stop() {
          cbs = null
        },
      },
    })
    activeSupervisors.push(sup)

    const received: ScreenHostMessage[] = []
    await sup.attachViewer({
      id: 'pv1',
      connectParams: { binary: true, ack: true },
      sendJson: (m) => received.push(m),
      sendBinary: () => {},
      close: () => {},
    })

    // 1. Viewer requests privacy_screen -> proving; unrelated status with state='off' and no reason must not clobber proving
    await sup.handleViewerMessage('pv1', { type: 'privacy_screen', on: true })
    expect(sup.getDiagSnapshot().privacyState).toBe('proving')
    cbs!.onMessage(buildStatus({ state: 'off', supported: true }))
    expect(sup.getDiagSnapshot().privacyState).toBe('proving')

    // 2. Host completes 4x4 checkerboard self-proof & broadcasts state='on' -> syncs to 'on' & starts heartbeat loop
    cbs!.onMessage(buildStatus({ state: 'on', supported: true, ttlMs: 8000 }))
    expect(sup.getDiagSnapshot().privacyState).toBe('on')
    const onStatus = received.at(-1) as Extract<
      ScreenHostMessage,
      { type: 'status' }
    >
    expect(onStatus.privacyScreen.state).toBe('on')
    expect(onStatus.privacyScreen.supported).toBe(true)

    await new Promise<void>((resolve, reject) => {
      const deadline = Date.now() + 1_500
      const check = () => {
        if (commands.some((c) => c.meta?.privacyHeartbeat === true)) {
          resolve()
          return
        }
        if (Date.now() > deadline) {
          reject(new Error('Timed out waiting for privacyHeartbeat command'))
          return
        }
        setTimeout(check, 15)
      }
      check()
    })

    // 3. Host reports local_escape -> supervisor syncs to 'off' with reason and stops heartbeat loop
    cbs!.onMessage(
      buildStatus({ state: 'off', supported: true, reason: 'local_escape' }),
    )
    expect(sup.getDiagSnapshot().privacyState).toBe('off')
    const escaped = received.at(-1) as Extract<
      ScreenHostMessage,
      { type: 'status' }
    >
    expect(escaped.privacyScreen.state).toBe('off')
    expect(escaped.privacyScreen.reason).toBe('local_escape')
    const beatsAfterEscape = commands.filter(
      (c) => c.meta?.privacyHeartbeat,
    ).length
    await new Promise<void>((r) => setTimeout(r, 120))
    expect(commands.filter((c) => c.meta?.privacyHeartbeat).length).toBe(
      beatsAfterEscape,
    )

    // 4. Host reports ttl_expired cleanly
    cbs!.onMessage(buildStatus({ state: 'on', supported: true }))
    expect(sup.getDiagSnapshot().privacyState).toBe('on')
    cbs!.onMessage(
      buildStatus({ state: 'off', supported: true, reason: 'ttl_expired' }),
    )
    expect(sup.getDiagSnapshot().privacyState).toBe('off')

    // 5. Lock lowers curtain WITHOUT echoing privacy_screen{on:false} back to host (preserves screen_locked);
    //    unlock never auto-raises.
    cbs!.onMessage(buildStatus({ state: 'on', supported: true }))
    expect(sup.getDiagSnapshot().privacyState).toBe('on')
    const disablesBeforeLock = commands.filter(
      (c) => c.message.type === 'privacy_screen' && c.message.on === false,
    ).length
    cbs!.onMessage(
      buildStatus(
        { state: 'off', supported: true, reason: 'screen_locked' },
        true,
      ),
    )
    expect(sup.getDiagSnapshot().privacyState).toBe('off')
    expect(
      (received.at(-1) as Extract<ScreenHostMessage, { type: 'status' }>)
        .privacyScreen.reason,
    ).toBe('screen_locked')
    expect(
      commands.filter(
        (c) => c.message.type === 'privacy_screen' && c.message.on === false,
      ).length,
    ).toBe(disablesBeforeLock)
    cbs!.onMessage(buildStatus({ state: 'off', supported: true }, false))
    expect(sup.getDiagSnapshot().privacyState).toBe('off')

    // 6. Viewer-requested disable sends exactly ONE privacy_screen{on:false} command (no duplicate).
    cbs!.onMessage(buildStatus({ state: 'on', supported: true }))
    const disablesBeforeViewerOff = commands.filter(
      (c) => c.message.type === 'privacy_screen' && c.message.on === false,
    ).length
    await sup.handleViewerMessage('pv1', { type: 'privacy_screen', on: false })
    expect(
      commands.filter(
        (c) => c.message.type === 'privacy_screen' && c.message.on === false,
      ).length,
    ).toBe(disablesBeforeViewerOff + 1)

    // 7. Host reports unsupported -> preserves supported=false & reason, then recovers cleanly
    //    when a live or restarted host reports supported=true (state='off').
    cbs!.onMessage(
      buildStatus({
        state: 'unsupported',
        supported: false,
        reason: 'checkerboard_leaked_into_capture:16/16',
      }),
    )
    expect(sup.getDiagSnapshot().privacyState).toBe('unsupported')
    const unsp = received.at(-1) as Extract<
      ScreenHostMessage,
      { type: 'status' }
    >
    expect(unsp.privacyScreen.supported).toBe(false)
    expect(unsp.privacyScreen.reason).toBe(
      'checkerboard_leaked_into_capture:16/16',
    )
    cbs!.onMessage(buildStatus({ state: 'off', supported: true, ttlMs: 240 }))
    expect(sup.getDiagSnapshot().privacyState).toBe('off')
    const recovered = received.at(-1) as Extract<
      ScreenHostMessage,
      { type: 'status' }
    >
    expect(recovered.privacyScreen.supported).toBe(true)

    // 8. Host reporting a shorter ttlMs dynamically speeds up the supervisor heartbeat loop.
    const beatsBeforeShortTtl = commands.filter(
      (c) => c.meta?.privacyHeartbeat,
    ).length
    cbs!.onMessage(buildStatus({ state: 'on', supported: true, ttlMs: 200 }))
    await new Promise<void>((resolve, reject) => {
      const deadline = Date.now() + 500
      const check = () => {
        if (
          commands.filter((c) => c.meta?.privacyHeartbeat).length >
          beatsBeforeShortTtl
        ) {
          resolve()
          return
        }
        if (Date.now() > deadline) {
          reject(new Error('Expected faster heartbeat for shorter host ttlMs'))
          return
        }
        setTimeout(check, 15)
      }
      check()
    })

    // 9. Detaching the last viewer stops the host and resets privacyPolicy out of unsupported on restart.
    cbs!.onMessage(
      buildStatus({ state: 'unsupported', supported: false, reason: 'tmp' }),
    )
    expect(sup.getDiagSnapshot().privacyState).toBe('unsupported')
    await sup.detachViewer('pv1')
    await sup.attachViewer({
      id: 'pv2',
      connectParams: { binary: true, ack: true },
      sendJson: () => {},
      sendBinary: () => {},
      close: () => {},
    })
    expect(sup.getDiagSnapshot().privacyState).toBe('off')
  })

  test('lowers privacy curtain immediately when last viewer detaches during pending relock grace', async () => {
    const runtimeDir = makeTrackedTempDir(tempDirs, 'vela-screen-priv-grace-')
    const commands: Array<{
      viewerId: string
      message: ScreenViewerMessage
      meta?: ScreenHostCommandMeta
    }> = []
    let cbs: ScreenHostAdapterCallbacks | null = null

    const sup = createScreenHostSupervisor({
      runtimeDir,
      relockEnabled: true,
      relockGraceMs: 5_000,
      privacyTtlMs: 2_000,
      adapter: {
        async start(_ipc, callbacks) {
          cbs = callbacks
          callbacks.onMessage(buildStatus({ state: 'off', supported: true }))
        },
        sendCommand(viewerId, message, meta) {
          commands.push({ viewerId, message, meta })
          if (message.type === 'unlock') {
            cbs?.onMessage(
              { type: 'unlock_result', status: 'unlocked' },
              viewerId,
            )
          }
        },
        async stop() {
          cbs = null
        },
      },
    })
    activeSupervisors.push(sup)

    await sup.attachViewer({
      id: 'vg1',
      connectParams: { binary: true, ack: true },
      sendJson: () => {},
      sendBinary: () => {},
      close: () => {},
    })
    await sup.handleViewerMessage('vg1', { type: 'unlock', password: 'pw' })
    cbs!.onMessage(buildStatus({ state: 'on', supported: true }))
    expect(sup.getDiagSnapshot().privacyState).toBe('on')

    await sup.detachViewer('vg1')
    expect(sup.getDiagSnapshot().privacyState).toBe('off')
    expect(
      commands.some(
        (c) => c.message.type === 'privacy_screen' && c.message.on === false,
      ),
    ).toBe(true)
  })
})
