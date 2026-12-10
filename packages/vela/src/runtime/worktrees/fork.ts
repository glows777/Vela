import { createHash } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import type { VelaDatabase } from '../../db/index.ts'
import type { ForkCheckout } from '../../shared/branching.ts'
import type { ExecutionEnv, ExecutionLocation } from '../../shared/execution.ts'
import type { CreateSessionInput, SessionRecord } from '../domain.ts'
import { assertSafePathSegment, isOwnerLive } from '../driver.ts'
import { git, runGit } from './git-ops.ts'
import { checkoutAdmin } from './identity.ts'
import { acquireWorktreeLease } from './lease.ts'
import type { WorktreeManager } from './manager.ts'

interface ForkDestination {
  location?: ExecutionLocation
  resolveEnv(): Promise<ExecutionEnv>
  sourceEnv(location: ExecutionLocation): Promise<ExecutionEnv>
  publish(input: CreateSessionInput): SessionRecord
  revalidate(): Promise<void>
  onFailure(clean: () => Promise<void>): void
}

export class ForkWorkspaces {
  private readonly reserved = new Set<string>()
  constructor(
    private readonly db: VelaDatabase,
    private readonly manager: WorktreeManager,
    private readonly session: (id: string) => SessionRecord | undefined,
    private readonly create: (
      input: CreateSessionInput,
      tree?: string,
    ) => SessionRecord,
    private readonly env: (
      id: string,
      location: ExecutionLocation,
    ) => Promise<ExecutionEnv>,
    private readonly groupDir: (
      projectId?: string | null,
    ) => string | undefined,
  ) {}

  async preview(id: string): Promise<ForkCheckout | null> {
    const record = this.session(id)
    if (!record) throw Error(`Unknown session ${id}`)
    if (!record.worktreeId) return null
    const row = this.manager.lifecycle.row(record.worktreeId)
    if (row.status !== 'active')
      throw Error('The source worktree is unavailable')
    const env = await this.env(id, {
      cwd: row.path,
      environment: row.environment,
    })
    const status = await this.manager.preview(row.id, env, row.environment)
    const head = await git(
      env,
      row.path,
      'rev-parse',
      '--verify',
      'HEAD^{commit}',
    )
    const porcelain = await git(
      env,
      row.path,
      '--no-optional-locks',
      'status',
      '--porcelain=v1',
      '-z',
      '--untracked-files=all',
    )
    return {
      worktreeId: row.id,
      head,
      changedPaths: [
        ...new Set([...status.changedPaths, ...status.atRiskLocalFiles]),
      ].sort(),
      statusKey: createHash('sha256').update(porcelain).digest('hex'),
    }
  }

