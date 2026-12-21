import { join } from 'node:path'
import { z } from 'zod'
import type { VelaDatabase } from '../db/index.ts'
import { isChannelEnabledInDb } from '../runtime/channel-ingress.ts'
import {
  forwardToProjectSession,
  listProjectSessions,
  readProjectSessionMessages,
  recordWaitForInput,
  sendProjectSessionMessage,
  sendSessionFile,
  startProjectSession,
} from '../runtime/control-ops.ts'
import type { RuntimeEventBus } from '../runtime/event-bus.ts'
import type {
  BlobStore,
  ChannelBinding,
  ChannelToolSpec,
} from '../runtime/index.ts'
import type { MemoryStore } from '../runtime/memory/index.ts'
import { MAX_HANDOFF_DEPTH } from '../runtime/run-state.ts'
import type { SubscriptionManager } from '../runtime/subscriptions.ts'
import type { TimerScheduler } from '../runtime/timers.ts'
import {
  type WaitForInput,
  waitForInputSchema,
} from '../runtime/wait-for-input.ts'
import type { VelaLogger } from '../shared/logger.ts'
import { localRoutineInstant, routineTimezone } from '../shared/routine-time.ts'
import type { resolveBuiltinProfile } from './builtin-profile.ts'
import { createBackgroundTools } from './extensions/background/tool.ts'
import { createMemoryTool } from './extensions/memory/tool.ts'
import { createTodoTool } from './extensions/todo/tool.ts'
import { preserveRuntimeControlTools } from './runtime-prompt.ts'
import { createRuntimeWebTools } from './runtime-resources.ts'
import { createBinaryResolver } from './tools/binaries.ts'
import { createCoreTools, createSearchTools } from './tools/index.ts'
import {
  type ToolContext,
  type ToolDefinition,
  ToolRegistry,
} from './tools/registry.ts'
import { createToolSearchTool } from './tools/tool-search.ts'

export interface RuntimeToolDeps {
  isProjectHub?: boolean
  createChild?: import('../runtime/worktrees/sessions.ts').CreateChildSession
  db: VelaDatabase
  blobs: BlobStore
  eventBus: RuntimeEventBus
  timers: TimerScheduler
  subscriptions: SubscriptionManager
  scheduleSession: (sessionId: string) => void
  flushOutbox?: () => void
  getChannelTimezone?: (channel: string) => string | undefined
  getRunContext: (sessionId: string) =>
    | {
        runId: string
        projectId: string | null
        replyToMessageId?: string
        handoffDepth?: number
        channelTarget?: {
          channel: string
          externalChatId: string
          threadId?: string
        }
        humanProvenance?: {
          inboxEventId: string
          senderId?: string
          senderName?: string
        }
        attachments?: Array<{
          blobId: string
          name: string
          mimeType?: string
          inlineOnly?: boolean
        }>
        markSilent: () => void
      }
    | undefined
}

const recurringSchema = z
  .object({
    time: z.string().regex(/^(?:[01]\d|2[0-3]):[0-5]\d$/),
    days: z
      .array(z.enum(['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun']))
      .min(1)
      .optional(),
  })
  .strict()

const routineScheduleSchema = z.union([
  z.object({ at: z.string().min(1) }).strict(),
  recurringSchema,
])

const timersToolSchema = z
  .object({
    action: z.enum(['create', 'list', 'edit', 'cancel']),
    kind: z.enum(['routine', 'followup']).optional(),
    id: z.string().min(1).optional(),
    message: z.string().trim().min(1).optional(),
    schedule: routineScheduleSchema.optional(),
    timezone: z.string().min(1).optional(),
    fire_at: z.string().min(1).optional(),
    delay_seconds: z
      .number()
      .positive()
      .max(30 * 86_400)
      .optional(),
  })
  .strict()

const subscriptionsToolSchema = z
  .object({
    action: z.enum(['create', 'list', 'remove']),
    source: z.string().trim().min(1).max(512).optional(),
    key: z.string().trim().min(1).max(512).optional(),
    id: z.string().trim().min(1).max(512).optional(),
  })
  .strict()

function requireRun(deps: RuntimeToolDeps, ctx?: ToolContext) {
  const sessionId = ctx?.sessionId
  if (!sessionId) throw new Error('Runtime tool requires an active session')
  const run = deps.getRunContext(sessionId)
  if (!run) throw new Error(`No active run found for session ${sessionId}`)
  return { sessionId, ...run }
}

