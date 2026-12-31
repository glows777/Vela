import { randomUUID } from 'node:crypto'
import type { VelaDatabase } from '../db/index.ts'
import type { ExecutionLocation } from '../shared/execution.ts'
import { hasLiveSessionJobs } from './background-jobs.ts'
import {
  ChannelBindingStore,
  type UpsertChannelBindingInput,
} from './channel-bindings.ts'
import type {
  SessionKind,
  SessionRecord,
  SessionState,
  SessionStatusInfo,
} from './domain-types.ts'
import {
  type AgentDriver,
  assertSafePathSegment,
  isOwnerLive,
} from './driver.ts'
import {
  assertDriverLocation,
  type GroupDefaultFields,
  reconcileGroupSessionsInDb,
  resolveGroupChildDefaults,
  resolveSessionGroupScope,
} from './group-scope.ts'
import { clearPendingBash } from './pending-bash.ts'
import {
  cleanupSessionMetadataInTx,
  unlinkOrphanedBlobPaths,
} from './session-cleanup.ts'

export type { SessionKind, SessionRecord, SessionState, SessionStatusInfo }
export { ChannelBindingStore, type UpsertChannelBindingInput }

export interface CreateSessionInput {
  id?: string
  kind?: SessionKind
  driver?: string
  externalSessionId?: string | null
  name?: string | null
  model?: string | null
  thinkingLevel?: string | null
  location?: ExecutionLocation | null
  parentSessionId?: string | null
}

// A null leaf also represents the root of an existing tree during Edit & resend.
const sessionSelect = `SELECT sessions.*,
  EXISTS(SELECT 1 FROM vela_messages m WHERE m.session_id=sessions.id) AS has_stored_entries
  FROM sessions`

interface SessionRow {
  has_stored_entries: number
  id: string
  kind: string
  driver: string
  external_session_id: string | null
  name: string | null
  archived: number
  model: string | null
  thinking_level: string | null
  location_json: string | null
  leaf_message_id: string | null
  discovered_tools_json: string | null
  parent_session_id: string | null
  state: string
  waiting_reason: string | null
  followup_streak: number
  created_at: string
  updated_at: string
}

function parseJson<T>(raw: string | null): T | null {
  if (!raw) return null
  return JSON.parse(raw) as T
}

function rowToSession(row: SessionRow): SessionRecord {
  return {
    id: row.id,
    kind: row.kind as SessionKind,
    driver: row.driver,
    externalSessionId: row.external_session_id,
    name: row.name,
    archived: row.archived === 1,
    model: row.model,
    thinkingLevel: row.thinking_level,
    location: parseJson<ExecutionLocation>(row.location_json),
    hasStoredEntries: Boolean(row.has_stored_entries),
    leafMessageId: row.leaf_message_id,
    discoveredTools: parseJson<string[]>(row.discovered_tools_json) ?? [],
    parentSessionId: row.parent_session_id,
    state: row.state as SessionState,
    waitingReason: row.waiting_reason,
    followupStreak: row.followup_streak ?? 0,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  }
}

/** Control-plane CRUD & status queries for `sessions`. */
export class SessionStoreControl {
  constructor(
    private readonly db: VelaDatabase,
    private readonly onScheduleChanged?: () => void,
    private readonly resolveDriver = (selected = 'vela') => selected,
    private readonly getDriver?: (name: string) => AgentDriver | undefined,
  ) {}

  defaults(input: CreateSessionInput) {
    if (
      input.parentSessionId &&
      (input.kind === 'topic' || input.kind === 'work')
    ) {
      const parentScope = resolveSessionGroupScope(
        this.db,
        input.parentSessionId,
      )
      if (parentScope.isHub && parentScope.hubSessionId) {
        const resolved = resolveGroupChildDefaults(this.db, {
          hubSessionId: parentScope.hubSessionId,
          rootBinding: parentScope.rootBinding,
          driver: input.driver,
          model: input.model,
          thinkingLevel: input.thinkingLevel,
          location: input.location,
        })
        this.resolveDriver(resolved.driver)
        return resolved
      }
    }
    return {
      driver: this.resolveDriver(input.driver),
      model: input.model ?? null,
      thinkingLevel: input.thinkingLevel ?? null,
      location: input.location ?? null,
    }
  }

