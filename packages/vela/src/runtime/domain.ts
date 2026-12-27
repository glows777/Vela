import { randomUUID } from 'node:crypto'
import type { VelaDatabase } from '../db/index.ts'
import type { ExecutionLocation } from '../shared/execution.ts'
import { hasLiveSessionJobs } from './background-jobs.ts'
import {
  ChannelBindingStore,
  type UpsertChannelBindingInput,
} from './channel-bindings.ts'
import { recordMainResetTipInTx } from './main-reset-tips.ts'
import { clearPendingBash } from './pending-bash.ts'
import { checkReopenSubscriptions } from './pr-ownership.ts'
import { ensureProjectHubInTx, setHubOptOutInTx } from './project-hub.ts'
import {
  assertDriverLocation,
  assertProjectDriverLocations,
  type ProjectDefaultFields,
  reconcileProjectDefaultsInDb,
} from './project-reconcile.ts'
import { sessionDefaults, threadDriver } from './session-defaults.ts'
import { appendThreadUpdateInTx } from './thread-updates.ts'

export { ChannelBindingStore, type UpsertChannelBindingInput }

import type {
  ProjectRecord,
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
  cleanupProjectTimerTargetsInTx,
  cleanupSessionMetadataInTx,
  unlinkOrphanedBlobPaths,
} from './session-cleanup.ts'

export type {
  ProjectRecord,
  SessionKind,
  SessionRecord,
  SessionState,
  SessionStatusInfo,
}

export interface CreateProjectInput {
  id?: string
  name: string
  cwd?: string | null
  dataDir?: string | null
  /** Explicit projects get a coordinator by default. Pass a session id to link it, or null/false to opt out. */
  hubSessionId?: string | null | boolean
  defaultDriver?: string
  defaultLocation?: ExecutionLocation | null
  defaultModel?: string | null
  defaultThinkingLevel?: string | null
  defaultTools?: string[] | null
  config?: Record<string, unknown> | null
}

export interface UpdateProjectInput {
  name?: string
  cwd?: string | null
  dataDir?: string | null
  hubSessionId?: string | null
  defaultDriver?: string
  defaultLocation?: ExecutionLocation | null
  defaultModel?: string | null
  defaultThinkingLevel?: string | null
  defaultTools?: string[] | null
  config?: Record<string, unknown> | null
  archived?: boolean
}

export interface CreateSessionInput {
  worktree?: boolean
  id?: string
  projectId?: string | null
  kind?: SessionKind
  driver?: string
  externalSessionId?: string | null
  name?: string | null
  model?: string | null
  thinkingLevel?: string | null
  location?: ExecutionLocation | null
  parentSessionId?: string | null
}

interface ProjectRow {
  id: string
  name: string
  cwd: string | null
  data_dir: string | null
  hub_session_id: string | null
  default_driver: string
  default_location_json: string | null
  default_model: string | null
  default_thinking_level: string | null
  default_tools_json: string | null
  config_json: string | null
  archived: number
  created_at: string
  updated_at: string
}

// A null leaf also represents the root of an existing tree during Edit & resend.
const sessionSelect = `SELECT sessions.*,
  EXISTS(SELECT 1 FROM vela_messages m WHERE m.session_id=sessions.id) AS has_stored_entries
  FROM sessions`

