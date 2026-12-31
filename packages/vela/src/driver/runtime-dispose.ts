import type { VelaDatabase } from '../db/index.ts'
import type { OAuthRegistrationStore } from '../providers/auth/types.ts'
import type { ModelRegistry } from '../providers/models/index.ts'
import type { ProviderConfig } from '../providers/models-config.ts'
import type { DriverTurnResult } from '../runtime/driver.ts'
import type { MemoryRegistry } from '../runtime/memory/index.ts'
import { driverBusy } from '../runtime/update-admission.ts'
import type { VelaLogger } from '../shared/logger.ts'
import type { ModelInput } from '../shared/provider-types.ts'
import type { ProjectSettings } from './config/project-settings.ts'
import type { ExtensionRunner } from './extensions/runner.ts'
import type { ExtensionSession } from './extensions/types.ts'
import type { MemoryDream } from './memory/dream.ts'
import type { ModelMessage } from './messages.ts'
import type { RuntimeBackgroundController } from './runtime-background.ts'
import { RuntimeExtensionHost } from './runtime-extensions.ts'
import type { TrustedRuntimeResources } from './runtime-resources.ts'
import type {
  ActiveRunMeta,
  RuntimeMcpLease,
  RuntimeReloadableConfig,
  RuntimeSessionOverride,
  RuntimeSpecialModelHandle,
  VelaAgentDriverOptions,
} from './runtime-types.ts'
import type { ToolRegistry } from './tools/registry.ts'

export interface CachedSessionRunner {
  key: string
  runner: ExtensionRunner
  registry: ToolRegistry
  errors: string[]
  hostSnapshot: { superseded: boolean }
  releaseHost: () => void
  started: boolean
  lastView?: ExtensionSession
  refs: number
  retired?: boolean
  disposePromise?: Promise<void>
}

export interface DriverSharedState {
  options: VelaAgentDriverOptions
  db: VelaDatabase
  logger: VelaLogger
  models: ModelRegistry
  registrations?: OAuthRegistrationStore
  rawConfigProviders?: Record<string, ProviderConfig>
  memoryRegistry: MemoryRegistry
  extHost: RuntimeExtensionHost
  reloadable: Required<Pick<RuntimeReloadableConfig, 'offline'>> &
    Omit<RuntimeReloadableConfig, 'offline'>
  sessionOverrides: Map<string, RuntimeSessionOverride>
  specialModels: Map<string, RuntimeSpecialModelHandle>
  specialModelSources: Map<
    string,
    {
      envModel?: string
      envRecord?: string
      baseModelInput?: ModelInput
      oauthChannel?: string
    }
  >
  sessionRunners: Map<string, CachedSessionRunner>
  sessionRunnerLocks: Map<string, Promise<void>>
  sessionActiveTools: Map<string, string[] | undefined>
  sessionResourceSnapshots: Map<
    string,
    {
      key: string
      load: Promise<{
        resources: TrustedRuntimeResources
        projectSettings?: ProjectSettings
      }>
    }
  >
  activeAbort: Map<string, AbortController>
  thresholdCompactions: Set<string>
  activeSteering: Map<string, ModelMessage[]>
  activeSteeringInboxIds: WeakMap<ModelMessage, string>
  activeSteeringRun: Map<string, { runId: string; projectId: string | null }>
  pendingSteerAttaches: Map<string, Set<Promise<void>>>
  activeRunMeta: Map<string, ActiveRunMeta>
  sessionBackgrounds: Map<string, RuntimeBackgroundController>
  activeBash: Map<string, AbortController>
  activeBashPromises: Set<Promise<unknown>>
  activeDreams: Map<string, MemoryDream>
  pendingBackgroundTasks: Set<Promise<void>>
  activeMcpLeases: Set<RuntimeMcpLease>
  activeTurns: Set<Promise<DriverTurnResult>>
  disposeController: AbortController
  disposed: boolean
}

function disposeCachedSessionRunner(entry: CachedSessionRunner): Promise<void> {
  entry.disposePromise ??= (async () => {
    try {
      if (entry.started && entry.lastView) {
        await entry.runner.sessionShutdown(entry.lastView).catch(() => {})
      }
      await entry.runner.shutdown().catch(() => {})
    } finally {
      entry.releaseHost()
    }
  })()
  return entry.disposePromise
}

export async function retireOrDisposeCachedRunner(
  entry: CachedSessionRunner,
): Promise<void> {
  entry.retired = true
  if (entry.refs === 0) {
    await disposeCachedSessionRunner(entry)
  }
}

export async function releaseCachedSessionRunner(
  entry: CachedSessionRunner,
): Promise<void> {
  entry.refs = Math.max(0, entry.refs - 1)
  if ((entry.retired || entry.hostSnapshot.superseded) && entry.refs === 0) {
    entry.retired = true
    await disposeCachedSessionRunner(entry)
  }
}

export function withSessionRunnerLock<T>(
  state: DriverSharedState,
  sessionId: string,
  fn: () => Promise<T>,
): Promise<T> {
  const prev = state.sessionRunnerLocks.get(sessionId) ?? Promise.resolve()
  const next = prev.catch(() => {}).then(fn)
  const tail = next.then(
    () => {
      if (state.sessionRunnerLocks.get(sessionId) === tail) {
        state.sessionRunnerLocks.delete(sessionId)
      }
    },
    () => {
      if (state.sessionRunnerLocks.get(sessionId) === tail) {
        state.sessionRunnerLocks.delete(sessionId)
      }
    },
  )
  state.sessionRunnerLocks.set(sessionId, tail)
  return next
}

