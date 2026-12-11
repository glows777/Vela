import { randomUUID } from 'node:crypto'
import { dirname, join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import type { VelaDatabase } from '../../db/index.ts'
import {
  type ExecutionEnv,
  type InternalExecutionEnv,
  inspectWorktreeLinks,
  type WorktreeHydration,
} from '../../shared/execution.ts'
import { isOwnerLive } from '../driver.ts'
import { git, localBranchExists, runGit, verifiedMergedTip } from './git-ops.ts'
import { checkoutAdmin } from './identity.ts'
import { acquireWorktreeLease, WorktreeBusyError } from './lease.ts'
import { changedPaths, intactLinks } from './preflight.ts'
import { privateChanges } from './private-changes.ts'

type Row = {
  id: string
  project_id: string | null
  environment: string
  path: string
  repo_root: string
  branch: string
  base_ref: string
  status: string
  preserve_branch_on_delete: number
  branch_user_chosen: number
  linked_pr_url: string | null
  meta_json: string | null
}
type Intent = {
  trashPath: string
  admin: string
  head: string
  force: boolean
  unpublished?: boolean
}
interface Metadata extends Partial<WorktreeHydration> {
  removal?: Intent
  branchDeleted?: boolean
  restoredFrom?: string
}
function metadata(row: Row): Metadata {
  return row.meta_json ? JSON.parse(row.meta_json) : {}
}
async function exists(env: ExecutionEnv, path: string) {
  const result = await env.fileInfo(path)
  if (result.ok) return true
  if (result.error.code === 'not_found') return false
  throw result.error
}

export class WorktreeLifecycle {
  private readonly cleaning = new Map<string, Promise<void>>()
  constructor(private readonly db: VelaDatabase) {}
  row(id: string) {
    const row = this.db.get<Row>('SELECT * FROM worktrees WHERE id=?', id)
    if (!row) throw Error(`Worktree ${id} not found`)
    return row
  }

  retainUnpublished(id: string) {
    this.db.run(
      "UPDATE worktrees SET meta_json=json_set(coalesce(meta_json,'{}'),'$.standalone',1) WHERE id=? AND NOT EXISTS(SELECT 1 FROM sessions WHERE worktree_id=?)",
      id,
      id,
    )
  }

  private async verify(
    env: ExecutionEnv,
    row: Row,
    path: string,
    intent?: Intent,
  ) {
    const admin = await checkoutAdmin(env, row.environment, row.repo_root, path)
    if (intent && admin !== intent.admin)
      throw Error(`Worktree admin directory changed: ${path}`)
    if (
      (await git(env, path, 'symbolic-ref', 'HEAD')) !==
      `refs/heads/${row.branch}`
    )
      throw Error(`Expected branch ${row.branch} at ${path}`)
    return admin
  }

  private async check(
    env: ExecutionEnv,
    row: Row,
    path: string,
    force: boolean,
    allowUnlinked: boolean,
  ) {
    const meta = metadata(row)
    const links = meta.registeredLinks ?? []
    const inspect =
      row.environment === 'local'
        ? intactLinks
        : (env as InternalExecutionEnv)[inspectWorktreeLinks]
    if (!inspect) throw Error('Shared link inspection unavailable')
    const intact = new Set(links.length ? await inspect(path, links) : [])
    for (const link of links)
      if (
        !intact.has(link.path) &&
        (!allowUnlinked || (await exists(env, join(path, link.path))))
      )
        throw Error(`Shared link identity changed: ${link.path}`)
    if (!force) {
      const changed = await changedPaths(
        env,
        row.environment,
        path,
        links.filter((link) => intact.has(link.path)),
      )
      if (changed.length)
        throw Error(`Worktree has Git changes: ${changed.join(', ')}`)
      const privateFiles = await privateChanges(
        env,
        row.repo_root,
        path,
        meta.privateRoots ?? [],
      )
      if (privateFiles.length)
        throw Error(
          `Worktree has private file changes: ${privateFiles.join(', ')}`,
        )
    }
  }

  async preflight(env: ExecutionEnv, id: string, force = false) {
    const row = this.row(id)
    if (row.status === 'active') {
      await this.verify(env, row, row.path)
      await this.check(env, row, row.path, force, false)
    }
  }

  async rollbackUnpublished(
    env: ExecutionEnv,
    allocation: { id: string; head: string },
  ) {
    if (
      this.db.get('SELECT 1 FROM sessions WHERE worktree_id=?', allocation.id)
    )
      return
    try {
      await this.archive(
        env,
        allocation.id,
        true,
        () => {},
        () => {},
        allocation.head,
      )
    } catch (error) {
      this.retainUnpublished(allocation.id)
      throw error
    }
  }

  async archive(
    env: ExecutionEnv,
    id: string,
    force: boolean,
    markArchived: () => void,
    onError: (error: unknown) => void,
    unpublishedHead?: string,
  ) {
    let row = this.row(id)
    if (row.status === 'archived') {
      markArchived()
      return
    }
    if (row.status === 'active') {
      const admin = await this.verify(env, row, row.path)
      await this.check(env, row, row.path, force, false)
      const head = await git(env, row.path, 'rev-parse', 'HEAD')
      if (unpublishedHead && head !== unpublishedHead)
        throw Error(`The unpublished branch ${row.branch} changed HEAD`)
      const removal = {
        unpublished: unpublishedHead ? true : undefined,
        trashPath: join(dirname(row.path), `.vela-trash-${randomUUID()}`),
        admin,
        head,
        force,
      }
      this.db.transaction(() => {
        if (
          unpublishedHead &&
          this.db.get('SELECT 1 FROM sessions WHERE worktree_id=?', id)
        )
          throw Error('Worktree became attached during rollback')
        if (
          this.db.get(
            `SELECT 1 FROM sessions s WHERE s.worktree_id=? AND (EXISTS(SELECT 1 FROM runs r WHERE r.session_id=s.id AND r.status IN ('running','queued')) OR EXISTS(SELECT 1 FROM background_jobs j WHERE j.session_id=s.id AND j.status='running'))`,
            id,
          )
        )
          throw Error('Worktree has active writers')
        const updated = this.db.run(
          "UPDATE worktrees SET status='removing', meta_json=?, updated_at=? WHERE id=? AND status='active'",
          JSON.stringify({ ...metadata(row), removal }),
          new Date().toISOString(),
          id,
        )
        if (!updated.changes) throw Error('Worktree is already changing')
      })
      row = this.row(id)
    }
    const meta = metadata(row),
      intent = meta.removal
    if (!intent) throw Error('Missing worktree removal intent')
    if (force && !intent.force) {
      this.db.run(
        "UPDATE worktrees SET meta_json=json_set(meta_json,'$.removal.force',json('true')) WHERE id=?",
        id,
      )
      intent.force = true
    }
    // The durable intent owns both locations. Resume an interrupted move without pruning unrelated worktrees.
    if (await exists(env, row.path)) {
      await this.verify(env, row, row.path, intent)
      if (await exists(env, intent.trashPath))
        throw Error('Worktree trash destination already exists')
      await this.check(env, row, row.path, intent.force, true)
      for (const link of meta.registeredLinks ?? []) {
        const path = join(row.path, link.path)
        if (!(await exists(env, path))) continue
        const inspect =
          row.environment === 'local'
            ? intactLinks
            : (env as InternalExecutionEnv)[inspectWorktreeLinks]
        if (!inspect || !(await inspect(row.path, [link])).length)
          throw Error(`Shared link changed: ${link.path}`)
        const removed = await env.remove(path, { recursive: false })
        if (!removed.ok) throw removed.error
      }
      await git(
        env,
        row.repo_root,
        'worktree',
        'move',
        '--',
        row.path,
        intent.trashPath,
      )
    }
    await this.verify(env, row, intent.trashPath, intent)
    this.db.transaction(() => {
      const now = new Date().toISOString()
      this.db.run(
        "UPDATE worktrees SET status='archived',archived_at=?,updated_at=? WHERE id=?",
        now,
        now,
        id,
      )
      markArchived()
    })
    if (unpublishedHead) await this.finish(env, id)
    else void this.finish(env, id).catch(onError)
  }

  async finishBranchCleanup(
    env: ExecutionEnv,
    environment: string,
    repoRoot: string,
    branch: string,
  ) {
    for (;;) {
      const pending = this.db.get<{
        id: string
        status: string
        owner: string | null
      }>(
        `SELECT id,status,json_extract(meta_json,'$.operationOwner') AS owner FROM worktrees WHERE environment=? AND repo_root=? AND branch=?
           AND status IN ('removing','archived') AND json_type(meta_json,'$.removal')='object' LIMIT 1`,
        environment,
        repoRoot,
        branch,
      )
      if (!pending) return
      if (pending.status === 'removing') {
        if (!isOwnerLive(pending.owner))
          throw Error(
            `Worktree ${pending.id} has an interrupted removal. Resume it before reusing branch ${branch}.`,
          )
        await delay(50)
        continue
      }
      try {
        await this.finish(env, pending.id)
      } catch (error) {
        if (!(error instanceof WorktreeBusyError)) {
          if (error instanceof Error && error.message.includes('.vela-trash-'))
            throw Error(
              `Cleanup of archived worktree ${pending.id} failed. Inspect it before reusing branch ${branch}.`,
            )
          throw error
        }
        // Another runtime owns the cleanup lease. Recheck the durable intent after it advances.
        await delay(50)
      }
    }
  }

  async finish(env: ExecutionEnv, id: string) {
    const running = this.cleaning.get(id)
    if (running) return running
    const release = acquireWorktreeLease(this.db, id, 'cleanupOwner')
    const task = this.removeTrash(env, this.row(id))
    this.cleaning.set(id, task)
    try {
      await task
    } finally {
      this.cleaning.delete(id)
      release()
    }
  }
  private async removeTrash(env: ExecutionEnv, row: Row) {
    const meta = metadata(row),
      intent = meta.removal
    if (!intent || row.status !== 'archived') return
    if (await exists(env, intent.trashPath)) {
      await this.verify(env, row, intent.trashPath, intent)
      await this.check(env, row, intent.trashPath, intent.force, true)
      await git(
        env,
        row.repo_root,
        'worktree',
        'remove',
        ...(intent.force ? ['--force'] : []),
        '--',
        intent.trashPath,
      )
    } else if (await exists(env, intent.admin))
      throw Error('Retained Git admin directory requires inspection')
    if (
      !meta.branchDeleted &&
      !row.preserve_branch_on_delete &&
      (await localBranchExists(env, row.repo_root, row.branch)) &&
      (intent.unpublished ||
        (await verifiedMergedTip(
          env,
          row.repo_root,
          row.base_ref,
          intent.head,
        )))
    ) {
      const checkouts = await git(
        env,
        row.repo_root,
        'worktree',
        'list',
        '--porcelain',
        '-z',
      )
      if (!checkouts.split('\0').includes(`branch refs/heads/${row.branch}`)) {
        const deleted = await runGit(env, row.repo_root, [
          'update-ref',
          '-d',
          `refs/heads/${row.branch}`,
          intent.head,
        ])
        if (deleted.code === 0) {
          meta.branchDeleted = true
          this.db.run(
            "UPDATE worktrees SET meta_json=json_set(meta_json,'$.branchDeleted',json('true')) WHERE id=?",
            row.id,
          )
        } else if (
          (await git(
            env,
            row.repo_root,
            'rev-parse',
            '--verify',
            `refs/heads/${row.branch}`,
          )) === intent.head
        ) {
          throw Error(`Cannot remove branch ${row.branch}: ${deleted.stderr}`)
        }
      }
    }
    if (
      meta.branchDeleted &&
      !(await localBranchExists(env, row.repo_root, row.branch))
    ) {
      const unset = await runGit(env, row.repo_root, [
        'config',
        '--local',
        '--unset-all',
        `branch.${row.branch}.base`,
      ])
      if (unset.code !== 0 && unset.code !== 5)
        throw Error(`Cannot clean branch configuration: ${unset.stderr}`)
    }
    if (intent.unpublished) {
      this.db.run(
        "DELETE FROM worktrees WHERE id=? AND status='archived' AND NOT EXISTS(SELECT 1 FROM sessions WHERE worktree_id=?)",
        row.id,
        row.id,
      )
      return
    }
    this.db.run(
      'UPDATE worktrees SET meta_json=json_patch(meta_json,?),updated_at=? WHERE id=?',
      JSON.stringify({ removal: null, branchDeleted: meta.branchDeleted }),
      new Date().toISOString(),
      row.id,
    )
  }
  async drain() {
    await Promise.allSettled([...this.cleaning.values()])
  }
}
