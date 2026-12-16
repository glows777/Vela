import type {
  RuntimeMessageRecord,
  SessionRecord,
  SessionStatusInfo,
  VelaRuntime,
} from '@glows777/vela'
import type { Message, MessageToolCall, Request } from '../shared/bridge.ts'
import type {
  MainSessionPreflight,
  MainSessionRequest,
  MainSessionRestartResult,
  PreviousMainBranch,
  PreviousMainConversationList,
  PreviousMainConversationPage,
  ReadPreviousMainInput,
} from '../shared/main-session.ts'
import {
  foldToolResultsAcrossPages,
  toDesktopMessage,
} from './runtime-history.ts'
import { foldToolResults, isLarkChannelEnabled } from './runtime-stream.ts'

export interface MainSessionOps {
  preflight(sessionId: string): Promise<{
    sessionId: string
    projectId: string
    channel: 'local' | 'lark'
    fingerprint: string
    isFresh: boolean
    hasActiveWork: boolean
    status: SessionStatusInfo
    queuedInputs: number
    pendingInboxIds: string[]
    pendingFollowups: number
  }>
  restart(
    sessionId: string,
    expectedFingerprint: string,
  ): Promise<{
    restarted: boolean
    session: SessionRecord
    resetAt?: string
    droppedInboxCount: number
    droppedInboxIds: string[]
    heldInboxCount: number
    heldInboxIds: string[]
  }>
  listPrevious(sessionId: string): Promise<PreviousMainConversationList>
  readPrevious(input: ReadPreviousMainInput): Promise<{
    rootId: string
    tipId: string | null
    recordedTipId: string | null
    hasRecordedTip: boolean
    branches: PreviousMainBranch[]
    messages: RuntimeMessageRecord[]
    nextCursor?: string
  }>
}

const restartLocksByRuntime = new WeakMap<
  VelaRuntime,
  Map<string, Promise<MainSessionRestartResult>>
>()

export function isMainSessionRequest(
  request: Request,
): request is MainSessionRequest {
  switch (request.method) {
    case 'mainSessionPreflight':
    case 'restartMainSession':
    case 'listPreviousMainConversations':
    case 'readPreviousMainConversation':
      return true
    default:
      return false
  }
}

async function assertChannelAllowed(
  rt: VelaRuntime,
  sessionId: string,
  channel?: 'local' | 'lark',
): Promise<void> {
  if (channel === 'local') return
  if (channel === 'lark') {
    if (!(await isLarkChannelEnabled(rt))) {
      throw new Error('Lark is not available in this app')
    }
    return
  }
  if (typeof sessionId !== 'string' || !sessionId.trim()) return
  const bindings = await rt.bindings.list({ channel: 'lark' })
  const session = await rt.sessions.get(sessionId)
  if (
    session &&
    bindings.some(
      (b) =>
        b.sessionId === session.id ||
        (session.projectId !== null && b.projectId === session.projectId),
    )
  ) {
    if (!(await isLarkChannelEnabled(rt))) {
      throw new Error('Lark is not available in this app')
    }
  }
}

function appendFormattedRows(
  rows: readonly RuntimeMessageRecord[],
  messages: Message[],
  toolsById: Map<string, MessageToolCall>,
): void {
  for (const row of rows) {
    if (row.role === 'tool') {
      foldToolResults(row.content, toolsById, row)
      continue
    }
    const normalized =
      !row.role &&
      (row.kind === 'bash_execution' ||
        row.kind === 'branch_summary' ||
        row.kind === 'compaction')
        ? { ...row, role: 'user' as const }
        : row
    const mapped = toDesktopMessage(normalized)
    if (!mapped) continue
    for (const call of mapped.tools ?? []) toolsById.set(call.id, call)
    messages.push(mapped)
  }
}