interface SessionRow {
  has_stored_entries: number
  worktree_id: string | null
  id: string
  project_id: string | null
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

function rowToProject(row: ProjectRow): ProjectRecord {
  return {
    id: row.id,
    name: row.name,
    cwd: row.cwd,
    dataDir: row.data_dir,
    hubSessionId: row.hub_session_id,
    defaultDriver: row.default_driver,
    defaultLocation: parseJson<ExecutionLocation>(row.default_location_json),
    defaultModel: row.default_model,
    defaultThinkingLevel: row.default_thinking_level,
    defaultTools: parseJson<string[]>(row.default_tools_json),
    config: parseJson<Record<string, unknown>>(row.config_json),
    archived: row.archived === 1,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  }
}

function rowToSession(row: SessionRow): SessionRecord {
  return {
    id: row.id,
    projectId: row.project_id,
    worktreeId: row.worktree_id,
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

/** Manages `projects` rows without touching user directories on disk. */
export class ProjectStore {
  constructor(
    private readonly db: VelaDatabase,
    private readonly onScheduleChanged?: () => void,
    private readonly resolveDriver = (selected = 'vela') => selected,
    private readonly getDriver?: (name: string) => AgentDriver | undefined,
  ) {}

  create(input: CreateProjectInput): ProjectRecord {
    const id = input.id ?? randomUUID()
    assertSafePathSegment(id, 'projectId')
    const now = new Date().toISOString()
    return this.db.transaction(() => {
      const implicit = input.config?.cliImplicit === true
      if (
        !implicit &&
        !input.id &&
        input.cwd &&
        typeof input.hubSessionId !== 'string'
      ) {
        const candidate = this.db.get<{ id: string; config_json: string }>(
          `SELECT id, config_json FROM projects p
           WHERE cwd = ? AND archived = 0 AND json_type(config_json, '$.cliImplicit') = 'true'
             AND NOT EXISTS (SELECT 1 FROM channel_bindings WHERE project_id = p.id)
           ORDER BY updated_at DESC LIMIT 1`,
          input.cwd,
        )
        if (candidate) {
          const { cliImplicit: _, ...config } = {
            ...parseJson<Record<string, unknown>>(candidate.config_json),
            ...input.config,
          }
          const promoted = this.update(candidate.id, {
            name: input.name || undefined,
            dataDir: input.dataDir,
            defaultDriver: input.defaultDriver,
            defaultLocation: input.defaultLocation,
            defaultModel: input.defaultModel,
            defaultThinkingLevel: input.defaultThinkingLevel,
            defaultTools: input.defaultTools,
            config:
              input.config === null ||
              (!Object.keys(config).length && !input.config)
                ? null
                : config,
            hubSessionId:
              input.hubSessionId === false || input.hubSessionId === null
                ? null
                : undefined,
          })
          return this.ensureHub(promoted.id)!
        }
      }

      const resolvedDriver = this.resolveDriver(input.defaultDriver)
      const worker = threadDriver(input.config)
      if (worker) this.resolveDriver(worker)
      assertProjectDriverLocations(
        this.db,
        input.defaultLocation,
        this.getDriver?.(resolvedDriver),
      )
      this.db.run(
        `INSERT INTO projects (
           id, name, cwd, data_dir, hub_session_id, default_driver,
           default_location_json, default_model, default_thinking_level,
           default_tools_json, config_json, archived, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?)`,
        id,
        input.name,
        input.cwd ?? null,
        input.dataDir ?? null,
        !implicit && typeof input.hubSessionId === 'string'
          ? input.hubSessionId
          : null,
        resolvedDriver,
        input.defaultLocation ? JSON.stringify(input.defaultLocation) : null,
        input.defaultModel ?? null,
        input.defaultThinkingLevel ?? null,
        input.defaultTools ? JSON.stringify(input.defaultTools) : null,
        input.config ? JSON.stringify(input.config) : null,
        now,
        now,
      )

      if (
        !implicit &&
        (input.hubSessionId === false || input.hubSessionId === null)
      ) {
        setHubOptOutInTx(this.db, id, true, now)
      }
      return implicit || typeof input.hubSessionId === 'string'
        ? this.get(id)!
        : this.ensureHub(id)!
    })
  }

  ensureHub(id: string): ProjectRecord | undefined {
    return this.db.transaction(() => {
      const project = this.get(id)
      if (!project) return undefined
      return ensureProjectHubInTx(this.db, project, (hubId) => {
        new SessionStoreControl(
          this.db,
          undefined,
          this.resolveDriver,
          this.getDriver,
        ).create({
          id: hubId,
          projectId: id,
          kind: 'hub',
        })
      })
    })
  }

  get(id: string): ProjectRecord | undefined {
    const row = this.db.get<Record<string, unknown>>(
      'SELECT * FROM projects WHERE id = ?',
      id,
    ) as ProjectRow | undefined
    return row ? rowToProject(row) : undefined
  }

  getByCwd(cwd: string): ProjectRecord | undefined {
    const row = this.db.get<Record<string, unknown>>(
      'SELECT * FROM projects WHERE cwd = ? AND archived = 0 ORDER BY updated_at DESC LIMIT 1',
      cwd,
    ) as ProjectRow | undefined
    return row ? rowToProject(row) : undefined
  }

  list(options: { includeArchived?: boolean } = {}): ProjectRecord[] {
    const rows = this.db.all<Record<string, unknown>>(
      `SELECT * FROM projects
       ${options.includeArchived ? '' : 'WHERE archived = 0'}
       ORDER BY updated_at DESC`,
    ) as unknown as ProjectRow[]
    return rows.map(rowToProject)
  }

  update(id: string, patch: UpdateProjectInput): ProjectRecord {
    return this.db.transaction(() => {
      const existing = this.get(id)
      if (!existing) throw new Error(`Project ${id} not found`)
      const now = new Date().toISOString()
      const nextDriver =
        patch.defaultDriver == null
          ? existing.defaultDriver
          : this.resolveDriver(patch.defaultDriver)
      const nextConfig =
        patch.config !== undefined ? patch.config : existing.config
      const worker = threadDriver(nextConfig)
      if (worker && worker !== threadDriver(existing.config))
        this.resolveDriver(worker)
      const nextConfigJson = nextConfig ? JSON.stringify(nextConfig) : null
      this.db.run(
        `UPDATE projects
         SET name = ?, cwd = ?, data_dir = ?, hub_session_id = ?, default_driver = ?,
             default_location_json = ?, default_model = ?, default_thinking_level = ?,
             default_tools_json = ?, config_json = ?, archived = ?, updated_at = ?
         WHERE id = ?`,
        patch.name ?? existing.name,
        patch.cwd !== undefined ? patch.cwd : existing.cwd,
        patch.dataDir !== undefined ? patch.dataDir : existing.dataDir,
        patch.hubSessionId !== undefined
          ? patch.hubSessionId
          : existing.hubSessionId,
        nextDriver,
        patch.defaultLocation !== undefined
          ? patch.defaultLocation
            ? JSON.stringify(patch.defaultLocation)
            : null
          : existing.defaultLocation
            ? JSON.stringify(existing.defaultLocation)
            : null,
        patch.defaultModel !== undefined
          ? patch.defaultModel
          : existing.defaultModel,
        patch.defaultThinkingLevel !== undefined
          ? patch.defaultThinkingLevel
          : existing.defaultThinkingLevel,
        patch.defaultTools !== undefined
          ? patch.defaultTools
            ? JSON.stringify(patch.defaultTools)
            : null
          : existing.defaultTools
            ? JSON.stringify(existing.defaultTools)
            : null,
        nextConfigJson,
        (patch.archived ?? existing.archived) ? 1 : 0,
        now,
        id,
      )
      if (
        patch.hubSessionId === null &&
        (patch.config === undefined ? existing.config : patch.config)
          ?.cliImplicit !== true
      ) {
        setHubOptOutInTx(this.db, id, true, now)
      } else if (patch.hubSessionId !== undefined) {
        setHubOptOutInTx(this.db, id, false)
      }
      return this.get(id)!
    })
  }

  private assertDeletableSessions(sessionIds: readonly string[]): void {
    for (const sid of sessionIds) {
      const activeRuns = this.db.all<{
        id: string
        owner_token: string | null
      }>(
        `SELECT id, owner_token FROM runs WHERE session_id = ? AND status IN ('queued', 'running')`,
        sid,
      )
      if (
        activeRuns.some((r) => isOwnerLive(r.owner_token)) ||
        hasLiveSessionJobs(this.db, sid)
      ) {
        throw new Error(
          `Cannot delete session ${sid} while a run or background job is actively executing; stop it first`,
        )
      }
    }
  }

  private cleanupSessionRowsInTx(sessionId: string): {
    blobPaths: string[]
    hadTimers: boolean
  } {
    return cleanupSessionMetadataInTx(this.db, sessionId)
  }

  /**
   * Unlinks project metadata from `vela.db` (`channel_bindings`, `timers`, `subscriptions`
   * cascade; `sessions.project_id` becomes `NULL` unless deleted separately).
   * Never deletes user project folders on disk.
   */
  remove(id: string, options: { deleteSessions?: boolean } = {}): boolean {
    const { removed, blobPaths, hadTimers } = this.db.transaction(() => {
      const exists = this.get(id)
      if (!exists) {
        return { removed: false, blobPaths: [] as string[], hadTimers: false }
      }
      const sessionIds = this.db
        .all<{ id: string }>('SELECT id FROM sessions WHERE project_id = ?', id)
        .map((row) => row.id)
      this.assertDeletableSessions(sessionIds)
      let hadTimers = cleanupProjectTimerTargetsInTx(this.db, id)
      const collectedPaths: string[] = []
      if (options.deleteSessions) {
        for (const sid of sessionIds) {
          const cleaned = this.cleanupSessionRowsInTx(sid)
          collectedPaths.push(...cleaned.blobPaths)
          if (cleaned.hadTimers) hadTimers = true
        }
        this.db.run('DELETE FROM sessions WHERE project_id = ?', id)
      }
      setHubOptOutInTx(this.db, id, false)
      const res = this.db.run('DELETE FROM projects WHERE id = ?', id)
      return {
        removed: res.changes > 0,
        blobPaths: collectedPaths,
        hadTimers,
      }
    })
    unlinkOrphanedBlobPaths(this.db, blobPaths)
    if (removed && hadTimers) {
      this.onScheduleChanged?.()
    }
    return removed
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
    if (!input.projectId)
      return {
        driver: this.resolveDriver(input.driver),
        model: input.model ?? null,
        thinkingLevel: input.thinkingLevel ?? null,
        location: input.location ?? null,
      }
    const row = this.db.get<Record<string, unknown>>(
      'SELECT * FROM projects WHERE id = ?',
      input.projectId,
    ) as ProjectRow | undefined
    if (!row) throw Error(`Project ${input.projectId} not found`)
    const defaults = sessionDefaults(input, rowToProject(row))
    this.resolveDriver(defaults.driver)
    return defaults
  }

  create(input: CreateSessionInput = {}, worktreeId?: string): SessionRecord {
    const id = input.id ?? randomUUID()
    assertSafePathSegment(id, 'sessionId')
    const now = new Date().toISOString()
    const {
      driver,
      model: inheritedModel,
      thinkingLevel: inheritedThinking,
      location: inheritedLocation,
    } = this.defaults(input)
    assertDriverLocation(
      this.db,
      this.getDriver?.(driver),
      input.projectId,
      inheritedLocation,
    )
    return this.db.transaction(() => {
      this.db.run(
        `INSERT INTO sessions (
         id, project_id, kind, driver, external_session_id, name, archived,
         model, thinking_level, location_json, parent_session_id, state,
         created_at, updated_at, worktree_id
       ) VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?, 'idle', ?, ?, ?)`,
        id,
        input.projectId ?? null,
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
        worktreeId ?? null,
      )
      appendThreadUpdateInTx(this.db, id, {
        reason: 'created',
        name: input.name ?? null,
        state: 'idle',
        archived: false,
      })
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
    options: { projectId?: string | null; includeArchived?: boolean } = {},
  ): SessionRecord[] {
    const where: string[] = []
    const params: Array<string | number> = []
    if (options.projectId === null) {
      where.push('project_id IS NULL')
    } else if (options.projectId !== undefined) {
      where.push('project_id = ?')
      params.push(options.projectId)
    }
    if (!options.includeArchived) {
      where.push('archived = 0')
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
      appendThreadUpdateInTx(this.db, id, { reason: 'renamed', name })
      return this.get(id)!
    })
  }

  setArchived(id: string, archived: boolean): SessionRecord {
    if (typeof archived !== 'boolean')
      throw new Error('archived must be a boolean')
    return this.db.transaction(() => {
      const session = this.get(id)
      if (!session) throw new Error(`Session ${id} not found`)
      if (
        archived &&
        (session.kind === 'hub' ||
          this.db.get('SELECT 1 FROM projects WHERE hub_session_id = ?', id))
      ) {
        throw new Error(
          'Archive the whole project with projects.update(id, { archived: true })',
        )
      }
      if (session.archived === archived) return session
      if (!archived) checkReopenSubscriptions(this.db, id, session.projectId)
      const now = new Date().toISOString()
      this.db.run(
        'UPDATE sessions SET archived = ?, updated_at = ? WHERE id = ?',
        archived ? 1 : 0,
        now,
        id,
      )
      if (archived && !session.worktreeId) {
        // Archive boundary for standalone sessions: drop pre-existing pending
        // inbox rows while keeping dedupe records so cancelling an approval,
        // manual unarchive, or a fresh auto-reopen cannot replay stale work.
        // Worktree sessions are left intact because their async archive/restore
        // transitions rely on pending rows to trigger ensureWorktreeWake.
        this.db.run(
          `UPDATE inbox_events
           SET status = 'dropped', processed_at = COALESCE(processed_at, ?)
           WHERE session_id = ? AND status = 'pending'`,
          now,
          id,
        )
      }
      appendThreadUpdateInTx(this.db, id, {
        reason: archived ? 'archived' : 'reopened',
        archived,
      })
      return this.get(id)!
    })
  }

  reconcileProjectDefaults(
    project: ProjectRecord,
    fields?: ProjectDefaultFields,
  ): void {
    reconcileProjectDefaultsInDb(this.db, project, fields)
  }

  delete(id: string): boolean {
    const { deleted, blobPaths, hadTimers } = this.db.transaction(() => {
      const existing = this.get(id)
      if (!existing) {
        return { deleted: false, blobPaths: [] as string[], hadTimers: false }
      }
      const activeRuns = this.db.all<{
        id: string
        owner_token: string | null
      }>(
        `SELECT id, owner_token FROM runs WHERE session_id = ? AND status IN ('queued', 'running')`,
        id,
      )
      if (
        activeRuns.some((r) => isOwnerLive(r.owner_token)) ||
        hasLiveSessionJobs(this.db, id)
      ) {
        throw new Error(
          `Cannot delete session ${id} while a run or background job is actively executing; stop it first`,
        )
      }
      const cleaned = cleanupSessionMetadataInTx(this.db, id)
      clearPendingBash(this.db, id)
      this.db.run('DELETE FROM kv_meta WHERE key = ?', `external-mode:${id}`)
      appendThreadUpdateInTx(this.db, id, { reason: 'deleted' })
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

  reset(
    id: string,
    options?: { dropInboxIds?: readonly string[] },
  ): SessionRecord {
    const now = new Date().toISOString()
    return this.db.transaction(() => {
      const existing = this.get(id)
      if (!existing) throw new Error(`Session ${id} not found`)
      if (existing.leafMessageId !== null) {
        recordMainResetTipInTx(this.db, id, existing.leafMessageId, now)
      }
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
      if (options?.dropInboxIds === undefined) {
        this.db.run(
          `UPDATE inbox_events
           SET status = 'dropped', processed_at = ?
           WHERE session_id = ? AND status IN ('pending', 'processing')`,
          now,
          id,
        )
      } else {
        for (let i = 0; i < options.dropInboxIds.length; i += 500) {
          const chunk = options.dropInboxIds.slice(i, i + 500)
          const placeholders = chunk.map(() => '?').join(', ')
          this.db.run(
            `UPDATE inbox_events
             SET status = 'dropped', processed_at = ?
             WHERE session_id = ?
               AND status IN ('pending', 'processing')
               AND id IN (${placeholders})`,
            now,
            id,
            ...chunk,
          )
        }
      }
      clearPendingBash(this.db, id)
      this.db.run(
        'DELETE FROM kv_meta WHERE key IN (?,?)',
        `external-mode:${id}`,
        `native-session:${id}`,
      )
      appendThreadUpdateInTx(this.db, id, {
        reason: 'state_changed',
        state: 'idle',
        waitingReason: null,
      })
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
