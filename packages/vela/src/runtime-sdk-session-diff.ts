import { z } from 'zod'
import { projectWorkspace } from './runtime/project-workspace.ts'
import type { VelaRuntimeEngine } from './runtime/runtime.ts'
import { readSessionDiff } from './runtime/worktrees/diff.ts'
import { checkoutAdmin } from './runtime/worktrees/identity.ts'
import { intactSharedPaths } from './runtime/worktrees/preflight.ts'
import type { VelaRuntime } from './runtime-sdk-types.ts'
import type { ExecutionEnv, ExecutionLocation } from './shared/execution.ts'

const optionsSchema = z
  .object({
    scope: z.enum(['working', 'branch']),
    path: z
      .string()
      .refine(
        (path) =>
          !path.includes('\0') &&
          path
            .split('/')
            .every((part) => part !== '' && part !== '.' && part !== '..'),
        'Expected a repository-relative file path',
      )
      .optional(),
  })
  .strict()

export function sessionDiffControl(
  engine: VelaRuntimeEngine,
  resolveEnv: (
    id: string,
    location: ExecutionLocation,
  ) => Promise<ExecutionEnv>,
): VelaRuntime['sessions']['diff'] {
  return async (id, input) => {
    const options = optionsSchema.parse(input)
    const session = engine.sessions.get(z.string().min(1).parse(id))
    if (!session) throw Error(`Session ${id} not found`)
    const location =
      session.location ??
      (session.projectId
        ? projectWorkspace(engine.db, session.projectId)
        : undefined)
    if (!location) throw Error('This session has no Git workspace')
    if (!session.worktreeId) {
      if (options.scope !== 'working' || location.environment !== 'local')
        throw Error(
          'A managed worktree is required for this diff scope or environment',
        )
      return readSessionDiff(
        await resolveEnv(id, location),
        location.cwd,
        options,
        new Set(),
      )
    }
    const tree = engine.worktrees.lifecycle.row(session.worktreeId)
    if (
      tree.status !== 'active' ||
      tree.path !== location.cwd ||
      tree.environment !== location.environment
    )
      throw Error('The session checkout is no longer active at this location')
    const env = await resolveEnv(id, location)
    await checkoutAdmin(env, tree.environment, tree.repo_root, tree.path)
    const links = JSON.parse(tree.meta_json ?? '{}').registeredLinks ?? []
    const hidden = await intactSharedPaths(
      env,
      tree.environment,
      tree.path,
      links,
    )
    return readSessionDiff(
      env,
      tree.path,
      options,
      hidden,
      options.scope === 'branch' ? tree.base_ref : undefined,
    )
  }
}
