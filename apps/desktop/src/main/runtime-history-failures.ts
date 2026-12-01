import type { RuntimeEvent, VelaRuntime } from '@glows777/vela'
import type { Message } from '../shared/bridge.ts'

/**
 * Failed-run history shared by the conversation reads: a run that failed or was interrupted leaves
 * no assistant message, so its recorded reason is rebuilt from events and merged into the timeline
 * by the same chronological order the messages use.
 */

export function extractMessageText(content: unknown): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .filter(
      (part): part is { type: string; text: string } =>
        typeof part === 'object' &&
        part !== null &&
        (part as { type?: unknown }).type === 'text' &&
        typeof (part as { text?: unknown }).text === 'string',
    )
    .map((part) => part.text)
    .join('\n')
}

export function formatFailedTaskReply(
  error: string,
  errorHint?: string,
): string {
  return errorHint
    ? `Task failed: ${error}\n\n${errorHint}`
    : `Task failed: ${error}`
}

export function compareMessagesChronological(
  a: { createdAt: string; id: string },
  b: { createdAt: string; id: string },
): number {
  return a.createdAt === b.createdAt
    ? a.id.localeCompare(b.id)
    : a.createdAt.localeCompare(b.createdAt)
}

interface CachedSessionFailures {
  createdAt: string
  afterSeq: number | undefined
  firstSeq: number | undefined
  byId: Map<string, Message>
}

const sessionFailuresByRuntime = new WeakMap<
  VelaRuntime,
  Map<string, CachedSessionFailures>
>()

export function evictSessionFailureCache(
  runtime: VelaRuntime,
  sessionId?: string,
): void {
  const perRuntime = sessionFailuresByRuntime.get(runtime)
  if (!perRuntime) return
  if (sessionId === undefined) {
    perRuntime.clear()
    return
  }
  perRuntime.delete(sessionId)
}

export async function listAllSessionFailureMessages(
  runtime: VelaRuntime,
  sessionId: string,
  sessionCreatedAt: string,
  afterFailAt?: { createdAt: string; id: string } | null,
): Promise<Message[]> {
  if (afterFailAt === null) return []
  let perRuntime = sessionFailuresByRuntime.get(runtime)
  if (!perRuntime) {
    perRuntime = new Map()
    sessionFailuresByRuntime.set(runtime, perRuntime)
  }
  let cached = perRuntime.get(sessionId)
  if (!cached || cached.createdAt !== sessionCreatedAt) {
    cached = {
      createdAt: sessionCreatedAt,
      afterSeq: undefined,
      firstSeq: undefined,
      byId: new Map(),
    }
    perRuntime.set(sessionId, cached)
  } else if (cached.firstSeq !== undefined && cached.byId.size > 0) {
    // Guard against external delete + same-millisecond session recreation cascading old events.
    const probe = await runtime.events
      .list({ sessionId, afterSeq: cached.firstSeq - 1, limit: 1 })
      .catch(() => undefined)
    if (probe !== undefined && probe[0]?.seq !== cached.firstSeq) {
      cached = {
        createdAt: sessionCreatedAt,
        afterSeq: undefined,
        firstSeq: undefined,
        byId: new Map(),
      }
      perRuntime.set(sessionId, cached)
    }
  }
  while (true) {
    const page: RuntimeEvent[] = await runtime.events
      .list({
        sessionId,
        ...(cached.afterSeq !== undefined ? { afterSeq: cached.afterSeq } : {}),
        limit: 200,
      })
      .catch(() => [])
    for (const evt of page) {
      cached.firstSeq ??= evt.seq
      if (evt.type === 'session_reset') {
        cached.byId.clear()
        continue
      }
      if (
        evt.type === 'run_finished' &&
        (evt.status === 'failed' || evt.status === 'interrupted') &&
        evt.error
      ) {
        const id = `failed-${evt.runId}`
        cached.byId.set(id, {
          id,
          sessionId,
          role: 'assistant',
          text: formatFailedTaskReply(evt.error, evt.errorHint),
          createdAt: evt.timestamp,
        })
      }
    }
    const lastSeq = page.at(-1)?.seq
    if (lastSeq !== undefined) cached.afterSeq = lastSeq
    if (page.length < 200 || lastSeq === undefined) break
  }
  const values = [...cached.byId.values()]
  return (
    afterFailAt
      ? values.filter(
          (item) => compareMessagesChronological(item, afterFailAt) > 0,
        )
      : values
  ).sort(compareMessagesChronological)
}
