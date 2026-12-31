/**
 * Isolated Main Coordinator & Worker Thread launcher and `Move to Project…`
 * standalone terminal adoption for Vela Projects v3.
 */

import { randomUUID } from 'node:crypto'
import {
  HERDR_TITLE_LABEL,
  type HerdrAttachHandle,
  type HerdrAttachOptions,
  type HerdrKeysResult,
  type HerdrPutResult,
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
  buildWorktreeBranchSuggestion,
  dedupeLocalPaths,
  ENGINE_CLI_CAPABILITIES,
  mergeProjectEngineTarget,
  mergeProjectLabels,
  normalizeProjectTerminalAddress,
  type ProjectLaunchBootstrapContext,
  type ProjectMcpSessionCredentials,
  type ProjectMcpSessionProvider,
  prepareProjectSessionLaunch,
  resolveWorkerRepoTarget,
  resolveWorktreeRunSetupScript,
} from './launcher-argv.ts'
import type { ProjectLibraryService } from './library-service.ts'
import {
  disposeProjectSessionBundle,
  type MaterializedProjectSessionBundle,
} from './session-bundle.ts'
import type { ProjectStore } from './store.ts'
import { assertNonEmptyString } from './store-schemas.ts'
import {
  cleanupRolledBackProjectTerminal,
  deriveProjectThreadStatus,
  type ProjectSessionBindingLookup,
  type ProjectSessionIdentityResolver,
  requireProject,
} from './thread-status.ts'

export {
  type AdoptTerminalOptions,
  type AdoptTerminalResult,
  buildProjectEngineArgv,
  ENGINE_CLI_CAPABILITIES,
  normalizeProjectTerminalAddress,
  type ProjectMcpSessionCredentials,
  type ProjectMcpSessionProvider,
}

export type ProjectHerdrClient = Omit<HerdrLaunchClient, 'getSnapshot'> & {
  getSnapshot(): HerdrSnapshot
  kill?(terminal: string): Promise<HerdrTerminal>
  rm?(terminal: string): Promise<void>
  interrupt?(
    terminal: string,
    timeout?: number,
  ): Promise<{ outcome: string; key: string }>
  send?(
    terminal: string,
    text: string,
    opts?: HerdrSendOptions,
  ): Promise<HerdrSendResult>
  put?(
    terminal: string,
    name: string,
    dataBase64: string,
  ): Promise<HerdrPutResult>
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
  mcpSession?: ProjectMcpSessionCredentials | null
}

export type LaunchMainResult = {
  project: ProjectRecord
  terminal: HerdrTerminal
  threadId: string
  engine: ProjectEngineId
  argv: string[]
  env: Record<string, string>
  bootstrapContext: ProjectLaunchBootstrapContext
  sessionBundle?: MaterializedProjectSessionBundle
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
  rootMessageId?: string
  origin?: ProjectThreadOrigin
  proposalId?: string
  runSetupScript?: boolean
  bypassPermissions?: boolean
  injectHostContext?: boolean
  extraLabels?: Record<string, string>
  mcpSession?: ProjectMcpSessionCredentials | null
}

export type LaunchWorkerThreadResult = {
  project: ProjectRecord
  thread: ProjectThreadRef
  terminal: HerdrTerminal
  worktree: CreatedWorktreeResult
  argv: string[]
  env: Record<string, string>
  bootstrapContext: ProjectLaunchBootstrapContext
  sessionBundle?: MaterializedProjectSessionBundle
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
  getDefaultInjectHostContext?: () => boolean
  mcpSessionProvider?: ProjectMcpSessionProvider | null
  onLaunchRolledBack?: (ctx: { projectSlug: string; threadId: string }) => void
  resolveActiveBinding?: ProjectSessionBindingLookup | null
  resolveSessionIdentity?: ProjectSessionIdentityResolver | null
  persistedSessionLabels?: Set<string>
  idGenerator?: () => string
  now?: () => number
}

export class ProjectLauncher {
  private resolveSessionIdentity: ProjectSessionIdentityResolver | null
  private readonly adoptingAddresses = new Set<string>()
  private readonly idGenerator: () => string
  private readonly now: () => number

  constructor(private readonly deps: ProjectLauncherDeps) {
    this.now = deps.now ?? Date.now
    this.idGenerator =
      deps.idGenerator ?? (() => randomUUID().replaceAll('-', '').slice(0, 12))
    this.resolveSessionIdentity = deps.resolveSessionIdentity ?? null
  }

