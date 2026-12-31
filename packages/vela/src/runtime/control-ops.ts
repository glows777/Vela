import { basename, isAbsolute, posix, relative, win32 } from 'node:path'
import { activeBranch } from '../db/active-branch.ts'
import type { VelaDatabase } from '../db/index.ts'
import type { ExecutionEnv } from '../shared/execution.ts'
import {
  extractContentText,
  legacyWorktreeDisplay,
  type ModelMessage,
} from '../shared/messages.ts'
import * as approvals from './approvals.ts'
import type { BlobStore } from './blobs.ts'
import { type SessionRecord, SessionStoreControl } from './domain.ts'
import type { RuntimeEventBus } from './event-bus.ts'
import { externalQuestion } from './external-question.ts'
import {
  isSessionInGroup,
  listGroupSessionIds,
  resolveSessionGroupScope,
} from './group-scope.ts'
import { currentForwardOrigin, enqueueInboxEvent } from './inbox.ts'
import { enqueueOutboxInTx } from './outbox.ts'
import { MAX_HANDOFF_DEPTH } from './run-state.ts'
import { normalizeWaitForInput, type WaitForInput } from './wait-for-input.ts'
import { resolveOutboxTargetInDb } from './worker.ts'

const OUTSIDE_WORKSPACE_MSG =
  'Choose a file inside this workspace using a relative path.'

export {
  getActiveChannelForSession,
  getBoundChannelForSession,
} from './channel-binding-lookup.ts'

function clipLine(text: string, limit = 200): string {
  const line = text.replace(/\s+/g, ' ').trim()
  return line.length > limit ? `${line.slice(0, limit)}…` : line
}

function extractMessageText(
  contentJson: string,
  details: string | null,
): string {
  let parsed: { content?: unknown }
  try {
    parsed = legacyWorktreeDisplay(
      JSON.parse(contentJson) as ModelMessage,
      details ? JSON.parse(details) : undefined,
    )
  } catch {
    return ''
  }
  return extractContentText(parsed.content)
}

function requireGroupSession(
  db: VelaDatabase,
  callerSessionId: string,
  action: string,
  callerRunId?: string,
) {
  const sessions = new SessionStoreControl(db)
  const caller = sessions.get(callerSessionId)
  if (!caller) throw new Error(`Session ${callerSessionId} not found`)
  const scope = resolveSessionGroupScope(db, callerSessionId, callerRunId)
  if (!scope.inGroup || !scope.hubSessionId) {
    throw new Error(`${action} requires a group hub or child session`)
  }
  return {
    sessions,
    caller,
    hubSessionId: scope.hubSessionId,
    isHub: scope.isHub,
    rootBinding: scope.rootBinding,
  }
}

function resolveEnabledRootBinding(
  db: VelaDatabase,
  hubSessionId: string,
  callerRunId?: string,
): { channel: string; externalId: string } | undefined {
  const scope = resolveSessionGroupScope(db, hubSessionId, callerRunId)
  if (scope.rootBinding?.enabled) {
    return {
      channel: scope.rootBinding.channel,
      externalId: scope.rootBinding.externalId,
    }
  }
  const fallback = db.get<{ channel: string; external_id: string }>(
    `SELECT channel, external_id FROM channel_bindings
     WHERE session_id = ? AND thread_id IS NULL AND enabled = 1
     ORDER BY created_at ASC, rowid ASC LIMIT 1`,
    hubSessionId,
  )
  return fallback
    ? { channel: fallback.channel, externalId: fallback.external_id }
    : undefined
}

export interface ControlOpsContext {
  db: VelaDatabase
  blobs: BlobStore
  eventBus: RuntimeEventBus
  scheduleSession: (sessionId: string) => void
  flushOutbox?: () => void
}

