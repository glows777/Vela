import { THINKING_LEVELS } from '../../shared/provider-types.ts'

export type ReconciledEngine = 'codex' | 'claude-code' | 'pi'

export interface PeerConfigSnapshot {
  model?: string
  effort?: string | null
  permissionMode?: string | null
  sandbox?: string | null
}

export interface PeerConfigDesired {
  model?: string
  effort?: string
  permissionMode?: string | null
  sandbox?: string | null
}

export interface PeerConfigDiff {
  model?: string
  effort?: string | null
  permissionMode?: string | null
  sandbox?: string | null
}

export function normalizePeerEffort(
  engine: ReconciledEngine,
  effort: string | undefined,
): string | undefined {
  if (effort === undefined) return undefined
  if (engine === 'codex' && effort === 'off') return 'none'
  return effort
}

export function resolveCompatibleThinkingLevel(
  level: string | undefined,
  supported: readonly string[] | undefined,
  exact: boolean,
): string | undefined {
  if (level === undefined || supported?.includes(level)) return level
  if (exact) throw Error('Unsupported Codex effort for the selected model')
  const available = THINKING_LEVELS.filter((entry) =>
    supported?.includes(entry),
  )
  const order: readonly string[] = THINKING_LEVELS
  const rank = order.indexOf(level)
  return (
    available.find((entry) => THINKING_LEVELS.indexOf(entry) >= rank) ??
    available.at(-1)
  )
}

export function diffPeerConfig(
  observed: PeerConfigSnapshot,
  desired: PeerConfigDesired,
  engine: ReconciledEngine,
): PeerConfigDiff {
  const diff: PeerConfigDiff = {}
  if (desired.model !== undefined && desired.model !== observed.model) {
    diff.model = desired.model
  }
  const normalizedEffort = normalizePeerEffort(engine, desired.effort)
  if (normalizedEffort !== undefined && normalizedEffort !== observed.effort) {
    diff.effort = normalizedEffort
  }
  if (
    desired.permissionMode !== undefined &&
    desired.permissionMode !== observed.permissionMode
  ) {
    diff.permissionMode = desired.permissionMode
  }
  if (desired.sandbox !== undefined && desired.sandbox !== observed.sandbox) {
    diff.sandbox = desired.sandbox
  }
  return diff
}

function hasPeerConfigDiff(diff: PeerConfigDiff): boolean {
  return (
    diff.model !== undefined ||
    diff.effort !== undefined ||
    diff.permissionMode !== undefined ||
    diff.sandbox !== undefined
  )
}

export interface PeerConfigReconciler {
  readonly observed: Readonly<PeerConfigSnapshot>
  readonly desired: Readonly<PeerConfigDesired>
  readonly reconciling: boolean
  reconcile(
    next: PeerConfigDesired,
    apply: (
      diff: PeerConfigDiff,
      candidate: Readonly<PeerConfigDesired>,
    ) => Promise<PeerConfigSnapshot>,
  ): Promise<{
    changed: boolean
    observed: Readonly<PeerConfigSnapshot>
    desired: Readonly<PeerConfigDesired>
  }>
  admitTurn<T>(fn: () => T | Promise<T>): Promise<T>
}

export function createPeerConfigReconciler(
  engine: ReconciledEngine,
  initialObserved: PeerConfigSnapshot,
  initialDesired: PeerConfigDesired = {},
): PeerConfigReconciler {
  let observed: PeerConfigSnapshot = { ...initialObserved }
  let desired: PeerConfigDesired = {
    ...(initialObserved.model !== undefined && {
      model: initialObserved.model,
    }),
    ...(initialObserved.permissionMode !== undefined && {
      permissionMode: initialObserved.permissionMode,
    }),
    ...(initialObserved.sandbox !== undefined && {
      sandbox: initialObserved.sandbox,
    }),
    ...initialDesired,
  }
  let tail: Promise<void> = Promise.resolve()
  let activeReconciles = 0

  function runSerialized<T>(fn: () => Promise<T>): Promise<T> {
    const prev = tail
    let release!: () => void
    tail = new Promise<void>((resolve) => {
      release = resolve
    })
    return prev.then(fn).finally(release)
  }

  return {
    get observed() {
      return observed
    },
    get desired() {
      return desired
    },
    get reconciling() {
      return activeReconciles > 0
    },
    reconcile(next, apply) {
      activeReconciles++
      return runSerialized(async () => {
        const candidate: PeerConfigDesired = { ...desired, ...next }
        const diff = diffPeerConfig(observed, candidate, engine)
        if (!hasPeerConfigDiff(diff)) {
          desired = candidate
          return { changed: false, observed, desired }
        }
        const confirmed = await apply(diff, candidate)
        observed = { ...observed, ...confirmed }
        desired = candidate
        return { changed: true, observed, desired }
      }).finally(() => {
        activeReconciles--
      })
    },
    admitTurn(fn) {
      if (activeReconciles === 0) {
        try {
          return Promise.resolve(fn())
        } catch (error) {
          return Promise.reject(error)
        }
      }
      return runSerialized(() => Promise.resolve(fn()))
    },
  }
}
