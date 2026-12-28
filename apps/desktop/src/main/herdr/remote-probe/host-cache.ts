/**
 * Shared per-IO host capability and path cache with TTL expiration, bounded
 * entry eviction, and in-flight request deduplication.
 *
 * Keyed by `io` object identity via `WeakMap` so test harnesses and client
 * lifecycles never leak entries across instances.
 */

type CacheEntry<T> = {
  value: T
  expiresAt: number
}

export interface PerIoHostCache<T> {
  getOrResolve(
    io: object,
    host: string,
    resolver: () => Promise<T | null>,
  ): Promise<T | null>
}

export function createPerIoHostCache<T>(options: {
  ttlMs: number
  maxEntries?: number
}): PerIoHostCache<T> {
  const ttlMs = Math.max(1, options.ttlMs)
  const maxEntries = Math.max(1, options.maxEntries ?? 64)
  const cacheByIo = new WeakMap<object, Map<string, CacheEntry<T>>>()
  const inFlightByIo = new WeakMap<object, Map<string, Promise<T | null>>>()

  return {
    async getOrResolve(io, host, resolver) {
      const now = Date.now()
      const hit = cacheByIo.get(io)?.get(host)
      if (hit && hit.expiresAt > now) return hit.value

      let inFlight = inFlightByIo.get(io)
      const existing = inFlight?.get(host)
      if (existing) return existing

      if (!inFlight) {
        inFlight = new Map()
        inFlightByIo.set(io, inFlight)
      }

      const pending = (async (): Promise<T | null> => {
        const value = await resolver()
        if (value !== null) {
          let activeCache = cacheByIo.get(io)
          if (!activeCache) {
            activeCache = new Map()
            cacheByIo.set(io, activeCache)
          }
          if (activeCache.size >= maxEntries) {
            const oldest = activeCache.keys().next().value
            if (oldest !== undefined) activeCache.delete(oldest)
          }
          activeCache.set(host, { value, expiresAt: Date.now() + ttlMs })
        }
        return value
      })()

      inFlight.set(host, pending)
      try {
        return await pending
      } finally {
        if (inFlight.get(host) === pending) inFlight.delete(host)
      }
    },
  }
}
