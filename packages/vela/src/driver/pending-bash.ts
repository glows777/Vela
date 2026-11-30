import type { VelaDatabase } from '../db/index.ts'
import { readPendingBash, writePendingBash } from '../runtime/pending-bash.ts'
import type { ModelMessage } from './messages.ts'
import {
  type BashExecutionEntry,
  bashExecutionToText,
} from './session/entries.ts'
import type { SessionStore } from './session/index.ts'

/** A `!` command result that finished while its session could not take a user message yet. */
export type PendingBashEntry = Omit<
  BashExecutionEntry,
  'id' | 'parentId' | 'timestamp'
>

/**
 * Durably queues a finished `!` command for a session that is running or waiting for tool
 * results (e.g. an approval), so the result survives a restart before the next turn attaches it.
 */
export function queuePendingBash(
  db: VelaDatabase,
  sessionId: string,
  entry: PendingBashEntry,
): void {
  db.transaction(() => {
    const list = readPendingBash<PendingBashEntry>(db, sessionId)
    list.push(entry)
    writePendingBash(db, sessionId, list)
  })
}

/**
 * Moves the session's queued `!` results into its history in one transaction and returns the
 * messages the model should see (none for `!!` commands). Returns `[]` when nothing was queued.
 */
export function appendPendingBash(
  db: VelaDatabase,
  sessionId: string,
  store: SessionStore,
): ModelMessage[] {
  return store.runInTransaction(() => {
    const list = readPendingBash<PendingBashEntry>(db, sessionId)
    if (list.length === 0) return []
    writePendingBash(db, sessionId, [])
    return list.flatMap((entry) => {
      const msg = entry.excludeFromContext
        ? undefined
        : ({
            role: 'user',
            content: bashExecutionToText(entry as BashExecutionEntry),
          } satisfies ModelMessage)
      store.appendBashExecution(entry, msg)
      return msg ? [msg] : []
    })
  })
}