/**
 * Creates the platform-agnostic Runtime control-plane tools (`session_*`, `timers`,
 * `subscriptions`, `wait_for_input`, `send_file`) plus `skip_reply` for channel sessions and project hubs.
 */
export function createRuntimeTools(deps: RuntimeToolDeps): ToolDefinition[] {
  const controlCtx = {
    createChild: deps.createChild,
    db: deps.db,
    blobs: deps.blobs,
    eventBus: deps.eventBus,
    scheduleSession: deps.scheduleSession,
    flushOutbox: deps.flushOutbox,
  }

  return [
    {
      name: 'session_start',
      promptSnippet: 'Start a child session with a title and task brief',
      executionMode: 'sequential',
      description: `Start a new child work or topic session in this project. Supply a short title (<=40 chars) and a clear brief with the requester goal and facts needed. Returns immediately after queuing. Enforces a ${MAX_HANDOFF_DEPTH}-hop depth limit.`,
      inputSchema: z
        .object({
          title: z.string().trim().min(1).max(200),
          brief: z.string().trim().min(1),
          driver: z
            .string()
            .trim()
            .min(1)
            .optional()
            .describe('Driver ID for the child session.'),
          model: z
            .string()
            .trim()
            .min(1)
            .optional()
            .describe('Model ID for the selected driver.'),
          thinkingLevel: z.string().trim().min(1).optional(),
          worktree: z
            .boolean()
            .optional()
            .describe(
              'Keep the default (true or omitted) for code, branch, and test tasks so the child session runs in its own managed worktree. Set false only for read-only inspection or status tasks that share the project checkout; never pass false and run git worktree add manually, which leaves the child session cwd outside the worktree.',
            ),
        })
        .strict(),
      execute: async (
        {
          title,
          brief,
          worktree,
          driver,
          model,
          thinkingLevel,
        }: {
          title: string
          brief: string
          worktree?: boolean
          driver?: string
          model?: string
          thinkingLevel?: string
        },
        ctx,
      ) => {
        const run = requireRun(deps, ctx)
        return startProjectSession(controlCtx, {
          callerSessionId: run.sessionId,
          callerRunId: run.runId,
          title,
          brief,
          worktree,
          driver,
          model,
          thinkingLevel,
          currentHandoffDepth: run.handoffDepth,
          replyToMessageId: run.replyToMessageId,
          attachments: run.attachments,
        })
      },
    },
    {
      name: 'session_forward',
      promptSnippet: 'Forward a request to an existing child session',
      executionMode: 'sequential',
      description: `Forward a user-facing request or follow-up to an existing child session. To answer a pending question, copy the human reply verbatim or clearly attribute an answer relayed from an external event. When channel-bound, it is posted in the child thread. Use session_message for internal coordination. Enforces a ${MAX_HANDOFF_DEPTH}-hop depth limit.`,
      inputSchema: z
        .object({
          session_id: z.string().trim().min(1),
          text: z.string().trim().min(1),
        })
        .strict(),
      execute: async (
        { session_id, text }: { session_id: string; text: string },
        ctx,
      ) => {
        const run = requireRun(deps, ctx)
        return forwardToProjectSession(controlCtx, {
          callerSessionId: run.sessionId,
          callerRunId: run.runId,
          targetSessionId: session_id,
          text,
          currentHandoffDepth: run.handoffDepth,
          replyToMessageId: run.replyToMessageId,
          humanProvenance: run.humanProvenance,
        })
      },
    },
    {
      name: 'session_list',
      promptSnippet: 'List project sessions and their states',
      executionMode: 'parallel',
      annotations: { readOnlyHint: true },
      description:
        'List sessions in this project along with their kind, state, and waitingReason.',
      inputSchema: z
        .object({
          include_archived: z.boolean().optional(),
        })
        .strict(),
      execute: async (
        { include_archived }: { include_archived?: boolean },
        ctx,
      ) => {
        const run = requireRun(deps, ctx)
        return {
          sessions: listProjectSessions(deps.db, {
            callerSessionId: run.sessionId,
            includeArchived: include_archived,
          }),
        }
      },
    },
    {
      name: 'session_read',
      promptSnippet: 'Read visible messages from another project session',
      executionMode: 'parallel',
      maxResultChars: 20_000,
      annotations: { readOnlyHint: true },
      description:
        'Read visible user and assistant messages from another session in this project.',
      inputSchema: z
        .object({
          session_id: z.string().trim().min(1),
          limit: z.number().int().positive().max(200).optional(),
        })
        .strict(),
      execute: async (
        { session_id, limit }: { session_id: string; limit?: number },
        ctx,
      ) => {
        const run = requireRun(deps, ctx)
        return readProjectSessionMessages(deps.db, {
          callerSessionId: run.sessionId,
          targetSessionId: session_id,
          limit,
        })
      },
    },
    {
      name: 'session_message',
      promptSnippet: 'Send a handoff note to another active project session',
      executionMode: 'sequential',
      description: `Send an internal handoff note to another active project session (or target="hub" for the project hub). Use it for mid-run coordination, sibling conflicts or early escalation. Background completions and failures notify the hub automatically. Enforces a ${MAX_HANDOFF_DEPTH}-hop depth limit.`,
      inputSchema: z
        .object({
          target: z.string().trim().min(1),
          text: z.string().trim().min(1).max(4000),
        })
        .strict(),
      execute: async (
        { target, text }: { target: string; text: string },
        ctx,
      ) => {
        const run = requireRun(deps, ctx)
        return sendProjectSessionMessage(controlCtx, {
          callerSessionId: run.sessionId,
          callerRunId: run.runId,
          target,
          text,
          currentHandoffDepth: run.handoffDepth,
        })
      },
    },
    {
      name: 'timers',
      promptSnippet: 'Schedule and manage wake-ups',
      executionMode: 'sequential',
      description:
        'Create, list, edit, or cancel scheduled wake-ups (`routine` with `schedule: { at }` or `{ time, days? }`, max 20/project; or `followup` one-shot self-wake with `fire_at` or `delay_seconds`, max 3 consecutive self-wakes without human input).',
      inputSchema: timersToolSchema,
      execute: async (input: z.infer<typeof timersToolSchema>, ctx) => {
        const run = requireRun(deps, ctx)
        const ownScopeFilter = run.projectId
          ? { projectId: run.projectId }
          : { sessionId: run.sessionId }
        const ownsTimer = (timer: {
          projectId: string | null
          sessionId: string | null
        }) =>
          run.projectId
            ? timer.projectId === run.projectId
            : timer.sessionId === run.sessionId

        const projectDefaultTimezone = (() => {
          if (run.projectId) {
            const row = deps.db.get<{ config_json: string | null }>(
              'SELECT config_json FROM projects WHERE id = ?',
              run.projectId,
            )
            if (row?.config_json) {
              try {
                const parsed = JSON.parse(row.config_json) as {
                  timezone?: unknown
                }
                if (
                  typeof parsed.timezone === 'string' &&
                  parsed.timezone.trim()
                ) {
                  return parsed.timezone.trim()
                }
              } catch {}
            }
          }
          const channelName =
            run.channelTarget?.channel ??
            deps.db.get<{ channel: string }>(
              'SELECT channel FROM channel_bindings WHERE session_id = ? AND enabled = 1 LIMIT 1',
              run.sessionId,
            )?.channel
          return channelName
            ? deps.getChannelTimezone?.(channelName)
            : undefined
        })()

        if (input.action === 'list') {
          return {
            timezone: routineTimezone(projectDefaultTimezone),
            timers: deps.timers.list(ownScopeFilter),
          }
        }
        if (input.action === 'cancel') {
          if (!input.id) throw new Error('id is required to cancel a timer')
          const existing = deps.timers.get(input.id)
          if (!existing || !ownsTimer(existing)) {
            return { id: input.id, cancelled: false }
          }
          return { id: input.id, cancelled: deps.timers.delete(input.id) }
        }
        if (input.action === 'edit') {
          if (!input.id) throw new Error('id is required to edit a timer')
          const existing = deps.timers.get(input.id)
          if (!existing || !ownsTimer(existing)) {
            return { id: input.id, edited: false }
          }
          const hasDeadlinePatch =
            input.fire_at !== undefined || input.delay_seconds !== undefined
          if (
            input.message === undefined &&
            input.schedule === undefined &&
            !hasDeadlinePatch &&
            input.timezone === undefined
          ) {
            throw new Error('Provide a new message, a new schedule, or both')
          }
          if (existing.kind === 'routine' && hasDeadlinePatch) {
            throw new Error(
              'fire_at and delay_seconds only apply to followup timers',
            )
          }
          const zone = routineTimezone(input.timezone ?? existing.timezone)
          let schedule =
            input.schedule === undefined
              ? undefined
              : 'at' in input.schedule
                ? { at: localRoutineInstant(input.schedule.at, zone) }
                : input.schedule
          if (existing.kind === 'followup' && hasDeadlinePatch) {
            const fireAt =
              input.fire_at ??
              new Date(
                Date.now() + (input.delay_seconds as number) * 1000,
              ).toISOString()
            const fireMs = Date.parse(fireAt)
            if (!Number.isFinite(fireMs)) {
              throw new Error(`Invalid followup fire_at timestamp "${fireAt}"`)
            }
            schedule = { at: new Date(fireMs).toISOString() }
          }
          if (existing.kind === 'followup' && schedule && !('at' in schedule)) {
            throw new Error('Followup timers require a single timestamp')
          }
          const updated = deps.timers.update(input.id, {
            message: input.message,
            schedule,
            timezone: input.timezone,
          })
          return updated
            ? { edited: true, timer: updated }
            : { id: input.id, edited: false }
        }

        const kind = input.kind ?? 'routine'
        if (!input.message) {
          throw new Error('message is required to create a timer')
        }
        if (kind === 'followup') {
          const fireAt =
            input.fire_at ??
            (input.delay_seconds !== undefined
              ? new Date(Date.now() + input.delay_seconds * 1000).toISOString()
              : undefined)
          if (!fireAt) {
            throw new Error('followup timers require fire_at or delay_seconds')
          }
          const zone = routineTimezone(input.timezone ?? projectDefaultTimezone)
          return deps.timers.createFollowup({
            sessionId: run.sessionId,
            projectId: run.projectId,
            target: run.channelTarget,
            ...(run.humanProvenance?.senderId
              ? { creatorId: run.humanProvenance.senderId }
              : {}),
            ...(run.humanProvenance?.senderName
              ? { creatorName: run.humanProvenance.senderName }
              : {}),
            message: input.message,
            fireAt,
            timezone: zone,
          })
        }

        if (!input.schedule) {
          throw new Error('routine timers require schedule')
        }
        const zone = routineTimezone(input.timezone ?? projectDefaultTimezone)
        const schedule =
          'at' in input.schedule
            ? { at: localRoutineInstant(input.schedule.at, zone) }
            : input.schedule
        return deps.timers.createRoutine({
          projectId: run.projectId,
          sessionId: run.sessionId,
          target: run.channelTarget,
          ...(run.humanProvenance?.senderId
            ? { creatorId: run.humanProvenance.senderId }
            : {}),
          ...(run.humanProvenance?.senderName
            ? { creatorName: run.humanProvenance.senderName }
            : {}),
          message: input.message,
          schedule,
          timezone: zone,
        })
      },
    },
    {
      name: 'subscriptions',
      promptSnippet: 'Subscribe to external events and manage subscriptions',
      executionMode: 'sequential',
      description:
        'Create, list, or remove external-event subscriptions for this session. Final events automatically remove matching subscriptions after enqueue.',
      inputSchema: subscriptionsToolSchema,
      execute: async (input: z.infer<typeof subscriptionsToolSchema>, ctx) => {
        const run = requireRun(deps, ctx)
        const ownsSub = (sub: {
          projectId: string | null
          sessionId: string
        }) =>
          run.projectId
            ? sub.projectId === run.projectId
            : sub.sessionId === run.sessionId

        if (input.action === 'list') {
          return {
            subscriptions: deps.subscriptions.list(
              run.projectId
                ? { projectId: run.projectId }
                : { sessionId: run.sessionId },
            ),
          }
        }
        if (input.action === 'remove') {
          if (!input.id) {
            throw new Error('id is required to remove a subscription')
          }
          const existing = deps.subscriptions
            .list(
              run.projectId
                ? { projectId: run.projectId }
                : { sessionId: run.sessionId },
            )
            .find((sub) => sub.id === input.id && ownsSub(sub))
          if (!existing) return { id: input.id, removed: false }
          return {
            id: input.id,
            removed: deps.subscriptions.remove(input.id),
          }
        }
        if (!input.source || !input.key) {
          throw new Error(
            'source and key are required to create a subscription',
          )
        }
        return deps.subscriptions.create({
          source: input.source,
          eventKey: input.key,
          projectId: run.projectId,
          sessionId: run.sessionId,
        })
      },
    },
    {
      name: 'wait_for_input',
      promptSnippet: 'Wait for a human reply or choice in this thread',
      executionMode: 'sequential',
      description:
        'Use only for a direct human reply or choice in the current chat or Desktop thread. Ask one clear question, include meaningful choices with distinct IDs and readable labels when useful, and end the turn. For GitHub issues, PR reviews, CI, or other external events, set up subscriptions and end the turn normally.',
      inputSchema: waitForInputSchema,
      execute: async (input: WaitForInput, ctx) => {
        const run = requireRun(deps, ctx)
        return recordWaitForInput(
          { db: deps.db, eventBus: deps.eventBus },
          { ...input, sessionId: run.sessionId, runId: run.runId },
        )
      },
    },
    {
      name: 'send_file',
      promptSnippet:
        'Snapshot a workspace file for delivery to the conversation',
      executionMode: 'sequential',
      replay: 'unsafe',
      activeByDefault: false,
      description:
        'Snapshot one workspace file to host storage and deliver it to the current conversation (if channel-bound). Supply a workspace-relative path.',
      inputSchema: z.object({ path: z.string().min(1) }).strict(),
      execute: async ({ path }: { path: string }, ctx) => {
        const run = requireRun(deps, ctx)
        if (!ctx?.requireEnv) {
          throw new Error('send_file requires an execution environment')
        }
        const env = await ctx.requireEnv(ctx.signal)
        return sendSessionFile(
          { db: deps.db, blobs: deps.blobs },
          {
            sessionId: run.sessionId,
            runId: run.runId,
            env,
            path,
            signal: ctx.signal,
          },
        )
      },
    },
    {
      name: 'skip_reply',
      promptSnippet: 'End the run silently when no outward reply is needed',
      ...(deps.isProjectHub ? {} : { channel: true }),
      executionMode: 'sequential',
      description:
        "Remain silent for untagged group discussion, inter-session updates, or child status notifications that need no outward reply. Call this when no reply should be posted, then end the run. Not for a person's message addressed to you, including thanks: reply briefly instead.",
      inputSchema: z.object({}).strict(),
      execute: async (_input: Record<string, never>, ctx) => {
        const run = requireRun(deps, ctx)
        run.markSilent()
        return 'No reply will be sent. End the run.'
      },
    },
  ]
}

