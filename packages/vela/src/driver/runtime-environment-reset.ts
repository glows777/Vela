import type { VelaDatabase } from '../db/index.ts'
import { BackgroundJobManager } from '../runtime/background-jobs.ts'
import type { DriverTurnRequest } from '../runtime/driver.ts'
import {
  type ExecutionLocation,
  envInstanceId,
  type InternalExecutionEnv,
} from '../shared/execution.ts'
import type { ModelMessage } from './messages.ts'
import type { DriverSharedState } from './runtime-dispose.ts'
import type { SessionStore } from './session/index.ts'
import type { TokenTracker } from './usage/tracker.ts'

function recordedInstance(
  db: VelaDatabase,
  sessionId: string,
): { environment: string; instanceId: string } | undefined {
  const row = db.get<{ value_json: string }>(
    'SELECT value_json FROM kv_meta WHERE key = ?',
    `session_env_instance:${sessionId}`,
  )
  return row && JSON.parse(row.value_json)
}

export function hasRecordedInstance(
  db: VelaDatabase,
  sessionId: string,
  environment: string,
) {
  return (
    environment !== 'local' &&
    recordedInstance(db, sessionId)?.environment === environment
  )
}

export async function resolveSandboxEnvironment(
  state: DriverSharedState,
  sessionId: string,
  location: ExecutionLocation,
) {
  const env: InternalExecutionEnv | undefined =
    await state.options.environments.resolve({ sessionId, location })
  if (!env)
    throw Error(
      `Execution environment unavailable for ${location.environment}:${location.cwd}`,
    )
  const instanceId = env[envInstanceId]
  if (!instanceId) return env
  const { environment } = location
  const { db } = state
  const current = recordedInstance(db, sessionId)
  if (current?.instanceId === instanceId && current.environment === environment)
    return env
  db.transaction(() => {
    const previous = recordedInstance(db, sessionId)
    if (
      previous?.instanceId === instanceId &&
      previous.environment === environment
    )
      return
    const now = new Date().toISOString()
    db.run(
      'INSERT OR REPLACE INTO kv_meta (key, value_json, updated_at) VALUES (?, ?, ?)',
      `session_env_instance:${sessionId}`,
      JSON.stringify({ environment, instanceId }),
      now,
    )
    const pendingKey = `session_env_reset:${sessionId}`
    if (previous?.environment !== environment) {
      db.run('DELETE FROM kv_meta WHERE key = ?', pendingKey)
      return
    }
    // A tool can discover the change between an assistant call and its mandatory tool result.
    // Keep each observation durable until the turn can commit a user-role message safely.
    db.run(
      `INSERT INTO kv_meta (key, value_json, updated_at) VALUES (?, json_array(?), ?)
      ON CONFLICT(key) DO UPDATE SET value_json = json_insert(value_json, '$[#]', ?), updated_at = excluded.updated_at`,
      pendingKey,
      environment,
      now,
      environment,
    )
    new BackgroundJobManager(db).interruptEnvironmentJobs(
      sessionId,
      environment,
    )
    db.afterCommit(() => {
      state.sessionResourceSnapshots.delete(sessionId)
      state.sessionBackgrounds.get(sessionId)?.forgetEnvironment(environment)
    })
  })
  return env
}

export function flushEnvironmentResets(
  db: VelaDatabase,
  store: SessionStore,
  tracker: TokenTracker,
  messages: ModelMessage[],
  request: DriverTurnRequest,
  environment: string,
) {
  if (environment === 'local') return
  const key = `session_env_reset:${request.sessionId}`
  if (!db.get('SELECT 1 FROM kv_meta WHERE key = ?', key)) return
  const appended = store.runInTransaction(() => {
    const row = db.get<{ value_json: string }>(
      'DELETE FROM kv_meta WHERE key = ? RETURNING value_json',
      key,
    )
    if (!row) return []
    const pending = JSON.parse(row.value_json) as string[]
    return pending
      .filter((name) => name === environment)
      .map(() => {
        const message = {
          role: 'user' as const,
          content: `[environment_reset] The sandbox for ${JSON.stringify(environment)} was recreated. The /workspace bind mount is preserved. Container-local state was reset, including packages installed outside /workspace, /tmp, historical uploads in ~/.vela/uploads/${request.sessionId}, and tool spill logs. Background processes from the previous sandbox have stopped.`,
        }
        const entry = store.appendCustomMessage(message, {
          customType: 'environment_reset',
          display: false,
        })
        request.onEvent({
          type: 'message_committed',
          runId: request.runId,
          messageId: entry.id,
          message,
          customType: 'environment_reset',
          display: false,
        })
        return message
      })
  })
  for (const message of appended) {
    messages.push(message)
    tracker.addMessage(message)
  }
}
