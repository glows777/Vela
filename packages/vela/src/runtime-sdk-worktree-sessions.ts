import { cliAdmission } from './daemon/cli-sessions.ts'
import { createLocalExecutionEnv } from './driver/execution/local.ts'
import { externalInboxSteers } from './driver/external/steering.ts'
import { hasLiveSessionJobs } from './runtime/background-jobs.ts'
import { isOwnerLive } from './runtime/driver.ts'
import type { VelaRuntimeEngine } from './runtime/runtime.ts'
import { ForkWorkspaces } from './runtime/worktrees/fork.ts'
import { WorktreeSessions } from './runtime/worktrees/sessions.ts'
import {
  assertEditableSession,
  branchBusy,
} from './runtime-sdk-branch-guards.ts'
import { sessionDiffControl } from './runtime-sdk-session-diff.ts'
import type { RuntimePromptInput } from './runtime-sdk-types.ts'
import { worktreeControl } from './runtime-sdk-worktrees.ts'
import type { ExecutionLocation } from './shared/execution.ts'
import type { VelaLogger } from './shared/logger.ts'

export function createWorktreeSessionControl(
  engine: VelaRuntimeEngine,
  logger: VelaLogger,
) {
  const driverControl = (id: string) =>
    engine.getDriver(engine.sessions.get(id)?.driver ?? 'vela')?.control
  const resolveEnv = async (sessionId: string, location: ExecutionLocation) => {
    if (location.environment === 'local')
      return createLocalExecutionEnv({ cwd: location.cwd })
    const env = await engine.environments.resolve({ sessionId, location })
    if (!env)
      throw Error(`Unavailable worktree environment ${location.environment}`)
    return env
  }
  const sessions = new WorktreeSessions(
    engine.db,
    engine.worktrees,
    resolveEnv,
    engine.sessions,
    {
      admission: engine.admission,
      busy: (id) => driverControl(id)?.hasWorktreeWriter?.(id) ?? false,
      stop: async (id) => {
        await engine.stopSession(id, 'Worktree removed', undefined, true)
        await driverControl(id)?.stopWorktreeWriters?.(id)
      },
      close: async (id) => {
        await driverControl(id)?.closeSession?.(id)
      },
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
    forkWorkspaces: new ForkWorkspaces(
      engine.db,
      engine.worktrees,
      (id) => engine.sessions.get(id),
      (input, tree) => engine.sessions.create(input, tree),
      resolveEnv,
      (id) => sessions.groupDataDir(id),
    ),
    diff: sessionDiffControl(engine, resolveEnv),
    async prompt(
      id: string,
      {
        worktree = false,
        [cliAdmission]: checkCliSession,
        ...input
      }: RuntimePromptInput & { [cliAdmission]?: () => void },
    ) {
      if (typeof worktree !== 'boolean')
        throw Error('worktree must be a boolean')
      const { steerRunId } = input
      let delivery: Promise<boolean> | undefined
      const submit = () => {
        const session = engine.sessions.get(id)
        const driver = session && engine.getDriver(session.driver)
        const steer = driver && externalInboxSteers.get(driver)
        if (
          steerRunId !== undefined &&
          (!steer ||
            typeof steerRunId !== 'string' ||
            !steerRunId.trim() ||
            worktree ||
            input.expectedLeafId !== undefined ||
            (input.source ?? 'user') !== 'user' ||
            input.passive ||
            input.wake === false ||
            session?.archived ||
            engine.admission.isStopping(id))
        )
          throw Error(
            'Steering requires a user input for an available hosted external session',
          )

        if (input.expectedLeafId !== undefined) {
          assertEditableSession(engine, id)
          if (branchBusy(engine, id))
            throw Error('This session has pending work. Wait before resending.')
          if (engine.sessions.get(id)?.leafMessageId !== input.expectedLeafId)
            throw Error('The active branch changed. Refresh before resending.')
        }
        checkCliSession?.()
        const result = engine.submitPrompt({ ...input, sessionId: id })
        if (result.inserted && steerRunId && steer)
          delivery = steer(id, result.event.id, steerRunId)
        return { eventId: result.event.id, inserted: result.inserted }
      }
      const receipt = await engine.admission.submitWithWorktree(
        id,
        worktree,
        () =>
          sessions.firstPrompt(id, submit, () =>
            driverControl(id)?.invalidateSessionResources?.(id),
          ),
        submit,
      )
      await delivery
      return receipt
    },
    worktrees: worktreeControl(
      engine.db,
      engine.worktrees,
      sessions,
      resolveEnv,
    ),
    async removeProject(id: string, options?: { deleteSessions?: boolean }) {
      const children = engine.sessions.list({
        projectId: id,
        includeArchived: true,
      })
      for (const child of children) {
        const runs = engine.db.all<{ owner_token: string | null }>(
          "SELECT owner_token FROM runs WHERE session_id=? AND status IN ('queued','running')",
          child.id,
        )
        if (
          runs.some((run) => isOwnerLive(run.owner_token)) ||
          hasLiveSessionJobs(engine.db, child.id)
        )
          throw Error(
            `Cannot delete session ${child.id} while a run or background job is actively executing; stop it first`,
          )
      }
      await sessions.prepareProjectRemoval(id)
      if (options?.deleteSessions)
        for (const child of children)
          await engine.stopSession(child.id, 'project_removed').catch(() => {})
      const removed = engine.projects.remove(id, options)
      if (removed)
        for (const child of children) {
          if (options?.deleteSessions)
            await engine
              .getDriver(child.driver)
              ?.control?.closeSession?.(child.id)
          else
            engine
              .getDriver(child.driver)
              ?.control?.invalidateSessionResources?.(child.id)
        }
      return removed
    },
  }
}
