/**
 * Latest-frame-only JPEG fallback backpressure queue driven by `frame_ack`.
 *
 * Bounded O(1) memory per viewer: retains at most one pending newest frame while
 * waiting for the in-flight frame to be acknowledged, dropping stale intermediate
 * frames so slow links never build latency queues.
 */

import type { ScreenBinaryFrame } from '../../shared/screen-protocol.ts'

type FrameBackpressureStats = {
  inFlightSeq: number | null
  hasPending: boolean
  sentFrames: number
  ackedFrames: number
  droppedFrames: number
}

export type FrameBackpressureQueue = {
  enqueue(frame: ScreenBinaryFrame): ScreenBinaryFrame | null
  ack(seq: number): ScreenBinaryFrame | null
  clear(): void
  getStats(): FrameBackpressureStats
}

export function createFrameBackpressureQueue(
  options: { ackRequired?: boolean } = {},
): FrameBackpressureQueue {
  const ackRequired = options.ackRequired ?? true
  let inFlightSeq: number | null = null
  let pending: ScreenBinaryFrame | null = null
  let sentFrames = 0
  let ackedFrames = 0
  let droppedFrames = 0

  return {
    enqueue(frame: ScreenBinaryFrame): ScreenBinaryFrame | null {
      if (!ackRequired) {
        sentFrames += 1
        return frame
      }
      if (inFlightSeq === null) {
        inFlightSeq = frame.seq
        sentFrames += 1
        return frame
      }
      if (pending !== null) {
        droppedFrames += 1
      }
      pending = frame
      return null
    },

    ack(seq: number): ScreenBinaryFrame | null {
      if (!ackRequired || inFlightSeq === null || seq < inFlightSeq) {
        return null
      }
      ackedFrames += 1
      if (pending !== null) {
        const next = pending
        pending = null
        inFlightSeq = next.seq
        sentFrames += 1
        return next
      }
      inFlightSeq = null
      return null
    },

    clear(): void {
      pending = null
      inFlightSeq = null
    },

    getStats(): FrameBackpressureStats {
      return {
        inFlightSeq,
        hasPending: pending !== null,
        sentFrames,
        ackedFrames,
        droppedFrames,
      }
    },
  }
}
