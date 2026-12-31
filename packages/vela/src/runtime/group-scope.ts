import type { VelaDatabase } from '../db/index.ts'
import type { ExecutionLocation } from '../shared/execution.ts'
import type { ChannelBinding, ChannelBindingKind } from './channels.ts'
import type { AgentDriver } from './driver.ts'

export interface GroupBindingDefaults {
  cwd?: string
  dataDir?: string
  defaultModel?: string | null
  defaultThinkingLevel?: string | null
  topicModel?: string | null
  topicThinkingLevel?: string | null
  defaultTools?: string[] | null
  timezone?: string
  readUntagged?: boolean
  legacyProjectId?: string
}

export interface GroupDefaultFields {
  location?: boolean
  model?: boolean
  thinkingLevel?: boolean
  topicModel?: boolean
  topicThinkingLevel?: boolean
}

export interface SessionGroupScope {
  /** Hub session ID when this session is a hub or child of a hub; `null` for standalone/DM sessions. */
  hubSessionId: string | null
  /** True when this session itself is the group hub (`kind === 'hub'`). */
  isHub: boolean
  /** True when this session belongs to a group (hub or topic/work child). */
  inGroup: boolean
  /** Root channel binding (`thread_id IS NULL`) attached to the hub, if any. */
  rootBinding?: ChannelBinding
  /** Parsed defaults from `rootBinding.config`. */
  defaults: GroupBindingDefaults
}

type BindingRow = {
  id: string
  channel: string
  external_id: string
  thread_id: string | null
  kind: string
  session_id: string | null
  enabled: number
  config_json: string | null
}

function rowToBinding(row: BindingRow): ChannelBinding {
  return {
    id: row.id,
    channel: row.channel,
    externalId: row.external_id,
    threadId: row.thread_id,
    kind: row.kind as ChannelBindingKind,
    sessionId: row.session_id,
    enabled: row.enabled === 1,
    ...(row.config_json
      ? { config: JSON.parse(row.config_json) as Record<string, unknown> }
      : {}),
  }
}

export function safeChatDirSegment(externalId: string): string {
  const safeId = externalId.replace(/[^A-Za-z0-9._-]/g, '_') || 'chat'
  if (safeId === '.' || safeId === '..') {
    throw new Error('Invalid channel chat directory')
  }
  return safeId
}

function readString(
  config: Record<string, unknown> | undefined,
  ...keys: string[]
): string | undefined {
  if (!config) return undefined
  for (const key of keys) {
    const value = config[key]
    if (typeof value === 'string' && value.trim()) {
      return value.trim()
    }
  }
  return undefined
}

function readStringArray(
  config: Record<string, unknown> | undefined,
  ...keys: string[]
): string[] | undefined {
  if (!config) return undefined
  for (const key of keys) {
    const value = config[key]
    if (value === undefined || value === null) continue
    if (
      Array.isArray(value) &&
      value.every((item) => typeof item === 'string')
    ) {
      return [...value]
    }
    throw new Error(`Invalid ${key} in channel binding config`)
  }
  return undefined
}

export function parseGroupBindingDefaults(
  config: Record<string, unknown> | undefined,
): GroupBindingDefaults {
  if (!config) return {}
  const cwd = readString(config, 'cwd')
  const dataDir = readString(config, 'dataDir')
  const defaultModel = readString(config, 'defaultModel', 'model')
  const defaultThinkingLevel = readString(
    config,
    'defaultThinkingLevel',
    'thinkingLevel',
  )
  const topicModel = readString(config, 'topicModel')
  const topicThinkingLevel = readString(config, 'topicThinkingLevel')
  const defaultTools = readStringArray(config, 'defaultTools', 'tools')
  const timezone = readString(config, 'timezone', 'effectiveTimezone')
  const legacyProjectId = readString(config, 'legacyProjectId')
  return {
    ...(cwd !== undefined ? { cwd } : {}),
    ...(dataDir !== undefined ? { dataDir } : {}),
    ...(defaultModel !== undefined ? { defaultModel } : {}),
    ...(defaultThinkingLevel !== undefined ? { defaultThinkingLevel } : {}),
    ...(topicModel !== undefined ? { topicModel } : {}),
    ...(topicThinkingLevel !== undefined ? { topicThinkingLevel } : {}),
    ...(defaultTools !== undefined ? { defaultTools } : {}),
    ...(timezone !== undefined ? { timezone } : {}),
    ...(typeof config.readUntagged === 'boolean'
      ? { readUntagged: config.readUntagged }
      : {}),
    ...(legacyProjectId !== undefined ? { legacyProjectId } : {}),
  }
}

