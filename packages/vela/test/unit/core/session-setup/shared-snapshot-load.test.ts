import { expect, test } from 'bun:test'
import { sharedSnapshotLoad } from '../../../../src/driver/shared-snapshot-load.ts'

test('concurrent callers share one load', async () => {
  const cache = new Map<string, { key: string; load: Promise<string> }>()
  let loads = 0
  const load = async () => {
    loads++
    await Bun.sleep(5)
    return 'snapshot'
  }
  const results = await Promise.all([
    sharedSnapshotLoad(cache, 's', 'k', load),
    sharedSnapshotLoad(cache, 's', 'k', load),
  ])
  expect(results).toEqual(['snapshot', 'snapshot'])
  expect(loads).toBe(1)
})

test('a waiter survives the cancellation of a replacement load another waiter owns', async () => {
  const cache = new Map<string, { key: string; load: Promise<string> }>()
  const owner = new AbortController()
  // First load (owned by a third caller) fails transiently
  const first = sharedSnapshotLoad(cache, 's', 'k', async () => {
    await Bun.sleep(5)
    throw new Error('transient')
  })
  const cancellableLoad = (signal: AbortSignal) => async () => {
    await new Promise((_, reject) =>
      signal.addEventListener('abort', () => reject(new Error('aborted')), {
        once: true,
      }),
    )
    return 'never'
  }
  // The cancelled caller starts the replacement; the independent waiter joins it
  const cancelled = sharedSnapshotLoad(
    cache,
    's',
    'k',
    cancellableLoad(owner.signal),
    owner.signal,
  )
  const independent = sharedSnapshotLoad(cache, 's', 'k', async () => 'fresh')
  await expect(first).rejects.toThrow('transient')
  await Bun.sleep(1)
  owner.abort()
  await expect(cancelled).rejects.toThrow('aborted')
  expect(await independent).toBe('fresh')
})
