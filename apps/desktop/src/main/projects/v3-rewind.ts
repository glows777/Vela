/**
 * Projects v3 human message Rewind service: maps human messages in
 * `messages.jsonl` to Herdr session rewind points via strict
 * `--- Event (type=user_message, ..., message_id=<id>) ---` envelopes,
 * executes Herdr Rewind before truncating `messages.jsonl`, and broadcasts
 * `project_messages_replaced` without touching sibling Threads or worktrees.
 */

import type { HerdrRewindMode, HerdrRewindPreview } from '../../shared/herdr.ts'
import type {
  ProjectRewindInfo,
  ProjectRewindPoint,
  ProjectRewindResult,
} from '../../shared/projects.ts'
import { BridgeRpcError } from '../../shared/protocol/methods.ts'
import { getMainTranslator } from '../i18n.ts'
import { projectHostProjectMessages } from './message-projection.ts'
import { disarmProjectTurnStateLocked } from './turn-status.ts'
import type { ProjectTurnContext } from './v3-turn-control.ts'

const EVENT_HEADER_LINE_RE = /^--- Event \(([^)\n]+)\) ---$/gm
const REWIND_SCAN_LIMIT = 500
const REWIND_REPLACE_PAGE_LIMIT = 50

export function extractHumanWakeMessageIds(turnText: string): string[] {
  const ids: string[] = []
  EVENT_HEADER_LINE_RE.lastIndex = 0
  let match: RegExpExecArray | null = EVENT_HEADER_LINE_RE.exec(turnText)
  while (match !== null) {
    let eventType: string | null = null
    let messageId: string | null = null
    for (const part of (match[1] ?? '').split(',')) {
      const eq = part.indexOf('=')
      if (eq <= 0) continue
      const k = part.slice(0, eq).trim()
      const v = part.slice(eq + 1).trim()
      if (k === 'type') eventType = v
      else if (k === 'message_id') messageId = v
    }
    if (eventType === 'user_message' && messageId) ids.push(messageId)
    match = EVENT_HEADER_LINE_RE.exec(turnText)
  }
  return ids
}

function unsupportedRewindInfo(
  projectSlug: string,
  target: string,
  hasThreads: boolean,
  reason: string,
  extra?: Partial<ProjectRewindInfo>,
): ProjectRewindInfo {
  return {
    projectSlug,
    target,
    supported: false,
    reason,
    canRestoreConversation: false,
    canRestoreCode: false,
    hasThreads,
    points: [],
    ...extra,
  }
}

export async function listProjectRewindPoints(
  ctx: ProjectTurnContext,
  slug: string,
  target: 'channel' | string = 'channel',
): Promise<ProjectRewindInfo> {
  const resolved = await ctx.resolveTarget(slug, target)
  const hasThreads =
    target === 'channel'
      ? (await ctx.store.listThreads(resolved.project.slug)).length > 0
      : false

  if (!ctx.herdr.rewindService) {
    return unsupportedRewindInfo(
      resolved.project.slug,
      target,
      hasThreads,
      'rewind_unavailable',
    )
  }
  if (!resolved.terminalAddress) {
    return unsupportedRewindInfo(
      resolved.project.slug,
      target,
      hasThreads,
      'no_terminal',
    )
  }
  if (!resolved.isLiveAwake || !resolved.terminal) {
    return unsupportedRewindInfo(
      resolved.project.slug,
      target,
      hasThreads,
      'terminal_not_live',
      { terminalAddress: resolved.terminalAddress },
    )
  }

  const herdrInfo = await ctx.herdr.rewindService.listRewindPoints(
    resolved.terminalAddress,
  )
  if (!herdrInfo.supported) {
    return unsupportedRewindInfo(
      resolved.project.slug,
      target,
      hasThreads,
      herdrInfo.reason ?? 'unsupported_agent',
      {
        ...(herdrInfo.agent ? { agent: herdrInfo.agent } : {}),
        terminalAddress: resolved.terminalAddress,
        canRestoreConversation: herdrInfo.canRestoreConversation,
        canRestoreCode: herdrInfo.canRestoreCode,
      },
    )
  }

  const byMsgId = new Map<string, (typeof herdrInfo.points)[number]>()
  for (const pt of herdrInfo.points) {
    const firstId = extractHumanWakeMessageIds(pt.text)[0]
    if (firstId && !byMsgId.has(firstId)) byMsgId.set(firstId, pt)
  }

  const page = await ctx.channelStore.readMessages(
    resolved.project.slug,
    target,
    { limit: REWIND_SCAN_LIMIT },
  )
  const points: ProjectRewindPoint[] = []
  let anyCode = false
  for (const msg of page.messages) {
    if (msg.author.kind !== 'human') continue
    const matched = byMsgId.get(msg.id)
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
    projectSlug: resolved.project.slug,
    target,
    supported: true,
    ...(herdrInfo.agent ? { agent: herdrInfo.agent } : {}),
    terminalAddress: resolved.terminalAddress,
    canRestoreConversation: herdrInfo.canRestoreConversation,
    canRestoreCode: anyCode,
    hasThreads,
    points,
  }
}