async function readFormattedPreviousPage(
  ops: MainSessionOps,
  input: ReadPreviousMainInput,
): Promise<PreviousMainConversationPage<Message>> {
  const first = await ops.readPrevious(input)
  if (first.tipId === null) {
    return {
      rootId: first.rootId,
      tipId: null,
      recordedTipId: first.recordedTipId,
      hasRecordedTip: first.hasRecordedTip,
      branches: first.branches,
      messages: [],
    }
  }
  const messages: Message[] = []
  const toolsById = new Map<string, MessageToolCall>()
  appendFormattedRows(first.messages, messages, toolsById)
  let nextCursor = first.nextCursor
  while (messages.length === 0 && nextCursor) {
    const more = await ops.readPrevious({
      sessionId: input.sessionId,
      rootId: input.rootId,
      tipId: first.tipId,
      cursor: nextCursor,
      limit: input.limit,
    })
    appendFormattedRows(more.messages, messages, toolsById)
    nextCursor = more.nextCursor
  }
  await foldToolResultsAcrossPages({
    read: (cursor, limit) =>
      ops.readPrevious({
        sessionId: input.sessionId,
        rootId: input.rootId,
        tipId: first.tipId!,
        cursor,
        limit,
      }),
    cursor: nextCursor,
    messages,
    byId: toolsById,
  })
  return {
    rootId: first.rootId,
    tipId: first.tipId,
    recordedTipId: first.recordedTipId,
    hasRecordedTip: first.hasRecordedTip,
    branches: first.branches,
    messages,
    ...(nextCursor ? { nextCursor } : {}),
  }
}

export async function handleMainSessionRequest(
  rt: VelaRuntime,
  request: MainSessionRequest,
  ops: MainSessionOps,
  onRestarted?: (sessionId: string) => void,
): Promise<
  | MainSessionPreflight
  | MainSessionRestartResult
  | PreviousMainConversationList
  | PreviousMainConversationPage<Message>
> {
  switch (request.method) {
    case 'mainSessionPreflight': {
      const info = await ops.preflight(request.sessionId)
      await assertChannelAllowed(rt, info.sessionId, info.channel)
      return {
        sessionId: info.sessionId,
        projectId: info.projectId,
        channel: info.channel,
        fingerprint: info.fingerprint,
        isFresh: info.isFresh,
        hasActiveWork: info.hasActiveWork,
        activeRunId: info.status.activeRunId,
        queuedInputs: info.queuedInputs,
        pendingApprovals: info.status.pendingApprovals,
        runningJobs: info.status.runningJobs,
        pendingFollowups: info.pendingFollowups,
      }
    }
    case 'restartMainSession': {
      const sessionId =
        typeof request.sessionId === 'string' ? request.sessionId.trim() : ''
      if (!sessionId) throw new Error('sessionId is required')
      let locks = restartLocksByRuntime.get(rt)
      if (!locks) {
        locks = new Map()
        restartLocksByRuntime.set(rt, locks)
      }
      const inFlight = locks.get(sessionId)
      if (inFlight) return inFlight
      const task = (async (): Promise<MainSessionRestartResult> => {
        await assertChannelAllowed(rt, sessionId)
        const res = await ops.restart(sessionId, request.expectedFingerprint)
        if (res.restarted) onRestarted?.(res.session.id)
        return {
          restarted: res.restarted,
          sessionId: res.session.id,
          ...(res.resetAt ? { resetAt: res.resetAt } : {}),
          droppedInboxCount: res.droppedInboxCount,
          droppedInboxIds: res.droppedInboxIds,
          heldInboxCount: res.heldInboxCount,
          heldInboxIds: res.heldInboxIds,
        }
      })()
      locks.set(sessionId, task)
      try {
        return await task
      } finally {
        if (locks.get(sessionId) === task) locks.delete(sessionId)
      }
    }
    case 'listPreviousMainConversations': {
      await assertChannelAllowed(rt, request.sessionId)
      return ops.listPrevious(request.sessionId)
    }
    case 'readPreviousMainConversation': {
      await assertChannelAllowed(rt, request.input?.sessionId)
      return readFormattedPreviousPage(ops, request.input)
    }
  }
}
