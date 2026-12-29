/**
 * Unified `ProjectRuntime` terminal-replacement bridge for Herdr lifecycle
 * operations (`rewind`, `disconnected` relaunch, `finished` resume, and
 * `permission` restart-resume) (#1325).
 *
 * Centralizes scoped `VELA_PROJECT_TOKEN` minting + disk flush, `--add-dir`
 * repository/project mounts, managed directory trust, cleaned-worktree
 * recreation, `project.json` / `threads.json` binding updates, and superseded
 * terminal label cleanup so replaced Project terminals never hit `401` or
 * spawn phantom duplicate threads during reconciliation.
 */

import {
  HERDR_TITLE_LABEL,
  type HerdrSnapshot,
  type HerdrTerminal,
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
import { ensurePrivateDir, PRIVATE_DIR_MODE } from './atomic-fs.ts'
import type { ProjectHandoffService } from './handoff.ts'
import type {
  ProjectMcpSessionProvider,
  ProjectRemoteApiProvider,
} from './launcher.ts'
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
  if (
    project &&
    project.mainTerminalAddress !== terminal.address &&
    (project.previousMainSessions ?? []).some(
      (entry) => entry.terminalAddress === terminal.address,
    )
  ) {
    return true
  }
  return false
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

function collectExistingAddDirs(flags: readonly string[]): Set<string> {
  const dirs = new Set<string>()
  for (let i = 0; i < flags.length; i++) {
    const tok = flags[i]!
    if (tok === '--add-dir') {
      while (i + 1 < flags.length && !flags[i + 1]!.startsWith('-')) {
        dirs.add(flags[++i]!)
      }
    } else if (tok.startsWith('--add-dir=')) {
      const val = tok.slice('--add-dir='.length).trim()
      if (val) dirs.add(val)
    }
  }
  return dirs
}

function appendMissingResumeMounts(
  engine: ResumableEngineId,
  flags: readonly string[],
  mountDirs: readonly string[],
): string[] {
  // `codex resume` rejects `--add-dir`; `pi` and `vela` have no `--add-dir` CLI flag.
  if (
    engine === 'codex' ||
    !ENGINE_CLI_CAPABILITIES[engine].supportsAddDir ||
    mountDirs.length === 0
  ) {
    return [...flags]
  }
  const existing = collectExistingAddDirs(flags)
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
  sourceTerminal: HerdrTerminal
  mountDirs: readonly string[]
  defaultModel?: string
  defaultEffort?: string
  effectiveBypass: boolean | undefined
}): { argv: string[]; rawAllowedFlags: string[] } {
  const sourceArgv = params.sourceTerminal.foreground?.argv.length
    ? params.sourceTerminal.foreground.argv
    : params.sourceTerminal.argv
  const rawAllowedFlags = extractAllowedLaunchFlags(params.engine, sourceArgv)

  if (params.sessionId !== null) {
    const permissionCleaned =
      params.effectiveBypass !== undefined
        ? stripPermissionOverrideFlags(rawAllowedFlags)
        : rawAllowedFlags
    const withMounts = appendMissingResumeMounts(
      params.engine,
      permissionCleaned,
      params.mountDirs,
    )
    return {
      rawAllowedFlags,
      argv: buildResumedEngineArgv(
        params.engine,
        params.sessionId,
        withMounts,
        params.piPath,
      ),
    }
  }

  return {
    rawAllowedFlags,
    argv: buildProjectEngineArgv({
      target: {
        engine: params.engine,
        ...(params.defaultModel ? { model: params.defaultModel } : {}),
        ...(params.defaultEffort ? { effort: params.defaultEffort } : {}),
      },
      mountDirs: params.mountDirs,
      bypassPermissions: params.effectiveBypass,
    }).argv,
  }
}

