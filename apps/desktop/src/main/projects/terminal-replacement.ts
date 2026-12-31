/**
 * Declarative `TerminalOwnerLease` & replacement bridge for Vela Projects.
 *
 * Centralizes scoped MCP token minting + disk flush, `--add-dir` mounts,
 * managed directory trust, cleaned-worktree recreation, `project.json` /
 * `threads.json` binding updates, and superseded terminal label cleanup so
 * replaced or woken Project terminals never hit `401` or spawn duplicates.
 */

import {
  HERDR_TITLE_LABEL,
  type HerdrRunInput,
  type HerdrSnapshot,
  type HerdrTerminal,
  type HerdrWakeTerminalResult,
} from '../../shared/herdr.ts'
import {
  buildResumedEngineArgv,
  extractAllowedLaunchFlags,
} from '../../shared/herdr-ops.ts'
import type { ResumableEngineId } from '../../shared/herdr-resume.ts'
import {
  PROJECT_ID_LABEL_KEY,
  PROJECT_LABEL_KEY,
  PROJECT_MAIN_ARCHIVE_ROLE,
  PROJECT_READONLY_LABEL_KEY,
  PROJECT_ROLE_LABEL_KEY,
  PROJECT_THREAD_LABEL_KEY,
  type ProjectRecord,
  type ProjectThreadRef,
} from '../../shared/projects.ts'
import { sanitizeHerdrTitle } from '../herdr/open-herdr.ts'
import {
  type HerdrProjectTerminalReplacementInput,
  type HerdrProjectTerminalReplacer,
  stripPermissionOverrideFlags,
} from '../herdr/project-relaunch.ts'
import { formatVelaSessionLabel } from '../herdr/session-identity.ts'
import type { TerminalOwnerLease } from '../herdr/terminal-lifecycle/index.ts'
import type { ManagedTrustPolicy } from '../herdr/worktree-trust.ts'
import { ensurePrivateDir, PRIVATE_DIR_MODE } from './atomic-fs.ts'
import type { ProjectMcpSessionProvider } from './launcher.ts'
import {
  attachProjectSessionBundleToArgv,
  buildProjectEngineArgv,
  buildProjectWakeEnv,
  dedupeLocalPaths,
  ENGINE_CLI_CAPABILITIES,
  mergeProjectLabels,
} from './launcher-argv.ts'
import type { ProjectLibraryService } from './library-service.ts'
import type { ProjectRpcAuthService } from './rpc-auth.ts'
import {
  createSupersededTerminalDetacher,
  type ProjectThreadTokenTracker,
  resolveProjectWakeTarget,
  type SupersededTerminalDetacher,
} from './rpc-auth-reconcile.ts'
import type {
  ProjectRuntimeEvent,
  ProjectRuntimeHerdrHost,
} from './runtime-helpers.ts'
import {
  disposeProjectSessionBundle,
  type MaterializedProjectSessionBundle,
  projectSessionIdFor,
  restoreProjectSessionBundleConfig,
  snapshotProjectSessionBundleConfig,
} from './session-bundle.ts'
import type { ProjectSleepPolicy } from './sleep-policy.ts'
import type { ProjectStore } from './store.ts'
import {
  applyThreadWakePatch,
  buildProjectThreadLabels,
  deriveProjectThreadStatus,
  ensureWakeWorktreeReady,
  mutateProjectThreadById,
  resolveProjectThreadWakeTrustPolicy,
  resolveWakeBypassPermissions,
} from './thread-status.ts'

const PERMISSION_MODE_LABEL = 'vela.permission_mode'
const VELA_SESSION_LABEL = 'vela.session'

