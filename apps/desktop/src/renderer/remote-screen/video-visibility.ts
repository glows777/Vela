/**
 * Pure state machine for dual-track `<video>` vs JPEG `<canvas>` layer
 * visibility and 6s `pulse` stall detection.
 *
 * Guarantees that lock-screen JPEG frames and display/window transitions are
 * never occluded by a frozen `<video>` element (`showsLiveVideo =
 * rtcConnected && hasRenderedVideoFrame && !locked`).
 */

import { SCREEN_STALL_TIMEOUT_MS } from '../../shared/screen-protocol.ts'

export type VideoLayerState = {
  rtcConnected: boolean
  hasRenderedVideoFrame: boolean
  locked: boolean
  displayId: number | null
  windowId: number | null
}

export function createInitialVideoLayerState(): VideoLayerState {
  return {
    rtcConnected: false,
    hasRenderedVideoFrame: false,
    locked: false,
    displayId: null,
    windowId: null,
  }
}

export function shouldShowLiveVideo(state: VideoLayerState): boolean {
  return state.rtcConnected && state.hasRenderedVideoFrame && !state.locked
}

export function reduceVideoLayerOnStatus(
  prev: VideoLayerState,
  status: {
    locked: boolean
    displayId: number
    window?: { id: number } | null
  },
): VideoLayerState {
  const nextWindowId = status.window?.id ?? null
  const displayChanged =
    prev.displayId !== null && prev.displayId !== status.displayId
  const windowChanged =
    prev.displayId !== null && prev.windowId !== nextWindowId
  const resetFrame = status.locked || displayChanged || windowChanged
  return {
    rtcConnected: prev.rtcConnected,
    hasRenderedVideoFrame: resetFrame ? false : prev.hasRenderedVideoFrame,
    locked: status.locked,
    displayId: status.displayId,
    windowId: nextWindowId,
  }
}

export function reduceVideoLayerOnRtcState(
  prev: VideoLayerState,
  connected: boolean,
): VideoLayerState {
  return {
    ...prev,
    rtcConnected: connected,
    hasRenderedVideoFrame: connected ? prev.hasRenderedVideoFrame : false,
  }
}

export function reduceVideoLayerOnRenegotiate(
  prev: VideoLayerState,
): VideoLayerState {
  return {
    ...prev,
    hasRenderedVideoFrame: false,
  }
}

export function reduceVideoLayerOnVideoFrame(
  prev: VideoLayerState,
): VideoLayerState {
  if (prev.locked || !prev.rtcConnected) return prev
  if (prev.hasRenderedVideoFrame) return prev
  return { ...prev, hasRenderedVideoFrame: true }
}

/** Returns true when no `pulse` or frame has arrived for > 6s while connected. */
export function isPulseStalled(params: {
  connected: boolean
  lastActivityAtMs: number | null
  nowMs: number
  stallTimeoutMs?: number
}): boolean {
  if (!params.connected || params.lastActivityAtMs === null) return false
  const threshold = params.stallTimeoutMs ?? SCREEN_STALL_TIMEOUT_MS
  return params.nowMs - params.lastActivityAtMs > threshold
}

/**
 * Returns true whenever `<video>` is connected, unlocked, and waiting for a
 * newly decoded frame before revealing itself (initial connect, unlock,
 * display/window switch, or recovery after a host `stalled`/`reconnecting` pause).
 */
export function shouldArmVideoFrameNotification(
  state: VideoLayerState,
): boolean {
  return state.rtcConnected && !state.hasRenderedVideoFrame && !state.locked
}

/**
 * Resolves the active remote media dimensions for pointer normalization.
 * Guards `<canvas>` with `hasJpegFrame` so HTMLCanvasElement's default
 * `300×150` intrinsic size never overrides host `status` before frame 1.
 */
export function resolveStageMediaDimensions(params: {
  showsLiveVideo: boolean
  video: { videoWidth: number; videoHeight: number } | null
  hasJpegFrame: boolean
  canvas: { width: number; height: number } | null
  status: { width: number; height: number } | null
}): { w: number; h: number } {
  if (params.showsLiveVideo && params.video && params.video.videoWidth > 0) {
    return { w: params.video.videoWidth, h: params.video.videoHeight }
  }
  if (
    params.hasJpegFrame &&
    params.canvas &&
    params.canvas.width > 0 &&
    params.canvas.height > 0
  ) {
    return { w: params.canvas.width, h: params.canvas.height }
  }
  if (params.status && params.status.width > 0 && params.status.height > 0) {
    return { w: params.status.width, h: params.status.height }
  }
  return { w: 1920, h: 1080 }
}

export type JpegFrameInput = {
  seq: number
  width: number
  height: number
  bytes: Uint8Array
}

export type DecodedBitmapLike = {
  close(): void
}

export type CanvasDrawTarget<TBitmap extends DecodedBitmapLike = ImageBitmap> =
  {
    width: number
    height: number
    getContext(contextId: '2d'): {
      drawImage(
        image: TBitmap,
        dx: number,
        dy: number,
        dw: number,
        dh: number,
      ): void
    } | null
  }

/**
 * Generation-guarded latest-only JPEG canvas decoder queue.
 * Prevents stale in-flight `createImageBitmap` resolves from an older session
 * or reconnect from drawing onto the new session's canvas or emitting stale
 * `frame_ack` messages on the new WebSocket, while always closing bitmaps.
 */
export function createGenerationJpegDecoder<
  TBitmap extends DecodedBitmapLike = ImageBitmap,
>(options: {
  getCanvas: () => CanvasDrawTarget<TBitmap> | null
  onDrawn: () => void
  onAck: (seq: number) => void
  decode?: (bytes: Uint8Array) => Promise<TBitmap | null>
}) {
  let currentGen = 0
  let busy = false
  let pending: (JpegFrameInput & { gen: number }) | null = null

  const decodeFn =
    options.decode ??
    (async (bytes: Uint8Array): Promise<TBitmap | null> => {
      if (typeof createImageBitmap !== 'function') return null
      const owned = bytes.slice()
      return (await createImageBitmap(
        new Blob([owned], { type: 'image/jpeg' }),
      )) as unknown as TBitmap
    })

  const flush = async (): Promise<void> => {
    if (busy) return
    const next = pending
    if (!next) return
    pending = null
    if (next.gen !== currentGen) return
    busy = true
    try {
      const bitmap = await decodeFn(next.bytes)
      if (bitmap) {
        try {
          const canvas = options.getCanvas()
          if (canvas && currentGen === next.gen) {
            if (canvas.width !== next.width || canvas.height !== next.height) {
              canvas.width = next.width
              canvas.height = next.height
            }
            canvas
              .getContext('2d')
              ?.drawImage(bitmap, 0, 0, next.width, next.height)
            options.onDrawn()
          }
        } finally {
          bitmap.close()
        }
      }
    } catch {
      // Ignore transient decode failure on partial/corrupted JPEG frame.
    } finally {
      if (currentGen === next.gen) {
        options.onAck(next.seq)
      }
      busy = false
      if (pending) {
        void flush()
      }
    }
  }

  return {
    bumpGeneration(): number {
      currentGen += 1
      pending = null
      return currentGen
    },
    enqueue(gen: number, frame: JpegFrameInput): Promise<void> {
      if (gen !== currentGen) return Promise.resolve()
      pending = { ...frame, gen }
      return flush()
    },
  }
}
