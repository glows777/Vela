/**
 * Electron-free video bitrate/resolution/FPS limits and Slice 0 codec negotiation
 * policy for Vela Remote Screen Control.
 *
 * Bitrate/fit semantics adapted from MIT-licensed `screen-video-limits`:
 * - Start bitrate: 4 Mbps (avoids 300 kbps webcam cold-start text blur)
 * - Default cap: 12 Mbps; high-quality presets allow 30-50 Mbps
 * - Resolution cap: 4K (3840x2160) with 4% 1:1 snap tolerance
 * - `hold` mode preserves text sharpness under slow links by holding minBitrate >= 50%
 * - Background viewers drop to 5 fps
 *
 * Slice 0 empirical macOS 26.5 / Electron 45.3.2 codec fixes:
 * - Register BOTH H.264 High profiles (`640c1f` for iOS + `64001f` for Electron 45)
 * - Gate HEVC 4:4:4 out-of-band (`hevc444: true`), carry over negotiated `profile-id=1`,
 *   and disable `EnableLowLatencyRateControl` (which forces 4:4:4 -> 4:2:0 on Apple Silicon)
 * - Automatically fall back to HEVC 4:2:0 / H.264 High after 1.5s with 0 decoded frames
 */

import type {
  ScreenCodecId,
  ScreenQualityPreset,
  ScreenViewSize,
} from '../../shared/screen-protocol.ts'

const VIDEO_DEFAULT_MAX_EDGE = 2560
const VIDEO_DEFAULT_MAX_BITRATE = 12_000_000
const VIDEO_START_BITRATE = 4_000_000
const VIDEO_MIN_BITRATE = 1_000_000
const VIDEO_MAX_KBPS = 50_000
const VIDEO_MIN_KBPS = 300
const VIDEO_MIN_SHORT = 360
const VIDEO_CAP_LONG = 3840
const VIDEO_CAP_SHORT = 2160
const VIDEO_SNAP_RATIO = 1.04
const VIDEO_BACKGROUND_FPS = 5
const VIDEO_DEFAULT_FPS = 30

export const HEVC_444_FALLBACK_TIMEOUT_MS = 1_500

export type ScreenVideoLimits = {
  edge: number
  width: number
  height: number
  fps: number
  maxBitrate: number
  startBitrate: number
  minBitrate: number
  hold: boolean
}

export type ScreenCodecProfile = {
  codec: ScreenCodecId
  mimeType: 'video/H265' | 'video/H264'
  sdpFmtpLine: string
  payloadType: number
  enableLowLatencyRateControl: boolean
  outOfBandHevc444: boolean
}

export type ScreenCodecNegotiationPlan = {
  selected: ScreenCodecProfile
  fallbacks: ScreenCodecProfile[]
  hevc444FallbackTimeoutMs: number
  registeredProfiles: ScreenCodecProfile[]
}

export type CodecFallbackTracker = {
  getCurrentProfile(): ScreenCodecProfile
  isConfirmed(): boolean
  markConnected(nowMs?: number): void
  resetConnected(): void
  recordDecodedFrames(framesDecoded: number): void
  evaluate(nowMs?: number): ScreenCodecProfile | null
}

const HEVC_444_PROFILE: ScreenCodecProfile = {
  codec: 'h265_444',
  mimeType: 'video/H265',
  sdpFmtpLine: 'level-id=180;profile-id=1;tier-flag=0;tx-mode=SRST',
  payloadType: 116,
  enableLowLatencyRateControl: false,
  outOfBandHevc444: true,
}

const HEVC_420_PROFILE: ScreenCodecProfile = {
  codec: 'h265',
  mimeType: 'video/H265',
  sdpFmtpLine: 'level-id=180;profile-id=1;tier-flag=0;tx-mode=SRST',
  payloadType: 116,
  enableLowLatencyRateControl: true,
  outOfBandHevc444: false,
}

const H264_CONHIGH_IOS_PROFILE: ScreenCodecProfile = {
  codec: 'h264_conhigh',
  mimeType: 'video/H264',
  sdpFmtpLine:
    'level-asymmetry-allowed=1;packetization-mode=1;profile-level-id=640c1f',
  payloadType: 103,
  enableLowLatencyRateControl: true,
  outOfBandHevc444: false,
}

const H264_HIGH_ELECTRON_PROFILE: ScreenCodecProfile = {
  codec: 'h264_high',
  mimeType: 'video/H264',
  sdpFmtpLine:
    'level-asymmetry-allowed=1;packetization-mode=1;profile-level-id=64001f',
  payloadType: 102,
  enableLowLatencyRateControl: true,
  outOfBandHevc444: false,
}

