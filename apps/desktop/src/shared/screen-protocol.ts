/**
 * Cross-platform Remote Screen Control wire protocol shared between
 * Vela Desktop (Host Bridge + Renderer) and Vela iOS 26 (`ScreenProtocol.swift`).
 *
 * Electron-free, Node-free, and independent of Host Bridge `protocolVersion: 14`.
 *
 * Binary fallback frame layout (9-byte big-endian header + raw JPEG):
 * `[0x01][seq u32 BE][width u16 BE][height u16 BE][raw JPEG bytes]`
 */

import type {
  ScreenBinaryFrame,
  ScreenHostMessage,
  ScreenKeyModifier,
  ScreenViewerMessage,
  ScreenWsConnectParams,
} from './screen-protocol-types.ts'
import {
  isRec,
  MAX_U16,
  MAX_U32,
  MAX_VIEW_DIM,
  optBool,
  optCodecs,
  optInt,
  optNum,
  optQuality,
  optStr,
  optView,
  parseDisplay,
  parseJsonObject,
  parseRtcIceFields,
  parseWindow,
  reqBool,
  reqEnum,
  reqInt,
  reqNum,
  reqStr,
  reqUnit,
  VALID_CHANNEL,
  VALID_CODECS,
  VALID_KEY_ACTION,
  VALID_KEY_MOD,
  VALID_MODES,
  VALID_POINTER,
  VALID_PRIVACY,
  VALID_RTC,
  VALID_SCROLL_AXIS,
  VALID_UNLOCK,
} from './screen-protocol-validate.ts'

export type {
  ScreenBinaryFrame,
  ScreenCodecId,
  ScreenDiagSnapshot,
  ScreenHostMessage,
  ScreenHostState,
  ScreenMode,
  ScreenPermissionsStatus,
  ScreenPrivacyState,
  ScreenPrivacyStatus,
  ScreenQualityPreset,
  ScreenViewerMessage,
  ScreenViewSize,
  ScreenWsConnectParams,
} from './screen-protocol-types.ts'

export const SCREEN_FRAME_KIND_JPEG = 0x01
export const SCREEN_FRAME_HEADER_BYTES = 9
export const SCREEN_FRAME_MAX_JPEG_BYTES = 8 * 1024 * 1024
export const SCREEN_MAX_CLIENT_JSON_BYTES = 128 * 1024
export const SCREEN_MAX_WS_PAYLOAD_BYTES =
  SCREEN_FRAME_HEADER_BYTES + SCREEN_FRAME_MAX_JPEG_BYTES
export const SCREEN_MOTION_CHANNEL_ID = 100
export const SCREEN_PULSE_INTERVAL_MS = 1_000
export const SCREEN_STALL_TIMEOUT_MS = 6_000

const JPEG_SOI_0 = 0xff
const JPEG_SOI_1 = 0xd8
const MAX_TEXT_CHARS = 16_384
const MAX_CLIPBOARD_CHARS = 65_536
const MAX_PASSWORD_CHARS = 1_024
const MAX_SDP_CHARS = 96 * 1024

const DISALLOWED_QUERY_KEYS = new Set([
  'token',
  'access_token',
  'auth',
  'authorization',
  'bearer',
])

function assertValidJpeg(bytes: Uint8Array): void {
  if (bytes.byteLength < 2) {
    throw new RangeError(
      `Screen JPEG payload is too short (${bytes.byteLength} bytes)`,
    )
  }
  if (bytes.byteLength > SCREEN_FRAME_MAX_JPEG_BYTES) {
    throw new RangeError(
      `Screen JPEG payload (${bytes.byteLength} bytes) exceeds ${SCREEN_FRAME_MAX_JPEG_BYTES}-byte limit`,
    )
  }
  if (bytes[0] !== JPEG_SOI_0 || bytes[1] !== JPEG_SOI_1) {
    throw new RangeError(
      'Screen binary frame payload does not start with JPEG SOI (0xFFD8)',
    )
  }
}