  create(input: CreateSessionInput = {}): SessionRecord {
    const id = input.id ?? randomUUID()
    assertSafePathSegment(id, 'sessionId')
    const now = new Date().toISOString()
    const {
      driver,
      model: inheritedModel,
      thinkingLevel: inheritedThinking,
      location: inheritedLocation,
    } = this.defaults(input)
    assertDriverLocation(this.getDriver?.(driver), inheritedLocation)
    return this.db.transaction(() => {
      this.db.run(
        `INSERT INTO sessions (
         id, kind, driver, external_session_id, name, archived,
         model, thinking_level, location_json, parent_session_id, state,
         created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, 0, ?, ?, ?, ?, 'idle', ?, ?)`,
        id,
        input.kind ?? 'chat',
        driver,
        input.externalSessionId ?? null,
        input.name ?? null,
        inheritedModel,
        inheritedThinking,
        inheritedLocation ? JSON.stringify(inheritedLocation) : null,
        input.parentSessionId ?? null,
        now,
        now,
      )
      return this.get(id)!
    })
  }

  get(id: string): SessionRecord | undefined {
    const row = this.db.get<Record<string, unknown>>(
      `${sessionSelect} WHERE id = ?`,
      id,
    ) as SessionRow | undefined
    return row ? rowToSession(row) : undefined
  }

  list(
    options: {
      includeArchived?: boolean
      parentSessionId?: string | null
    } = {},
  ): SessionRecord[] {
    const where: string[] = []
    const params: string[] = []
    if (!options.includeArchived) {
      where.push('archived = 0')
    }
    if (options.parentSessionId !== undefined) {
      if (options.parentSessionId === null) {
        where.push('parent_session_id IS NULL')
      } else {
        where.push('parent_session_id = ?')
        params.push(options.parentSessionId)
      }
    }
    const sql = `${sessionSelect} ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY updated_at DESC`
    const rows = this.db.all<Record<string, unknown>>(
      sql,
      ...params,
    ) as unknown as SessionRow[]
    return rows.map(rowToSession)
  }

  rename(id: string, name: string | null): SessionRecord {
    return this.db.transaction(() => {
      const session = this.get(id)
      if (!session) throw new Error(`Session ${id} not found`)
      if (session.name === name) return session
      this.db.run(
        'UPDATE sessions SET name = ?, updated_at = ? WHERE id = ?',
        name,
        new Date().toISOString(),
        id,
      )
      return this.get(id)!
    })
  }

  setArchived(id: string, archived: boolean): SessionRecord {
    if (typeof archived !== 'boolean')
      throw new Error('archived must be a boolean')
    return this.db.transaction(() => {
      const session = this.get(id)
      if (!session) throw new Error(`Session ${id} not found`)
      if (archived && session.kind === 'hub') {
        throw new Error(
          'Hub sessions cannot be archived directly; disable or remove the group channel binding instead',
        )
      }
      if (session.archived === archived) return session
      const now = new Date().toISOString()
      this.db.run(
        'UPDATE sessions SET archived = ?, updated_at = ? WHERE id = ?',
        archived ? 1 : 0,
        now,
        id,
      )
      if (archived) {
        // Archive boundary: drop pre-existing pending inbox rows while keeping
        // dedupe records so cancelling an approval, manual unarchive, or a
        // fresh auto-reopen cannot replay stale work.
        this.db.run(
          `UPDATE inbox_events
           SET status = 'dropped', processed_at = COALESCE(processed_at, ?)
           WHERE session_id = ? AND status = 'pending'`,
          now,
          id,
        )
      }
      return this.get(id)!
    })
  }

  reconcileGroupDefaults(
    hubSessionId: string,
    defaults: {
      location?: ExecutionLocation | null
      driver?: string
      model?: string | null
      thinkingLevel?: string | null
      topicModel?: string | null
      topicThinkingLevel?: string | null
    },
    fields?: GroupDefaultFields,
  ): void {
    reconcileGroupSessionsInDb(this.db, hubSessionId, defaults, fields)
  }