const H264_MAIN_PROFILE: ScreenCodecProfile = {
  codec: 'h264_main',
  mimeType: 'video/H264',
  sdpFmtpLine:
    'level-asymmetry-allowed=1;packetization-mode=1;profile-level-id=4d001f',
  payloadType: 104,
  enableLowLatencyRateControl: true,
  outOfBandHevc444: false,
}

const H264_BASELINE_PROFILE: ScreenCodecProfile = {
  codec: 'h264_baseline',
  mimeType: 'video/H264',
  sdpFmtpLine:
    'level-asymmetry-allowed=1;packetization-mode=1;profile-level-id=42e01f',
  payloadType: 105,
  enableLowLatencyRateControl: true,
  outOfBandHevc444: false,
}

function clampInt(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, Math.round(value)))
}

/**
 * Computes capture box, FPS, and bitrate envelope for a source display/window
 * and an optional viewer fit box, quality preset, and background flag.
 */
export function computeScreenVideoLimits(
  srcW: number,
  srcH: number,
  view?: ScreenViewSize,
  quality?: ScreenQualityPreset,
  background = false,
): ScreenVideoLimits {
  const safeW = Number.isFinite(srcW) && srcW > 0 ? srcW : 1920
  const safeH = Number.isFinite(srcH) && srcH > 0 ? srcH : 1080
  const long = Math.max(safeW, safeH, 2)
  const short = Math.max(Math.min(safeW, safeH), 2)

  let edge: number
  if (!view && !quality) {
    edge = Math.min(VIDEO_DEFAULT_MAX_EDGE, Math.round(long))
  } else {
    let shortCap =
      quality?.maxShort && quality.maxShort > 0
        ? Math.max(VIDEO_MIN_SHORT, Math.round(quality.maxShort))
        : Number.POSITIVE_INFINITY
    if (view && view.w > 0 && view.h > 0) {
      const shown = short * Math.min(view.w / safeW, view.h / safeH)
      shortCap = Math.min(shortCap, Math.max(VIDEO_MIN_SHORT, Math.ceil(shown)))
    }
    let scale = Math.min(
      1,
      shortCap / short,
      VIDEO_CAP_LONG / long,
      VIDEO_CAP_SHORT / short,
    )
    if (
      scale * VIDEO_SNAP_RATIO >= 1 &&
      long <= VIDEO_CAP_LONG &&
      short <= VIDEO_CAP_SHORT
    ) {
      scale = 1
    }
    edge = Math.round(long * scale)
  }

  const clampedEdge = Math.max(2, edge)
  const width = Math.max(2, Math.round((clampedEdge * safeW) / long))
  const height = Math.max(2, Math.round((clampedEdge * safeH) / long))

  const kbps =
    quality?.kbps !== undefined
      ? clampInt(quality.kbps, VIDEO_MIN_KBPS, VIDEO_MAX_KBPS)
      : undefined
  const maxBitrate =
    kbps !== undefined ? kbps * 1_000 : VIDEO_DEFAULT_MAX_BITRATE
  const requestedFps =
    quality?.fps !== undefined
      ? clampInt(quality.fps, 1, 120)
      : VIDEO_DEFAULT_FPS
  const fps = background ? VIDEO_BACKGROUND_FPS : requestedFps

  let startBitrate = Math.min(VIDEO_START_BITRATE, maxBitrate)
  let minBitrate = Math.min(VIDEO_MIN_BITRATE, Math.round(maxBitrate / 2))
  const hold = quality?.hold === true && !background
  if (hold) {
    minBitrate = Math.round(maxBitrate / 2)
    startBitrate = Math.max(startBitrate, minBitrate)
  }

  return {
    edge: clampedEdge,
    width,
    height,
    fps,
    maxBitrate,
    startBitrate,
    minBitrate,
    hold,
  }
}

/**
 * Returns the full set of SDP codec profiles the host media engine registers.
 * Always includes both H.264 `640c1f` (iOS) and `64001f` (Electron 45).
 */
export function buildRegisteredVideoCodecProfiles(
  options: { hostSupportsHevc?: boolean; hostSupportsHevc444?: boolean } = {},
): ScreenCodecProfile[] {
  const hostSupportsHevc = options.hostSupportsHevc ?? true
  const hostSupportsHevc444 =
    hostSupportsHevc && (options.hostSupportsHevc444 ?? false)
  const profiles: ScreenCodecProfile[] = []
  if (hostSupportsHevc444) profiles.push(HEVC_444_PROFILE)
  if (hostSupportsHevc) profiles.push(HEVC_420_PROFILE)
  profiles.push(
    H264_CONHIGH_IOS_PROFILE,
    H264_HIGH_ELECTRON_PROFILE,
    H264_MAIN_PROFILE,
    H264_BASELINE_PROFILE,
  )
  return profiles
}

