/**
 * Tool execution handlers, OCC conflict formatting, fail-closed ACL checks,
 * and per-session `turn-state.json` persistence for `vela-project-mcp`.
 */

import type { ProjectMessage } from '../../shared/projects.ts'
import type { ProjectChannelStore } from './channel-store.ts'
import type { ProjectEventWatcher } from './event-watcher.ts'
import type { ProjectLibraryService } from './library-service.ts'
import {
  handleLibraryToolCall,
  handleP2PMcpToolCall,
  handleProjectInfoToolCall,
} from './mcp-resource-handlers.ts'
import {
  isVelaProjectToolName,
  type McpCreateThreadRequest,
  type McpProposeThreadsRequest,
  type McpResolveThreadRequest,
  type McpToolCallResult,
  mutateProjectTurnState,
  type ProjectMcpTurnCloseEvent,
  parseMcpToolArgs,
  readProjectTurnState,
  resolveSubscribePrRepo,
  toAttachedOutputs,
  toProjectDecisions,
  writeProjectTurnState,
} from './mcp-tools.ts'
import {
  MemoryVersionConflictError,
  type ProjectMemoryService,
} from './memory-service.ts'
import type { ProjectP2PGateway } from './p2p-gateway.ts'
import type { VelaProjectToolName } from './prompts.ts'
import { ProjectRpcAuthError } from './rpc-auth.ts'
import { authorizeProjectMcpToolCall } from './rpc-auth-acl.ts'
import type { ProjectScopedTokenClaims } from './rpc-auth-store.ts'
import type { ProjectStore } from './store.ts'

export {
  type ProjectMcpTurnCloseEvent,
  readProjectTurnState,
  writeProjectTurnState,
}

export type ProjectMcpRuntimePorts = {
  store: ProjectStore
  channelStore: ProjectChannelStore
  memoryService: ProjectMemoryService
  libraryService?: ProjectLibraryService
  p2pGateway?: ProjectP2PGateway
  eventWatcher?: ProjectEventWatcher
  resolveTurnStateFile?: (claims: ProjectScopedTokenClaims) => {
    filePath: string
    rootBoundary: string
  } | null
  resolvePrRepo?: (projectSlug: string, repoOrId: string) => Promise<string>
  createThread?: (input: McpCreateThreadRequest) => Promise<unknown>
  proposeThreads?: (input: McpProposeThreadsRequest) => Promise<unknown>
  resolveThread?: (input: McpResolveThreadRequest) => Promise<unknown>
  onMessagePosted?: (event: {
    claims: ProjectScopedTokenClaims
    message: ProjectMessage
    lastMessage: boolean
  }) => void | Promise<void>
  onTurnClosed?: (event: ProjectMcpTurnCloseEvent) => void | Promise<void>
  now?: () => number
}

async function updateTurnStateForTool(
  ports: ProjectMcpRuntimePorts,
  claims: ProjectScopedTokenClaims,
  update: { mode: 'close'; reason: string } | { mode: 'interim' },
  timestamp: number,
): Promise<void> {
  const loc = ports.resolveTurnStateFile?.(claims)
  if (!loc) return
  await mutateProjectTurnState(loc.filePath, loc.rootBoundary, (existing) => {
    if (update.mode === 'close') {
      return {
        wakeId: existing?.wakeId ?? null,
        closed: true,
        terminated: true,
        reason: update.reason,
        updatedAt: timestamp,
      }
    }
    // Never reopen an already-closed turn under concurrent tool calls; only clear
    // a stale `terminated: true` if the turn is still open.
    if (!existing || existing.closed || !existing.terminated) {
      return null
    }
    return {
      wakeId: existing.wakeId,
      closed: false,
      terminated: false,
      reason: null,
      updatedAt: timestamp,
    }
  })
}

function okResult(payload: unknown, terminateTurn = false): McpToolCallResult {
  return {
    content: [{ type: 'text', text: JSON.stringify(payload) }],
    isError: false,
    _meta: { terminateTurn },
  }
}

function errorResult(payload: unknown): McpToolCallResult {
  return {
    content: [{ type: 'text', text: JSON.stringify(payload) }],
    isError: true,
    _meta: { terminateTurn: false },
  }
}

function memoryDocOk(doc: {
  path: string
  version: string
  sizeBytes: number
}): McpToolCallResult {
  return okResult({
    ok: true,
    path: doc.path,
    version: doc.version,
    size_bytes: doc.sizeBytes,
  })
}