  hasLiveRun(id: string): boolean {
    const activeRuns = this.db.all<{
      id: string
      owner_token: string | null
    }>(
      `SELECT id, owner_token FROM runs WHERE session_id = ? AND status IN ('queued', 'running')`,
      id,
    )
    return activeRuns.some((r) => isOwnerLive(r.owner_token))
  }

  delete(id: string): boolean {
    const { deleted, blobPaths, hadTimers } = this.db.transaction(() => {
      const existing = this.get(id)
      if (!existing) {
        return { deleted: false, blobPaths: [] as string[], hadTimers: false }
      }
      if (this.hasLiveRun(id) || hasLiveSessionJobs(this.db, id)) {
        throw new Error(
          `Cannot delete session ${id} while a run or background job is actively executing; stop it first`,
        )
      }
      const cleaned = cleanupSessionMetadataInTx(this.db, id)
      clearPendingBash(this.db, id)
      this.db.run('DELETE FROM kv_meta WHERE key = ?', `external-mode:${id}`)
      const res = this.db.run('DELETE FROM sessions WHERE id = ?', id)
      return {
        deleted: res.changes > 0,
        blobPaths: cleaned.blobPaths,
        hadTimers: cleaned.hadTimers,
      }
    })
    unlinkOrphanedBlobPaths(this.db, blobPaths)
    if (deleted && hadTimers) {
      this.onScheduleChanged?.()
    }
    return deleted
  }

  reset(id: string): SessionRecord {
    const now = new Date().toISOString()
    return this.db.transaction(() => {
      const existing = this.get(id)
      if (!existing) throw new Error(`Session ${id} not found`)
      this.db.run(
        `UPDATE sessions
         SET leaf_message_id = NULL,
             discovered_tools_json = NULL,
             external_session_id = NULL,
             state = 'idle',
             waiting_reason = NULL,
             followup_streak = 0,
             updated_at = ?
         WHERE id = ?`,
        now,
        id,
      )
      this.db.run(
        `UPDATE inbox_events
         SET status = 'dropped', processed_at = ?
         WHERE session_id = ? AND status IN ('pending', 'processing')`,
        now,
        id,
      )
      clearPendingBash(this.db, id)
      this.db.run(
        'DELETE FROM kv_meta WHERE key IN (?,?)',
        `external-mode:${id}`,
        `native-session:${id}`,
      )
      return this.get(id)!
    })
  }

  status(id: string): SessionStatusInfo {
    const session = this.get(id)
    if (!session) throw new Error(`Session ${id} not found`)
    const activeRun = this.db.get<{ id: string }>(
      `SELECT id FROM runs WHERE session_id = ? AND status IN ('queued', 'running') ORDER BY started_at DESC LIMIT 1`,
      id,
    )
    const pendingApprovals =
      this.db.get<{ n: number }>(
        `SELECT count(*) AS n FROM approvals WHERE session_id = ? AND status = 'pending'`,
        id,
      )?.n ?? 0
    const runningJobs =
      this.db.get<{ n: number }>(
        `SELECT count(*) AS n FROM background_jobs WHERE session_id = ? AND status = 'running'`,
        id,
      )?.n ?? 0
    const usage = this.db.get<{
      input_tokens: number | null
      output_tokens: number | null
      cache_read_tokens: number | null
      cache_write_tokens: number | null
      cost_usd: number | null
    }>(
      `SELECT sum(input_tokens) AS input_tokens,
              sum(output_tokens) AS output_tokens,
              sum(cache_read_tokens) AS cache_read_tokens,
              sum(cache_write_tokens) AS cache_write_tokens,
              sum(cost_usd) AS cost_usd
       FROM usage_records WHERE session_id = ?`,
      id,
    )
    return {
      session,
      activeRunId: activeRun?.id ?? null,
      pendingApprovals,
      runningJobs,
      usage: {
        inputTokens: usage?.input_tokens ?? 0,
        outputTokens: usage?.output_tokens ?? 0,
        cacheReadTokens: usage?.cache_read_tokens ?? 0,
        cacheWriteTokens: usage?.cache_write_tokens ?? 0,
        costUsd: usage?.cost_usd ?? 0,
      },
    }
  }
}
