import { randomUUID } from 'node:crypto'
import { basename, dirname } from 'node:path'
import type { VelaDatabase } from '../../db/index.ts'
import {
  checkGitRepo,
  type ExecutionEnv,
  type ExecutionLocation,
  type InternalExecutionEnv,
} from '../../shared/execution.ts'
import { requireBlankSession } from '../blank-session.ts'
import type { CreateSessionInput, SessionStoreControl } from '../domain.ts'
import { assertSafePathSegment, isOwnerLive } from '../driver.ts'
import { externalDriverLocation } from '../external-driver-location.ts'
import { checkReopenSubscriptions } from '../pr-ownership.ts'
import { projectWorkspace } from '../project-workspace.ts'
import type { TurnAdmission } from '../turn-admission.ts'
import { git } from './git-ops.ts'
import { checkoutAdmin } from './identity.ts'
import { acquireWorktreeLease } from './lease.ts'
import type { WorktreeManager } from './manager.ts'

export type CreateChildSession = <T>(
  input: CreateSessionInput,
  publish: (input: CreateSessionInput, worktreeId?: string) => T,
) => Promise<T>

async function inRepository(env: InternalExecutionEnv) {
  if (env[checkGitRepo]) return env[checkGitRepo](env.cwd)
  let current = env.cwd
  for (;;) {
    const gitDir = await env.joinPath([current, '.git'])
    if (!gitDir.ok) throw gitDir.error
    const found = await env.fileInfo(gitDir.value)
    if (found.ok) return true
    if (found.error.code !== 'not_found') throw found.error
    const parent = await env.joinPath([current, '..'])
    if (!parent.ok) throw parent.error
    if (parent.value === current) return false
    current = parent.value
  }
}

export class WorktreeSessions {
  private get lifecycle() {
    return this.manager.lifecycle
  }
  constructor(
    private readonly db: VelaDatabase,
    private readonly manager: WorktreeManager,
    private readonly resolveEnv: (
      sessionId: string,
      location: ExecutionLocation,
    ) => Promise<ExecutionEnv>,
    private readonly store: SessionStoreControl,
    private readonly controls: {
      admission: TurnAdmission
      busy: (id: string) => boolean
      stop: (id: string) => Promise<unknown>
      close: (id: string) => Promise<void>
      error: (message: string) => void
      notify: (id: string, message: string, level: 'error' | 'info') => void
    },
  ) {}

