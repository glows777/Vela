import { mock } from 'bun:test'
import type { VelaRuntime } from '@glows777/vela'
import type { TraySnapshot } from '../../src/shared/bridge.ts'

const activeTimers = new Set<ReturnType<typeof setTimeout>>()
let unrefCalls = 0
const origSetTimeout = globalThis.setTimeout
const origClearTimeout = globalThis.clearTimeout

globalThis.setTimeout = ((
  fn: (...args: unknown[]) => void,
  ms?: number,
  ...rest: unknown[]
) => {
  const handle = origSetTimeout(
    (...args: unknown[]) => {
      activeTimers.delete(handle)
      fn(...args)
    },
    ms,
    ...rest,
  )
  activeTimers.add(handle)
  const origUnref = handle.unref?.bind(handle)
  handle.unref = () => {
    unrefCalls += 1
    origUnref?.()
    return handle
  }
  return handle
}) as typeof setTimeout

globalThis.clearTimeout = ((handle?: ReturnType<typeof setTimeout>) => {
  if (handle !== undefined) activeTimers.delete(handle)
  return origClearTimeout(handle)
}) as typeof clearTimeout

const updates: Array<{
  status: string
  runningCount: number
  disconnected?: boolean
}> = []
let savedLarkToggle: ((next: boolean) => void) | undefined
let disposedTrays = 0

mock.module('electron', () => ({
  app: { isReady: () => true, quit: () => {}, getPath: () => '/tmp' },
  BrowserWindow: { getAllWindows: () => [], getFocusedWindow: () => undefined },
  dialog: { showMessageBox: async () => ({ response: 0 }) },
  powerMonitor: { on: () => {}, off: () => {} },
}))

mock.module('../../src/main/tray.ts', () => ({
  createDesktopTray: (opts: {
    initialSnapshot: TraySnapshot
    onToggleLark: (next: boolean) => void
  }) => {
    updates.push({
      status: opts.initialSnapshot.status,
      runningCount: opts.initialSnapshot.runningCount,
      ...(opts.initialSnapshot.disconnected ? { disconnected: true } : {}),
    })
    savedLarkToggle = opts.onToggleLark
    return {
      update: (snap: TraySnapshot) => {
        updates.push({
          status: snap.status,
          runningCount: snap.runningCount,
          ...(snap.disconnected ? { disconnected: true } : {}),
        })
      },
      refreshMenu: () => {},
      dispose: () => {
        disposedTrays += 1
      },
    }
  },
}))

const fetchCalls: Array<{
  rt: VelaRuntime
  throughSeq?: number
  deferred: PromiseWithResolvers<TraySnapshot>
}> = []

mock.module('../../src/main/runtime-listing.ts', () => ({
  fetchDesktopTraySnapshot: (
    rt: VelaRuntime,
    _pinned: readonly string[],
    throughSeq?: number,
  ) => {
    const deferred = Promise.withResolvers<TraySnapshot>()
    fetchCalls.push({ rt, throughSeq, deferred })
    return deferred.promise
  },
}))

const { buildTraySnapshot } = await import('../../src/main/tray-model.ts')
const { startDesktopTrayHost } = await import('../../src/main/tray-host.ts')

const wait = (ms: number) =>
  new Promise<void>((resolve) => {
    origSetTimeout(resolve, ms)
  })

const snap = (running: number) =>
  buildTraySnapshot({
    sessions: Array.from({ length: running }, (_, i) => ({
      channel: 'local',
      sessionId: `s-${i}`,
      chatId: 'p1',
      chatKind: 'direct',
      projectId: 'p1',
      task: `Task ${i}`,
      state: 'running',
      requester: { id: 'u', name: 'You' },
      updatedAt: '2026-12-16T00:00:00.000Z',
    })),
    larkEnabled: false,
    larkConnected: false,
  })

const rt1 = {
  id: 'rt1',
  settings: {
    saveLark: async () => ({ lark: { enabled: true } }),
  },
} as unknown as VelaRuntime
const rt2 = { id: 'rt2' } as unknown as VelaRuntime

let currentRt = rt1
let disconnected = false
let disposed = false
let larkSavedCount = 0
const liveSeq = 42
const publishedErrors: string[] = []
console.error = () => {}

delete process.env.VELA_DESKTOP_DISABLE_TRAY
const host = await startDesktopTrayHost({
  getRuntime: () => currentRt,
  getPinnedWorkspaces: () => [],
  getLiveSeq: () => liveSeq,
  onLarkSaved: () => {
    larkSavedCount += 1
  },
  debounceMs: 25,
  isDisposed: () => disposed,
  isDisconnected: () => disconnected,
  isWindowVisible: () => false,
  withPreferences: (s) => s as never,
  publish: (event) => {
    if (event.type === 'error') publishedErrors.push(event.value.code)
  },
  revealAndPublish: () => {},
  revealAndNavigate: () => {},
})

