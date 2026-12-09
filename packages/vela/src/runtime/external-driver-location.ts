import type { VelaDatabase } from '../db/index.ts'
import type { ExecutionLocation } from '../shared/execution.ts'
import { isExternalDriver } from '../shared/external-drivers.ts'
import { projectWorkspace } from './project-workspace.ts'

/** A local session override cannot move an external driver outside a Docker project. */
export function externalDriverLocation(
  db: VelaDatabase,
  id: string,
  projectId?: string | null,
  location?: ExecutionLocation | null,
) {
  if (!isExternalDriver(id)) return
  const projectLocation = projectId
    ? projectWorkspace(db, projectId)
    : undefined
  for (const bound of [projectLocation, location]) {
    if (bound && bound.environment !== 'local')
      throw Error(
        `External driver ${id} cannot run in Docker environment ${bound.environment}. Choose Vela or a local project.`,
      )
  }
  return location ?? projectLocation
}
