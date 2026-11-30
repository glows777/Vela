/**
 * Concurrent setups of one session (e.g. overlapping inspections) share one in-flight load of its
 * workspace resources, cached per session under `key` until the key changes or the load fails.
 */
export async function sharedSnapshotLoad<T>(
  cache: Map<string, { key: string; load: Promise<T> }>,
  sessionId: string,
  key: string,
  load: () => Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  let cached = cache.get(sessionId)
  for (;;) {
    const shared = cached?.key === key
    if (!cached || !shared) {
      const entry = { key, load: load() }
      cached = entry
      cache.set(sessionId, entry)
      entry.load.catch(() => {
        if (cache.get(sessionId) === entry) cache.delete(sessionId)
      })
    }
    try {
      return await cached.load
    } catch (error) {
      // Our own load failed, or we were cancelled: report it
      if (!shared || signal?.aborted) throw error
      // Another caller's load failed (e.g. it was cancelled): join a replacement
      // a fellow waiter already started, or start one with our own signal
      const latest = cache.get(sessionId)
      cached = latest !== cached ? latest : undefined
    }
  }
}