/** Encodes `[0x01][seq u32 BE][width u16 BE][height u16 BE][raw JPEG bytes]`. */
export function encodeScreenBinaryFrame(frame: ScreenBinaryFrame): Uint8Array {
  const seq = reqInt(frame.seq, 0, MAX_U32, 'seq')
  const width = reqInt(frame.width, 1, MAX_U16, 'width')
  const height = reqInt(frame.height, 1, MAX_U16, 'height')
  assertValidJpeg(frame.jpeg)

  const out = new Uint8Array(SCREEN_FRAME_HEADER_BYTES + frame.jpeg.byteLength)
  const view = new DataView(out.buffer, out.byteOffset, out.byteLength)
  view.setUint8(0, SCREEN_FRAME_KIND_JPEG)
  view.setUint32(1, seq, false)
  view.setUint16(5, width, false)
  view.setUint16(7, height, false)
  out.set(frame.jpeg, SCREEN_FRAME_HEADER_BYTES)
  return out
}

/** Decodes and strictly validates a binary JPEG fallback frame. */
export function decodeScreenBinaryFrame(
  data: Uint8Array | ArrayBuffer,
): ScreenBinaryFrame {
  const bytes = data instanceof Uint8Array ? data : new Uint8Array(data)
  if (bytes.byteLength < SCREEN_FRAME_HEADER_BYTES) {
    throw new RangeError(
      `Screen binary frame is truncated: expected >= ${SCREEN_FRAME_HEADER_BYTES} bytes, got ${bytes.byteLength}`,
    )
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const kind = view.getUint8(0)
  if (kind !== SCREEN_FRAME_KIND_JPEG) {
    throw new RangeError(
      `Unknown screen binary frame magic byte 0x${kind.toString(16).padStart(2, '0')}`,
    )
  }
  const seq = view.getUint32(1, false)
  const width = view.getUint16(5, false)
  const height = view.getUint16(7, false)
  if (width === 0 || height === 0) {
    throw new RangeError(
      `Screen binary frame dimensions must be positive, got ${width}x${height}`,
    )
  }
  const jpeg = bytes.subarray(SCREEN_FRAME_HEADER_BYTES)
  assertValidJpeg(jpeg)
  return { seq, width, height, jpeg }
}

/**
 * Parses and validates a Viewer -> Host JSON message.
 * Never embeds secret values (such as `unlock.password`) in error messages.
 */
export function parseScreenViewerMessage(
  raw: string | unknown,
): ScreenViewerMessage {
  const msg = parseJsonObject(raw, SCREEN_MAX_CLIENT_JSON_BYTES)
  const type = reqStr(msg.type, 'type')

  switch (type) {
    case 'rtc_start': {
      const audio = optBool(msg.audio, 'audio')
      const view = optView(msg.view, 'view')
      const quality = optQuality(msg.quality, 'quality')
      const codecs = optCodecs(msg.codecs, 'codecs')
      const hevc444 = optBool(msg.hevc444, 'hevc444')
      return {
        type: 'rtc_start',
        ...(audio !== undefined ? { audio } : {}),
        ...(view !== undefined ? { view } : {}),
        ...(quality !== undefined ? { quality } : {}),
        ...(codecs !== undefined ? { codecs } : {}),
        ...(hevc444 !== undefined ? { hevc444 } : {}),
      }
    }
    case 'rtc_answer':
      return {
        type: 'rtc_answer',
        sdp: reqStr(msg.sdp, 'sdp', { max: MAX_SDP_CHARS }),
      }
    case 'rtc_ice':
      return parseRtcIceFields(msg)
    case 'rtc_quality': {
      const view = optView(msg.view, 'view')
      const quality = optQuality(msg.quality, 'quality')
      const background = optBool(msg.background, 'background')
      const framesDecoded = optInt(
        msg.framesDecoded,
        0,
        MAX_U32,
        'framesDecoded',
      )
      return {
        type: 'rtc_quality',
        ...(view !== undefined ? { view } : {}),
        ...(quality !== undefined ? { quality } : {}),
        ...(background !== undefined ? { background } : {}),
        ...(framesDecoded !== undefined ? { framesDecoded } : {}),
      }
    }
    case 'rtc_stop': {
      const reason = optStr(msg.reason, 'reason', 256)
      return reason !== undefined
        ? { type: 'rtc_stop', reason }
        : { type: 'rtc_stop' }
    }
    case 'frame_ack':
      return { type: 'frame_ack', seq: reqInt(msg.seq, 0, MAX_U32, 'seq') }
    case 'pointer': {
      const seq = optInt(msg.seq, 0, MAX_U32, 'seq')
      const fresh = optBool(msg.fresh, 'fresh')
      const channel =
        msg.channel === undefined
          ? undefined
          : reqEnum(msg.channel, VALID_CHANNEL, 'channel')
      return {
        type: 'pointer',
        action: reqEnum(msg.action, VALID_POINTER, 'action'),
        x: reqUnit(msg.x, 'x'),
        y: reqUnit(msg.y, 'y'),
        ...(seq !== undefined ? { seq } : {}),
        ...(fresh !== undefined ? { fresh } : {}),
        ...(channel !== undefined ? { channel } : {}),
      }
    }
    case 'scroll': {
      const x = msg.x === undefined ? undefined : reqUnit(msg.x, 'x')
      const y = msg.y === undefined ? undefined : reqUnit(msg.y, 'y')
      return {
        type: 'scroll',
        dx: reqNum(msg.dx, 'dx'),
        dy: reqNum(msg.dy, 'dy'),
        ...(x !== undefined ? { x } : {}),
        ...(y !== undefined ? { y } : {}),
      }
    }
    case 'scroll_to': {
      const axis =
        msg.axis === undefined
          ? undefined
          : reqEnum(msg.axis, VALID_SCROLL_AXIS, 'axis')
      return {
        type: 'scroll_to',
        value: reqUnit(msg.value, 'value'),
        ...(axis !== undefined ? { axis } : {}),
      }
    }
    case 'text':
      return {
        type: 'text',
        text: reqStr(msg.text, 'text', { max: MAX_TEXT_CHARS }),
      }
    case 'key': {
      const action =
        msg.action === undefined
          ? undefined
          : reqEnum(msg.action, VALID_KEY_ACTION, 'action')
      let modifiers: ScreenKeyModifier[] | undefined
      if (msg.modifiers !== undefined) {
        if (!Array.isArray(msg.modifiers)) {
          throw new TypeError('Screen field "modifiers" must be an array')
        }
        modifiers = msg.modifiers.map((m, i) =>
          reqEnum(m, VALID_KEY_MOD, `modifiers[${i}]`),
        )
      }
      return {
        type: 'key',
        key: reqStr(msg.key, 'key', { max: 64 }),
        ...(action !== undefined ? { action } : {}),
        ...(modifiers !== undefined ? { modifiers } : {}),
      }
    }
    case 'clipboard':
      return {
        type: 'clipboard',
        text: reqStr(msg.text, 'text', {
          empty: true,
          max: MAX_CLIPBOARD_CHARS,
        }),
      }
    case 'select_display':
      return {
        type: 'select_display',
        displayId: reqInt(msg.displayId, 0, MAX_U32, 'displayId'),
      }
    case 'select_window':
      return {
        type: 'select_window',
        windowId:
          msg.windowId === null
            ? null
            : reqInt(msg.windowId, 0, MAX_U32, 'windowId'),
      }
    case 'focus_window':
      return {
        type: 'focus_window',
        windowId: reqInt(msg.windowId, 0, MAX_U32, 'windowId'),
      }
    case 'close_window':
      return {
        type: 'close_window',
        windowId: reqInt(msg.windowId, 0, MAX_U32, 'windowId'),
      }
    case 'focus_previous':
      return { type: 'focus_previous' }
    case 'phone_display': {
      const width = optInt(msg.width, 1, MAX_VIEW_DIM, 'width')
      const height = optInt(msg.height, 1, MAX_VIEW_DIM, 'height')
      const scale = optNum(msg.scale, 'scale')
      if (scale !== undefined && (scale <= 0 || scale > 4)) {
        throw new RangeError('Screen field "scale" must be within (0, 4]')
      }
      return {
        type: 'phone_display',
        enabled: reqBool(msg.enabled, 'enabled'),
        ...(width !== undefined ? { width } : {}),
        ...(height !== undefined ? { height } : {}),
        ...(scale !== undefined ? { scale } : {}),
      }
    }
    case 'privacy_screen':
      return { type: 'privacy_screen', on: reqBool(msg.on, 'on') }
    case 'unlock': {
      if (typeof msg.password !== 'string' || msg.password.length === 0) {
        throw new TypeError('Screen unlock password must be a non-empty string')
      }
      if (msg.password.length > MAX_PASSWORD_CHARS) {
        throw new RangeError(
          `Screen unlock password exceeds max length ${MAX_PASSWORD_CHARS}`,
        )
      }
      return { type: 'unlock', password: msg.password }
    }
    case 'lock':
      return { type: 'lock' }
    default:
      throw new TypeError(`Unsupported viewer screen message type "${type}"`)
  }
}

/** Parses and validates a Host -> Viewer JSON message from the native screen host. */
export function parseScreenHostMessage(
  raw: string | unknown,
): ScreenHostMessage {
  const msg = parseJsonObject(raw)
  const type = reqStr(msg.type, 'type')

  switch (type) {
    case 'status': {
      if (!Array.isArray(msg.displays)) {
        throw new TypeError('Screen status field "displays" must be an array')
      }
      if (!isRec(msg.phoneDisplay)) {
        throw new TypeError(
          'Screen status field "phoneDisplay" must be an object',
        )
      }
      if (!isRec(msg.privacyScreen)) {
        throw new TypeError(
          'Screen status field "privacyScreen" must be an object',
        )
      }
      const pd = msg.phoneDisplay
      const ps = msg.privacyScreen
      const pdDisplayId = optInt(
        pd.displayId,
        0,
        MAX_U32,
        'phoneDisplay.displayId',
      )
      const pdWidth = optInt(pd.width, 1, MAX_VIEW_DIM, 'phoneDisplay.width')
      const pdHeight = optInt(pd.height, 1, MAX_VIEW_DIM, 'phoneDisplay.height')
      const pdScale = optNum(pd.scale, 'phoneDisplay.scale')
      const pdError = optStr(pd.error, 'phoneDisplay.error')
      const psTtlMs = optInt(ps.ttlMs, 0, 600_000, 'privacyScreen.ttlMs')
      const psReason = optStr(ps.reason, 'privacyScreen.reason')
      const codecs = optCodecs(msg.codecs, 'codecs')
      if (!codecs) {
        throw new TypeError('Screen status field "codecs" must be an array')
      }
      const error = optStr(msg.error, 'error')
      return {
        type: 'status',
        displayId: reqInt(msg.displayId, 0, MAX_U32, 'displayId'),
        width: reqInt(msg.width, 0, MAX_VIEW_DIM, 'width'),
        height: reqInt(msg.height, 0, MAX_VIEW_DIM, 'height'),
        scale: reqNum(msg.scale, 'scale'),
        mode: reqEnum(msg.mode, VALID_MODES, 'mode'),
        locked: reqBool(msg.locked, 'locked'),
        displays: msg.displays.map((d, i) => parseDisplay(d, `displays[${i}]`)),
        windows: reqBool(msg.windows, 'windows'),
        ...(msg.window !== undefined
          ? {
              window:
                msg.window === null ? null : parseWindow(msg.window, 'window'),
            }
          : {}),
        phoneDisplay: {
          active: reqBool(pd.active, 'phoneDisplay.active'),
          supported: reqBool(pd.supported, 'phoneDisplay.supported'),
          ...(pdDisplayId !== undefined ? { displayId: pdDisplayId } : {}),
          ...(pdWidth !== undefined ? { width: pdWidth } : {}),
          ...(pdHeight !== undefined ? { height: pdHeight } : {}),
          ...(pdScale !== undefined ? { scale: pdScale } : {}),
          ...(pdError !== undefined ? { error: pdError } : {}),
        },
        privacyScreen: {
          state: reqEnum(ps.state, VALID_PRIVACY, 'privacyScreen.state'),
          supported: reqBool(ps.supported, 'privacyScreen.supported'),
          ...(psTtlMs !== undefined ? { ttlMs: psTtlMs } : {}),
          ...(psReason !== undefined ? { reason: psReason } : {}),
        },
        audio: reqBool(msg.audio, 'audio'),
        codecs,
        ...(error !== undefined ? { error } : {}),
      }
    }
    case 'rtc_offer': {
      const codec =
        msg.codec === undefined
          ? undefined
          : reqEnum(msg.codec, VALID_CODECS, 'codec')
      const hevc444 = optBool(msg.hevc444, 'hevc444')
      const motionChannelId = optInt(
        msg.motionChannelId,
        0,
        MAX_U16,
        'motionChannelId',
      )
      return {
        type: 'rtc_offer',
        sdp: reqStr(msg.sdp, 'sdp', { max: MAX_SDP_CHARS }),
        ...(codec !== undefined ? { codec } : {}),
        ...(hevc444 !== undefined ? { hevc444 } : {}),
        ...(motionChannelId !== undefined ? { motionChannelId } : {}),
      }
    }
    case 'rtc_ice':
      return parseRtcIceFields(msg)
    case 'rtc': {
      const codec =
        msg.codec === undefined
          ? undefined
          : reqEnum(msg.codec, VALID_CODECS, 'codec')
      const reason = optStr(msg.reason, 'reason')
      return {
        type: 'rtc',
        state: reqEnum(msg.state, VALID_RTC, 'state'),
        ...(codec !== undefined ? { codec } : {}),
        ...(reason !== undefined ? { reason } : {}),
      }
    }
    case 'rtc_stats': {
      const qp = optNum(msg.qp, 'qp')
      const rttMs = optNum(msg.rttMs, 'rttMs')
      const path = optStr(msg.path, 'path')
      const limitKbps = optNum(msg.limitKbps, 'limitKbps')
      const framesDecoded = optInt(
        msg.framesDecoded,
        0,
        MAX_U32,
        'framesDecoded',
      )
      const packetsLost = optInt(msg.packetsLost, 0, MAX_U32, 'packetsLost')
      return {
        type: 'rtc_stats',
        width: reqInt(msg.width, 0, MAX_VIEW_DIM, 'width'),
        height: reqInt(msg.height, 0, MAX_VIEW_DIM, 'height'),
        fps: reqNum(msg.fps, 'fps'),
        kbps: reqNum(msg.kbps, 'kbps'),
        codec: reqEnum(msg.codec, VALID_CODECS, 'codec'),
        captureAgeMs: reqNum(msg.captureAgeMs, 'captureAgeMs'),
        ...(qp !== undefined ? { qp } : {}),
        ...(rttMs !== undefined ? { rttMs } : {}),
        ...(path !== undefined ? { path } : {}),
        ...(limitKbps !== undefined ? { limitKbps } : {}),
        ...(framesDecoded !== undefined ? { framesDecoded } : {}),
        ...(packetsLost !== undefined ? { packetsLost } : {}),
      }
    }
    case 'pulse': {
      const timestampMs = optNum(msg.timestampMs, 'timestampMs')
      return {
        type: 'pulse',
        seq: reqInt(msg.seq, 0, MAX_U32, 'seq'),
        frames: reqInt(msg.frames, 0, MAX_U32, 'frames'),
        captureAgeMs: reqNum(msg.captureAgeMs, 'captureAgeMs'),
        ...(timestampMs !== undefined ? { timestampMs } : {}),
      }
    }
    case 'windows': {
      if (!Array.isArray(msg.windows)) {
        throw new TypeError('Screen windows message requires a "windows" array')
      }
      return {
        type: 'windows',
        windows: msg.windows.map((w, i) => parseWindow(w, `windows[${i}]`)),
      }
    }
    case 'clipboard':
      return {
        type: 'clipboard',
        text: reqStr(msg.text, 'text', {
          empty: true,
          max: MAX_CLIPBOARD_CHARS,
        }),
      }
    case 'unlock_result': {
      const message = optStr(msg.message, 'message', 512)
      return {
        type: 'unlock_result',
        status: reqEnum(msg.status, VALID_UNLOCK, 'status'),
        ...(message !== undefined ? { message } : {}),
      }
    }
    default:
      throw new TypeError(`Unsupported host screen message type "${type}"`)
  }
}

/** Returns true when a viewer message belongs on the unordered `motion` DataChannel (id=100). */
export function isMotionInputMessage(message: ScreenViewerMessage): boolean {
  return (
    message.type === 'pointer' &&
    (message.channel === 'motion' ||
      (message.channel === undefined && message.action === 'move'))
  )
}

/** Checks whether a URL query string attempts to pass credentials in query parameters. */
export function hasDisallowedQueryToken(rawUrl: string | undefined): boolean {
  if (!rawUrl) return false
  try {
    const url = new URL(rawUrl, 'http://localhost')
    for (const key of url.searchParams.keys()) {
      if (DISALLOWED_QUERY_KEYS.has(key.toLowerCase())) return true
    }
  } catch {
    return false
  }
  return false
}

/** Parses `/v1/screen/ws` query parameters (`display`, `window`, `fit=WxH`, `bin`, `ack`). */
export function parseScreenWsConnectParams(
  rawUrl: string | undefined,
): ScreenWsConnectParams {
  const result: ScreenWsConnectParams = { binary: true, ack: true }
  if (!rawUrl) return result
  let url: URL
  try {
    url = new URL(rawUrl, 'http://localhost')
  } catch {
    return result
  }
  const displayRaw = url.searchParams.get('display')
  if (displayRaw && /^\d+$/.test(displayRaw)) {
    const id = Number.parseInt(displayRaw, 10)
    if (id <= MAX_U32) result.displayId = id
  }
  const windowRaw = url.searchParams.get('window')
  if (windowRaw && /^\d+$/.test(windowRaw)) {
    const id = Number.parseInt(windowRaw, 10)
    if (id <= MAX_U32) result.windowId = id
  }
  const fitRaw = url.searchParams.get('fit')
  if (fitRaw) {
    const match = /^(\d{1,5})x(\d{1,5})$/i.exec(fitRaw.trim())
    if (match) {
      const w = Number.parseInt(match[1]!, 10)
      const h = Number.parseInt(match[2]!, 10)
      if (w >= 1 && w <= MAX_VIEW_DIM && h >= 1 && h <= MAX_VIEW_DIM) {
        result.fit = { w, h }
      }
    }
  }
  const binRaw = url.searchParams.get('bin')
  if (binRaw === '0' || binRaw === 'false') result.binary = false
  const ackRaw = url.searchParams.get('ack')
  if (ackRaw === '0' || ackRaw === 'false') result.ack = false
  return result
}

/** Scrubs known sensitive secrets (e.g., unlock passwords or tokens) from diagnostic text. */
export function redactScreenSecrets(
  text: string,
  secrets: Iterable<string>,
): string {
  let out = text
  for (const secret of secrets) {
    if (secret.length > 0 && out.includes(secret)) {
      out = out.split(secret).join('[REDACTED]')
    }
  }
  return out
}
