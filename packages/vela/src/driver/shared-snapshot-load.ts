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
  for (let attempt = 0; ; attempt++) {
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
      // A shared load can fail because its first caller was cancelled: load again once with our own signal
      if (!shared || attempt > 0 || signal?.aborted) throw error
      // Join a replacement another waiter already started, if any
      const latest = cache.get(sessionId)
      cached = latest !== cached ? latest : undefined
    }
  }
}
