import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { basename, join, posix } from 'node:path'
import { parseConfig, type VelaSettings } from '../../config/schema.ts'
import type { VelaDatabase } from '../../db/index.ts'
import { savedTrust } from '../../db/trust.ts'
import {
  type ExecutionEnv,
  hydrateWorktree,
  type InternalExecutionEnv,
} from '../../shared/execution.ts'
import {
  BaseResolver,
  defaultBaseRef,
  git,
  localBranchExists,
  mainCheckout,
  runGit,
} from './git-ops.ts'
import { hydrateCheckout } from './hydrate.ts'
import { checkoutAdmin } from './identity.ts'
import { WorktreeLifecycle } from './lifecycle.ts'
import { changedPaths } from './preflight.ts'
import { privateChanges } from './private-changes.ts'
import type { WorktreeStatus } from './types.ts'
import { WorktreeWatches } from './watch.ts'

interface CreateOptions {
  forkBase?: { baseRef: string; commit: string }
  standalone?: boolean
  restore?: {
    id: string
    preserve: number
    chosen: number
    linkedPr: string | null
    fresh: boolean
  }
  parent?: string
  env: ExecutionEnv
  environment: string
  projectId?: string
  title: string
  branch?: string
  baseRef?: string
  worktreeBasePath?: string
  groupDataDir?: string
}

/** Coordinates allocation, hydration and lifecycle operations for managed checkouts. */
export class WorktreeManager {
  readonly watches = new WorktreeWatches()
  readonly lifecycle: WorktreeLifecycle
  private readonly bases = new BaseResolver()
  private readonly writers = new Map<string, Promise<void>>()

  constructor(
    private readonly db: VelaDatabase,
    private readonly suffix = () => randomBytes(3).toString('hex'),
    private readonly owner?: {
      settings?: () => VelaSettings
      trustScope: string
    },
  ) {
    this.lifecycle = new WorktreeLifecycle(db)
  }

  async status(id: string, env: ExecutionEnv, environment: string) {
    const row = this.db.get<{
      path: string
      repo_root: string
      meta_json: string | null
    }>(
      "SELECT path,repo_root,meta_json FROM worktrees WHERE id=? AND environment=? AND status='active'",
      id,
      environment,
    )
    if (!row) throw Error(`No active worktree ${id} in ${environment}`)
    await checkoutAdmin(env, environment, row.repo_root, row.path)
    return changedPaths(
      env,
      environment,
      row.path,
      row.meta_json ? (JSON.parse(row.meta_json).registeredLinks ?? []) : [],
    )
  }

  async preview(
    id: string,
    env: ExecutionEnv,
    environment: string,
  ): Promise<WorktreeStatus> {
    const row = this.lifecycle.row(id)
    const dirty = await this.status(id, env, environment)
    const roots = JSON.parse(row.meta_json ?? '{}').privateRoots ?? []
    const atRiskLocalFiles = await privateChanges(
      env,
      row.repo_root,
      row.path,
      roots,
    )
    // Read local ancestry only. W1 does fresh remote/squash verification before branch removal.
    const merge = await runGit(env, row.path, [
      'merge-base',
      '--is-ancestor',
      'HEAD',
      row.base_ref,
    ])
    const mergeState =
      merge.code === 0 ? 'merged' : merge.code === 1 ? 'unmerged' : 'unknown'
    return { changedPaths: dirty, atRiskLocalFiles, mergeState }
  }