export function createRuntimeSessionToolRegistry(options: {
  agentDir?: string
  spillDir: string
  cwd: string
  logger: VelaLogger
  memoryGlobal: MemoryStore
  memoryLocal: () => MemoryStore
  webConfig?: Record<string, unknown>
  hostEnv?: Record<string, string | undefined>
  offline?: boolean
  profile?: ReturnType<typeof resolveBuiltinProfile>
  inactiveBuiltins?: string[]
  runtimeToolDeps?: RuntimeToolDeps
  extraTools?: readonly ToolDefinition[]
  parentRegistry?: ToolRegistry
}): ToolRegistry {
  const registry = new ToolRegistry(
    options.spillDir,
    undefined,
    options.parentRegistry,
  )
  registry.setLogger(options.logger)
  const { profile } = options
  function group(name: string, tools: ToolDefinition[]) {
    const enabled = profile?.groups.get(name)
    for (const tool of tools) {
      if (
        enabled === false ||
        (name === 'collaboration' &&
          profile &&
          !profile.collaboration.has(tool.name))
      ) {
        options.inactiveBuiltins?.push(tool.name)
        continue
      }
      registry.register({
        ...tool,
        activeByDefault: enabled ? undefined : false,
      })
    }
  }
  const agentDir = options.agentDir?.trim()
  const resolveSearchBinary = agentDir
    ? createBinaryResolver({
        binDir: join(agentDir, 'bin'),
        offline: options.offline,
        logger: options.logger,
      })
    : undefined
  registry.register(...createCoreTools(options.cwd))
  group('search', createSearchTools(options.cwd, resolveSearchBinary))
  group(
    'background',
    createBackgroundTools((ctx) => {
      if (!ctx?.background)
        throw new Error('Background commands require an open session')
      return ctx.background
    }).map((tool) => ({ ...tool, name: `background_${tool.name}` })),
  )
  group('todo', [createTodoTool()])
  group('memory', [createMemoryTool(options.memoryGlobal, options.memoryLocal)])
  group('web', createRuntimeWebTools(options))
  if (options.runtimeToolDeps) {
    for (const tool of createRuntimeTools(options.runtimeToolDeps)) {
      if (tool.name === 'timers' || tool.name === 'subscriptions') {
        group('automation', [tool])
      } else {
        group('collaboration', [tool])
      }
    }
  }
  registry.enableToolSearch(createToolSearchTool)
  if (options.extraTools?.length) {
    registry.register(...options.extraTools)
  }
  return registry
}

