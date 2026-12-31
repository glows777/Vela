/**
 * Pure Projects v3 DTO projections: host-canonical `ProjectMessage.displaySegments`,
 * chronological proposal anchoring, subscription summaries, watcher summaries,
 * and channel notifications.
 */

import { projectMarkdownDisplaySegments } from '../../shared/display-projection/projector.ts'
import type {
  CanonicalProjectInline,
  CanonicalProjectProposalStatus,
  CanonicalProjectThreadProposalItemStatus,
} from '../../shared/display-projection/types.ts'
import type {
  ProjectMessage,
  ProjectNotificationEvent,
  ProjectRecord,
  ProjectSubscriptionSummary,
  ProjectThreadProposal,
  ProjectThreadProposalItem,
} from '../../shared/projects.ts'
import type { ProjectChannelStore } from './channel-store.ts'
import { SAFE_CHANNEL_ID_RE } from './channel-store-schemas.ts'
import type {
  ProjectSubscriptionRecord,
  ProjectWatcherEvent,
} from './event-watcher.ts'

export type ProjectMessageAppendedEvent = {
  type: 'project_message_appended'
  projectSlug: string
  target: string
  message: ProjectMessage
}

export type ProjectChannelNotificationInput = {
  kind: ProjectNotificationEvent['kind']
  body: string
  threadId?: string
  threadTitle?: string
  terminalAddress?: string
  routineId?: string
  routineName?: string
  engine?: ProjectRecord['engineDefaults']['coordinator']['engine']
  observedAt: number
}

function toCanonicalProposalStatus(
  proposal: ProjectThreadProposal,
): CanonicalProjectProposalStatus {
  if (proposal.status === 'dismissed') return 'dismissed'
  const hasActionable = proposal.items.some(
    (item) => item.status === 'pending' || item.status === 'failed',
  )
  const hasStarted = proposal.items.some((item) => item.status === 'started')
  if (hasActionable) {
    const hasSettled = proposal.items.some(
      (item) => item.status === 'started' || item.status === 'dismissed',
    )
    return hasSettled ? 'partial' : 'pending'
  }
  return hasStarted ? 'started' : 'dismissed'
}

function toCanonicalProposalItemStatus(
  status: ProjectThreadProposalItem['status'],
): CanonicalProjectThreadProposalItemStatus {
  if (status === 'started') return 'started'
  if (status === 'dismissed') return 'dismissed'
  return 'pending'
}

function toCanonicalProposalInline(
  proposal: ProjectThreadProposal,
): Extract<CanonicalProjectInline, { kind: 'propose_threads_card' }> {
  return {
    kind: 'propose_threads_card',
    proposalId: proposal.id,
    projectSlug: proposal.projectSlug,
    ...(proposal.summary ? { title: proposal.summary } : {}),
    status: toCanonicalProposalStatus(proposal),
    items: proposal.items.map((item) => ({
      itemId: item.id,
      title: item.title,
      ...(item.description ? { description: item.description } : {}),
      prompt: item.prompt ?? '',
      ...(item.engine?.engine ? { engine: item.engine.engine } : {}),
      ...(item.repoId ? { repoId: item.repoId } : {}),
      ...(item.branchName ? { branch: item.branchName } : {}),
      status: toCanonicalProposalItemStatus(item.status),
      ...(item.threadId ? { threadId: item.threadId } : {}),
    })),
  }
}

export function projectHostProjectMessage(
  message: ProjectMessage,
  proposalsById?: ReadonlyMap<string, ProjectThreadProposal>,
): ProjectMessage {
  if (message.author.kind === 'human' || message.author.kind === 'system') {
    return message
  }
  const proposal = message.proposalId
    ? proposalsById?.get(message.proposalId)
    : undefined
  const { displaySegments } = projectMarkdownDisplaySegments(message.content, {
    baseId: `proj-msg:${message.id}`,
    streaming: false,
    ...(proposal
      ? { projectCards: [toCanonicalProposalInline(proposal)] }
      : {}),
  })
  return { ...message, displaySegments }
}

export async function projectHostProjectMessages(
  messages: readonly ProjectMessage[],
  loadProposals: () => Promise<readonly ProjectThreadProposal[]>,
): Promise<ProjectMessage[]> {
  const proposalsById = messages.some((m) => m.proposalId !== undefined)
    ? new Map((await loadProposals()).map((p) => [p.id, p]))
    : undefined
  return messages.map((m) => projectHostProjectMessage(m, proposalsById))
}

