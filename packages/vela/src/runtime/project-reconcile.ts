import type { VelaDatabase } from '../db/index.ts'
import type { ExecutionLocation } from '../shared/execution.ts'
import type { ProjectRecord } from './domain-types.ts'
import type { AgentDriver } from './driver.ts'
import { projectWorkspace } from './project-workspace.ts'
import { sessionDefaults } from './session-defaults.ts'

export interface ProjectDefaultFields {
  location?: boolean
  model?: boolean
  thinkingLevel?: boolean
  topicModel?: boolean
  topicThinkingLevel?: boolean
}

export function assertDriverLocation(
  db: VelaDatabase,
  driver: AgentDriver | undefined,
  projectId?: string | null,
  location?: ExecutionLocation | null,
): void {
  if (driver?.capabilities.executionEnv !== 'self') return
  const projectLocation = projectId
    ? projectWorkspace(db, projectId)
    : undefined
  for (const bound of [projectLocation, location]) {
    if (bound && bound.environment !== 'local')
      throw Error(
        `Driver ${driver.name} cannot run in Docker environment ${bound.environment}. Choose Vela or a local project.`,
      )
  }
}

export function assertProjectDriverLocations(
  db: VelaDatabase,
  location: ExecutionLocation | null | undefined,
  ...drivers: Array<AgentDriver | undefined>
): void {
  if (!location || location.environment === 'local') return
  for (const driver of drivers) assertDriverLocation(db, driver, '', location)
}

export function reconcileProjectDefaultsInDb(
  db: VelaDatabase,
  project: ProjectRecord,
  fields: ProjectDefaultFields = {
    location: true,
    model: true,
    thinkingLevel: true,
    topicModel: true,
    topicThinkingLevel: true,
  },
): void {
  const now = new Date().toISOString()
  const location =
    project.defaultLocation ??
    (project.cwd ? { environment: 'local', cwd: project.cwd } : null)
  const locationJson = location ? JSON.stringify(location) : null
  const nonLocal = location !== null && location.environment !== 'local'
  const worker = sessionDefaults({ kind: 'topic' }, project)

  const hubSets: string[] = []
  const hubParams: Array<string | null> = []
  if (fields.location) {
    hubSets.push(
      nonLocal
        ? "location_json = CASE WHEN driver = 'vela' THEN ? ELSE location_json END"
        : 'location_json = ?',
    )
    hubParams.push(locationJson)
  }
  if (fields.model) {
    hubSets.push('model = CASE WHEN driver = ? THEN ? ELSE model END')
    hubParams.push(project.defaultDriver, project.defaultModel)
  }
  if (fields.thinkingLevel) {
    hubSets.push(
      'thinking_level = CASE WHEN driver = ? THEN ? ELSE thinking_level END',
    )
    hubParams.push(project.defaultDriver, project.defaultThinkingLevel)
  }

  const topicSets: string[] = []
  const topicParams: Array<string | null> = []
  if (fields.location) {
    topicSets.push(
      nonLocal
        ? "location_json = CASE WHEN worktree_id IS NULL AND driver = 'vela' THEN ? ELSE location_json END"
        : 'location_json = CASE WHEN worktree_id IS NULL THEN ? ELSE location_json END',
    )
    topicParams.push(locationJson)
  }
  if (fields.topicModel) {
    topicSets.push('model = CASE WHEN driver = ? THEN ? ELSE model END')
    topicParams.push(worker.driver, worker.model)
  }
  if (fields.topicThinkingLevel) {
    topicSets.push(
      'thinking_level = CASE WHEN driver = ? THEN ? ELSE thinking_level END',
    )
    topicParams.push(worker.driver, worker.thinkingLevel)
  }

  if (hubSets.length === 0 && topicSets.length === 0) return

  db.transaction(() => {
    if (hubSets.length > 0) {
      hubSets.push('updated_at = ?')
      db.run(
        `UPDATE sessions
         SET ${hubSets.join(', ')}
         WHERE project_id = ? AND archived = 0 AND kind = 'hub'`,
        ...hubParams,
        now,
        project.id,
      )
    }
    if (topicSets.length > 0) {
      topicSets.push('updated_at = ?')
      db.run(
        `UPDATE sessions
         SET ${topicSets.join(', ')}
         WHERE project_id = ? AND archived = 0 AND kind = 'topic'`,
        ...topicParams,
        now,
        project.id,
      )
    }
  })
}