export async function startProjectSession(
  ctx: ControlOpsContext,
  input: {
    callerSessionId: string
    callerRunId?: string
    title: string
    driver?: string
    model?: string
    thinkingLevel?: string
    brief: string
    replyToMessageId?: string
    currentHandoffDepth?: number
    attachments?: Array<{
      blobId: string
      name: string
      mimeType?: string
      inlineOnly?: boolean
    }>
  },
): Promise<{ sessionId: string; kind: 'topic' | 'work'; title: string }> {
  const title = input.title.trim()
  const brief = input.brief.trim()
  if (!title) throw new Error('title must not be empty')
  if (!brief) throw new Error('brief must not be empty')
  const nextDepth = (input.currentHandoffDepth ?? 0) + 1
  if (nextDepth > MAX_HANDOFF_DEPTH) {
    throw new Error(
      'Hand-off chain limit reached: tell the requester in your reply instead',
    )
  }

  const { sessions, caller, hubSessionId, isHub } = requireGroupSession(
    ctx.db,
    input.callerSessionId,
    'session_start',
    input.callerRunId,
  )
  if (!isHub) {
    throw new Error('Only the group hub session can start child sessions')
  }

  const rootBinding = resolveEnabledRootBinding(
    ctx.db,
    hubSessionId,
    input.callerRunId,
  )
  const childKind: 'topic' | 'work' = rootBinding ? 'topic' : 'work'

  const clonedAttachments: Array<{
    blobId: string
    name: string
    mimeType?: string
    inlineOnly?: boolean
  }> = []
  let child: SessionRecord
  try {
    if (input.attachments?.length) {
      for (const att of input.attachments) {
        const cloned = await ctx.blobs.cloneForSession(
          att.blobId,
          null,
          caller.id,
        )
        clonedAttachments.push({
          blobId: cloned.id,
          name: att.name,
          ...(att.mimeType ? { mimeType: att.mimeType } : {}),
          ...(att.inlineOnly ? { inlineOnly: true } : {}),
        })
      }
    }

    child = ctx.db.transaction(() => {
      const created = sessions.create({
        kind: childKind,
        name: title,
        driver: input.driver,
        model: input.model,
        thinkingLevel: input.thinkingLevel,
        parentSessionId: caller.id,
      })

      if (clonedAttachments.length > 0) {
        ctx.blobs.bindSession(
          clonedAttachments.map((a) => a.blobId),
          created.id,
        )
      }

      enqueueInboxEvent(ctx.db, {
        sessionId: created.id,
        source: 'session',
        wake: true,
        payload: {
          type: 'session_start',
          title,
          text: brief,
          callerSessionId: caller.id,
          handoffDepth: nextDepth,
          ...(clonedAttachments.length
            ? { attachments: clonedAttachments }
            : {}),
        },
      })

      if (rootBinding) {
        let anchorMessageId = input.replyToMessageId
        if (anchorMessageId) {
          const alreadyAnchoredInOutbox = ctx.db.get<{ ok: number }>(
            `SELECT 1 AS ok FROM outbox
             WHERE channel = ? AND external_chat_id = ? AND kind = 'topic_start'
               AND reply_to_message_id = ? AND status IN ('pending', 'sending', 'sent')
             LIMIT 1`,
            rootBinding.channel,
            rootBinding.externalId,
            anchorMessageId,
          )
          const alreadyAnchoredBinding = ctx.db.get<{ ok: number }>(
            `SELECT 1 AS ok FROM channel_bindings
             WHERE channel = ? AND external_id = ? AND thread_id IS NOT NULL
               AND json_valid(config_json) AND json_extract(config_json, '$.rootId') = ?
             LIMIT 1`,
            rootBinding.channel,
            rootBinding.externalId,
            anchorMessageId,
          )
          if (alreadyAnchoredInOutbox || alreadyAnchoredBinding) {
            anchorMessageId = undefined
          }
        }
        enqueueOutboxInTx(ctx.db, {
          sessionId: created.id,
          channel: rootBinding.channel,
          externalChatId: rootBinding.externalId,
          replyToMessageId: anchorMessageId,
          kind: 'topic_start',
          text: title,
          title,
        })
      }
      return created
    })
  } catch (error) {
    for (const att of clonedAttachments) {
      await ctx.blobs.deleteBlob(att.blobId).catch(() => {})
    }
    throw error
  }

  if (rootBinding && ctx.flushOutbox) {
    ctx.flushOutbox()
  } else {
    ctx.scheduleSession(child.id)
  }
  return { sessionId: child.id, kind: childKind, title }
}