function resolveReplacementBypass(params: {
  input: HerdrProjectTerminalReplacementInput
  rawAllowedFlags: readonly string[]
  defaultBypass: boolean | undefined
}): boolean | undefined {
  const explicitCallerMode = params.input.baseRunInput.labels?.[
    PERMISSION_MODE_LABEL
  ]
    ?.trim()
    .toLowerCase()
  if (explicitCallerMode === 'ask') return false
  if (explicitCallerMode === 'bypass') return true
  return resolveWakeBypassPermissions(
    params.input.sourceTerminal,
    params.rawAllowedFlags,
    params.input.baseRunInput.bypassPermissions ?? params.defaultBypass,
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
      if (typeof v !== 'string') continue
      if (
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
    if (engine === 'pi' && piPath) {
      out['pi.session_file'] = piPath
    }
  } else {
    delete out['pi.session_file']
  }
  return out
}

export type ProjectTerminalReplacementController = {
  readonly replacer: HerdrProjectTerminalReplacer
  readonly prepareReconcileSnapshot: (
    snapshot: HerdrSnapshot,
  ) => Promise<HerdrSnapshot>
  readonly clearPendingDetach: () => void
}

export function createProjectTerminalReplacer(deps: {
  isDisposed: () => boolean
  runSerializedWithAuthFlush: <T>(fn: () => Promise<T>) => Promise<T>
  store: ProjectStore
  libraryService: ProjectLibraryService
  herdr: ProjectRuntimeHerdrHost
  rpcAuth: ProjectRpcAuthService
  tokenTracker: ProjectThreadTokenTracker
  handoff: ProjectHandoffService
  sleepPolicy: ProjectSleepPolicy
  remoteApiProvider: ProjectRemoteApiProvider
  mcpSessionProvider?: ProjectMcpSessionProvider | null
  getDefaultBypassPermissions?: () => boolean
  getDefaultInjectHostContext?: () => boolean
  launchHome?: string
  idGenerator: () => string
  now: () => number
  onMainTerminalChanged: (slug: string, address: string) => void
  emit: (event: ProjectRuntimeEvent) => void
  reportBackgroundError: (cause: unknown) => void
}): ProjectTerminalReplacementController {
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

    const preSnapshot = deps.herdr.client.getSnapshot()
    const preTarget = await resolveProjectWakeTarget(
      deps.store,
      preSnapshot,
      sourceTerminal.address,
      sourceTerminal,
    )
    if (!preTarget && !hasProjectLabel) {
      return null
    }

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
      const snapshot = deps.herdr.client.getSnapshot()
      const target = await resolveProjectWakeTarget(
        deps.store,
        snapshot,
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

      const project = target.project
      const layout = deps.store.layoutFor(project.slug)
      const sourceArgv = sourceTerminal.foreground?.argv.length
        ? sourceTerminal.foreground.argv
        : sourceTerminal.argv
      const initialFlags = extractAllowedLaunchFlags(input.engine, sourceArgv)
      const effectiveBypass = resolveReplacementBypass({
        input,
        rawAllowedFlags: initialFlags,
        defaultBypass: deps.getDefaultBypassPermissions?.(),
      })

      if (target.kind === 'main') {
        await ensurePrivateDir(layout.projectDir, {
          rootBoundary: deps.store.root.projectsRoot,
          mode: PRIVATE_DIR_MODE,
        })
        const linkedFolders = (
          await deps.libraryService
            .listLinkedFolders(project.slug)
            .catch(() => [])
        ).filter((folder) => folder.exists)
        const localRepos = project.repos.filter((repo) => repo.machine === null)
        const isLocalMain = sourceTerminal.machine === null
        const localMounts = isLocalMain
          ? dedupeLocalPaths(
              [
                ...localRepos.map((repo) => repo.path),
                layout.libraryDir,
                ...linkedFolders.map((folder) => folder.hostPath),
              ],
              layout.workspaceDir,
              deps.launchHome,
            )
          : []

        const coordinatorDefaults = project.engineDefaults.coordinator
        const sameCoordinatorEngine =
          coordinatorDefaults.engine === input.engine
        const { argv } = buildReplacementArgv({
          engine: input.engine,
          sessionId: input.sessionId,
          piPath: input.piPath,
          sourceTerminal,
          mountDirs: localMounts,
          defaultModel: sameCoordinatorEngine
            ? coordinatorDefaults.model
            : undefined,
          defaultEffort: sameCoordinatorEngine
            ? coordinatorDefaults.effort
            : undefined,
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

        let mainBeforeSpawnRan = false
        if (input.beforeSpawn) {
          await input.beforeSpawn()
          mainBeforeSpawnRan = true
        }
        await ensurePrivateDir(layout.workspaceDir, {
          rootBoundary: deps.store.root.projectsRoot,
          mode: PRIVATE_DIR_MODE,
        })
        const effectiveInjectHostContext =
          input.baseRunInput.injectHostContext ??
          deps.getDefaultInjectHostContext?.()
        let mainBundle: MaterializedProjectSessionBundle | null = null
        const env = await buildProjectWakeEnv({
          project,
          threadId: nextMainThreadId,
          role: 'main',
          engine: input.engine,
          machine: sourceTerminal.machine,
          agentDir: deps.store.root.agentDir,
          projectsSockFile: deps.store.root.projectsSockFile,
          mcpSessionProvider: deps.mcpSessionProvider,
          machineExec: deps.herdr.client.machineExec?.bind(deps.herdr.client),
          injectHostContext: effectiveInjectHostContext,
          home: deps.launchHome,
          remoteApiProvider: deps.remoteApiProvider,
          onBundleReady: (bundle) => {
            mainBundle = bundle
          },
          now: deps.now,
        })
        const mainArgv = attachProjectSessionBundleToArgv(
          argv,
          input.engine,
          mainBundle,
        )

        let spawned: HerdrTerminal
        try {
          spawned = await input.spawn(
            {
              ...input.baseRunInput,
              argv: mainArgv,
              cwd: layout.workspaceDir,
              ...(sourceTerminal.machine ? { on: sourceTerminal.machine } : {}),
              env,
              labels,
              background: true,
              keep: true,
              spaceId: undefined,
              ...(effectiveBypass !== undefined
                ? { bypassPermissions: effectiveBypass }
                : {}),
            },
            {
              managedTrustPolicy: {
                kind: 'vela_owned_project_dir',
                projectsRoot: deps.store.root.projectsRoot,
              },
            },
          )
        } catch (error) {
          if (mainBundle) {
            await disposeProjectSessionBundle(
              deps.store.root.agentDir,
              (mainBundle as MaterializedProjectSessionBundle).sessionId,
            ).catch(() => {})
          }
          deps.rpcAuth.revokeThreadTokens(project.slug, nextMainThreadId)
          if (mainBeforeSpawnRan) {
            deps.rpcAuth.revokeProjectRoleTokens(project.slug, 'main')
          }
          throw error
        }

        const updatedProject = await deps.store.updateProject(project.slug, {
          mainTerminalAddress: spawned.address,
        })
        deps.rpcAuth.revokeProjectRoleTokens(
          project.slug,
          'main',
          nextMainThreadId,
        )
        deps.onMainTerminalChanged(project.slug, spawned.address)
        detacher.forgetAddress(spawned.address)
        await detacher.detach(sourceTerminal, spawned.address)
        deps.sleepPolicy.touchActivity(spawned.address)
        deps.emit({ type: 'project_updated', project: updatedProject })
        return spawned
      }

      // Worker thread replacement
      const matchedRepoPath = target.thread.repoId
        ? project.repos.find((r) => r.id === target.thread.repoId)?.path
        : undefined
      const ensured = await ensureWakeWorktreeReady({
        project,
        thread: target.thread,
        matchedRepoPath,
        worktreeService: deps.herdr.worktreeService,
        patchThread: (patch) =>
          deps.store.mutateThreads(project.slug, (existing) => {
            const idx = existing.findIndex((t) => t.id === target.thread.id)
            if (idx < 0) return { result: null }
            const cur = existing[idx]!
            const nextThread = applyThreadWakePatch(cur, patch, deps.now())
            if (!nextThread) return { result: cur }
            const next = [...existing]
            next[idx] = nextThread
            return { next, result: nextThread }
          }),
      })
      const activeThread = ensured.thread
      const machine = activeThread.machine ?? sourceTerminal.machine
      const isLocalWorker = machine === null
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
      const localMounts = isLocalWorker
        ? dedupeLocalPaths([layout.libraryDir], wakeCwd, deps.launchHome)
        : []

      const workerDefaults = project.engineDefaults.defaultThread
      const sameWorkerEngine = workerDefaults.engine === input.engine
      const { argv } = buildReplacementArgv({
        engine: input.engine,
        sessionId: input.sessionId,
        piPath: input.piPath,
        sourceTerminal,
        mountDirs: localMounts,
        defaultModel: sameWorkerEngine ? workerDefaults.model : undefined,
        defaultEffort: sameWorkerEngine ? workerDefaults.effort : undefined,
        effectiveBypass,
      })

      const sessionLabel =
        input.sessionId !== null
          ? formatVelaSessionLabel(input.engine, input.sessionId)
          : undefined
      const callerLabels = buildSanitizedCallerLabels(
        input.baseRunInput.labels,
        input.engine,
        input.sessionId,
        input.piPath,
      )
      const labels = mergeProjectLabels(
        callerLabels,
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

      let workerBeforeSpawnRan = false
      if (input.beforeSpawn) {
        await input.beforeSpawn()
        workerBeforeSpawnRan = true
      }
      let mintedRawToken: string | undefined
      let workerBundle: MaterializedProjectSessionBundle | null = null
      const prevBundleSnapshot = await snapshotProjectSessionBundleConfig(
        deps.store.root.agentDir,
        projectSessionIdFor(project.slug, activeThread.id),
      ).catch(() => null)
      const effectiveInjectHostContext =
        input.baseRunInput.injectHostContext ??
        deps.getDefaultInjectHostContext?.()
      const env = await buildProjectWakeEnv({
        project,
        threadId: activeThread.id,
        role: 'thread',
        engine: input.engine,
        machine,
        agentDir: deps.store.root.agentDir,
        projectsSockFile: deps.store.root.projectsSockFile,
        mcpSessionProvider: deps.mcpSessionProvider,
        machineExec: deps.herdr.client.machineExec?.bind(deps.herdr.client),
        injectHostContext: effectiveInjectHostContext,
        home: deps.launchHome,
        remoteApiProvider: deps.remoteApiProvider,
        onTokenMinted: (tok) => {
          mintedRawToken = tok
        },
        onBundleReady: (bundle) => {
          workerBundle = bundle
        },
        now: deps.now,
      })
      const workerArgv = attachProjectSessionBundleToArgv(
        argv,
        input.engine,
        workerBundle,
      )
      const newTokenId = deps.tokenTracker.recordRawToken(
        deps.rpcAuth,
        mintedRawToken,
      )

      let spawned: HerdrTerminal
      try {
        spawned = await input.spawn(
          {
            ...input.baseRunInput,
            argv: workerArgv,
            cwd: wakeCwd,
            ...(machine ? { on: machine } : {}),
            env,
            labels,
            background: true,
            keep: true,
            spaceId: undefined,
            ...(effectiveBypass !== undefined
              ? { bypassPermissions: effectiveBypass }
              : {}),
          },
          ...(managedTrustPolicy ? [{ managedTrustPolicy }] : []),
        )
      } catch (error) {
        if (!workerBeforeSpawnRan) {
          await restoreProjectSessionBundleConfig(prevBundleSnapshot)
        }
        if (newTokenId) {
          deps.rpcAuth.revokeToken(newTokenId)
          deps.tokenTracker.forgetToken(
            project.slug,
            activeThread.id,
            newTokenId,
          )
        }
        if (workerBeforeSpawnRan) {
          deps.rpcAuth.revokeThreadTokens(project.slug, activeThread.id)
        }
        throw error
      }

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
          if (effectiveSessionLabel) {
            next.sessionLabel = effectiveSessionLabel
          } else {
            delete next.sessionLabel
          }
          delete next.worktreeCleanedAt
          return next
        },
      )

      detacher.forgetAddress(spawned.address)
      await detacher.detach(sourceTerminal, spawned.address)
      deps.sleepPolicy.touchActivity(spawned.address, timestamp)
      await deps.handoff.syncActiveWork(project.slug).catch(() => {})
      deps.emit({
        type: 'thread_reopened',
        projectSlug: project.slug,
        thread: updatedThread,
      })
      return spawned
    })
  }

  return {
    replacer,
    prepareReconcileSnapshot: (snapshot) =>
      detacher.prepareReconcileSnapshot(snapshot),
    clearPendingDetach: () => detacher.clear(),
  }
}