export function assertDriverLocation(
  driver: AgentDriver | undefined,
  location?: ExecutionLocation | null,
): void {
  if (driver?.capabilities.executionEnv !== 'self') return
  if (location && location.environment !== 'local') {
    throw new Error(
      `Driver ${driver.name} cannot run in non-local environment ${location.environment}. Choose Vela or a local workspace.`,
    )
  }
}

function findRootBindingForHub(
  db: VelaDatabase,
  hubSessionId: string,
  childSessionId?: string,
  callerRunId?: string,
): ChannelBinding | undefined {
  if (callerRunId) {
    const stored = db.get<{ value_json: string }>(
      'SELECT value_json FROM kv_meta WHERE key = ?',
      `run_target:${callerRunId}`,
    )
    if (stored) {
      try {
        const target = JSON.parse(stored.value_json) as {
          channel?: string
          externalChatId?: string
        }
        if (target.channel && target.externalChatId) {
          const matching = db.get<BindingRow>(
            `SELECT * FROM channel_bindings
             WHERE session_id = ? AND channel = ? AND external_id = ? AND thread_id IS NULL
             ORDER BY enabled DESC, created_at ASC, rowid ASC LIMIT 1`,
            hubSessionId,
            target.channel,
            target.externalChatId,
          )
          if (matching) return rowToBinding(matching)
        }
      } catch {}
    }
  }

  if (childSessionId) {
    const childBinding = db.get<{ channel: string; external_id: string }>(
      `SELECT channel, external_id FROM channel_bindings
       WHERE session_id = ? AND thread_id IS NOT NULL
       ORDER BY enabled DESC, created_at ASC, rowid ASC LIMIT 1`,
      childSessionId,
    )
    if (childBinding) {
      const root = db.get<BindingRow>(
        `SELECT * FROM channel_bindings
         WHERE channel = ? AND external_id = ? AND thread_id IS NULL
         ORDER BY enabled DESC, created_at ASC, rowid ASC LIMIT 1`,
        childBinding.channel,
        childBinding.external_id,
      )
      if (root) return rowToBinding(root)
    }
  }

  const root = db.get<BindingRow>(
    `SELECT * FROM channel_bindings
     WHERE session_id = ? AND thread_id IS NULL
     ORDER BY enabled DESC, created_at ASC, rowid ASC LIMIT 1`,
    hubSessionId,
  )
  return root ? rowToBinding(root) : undefined
}

/**
 * Resolves group membership (`hubSessionId`), root `channel_bindings` record, and parsed
 * group defaults for any session (hub, topic/work child, forked/cloned descendant, or standalone/DM).
 */
