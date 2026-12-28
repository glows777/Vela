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
  type HerdrAttachHandle,
  type HerdrAttachOptions,
  type HerdrKeysResult,
  type HerdrReadResult,
  type HerdrRunInput,
  type HerdrSendOptions,
  type HerdrSendResult,
  type HerdrSnapshot,
  type HerdrTerminal,
} from '../../shared/herdr.ts'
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
  type ProjectThreadOrigin,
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
  type AdoptTerminalOptions,
  type AdoptTerminalResult,
  adoptProjectTerminal,
} from './launcher-adopt.ts'
import {
  buildBootstrapContext,
  buildProjectEngineArgv,
  buildProjectEnv,
  buildWorktreeBranchSuggestion,
  dedupeLocalPaths,
  ENGINE_CLI_CAPABILITIES,
  mergeProjectEngineTarget,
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
  type ProjectSessionBindingLookup,
  type ProjectSessionIdentityResolver,
} from './thread-status.ts'

export {
  type AdoptTerminalOptions,
  type AdoptTerminalResult,
  buildProjectEngineArgv,
  ENGINE_CLI_CAPABILITIES,
  normalizeProjectTerminalAddress,
  type ProjectRemoteApiCredentials,
}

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
  send?(
    terminal: string,
    text: string,
    opts?: HerdrSendOptions,
  ): Promise<HerdrSendResult>
  keys?(terminal: string, keys: string[]): Promise<HerdrKeysResult>
  readScreen?(
    terminal: string,
    opts?: { styled?: boolean },
  ): Promise<HerdrReadResult>
  attach?(
    opts: HerdrAttachOptions,
    handlers: { onData: (data: Uint8Array) => void },
  ): Promise<HerdrAttachHandle>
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
  origin?: ProjectThreadOrigin
  proposalId?: string
  notifyMain?: boolean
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