  async create(options: CreateOptions) {
    const { env, environment } = options
    const repoRoot = await mainCheckout(env)
    const ownerSettings = this.owner?.settings?.() ?? {}
    let settings: VelaSettings = ownerSettings
    if (
      savedTrust(
        this.db,
        { environment, cwd: repoRoot },
        this.owner?.trustScope,
      ) === true
    ) {
      const config = `${repoRoot}/.vela/config.json`
      const text = await env.readTextFile(config)
      if (text.ok)
        settings = {
          ...ownerSettings,
          ...parseConfig(text.value, config, undefined, { layer: 'project' }),
        }
      else if (text.error.code !== 'not_found') throw text.error
    }
    const local = environment === 'local'
    let parent: string
    if (local && options.parent) parent = options.parent
    else if (local) {
      parent = options.groupDataDir
        ? join(options.groupDataDir, 'worktrees')
        : join(
            options.worktreeBasePath ??
              settings.worktreeBasePath ??
              '~/vela/worktrees',
            basename(repoRoot),
          )
    } else {
      const common = await git(
        env,
        repoRoot,
        'rev-parse',
        '--path-format=absolute',
        '--git-common-dir',
      )
      const canonical = await env.canonicalPath(common)
      if (!canonical.ok) throw canonical.error
      if (
        !(repoRoot === '/workspace' || repoRoot.startsWith('/workspace/')) ||
        !canonical.value.startsWith('/workspace/')
      )
        throw Error('Docker repo and Git directory must be inside /workspace')
      parent = '/workspace'
      for (const segment of ['.worktrees', posix.basename(repoRoot)]) {
        parent = posix.join(parent, segment)
        const dir = await env.createDir(parent, { recursive: true })
        if (!dir.ok) throw dir.error
        const real = await env.canonicalPath(parent)
        if (!real.ok) throw real.error
        if (real.value !== parent)
          throw Error(
            `Docker worktree directory resolves outside its expected path: ${parent}`,
          )
      }
    }
    const mkdir = await env.createDir(parent, { recursive: true })
    if (!mkdir.ok) throw mkdir.error
    const canonicalParent = await env.canonicalPath(parent)
    if (!canonicalParent.ok) throw canonicalParent.error
    const requested = options.branch
    // Cleanup may release an existing branch or delete a proven merged tip.
    if (requested !== undefined)
      await this.lifecycle.finishBranchCleanup(
        env,
        environment,
        repoRoot,
        requested,
      )
    const existing =
      requested !== undefined &&
      (await localBranchExists(env, repoRoot, requested))
    if (options.restore && existing === options.restore.fresh)
      throw Error(
        `Worktree branch ${requested} ${existing ? 'was recreated outside Vela' : 'is missing'}`,
      )
    const configuredBase = options.baseRef ?? settings.baseRef
    const base = options.forkBase
      ? { ...options.forkBase, notice: undefined }
      : existing
        ? {
            baseRef: configuredBase ?? defaultBaseRef,
            commit: undefined,
            notice: undefined,
          }
        : await this.bases.resolve(env, environment, repoRoot, configuredBase)
    // Fetches may overlap. Git mutations share the repo config and admin directory.
    const key = JSON.stringify([environment, repoRoot])
    const previous = this.writers.get(key) ?? Promise.resolve()
    const next = previous.then(() =>
      this.allocate(options, repoRoot, canonicalParent.value, base),
    )
    const settled = next.then(
      () => {},
      () => {},
    )
    this.writers.set(key, settled)
    const allocation = await next.finally(() => {
      if (this.writers.get(key) === settled) this.writers.delete(key)
    })
    try {
      const notice = await this.hydrate(options, repoRoot, allocation, settings)
      if (options.restore || options.standalone)
        this.db.run(
          "UPDATE worktrees SET meta_json=json_patch(coalesce(meta_json,'{}'),?) WHERE id=?",
          JSON.stringify(options.restore ? { ready: 1 } : { standalone: 1 }),
          allocation.id,
        )
      return {
        ...allocation,
        notice: [base.notice, notice].filter(Boolean).join(' ') || undefined,
      }
    } catch (cause) {
      this.lifecycle.retainUnpublished(allocation.id)
      throw Error(
        `Worktree ${allocation.id} at ${allocation.path} could not be hydrated: ${cause instanceof Error ? cause.message : String(cause)}. Inspect the retained checkout before retrying.`,
        { cause },
      )
    }
  }

  private async hydrate(
    { env, environment }: CreateOptions,
    repoRoot: string,
    { id, path }: { id: string; path: string },
    settings: VelaSettings,
  ) {
    const admin = await checkoutAdmin(env, environment, repoRoot, path)
    const hydrate =
      environment === 'local'
        ? hydrateCheckout
        : (env as InternalExecutionEnv)[hydrateWorktree]
    if (!hydrate)
      throw Error('Worktree hydration unavailable in this environment')
    const setup = settings.worktreeSetup
    const sha256 = setup && createHash('sha256').update(setup).digest('hex')
    const approved =
      setup &&
      settings.worktreeSetupApprovals?.some(
        (entry) =>
          entry.environment === environment &&
          entry.repoRoot === repoRoot &&
          entry.sha256 === sha256,
      )
    const meta = await hydrate(
      repoRoot,
      path,
      settings.sharedDirectories ?? [],
      approved ? { admin, script: setup } : undefined,
    )
    if (meta.privateRoots.length || meta.registeredLinks.length)
      this.db.run(
        "UPDATE worktrees SET meta_json=json_patch(coalesce(meta_json,'{}'),?) WHERE id=?",
        JSON.stringify(meta),
        id,
      )
    if (!setup) return
    if (!approved)
      return `Skipped worktree setup. Owner approval required for ${environment} ${repoRoot} SHA-256 ${sha256}.`
    // Execute the approved in-memory bytes. Reopening the staged path here would allow substitution.
    const run = await env.exec(
      ['sh', '-c', setup, `${admin}/vela/setup-runner.sh`],
      {
        cwd: path,
        timeout: 300,
        env: { VELA_ROOT_PATH: repoRoot, VELA_WORKTREE_PATH: path },
      },
    )
    if (!run.ok) throw run.error
    if (run.value.exitCode !== 0)
      throw Error(`Worktree setup exited with status ${run.value.exitCode}`)
  }

