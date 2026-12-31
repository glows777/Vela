/**
 * Client RPC actions and queue state projection helpers for Projects v3
 * turn cancellation (`stopTurn`), mid-turn `Steer`, visible Queue Dock
 * (`promoteQueuedMessage` / `cancelQueuedMessage`), and human message `Rewind`.
 */

import type {
  HerdrRewindMode,
  HerdrRewindPreview,
  HerdrTerminalQueueState,
} from '../../shared/herdr.ts'
import type {
  ProjectCancelQueuedResult,
  ProjectMessageDeliveryMode,
  ProjectPromoteQueuedResult,
  ProjectRewindInfo,
  ProjectRewindResult,
  ProjectStopTurnResult,
  ProjectTargetQueueState,
} from '../../shared/projects.ts'
import type { ProjectsBridge } from '../../shared/projects-bridge.ts'
import type { ProjectKey } from '../../shared/remote-hosts.ts'
import { splitProjectKey } from './project-key-helpers.ts'

/**
 * Default delivery mode when pressing Enter while a Project turn is running.
 * Matches regular Herdr UX: Enter queues into the visible Queue Dock;
 * `Cmd/Ctrl+Enter` or the Steer button injects mid-turn immediately.
 */
export const PROJECT_RUNNING_ENTER_DELIVERY_MODE: ProjectMessageDeliveryMode =
  'queue'

function requireProjectsBridge(): ProjectsBridge {
  const bridge =
    typeof window !== 'undefined' ? window.vela?.projects : undefined
  if (!bridge) {
    throw new Error('Projects runtime bridge is unavailable.')
  }
  return bridge
}

export function toHerdrTerminalQueueState(
  queue: ProjectTargetQueueState | null | undefined,
): HerdrTerminalQueueState | undefined {
  if (!queue || queue.items.length === 0) return undefined
  return {
    items: queue.items.map((item) => ({
      id: item.id,
      text: item.content,
      createdAt: item.createdAt,
      attachments: item.attachments,
    })),
    paused: queue.paused,
    ...(queue.pausedReason ? { pausedReason: queue.pausedReason } : {}),
    ...(queue.lastError ? { lastError: queue.lastError } : {}),
  }
}

export async function stopProjectTurnV3(
  projectKey: ProjectKey,
  target: 'channel' | string = 'channel',
): Promise<ProjectStopTurnResult> {
  const bridge = requireProjectsBridge()
  if (typeof bridge.stopTurn !== 'function') {
    throw new Error('Projects turn cancellation is unavailable.')
  }
  const { hostId, projectSlug } = splitProjectKey(projectKey)
  return await bridge.stopTurn({
    projectSlug,
    target,
    ...(hostId ? { hostId } : {}),
  })
}

export async function promoteQueuedProjectMessageV3(
  projectKey: ProjectKey,
  target: 'channel' | string = 'channel',
  itemId?: string,
): Promise<ProjectPromoteQueuedResult> {
  const bridge = requireProjectsBridge()
  if (typeof bridge.promoteQueuedMessage !== 'function') {
    throw new Error('Projects queue controls are unavailable.')
  }
  const { hostId, projectSlug } = splitProjectKey(projectKey)
  return await bridge.promoteQueuedMessage({
    projectSlug,
    target,
    ...(itemId ? { itemId } : {}),
    ...(hostId ? { hostId } : {}),
  })
}

export async function cancelQueuedProjectMessageV3(
  projectKey: ProjectKey,
  target: 'channel' | string = 'channel',
  itemId?: string,
): Promise<ProjectCancelQueuedResult> {
  const bridge = requireProjectsBridge()
  if (typeof bridge.cancelQueuedMessage !== 'function') {
    throw new Error('Projects queue controls are unavailable.')
  }
  const { hostId, projectSlug } = splitProjectKey(projectKey)
  return await bridge.cancelQueuedMessage({
    projectSlug,
    target,
    ...(itemId ? { itemId } : {}),
    ...(hostId ? { hostId } : {}),
  })
}

export async function listProjectRewindPointsV3(
  projectKey: ProjectKey,
  target: 'channel' | string = 'channel',
): Promise<ProjectRewindInfo> {
  const bridge = requireProjectsBridge()
  if (typeof bridge.listRewindPoints !== 'function') {
    return {
      projectSlug: splitProjectKey(projectKey).projectSlug,
      target,
      supported: false,
      reason: 'rewind_unavailable',
      canRestoreConversation: false,
      canRestoreCode: false,
      hasThreads: false,
      points: [],
    }
  }
  const { hostId, projectSlug } = splitProjectKey(projectKey)
  return await bridge.listRewindPoints({
    projectSlug,
    target,
    ...(hostId ? { hostId } : {}),
  })
}

export async function previewProjectRewindV3(
  projectKey: ProjectKey,
  target: 'channel' | string,
  messageId: string,
): Promise<HerdrRewindPreview> {
  const bridge = requireProjectsBridge()
  if (typeof bridge.previewRewind !== 'function') {
    return {
      available: false,
      filesChanged: 0,
      insertions: 0,
      deletions: 0,
      files: [],
      error: 'Rewind preview is unavailable.',
    }
  }
  const { hostId, projectSlug } = splitProjectKey(projectKey)
  return await bridge.previewRewind({
    projectSlug,
    target,
    messageId,
    ...(hostId ? { hostId } : {}),
  })
}

export async function rewindProjectMessageV3(
  projectKey: ProjectKey,
  target: 'channel' | string,
  messageId: string,
  mode: HerdrRewindMode = 'conversation',
): Promise<ProjectRewindResult> {
  const bridge = requireProjectsBridge()
  if (typeof bridge.rewindMessage !== 'function') {
    return {
      ok: false,
      code: 'rewind_unavailable',
      message: 'Rewind is unavailable.',
    }
  }
  const { hostId, projectSlug } = splitProjectKey(projectKey)
  return await bridge.rewindMessage({
    projectSlug,
    target,
    messageId,
    mode,
    ...(hostId ? { hostId } : {}),
  })
}
