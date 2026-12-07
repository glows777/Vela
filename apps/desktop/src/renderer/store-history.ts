import type { Message, Project } from '../shared/bridge.ts'
import { errorMessage } from './errors.ts'
import { vela } from './vela.ts'

const LARK_PAGE_LIMIT = 50
const larkCursors = new Map<string, string>()
const exhaustedLarkSessions = new Set<string>()
const localHistoryGen = new Map<string, number>()

function getLocalHistoryGeneration(sessionId: string): number {
  return localHistoryGen.get(sessionId) ?? 0
}

function bumpLocalHistoryGeneration(sessionId: string): number {
  const next = getLocalHistoryGeneration(sessionId) + 1
  localHistoryGen.set(sessionId, next)
  return next
}

export function clearLarkCursors(): void {
  larkCursors.clear()
  exhaustedLarkSessions.clear()
}

function orderedMessages(messages: Message[]): Message[] {
  const byId = new Map<string, Message>()
  for (const message of messages) byId.set(message.id, message)
  return [...byId.values()].sort((one, other) =>
    one.createdAt === other.createdAt
      ? one.id.localeCompare(other.id)
      : one.createdAt.localeCompare(other.createdAt),
  )
}

function reconcileRange(
  shown: Message[],
  incoming: Message[],
  complete: boolean,
): Message[] {
  if (!complete && incoming.length === 0) return shown
  const fresh = new Map(incoming.map((message) => [message.id, message]))
  const times = incoming.map((message) => message.createdAt).sort()
  const oldest = times[0]
  const newest = times.at(-1)
  const kept = shown.filter((message) => {
    if (fresh.has(message.id)) return true
    if (complete || oldest === undefined || newest === undefined) return false
    return message.createdAt < oldest || message.createdAt > newest
  })
  return orderedMessages([...kept, ...incoming])
}

export async function readLarkGroupHistory(params: {
  project: Extract<Project, { channel: 'lark' }>
  older?: boolean
  shown: (sessionId: string) => Message[]
  onPage: (sessionId: string, messages: Message[], hasEarlier?: boolean) => void
  fetchMessages?: (params: {
    sessionId: string
    cursor?: string
    limit?: number
  }) => Promise<{ messages: Message[]; nextCursor?: string }>
}): Promise<string | undefined> {
  const { project, older = false, shown, onPage, fetchMessages } = params
  const sessionId = project.sessionId
  const read = (cursor?: string) =>
    (fetchMessages ?? vela.messages)({
      sessionId,
      ...(cursor ? { cursor } : {}),
      limit: LARK_PAGE_LIMIT,
    })

  let walked = false
  const walk = async (
    startCursor: string | undefined,
    take: (page: Awaited<ReturnType<typeof read>>, first: boolean) => void,
    done: (page: Awaited<ReturnType<typeof read>>) => boolean,
  ) => {
    let cursor = startCursor
    for (;;) {
      const page = await read(cursor)
      take(page, cursor === undefined)
      if (done(page) || !page.nextCursor) return page.nextCursor
      walked = true
      cursor = page.nextCursor
    }
  }

  const remember = (next: string | undefined) => {
    if (next === undefined) {
      larkCursors.delete(sessionId)
      exhaustedLarkSessions.add(sessionId)
    } else {
      exhaustedLarkSessions.delete(sessionId)
      larkCursors.set(sessionId, next)
    }
    return next !== undefined
  }

  try {
    if (older) {
      const cursor = larkCursors.get(sessionId)
      if (cursor === undefined) return undefined
      const next = await walk(
        cursor,
        (page) => {
          onPage(
            sessionId,
            orderedMessages([...shown(sessionId), ...page.messages]),
          )
        },
        (page) => page.messages.length > 0,
      )
      onPage(sessionId, shown(sessionId), remember(next))
      return undefined
    }

    const shownIds = new Set(shown(sessionId).map((message) => message.id))
    let overlaps = false
    const next = await walk(
      undefined,
      (page, first) => {
        const nextMessages = first
          ? reconcileRange(shown(sessionId), page.messages, false)
          : orderedMessages([...shown(sessionId), ...page.messages])
        onPage(sessionId, nextMessages)
      },
      (page) => {
        overlaps = page.messages.some((message) => shownIds.has(message.id))
        return shownIds.size === 0 || overlaps
      },
    )
    if (
      !walked &&
      overlaps &&
      (larkCursors.has(sessionId) || exhaustedLarkSessions.has(sessionId))
    ) {
      return undefined
    }
    onPage(sessionId, shown(sessionId), remember(next))
    return undefined
  } catch (cause) {
    onPage(sessionId, shown(sessionId))
    return errorMessage(cause)
  }
}

