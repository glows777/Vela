import type { VelaDatabase } from '../db/index.ts'
import type {
  ChannelBindingStore,
  ProjectRecord,
  ProjectStore,
  SessionRecord,
  SessionStoreControl,
} from './domain.ts'
import { type RecordedResetTip, readMainResetTips } from './main-reset-tips.ts'
import {
  parseSeqCursor,
  type RawMessageRow,
  type RuntimeMessageRecord,
  rowToRuntimeMessage,
} from './messages.ts'

const VISIBLE_KINDS = new Set([
  'message',
  'custom_message',
  'bash_execution',
  'compaction',
  'branch_summary',
])
const MAX_PREVIEW_CHARS = 120

interface PreviousMainBranchSummary {
  tipId: string
  label: string | null
  messageCount: number
  firstAt: string
  lastAt: string
  preview: string
  isRecordedTip: boolean
}

interface PreviousMainConversationSummary {
  rootId: string
  firstAt: string
  lastAt: string
  resetAt: string | null
  messageCount: number
  preview: string
  recordedTipId: string | null
  hasRecordedTip: boolean
  branches: PreviousMainBranchSummary[]
}

export interface MainConversationListResult {
  sessionId: string
  isActiveEmpty: boolean
  latestResetAt: string | null
  conversations: PreviousMainConversationSummary[]
}

export interface ReadPreviousMainConversationInput {
  sessionId: string
  rootId: string
  tipId?: string
  cursor?: string
  limit?: number
}

export interface PreviousMainConversationPage {
  rootId: string
  tipId: string | null
  recordedTipId: string | null
  hasRecordedTip: boolean
  branches: PreviousMainBranchSummary[]
  messages: RuntimeMessageRecord[]
  nextCursor?: string
}

interface MainHubTarget {
  session: SessionRecord
  project: ProjectRecord
  channel: 'local' | 'lark'
}

type TopologyRow = {
  id: string
  parent_id: string | null
  seq: number
  kind: string
  role: string | null
  label: string | null
  created_at: string
}

export function resolveMainHubTarget(
  db: VelaDatabase,
  projects: ProjectStore,
  sessions: SessionStoreControl,
  bindings: ChannelBindingStore,
  sessionId: string,
): MainHubTarget {
  if (typeof sessionId !== 'string' || !sessionId.trim()) {
    throw new Error('sessionId is required')
  }
  const session = sessions.get(sessionId)
  if (!session) throw new Error(`Session ${sessionId} not found`)
  if (session.archived) {
    throw new Error(
      `Session ${sessionId} is archived and cannot be used as a Main session`,
    )
  }
  if (session.kind !== 'hub') {
    throw new Error('Only a project Main session is eligible')
  }
  if (!session.projectId) {
    throw new Error('Only a project Main session is eligible')
  }
  const directBindings = db.all<{
    thread_id: string | null
    kind: string
    project_id: string | null
  }>(
    'SELECT thread_id, kind, project_id FROM channel_bindings WHERE session_id = ?',
    session.id,
  )
  for (const binding of directBindings) {
    if (binding.thread_id !== null || binding.kind !== 'group') {
      throw new Error(
        'Only a project Main session is eligible; threads, topics, and direct chats are not',
      )
    }
    if (
      binding.project_id !== null &&
      binding.project_id !== session.projectId
    ) {
      throw new Error(
        'Main session target disagrees between the channel binding and the session project',
      )
    }
  }
  const project = projects.get(session.projectId)
  if (!project || project.archived) {
    throw new Error(`Project not found for session ${sessionId}`)
  }
  const projectBindings = bindings.list({ projectId: project.id })
  const larkBindings = projectBindings.filter((b) => b.channel === 'lark')
  if (larkBindings.length > 0) {
    const enabledRoots = larkBindings.filter(
      (b) => !b.threadId && b.kind === 'group' && b.enabled,
    )
    if (enabledRoots.length === 0) {
      throw new Error('No enabled Lark group binding exists for this project')
    }
    const resolvedIds = new Set<string>()
    for (const root of enabledRoots) {
      if (
        root.sessionId &&
        project.hubSessionId &&
        root.sessionId !== project.hubSessionId
      ) {
        throw new Error(
          'Main session target disagrees between the Lark group binding and the project hub',
        )
      }
      const targetId = root.sessionId ?? project.hubSessionId
      if (targetId) resolvedIds.add(targetId)
    }
    if (resolvedIds.size !== 1 || !resolvedIds.has(session.id)) {
      throw new Error(
        'Session does not match the project Main session for this Lark group',
      )
    }
    return { session, project, channel: 'lark' }
  }
  const otherRoots = projectBindings.filter(
    (b) => !b.threadId && b.kind === 'group' && b.enabled,
  )
  for (const root of otherRoots) {
    if (
      root.sessionId &&
      project.hubSessionId &&
      root.sessionId !== project.hubSessionId
    ) {
      throw new Error(
        'Main session target disagrees between the channel binding and the project hub',
      )
    }
  }
  if (project.hubSessionId !== session.id) {
    throw new Error('Session does not match the project Main session')
  }
  return { session, project, channel: 'local' }
}

