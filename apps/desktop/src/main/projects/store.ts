/**
 * Atomic filesystem CRUD store for Vela Projects v2 (`~/.vela/projects/<slug>/`).
 *
 * Zero SQLite schema changes: all state lives in human-readable private (`0600`/`0700`)
 * JSON and Markdown files mutated under cross-process lockfiles + atomic renames.
 */

import { randomUUID } from 'node:crypto'
import { lstat, readdir, rm } from 'node:fs/promises'
import { join } from 'node:path'
import {
  DEFAULT_WORKTREE_SETUP_SCRIPT,
  type LibraryManifest,
  type P2PGrant,
  type P2PGrantTable,
  type ProjectEngineDefaults,
  type ProjectRecord,
  type ProjectRepo,
  type ProjectRoutine,
  type ProjectThreadRef,
} from '../../shared/projects.ts'
import {
  ensurePrivateDir,
  PRIVATE_DIR_MODE,
  PRIVATE_FILE_MODE,
  readFileNoFollow,
  readJsonStrict,
  withFileLock,
  writeFileAtomic,
  writeJsonAtomic,
} from './atomic-fs.ts'
import {
  assertContainedPath,
  assertValidProjectSlug,
  type ProjectLayout,
  type ProjectPathsOptions,
  resolveProjectLayout,
  resolveProjectsRootLayout,
  slugifyProjectName,
  type VelaProjectsRootLayout,
} from './paths.ts'
import {
  assertGoalWithinLimit,
  assertInstructionsWithinLimit,
  assertNonEmptyString,
  canonicalP2PKey,
  validateEngineDefaults,
  validateP2PGrantTable,
  validateProjectRecord,
  validateRepos,
  validateRoutine,
  validateRoutinesList,
  validateThreadRef,
  validateThreadsList,
} from './store-schemas.ts'

export { canonicalP2PKey }

const MAX_JSON_BYTES = 4 * 1024 * 1024
const MAX_MARKDOWN_READ_BYTES = 2 * 1024 * 1024

export const DEFAULT_PROJECT_ENGINE_DEFAULTS: ProjectEngineDefaults = {
  coordinator: { engine: 'claude' },
  defaultThread: { engine: 'claude' },
}

export type CreateProjectInput = {
  name: string
  slug?: string
  goal?: string
  repos?: ProjectRepo[]
  engineDefaults?: Partial<ProjectEngineDefaults>
  useAccountMemory?: boolean
  p2pEnabled?: boolean
  autoSleepIdleThreads?: boolean
  worktreeSetupScript?: string
  pinned?: boolean
}

export type UpdateProjectInput = {
  name?: string
  goal?: string
  repos?: ProjectRepo[]
  engineDefaults?: Partial<ProjectEngineDefaults>
  useAccountMemory?: boolean
  p2pEnabled?: boolean
  autoSleepIdleThreads?: boolean
  worktreeSetupScript?: string
  pinned?: boolean
  archived?: boolean
  mainTerminalAddress?: string | null
}

function createEmptyP2PGrantTable(now = Date.now()): P2PGrantTable {
  return { schemaVersion: 1, updatedAt: now, grants: {} }
}

function createEmptyLibraryManifest(now = Date.now()): LibraryManifest {
  return { schemaVersion: 1, updatedAt: now, linkedFolders: [], artifacts: {} }
}

/**
 * Atomic filesystem store managing `~/.vela/projects/<slug>/` and `p2p-grants.json`.
 */
export class ProjectStore {
  readonly root: VelaProjectsRootLayout

  constructor(options: ProjectPathsOptions = {}) {
    this.root = resolveProjectsRootLayout(options)
  }

  layoutFor(slug: string): ProjectLayout {
    return resolveProjectLayout(this.root, slug)
  }

  private get projectsLockFile(): string {
    return assertContainedPath(
      this.root.projectsRoot,
      join(this.root.projectsRoot, '.projects.lock'),
    )
  }

  private get p2pLockFile(): string {
    return assertContainedPath(
      this.root.projectsRoot,
      join(this.root.projectsRoot, '.p2p-grants.lock'),
    )
  }

