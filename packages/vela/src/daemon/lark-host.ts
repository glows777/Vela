import { mkdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import {
  type LarkChat,
  larkChatBindingConfig,
  parseChats,
} from '../lark/chats.ts'
import { createLarkChannelAdapter } from '../lark/runtime-adapter.ts'
import { inboundTasks } from '../lark/runtime-inbound.ts'
import type { LarkTransport } from '../lark/transport.ts'
import {
  parseGroupBindingDefaults,
  safeChatDirSegment,
} from '../runtime/group-scope.ts'
import type { LocalVelaRuntime } from '../runtime-sdk-types.ts'
import { entryEnvironment } from '../shared/environment.ts'
import { errorMessage, type VelaLogger } from '../shared/logger.ts'
import { routineTimezone } from '../shared/routine-time.ts'

export interface DaemonLarkConfig {
  lark?: Record<string, unknown>
  larkError?: string
  disabledByExtension?: boolean
}

function resolveChatWorkspace(
  agentDir: string,
  chat: LarkChat,
  savedDataDir?: string | null,
): string {
  const safeId = safeChatDirSegment(chat.id)
  const dir = join(
    savedDataDir ?? join(agentDir, 'channels', 'lark', safeId),
    'workspace',
  )
  mkdirSync(dir, { recursive: true })
  return dir
}

function stableJson(value: unknown): string {
  return JSON.stringify(value ?? null)
}

function hasAnyLarkEnv(env: Record<string, string | undefined>): boolean {
  return Boolean(
    env.LARK_APP_ID?.trim() ||
      env.LARK_APP_SECRET?.trim() ||
      env.LARK_OWNERS?.trim(),
  )
}

/**
 * Coordinates the daemon-hosted `LarkChannelAdapter`, syncing `config.json` `lark` chats
 * directly into hub `Session` + root `ChannelBinding` records (storing group defaults on
 * `channel_bindings.config_json`) and honoring live enablement toggles stored in `vela.db`.
 */
export class DaemonLarkHost {
  private syncQueue: Promise<void> = Promise.resolve()
  private lastConfig: DaemonLarkConfig = {}
  private lastFingerprint = ''
  private registered = false
  private lastConfigError?: string
  private lastStartError?: string
  private configured = false
  private stopped = false
  private pausedForDiscovery = false
  private currentAdapter?: ReturnType<typeof createLarkChannelAdapter>

  constructor(
    private readonly runtime: LocalVelaRuntime,
    private readonly options: {
      agentDir: string
      hostEnv: Record<string, string | undefined>
      logger: VelaLogger
      transport?: LarkTransport
      createTransport?: (info: {
        appId?: string
        appSecret?: string
      }) => LarkTransport | undefined
    },
  ) {}

  knownChannelInfo(): {
    names: string[]
    errors: Map<string, string>
  } {
    const err = this.lastConfigError ?? this.lastStartError
    return {
      names: this.configured ? ['lark'] : [],
      errors: err ? new Map([['lark', err]]) : new Map(),
    }
  }

  configError(): string | undefined {
    return this.lastConfigError
  }

  get receiving() {
    return this.currentAdapter && inboundTasks.get(this.currentAdapter)?.size
  }

  isRegistered(): boolean {
    return this.registered
  }

  isConfigured(): boolean {
    return this.configured
  }

  async pauseForDiscovery(): Promise<void> {
    if (this.stopped) return
    this.pausedForDiscovery = true
    await this.syncQueue.catch(() => {})
    await this.unregisterIfRegistered()
  }

  async resumeFromDiscovery(): Promise<void> {
    this.pausedForDiscovery = false
    if (this.stopped) return
    await this.sync(this.lastConfig, true)
  }

  sync(config: DaemonLarkConfig, force = false): Promise<void> {
    if (this.stopped) return Promise.resolve()
    this.lastConfig = config
    const next = this.syncQueue
      .catch(() => {})
      .then(() => {
        if (this.stopped) return
        return this.applySync(config, force)
      })
    this.syncQueue = next
    return next
  }

  onEnabledChanged(enabled: boolean): Promise<void> {
    if (this.stopped) return Promise.resolve()
    const next = this.syncQueue
      .catch(() => {})
      .then(() => {
        if (this.stopped) return
        return this.applySync(this.lastConfig, enabled)
      })
    this.syncQueue = next
    return next
  }

  private async unregisterIfRegistered(): Promise<void> {
    this.lastFingerprint = ''
    if (!this.registered) return
    this.registered = false
    await this.runtime.unregisterChannel('lark').catch(() => {})
  }

  private async syncGroupBindings(
    chats: readonly LarkChat[],
    timezone?: string,
  ): Promise<void> {
    const existingBindings = await this.runtime.bindings.list({
      channel: 'lark',
    })
    const rootBindingsByChat = new Map(
      existingBindings
        .filter((b) => b.kind === 'group' && !b.threadId)
        .map((b) => [b.externalId, b]),
    )
    const activeChatIds = new Set(chats.map((c) => c.id))

    for (const chat of chats) {
      const existing = rootBindingsByChat.get(chat.id)
      const existingDefaults = parseGroupBindingDefaults(existing?.config)
      const existingHub = existing?.sessionId
        ? await this.runtime.sessions.get(existing.sessionId)
        : undefined
      const activeHub =
        existingHub && !existingHub.archived ? existingHub : undefined

      const cwd = resolveChatWorkspace(
        this.options.agentDir,
        chat,
        existingDefaults.dataDir,
      )
      const dataDir = dirname(cwd)
      const desiredLocation = { environment: 'local', cwd }
      const desiredTools = chat.tools ? [...chat.tools] : null
      const desiredSemanticConfig = larkChatBindingConfig(chat)

      const rawPrevSynced = existing?.config?.synced
      const prevSynced =
        rawPrevSynced &&
        typeof rawPrevSynced === 'object' &&
        !Array.isArray(rawPrevSynced)
          ? (rawPrevSynced as Record<string, unknown>)
          : undefined

      // Reapply an owner setting when chat config changes; preserve manual session choices on unrelated reloads.
      const desiredModel =
        prevSynced && prevSynced.model === chat.model
          ? (activeHub?.model ?? existingDefaults.defaultModel ?? null)
          : (chat.model ?? null)
      const desiredThinking =
        prevSynced && prevSynced.thinkingLevel === chat.thinkingLevel
          ? (activeHub?.thinkingLevel ??
            existingDefaults.defaultThinkingLevel ??
            null)
          : (chat.thinkingLevel ?? null)
      const desiredTopicModel = chat.topicModel ?? null
      const desiredTopicThinking = chat.topicThinkingLevel ?? null

      let hubSessionId = activeHub?.id ?? null
      if (activeHub && hubSessionId) {
        const locationChanged =
          existingDefaults.cwd !== cwd ||
          activeHub.location?.environment !== desiredLocation.environment ||
          activeHub.location?.cwd !== desiredLocation.cwd
        const modelChanged = activeHub.model !== desiredModel
        const thinkingChanged = activeHub.thinkingLevel !== desiredThinking
        const topicModelChanged =
          (existingDefaults.topicModel ?? null) !== desiredTopicModel
        const topicThinkingChanged =
          (existingDefaults.topicThinkingLevel ?? null) !== desiredTopicThinking
        const reconcileFields = {
          location: locationChanged,
          model: modelChanged,
          thinkingLevel: thinkingChanged,
          topicModel: topicModelChanged || modelChanged,
          topicThinkingLevel: topicThinkingChanged || thinkingChanged,
        }
        if (Object.values(reconcileFields).some(Boolean)) {
          await this.runtime.reconcileGroupSessions?.(
            hubSessionId,
            {
              location: desiredLocation,
              driver: activeHub.driver,
              model: desiredModel,
              thinkingLevel: desiredThinking,
              topicModel: desiredTopicModel ?? desiredModel,
              topicThinkingLevel: desiredTopicThinking ?? desiredThinking,
            },
            reconcileFields,
          )
        }
      }

      if (!hubSessionId) {
        const createdHub = await this.runtime.sessions.create({
          kind: 'hub',
          name: chat.id,
          location: desiredLocation,
          ...(desiredModel ? { model: desiredModel } : {}),
          ...(desiredThinking ? { thinkingLevel: desiredThinking } : {}),
        })
        hubSessionId = createdHub.id
      }

      const wasManagedDisabled = existing?.config?.disabledBySync === true
      const explicitDbDisable =
        existing && !existing.enabled && !wasManagedDisabled
      const nextEnabled = !explicitDbDisable
      const hasSyncedSnapshot =
        existing?.config !== undefined && 'synced' in existing.config
      const syncedChanged = hasSyncedSnapshot
        ? stableJson(existing.config?.synced) !==
          stableJson(desiredSemanticConfig)
        : existing?.config?.managed !== true ||
          stableJson({
            ...(existing.config?.readUntagged !== undefined
              ? { readUntagged: existing.config.readUntagged }
              : {}),
          }) !== stableJson(desiredSemanticConfig)

      const mergedConfig: Record<string, unknown> = (() => {
        const base: Record<string, unknown> = existing?.config
          ? (() => {
              const {
                disabledBySync: _disabled,
                synced: _prevSynced,
                ...rest
              } = existing.config
              const cleaned: Record<string, unknown> = { ...rest }
              if (syncedChanged) {
                if (prevSynced) {
                  for (const key of Object.keys(prevSynced)) {
                    delete cleaned[key]
                  }
                } else {
                  delete cleaned.readUntagged
                }
              }
              return cleaned
            })()
          : {}
        if (syncedChanged || !existing) {
          Object.assign(base, desiredSemanticConfig)
        }
        base.cwd = cwd
        base.dataDir = dataDir
        if (desiredModel) {
          base.model = desiredModel
          base.defaultModel = desiredModel
        } else {
          delete base.model
          delete base.defaultModel
        }
        if (desiredThinking) {
          base.thinkingLevel = desiredThinking
          base.defaultThinkingLevel = desiredThinking
        } else {
          delete base.thinkingLevel
          delete base.defaultThinkingLevel
        }
        if (desiredTopicModel) {
          base.topicModel = desiredTopicModel
        } else {
          delete base.topicModel
        }
        if (desiredTopicThinking) {
          base.topicThinkingLevel = desiredTopicThinking
        } else {
          delete base.topicThinkingLevel
        }
        if (desiredTools) {
          base.tools = desiredTools
          base.defaultTools = desiredTools
        } else {
          delete base.tools
          delete base.defaultTools
        }
        if (timezone) {
          base.timezone = timezone
          base.effectiveTimezone = timezone
        } else {
          delete base.timezone
          delete base.effectiveTimezone
        }
        base.managed = true
        base.synced = desiredSemanticConfig
        return base
      })()

      const configChanged =
        stableJson(existing?.config ?? null) !== stableJson(mergedConfig)
      const needsUpdate =
        !existing ||
        existing.enabled !== nextEnabled ||
        wasManagedDisabled ||
        existing.sessionId !== hubSessionId ||
        syncedChanged ||
        !hasSyncedSnapshot ||
        configChanged
      if (needsUpdate) {
        await this.runtime.bindings.upsert({
          channel: 'lark',
          externalId: chat.id,
          threadId: null,
          kind: 'group',
          sessionId: hubSessionId,
          enabled: nextEnabled,
          config: mergedConfig,
        })
      }
    }

    for (const [chatId, binding] of rootBindingsByChat) {
      if (
        !activeChatIds.has(chatId) &&
        binding.enabled &&
        binding.config?.managed === true
      ) {
        await this.runtime.bindings.upsert({
          id: binding.id,
          channel: binding.channel,
          externalId: binding.externalId,
          threadId: null,
          kind: 'group',
          sessionId: binding.sessionId,
          enabled: false,
          config: { ...(binding.config ?? {}), disabledBySync: true },
        })
      }
    }
  }

  private async applySync(
    config: DaemonLarkConfig,
    force: boolean,
  ): Promise<void> {
    if (this.stopped) return
    const { hostEnv, logger, transport } = this.options
    const hasLarkConfig =
      config.larkError !== undefined ||
      config.lark !== undefined ||
      hasAnyLarkEnv(hostEnv) ||
      transport !== undefined

    if (!hasLarkConfig) {
      this.configured = false
      this.lastConfigError = undefined
      this.lastStartError = undefined
      await this.syncGroupBindings([]).catch((error) => {
        logger.warn(
          `[daemon] Failed clearing Lark bindings after config removal: ${errorMessage(error)}`,
        )
      })
      await this.unregisterIfRegistered()
      return
    }

    this.configured = true
    if (config.larkError) {
      this.lastConfigError = config.larkError
      this.lastStartError = undefined
      logger.warn(
        `[daemon] Invalid Lark configuration: ${this.lastConfigError}`,
      )
      await this.unregisterIfRegistered()
      return
    }

    let chats: LarkChat[]
    let validatedTimezone: string | undefined
    try {
      chats = parseChats(config.lark?.chats)
      if (config.lark?.timezone !== undefined) {
        if (
          typeof config.lark.timezone !== 'string' ||
          !config.lark.timezone.trim()
        ) {
          throw new Error(
            'lark.timezone must be a non-empty IANA timezone string',
          )
        }
        validatedTimezone = routineTimezone(config.lark.timezone)
      }
    } catch (error) {
      this.lastConfigError = errorMessage(error)
      this.lastStartError = undefined
      logger.warn(
        `[daemon] Invalid Lark configuration: ${this.lastConfigError}`,
      )
      await this.unregisterIfRegistered()
      return
    }

    const statuses = await this.runtime.channels.list()
    const enabledInDb =
      statuses.find((s) => s.name === 'lark')?.enabled !== false

    if (config.disabledByExtension || !enabledInDb) {
      this.lastConfigError = undefined
      this.lastStartError = undefined
      await this.unregisterIfRegistered()
      return
    }
    if (this.pausedForDiscovery) {
      await this.unregisterIfRegistered()
      return
    }

    try {
      await this.syncGroupBindings(chats, validatedTimezone)
    } catch (error) {
      this.lastConfigError = errorMessage(error)
      this.lastStartError = undefined
      logger.warn(`[daemon] Lark binding sync failed: ${this.lastConfigError}`)
      await this.unregisterIfRegistered()
      return
    }

    const appId =
      typeof config.lark?.appId === 'string' ? config.lark.appId : undefined
    const appSecret =
      typeof config.lark?.appSecret === 'string'
        ? config.lark.appSecret
        : undefined
    const owners =
      Array.isArray(config.lark?.owners) ||
      typeof config.lark?.owners === 'string'
        ? (config.lark.owners as readonly string[] | string)
        : undefined
    const nextFingerprint = JSON.stringify({
      appId: appId ?? hostEnv.LARK_APP_ID ?? '',
      appSecret: appSecret ?? hostEnv.LARK_APP_SECRET ?? '',
      owners: owners ?? hostEnv.LARK_OWNERS ?? '',
      chats,
      timezone: validatedTimezone ?? null,
      hasCustomTransport: Boolean(transport),
    })

    this.lastConfigError = undefined
    if (!force && this.registered && nextFingerprint === this.lastFingerprint) {
      return
    }

    const customTransport =
      transport ??
      this.options.createTransport?.({
        appId: appId ?? hostEnv.LARK_APP_ID,
        appSecret: appSecret ?? hostEnv.LARK_APP_SECRET,
      })

    this.lastStartError = undefined
    const isolated = entryEnvironment && entryEnvironment.name !== 'Vela'
    const adapter = createLarkChannelAdapter({
      appId: isolated ? '' : appId,
      appSecret: isolated ? '' : appSecret,
      owners,
      chats,
      logger,
      transport: customTransport,
      timezone: validatedTimezone,
      hostEnv,
    })
    this.currentAdapter = adapter
    try {
      await this.runtime.registerChannel(adapter)
      if (this.stopped) {
        this.registered = false
        await this.runtime.unregisterChannel('lark').catch(() => {})
        return
      }
      this.registered = true
      this.lastFingerprint = nextFingerprint
    } catch (error) {
      this.lastStartError = errorMessage(error)
      this.registered = false
      this.lastFingerprint = ''
      logger.warn(
        `[daemon] Lark channel could not start: ${this.lastStartError}`,
      )
    }
  }

  async stop(): Promise<void> {
    this.stopped = true
    await this.currentAdapter?.stop().catch(() => {})
    this.currentAdapter = undefined
    await this.syncQueue.catch(() => {})
    await this.unregisterIfRegistered()
  }
}