export function forwardToProjectSession(
  ctx: ControlOpsContext,
  input: {
    callerSessionId: string
    callerRunId?: string
    targetSessionId: string
    text: string
    replyToMessageId?: string
    currentHandoffDepth?: number
    humanProvenance?: { inboxEventId: string; senderName?: string }
  },
): { sessionId: string; forwarded: true } {
  const text = input.text.trim()
  if (!text) throw new Error('text must not be empty')
  const nextDepth = (input.currentHandoffDepth ?? 0) + 1
  if (nextDepth > MAX_HANDOFF_DEPTH) {
    throw new Error(
      'Hand-off chain limit reached: tell the requester in your reply instead',
    )
  }

  const { sessions, caller, hubSessionId, isHub } = requireGroupSession(
    ctx.db,
    input.callerSessionId,
    'session_forward',
    input.callerRunId,
  )
  if (!isHub) {
    throw new Error('Only the group hub session can forward to child sessions')
  }
  if (input.targetSessionId === caller.id) {
    throw new Error('Cannot forward a session to itself')
  }
  const target = sessions.get(input.targetSessionId)
  if (
    !target ||
    !isSessionInGroup(ctx.db, target.id, hubSessionId) ||
    (target.archived && (!isHub || target.kind === 'hub'))
  ) {
    throw new Error(
      `Session ${input.targetSessionId} is not an active session in this group`,
    )
  }

  const verifiedHuman =
    input.humanProvenance &&
    Boolean(
      ctx.db.get<{ id: string }>(
        `SELECT id FROM inbox_events
         WHERE id = ? AND session_id = ? AND source IN ('user', 'channel') AND passive = 0
         LIMIT 1`,
        input.humanProvenance.inboxEventId,
        caller.id,
      ),
    )

  const targetBinding = ctx.db.get<{
    channel: string
    external_id: string
    thread_id: string | null
  }>(
    `SELECT channel, external_id, thread_id FROM channel_bindings
     WHERE session_id = ? AND enabled = 1
     ORDER BY created_at ASC LIMIT 1`,
    target.id,
  )

  let senderName = verifiedHuman ? input.humanProvenance?.senderName : undefined
  let forwardMessageId = input.replyToMessageId
  ctx.db.transaction(() => {
    if (sessions.get(target.id)?.state === 'waiting_human') {
      const pending = approvals.listRuntimePendingApprovals(ctx.db, target.id)
      if (
        pending.some(
          (a) =>
            a.toolName !== 'wait_for_input' ||
            a.toolCallRowId !== null ||
            externalQuestion(a.input)?.kind === 'permission',
        )
      ) {
        throw new Error(
          `Session ${target.id} is waiting for tool approval. Ask an authorized person to resolve it on the approval card in the target thread or through an authenticated client.`,
        )
      }
      if (isHub && input.callerRunId) {
        const origin = currentForwardOrigin(
          ctx.db,
          caller.id,
          input.callerRunId,
          text,
          Boolean(verifiedHuman),
        )
        senderName = origin?.senderName
        forwardMessageId = origin?.messageId
      } else if (verifiedHuman) {
        senderName = senderName?.trim() || 'User'
      }
      if (!senderName) {
        throw new Error(
          `Session ${target.id} is waiting for human input. Forward a human reply or an answer received via an external event.`,
        )
      }
      const resolvedWait = approvals.resolveWaitForInputOnUserReplyInTx(
        ctx.db,
        ctx.eventBus,
        {
          sessionId: target.id,
          replyText: text,
          decidedBy: senderName,
        },
      )
      if (resolvedWait === 'native') return
      if (!resolvedWait) {
        throw new Error(
          `Session ${target.id} is waiting for human input. Use the pending question or approval control in the target thread.`,
        )
      }
    }

    enqueueInboxEvent(ctx.db, {
      sessionId: target.id,
      source: targetBinding ? 'channel' : 'session',
      wake: true,
      payload: {
        type: 'session_forward',
        text,
        callerSessionId: caller.id,
        handoffDepth: nextDepth,
        ...(senderName ? { senderName } : {}),
        ...(targetBinding
          ? {
              channel: targetBinding.channel,
              externalChatId: targetBinding.external_id,
              ...(targetBinding.thread_id
                ? { threadId: targetBinding.thread_id }
                : {}),
            }
          : {}),
      },
    })
    if (targetBinding?.thread_id) {
      enqueueOutboxInTx(ctx.db, {
        sessionId: target.id,
        channel: targetBinding.channel,
        externalChatId: targetBinding.external_id,
        threadId: targetBinding.thread_id,
        replyToMessageId: forwardMessageId,
        forwardMessageId,
        kind: 'forward',
        text: forwardMessageId || !senderName ? text : `${senderName}: ${text}`,
      })
    }
  })

  if (targetBinding?.thread_id && ctx.flushOutbox) {
    ctx.flushOutbox()
  }
  ctx.scheduleSession(target.id)
  return { sessionId: target.id, forwarded: true }
}

export function listProjectSessions(
  db: VelaDatabase,
  input: { callerSessionId: string; includeArchived?: boolean },
): Array<{
  id: string
  kind: SessionRecord['kind']
  name: string | null
  state: SessionRecord['state']
  waitingReason: string | null
  updatedAt: string
  archived?: boolean
}> {
  const { sessions, hubSessionId } = requireGroupSession(
    db,
    input.callerSessionId,
    'session_list',
  )
  return listGroupSessionIds(db, hubSessionId, input.includeArchived)
    .map((id) => sessions.get(id))
    .filter((session): session is SessionRecord => Boolean(session))
    .map((session) => ({
      id: session.id,
      kind: session.kind,
      name: session.name,
      state: session.state,
      waitingReason: session.waitingReason,
      updatedAt: session.updatedAt,
      ...(input.includeArchived ? { archived: session.archived } : {}),
    }))
}

