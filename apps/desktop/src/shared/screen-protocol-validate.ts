/**
 * Internal boundary validation primitives shared by `screen-protocol.ts` parsers.
 * Zero Node/Electron/Bun dependencies.
 */

import type {
  ScreenCodecId,
  ScreenDisplayInfo,
  ScreenInputChannel,
  ScreenKeyAction,
  ScreenKeyModifier,
  ScreenMode,
  ScreenPointerAction,
  ScreenPrivacyState,
  ScreenQualityPreset,
  ScreenRect,
  ScreenRtcConnectionState,
  ScreenScrollAxis,
  ScreenUnlockStatus,
  ScreenViewSize,
  ScreenWindowSummary,
} from './screen-protocol-types.ts'

export const MAX_U32 = 0xffff_ffff
export const MAX_U16 = 0xffff
export const MAX_VIEW_DIM = 16_384

export const VALID_MODES = new Set<ScreenMode>([
  'display',
  'window',
  'phone',
  'locked',
])
export const VALID_CODECS = new Set<ScreenCodecId>([
  'h265_444',
  'h265',
  'h264_high',
  'h264_conhigh',
  'h264_main',
  'h264_baseline',
  'jpeg',
])
export const VALID_PRIVACY = new Set<ScreenPrivacyState>([
  'off',
  'proving',
  'on',
  'unsupported',
])
export const VALID_UNLOCK = new Set<ScreenUnlockStatus>([
  'unlocked',
  'not_locked',
  'still_locked',
  'error',
])
export const VALID_RTC = new Set<ScreenRtcConnectionState>([
  'starting',
  'connecting',
  'connected',
  'stalled',
  'reconnecting',
  'fallback_jpeg',
  'closed',
  'failed',
])
export const VALID_POINTER = new Set<ScreenPointerAction>([
  'move',
  'down',
  'up',
  'click',
  'double',
  'right',
  'middle',
])
export const VALID_KEY_ACTION = new Set<ScreenKeyAction>([
  'press',
  'down',
  'up',
])
export const VALID_KEY_MOD = new Set<ScreenKeyModifier>([
  'cmd',
  'ctrl',
  'alt',
  'shift',
  'fn',
])
export const VALID_SCROLL_AXIS = new Set<ScreenScrollAxis>([
  'vertical',
  'horizontal',
])
export const VALID_CHANNEL = new Set<ScreenInputChannel>(['motion', 'input'])

export const isRec = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v)

export function reqNum(v: unknown, f: string): number {
  if (typeof v !== 'number' || !Number.isFinite(v)) {
    throw new TypeError(`Screen field "${f}" must be a finite number`)
  }
  return v
}

export function reqInt(
  v: unknown,
  min: number,
  max: number,
  f: string,
): number {
  const n = reqNum(v, f)
  if (!Number.isInteger(n) || n < min || n > max) {
    throw new RangeError(
      `Screen field "${f}" must be an integer in ${min}..${max}`,
    )
  }
  return n
}

export function reqUnit(v: unknown, f: string): number {
  const n = reqNum(v, f)
  if (n < 0 || n > 1) {
    throw new RangeError(`Screen field "${f}" must be normalized within 0..1`)
  }
  return n
}

export function reqBool(v: unknown, f: string): boolean {
  if (typeof v !== 'boolean') {
    throw new TypeError(`Screen field "${f}" must be a boolean`)
  }
  return v
}

export function reqStr(
  v: unknown,
  f: string,
  opts: { empty?: boolean; max?: number } = {},
): string {
  if (typeof v !== 'string') {
    throw new TypeError(`Screen field "${f}" must be a string`)
  }
  if (!opts.empty && v.length === 0) {
    throw new TypeError(`Screen field "${f}" must not be empty`)
  }
  if (opts.max !== undefined && v.length > opts.max) {
    throw new RangeError(`Screen field "${f}" exceeds max length ${opts.max}`)
  }
  return v
}

export function reqEnum<T extends string>(
  v: unknown,
  set: ReadonlySet<T>,
  f: string,
): T {
  const s = reqStr(v, f)
  if (!set.has(s as T)) throw new TypeError(`Unsupported value for "${f}"`)
  return s as T
}

export const optBool = (v: unknown, f: string): boolean | undefined =>
  v === undefined ? undefined : reqBool(v, f)
export const optNum = (v: unknown, f: string): number | undefined =>
  v === undefined ? undefined : reqNum(v, f)
export const optInt = (
  v: unknown,
  min: number,
  max: number,
  f: string,
): number | undefined => (v === undefined ? undefined : reqInt(v, min, max, f))
export const optStr = (
  v: unknown,
  f: string,
  max?: number,
): string | undefined =>
  v === undefined ? undefined : reqStr(v, f, { empty: true, max })

export function optCodecs(v: unknown, f: string): ScreenCodecId[] | undefined {
  if (v === undefined) return undefined
  if (!Array.isArray(v)) {
    throw new TypeError(`Screen field "${f}" must be an array`)
  }
  return v.map((item, i) => reqEnum(item, VALID_CODECS, `${f}[${i}]`))
}

