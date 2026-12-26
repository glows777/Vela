/**
 * Isolated Main Coordinator & Worker Thread launcher and `Move to Project…`
 * standalone terminal adoption for Vela Projects v2.
 *
 * - Main Coordinator runs with `cwd = ~/.vela/projects/<slug>/` (physical separation
 *   from code repos) and mounts same-machine repos + live linked folders via verified
 *   `--add-dir` (`claude`, `codex`, `agy`), or returns `bootstrapContext` paths (`pi`,
 *   `vela`, and remote repos) to preserve Prompt Cache prefix stability.
 * - Worker Threads create isolated local or remote SSH worktrees via `GitWorktreeService`,
 *   run with `cwd = <worktreePath>`, mount `~/.vela/projects/<slug>` via `--add-dir` when
 *   local & supported, and persist reference-only `ProjectThreadRef`s into `threads.json`.
 * - All project launches run headless (`background: true`, `keep: true`), bypassing
 *   `Herdr.app` and suppressing auto `herdr.space`.
 */

import { randomUUID } from 'node:crypto'
import {
  HERDR_TITLE_LABEL,
  type HerdrRunInput,
  type HerdrSnapshot,
  type HerdrTerminal,
} from '../../shared/herdr.ts'
import { displayTitleOf } from '../../shared/herdr-projectors/terminal-classify.ts'
import type { HerdrWorktreeInspection } from '../../shared/herdr-worktree.ts'
import {
  PROJECT_GIT_BRANCH_LABEL_KEY,
  PROJECT_ID_LABEL_KEY,
  PROJECT_LABEL_KEY,
  PROJECT_ROLE_LABEL_KEY,
  PROJECT_THREAD_LABEL_KEY,
  type ProjectEngineId,
  type ProjectEngineTarget,
  type ProjectRecord,
  type ProjectRole,
  type ProjectThreadRef,
} from '../../shared/projects.ts'
import {
  type HerdrLaunchClient,
  type HerdrLaunchOptions,
  launchHerdrTerminal,
} from '../herdr/launch.ts'
import { sanitizeHerdrTitle } from '../herdr/open-herdr.ts'
import type {
  CreatedWorktreeResult,
  GitWorktreeService,
} from '../herdr/worktree-service.ts'
import { ensurePrivateDir, PRIVATE_DIR_MODE } from './atomic-fs.ts'
import {
  buildBootstrapContext,
  buildProjectEngineArgv,
  buildProjectEnv,
  buildWorktreeBranchSuggestion,
  dedupeLocalPaths,
  ENGINE_CLI_CAPABILITIES,
  matchProjectRepoId,
  mergeProjectLabels,
  normalizeProjectTerminalAddress,
  type ProjectLaunchBootstrapContext,
  type ProjectRemoteApiCredentials,
  resolveWorkerRepoTarget,
  resolveWorktreeRunSetupScript,
} from './launcher-argv.ts'
import type { ProjectLibraryService } from './library-service.ts'
import type { ProjectStore } from './store.ts'
import { assertNonEmptyString } from './store-schemas.ts'
import {
  deriveProjectThreadStatus,
  detectProjectEngineFromTerminal,
  type ProjectSessionIdentityResolver,
  type ProjectTerminalSessionIdentity,
  parseSessionLabelIdentity,
} from './thread-status.ts'

export {
  buildProjectEngineArgv,
  ENGINE_CLI_CAPABILITIES,
  normalizeProjectTerminalAddress,
  type ProjectRemoteApiCredentials,
}

const VELA_SESSION_LABEL_KEY = 'vela.session'

export type ProjectRemoteApiProvider = (context: {
  project: ProjectRecord
  threadId: string
  role: ProjectRole
  machine: string | null
}) =>
  | Promise<ProjectRemoteApiCredentials | null>
  | ProjectRemoteApiCredentials
  | null

export type ProjectHerdrClient = Omit<HerdrLaunchClient, 'getSnapshot'> & {
  getSnapshot(): HerdrSnapshot
  kill?(terminal: string): Promise<HerdrTerminal>
  rm?(terminal: string): Promise<void>
}

export type LaunchMainOptions = {
  threadId?: string
  title?: string
  engineOverride?: Partial<ProjectEngineTarget>
  initialPrompt?: string
  bypassPermissions?: boolean
  injectHostContext?: boolean
  extraLabels?: Record<string, string>
  remoteApi?: ProjectRemoteApiCredentials | null
}

