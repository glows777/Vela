/**
 * Chromium / Electron 45 hardware codec capability probe and Desktop quality
 * presets for Vela Remote Screen Control.
 *
 * Aligns with Slice 0 empirical macOS 26.5 / Electron 45.3.2 findings:
 * - Only advertises `h265_444` (`hevc444: true`) when `mediaCapabilities`
 *   confirms `hvc1.4.10.L120.90` is `supported && powerEfficient`.
 * - Places `h264_high` (`64001f`, Electron 45) ahead of `h264_conhigh`
 *   (`640c1f`, iOS) while keeping full H.264 + JPEG fallback order.
 */

import type {
  ScreenCodecId,
  ScreenQualityPreset,
} from '../../shared/screen-protocol.ts'

export type DesktopQualityPresetId = 'saver' | 'balanced' | 'high' | 'hold'

export const DESKTOP_QUALITY_PRESET_IDS: readonly DesktopQualityPresetId[] = [
  'saver',
  'balanced',
  'high',
  'hold',
]

export const SCREEN_QUALITY_PRESETS: Readonly<
  Record<DesktopQualityPresetId, Required<ScreenQualityPreset>>
> = {
  saver: { fps: 20, kbps: 4_000, maxShort: 900, hold: false },
  balanced: { fps: 30, kbps: 12_000, maxShort: 1440, hold: false },
  high: { fps: 60, kbps: 35_000, maxShort: 2160, hold: false },
  hold: { fps: 30, kbps: 12_000, maxShort: 2160, hold: true },
}

export type DetectedDesktopCodecs = {
  codecs: ScreenCodecId[]
  hevc444: boolean
}

export type MediaCapabilitiesLike = {
  decodingInfo(configuration: {
    type: 'file' | 'media-source' | 'webrtc'
    video?: {
      contentType: string
      width: number
      height: number
      bitrate: number
      framerate: number
    }
  }): Promise<{ supported: boolean; powerEfficient?: boolean }>
}

const HEVC_444_CONTENT_TYPE = 'video/mp4; codecs="hvc1.4.10.L120.90"'
const HEVC_420_CONTENT_TYPE = 'video/mp4; codecs="hvc1.1.6.L120.90"'

async function probeDecoding(
  mc: MediaCapabilitiesLike,
  contentType: string,
): Promise<{ supported: boolean; powerEfficient: boolean }> {
  try {
    const info = await mc.decodingInfo({
      type: 'file',
      video: {
        contentType,
        width: 1920,
        height: 1080,
        bitrate: 8_000_000,
        framerate: 30,
      },
    })
    return {
      supported: info.supported === true,
      powerEfficient: info.powerEfficient === true,
    }
  } catch {
    return { supported: false, powerEfficient: false }
  }
}

/**
 * Probes hardware HEVC 4:4:4 and HEVC 4:2:0 decode capabilities and returns
 * the ordered codec list for `rtc_start`.
 */
export async function detectDesktopScreenCodecs(
  mediaCapabilities?: MediaCapabilitiesLike | null,
): Promise<DetectedDesktopCodecs> {
  const mc =
    mediaCapabilities !== undefined
      ? mediaCapabilities
      : typeof navigator !== 'undefined'
        ? (navigator.mediaCapabilities as MediaCapabilitiesLike | undefined)
        : undefined

  const codecs: ScreenCodecId[] = []
  let hevc444 = false

  if (mc && typeof mc.decodingInfo === 'function') {
    const [hevc444Info, hevc420Info] = await Promise.all([
      probeDecoding(mc, HEVC_444_CONTENT_TYPE),
      probeDecoding(mc, HEVC_420_CONTENT_TYPE),
    ])
    if (hevc444Info.supported && hevc444Info.powerEfficient) {
      hevc444 = true
      codecs.push('h265_444')
    }
    if (hevc444 || hevc420Info.supported) {
      codecs.push('h265')
    }
  }

  codecs.push('h264_high', 'h264_conhigh', 'h264_main', 'h264_baseline', 'jpeg')
  return { codecs, hevc444 }
}