  setSessionIdentityResolver(
    resolver: ProjectSessionIdentityResolver | null,
  ): void {
    this.resolveSessionIdentity = resolver
  }

  private buildHeadlessRunInput(input: {
    argv: string[]
    cwd: string
    on?: string
    env: Record<string, string>
    labels: Record<string, string>
    bypassPermissions?: boolean
    injectHostContext?: boolean
  }): HerdrRunInput {
    return {
      argv: input.argv,
      cwd: input.cwd,
      ...(input.on ? { on: input.on } : {}),
      env: input.env,
      labels: input.labels,
      background: true,
      keep: true,
      ...(input.bypassPermissions !== undefined
        ? { bypassPermissions: input.bypassPermissions }
        : {}),
      ...(input.injectHostContext !== undefined
        ? { injectHostContext: input.injectHostContext }
        : {}),
    }
  }

  private requireActiveProject(slug: string): Promise<ProjectRecord> {
    return requireProject(this.deps.store, slug, {
      action: 'launching or adopting terminals',
    })
  }

  private async insertUniqueThread(
    slug: string,
    thread: ProjectThreadRef,
  ): Promise<void> {
    await this.deps.store.mutateThreads(slug, (existing) => {
      if (existing.some((i) => i.id === thread.id)) {
        throw new Error(
          `Thread "${thread.id}" already exists in project "${slug}".`,
        )
      }
      const sameAddr = existing.find(
        (i) => i.terminalAddress === thread.terminalAddress,
      )
      if (sameAddr) {
        throw new Error(
          `Terminal "${thread.terminalAddress}" is already adopted as thread "${sameAddr.id}" in project "${slug}".`,
        )
      }
      return { next: [...existing, thread], result: undefined }
    })
  }

  private async disposeBundleQuietly(
    bundle: MaterializedProjectSessionBundle | null,
  ): Promise<void> {
    if (!bundle || bundle.remote) return
    await disposeProjectSessionBundle(
      this.deps.store.root.agentDir,
      bundle.sessionId,
    ).catch(() => {})
  }

  private prepareSessionLaunchArtifacts(input: {
    project: ProjectRecord
    threadId: string
    role: ProjectRole
    target: ProjectEngineTarget
    machine: string | null
    mountDirs: readonly string[]
    initialPrompt?: string
    bypassPermissions?: boolean
    injectHostContext?: boolean
    explicitMcpSession?: ProjectMcpSessionCredentials | null
  }) {
    return prepareProjectSessionLaunch({
      agentDir: this.deps.store.root.agentDir,
      ...input,
      home: this.deps.launchOptions?.home,
      env: this.deps.launchOptions?.env,
      mcpSessionProvider: this.deps.mcpSessionProvider ?? null,
      machineExec: this.deps.herdrClient.machineExec
        ? (o) => this.deps.herdrClient.machineExec!(o)
        : undefined,
      now: this.now,
    })
  }