export type LaunchMainResult = {
  project: ProjectRecord
  terminal: HerdrTerminal
  threadId: string
  engine: ProjectEngineId
  argv: string[]
  env: Record<string, string>
  bootstrapContext: ProjectLaunchBootstrapContext
}

export type LaunchWorkerThreadInput = {
  title: string
  repoId?: string
  repoPath?: string
  machine?: string | null
  branchName?: string
  baseRef?: string
  threadId?: string
  engineOverride?: Partial<ProjectEngineTarget>
  initialPrompt?: string
  runSetupScript?: boolean
  bypassPermissions?: boolean
  injectHostContext?: boolean
  extraLabels?: Record<string, string>
  remoteApi?: ProjectRemoteApiCredentials | null
}

export type LaunchWorkerThreadResult = {
  project: ProjectRecord
  thread: ProjectThreadRef
  terminal: HerdrTerminal
  worktree: CreatedWorktreeResult
  argv: string[]
  env: Record<string, string>
  bootstrapContext: ProjectLaunchBootstrapContext
}

export type AdoptTerminalOptions = {
  title?: string
  threadId?: string
  engine?: ProjectEngineId
  repoId?: string
  pinned?: boolean
}

export type AdoptTerminalResult = {
  project: ProjectRecord
  thread: ProjectThreadRef
  terminal: HerdrTerminal
  worktreeInspection: HerdrWorktreeInspection | null
  resolvedIdentity: ProjectTerminalSessionIdentity | null
}

export type ProjectLauncherDeps = {
  store: ProjectStore
  libraryService: ProjectLibraryService
  worktreeService: Pick<
    GitWorktreeService,
    'createWorktree' | 'inspectWorktree' | 'removeWorktree'
  >
  herdrClient: ProjectHerdrClient
  launchOptions?: Omit<HerdrLaunchOptions, 'worktreeService'>
  remoteApiProvider?: ProjectRemoteApiProvider | null
  resolveSessionIdentity?: ProjectSessionIdentityResolver | null
  idGenerator?: () => string
  now?: () => number
}

/**
 * Isolated launcher for Project Main Coordinators, Worker Threads, and
 * standalone Herdr terminal adoption (`Move to Project…`).
 */
export class ProjectLauncher {
  private readonly store: ProjectStore
  private readonly libraryService: ProjectLibraryService
  private readonly worktreeService: ProjectLauncherDeps['worktreeService']
  private readonly herdrClient: ProjectHerdrClient
  private readonly launchOptions?: Omit<HerdrLaunchOptions, 'worktreeService'>
  private remoteApiProvider: ProjectRemoteApiProvider | null
  private resolveSessionIdentity: ProjectSessionIdentityResolver | null
  private readonly adoptingAddresses = new Set<string>()
  private readonly idGenerator: () => string
  private readonly now: () => number

  constructor(deps: ProjectLauncherDeps) {
    this.store = deps.store
    this.libraryService = deps.libraryService
    this.worktreeService = deps.worktreeService
    this.herdrClient = deps.herdrClient
    this.launchOptions = deps.launchOptions
    this.remoteApiProvider = deps.remoteApiProvider ?? null
    this.resolveSessionIdentity = deps.resolveSessionIdentity ?? null
    this.idGenerator =
      deps.idGenerator ?? (() => randomUUID().replaceAll('-', '').slice(0, 12))
    this.now = deps.now ?? Date.now
  }

  setRemoteApiProvider(provider: ProjectRemoteApiProvider | null): void {
    this.remoteApiProvider = provider
  }

  setSessionIdentityResolver(
    resolver: ProjectSessionIdentityResolver | null,
  ): void {
    this.resolveSessionIdentity = resolver
  }

  private async requireActiveProject(slug: string): Promise<ProjectRecord> {
    const project = await this.store.getProject(slug)
    if (!project) throw new Error(`Project "${slug}" does not exist.`)
    if (project.archived) {
      throw new Error(
        `Project "${project.slug}" is archived. Unarchive it before launching or adopting terminals.`,
      )
    }
    return project
  }

  private async cleanupRolledBackTerminal(address: string): Promise<void> {
    await this.herdrClient
      .label(address, {
        [PROJECT_LABEL_KEY]: '',
        [PROJECT_ROLE_LABEL_KEY]: '',
        [PROJECT_THREAD_LABEL_KEY]: '',
        [PROJECT_ID_LABEL_KEY]: '',
      })
      .catch(() => {})
    await this.herdrClient.kill?.(address).catch(() => {})
    await this.herdrClient.rm?.(address).catch(() => {})
  }

