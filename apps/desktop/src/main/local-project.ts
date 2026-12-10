import type { ProjectRecord } from '@glows777/vela'
import type { LocalProject } from '../shared/bridge.ts'
import { projectEngines } from './engine-selection.ts'
import { probeLocalProjectChecks } from './project-checks.ts'

export function toLocalProject(
  project: ProjectRecord,
  fallbackCwd = '',
): LocalProject {
  const location =
    project.defaultLocation ??
    (project.cwd ? { environment: 'local', cwd: project.cwd } : undefined)
  const cwd = location?.cwd ?? fallbackCwd
  return {
    id: project.id,
    channel: 'local',
    cwd,
    ...(location ? { location } : {}),
    ...((location?.environment ?? 'local') === 'local' && cwd
      ? { checks: probeLocalProjectChecks(cwd) }
      : {}),
    ...(project.hubSessionId ? { hubSessionId: project.hubSessionId } : {}),
    ...projectEngines(project),
    ...(project.defaultModel ? { defaultModel: project.defaultModel } : {}),
    ...(project.defaultThinkingLevel
      ? { defaultThinkingLevel: project.defaultThinkingLevel }
      : {}),
    name: project.name,
  }
}
