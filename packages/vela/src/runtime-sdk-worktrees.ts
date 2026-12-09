import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import type { VelaDatabase } from './db/index.ts'
import { validateStoredLocation } from './driver/execution/location.ts'
import { projectWorkspace } from './runtime/project-workspace.ts'
import type { WorktreeManager } from './runtime/worktrees/manager.ts'
import type { WorktreeSessions } from './runtime/worktrees/sessions.ts'
import type { WorktreeRecord } from './runtime/worktrees/types.ts'
import type { VelaRuntime } from './runtime-sdk-types.ts'
import type { ExecutionEnv, ExecutionLocation } from './shared/execution.ts'

const text = z.string().min(1)
const createInput = z
  .object({
    projectId: text.optional(),
    location: z.object({ environment: text, cwd: text }).strict().optional(),
    title: text.optional(),
    branch: text.optional(),
    baseRef: text.optional(),
  })
  .strict()
const listInput = z
  .object({
    projectId: text.nullable().optional(),
    includeArchived: z.boolean().optional(),
  })
  .strict()
const removeOptions = z.object({ force: z.boolean().optional() }).strict()
const records = `SELECT w.id, w.project_id AS projectId, s.id AS sessionId,
       w.repo_root AS repoRoot, json_extract(w.meta_json,'$.workspaceCwd') AS workspaceCwd,
       w.environment, w.path, w.branch, w.status,
       w.branch_user_chosen AS branchUserChosen, w.base_ref AS baseRef,
       w.preserve_branch_on_delete AS preserveBranchOnDelete, w.linked_pr_url AS linkedPrUrl,
       w.created_at AS createdAt, w.updated_at AS updatedAt, w.archived_at AS archivedAt
  FROM worktrees w LEFT JOIN sessions s ON s.worktree_id = w.id
 WHERE json_extract(w.meta_json,'$.removed') IS NULL
   AND json_extract(w.meta_json,'$.supersededBy') IS NULL
   AND (s.id IS NOT NULL OR json_extract(w.meta_json,'$.standalone')=1)`
type Row = Omit<
  WorktreeRecord,
  'head' | 'currentBranch' | 'branchUserChosen' | 'preserveBranchOnDelete'
> & { branchUserChosen: number; preserveBranchOnDelete: number }
function record(row: Row): WorktreeRecord {
  return {
    ...row,
    head: null,
    currentBranch: null,
    branchUserChosen: Boolean(row.branchUserChosen),
    preserveBranchOnDelete: Boolean(row.preserveBranchOnDelete),
  }
}

/** The local SDK and validated socket handlers share the same checkout operations. */
export function worktreeControl(
  db: VelaDatabase,
  manager: WorktreeManager,
  sessions: WorktreeSessions,
  resolveEnv: (
    id: string,
    location: ExecutionLocation,
  ) => Promise<ExecutionEnv>,
): VelaRuntime['worktrees'] {
  function get(id: string) {
    const row = db.get<Row>(`${records} AND w.id=?`, text.parse(id))
    return row && record(row)
  }
  function required(id: string) {
    const row = get(id)
    if (!row) throw Error(`Worktree ${id} not found`)
    return row
  }
  async function describe(row: WorktreeRecord) {
    if (row.status !== 'active' || row.environment !== 'local') return row
    const env = await resolveEnv(row.sessionId ?? row.id, {
      environment: 'local',
      cwd: row.repoRoot,
    })
    return {
      ...row,
      ...(await manager.watches.read(row.id, row.repoRoot, row.path, env)),
    }
  }
  return {
    async list(opts = {}) {
      const { projectId, includeArchived } = listInput.parse(opts)
      const rows = db.all<Row>(
        `${records} AND (? OR w.status!='archived') AND (? OR w.project_id IS ?) ORDER BY w.created_at,w.id`,
        Number(!!includeArchived),
        Number(projectId === undefined),
        projectId ?? null,
      )
      return Promise.all(rows.map((row) => describe(record(row))))
    },
    async get(id) {
      const row = get(id)
      return row && describe(row)
    },
    async create(input) {
      const { projectId, location, title, branch, baseRef } =
        createInput.parse(input)
      if (projectId && location)
        throw Error('Specify either projectId or location')
      const workspace = projectId ? projectWorkspace(db, projectId) : location
      if (!workspace)
        throw Error('A project workspace or execution location is required')
      validateStoredLocation(workspace)
      const env = await resolveEnv(randomUUID(), workspace)
      const allocation = await manager.create({
        env,
        standalone: true,
        environment: workspace.environment,
        projectId,
        title: title ?? branch ?? 'work',
        branch,
        baseRef,
        groupDataDir: sessions.groupDataDir(projectId),
      })
      return {
        ...(await describe(required(allocation.id))),
        ...(allocation.notice ? { notice: allocation.notice } : {}),
      }
    },
    async archive(id) {
      required(id)
      await sessions.transition(id, 'archive')
      return required(id)
    },
    async restore(id) {
      required(id)
      return describe(required(await sessions.transition(id, 'restore')))
    },
    async remove(id, options = {}) {
      const { force } = removeOptions.parse(options)
      if (!get(id)) return false
      await sessions.transition(id, 'remove', { force })
      return true
    },
    async status(id) {
      const row = required(id)
      const env = await resolveEnv(row.sessionId ?? id, {
        environment: row.environment,
        cwd: row.repoRoot,
      })
      return manager.preview(id, env, row.environment)
    },
  }
}
