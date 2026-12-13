import type { VelaDatabase } from '../db/index.ts'
import type { VelaRuntime } from '../runtime-sdk-types.ts'
import { registerCliSessions } from './cli-sessions.ts'

interface RecoveryState {
  lastSeq: number
  accepted?: string[]
}

type RecoveryReader = (
  sessionId: string,
  keys: string[],
) => Promise<RecoveryState>

/** Private CLI RPC. Use the owner's existing connection for indexed reads. */
export const daemonInstances = new WeakMap<VelaRuntime, string | undefined>()
export const cliRecoveryReaders = new WeakMap<VelaRuntime, RecoveryReader>()

export async function readCliRecovery(
  runtime: VelaRuntime,
  sessionId: string,
  keys: string[] = [],
): Promise<RecoveryState> {
  const read = cliRecoveryReaders.get(runtime)
  if (!read) throw new Error('Session recovery unavailable')
  try {
    return await read(sessionId, keys)
  } catch (error) {
    // Development builds can share an app version with a daemon predating the private lookup.
    if (
      !(error instanceof Error) ||
      error.message !== 'Unknown daemon RPC method: cli.recovery'
    )
      throw error
    let lastSeq = 0
    if (!keys.length) {
      for (;;) {
        const page = await runtime.events.list({
          sessionId,
          afterSeq: lastSeq,
          limit: 200,
        })
        lastSeq = page.at(-1)?.seq ?? lastSeq
        if (page.length < 200) break
      }
    }
    return { lastSeq }
  }
}

export function registerCliRecovery(
  runtime: VelaRuntime,
  db: VelaDatabase,
): void {
  registerCliSessions(runtime, db)
  cliRecoveryReaders.set(runtime, async (id, keys) => ({
    lastSeq:
      db.get<{ seq: number }>(
        'SELECT MAX(seq) AS seq FROM events WHERE session_id = ?',
        id,
      )?.seq ?? 0,
    accepted: keys.filter((key) =>
      db.get(
        "SELECT 1 FROM inbox_events WHERE session_id = ? AND source = 'user' AND dedupe_key = ?",
        id,
        key,
      ),
    ),
  }))
}