export async function readLarkTopicHistory(params: {
  sessionId: string
  shown: (sessionId: string) => Message[]
  onMessages: (sessionId: string, messages: Message[]) => void
}): Promise<string | undefined> {
  const { sessionId, shown, onMessages } = params
  try {
    const collected: Message[] = []
    let cursor: string | undefined
    do {
      const page = await vela.messages({
        sessionId,
        ...(cursor ? { cursor } : {}),
        limit: LARK_PAGE_LIMIT,
      })
      collected.push(...page.messages)
      cursor = page.nextCursor
    } while (cursor)
    onMessages(sessionId, reconcileRange(shown(sessionId), collected, true))
    return undefined
  } catch (cause) {
    return errorMessage(cause)
  }
}

export function createLocalHistoryController(deps: {
  hasMessages: (sessionId: string) => boolean
  onMerge: (sessionId: string, incoming: Message[]) => void
  onReplace: (
    sessionId: string,
    incoming: Message[],
    liveSinceReadStart?: ReadonlySet<string>,
  ) => void
  report: (place: string, message: string) => void
}) {
  const complete = new Set<string>()
  const loading = new Map<string, Promise<boolean>>()
  const activeReadLiveIds = new Map<string, Set<string>>()

  const readLocalHistory = async (
    place: string,
    sessionId: string,
    firstOnly: boolean,
  ) => {
    const generation = getLocalHistoryGeneration(sessionId)
    const readLive = firstOnly ? undefined : new Set<string>()
    if (readLive) activeReadLiveIds.set(sessionId, readLive)
    try {
      const incoming = await readLocalHistoryPages(sessionId, firstOnly)
      if (getLocalHistoryGeneration(sessionId) !== generation) return false
      if (firstOnly) deps.onMerge(sessionId, incoming)
      else deps.onReplace(sessionId, incoming, readLive)
      return true
    } catch (cause) {
      deps.report(place, errorMessage(cause))
      return false
    } finally {
      if (readLive && activeReadLiveIds.get(sessionId) === readLive) {
        activeReadLiveIds.delete(sessionId)
      }
    }
  }

  return {
    noteLive(sessionId: string, incoming: Message[]) {
      const liveSet = activeReadLiveIds.get(sessionId)
      if (!liveSet) return
      for (const message of incoming) {
        if (!message.id.startsWith('pending:')) liveSet.add(message.id)
      }
    },
    markComplete(sessionId: string) {
      complete.add(sessionId)
    },
    deleteComplete(sessionId: string) {
      complete.delete(sessionId)
    },
    clearSession(sessionId: string) {
      bumpLocalHistoryGeneration(sessionId)
      complete.delete(sessionId)
      loading.delete(sessionId)
    },
    invalidateAll(extraIds: readonly string[]) {
      const ids = new Set<string>([...extraIds, ...complete, ...loading.keys()])
      for (const sessionId of ids) bumpLocalHistoryGeneration(sessionId)
      complete.clear()
      loading.clear()
    },
    async load(place: string, sessionId: string, firstOnly = false) {
      const key = sessionId
      const ready = () =>
        firstOnly ? deps.hasMessages(sessionId) : complete.has(key)
      while (!ready()) {
        const pending = loading.get(key)
        if (pending) {
          if (firstOnly) return
          await pending
          continue
        }
        const read = readLocalHistory(place, sessionId, firstOnly)
          .then((done) => {
            if (done && !firstOnly) complete.add(key)
            return done
          })
          .finally(() => {
            if (loading.get(key) === read) loading.delete(key)
          })
        loading.set(key, read)
        if (!(await read) || firstOnly) return
      }
    },
  }
}

async function readLocalHistoryPages(
  sessionId: string,
  firstOnly: boolean,
): Promise<Message[]> {
  const collected: Message[] = []
  let after: string | undefined
  do {
    const page = await vela.messages({
      sessionId,
      after,
      limit: firstOnly ? 1 : 100,
    })
    collected.push(...page.messages)
    after = firstOnly ? undefined : page.nextCursor
    if (page.messages.length === 0) break
  } while (after)
  return collected
}
