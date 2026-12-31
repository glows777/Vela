import type { VelaDatabase } from '../db/index.ts'
import type { RuntimeSummary } from '../driver/runtime-types.ts'
import {
  getSessionChannel,
  loadAllSessionChannels,
} from '../driver/session/db-store.ts'
import { resolveSessionGroupScope } from '../runtime/group-scope.ts'
import type { VelaRuntime } from '../runtime-sdk-types.ts'

const ELIGIBLE_BATCH_SIZE = 400

export const cliAdmission = Symbol('cliAdmission')

interface CliSessions {
  check(id: string, allowMissing?: boolean): Promise<boolean>
  list(cwd?: string): Promise<RuntimeSummary[]>
  prompt: VelaRuntime['prompt']
}

export const cliSessionReaders = new WeakMap<VelaRuntime, CliSessions>()

export function cliSessions(runtime: VelaRuntime): CliSessions {
  const sessions = cliSessionReaders.get(runtime)
  if (!sessions) throw new Error('CLI session access unavailable')
  return sessions
}

// Check the owner database directly. Blank and disabled channel sessions can
// have bindings without any summary, and older histories have channel metadata.
export function registerCliSessions(runtime: VelaRuntime, db: VelaDatabase) {
  function eligible(id: string) {
    const row = db.get<{ allowed: number }>(
      `SELECT driver = 'vela' AND kind IN ('chat', 'work')
         AND (location_json IS NULL OR json_extract(location_json, '$.environment') = 'local')
         AND NOT EXISTS (SELECT 1 FROM channel_bindings WHERE session_id = sessions.id)
         AS allowed FROM sessions WHERE id = ?`,
      id,
    )
    return (
      row &&
      Boolean(
        row.allowed &&
          !getSessionChannel(db, id) &&
          !resolveSessionGroupScope(db, id).inGroup,
      )
    )
  }

  function check(id: string, allowMissing = false) {
    const allowed = eligible(id)
    if (allowed === undefined) {
      if (allowMissing) return false
      throw new Error(`Session ${id} has no saved history`)
    }
    if (!allowed)
      throw new Error(
        `Session ${id} is unavailable in the CLI. Choose a standalone local Vela session without a channel binding, or open it in Desktop.`,
      )
    return true
  }

  function filterEligibleIds(ids: readonly string[]): Set<string> {
    const allowed = new Set<string>()
    if (ids.length === 0) return allowed
    const channels = loadAllSessionChannels(db)
    for (let i = 0; i < ids.length; i += ELIGIBLE_BATCH_SIZE) {
      const chunk = ids.slice(i, i + ELIGIBLE_BATCH_SIZE)
      const placeholders = chunk.map(() => '?').join(', ')
      const rows = db.all<{ id: string }>(
        `SELECT id FROM sessions
         WHERE id IN (${placeholders})
           AND driver = 'vela'
           AND kind IN ('chat', 'work')
           AND (location_json IS NULL OR json_extract(location_json, '$.environment') = 'local')
           AND NOT EXISTS (SELECT 1 FROM channel_bindings WHERE session_id = sessions.id)`,
        ...chunk,
      )
      for (const row of rows) {
        if (
          !channels.has(row.id) &&
          !resolveSessionGroupScope(db, row.id).inGroup
        ) {
          allowed.add(row.id)
        }
      }
    }
    return allowed
  }

  cliSessionReaders.set(runtime, {
    check: async (id, allowMissing) => check(id, allowMissing),
    async list(cwd) {
      const summaries = await runtime.sessions.listSummaries({
        ...(cwd !== undefined ? { cwd } : {}),
        excludeChannels: true,
      })
      const allowed = filterEligibleIds(summaries.map((s) => s.id))
      return summaries.filter((s) => allowed.has(s.id))
    },
    prompt(id, input) {
      const guarded = { ...input, [cliAdmission]: () => check(id) }
      return runtime.prompt(id, guarded)
    },
  })
}
