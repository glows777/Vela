import { afterEach, describe, expect, test } from 'bun:test'
import { existsSync, mkdirSync, statSync } from 'node:fs'
import { createServer } from 'node:net'
import { join } from 'node:path'
import { createFrameBackpressureQueue } from '../../src/main/remote-screen/frame-backpressure.ts'
import {
  createUnavailableScreenHostAdapter,
  type ScreenHostAdapter,
  type ScreenHostAdapterCallbacks,
  type ScreenHostCommandMeta,
  type ScreenHostIpcConfig,
} from '../../src/main/remote-screen/host-ipc.ts'
import { createScreenPrivacyPolicy } from '../../src/main/remote-screen/privacy-policy.ts'
import {
  createScreenRelockPolicy,
  relockWhenViewerLeaves,
} from '../../src/main/remote-screen/relock-policy.ts'
import {
  createScreenHostSupervisor,
  type ScreenHostSupervisor,
  type ScreenViewerTransport,
} from '../../src/main/remote-screen/supervisor.ts'
import {
  buildRegisteredVideoCodecProfiles,
  computeScreenVideoLimits,
  createCodecFallbackTracker,
  HEVC_444_FALLBACK_TIMEOUT_MS,
  negotiateVideoCodecPlan,
} from '../../src/main/remote-screen/video-limits.ts'
import {
  decodeScreenBinaryFrame,
  encodeScreenBinaryFrame,
  hasDisallowedQueryToken,
  isMotionInputMessage,
  parseScreenHostMessage,
  parseScreenViewerMessage,
  parseScreenWsConnectParams,
  redactScreenSecrets,
  SCREEN_FRAME_HEADER_BYTES,
  SCREEN_FRAME_KIND_JPEG,
  SCREEN_FRAME_MAX_JPEG_BYTES,
  type ScreenHostMessage,
  type ScreenViewerMessage,
} from '../../src/shared/screen-protocol.ts'
import {
  cleanupTrackedTempDirs,
  makeTrackedTempDir,
} from '../support/fixtures.ts'

const SAMPLE_JPEG = new Uint8Array([
  0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0xff, 0xd9,
])

function makeBasicStatus(
  overrides: Partial<Extract<ScreenHostMessage, { type: 'status' }>> = {},
): Extract<ScreenHostMessage, { type: 'status' }> {
  return {
    type: 'status',
    displayId: 1,
    width: 1920,
    height: 1080,
    scale: 2,
    mode: 'display',
    locked: false,
    displays: [],
    windows: false,
    phoneDisplay: { active: false, supported: false },
    privacyScreen: { state: 'off', supported: true },
    audio: false,
    codecs: ['h264_high'],
    ...overrides,
  }
}

const activeSupervisors: ScreenHostSupervisor[] = []
const tempDirs: string[] = []

afterEach(async () => {
  for (const supervisor of activeSupervisors.splice(0)) {
    await supervisor.dispose()
  }
  cleanupTrackedTempDirs(tempDirs)
})