/**
 * Selects the primary codec and ordered fallback chain for a viewer `rtc_start`.
 */
export function negotiateVideoCodecPlan(params: {
  hostSupportsHevc: boolean
  hostSupportsHevc444: boolean
  viewerCodecs?: readonly ScreenCodecId[]
  viewerHevc444?: boolean
}): ScreenCodecNegotiationPlan {
  const registeredProfiles = buildRegisteredVideoCodecProfiles({
    hostSupportsHevc: params.hostSupportsHevc,
    hostSupportsHevc444: params.hostSupportsHevc444,
  })
  const viewerSet =
    params.viewerCodecs && params.viewerCodecs.length > 0
      ? new Set(params.viewerCodecs)
      : null

  const viewerAllows = (codec: ScreenCodecId): boolean =>
    viewerSet === null || viewerSet.has(codec)

  const candidates: ScreenCodecProfile[] = []
  const hevc444Allowed =
    params.hostSupportsHevc &&
    params.hostSupportsHevc444 &&
    params.viewerHevc444 === true &&
    (viewerSet === null || viewerSet.has('h265_444') || viewerSet.has('h265'))

  if (hevc444Allowed) {
    candidates.push(HEVC_444_PROFILE)
  }
  if (params.hostSupportsHevc && viewerAllows('h265')) {
    candidates.push(HEVC_420_PROFILE)
  }
  // Prefer the viewer's advertised H.264 High profile order (640c1f for iOS vs 64001f for Electron 45).
  const conhighIdx = params.viewerCodecs?.indexOf('h264_conhigh') ?? -1
  const highIdx = params.viewerCodecs?.indexOf('h264_high') ?? -1
  const prefersConhigh =
    conhighIdx >= 0 && (highIdx < 0 || conhighIdx < highIdx)

  const h264Order = prefersConhigh
    ? [
        H264_CONHIGH_IOS_PROFILE,
        H264_HIGH_ELECTRON_PROFILE,
        H264_MAIN_PROFILE,
        H264_BASELINE_PROFILE,
      ]
    : [
        H264_HIGH_ELECTRON_PROFILE,
        H264_CONHIGH_IOS_PROFILE,
        H264_MAIN_PROFILE,
        H264_BASELINE_PROFILE,
      ]

  for (const profile of h264Order) {
    if (viewerAllows(profile.codec)) candidates.push(profile)
  }
  if (candidates.length === 0) {
    candidates.push(H264_HIGH_ELECTRON_PROFILE, H264_CONHIGH_IOS_PROFILE)
  }

  return {
    selected: candidates[0]!,
    fallbacks: candidates.slice(1),
    hevc444FallbackTimeoutMs: HEVC_444_FALLBACK_TIMEOUT_MS,
    registeredProfiles,
  }
}

/**
 * Tracks post-connect decoded frames for an active WebRTC session and triggers
 * automatic fallback from out-of-band HEVC 4:4:4 (`h265_444`) if zero frames
 * decode within `hevc444FallbackTimeoutMs` (1.5s) after WebRTC enters
 * `connected`. Standard `h265` and H.264 profiles are never downgraded.
 */
export function createCodecFallbackTracker(
  plan: ScreenCodecNegotiationPlan,
  nowFn: () => number = Date.now,
): CodecFallbackTracker {
  const chain: ScreenCodecProfile[] = [plan.selected, ...plan.fallbacks]
  let index = 0
  let connectedAtMs: number | null = null
  let confirmed = false

  return {
    getCurrentProfile(): ScreenCodecProfile {
      return chain[index]!
    },
    isConfirmed(): boolean {
      return confirmed
    },
    markConnected(nowMs = nowFn()): void {
      if (connectedAtMs === null) {
        connectedAtMs = nowMs
      }
    },
    resetConnected(): void {
      connectedAtMs = null
    },
    recordDecodedFrames(framesDecoded: number): void {
      if (Number.isFinite(framesDecoded) && framesDecoded > 0) {
        confirmed = true
      }
    },
    evaluate(nowMs = nowFn()): ScreenCodecProfile | null {
      const current = chain[index]!
      if (confirmed || !current.outOfBandHevc444 || connectedAtMs === null) {
        return null
      }
      if (nowMs - connectedAtMs < plan.hevc444FallbackTimeoutMs) return null
      if (index + 1 >= chain.length) return null
      index += 1
      connectedAtMs = null
      return chain[index]!
    },
  }
}