export async function previewProjectRewind(
  ctx: ProjectTurnContext,
  slug: string,
  target: 'channel' | string,
  projectMessageId: string,
): Promise<HerdrRewindPreview> {
  const info = await listProjectRewindPoints(ctx, slug, target)
  const fail = (error: string): HerdrRewindPreview => ({
    available: false,
    filesChanged: 0,
    insertions: 0,
    deletions: 0,
    files: [],
    error,
  })
  if (!info.supported || !info.terminalAddress) {
    return fail(info.reason ?? 'Rewind is unavailable for this session.')
  }
  const matched = info.points.find(
    (pt) => pt.projectMessageId === projectMessageId,
  )
  if (!matched) {
    return fail(
      'This message is no longer present in the active session (after a handoff or compaction).',
    )
  }
  return await ctx.herdr.rewindService!.previewRewind(
    info.terminalAddress,
    matched.sessionMessageId,
  )
}

export async function executeProjectRewind(
  ctx: ProjectTurnContext,
  slug: string,
  target: 'channel' | string,
  projectMessageId: string,
  mode: HerdrRewindMode = 'conversation',
): Promise<ProjectRewindResult> {
  const t = getMainTranslator()
  const resolved = await ctx.resolveTarget(slug, target)
  const { project, wakeTarget, sessionThreadId } = resolved

  const inFlight = ctx.wakeScheduler.getInFlightWake(project.slug, wakeTarget)
  const termState = resolved.terminal?.status?.state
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

  const info = await listProjectRewindPoints(ctx, project.slug, target)
  if (!info.supported || !info.terminalAddress || !ctx.herdr.rewindService) {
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

  const storedMsg = await ctx.channelStore.getMessageById(
    project.slug,
    projectMessageId,
  )
  if (storedMsg?.author.kind !== 'human') {
    throw new BridgeRpcError(
      'invalid_request',
      `Human message "${projectMessageId}" not found in "${target}".`,
    )
  }

  ctx.blockedWakeRecovery.cancelTarget(project.slug, wakeTarget)
  ctx.routineCoordinator.cancelTargetWaiters(
    project.slug,
    wakeTarget,
    'Session rewound by user.',
  )
  await disarmProjectTurnStateLocked({
    agentDir: ctx.store.root.agentDir,
    projectSlug: project.slug,
    sessionThreadId,
    reason: 'rewind',
    now: ctx.now,
  })
  if (mode !== 'code') {
    await ctx.wakeScheduler.resetSession(project.slug, wakeTarget, {
      clearPending: true,
    })
  }

  const rewound = await ctx.herdr.rewindService.executeRewind({
    terminal: info.terminalAddress,
    messageId: matched.sessionMessageId,
    mode,
  })
  if (!rewound.ok) {
    return { ok: false, code: rewound.code, message: rewound.message }
  }

  let removedCount = 0
  if (mode !== 'code') {
    const truncated = await ctx.channelStore.truncateBeforeMessage(
      project.slug,
      target,
      projectMessageId,
    )
    removedCount = truncated.removedCount
    ctx.presence.resetRecordedMessages(project.slug)
    await ctx.wakeScheduler.resetSession(project.slug, wakeTarget, {
      clearPending: true,
    })
    const tailStart = Math.max(
      0,
      truncated.remainingMessages.length - REWIND_REPLACE_PAGE_LIMIT,
    )
    const projectedTail = await projectHostProjectMessages(
      truncated.remainingMessages.slice(tailStart),
      () => ctx.store.listProposals(project.slug),
    )
    ctx.emit({
      type: 'project_messages_replaced',
      projectSlug: project.slug,
      target,
      messages: projectedTail,
      hasMore: tailStart > 0,
    })
  }

  return {
    ok: true,
    projectSlug: project.slug,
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