describe('Remote Screen shared binary & JSON protocol', () => {
  test('round-trips compact binary JPEG frames with exact 9-byte BE header', () => {
    const wire = encodeScreenBinaryFrame({
      seq: 0x0102_0304,
      width: 1920,
      height: 1080,
      jpeg: SAMPLE_JPEG,
    })

    expect(wire.byteLength).toBe(
      SCREEN_FRAME_HEADER_BYTES + SAMPLE_JPEG.byteLength,
    )
    expect(wire[0]).toBe(SCREEN_FRAME_KIND_JPEG)
    expect(Array.from(wire.subarray(1, 9))).toEqual([
      0x01, 0x02, 0x03, 0x04, 0x07, 0x80, 0x04, 0x38,
    ])

    const decoded = decodeScreenBinaryFrame(wire)
    expect(decoded.seq).toBe(0x0102_0304)
    expect(decoded.width).toBe(1920)
    expect(decoded.height).toBe(1080)
    expect(Array.from(decoded.jpeg)).toEqual(Array.from(SAMPLE_JPEG))
  })

  test('rejects invalid magic, truncation, zero dimensions, non-JPEG SOI, and oversized payloads', () => {
    expect(() =>
      encodeScreenBinaryFrame({
        seq: 1,
        width: 0,
        height: 100,
        jpeg: SAMPLE_JPEG,
      }),
    ).toThrow(RangeError)
    expect(() =>
      encodeScreenBinaryFrame({
        seq: 1,
        width: 100,
        height: 100,
        jpeg: new Uint8Array([0x89, 0x50, 0x4e, 0x47]),
      }),
    ).toThrow(RangeError)
    expect(() =>
      encodeScreenBinaryFrame({
        seq: 1,
        width: 100,
        height: 100,
        jpeg: new Uint8Array(SCREEN_FRAME_MAX_JPEG_BYTES + 1),
      }),
    ).toThrow(RangeError)

    expect(() => decodeScreenBinaryFrame(new Uint8Array(8))).toThrow(RangeError)
    expect(() =>
      decodeScreenBinaryFrame(
        new Uint8Array([0x02, 0, 0, 0, 1, 5, 0, 2, 0xd0, 0xff, 0xd8]),
      ),
    ).toThrow(RangeError)
    expect(() =>
      decodeScreenBinaryFrame(
        new Uint8Array([0x01, 0, 0, 0, 1, 5, 0, 0, 0, 0xff, 0xd8]),
      ),
    ).toThrow(RangeError)
    expect(() =>
      decodeScreenBinaryFrame(
        new Uint8Array([0x01, 0, 0, 0, 1, 5, 0, 2, 0xd0, 0x00, 0x00]),
      ),
    ).toThrow(RangeError)
  })

  test('validates all Viewer -> Host and Host -> Viewer messages and rejects invalid inputs', () => {
    const viewerSamples: ScreenViewerMessage[] = [
      {
        type: 'rtc_start',
        audio: true,
        view: { w: 1920, h: 1080 },
        quality: { fps: 60, kbps: 35_000, maxShort: 1440, hold: true },
        codecs: ['h265_444', 'h265', 'h264_conhigh', 'h264_high'],
        hevc444: true,
      },
      { type: 'rtc_answer', sdp: 'v=0\r\n' },
      {
        type: 'rtc_ice',
        candidate: 'candidate:1',
        sdpMid: '0',
        sdpMLineIndex: 0,
      },
      { type: 'rtc_quality', background: true, framesDecoded: 12 },
      { type: 'rtc_stop', reason: 'user_closed' },
      { type: 'frame_ack', seq: 9 },
      {
        type: 'pointer',
        action: 'move',
        x: 0.5,
        y: 0.25,
        seq: 11,
        channel: 'motion',
      },
      {
        type: 'pointer',
        action: 'click',
        x: 0,
        y: 1,
        fresh: true,
        channel: 'input',
      },
      { type: 'scroll', dx: -2, dy: 8, x: 0.4, y: 0.6 },
      { type: 'scroll_to', value: 0.5, axis: 'vertical' },
      { type: 'text', text: 'hello' },
      { type: 'key', key: 'v', action: 'press', modifiers: ['cmd'] },
      { type: 'clipboard', text: 'clip' },
      { type: 'select_display', displayId: 2 },
      { type: 'select_window', windowId: 404 },
      { type: 'select_window', windowId: null },
      { type: 'focus_window', windowId: 404 },
      { type: 'close_window', windowId: 404 },
      { type: 'focus_previous' },
      {
        type: 'phone_display',
        enabled: true,
        width: 393,
        height: 852,
        scale: 2,
      },
      { type: 'privacy_screen', on: true },
      { type: 'unlock', password: 'secret-value' },
      { type: 'lock' },
    ]
    for (const sample of viewerSamples) {
      expect(parseScreenViewerMessage(JSON.stringify(sample))).toEqual(sample)
    }

    expect(isMotionInputMessage(viewerSamples[6]!)).toBe(true)
    expect(isMotionInputMessage(viewerSamples[7]!)).toBe(false)

    // Out-of-range normalized coordinates fail loudly
    expect(() =>
      parseScreenViewerMessage({
        type: 'pointer',
        action: 'move',
        x: 1.01,
        y: 0.5,
      }),
    ).toThrow(RangeError)
    expect(() =>
      parseScreenViewerMessage({ type: 'scroll_to', value: -0.1 }),
    ).toThrow(RangeError)
    // Oversized password error must not leak the password value
    const longSecret = 'X'.repeat(1_200)
    try {
      parseScreenViewerMessage({ type: 'unlock', password: longSecret })
      throw new Error('Expected unlock validation error')
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error)
      expect(msg).not.toContain(longSecret)
    }

    const hostSamples: ScreenHostMessage[] = [
      {
        type: 'status',
        displayId: 1,
        width: 3600,
        height: 2338,
        scale: 2,
        mode: 'display',
        locked: false,
        displays: [
          {
            id: 1,
            name: 'Built-in',
            width: 1800,
            height: 1169,
            scale: 2,
            primary: true,
            bounds: { x: 0, y: 0, width: 1800, height: 1169 },
          },
        ],
        windows: true,
        window: null,
        phoneDisplay: { active: false, supported: true },
        privacyScreen: { state: 'off', supported: true, ttlMs: 8000 },
        audio: true,
        codecs: ['h265_444', 'h265', 'h264_conhigh', 'h264_high'],
      },
      {
        type: 'rtc_offer',
        sdp: 'v=0\r\n',
        codec: 'h265_444',
        hevc444: true,
        motionChannelId: 100,
      },
      {
        type: 'rtc_ice',
        candidate: 'candidate:2',
        sdpMid: '0',
        sdpMLineIndex: 0,
      },
      { type: 'rtc', state: 'connected', codec: 'h265_444' },
      {
        type: 'rtc_stats',
        width: 1280,
        height: 720,
        fps: 57.5,
        kbps: 8620,
        rttMs: 25.2,
        codec: 'h264_high',
        captureAgeMs: 14,
        framesDecoded: 1054,
        packetsLost: 0,
      },
      { type: 'pulse', seq: 3, frames: 90, captureAgeMs: 16 },
      {
        type: 'windows',
        windows: [
          {
            id: 55,
            pid: 1234,
            app: 'Code',
            bundleId: 'com.microsoft.VSCode',
            title: 'Vela',
            bounds: { x: 0, y: 25, width: 1200, height: 800 },
            displayId: 1,
            focused: true,
          },
        ],
      },
      { type: 'clipboard', text: 'synced' },
      { type: 'unlock_result', status: 'unlocked' },
    ]
    for (const sample of hostSamples) {
      expect(parseScreenHostMessage(JSON.stringify(sample))).toEqual(sample)
    }

    expect(hasDisallowedQueryToken('/v1/screen/ws?token=abc')).toBe(true)
    expect(hasDisallowedQueryToken('/v1/screen/ws?access_token=abc')).toBe(true)
    expect(
      hasDisallowedQueryToken('/v1/screen/ws?display=1&fit=1280x720'),
    ).toBe(false)
    expect(
      parseScreenWsConnectParams(
        '/v1/screen/ws?display=2&window=99&fit=1920x1080&bin=1&ack=0',
      ),
    ).toEqual({
      displayId: 2,
      windowId: 99,
      fit: { w: 1920, h: 1080 },
      binary: true,
      ack: false,
    })
    expect(
      redactScreenSecrets('failed for pw123 and tk456', ['pw123', 'tk456']),
    ).toBe('failed for [REDACTED] and [REDACTED]')
  })
})