function isCountedVisible(row: TopologyRow): boolean {
  return VISIBLE_KINDS.has(row.kind) && row.role !== 'tool'
}

function loadTopology(db: VelaDatabase, sessionId: string) {
  const rows = db.all<TopologyRow>(
    `SELECT id, parent_id, seq, kind, role, label, created_at
     FROM vela_messages
     WHERE session_id = ?
     ORDER BY seq ASC`,
    sessionId,
  )
  const byId = new Map<string, TopologyRow>()
  const childrenById = new Map<string, TopologyRow[]>()
  for (const row of rows) {
    byId.set(row.id, row)
  }
  for (const row of rows) {
    if (row.parent_id !== null && byId.has(row.parent_id)) {
      const list = childrenById.get(row.parent_id)
      if (list) list.push(row)
      else childrenById.set(row.parent_id, [row])
    }
  }
  const rootMemo = new Map<string, string>()
  const rootOf = (id: string): string => {
    const cached = rootMemo.get(id)
    if (cached !== undefined) return cached
    const trail: string[] = []
    const seen = new Set<string>()
    let cur: string | undefined = id
    while (cur !== undefined) {
      const hit = rootMemo.get(cur)
      if (hit !== undefined) {
        cur = hit
        break
      }
      if (seen.has(cur)) break
      seen.add(cur)
      trail.push(cur)
      const parentId: string | null | undefined = byId.get(cur)?.parent_id
      if (parentId === null || parentId === undefined || !byId.has(parentId)) {
        break
      }
      cur = parentId
    }
    const resolved = cur ?? id
    for (const nodeId of trail) rootMemo.set(nodeId, resolved)
    return resolved
  }
  const walkToRoot = (tipId: string): TopologyRow[] => {
    const path: TopologyRow[] = []
    const seen = new Set<string>()
    let cur: string | null | undefined = tipId
    while (cur && !seen.has(cur)) {
      const row = byId.get(cur)
      if (!row) break
      seen.add(cur)
      path.push(row)
      cur = row.parent_id
    }
    path.reverse()
    return path
  }
  return { rows, byId, childrenById, rootOf, walkToRoot }
}

function readMessagePreview(
  db: VelaDatabase,
  sessionId: string,
  cache: Map<string, string>,
  messageId: string,
): string {
  const cached = cache.get(messageId)
  if (cached !== undefined) return cached
  const raw = db.get<RawMessageRow>(
    `SELECT id, session_id, run_id, seq, kind, role, content_json,
            stop_reason, produced_by, details_json, created_at
     FROM vela_messages
     WHERE session_id = ? AND id = ?`,
    sessionId,
    messageId,
  )
  if (!raw) {
    cache.set(messageId, '')
    return ''
  }
  let text = ''
  try {
    text = rowToRuntimeMessage(raw).text
  } catch {
    text = ''
  }
  const compact = text.replace(/\s+/g, ' ').trim()
  const preview =
    compact.length > MAX_PREVIEW_CHARS
      ? `${compact.slice(0, MAX_PREVIEW_CHARS - 1).trimEnd()}…`
      : compact
  cache.set(messageId, preview)
  return preview
}

function pickPreviewRow(
  path: readonly TopologyRow[],
  preferLast: boolean,
): TopologyRow | undefined {
  if (preferLast) {
    return [...path].reverse().find(isCountedVisible)
  }
  return (
    path.find((r) => r.kind === 'message' && r.role === 'user') ??
    path.find(isCountedVisible)
  )
}