const afterStartUpdates = updates.length
const initialStatus = updates[0]?.status
const initialFetchCount = fetchCalls.length
const initialThroughSeq = fetchCalls[0]?.throughSeq

// Resolve initial fetch; tray updates to running=1.
fetchCalls[0]!.deferred.resolve(snap(1))
await Promise.resolve()
await Promise.resolve()
const afterInitialResolve = updates.at(-1)

// Burst 10 refresh() calls within one debounce window -> 1 fetch.
const burstPromises = Array.from({ length: 10 }, () => host.refresh())
const duringDebounceFetchCount = fetchCalls.length
await wait(45)
const afterDebounceFetchCount = fetchCalls.length

// Dirty 5 times while fetch #2 is in flight -> at most 1 trailing refresh after it finishes.
const inFlightPromises = Array.from({ length: 5 }, () => host.refresh())
fetchCalls[1]!.deferred.resolve(snap(2))
await Promise.all(burstPromises)
const rightAfterInFlight = fetchCalls.length
await wait(45)
const afterTrailingFetchCount = fetchCalls.length
fetchCalls[2]!.deferred.resolve(snap(3))
await Promise.all(inFlightPromises)
const afterTrailingResolve = updates.at(-1)

// onToggleLark notifies onLarkSaved and schedules a refresh.
savedLarkToggle?.(true)
await wait(45)
fetchCalls[3]!.deferred.resolve(snap(4))
await Promise.resolve()
await Promise.resolve()

// markDisconnected cancels pending timer, resolves waiter, ignores hung old fetch, and lets rt2 refresh.
const pendingBeforeDisconnect = host.refresh()
const timersBeforeDisconnect = activeTimers.size
disconnected = true
host.markDisconnected()
await pendingBeforeDisconnect
const timersAfterDisconnect = activeTimers.size
const afterDisconnectUpdate = updates.at(-1)

// Start a refresh on rt1, hold it, verify disconnect resolves hungPromise immediately and lets rt2 refresh.
disconnected = false
const hungPromise = host.refresh(rt1)
await wait(45)
const hungFetchIndex = fetchCalls.length - 1
disconnected = true
host.markDisconnected()
await hungPromise
disconnected = false
currentRt = rt2
const rt2Promise = host.refresh(rt2)
await wait(45)
const rt2Fetch = fetchCalls.at(-1)!
const rt2UsedNewRuntime = rt2Fetch.rt === rt2
// Resolving the old hung fetch must NOT overwrite the tray.
fetchCalls[hungFetchIndex]!.deferred.resolve(snap(99))
rt2Fetch.deferred.resolve(snap(5))
await rt2Promise
const afterRt2Resolve = updates.at(-1)

// A rejected fetch surfaces tray_refresh_failed and clears inFlight so the next refresh succeeds.
const failingPromise = host.refresh(rt2)
await wait(45)
fetchCalls.at(-1)!.deferred.reject(new Error('boom'))
await failingPromise
const recoveredPromise = host.refresh(rt2)
await wait(45)
fetchCalls.at(-1)!.deferred.resolve(snap(6))
await recoveredPromise
const afterRecoveryResolve = updates.at(-1)

// dispose resolves an in-flight hung fetch waiter immediately and leaves 0 dangling timers.
const hungDisposePromise = host.refresh(rt2)
await wait(45)
const hungDisposeFetchIndex = fetchCalls.length - 1
const pendingBeforeDispose = host.refresh(rt2)
disposed = true
host.dispose()
await Promise.all([hungDisposePromise, pendingBeforeDispose])
fetchCalls[hungDisposeFetchIndex]!.deferred.resolve(snap(77))
await wait(45)
const timersAfterDispose = activeTimers.size
const finalFetchCount = fetchCalls.length
const afterDisposeUpdate = updates.at(-1)

console.log(
  JSON.stringify({
    afterStartUpdates,
    initialStatus,
    initialFetchCount,
    initialThroughSeq,
    afterInitialResolve,
    duringDebounceFetchCount,
    afterDebounceFetchCount,
    rightAfterInFlight,
    afterTrailingFetchCount,
    afterTrailingResolve,
    larkSavedCount,
    timersBeforeDisconnect,
    timersAfterDisconnect,
    afterDisconnectUpdate,
    rt2UsedNewRuntime,
    afterRt2Resolve,
    publishedErrors,
    afterRecoveryResolve,
    afterDisposeUpdate,
    timersAfterDispose,
    finalFetchCount,
    disposedTrays,
    unrefUsed: unrefCalls > 0,
  }),
)