describe('Remote Screen video limits & Slice 0 codec negotiation', () => {
  test('enforces 4 Mbps start, 12 Mbps default cap, 30-50 Mbps high quality, 4K cap, hold mode, and 5 fps background', () => {
    const defaultLimits = computeScreenVideoLimits(3600, 2338)
    expect(defaultLimits.edge).toBe(2560)
    expect(defaultLimits.fps).toBe(30)
    expect(defaultLimits.startBitrate).toBe(4_000_000)
    expect(defaultLimits.maxBitrate).toBe(12_000_000)

    const high4k = computeScreenVideoLimits(
      5120,
      2880,
      { w: 5120, h: 2880 },
      { fps: 60, kbps: 45_000, maxShort: 0, hold: true },
    )
    expect(high4k.width).toBe(3840)
    expect(high4k.height).toBe(2160)
    expect(high4k.fps).toBe(60)
    expect(high4k.maxBitrate).toBe(45_000_000)
    expect(high4k.minBitrate).toBe(22_500_000)
    expect(high4k.startBitrate).toBe(22_500_000)
    expect(high4k.hold).toBe(true)

    // 4% snap avoids unnecessary resampling
    const snapped = computeScreenVideoLimits(
      1920,
      1080,
      { w: 1860, h: 1046 },
      { fps: 60 },
    )
    expect(snapped.width).toBe(1920)
    expect(snapped.height).toBe(1080)

    const background = computeScreenVideoLimits(
      1920,
      1080,
      { w: 1920, h: 1080 },
      { fps: 60, kbps: 20_000, hold: true },
      true,
    )
    expect(background.fps).toBe(5)
    expect(background.hold).toBe(false)
  })

  test('registers both 640c1f (iOS) and 64001f (Electron 45), gates HEVC 4:4:4 without low-lat, and falls back after 1.5s zero frames', () => {
    const profiles = buildRegisteredVideoCodecProfiles({
      hostSupportsHevc: true,
      hostSupportsHevc444: true,
    })
    const fmtps = profiles.map((p) => p.sdpFmtpLine)
    expect(fmtps.some((line) => line.includes('profile-level-id=640c1f'))).toBe(
      true,
    )
    expect(fmtps.some((line) => line.includes('profile-level-id=64001f'))).toBe(
      true,
    )

    const hevc444Plan = negotiateVideoCodecPlan({
      hostSupportsHevc: true,
      hostSupportsHevc444: true,
      viewerCodecs: ['h265_444', 'h265', 'h264_high'],
      viewerHevc444: true,
    })
    expect(hevc444Plan.selected.codec).toBe('h265_444')
    expect(hevc444Plan.selected.sdpFmtpLine).toContain('profile-id=1')
    expect(hevc444Plan.selected.enableLowLatencyRateControl).toBe(false)
    expect(hevc444Plan.fallbacks.map((f) => f.codec)).toEqual([
      'h265',
      'h264_high',
    ])

    const now = 10_000
    const tracker = createCodecFallbackTracker(hevc444Plan, () => now)
    // Timer does NOT start until WebRTC enters `connected`.
    expect(tracker.evaluate(now + 10_000)).toBeNull()
    tracker.markConnected(now)
    expect(tracker.evaluate(now + HEVC_444_FALLBACK_TIMEOUT_MS - 1)).toBeNull()
    const downgraded = tracker.evaluate(now + HEVC_444_FALLBACK_TIMEOUT_MS)
    expect(downgraded?.codec).toBe('h265')
    expect(downgraded?.enableLowLatencyRateControl).toBe(true)
    // Normal `h265` (non-4:4:4) must NEVER be downgraded by the HEVC 4:4:4 timer.
    tracker.markConnected(now + HEVC_444_FALLBACK_TIMEOUT_MS)
    expect(tracker.evaluate(now + HEVC_444_FALLBACK_TIMEOUT_MS * 5)).toBeNull()

    // When frames decode before 1.5s, tracker confirms HEVC 4:4:4 and never downgrades
    const confirmedTracker = createCodecFallbackTracker(hevc444Plan, () => now)
    confirmedTracker.markConnected(now)
    confirmedTracker.recordDecodedFrames(5)
    expect(confirmedTracker.isConfirmed()).toBe(true)
    expect(confirmedTracker.evaluate(now + 10_000)).toBeNull()

    // iOS viewer advertising 640c1f without hevc444 picks 640c1f
    const iosPlan = negotiateVideoCodecPlan({
      hostSupportsHevc: false,
      hostSupportsHevc444: false,
      viewerCodecs: ['h264_conhigh', 'h264_main'],
    })
    expect(iosPlan.selected.codec).toBe('h264_conhigh')
    expect(iosPlan.selected.sdpFmtpLine).toContain('640c1f')
  })
})