function isReadonlyArchivedMain(
  terminal: HerdrTerminal,
  project?: ProjectRecord | null,
): boolean {
  const role = terminal.labels[PROJECT_ROLE_LABEL_KEY]?.trim()
  if (role === PROJECT_MAIN_ARCHIVE_ROLE) return true
  if (
    terminal.labels[PROJECT_LABEL_KEY]?.trim() &&
    terminal.labels[PROJECT_READONLY_LABEL_KEY]?.trim() === '1'
  ) {
    return true
  }
  return Boolean(
    project &&
      project.mainTerminalAddress !== terminal.address &&
      (project.previousMainSessions ?? []).some(
        (entry) => entry.terminalAddress === terminal.address,
      ),
  )
}

function assertNotReadonlyMain(
  terminal: HerdrTerminal,
  project?: ProjectRecord | null,
): void {
  if (isReadonlyArchivedMain(terminal, project)) {
    throw new Error(
      'Archived Project Main session is read-only. Switch to the active Main session or use Handoff Main.',
    )
  }
}

function appendMissingResumeMounts(
  engine: ResumableEngineId,
  flags: readonly string[],
  mountDirs: readonly string[],
): string[] {
  if (
    engine === 'codex' ||
    !ENGINE_CLI_CAPABILITIES[engine].supportsAddDir ||
    mountDirs.length === 0
  ) {
    return [...flags]
  }
  const existing = new Set<string>()
  for (let i = 0; i < flags.length; i++) {
    const tok = flags[i]!
    if (tok === '--add-dir') {
      while (i + 1 < flags.length && !flags[i + 1]!.startsWith('-')) {
        existing.add(flags[++i]!)
      }
    } else if (tok.startsWith('--add-dir=')) {
      const val = tok.slice('--add-dir='.length).trim()
      if (val) existing.add(val)
    }
  }
  const out = [...flags]
  for (const dir of mountDirs) {
    if (!existing.has(dir)) {
      out.push('--add-dir', dir)
      existing.add(dir)
    }
  }
  return out
}

function buildReplacementArgv(params: {
  engine: ResumableEngineId
  sessionId: string | null
  piPath?: string
  rawAllowedFlags: readonly string[]
  mountDirs: readonly string[]
  defaultTarget: ProjectRecord['engineDefaults']['coordinator']
  effectiveBypass: boolean | undefined
}): string[] {
  if (params.sessionId !== null) {
    const cleaned =
      params.effectiveBypass !== undefined
        ? stripPermissionOverrideFlags(params.rawAllowedFlags)
        : params.rawAllowedFlags
    return buildResumedEngineArgv(
      params.engine,
      params.sessionId,
      appendMissingResumeMounts(params.engine, cleaned, params.mountDirs),
      params.piPath,
    )
  }
  const sameEngine = params.defaultTarget.engine === params.engine
  return buildProjectEngineArgv({
    target: {
      engine: params.engine,
      ...(sameEngine && params.defaultTarget.model
        ? { model: params.defaultTarget.model }
        : {}),
      ...(sameEngine && params.defaultTarget.effort
        ? { effort: params.defaultTarget.effort }
        : {}),
    },
    mountDirs: params.mountDirs,
    bypassPermissions: params.effectiveBypass,
  }).argv
}

function resolveReplacementBypass(
  input: HerdrProjectTerminalReplacementInput,
  rawAllowedFlags: readonly string[],
  defaultBypass: boolean | undefined,
): boolean | undefined {
  const explicit = input.baseRunInput.labels?.[PERMISSION_MODE_LABEL]
    ?.trim()
    .toLowerCase()
  if (explicit === 'ask') return false
  if (explicit === 'bypass') return true
  return resolveWakeBypassPermissions(
    input.sourceTerminal,
    rawAllowedFlags,
    input.baseRunInput.bypassPermissions ?? defaultBypass,
  )
}

