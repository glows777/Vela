import { statSync } from 'node:fs'
import { join } from 'node:path'

function ownerStatSig(file: string): string {
  try {
    const st = statSync(file)
    return `${st.ino}:${st.mtimeMs}:${st.size}`
  } catch {
    return 'missing'
  }
}

/** Polls owner `config.json` stat signatures so an idle daemon reloads automatically. */
export function startDaemonConfigWatcher(
  agentDir: string,
  reload: () => Promise<void>,
  intervalMs = 1000,
  onError?: (error: unknown) => void,
  initialSig?: string,
): { checkNow: () => Promise<void>; stop: () => void } {
  const sig = () => ownerStatSig(join(agentDir, 'config.json'))
  let lastSig = initialSig ?? sig()
  let inflight: Promise<void> | undefined
  let stopped = false
  const checkNow = (): Promise<void> => {
    if (stopped) return Promise.resolve()
    if (inflight) return inflight
    const next = sig()
    if (next === lastSig) return Promise.resolve()
    lastSig = next
    inflight = reload()
      .catch((error) => {
        onError?.(error)
      })
      .finally(() => {
        inflight = undefined
      })
    return inflight
  }
  const timer = setInterval(() => {
    void checkNow()
  }, intervalMs)
  timer.unref?.()
  return {
    checkNow,
    stop: () => {
      stopped = true
      clearInterval(timer)
    },
  }
}
