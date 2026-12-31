/**
 * Projects v3 human message Rewind service:
 * - Maps human messages in `channel/messages.jsonl` or `threads/<id>/messages.jsonl`
 *   to their exact underlying Herdr session rewind point via the `--- Event (type=user_message, ..., message_id=<id>) ---`
 *   envelope marker (never false-matching `[Wake Context]` presence headers or quotes).
 * - Executes underlying Herdr Rewind BEFORE mutating `messages.jsonl`, then atomically
 *   truncates `messages.jsonl` before the rewound human message, resets stale wake/presence
 *   state, broadcasts `project_messages_replaced`, and NEVER deletes sibling Threads or worktrees.
 */

import type { HerdrRewindMode, HerdrRewindPreview } from '../../shared/herdr.ts'
import type {
  ProjectRewindInfo,
  ProjectRewindPoint,
  ProjectRewindResult,
} from '../../shared/projects.ts'
import { BridgeRpcError } from '../../shared/protocol/methods.ts'
import { getMainTranslator } from '../i18n.ts'
import { disarmProjectTurnStateLocked } from './turn-status.ts'
import { projectHostProjectMessages } from './v3-harness-extensions.ts'
import {
  type ProjectTurnControlDeps,
  resolveProjectTargetContext,
  toProjectWakeTarget,
} from './v3-turn-control.ts'

const EVENT_HEADER_LINE_RE = /^--- Event \(([^)\n]+)\) ---$/gm
const REWIND_SCAN_LIMIT = 500
const REWIND_REPLACE_PAGE_LIMIT = 50

/**
 * Extracts `message_id` values strictly from `--- Event (... type=user_message ...) ---`
 * headers inside a session user turn (ignoring `last_user_message_in_channel` header hints
 * and `quoted_message` blocks).
 */
export function extractHumanWakeMessageIds(turnText: string): string[] {
  const ids: string[] = []
  EVENT_HEADER_LINE_RE.lastIndex = 0
  let match: RegExpExecArray | null = EVENT_HEADER_LINE_RE.exec(turnText)
  while (match !== null) {
    const rawMeta = match[1] ?? ''
    let eventType: string | null = null
    let messageId: string | null = null
    for (const part of rawMeta.split(',')) {
      const trimmed = part.trim()
      const eq = trimmed.indexOf('=')
      if (eq <= 0) continue
      const key = trimmed.slice(0, eq).trim()
      const val = trimmed.slice(eq + 1).trim()
      if (key === 'type') eventType = val
      else if (key === 'message_id') messageId = val
    }
    if (eventType === 'user_message' && messageId) {
      ids.push(messageId)
    }
    match = EVENT_HEADER_LINE_RE.exec(turnText)
  }
  return ids
}

