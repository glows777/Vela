import { isAbsolute, join, posix } from 'node:path'
import { z } from 'zod'
import { savedTrust } from './db/trust.ts'
import { createLocalExecutionEnv } from './driver/execution/local.ts'
import type { ProjectRecord } from './runtime/domain-types.ts'
import type { MemoryRegistry } from './runtime/memory/index.ts'
import type { VelaRuntimeEngine } from './runtime/runtime.ts'
import type { ProjectUsage, VelaRuntime } from './runtime-sdk-types.ts'
import type { Result } from './shared/execution.ts'

const note = z.strictObject({
  name: z.string().trim().min(1),
  type: z.enum(['user', 'feedback', 'project', 'reference']),
  description: z.string(),
  content: z
    .string()
    .refine((text) => text.trim().length > 0, 'Enter note content'),
  sources: z.array(z.string()).optional(),
})
function unwrap<T>(result: Result<T, Error>): T {
  if (!result.ok) throw result.error
  return result.value
}

export function createProjectSettings(
  engine: VelaRuntimeEngine,
  registry: MemoryRegistry,
) {
  const { db, agentDir } = engine
  function project(id: string) {
    if (typeof id !== 'string' || !id) throw Error('A project ID is required')
    const record = engine.projects.get(id)
    if (!record) throw Error(`Project not found: ${id}`)
    return record
  }
  function location(record: ProjectRecord) {
    const hub = record.hubSessionId
      ? engine.sessions.get(record.hubSessionId)
      : undefined
    const saved =
      record.defaultLocation ??
      (hub?.projectId === record.id ? hub.location : null)
    if (saved && saved.environment !== 'local') return saved
    const groupDir =
      record.dataDir &&
      engine.bindings
        .list({ projectId: record.id })
        .some((binding) => binding.kind === 'group')
        ? record.dataDir
        : null
    const cwd = groupDir
      ? join(groupDir, 'workspace')
      : (saved?.cwd ?? record.cwd)
    return cwd && isAbsolute(cwd) ? { environment: 'local', cwd } : undefined
  }
  async function workspace(record: ProjectRecord) {
    const target = location(record)
    if (!target) throw Error(`No persisted workspace for project ${record.id}`)
    const env =
      target.environment === 'local'
        ? createLocalExecutionEnv({ cwd: target.cwd })
        : await engine.environments.resolve({
            sessionId: record.hubSessionId ?? record.id,
            location: target,
          })
    if (!env)
      throw Error(
        `Workspace environment "${target.environment}" is unavailable`,
      )
    return { target, env }
  }
  async function instructions(id: string, content?: string) {
    const { target, env } = await workspace(project(id))
    const cwd = unwrap(await env.canonicalPath(target.cwd))
    if (unwrap(await env.fileInfo(cwd)).kind !== 'directory')
      throw Error('Project workspace is not a directory')
    const path = unwrap(await env.joinPath([cwd, 'AGENTS.md']))
    const file = await env.fileInfo(path)
    if (!file.ok && file.error.code !== 'not_found') throw file.error
    if (file.ok && file.value.kind !== 'file')
      throw Error('Project AGENTS.md must be a regular file')
    const trusted =
      savedTrust(db, { ...target, cwd }, engine.environments.dataDir) === true
    if (content !== undefined) unwrap(await env.writeFile(path, content))
    return {
      path,
      trusted,
      environment: target.environment,
      exists: content !== undefined || file.ok,
      content: content ?? (file.ok ? unwrap(await env.readTextFile(path)) : ''),
    }
  }
  function store(id?: string | null) {
    if (id === undefined || id === null) return registry.global(agentDir)
    const target = location(project(id))
    return registry.forSession(
      agentDir,
      id,
      target?.environment === 'local' ? target.cwd : agentDir,
    ).local
  }
  const memory: VelaRuntime['memory'] = {
    list: async (id) => store(id).list(),
    get: async (filename, id) => store(id).get(filename),
    delete: async (filename, id) => store(id).delete(filename),
    save: async (entry, options) => {
      const selected = store(options?.projectId)
      if (options?.targetFilename !== undefined)
        selected.memoryFile(options.targetFilename)
      return selected.save(note.parse(entry), options?.targetFilename)
    },
    lint: async (id) => {
      const selected = store(id)
      if (id == null) return selected.lint()
      const record = project(id)
      const remote = location(record)
      if (!remote || remote.environment === 'local') return selected.lint()
      const { env } = await workspace(record)
      return selected.lintAsync(async (path) =>
        unwrap(await env.exists(posix.resolve(remote.cwd, path))),
      )
    },
  }
  return {
    memory,
    projects: {
      getInstructions: (id: string) => instructions(id),
      saveInstructions: (id: string, content: string) => {
        if (typeof content !== 'string')
          throw Error('Project instructions must be text')
        return instructions(id, content)
      },
      usage: async (id: string) => {
        project(id)
        return db.get<ProjectUsage & Record<string, unknown>>(
          `
        SELECT (SELECT COUNT(*) FROM runs WHERE project_id = ?1 OR session_id IN
                  (SELECT id FROM sessions WHERE project_id = ?1)) AS runs,
               COUNT(*) AS records, TOTAL(input_tokens) AS inputTokens, TOTAL(output_tokens) AS outputTokens,
               TOTAL(cache_read_tokens) AS cacheReadTokens, TOTAL(cache_write_tokens) AS cacheWriteTokens,
               SUM(cost_usd) AS knownCostUsd, COUNT(*) - COUNT(cost_usd) AS unknownCostRecords
        FROM usage_records WHERE project_id = ?1 OR session_id IN
          (SELECT id FROM sessions WHERE project_id = ?1)`,
          id,
        )!
      },
    },
  }
}
