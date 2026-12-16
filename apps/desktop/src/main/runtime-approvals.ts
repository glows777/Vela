import type { ApprovalRecord, VelaRuntime } from '@glows777/vela'
import type {
  PendingApproval,
  PendingApprovalOption,
  ResolveApprovalInput,
} from '../shared/bridge.ts'
import {
  getLarkProjectIds,
  resolveSessionOwnership,
} from './runtime-session-scope.ts'

const DESKTOP_APPROVAL_DECIDED_BY = 'Vela app'

function readNonEmptyString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return trimmed ? trimmed : undefined
}

function parseQuestionOptions(
  raw: unknown,
): PendingApprovalOption[] | undefined {
  if (!Array.isArray(raw)) return undefined
  const options: PendingApprovalOption[] = []
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue
    const obj = item as Record<string, unknown>
    const id = readNonEmptyString(obj.id)
    const label = readNonEmptyString(obj.label)
    if (!id || !label) continue
    const description = readNonEmptyString(obj.description)
    const recommended = obj.recommended === true ? true : undefined
    options.push({
      id,
      label,
      ...(description ? { description } : {}),
      ...(recommended ? { recommended } : {}),
    })
  }
  return options.length > 0 ? options : undefined
}

/** Converts a runtime approval record into the serializable desktop DTO. */
export function toPendingApproval(record: ApprovalRecord): PendingApproval {
  const isWaitForInput =
    record.toolName === 'wait_for_input' && record.toolCallRowId == null
  const input =
    record.input && typeof record.input === 'object'
      ? (record.input as Record<string, unknown>)
      : undefined
  const native =
    isWaitForInput && input?.native && typeof input.native === 'object'
      ? (input.native as { kind?: unknown })
      : undefined
  const isPermission = native?.kind === 'permission'
  const replyMode: PendingApproval['replyMode'] = isPermission
    ? 'choice'
    : native?.kind === 'form'
      ? 'answer'
      : undefined
  const visibleInput = replyMode ? { ...input } : input
  // The provider request and accumulated answers stay in Runtime.
  if (replyMode && visibleInput) delete visibleInput.native
  const question = isWaitForInput
    ? readNonEmptyString(input?.question)
    : undefined
  const reason = isWaitForInput ? readNonEmptyString(input?.reason) : undefined
  const options = isWaitForInput
    ? parseQuestionOptions(input?.options)
    : undefined

  return {
    id: record.id,
    sessionId: record.sessionId,
    runId: record.runId,
    ...(record.toolCallId ? { toolCallId: record.toolCallId } : {}),
    toolName: record.toolName,
    kind: isWaitForInput && !isPermission ? 'question' : 'tool_approval',
    summary: record.summary,
    ...(question ? { question } : {}),
    ...(reason ? { reason } : {}),
    ...(options ? { options } : {}),
    ...(replyMode ? { replyMode } : {}),
    ...(visibleInput && Object.keys(visibleInput).length
      ? { input: visibleInput }
      : {}),
    createdAt: record.createdAt,
  }
}

async function createVisibilityChecker(rt: VelaRuntime) {
  const [settings, bindings, projects] = await Promise.all([
    rt.settings.get(),
    rt.bindings.list({ channel: 'lark' }),
    rt.projects.list({ includeArchived: true }),
  ])
  const larkEnabled = settings.lark.enabled
  const projectsById = new Map(projects.map((p) => [p.id, p]))
  const larkProjectIds = getLarkProjectIds(bindings)
  const cache = new Map<string, boolean>()

  return async (sessionId: string): Promise<boolean> => {
    const cached = cache.get(sessionId)
    if (cached !== undefined) return cached
    const record = await rt.sessions.get(sessionId)
    if (!record || record.archived) {
      cache.set(sessionId, false)
      return false
    }
    const ownership = resolveSessionOwnership(
      record,
      bindings,
      larkProjectIds,
      projectsById,
    )
    const visible = Boolean(
      ownership && (ownership.channel !== 'lark' || larkEnabled),
    )
    cache.set(sessionId, visible)
    return visible
  }
}

/** Lists pending approvals scoped to sessions visible in the desktop app. */
export async function listDesktopApprovals(
  rt: VelaRuntime,
  sessionId?: string,
): Promise<PendingApproval[]> {
  const isVisible = await createVisibilityChecker(rt)
  if (sessionId) {
    if (!(await isVisible(sessionId))) return []
    const records = await rt.approvals.list(sessionId)
    return records.map(toPendingApproval)
  }

  const records = await rt.approvals.list()
  if (records.length === 0) return []
  const uniqueIds = [...new Set(records.map((record) => record.sessionId))]
  const visibility = new Map<string, boolean>()
  await Promise.all(
    uniqueIds.map(async (id) => {
      visibility.set(id, await isVisible(id))
    }),
  )
  return records
    .filter((record) => visibility.get(record.sessionId))
    .map(toPendingApproval)
}

/** Resolves a pending approval or wait_for_input prompt on behalf of the desktop owner. */
export async function resolveDesktopApproval(
  rt: VelaRuntime,
  input: ResolveApprovalInput,
): Promise<boolean> {
  const pending = await rt.approvals.list()
  const target = pending.find((item) => item.id === input.approvalId)
  if (!target) return false
  const isVisible = await createVisibilityChecker(rt)
  if (!(await isVisible(target.sessionId))) {
    throw new Error('Approval belongs to a channel that is not enabled')
  }
  const trimmedReason = input.reason?.trim()
  const result = await rt.approvals.resolve({
    approvalId: input.approvalId,
    decision: input.decision,
    ...(trimmedReason ? { reason: trimmedReason } : {}),
    ...(input.optionId ? { optionId: input.optionId } : {}),
    decidedBy: DESKTOP_APPROVAL_DECIDED_BY,
  })
  return Boolean(result.approval)
}