export async function listProjectRewindPoints(
  deps: ProjectTurnControlDeps,
  slug: string,
  target: 'channel' | string = 'channel',
): Promise<ProjectRewindInfo> {
  const ctx = await resolveProjectTargetContext(
    deps.store,
    deps.herdr,
    deps.sleepPolicy,
    slug,
    target,
  )
  const hasThreads =
    target === 'channel'
      ? (await deps.store.listThreads(ctx.project.slug)).length > 0
      : false

  if (!deps.herdr.rewindService) {
    return {
      projectSlug: ctx.project.slug,
      target,
      supported: false,
      reason: 'rewind_unavailable',
      canRestoreConversation: false,
      canRestoreCode: false,
      hasThreads,
      points: [],
    }
  }
  if (!ctx.terminalAddress) {
    return {
      projectSlug: ctx.project.slug,
      target,
      supported: false,
      reason: 'no_terminal',
      canRestoreConversation: false,
      canRestoreCode: false,
      hasThreads,
      points: [],
    }
  }
  if (!ctx.isLiveAwake || !ctx.terminal) {
    return {
      projectSlug: ctx.project.slug,
      target,
      supported: false,
      reason: 'terminal_not_live',
      terminalAddress: ctx.terminalAddress,
      canRestoreConversation: false,
      canRestoreCode: false,
      hasThreads,
      points: [],
    }
  }

  const herdrInfo = await deps.herdr.rewindService.listRewindPoints(
    ctx.terminalAddress,
  )
  if (!herdrInfo.supported) {
    return {
      projectSlug: ctx.project.slug,
      target,
      supported: false,
      reason: herdrInfo.reason ?? 'unsupported_agent',
      ...(herdrInfo.agent ? { agent: herdrInfo.agent } : {}),
      terminalAddress: ctx.terminalAddress,
      canRestoreConversation: herdrInfo.canRestoreConversation,
      canRestoreCode: herdrInfo.canRestoreCode,
      hasThreads,
      points: [],
    }
  }

  // Map first `type=user_message` `message_id` in each session turn to its Herdr rewind point.
  const pointByProjectMsgId = new Map<
    string,
    (typeof herdrInfo.points)[number]
  >()
  for (const pt of herdrInfo.points) {
    const firstId = extractHumanWakeMessageIds(pt.text)[0]
    if (firstId && !pointByProjectMsgId.has(firstId)) {
      pointByProjectMsgId.set(firstId, pt)
    }
  }

  const page = await deps.channelStore.readMessages(ctx.project.slug, target, {
    limit: REWIND_SCAN_LIMIT,
  })
  const points: ProjectRewindPoint[] = []
  let anyCode = false
  for (const msg of page.messages) {
    if (msg.author.kind !== 'human') continue
    const matched = pointByProjectMsgId.get(msg.id)
    if (!matched) continue
    if (matched.canRestoreCode) anyCode = true
    points.push({
      projectMessageId: msg.id,
      sessionMessageId: matched.id,
      content: msg.content,
      timestamp: msg.timestamp,
      canRestoreCode: matched.canRestoreCode,
      modes: [...matched.modes],
      ...(matched.checkpointSource
        ? { checkpointSource: matched.checkpointSource }
        : {}),
    })
  }

  return {
    projectSlug: ctx.project.slug,
    target,
    supported: true,
    ...(herdrInfo.agent ? { agent: herdrInfo.agent } : {}),
    terminalAddress: ctx.terminalAddress,
    canRestoreConversation: herdrInfo.canRestoreConversation,
    canRestoreCode: anyCode,
    hasThreads,
    points,
  }
}

export async function previewProjectRewind(
  deps: ProjectTurnControlDeps,
  slug: string,
  target: 'channel' | string,
  projectMessageId: string,
): Promise<HerdrRewindPreview> {
  const info = await listProjectRewindPoints(deps, slug, target)
  if (!info.supported || !info.terminalAddress) {
    return {
      available: false,
      filesChanged: 0,
      insertions: 0,
      deletions: 0,
      files: [],
      error: info.reason ?? 'Rewind is unavailable for this session.',
    }
  }
  const matched = info.points.find(
    (pt) => pt.projectMessageId === projectMessageId,
  )
  if (!matched) {
    return {
      available: false,
      filesChanged: 0,
      insertions: 0,
      deletions: 0,
      files: [],
      error:
        'This message is no longer present in the active session (after a handoff or compaction).',
    }
  }
  return await deps.herdr.rewindService!.previewRewind(
    info.terminalAddress,
    matched.sessionMessageId,
  )
}

