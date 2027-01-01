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
