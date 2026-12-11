import { join } from 'node:path'
import type { ThinkingLevel } from '../shared/provider-types.ts'
import type { ContextManager } from './context/manager.ts'
import { resolveRequestSnapshot } from './context/request.ts'
import type { ModelMessage } from './messages.ts'
import { createExtensionSessionView } from './runtime-extensions.ts'
import {
  type DriverSharedState,
  type PreparedSessionEnv,
  prepareSessionSetup,
} from './runtime-session-setup.ts'
import {
  cloneLeaf,
  executeTreeNavigation,
  forkPoint,
} from './session/branch-selection.ts'
import {
  buildSessionTree,
  entriesToMessages,
  publicSessionEntry,
  type SessionEntry,
} from './session/entries.ts'
import { SessionStore } from './session/index.ts'
import type { ForkOptions, NavigateTreeOptions } from './session/options.ts'
import { newSessionId } from './session/session-id.ts'

export interface TreeControlDeps {
  workspaces?: import('../runtime/worktrees/fork.ts').ForkWorkspaces
  state: DriverSharedState
  withSessionLock: <T>(sessionId: string, task: () => Promise<T>) => Promise<T>
  assertIdle: (sessionId: string, action: string) => void
  loadStore: (sessionId: string) => Promise<{
    store: SessionStore
    saved: Awaited<ReturnType<SessionStore['loadSaved']>>
  }>
  buildTrackerAndContext: (options: {
    store: SessionStore
    saved: Awaited<ReturnType<SessionStore['loadSaved']>>
    prepared: PreparedSessionEnv
    sessionId: string
    projectId: string | null
  }) => { contextManager: ContextManager }
}

