/**
 * Shared wire types for Vela Remote Screen Control (`screen-protocol.ts` <-> `ScreenProtocol.swift`).
 * Pure TypeScript type definitions — zero runtime code, zero Node/Electron imports.
 */

export type ScreenMode = 'display' | 'window' | 'phone' | 'locked'

export type ScreenCodecId =
  | 'h265_444'
  | 'h265'
  | 'h264_high'
  | 'h264_conhigh'
  | 'h264_main'
  | 'h264_baseline'
  | 'jpeg'

export type ScreenPrivacyState = 'off' | 'proving' | 'on' | 'unsupported'

export type ScreenUnlockStatus =
  | 'unlocked'
  | 'not_locked'
  | 'still_locked'
  | 'error'

export type ScreenRtcConnectionState =
  | 'starting'
  | 'connecting'
  | 'connected'
  | 'stalled'
  | 'reconnecting'
  | 'fallback_jpeg'
  | 'closed'
  | 'failed'

export type ScreenPointerAction =
  | 'move'
  | 'down'
  | 'up'
  | 'click'
  | 'double'
  | 'right'
  | 'middle'

export type ScreenKeyAction = 'press' | 'down' | 'up'
export type ScreenKeyModifier = 'cmd' | 'ctrl' | 'alt' | 'shift' | 'fn'
export type ScreenScrollAxis = 'vertical' | 'horizontal'
export type ScreenInputChannel = 'motion' | 'input'
type ScreenPermissionState = 'granted' | 'denied' | 'unknown'
export type ScreenHostState =
  | 'idle'
  | 'starting'
  | 'running'
  | 'degraded'
  | 'stopped'
  | 'error'

export type ScreenRect = { x: number; y: number; width: number; height: number }
export type ScreenViewSize = { w: number; h: number }
export type ScreenQualityPreset = {
  fps?: number
  kbps?: number
  maxShort?: number
  hold?: boolean
}

export type ScreenDisplayInfo = {
  id: number
  name: string
  width: number
  height: number
  scale: number
  primary: boolean
  virtual?: boolean
  bounds?: ScreenRect
}

export type ScreenWindowSummary = {
  id: number
  pid: number
  app: string
  bundleId?: string
  title: string
  bounds: ScreenRect
  displayId: number
  focused: boolean
  icon?: string
  thumb?: string
}

type ScreenPhoneDisplayState = {
  active: boolean
  supported: boolean
  displayId?: number
  width?: number
  height?: number
  scale?: number
  error?: string
}

export type ScreenPrivacyStatus = {
  state: ScreenPrivacyState
  supported: boolean
  ttlMs?: number
  reason?: string
}

export type ScreenPermissionsStatus = {
  screenRecording: ScreenPermissionState
  accessibility: ScreenPermissionState
}

export type ScreenBinaryFrame = {
  seq: number
  width: number
  height: number
  jpeg: Uint8Array
}

export type ScreenWsConnectParams = {
  displayId?: number
  windowId?: number
  fit?: ScreenViewSize
  binary: boolean
  ack: boolean
}

type ScreenHostStatusMessage = {
  type: 'status'
  displayId: number
  width: number
  height: number
  scale: number
  mode: ScreenMode
  locked: boolean
  displays: ScreenDisplayInfo[]
  windows: boolean
  window?: ScreenWindowSummary | null
  phoneDisplay: ScreenPhoneDisplayState
  privacyScreen: ScreenPrivacyStatus
  audio: boolean
  codecs: ScreenCodecId[]
  error?: string
}

type ScreenHostRtcStatsMessage = {
  type: 'rtc_stats'
  width: number
  height: number
  fps: number
  kbps: number
  qp?: number
  rttMs?: number
  codec: ScreenCodecId
  path?: string
  limitKbps?: number
  captureAgeMs: number
  framesDecoded?: number
  packetsLost?: number
}

export type ScreenHostMessage =
  | ScreenHostStatusMessage
  | {
      type: 'rtc_offer'
      sdp: string
      codec?: ScreenCodecId
      hevc444?: boolean
      motionChannelId?: number
    }
  | {
      type: 'rtc_ice'
      candidate: string
      sdpMid?: string | null
      sdpMLineIndex?: number | null
    }
  | {
      type: 'rtc'
      state: ScreenRtcConnectionState
      codec?: ScreenCodecId
      reason?: string
    }
  | ScreenHostRtcStatsMessage
  | {
      type: 'pulse'
      seq: number
      frames: number
      captureAgeMs: number
      timestampMs?: number
    }
  | { type: 'windows'; windows: ScreenWindowSummary[] }
  | { type: 'clipboard'; text: string }
  | { type: 'unlock_result'; status: ScreenUnlockStatus; message?: string }

export type ScreenViewerMessage =
  | {
      type: 'rtc_start'
      audio?: boolean
      view?: ScreenViewSize
      quality?: ScreenQualityPreset
      codecs?: ScreenCodecId[]
      hevc444?: boolean
    }
  | { type: 'rtc_answer'; sdp: string }
  | {
      type: 'rtc_ice'
      candidate: string
      sdpMid?: string | null
      sdpMLineIndex?: number | null
    }
  | {
      type: 'rtc_quality'
      view?: ScreenViewSize
      quality?: ScreenQualityPreset
      background?: boolean
      framesDecoded?: number
    }
  | { type: 'rtc_stop'; reason?: string }
  | { type: 'frame_ack'; seq: number }
  | {
      type: 'pointer'
      action: ScreenPointerAction
      x: number
      y: number
      seq?: number
      fresh?: boolean
      channel?: ScreenInputChannel
    }
  | { type: 'scroll'; dx: number; dy: number; x?: number; y?: number }
  | { type: 'scroll_to'; value: number; axis?: ScreenScrollAxis }
  | { type: 'text'; text: string }
  | {
      type: 'key'
      key: string
      action?: ScreenKeyAction
      modifiers?: ScreenKeyModifier[]
    }
  | { type: 'clipboard'; text: string }
  | { type: 'select_display'; displayId: number }
  | { type: 'select_window'; windowId: number | null }
  | { type: 'focus_window'; windowId: number }
  | { type: 'close_window'; windowId: number }
  | { type: 'focus_previous' }
  | {
      type: 'phone_display'
      enabled: boolean
      width?: number
      height?: number
      scale?: number
    }
  | { type: 'privacy_screen'; on: boolean }
  | { type: 'unlock'; password: string }
  | { type: 'lock' }

/** Zero-secret diagnostic snapshot served by `GET /v1/screen/diag`. */
export type ScreenDiagSnapshot = {
  ok: true
  hostState: ScreenHostState
  activeViewers: number
  mode: ScreenMode
  locked: boolean
  codec: ScreenCodecId | null
  fps: number
  bitrateKbps: number
  rttMs: number | null
  captureAgeMs: number | null
  privacyState: ScreenPrivacyState
  relockArmed: boolean
  permissions: ScreenPermissionsStatus
  droppedFrames: number
  pulseSeq: number
  stalled: boolean
  lastError?: string
}
