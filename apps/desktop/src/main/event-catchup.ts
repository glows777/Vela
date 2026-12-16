import type { RuntimeEvent, VelaRuntime } from '@glows777/vela'
import { isDisconnectError } from './disconnect-error.ts'

type EventDeliveryMeta = {
  replayed: boolean
}

interface EventCatchUpHooks {
  onIngress?: (event: RuntimeEvent) => void
  onSkipped?: (event: RuntimeEvent) => void
  onResetBarriers?: () => void
  onDropped?: (event: RuntimeEvent, error: unknown) => void
}

/**
 * Subscribes to `rt.events` while replaying missed `afterSeq` events across daemon reconnects
 * in strict monotonic `seq` order without duplicate delivery, advancing the committed cursor
 * only after `onEvent` finishes while `isCurrent()` holds.
 *
 * Transport/disconnect failures and `events.list` errors leave the cursor frozen and retry with
 * capped exponential backoff. Repeated non-disconnect `onEvent` failures on the same `seq` are
 * isolated after `maxEventAttempts` so one poison-pill event cannot wedge all sessions.
 */
export function createReconnectableEventCatchUp(options?: {
  retryDelayMs?: number
  maxRetryDelayMs?: number
  maxEventAttempts?: number
}) {
  const baseRetryDelayMs = Math.max(0, options?.retryDelayMs ?? 150)
  const maxRetryDelayMs = Math.max(
    baseRetryDelayMs,
    options?.maxRetryDelayMs ?? 5_000,
  )
  const maxEventAttempts = Math.max(1, options?.maxEventAttempts ?? 3)
  let ackedSeq: number | undefined
  let failedSeq: number | undefined
  let failedAttempts = 0
  let activeDrain = Promise.resolve()
  let activeBind: symbol | undefined
  let activeMode: 'baseline' | 'sync' | 'live' | undefined
  let activeIsCurrent: (() => boolean) | undefined

  const advanceAck = (seq: number) => {
    if (ackedSeq === undefined || seq > ackedSeq) {
      ackedSeq = seq
    }
    if (failedSeq !== undefined && failedSeq <= seq) {
      failedSeq = undefined
      failedAttempts = 0
    }
  }

  return {
    drain(): Promise<void> {
      return activeDrain
    },
    liveSeq(): number | undefined {
      return activeMode === 'live' && activeIsCurrent?.() ? ackedSeq : undefined
    },
    bind(
      rt: VelaRuntime,
      onEvent: (
        event: RuntimeEvent,
        meta: EventDeliveryMeta,
      ) => Promise<void> | void,
      isCurrent: () => boolean,
      hooks?: EventCatchUpHooks,
    ): () => void {
      const bindToken = Symbol('event-catchup-bind')
      let mode: 'baseline' | 'sync' | 'live' =
        ackedSeq === undefined ? 'baseline' : 'sync'
      let minLiveSeqDuringBaseline: number | undefined
      const bufferedLive: RuntimeEvent[] = []
      let closed = false
      let retryDelay = baseRetryDelayMs
      let retryTimer: ReturnType<typeof setTimeout> | undefined
      let wakeSleep: (() => void) | undefined
      let pumping: Promise<void> | undefined

      const isActive = () => !closed && isCurrent()
      const setMode = (next: 'baseline' | 'sync' | 'live') => {
        mode = next
        if (activeBind === bindToken) activeMode = next
      }
      activeBind = bindToken
      activeMode = mode
      activeIsCurrent = isActive

      const resetRetryDelay = () => {
        retryDelay = baseRetryDelayMs
      }

      const nextRetryDelay = (): number => {
        const current = retryDelay
        retryDelay = Math.min(
          maxRetryDelayMs,
          Math.max(baseRetryDelayMs, retryDelay * 2),
        )
        return current
      }

      const sleep = (ms: number) =>
        new Promise<void>((resolve) => {
          if (!isActive()) {
            resolve()
            return
          }
          wakeSleep = () => {
            wakeSleep = undefined
            resolve()
          }
          retryTimer = setTimeout(() => {
            retryTimer = undefined
            wakeSleep = undefined
            resolve()
          }, ms)
          retryTimer.unref?.()
        })

      const handleEventFailure = (
        event: RuntimeEvent,
        error: unknown,
      ): boolean => {
        if (!isActive() || isDisconnectError(error)) return false
        if (failedSeq === event.seq) {
          failedAttempts += 1
        } else {
          failedSeq = event.seq
          failedAttempts = 1
        }
        if (failedAttempts < maxEventAttempts) return false
        advanceAck(event.seq)
        hooks?.onSkipped?.(event)
        try {
          hooks?.onDropped?.(event, error)
        } catch (hookError) {
          console.error('Event catch-up onDropped hook failed:', hookError)
        }
        return true
      }

      const probeTailSeq = async (): Promise<number | undefined> => {
        if (minLiveSeqDuringBaseline !== undefined) {
          return Math.max(0, minLiveSeqDuringBaseline - 1)
        }
        const latest = await rt.events.list({ order: 'desc', limit: 1 })
        if (!isActive()) return undefined
        if (minLiveSeqDuringBaseline !== undefined) {
          return Math.max(0, minLiveSeqDuringBaseline - 1)
        }
        return latest[0]?.seq ?? 0
      }

      const deliverOne = async (
        event: RuntimeEvent,
        replayed: boolean,
      ): Promise<boolean> => {
        if (!isActive()) {
          hooks?.onSkipped?.(event)
          return false
        }
        if (ackedSeq !== undefined && event.seq <= ackedSeq) {
          hooks?.onSkipped?.(event)
          return true
        }
        await onEvent(event, { replayed })
        if (!isActive()) return false
        advanceAck(event.seq)
        resetRetryDelay()
        return true
      }

      const runPump = async (): Promise<void> => {
        while (isActive()) {
          if (mode === 'baseline') {
            try {
              const tail = await probeTailSeq()
              if (!isActive() || tail === undefined) return
              ackedSeq ??= tail
              resetRetryDelay()
              setMode('live')
            } catch {
              if (!isActive()) return
              await sleep(nextRetryDelay())
              continue
            }
          }

          if (mode === 'sync') {
            let cursor = ackedSeq ?? 0
            let failedSync = false
            while (isActive()) {
              let page: RuntimeEvent[]
              try {
                page = await rt.events.list({ afterSeq: cursor, limit: 200 })
              } catch {
                failedSync = true
                break
              }
              if (!isActive()) return
              const orderedPage = [...page].sort((a, b) => a.seq - b.seq)
              for (const evt of orderedPage) {
                try {
                  const ok = await deliverOne(evt, true)
                  if (!ok) return
                  cursor = evt.seq
                } catch (error) {
                  if (!isActive()) return
                  if (handleEventFailure(evt, error)) {
                    cursor = evt.seq
                    continue
                  }
                  failedSync = true
                  break
                }
              }
              if (failedSync) break
              const lastSeq = orderedPage.at(-1)?.seq
              if (page.length < 200 || lastSeq === undefined) break
              cursor = lastSeq
            }
            if (!isActive()) return
            if (failedSync) {
              await sleep(nextRetryDelay())
              continue
            }
            setMode('live')
          }

          if (bufferedLive.length === 0) {
            return
          }
          const pending = bufferedLive.splice(0).sort((a, b) => a.seq - b.seq)
          let failedLive = false
          for (let i = 0; i < pending.length; i++) {
            const live = pending[i]!
            if (ackedSeq !== undefined && live.seq <= ackedSeq) {
              hooks?.onSkipped?.(live)
              continue
            }
            try {
              const ok = await deliverOne(live, false)
              if (!ok) return
            } catch (error) {
              if (!isActive()) return
              if (handleEventFailure(live, error)) continue
              // Keep live + remaining buffered events unacknowledged and resync from ackedSeq.
              bufferedLive.unshift(...pending.slice(i))
              setMode('sync')
              hooks?.onResetBarriers?.()
              failedLive = true
              break
            }
          }
          if (failedLive) {
            if (!isActive()) return
            await sleep(nextRetryDelay())
          }
        }
      }

      const schedulePump = (): void => {
        if (!isActive() || pumping) return
        const current = runPump()
          .catch(() => {})
          .finally(() => {
            pumping = undefined
            if (isActive() && (mode !== 'live' || bufferedLive.length > 0)) {
              schedulePump()
            }
          })
        pumping = current
        activeDrain = current
      }

      const unsub = rt.events.subscribe((event) => {
        if (!isActive()) return
        if (mode === 'live') {
          hooks?.onIngress?.(event)
        }
        if (
          mode === 'baseline' &&
          (minLiveSeqDuringBaseline === undefined ||
            event.seq < minLiveSeqDuringBaseline)
        ) {
          minLiveSeqDuringBaseline = event.seq
        }
        bufferedLive.push(event)
        schedulePump()
      })

      schedulePump()

      return () => {
        closed = true
        if (activeBind === bindToken) {
          activeBind = undefined
          activeMode = undefined
          activeIsCurrent = undefined
        }
        for (const buffered of bufferedLive.splice(0)) {
          hooks?.onSkipped?.(buffered)
        }
        if (ackedSeq === undefined && minLiveSeqDuringBaseline !== undefined) {
          ackedSeq = Math.max(0, minLiveSeqDuringBaseline - 1)
        }
        if (retryTimer) {
          clearTimeout(retryTimer)
          retryTimer = undefined
        }
        wakeSleep?.()
        bufferedLive.length = 0
        unsub()
      }
    },
  }
}
