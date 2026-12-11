import type { SessionRecord, VelaRuntime } from '@glows777/vela'
import type {
  DesktopBridge,
  MessageToolCall,
  Request,
} from '../shared/bridge.ts'
import type { DesktopMessageHit } from '../shared/message-search.ts'
import { toDesktopSession } from './runtime-bridge.ts'
import { toDesktopMessage } from './runtime-history.ts'
import { getLarkContext, standaloneWorkspace } from './runtime-listing.ts'
import { resolveSessionOwnership } from './runtime-session-scope.ts'
import { foldToolResults, isLarkChannelEnabled } from './runtime-stream.ts'

type SearchWindow = Awaited<ReturnType<DesktopBridge['openMessage']>>
type MessageSearchRequest = Extract<
  Request,
  { method: 'openMessage' | 'searchMessages' }
>

export async function desktopMessageSearch(
  rt: VelaRuntime,
  request: MessageSearchRequest,
  pinned: readonly string[],
): Promise<DesktopMessageHit[] | SearchWindow> {
  const [ctx, larkEnabled] = await Promise.all([
    getLarkContext(rt),
    isLarkChannelEnabled(rt),
  ])
  async function owner(record: SessionRecord) {
    const workspaceCwd = await standaloneWorkspace(rt, record)
    const ownership = resolveSessionOwnership(
      record,
      ctx.bindings,
      ctx.larkProjectIds,
      ctx.projectsById,
      pinned,
      workspaceCwd,
    )
    if (!ownership || (ownership.channel === 'lark' && !larkEnabled)) return
    if (
      ownership.projectId &&
      ctx.projectsById.get(ownership.projectId)?.archived
    )
      return
    return { ownership, workspaceCwd }
  }
  if (request.method === 'searchMessages') {
    const { query, projectId } = request.input
    const records = await rt.sessions.list({ includeArchived: true })
    const allowed = new Map<string, string | null>()
    await Promise.all(
      records.map(async (record) => {
        const resolved = await owner(record)
        if (
          !resolved ||
          (projectId !== undefined && resolved.ownership.chatId !== projectId)
        )
          return
        allowed.set(record.id, resolved.ownership.chatId)
      }),
    )
    if (!allowed.size) return []
    const hits = await rt.sessions.searchMessages({
      query,
      includeArchived: true,
      sessionIds: [...allowed.keys()],
    })
    return hits.map(
      ({ sessionId, messageId, snippet, sessionTitle, archived }) => ({
        sessionId,
        messageId,
        projectId: allowed.get(sessionId) ?? null,
        snippet,
        sessionTitle,
        archived,
      }),
    )
  }
  const { sessionId, messageId, projectId } = request.input
  const record = await rt.sessions.get(sessionId)
  const resolved = record && (await owner(record))
  const scope = resolved?.ownership
  if (!record || !scope || scope.chatId !== projectId)
    throw Error('This session is no longer available here. Search again.')
  const page = await rt.sessions.messages({
    sessionId,
    aroundMessageId: messageId,
    limit: 51,
  })
  const messages: SearchWindow['messages'] = []
  const tools = new Map<string, MessageToolCall>()
  for (const row of page.messages) {
    if (row.role === 'tool') {
      foldToolResults(row.content, tools)
      continue
    }
    const mapped = toDesktopMessage(
      !row.role &&
        (row.kind === 'bash_execution' || row.kind === 'branch_summary')
        ? { ...row, role: 'user' }
        : row,
    )
    if (!mapped) continue
    for (const call of mapped.tools ?? []) tools.set(call.id, call)
    messages.push(mapped)
  }
  if (!messages.some((m) => m.id === messageId))
    throw Error('This message is no longer visible. Search again.')
  return {
    session: {
      ...(resolved.workspaceCwd && { workspaceCwd: resolved.workspaceCwd }),
      ...toDesktopSession(record, scope),
    },
    messages,
  }
}
