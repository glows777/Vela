import { AsyncLocalStorage } from 'node:async_hooks'
import { join } from 'node:path'
import {
  loadOwnerRuntimeConfig,
  statSignature,
  toExtensionConfigView,
  type VelaSettings,
} from './config/index.ts'
import { resolveHostSkillDirs } from './driver/config/paths.ts'
import type { RuntimeReloadableConfig } from './driver/runtime-types.ts'
import type {
  CredentialStore,
  OAuthRegistrationStore,
} from './providers/auth/types.ts'
import {
  ModelRegistry,
  type ProviderDefinition,
} from './providers/models/index.ts'
import { loadModels } from './providers/models-config.ts'
import {
  EnvironmentRegistry,
  extractGithubRepositories,
  updateEnvironmentRegistryConfig,
} from './runtime/index.ts'
import {
  isLarkExtensionDisabled,
  mergeExtensionConfig,
} from './runtime-sdk-helpers.ts'
import type { CreateRuntimeOptions, VelaRuntime } from './runtime-sdk-types.ts'
import type { VelaLogger } from './shared/logger.ts'

export interface RuntimeConfigState {
  configSig: string
  authSig: string
  ownerConfig: VelaSettings
  hostSkillDirs: string[]
  larkError?: string
  configProviders: NonNullable<VelaSettings['providers']>
  providers: Record<string, ProviderDefinition>
  extensionConfig?: Record<string, Record<string, unknown>>
  limits?: VelaSettings['limits']
  dreamEnabled?: boolean
}

export function computeRuntimeConfigState(params: {
  agentDir: string
  hostEnv: Record<string, string | undefined>
  homeDir: string
  isEphemeral: boolean
  options: CreateRuntimeOptions
}): RuntimeConfigState {
  const { agentDir, hostEnv, homeDir, isEphemeral, options } = params
  const configSig = isEphemeral
    ? 'ephemeral'
    : statSignature(join(agentDir, 'config.json'))
  const authSig = isEphemeral
    ? 'ephemeral'
    : statSignature(join(agentDir, 'auth.json'))
  const loadedOwner = isEphemeral
    ? { settings: {} as VelaSettings }
    : loadOwnerRuntimeConfig(agentDir, hostEnv)
  const ownerConfig: VelaSettings = loadedOwner.settings
  const configProviders = isEphemeral ? {} : (ownerConfig.providers ?? {})
  const loadedProviders = loadModels({
    agentDir,
    env: hostEnv,
    providers: configProviders,
  })
  const providers: Record<string, ProviderDefinition> = {
    ...loadedProviders,
    ...(options.providers ?? {}),
  }
  const extensionConfig = mergeExtensionConfig(
    isEphemeral ? {} : toExtensionConfigView(ownerConfig),
    options.extensionConfig,
  )
  const dreamEnabled =
    options.dreamEnabled ??
    (typeof ownerConfig.memory?.dream === 'boolean'
      ? ownerConfig.memory.dream
      : undefined)
  return {
    configSig,
    authSig,
    ownerConfig,
    hostSkillDirs: isEphemeral
      ? [join(agentDir, 'skills')]
      : resolveHostSkillDirs(agentDir, homeDir, ownerConfig.skills),
    larkError: loadedOwner.larkError,
    configProviders,
    providers,
    extensionConfig,
    limits: ownerConfig.limits,
    dreamEnabled,
  }
}