  private async insertUniqueThread(
    slug: string,
    thread: ProjectThreadRef,
  ): Promise<void> {
    await this.store.mutateThreads(slug, (existing) => {
      const sameId = existing.find((item) => item.id === thread.id)
      if (sameId) {
        throw new Error(
          `Thread "${thread.id}" already exists in project "${slug}".`,
        )
      }
      const sameAddr = existing.find(
        (item) => item.terminalAddress === thread.terminalAddress,
      )
      if (sameAddr) {
        throw new Error(
          `Terminal "${thread.terminalAddress}" is already adopted as thread "${sameAddr.id}" in project "${slug}".`,
        )
      }
      return { next: [...existing, thread], result: undefined }
    })
  }

  private async resolveRemoteApi(
    explicit: ProjectRemoteApiCredentials | null | undefined,
    context: {
      project: ProjectRecord
      threadId: string
      role: ProjectRole
      machine: string | null
    },
  ): Promise<ProjectRemoteApiCredentials | null> {
    if (explicit !== undefined) return explicit
    if (!this.remoteApiProvider) return null
    return await this.remoteApiProvider(context)
  }

  /** Launches the isolated Main Coordinator (`cwd = ~/.vela/projects/<slug>/`). */
  async launchMain(
    slug: string,
    options: LaunchMainOptions = {},
  ): Promise<LaunchMainResult> {
    const project = await this.requireActiveProject(slug)
    const layout = this.store.layoutFor(project.slug)
    await ensurePrivateDir(layout.projectDir, {
      rootBoundary: this.store.root.projectsRoot,
      mode: PRIVATE_DIR_MODE,
    })

    const target: ProjectEngineTarget = {
      ...project.engineDefaults.coordinator,
      ...options.engineOverride,
    }
    const threadId = options.threadId
      ? assertNonEmptyString(options.threadId, 'threadId')
      : `main_${this.idGenerator()}`
    const title = sanitizeHerdrTitle(
      options.title?.trim() || `${project.name} · Main`,
    )

    const linkedFolders = (
      await this.libraryService.listLinkedFolders(project.slug)
    ).filter((folder) => folder.exists)
    const localRepos = project.repos.filter((repo) => repo.machine === null)
    const remoteRepos = project.repos.filter((repo) => repo.machine !== null)

    const localMountCandidates = dedupeLocalPaths(
      [
        ...localRepos.map((repo) => repo.path),
        ...linkedFolders.map((folder) => folder.hostPath),
      ],
      layout.projectDir,
      this.launchOptions?.home,
    )

    const { argv, nativeMountedDirs } = buildProjectEngineArgv({
      target,
      mountDirs: localMountCandidates,
      initialPrompt: options.initialPrompt,
      bypassPermissions: options.bypassPermissions,
    })
    const supportsNativeMount =
      ENGINE_CLI_CAPABILITIES[target.engine].supportsAddDir

    const remoteApi = await this.resolveRemoteApi(options.remoteApi, {
      project,
      threadId,
      role: 'main',
      machine: null,
    })
    const env = buildProjectEnv({
      project,
      threadId,
      role: 'main',
      projectsSockFile: this.store.root.projectsSockFile,
      remoteApi,
    })

    const labels = mergeProjectLabels(options.extraLabels, {
      [PROJECT_LABEL_KEY]: project.slug,
      [PROJECT_ROLE_LABEL_KEY]: 'main',
      [PROJECT_THREAD_LABEL_KEY]: threadId,
      [PROJECT_ID_LABEL_KEY]: project.id,
      ...(title ? { [HERDR_TITLE_LABEL]: title } : {}),
    })

    const runInput: HerdrRunInput = {
      argv,
      cwd: layout.projectDir,
      env,
      labels,
      background: true,
      keep: true,
      ...(options.bypassPermissions !== undefined
        ? { bypassPermissions: options.bypassPermissions }
        : {}),
      ...(options.injectHostContext !== undefined
        ? { injectHostContext: options.injectHostContext }
        : {}),
    }

    const terminal = await launchHerdrTerminal(this.herdrClient, runInput, {
      ...this.launchOptions,
      worktreeService: this.worktreeService,
    })

    let updatedProject: ProjectRecord
    try {
      updatedProject = await this.store.updateProject(project.slug, {
        mainTerminalAddress: terminal.address,
      })
    } catch (error) {
      await this.cleanupRolledBackTerminal(terminal.address)
      throw error
    }

    const bootstrapContext = buildBootstrapContext({
      role: 'main',
      project,
      layout,
      nativeMountedDirs,
      bootstrapContextDirs: {
        repos: supportsNativeMount ? remoteRepos : [...project.repos],
        linkedFolders: supportsNativeMount
          ? []
          : linkedFolders.map(({ id, name, hostPath }) => ({
              id,
              name,
              hostPath,
            })),
      },
    })

    return {
      project: updatedProject,
      terminal,
      threadId,
      engine: target.engine,
      argv,
      env,
      bootstrapContext,
    }
  }