export async function appendProposalAnchorMessage(
  channelStore: ProjectChannelStore,
  emit: (event: ProjectMessageAppendedEvent) => void,
  projectSlug: string,
  proposal: ProjectThreadProposal,
  onError?: (cause: unknown) => void,
): Promise<ProjectMessage | null> {
  try {
    const safeThreadId =
      proposal.createdByThreadId &&
      SAFE_CHANNEL_ID_RE.test(proposal.createdByThreadId)
        ? proposal.createdByThreadId
        : undefined
    const stored = await channelStore.appendMessage(projectSlug, {
      target: 'channel',
      author: {
        kind: 'coordinator',
        ...(safeThreadId ? { threadId: safeThreadId } : {}),
      },
      content: '',
      proposalId: proposal.id,
    })
    const projected = projectHostProjectMessage(
      stored,
      new Map([[proposal.id, proposal]]),
    )
    emit({
      type: 'project_message_appended',
      projectSlug,
      target: 'channel',
      message: projected,
    })
    return projected
  } catch (cause) {
    onError?.(cause)
    return null
  }
}

export function wrapProjectMessageEmitter<
  E extends { type: string; message?: ProjectMessage },
>(emit: (event: E) => void): (event: E) => void {
  return (event) => {
    if (
      event.type !== 'project_message_appended' ||
      !event.message ||
      event.message.displaySegments !== undefined
    ) {
      emit(event)
      return
    }
    emit({ ...event, message: projectHostProjectMessage(event.message) })
  }
}

export function toQuotedSnapshot(
  msg: ProjectMessage,
): ProjectMessage['quotedMessage'] {
  return {
    id: msg.id,
    authorKind: msg.author.kind,
    content: msg.content,
    timestamp: msg.timestamp,
  }
}

export function toProjectSubscriptionSummary(
  sub: ProjectSubscriptionRecord,
): ProjectSubscriptionSummary {
  if (sub.kind === 'pr') {
    return {
      id: sub.id,
      kind: 'pr',
      projectSlug: sub.projectSlug,
      threadId: sub.threadId,
      repo: sub.repo,
      prNumber: sub.prNumber,
      events: [...sub.events],
      intervalSec: sub.intervalSec,
      createdAt: sub.createdAt,
      lastPolledAt: sub.lastPolledAt,
      state: sub.snapshot.state,
      merged: sub.snapshot.merged,
      title: sub.snapshot.title,
      ciStatus: sub.snapshot.ciStatus,
      reviewState: sub.snapshot.reviewState,
    }
  }
  return {
    id: sub.id,
    kind: 'url',
    projectSlug: sub.projectSlug,
    threadId: sub.threadId,
    url: sub.url,
    intervalSec: sub.intervalSec,
    ...(sub.matchHint ? { matchHint: sub.matchHint } : {}),
    createdAt: sub.createdAt,
    lastPolledAt: sub.lastPolledAt,
    lastStatus: sub.lastStatus,
    lastHash: sub.lastHash,
  }
}

export function formatWatcherEventSummary(event: ProjectWatcherEvent): {
  summary: string
  details: Record<string, unknown>
} {
  if (event.kind === 'pr_activity') {
    const changes = event.changes.map((c) => `${c.kind}: ${c.summary}`)
    return {
      summary: `PR ${event.repo}#${event.prNumber} updated — ${changes.join('; ')}`,
      details: {
        subscription_id: event.subscriptionId,
        repo: event.repo,
        pr_number: event.prNumber,
        state: event.snapshot.state,
        merged: event.snapshot.merged,
        ci_status: event.snapshot.ciStatus,
        review_state: event.snapshot.reviewState,
        changes: event.changes,
      },
    }
  }
  return {
    summary: `Watched URL changed (${event.previousStatus} -> ${event.status}): ${event.url}${event.matchHint ? ` [hint: ${event.matchHint}]` : ''}`,
    details: {
      watch_id: event.subscriptionId,
      url: event.url,
      previous_status: event.previousStatus,
      status: event.status,
      previous_hash: event.previousHash,
      hash: event.hash,
      ...(event.etag ? { etag: event.etag } : {}),
      ...(event.matchHint ? { match_hint: event.matchHint } : {}),
    },
  }
}

export function buildProjectChannelNotification(
  project: ProjectRecord,
  idGenerator: () => string,
  input: ProjectChannelNotificationInput,
): ProjectNotificationEvent {
  return {
    id: `pnot_${idGenerator()}`,
    projectSlug: project.slug,
    projectId: project.id,
    projectName: project.name,
    kind: input.kind,
    title: project.name,
    body: input.body,
    count: 1,
    waitingCount: input.kind === 'waiting_human' ? 1 : 0,
    completedCount: input.kind === 'completed' ? 1 : 0,
    failedCount: input.kind === 'failed' ? 1 : 0,
    items: [
      {
        ...(input.threadId ? { threadId: input.threadId } : {}),
        ...(input.threadTitle ? { threadTitle: input.threadTitle } : {}),
        ...(input.terminalAddress
          ? { terminalAddress: input.terminalAddress }
          : {}),
        ...(input.routineId ? { routineId: input.routineId } : {}),
        ...(input.routineName ? { routineName: input.routineName } : {}),
        engine: input.engine ?? project.engineDefaults.coordinator.engine,
        kind: input.kind,
        summary: input.body,
        observedAt: input.observedAt,
      },
    ],
    createdAt: input.observedAt,
  }
}
