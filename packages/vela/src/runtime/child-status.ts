import type { VelaDatabase } from '../db/index.ts'
import type { SessionRecord } from './domain.ts'
import type { DriverInboxItem } from './driver.ts'
import type { RunEndStatus } from './events.ts'
import { enqueueInboxEvent } from './inbox.ts'
import { handoffDepthFromPayload, MAX_HANDOFF_DEPTH } from './run-state.ts'

export function recordChildStatusNoteForHubInTx(
  db: VelaDatabase,
  claimed: {
    session: SessionRecord
    runId: string
    inputs: readonly DriverInboxItem[]
  },
  status: RunEndStatus,
  options: {
    detail?: string
    silent?: boolean
    scheduleSession?: (sessionId: string) => void
  },
): void {
  const { session, runId, inputs } = claimed
  if (
    !session.projectId ||
    (session.kind !== 'topic' && session.kind !== 'work') ||
    (status === 'completed' && options.silent)
  ) {
    return
  }
  if (inputs.length > 0 && inputs.every((item) => item.passive)) return
  const project = db.get<{ hub_session_id: string | null }>(
    'SELECT hub_session_id FROM projects WHERE id = ?',
    session.projectId,
  )
  const hubId = project?.hub_session_id
  if (!hubId || hubId === session.id) return

  const savedDepth = db.get<{ value_json: string }>(
    'SELECT value_json FROM kv_meta WHERE key = ?',
    `run_handoff_depth:${runId}`,
  )
  const handoffDepth = inputs.reduce(
    (depth, item) => Math.max(depth, handoffDepthFromPayload(item.payload)),
    handoffDepthFromPayload({ handoffDepth: savedDepth?.value_json }),
  )
  const nextDepth = handoffDepth + 1
  const wake =
    (status === 'completed' || status === 'failed') &&
    nextDepth <= MAX_HANDOFF_DEPTH &&
    !inputs.some(
      (item) =>
        !item.passive && (item.source === 'user' || item.source === 'channel'),
    ) &&
    !db.get('SELECT 1 FROM kv_meta WHERE key = ?', `run_hub_message:${runId}`)
  const groupRoute = wake
    ? db.get<{ channel: string; externalChatId: string }>(
        `SELECT channel, external_id AS externalChatId FROM channel_bindings
         WHERE session_id = ? AND project_id = ? AND kind = 'group' AND enabled = 1
         ORDER BY created_at ASC, rowid ASC LIMIT 1`,
        session.id,
        session.projectId,
      )
    : undefined

  const branch = session.worktreeId
    ? db.get<{ branch: string }>(
        'SELECT branch FROM worktrees WHERE id = ?',
        session.worktreeId,
      )?.branch
    : undefined
  const name = session.name ? ` ${JSON.stringify(session.name)}` : ''
  const summary = options.detail?.replace(/\s+/g, ' ').trim() ?? ''
  const clipped = summary.length > 800 ? `${summary.slice(0, 799)}…` : summary
  const text = [
    `Message from Vela's child session${name} (${session.id}): ${status}${branch ? ` on branch ${branch}` : ''}.`,
    clipped,
    `Call session_read with session_id ${JSON.stringify(session.id)} for details.`,
  ]
    .filter(Boolean)
    .join('\n')

  const { inserted } = enqueueInboxEvent(db, {
    sessionId: hubId,
    projectId: session.projectId,
    source: 'handoff',
    dedupeKey: `child-status:${runId}:${status}`,
    wake,
    payload: {
      type: 'handoff_note',
      childSessionId: session.id,
      runId,
      status,
      ...(wake ? { handoffDepth: nextDepth } : {}),
      ...groupRoute,
      text,
    },
  })
  if (inserted && wake && options.scheduleSession) {
    const { scheduleSession } = options
    db.afterCommit(() => scheduleSession(hubId))
  }
}