  attached(id: string) {
    return this.db.get<{ worktree_id: string }>(
      'SELECT worktree_id FROM sessions WHERE id=? AND worktree_id IS NOT NULL',
      id,
    )?.worktree_id
  }
  async withShell<T>(id: string, run: () => Promise<T>) {
    const attached = this.attached(id)
    if (!attached) return run()
    if (this.controls.admission.isStopping(id))
      throw Error('Worktree is unavailable for writes')
    const release = acquireWorktreeLease(this.db, attached, 'shellOwner')
    try {
      return await run()
    } finally {
      release()
    }
  }
  private assertIdle(id: string) {
    if (
      this.controls.busy(id) ||
      isOwnerLive(
        this.db.get<{ owner: string | null }>(
          "SELECT json_extract(meta_json,'$.shellOwner') AS owner FROM worktrees WHERE id=(SELECT worktree_id FROM sessions WHERE id=?)",
          id,
        )?.owner ?? null,
      ) ||
      this.db.get(
        `SELECT 1 FROM runs WHERE session_id=? AND status IN ('queued','running') UNION ALL SELECT 1 FROM background_jobs WHERE session_id=? AND status='running' LIMIT 1`,
        id,
        id,
      )
    )
      throw Error(`Worktree session ${id} has active writers`)
  }
  async setArchived(id: string, archived: boolean) {
    const worktreeId = this.attached(id)
    if (!worktreeId) return this.store.setArchived(id, archived)
    if (typeof archived !== 'boolean') throw Error('archived must be a boolean')
    await this.transition(worktreeId, archived ? 'archive' : 'restore', {
      sessionId: id,
    })
    return this.store.get(id)!
  }
  async transition(
    worktreeId: string,
    action: 'archive' | 'restore' | 'remove',
    options: { sessionId?: string; force?: boolean } = {},
  ) {
    const { sessionId: expectedSession, force = false } = options
    const release = acquireWorktreeLease(this.db, worktreeId, 'operationOwner')
    const id = this.db.get<{ id: string }>(
      'SELECT id FROM sessions WHERE worktree_id=?',
      worktreeId,
    )?.id
    if (expectedSession && expectedSession !== id) {
      release()
      throw Error('Session changed during worktree operation')
    }
    if (id) this.controls.admission.enterStop(id)
    try {
      const row = this.lifecycle.row(worktreeId)
      const meta = JSON.parse(row.meta_json ?? '{}')
      if (meta.removed || meta.supersededBy)
        throw Error(`Worktree ${row.id} is unavailable`)
      const env = await this.resolveEnv(id ?? worktreeId, {
        environment: row.environment,
        cwd: row.repo_root,
      })
      if (action !== 'restore') {
        if (action === 'remove' && id) {
          await this.controls.stop(id)
          await this.controls.close(id)
        }
        if (id) this.assertIdle(id)
        await this.lifecycle.archive(
          env,
          row.id,
          force,
          () => {
            if (id) this.store.setArchived(id, true)
          },
          (e) => this.controls.error(`Worktree cleanup ${row.id}: ${e}`),
        )
        this.manager.watches.forget(row.id)
        if (action === 'remove') {
          await this.lifecycle.finish(env, row.id)
          this.db.transaction(() => {
            if (id)
              this.db.run(
                'UPDATE sessions SET worktree_id=NULL,location_json=? WHERE id=? AND worktree_id=?',
                JSON.stringify({
                  environment: row.environment,
                  cwd: row.repo_root,
                }),
                id,
                row.id,
              )
            this.db.run(
              "UPDATE worktrees SET meta_json=json_set(coalesce(meta_json,'{}'),'$.removed',1) WHERE id=?",
              row.id,
            )
          })
        }
      } else if (row.status !== 'active') {
        if (row.status === 'removing')
          await this.lifecycle.archive(
            env,
            row.id,
            false,
            () => {
              if (id) this.store.setArchived(id, true)
            },
            (e) => this.controls.error(String(e)),
          )
        await this.lifecycle.finish(env, row.id)
        if (id) checkReopenSubscriptions(this.db, id, row.project_id)
        const previous = this.db.get<{
          id: string
          path: string
          ready: number
        }>(
          `SELECT id,path,json_extract(meta_json,'$.ready') AS ready FROM worktrees WHERE status='active' AND json_extract(meta_json,'$.restoredFrom')=?`,
          row.id,
        )
        if (previous && !previous.ready) {
          // A crash may leave an unpublished checkout. Apply normal lossless checks before retiring it.
          // Preserve its branch even if proof of integration is available.
          const present = await env.fileInfo(previous.path)
          if (present.ok) {
            await checkoutAdmin(
              env,
              row.environment,
              row.repo_root,
              previous.path,
            )
            this.db.run(
              'UPDATE worktrees SET preserve_branch_on_delete=1 WHERE id=?',
              previous.id,
            )
            await this.lifecycle.archive(
              env,
              previous.id,
              false,
              () => {},
              (error) => this.controls.error(String(error)),
            )
            await this.lifecycle.finish(env, previous.id)
            this.db.run(
              "UPDATE worktrees SET meta_json=json_remove(meta_json,'$.branchDeleted') WHERE id=?",
              row.id,
            )
          } else if (present.error.code === 'not_found') {
            const registered = await git(
              env,
              row.repo_root,
              'worktree',
              'list',
              '--porcelain',
              '-z',
            )
            if (registered.split('\0').includes(`worktree ${previous.path}`))
              throw Error(
                `Missing registered checkout at ${previous.path}. Inspect its Git admin directory.`,
              )
            this.db.run(
              "UPDATE worktrees SET status='archived',archived_at=updated_at WHERE id=?",
              previous.id,
            )
          } else throw present.error
        }
        const restored =
          (previous?.ready ? previous : undefined) ??
          (await this.manager.create({
            env,
            environment: row.environment,
            projectId: row.project_id ?? undefined,
            title: basename(row.path).replace(/-[a-z0-9]{6}$/, ''),
            baseRef: row.base_ref,
            branch: row.branch,
            parent: dirname(row.path),
            restore: {
              id: row.id,
              chosen: row.branch_user_chosen,
              preserve: row.preserve_branch_on_delete,
              linkedPr: row.linked_pr_url,
              fresh:
                JSON.parse(this.lifecycle.row(row.id).meta_json ?? '{}')
                  .branchDeleted === true,
            },
          }))
        await checkoutAdmin(env, row.environment, row.repo_root, restored.path)
        this.db.transaction(() => {
          if (id) checkReopenSubscriptions(this.db, id, row.project_id)
          if (meta.workspaceCwd)
            this.db.run(
              "UPDATE worktrees SET meta_json=json_set(coalesce(meta_json,'{}'),'$.workspaceCwd',?) WHERE id=?",
              meta.workspaceCwd,
              restored.id,
            )
          this.db.run(
            "UPDATE worktrees SET meta_json=json_set(coalesce(meta_json,'{}'),'$.supersededBy',?) WHERE id=?",
            restored.id,
            row.id,
          )
          if (!id) {
            this.db.run(
              "UPDATE worktrees SET meta_json=json_set(meta_json,'$.standalone',1) WHERE id=?",
              restored.id,
            )
            return
          }
          const res = this.db.run(
            'UPDATE sessions SET worktree_id=?,location_json=? WHERE id=? AND worktree_id=?',
            restored.id,
            JSON.stringify({
              environment: row.environment,
              cwd: restored.path,
            }),
            id,
            row.id,
          )
          if (!res.changes)
            throw Error('Session changed during worktree restore')
          this.store.setArchived(id, false)
        })
        return restored.id
      } else if (id) this.store.setArchived(id, false)
      return row.id
    } finally {
      release()
      if (id) this.controls.admission.leaveStop(id)
    }
  }
  async remove(id: string, force = false) {
    if (typeof force !== 'boolean') throw Error('force must be a boolean')
    const worktreeId = this.attached(id)
    if (!worktreeId) {
      await this.controls.close(id).catch(() => {})
      return this.store.delete(id)
    }
    this.controls.admission.enterStop(id)
    try {
      await this.transition(worktreeId, 'remove', { sessionId: id, force })
      return this.store.delete(id)
    } finally {
      this.controls.admission.leaveStop(id)
    }
  }
  async prepareProjectRemoval(id: string) {
    const attached = this.db.all<{ id: string | null; worktree_id: string }>(
      `SELECT s.id,w.id AS worktree_id FROM worktrees w LEFT JOIN sessions s ON s.worktree_id=w.id
       WHERE w.project_id=? AND (s.id IS NOT NULL OR json_extract(w.meta_json,'$.standalone')=1)
       AND json_extract(w.meta_json,'$.removed') IS NULL AND json_extract(w.meta_json,'$.supersededBy') IS NULL`,
      id,
    )
    for (const session of attached) {
      const row = this.lifecycle.row(session.worktree_id)
      const env = await this.resolveEnv(session.id ?? row.id, {
        environment: row.environment,
        cwd: row.repo_root,
      })
      await this.lifecycle.preflight(env, row.id)
    }
    for (const session of attached)
      await this.transition(session.worktree_id, 'remove', {
        sessionId: session.id ?? undefined,
      })
  }
  async ensureWake(id: string) {
    const session = this.store.get(id)
    if (!session?.archived || !this.attached(id)) return
    const first = this.db.get<{ id: string }>(
      "SELECT id FROM inbox_events WHERE session_id=? AND status='pending' AND wake=1 AND passive=0 LIMIT 1",
      id,
    )
    if (!first) return
    try {
      await this.setArchived(id, false)
    } catch (error) {
      this.db.run(
        "UPDATE inbox_events SET status='dropped',processed_at=?,payload_json=json_set(payload_json,'$.worktreeError',?) WHERE id=? AND status='pending'",
        new Date().toISOString(),
        String(error),
        first.id,
      )
      this.controls.notify(id, `Unable to reopen worktree: ${error}`, 'error')
      throw error
    }
  }
  async recover() {
    for (const row of this.db.all<{
      id: string
      repo_root: string
      environment: string
      sid: string | null
      status: string
    }>(
      `SELECT w.*,s.id AS sid FROM worktrees w LEFT JOIN sessions s ON s.worktree_id=w.id WHERE w.status='removing' OR (w.status='archived' AND json_type(w.meta_json,'$.removal')='object')`,
    )) {
      let release: (() => void) | undefined
      try {
        release = acquireWorktreeLease(this.db, row.id, 'operationOwner')
        const env = await this.resolveEnv(row.sid ?? row.id, {
          environment: row.environment,
          cwd: row.repo_root,
        })
        if (row.status === 'removing')
          await this.lifecycle.archive(
            env,
            row.id,
            false,
            () => {
              if (row.sid) this.store.setArchived(row.sid, true)
            },
            (e) => this.controls.error(String(e)),
          )
        await this.lifecycle.finish(env, row.id)
      } catch (error) {
        this.controls.error(`Worktree recovery ${row.id}: ${error}`)
      } finally {
        release?.()
      }
    }
  }
  drain() {
    this.manager.watches.close()
    return this.lifecycle.drain()
  }