function buildRootSummary(params: {
  db: VelaDatabase
  sessionId: string
  rootId: string
  component: readonly TopologyRow[]
  childrenById: ReadonlyMap<string, TopologyRow[]>
  walkToRoot: (tipId: string) => TopologyRow[]
  recordedTip: RecordedResetTip | undefined
  previewCache: Map<string, string>
}): { summary: PreviousMainConversationSummary; lastSeq: number } | undefined {
  const {
    db,
    sessionId,
    rootId,
    component,
    childrenById,
    walkToRoot,
    recordedTip,
    previewCache,
  } = params
  const visible = component.filter((r) => VISIBLE_KINDS.has(r.kind))
  if (visible.length === 0) return undefined

  const terminalIds = component
    .filter((r) => (childrenById.get(r.id)?.length ?? 0) === 0)
    .map((r) => r.id)
  if (terminalIds.length === 0) {
    terminalIds.push(component.at(-1)!.id)
  }
  const tipIdSet = new Set(terminalIds)
  if (recordedTip) tipIdSet.add(recordedTip.leafId)

  const branchEntries = [...tipIdSet].map((tipId) => {
    const path = walkToRoot(tipId)
    const counted = path.filter(isCountedVisible)
    const first = counted[0] ?? path[0]!
    const last = counted.at(-1) ?? path.at(-1)!
    const tipRow = path.at(-1)!
    const previewRow = pickPreviewRow(path, tipIdSet.size > 1)
    const preview = previewRow
      ? readMessagePreview(db, sessionId, previewCache, previewRow.id)
      : ''
    return {
      branch: {
        tipId,
        label: tipRow.label ?? null,
        messageCount: counted.length,
        firstAt: first.created_at,
        lastAt: last.created_at,
        preview,
        isRecordedTip: recordedTip?.leafId === tipId,
      } satisfies PreviousMainBranchSummary,
      lastSeq: last.seq,
    }
  })

  if (recordedTip) {
    branchEntries.sort((a, b) => {
      if (a.branch.isRecordedTip !== b.branch.isRecordedTip) {
        return a.branch.isRecordedTip ? -1 : 1
      }
      return (
        b.lastSeq - a.lastSeq || a.branch.tipId.localeCompare(b.branch.tipId)
      )
    })
  } else {
    // Legacy roots without a recorded tip list all branches equally in stable order.
    branchEntries.sort(
      (a, b) =>
        a.lastSeq - b.lastSeq || a.branch.tipId.localeCompare(b.branch.tipId),
    )
  }

  const countedVisible = component.filter(isCountedVisible)
  const firstRow = countedVisible[0] ?? visible[0]!
  const lastRow = countedVisible.at(-1) ?? visible.at(-1)!
  const recordedPath = recordedTip ? walkToRoot(recordedTip.leafId) : component
  const rootPreviewRow = pickPreviewRow(recordedPath, false)
  const preview = rootPreviewRow
    ? readMessagePreview(db, sessionId, previewCache, rootPreviewRow.id)
    : ''
  const recordedBranch = branchEntries.find((e) => e.branch.isRecordedTip)

  return {
    summary: {
      rootId,
      firstAt: firstRow.created_at,
      lastAt: lastRow.created_at,
      resetAt: recordedTip?.resetAt ?? null,
      messageCount: recordedBranch
        ? recordedBranch.branch.messageCount
        : countedVisible.length,
      preview,
      recordedTipId: recordedTip?.leafId ?? null,
      hasRecordedTip: recordedTip !== undefined,
      branches: branchEntries.map((e) => e.branch),
    },
    lastSeq: lastRow.seq,
  }
}

function buildPreviousRoots(
  db: VelaDatabase,
  session: SessionRecord,
): {
  activeRootId: string | null
  latestResetAt: string | null
  topology: ReturnType<typeof loadTopology>
  roots: Map<string, PreviousMainConversationSummary>
  ordered: PreviousMainConversationSummary[]
} {
  const topology = loadTopology(db, session.id)
  const activeRootId =
    session.leafMessageId && topology.byId.has(session.leafMessageId)
      ? topology.rootOf(session.leafMessageId)
      : null
  const tips = readMainResetTips(db, session.id)
  let latestResetAt: string | null = null
  const latestTipByRoot = new Map<string, RecordedResetTip>()
  for (const tip of tips) {
    if (!latestResetAt || tip.resetAt >= latestResetAt) {
      latestResetAt = tip.resetAt
    }
    if (topology.byId.has(tip.leafId)) {
      latestTipByRoot.set(topology.rootOf(tip.leafId), tip)
    }
  }
  const components = new Map<string, TopologyRow[]>()
  for (const row of topology.rows) {
    const rid = topology.rootOf(row.id)
    if (rid === activeRootId) continue
    const list = components.get(rid)
    if (list) list.push(row)
    else components.set(rid, [row])
  }
  const previewCache = new Map<string, string>()
  const built: Array<{
    summary: PreviousMainConversationSummary
    lastSeq: number
  }> = []
  for (const [rootId, component] of components) {
    const entry = buildRootSummary({
      db,
      sessionId: session.id,
      rootId,
      component,
      childrenById: topology.childrenById,
      walkToRoot: topology.walkToRoot,
      recordedTip: latestTipByRoot.get(rootId),
      previewCache,
    })
    if (entry) built.push(entry)
  }
  built.sort((a, b) => {
    const aTime = a.summary.resetAt ?? a.summary.lastAt
    const bTime = b.summary.resetAt ?? b.summary.lastAt
    if (aTime !== bTime) return bTime.localeCompare(aTime)
    return (
      b.lastSeq - a.lastSeq || a.summary.rootId.localeCompare(b.summary.rootId)
    )
  })
  const ordered = built.map((e) => e.summary)
  const roots = new Map(ordered.map((s) => [s.rootId, s]))
  return { activeRootId, latestResetAt, topology, roots, ordered }
}