export function readProjectSessionMessages(
  db: VelaDatabase,
  input: { callerSessionId: string; targetSessionId: string; limit?: number },
): {
  sessionId: string
  name: string | null
  state: SessionRecord['state']
  messages: Array<{ id: string; role: string; text: string; createdAt: string }>
} {
  const { sessions, hubSessionId } = requireGroupSession(
    db,
    input.callerSessionId,
    'session_read',
  )
  const target = sessions.get(input.targetSessionId)
  if (!target || !isSessionInGroup(db, target.id, hubSessionId)) {
    throw new Error(
      `Session ${input.targetSessionId} does not belong to this group`,
    )
  }
  const limit = Math.max(1, Math.min(input.limit ?? 50, 200))
  const rows = target.leafMessageId
    ? db.all<{
        id: string
        role: string | null
        content_json: string
        details_json: string | null
        created_at: string
      }>(
        `${activeBranch('?')}
         SELECT m.id, role, content_json, details_json, created_at
         FROM vela_messages m JOIN branch ON m.id=branch.id
         WHERE session_id=? AND kind = 'message' AND role IN ('user', 'assistant')
           AND (role = 'user' OR stop_reason IS NULL OR stop_reason NOT IN ('error', 'aborted'))
         ORDER BY seq ASC`,
        target.id,
        target.id,
        target.id,
      )
    : []
  const messages = rows
    .map((row) => ({
      id: row.id,
      role: row.role ?? 'user',
      text: extractMessageText(row.content_json, row.details_json),
      createdAt: row.created_at,
    }))
    .filter((m) => m.text.trim().length > 0)
  return {
    sessionId: target.id,
    name: target.name,
    state: target.state,
    messages: messages.slice(-limit),
  }
}

export function sendProjectSessionMessage(
  ctx: ControlOpsContext,
  input: {
    callerSessionId: string
    callerRunId?: string
    target: string
    text: string
    currentHandoffDepth?: number
  },
): {
  queued: true
  target: { id: string; name: string | null; state: SessionRecord['state'] }
} {
  const text = input.text.trim()
  if (!text) throw new Error('text must not be empty')
  const nextDepth = (input.currentHandoffDepth ?? 0) + 1
  if (nextDepth > MAX_HANDOFF_DEPTH) {
    throw new Error(
      'Hand-off chain limit reached: tell the requester in your reply instead',
    )
  }

  const { sessions, caller, hubSessionId } = requireGroupSession(
    ctx.db,
    input.callerSessionId,
    'session_message',
    input.callerRunId,
  )
  const targetId = input.target === 'hub' ? hubSessionId : input.target.trim()
  const target = sessions.get(targetId)
  if (
    !target ||
    !isSessionInGroup(ctx.db, target.id, hubSessionId) ||
    target.archived
  ) {
    throw new Error(`${input.target} is not an active session in this group`)
  }
  if (target.id === caller.id) {
    throw new Error('A session cannot message itself')
  }

  const callerLabel = caller.name
    ? `session "${caller.name}" (${caller.id})`
    : `${caller.kind} session (${caller.id})`

  ctx.db.transaction(() => {
    enqueueInboxEvent(ctx.db, {
      sessionId: target.id,
      source: 'handoff',
      wake: true,
      payload: {
        type: 'handoff',
        fromSessionId: caller.id,
        fromName: caller.name ?? caller.kind,
        handoffDepth: nextDepth,
        text: `Message from Vela's ${callerLabel} (not from a person):\n${text}`,
      },
    })
    if (target.id === hubSessionId && input.callerRunId) {
      ctx.db.run(
        `INSERT OR IGNORE INTO kv_meta (key, value_json, updated_at) VALUES (?, 'true', ?)`,
        `run_hub_message:${input.callerRunId}`,
        new Date().toISOString(),
      )
    }
    if (caller.id !== hubSessionId && target.id !== hubSessionId) {
      const targetLabel = target.name
        ? `session "${target.name}" (${target.id})`
        : `${target.kind} session (${target.id})`
      enqueueInboxEvent(ctx.db, {
        sessionId: hubSessionId,
        source: 'handoff',
        wake: false,
        payload: {
          type: 'handoff_note',
          text: `${callerLabel} → ${targetLabel}: ${clipLine(text)}`,
        },
      })
    }
  })

  ctx.scheduleSession(target.id)
  return {
    queued: true,
    target: { id: target.id, name: target.name, state: target.state },
  }
}