/** Converts Runtime-supplied `ChannelToolSpec` items into session-scoped `ToolDefinition` instances. */
export function adaptChannelTools(
  resolved:
    | { binding: ChannelBinding; tools: readonly ChannelToolSpec[] }
    | undefined,
  sessionId: string,
  projectId: string | null,
  db?: VelaDatabase,
): ToolDefinition[] {
  if (!resolved) return []
  const { binding, tools } = resolved
  return tools.map((spec) => ({
    name: spec.name,
    description: spec.description,
    promptSnippet: spec.description.trim().split('\n', 1)[0],
    inputSchema: spec.inputSchema,
    channel: binding.channel,
    executionMode: spec.readOnly ? 'parallel' : 'sequential',
    ...(spec.readOnly ? { annotations: { readOnlyHint: true } } : {}),
    ...(spec.maxResultChars !== undefined
      ? { maxResultChars: spec.maxResultChars }
      : {}),
    execute: async (input, ctx) => {
      if (db) {
        if (!isChannelEnabledInDb(db, binding.channel)) {
          throw new Error(`Channel "${binding.channel}" is disabled`)
        }
        const activeRow = db.get<{ enabled: number }>(
          'SELECT enabled FROM channel_bindings WHERE id = ?',
          binding.id,
        )
        if (!activeRow || activeRow.enabled === 0) {
          throw new Error(
            `Channel binding for "${binding.channel}" is disabled or removed`,
          )
        }
        if (binding.threadId) {
          const rootDisabled = db.get<{ id: string }>(
            `SELECT id FROM channel_bindings
             WHERE channel = ? AND external_id = ? AND thread_id IS NULL AND enabled = 0
             LIMIT 1`,
            binding.channel,
            binding.externalId,
          )
          if (rootDisabled) {
            throw new Error(
              `Root group binding for "${binding.channel}" is disabled`,
            )
          }
        }
      }
      return await spec.execute(input, {
        sessionId,
        projectId,
        channel: binding.channel,
        externalChatId: binding.externalId,
        threadId: binding.threadId,
        kind: binding.kind,
        signal: ctx?.signal,
      })
    },
  }))
}