function buildSanitizedCallerLabels(
  baseLabels: Readonly<Record<string, string>> | undefined,
  engine: ResumableEngineId,
  sessionId: string | null,
  piPath?: string,
): Record<string, string> {
  const out: Record<string, string> = {}
  if (baseLabels) {
    for (const [k, v] of Object.entries(baseLabels)) {
      if (
        typeof v !== 'string' ||
        k === PROJECT_LABEL_KEY ||
        k === PROJECT_ID_LABEL_KEY ||
        k === PROJECT_ROLE_LABEL_KEY ||
        k === PROJECT_THREAD_LABEL_KEY ||
        k === PROJECT_READONLY_LABEL_KEY ||
        k === VELA_SESSION_LABEL
      ) {
        continue
      }
      out[k] = v
    }
  }
  if (sessionId !== null) {
    out[VELA_SESSION_LABEL] = formatVelaSessionLabel(engine, sessionId)
    if (engine === 'pi' && piPath) out['pi.session_file'] = piPath
  } else {
    delete out['pi.session_file']
  }
  return out
}

export type ProjectTerminalReplacerDeps = {
  isDisposed: () => boolean
  runSerializedWithAuthFlush: <T>(fn: () => Promise<T>) => Promise<T>
  store: ProjectStore
  libraryService: ProjectLibraryService
  herdr: ProjectRuntimeHerdrHost
  rpcAuth: ProjectRpcAuthService
  tokenTracker: ProjectThreadTokenTracker
  sleepPolicy: ProjectSleepPolicy
  mcpSessionProvider?: ProjectMcpSessionProvider | null
  getDefaultBypassPermissions?: () => boolean
  getDefaultInjectHostContext?: () => boolean
  launchHome?: string
  idGenerator: () => string
  now: () => number
  onMainTerminalChanged: (slug: string, address: string) => void
  emit: (event: ProjectRuntimeEvent) => void
  reportBackgroundError: (cause: unknown) => void
}

async function prepareAndSpawnReplacement(params: {
  deps: ProjectTerminalReplacerDeps
  input: HerdrProjectTerminalReplacementInput
  project: ProjectRecord
  threadId: string
  role: 'main' | 'thread'
  argv: string[]
  cwd: string
  machine: string | null
  labels: Record<string, string>
  effectiveBypass: boolean | undefined
  managedTrustPolicy?: ManagedTrustPolicy
  beforeEnv?: () => Promise<void>
  onSpawnFailed: (ctx: {
    beforeSpawnRan: boolean
    bundle: MaterializedProjectSessionBundle | null
    mintedRawToken: string | undefined
  }) => Promise<void> | void
}): Promise<{ spawned: HerdrTerminal; mintedRawToken: string | undefined }> {
  const { deps, input } = params
  let beforeSpawnRan = false
  if (input.beforeSpawn) {
    await input.beforeSpawn()
    beforeSpawnRan = true
  }
  await params.beforeEnv?.()

  let mintedRawToken: string | undefined
  let bundle: MaterializedProjectSessionBundle | null = null
  const env = await buildProjectWakeEnv({
    project: params.project,
    threadId: params.threadId,
    role: params.role,
    engine: input.engine,
    machine: params.machine,
    agentDir: deps.store.root.agentDir,
    mcpSessionProvider: deps.mcpSessionProvider,
    machineExec: deps.herdr.client.machineExec?.bind(deps.herdr.client),
    injectHostContext:
      input.baseRunInput.injectHostContext ??
      deps.getDefaultInjectHostContext?.(),
    home: deps.launchHome,
    onTokenMinted: (tok) => {
      mintedRawToken = tok
    },
    onBundleReady: (b) => {
      bundle = b
    },
    now: deps.now,
  })
  const runInput: HerdrRunInput = {
    ...input.baseRunInput,
    argv: attachProjectSessionBundleToArgv(params.argv, input.engine, bundle),
    cwd: params.cwd,
    ...(params.machine ? { on: params.machine } : {}),
    env,
    labels: params.labels,
    background: true,
    keep: true,
    spaceId: undefined,
    ...(params.effectiveBypass !== undefined
      ? { bypassPermissions: params.effectiveBypass }
      : {}),
  }

  try {
    const spawned = await input.spawn(
      runInput,
      ...(params.managedTrustPolicy
        ? [{ managedTrustPolicy: params.managedTrustPolicy }]
        : []),
    )
    return { spawned, mintedRawToken }
  } catch (error) {
    await params.onSpawnFailed({ beforeSpawnRan, bundle, mintedRawToken })
    throw error
  }
}