export function optView(v: unknown, f: string): ScreenViewSize | undefined {
  if (v === undefined) return undefined
  if (!isRec(v)) throw new TypeError(`Screen field "${f}" must be an object`)
  return {
    w: reqInt(v.w, 1, MAX_VIEW_DIM, `${f}.w`),
    h: reqInt(v.h, 1, MAX_VIEW_DIM, `${f}.h`),
  }
}

export function optQuality(
  v: unknown,
  f: string,
): ScreenQualityPreset | undefined {
  if (v === undefined) return undefined
  if (!isRec(v)) throw new TypeError(`Screen field "${f}" must be an object`)
  const fps = optInt(v.fps, 1, 120, `${f}.fps`)
  const kbps = optInt(v.kbps, 300, 50_000, `${f}.kbps`)
  const maxShort = optInt(v.maxShort, 0, MAX_VIEW_DIM, `${f}.maxShort`)
  const hold = optBool(v.hold, `${f}.hold`)
  return {
    ...(fps !== undefined ? { fps } : {}),
    ...(kbps !== undefined ? { kbps } : {}),
    ...(maxShort !== undefined ? { maxShort } : {}),
    ...(hold !== undefined ? { hold } : {}),
  }
}

function parseRect(v: unknown, f: string): ScreenRect {
  if (!isRec(v)) throw new TypeError(`Screen field "${f}" must be an object`)
  return {
    x: reqNum(v.x, `${f}.x`),
    y: reqNum(v.y, `${f}.y`),
    width: reqNum(v.width, `${f}.width`),
    height: reqNum(v.height, `${f}.height`),
  }
}

export function parseDisplay(v: unknown, f: string): ScreenDisplayInfo {
  if (!isRec(v)) throw new TypeError(`Screen field "${f}" must be an object`)
  const virtual = optBool(v.virtual, `${f}.virtual`)
  return {
    id: reqInt(v.id, 0, MAX_U32, `${f}.id`),
    name: reqStr(v.name, `${f}.name`, { empty: true }),
    width: reqInt(v.width, 1, MAX_U16, `${f}.width`),
    height: reqInt(v.height, 1, MAX_U16, `${f}.height`),
    scale: reqNum(v.scale, `${f}.scale`),
    primary: reqBool(v.primary, `${f}.primary`),
    ...(virtual !== undefined ? { virtual } : {}),
    ...(v.bounds !== undefined
      ? { bounds: parseRect(v.bounds, `${f}.bounds`) }
      : {}),
  }
}

export function parseWindow(v: unknown, f: string): ScreenWindowSummary {
  if (!isRec(v)) throw new TypeError(`Screen field "${f}" must be an object`)
  const bundleId = optStr(v.bundleId, `${f}.bundleId`)
  const icon = optStr(v.icon, `${f}.icon`)
  const thumb = optStr(v.thumb, `${f}.thumb`)
  return {
    id: reqInt(v.id, 0, MAX_U32, `${f}.id`),
    pid: reqInt(v.pid, 0, MAX_U32, `${f}.pid`),
    app: reqStr(v.app, `${f}.app`, { empty: true }),
    title: reqStr(v.title, `${f}.title`, { empty: true }),
    bounds: parseRect(v.bounds, `${f}.bounds`),
    displayId: reqInt(v.displayId, 0, MAX_U32, `${f}.displayId`),
    focused: reqBool(v.focused, `${f}.focused`),
    ...(bundleId !== undefined ? { bundleId } : {}),
    ...(icon !== undefined ? { icon } : {}),
    ...(thumb !== undefined ? { thumb } : {}),
  }
}

export function parseRtcIceFields(msg: Record<string, unknown>): {
  type: 'rtc_ice'
  candidate: string
  sdpMid?: string | null
  sdpMLineIndex?: number | null
} {
  const candidate = reqStr(msg.candidate, 'candidate', {
    empty: true,
    max: 8_192,
  })
  const out: {
    type: 'rtc_ice'
    candidate: string
    sdpMid?: string | null
    sdpMLineIndex?: number | null
  } = { type: 'rtc_ice', candidate }
  if (msg.sdpMid !== undefined) {
    if (msg.sdpMid !== null && typeof msg.sdpMid !== 'string') {
      throw new TypeError('Screen field "sdpMid" must be a string or null')
    }
    out.sdpMid = msg.sdpMid
  }
  if (msg.sdpMLineIndex !== undefined) {
    out.sdpMLineIndex =
      msg.sdpMLineIndex === null
        ? null
        : reqInt(msg.sdpMLineIndex, 0, MAX_U16, 'sdpMLineIndex')
  }
  return out
}

export function parseJsonObject(
  raw: string | unknown,
  maxBytes?: number,
): Record<string, unknown> {
  if (typeof raw !== 'string') {
    if (!isRec(raw)) throw new TypeError('Screen message must be a JSON object')
    return raw
  }
  if (
    maxBytes !== undefined &&
    new TextEncoder().encode(raw).byteLength > maxBytes
  ) {
    throw new RangeError(`Screen message exceeds ${maxBytes}-byte limit`)
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    throw new SyntaxError('Malformed screen protocol JSON payload')
  }
  if (!isRec(parsed)) {
    throw new TypeError('Screen message must be a JSON object')
  }
  return parsed
}
