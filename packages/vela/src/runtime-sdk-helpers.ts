import { join } from 'node:path'
import { type VelaDatabase, withReadonlyDb } from './db/index.ts'
import type { VelaExtension } from './driver/extensions/types.ts'
import { externalInboxSteers } from './driver/external/steering.ts'
import type { RuntimeMcpAdapter } from './driver/runtime-adapter.ts'
import type { ResolveSpecialModelFn } from './driver/runtime-types.ts'
import type { AgentDriver } from './runtime/driver.ts'
import type { ChannelBinding, ProjectRecord } from './runtime/index.ts'
import type { VelaLogger } from './shared/logger.ts'
import type { ModelInput } from './shared/provider-types.ts'
import { routineTimezone } from './shared/routine-time.ts'

export function createLazyRuntimeMcpAdapter(
  hostEnv: Record<string, string | undefined> | undefined,
  logger: VelaLogger,
  skipUserConfig = false,
): RuntimeMcpAdapter {
  let adapterPromise: Promise<RuntimeMcpAdapter> | undefined
  const loadAdapter = (): Promise<RuntimeMcpAdapter> => {
    adapterPromise ??= import('./mcp/runtime-adapter.ts').then((mod) =>
      mod.createRuntimeMcpAdapter({ hostEnv, logger, skipUserConfig }),
    )
    return adapterPromise
  }
  return {
    async attach(params) {
      const adapter = await loadAdapter()
      return adapter.attach(params)
    },
    async dispose() {
      if (!adapterPromise) return
      const adapter = await adapterPromise
      await adapter.dispose?.()
    },
  }
}

export function mergeExtensionConfig(
  base: Record<string, Record<string, unknown>>,
  override: Record<string, Record<string, unknown>> | undefined,
): Record<string, Record<string, unknown>> | undefined {
  const keys = new Set([...Object.keys(base), ...Object.keys(override ?? {})])
  if (keys.size === 0) return undefined
  const merged: Record<string, Record<string, unknown>> = {}
  for (const key of keys) {
    merged[key] = { ...(base[key] ?? {}), ...(override?.[key] ?? {}) }
  }
  return merged
}

export function isLarkExtensionDisabled(
  ownerExtensions: readonly string[] | undefined,
  explicitExtensions?: readonly (string | VelaExtension)[],
): boolean {
  let disabled = false
  for (const list of [ownerExtensions, explicitExtensions]) {
    for (const entry of list ?? []) {
      if (entry === '-builtin:lark') disabled = true
      else if (entry === '+builtin:lark' || entry === 'builtin:lark')
        disabled = false
    }
  }
  return disabled
}

export function checkPendingLarkOutboxDeliveries(
  db: VelaDatabase,
  chatId?: string,
): boolean {
  const pending = db.all<{ session_id: string }>(
    `SELECT session_id FROM outbox WHERE channel = 'lark' AND status IN ('pending', 'sending')`,
  )
  if (pending.length === 0) return false
  if (!chatId) return true
  const bindingRows = db.all<{
    session_id: string | null
    project_id: string | null
  }>(
    `SELECT session_id, project_id FROM channel_bindings WHERE channel = 'lark' AND external_id = ?`,
    chatId,
  )
  const ownedSessionIds = new Set<string>()
  const projectIds = new Set<string>()
  for (const row of bindingRows) {
    if (row.session_id) ownedSessionIds.add(row.session_id)
    if (row.project_id) projectIds.add(row.project_id)
  }
  for (const projectId of projectIds) {
    const projectSessions = db.all<{ id: string }>(
      'SELECT id FROM sessions WHERE project_id = ?',
      projectId,
    )
    for (const s of projectSessions) ownedSessionIds.add(s.id)
  }
  return pending.some((row) => ownedSessionIds.has(row.session_id))
}

export function createSpecialModelResolver(): ResolveSpecialModelFn {
  return async ({ modelRef, recordPath, fallbackModel }) => {
    let baseModel: ModelInput | undefined
    if (modelRef === 'mock') {
      const { createMockModel } = await import('./testing/core/demo-model.ts')
      baseModel = createMockModel()
    } else if (modelRef?.startsWith('faux:')) {
      const { loadFauxScenario } = await import('./testing/core/faux.ts')
      baseModel = await loadFauxScenario(modelRef.slice('faux:'.length))
    } else {
      baseModel = fallbackModel
    }
    if (!baseModel) return undefined
    const maybeCache = baseModel as unknown as {
      setCacheEnabled?: (enabled: boolean) => void
    }
    if (recordPath) {
      const { recordModel } = await import('./testing/core/record.ts')
      const recorder = recordModel(baseModel, { path: recordPath })
      return {
        model: recorder.model,
        addInput: (input) => recorder.addInput(input),
        flush: () => recorder.flush(),
        ...(maybeCache.setCacheEnabled
          ? {
              setCacheEnabled: (enabled) =>
                maybeCache.setCacheEnabled?.(enabled),
            }
          : {}),
      }
    }
    return {
      model: baseModel,
      ...(maybeCache.setCacheEnabled
        ? {
            setCacheEnabled: (enabled) => maybeCache.setCacheEnabled?.(enabled),
          }
        : {}),
    }
  }
}

