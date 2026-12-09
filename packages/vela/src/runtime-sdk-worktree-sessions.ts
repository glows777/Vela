import { createLocalExecutionEnv } from './driver/execution/local.ts'
import type { VelaRuntimeEngine } from './runtime/runtime.ts'
import { WorktreeSessions } from './runtime/worktrees/sessions.ts'
import type { VelaLogger } from './shared/logger.ts'

export function createWorktreeSessionControl(
  engine: VelaRuntimeEngine,
  driver: () => {
    hasWorktreeWriter(id: string): boolean
    stopWorktreeWriters(id: string): Promise<void>
    closeSession(id: string): Promise<void>
    invalidateSessionResources(id: string): void
  },
  logger: VelaLogger,
) {
  const sessions = new WorktreeSessions(
    engine.db,
    engine.worktrees,
    async (sessionId, location) => {
      if (location.environment === 'local')
        return createLocalExecutionEnv({ cwd: location.cwd })
      const env = await engine.environments.resolve({ sessionId, location })
      if (!env)
        throw Error(`Unavailable worktree environment ${location.environment}`)
      return env
    },
    engine.sessions,
    {
      admission: engine.admission,
      busy: (id) => driver().hasWorktreeWriter(id),
      stop: async (id) => {
        await engine.stopSession(id, 'Worktree removed', undefined, true)
        await driver().stopWorktreeWriters(id)
      },
      close: (id) => driver().closeSession(id),
      error: (message) => logger.error(message),
      notify: (sessionId, message, level) =>
        engine.eventBus.append({
          sessionId,
          projectId: engine.sessions.get(sessionId)?.projectId ?? null,
          payload: { type: 'notify', level, message },
        }),
    },
  )
  return {
    sessions,
    async removeProject(id: string, options?: { deleteSessions?: boolean }) {
      const children = engine.sessions.list({
        projectId: id,
        includeArchived: true,
      })
      await sessions.prepareProjectRemoval(id, options?.deleteSessions === true)
      if (options?.deleteSessions)
        for (const child of children)
          await engine.stopSession(child.id, 'project_removed').catch(() => {})
      const removed = engine.projects.remove(id, options)
      if (removed)
        for (const child of children) {
          if (options?.deleteSessions)
            await driver()
              .closeSession(child.id)
              .catch(() => {})
          else driver().invalidateSessionResources(child.id)
        }
      return removed
    },
  }
}
