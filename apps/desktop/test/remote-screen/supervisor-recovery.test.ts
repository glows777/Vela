import { afterEach, describe, expect, test } from 'bun:test'
import type {
  ScreenHostAdapterCallbacks,
  ScreenHostCommandMeta,
} from '../../src/main/remote-screen/host-ipc.ts'
import {
  createScreenHostSupervisor,
  type ScreenHostSupervisor,
  type ScreenHostSupervisorOptions,
  type ScreenViewerTransport,
} from '../../src/main/remote-screen/supervisor.ts'
import type {
  ScreenHostMessage,
  ScreenViewerMessage,
} from '../../src/shared/screen-protocol.ts'
import {
  cleanupTrackedTempDirs,
  makeTrackedTempDir,
} from '../support/fixtures.ts'

type RecordedCmd = {
  viewerId: string
  message: ScreenViewerMessage
  meta?: ScreenHostCommandMeta
}

const supervisors: ScreenHostSupervisor[] = []
const dirs: string[] = []

afterEach(async () => {
  while (supervisors.length > 0) await supervisors.pop()?.dispose()
  cleanupTrackedTempDirs(dirs)
})

function buildStatus(
  patch: Partial<Extract<ScreenHostMessage, { type: 'status' }>> = {},
): Extract<ScreenHostMessage, { type: 'status' }> {
  return {
    type: 'status',
    displayId: 1,
    width: 1512,
    height: 982,
    scale: 2,
    mode: 'display',
    locked: false,
    displays: [],
    windows: true,
    phoneDisplay: { active: false, supported: true },
    privacyScreen: { state: 'off', supported: true },
    audio: false,
    codecs: ['h265_444', 'h265', 'h264_high'],
    ...patch,
  }
}

function createHarness(
  tag: string,
  opts: Omit<ScreenHostSupervisorOptions, 'adapter' | 'runtimeDir'> & {
    initialStatus?: Extract<ScreenHostMessage, { type: 'status' }>
    onStartExtra?: (cbs: ScreenHostAdapterCallbacks) => void
  } = {},
) {
  const runtimeDir = makeTrackedTempDir(dirs, `vela-sup-${tag}-`)
  const commands: RecordedCmd[] = []
  let callbacks: ScreenHostAdapterCallbacks | null = null
  const supervisor = createScreenHostSupervisor({
    ...opts,
    runtimeDir,
    adapter: {
      async start(_ipc, cbs) {
        callbacks = cbs
        cbs.onMessage(opts.initialStatus ?? buildStatus())
        opts.onStartExtra?.(cbs)
      },
      sendCommand(viewerId, message, meta) {
        commands.push({ viewerId, message, meta })
      },
      async stop() {
        callbacks = null
      },
    },
  })
  supervisors.push(supervisor)

  const attach = async (id: string) => {
    const inbox: ScreenHostMessage[] = []
    const transport: ScreenViewerTransport = {
      id,
      connectParams: { binary: true, ack: true },
      sendJson: (m) => inbox.push(m),
      sendBinary: () => {},
      close: () => {},
    }
    await supervisor.attachViewer(transport)
    return { inbox, transport }
  }

  return {
    supervisor,
    commands,
    attach,
    emit: (msg: ScreenHostMessage, targetViewerId?: string) =>
      callbacks!.onMessage(msg, targetViewerId),
  }
}

async function pollUntil(check: () => boolean, limitMs = 1500): Promise<void> {
  const end = Date.now() + limitMs
  while (Date.now() < end) {
    if (check()) return
    await new Promise<void>((r) => setTimeout(r, 15))
  }
  throw new Error('Timed out waiting for supervisor condition')
}