async function replaceProjectMainTerminal(params: {
  deps: ProjectTerminalReplacerDeps
  detacher: SupersededTerminalDetacher
  input: HerdrProjectTerminalReplacementInput
  project: ProjectRecord
  rawAllowedFlags: readonly string[]
  effectiveBypass: boolean | undefined
}): Promise<HerdrTerminal> {
  const { deps, detacher, input, project, rawAllowedFlags, effectiveBypass } =
    params
  const { sourceTerminal } = input
  const layout = deps.store.layoutFor(project.slug)
  await ensurePrivateDir(layout.projectDir, {
    rootBoundary: deps.store.root.projectsRoot,
    mode: PRIVATE_DIR_MODE,
  })
  const linkedFolders = (
    await deps.libraryService.listLinkedFolders(project.slug).catch(() => [])
  ).filter((folder) => folder.exists)
  const localMounts =
    sourceTerminal.machine === null
      ? dedupeLocalPaths(
          [
            ...project.repos
              .filter((repo) => repo.machine === null)
              .map((repo) => repo.path),
            layout.libraryDir,
            ...linkedFolders.map((folder) => folder.hostPath),
          ],
          layout.workspaceDir,
          deps.launchHome,
        )
      : []

  const argv = buildReplacementArgv({
    engine: input.engine,
    sessionId: input.sessionId,
    piPath: input.piPath,
    rawAllowedFlags,
    mountDirs: localMounts,
    defaultTarget: project.engineDefaults.coordinator,
    effectiveBypass,
  })
  const nextMainThreadId = `main_${deps.idGenerator()}`
  const callerLabels = buildSanitizedCallerLabels(
    input.baseRunInput.labels,
    input.engine,
    input.sessionId,
    input.piPath,
  )
  const title = sanitizeHerdrTitle(
    callerLabels[HERDR_TITLE_LABEL]?.trim() ||
      sourceTerminal.labels[HERDR_TITLE_LABEL]?.trim() ||
      `${project.name} · Main`,
  )
  const labels = mergeProjectLabels(callerLabels, {
    [PROJECT_LABEL_KEY]: project.slug,
    [PROJECT_ID_LABEL_KEY]: project.id,
    [PROJECT_ROLE_LABEL_KEY]: 'main',
    [PROJECT_THREAD_LABEL_KEY]: nextMainThreadId,
    ...(title ? { [HERDR_TITLE_LABEL]: title } : {}),
  })

  const { spawned } = await prepareAndSpawnReplacement({
    deps,
    input,
    project,
    threadId: nextMainThreadId,
    role: 'main',
    argv,
    cwd: layout.workspaceDir,
    machine: sourceTerminal.machine,
    labels,
    effectiveBypass,
    managedTrustPolicy: {
      kind: 'vela_owned_project_dir',
      projectsRoot: deps.store.root.projectsRoot,
    },
    beforeEnv: () =>
      ensurePrivateDir(layout.workspaceDir, {
        rootBoundary: deps.store.root.projectsRoot,
        mode: PRIVATE_DIR_MODE,
      }),
    onSpawnFailed: async ({ beforeSpawnRan, bundle }) => {
      if (bundle) {
        await disposeProjectSessionBundle(
          deps.store.root.agentDir,
          bundle.sessionId,
        ).catch(() => {})
      }
      deps.rpcAuth.revokeThreadTokens(project.slug, nextMainThreadId)
      if (beforeSpawnRan) {
        deps.rpcAuth.revokeProjectRoleTokens(project.slug, 'main')
      }
    },
  })

  const updatedProject = await deps.store.updateProject(project.slug, {
    mainTerminalAddress: spawned.address,
  })
  deps.rpcAuth.revokeProjectRoleTokens(project.slug, 'main', nextMainThreadId)
  deps.onMainTerminalChanged(project.slug, spawned.address)
  detacher.forgetAddress(spawned.address)
  await detacher.detach(sourceTerminal, spawned.address)
  deps.sleepPolicy.touchActivity(spawned.address)
  deps.emit({ type: 'project_updated', project: updatedProject })
  return spawned
}