  /** Creates a local/remote Git worktree and launches an isolated Worker Thread. */
  async launchWorkerThread(
    slug: string,
    input: LaunchWorkerThreadInput,
  ): Promise<LaunchWorkerThreadResult> {
    const project = await this.requireActiveProject(slug)
    const layout = this.store.layoutFor(project.slug)
    const title = assertNonEmptyString(input.title, 'thread title')
    const repo = resolveWorkerRepoTarget(project, input)
    const target: ProjectEngineTarget = {
      ...project.engineDefaults.defaultThread,
      ...input.engineOverride,
    }
    const threadId = input.threadId
      ? assertNonEmptyString(input.threadId, 'threadId')
      : `thr_${this.idGenerator()}`
    const existingThreads = await this.store.listThreads(project.slug)
    if (existingThreads.some((item) => item.id === threadId)) {
      throw new Error(
        `Thread "${threadId}" already exists in project "${project.slug}".`,
      )
    }
    const suffix = this.idGenerator().slice(0, 6)
    const branchName =
      input.branchName?.trim() ||
      buildWorktreeBranchSuggestion(project.slug, title, suffix)
    const baseRef = input.baseRef?.trim() || repo.defaultBranch || 'HEAD'

    const runSetupScript = resolveWorktreeRunSetupScript(
      project.worktreeSetupScript,
      input.runSetupScript,
    )

    const worktree = await this.worktreeService.createWorktree({
      machine: repo.machine,
      repoPath: repo.repoPath,
      branchName,
      baseRef,
      agentHint: `${project.slug}-${target.engine}`,
      runSetupScript,
      idSuffix: suffix,
    })

    const isLocalWorker = worktree.machine === null
    const localMountCandidates = isLocalWorker
      ? dedupeLocalPaths(
          [layout.projectDir],
          worktree.worktreePath,
          this.launchOptions?.home,
        )
      : []

    let argv: string[]
    let nativeMountedDirs: string[]
    let env: Record<string, string>
    let terminal: HerdrTerminal

    try {
      const built = buildProjectEngineArgv({
        target,
        mountDirs: localMountCandidates,
        initialPrompt: input.initialPrompt,
        bypassPermissions: input.bypassPermissions,
      })
      argv = built.argv
      nativeMountedDirs = built.nativeMountedDirs

      const remoteApi = await this.resolveRemoteApi(input.remoteApi, {
        project,
        threadId,
        role: 'thread',
        machine: worktree.machine,
      })
      env = buildProjectEnv({
        project,
        threadId,
        role: 'thread',
        projectsSockFile: this.store.root.projectsSockFile,
        remoteApi,
      })

      const cleanTitle = sanitizeHerdrTitle(title)
      const labels = mergeProjectLabels(input.extraLabels, {
        [PROJECT_LABEL_KEY]: project.slug,
        [PROJECT_ROLE_LABEL_KEY]: 'thread',
        [PROJECT_THREAD_LABEL_KEY]: threadId,
        [PROJECT_ID_LABEL_KEY]: project.id,
        [PROJECT_GIT_BRANCH_LABEL_KEY]: worktree.branchName,
        ...(cleanTitle ? { [HERDR_TITLE_LABEL]: cleanTitle } : {}),
      })

      const runInput: HerdrRunInput = {
        argv,
        cwd: worktree.worktreePath,
        ...(worktree.machine ? { on: worktree.machine } : {}),
        env,
        labels,
        background: true,
        keep: true,
        ...(input.bypassPermissions !== undefined
          ? { bypassPermissions: input.bypassPermissions }
          : {}),
        ...(input.injectHostContext !== undefined
          ? { injectHostContext: input.injectHostContext }
          : {}),
      }

      terminal = await launchHerdrTerminal(this.herdrClient, runInput, {
        ...this.launchOptions,
        worktreeService: this.worktreeService,
      })
    } catch (error) {
      await this.worktreeService
        .removeWorktree({
          machine: worktree.machine,
          worktreePath: worktree.worktreePath,
          deleteBranch: true,
          force: true,
        })
        .catch(() => {})
      throw error
    }

    const now = this.now()
    const derived = deriveProjectThreadStatus(terminal, 'working')
    const thread: ProjectThreadRef = {
      id: threadId,
      title,
      terminalAddress: terminal.address,
      machine: terminal.machine,
      engine: target.engine,
      ...(repo.repoId ? { repoId: repo.repoId } : {}),
      worktreePath: worktree.worktreePath,
      branch: worktree.branchName,
      baseRef: worktree.baseRef,
      status: derived.status,
      pinned: false,
      createdAt: now,
      updatedAt: now,
    }

    try {
      await this.insertUniqueThread(project.slug, thread)
    } catch (error) {
      await this.cleanupRolledBackTerminal(terminal.address)
      await this.worktreeService
        .removeWorktree({
          machine: worktree.machine,
          worktreePath: worktree.worktreePath,
          deleteBranch: true,
          force: true,
        })
        .catch(() => {})
      throw error
    }

    const supportsNativeMount =
      isLocalWorker && ENGINE_CLI_CAPABILITIES[target.engine].supportsAddDir
    const bootstrapContext = buildBootstrapContext({
      role: 'thread',
      project,
      layout,
      nativeMountedDirs,
      bootstrapContextDirs: {
        repos: [],
        linkedFolders: [],
        ...(!supportsNativeMount && isLocalWorker
          ? { projectDir: layout.projectDir }
          : {}),
      },
    })

    return {
      project,
      thread,
      terminal,
      worktree,
      argv,
      env,
      bootstrapContext,
    }
  }