export function resolveSessionGroupScope(
  db: VelaDatabase,
  sessionId: string,
  callerRunId?: string,
): SessionGroupScope {
  const session = db.get<{
    id: string
    kind: string
    parent_session_id: string | null
  }>('SELECT id, kind, parent_session_id FROM sessions WHERE id = ?', sessionId)
  if (!session) {
    return { hubSessionId: null, isHub: false, inGroup: false, defaults: {} }
  }

  let hubSessionId: string | null = null
  const isHub = session.kind === 'hub'
  let boundAncestorId: string | undefined
  let inheritedThreadBinding:
    | { channel: string; external_id: string }
    | undefined

  if (isHub) {
    hubSessionId = session.id
  } else {
    // Walk transitive parent_session_id ancestry (cycle-guarded) so forks/clones of group topics keep group membership.
    const visited = new Set<string>()
    let cur:
      | { id: string; kind: string; parent_session_id: string | null }
      | undefined = session
    while (cur && !visited.has(cur.id)) {
      visited.add(cur.id)
      if (cur.kind === 'hub') {
        hubSessionId = cur.id
        break
      }
      if (!inheritedThreadBinding) {
        const tb = db.get<{ channel: string; external_id: string }>(
          `SELECT channel, external_id FROM channel_bindings
           WHERE session_id = ? AND kind = 'group' AND thread_id IS NOT NULL
           ORDER BY enabled DESC, created_at ASC, rowid ASC LIMIT 1`,
          cur.id,
        )
        if (tb) {
          inheritedThreadBinding = tb
          boundAncestorId = cur.id
        }
      }
      if (!cur.parent_session_id) break
      cur = db.get<{
        id: string
        kind: string
        parent_session_id: string | null
      }>(
        'SELECT id, kind, parent_session_id FROM sessions WHERE id = ?',
        cur.parent_session_id,
      )
    }
  }

  if (!hubSessionId) {
    if (inheritedThreadBinding) {
      const root = db.get<BindingRow>(
        `SELECT * FROM channel_bindings
         WHERE channel = ? AND external_id = ? AND thread_id IS NULL
         ORDER BY enabled DESC, created_at ASC, rowid ASC LIMIT 1`,
        inheritedThreadBinding.channel,
        inheritedThreadBinding.external_id,
      )
      if (root?.session_id) {
        const rootBinding = rowToBinding(root)
        return {
          hubSessionId: root.session_id,
          isHub: root.session_id === sessionId,
          inGroup: true,
          rootBinding,
          defaults: parseGroupBindingDefaults(rootBinding.config),
        }
      }
      if (root) {
        const rootBinding = rowToBinding(root)
        return {
          hubSessionId: null,
          isHub: false,
          inGroup: true,
          rootBinding,
          defaults: parseGroupBindingDefaults(rootBinding.config),
        }
      }
    }
    return { hubSessionId: null, isHub: false, inGroup: false, defaults: {} }
  }

  const rootBinding = findRootBindingForHub(
    db,
    hubSessionId,
    isHub ? undefined : (boundAncestorId ?? sessionId),
    callerRunId,
  )
  return {
    hubSessionId,
    isHub,
    inGroup: true,
    ...(rootBinding ? { rootBinding } : {}),
    defaults: parseGroupBindingDefaults(rootBinding?.config),
  }
}

export function listGroupSessionIds(
  db: VelaDatabase,
  hubSessionId: string,
  includeArchived = false,
): string[] {
  const rows = db.all<{ id: string }>(
    `WITH RECURSIVE group_sessions(id) AS (
       SELECT ?1
       UNION
       SELECT cb.session_id FROM channel_bindings cb
       JOIN channel_bindings root
         ON root.channel = cb.channel
        AND root.external_id = cb.external_id
        AND root.thread_id IS NULL
       WHERE root.session_id = ?1 AND cb.session_id IS NOT NULL
       UNION
       SELECT s.id FROM sessions s
       JOIN group_sessions gs ON s.parent_session_id = gs.id
     )
     SELECT s.id FROM sessions s
     JOIN group_sessions gs ON gs.id = s.id
     WHERE (?2 = 1 OR s.archived = 0)
     ORDER BY s.updated_at DESC`,
    hubSessionId,
    includeArchived ? 1 : 0,
  )
  return rows.map((row) => row.id)
}

export function isSessionInGroup(
  db: VelaDatabase,
  sessionId: string,
  hubSessionId: string,
): boolean {
  if (sessionId === hubSessionId) return true
  const scope = resolveSessionGroupScope(db, sessionId)
  return scope.hubSessionId === hubSessionId
}

