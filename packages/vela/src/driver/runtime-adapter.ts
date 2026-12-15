import {
  limitsForModel,
  ModelRegistry,
  reasoningOption,
} from '../providers/models/index.ts'
import {
  type AgentDriver,
  assertSafePathSegment,
  type DriverTurnRequest,
  type DriverTurnResult,
} from '../runtime/driver.ts'
import { MemoryRegistry } from '../runtime/memory/index.ts'
import { builtInSteers, type SteeringInput } from '../runtime/steer-input.ts'
import { errorMessage, silentLogger } from '../shared/logger.ts'
import type { VelaEvent } from './agent/events.ts'
import { classifyAgentError, failureHint } from './agent/retry.ts'
import { ContextManager } from './context/manager.ts'
import { resolveRequestSnapshot } from './context/request.ts'
import type { AssistantModelMessage, ModelMessage } from './messages.ts'
import { createRuntimeBackgroundController } from './runtime-background.ts'
import {
  createRuntimeControl,
  type RuntimeControlHandle,
} from './runtime-control.ts'
import {
  createDriverSharedState,
  disposeDriverSharedState,
} from './runtime-dispose.ts'
import {
  recordRuntimeDreamTurn,
  scheduleRuntimeAutoDream,
} from './runtime-dream.ts'
import { flushEnvironmentResets } from './runtime-environment-reset.ts'
import { createRuntimeEventForwarder } from './runtime-events.ts'
import { createExtensionSessionView } from './runtime-extensions.ts'
import {
  type PreparedSessionEnv,
  prepareSessionSetup,
} from './runtime-session-setup.ts'
import {
  commitSteeredInboxInTx,
  enqueueDurableSteer,
  flushSessionSteering,
  takeSessionSteering,
} from './runtime-steering.ts'
import { scheduleSessionTitle } from './runtime-title.ts'
import {
  assistantText,
  prepareRuntimeTurnMessages,
  resolveRunInputMeta,
  resolveRunSilenceAndDepth,
} from './runtime-turn.ts'
import {
  applyBeforeAgentStartHooks,
  applyInputExtensionHooks,
  loadEffectiveHookInput,
  saveEffectiveHookInput,
  wireRuntimeToolInterception,
  wrapModelWithExtensionHooks,
} from './runtime-turn-hooks.ts'
import type {
  RuntimeMcpAdapter,
  RuntimeMcpLease,
  VelaAgentDriverOptions,
} from './runtime-types.ts'
import {
  resolveRunProducer,
  runPostTurnCompaction,
} from './session/defaults.ts'
import { SessionStore } from './session/index.ts'
import { pendingToolCalls } from './session/recovery.ts'
import { repairStoppedPendingToolStepInTx } from './step-recovery.ts'
import { CONTEXT_WINDOW, TokenTracker } from './usage/tracker.ts'
import { VelaDriver } from './vela-driver.ts'

export type { RuntimeMcpAdapter, RuntimeMcpLease, VelaAgentDriverOptions }

export type VelaAgentDriverHandle = AgentDriver & {
  control: RuntimeControlHandle
}

/**
 * Bridges `Runtime`'s driver-agnostic `AgentDriver` contract onto `VelaDriver`
 * (step-durable SQLite transactions, `SessionStore`, `ToolRegistry`, `ExtensionRunner`,
 * and `EnvironmentRegistry`).
 */