export type ProjectLauncherDeps = {
  store: ProjectStore
  libraryService: ProjectLibraryService
  worktreeService: Pick<
    GitWorktreeService,
    'createWorktree' | 'inspectWorktree' | 'removeWorktree'
  > &
    Partial<
      Pick<
        GitWorktreeService,
        'prepareManagedDirectoryTrust' | 'resolveManagedWorktreeRepoRoot'
      >
    >
  herdrClient: ProjectHerdrClient
  launchOptions?: Omit<HerdrLaunchOptions, 'worktreeService'>
  getDefaultBypassPermissions?: () => boolean
  remoteApiProvider?: ProjectRemoteApiProvider | null
  onLaunchRolledBack?: (context: {
    projectSlug: string
    threadId: string
  }) => void
  resolveActiveBinding?: ProjectSessionBindingLookup | null
  resolveSessionIdentity?: ProjectSessionIdentityResolver | null
  persistedSessionLabels?: Set<string>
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
  private readonly getDefaultBypassPermissions?: () => boolean
  private remoteApiProvider: ProjectRemoteApiProvider | null
  private readonly onLaunchRolledBack?: (context: {
    projectSlug: string
    threadId: string
  }) => void
  private readonly resolveActiveBinding: ProjectSessionBindingLookup | null
  private resolveSessionIdentity: ProjectSessionIdentityResolver | null
  private readonly persistedSessionLabels?: Set<string>
  private readonly adoptingAddresses = new Set<string>()
  private readonly idGenerator: () => string
  private readonly now: () => number

  constructor(deps: ProjectLauncherDeps) {
    this.store = deps.store
    this.libraryService = deps.libraryService
    this.worktreeService = deps.worktreeService
    this.herdrClient = deps.herdrClient
    this.launchOptions = deps.launchOptions
    this.getDefaultBypassPermissions = deps.getDefaultBypassPermissions
    this.remoteApiProvider = deps.remoteApiProvider ?? null
    this.onLaunchRolledBack = deps.onLaunchRolledBack
    this.resolveActiveBinding = deps.resolveActiveBinding ?? null
    this.resolveSessionIdentity = deps.resolveSessionIdentity ?? null
    this.persistedSessionLabels = deps.persistedSessionLabels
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

  private resolveBypassPermissions(
    explicit: boolean | undefined,
  ): boolean | undefined {
    if (explicit !== undefined) return explicit
    return this.getDefaultBypassPermissions?.()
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

    const target = mergeProjectEngineTarget(
      project.engineDefaults.coordinator,
      options.engineOverride,
    )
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

    const effectiveBypass = this.resolveBypassPermissions(
      options.bypassPermissions,
    )
    const { argv, nativeMountedDirs } = buildProjectEngineArgv({
      target,
      mountDirs: localMountCandidates,
      initialPrompt: options.initialPrompt,
      bypassPermissions: effectiveBypass,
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
      ...(effectiveBypass !== undefined
        ? { bypassPermissions: effectiveBypass }
        : {}),
      ...(options.injectHostContext !== undefined
        ? { injectHostContext: options.injectHostContext }
        : {}),
    }

    let terminal: HerdrTerminal
    try {
      terminal = await launchHerdrTerminal(this.herdrClient, runInput, {
        ...this.launchOptions,
        worktreeService: this.worktreeService,
        managedTrustPolicy: {
          kind: 'vela_owned_project_dir',
          projectsRoot: this.store.root.projectsRoot,
        },
      })
    } catch (error) {
      this.onLaunchRolledBack?.({ projectSlug: project.slug, threadId })
      throw error
    }

    let updatedProject: ProjectRecord
    try {
      updatedProject = await this.store.updateProject(project.slug, {
        mainTerminalAddress: terminal.address,
      })
    } catch (error) {
      await this.cleanupRolledBackTerminal(terminal.address)
      this.onLaunchRolledBack?.({ projectSlug: project.slug, threadId })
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
    const target = mergeProjectEngineTarget(
      project.engineDefaults.defaultThread,
      input.engineOverride,
    )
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

    const effectiveBypass = this.resolveBypassPermissions(
      input.bypassPermissions,
    )

    try {
      const built = buildProjectEngineArgv({
        target,
        mountDirs: localMountCandidates,
        initialPrompt: input.initialPrompt,
        bypassPermissions: effectiveBypass,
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
        ...(effectiveBypass !== undefined
          ? { bypassPermissions: effectiveBypass }
          : {}),
        ...(input.injectHostContext !== undefined
          ? { injectHostContext: input.injectHostContext }
          : {}),
      }

      terminal = await launchHerdrTerminal(this.herdrClient, runInput, {
        ...this.launchOptions,
        worktreeService: this.worktreeService,
        managedTrustPolicy: {
          kind: 'inherit',
          parentRepoPath: worktree.repoRoot,
        },
      })
    } catch (error) {
      this.onLaunchRolledBack?.({ projectSlug: project.slug, threadId })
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
      origin: input.origin ?? 'manual',
      ...(input.proposalId?.trim()
        ? { proposalId: input.proposalId.trim() }
        : {}),
      notifyMainOnComplete: input.notifyMain === true,
      status: derived.status,
      pinned: false,
      createdAt: now,
      updatedAt: now,
    }

    try {
      await this.insertUniqueThread(project.slug, thread)
    } catch (error) {
      this.onLaunchRolledBack?.({ projectSlug: project.slug, threadId })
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
      const project = await this.requireActiveProject(slug)
      return await adoptProjectTerminal({
        project,
        address,
        options,
        store: this.store,
        worktreeService: this.worktreeService,
        herdrClient: this.herdrClient,
        resolveActiveBinding: this.resolveActiveBinding,
        resolveSessionIdentity: this.resolveSessionIdentity,
        persistedSessionLabels: this.persistedSessionLabels,
        insertUniqueThread: (s, t) => this.insertUniqueThread(s, t),
        idGenerator: this.idGenerator,
        now: this.now,
      })
    } finally {
      this.adoptingAddresses.delete(address)
    }
  }
}
