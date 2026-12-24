import { homedir } from 'node:os'
import type { SessionRecord, VelaRuntime } from '@glows777/vela'
import type {
  DesktopBridge,
  MessageToolCall,
  Request,
} from '../shared/bridge.ts'
import { stripUiTurnContract } from '../shared/intelligent-ui/ui-turn-contract.ts'
import type {
  DesktopMessageHit,
  WorkspaceActivityInput,
} from '../shared/message-search.ts'
import { normalizeWorkspacePathKey } from './preferences.ts'
import { toDesktopSession } from './runtime-bridge.ts'
import { toDesktopMessage } from './runtime-history.ts'
import {
  firstTitles,
  getLarkContext,
  standaloneTitle,
  standaloneWorkspace,
} from './runtime-listing.ts'
import { resolveSessionOwnership } from './runtime-session-scope.ts'
import { foldToolResults, isLarkChannelEnabled } from './runtime-stream.ts'

type SearchWindow = Awaited<ReturnType<DesktopBridge['openMessage']>>
type MessageSearchRequest = Extract<
  Request,
  { method: 'openMessage' | 'searchMessages' }
>

export async function historyOwner(rt: VelaRuntime, pinned: readonly string[]) {
  const [ctx, larkEnabled] = await Promise.all([
    getLarkContext(rt),
    isLarkChannelEnabled(rt),
  ])
  return async (record: SessionRecord) => {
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
}

export async function desktopMessageSearch(
  rt: VelaRuntime,
  request: MessageSearchRequest,
  pinned: readonly string[],
): Promise<DesktopMessageHit[] | SearchWindow> {
  const owner = await historyOwner(rt, pinned)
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
    const hitIds = new Set(hits.map((h) => h.sessionId))
    const titles = await firstTitles(
      rt,
      records.filter((r) => hitIds.has(r.id) && allowed.get(r.id) === null),
    )
    return hits.map(
      ({ sessionId, messageId, snippet, sessionTitle, archived }) => ({
        sessionId,
        messageId,
        projectId: allowed.get(sessionId) ?? null,
        snippet: stripUiTurnContract(snippet),
        sessionTitle: titles.get(sessionId) ?? sessionTitle,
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
      foldToolResults(row.content, tools, row)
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
      ...toDesktopSession(
        record,
        scope,
        undefined,
        scope.chatKind === 'quick'
          ? await standaloneTitle(rt, record)
          : undefined,
      ),
    },
    messages,
  }
}

/** Recheck the workspace (or Quick chats group) against current host ownership before looking up any snippets. */
export async function workspaceActivity(
  rt: VelaRuntime,
  input: WorkspaceActivityInput,
  pinned: readonly string[],
) {
  const { cwd, query, titleMatches, quick } = input
  if (
    typeof cwd !== 'string' ||
    typeof query !== 'string' ||
    !Array.isArray(titleMatches) ||
    (quick !== undefined && typeof quick !== 'boolean') ||
    (quick ? cwd !== '' : !cwd)
  )
    throw Error('Choose a workspace and enter a valid history search.')
  const [records, ctx] = await Promise.all([
    rt.sessions.list({ projectId: null }),
    getLarkContext(rt),
  ])
  const pinnedKeys = new Set(pinned.map(normalizeWorkspacePathKey))
  const homeKey = normalizeWorkspacePathKey(
    process.env.VELA_DESKTOP_HOME || homedir(),
  )
  const named = new Set(titleMatches)
  const full: string[] = [],
    matching: string[] = [],
    quickSessions: string[] = []
  await Promise.all(
    records.map(async (record) => {
      const folder = await standaloneWorkspace(rt, record)
      const scope = resolveSessionOwnership(
        record,
        ctx.bindings,
        ctx.larkProjectIds,
        ctx.projectsById,
        pinned,
        folder,
      )
      if (
        scope?.channel !== 'local' ||
        scope.chatKind !== 'quick' ||
        record.archived
      )
        return
      const raw = folder ?? record.location?.cwd
      if (quick) {
        // Mirror the sidebar's Quick chats group: no folder, or the unpinned home directory.
        if (raw?.trim()) {
          const key = normalizeWorkspacePathKey(raw)
          if (pinnedKeys.has(key) || key !== homeKey) return
        }
        if (!query || named.has(record.id)) full.push(record.id)
        else quickSessions.push(record.id)
        return
      }
      const path = raw?.trim().replace(/[/\\]+$/, '') || '/'
      if (path !== cwd || !raw) return
      if (!query || named.has(record.id)) full.push(record.id)
      else matching.push(record.id)
    }),
  )
  const [fullRows, matchingRows, quickHits] = await Promise.all([
    full.length ? rt.sessions.activity({ sessionIds: full }) : [],
    matching.length
      ? rt.sessions.activity({ sessionIds: matching, query })
      : [],
    // Keep the FTS matching semantics (including non-ASCII case folding) while
    // applying the result cap only inside the Quick chats scope.
    quickSessions.length
      ? rt.sessions.searchMessages({ query, sessionIds: quickSessions })
      : [],
  ])
  return [
    ...fullRows,
    ...matchingRows,
    ...quickHits.map(({ sessionId, messageId, createdAt, snippet }) => ({
      sessionId,
      messageId,
      createdAt,
      preview: snippet,
    })),
  ].map((row) => ({ ...row, preview: stripUiTurnContract(row.preview) }))
}