/** Read-only query listing previous Main conversation roots (excluding the active root). */
export function listPreviousMainConversationsInDb(params: {
  db: VelaDatabase
  projects: ProjectStore
  sessions: SessionStoreControl
  bindings: ChannelBindingStore
  sessionId: string
}): MainConversationListResult {
  const { db, projects, sessions, bindings, sessionId } = params
  const { session } = resolveMainHubTarget(
    db,
    projects,
    sessions,
    bindings,
    sessionId,
  )
  const { latestResetAt, ordered } = buildPreviousRoots(db, session)
  return {
    sessionId: session.id,
    isActiveEmpty: session.leafMessageId === null,
    latestResetAt,
    conversations: ordered,
  }
}

/** Read-only paginated read of one previous Main conversation root (never mutates leaf or starts drivers). */
export function readPreviousMainConversationInDb(params: {
  db: VelaDatabase
  projects: ProjectStore
  sessions: SessionStoreControl
  bindings: ChannelBindingStore
  input: ReadPreviousMainConversationInput
}): PreviousMainConversationPage {
  const { db, projects, sessions, bindings, input } = params
  if (!input || typeof input.rootId !== 'string' || !input.rootId.trim()) {
    throw new Error('rootId is required')
  }
  const rawLimit = input.limit ?? 100
  if (!Number.isFinite(rawLimit) || rawLimit < 1) {
    throw new Error(`Invalid messages limit: "${input.limit}"`)
  }
  const limit = Math.max(1, Math.min(500, Math.trunc(rawLimit)))
  const afterSeq =
    input.cursor !== undefined ? parseSeqCursor(input.cursor, 'cursor') : -1

  const { session } = resolveMainHubTarget(
    db,
    projects,
    sessions,
    bindings,
    input.sessionId,
  )
  const { activeRootId, topology, roots } = buildPreviousRoots(db, session)
  if (input.rootId === activeRootId) {
    throw new Error(
      'Cannot read the active Main conversation as previous history',
    )
  }
  const summary = roots.get(input.rootId)
  if (!summary) {
    throw new Error(`Previous Main conversation ${input.rootId} not found`)
  }

  let effectiveTipId: string | null
  if (input.tipId !== undefined) {
    if (typeof input.tipId !== 'string' || !input.tipId.trim()) {
      throw new Error('tipId must be a non-empty string')
    }
    if (
      !topology.byId.has(input.tipId) ||
      topology.rootOf(input.tipId) !== input.rootId
    ) {
      throw new Error(
        `Branch tip ${input.tipId} does not belong to conversation ${input.rootId}`,
      )
    }
    effectiveTipId = input.tipId
  } else {
    // Legacy roots with no recorded tip intentionally return no chosen tip or rows.
    effectiveTipId = summary.recordedTipId
  }

  if (effectiveTipId === null) {
    return {
      rootId: summary.rootId,
      tipId: null,
      recordedTipId: null,
      hasRecordedTip: false,
      branches: summary.branches,
      messages: [],
    }
  }

  const rows = db.all<RawMessageRow>(
    `WITH RECURSIVE branch(id) AS (
       SELECT ?
       UNION
       SELECT m.parent_id
       FROM vela_messages m
       JOIN branch b ON m.id = b.id
       WHERE m.session_id = ? AND m.parent_id IS NOT NULL
     )
     SELECT m.id, m.session_id, m.run_id, m.seq, m.kind, m.role, m.content_json,
            m.stop_reason, m.produced_by, m.details_json, m.created_at
     FROM branch
     JOIN vela_messages m ON m.session_id = ? AND m.id = branch.id
     WHERE m.kind IN ('message','custom_message','bash_execution','compaction','branch_summary')
       AND m.seq > ?
     ORDER BY m.seq ASC
     LIMIT ?`,
    effectiveTipId,
    session.id,
    session.id,
    afterSeq,
    limit + 1,
  )
  const hasMore = rows.length > limit
  const pageRows = hasMore ? rows.slice(0, limit) : rows
  const messages = pageRows.map(rowToRuntimeMessage)
  return {
    rootId: summary.rootId,
    tipId: effectiveTipId,
    recordedTipId: summary.recordedTipId,
    hasRecordedTip: summary.hasRecordedTip,
    branches: summary.branches,
    messages,
    ...(hasMore && messages.length > 0
      ? { nextCursor: String(messages.at(-1)!.seq) }
      : {}),
  }
}