async function replaceProjectWorkerTerminal(params: {
  deps: ProjectTerminalReplacerDeps
  detacher: SupersededTerminalDetacher
  input: HerdrProjectTerminalReplacementInput
  project: ProjectRecord
  thread: ProjectThreadRef
  rawAllowedFlags: readonly string[]
  effectiveBypass: boolean | undefined
}): Promise<HerdrTerminal> {
  const {
    deps,
    detacher,
    input,
    project,
    thread,
    rawAllowedFlags,
    effectiveBypass,
  } = params
  const { sourceTerminal } = input
  const layout = deps.store.layoutFor(project.slug)
  const matchedRepoPath = thread.repoId
    ? project.repos.find((r) => r.id === thread.repoId)?.path
    : undefined
  const activeThread = (
    await ensureWakeWorktreeReady({
      project,
      thread,
      matchedRepoPath,
      worktreeService: deps.herdr.worktreeService,
      patchThread: (patch) =>
        deps.store.mutateThreads(project.slug, (existing) => {
          const idx = existing.findIndex((t) => t.id === thread.id)
          if (idx < 0) return { result: null }
          const cur = existing[idx]!
          const nextThread = applyThreadWakePatch(cur, patch, deps.now())
          if (!nextThread) return { result: cur }
          const next = [...existing]
          next[idx] = nextThread
          return { next, result: nextThread }
        }),
    })
  ).thread

  const machine = activeThread.machine ?? sourceTerminal.machine
  const wakeCwd =
    activeThread.worktreePath?.trim() ||
    activeThread.cwd?.trim() ||
    input.baseRunInput.cwd?.trim() ||
    (sourceTerminal.foreground?.cwd || sourceTerminal.cwd).trim() ||
    matchedRepoPath?.trim() ||
    layout.workspaceDir
  if (wakeCwd === layout.workspaceDir) {
    await ensurePrivateDir(layout.workspaceDir, {
      rootBoundary: deps.store.root.projectsRoot,
      mode: PRIVATE_DIR_MODE,
    })
  }
  const localMounts =
    machine === null
      ? dedupeLocalPaths([layout.libraryDir], wakeCwd, deps.launchHome)
      : []

  const argv = buildReplacementArgv({
    engine: input.engine,
    sessionId: input.sessionId,
    piPath: input.piPath,
    rawAllowedFlags,
    mountDirs: localMounts,
    defaultTarget: project.engineDefaults.defaultThread,
    effectiveBypass,
  })
  const sessionLabel =
    input.sessionId !== null
      ? formatVelaSessionLabel(input.engine, input.sessionId)
      : undefined
  const labels = mergeProjectLabels(
    buildSanitizedCallerLabels(
      input.baseRunInput.labels,
      input.engine,
      input.sessionId,
      input.piPath,
    ),
    buildProjectThreadLabels(project, activeThread, sessionLabel),
  )
  const managedTrustPolicy = resolveProjectThreadWakeTrustPolicy({
    worktreePath: activeThread.worktreePath,
    matchedRepoPath,
    wakeCwd,
    projectDir: layout.projectDir,
    workspaceDir: layout.workspaceDir,
    projectsRoot: deps.store.root.projectsRoot,
  })

  let prevBundleSnapshot: Awaited<
    ReturnType<typeof snapshotProjectSessionBundleConfig>
  > = null
  const { spawned, mintedRawToken } = await prepareAndSpawnReplacement({
    deps,
    input,
    project,
    threadId: activeThread.id,
    role: 'thread',
    argv,
    cwd: wakeCwd,
    machine,
    labels,
    effectiveBypass,
    managedTrustPolicy,
    beforeEnv: async () => {
      prevBundleSnapshot = await snapshotProjectSessionBundleConfig(
        deps.store.root.agentDir,
        projectSessionIdFor(project.slug, activeThread.id),
      ).catch(() => null)
    },
    onSpawnFailed: async ({ beforeSpawnRan, mintedRawToken: rawToken }) => {
      if (!beforeSpawnRan) {
        await restoreProjectSessionBundleConfig(prevBundleSnapshot)
      }
      const failedTokenId = deps.tokenTracker.recordRawToken(
        deps.rpcAuth,
        rawToken,
      )
      if (failedTokenId) {
        deps.rpcAuth.revokeToken(failedTokenId)
        deps.tokenTracker.forgetToken(
          project.slug,
          activeThread.id,
          failedTokenId,
        )
      }
      if (beforeSpawnRan) {
        deps.rpcAuth.revokeThreadTokens(project.slug, activeThread.id)
      }
    },
  })

  const newTokenId = deps.tokenTracker.recordRawToken(
    deps.rpcAuth,
    mintedRawToken,
  )
  if (newTokenId) {
    deps.tokenTracker.revokeSupersededThreadTokens(
      deps.rpcAuth,
      project.slug,
      activeThread.id,
      newTokenId,
    )
  } else {
    deps.rpcAuth.revokeThreadTokens(project.slug, activeThread.id)
  }

  const timestamp = deps.now()
  const nextDerived = deriveProjectThreadStatus(
    spawned,
    activeThread.status === 'done' ? 'working' : activeThread.status,
  )
  const effectiveSessionLabel =
    spawned.labels[VELA_SESSION_LABEL]?.trim() || sessionLabel
  const updatedThread = await mutateProjectThreadById(
    deps.store,
    project.slug,
    activeThread.id,
    (cur): ProjectThreadRef => {
      const next: ProjectThreadRef = {
        ...cur,
        terminalAddress: spawned.address,
        machine: spawned.machine,
        engine: input.engine,
        status: nextDerived.status,
        updatedAt: Math.max(timestamp, cur.updatedAt + 1),
      }
      if (effectiveSessionLabel) next.sessionLabel = effectiveSessionLabel
      else delete next.sessionLabel
      delete next.worktreeCleanedAt
      return next
    },
  )

  detacher.forgetAddress(spawned.address)
  await detacher.detach(sourceTerminal, spawned.address)
  deps.sleepPolicy.touchActivity(spawned.address, timestamp)
  deps.emit({
    type: 'thread_reopened',
    projectSlug: project.slug,
    thread: updatedThread,
  })
  return spawned
}