describe('Remote Screen policies (relock, privacy curtain, latest-only backpressure)', () => {
  test('relock policy only triggers when remotely unlocked, last viewer leaves, and enabled; reconnect cancels cleanly', async () => {
    expect(relockWhenViewerLeaves(undefined)).toBe(true)
    expect(
      relockWhenViewerLeaves({ screen: { relockWhenPhoneLeaves: false } }),
    ).toBe(false)
    expect(
      relockWhenViewerLeaves({ screen: { relockWhenPhoneLeaves: true } }),
    ).toBe(true)

    let relocks = 0
    const policy = createScreenRelockPolicy({
      enabled: true,
      graceMs: 30,
      onTriggerRelock: () => {
        relocks += 1
      },
    })

    // Never unlocked remotely -> leaving does not relock
    policy.onViewerJoined()
    policy.onViewerLeft()
    expect(policy.getSnapshot().pendingRelock).toBe(false)
    expect(relocks).toBe(0)

    // Remotely unlocked with 2 viewers; first leaves -> no relock yet
    policy.onViewerJoined()
    policy.onViewerJoined()
    policy.onRemoteUnlocked()
    policy.onViewerLeft()
    expect(policy.getSnapshot().activeViewers).toBe(1)
    expect(policy.getSnapshot().pendingRelock).toBe(false)

    // Second leaves -> pending relock; reconnect before grace cancels cleanly
    policy.onViewerLeft()
    expect(policy.getSnapshot().pendingRelock).toBe(true)
    policy.onViewerJoined()
    expect(policy.getSnapshot().pendingRelock).toBe(false)
    expect(policy.getSnapshot().armed).toBe(true)

    // Final leave triggers relock after grace
    const triggered = new Promise<void>((resolve) => {
      const immediate = createScreenRelockPolicy({
        enabled: true,
        graceMs: 15,
        onTriggerRelock: () => resolve(),
      })
      immediate.onViewerJoined()
      immediate.onRemoteUnlocked()
      immediate.onViewerLeft()
    })
    await triggered

    // Disabling cancels without leaving dirty state
    policy.onViewerLeft()
    policy.setEnabled(false)
    expect(policy.getSnapshot().pendingRelock).toBe(false)
    expect(policy.getSnapshot().armed).toBe(false)
    policy.dispose()
  })

  test('privacy policy requires 4x4 checkerboard self-proof, honors TTL auto-lower, lock auto-lower, and re-proof after unlock', async () => {
    const reasons: string[] = []
    let loweredResolve: (() => void) | null = null
    const loweredByTtl = new Promise<void>((resolve) => {
      loweredResolve = resolve
    })

    const policy = createScreenPrivacyPolicy({
      ttlMs: 100,
      onAutoLower: (reason) => {
        reasons.push(reason)
        if (reason === 'ttl_expired') loweredResolve?.()
      },
    })

    expect(policy.requestEnable()).toEqual({ allowed: true, state: 'proving' })
    expect(policy.recordHeartbeat()).toBe(false)

    // Complete 4x4 checkerboard self-proof: 16/16 control, 0/16 excluded
    expect(
      policy.completeSelfProof({
        controlDetectedCells: 16,
        excludedDetectedCells: 0,
      }),
    ).toEqual({ passed: true, state: 'on' })
    expect(policy.recordHeartbeat()).toBe(true)

    // Lock screen auto-lowers immediately; unlock does NOT auto-raise
    policy.onHostLocked()
    expect(policy.getStatus().state).toBe('off')
    expect(reasons).toContain('screen_locked')
    expect(policy.requestEnable().allowed).toBe(false)

    policy.onHostUnlocked()
    expect(policy.getStatus().state).toBe('off')
    expect(policy.requestEnable().state).toBe('proving')
    expect(
      policy.completeSelfProof({
        controlDetectedCells: 16,
        excludedDetectedCells: 0,
      }).passed,
    ).toBe(true)

    // Wait for TTL expiry
    await loweredByTtl
    expect(policy.getStatus().state).toBe('off')
    expect(reasons).toContain('ttl_expired')

    // Failed self-proof (leaked cell) degrades honestly to unsupported
    const failPolicy = createScreenPrivacyPolicy()
    failPolicy.requestEnable()
    const failOutcome = failPolicy.completeSelfProof({
      controlDetectedCells: 16,
      excludedDetectedCells: 1,
    })
    expect(failOutcome.passed).toBe(false)
    expect(failOutcome.state).toBe('unsupported')
    expect(failPolicy.requestEnable().allowed).toBe(false)

    policy.dispose()
    failPolicy.dispose()
  })

  test('frame backpressure queue delivers latest-only JPEG frames paced by frame_ack', () => {
    const queue = createFrameBackpressureQueue({ ackRequired: true })
    const makeFrame = (seq: number) => ({
      seq,
      width: 640,
      height: 360,
      jpeg: SAMPLE_JPEG,
    })

    expect(queue.enqueue(makeFrame(1))?.seq).toBe(1)
    expect(queue.enqueue(makeFrame(2))).toBeNull()
    expect(queue.enqueue(makeFrame(3))).toBeNull()
    expect(queue.enqueue(makeFrame(4))).toBeNull()
    // Frames 2 and 3 dropped; frame 4 kept as latest pending
    expect(queue.getStats()).toEqual({
      inFlightSeq: 1,
      hasPending: true,
      sentFrames: 1,
      ackedFrames: 0,
      droppedFrames: 2,
    })

    // Stale ack is ignored
    expect(queue.ack(0)).toBeNull()
    // Ack for seq 1 immediately flushes seq 4
    expect(queue.ack(1)?.seq).toBe(4)
    expect(queue.ack(4)).toBeNull()
    expect(queue.getStats().inFlightSeq).toBeNull()
  })
})

