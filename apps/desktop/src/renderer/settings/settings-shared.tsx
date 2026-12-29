import { useEffect, useRef, useState } from 'react'
import type { HerdrSnapshot } from '../../shared/herdr.ts'
import type { MobileBridgeState } from '../../shared/mobile-bridge.ts'
import { errorMessage } from '../errors.ts'
import { TurningText } from '../ui/turning-text.tsx'
import { vela } from '../vela.ts'
import { styles } from './settings-page-styles.ts'

/** Shared Settings pane title, subtitle, and alert header. */
export function SettingsPaneHeader({
  title,
  note,
  error,
}: {
  title: string
  note: string
  error?: string | null
}) {
  return (
    <>
      <div className={styles.panelHead}>
        <div className={styles.heading}>
          <h2 className={styles.title2}>
            <TurningText text={title} delayMs={25} />
          </h2>
          <p className={styles.note}>{note}</p>
        </div>
      </div>

      {error ? (
        <p className={styles.error} role="alert">
          {error}
        </p>
      ) : null}
    </>
  )
}

/** Subscribes to live `herdr-core` snapshots for Settings panes. */
export function useHerdrSnapshotState(
  onError?: (message: string) => void,
): HerdrSnapshot | null {
  const [snapshot, setSnapshot] = useState<HerdrSnapshot | null>(null)
  const onErrorRef = useRef(onError)
  onErrorRef.current = onError

  useEffect(() => {
    let active = true
    const off = vela?.herdr?.onSnapshot?.((next) => {
      if (active) setSnapshot(next)
    })
    void vela?.herdr?.getSnapshot?.().then(
      (next) => {
        if (active) setSnapshot(next)
      },
      (cause) => {
        if (active) onErrorRef.current?.(errorMessage(cause))
      },
    )
    return () => {
      active = false
      off?.()
    }
  }, [])

  return snapshot
}

/** Subscribes to Mobile Host Bridge state updates and refreshes when the window regains visibility. */
export function useMobileBridgeSubscription(
  onState: (next: MobileBridgeState) => void,
  onError?: (message: string) => void,
): void {
  const onStateRef = useRef(onState)
  onStateRef.current = onState
  const onErrorRef = useRef(onError)
  onErrorRef.current = onError

  useEffect(() => {
    const mobileBridge = vela?.mobileBridge
    if (!mobileBridge) return
    let active = true
    const deliver = (next: MobileBridgeState) => {
      if (active) onStateRef.current(next)
    }
    const off = mobileBridge.onState(deliver)
    void mobileBridge.getState().then(deliver, (cause) => {
      if (active) onErrorRef.current?.(errorMessage(cause))
    })

    const onVisibilityChange = () => {
      if (document.visibilityState !== 'visible') return
      void mobileBridge.getState().then(deliver, () => {})
    }
    document.addEventListener('visibilitychange', onVisibilityChange)

    return () => {
      active = false
      document.removeEventListener('visibilitychange', onVisibilityChange)
      off()
    }
  }, [])
}