  private async withProjectLock<T>(
    slug: string,
    fn: (layout: ProjectLayout, current: ProjectRecord) => Promise<T>,
  ): Promise<T> {
    // Pre-check before locking so missing slugs never touch disk or create projectsRoot.
    const { layout } = await this.requireProject(slug)
    return await withFileLock(
      layout.projectLockFile,
      async () => {
        // Re-verify project.json inside the lock so a concurrent deleteProject cannot leave orphan files.
        const current = await readJsonStrict(
          layout.projectFile,
          validateProjectRecord,
          { rootBoundary: layout.projectDir, maxBytes: MAX_JSON_BYTES },
        )
        if (!current) {
          throw new Error(`Project "${layout.slug}" does not exist.`)
        }
        return await fn(layout, current)
      },
      { rootBoundary: this.root.projectsRoot },
    )
  }

  private async pathExistsNoFollow(targetPath: string): Promise<boolean> {
    const stat = await lstat(targetPath).catch((error: unknown) => {
      if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return null
      throw error
    })
    return stat !== null
  }

  private async requireProject(
    slug: string,
  ): Promise<{ layout: ProjectLayout; record: ProjectRecord }> {
    const layout = this.layoutFor(slug)
    const record = await readJsonStrict(
      layout.projectFile,
      validateProjectRecord,
      { rootBoundary: layout.projectDir, maxBytes: MAX_JSON_BYTES },
    )
    if (!record) {
      throw new Error(`Project "${layout.slug}" does not exist.`)
    }
    return { layout, record }
  }

  async createProject(input: CreateProjectInput): Promise<ProjectRecord> {
    const name = assertNonEmptyString(input.name, 'project name')
    const goal = assertGoalWithinLimit(input.goal ?? '')
    const repos = validateRepos(input.repos ?? [])
    const engineDefaults = validateEngineDefaults({
      coordinator:
        input.engineDefaults?.coordinator ??
        DEFAULT_PROJECT_ENGINE_DEFAULTS.coordinator,
      defaultThread:
        input.engineDefaults?.defaultThread ??
        DEFAULT_PROJECT_ENGINE_DEFAULTS.defaultThread,
    })
    const worktreeSetupScript =
      input.worktreeSetupScript ?? DEFAULT_WORKTREE_SETUP_SCRIPT
    if (worktreeSetupScript.includes('\0')) {
      throw new Error('Invalid worktreeSetupScript: NUL bytes are not allowed.')
    }

    await ensurePrivateDir(this.root.agentDir, { mode: PRIVATE_DIR_MODE })
    await ensurePrivateDir(this.root.projectsRoot, {
      rootBoundary: this.root.agentDir,
      mode: PRIVATE_DIR_MODE,
    })

    return await withFileLock(
      this.projectsLockFile,
      async () => {
        let slug: string
        if (input.slug !== undefined) {
          slug = assertValidProjectSlug(input.slug)
          if (await this.pathExistsNoFollow(this.layoutFor(slug).projectDir)) {
            throw new Error(`Project "${slug}" already exists.`)
          }
        } else {
          const base = slugifyProjectName(name)
          slug = base
          let suffix = 2
          while (
            await this.pathExistsNoFollow(this.layoutFor(slug).projectDir)
          ) {
            const tail = `-${suffix++}`
            const head =
              base.slice(0, 64 - tail.length).replace(/-+$/g, '') || 'project'
            slug = assertValidProjectSlug(`${head}${tail}`)
          }
        }

        const layout = this.layoutFor(slug)
        const now = Date.now()
        const record: ProjectRecord = {
          schemaVersion: 1,
          id: `proj_${randomUUID().replaceAll('-', '').slice(0, 12)}`,
          slug,
          name,
          goal,
          repos,
          engineDefaults,
          useAccountMemory: input.useAccountMemory ?? true,
          p2pEnabled: input.p2pEnabled ?? true,
          autoSleepIdleThreads: input.autoSleepIdleThreads ?? true,
          worktreeSetupScript,
          pinned: input.pinned ?? false,
          archived: false,
          mainTerminalAddress: null,
          createdAt: now,
          updatedAt: now,
        }

        await ensurePrivateDir(layout.projectDir, {
          rootBoundary: this.root.projectsRoot,
          mode: PRIVATE_DIR_MODE,
        })
        await ensurePrivateDir(layout.memoryDir, {
          rootBoundary: layout.projectDir,
          mode: PRIVATE_DIR_MODE,
        })
        await ensurePrivateDir(layout.libraryDir, {
          rootBoundary: layout.projectDir,
          mode: PRIVATE_DIR_MODE,
        })
        await ensurePrivateDir(layout.artifactsDir, {
          rootBoundary: layout.libraryDir,
          mode: PRIVATE_DIR_MODE,
        })

        await writeFileAtomic(layout.instructionsFile, '', {
          rootBoundary: layout.projectDir,
          mode: PRIVATE_FILE_MODE,
        })
        await writeFileAtomic(layout.activeWorkFile, '', {
          rootBoundary: layout.projectDir,
          mode: PRIVATE_FILE_MODE,
        })
        await writeJsonAtomic(layout.threadsFile, [], {
          rootBoundary: layout.projectDir,
          mode: PRIVATE_FILE_MODE,
        })
        await writeJsonAtomic(layout.routinesFile, [], {
          rootBoundary: layout.projectDir,
          mode: PRIVATE_FILE_MODE,
        })
        await writeFileAtomic(layout.memoryIndexFile, '# Memory Index\n', {
          rootBoundary: layout.memoryDir,
          mode: PRIVATE_FILE_MODE,
        })
        await writeJsonAtomic(
          layout.libraryManifestFile,
          createEmptyLibraryManifest(now),
          { rootBoundary: layout.libraryDir, mode: PRIVATE_FILE_MODE },
        )
        await writeJsonAtomic(layout.projectFile, record, {
          rootBoundary: layout.projectDir,
          mode: PRIVATE_FILE_MODE,
        })
        return record
      },
      { rootBoundary: this.root.projectsRoot },
    )
  }