export function createRuntimeConfigController(params: {
  agentDir: string
  hostEnv: Record<string, string | undefined>
  homeDir: string
  isEphemeral: boolean
  options: CreateRuntimeOptions
  logger: VelaLogger
  initial: RuntimeConfigState
  environments: EnvironmentRegistry
  models: ModelRegistry
  credentials: CredentialStore
  registrations: OAuthRegistrationStore
  driverCatalog: { reload(config: VelaSettings): void }
  reloadDriverConfig: (next: RuntimeReloadableConfig) => Promise<void>
  isDisposing: () => boolean
}) {
  const {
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
    reloadDriverConfig,
    isDisposing,
  } = params
  const configPath = join(agentDir, 'config.json')
  const authPath = join(agentDir, 'auth.json')
  const explicitExtensions = options.extensions

  let lastConfigSig = initial.configSig
  let lastAuthSig = initial.authSig
  let defaultDriver = initial.ownerConfig.defaultDriver ?? 'vela'
  let currentWebhookConfig: {
    webhooks?: Record<string, unknown>
    eventDefaultTarget?: { channel: string; chatId: string }
  } = {
    webhooks: initial.ownerConfig.webhooks,
    eventDefaultTarget: initial.ownerConfig.eventDefaultTarget,
  }
  let currentLarkConfig: {
    lark?: Record<string, unknown>
    larkError?: string
    disabledByExtension?: boolean
  } = {
    lark: initial.ownerConfig.lark,
    ...(initial.larkError ? { larkError: initial.larkError } : {}),
    disabledByExtension: isLarkExtensionDisabled(
      initial.ownerConfig.extensions,
      explicitExtensions,
    ),
  }

  const computeConfigState = () =>
    computeRuntimeConfigState({
      agentDir,
      hostEnv,
      homeDir,
      isEphemeral,
      options,
    })

  const inReloadContext = new AsyncLocalStorage<boolean>()
  let reloadQueue: Promise<void> = Promise.resolve()

  const reloadConfig = (force: boolean): Promise<void> => {
    if (isEphemeral || inReloadContext.getStore()) return Promise.resolve()
    const next = reloadQueue.then(() =>
      inReloadContext.run(true, async () => {
        if (isDisposing()) return
        const nextConfigSig = statSignature(configPath)
        const nextAuthSig = statSignature(authPath)
        const configChanged = force || nextConfigSig !== lastConfigSig
        const authChanged = nextAuthSig !== lastAuthSig
        if (!configChanged && !authChanged) {
          return
        }
        if (!configChanged) {
          lastAuthSig = nextAuthSig
          return
        }
        const updated = computeConfigState()
        if (isDisposing()) return
        if (
          !(options.environments instanceof EnvironmentRegistry) &&
          options.environments === undefined
        ) {
          updateEnvironmentRegistryConfig(
            environments,
            updated.ownerConfig.environments,
          )
        }
        driverCatalog.reload(updated.ownerConfig)
        defaultDriver = updated.ownerConfig.defaultDriver ?? 'vela'
        currentWebhookConfig = {
          webhooks: updated.ownerConfig.webhooks,
          eventDefaultTarget: updated.ownerConfig.eventDefaultTarget,
        }
        currentLarkConfig = {
          lark: updated.ownerConfig.lark,
          ...(updated.larkError ? { larkError: updated.larkError } : {}),
          disabledByExtension: isLarkExtensionDisabled(
            updated.ownerConfig.extensions,
            explicitExtensions,
          ),
        }
        await reloadDriverConfig({
          defaultModel: options.defaultModel ?? updated.ownerConfig.model,
          defaultThinkingLevel:
            options.defaultThinkingLevel ?? updated.ownerConfig.thinkingLevel,
          providers: updated.providers,
          rawConfigProviders: updated.configProviders,
          shellPath: updated.ownerConfig.shellPath,
          limits: updated.limits,
          defaultTools: updated.ownerConfig.tools,
          extensionConfig: updated.extensionConfig,
          extensions: updated.ownerConfig.extensions,
          hostSkillDirs: updated.hostSkillDirs,
          enabledModels: updated.ownerConfig.enabledModels,
          githubRepositories: extractGithubRepositories(
            updated.ownerConfig.webhooks,
          ),
          dreamEnabled: updated.dreamEnabled,
          autoCompaction: updated.ownerConfig.autoCompaction,
          offline: options.offline,
        })
        if (isDisposing()) return
        await options.onConfigReloaded?.(currentWebhookConfig)
        await options.onLarkConfigReloaded?.(currentLarkConfig)
        lastConfigSig = nextConfigSig
        lastAuthSig = nextAuthSig
      }),
    )
    reloadQueue = next.catch(() => {})
    return next
  }

  const maybeRefreshConfig = (): Promise<void> => {
    if (isEphemeral || inReloadContext.getStore()) return Promise.resolve()
    const nextConfigSig = statSignature(configPath)
    const nextAuthSig = statSignature(authPath)
    if (nextConfigSig === lastConfigSig) {
      lastAuthSig = nextAuthSig
      return reloadQueue
    }
    return reloadConfig(false)
  }

  const withRefresh =
    <Args extends unknown[], Result>(
      fn: (...args: Args) => Result,
      bestEffort = false,
    ) =>
    async (...args: Args): Promise<Awaited<Result>> => {
      try {
        await maybeRefreshConfig()
      } catch (error) {
        if (!bestEffort) throw error
        logger.warn(
          `Ignoring invalid config.json during refresh: ${String(error)}`,
        )
      }
      return await fn(...args)
    }

  const listModels: VelaRuntime['models'] = async (opts) => {
    await maybeRefreshConfig()
    let registry = models
    if (opts?.env) {
      const updated = computeConfigState()
      const effectiveEnv = { ...hostEnv, ...opts.env }
      const overlaid = loadModels({
        agentDir,
        env: effectiveEnv,
        providers: updated.configProviders,
      })
      registry = new ModelRegistry(
        { ...models.providerDefinitions(), ...overlaid },
        credentials,
        registrations,
        { blockLocalOnlyOAuth: models.blocksLocalOnlyOAuth },
      )
    }
    return opts?.all
      ? registry.list(opts.channel)
      : registry.available(opts?.channel)
  }

  const loginProviders: VelaRuntime['loginProviders'] = async () => {
    await maybeRefreshConfig()
    return models.loginProviders()
  }

  const login: VelaRuntime['login'] = async (
    provider,
    method,
    interaction,
    loginOptions,
  ) => {
    await models.login(provider, method, interaction, loginOptions)
    lastAuthSig = isEphemeral ? 'ephemeral' : statSignature(authPath)
  }

  const logout: VelaRuntime['logout'] = async (provider, logoutOptions) => {
    const res = await models.logout(provider, logoutOptions)
    lastAuthSig = isEphemeral ? 'ephemeral' : statSignature(authPath)
    return res
  }

  return {
    getDefaultDriver: () => defaultDriver,
    getWebhookConfig: () => ({ ...currentWebhookConfig }),
    getLarkConfig: () => ({ ...currentLarkConfig }),
    getLatestLarkSection: (channel?: string) =>
      !isEphemeral &&
      (!channel || channel === 'lark') &&
      statSignature(configPath) !== lastConfigSig
        ? computeConfigState().ownerConfig.lark
        : currentLarkConfig.lark,
    reloadConfig,
    maybeRefreshConfig,
    withRefresh,
    listModels,
    loginProviders,
    login,
    logout,
    waitForReload: () => reloadQueue.catch(() => {}),
  }
}