  async launchMain(
    slug: string,
    options: LaunchMainOptions = {},
  ): Promise<LaunchMainResult> {
    const project = await this.requireActiveProject(slug)
    const layout = this.deps.store.layoutFor(project.slug)
    const dirOpts = {
      rootBoundary: this.deps.store.root.projectsRoot,
      mode: PRIVATE_DIR_MODE,
    }
    await ensurePrivateDir(layout.workspaceDir, dirOpts)
    await ensurePrivateDir(layout.libraryDir, dirOpts)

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
    const linked = (
      await this.deps.libraryService.listLinkedFolders(project.slug)
    ).filter((f) => f.exists)
    const localRepos = project.repos.filter((r) => r.machine === null)
    const remoteRepos = project.repos.filter((r) => r.machine !== null)
    const mountDirs = dedupeLocalPaths(
      [
        ...localRepos.map((r) => r.path),
        ...linked.map((f) => f.hostPath),
        layout.libraryDir,
      ],
      layout.workspaceDir,
      this.deps.launchOptions?.home,
    )
    const effectiveBypass =
      options.bypassPermissions ?? this.deps.getDefaultBypassPermissions?.()
    const effectiveInject =
      options.injectHostContext ?? this.deps.getDefaultInjectHostContext?.()
    const { argv, nativeMountedDirs, env, sessionBundle } =
      await this.prepareSessionLaunchArtifacts({
        project,
        threadId,
        role: 'main',
        target,
        machine: null,
        mountDirs,
        initialPrompt: options.initialPrompt,
        bypassPermissions: effectiveBypass,
        injectHostContext: effectiveInject,
        explicitMcpSession: options.mcpSession,
      })

    const runInput = this.buildHeadlessRunInput({
      argv,
      cwd: layout.workspaceDir,
      env,
      labels: mergeProjectLabels(options.extraLabels, {
        [PROJECT_LABEL_KEY]: project.slug,
        [PROJECT_ROLE_LABEL_KEY]: 'main',
        [PROJECT_THREAD_LABEL_KEY]: threadId,
        [PROJECT_ID_LABEL_KEY]: project.id,
        ...(title ? { [HERDR_TITLE_LABEL]: title } : {}),
      }),
      bypassPermissions: effectiveBypass,
      injectHostContext: effectiveInject,
    })

    let terminal: HerdrTerminal
    try {
      terminal = await launchHerdrTerminal(this.deps.herdrClient, runInput, {
        ...this.deps.launchOptions,
        worktreeService: this.deps.worktreeService,
        managedTrustPolicy: {
          kind: 'vela_owned_project_dir',
          projectsRoot: this.deps.store.root.projectsRoot,
        },
      })
    } catch (error) {
      await this.disposeBundleQuietly(sessionBundle)
      this.deps.onLaunchRolledBack?.({ projectSlug: project.slug, threadId })
      throw error
    }

    let updatedProject: ProjectRecord
    try {
      updatedProject = await this.deps.store.updateProject(project.slug, {
        mainTerminalAddress: terminal.address,
      })
    } catch (error) {
      await this.disposeBundleQuietly(sessionBundle)
      await cleanupRolledBackProjectTerminal(
        this.deps.herdrClient,
        terminal.address,
      )
      this.deps.onLaunchRolledBack?.({ projectSlug: project.slug, threadId })
      throw error
    }

    const nativeAddDir = ENGINE_CLI_CAPABILITIES[target.engine].supportsAddDir
    const bootstrapContext = buildBootstrapContext({
      role: 'main',
      project,
      layout,
      nativeMountedDirs,
      bootstrapContextDirs: {
        repos: nativeAddDir ? remoteRepos : [...project.repos],
        linkedFolders: nativeAddDir
          ? []
          : linked.map(({ id, name, hostPath }) => ({ id, name, hostPath })),
        ...(!nativeAddDir ? { libraryDir: layout.libraryDir } : {}),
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
      ...(sessionBundle ? { sessionBundle } : {}),
    }
  }

  async launchWorkerThread(
    slug: string,
    input: LaunchWorkerThreadInput,
  ): Promise<LaunchWorkerThreadResult> {
    const project = await this.requireActiveProject(slug)
    const layout = this.deps.store.layoutFor(project.slug)
    const title = assertNonEmptyString(input.title, 'thread title')
    const repo = resolveWorkerRepoTarget(project, input)
    const target = mergeProjectEngineTarget(
      project.engineDefaults.defaultThread,
      input.engineOverride,
    )
    const threadId = input.threadId
      ? assertNonEmptyString(input.threadId, 'threadId')
      : `thr_${this.idGenerator()}`
    if (
      (await this.deps.store.listThreads(project.slug)).some(
        (i) => i.id === threadId,
      )
    ) {
      throw new Error(
        `Thread "${threadId}" already exists in project "${project.slug}".`,
      )
    }
    const suffix = this.idGenerator().slice(0, 6)
    const worktree = await this.deps.worktreeService.createWorktree({
      machine: repo.machine,
      repoPath: repo.repoPath,
      branchName:
        input.branchName?.trim() ||
        buildWorktreeBranchSuggestion(project.slug, title, suffix),
      baseRef: input.baseRef?.trim() || repo.defaultBranch || 'HEAD',
      agentHint: `${project.slug}-${target.engine}`,
      runSetupScript: resolveWorktreeRunSetupScript(
        project.worktreeSetupScript,
        input.runSetupScript,
      ),
      idSuffix: suffix,
    })

    const isLocal = worktree.machine === null
    if (isLocal) {
      await ensurePrivateDir(layout.libraryDir, {
        rootBoundary: this.deps.store.root.projectsRoot,
        mode: PRIVATE_DIR_MODE,
      })
    }
    const mountDirs = isLocal
      ? dedupeLocalPaths(
          [layout.libraryDir],
          worktree.worktreePath,
          this.deps.launchOptions?.home,
        )
      : []
    const effectiveBypass =
      input.bypassPermissions ?? this.deps.getDefaultBypassPermissions?.()
    const effectiveInject =
      input.injectHostContext ?? this.deps.getDefaultInjectHostContext?.()
    const rollbackWorktree = () =>
      this.deps.worktreeService
        .removeWorktree({
          machine: worktree.machine,
          worktreePath: worktree.worktreePath,
          deleteBranch: true,
          force: true,
        })
        .catch(() => {})

    let argv: string[]
    let nativeMountedDirs: string[]
    let env: Record<string, string>
    let terminal: HerdrTerminal
    let sessionBundle: MaterializedProjectSessionBundle | null = null
    try {
      const prepared = await this.prepareSessionLaunchArtifacts({
        project,
        threadId,
        role: 'thread',
        target,
        machine: worktree.machine,
        mountDirs,
        initialPrompt: input.initialPrompt,
        bypassPermissions: effectiveBypass,
        injectHostContext: effectiveInject,
        explicitMcpSession: input.mcpSession,
      })
      argv = prepared.argv
      nativeMountedDirs = prepared.nativeMountedDirs
      env = prepared.env
      sessionBundle = prepared.sessionBundle
      const cleanTitle = sanitizeHerdrTitle(title)
      const runInput = this.buildHeadlessRunInput({
        argv,
        cwd: worktree.worktreePath,
        ...(worktree.machine ? { on: worktree.machine } : {}),
        env,
        labels: mergeProjectLabels(input.extraLabels, {
          [PROJECT_LABEL_KEY]: project.slug,
          [PROJECT_ROLE_LABEL_KEY]: 'thread',
          [PROJECT_THREAD_LABEL_KEY]: threadId,
          [PROJECT_ID_LABEL_KEY]: project.id,
          [PROJECT_GIT_BRANCH_LABEL_KEY]: worktree.branchName,
          ...(cleanTitle ? { [HERDR_TITLE_LABEL]: cleanTitle } : {}),
        }),
        bypassPermissions: effectiveBypass,
        injectHostContext: effectiveInject,
      })
      terminal = await launchHerdrTerminal(this.deps.herdrClient, runInput, {
        ...this.deps.launchOptions,
        worktreeService: this.deps.worktreeService,
        managedTrustPolicy: repo.repoId
          ? { kind: 'vela_project_worktree' }
          : { kind: 'inherit', parentRepoPath: worktree.repoRoot },
      })
    } catch (error) {
      await this.disposeBundleQuietly(sessionBundle)
      this.deps.onLaunchRolledBack?.({ projectSlug: project.slug, threadId })
      await rollbackWorktree()
      throw error
    }

    const now = this.now()
    const thread: ProjectThreadRef = {
      id: threadId,
      title,
      ...(input.rootMessageId?.trim()
        ? { rootMessageId: input.rootMessageId.trim() }
        : {}),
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
      status: deriveProjectThreadStatus(terminal, 'working').status,
      pinned: false,
      createdAt: now,
      updatedAt: now,
    }

    try {
      await this.insertUniqueThread(project.slug, thread)
    } catch (error) {
      await this.disposeBundleQuietly(sessionBundle)
      this.deps.onLaunchRolledBack?.({ projectSlug: project.slug, threadId })
      await cleanupRolledBackProjectTerminal(
        this.deps.herdrClient,
        terminal.address,
      )
      await rollbackWorktree()
      throw error
    }

    const nativeAddDir =
      isLocal && ENGINE_CLI_CAPABILITIES[target.engine].supportsAddDir
    const bootstrapContext = buildBootstrapContext({
      role: 'thread',
      project,
      layout,
      nativeMountedDirs,
      bootstrapContextDirs: {
        repos: [],
        linkedFolders: [],
        ...(!nativeAddDir && isLocal ? { libraryDir: layout.libraryDir } : {}),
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
      ...(sessionBundle ? { sessionBundle } : {}),
    }
  }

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
        store: this.deps.store,
        worktreeService: this.deps.worktreeService,
        herdrClient: this.deps.herdrClient,
        resolveActiveBinding: this.deps.resolveActiveBinding ?? null,
        resolveSessionIdentity: this.resolveSessionIdentity,
        persistedSessionLabels: this.deps.persistedSessionLabels,
        insertUniqueThread: (s, t) => this.insertUniqueThread(s, t),
        idGenerator: this.idGenerator,
        now: this.now,
      })
    } finally {
      this.adoptingAddresses.delete(address)
    }
  }
}