  async getProject(slug: string): Promise<ProjectRecord | null> {
    const layout = this.layoutFor(slug)
    return await readJsonStrict(layout.projectFile, validateProjectRecord, {
      rootBoundary: layout.projectDir,
      maxBytes: MAX_JSON_BYTES,
    })
  }

  async listProjects(options?: {
    includeArchived?: boolean
  }): Promise<ProjectRecord[]> {
    const includeArchived = options?.includeArchived ?? false
    const dirEntries = await readdir(this.root.projectsRoot, {
      withFileTypes: true,
    }).catch((error: unknown) => {
      if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return null
      throw error
    })
    if (!dirEntries) return []

    const records: ProjectRecord[] = []
    for (const entry of dirEntries) {
      if (entry.name.startsWith('.')) continue
      if (entry.isSymbolicLink()) {
        throw new Error(
          `Refusing symbolic link inside projects directory: ${join(this.root.projectsRoot, entry.name)}`,
        )
      }
      if (!entry.isDirectory()) continue
      let layout: ProjectLayout
      try {
        layout = this.layoutFor(entry.name)
      } catch {
        continue
      }
      const record = await readJsonStrict(
        layout.projectFile,
        validateProjectRecord,
        { rootBoundary: layout.projectDir, maxBytes: MAX_JSON_BYTES },
      )
      if (!record) continue
      if (record.slug !== layout.slug) {
        throw new Error(
          `Project slug mismatch in ${layout.projectFile}: directory is "${layout.slug}" but record slug is "${record.slug}".`,
        )
      }
      if (!includeArchived && record.archived) continue
      records.push(record)
    }

    return records.sort((a, b) => {
      if (a.pinned !== b.pinned) return a.pinned ? -1 : 1
      if (a.updatedAt !== b.updatedAt) return b.updatedAt - a.updatedAt
      return a.slug.localeCompare(b.slug)
    })
  }

