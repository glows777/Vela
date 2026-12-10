import type { ProjectRecord, SessionRecord } from './domain-types.ts'

function value(config: ProjectRecord['config'], key: string) {
  const field = config?.[key]
  return typeof field === 'string' ? field.trim() || undefined : undefined
}

export function threadDriver(config?: ProjectRecord['config']) {
  return value(config ?? null, 'threadDriver')
}

export function sessionDefaults(
  input: Partial<
    Pick<
      SessionRecord,
      'kind' | 'driver' | 'model' | 'thinkingLevel' | 'location'
    >
  >,
  project: ProjectRecord,
) {
  const worker = input.kind === 'work' || input.kind === 'topic'
  const config = worker ? project.config : null
  const slotDriver = threadDriver(config) ?? project.defaultDriver
  const driver = input.driver ?? slotDriver
  const matchesMain = driver === project.defaultDriver
  const workerValue = (key: string, legacy: string) =>
    driver === slotDriver
      ? (value(config, key) ??
        (matchesMain ? value(config, legacy) : undefined))
      : undefined
  return {
    driver,
    model:
      input.model ??
      workerValue('threadModel', 'topicModel') ??
      (matchesMain ? project.defaultModel : null),
    thinkingLevel:
      input.thinkingLevel ??
      workerValue('threadThinkingLevel', 'topicThinkingLevel') ??
      (matchesMain ? project.defaultThinkingLevel : null),
    location:
      input.location ??
      project.defaultLocation ??
      (project.cwd ? { environment: 'local', cwd: project.cwd } : null),
  }
}