describe('ScreenHostSupervisor recovery, Retina scaling, windows replay, pulse dedup & multi-viewer rtc_stop', () => {
  test('recovers degraded -> running on clean status and re-enables 6s stall watchdog', async () => {
    let clock = 10_000
    const h = createHarness('degraded', {
      pulseIntervalMs: 25,
      stallTimeoutMs: 6_000,
      nowFn: () => clock,
    })
    const v1 = await h.attach('v1')
    expect(h.supervisor.getDiagSnapshot().hostState).toBe('running')

    h.emit(buildStatus({ error: 'capture source not found' }))
    expect(h.supervisor.getDiagSnapshot().hostState).toBe('degraded')
    expect(h.supervisor.getDiagSnapshot().lastError).toContain(
      'capture source not found',
    )

    h.emit(buildStatus({ error: undefined }))
    expect(h.supervisor.getDiagSnapshot().hostState).toBe('running')
    expect(h.supervisor.getDiagSnapshot().lastError).toBeUndefined()

    clock += 6_500
    await pollUntil(() =>
      v1.inbox.some((m) => m.type === 'rtc' && m.state === 'stalled'),
    )
    expect(h.supervisor.getDiagSnapshot().stalled).toBe(true)
  })

  test('computes physical pixel srcWidth/srcHeight from status.scale (2x Retina) with <=0 fallback to 1', async () => {
    const h = createHarness('scale', {
      initialStatus: buildStatus({ width: 1512, height: 982, scale: 2 }),
    })
    await h.attach('v1')

    await h.supervisor.handleViewerMessage('v1', {
      type: 'rtc_start',
      view: { w: 3024, h: 1964 },
      quality: { fps: 60, kbps: 20_000, maxShort: 2160 },
      codecs: ['h264_high'],
    })
    expect(h.commands[0]?.meta?.limits?.width).toBe(3024)
    expect(h.commands[0]?.meta?.limits?.height).toBe(1964)

    h.emit(buildStatus({ width: 1280, height: 720, scale: 0 }))
    await h.supervisor.handleViewerMessage('v1', {
      type: 'rtc_quality',
      view: { w: 2560, h: 1440 },
      quality: { fps: 60, maxShort: 2160 },
    })
    expect(h.commands[1]?.meta?.limits?.width).toBe(1280)
    expect(h.commands[1]?.meta?.limits?.height).toBe(720)
  })

  test('starts HEVC 4:4:4 1.5s fallback only after rtc connected, preserves audio, and never downgrades plain h265', async () => {
    let clock = 50_000
    const h = createHarness('hevc444', {
      hostSupportsHevc: true,
      hostSupportsHevc444: true,
      pulseIntervalMs: 25,
      stallTimeoutMs: 60_000,
      nowFn: () => clock,
    })
    await h.attach('v1')
    await h.attach('v2')

    await h.supervisor.handleViewerMessage('v1', {
      type: 'rtc_start',
      audio: true,
      codecs: ['h265_444', 'h265', 'h264_high'],
      hevc444: true,
    })
    await h.supervisor.handleViewerMessage('v2', {
      type: 'rtc_start',
      audio: false,
      codecs: ['h265', 'h264_high'],
      hevc444: false,
    })

    // 4s before rtc connected -> zero fallbacks triggered.
    clock += 4_000
    await new Promise<void>((r) => setTimeout(r, 70))
    const rtcStarts = () =>
      h.commands.filter((c) => c.message.type === 'rtc_start')
    expect(rtcStarts()).toHaveLength(2)

    // Both enter connected; after 1.6s only v1 (h265_444) downgrades to h265 keeping audio=true.
    h.emit({ type: 'rtc', state: 'connected', codec: 'h265_444' }, 'v1')
    h.emit({ type: 'rtc', state: 'connected', codec: 'h265' }, 'v2')
    clock += 1_600
    await pollUntil(() => rtcStarts().length === 3)

    const fallback = rtcStarts()[2]!
    expect(fallback.viewerId).toBe('v1')
    expect(fallback.message).toMatchObject({
      type: 'rtc_start',
      audio: true,
      codecs: ['h265'],
      hevc444: false,
    })

    // Another 5s on plain h265 -> never falls back again.
    clock += 5_000
    await new Promise<void>((r) => setTimeout(r, 70))
    expect(rtcStarts()).toHaveLength(3)

    // v3 requests hevc444, connects, then enters reconnecting/failed -> timer pauses & cancels cleanly.
    await h.attach('v3')
    await h.supervisor.handleViewerMessage('v3', {
      type: 'rtc_start',
      audio: false,
      codecs: ['h265_444', 'h264_high'],
      hevc444: true,
    })
    h.emit({ type: 'rtc', state: 'connected', codec: 'h265_444' }, 'v3')
    clock += 1_000
    h.emit({ type: 'rtc', state: 'reconnecting' }, 'v3')
    clock += 2_000
    await new Promise<void>((r) => setTimeout(r, 60))
    expect(rtcStarts()).toHaveLength(4)
    h.emit({ type: 'rtc', state: 'failed', reason: 'ice_failed' }, 'v3')
    clock += 2_000
    await new Promise<void>((r) => setTimeout(r, 60))
    expect(rtcStarts()).toHaveLength(4)

    // v4 requests hevc444 but SDP negotiates h264_high -> tracker disarms and never triggers fallback.
    await h.attach('v4')
    await h.supervisor.handleViewerMessage('v4', {
      type: 'rtc_start',
      audio: false,
      codecs: ['h265_444', 'h264_high'],
      hevc444: true,
    })
    h.emit({ type: 'rtc', state: 'connected', codec: 'h264_high' }, 'v4')
    clock += 3_000
    await new Promise<void>((r) => setTimeout(r, 60))
    expect(rtcStarts()).toHaveLength(5)
  })

  test('replays cached windows to 2nd viewer, deduplicates live host pulse, and sends rtc_stop on multi-viewer disconnect', async () => {
    const clock = 20_000
    const h = createHarness('multi', {
      pulseIntervalMs: 30,
      stallTimeoutMs: 6_000,
      nowFn: () => clock,
      onStartExtra: (cbs) => {
        cbs.onMessage({
          type: 'windows',
          windows: [
            {
              id: 101,
              pid: 500,
              app: 'Vela',
              title: 'Workspace',
              bounds: { x: 0, y: 25, width: 1200, height: 800 },
              displayId: 1,
              focused: true,
            },
          ],
        })
      },
    })

    const v1 = await h.attach('v1')
    const v2 = await h.attach('v2')
    const replayed = v2.inbox.find((m) => m.type === 'windows')
    expect(replayed).toMatchObject({
      type: 'windows',
      windows: [{ id: 101 }],
    })

    const beforePulses = v1.inbox.filter((m) => m.type === 'pulse').length
    h.emit({
      type: 'pulse',
      seq: 10,
      frames: 30,
      captureAgeMs: 8,
      timestampMs: clock,
    })
    // Non-increasing host pulse seq (e.g. after fallback pulse or host restart) is rewritten monotonically.
    h.emit({
      type: 'pulse',
      seq: 2,
      frames: 31,
      captureAgeMs: 5,
      timestampMs: clock + 10,
    })
    await new Promise<void>((r) => setTimeout(r, 80))
    const emitted = v1.inbox
      .filter((m) => m.type === 'pulse')
      .slice(beforePulses)
    expect(emitted).toHaveLength(2)
    expect(emitted[0]).toMatchObject({ type: 'pulse', seq: 10 })
    expect(emitted[1]).toMatchObject({ type: 'pulse', seq: 11 })

    await h.supervisor.handleViewerMessage('v1', {
      type: 'rtc_start',
      audio: true,
      codecs: ['h264_high'],
    })
    await h.supervisor.detachViewer('v1')
    expect(
      h.commands.some(
        (c) => c.viewerId === 'v1' && c.message.type === 'rtc_stop',
      ),
    ).toBe(true)
    expect(h.supervisor.getActiveViewerCount()).toBe(1)

    // Detach last viewer -> host stops and pulseSeq resets cleanly on next start.
    await h.supervisor.detachViewer('v2')
    const v3 = await h.attach('v3')
    h.emit({
      type: 'pulse',
      seq: 1,
      frames: 1,
      captureAgeMs: 4,
      timestampMs: clock + 20,
    })
    expect(v3.inbox.find((m) => m.type === 'pulse')).toMatchObject({
      type: 'pulse',
      seq: 1,
    })
  })
})