  async updateProject(
    slug: string,
    patch: UpdateProjectInput,
  ): Promise<ProjectRecord> {
    let revokeGrants = false
    const updated = await this.withProjectLock(
      slug,
      async (layout, current) => {
        const nextName =
          patch.name !== undefined
            ? assertNonEmptyString(patch.name, 'project name')
            : current.name
        const nextGoal =
          patch.goal !== undefined
            ? assertGoalWithinLimit(patch.goal)
            : current.goal
        const nextRepos =
          patch.repos !== undefined ? validateRepos(patch.repos) : current.repos
        const nextEngineDefaults = patch.engineDefaults
          ? validateEngineDefaults({
              coordinator:
                patch.engineDefaults.coordinator ??
                current.engineDefaults.coordinator,
              defaultThread:
                patch.engineDefaults.defaultThread ??
                current.engineDefaults.defaultThread,
            })
          : current.engineDefaults
        const nextSetupScript =
          patch.worktreeSetupScript ?? current.worktreeSetupScript
        if (nextSetupScript.includes('\0')) {
          throw new Error(
            'Invalid worktreeSetupScript: NUL bytes are not allowed.',
          )
        }
        if (patch.p2pEnabled === false) revokeGrants = true
        const next: ProjectRecord = {
          ...current,
          name: nextName,
          goal: nextGoal,
          repos: nextRepos,
          engineDefaults: nextEngineDefaults,
          useAccountMemory: patch.useAccountMemory ?? current.useAccountMemory,
          p2pEnabled: patch.p2pEnabled ?? current.p2pEnabled,
          autoSleepIdleThreads:
            patch.autoSleepIdleThreads ?? current.autoSleepIdleThreads,
          worktreeSetupScript: nextSetupScript,
          pinned: patch.pinned ?? current.pinned,
          archived: patch.archived ?? current.archived,
          mainTerminalAddress:
            patch.mainTerminalAddress !== undefined
              ? patch.mainTerminalAddress
              : current.mainTerminalAddress,
          updatedAt: Math.max(Date.now(), current.updatedAt + 1),
        }
        await writeJsonAtomic(layout.projectFile, next, {
          rootBoundary: layout.projectDir,
          mode: PRIVATE_FILE_MODE,
        })
        return next
      },
    )

    if (revokeGrants) {
      await this.revokeAllP2PGrantsFor(updated.slug)
    }
    return updated
  }

  async archiveProject(slug: string): Promise<ProjectRecord> {
    return await this.updateProject(slug, { archived: true })
  }

  async unarchiveProject(slug: string): Promise<ProjectRecord> {
    return await this.updateProject(slug, { archived: false })
  }

  async deleteProject(slug: string): Promise<boolean> {
    const layout = this.layoutFor(slug)
    if (!(await this.pathExistsNoFollow(layout.projectDir))) {
      return false
    }
    // Acquire locks in strict DAG order (.projects -> .project-<slug> -> .memory-<slug> -> .library-<slug>)
    // so pending store, memory, or library mutations finish before removal and never resurrect the dir.
    const existed = await withFileLock(
      this.projectsLockFile,
      () =>
        withFileLock(
          layout.projectLockFile,
          () =>
            withFileLock(
              layout.memoryLockFile,
              () =>
                withFileLock(
                  layout.libraryLockFile,
                  async () => {
                    const info = await lstat(layout.projectDir).catch(
                      (error: unknown) => {
                        if (
                          (error as NodeJS.ErrnoException)?.code === 'ENOENT'
                        ) {
                          return null
                        }
                        throw error
                      },
                    )
                    if (!info) return false
                    if (info.isSymbolicLink() || !info.isDirectory()) {
                      throw new Error(
                        `Refusing to delete non-directory project path ${layout.projectDir}.`,
                      )
                    }
                    assertContainedPath(
                      this.root.projectsRoot,
                      layout.projectDir,
                    )
                    await rm(layout.projectDir, {
                      recursive: true,
                      force: false,
                    })
                    return true
                  },
                  { rootBoundary: this.root.projectsRoot },
                ),
              { rootBoundary: this.root.projectsRoot },
            ),
          { rootBoundary: this.root.projectsRoot },
        ),
      { rootBoundary: this.root.projectsRoot },
    )
    if (existed) {
      await this.revokeAllP2PGrantsFor(layout.slug)
    }
    return existed
  }

  async readInstructions(slug: string): Promise<string> {
    const { layout } = await this.requireProject(slug)
    return (
      (await readFileNoFollow(layout.instructionsFile, {
        rootBoundary: layout.projectDir,
        maxBytes: MAX_MARKDOWN_READ_BYTES,
      })) ?? ''
    )
  }

  async writeInstructions(slug: string, content: string): Promise<void> {
    const validated = assertInstructionsWithinLimit(content)
    await this.withProjectLock(slug, (layout) =>
      writeFileAtomic(layout.instructionsFile, validated, {
        rootBoundary: layout.projectDir,
        mode: PRIVATE_FILE_MODE,
      }),
    )
  }

  async readActiveWork(slug: string): Promise<string> {
    const { layout } = await this.requireProject(slug)
    return (
      (await readFileNoFollow(layout.activeWorkFile, {
        rootBoundary: layout.projectDir,
        maxBytes: MAX_MARKDOWN_READ_BYTES,
      })) ?? ''
    )
  }