/** Resolves effective defaults for a new child (`topic` / `work`) session under a hub or root binding. */
export function resolveGroupChildDefaults(
  db: VelaDatabase,
  input: {
    hubSessionId?: string | null
    rootBinding?: ChannelBinding
    driver?: string
    model?: string | null
    thinkingLevel?: string | null
    location?: ExecutionLocation | null
  },
): {
  driver: string
  model: string | null
  thinkingLevel: string | null
  location: ExecutionLocation | null
} {
  const hubRow = input.hubSessionId
    ? db.get<{
        driver: string
        model: string | null
        thinking_level: string | null
        location_json: string | null
      }>(
        'SELECT driver, model, thinking_level, location_json FROM sessions WHERE id = ?',
        input.hubSessionId,
      )
    : undefined
  const defaults = parseGroupBindingDefaults(input.rootBinding?.config)
  const hubDriver = hubRow?.driver ?? 'vela'
  const driver = input.driver ?? hubDriver
  const matchesMain = driver === hubDriver
  const hubLocation = hubRow?.location_json
    ? (JSON.parse(hubRow.location_json) as ExecutionLocation)
    : null
  const fallbackLocation =
    hubLocation ??
    (defaults.cwd ? { environment: 'local', cwd: defaults.cwd } : null)
  return {
    driver,
    model:
      input.model ??
      (matchesMain
        ? (defaults.topicModel ??
          defaults.defaultModel ??
          hubRow?.model ??
          null)
        : null),
    thinkingLevel:
      input.thinkingLevel ??
      (matchesMain
        ? (defaults.topicThinkingLevel ??
          defaults.defaultThinkingLevel ??
          hubRow?.thinking_level ??
          null)
        : null),
    location: input.location ?? fallbackLocation,
  }
}

/** Reconciles active hub + topic session defaults when Lark group config changes on reload. */
export function reconcileGroupSessionsInDb(
  db: VelaDatabase,
  hubSessionId: string,
  defaults: {
    location?: ExecutionLocation | null
    driver?: string
    model?: string | null
    thinkingLevel?: string | null
    topicModel?: string | null
    topicThinkingLevel?: string | null
  },
  fields: GroupDefaultFields = {
    location: true,
    model: true,
    thinkingLevel: true,
    topicModel: true,
    topicThinkingLevel: true,
  },
): void {
  const now = new Date().toISOString()
  const hubDriver = defaults.driver ?? 'vela'
  const location = defaults.location ?? null
  const locationJson = location ? JSON.stringify(location) : null
  const effectiveTopicModel =
    defaults.topicModel !== undefined
      ? defaults.topicModel
      : (defaults.model ?? null)
  const effectiveTopicThinking =
    defaults.topicThinkingLevel !== undefined
      ? defaults.topicThinkingLevel
      : (defaults.thinkingLevel ?? null)

  const hubSets: string[] = []
  const hubParams: Array<string | null> = []
  if (fields.location) {
    hubSets.push('location_json = ?')
    hubParams.push(locationJson)
  }
  if (fields.model) {
    hubSets.push('model = CASE WHEN driver = ? THEN ? ELSE model END')
    hubParams.push(hubDriver, defaults.model ?? null)
  }
  if (fields.thinkingLevel) {
    hubSets.push(
      'thinking_level = CASE WHEN driver = ? THEN ? ELSE thinking_level END',
    )
    hubParams.push(hubDriver, defaults.thinkingLevel ?? null)
  }

  const topicSets: string[] = []
  const topicParams: Array<string | null> = []
  if (fields.location) {
    topicSets.push('location_json = ?')
    topicParams.push(locationJson)
  }
  if (fields.topicModel) {
    topicSets.push('model = CASE WHEN driver = ? THEN ? ELSE model END')
    topicParams.push(hubDriver, effectiveTopicModel)
  }
  if (fields.topicThinkingLevel) {
    topicSets.push(
      'thinking_level = CASE WHEN driver = ? THEN ? ELSE thinking_level END',
    )
    topicParams.push(hubDriver, effectiveTopicThinking)
  }

  if (hubSets.length === 0 && topicSets.length === 0) return

  db.transaction(() => {
    if (hubSets.length > 0) {
      hubSets.push('updated_at = ?')
      db.run(
        `UPDATE sessions
         SET ${hubSets.join(', ')}
         WHERE id = ? AND archived = 0 AND kind = 'hub'`,
        ...hubParams,
        now,
        hubSessionId,
      )
    }
    if (topicSets.length > 0) {
      const groupIds = listGroupSessionIds(db, hubSessionId, false).filter(
        (id) => id !== hubSessionId,
      )
      if (groupIds.length > 0) {
        topicSets.push('updated_at = ?')
        const placeholders = groupIds.map(() => '?').join(', ')
        db.run(
          `UPDATE sessions
           SET ${topicSets.join(', ')}
           WHERE archived = 0 AND kind = 'topic' AND id IN (${placeholders})`,
          ...topicParams,
          now,
          ...groupIds,
        )
      }
    }
  })
}