/** Apply configured Project defaults, including per-chat Lark selections. */
export function applyRuntimeProjectToolSelection(
  db: VelaDatabase,
  registry: ToolRegistry,
  options: {
    projectId: string | null
    hasChannelBinding: boolean
    sessionKind: string
    excludeTools?: readonly string[]
  },
): void {
  const { projectId } = options
  const excludeSet = options.excludeTools?.length
    ? new Set(options.excludeTools)
    : undefined
  if (projectId) {
    const proj = db.get<{ default_tools_json: string | null }>(
      'SELECT default_tools_json FROM projects WHERE id = ?',
      projectId,
    )
    if (proj?.default_tools_json) {
      const list = JSON.parse(proj.default_tools_json) as unknown
      if (
        !Array.isArray(list) ||
        !list.every((item) => typeof item === 'string')
      ) {
        throw new Error(
          `Invalid default_tools_json for project ${projectId}: expected a JSON array of tool names`,
        )
      }
      if (
        list.length > 0 &&
        list.every((name) => name.startsWith('+') || name.startsWith('-'))
      ) {
        const excludeModifiers = options.excludeTools?.map((t) => `-${t}`) ?? []
        registry.setDefaultToolModifiers([...list, ...excludeModifiers])
      } else {
        registry.setDefaultToolModifiers([])
        const preserved = preserveRuntimeControlTools(list, options)
        registry.setSelection(
          excludeSet
            ? preserved.filter((name) => !excludeSet.has(name))
            : preserved,
        )
      }
    }
  }
}