  groupDataDir(projectId?: string | null) {
    return projectId
      ? (this.db.get<{ data_dir: string | null }>(
          `SELECT data_dir FROM projects p WHERE id=? AND EXISTS (SELECT 1 FROM channel_bindings WHERE project_id=p.id AND kind='group' AND channel='lark')`,
          projectId,
        )?.data_dir ?? undefined)
      : undefined
  }

  async firstPrompt<T extends { inserted: boolean }>(
    id: string,
    submit: () => T,
    invalidate: () => void,
  ) {
    const session = this.store.get(id)
    if (
      !session ||
      session.projectId ||
      !session.location ||
      session.kind === 'hub'
    )
      throw Error('A standalone workspace session is required')
    if (session.worktreeId) return submit()
    requireBlankSession(this.db, session)
    this.assertIdle(id)
    return this.allocate(
      {
        id,
        location: session.location,
        driver: session.driver,
        name: session.name,
        worktree: true,
      },
      (prepared, tree) =>
        this.db.transaction(() => {
          const current = requireBlankSession(this.db, this.store.get(id))
          if (
            !tree ||
            current.worktreeId ||
            current.projectId ||
            current.driver !== session.driver ||
            !current.location ||
            current.location.cwd !== session.location?.cwd ||
            current.location?.environment !== session.location?.environment
          )
            throw Error('Session workspace changed before first send')
          this.assertIdle(id)
          this.db.run(
            'UPDATE sessions SET worktree_id=?,location_json=?,updated_at=? WHERE id=?',
            tree,
            JSON.stringify(prepared.location),
            new Date().toISOString(),
            id,
          )
          this.db.run(
            "UPDATE worktrees SET meta_json=json_set(coalesce(meta_json,'{}'),'$.workspaceCwd',?) WHERE id=?",
            current.location.cwd,
            tree,
          )
          this.db.afterCommit(invalidate)
          const result = submit()
          if (!result.inserted)
            throw Error('First prompt was already submitted')
          return result
        }),
      true,
    )
  }