  async writeActiveWork(slug: string, content: string): Promise<void> {
    if (content.includes('\0')) {
      throw new Error('Invalid active-work content: NUL bytes are not allowed.')
    }
    await this.withProjectLock(slug, (layout) =>
      writeFileAtomic(layout.activeWorkFile, content, {
        rootBoundary: layout.projectDir,
        mode: PRIVATE_FILE_MODE,
      }),
    )
  }

  private async mutateCollection<T extends { id: string }, R>(
    slug: string,
    selectFile: (layout: ProjectLayout) => string,
    validateList: (raw: unknown, filePath: string) => T[],
    mutate: (existing: T[], filePath: string) => { next?: T[]; result: R },
  ): Promise<R> {
    return await this.withProjectLock(slug, async (layout) => {
      const filePath = selectFile(layout)
      const existing =
        (await readJsonStrict(filePath, validateList, {
          rootBoundary: layout.projectDir,
          maxBytes: MAX_JSON_BYTES,
        })) ?? []
      const { next, result } = mutate(existing, filePath)
      if (next !== undefined) {
        await writeJsonAtomic(filePath, next, {
          rootBoundary: layout.projectDir,
          mode: PRIVATE_FILE_MODE,
        })
      }
      return result
    })
  }

  async listThreads(slug: string): Promise<ProjectThreadRef[]> {
    const { layout } = await this.requireProject(slug)
    return (
      (await readJsonStrict(layout.threadsFile, validateThreadsList, {
        rootBoundary: layout.projectDir,
        maxBytes: MAX_JSON_BYTES,
      })) ?? []
    )
  }

  async upsertThread(
    slug: string,
    thread: ProjectThreadRef,
  ): Promise<ProjectThreadRef[]> {
    return await this.mutateCollection(
      slug,
      (layout) => layout.threadsFile,
      validateThreadsList,
      (existing, filePath) => {
        const validated = validateThreadRef(thread, 0, filePath)
        const next = existing.filter((entry) => entry.id !== validated.id)
        next.push(validated)
        return { next, result: next }
      },
    )
  }

  /** Atomically transforms `threads.json` under `.project-<slug>.lock` with schema validation. */
  async mutateThreads<R>(
    slug: string,
    mutate: (existing: readonly ProjectThreadRef[]) => {
      next?: ProjectThreadRef[]
      result: R
    },
  ): Promise<R> {
    return await this.mutateCollection(
      slug,
      (layout) => layout.threadsFile,
      validateThreadsList,
      (existing, filePath) => {
        const outcome = mutate(existing)
        if (outcome.next === undefined) return { result: outcome.result }
        const validated = outcome.next.map((item, idx) =>
          validateThreadRef(item, idx, filePath),
        )
        return { next: validated, result: outcome.result }
      },
    )
  }

  async removeThread(slug: string, threadId: string): Promise<boolean> {
    const safeId = assertNonEmptyString(threadId, 'threadId')
    return await this.mutateCollection(
      slug,
      (layout) => layout.threadsFile,
      validateThreadsList,
      (existing) => {
        const next = existing.filter((entry) => entry.id !== safeId)
        return next.length === existing.length
          ? { result: false }
          : { next, result: true }
      },
    )
  }

  async listRoutines(slug: string): Promise<ProjectRoutine[]> {
    const { layout } = await this.requireProject(slug)
    return (
      (await readJsonStrict(layout.routinesFile, validateRoutinesList, {
        rootBoundary: layout.projectDir,
        maxBytes: MAX_JSON_BYTES,
      })) ?? []
    )
  }

  async upsertRoutine(
    slug: string,
    routine: ProjectRoutine,
  ): Promise<ProjectRoutine[]> {
    return await this.mutateCollection(
      slug,
      (layout) => layout.routinesFile,
      validateRoutinesList,
      (existing, filePath) => {
        const validated = validateRoutine(routine, 0, filePath)
        const next = existing.filter((entry) => entry.id !== validated.id)
        next.push(validated)
        return { next, result: next }
      },
    )
  }

  async removeRoutine(slug: string, routineId: string): Promise<boolean> {
    const safeId = assertNonEmptyString(routineId, 'routineId')
    return await this.mutateCollection(
      slug,
      (layout) => layout.routinesFile,
      validateRoutinesList,
      (existing) => {
        const next = existing.filter((entry) => entry.id !== safeId)
        return next.length === existing.length
          ? { result: false }
          : { next, result: true }
      },
    )
  }