export type ProjectTerminalOwnerLeaseController = {
  readonly lease: TerminalOwnerLease
  readonly replacer: HerdrProjectTerminalReplacer
  readonly prepareReconcileSnapshot: (
    snapshot: HerdrSnapshot,
  ) => Promise<HerdrSnapshot>
  readonly clearPendingDetach: () => void
}

export function createProjectTerminalOwnerLease(
  deps: ProjectTerminalReplacerDeps & {
    wakeTerminal?: (address: string) => Promise<HerdrWakeTerminalResult | null>
  },
): ProjectTerminalOwnerLeaseController {
  const detacher = createSupersededTerminalDetacher({
    herdr: deps.herdr,
    sleepPolicy: deps.sleepPolicy,
    reportBackgroundError: deps.reportBackgroundError,
  })

  const replacer: HerdrProjectTerminalReplacer = async (
    input: HerdrProjectTerminalReplacementInput,
  ): Promise<HerdrTerminal | null> => {
    const { sourceTerminal } = input
    const labeledSlug = sourceTerminal.labels[PROJECT_LABEL_KEY]?.trim()
    const hasProjectLabel = Boolean(labeledSlug)
    if (deps.isDisposed()) {
      if (hasProjectLabel) {
        throw new Error(
          `Project runtime for "${labeledSlug}" is shutting down; cannot replace Project terminal "${sourceTerminal.address}".`,
        )
      }
      return null
    }
    assertNotReadonlyMain(sourceTerminal)

    const preTarget = await resolveProjectWakeTarget(
      deps.store,
      deps.herdr.client.getSnapshot(),
      sourceTerminal.address,
      sourceTerminal,
    )
    if (!preTarget && !hasProjectLabel) return null

    return await deps.runSerializedWithAuthFlush(async () => {
      if (deps.isDisposed()) {
        throw new Error(
          `Project runtime is shutting down; cannot replace Project terminal "${sourceTerminal.address}".`,
        )
      }
      if (detacher.isPendingSuperseded(sourceTerminal)) {
        throw new Error(
          `Project terminal "${sourceTerminal.address}" has already been superseded or detached; switch to the active Project session instead.`,
        )
      }
      const target = await resolveProjectWakeTarget(
        deps.store,
        deps.herdr.client.getSnapshot(),
        sourceTerminal.address,
        sourceTerminal,
      )
      if (!target) {
        if (labeledSlug) {
          const maybeProject = await deps.store
            .getProject(labeledSlug)
            .catch(() => null)
          assertNotReadonlyMain(sourceTerminal, maybeProject)
          if (!maybeProject) {
            throw new Error(
              `Project "${labeledSlug}" no longer exists; cannot replace terminal "${sourceTerminal.address}".`,
            )
          }
          if (maybeProject.archived) {
            throw new Error(
              `Project "${maybeProject.slug}" is archived. Unarchive it before resuming or modifying its terminals.`,
            )
          }
        }
        throw new Error(
          `Project terminal "${sourceTerminal.address}" has already been superseded or detached; switch to the active Project session instead.`,
        )
      }

      assertNotReadonlyMain(sourceTerminal, target.project)
      if (target.project.archived) {
        throw new Error(
          `Project "${target.project.slug}" is archived. Unarchive it before resuming or modifying its terminals.`,
        )
      }

      const sourceArgv = sourceTerminal.foreground?.argv.length
        ? sourceTerminal.foreground.argv
        : sourceTerminal.argv
      const rawAllowedFlags = extractAllowedLaunchFlags(
        input.engine,
        sourceArgv,
      )
      const effectiveBypass = resolveReplacementBypass(
        input,
        rawAllowedFlags,
        deps.getDefaultBypassPermissions?.(),
      )

      if (target.kind === 'main') {
        return await replaceProjectMainTerminal({
          deps,
          detacher,
          input,
          project: target.project,
          rawAllowedFlags,
          effectiveBypass,
        })
      }
      return await replaceProjectWorkerTerminal({
        deps,
        detacher,
        input,
        project: target.project,
        thread: target.thread,
        rawAllowedFlags,
        effectiveBypass,
      })
    })
  }

  const lease: TerminalOwnerLease = {
    id: 'projects',
    ownsTerminal: (terminal) =>
      Boolean(terminal.labels[PROJECT_LABEL_KEY]?.trim()),
    replaceTerminal: replacer,
    ...(deps.wakeTerminal ? { wakeTerminal: deps.wakeTerminal } : {}),
  }

  return {
    lease,
    replacer,
    prepareReconcileSnapshot: (snapshot) =>
      detacher.prepareReconcileSnapshot(snapshot),
    clearPendingDetach: () => detacher.clear(),
  }
}