  readonly create: CreateChildSession = (input, publish) =>
    this.allocate(input, publish, false)

  private async allocate<T>(
    input: CreateSessionInput,
    publish: (prepared: CreateSessionInput, worktreeId?: string) => T,
    attachExisting: boolean,
  ) {
    if (input.worktree !== undefined && typeof input.worktree !== 'boolean')
      throw Error('worktree must be a boolean')
    const { driver } = this.store.defaults(input)
    input = { ...input, driver }
    if (
      input.kind === 'hub' ||
      input.worktree === false ||
      !(
        input.worktree === true ||
        (input.projectId && (input.kind === 'work' || input.kind === 'topic'))
      )
    )
      return publish(input)
    const id = input.id ?? randomUUID()
    assertSafePathSegment(id, 'sessionId')
    if (!attachExisting && this.store.get(id))
      throw Error(`Session ${id} already exists`)
    const location =
      input.location ??
      (input.projectId ? projectWorkspace(this.db, input.projectId) : undefined)
    if (!location) {
      if (input.worktree)
        throw Error('A workspace location is required for a worktree')
      return publish(input)
    }
    externalDriverLocation(this.db, driver, input.projectId, location)
    const env = await this.resolveEnv(id, location)
    if (!(await inRepository(env))) {
      if (input.worktree)
        throw Error('A Git checkout is required for a worktree')
      return publish(input)
    }
    const allocation = await this.manager.create({
      env,
      environment: location.environment,
      title: input.name ?? input.kind ?? 'work',
      projectId: input.projectId ?? undefined,
      groupDataDir: this.groupDataDir(input.projectId),
    })
    try {
      const result = publish(
        { ...input, id, location: { ...location, cwd: allocation.path } },
        allocation.id,
      )
      if (allocation.notice) this.controls.notify(id, allocation.notice, 'info')
      return result
    } catch (error) {
      // Publication can race a duplicate session ID or a disappearing project. Retire only a clean, unattached allocation.
      if (
        !this.db.get(
          'SELECT 1 FROM sessions WHERE worktree_id=?',
          allocation.id,
        )
      ) {
        try {
          await this.lifecycle.archive(
            env,
            allocation.id,
            false,
            () => {},
            (cause) => this.controls.error(String(cause)),
          )
          await this.lifecycle.finish(env, allocation.id)
        } catch (cause) {
          this.controls.error(
            `Retained unpublished worktree ${allocation.path}: ${cause}`,
          )
        }
      }
      throw error
    }
  }
}
