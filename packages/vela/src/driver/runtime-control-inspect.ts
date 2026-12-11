import { randomUUID } from 'node:crypto'
import type { VelaDatabase } from '../db/index.ts'
import { resolveProviderTools } from '../providers/index.ts'
import { supportedThinkingLevels } from '../providers/models/catalog.ts'
import { THINKING_LEVELS } from '../providers/models/index.ts'
import {
  extractInboxText,
  listPendingUserInboxEntries,
} from '../runtime/control-inbox.ts'
import type { RuntimeEventPayload } from '../runtime/events.ts'
import type { VelaLimits } from '../shared/limits.ts'
import { estimateMessagesTokens, type ModelMessage } from './messages.ts'
import { appendPendingBash, queuePendingBash } from './pending-bash.ts'
import { createRuntimeBackgroundController } from './runtime-background.ts'
import {
  createExtensionSessionView,
  NATIVE_COMMANDS,
  runNativeRuntimeCommand,
} from './runtime-extensions.ts'
import {
  type DriverSharedState,
  type PreparedSessionEnv,
  prepareSessionSetup,
} from './runtime-session-setup.ts'
import type {
  CliSessionInspection,
  RuntimePromptPreview,
  SessionInspectionOptions,
} from './runtime-types.ts'
import {
  type BashExecutionEntry,
  bashExecutionToText,
  publicSessionEntry,
} from './session/entries.ts'
import type { SessionStore } from './session/index.ts'
import { pendingToolCalls } from './session/recovery.ts'
import { formatSkillsForPrompt } from './skills/loader.ts'
import { OutputTail } from './tools/output-tail.ts'
import { type BashResult, runBash } from './tools/shell.ts'
import type { TokenTracker } from './usage/tracker.ts'

export interface InspectAndBashDeps {
  state: DriverSharedState
  withSessionLock: <T>(sessionId: string, task: () => Promise<T>) => Promise<T>
  isSessionRunning: (sessionId: string) => boolean
  loadStore: (sessionId: string) => Promise<{
    store: SessionStore
    saved: Awaited<ReturnType<SessionStore['loadSaved']>>
  }>
  emitNotify: (
    sessionId: string,
    projectId: string | null,
    message: string,
    level?: 'info' | 'warning' | 'error',
  ) => void
  buildTrackerAndContext: (options: {
    store: SessionStore
    saved: Awaited<ReturnType<SessionStore['loadSaved']>>
    prepared: PreparedSessionEnv
    sessionId: string
    projectId: string | null
  }) => { tracker: TokenTracker; effectiveLimits: VelaLimits }
}

function readTurnFailures(
  db: VelaDatabase,
  sessionId: string,
): CliSessionInspection['turnFailures'] {
  // The last saved message can be a tool result when the next model request fails before writing text.
  const rows = db.all<{
    entryId: string
    failure: string
  }>(
    `WITH last_messages AS (
       SELECT m.run_id, m.id,
              ROW_NUMBER() OVER (PARTITION BY m.run_id ORDER BY m.seq DESC) AS position
       FROM vela_messages m JOIN runs r ON r.id = m.run_id AND r.status = 'failed'
       WHERE m.session_id = ? AND m.kind IN ('message', 'custom_message')
     )
     SELECT m.id AS entryId, e.payload_json AS failure FROM last_messages m
     JOIN events e ON e.run_id = m.run_id AND e.session_id = ? AND e.type = 'run_finished'
     WHERE m.position = 1 AND json_extract(e.payload_json, '$.status') = 'failed'`,
    sessionId,
    sessionId,
  )
  return Object.fromEntries(
    rows.map(({ entryId, failure }) => {
      const { error, errorHint, errorKind } = JSON.parse(failure) as Extract<
        RuntimeEventPayload,
        { type: 'run_finished' }
      >
      return [entryId, { error, errorHint, errorKind }]
    }),
  )
}

