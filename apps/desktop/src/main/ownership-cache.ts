import type { RuntimeEvent, VelaRuntime } from '@glows777/vela'
import type { Request } from '../shared/bridge.ts'
import { resolveSessionOwnershipFresh } from './runtime-listing.ts'

type StreamChannel = 'local' | 'lark'

interface CachedOwnership {
  channel: StreamChannel | undefined
  larkAuthorized?: boolean
  expiresAt: number
}

interface OwnershipResolvers {
  resolveChannel: (sessionId: string) => Promise<StreamChannel | undefined>
  isLarkAuthorized: (sessionId: string) => Promise<boolean>
}

interface SessionOwnershipCache {
  forRuntime: (
    rt: VelaRuntime,
    getPinnedWorkspaces: () => readonly string[],
  ) => OwnershipResolvers
  invalidate: (sessionId: string) => void
  syncPinned: (
    prev: readonly string[],
    next: readonly string[] | undefined,
  ) => string[]
  onRuntimeEvent: (event: RuntimeEvent) => void
  afterRequest: (request: Request, result: unknown) => void
  clear: () => void
}

const DEFAULT_TTL_MS = 750
const DEFAULT_MAX_ENTRIES = 256

function sameStrings(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false
  }
  return true
}

/**
 * Checks whether Lark is enabled while preserving fail-closed semantics without
 * conflating RPC failures with an authoritative disabled state (so transient
 * errors are not cached).
 */
async function fetchLarkEnabled(rt: VelaRuntime): Promise<boolean> {
  try {
    return (await rt.settings.get()).lark.enabled
  } catch {
    const statuses = await rt.channels.list()
    return statuses.find((s) => s.name === 'lark')?.enabled === true
  }
}

/**
 * Bounded, short-TTL, event-invalidated ownership cache for stream-dispatcher
 * delta batches. Deduplicates concurrent lookups (including the back-to-back
 * `resolveChannel` + `isLarkAuthorized` check for Lark sessions) and never
 * caches rejected lookups.
 */
export function createSessionOwnershipCache(options?: {
  ttlMs?: number
  maxEntries?: number
  now?: () => number
}): SessionOwnershipCache {
  const ttlMs = Math.max(0, options?.ttlMs ?? DEFAULT_TTL_MS)
  const maxEntries = Math.max(1, options?.maxEntries ?? DEFAULT_MAX_ENTRIES)
  const now = options?.now ?? Date.now

  const entries = new Map<string, CachedOwnership>()
  const inFlightChannel = new Map<string, Promise<StreamChannel | undefined>>()
  let larkEnabledCache: { value: boolean; expiresAt: number } | undefined
  let inFlightLarkEnabled: Promise<boolean> | undefined
  let activeRt: VelaRuntime | undefined
  let generation = 0

  const clear = () => {
    generation += 1
    entries.clear()
    inFlightChannel.clear()
    larkEnabledCache = undefined
    inFlightLarkEnabled = undefined
  }

  const invalidate = (sessionId: string) => {
    entries.delete(sessionId)
    inFlightChannel.delete(sessionId)
  }

  const readEntry = (
    sessionId: string,
    ts: number,
  ): CachedOwnership | undefined => {
    const entry = entries.get(sessionId)
    if (!entry) return undefined
    if (entry.expiresAt <= ts) {
      entries.delete(sessionId)
      return undefined
    }
    entries.delete(sessionId)
    entries.set(sessionId, entry)
    return entry
  }

  const writeEntry = (sessionId: string, entry: CachedOwnership) => {
    if (ttlMs <= 0) return
    entries.delete(sessionId)
    if (entries.size >= maxEntries) {
      const oldest = entries.keys().next().value
      if (oldest !== undefined) entries.delete(oldest)
    }
    entries.set(sessionId, entry)
  }

  const readLarkEnabled = (rt: VelaRuntime): Promise<boolean> => {
    const ts = now()
    if (larkEnabledCache && larkEnabledCache.expiresAt > ts) {
      return Promise.resolve(larkEnabledCache.value)
    }
    larkEnabledCache = undefined
    if (inFlightLarkEnabled) return inFlightLarkEnabled
    const epoch = generation
    const pending = fetchLarkEnabled(rt)
      .then((enabled) => {
        if (epoch === generation && activeRt === rt && ttlMs > 0) {
          larkEnabledCache = { value: enabled, expiresAt: now() + ttlMs }
        }
        return enabled
      })
      .finally(() => {
        if (inFlightLarkEnabled === pending) inFlightLarkEnabled = undefined
      })
    inFlightLarkEnabled = pending
    return pending
  }

  const forRuntime = (
    rt: VelaRuntime,
    getPinnedWorkspaces: () => readonly string[],
  ): OwnershipResolvers => {
    if (activeRt !== rt) {
      clear()
      activeRt = rt
    }

    const resolveChannel = (
      sessionId: string,
    ): Promise<StreamChannel | undefined> => {
      const cached = readEntry(sessionId, now())
      if (cached) return Promise.resolve(cached.channel)
      const existing = inFlightChannel.get(sessionId)
      if (existing) return existing
      const epoch = generation
      const pending = resolveSessionOwnershipFresh(
        rt,
        sessionId,
        getPinnedWorkspaces(),
      )
        .then((ownership) => {
          const channel = ownership?.channel
          if (
            epoch === generation &&
            activeRt === rt &&
            inFlightChannel.get(sessionId) === pending
          ) {
            writeEntry(sessionId, { channel, expiresAt: now() + ttlMs })
          }
          return channel
        })
        .finally(() => {
          if (inFlightChannel.get(sessionId) === pending) {
            inFlightChannel.delete(sessionId)
          }
        })
      inFlightChannel.set(sessionId, pending)
      return pending
    }

    const isLarkAuthorized = async (sessionId: string): Promise<boolean> => {
      const cached = readEntry(sessionId, now())
      if (cached) {
        if (cached.channel !== 'lark') return false
        if (cached.larkAuthorized !== undefined) return cached.larkAuthorized
      }
      const epoch = generation
      const channel = await resolveChannel(sessionId).catch(() => undefined)
      if (channel !== 'lark') return false
      const channelEntry = entries.get(sessionId)
      let enabled: boolean
      try {
        enabled = await readLarkEnabled(rt)
      } catch {
        return false
      }
      if (
        epoch === generation &&
        activeRt === rt &&
        channelEntry &&
        entries.get(sessionId) === channelEntry &&
        channelEntry.channel === 'lark' &&
        channelEntry.expiresAt > now()
      ) {
        channelEntry.larkAuthorized = enabled
      }
      return enabled
    }

    return { resolveChannel, isLarkAuthorized }
  }

  return {
    forRuntime,
    invalidate,
    syncPinned: (prev, next) => {
      const resolved = [...(next ?? [])]
      if (!sameStrings(prev, resolved)) clear()
      return resolved
    },
    onRuntimeEvent: (event) => {
      if (event.type === 'session_reset') invalidate(event.sessionId)
      else if (event.type === 'thread_updated')
        invalidate(event.threadSessionId)
    },
    afterRequest: (request, result) => {
      switch (request.method) {
        case 'saveLark':
        case 'confirmLarkGroup':
        case 'updateProject':
          clear()
          break
        case 'removeProject':
          if (result) clear()
          break
        case 'deleteSession':
          if (result) invalidate(request.input.sessionId)
          break
        case 'setSessionArchived':
          invalidate(request.input.sessionId)
          break
      }
    },
    clear,
  }
}