  private async allocate(
    options: CreateOptions,
    repoRoot: string,
    parent: string,
    base: { baseRef: string; commit?: string; notice?: string },
  ) {
    const { env, environment, branch: requested } = options
    const slug =
      options.title
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')
        .slice(0, 48)
        .replace(/^-+|-+$/g, '') || 'work'
    const id = randomUUID()
    for (let attempt = 0; attempt < 32; attempt++) {
      const name = `${slug}-${this.suffix()}`
      const path = (environment === 'local' ? join : posix.join)(parent, name)
      const branch = requested ?? `vela/${name}`
      const file = await env.fileInfo(path)
      if (file.ok) continue
      if (file.error.code !== 'not_found') throw file.error
      const now = new Date().toISOString()
      const reserved = this.db.transaction(() => {
        if (
          this.db.get(
            'SELECT 1 FROM worktrees WHERE environment=? AND path=?',
            environment,
            path,
          )
        )
          return false
        if (
          this.db.get(
            "SELECT 1 FROM worktrees WHERE environment=? AND repo_root=? AND branch=? AND status='active'",
            environment,
            repoRoot,
            branch,
          )
        )
          throw Error(`Branch ${branch} already has an active worktree`)
        this.db.run(
          `INSERT INTO worktrees (id,project_id,repo_root,environment,path,branch,branch_user_chosen,base_ref,status,preserve_branch_on_delete,created_at,updated_at)
          VALUES (?,?,?,?,?,?,?,?,'active',?,?,?)`,
          id,
          options.projectId ?? null,
          repoRoot,
          environment,
          path,
          branch,
          options.restore?.chosen ?? Number(requested !== undefined),
          base.baseRef,
          options.restore?.preserve ?? Number(base.commit === undefined),
          now,
          now,
        )
        if (options.restore)
          this.db.run(
            'UPDATE worktrees SET meta_json=?,linked_pr_url=? WHERE id=?',
            JSON.stringify({ restoredFrom: options.restore.id }),
            options.restore.linkedPr,
            id,
          )
        return true
      })
      if (!reserved) continue
      let added = false
      try {
        if (base.commit === undefined) {
          if (!(await localBranchExists(env, repoRoot, branch)))
            throw Error(`Existing branch ${branch} no longer exists`)
          await git(
            env,
            repoRoot,
            'worktree',
            'add',
            '--no-guess-remote',
            '--',
            path,
            branch,
          )
        } else {
          await git(
            env,
            repoRoot,
            'worktree',
            'add',
            '--no-track',
            '-b',
            branch,
            '--',
            path,
            base.commit,
          )
        }
        added = true
        if (base.commit !== undefined) {
          await git(
            env,
            repoRoot,
            'config',
            '--local',
            `branch.${branch}.base`,
            base.baseRef,
          )
          await git(
            env,
            repoRoot,
            'config',
            '--local',
            'push.autoSetupRemote',
            'true',
          )
        }
        const head = base.commit ?? (await git(env, path, 'rev-parse', 'HEAD'))
        return { id, path, branch, baseRef: base.baseRef, head }
      } catch (error) {
        const cause =
          !added &&
          error instanceof Error &&
          error.message.includes('.vela-trash-')
            ? Error(
                `Git could not check out branch ${branch}. Inspect the repository's registered worktrees before retrying.`,
              )
            : error
        if (added) {
          this.lifecycle.retainUnpublished(id)
          throw Error(
            `Worktree ${id} was created at ${path} but provisioning failed: ${cause instanceof Error ? cause.message : String(cause)}. Inspect the retained checkout before retrying.`,
            { cause },
          )
        }
        const leftover = await env.fileInfo(path)
        if (leftover.ok || leftover.error.code !== 'not_found') {
          this.lifecycle.retainUnpublished(id)
          throw Error(
            `Worktree allocation at ${path} could not be confirmed. Inspect the retained path and record ${id}.`,
            { cause },
          )
        }
        this.db.run('DELETE FROM worktrees WHERE id=?', id)
        throw cause
      }
    }
    throw Error(`Cannot allocate a fresh worktree path under ${parent}`)
  }
}
