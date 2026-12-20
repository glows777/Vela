import { canonicalLocalPath } from '../db/trust.ts'
import { clampThinkingLevel } from '../providers/models/catalog.ts'
import {
  type ModelInfo,
  THINKING_LEVELS,
  type ThinkingLevel,
} from '../providers/models/index.ts'
import { getBoundChannelForSession } from '../runtime/control-ops.ts'
import { retireOrDisposeCachedRunner } from './runtime-dispose.ts'
import {
  type DriverSharedState,
  prepareSessionSetup,
  resolveSessionModels,
} from './runtime-session-setup.ts'
import type {
  RuntimeReloadableConfig,
  RuntimeSessionOverride,
} from './runtime-types.ts'
import { updateSessionColumn } from './session/db-store.ts'
import type { SessionStore } from './session/index.ts'

export interface ConfigControlDeps {
  state: DriverSharedState
  loadStore: (sessionId: string) => Promise<{
    store: SessionStore
    saved: Awaited<ReturnType<SessionStore['loadSaved']>>
    projectId: string | null
  }>
}

/** Runtime reload, resource invalidation, session overrides, model and thinking controls. */
export function createConfigControl(deps: ConfigControlDeps) {
  const { state, loadStore } = deps
  let configProviderNames = new Set(Object.keys(state.options.providers ?? {}))

  return {
    async reloadConfig(next: RuntimeReloadableConfig): Promise<void> {
      await state.extHost.ready().catch(() => {})
      state.extHost.unregisterExtensionProviders()
      if (next.providers) {
        for (const oldName of configProviderNames) {
          if (!(oldName in next.providers)) {
            state.models.unregister(oldName)
          }
        }
        for (const [name, def] of Object.entries(next.providers)) {
          state.models.configure(name, def)
        }
        configProviderNames = new Set(Object.keys(next.providers))
      }
      if ('rawConfigProviders' in next) {
        state.rawConfigProviders = next.rawConfigProviders
      }
      state.reloadable = {
        ...state.reloadable,
        ...('shellPath' in next ? { shellPath: next.shellPath } : {}),
        ...('limits' in next ? { limits: next.limits } : {}),
        ...('defaultTools' in next ? { defaultTools: next.defaultTools } : {}),
        ...('extensionConfig' in next
          ? { extensionConfig: next.extensionConfig }
          : {}),
        ...('extensions' in next ? { extensions: next.extensions } : {}),
        hostSkillDirs: next.hostSkillDirs ?? state.reloadable.hostSkillDirs,
        ...('enabledModels' in next
          ? { enabledModels: next.enabledModels }
          : {}),
        ...('githubRepositories' in next
          ? { githubRepositories: next.githubRepositories }
          : {}),
        ...('dreamEnabled' in next ? { dreamEnabled: next.dreamEnabled } : {}),
        ...('autoCompaction' in next
          ? { autoCompaction: next.autoCompaction }
          : {}),
        ...('offline' in next && next.offline !== undefined
          ? { offline: next.offline }
          : {}),
      }
      if ('defaultModel' in next)
        state.reloadable.defaultModel = next.defaultModel
      if ('defaultThinkingLevel' in next) {
        state.reloadable.defaultThinkingLevel = next.defaultThinkingLevel
      }
      state.sessionResourceSnapshots.clear()
      const retireAllSessionRunners = async () => {
        const cachedRunners = [...state.sessionRunners.values()]
        state.sessionRunners.clear()
        await Promise.all(
          cachedRunners.map((entry) => retireOrDisposeCachedRunner(entry)),
        )
      }
      await retireAllSessionRunners()
      await state.extHost.reload({
        configured: state.reloadable.extensions,
        explicit: state.options.explicitExtensions,
        extensionConfig: state.reloadable.extensionConfig ?? {},
        unregisterProviders: false,
      })
      await retireAllSessionRunners()
      await state.extHost.drainPendingShutdowns()
    },

    invalidateSessionResources(sessionId: string): void {
      state.sessionResourceSnapshots.delete(sessionId)
      const cachedRunner = state.sessionRunners.get(sessionId)
      if (cachedRunner) {
        state.sessionRunners.delete(sessionId)
        void retireOrDisposeCachedRunner(cachedRunner)
      }
    },

    async configure(
      sessionId: string,
      override: RuntimeSessionOverride,
    ): Promise<void> {
      if (Object.keys(override).length === 0) {
        state.sessionOverrides.delete(sessionId)
        state.sessionResourceSnapshots.delete(sessionId)
        const existingSpecial = state.specialModels.get(sessionId)
        if (existingSpecial) {
          state.specialModels.delete(sessionId)
          await existingSpecial.flush?.().catch(() => {})
        }
        return
      }
      const { store, saved, projectId } = await loadStore(sessionId)
      if (override.cwd) {
        const row = state.db.get<{ location_json: string | null }>(
          'SELECT location_json FROM sessions WHERE id = ?',
          sessionId,
        )
        if (!row?.location_json) {
          state.db.run(
            'UPDATE sessions SET location_json = ? WHERE id = ?',
            JSON.stringify({
              environment: 'local',
              cwd: canonicalLocalPath(override.cwd),
            }),
            sessionId,
          )
        }
      }
      state.sessionOverrides.set(sessionId, { ...override })
      state.sessionResourceSnapshots.delete(sessionId)

      let changedRow = false
      if (
        override.model &&
        override.model !== 'mock' &&
        !override.model.startsWith('faux:')
      ) {
        updateSessionColumn(state.db, sessionId, 'model', override.model)
        store.setModelChoice(override.model)
        changedRow = true
      }
      if (override.thinkingLevel) {
        updateSessionColumn(
          state.db,
          sessionId,
          'thinking_level',
          override.thinkingLevel,
        )
        store.setThinkingLevelChoice(override.thinkingLevel)
        changedRow = true
      }
      if (changedRow) {
        await store.flush()
      }

      const existingSpecial = state.specialModels.get(sessionId)
      if (existingSpecial) {
        state.specialModels.delete(sessionId)
        state.specialModelSources.delete(sessionId)
        await existingSpecial.flush?.().catch(() => {})
      }
      if (
        override.model === 'mock' ||
        override.model?.startsWith('faux:') ||
        override.recordPath
      ) {
        if (!state.options.resolveSpecialModel) {
          throw new Error('Special test/record models are unavailable here')
        }
        if (override.model === 'mock' || override.model?.startsWith('faux:')) {
          const special = await state.options.resolveSpecialModel({
            modelRef: override.model,
            recordPath: override.recordPath,
          })
          if (special) {
            state.specialModels.set(sessionId, special)
            state.specialModelSources.set(sessionId, {
              envModel: override.model,
              envRecord: override.recordPath,
            })
          }
        }
      }

      if (
        override.tools !== undefined ||
        override.noTools ||
        (override.excludeTools && override.excludeTools.length > 0)
      ) {
        state.sessionActiveTools.delete(sessionId)
        const prepared = await prepareSessionSetup({
          state,
          sessionId,
          projectId,
          saved,
          store,
          messages: [...(saved?.messages ?? [])],
          signal: new AbortController().signal,
          attachMcp: false,
          allowNoModel: true,
        })
        await prepared.releaseSession()
      }
    },

    async setModel(sessionId: string, modelRef: string): Promise<ModelInfo> {
      const { store, saved } = await loadStore(sessionId)
      const override = state.sessionOverrides.get(sessionId)
      const activeModels = resolveSessionModels(state, override)
      const row = state.db.get<{
        thinking_level: string | null
      }>('SELECT thinking_level FROM sessions WHERE id = ?', sessionId)
      const channel =
        getBoundChannelForSession(state.db, sessionId) ?? saved?.channel
      const resolved = activeModels.resolve(modelRef, {
        channel: () => channel,
      })
      const existingSpecial = state.specialModels.get(sessionId)
      if (existingSpecial) {
        state.specialModels.delete(sessionId)
        state.specialModelSources.delete(sessionId)
        await existingSpecial.flush?.().catch(() => {})
      }
      if (override) {
        state.sessionOverrides.set(sessionId, {
          ...override,
          model: undefined,
        })
      }
      updateSessionColumn(state.db, sessionId, 'model', resolved.info.ref)
      store.setModelChoice(resolved.info.ref)
      const currentThinking = (override?.thinkingLevel ??
        (row?.thinking_level as ThinkingLevel | null) ??
        saved?.thinkingLevel ??
        state.reloadable.defaultThinkingLevel ??
        'medium') as ThinkingLevel
      const clamped = clampThinkingLevel(
        currentThinking,
        resolved.info,
        THINKING_LEVELS,
      )
      if (clamped !== currentThinking) {
        updateSessionColumn(state.db, sessionId, 'thinking_level', clamped)
        store.setThinkingLevelChoice(clamped)
        const latestOverride = state.sessionOverrides.get(sessionId)
        if (latestOverride?.thinkingLevel !== undefined) {
          state.sessionOverrides.set(sessionId, {
            ...latestOverride,
            thinkingLevel: undefined,
          })
        }
      }
      await store.flush()
      return resolved.info
    },

    async setThinkingLevel(
      sessionId: string,
      level: ThinkingLevel,
    ): Promise<ThinkingLevel> {
      if (!THINKING_LEVELS.includes(level)) {
        throw new Error(
          `Thinking level must be one of ${THINKING_LEVELS.join(' / ')}`,
        )
      }
      const { store, saved, projectId } = await loadStore(sessionId)
      const prepared = await prepareSessionSetup({
        state,
        sessionId,
        projectId,
        saved,
        store,
        messages: saved?.messages ?? [],
        signal: new AbortController().signal,
        attachMcp: false,
        allowNoModel: true,
      })
      const info = prepared.resolved?.info ?? {}
      await prepared.releaseSession()
      const nextLevel = clampThinkingLevel(level, info, THINKING_LEVELS)
      const override = state.sessionOverrides.get(sessionId)
      if (override?.thinkingLevel !== undefined) {
        state.sessionOverrides.set(sessionId, {
          ...override,
          thinkingLevel: undefined,
        })
      }
      updateSessionColumn(state.db, sessionId, 'thinking_level', nextLevel)
      store.setThinkingLevelChoice(nextLevel)
      await store.flush()
      return nextLevel
    },
  }
}