async function handleMemoryToolCall(
  ports: ProjectMcpRuntimePorts,
  claims: ProjectScopedTokenClaims,
  toolName:
    | 'memory_list'
    | 'memory_read'
    | 'memory_write'
    | 'memory_append'
    | 'memory_str_replace'
    | 'memory_delete',
  rawArgs: unknown,
): Promise<McpToolCallResult> {
  const slug = claims.projectSlug
  try {
    if (toolName === 'memory_list') {
      const args = parseMcpToolArgs('memory_list', rawArgs)
      const res = await ports.memoryService.vList(slug, {
        pathPrefix: args.path_prefix ?? '/channel_private/',
        includePreview: args.include_preview === true,
      })
      return okResult({
        ok: true,
        trust_notice: res.trustNotice,
        entries: res.entries.map((entry) => ({
          path: entry.path,
          name: entry.name,
          description: entry.description,
          version: entry.version,
          size_bytes: entry.sizeBytes,
          read_only: entry.readOnly,
          ...(entry.preview !== undefined ? { preview: entry.preview } : {}),
        })),
      })
    }
    if (toolName === 'memory_read') {
      const args = parseMcpToolArgs('memory_read', rawArgs)
      const doc = await ports.memoryService.vRead(slug, args.path)
      if (!doc) {
        return errorResult({
          ok: false,
          error: 'not_found',
          path: args.path,
          message: `Memory document "${args.path}" does not exist.`,
        })
      }
      return okResult({
        ok: true,
        path: doc.path,
        content: doc.content,
        version: doc.version,
        size_bytes: doc.sizeBytes,
        read_only: doc.readOnly,
      })
    }
    if (toolName === 'memory_write') {
      const args = parseMcpToolArgs('memory_write', rawArgs)
      return memoryDocOk(
        await ports.memoryService.vWrite(slug, {
          path: args.path,
          content: args.content,
          ifVersion: args.if_version,
        }),
      )
    }
    if (toolName === 'memory_append') {
      const args = parseMcpToolArgs('memory_append', rawArgs)
      return memoryDocOk(
        await ports.memoryService.vAppend(slug, {
          path: args.path,
          content: args.content,
          ifVersion: args.if_version,
        }),
      )
    }
    if (toolName === 'memory_str_replace') {
      const args = parseMcpToolArgs('memory_str_replace', rawArgs)
      return memoryDocOk(
        await ports.memoryService.vStrReplace(slug, {
          path: args.path,
          oldStr: args.old_str,
          newStr: args.new_str,
          ifVersion: args.if_version,
        }),
      )
    }
    const args = parseMcpToolArgs('memory_delete', rawArgs)
    const deleted = await ports.memoryService.vDelete(slug, {
      path: args.path,
      ifVersion: args.if_version,
    })
    return okResult({ ok: true, path: deleted.path, deleted: true })
  } catch (error) {
    if (error instanceof MemoryVersionConflictError) {
      return errorResult({
        ok: false,
        error: 'version_conflict',
        path: error.path,
        expected_version: error.expectedVersion,
        current_version: error.currentVersion,
        current_content: error.currentContent,
      })
    }
    throw error
  }
}