/** Tree inspection, branch navigation, labeling, forking, and cloning controls. */
export function createTreeControl(deps: TreeControlDeps) {
  const {
    state,
    withSessionLock,
    assertIdle,
    loadStore,
    buildTrackerAndContext,
  } = deps

  /** `currentChoices`: take the session's current model/thinking (clone) instead of those at the fork point */
  const forkSession = (
    sessionId: string,
    entryId: string,
    options: ForkOptions,
    currentChoices: boolean,
  ): Promise<{
    cancelled: boolean
    sessionId?: string
    selectedText?: string
  }> =>
    withSessionLock(sessionId, async () => {
      assertIdle(sessionId, 'forking')
      const row = state.db.get<{
        project_id: string | null
        kind: string
        driver: string
        model: string | null
        thinking_level: ThinkingLevel | null
      }>(
        'SELECT project_id, kind, driver, model, thinking_level FROM sessions WHERE id = ?',
        sessionId,
      )
      if (!row) throw new Error(`Session ${sessionId} not found`)
      const { store, saved } = await loadStore(sessionId)
      const position = options.position ?? 'before'
      const point = forkPoint(store, entryId, position)
      const controller = new AbortController()
      const messages: ModelMessage[] = [...(saved?.messages ?? [])]
      const prepared = await prepareSessionSetup({
        state,
        sessionId,
        projectId: row.project_id,
        saved,
        store,
        messages,
        signal: controller.signal,
        attachMcp: false,
        allowNoModel: true,
      })
      try {
        const extView = createExtensionSessionView({
          sessionId,
          cwd: prepared.location.cwd,
          name: prepared.sessionName,
          channel: prepared.boundChannel,
          messages,
          registry: prepared.registry,
          store,
          eventBus: state.options.eventBus,
          projectId: row.project_id,
          signal: controller.signal,
          buildSystem: (sections, override) =>
            override ??
            prepared!.builder.build({
              sessionId,
              activeTools: prepared!.registry.getActiveTools(),
              deferredToolSummary: prepared!.registry.getDeferredToolSummary(),
              extensionSections: {
                ...prepared!.runtimeSections,
                ...(sections ?? {}),
              },
            }),
        })
        if (
          await prepared.extensionRunner.beforeFork(extView, entryId, position)
        ) {
          return { cancelled: true }
        }
        const branch =
          point.leafId === null ? [] : store.getBranch(point.leafId)
        const forkModel =
          (currentChoices ? row.model : store.modelAt(point.leafId)) ??
          saved?.model ??
          null
        const forkThinking =
          (currentChoices
            ? row.thinking_level
            : store.thinkingAt(point.leafId)) ??
          saved?.thinkingLevel ??
          null
        const targetId = options.sessionId ?? newSessionId()
        if (!deps.workspaces)
          throw Error('Branch allocation requires a runtime owner')
        return await deps.workspaces.run(
          sessionId,
          targetId,
          options.expectedCheckout,
          async (destination) => {
            const location = destination.location ?? prepared.location
            const targetStore = new SessionStore(targetId, state.db, {
              blobsDir: () => state.options.blobs.rootDir,
              location,
              logger: state.logger,
            })
            if (forkModel) targetStore.setModelChoice(forkModel)
            if (forkThinking) targetStore.setThinkingLevelChoice(forkThinking)
            const spillBase =
              state.options.spillRoot ??
              join(state.options.agentDir, 'sessions')
            await targetStore.seedFrom(
              branch,
              { id: sessionId, store, location: prepared.location },
              destination.location
                ? destination.resolveEnv
                : prepared.resolveEnv,
              {
                parentSpillDir: join(spillBase, sessionId, 'tool-results'),
                spillDir: join(spillBase, targetId, 'tool-results'),
                resolveSourceEnv: (origin) =>
                  origin
                    ? destination.sourceEnv(origin)
                    : prepared.resolveEnv(),
                revalidate: destination.revalidate,
                onFailure: destination.onFailure,
                publish: () =>
                  destination.publish({
                    location,
                    projectId: row.project_id,
                    kind:
                      row.project_id || row.kind === 'work' ? 'work' : 'chat',
                    driver: row.driver,
                    model: forkModel,
                    thinkingLevel: forkThinking,
                  }),
              },
            )
            return {
              cancelled: false,
              sessionId: targetId,
              selectedText: point.selectedText,
            }
          },
        )
      } finally {
        await prepared.releaseSession()
      }
    })

  return {
    async tree(sessionId: string) {
      const { store } = await loadStore(sessionId)
      const entries = store.getEntries().map(publicSessionEntry)
      return {
        tree: buildSessionTree(entries),
        branch: store.getBranch().map(publicSessionEntry),
        entries,
        leafId: store.getLeafId(),
      }
    },

    navigateTree(
      sessionId: string,
      targetId: string,
      options: NavigateTreeOptions = {},
    ): Promise<{
      editorText?: string
      cancelled: boolean
      branch: SessionEntry[]
    }> {
      return withSessionLock(sessionId, async () => {
        assertIdle(sessionId, 'navigating the session tree')
        const row = state.db.get<{ project_id: string | null }>(
          'SELECT project_id FROM sessions WHERE id = ?',
          sessionId,
        )
        if (!row) throw new Error(`Session ${sessionId} not found`)
        const { store, saved } = await loadStore(sessionId)
        const target = store.getEntry(targetId)
        if (!target) {
          throw new Error(`Entry ${targetId} is not in the session`)
        }
        const oldLeafId = store.getLeafId()
        if (
          options.expectedLeafId !== undefined &&
          options.expectedLeafId !== oldLeafId
        )
          throw Error('The active branch changed. Refresh and try again.')
        const isUser =
          target.type === 'message' && target.message.role === 'user'
        if (targetId === oldLeafId && !isUser) {
          return {
            cancelled: false,
            branch: store.getBranch().map(publicSessionEntry),
          }
        }
        const controller = new AbortController()
        const messages: ModelMessage[] = [...(saved?.messages ?? [])]
        const prepared = await prepareSessionSetup({
          state,
          sessionId,
          projectId: row.project_id,
          saved,
          store,
          messages,
          signal: controller.signal,
          attachMcp: false,
          allowNoModel: !options.summarize,
        })
        try {
          const { contextManager } = buildTrackerAndContext({
            store,
            saved,
            prepared,
            sessionId,
            projectId: row.project_id,
          })
          const systemPrompt = prepared.builder.build({
            sessionId,
            activeTools: prepared.registry.getActiveTools(),
            deferredToolSummary: prepared.registry.getDeferredToolSummary(),
            extensionSections: prepared.runtimeSections,
          })
          const extView = createExtensionSessionView({
            sessionId,
            cwd: prepared.location.cwd,
            name: prepared.sessionName,
            channel: prepared.boundChannel,
            messages,
            registry: prepared.registry,
            store,
            eventBus: state.options.eventBus,
            projectId: row.project_id,
            signal: controller.signal,
            buildSystem: (sections, override) =>
              override ??
              prepared!.builder.build({
                sessionId,
                activeTools: prepared!.registry.getActiveTools(),
                deferredToolSummary:
                  prepared!.registry.getDeferredToolSummary(),
                extensionSections: {
                  ...prepared!.runtimeSections,
                  ...(sections ?? {}),
                },
              }),
          })
          const result = await executeTreeNavigation({
            session: extView,
            store,
            target,
            oldLeafId,
            options,
            signal: controller.signal,
            beforeTree: (s, prep, sig) =>
              prepared.extensionRunner.beforeTree(s, prep, sig),
            afterTree: (s, event) => prepared.extensionRunner.tree(s, event),
            summarizeBranch: async (entries, focus, sig) => {
              const branchMessages = entriesToMessages(entries)
              if (!branchMessages.length) return undefined
              const req = await resolveRequestSnapshot(
                prepared.resolved!.model,
                systemPrompt,
                prepared.registry.toProviderTools(),
                branchMessages,
                sig,
                prepared.resolved!.info.maxTokens,
              )
              return contextManager.summarizeBranch(req, 0, focus)
            },
            loadBranch: async () => {},
            save: () => store.flush(),
          })
          return {
            ...result,
            branch: store.getBranch().map(publicSessionEntry),
          }
        } finally {
          await prepared.releaseSession()
        }
      })
    },

    async setLabel(
      sessionId: string,
      entryId: string,
      label: string | undefined,
    ): Promise<void> {
      const { store } = await loadStore(sessionId)
      store.appendLabelChange(
        entryId,
        label?.replace(/[\r\n]+/g, ' ').trim() || undefined,
      )
      await store.flush()
    },

    fork: (sessionId: string, entryId: string, options: ForkOptions = {}) =>
      forkSession(sessionId, entryId, options, false),

    async clone(
      sessionId: string,
      options: Omit<ForkOptions, 'position'> = {},
    ) {
      const { store } = await loadStore(sessionId)
      const leafId = cloneLeaf(store)
      return forkSession(
        sessionId,
        leafId,
        { ...options, position: 'at' },
        true,
      )
    },
  }
}
