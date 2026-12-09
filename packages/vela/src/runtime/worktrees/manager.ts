import { randomBytes, randomUUID } from 'node:crypto'
import { basename, join, posix } from 'node:path'
import type { VelaDatabase } from '../../db/index.ts'
import type { ExecutionEnv } from '../../shared/execution.ts'
import {
  BaseResolver,
  git,
  localBranchExists,
  mainCheckout,
} from './git-ops.ts'

interface CreateOptions {
  env: ExecutionEnv
  environment: string
  projectId?: string
  title: string
  branch?: string
  baseRef?: string
  worktreeBasePath?: string
  groupDataDir?: string
}

/** Internal allocation seam. Session provisioning and lifecycle RPCs attach in later slices. */
export class WorktreeManager {
  private readonly bases = new BaseResolver()
  private readonly writers = new Map<string, Promise<void>>()

  constructor(
    private readonly db: VelaDatabase,
    private readonly suffix = () => randomBytes(3).toString('hex'),
  ) {}

  async create(options: CreateOptions) {
    const { env, environment } = options
    const repoRoot = await mainCheckout(env)
    const local = environment === 'local'
    let parent: string
    if (local) {
      parent = options.groupDataDir
        ? join(options.groupDataDir, 'worktrees')
        : join(
            options.worktreeBasePath ?? '~/vela/worktrees',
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
    const existing =
      requested !== undefined &&
      (await localBranchExists(env, repoRoot, requested))
    const baseRef = options.baseRef ?? 'origin/main'
    const base = existing
      ? { baseRef, commit: undefined, notice: undefined }
      : await this.bases.resolve(env, environment, repoRoot, baseRef)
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
    try {
      return await next
    } finally {
      if (this.writers.get(key) === settled) this.writers.delete(key)
    }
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
          Number(requested !== undefined),
          base.baseRef,
          Number(base.commit === undefined),
          now,
          now,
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
        return { id, path, branch, baseRef: base.baseRef, notice: base.notice }
      } catch (cause) {
        if (added)
          throw Error(
            `Worktree ${id} was created at ${path} but configuration failed. Inspect the retained checkout before retrying.`,
            { cause },
          )
        const leftover = await env.fileInfo(path)
        if (leftover.ok || leftover.error.code !== 'not_found')
          throw Error(
            `Worktree allocation at ${path} could not be confirmed. Inspect the retained path and record ${id}.`,
            { cause },
          )
        this.db.run('DELETE FROM worktrees WHERE id=?', id)
        throw cause
      }
    }
    throw Error(`Cannot allocate a fresh worktree path under ${parent}`)
  }
}