async function handleEventWatcherToolCall(
  ports: ProjectMcpRuntimePorts,
  claims: ProjectScopedTokenClaims,
  toolName:
    | 'subscribe_pr_activity'
    | 'unsubscribe_pr_activity'
    | 'watch_url'
    | 'unwatch_url',
  rawArgs: unknown,
): Promise<McpToolCallResult> {
  if (!ports.eventWatcher) {
    throw new Error(
      `Event watcher is not configured for project "${claims.projectSlug}".`,
    )
  }
  if (toolName === 'subscribe_pr_activity') {
    const args = parseMcpToolArgs('subscribe_pr_activity', rawArgs)
    const project = ports.resolvePrRepo
      ? null
      : await ports.store.getProject(claims.projectSlug)
    const repo = await resolveSubscribePrRepo({
      projectSlug: claims.projectSlug,
      repoOrId: args.repo,
      projectRepos: project?.repos,
      resolvePrRepo: ports.resolvePrRepo,
    })
    const res = await ports.eventWatcher.subscribePrActivity({
      projectSlug: claims.projectSlug,
      threadId: claims.threadId,
      repo,
      prNumber: args.pr_number,
      events: args.events,
    })
    return okResult({
      ok: true,
      subscription_id: res.subscription.id,
      current_snapshot: res.currentSnapshot,
    })
  }
  if (toolName === 'unsubscribe_pr_activity') {
    const args = parseMcpToolArgs('unsubscribe_pr_activity', rawArgs)
    const removed = await ports.eventWatcher.unsubscribePrActivity(
      claims.projectSlug,
      claims.threadId,
      args.subscription_id,
    )
    return okResult({
      ok: true,
      subscription_id: args.subscription_id,
      removed,
    })
  }
  if (toolName === 'watch_url') {
    const args = parseMcpToolArgs('watch_url', rawArgs)
    const res = await ports.eventWatcher.watchUrl({
      projectSlug: claims.projectSlug,
      threadId: claims.threadId,
      url: args.url,
      intervalSec: args.interval_sec,
      matchHint: args.match_hint,
    })
    return okResult({
      ok: true,
      watch_id: res.subscription.id,
      initial_status: res.initialStatus,
      initial_etag_or_hash: res.initialEtagOrHash,
      interval_sec: res.subscription.intervalSec,
    })
  }
  const args = parseMcpToolArgs('unwatch_url', rawArgs)
  const removed = await ports.eventWatcher.unwatchUrl(
    claims.projectSlug,
    claims.threadId,
    args.watch_id,
  )
  return okResult({ ok: true, watch_id: args.watch_id, removed })
}

async function assertQuotedMessageExists(
  ports: ProjectMcpRuntimePorts,
  slug: string,
  quoteMessageId: string | undefined,
): Promise<void> {
  if (!quoteMessageId) return
  const quoted = await ports.channelStore.getMessageById(slug, quoteMessageId)
  if (!quoted) {
    throw new Error(
      `Quoted message "${quoteMessageId}" not found in project "${slug}".`,
    )
  }
}

async function handleCoordinatorLifecycleToolCall(
  ports: ProjectMcpRuntimePorts,
  claims: ProjectScopedTokenClaims,
  toolName: 'create_thread' | 'propose_threads' | 'resolve_thread',
  rawArgs: unknown,
): Promise<McpToolCallResult> {
  const slug = claims.projectSlug
  if (toolName === 'create_thread') {
    const args = parseMcpToolArgs('create_thread', rawArgs)
    if (!args.quote_message_id) {
      const metrics = await ports.channelStore.getPresenceMetrics(slug)
      if (metrics.lastHumanChannelMessageId) {
        throw new Error(
          `quote_message_id is required on create_thread when the channel already contains human messages (latest human channel message: "${metrics.lastHumanChannelMessageId}"). Pass quote_message_id referencing the user's message so verbatim intent is preserved.`,
        )
      }
    }
    await assertQuotedMessageExists(ports, slug, args.quote_message_id)
    if (!ports.createThread) {
      throw new Error(
        `Thread creation handler is not wired for project "${slug}".`,
      )
    }
    const created = await ports.createThread({
      projectSlug: slug,
      createdByThreadId: claims.threadId,
      title: args.title,
      prompt: args.prompt,
      quoteMessageId: args.quote_message_id,
      repoId: args.repo_id,
      engine: args.engine,
      model: args.model,
      effort: args.effort,
      machine: args.machine,
      baseRef: args.base_ref,
    })
    return okResult({ ok: true, result: created })
  }

  if (toolName === 'propose_threads') {
    const args = parseMcpToolArgs('propose_threads', rawArgs)
    await assertQuotedMessageExists(ports, slug, args.quote_message_id)
    if (!ports.proposeThreads) {
      throw new Error(
        `Thread proposal handler is not wired for project "${slug}".`,
      )
    }
    const proposal = await ports.proposeThreads({
      projectSlug: slug,
      createdByThreadId: claims.threadId,
      summary: args.summary,
      quoteMessageId: args.quote_message_id,
      proposals: args.proposals.map((item) => ({
        title: item.title,
        description: item.description,
        prompt: item.prompt,
        repoId: item.repo_id,
        machine: item.machine,
        branchName: item.branch_name,
        baseRef: item.base_ref,
        engine: item.engine,
        model: item.model,
        effort: item.effort,
      })),
    })
    return okResult({ ok: true, proposal })
  }

  const args = parseMcpToolArgs('resolve_thread', rawArgs)
  if (!ports.resolveThread) {
    throw new Error(
      `Thread resolution handler is not wired for project "${slug}".`,
    )
  }
  const summary = args.summary?.trim() || undefined
  const resolved = await ports.resolveThread({
    projectSlug: slug,
    threadId: args.thread_id,
    resolvedByThreadId: claims.threadId,
    ...(summary ? { summary } : {}),
  })
  const clearedSubscriptions = ports.eventWatcher
    ? await ports.eventWatcher.clearThreadSubscriptions(slug, args.thread_id)
    : 0
  return okResult({
    ok: true,
    thread: resolved,
    ...(summary ? { summary } : {}),
    cleared_subscriptions: clearedSubscriptions,
  })
}

