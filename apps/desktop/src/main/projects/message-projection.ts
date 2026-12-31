/**
 * Host-canonical `ProjectMessage.displaySegments` projection and chronological
 * thread-proposal anchoring for Projects v3 (`channel/messages.jsonl`).
 *
 * Extracted from `v3-harness-extensions.ts` to keep every module cleanly < 800L.
 */

import { projectMarkdownDisplaySegments } from '../../shared/display-projection/projector.ts'
import type {
  CanonicalProjectInline,
  CanonicalProjectProposalStatus,
  CanonicalProjectThreadProposalItemStatus,
} from '../../shared/display-projection/types.ts'
import type {
  ProjectMessage,
  ProjectThreadProposal,
  ProjectThreadProposalItem,
} from '../../shared/projects.ts'
import type { ProjectChannelStore } from './channel-store.ts'
import { SAFE_CHANNEL_ID_RE } from './channel-store-schemas.ts'
import type { ProjectRuntimeEvent } from './runtime-helpers.ts'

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

/**
 * Projects host-canonical `displaySegments` onto non-human, non-system
 * `ProjectMessage`s at read/emit time (never persisted into `messages.jsonl`).
 * When `message.proposalId` is set and present in `proposalsById`, attaches the
 * live hydrated `propose_threads_card` inline segment from `proposals.json`.
 */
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
  const projectCards = proposal
    ? [toCanonicalProposalInline(proposal)]
    : undefined
  const { displaySegments } = projectMarkdownDisplaySegments(message.content, {
    baseId: `proj-msg:${message.id}`,
    streaming: false,
    ...(projectCards ? { projectCards } : {}),
  })
  return { ...message, displaySegments }
}

/** Projects a page of channel/thread messages, hydrating `proposalId` anchors lazily from `listProposals`. */
export async function projectHostProjectMessages(
  messages: readonly ProjectMessage[],
  loadProposals: () => Promise<readonly ProjectThreadProposal[]>,
): Promise<ProjectMessage[]> {
  const proposalsById = messages.some((m) => m.proposalId !== undefined)
    ? new Map((await loadProposals()).map((p) => [p.id, p]))
    : undefined
  return messages.map((m) => projectHostProjectMessage(m, proposalsById))
}

/**
 * Appends a compact chronological `proposalId`-anchored Coordinator message to
 * `channel/messages.jsonl` and emits `project_message_appended` with live
 * host-projected `propose_threads_card` `displaySegments`.
 */
export async function appendProposalAnchorMessage(
  channelStore: ProjectChannelStore,
  emit: (event: ProjectRuntimeEvent) => void,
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

/** Wraps a `ProjectRuntimeEvent` emitter so live `project_message_appended` events carry host-projected `displaySegments`. */
export function wrapProjectMessageEmitter(
  emit: (event: ProjectRuntimeEvent) => void,
): (event: ProjectRuntimeEvent) => void {
  return (event) => {
    if (
      event.type !== 'project_message_appended' ||
      event.message.displaySegments !== undefined
    ) {
      emit(event)
      return
    }
    emit({
      ...event,
      message: projectHostProjectMessage(event.message),
    })
  }
}