/** Session inspection, user `!` bash execution, abort, and slash command execution. */
export function createInspectAndBashControl(deps: InspectAndBashDeps) {
  const {
    state,
    isSessionRunning,
    loadStore,
    emitNotify,
    buildTrackerAndContext,
  } = deps

  function backgroundFor(
    sessionId: string,
    location: PreparedSessionEnv['location'],
  ) {
    const existing = state.sessionBackgrounds.get(sessionId)
    if (existing) {
      existing.setRunContext({ location })
      return existing
    }
    const background = createRuntimeBackgroundController({
      environments: state.options.environments,
      db: state.db,
      sessionId,
      runId: randomUUID(),
      wakeSession: state.options.wakeSession,
      location,
    })
    state.sessionBackgrounds.set(sessionId, background)
    return background
  }

  return {
    async inspect(
      sessionId: string,
      options?: SessionInspectionOptions,
    ): Promise<CliSessionInspection> {
      const row = state.db.get<{
        project_id: string | null
        parent_session_id: string | null
      }>(
        'SELECT project_id, parent_session_id FROM sessions WHERE id = ?',
        sessionId,
      )
      if (!row) throw new Error(`Session ${sessionId} not found`)
      const { store, saved } = await loadStore(sessionId)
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
        const { tracker, effectiveLimits } = buildTrackerAndContext({
          store,
          saved,
          prepared,
          sessionId,
          projectId: row.project_id,
        })
        const activeTools = prepared.registry.getActiveTools()
        const allTools = prepared.registry.getAllTools().map((t) => t.name)
        const availableThinkingLevels = prepared.resolved
          ? supportedThinkingLevels(prepared.resolved.info, THINKING_LEVELS)
          : [...THINKING_LEVELS]
        const extCommands = prepared.extensionRunner.commands().map((c) => ({
          name: c.name,
          ...(c.description ? { description: c.description } : {}),
          source: 'extension' as const,
          extension: c.extension,
        }))
        const commands = [...NATIVE_COMMANDS, ...extCommands]
        const runningJobs =
          state.sessionBackgrounds
            .get(sessionId)
            ?.tasks()
            .filter((t) => t.snapshot.state === 'running') ?? []
        const dbEntries = listPendingUserInboxEntries(state.db, sessionId)
        const dbIds = new Set(dbEntries.map((e) => e.id))
        const dbSteering = dbEntries.map((e) => e.text)
        const liveSteering: string[] = []
        for (const m of state.activeSteering.get(sessionId) ?? []) {
          const inboxId = state.activeSteeringInboxIds.get(m)
          if (inboxId) {
            if (dbIds.has(inboxId)) continue
            const row = state.db.get<{ status: string; payload_json: string }>(
              'SELECT status, payload_json FROM inbox_events WHERE id = ?',
              inboxId,
            )
            if (row?.status !== 'pending') continue
            const text = extractInboxText(row.payload_json)
            if (text !== undefined) liveSteering.push(text)
            continue
          }
          liveSteering.push(
            typeof m.content === 'string'
              ? m.content
              : JSON.stringify(m.content),
          )
        }

        let promptSnapshot: RuntimePromptPreview | undefined
        if (options?.previewPrompt) {
          const systemPrompt = prepared.builder.build({
            sessionId,
            activeTools,
            deferredToolSummary: prepared.registry.getDeferredToolSummary(),
            extensionSections: prepared.runtimeSections,
          })
          const resolvedTools = await resolveProviderTools(
            prepared.resolved?.model ?? '',
            prepared.registry.toProviderTools(),
          )
          const skillsStr =
            formatSkillsForPrompt(
              prepared.resources.skills,
              activeTools.map((t) => t.name),
            ) ?? ''
          const ctxParams = {
            extensionSections: prepared.runtimeSections,
            deferredToolSummary: prepared.registry.getDeferredToolSummary(),
            sessionId,
            activeTools,
          }
          promptSnapshot = {
            windowTokens: tracker.contextWindow,
            systemPrompt,
            systemPromptChars: systemPrompt.length,
            toolDescriptionChars: JSON.stringify(resolvedTools.toolDefinitions)
              .length,
            skillsChars: skillsStr.length,
            extensionSections: { ...prepared.runtimeSections },
            stages: prepared.builder.status(ctxParams),
          }
        }

        const modelInfo = prepared.resolved
          ? {
              ...prepared.resolved.info,
              ...(typeof prepared.modelInput === 'string'
                ? (() => {
                    const provider = prepared.modelInput.slice(
                      0,
                      prepared.modelInput.indexOf('/'),
                    )
                    const plan = prepared.activeModels.planLabel(
                      provider,
                      prepared.boundChannel,
                    )
                    return plan ? { planLabel: plan } : {}
                  })()
                : {}),
            }
          : undefined

        const includeEntries = options?.includeEntries !== false
        return {
          sessionId,
          cwd: prepared.location.cwd,
          ...(prepared.sessionName ? { name: prepared.sessionName } : {}),
          ...(prepared.boundChannel ? { channel: prepared.boundChannel } : {}),
          ...(row.parent_session_id
            ? { parentSession: row.parent_session_id }
            : {}),
          persistence:
            state.db.path === ':memory:'
              ? { type: 'memory' as const }
              : { type: 'file' as const, path: state.db.path },
          ...(modelInfo ? { modelInfo } : {}),
          ...(prepared.modelError ? { modelError: prepared.modelError } : {}),
          thinkingLevel: prepared.thinkingLevel,
          availableThinkingLevels,
          limits: effectiveLimits,
          usage: (() => {
            const snap = tracker.snapshot()
            return {
              tokens: snap.tokens,
              contextWindow: snap.contextWindow,
              percent: snap.percent,
              totals: snap.totals,
            }
          })(),
          ...(options?.includeMessageTokens && {
            estimatedMessageTokens: messages.length
              ? estimateMessagesTokens(messages)
              : 0,
          }),
          ...(options?.includeTurnFailures && {
            turnFailures: readTurnFailures(state.db, sessionId),
          }),
          entries: includeEntries
            ? store.getEntries().map(publicSessionEntry)
            : [],
          branch: includeEntries
            ? store.getBranch().map(publicSessionEntry)
            : [],
          leafId: store.getLeafId(),
          allTools,
          activeTools: activeTools.map((t) => t.name),
          commands,
          extensions: prepared.extensionRunner.loaded().map((e) => ({
            name: e.name,
            tools: [...e.tools],
            providers: [...e.providers],
            commands: [...e.commands],
          })),
          extensionErrors: prepared.extensionErrors,
          hooks: prepared.extensionRunner.toolHandlers(),
          runningJobs,
          // The worker may still be releasing resources after publishing run_finished.
          isRunning:
            state.thresholdCompactions.has(sessionId) ||
            !!state.db.get(
              "SELECT 1 FROM sessions WHERE id=? AND state='running'",
              sessionId,
            ),
          isBashRunning: state.activeBash.has(sessionId),
          queuedSteering: [...dbSteering, ...liveSteering],
          resources: {
            trusted: prepared.resources.trusted,
            contextFiles: prepared.resources.contextFiles.map((f) => ({
              ...f,
            })),
            skills: prepared.resources.skills.map(
              ({ name, description, filePath, disableModelInvocation }) => ({
                name,
                description,
                filePath,
                ...(disableModelInvocation ? { disableModelInvocation } : {}),
              }),
            ),
            promptTemplates: prepared.resources.promptTemplates.map(
              ({ name, description, argumentHint }) => ({
                name,
                description,
                ...(argumentHint ? { argumentHint } : {}),
              }),
            ),
            ...(prepared.projectDefaultTools
              ? { defaultTools: [...prepared.projectDefaultTools] }
              : {}),
            ...(prepared.enabledModels
              ? { enabledModels: [...prepared.enabledModels] }
              : {}),
          },
          ...(promptSnapshot ? { promptSnapshot } : {}),
        }
      } finally {
        await prepared.releaseSession()
      }
    },

    async execBash(
      sessionId: string,
      command: string,
      options: { excludeFromContext?: boolean; id?: string } = {},
    ): Promise<BashResult> {
      if (state.activeBash.has(sessionId)) {
        throw new Error(
          'A shell command is already running: wait for it or call abortBash()',
        )
      }
      const controller = new AbortController()
      state.activeBash.set(sessionId, controller)
      let onAbort!: () => void
      const cancelled = new Promise<undefined>((resolve) => {
        onAbort = () => resolve(undefined)
        controller.signal.addEventListener('abort', onAbort, { once: true })
      })
      const execute = async (): Promise<BashResult> => {
        let prepared: PreparedSessionEnv | undefined
        let setupPromise: Promise<unknown> | undefined
        // Set once setup runs `session_start`; shutdown must then wait for it to finish
        let starting = false
        try {
          const row = state.db.get<{ project_id: string | null }>(
            'SELECT project_id FROM sessions WHERE id = ?',
            sessionId,
          )
          if (!row) throw new Error(`Session ${sessionId} not found`)
          const { store, saved } = await loadStore(sessionId)
          let result: BashResult
          if (!controller.signal.aborted) {
            const setup = (async () => {
              prepared = await prepareSessionSetup({
                state,
                sessionId,
                projectId: row.project_id,
                saved,
                store,
                messages: [...(saved?.messages ?? [])],
                signal: controller.signal,
                attachMcp: false,
                allowNoModel: true,
              })
              const env = await prepared.resolveEnv()
              const bg = backgroundFor(sessionId, prepared.location)
              const extView = createExtensionSessionView({
                sessionId,
                cwd: prepared.location.cwd,
                name: prepared.sessionName,
                channel: prepared.boundChannel,
                messages: [...(saved?.messages ?? [])],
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
                onSetActiveTools: (names) =>
                  state.sessionActiveTools.set(
                    sessionId,
                    names ? [...names] : undefined,
                  ),
              })
              // Cancelled while setting up: never start a session nobody will use
              if (controller.signal.aborted) return undefined
              starting = true
              await prepared.ensureSessionStarted(extView)
              return { env, bg }
            })()
            setupPromise = setup
            const ready = await Promise.race([
              setup.catch((error) => {
                if (!controller.signal.aborted) throw error
                return undefined
              }),
              cancelled,
            ])
            if (controller.signal.aborted || !ready) {
              result = {
                output: '',
                exitCode: undefined,
                cancelled: true,
                truncated: false,
              }
            } else {
              const output = new OutputTail()
              const start = (signal: AbortSignal) =>
                runBash(command, {
                  env: ready.env,
                  signal,
                  onDelta: (delta) =>
                    state.options.eventBus?.emitDelta({
                      type: 'bash_output_delta',
                      sessionId,
                      ...(options.id ? { bashId: options.id } : {}),
                      delta,
                    }),
                  output,
                })
              const fg = ready.bg.watch({
                command,
                signal: controller.signal,
                output,
                start,
                excludeFromContext: options.excludeFromContext,
                exit: (settled) => ({
                  exitCode: settled.exitCode,
                  spillPath: settled.fullOutputPath,
                }),
              })
              const outcome = await Promise.race([
                fg.result.then((value) => ({
                  type: 'result' as const,
                  value,
                })),
                fg.detached.then((admission) => ({
                  type: 'detached' as const,
                  admission,
                })),
              ])
              result =
                outcome.type === 'result'
                  ? outcome.value
                  : {
                      output: outcome.admission.output,
                      exitCode: undefined,
                      cancelled: false,
                      truncated: outcome.admission.truncated,
                      backgroundTaskId: outcome.admission.id,
                    }
            }
          } else {
            result = {
              output: '',
              exitCode: undefined,
              cancelled: true,
              truncated: false,
            }
          }
          const entry: Omit<
            BashExecutionEntry,
            'id' | 'parentId' | 'timestamp'
          > = {
            type: 'bash_execution',
            command,
            output: result.output,
            ...(result.exitCode === undefined
              ? {}
              : { exitCode: result.exitCode }),
            cancelled: result.cancelled,
            truncated: result.truncated,
            ...(result.fullOutputPath
              ? { fullOutputPath: result.fullOutputPath }
              : {}),
            ...(result.backgroundTaskId
              ? { backgroundTaskId: result.backgroundTaskId }
              : {}),
            ...(options.excludeFromContext ? { excludeFromContext: true } : {}),
          }
          const { store: latestStore, saved: latestSaved } =
            await loadStore(sessionId)
          let hasPending = false
          try {
            hasPending =
              pendingToolCalls(latestSaved?.messages ?? []).length > 0
          } catch {
            hasPending = true
          }
          if (isSessionRunning(sessionId) || hasPending) {
            // A user message cannot go between a tool call and its results; the next turn attaches it.
            queuePendingBash(state.db, sessionId, entry)
          } else {
            const msg = options.excludeFromContext
              ? undefined
              : ({
                  role: 'user',
                  content: bashExecutionToText(entry as BashExecutionEntry),
                } satisfies ModelMessage)
            latestStore.runInTransaction(() => {
              // Older results queued while the session was busy go first, keeping completion order
              appendPendingBash(state.db, sessionId, latestStore)
              latestStore.appendBashExecution(entry, msg)
            })
            await latestStore.flush()
          }
          return result
        } finally {
          controller.signal.removeEventListener('abort', onAbort)
          if (state.activeBash.get(sessionId) === controller) {
            state.activeBash.delete(sessionId)
          }
          if (controller.signal.aborted) {
            // Release a lease setup already holds now, even if it is still blocked on
            // the environment; one acquired later is released when setup settles.
            // (releaseSession is idempotent)
            if (!starting) void prepared?.releaseSession().catch(() => {})
            const cleanup = (setupPromise ?? Promise.resolve())
              .catch(() => {})
              .then(() => prepared?.releaseSession())
              .catch(() => {})
            if (starting) {
              // `session_start` is running: dispose waits for it, so shutdown runs after it
              state.activeBashPromises.add(cleanup)
              void cleanup.finally(() =>
                state.activeBashPromises.delete(cleanup),
              )
            }
          } else {
            await prepared?.releaseSession()
          }
        }
      }
      const execPromise = deps.withSessionLock(sessionId, execute)
      state.activeBashPromises.add(execPromise)
      try {
        return await execPromise
      } finally {
        state.activeBashPromises.delete(execPromise)
      }
    },

    abortBash(sessionId: string): void {
      state.activeBash.get(sessionId)?.abort()
    },

    async runCommand(
      sessionId: string,
      input: string,
    ): Promise<{ handled: boolean }> {
      const trimmed = input.trim()
      const match = trimmed.match(/^\/(\S+)(?:\s+([\s\S]*))?$/)
      if (!match) return { handled: false }
      const cmdName = match[1]!
      const cmdArgs = (match[2] ?? '').trim()
      const row = state.db.get<{ project_id: string | null }>(
        'SELECT project_id FROM sessions WHERE id = ?',
        sessionId,
      )
      if (!row) throw new Error(`Session ${sessionId} not found`)
      const { store, saved } = await loadStore(sessionId)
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
        const { tracker } = buildTrackerAndContext({
          store,
          saved,
          prepared,
          sessionId,
          projectId: row.project_id,
        })

        const bg = backgroundFor(sessionId, prepared.location)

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
          onSetActiveTools: (names) =>
            state.sessionActiveTools.set(
              sessionId,
              names ? [...names] : undefined,
            ),
        })
        await prepared.ensureSessionStarted(extView)

        const handledNative = await runNativeRuntimeCommand({
          name: cmdName,
          args: cmdArgs,
          db: state.db,
          memoryActive: prepared.memoryActive,
          memoryStore: prepared.memoryStores.local,
          activeDreams: state.activeDreams,
          projectId: row.project_id,
          sessionId,
          resolvedModel: prepared.resolved
            ? {
                model: prepared.resolved.model,
                cost: prepared.resolved.info.cost,
              }
            : undefined,
          tracker,
          resolveEnv: prepared.resolveEnv,
          background: bg,
          setCacheEnabled: prepared.specialModel?.setCacheEnabled,
          signal: controller.signal,
          notify: (msg, level) =>
            emitNotify(sessionId, row.project_id, msg, level),
        })
        if (handledNative) return { handled: true }
        const handledExt = await prepared.extensionRunner.runCommand(
          extView,
          trimmed,
          controller.signal,
        )
        return { handled: handledExt }
      } finally {
        await prepared.releaseSession()
      }
    },
  }
}