async function handleCommunicationAndReadToolCall(
  ports: ProjectMcpRuntimePorts,
  claims: ProjectScopedTokenClaims,
  toolName:
    | 'post_message'
    | 'no_reply_needed'
    | 'read_channel_messages'
    | 'read_thread_messages'
    | 'list_threads',
  rawArgs: unknown,
): Promise<McpToolCallResult> {
  const slug = claims.projectSlug
  const now = ports.now ?? Date.now

  if (toolName === 'post_message') {
    const args = parseMcpToolArgs('post_message', rawArgs)
    const target = claims.role === 'thread' ? claims.threadId : args.target
    if (!target) {
      throw new TypeError(
        'Invalid arguments for "post_message": target is required for coordinator ("channel" or "<thread_id>").',
      )
    }
    const threads = await ports.store.listThreads(slug)
    let threadTitle: string | undefined
    if (target !== 'channel') {
      const matched = threads.find((t) => t.id === target)
      if (!matched && claims.role === 'main') {
        throw new Error(
          `Target thread "${target}" does not exist in project "${slug}".`,
        )
      }
      threadTitle = matched?.title
    }
    const decisions = toProjectDecisions(args.decisions)
    if (decisions && target !== 'channel') {
      throw new TypeError(
        'Invalid arguments for "post_message": decisions are only supported on target="channel".',
      )
    }
    const lastMessage = args.last_message !== false
    const notify = target === 'channel' ? args.notify !== false : undefined
    const author =
      claims.role === 'main'
        ? ({ kind: 'coordinator', threadId: claims.threadId } as const)
        : ({
            kind: 'thread',
            threadId: claims.threadId,
            ...(threadTitle ? { threadTitle } : {}),
          } as const)
    const message = await ports.channelStore.appendMessage(slug, {
      target,
      author,
      content: args.content,
      quotedMessageId: args.quote_message_id,
      attachedOutputs: toAttachedOutputs(args.attached_outputs),
      ...(notify !== undefined ? { notify } : {}),
      ...(decisions !== undefined ? { decisions } : {}),
    })
    const ts = now()
    if (lastMessage) {
      await updateTurnStateForTool(
        ports,
        claims,
        { mode: 'close', reason: 'post_message' },
        ts,
      )
    } else {
      await updateTurnStateForTool(ports, claims, { mode: 'interim' }, ts)
    }
    await ports.onMessagePosted?.({ claims, message, lastMessage })
    if (lastMessage) {
      await ports.onTurnClosed?.({
        projectSlug: slug,
        threadId: claims.threadId,
        role: claims.role,
        kind: 'post_message',
        target,
        message,
        lastMessage: true,
        terminated: true,
        timestamp: ts,
      })
    }
    return okResult(
      {
        ok: true,
        message,
        last_message: lastMessage,
        turn_closed: lastMessage,
      },
      lastMessage,
    )
  }

  if (toolName === 'no_reply_needed') {
    const args = parseMcpToolArgs('no_reply_needed', rawArgs)
    const ts = now()
    await updateTurnStateForTool(
      ports,
      claims,
      { mode: 'close', reason: args.reason },
      ts,
    )
    await ports.onTurnClosed?.({
      projectSlug: slug,
      threadId: claims.threadId,
      role: claims.role,
      kind: 'no_reply_needed',
      reason: args.reason,
      lastMessage: true,
      terminated: true,
      timestamp: ts,
    })
    return okResult({ ok: true, reason: args.reason, turn_closed: true }, true)
  }

  if (toolName === 'read_channel_messages') {
    const args = parseMcpToolArgs('read_channel_messages', rawArgs)
    const res = await ports.channelStore.readMessages(slug, 'channel', {
      limit: args.limit,
      beforeMessageId: args.before_message_id,
      aroundMessageId: args.around_message_id,
    })
    return okResult({
      ok: true,
      messages: res.messages,
      has_more: res.hasMore,
    })
  }

  if (toolName === 'read_thread_messages') {
    const args = parseMcpToolArgs('read_thread_messages', rawArgs)
    const targetThreadId =
      args.thread_id ?? (claims.role === 'thread' ? claims.threadId : undefined)
    if (!targetThreadId) {
      throw new TypeError(
        'Invalid arguments for "read_thread_messages": thread_id is required for coordinator.',
      )
    }
    const threads = await ports.store.listThreads(slug)
    const thread = threads.find((t) => t.id === targetThreadId) ?? null
    const res = await ports.channelStore.readMessages(slug, targetThreadId, {
      limit: args.limit,
      beforeMessageId: args.before_message_id,
      aroundMessageId: args.around_message_id,
    })
    return okResult({
      ok: true,
      thread_id: targetThreadId,
      status: thread?.status ?? null,
      title: thread?.title ?? null,
      root_message_id: thread?.rootMessageId ?? null,
      messages: res.messages,
      has_more: res.hasMore,
    })
  }

  const args = parseMcpToolArgs('list_threads', rawArgs)
  const all = await ports.store.listThreads(slug)
  const includeDone = args.include_done !== false
  const filtered = includeDone ? all : all.filter((t) => t.status !== 'done')
  return okResult({
    ok: true,
    threads: filtered.map((t) => ({
      id: t.id,
      title: t.title,
      status: t.status,
      engine: t.engine,
      machine: t.machine,
      repo_id: t.repoId ?? null,
      branch: t.branch ?? null,
      root_message_id: t.rootMessageId ?? null,
      updated_at: t.updatedAt,
    })),
  })
}