describe('ScreenHostSupervisor IPC hygiene, permissions, stall watchdog, and HEVC 4:4:4 fallback', () => {
  test('allocates 0700 UDS + 256-bit ephemeral token, cleans up on detach, probes permissions, and triggers stall + HEVC fallback', async () => {
    const runtimeDir = makeTrackedTempDir(tempDirs, 'vela-screen-sup-')
    const commands: Array<{
      viewerId: string
      message: ScreenViewerMessage
      meta?: ScreenHostCommandMeta
    }> = []
    let capturedIpc: ScreenHostIpcConfig | null = null
    let hostCbs: ScreenHostAdapterCallbacks | null = null
    let stoppedCount = 0

    const fakeAdapter: ScreenHostAdapter = {
      async start(ipc, callbacks) {
        capturedIpc = ipc
        hostCbs = callbacks
      },
      sendCommand(viewerId, message, meta) {
        commands.push({ viewerId, message, meta })
      },
      async stop() {
        stoppedCount += 1
        hostCbs = null
      },
    }

    let fakeNow = 100_000
    const supervisor = createScreenHostSupervisor({
      adapter: fakeAdapter,
      runtimeDir,
      hostSupportsHevc: true,
      hostSupportsHevc444: true,
      pulseIntervalMs: 30,
      stallTimeoutMs: 6_000,
      nowFn: () => fakeNow,
      permissionProbe: async () => ({
        screenRecording: 'granted',
        accessibility: 'denied',
      }),
    })
    activeSupervisors.push(supervisor)

    const perms = await supervisor.probePermissions()
    expect(perms).toEqual({
      screenRecording: 'granted',
      accessibility: 'denied',
    })

    const receivedJson: ScreenHostMessage[] = []
    const viewer: ScreenViewerTransport = {
      id: 'v1',
      connectParams: { binary: true, ack: true },
      sendJson: (msg) => receivedJson.push(msg),
      sendBinary: () => {},
      close: () => {},
    }

    await supervisor.attachViewer(viewer)
    expect(capturedIpc).not.toBeNull()
    expect(capturedIpc!.ephemeralToken).toMatch(/^[0-9a-f]{64}$/)
    expect(existsSync(capturedIpc!.socketDir!)).toBe(true)
    expect(statSync(capturedIpc!.socketDir!).mode & 0o777).toBe(0o700)

    // Start HEVC 4:4:4; host reports rtc connected, then advance fake clock past 1.5s and 6s
    await supervisor.handleViewerMessage('v1', {
      type: 'rtc_start',
      codecs: ['h265_444', 'h265', 'h264_high'],
      hevc444: true,
    })
    expect(commands[0]?.meta?.codecPlan?.selected.codec).toBe('h265_444')
    expect(
      commands[0]?.meta?.codecPlan?.selected.enableLowLatencyRateControl,
    ).toBe(false)
    hostCbs!.onMessage(
      { type: 'rtc', state: 'connected', codec: 'h265_444' },
      'v1',
    )

    fakeNow += 6_500
    await new Promise<void>((resolve, reject) => {
      const deadline = Date.now() + 2_000
      const check = () => {
        if (
          receivedJson.some((m) => m.type === 'rtc' && m.state === 'stalled') &&
          receivedJson.some(
            (m) =>
              m.type === 'rtc' &&
              m.state === 'reconnecting' &&
              m.codec === 'h265',
          )
        ) {
          resolve()
          return
        }
        if (Date.now() > deadline) {
          reject(
            new Error('Timed out waiting for stall and HEVC fallback events'),
          )
          return
        }
        setTimeout(check, 15)
      }
      check()
    })

    expect(supervisor.getDiagSnapshot().stalled).toBe(true)
    expect(supervisor.getDiagSnapshot().codec).toBe('h265')

    // New frame clears stalled state
    hostCbs!.onBinaryFrame(
      encodeScreenBinaryFrame({
        seq: 1,
        width: 1280,
        height: 720,
        jpeg: SAMPLE_JPEG,
      }),
    )
    expect(supervisor.getDiagSnapshot().stalled).toBe(false)

    // Detaching last viewer stops adapter and removes 0700 socket directory
    const dirPath = capturedIpc!.socketDir!
    await supervisor.detachViewer('v1')
    expect(stoppedCount).toBe(1)
    expect(existsSync(dirPath)).toBe(false)
    expect(supervisor.getDiagSnapshot().hostState).toBe('idle')
  })

  test('serializes viewer attach across deferred stop, gates early commands until start finishes, replays status to late viewers, and relocks on dispose', async () => {
    const runtimeDir = makeTrackedTempDir(tempDirs, 'vela-screen-race-')
    let startCount = 0
    let stopCount = 0
    let releaseStart!: () => void
    let releaseStop!: () => void
    let deferStart = false
    let deferStop = false
    const events: string[] = []
    let activeCbs: ScreenHostAdapterCallbacks | null = null

    const racingAdapter: ScreenHostAdapter = {
      async start(ipc, callbacks) {
        startCount += 1
        const id = startCount
        events.push(`start:${id}:begin`)
        activeCbs = callbacks
        if (deferStart) {
          await new Promise<void>((r) => {
            releaseStart = r
          })
        }
        callbacks.onMessage(makeBasicStatus())
        events.push(`start:${id}:end:${ipc.transport}`)
      },
      sendCommand(viewerId, message) {
        events.push(`cmd:${viewerId}:${message.type}`)
        if (message.type === 'unlock') {
          activeCbs?.onMessage(
            { type: 'unlock_result', status: 'unlocked' },
            viewerId,
          )
        }
      },
      async stop() {
        stopCount += 1
        const id = stopCount
        events.push(`stop:${id}:begin`)
        if (deferStop) {
          await new Promise<void>((r) => {
            releaseStop = r
          })
        }
        activeCbs = null
        events.push(`stop:${id}:end`)
      },
    }

    const supervisor = createScreenHostSupervisor({
      adapter: racingAdapter,
      runtimeDir,
      relockEnabled: true,
      relockGraceMs: 0,
    })
    activeSupervisors.push(supervisor)

    const makeViewer = (id: string) => {
      const received: ScreenHostMessage[] = []
      const transport: ScreenViewerTransport = {
        id,
        connectParams: { binary: true, ack: true },
        sendJson: (msg) => received.push(msg),
        sendBinary: () => {},
        close: () => {},
      }
      return { transport, received }
    }

    // 1. Early command waits for deferred adapter.start() before reaching sendCommand
    deferStart = true
    const v1 = makeViewer('v1')
    const attachV1 = supervisor.attachViewer(v1.transport)
    const earlyRtcStart = supervisor.handleViewerMessage('v1', {
      type: 'rtc_start',
      codecs: ['h264_high'],
    })
    expect(events).toEqual(['start:1:begin'])
    releaseStart()
    await Promise.all([attachV1, earlyRtcStart])
    expect(events.indexOf('start:1:end:unix')).toBeLessThan(
      events.indexOf('cmd:v1:rtc_start'),
    )
    expect(v1.received.filter((m) => m.type === 'status')).toHaveLength(1)

    // 2. Second viewer joining an already-running host receives cached status immediately
    const v2 = makeViewer('v2')
    await supervisor.attachViewer(v2.transport)
    expect(v2.received.filter((m) => m.type === 'status')).toHaveLength(1)

    // 3. New viewer attaching during deferred adapter.stop() waits for stop and starts fresh host
    deferStart = false
    deferStop = true
    await supervisor.detachViewer('v1')
    const detachV2 = supervisor.detachViewer('v2')
    expect(events).toContain('stop:1:begin')
    const v3 = makeViewer('v3')
    const attachV3 = supervisor.attachViewer(v3.transport)
    releaseStop()
    await Promise.all([detachV2, attachV3])
    expect(startCount).toBe(2)
    expect(supervisor.getDiagSnapshot().hostState).toBe('running')
    expect(supervisor.getActiveIpcConfig()).not.toBeNull()
    expect(v3.received.filter((m) => m.type === 'status')).toHaveLength(1)

    // 4. Remote unlock while viewer stays connected -> dispose() still sends { type: 'lock' } before stopping
    deferStop = false
    await supervisor.handleViewerMessage('v3', {
      type: 'unlock',
      password: 'ok',
    })
    expect(supervisor.getDiagSnapshot().relockArmed).toBe(true)
    await supervisor.dispose()
    expect(events.indexOf('cmd:supervisor:lock')).toBeGreaterThan(-1)
    expect(events.indexOf('cmd:supervisor:lock')).toBeLessThan(
      events.indexOf('stop:2:begin'),
    )
  })

  test('enforces <=103B macOS sun_path with real net.listen, redacts start/stop tokens & ref-counts concurrent secrets', async () => {
    // 1. Long runtimeDir (>85B) falls back to short <=103B sun_path bindable by real OS net.Server
    const baseTmp = makeTrackedTempDir(tempDirs, 'vela-long-sunpath-')
    const longDir = join(
      baseTmp,
      'nested-user-data-directory-exceeding-macos-sun-path-ceiling-104-bytes',
    )
    mkdirSync(longDir, { recursive: true })
    let boundIpc: ScreenHostIpcConfig | null = null
    const bindSup = createScreenHostSupervisor({
      runtimeDir: longDir,
      adapter: {
        async start(ipc) {
          boundIpc = ipc
        },
        sendCommand() {},
        async stop() {},
      },
    })
    activeSupervisors.push(bindSup)
    const noopViewer = (id: string): ScreenViewerTransport => ({
      id,
      connectParams: { binary: true, ack: true },
      sendJson: () => {},
      sendBinary: () => {},
      close: () => {},
    })
    await bindSup.attachViewer(noopViewer('v-bind'))
    expect(boundIpc).not.toBeNull()
    expect(
      Buffer.byteLength(boundIpc!.socketPath!, 'utf8'),
    ).toBeLessThanOrEqual(103)
    expect(statSync(boundIpc!.socketDir!).mode & 0o777).toBe(0o700)
    const unixServer = createServer()
    await new Promise<void>((resolve, reject) => {
      unixServer.once('error', reject)
      unixServer.listen(boundIpc!.socketPath!, () => resolve())
    })
    await new Promise<void>((resolve) => unixServer.close(() => resolve()))
    await bindSup.detachViewer('v-bind')
    expect(existsSync(boundIpc!.socketDir!)).toBe(false)

    // 2. start() and stop() failures scrub ephemeralToken from onError and diag
    const errs: string[] = []
    let startToken = ''
    const failStartSup = createScreenHostSupervisor({
      onError: (ctx, err) => errs.push(`${ctx}:${err.message}`),
      adapter: {
        async start(ipc) {
          startToken = ipc.ephemeralToken
          throw new Error(`start failed with token=${ipc.ephemeralToken}`)
        },
        sendCommand() {},
        async stop() {},
      },
    })
    activeSupervisors.push(failStartSup)
    await failStartSup.attachViewer(noopViewer('v-fail-start'))
    expect(startToken.length).toBe(64)
    expect(errs.join('\n')).not.toContain(startToken)
    expect(failStartSup.getDiagSnapshot().lastError).not.toContain(startToken)
    expect(failStartSup.getDiagSnapshot().lastError).toContain('[REDACTED]')

    let stopToken = ''
    const stopErrs: string[] = []
    const failStopSup = createScreenHostSupervisor({
      onError: (ctx, err) => stopErrs.push(`${ctx}:${err.message}`),
      adapter: {
        async start(ipc) {
          stopToken = ipc.ephemeralToken
        },
        sendCommand() {},
        async stop() {
          throw new Error(`stop failed with token=${stopToken}`)
        },
      },
    })
    activeSupervisors.push(failStopSup)
    await failStopSup.attachViewer(noopViewer('v-fail-stop'))
    await failStopSup.detachViewer('v-fail-stop')
    expect(stopErrs.join('\n')).not.toContain(stopToken)
    expect(failStopSup.getDiagSnapshot().lastError).not.toContain(stopToken)
    expect(failStopSup.getDiagSnapshot().lastError).toContain('[REDACTED]')

    // 3. Concurrent identical unlock passwords stay scrubbed until both release
    const sharedSecret = 'SharedCanary!Pass#99'
    const concurrentErrs: string[] = []
    let cbs: ScreenHostAdapterCallbacks | null = null
    const unlockSup = createScreenHostSupervisor({
      onError: (ctx, err) => concurrentErrs.push(`${ctx}:${err.message}`),
      adapter: {
        async start(_ipc, callbacks) {
          cbs = callbacks
        },
        sendCommand() {},
        async stop() {
          cbs = null
        },
      },
    })
    activeSupervisors.push(unlockSup)
    await unlockSup.attachViewer(noopViewer('u1'))
    await unlockSup.attachViewer(noopViewer('u2'))
    await unlockSup.handleViewerMessage('u1', {
      type: 'unlock',
      password: sharedSecret,
    })
    await unlockSup.handleViewerMessage('u2', {
      type: 'unlock',
      password: sharedSecret,
    })
    // u1 completes and releases its reference; u2 is still in flight
    cbs!.onMessage({ type: 'unlock_result', status: 'still_locked' }, 'u1')
    cbs!.onError(new Error(`u2 failure secret=${sharedSecret}`))
    expect(concurrentErrs.join('\n')).not.toContain(sharedSecret)
    expect(unlockSup.getDiagSnapshot().lastError).not.toContain(sharedSecret)
    expect(unlockSup.getDiagSnapshot().lastError).toContain('[REDACTED]')
  })

  test('keeps healthy WebRTC streams unstalled via rtc_stats/pulse, isolates stale onExit/onError & SIGTERM, stops on relock cancel, and preserves privacy unsupported + resets diag', async () => {
    const runtimeDir = makeTrackedTempDir(tempDirs, 'vela-screen-hardening-')
    let fakeNow = 50_000
    const instances: Array<{
      ipc: ScreenHostIpcConfig
      cbs: ScreenHostAdapterCallbacks
    }> = []
    let stopCount = 0
    let deferStop = false
    let releaseStop!: () => void
    let deferStart = false
    let releaseStart!: () => void

    const sup = createScreenHostSupervisor({
      runtimeDir,
      pulseIntervalMs: 25,
      stallTimeoutMs: 6_000,
      relockGraceMs: 5_000,
      nowFn: () => fakeNow,
      adapter: {
        async start(ipc, callbacks) {
          if (deferStart) {
            await new Promise<void>((r) => {
              releaseStart = r
            })
          }
          instances.push({ ipc, cbs: callbacks })
          callbacks.onMessage(makeBasicStatus())
        },
        sendCommand(viewerId, msg) {
          const cur = instances.at(-1)
          if (msg.type === 'unlock') {
            cur?.cbs.onMessage(
              { type: 'unlock_result', status: 'unlocked' },
              viewerId,
            )
          }
        },
        async stop() {
          stopCount += 1
          if (deferStop) {
            await new Promise<void>((r) => {
              releaseStop = r
            })
          }
        },
      },
    })
    activeSupervisors.push(sup)

    const received: ScreenHostMessage[] = []
    const viewer = (id: string): ScreenViewerTransport => ({
      id,
      connectParams: { binary: true, ack: true },
      sendJson: (m) => received.push(m),
      sendBinary: () => {},
      close: () => {},
    })

    // 1. Healthy WebRTC rtc_stats (fps>0, no framesDecoded) prevents false 6s stall
    await sup.attachViewer(viewer('v1'))
    const inst1 = instances[0]!
    fakeNow += 3_000
    inst1.cbs.onMessage({
      type: 'rtc_stats',
      width: 1920,
      height: 1080,
      fps: 60,
      kbps: 8500,
      rttMs: 22,
      codec: 'h264_high',
      captureAgeMs: 12,
    })
    fakeNow += 4_000
    inst1.cbs.onMessage({
      type: 'rtc_stats',
      width: 1920,
      height: 1080,
      fps: 59,
      kbps: 8800,
      rttMs: 21,
      codec: 'h264_high',
      captureAgeMs: 14,
    })
    expect(sup.getDiagSnapshot().stalled).toBe(false)
    expect(sup.getDiagSnapshot().captureAgeMs).toBe(14)
    expect(
      received.some((m) => m.type === 'rtc' && m.state === 'stalled'),
    ).toBe(false)

    // Privacy self-proof & local escape update lastStatus and broadcast status
    await sup.handleViewerMessage('v1', { type: 'privacy_screen', on: true })
    expect(
      sup.completePrivacySelfProof({
        controlDetectedCells: 16,
        excludedDetectedCells: 0,
      }).passed,
    ).toBe(true)
    expect(
      received.some(
        (m) => m.type === 'status' && m.privacyScreen.state === 'on',
      ),
    ).toBe(true)
    sup.handleLocalPrivacyEscape()
    expect(
      received.at(-1)?.type === 'status' &&
        (received.at(-1) as Extract<ScreenHostMessage, { type: 'status' }>)
          .privacyScreen.state === 'off',
    ).toBe(true)

    // 2. Relock grace cancel via setRelockEnabled(false) stops idle host & resets diag metrics
    await sup.handleViewerMessage('v1', { type: 'unlock', password: 'pw' })
    await sup.detachViewer('v1')
    expect(stopCount).toBe(0) // Waiting in 5s relock grace
    sup.setRelockEnabled(false)
    await new Promise<void>((r) => setTimeout(r, 20))
    expect(stopCount).toBe(1)
    expect(sup.getDiagSnapshot().hostState).toBe('idle')
    expect(sup.getDiagSnapshot().fps).toBe(0)
    expect(sup.getDiagSnapshot().bitrateKbps).toBe(0)
    expect(sup.getDiagSnapshot().rttMs).toBeNull()
    expect(sup.getDiagSnapshot().codec).toBeNull()

    // 3. Relock grace cancel via host status { locked: true } also stops idle host
    sup.setRelockEnabled(true)
    await sup.attachViewer(viewer('v2'))
    const inst2 = instances[1]!
    // Stale inst1 onError & onExit must NOT affect inst2
    inst1.cbs.onError(new Error('stale instance 1 error'))
    inst1.cbs.onExit(1, 'SIGKILL')
    expect(sup.getDiagSnapshot().hostState).toBe('running')
    expect(existsSync(inst2.ipc.socketDir!)).toBe(true)

    await sup.handleViewerMessage('v2', { type: 'unlock', password: 'pw' })
    await sup.detachViewer('v2')
    expect(stopCount).toBe(1)
    inst2.cbs.onMessage(makeBasicStatus({ mode: 'locked', locked: true }))
    await new Promise<void>((r) => setTimeout(r, 20))
    expect(stopCount).toBe(2)
    expect(sup.getDiagSnapshot().hostState).toBe('idle')

    // 4. Clean SIGTERM does not mark hostState='error'; concurrent stopHostInternal awaits stopPromise
    await sup.attachViewer(viewer('v3'))
    const inst3 = instances[2]!
    inst3.cbs.onExit(null, 'SIGTERM')
    expect(sup.getDiagSnapshot().hostState).toBe('stopped')
    await sup.detachViewer('v3')

    deferStart = true
    deferStop = true
    const attach4 = sup.attachViewer(viewer('v4'))
    const detach4 = sup.detachViewer('v4')
    const disposeDone = { settled: false }
    const disposeP = sup.dispose().then(() => {
      disposeDone.settled = true
    })
    releaseStart()
    await attach4
    await new Promise<void>((r) => setTimeout(r, 15))
    expect(disposeDone.settled).toBe(false)
    releaseStop()
    await Promise.all([detach4, disposeP])
    expect(disposeDone.settled).toBe(true)

    // 5. Unavailable adapter preserves privacyScreen unsupported on diag & late viewers (never spawns native binary)
    const unavailSup = createScreenHostSupervisor({
      runtimeDir,
      adapter: createUnavailableScreenHostAdapter(),
    })
    activeSupervisors.push(unavailSup)
    const lateMsgs: ScreenHostMessage[] = []
    await unavailSup.attachViewer(viewer('u-first'))
    await unavailSup.attachViewer({
      id: 'u-second',
      connectParams: { binary: true, ack: true },
      sendJson: (m) => lateMsgs.push(m),
      sendBinary: () => {},
      close: () => {},
    })
    expect(unavailSup.getDiagSnapshot().privacyState).toBe('unsupported')
    const lateStatus = lateMsgs.find((m) => m.type === 'status') as
      | Extract<ScreenHostMessage, { type: 'status' }>
      | undefined
    expect(lateStatus?.privacyScreen.state).toBe('unsupported')
    expect(lateStatus?.privacyScreen.supported).toBe(false)
  })
})