export function seedEphemeralDbFromOwner(
  db: VelaDatabase,
  agentDir: string,
): void {
  try {
    withReadonlyDb(join(agentDir, 'vela.db'), (ownerDb) => {
      const trustRows = ownerDb.all<{
        path: string
        trusted: number
        updated_at: string
      }>('SELECT path, trusted, updated_at FROM trusted_paths')
      for (const r of trustRows) {
        db.run(
          'INSERT OR REPLACE INTO trusted_paths (path, trusted, updated_at) VALUES (?, ?, ?)',
          r.path,
          r.trusted,
          r.updated_at,
        )
      }
      const oauthRows = ownerDb.all<{
        provider: string
        client_id: string
        host_id: string | null
        subject: string | null
        updated_at: string
      }>(
        'SELECT provider, client_id, host_id, subject, updated_at FROM oauth_registrations',
      )
      for (const r of oauthRows) {
        db.run(
          'INSERT OR REPLACE INTO oauth_registrations (provider, client_id, host_id, subject, updated_at) VALUES (?, ?, ?, ?, ?)',
          r.provider,
          r.client_id,
          r.host_id,
          r.subject,
          r.updated_at,
        )
      }
    })
  } catch {
    /* ignore unreadable owner db when seeding ephemeral state */
  }
}

export function isLarkBoundProject(
  db: VelaDatabase,
  projectId: string | null | undefined,
): boolean {
  if (!projectId) return false
  return Boolean(
    db.get<{ ok: number }>(
      "SELECT 1 AS ok FROM channel_bindings WHERE channel = 'lark' AND project_id = ? LIMIT 1",
      projectId,
    ),
  )
}

export function resolveValidatedLarkTimezone(
  larkSection: Record<string, unknown> | undefined,
  larkError: string | undefined,
): string | undefined {
  if (larkError) throw new Error(larkError)
  if (larkSection?.timezone === undefined) return undefined
  return routineTimezone(larkSection.timezone)
}

export function enrichLarkBindingsWithTimezone(
  bindings: ChannelBinding[],
  larkSection: Record<string, unknown> | undefined,
): ChannelBinding[] {
  const rawTz =
    typeof larkSection?.timezone === 'string' && larkSection.timezone.trim()
      ? larkSection.timezone.trim()
      : undefined
  if (!rawTz) return bindings
  let validTz: string | undefined
  try {
    validTz = routineTimezone(rawTz)
  } catch {
    return bindings
  }
  return bindings.map((b) =>
    b.channel === 'lark' &&
    !b.threadId &&
    typeof b.config?.effectiveTimezone !== 'string'
      ? {
          ...b,
          config: { ...(b.config ?? {}), effectiveTimezone: validTz },
        }
      : b,
  )
}

export function resolveEffectiveLarkRoutineTimezone(
  db: VelaDatabase,
  project: ProjectRecord | undefined,
  larkSection: Record<string, unknown> | undefined,
  larkError: string | undefined,
): string | undefined {
  const larkTz = resolveValidatedLarkTimezone(larkSection, larkError)
  const projTz =
    typeof project?.config?.timezone === 'string' &&
    project.config.timezone.trim()
      ? routineTimezone(project.config.timezone.trim())
      : undefined
  if (projTz) return projTz
  return project && isLarkBoundProject(db, project.id) ? larkTz : larkTz
}

export function trySteerSessionInboxEvent(params: {
  db: VelaDatabase
  sid: string
  inboxEventId: string
  text: string
  images: Array<{ data: string; mimeType: string }> | undefined
  getDriver: (name: string) => AgentDriver | undefined
  steerEngineSession: (
    sid: string,
    text: string,
    images: Array<{ data: string; mimeType: string }> | undefined,
    skipInbox?: boolean,
  ) => Promise<boolean>
  trySteerDriverInboxEvent:
    | ((
        sid: string,
        inboxEventId: string,
        text: string,
        images: Array<{ data: string; mimeType: string }> | undefined,
      ) => boolean)
    | undefined
}): Promise<boolean> {
  return (async () => {
    const { db, sid, inboxEventId, text, images } = params
    const sessionRow = db.get<{ driver: string | null }>(
      'SELECT driver FROM sessions WHERE id = ?',
      sid,
    )
    const driverName = sessionRow?.driver ?? 'vela'
    if (driverName !== 'vela') {
      const driver = params.getDriver(driverName)
      const steer = driver && externalInboxSteers.get(driver)
      if (steer) return steer(sid, inboxEventId)
      const reserved = db.run(
        `UPDATE inbox_events
         SET status = 'processing'
         WHERE id = ? AND status = 'pending'`,
        inboxEventId,
      )
      if (reserved.changes === 0) return false
      let accepted = false
      try {
        accepted = await params.steerEngineSession(sid, text, images, true)
      } catch (error) {
        db.run(
          `UPDATE inbox_events
           SET status = 'pending'
           WHERE id = ? AND status = 'processing' AND run_id IS NULL`,
          inboxEventId,
        )
        throw error
      }
      if (!accepted) {
        db.run(
          `UPDATE inbox_events
           SET status = 'pending'
           WHERE id = ? AND status = 'processing' AND run_id IS NULL`,
          inboxEventId,
        )
        return false
      }
      const now = new Date().toISOString()
      db.transaction(() => {
        db.run(
          `UPDATE inbox_events
           SET status = 'done', processed_at = COALESCE(processed_at, ?)
           WHERE id = ? AND status = 'processing'`,
          now,
          inboxEventId,
        )
        db.run(
          'UPDATE sessions SET followup_streak = 0, updated_at = ? WHERE id = ?',
          now,
          sid,
        )
      })
      return true
    }
    if (!params.trySteerDriverInboxEvent?.(sid, inboxEventId, text, images)) {
      return false
    }
    db.run(
      'UPDATE sessions SET followup_streak = 0, updated_at = ? WHERE id = ?',
      new Date().toISOString(),
      sid,
    )
    return true
  })()
}