/**
 * Authorizes and executes a single `vela-project-mcp` `tools/call` request
 * bound strictly to `claims` (`projectId`, `projectSlug`, `threadId`, `role`).
 */
export async function executeProjectMcpToolCall(params: {
  ports: ProjectMcpRuntimePorts
  claims: ProjectScopedTokenClaims
  toolName: string
  rawArgs: unknown
  useAccountMemory: boolean
}): Promise<McpToolCallResult> {
  const { ports, claims, toolName, rawArgs, useAccountMemory } = params
  const argObj =
    rawArgs && typeof rawArgs === 'object' && !Array.isArray(rawArgs)
      ? (rawArgs as Record<string, unknown>)
      : {}

  await authorizeProjectMcpToolCall(claims, toolName, argObj, {
    isAccountMemoryEnabled: () => useAccountMemory,
  })

  if (!isVelaProjectToolName(toolName)) {
    throw new ProjectRpcAuthError(403, `Unknown MCP tool "${toolName}".`)
  }

  const name: VelaProjectToolName = toolName
  switch (name) {
    case 'get_project_info':
      return await handleProjectInfoToolCall(ports, claims, rawArgs)
    case 'post_message':
    case 'no_reply_needed':
    case 'read_channel_messages':
    case 'read_thread_messages':
    case 'list_threads':
      return await handleCommunicationAndReadToolCall(
        ports,
        claims,
        name,
        rawArgs,
      )
    case 'create_thread':
    case 'propose_threads':
    case 'resolve_thread':
      return await handleCoordinatorLifecycleToolCall(
        ports,
        claims,
        name,
        rawArgs,
      )
    case 'subscribe_pr_activity':
    case 'unsubscribe_pr_activity':
    case 'watch_url':
    case 'unwatch_url':
      return await handleEventWatcherToolCall(ports, claims, name, rawArgs)
    case 'memory_list':
    case 'memory_read':
    case 'memory_write':
    case 'memory_append':
    case 'memory_str_replace':
    case 'memory_delete':
      return await handleMemoryToolCall(ports, claims, name, rawArgs)
    case 'library_list':
    case 'library_read':
    case 'register_artifact':
      return await handleLibraryToolCall(ports, claims, name, rawArgs)
    case 'message_notify':
    case 'message_ask':
    case 'message_reply':
      return await handleP2PMcpToolCall(ports, claims, name, rawArgs)
  }
}