  /** Adopts a standalone Herdr terminal (`Move to Project…`) into `slug`. */
  async adoptTerminal(
    slug: string,
    rawTerminalAddress: string,
    options: AdoptTerminalOptions = {},
  ): Promise<AdoptTerminalResult> {
    const address = normalizeProjectTerminalAddress(rawTerminalAddress)
    if (this.adoptingAddresses.has(address)) {
      throw new Error(`Terminal "${address}" adoption is already in progress.`)
    }
    this.adoptingAddresses.add(address)
    try {
      return await this.adoptTerminalLocked(slug, address, options)
    } finally {
      this.adoptingAddresses.delete(address)
    }
  }

  private async adoptTerminalLocked(
    slug: string,
    address: string,
    options: AdoptTerminalOptions,
  ): Promise<AdoptTerminalResult> {
    const project = await this.requireActiveProject(slug)
    const terminal = await this.herdrClient.get(address)

    const existingProjectLabel = terminal.labels[PROJECT_LABEL_KEY]?.trim()
    if (existingProjectLabel && existingProjectLabel !== project.slug) {
      throw new Error(
        `Terminal "${terminal.address}" already belongs to project "${existingProjectLabel}".`,
      )
    }
    if (
      existingProjectLabel === project.slug &&
      terminal.labels[PROJECT_ROLE_LABEL_KEY]?.trim() === 'main'
    ) {
      throw new Error(
        `Terminal "${terminal.address}" is already the Main Coordinator for project "${project.slug}".`,
      )
    }

    const allProjects = await this.store.listProjects({ includeArchived: true })
    for (const candidate of allProjects) {
      if (candidate.mainTerminalAddress === terminal.address) {
        throw new Error(
          `Terminal "${terminal.address}" is already the Main Coordinator for project "${candidate.slug}".`,
        )
      }
      const threads = await this.store.listThreads(candidate.slug)
      const duplicate = threads.find(
        (t) => t.terminalAddress === terminal.address,
      )
      if (duplicate) {
        throw new Error(
          candidate.slug === project.slug
            ? `Terminal "${terminal.address}" is already adopted as thread "${duplicate.id}" in project "${project.slug}".`
            : `Terminal "${terminal.address}" already belongs to project "${candidate.slug}" (thread "${duplicate.id}").`,
        )
      }
    }

    const resolvedIdentity = this.resolveSessionIdentity
      ? await this.resolveSessionIdentity(terminal)
      : parseSessionLabelIdentity(terminal.labels[VELA_SESSION_LABEL_KEY])

    const detectedEngine =
      options.engine ??
      resolvedIdentity?.engine ??
      detectProjectEngineFromTerminal(terminal)
    if (!detectedEngine) {
      throw new Error(
        `Cannot adopt terminal "${terminal.address}": unable to detect a supported agent engine (claude, codex, agy, pi, vela). Pass options.engine explicitly if adopting a custom wrapper.`,
      )
    }

    const effectiveCwd = (terminal.foreground?.cwd || terminal.cwd).trim()
    const worktreeInspection = effectiveCwd
      ? await this.worktreeService
          .inspectWorktree({
            machine: terminal.machine,
            worktreePath: effectiveCwd,
          })
          .catch(() => null)
      : null

    const threadId = options.threadId
      ? assertNonEmptyString(options.threadId, 'threadId')
      : terminal.labels[PROJECT_THREAD_LABEL_KEY]?.trim() ||
        `thr_${this.idGenerator()}`
    const projectThreads = await this.store.listThreads(project.slug)
    if (projectThreads.some((item) => item.id === threadId)) {
      throw new Error(
        `Thread "${threadId}" already exists in project "${project.slug}".`,
      )
    }
    const snapshot = this.herdrClient.getSnapshot()
    const rawTitle =
      options.title?.trim() ||
      displayTitleOf(terminal, snapshot) ||
      terminal.address
    const title = sanitizeHerdrTitle(rawTitle) || terminal.address
    const branch =
      worktreeInspection?.branchName?.trim() ||
      terminal.labels[PROJECT_GIT_BRANCH_LABEL_KEY]?.trim() ||
      undefined
    const worktreePath =
      worktreeInspection?.isWorktree && worktreeInspection.worktreePath
        ? worktreeInspection.worktreePath
        : undefined
    const baseRef = worktreeInspection?.defaultBranch?.trim() || undefined
    if (
      options.repoId !== undefined &&
      !project.repos.some((r) => r.id === options.repoId)
    ) {
      throw new Error(
        `Repository "${options.repoId}" is not configured in project "${project.slug}".`,
      )
    }
    const repoId =
      options.repoId ??
      matchProjectRepoId(
        project,
        worktreeInspection?.repoRoot ?? null,
        terminal.machine,
      )

    const sessionLabel = resolvedIdentity
      ? resolvedIdentity.sessionLabel?.trim() ||
        `${resolvedIdentity.engine}:id:${resolvedIdentity.sessionId}`
      : undefined
    const nextLabels: Record<string, string> = {
      [PROJECT_LABEL_KEY]: project.slug,
      [PROJECT_ROLE_LABEL_KEY]: 'thread',
      [PROJECT_THREAD_LABEL_KEY]: threadId,
      [PROJECT_ID_LABEL_KEY]: project.id,
      ...(branch ? { [PROJECT_GIT_BRANCH_LABEL_KEY]: branch } : {}),
      ...(options.title?.trim() ? { [HERDR_TITLE_LABEL]: title } : {}),
      ...(sessionLabel &&
      terminal.labels[VELA_SESSION_LABEL_KEY]?.trim() !== sessionLabel
        ? { [VELA_SESSION_LABEL_KEY]: sessionLabel }
        : {}),
    }

    const rollbackLabels: Record<string, string> = {}
    for (const key of Object.keys(nextLabels)) {
      rollbackLabels[key] = terminal.labels[key] ?? ''
    }

    const labeledTerminal = await this.herdrClient.label(
      terminal.address,
      nextLabels,
    )

    const now = this.now()
    const derived = deriveProjectThreadStatus(labeledTerminal)
    const thread: ProjectThreadRef = {
      id: threadId,
      title,
      terminalAddress: labeledTerminal.address,
      machine: labeledTerminal.machine,
      engine: detectedEngine,
      ...(repoId ? { repoId } : {}),
      ...(worktreePath ? { worktreePath } : {}),
      ...(branch ? { branch } : {}),
      ...(baseRef ? { baseRef } : {}),
      status: derived.status,
      pinned: options.pinned ?? false,
      createdAt:
        labeledTerminal.created_ms > 0
          ? Math.trunc(labeledTerminal.created_ms)
          : now,
      updatedAt: now,
    }

    try {
      await this.insertUniqueThread(project.slug, thread)
    } catch (error) {
      await this.herdrClient
        .label(terminal.address, rollbackLabels)
        .catch(() => {})
      throw error
    }

    return {
      project,
      thread,
      terminal: labeledTerminal,
      worktreeInspection,
      resolvedIdentity,
    }
  }
}