export async function executeProjectRewind(
  deps: ProjectTurnControlDeps,
  slug: string,
  target: 'channel' | string,
  projectMessageId: string,
  mode: HerdrRewindMode = 'conversation',
): Promise<ProjectRewindResult> {
  const t = getMainTranslator()
  const ctx = await resolveProjectTargetContext(
    deps.store,
    deps.herdr,
    deps.sleepPolicy,
    slug,
    target,
  )
  const wakeTarget = toProjectWakeTarget(target)

  const inFlight = deps.wakeScheduler.getInFlightWake(
    ctx.project.slug,
    wakeTarget,
  )
  const termState = ctx.terminal?.status?.state
  if (
    (inFlight && !inFlight.turnClosed) ||
    termState === 'working' ||
    termState === 'blocked'
  ) {
    return {
      ok: false,
      code: 'agent_busy',
      message: t('main.projects.rewind.agentBusy'),
    }
  }

  const info = await listProjectRewindPoints(deps, ctx.project.slug, target)
  if (!info.supported || !info.terminalAddress || !deps.herdr.rewindService) {
    return {
      ok: false,
      code: info.reason ?? 'unsupported_agent',
      message: t('main.projects.rewind.notSupported'),
    }
  }

  const matched = info.points.find(
    (pt) => pt.projectMessageId === projectMessageId,
  )
  if (!matched) {
    return {
      ok: false,
      code: 'message_not_found',
      message: t('main.projects.rewind.messageNotFound'),
    }
  }
  if (!matched.modes.includes(mode)) {
    return {
      ok: false,
      code: 'unsupported_mode',
      message: t('main.projects.rewind.unsupportedMode', { mode }),
    }
  }

  const storedMsg = await deps.channelStore.getMessageById(
    ctx.project.slug,
    projectMessageId,
  )
  if (storedMsg?.author.kind !== 'human') {
    throw new BridgeRpcError(
      'invalid_request',
      `Human message "${projectMessageId}" not found in "${target}".`,
    )
  }

  // Disarm turn state and clear stale recovery/queue BEFORE invoking Herdr rewind so
  // replacement terminal hooks (`onMainSessionChanged`) never drain superseded wakes.
  deps.blockedWakeRecovery.cancelTarget(ctx.project.slug, wakeTarget)
  deps.routineCoordinator.cancelTargetWaiters(
    ctx.project.slug,
    wakeTarget,
    'Session rewound by user.',
  )
  await disarmProjectTurnStateLocked({
    agentDir: deps.store.root.agentDir,
    projectSlug: ctx.project.slug,
    sessionThreadId: ctx.sessionThreadId,
    reason: 'rewind',
    now: deps.now,
  })
  if (mode !== 'code') {
    await deps.wakeScheduler.resetSession(ctx.project.slug, wakeTarget, {
      clearPending: true,
    })
  }

  const rewound = await deps.herdr.rewindService.executeRewind({
    terminal: info.terminalAddress,
    messageId: matched.sessionMessageId,
    mode,
  })
  if (!rewound.ok) {
    return { ok: false, code: rewound.code, message: rewound.message }
  }

  let removedCount = 0
  if (mode !== 'code') {
    const truncated = await deps.channelStore.truncateBeforeMessage(
      ctx.project.slug,
      target,
      projectMessageId,
    )
    removedCount = truncated.removedCount
    deps.presence.resetRecordedMessages(ctx.project.slug)
    await deps.wakeScheduler.resetSession(ctx.project.slug, wakeTarget, {
      clearPending: true,
    })
    const tailStart = Math.max(
      0,
      truncated.remainingMessages.length - REWIND_REPLACE_PAGE_LIMIT,
    )
    const projectedTail = await projectHostProjectMessages(
      truncated.remainingMessages.slice(tailStart),
      () => deps.store.listProposals(ctx.project.slug),
    )
    deps.emit({
      type: 'project_messages_replaced',
      projectSlug: ctx.project.slug,
      target,
      messages: projectedTail,
      hasMore: tailStart > 0,
    })
  }

  return {
    ok: true,
    projectSlug: ctx.project.slug,
    target,
    mode,
    rewoundMessageId: projectMessageId,
    restoredContent: matched.content,
    removedCount,
    filesChanged: rewound.filesChanged,
    terminalAddress: rewound.terminal.address,
    ...(rewound.replacedTerminal
      ? { replacedTerminal: rewound.replacedTerminal }
      : {}),
  }
}