export function recordWaitForInput(
  ctx: Pick<ControlOpsContext, 'db' | 'eventBus'>,
  input: WaitForInput & { sessionId: string; runId: string },
): { approvalId: string; reason: string; instruction: string } {
  const normalized = normalizeWaitForInput(input)
  const session = new SessionStoreControl(ctx.db).get(input.sessionId)
  if (!session) throw new Error(`Session ${input.sessionId} not found`)
  const approval = approvals.createApprovalRequest(ctx.db, ctx.eventBus, {
    sessionId: input.sessionId,
    runId: input.runId,
    toolCallRowId: null,
    toolCallId: null,
    toolName: 'wait_for_input',
    summary: normalized.question,
    input: normalized,
  })
  return {
    approvalId: approval.id,
    reason: normalized.question,
    instruction: 'Ask the question and end the run.',
  }
}

export async function sendSessionFile(
  ctx: Pick<ControlOpsContext, 'db' | 'blobs'>,
  input: {
    sessionId: string
    runId?: string
    env: ExecutionEnv
    path: string
    signal?: AbortSignal
  },
): Promise<{
  blobId: string
  filename: string
  sizeBytes: number
  deliveredViaOutbox: boolean
}> {
  const filePath = input.path
  if (
    !filePath ||
    filePath === '.' ||
    filePath.trim() === '' ||
    isAbsolute(filePath) ||
    posix.isAbsolute(filePath) ||
    win32.isAbsolute(filePath) ||
    filePath.split(/[\\/]/).includes('..') ||
    /\p{Cc}/u.test(filePath)
  ) {
    throw new Error(OUTSIDE_WORKSPACE_MSG)
  }

  const rootRes = await input.env.canonicalPath(input.env.cwd, input.signal)
  if (!rootRes.ok) throw rootRes.error
  const joinedRes = await input.env.joinPath(
    [rootRes.value, filePath],
    input.signal,
  )
  if (!joinedRes.ok) throw joinedRes.error
  const resolvedRes = await input.env.canonicalPath(
    joinedRes.value,
    input.signal,
  )
  if (!resolvedRes.ok) {
    if (resolvedRes.error.code === 'not_found') {
      throw new Error(`${basename(filePath)} was not found in this workspace.`)
    }
    throw resolvedRes.error
  }
  const within = posix.isAbsolute(rootRes.value)
    ? posix.relative(rootRes.value, resolvedRes.value)
    : relative(rootRes.value, resolvedRes.value)
  if (
    !within ||
    within === '.' ||
    within === '..' ||
    within.startsWith('../') ||
    within.startsWith('..\\') ||
    isAbsolute(within) ||
    posix.isAbsolute(within) ||
    win32.isAbsolute(within)
  ) {
    throw new Error(OUTSIDE_WORKSPACE_MSG)
  }

  const session = new SessionStoreControl(ctx.db).get(input.sessionId)
  if (!session) throw new Error(`Session ${input.sessionId} not found`)

  const blob = await ctx.blobs.storeOutboundFromEnv({
    sessionId: session.id,
    env: input.env,
    sourcePath: resolvedRes.value,
    filename: basename(filePath),
    signal: input.signal,
  })
  if (blob.sizeBytes === 0) {
    await ctx.blobs.deleteBlob(blob.id)
    throw new Error(`${blob.filename} is empty. Choose a nonempty file.`)
  }

  let deliveredViaOutbox = false
  try {
    deliveredViaOutbox = ctx.db.transaction(() => {
      const outboxTarget = resolveOutboxTargetInDb(
        ctx.db,
        session,
        [],
        input.runId,
      )
      if (!outboxTarget) return false
      enqueueOutboxInTx(ctx.db, {
        sessionId: session.id,
        runId: input.runId ?? null,
        channel: outboxTarget.channel,
        externalChatId: outboxTarget.externalChatId,
        threadId: outboxTarget.threadId,
        replyToMessageId: outboxTarget.replyToMessageId,
        kind: 'file',
        text: '',
        files: [
          {
            path: blob.storagePath,
            name: blob.filename,
            ...(blob.mimeType ? { mimeType: blob.mimeType } : {}),
          },
        ],
      })
      return true
    })
  } catch (error) {
    await ctx.blobs.deleteBlob(blob.id).catch(() => {})
    throw error
  }

  return {
    blobId: blob.id,
    filename: blob.filename,
    sizeBytes: blob.sizeBytes,
    deliveredViaOutbox,
  }
}