export function createVelaAgentDriver(
  options: VelaAgentDriverOptions,
  workspaces?: import('../runtime/worktrees/fork.ts').ForkWorkspaces,
): VelaAgentDriverHandle {
  const logger = options.logger ?? silentLogger
  const models =
    options.models ??
    new ModelRegistry(
      options.providers,
      options.credentials,
      options.registrations,
    )
  const memoryRegistry = options.memoryRegistry ?? new MemoryRegistry(logger)

  const state = createDriverSharedState({
    options,
    logger,
    models,
    memoryRegistry,
  })

  void state.extHost.reload({
    configured: options.extensions,
    explicit: options.explicitExtensions,
    extensionConfig: options.extensionConfig ?? {},
  })

  const control = createRuntimeControl(state, workspaces)

  const steer = (input: SteeringInput) =>
    enqueueDurableSteer({ state, ...input })
  const driver: VelaAgentDriverHandle = {
    name: 'vela',
    control,
    capabilities: {
      recovery: 'step',
      executionEnv: 'managed',
      steer: true,
      approval: true,
    },
    steer(sessionId, text, images) {
      return steer({ sessionId, text, images })
    },
    abort(sessionId) {
      state.activeAbort
        .get(sessionId)
        ?.abort(new DOMException('Stopped', 'AbortError'))
    },
    async waitForBackground() {
      while (state.pendingBackgroundTasks.size > 0) {
        await Promise.allSettled([...state.pendingBackgroundTasks])
      }
    },
    dispose() {
      return disposeDriverSharedState(state)
    },
    runTurn(request: DriverTurnRequest): Promise<DriverTurnResult> {
      const promise = runSingleTurn(request)
      state.activeTurns.add(promise)
      void promise.then(
        () => state.activeTurns.delete(promise),
        () => state.activeTurns.delete(promise),
      )
      return promise
    },
  }

  builtInSteers.set(driver, steer)
  return driver

  async function runSingleTurn(
    request: DriverTurnRequest,
  ): Promise<DriverTurnResult> {
    if (state.disposed) {
      return { status: 'stopped' }
    }
    assertSafePathSegment(request.sessionId, 'sessionId')
    const controller = new AbortController()
    const forwardAbort = () => controller.abort(request.abortSignal.reason)
    if (request.abortSignal.aborted) {
      controller.abort(request.abortSignal.reason)
    } else {
      request.abortSignal.addEventListener('abort', forwardAbort, {
        once: true,
      })
    }
    state.activeAbort.set(request.sessionId, controller)
    state.activeSteering.set(request.sessionId, [])
    state.activeSteeringRun.set(request.sessionId, {
      runId: request.runId,
      projectId: request.projectId,
    })
    const deferredSteering: ModelMessage[] = []
    const pendingCommitSteering: ModelMessage[] = []
    let waitingHuman = false
    let flushChain: Promise<void> = Promise.resolve()
    const flushSteering = (wake: boolean): Promise<void> => {
      flushChain = flushChain
        .catch(() => {})
        .then(() =>
          flushSessionSteering({
            db: options.db,
            blobs: options.blobs,
            sessionId: request.sessionId,
            projectId: request.projectId,
            activeSteering: state.activeSteering,
            activeSteeringInboxIds: state.activeSteeringInboxIds,
            pendingSteerAttaches: state.pendingSteerAttaches,
            deferredSteering,
            pendingCommitSteering,
            wake,
            shouldWakeSession: !waitingHuman && !state.disposed,
            wakeSession: request.wakeSession ?? options.wakeSession,
          }),
        )
      return flushChain
    }

    let releasedClaim = false
    let claim:
      | {
          runId: string
          ownerToken: string
          resumedFromWaitingHuman: boolean
          release: () => void
        }
      | undefined
    let store: SessionStore | undefined
    let prepared: PreparedSessionEnv | undefined
    let lastAssistant: AssistantModelMessage | undefined
    let lastAssistantEntryId: string | undefined
    let committedInTx = false
    let isSilent = false
    let systemPromptOverride: string | undefined
    let turnSections: Record<string, string> | undefined

    try {
      const activeStore = new SessionStore(request.sessionId, options.db, {
        blobsDir: () => options.blobs.rootDir,
        logger,
      })
      store = activeStore
      const saved = await activeStore.loadSaved()

      const inputMeta = resolveRunInputMeta(options.db, request)
      const runState = resolveRunSilenceAndDepth(
        options.db,
        request.runId,
        inputMeta.handoffDepth ?? 0,
      )
      isSilent = runState.isSilent
      state.activeRunMeta.set(request.sessionId, {
        runId: request.runId,
        projectId: request.projectId,
        replyToMessageId: inputMeta.replyToMessageId,
        handoffDepth: runState.handoffDepth,
        channelTarget: inputMeta.channelTarget,
        humanProvenance: inputMeta.humanProvenance,
        attachments: inputMeta.attachments,
        markSilent: () => {
          isSilent = true
          runState.markSilent()
        },
      })

      const messages: ModelMessage[] = [...(saved?.messages ?? [])]
      const buildSystemPrompt = () =>
        systemPromptOverride ??
        (prepared
          ? prepared.builder.build({
              sessionId: request.sessionId,
              activeTools: prepared.registry.getActiveTools(),
              deferredToolSummary: prepared.registry.getDeferredToolSummary(),
              extensionSections: turnSections
                ? { ...prepared.runtimeSections, ...turnSections }
                : prepared.runtimeSections,
            })
          : '')

      prepared = await prepareSessionSetup({
        state,
        sessionId: request.sessionId,
        projectId: request.projectId,
        runId: request.runId,
        saved,
        store: activeStore,
        messages,
        signal: controller.signal,
        attachMcp: true,
        allowNoModel: false,
        buildSystem: buildSystemPrompt,
        wakeSession: request.wakeSession,
        flushOutbox: request.flushOutbox,
      })

      if (!prepared.resolved) {
        throw new Error(
          prepared.modelError ??
            `No model configured for session ${request.sessionId}`,
        )
      }
      const resolved = prepared.resolved
      if (typeof prepared.modelInput === 'string' && resolved.info.ref) {
        activeStore.setModelChoice(resolved.info.ref)
      }
      activeStore.setThinkingLevelChoice(prepared.thinkingLevel)
      const registry = prepared.registry
      const extensionRunner = prepared.extensionRunner

      let bgController = state.sessionBackgrounds.get(request.sessionId)
      if (!bgController) {
        bgController = createRuntimeBackgroundController({
          environments: options.environments,
          db: options.db,
          sessionId: request.sessionId,
          runId: request.runId,
          wakeSession: request.wakeSession ?? options.wakeSession,
          location: prepared.location,
        })
        state.sessionBackgrounds.set(request.sessionId, bgController)
      } else {
        bgController.setRunContext({
          runId: request.runId,
          wakeSession: request.wakeSession ?? options.wakeSession,
          location: prepared.location,
        })
      }
      registry.background = bgController

      const extView = createExtensionSessionView({
        sessionId: request.sessionId,
        cwd: prepared.location.cwd,
        name: prepared.sessionName,
        channel: prepared.boundChannel,
        messages,
        registry,
        store: activeStore,
        eventBus: options.eventBus,
        runId: request.runId,
        projectId: request.projectId,
        signal: controller.signal,
        onEmit: (ev) => extensionRunner.notify(ev, extView),
        onSetActiveTools: (names) =>
          state.sessionActiveTools.set(
            request.sessionId,
            names ? [...names] : undefined,
          ),
        buildSystem: (sections, override) =>
          (override === undefined ? systemPromptOverride : override) ??
          prepared!.builder.build({
            sessionId: request.sessionId,
            activeTools: registry.getActiveTools(),
            deferredToolSummary: registry.getDeferredToolSummary(),
            extensionSections: {
              ...prepared!.runtimeSections,
              ...(turnSections ?? {}),
              ...(sections ?? {}),
            },
          }),
      })
      await prepared.ensureSessionStarted(extView)

      wireRuntimeToolInterception({
        registry,
        prepared,
        extensionRunner,
        extView,
        sessionId: request.sessionId,
        signal: controller.signal,
        toolApprovalCheck: options.toolApprovalCheck,
      })

      const tracker = new TokenTracker((record) =>
        activeStore.recordUsageRecord(record),
      )
      tracker.setModel(
        resolved.info.contextWindow ?? CONTEXT_WINDOW,
        resolved.info.cost,
        {
          keepCalibration: true,
        },
      )
      for (const message of messages) tracker.addMessage(message)
      if (saved?.latestAssistantUsage) {
        tracker.restoreCalibration(
          saved.latestAssistantUsage.inputTokens,
          saved.latestAssistantUsage.outputTokens,
          saved.latestAssistantUsage.trailingMessages,
        )
      }
      const effectiveLimits = limitsForModel(
        resolved.info,
        prepared.effectiveLimitsConfig,
      )
      const forwardBase = createRuntimeEventForwarder(request, (msg) => {
        lastAssistant = msg
      })
      const forwardEvent = (ev: VelaEvent) => {
        if (ev.type === 'compaction_start' && ev.reason === 'threshold')
          state.thresholdCompactions.add(request.sessionId)
        if (ev.type === 'compaction_end' && ev.reason === 'threshold')
          state.thresholdCompactions.delete(request.sessionId)
        forwardBase(ev)
        extensionRunner.notify(ev, extView)
      }
      const contextManager = new ContextManager(
        activeStore,
        tracker,
        { messages, timestamps: new Map(), summary: '' },
        forwardEvent,
        effectiveLimits,
      )
      contextManager.autoCompaction = prepared.effectiveAutoCompaction

      const alreadyHasRunMessages = Boolean(
        options.db.get<{ ok: number }>(
          `SELECT 1 AS ok FROM vela_messages WHERE session_id = ? AND run_id = ? AND kind = 'message' AND role = 'user' LIMIT 1`,
          request.sessionId,
          request.runId,
        ),
      )

      if (!request.recoverPending) {
        repairStoppedPendingToolStepInTx({
          db: options.db,
          store: activeStore,
          sessionId: request.sessionId,
          messages,
          runId: request.runId,
          onMessageCommittedInTx: (messageId, message) =>
            request.onEvent({
              type: 'message_committed',
              runId: request.runId,
              messageId,
              message,
            }),
        })
      }

      if (!alreadyHasRunMessages) {
        await control.flushPendingBash(
          request.sessionId,
          activeStore,
          messages,
          tracker,
        )
      }

      let effectiveRequest = request
      const savedHookInput = loadEffectiveHookInput(options.db, request.runId)
      if (!alreadyHasRunMessages && savedHookInput === undefined) {
        const hookRes = await applyInputExtensionHooks({
          extensionRunner,
          extView,
          request,
        })
        effectiveRequest = hookRes.request
        if (hookRes.handledAll) {
          return {
            status: 'completed',
            replyText: '',
            silent: true,
            committedInTx: false,
          }
        }
        if (hookRes.changed) {
          saveEffectiveHookInput(options.db, request.runId, effectiveRequest)
        }
      } else if (savedHookInput?.inputs) {
        const savedIds = new Set(savedHookInput.inputs.map((i) => i.id))
        const extraApprovals = request.inputs.filter(
          (i) => i.source === 'approval' && !savedIds.has(i.id),
        )
        effectiveRequest = {
          ...request,
          inputs: [...savedHookInput.inputs, ...extraApprovals],
        }
      }

      const deferWaitForInput =
        alreadyHasRunMessages && pendingToolCalls(messages).length > 0
      const flushResets = () =>
        flushEnvironmentResets(
          options.db,
          activeStore,
          tracker,
          messages,
          request,
          prepared!.location.environment,
        )
      const prepareTurnMessages = (defer: boolean) =>
        prepareRuntimeTurnMessages({
          worktreeMetadata: options.worktreeMetadata,
          db: options.db,
          blobs: options.blobs,
          store: activeStore,
          tracker,
          request: effectiveRequest,
          messages,
          memoryActive: prepared!.memoryActive,
          memoryStores: prepared!.memoryStores,
          resolveEnv: prepared!.resolveEnv,
          signal: controller.signal,
          skills: prepared!.resources.skills,
          promptTemplates: prepared!.resources.promptTemplates,
          onlyWaitForInput: alreadyHasRunMessages,
          deferWaitForInput: defer,
          flushEnvironmentResets: flushResets,
        })
      let turnUserMsg = await prepareTurnMessages(deferWaitForInput)

      // Like pi: hook messages go after the user message they respond to. A resumed run commits
      // them only if it has neither a hook note nor a reply yet (a fresh run has no rows).
      const hookOutputCommitted = Boolean(
        options.db.get<{ ok: number }>(
          `SELECT 1 AS ok FROM vela_messages WHERE session_id = ? AND run_id = ? AND (kind = 'custom_message' OR role = 'assistant') LIMIT 1`,
          request.sessionId,
          request.runId,
        ),
      )
      const beforeAgentStartResult = await applyBeforeAgentStartHooks({
        extensionRunner,
        extView,
        prepared,
        request: effectiveRequest,
        activeStore,
        messages,
        tracker,
        hookOutputCommitted,
        ...(savedHookInput !== undefined
          ? { hookInputText: savedHookInput.hookInputText }
          : {}),
      })
      systemPromptOverride = beforeAgentStartResult.systemPrompt
      turnSections = beforeAgentStartResult.sections

      if (prepared.specialModel?.addInput) {
        const humanInput = effectiveRequest.inputs
          .filter((i) => i.source === 'user' || i.source === 'channel')
          .map((i) =>
            typeof i.payload.text === 'string' ? i.payload.text : '',
          )
          .filter(Boolean)
          .join('\n\n')
        if (humanInput) {
          prepared.specialModel.addInput(humanInput)
        }
      }

      committedInTx = false
      let attemptedDreamInTx = false
      const driver = new VelaDriver({
        sessionId: request.sessionId,
        db: options.db,
        store: activeStore,
        registry,
        tracker,
        onEvent: forwardEvent,
      })

      claim = {
        runId: request.runId,
        ownerToken: request.ownerToken,
        resumedFromWaitingHuman: request.recoverPending,
        release: () => {
          releasedClaim = true
        },
      }

      const activeRegistry = registry
      const buildSnapshot = (sig?: AbortSignal) =>
        resolveRequestSnapshot(
          resolved.model,
          buildSystemPrompt(),
          activeRegistry.toProviderTools(),
          messages,
          sig,
          resolved.info.maxTokens,
        )

      const turnModel = wrapModelWithExtensionHooks(
        resolved.model,
        extensionRunner,
        extView,
      )

      const result = await driver.run({
        model: turnModel,
        producer: () =>
          resolveRunProducer(
            resolved.model,
            prepared!.modelInput!,
            resolved.info.provider,
            prepared!.boundChannel,
            (provider, channel) =>
              prepared!.activeModels.authMode(provider, channel),
          ),
        systemPrompt: buildSystemPrompt,
        messages,
        beforeModelStep: flushResets,
        prepareContext: (req, next) =>
          contextManager.prepare({ ...req, model: resolved.model }, next),
        transformContext: (msgs, producerForAttempt) =>
          extensionRunner.transformContext(extView, msgs, producerForAttempt),
        trigger: request.trigger,
        claim,
        skipFinishRun: true,
        supportsImages: resolved.info.input?.includes('image') ?? true,
        maxOutputTokens: resolved.info.maxTokens,
        reasoning: reasoningOption(prepared.thinkingLevel, resolved.info),
        limits: effectiveLimits,
        abortSignal: controller.signal,
        recoverPending: request.recoverPending,
        allowWaitingHuman: request.allowWaitingHuman,
        onRecoveryComplete: deferWaitForInput
          ? async () => {
              turnUserMsg = await prepareTurnMessages(false)
            }
          : undefined,
        compactOnOverflow: contextManager.autoCompaction
          ? async (sig) => {
              await contextManager.compact(
                await buildSnapshot(sig),
                undefined,
                'overflow',
              )
            }
          : undefined,
        hasSteering: () =>
          (state.activeSteering.get(request.sessionId)?.length ?? 0) > 0,
        takeSteering: () =>
          takeSessionSteering({
            db: options.db,
            sessionId: request.sessionId,
            activeSteering: state.activeSteering,
            activeSteeringInboxIds: state.activeSteeringInboxIds,
            pendingCommitSteering,
          }),
        onMessageCommittedInTx: (messageId, message) => {
          if (message.role === 'assistant') lastAssistantEntryId = messageId
          commitSteeredInboxInTx({
            db: options.db,
            message,
            messageId,
            runId: request.runId,
            activeSteeringInboxIds: state.activeSteeringInboxIds,
            pendingCommitSteering,
          })
          request.onEvent({
            type: 'message_committed',
            runId: request.runId,
            messageId,
            message,
          })
        },
        onTerminalCommitInTx: request.onTerminalCommitInTx
          ? ({ assistantEntryId, assistant }) => {
              const live = state.activeSteering.get(request.sessionId)
              if (live?.length) deferredSteering.push(...live)
              state.activeSteering.delete(request.sessionId)
              lastAssistant = assistant
              lastAssistantEntryId = assistantEntryId
              if (prepared!.memoryActive && !isSilent && !state.disposed) {
                recordRuntimeDreamTurn({
                  db: options.db,
                  activeDreams: state.activeDreams,
                  localStore: prepared!.memoryStores.local,
                  projectId: request.projectId,
                  sessionId: request.sessionId,
                  userEntryId: turnUserMsg.userEntryId,
                  hasHumanText: turnUserMsg.hasHumanText,
                })
                attemptedDreamInTx = true
              }
              request.onTerminalCommitInTx?.({
                status: 'completed',
                replyText: assistantText(assistant),
                silent: isSilent,
                ...(lastAssistantEntryId
                  ? { assistantMessageId: lastAssistantEntryId }
                  : {}),
              })
            }
          : undefined,
      })

      committedInTx = Boolean(result.committedInTx)
      const waitingApproval = options.db.get<{ id: string }>(
        "SELECT id FROM approvals WHERE run_id = ? AND status = 'pending' LIMIT 1",
        request.runId,
      )
      if (result.reason === 'waiting_human' || waitingApproval) {
        waitingHuman = true
        await flushSteering(true)
        return {
          status: 'waiting_human',
          replyText: assistantText(lastAssistant),
          silent: isSilent,
          committedInTx,
          ...(lastAssistantEntryId
            ? { assistantMessageId: lastAssistantEntryId }
            : {}),
        }
      }
      await flushSteering(!controller.signal.aborted)

      await runPostTurnCompaction({
        enabled: contextManager.autoCompaction && !isSilent && !state.disposed,
        signal: controller.signal,
        isDraining: () => state.disposed,
        buildSnapshot: () => buildSnapshot(controller.signal),
        compactIfNeeded: (req) => contextManager.compactIfNeeded(req),
        warn: (msg) => logger.warn(`[runtime] auto-compaction skipped: ${msg}`),
      })

      const reply = assistantText(lastAssistant)
      if (!isSilent && reply)
        scheduleSessionTitle(state, request, prepared, tracker, reply)
      if (prepared.memoryActive && !isSilent && !state.disposed) {
        if (!committedInTx || !attemptedDreamInTx) {
          recordRuntimeDreamTurn({
            db: options.db,
            activeDreams: state.activeDreams,
            localStore: prepared.memoryStores.local,
            projectId: request.projectId,
            sessionId: request.sessionId,
            userEntryId: turnUserMsg.userEntryId,
            hasHumanText: turnUserMsg.hasHumanText,
          })
        }
        scheduleRuntimeAutoDream({
          db: options.db,
          activeDreams: state.activeDreams,
          pendingBackgroundTasks: state.pendingBackgroundTasks,
          localStore: prepared.memoryStores.local,
          projectId: request.projectId,
          sessionId: request.sessionId,
          dreamEnabled: state.reloadable.dreamEnabled,
          resolved,
          tracker,
          resolveEnv: prepared.resolveEnv,
          signal: state.disposeController.signal,
          logger,
        })
      }

      return {
        status: 'completed',
        replyText: reply,
        silent: isSilent,
        committedInTx,
        ...(lastAssistantEntryId
          ? { assistantMessageId: lastAssistantEntryId }
          : {}),
      }
    } catch (error) {
      if (committedInTx) {
        return {
          status: 'completed',
          replyText: assistantText(lastAssistant),
          silent: isSilent,
          committedInTx: true,
          ...(lastAssistantEntryId
            ? { assistantMessageId: lastAssistantEntryId }
            : {}),
        }
      }
      if (controller.signal.aborted) {
        return { status: 'stopped' }
      }
      const errorKind = classifyAgentError(error)
      return {
        status: 'failed',
        error: errorMessage(error),
        errorKind,
        errorHint: failureHint(errorKind, error),
      }
    } finally {
      try {
        await flushSteering(!controller.signal.aborted)
      } catch (error) {
        logger.warn(
          `[runtime] failed preserving unconsumed steer inputs for ${request.sessionId}: ${errorMessage(error)}`,
        )
      }
      if (prepared?.specialModel?.flush) {
        await prepared.specialModel.flush().catch((err) => {
          logger.warn(
            `[record] failed flushing recording: ${errorMessage(err)}`,
          )
        })
      }
      if (store && prepared?.registry) {
        store.setDiscoveredTools(prepared.registry.discoveredTools)
      }
      if (claim && !releasedClaim) claim.release()
      request.abortSignal.removeEventListener('abort', forwardAbort)
      state.thresholdCompactions.delete(request.sessionId)
      state.activeAbort.delete(request.sessionId)
      state.activeSteering.delete(request.sessionId)
      state.activeSteeringRun.delete(request.sessionId)
      state.activeRunMeta.delete(request.sessionId)
      if (prepared?.mcpLease) {
        state.activeMcpLeases.delete(prepared.mcpLease)
        await prepared.mcpLease.release().catch(() => {})
      }
      if (prepared?.registry) {
        await prepared.registry.waitForIdle().catch(() => {})
      }
      await prepared?.releaseSession().catch(() => {})
    }
  }
}
