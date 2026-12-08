export type NavigationDetails = {
  isMainFrame: boolean
  isSameDocument: boolean
}

/** Minimal WebContents contract for tracking per-document hydration state. */
export type HydratableWebContents = {
  isDestroyed(): boolean
  send(channel: string, ...args: unknown[]): void
  on(
    event: 'did-start-navigation',
    listener: (details: NavigationDetails) => void,
  ): unknown
  on(event: 'did-navigate', listener: () => void): unknown
  on(event: 'render-process-gone', listener: () => void): unknown
  on(event: 'destroyed', listener: () => void): unknown
  removeListener(
    event: 'did-start-navigation',
    listener: (details: NavigationDetails) => void,
  ): unknown
  removeListener(event: 'did-navigate', listener: () => void): unknown
  removeListener(event: 'render-process-gone', listener: () => void): unknown
  removeListener(event: 'destroyed', listener: () => void): unknown
}

export type HydratableWindow<
  S extends HydratableWebContents = HydratableWebContents,
> = {
  isDestroyed(): boolean
  webContents: S
}

export type HydratedSenderTracker<
  S extends HydratableWebContents = HydratableWebContents,
> = {
  capture(sender?: S): number | undefined
  claim(sender: S | undefined, token: number | undefined): boolean
  isCurrent(sender: S, token: number): boolean
  reset(): void
  dispose(): void
}

type TrackerEntry = {
  generation: number
  hydratedGeneration: number
  detach: () => void
}

/**
 * Tracks which renderer document load on a `WebContents` has already triggered active-stream
 * hydration. Main-frame navigations (`⌘R` / `webContents.reload()`) and renderer crashes advance
 * the sender's document generation so the reloaded document re-hydrates active runs, while
 * in-flight calls from an older generation are rejected.
 */
export function createHydratedSenderTracker<
  S extends HydratableWebContents = HydratableWebContents,
>(): HydratedSenderTracker<S> {
  const entries = new Map<S, TrackerEntry>()

  const ensureEntry = (sender: S): TrackerEntry => {
    const existing = entries.get(sender)
    if (existing) return existing

    const entry: TrackerEntry = {
      generation: 0,
      hydratedGeneration: -1,
      detach: () => {},
    }

    const invalidate = () => {
      entry.generation += 1
      entry.hydratedGeneration = -1
    }

    const onStartNavigation = (details: NavigationDetails) => {
      if (!details.isMainFrame || details.isSameDocument) return
      invalidate()
    }

    const onDestroyed = () => {
      detach()
    }

    const detach = () => {
      sender.removeListener('did-start-navigation', onStartNavigation)
      sender.removeListener('did-navigate', invalidate)
      sender.removeListener('render-process-gone', invalidate)
      sender.removeListener('destroyed', onDestroyed)
      entries.delete(sender)
    }

    entry.detach = detach
    sender.on('did-start-navigation', onStartNavigation)
    sender.on('did-navigate', invalidate)
    sender.on('render-process-gone', invalidate)
    sender.on('destroyed', onDestroyed)
    entries.set(sender, entry)
    return entry
  }

  return {
    capture(sender) {
      if (!sender || sender.isDestroyed()) return undefined
      return ensureEntry(sender).generation
    },
    claim(sender, token) {
      if (!sender || token === undefined || sender.isDestroyed()) return false
      const entry = entries.get(sender)
      if (!entry) return false
      if (entry.generation !== token || entry.hydratedGeneration === token) {
        return false
      }
      entry.hydratedGeneration = token
      return true
    },
    isCurrent(sender, token) {
      if (sender.isDestroyed()) return false
      return entries.get(sender)?.generation === token
    },
    reset() {
      for (const entry of entries.values()) {
        entry.generation += 1
        entry.hydratedGeneration = -1
      }
    },
    dispose() {
      for (const entry of [...entries.values()]) {
        entry.detach()
      }
    },
  }
}

/**
 * Builds targeted stream hydration callbacks that drop events for the initiating `WebContents`
 * once it navigates away from `targetToken` or is destroyed.
 */
export function createTargetStreamPublisher<
  E,
  S extends HydratableWebContents = HydratableWebContents,
  W extends HydratableWindow<S> = HydratableWindow<S>,
>(params: {
  channel: string
  targetSender: S
  targetToken?: number
  isDisposed: () => boolean
  isCurrent: (sender: S, token: number) => boolean
  getAllWindows: () => readonly W[]
}): { target: (ev: E) => void; others: (ev: E) => void } {
  const {
    channel,
    targetSender,
    targetToken,
    isDisposed,
    isCurrent,
    getAllWindows,
  } = params
  return {
    target: (ev) => {
      if (isDisposed() || targetSender.isDestroyed()) return
      if (targetToken !== undefined && !isCurrent(targetSender, targetToken)) {
        return
      }
      targetSender.send(channel, ev)
    },
    others: (ev) => {
      if (isDisposed()) return
      for (const window of getAllWindows()) {
        if (!window.isDestroyed() && window.webContents !== targetSender) {
          window.webContents.send(channel, ev)
        }
      }
    },
  }
}