  async run<T extends { cancelled: boolean }>(
    sourceId: string,
    childId: string,
    expected: ForkCheckout | null | undefined,
    operation: (target: ForkDestination) => Promise<T>,
  ) {
    assertSafePathSegment(childId, 'sessionId')
    if (this.session(childId) || this.reserved.has(childId))
      throw Error(`Session ${childId} already has saved history`)
    const source = this.session(sourceId)
    if (!source || source.archived)
      throw Error('The source session is unavailable')
    const tree = source.worktreeId
    const release = tree
      ? acquireWorktreeLease(this.db, tree, 'operationOwner')
      : undefined
    this.reserved.add(childId)
    let allocation: { id: string; path: string; head: string } | undefined
    let releaseChild: (() => void) | undefined
    const cleanup: (() => Promise<void>)[] = []
    let env: ExecutionEnv | undefined
    let result: T | undefined
    let failure: { cause: unknown } | undefined
    const verifyAllocation = async () => {
      if (!allocation || !env) return
      const row = this.manager.lifecycle.row(allocation.id)
      await checkoutAdmin(env, row.environment, row.repo_root, row.path)
      if (
        row.status !== 'active' ||
        (await git(env, row.path, 'symbolic-ref', 'HEAD')) !==
          `refs/heads/${row.branch}` ||
        (await git(env, row.path, 'rev-parse', 'HEAD')) !== allocation.head
      )
        throw Error(
          `The child checkout at ${row.path} changed ownership or HEAD.`,
        )
    }
    try {
      if (
        tree &&
        isOwnerLive(
          this.db.get<{ owner: string | null }>(
            "SELECT json_extract(meta_json,'$.shellOwner') AS owner FROM worktrees WHERE id=?",
            tree,
          )?.owner ?? null,
        )
      )
        throw Error('The source worktree has an active shell')
      const preview = await this.preview(sourceId)
      if (expected !== undefined && !isDeepStrictEqual(expected, preview))
        throw Error('The source worktree changed. Review it and confirm again.')
      let location = source.location ?? undefined
      if (preview) {
        const row = this.manager.lifecycle.row(preview.worktreeId)
        env = await this.env(sourceId, {
          environment: row.environment,
          cwd: row.path,
        })
        const created = await this.manager.create({
          env,
          environment: row.environment,
          projectId: source.projectId ?? undefined,
          title: source.name || 'fork',
          groupDataDir: this.groupDir(source.projectId),
          forkBase: { baseRef: row.base_ref, commit: preview.head },
        })
        allocation = { ...created, head: preview.head }
        releaseChild = acquireWorktreeLease(
          this.db,
          created.id,
          'operationOwner',
        )
        // Keep standalone children grouped under the original pinned workspace.
        this.db.run(
          `UPDATE worktrees SET meta_json=json_patch(coalesce(meta_json,'{}'),json_object('workspaceCwd', (SELECT json_extract(meta_json,'$.workspaceCwd') FROM worktrees WHERE id=?))) WHERE id=?`,
          row.id,
          created.id,
        )
        location = { environment: row.environment, cwd: allocation.path }
      }
      const validateSource = () => {
        const now = this.session(sourceId)
        if (
          !now ||
          now.archived ||
          now.worktreeId !== tree ||
          now.driver !== source.driver ||
          now.externalSessionId !== source.externalSessionId ||
          now.leafMessageId !== source.leafMessageId ||
          !isDeepStrictEqual(now.location, source.location)
        )
          throw Error('The source session changed during the fork.')
      }
      const revalidate = async () => {
        validateSource()
        await verifyAllocation()
        if (
          preview &&
          !isDeepStrictEqual(await this.preview(sourceId), preview)
        )
          throw Error(
            'The source worktree changed. Review it and confirm again.',
          )
      }
      result = await operation({
        location,
        sourceEnv: (location) => this.env(sourceId, location),
        resolveEnv: async () => {
          if (!location)
            throw Error('The child session has no execution location')
          return this.env(childId, location)
        },
        revalidate,
        onFailure: (clean) => {
          cleanup.push(clean)
        },
        publish: (input) => {
          validateSource()
          if (this.session(childId))
            throw Error(`Session ${childId} already has saved history`)
          const child = this.create(
            {
              ...input,
              id: childId,
              location: location ?? input.location,
              parentSessionId: sourceId,
            },
            allocation?.id,
          )
          return child
        },
      })
    } catch (cause) {
      const errors: unknown[] = []
      for (const clean of cleanup.reverse()) {
        try {
          await clean()
        } catch (error) {
          errors.push(error)
        }
      }
      failure = {
        cause: errors.length
          ? Error(
              `Fork failed: ${cause}. Could not clean child resources: ${errors.join(', ')}`,
              { cause },
            )
          : cause,
      }
    } finally {
      releaseChild?.()
    }
    try {
      if (
        allocation &&
        env &&
        !this.db.get(
          'SELECT 1 FROM sessions WHERE worktree_id=?',
          allocation.id,
        )
      ) {
        try {
          await verifyAllocation()
          await this.manager.lifecycle.archive(
            env,
            allocation.id,
            false,
            () => {},
            () => {},
          )
          await this.manager.lifecycle.finish(env, allocation.id)
          const row = this.manager.lifecycle.row(allocation.id)
          const ref = `refs/heads/${row.branch}`
          const tip = await runGit(env, row.repo_root, [
            'rev-parse',
            '--verify',
            '--quiet',
            ref,
          ])
          if (tip.code === 0) {
            const checkouts = await git(
              env,
              row.repo_root,
              'worktree',
              'list',
              '--porcelain',
              '-z',
            )
            if (
              tip.stdout.trim() !== allocation.head ||
              checkouts.split('\0').includes(`branch ${ref}`)
            )
              throw Error('The unpublished branch changed ownership or HEAD')
            await git(
              env,
              row.repo_root,
              'update-ref',
              '-d',
              ref,
              allocation.head,
            )
          } else if (tip.code !== 1) throw Error(tip.stderr)
          this.db.run(
            "DELETE FROM worktrees WHERE id=? AND status='archived' AND NOT EXISTS(SELECT 1 FROM sessions WHERE worktree_id=?)",
            row.id,
            row.id,
          )
        } catch (cause) {
          throw Error(
            `Failed to clean unpublished worktree ${allocation.id} at ${allocation.path}: ${cause}. Original outcome: ${failure?.cause ?? 'cancelled'}`,
            { cause },
          )
        }
      }
      if (failure) throw failure.cause
      return result!
    } finally {
      this.reserved.delete(childId)
      release?.()
    }
  }
}
