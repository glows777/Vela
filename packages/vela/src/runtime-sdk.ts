import { mkdtempSync, rmSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { loadOwnerRuntimeConfig } from './config/index.ts'
import { registerCliRecovery } from './daemon/cli-recovery.ts'
import { registerRuntimeSettingsHooksResolver } from './daemon/settings-discovery.ts'
import { openDatabase } from './db/index.ts'
import { savedTrust, saveTrust } from './db/trust.ts'
import { defaultAgentDir } from './driver/config/paths.ts'
import { createVelaAgentDriver } from './driver/runtime-adapter.ts'
import {
  fileCredentialStore,
  memoryCredentialStore,
} from './providers/auth/store.ts'
import { ModelRegistry } from './providers/models/index.ts'
import {
  EnvironmentRegistry,
  extractGithubRepositories,
  hasChannelEnabledInDb,
  isChannelEnabledInDb,
  SqliteOAuthRegistrationStore,
  setChannelEnabledInDb,
  VelaRuntimeEngine,
} from './runtime/index.ts'
import { MemoryRegistry } from './runtime/memory/index.ts'
import { updateControls } from './runtime/update-admission.ts'
import { sessionBranchControls } from './runtime-sdk-branching.ts'
import {
  computeRuntimeConfigState,
  createRuntimeConfigController,
} from './runtime-sdk-config.ts'
import { createDriverCatalog } from './runtime-sdk-drivers.ts'
import { createEnvironmentSettings } from './runtime-sdk-environment-settings.ts'
import {
  checkPendingLarkOutboxDeliveries,
  createLazyRuntimeMcpAdapter,
  createSpecialModelResolver,
  enrichLarkBindingsWithTimezone,
  isLarkBoundProject,
  resolveEffectiveLarkRoutineTimezone,
  resolveValidatedLarkTimezone,
  seedEphemeralDbFromOwner,
  trySteerSessionInboxEvent,
} from './runtime-sdk-helpers.ts'
import { createProjectSettings } from './runtime-sdk-project-settings.ts'
import { createSessionQueries } from './runtime-sdk-session-queries.ts'
import type {
  CreateRuntimeOptions,
  LocalVelaRuntime,
  VelaRuntime,
} from './runtime-sdk-types.ts'
import { createWorktreeSessionControl } from './runtime-sdk-worktree-sessions.ts'
import { defaultDocsPaths } from './shared/docs-paths.ts'
import { silentLogger } from './shared/logger.ts'

export type {
  CreateRuntimeOptions,
  LiveReplyBlock,
  LiveToolSnapshot,
  LiveTurnDeltaOp,
  LiveTurnPatch,
  LiveTurnPatchEvent,
  LiveTurnPatchListener,
  LiveTurnSnapshot,
  LiveTurnState,
  LiveTurnStatus,
  LocalVelaRuntime,
  RuntimeLarkDiscoveryGroup,
  RuntimeLarkSetupInput,
  RuntimeModelSetupInput,
  RuntimePromptInput,
  RuntimeRecoverySummary,
  RuntimeSettingsLarkState,
  RuntimeSettingsModel,
  RuntimeSettingsProvider,
  RuntimeSettingsState,
  VelaRuntime,
} from './runtime-sdk-types.ts'

/**
 * Creates an in-process `LocalVelaRuntime` backed by `<agentDir>/vela.db` (or `:memory:` when `ephemeral: true`).
 * Implements the same `VelaRuntime` contract that `connectRuntime()` exposes over `vela-ipc.sock`.
 */
export function createRuntime(
  options: CreateRuntimeOptions = {},
): LocalVelaRuntime {
  const logger = options.logger ?? silentLogger
  const isEphemeral = options.ephemeral === true
  const isEphemeralDb = isEphemeral || options.ephemeralSessions === true
  const hostEnv = options.hostEnv ?? {}
  const homeDir = resolve(hostEnv.HOME || homedir())
  const transientAgentDir =
    isEphemeral && !options.agentDir
      ? mkdtempSync(join(tmpdir(), 'vela-runtime-'))
      : undefined
  const transientSpillRoot = isEphemeralDb
    ? mkdtempSync(join(tmpdir(), 'vela-spill-'))
    : undefined
  const agentDir = resolve(
    options.agentDir ?? transientAgentDir ?? defaultAgentDir(hostEnv),
  )
  const ownsDb = !options.db
  const db =
    options.db ??
    openDatabase({
      path: isEphemeralDb ? ':memory:' : join(agentDir, 'vela.db'),
    })
  if (isEphemeralDb && !isEphemeral && !options.db) {
    seedEphemeralDbFromOwner(db, agentDir)
  }

  try {
    const authPath = join(agentDir, 'auth.json')
    const initial = computeRuntimeConfigState({
      agentDir,
      hostEnv,
      homeDir,
      isEphemeral,
      options,
    })
    if (
      !isEphemeral &&
      initial.ownerConfig.lark?.runInApp === false &&
      !hasChannelEnabledInDb(db, 'lark')
    ) {
      setChannelEnabledInDb(db, 'lark', false)
    }
    const credentials =
      options.credentials ??
      (isEphemeral ? memoryCredentialStore() : fileCredentialStore(authPath))
    const registrations = new SqliteOAuthRegistrationStore(db)
    const models = new ModelRegistry(
      initial.providers,
      credentials,
      registrations,
      { blockLocalOnlyOAuth: options.allowLocalOnlyOAuth === false },
    )
    const environments =
      options.environments instanceof EnvironmentRegistry
        ? options.environments
        : new EnvironmentRegistry({
            dataDir: agentDir,
            environments:
              options.environments ??
              (isEphemeral ? undefined : initial.ownerConfig.environments),
            hostEnv,
          })
    const mcpAdapter =
      options.mcp === false
        ? undefined
        : createLazyRuntimeMcpAdapter(hostEnv, logger, isEphemeral)

    let closeDriverSession: ((sid: string) => Promise<void>) | undefined
    let trySteerDriverInboxEvent: Parameters<
      typeof trySteerSessionInboxEvent
    >[0]['trySteerDriverInboxEvent']
    const engine: VelaRuntimeEngine = new VelaRuntimeEngine({
      db,
      agentDir,
      environments,
      ownerWorktreeSettings: () =>
        isEphemeral ? {} : loadOwnerRuntimeConfig(agentDir, hostEnv).settings,
      createChild: (input, publish) => worktreeSessions.create(input, publish),
      ensureWorktreeWake: (id) => worktreeSessions.ensureWake(id),
      drivers: options.drivers,
      resolveDriver: (selected = configController.getDefaultDriver()) =>
        driverCatalog.resolve(selected),
      ignoredChannels: options.ignoredChannels,
      onRestartSession: (sid) => closeDriverSession?.(sid),
      trySteerInboxEvent: (sid, inboxEventId, text, images): Promise<boolean> =>
        trySteerSessionInboxEvent({
          db,
          sid,
          inboxEventId,
          text,
          images,
          steerEngineSession: (s, t, img, skip): Promise<boolean> =>
            engine.steerSession(s, t, img, skip),
          getDriver: (name) => engine.getDriver(name),
          trySteerDriverInboxEvent,
        }),
      logger,
    })

    const onBeforeExtensionImport = async () => {
      const { registerExtensionHostModules } = await import(
        './driver/config/extensions.ts'
      )
      registerExtensionHostModules({
        '@glows777/vela/extension-api': () => import('./extension-api.ts'),
        zod: () => import('zod'),
      })
    }

    const {
      sessions: worktreeSessions,
      forkWorkspaces,
      prompt: worktreePrompt,
      diff,
      worktrees,
      removeProject,
    } = createWorktreeSessionControl(engine, logger)
    const memoryRegistry = new MemoryRegistry(logger)
    const projectSettings = createProjectSettings(engine, memoryRegistry)
    const explicitExtensions = options.extensions
    const velaDriver = createVelaAgentDriver(
      {
        memoryRegistry,
        worktreeMetadata: (id) => worktrees.get(id),
        createChild: worktreeSessions.create,
        db,
        agentDir,
        blobs: engine.blobs,
        environments: engine.environments,
        timers: engine.timers,
        subscriptions: engine.subscriptions,
        eventBus: engine.eventBus,
        wakeSession: (sid) => engine.scheduleSession(sid),
        flushOutbox: () => {
          void engine.outbox.flushOnce().catch(() => {})
        },
        isSessionBusy: (sid) => engine.isSessionBusy(sid),
        mcp: mcpAdapter,
        defaultModel: options.defaultModel ?? initial.ownerConfig.model,
        defaultThinkingLevel:
          options.defaultThinkingLevel ?? initial.ownerConfig.thinkingLevel,
        providers: initial.providers,
        rawConfigProviders: initial.configProviders,
        credentials,
        registrations,
        models,
        shellPath: initial.ownerConfig.shellPath,
        explicitShellPath: options.shellPath,
        limits: initial.limits,
        explicitLimits: options.limits,
        tools: options.tools,
        defaultTools: initial.ownerConfig.tools,
        extensionConfig: initial.extensionConfig,
        extensions: initial.ownerConfig.extensions,
        explicitExtensions: explicitExtensions?.length
          ? explicitExtensions
          : undefined,
        enabledModels: initial.ownerConfig.enabledModels,
        githubRepositories: extractGithubRepositories(
          initial.ownerConfig.webhooks,
        ),
        getChannelTools: (sid, runId) =>
          engine.getChannelToolsForSession(sid, runId),
        getChannelTimezone: (channel) =>
          engine.channelAdapter(channel)?.timezone,
        hostEnv,
        docsPaths: options.docs ?? defaultDocsPaths(),
        systemPrompt: options.systemPrompt,
        appendSystemPrompt: options.appendSystemPrompt,
        contextFiles: options.contextFiles,
        skills: options.skills,
        homeDir,
        hostSkillDirs: initial.hostSkillDirs,
        promptTemplates: options.promptTemplates,
        offline: options.offline,
        dreamEnabled: initial.dreamEnabled,
        autoCompaction: initial.ownerConfig.autoCompaction,
        explicitAutoCompaction: options.autoCompaction,
        trustOverride: options.trustOverride,
        toolApprovalCheck: options.toolApprovalCheck,
        resolveSpecialModel: createSpecialModelResolver(),
        spillRoot: transientSpillRoot,
        onBeforeExtensionImport,
        logger,
      },
      forkWorkspaces,
    )
    engine.registerDriver(velaDriver)
    const driverCatalog = createDriverCatalog(
      engine,
      initial.ownerConfig,
      hostEnv,
      models,
      worktreeSessions.create,
      logger,
      forkWorkspaces,
    )
    closeDriverSession = async (sid) => {
      await engine
        .getDriver(engine.sessions.get(sid)?.driver ?? 'vela')
        ?.control?.closeSession?.(sid)
    }
    trySteerDriverInboxEvent = (sid, inboxEventId, text, images) =>
      velaDriver.control.steerInboxEvent(sid, inboxEventId, text, images)

    let disposing: Promise<void> | undefined
    const configController = createRuntimeConfigController({
      agentDir,
      hostEnv,
      homeDir,
      isEphemeral,
      options,
      logger,
      initial,
      environments,
      models,
      credentials,
      registrations,
      driverCatalog,
      reloadDriverConfig: (next) => velaDriver.control.reloadConfig(next),
      isDisposing: () => Boolean(disposing),
    })
    const { maybeRefreshConfig, withRefresh } = configController

    const hasPendingOutboxDeliveries = (chatId?: string): boolean =>
      checkPendingLarkOutboxDeliveries(db, chatId)

    let settingsApiPromise: Promise<VelaRuntime['settings']> | undefined
    const getSettingsApi = (): Promise<VelaRuntime['settings']> => {
      settingsApiPromise ??= import('./daemon/settings-discovery.ts').then(
        (svc) =>
          svc.createRuntimeSettingsApi({
            agentDir,
            hostEnv,
            runtime: runtimeHandle,
            ephemeral: isEphemeral,
            credentials,
            hasCustomCredentials: options.credentials !== undefined,
            extraProviders: options.providers,
            blockLocalOnlyOAuth: options.allowLocalOnlyOAuth === false,
            directModel: Boolean(options.defaultModel),
            isLarkLoaded: options.isLarkLoaded,
            isLarkEnabledInDb: () => isChannelEnabledInDb(db, 'lark'),
            getLarkConfigError: options.getLarkConfigError,
            pauseLark: options.onPauseLarkForDiscovery,
            resumeLark: options.onResumeLarkFromDiscovery,
            createDiscoveryTransport: options.onCreateLarkDiscoveryTransport,
            verifyCredentials: options.onVerifyLarkCredentials,
            hasPendingOutboxDeliveries,
          }),
      )
      return settingsApiPromise
    }

    const runtimeHandle: LocalVelaRuntime = {
      agentDir: engine.agentDir,
      ready: () => velaDriver.control.ready(),
      extensionErrors: withRefresh(() => velaDriver.control.extensionErrors()),
      reloadConfig: () => configController.reloadConfig(true),
      drivers: {
        list: withRefresh(() => driverCatalog.list()),
        models: withRefresh((id, opts) => driverCatalog.models(id, opts)),
      },
      environments: createEnvironmentSettings(engine, memoryRegistry, options),
      memory: projectSettings.memory,
      worktrees,
      projects: {
        ...projectSettings.projects,
        list: async (opts) => engine.projects.list(opts),
        get: async (id) => engine.projects.get(id),
        ensureHub: async (id) => engine.projects.ensureHub(id),
        getByCwd: async (cwd) => engine.projects.getByCwd(cwd),
        create: withRefresh((input) => engine.projects.create(input), true),
        update: withRefresh(
          (id, patch) => engine.projects.update(id, patch),
          true,
        ),
        remove: removeProject,
      },
      trust: {
        check: async (location) =>
          savedTrust(db, location, engine.environments.dataDir),
        approve: async (location, trusted) => {
          saveTrust(db, location, trusted, engine.environments.dataDir)
        },
      },
      oauthRegistrations: {
        get: async (provider) => registrations.get(provider),
        set: async (provider, reg) => registrations.set(provider, reg),
        delete: async (provider) => registrations.delete(provider),
      },
      sessions: {
        ...createSessionQueries(engine),
        diff,
        list: async (opts) => engine.sessions.list(opts),
        get: async (id) => engine.sessions.get(id),
        create: withRefresh(
          (input) =>
            worktreeSessions.create(input ?? {}, (child, id) =>
              engine.sessions.create(child, id),
            ),
          true,
        ),
        setArchived: async (id, archived) =>
          worktreeSessions.setArchived(id, archived),
        rename: async (id, name) => engine.sessions.rename(id, name),
        delete: (id, opts) => worktreeSessions.remove(id, opts?.force),
        reset: (id) => engine.restartSession(id),
        status: async (id) => engine.sessions.status(id),
        getLiveState: async (sessionId) => engine.getLiveState(sessionId),
        subscribeLiveState: (listener) => engine.subscribeLiveState(listener),
        configure: async (sessionId, override) => {
          const isClearing = !override || Object.keys(override).length === 0
          if (!isClearing) await maybeRefreshConfig()
          await velaDriver.control.configure(sessionId, override)
        },
        ...sessionBranchControls(
          engine,
          velaDriver.control,
          forkWorkspaces,
          maybeRefreshConfig,
        ),
        compact: withRefresh((sessionId, instructions) =>
          velaDriver.control.compact(sessionId, instructions),
        ),
        inspect: withRefresh((sessionId, opts) =>
          velaDriver.control.inspect(sessionId, opts),
        ),
        execBash: withRefresh((sessionId, command, opts) => {
          engine.admission.assertNotBranching(sessionId)
          return worktreeSessions.withShell(sessionId, () =>
            velaDriver.control.execBash(sessionId, command, opts),
          )
        }),
        abortBash: async (sessionId) => velaDriver.control.abortBash(sessionId),
        runCommand: withRefresh((sessionId, input) =>
          velaDriver.control.runCommand(sessionId, input),
        ),
        clearQueue: async (sessionId) =>
          velaDriver.control.clearQueue(sessionId),
        export: (sessionId, format, outputPath, baseCwd) =>
          velaDriver.control.exportSession(
            sessionId,
            format,
            outputPath,
            baseCwd,
          ),
      },
      prompt: withRefresh((id, input) => worktreePrompt(id, input)),
      steer: async (id, text, images, opts) => {
        const token = opts?.clientMessageId
        await engine.steerSession(id, text, images, false, token)
      },
      stop: (sessionId, reason, opts) =>
        engine.stopSession(sessionId, reason, opts),
      waitForIdle: (sessionId) => engine.waitForIdle(sessionId),
      jobs: {
        list: async (sessionId) => velaDriver.control.listJobs(sessionId),
        stop: (sessionId, jobId) =>
          velaDriver.control.stopJob(sessionId, jobId),
        promoteForeground: (sessionId, toolCallId) =>
          velaDriver.control.promoteForeground(sessionId, toolCallId),
      },
      approvals: {
        list: async (sessionId) => engine.listPendingApprovals(sessionId),
        resolve: async (input) => engine.resolveApproval(input),
      },
      timers: {
        list: async (filter) => {
          if (isLarkBoundProject(db, filter?.projectId)) {
            await maybeRefreshConfig()
            const larkConfig = configController.getLarkConfig()
            resolveValidatedLarkTimezone(larkConfig.lark, larkConfig.larkError)
          }
          return engine.timers.list(filter)
        },
        createRoutine: async (input) => {
          await maybeRefreshConfig()
          const isLarkTarget =
            input.channel === 'lark' ||
            input.target?.channel === 'lark' ||
            isLarkBoundProject(db, input.projectId)
          if (isLarkTarget) {
            const proj = input.projectId
              ? engine.projects.get(input.projectId)
              : undefined
            const larkConfig = configController.getLarkConfig()
            const effectiveTz = resolveEffectiveLarkRoutineTimezone(
              db,
              proj,
              larkConfig.lark,
              larkConfig.larkError,
            )
            return engine.timers.createRoutine({
              ...input,
              ...(input.timezone === undefined && effectiveTz
                ? { timezone: effectiveTz }
                : {}),
            })
          }
          return engine.timers.createRoutine(input)
        },
        createFollowup: async (input) => engine.timers.createFollowup(input),
        update: async (id, patch) => engine.timers.update(id, patch),
        delete: async (id, filter) => engine.timers.delete(id, filter),
      },
      subscriptions: {
        list: async (filter) => engine.subscriptions.list(filter),
        create: async (input) => engine.subscriptions.create(input),
        remove: async (id) => engine.subscriptions.remove(id),
      },
      bindings: {
        list: async (filter) =>
          enrichLarkBindingsWithTimezone(
            engine.bindings.list(filter),
            configController.getLatestLarkSection(filter?.channel),
          ),
        get: async (id) => engine.bindings.get(id),
        upsert: async (input) => engine.bindings.upsert(input),
        setEnabled: async (id, enabled) =>
          engine.bindings.setEnabled(id, enabled),
        remove: async (id) => engine.bindings.remove(id),
      },
      channels: {
        list: async () => {
          const info = options.getKnownChannelInfo?.()
          return engine.listChannelStatuses(info?.names, info?.errors)
        },
        setEnabled: async (name, enabled) => {
          engine.setChannelEnabled(name, enabled)
          await options.onChannelEnabledChange?.(name, enabled)
          const info = options.getKnownChannelInfo?.()
          return (
            engine
              .listChannelStatuses([name, ...(info?.names ?? [])], info?.errors)
              .find((row) => row.name === name) ?? {
              name,
              enabled,
              connected: false,
            }
          )
        },
        chats: (channel) => engine.listChannelChats(channel),
        submit: (channel, input) =>
          engine.submitChannelHostMessage(channel, input),
        subscribe: (listener) => engine.subscribeChannelEvents(listener),
      },
      settings: {
        get: () => getSettingsApi().then((s) => s.get()),
        saveModel: (input) => getSettingsApi().then((s) => s.saveModel(input)),
        saveLark: (input) => getSettingsApi().then((s) => s.saveLark(input)),
        discoverLarkGroup: (opts) =>
          getSettingsApi().then((s) => s.discoverLarkGroup(opts)),
        confirmLarkGroup: (chatId) =>
          getSettingsApi().then((s) => s.confirmLarkGroup(chatId)),
        cancelLarkSetup: () =>
          settingsApiPromise
            ? settingsApiPromise.then((s) => s.cancelLarkSetup())
            : Promise.resolve(),
      },
      blobs: {
        get: async (id) => engine.blobs.get(id),
        list: async (sessionId, direction) =>
          engine.blobs.listBySession(sessionId, direction),
        read: (id) => engine.blobs.readBytes(id),
        storeInbound: (input) => engine.blobs.storeInbound(input),
      },
      events: {
        list: async (opts) => engine.listEvents(opts),
        bufferedDeltas: async (sessionId, afterSeq) =>
          engine.bufferedDeltas(sessionId, afterSeq),
        subscribe: (listener) => engine.subscribeEvents(listener),
        subscribeDeltas: (listener) => engine.subscribeDeltas(listener),
      },
      models: configController.listModels,
      loginProviders: configController.loginProviders,
      login: configController.login,
      logout: configController.logout,
      recover: async () => {
        await worktreeSessions.recover()
        return engine.recover()
      },
      registerChannel: (adapter) => engine.registerChannel(adapter),
      unregisterChannel: (name) => engine.unregisterChannel(name),
      registerDriver: (driver) => engine.registerDriver(driver),
      ingestWebhookEvent: async (event, defaultTarget) =>
        engine.ingestWebhookEvent(event, defaultTarget),
      getWebhookConfig: configController.getWebhookConfig,
      getLarkConfig: configController.getLarkConfig,
      reconcileProjectSessions: async (
        projectId: string,
        fields?: {
          location?: boolean
          model?: boolean
          thinkingLevel?: boolean
          topicModel?: boolean
          topicThinkingLevel?: boolean
        },
      ) => {
        const project = engine.projects.get(projectId)
        if (project) engine.sessions.reconcileProjectDefaults(project, fields)
      },
      dispose() {
        disposing ??= (async () => {
          await settingsApiPromise
            ?.then((s) => s.cancelLarkSetup())
            .catch(() => {})
          try {
            await configController.waitForReload()
            await worktreeSessions.drain()
            await engine.dispose()
            await driverCatalog.dispose()
          } finally {
            if (ownsDb && db.open) db.close()
            for (const dir of [transientAgentDir, transientSpillRoot])
              if (dir) rmSync(dir, { recursive: true, force: true })
          }
        })()
        return disposing
      },
    }
    updateControls.set(runtimeHandle, engine)
    registerCliRecovery(runtimeHandle, db)
    registerRuntimeSettingsHooksResolver(runtimeHandle, () =>
      getSettingsApi().then((s) =>
        import('./daemon/settings-discovery.ts').then(
          (m) => m.getSettingsOwnerHooks(s)!,
        ),
      ),
    )
    return runtimeHandle
  } catch (error) {
    if (ownsDb && db.open) db.close()
    for (const dir of [transientAgentDir, transientSpillRoot])
      if (dir) rmSync(dir, { recursive: true, force: true })
    throw error
  }
}