export function createDriverSharedState(params: {
  options: VelaAgentDriverOptions
  logger: VelaLogger
  models: ModelRegistry
  memoryRegistry: MemoryRegistry
}): DriverSharedState {
  const { options, logger, models, memoryRegistry } = params
  const state: DriverSharedState = {
    options,
    db: options.db,
    logger,
    models,
    registrations: options.registrations,
    rawConfigProviders: options.rawConfigProviders,
    memoryRegistry,
    extHost: new RuntimeExtensionHost({
      agentDir: options.agentDir,
      models,
      logger,
      onBeforeImport: options.onBeforeExtensionImport,
    }),
    reloadable: {
      defaultModel: options.defaultModel,
      defaultThinkingLevel: options.defaultThinkingLevel,
      providers: options.providers,
      rawConfigProviders: options.rawConfigProviders,
      shellPath: options.shellPath,
      limits: options.limits,
      defaultTools: options.defaultTools,
      extensionConfig: options.extensionConfig,
      extensions: options.extensions,
      hostSkillDirs: options.hostSkillDirs,
      enabledModels: options.enabledModels,
      githubRepositories: options.githubRepositories,
      dreamEnabled: options.dreamEnabled,
      autoCompaction: options.autoCompaction,
      offline: options.offline ?? false,
    },
    sessionOverrides: new Map(),
    specialModels: new Map(),
    specialModelSources: new Map(),
    sessionRunners: new Map(),
    sessionRunnerLocks: new Map(),
    sessionActiveTools: new Map(),
    sessionResourceSnapshots: new Map(),
    activeAbort: new Map(),
    thresholdCompactions: new Set(),
    activeSteering: new Map(),
    activeSteeringInboxIds: new WeakMap(),
    activeSteeringRun: new Map(),
    pendingSteerAttaches: new Map(),
    activeRunMeta: new Map(),
    sessionBackgrounds: new Map(),
    activeBash: new Map(),
    activeBashPromises: new Set(),
    activeDreams: new Map(),
    pendingBackgroundTasks: new Set(),
    activeMcpLeases: new Set(),
    activeTurns: new Set(),
    disposeController: new AbortController(),
    disposed: false,
  }
  driverBusy.set(options.db, () =>
    Boolean(
      state.activeTurns.size ||
        state.activeBashPromises.size ||
        state.activeBash.size ||
        state.pendingBackgroundTasks.size ||
        state.thresholdCompactions.size ||
        state.pendingSteerAttaches.size ||
        state.sessionRunnerLocks.size,
    ),
  )
  return state
}

export async function disposeDriverSharedState(
  state: DriverSharedState,
): Promise<void> {
  if (state.disposed) return
  state.disposed = true
  state.disposeController.abort(
    new DOMException('Driver disposed', 'AbortError'),
  )
  for (const controller of state.activeAbort.values()) {
    controller.abort(new DOMException('Driver disposed', 'AbortError'))
  }
  for (const controller of state.activeBash.values()) {
    controller.abort(new DOMException('Driver disposed', 'AbortError'))
  }
  await Promise.allSettled([...state.activeTurns])
  const pendingAttaches = [...state.pendingSteerAttaches.values()].flatMap(
    (set) => [...set],
  )
  await Promise.allSettled(pendingAttaches)
  state.pendingSteerAttaches.clear()
  state.activeSteeringRun.clear()
  await Promise.allSettled([...state.activeBashPromises])
  await Promise.allSettled(
    [...state.activeDreams.values()].map((d) => d.stop()),
  )
  await Promise.allSettled([...state.pendingBackgroundTasks])
  state.activeDreams.clear()
  await Promise.allSettled(
    [...state.sessionBackgrounds.values()].map((bg) => bg.stopAll()),
  )
  state.sessionBackgrounds.clear()
  await Promise.allSettled(
    [...state.activeMcpLeases].map((lease) => lease.release()),
  )
  state.activeMcpLeases.clear()
  await Promise.allSettled(
    [...state.specialModels.values()].map((s) => s.flush?.()),
  )
  state.specialModels.clear()
  state.specialModelSources.clear()
  const runners = [...state.sessionRunners.values()]
  state.sessionRunners.clear()
  state.sessionResourceSnapshots.clear()
  state.sessionActiveTools.clear()
  await Promise.allSettled(
    runners.map((entry) => retireOrDisposeCachedRunner(entry)),
  )
  await state.options.mcp?.dispose?.()
  await state.extHost.shutdown().catch(() => {})
}

export async function clearActiveSessionTurnState(
  state: DriverSharedState,
  sessionId: string,
  prepared?: {
    mcpLease?: RuntimeMcpLease
    registry?: ToolRegistry
    releaseSession: () => Promise<void>
  },
): Promise<void> {
  state.thresholdCompactions.delete(sessionId)
  state.activeAbort.delete(sessionId)
  state.activeSteering.delete(sessionId)
  state.activeSteeringRun.delete(sessionId)
  state.activeRunMeta.delete(sessionId)
  if (prepared?.mcpLease) {
    state.activeMcpLeases.delete(prepared.mcpLease)
    await prepared.mcpLease.release().catch(() => {})
  }
  if (prepared?.registry) {
    await prepared.registry.waitForIdle().catch(() => {})
  }
  await prepared?.releaseSession().catch(() => {})
}