  private async readP2PTable(): Promise<P2PGrantTable> {
    const table = await readJsonStrict(
      this.root.p2pGrantsFile,
      validateP2PGrantTable,
      { rootBoundary: this.root.projectsRoot, maxBytes: MAX_JSON_BYTES },
    )
    return table ?? createEmptyP2PGrantTable()
  }

  private async mutateP2PTable<R>(
    mutate: (table: P2PGrantTable) =>
      | Promise<{
          grants?: Record<string, P2PGrant>
          result: R
        }>
      | {
          grants?: Record<string, P2PGrant>
          result: R
        },
    ensureRoot = false,
  ): Promise<R> {
    if (ensureRoot) {
      await ensurePrivateDir(this.root.agentDir, { mode: PRIVATE_DIR_MODE })
      await ensurePrivateDir(this.root.projectsRoot, {
        rootBoundary: this.root.agentDir,
        mode: PRIVATE_DIR_MODE,
      })
    }
    return await withFileLock(
      this.p2pLockFile,
      async () => {
        const table = await this.readP2PTable()
        const { grants, result } = await mutate(table)
        if (grants !== undefined) {
          const nextTable: P2PGrantTable = {
            schemaVersion: 1,
            updatedAt: Math.max(Date.now(), table.updatedAt + 1),
            grants,
          }
          await writeJsonAtomic(this.root.p2pGrantsFile, nextTable, {
            rootBoundary: this.root.projectsRoot,
            mode: PRIVATE_FILE_MODE,
          })
        }
        return result
      },
      { rootBoundary: this.root.projectsRoot },
    )
  }

  async listP2PGrants(slug?: string): Promise<P2PGrant[]> {
    const filterSlug = slug ? assertValidProjectSlug(slug) : undefined
    const table = await this.readP2PTable()
    return Object.values(table.grants)
      .filter((grant) =>
        filterSlug ? grant.projects.includes(filterSlug) : true,
      )
      .sort((a, b) => a.key.localeCompare(b.key))
  }

  async hasP2PGrant(slugA: string, slugB: string): Promise<boolean> {
    const { key } = canonicalP2PKey(slugA, slugB)
    const table = await this.readP2PTable()
    return Object.hasOwn(table.grants, key)
  }

  async grantP2PAlwaysAllow(slugA: string, slugB: string): Promise<P2PGrant> {
    const { key, projects } = canonicalP2PKey(slugA, slugB)
    return await this.mutateP2PTable(async (table) => {
      // Validate inside p2pLockFile so concurrent p2pEnabled=false + revoke cannot race.
      for (const member of projects) {
        const record = await this.getProject(member)
        if (!record) {
          throw new Error(
            `Cannot grant cross-project messaging: project "${member}" does not exist.`,
          )
        }
        if (!record.p2pEnabled) {
          throw new Error(
            `Cannot grant cross-project messaging for "${member}" because p2pEnabled is false.`,
          )
        }
      }
      const existing = table.grants[key]
      if (existing) return { result: existing }
      const grant: P2PGrant = {
        key,
        projects,
        grantedAt: Math.max(Date.now(), table.updatedAt + 1),
        grantedBy: 'user',
      }
      return {
        grants: { ...table.grants, [key]: grant },
        result: grant,
      }
    }, true)
  }

  async revokeP2PGrant(slugA: string, slugB: string): Promise<boolean> {
    const { key } = canonicalP2PKey(slugA, slugB)
    if (!(await this.pathExistsNoFollow(this.root.projectsRoot))) return false
    return await this.mutateP2PTable((table) => {
      if (!Object.hasOwn(table.grants, key)) return { result: false }
      const nextGrants = { ...table.grants }
      delete nextGrants[key]
      return { grants: nextGrants, result: true }
    })
  }

  async revokeAllP2PGrantsFor(slug: string): Promise<number> {
    const safeSlug = assertValidProjectSlug(slug)
    if (!(await this.pathExistsNoFollow(this.root.projectsRoot))) return 0
    return await this.mutateP2PTable((table) => {
      const nextGrants: Record<string, P2PGrant> = {}
      let removed = 0
      for (const [key, grant] of Object.entries(table.grants)) {
        if (grant.projects.includes(safeSlug)) removed++
        else nextGrants[key] = grant
      }
      return removed === 0
        ? { result: 0 }
        : { grants: nextGrants, result: removed }
    })
  }
}
