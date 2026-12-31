/**
 * Pure, Electron-free remote `projects` RPC response rewriter and Bridge WS ->
 * Desktop IPC `ProjectsBridgeEvent` normalizer (`bridge:<hostId>:<remoteAddr>`).
 */

import type { HerdrTerminal } from '../../shared/herdr.ts'
import type {
  P2PDeliveryReceipt,
  P2PGrant,
  ProjectMainSessionRecord,
  ProjectNotificationEvent,
  ProjectRecord,
  ProjectRoutineRunRecord,
  ProjectThreadRef,
} from '../../shared/projects.ts'
import type { ProjectsBridgeEvent } from '../../shared/projects-bridge.ts'
import type { ProjectBridgeEvent } from '../../shared/protocol/projects-wire-results.ts'
import type { ProjectResponseRewriteKind } from '../../shared/protocol/routing.ts'
import type { RemoteHostId } from '../../shared/remote-hosts.ts'
import { isRecord } from '../herdr/model.ts'
import {
  prefixRemoteTerminalAddress,
  rewriteRemoteHerdrTerminal,
} from './snapshot-overlay.ts'

function rewritePreviousMainSession(
  record: ProjectMainSessionRecord,
  hostId: RemoteHostId,
): ProjectMainSessionRecord {
  return {
    ...record,
    terminalAddress: prefixRemoteTerminalAddress(
      hostId,
      record.terminalAddress,
    ),
  }
}

function rewriteRemoteProjectRecord(
  project: ProjectRecord,
  hostId: RemoteHostId,
  hostName?: string,
): ProjectRecord {
  return {
    ...project,
    hostId,
    ...(hostName !== undefined ? { hostName } : {}),
    mainTerminalAddress: project.mainTerminalAddress
      ? prefixRemoteTerminalAddress(hostId, project.mainTerminalAddress)
      : null,
    ...(project.previousMainSessions
      ? {
          previousMainSessions: project.previousMainSessions.map((entry) =>
            rewritePreviousMainSession(entry, hostId),
          ),
        }
      : {}),
  }
}

function rewriteRemoteProjectThread(
  thread: ProjectThreadRef,
  hostId: RemoteHostId,
): ProjectThreadRef {
  return {
    ...thread,
    terminalAddress: thread.terminalAddress
      ? prefixRemoteTerminalAddress(hostId, thread.terminalAddress)
      : thread.terminalAddress,
  }
}

function rewriteThreadArray(raw: unknown[], hostId: RemoteHostId): unknown[] {
  return raw.map((item) =>
    isRecord(item)
      ? rewriteRemoteProjectThread(item as unknown as ProjectThreadRef, hostId)
      : item,
  )
}

function rewriteRoutineRunRecord(
  record: ProjectRoutineRunRecord,
  hostId: RemoteHostId,
): ProjectRoutineRunRecord {
  if (!record.terminalAddress) return record
  return {
    ...record,
    terminalAddress: prefixRemoteTerminalAddress(
      hostId,
      record.terminalAddress,
    ),
  }
}

function rewriteRoutineRunArray(
  raw: unknown[],
  hostId: RemoteHostId,
): unknown[] {
  return raw.map((item) =>
    isRecord(item) && typeof item.terminalAddress === 'string'
      ? rewriteRoutineRunRecord(
          item as unknown as ProjectRoutineRunRecord,
          hostId,
        )
      : item,
  )
}

function rewriteNotificationEvent(
  notification: ProjectNotificationEvent,
  hostId: RemoteHostId,
): ProjectNotificationEvent {
  return {
    ...notification,
    items: notification.items.map((item) =>
      item.terminalAddress
        ? {
            ...item,
            terminalAddress: prefixRemoteTerminalAddress(
              hostId,
              item.terminalAddress,
            ),
          }
        : item,
    ),
  }
}

function rewriteP2PReceipt(
  receipt: P2PDeliveryReceipt,
  hostId: RemoteHostId,
): P2PDeliveryReceipt {
  if (!receipt.targetMainTerminalAddress) return receipt
  return {
    ...receipt,
    targetMainTerminalAddress: prefixRemoteTerminalAddress(
      hostId,
      receipt.targetMainTerminalAddress,
    ),
  }
}

function rewriteLaunchLike(
  value: unknown,
  hostId: RemoteHostId,
  hostName?: string,
): unknown {
  if (!isRecord(value)) return value
  return {
    ...value,
    ...(isRecord(value.project)
      ? {
          project: rewriteRemoteProjectRecord(
            value.project as unknown as ProjectRecord,
            hostId,
            hostName,
          ),
        }
      : {}),
    ...(isRecord(value.thread)
      ? {
          thread: rewriteRemoteProjectThread(
            value.thread as unknown as ProjectThreadRef,
            hostId,
          ),
        }
      : {}),
    ...(isRecord(value.terminal) && typeof value.terminal.address === 'string'
      ? {
          terminal: rewriteRemoteHerdrTerminal(
            value.terminal as unknown as HerdrTerminal,
            hostId,
          ),
        }
      : {}),
  }
}

/**
 * Applies a declarative `ProjectResponseRewriteKind` from `projectsRpcContract`
 * to a remote `scope: 'projects'` RPC response payload.
 */
export function applyProjectResponseRewrite(
  kind: ProjectResponseRewriteKind,
  data: unknown,
  hostId: RemoteHostId,
  hostName?: string,
): unknown {
  if (kind === 'none' || data === null || data === undefined) return data
  switch (kind) {
    case 'project-list':
      return Array.isArray(data)
        ? data.map((entry) =>
            isRecord(entry)
              ? rewriteRemoteProjectRecord(
                  entry as unknown as ProjectRecord,
                  hostId,
                  hostName,
                )
              : entry,
          )
        : data
    case 'project':
      return isRecord(data)
        ? rewriteRemoteProjectRecord(
            data as unknown as ProjectRecord,
            hostId,
            hostName,
          )
        : data
    case 'project-info': {
      if (!isRecord(data)) return data
      const project = isRecord(data.project)
        ? rewriteRemoteProjectRecord(
            data.project as unknown as ProjectRecord,
            hostId,
            hostName,
          )
        : undefined
      return {
        ...data,
        ...(project ? { project } : {}),
        ...(Array.isArray(data.threads)
          ? { threads: rewriteThreadArray(data.threads, hostId) }
          : {}),
      }
    }
    case 'launch-like':
      return rewriteLaunchLike(data, hostId, hostName)
    case 'handoff': {
      if (!isRecord(data)) return data
      const next: Record<string, unknown> = { ...data }
      if (isRecord(data.project)) {
        next.project = rewriteRemoteProjectRecord(
          data.project as unknown as ProjectRecord,
          hostId,
          hostName,
        )
      }
      if (isRecord(data.launched)) {
        next.launched = rewriteLaunchLike(data.launched, hostId, hostName)
      }
      if (
        isRecord(data.previousMain) &&
        typeof data.previousMain.terminalAddress === 'string'
      ) {
        next.previousMain = rewritePreviousMainSession(
          data.previousMain as unknown as ProjectMainSessionRecord,
          hostId,
        )
      }
      return next
    }
    case 'threads':
      if (Array.isArray(data)) return rewriteThreadArray(data, hostId)
      if (isRecord(data) && Array.isArray(data.threads)) {
        return { ...data, threads: rewriteThreadArray(data.threads, hostId) }
      }
      return data
    case 'start-proposed':
      if (!isRecord(data)) return data
      return {
        ...data,
        ...(isRecord(data.launched)
          ? { launched: rewriteLaunchLike(data.launched, hostId, hostName) }
          : {}),
      }
    case 'start-all-proposed':
      if (!isRecord(data)) return data
      return {
        ...data,
        ...(Array.isArray(data.started)
          ? {
              started: data.started.map((item) =>
                rewriteLaunchLike(item, hostId, hostName),
              ),
            }
          : {}),
      }
    case 'thread-read':
      if (!isRecord(data)) return data
      return {
        ...data,
        ...(isRecord(data.thread)
          ? {
              thread: rewriteRemoteProjectThread(
                data.thread as unknown as ProjectThreadRef,
                hostId,
              ),
            }
          : {}),
        ...(isRecord(data.terminal) && typeof data.terminal.address === 'string'
          ? {
              terminal: {
                ...data.terminal,
                address: prefixRemoteTerminalAddress(
                  hostId,
                  data.terminal.address,
                ),
              },
            }
          : {}),
      }
    case 'terminal-address-field':
      if (!isRecord(data) || typeof data.terminalAddress !== 'string') {
        return data
      }
      return {
        ...data,
        terminalAddress: prefixRemoteTerminalAddress(
          hostId,
          data.terminalAddress,
        ),
      }
    case 'rewind-message': {
      if (!isRecord(data) || data.ok !== true) return data
      const next: Record<string, unknown> = { ...data }
      if (typeof data.terminalAddress === 'string') {
        next.terminalAddress = prefixRemoteTerminalAddress(
          hostId,
          data.terminalAddress,
        )
      }
      if (typeof data.replacedTerminal === 'string') {
        next.replacedTerminal = prefixRemoteTerminalAddress(
          hostId,
          data.replacedTerminal,
        )
      }
      return next
    }
    case 'thread':
      return isRecord(data)
        ? rewriteRemoteProjectThread(
            data as unknown as ProjectThreadRef,
            hostId,
          )
        : data
    case 'cleanup-worktree':
      if (!isRecord(data) || !isRecord(data.thread)) return data
      return {
        ...data,
        thread: rewriteRemoteProjectThread(
          data.thread as unknown as ProjectThreadRef,
          hostId,
        ),
      }
    case 'project-approval':
      if (!isRecord(data)) return data
      return {
        ...data,
        ...(typeof data.terminalAddress === 'string'
          ? {
              terminalAddress: prefixRemoteTerminalAddress(
                hostId,
                data.terminalAddress,
              ),
            }
          : {}),
        ...(isRecord(data.snapshot) && typeof data.snapshot.address === 'string'
          ? {
              snapshot: {
                ...data.snapshot,
                address: prefixRemoteTerminalAddress(
                  hostId,
                  data.snapshot.address,
                ),
              },
            }
          : {}),
      }
    case 'wake-thread':
      if (!isRecord(data) || data.woken !== true) return data
      return rewriteLaunchLike(data, hostId, hostName)
    case 'routine-runs':
      if (Array.isArray(data)) {
        return rewriteRoutineRunArray(data, hostId)
      }
      if (isRecord(data)) {
        if (Array.isArray(data.recentRuns)) {
          return {
            ...data,
            recentRuns: rewriteRoutineRunArray(data.recentRuns, hostId),
          }
        }
        if (typeof data.terminalAddress === 'string') {
          return rewriteRoutineRunRecord(
            data as unknown as ProjectRoutineRunRecord,
            hostId,
          )
        }
      }
      return data
    case 'p2p-receipt':
      if (!isRecord(data)) return data
      if (typeof data.targetMainTerminalAddress === 'string') {
        return rewriteP2PReceipt(data as unknown as P2PDeliveryReceipt, hostId)
      }
      if (
        isRecord(data.delivery) &&
        typeof data.delivery.targetMainTerminalAddress === 'string'
      ) {
        return {
          ...data,
          delivery: rewriteP2PReceipt(
            data.delivery as unknown as P2PDeliveryReceipt,
            hostId,
          ),
        }
      }
      return data
    default: {
      const _exhaustive: never = kind
      return _exhaustive
    }
  }
}

/**
 * Normalizes every remote Bridge WS `event: 'project'` payload into the
 * canonical Desktop IPC `ProjectsBridgeEvent` schema tagged with `hostId` and
 * `bridge:<hostId>:` terminal addresses.
 */
export function normalizeRemoteProjectBridgeEvent(
  event: ProjectBridgeEvent,
  hostId: RemoteHostId,
  hostName?: string,
): ProjectsBridgeEvent {
  switch (event.type) {
    case 'project_created':
      return {
        type: 'project_created',
        project: rewriteRemoteProjectRecord(
          event.project as unknown as ProjectRecord,
          hostId,
          hostName,
        ),
        hostId,
      }
    case 'project_updated':
      return {
        type: 'project_updated',
        project: rewriteRemoteProjectRecord(
          event.project as unknown as ProjectRecord,
          hostId,
          hostName,
        ),
        hostId,
      }
    case 'project_deleted':
      return { type: 'project_deleted', slug: event.slug, hostId }
    case 'main_launched':
      return {
        type: 'main_launched',
        projectSlug: event.projectSlug,
        threadId: event.threadId,
        terminalAddress: prefixRemoteTerminalAddress(
          hostId,
          event.terminalAddress,
        ),
        hostId,
      }
    case 'main_handed_off':
      return {
        type: 'main_handed_off',
        projectSlug: event.projectSlug,
        previousTerminalAddress: event.previousMain?.terminalAddress
          ? prefixRemoteTerminalAddress(
              hostId,
              event.previousMain.terminalAddress,
            )
          : null,
        terminalAddress: prefixRemoteTerminalAddress(
          hostId,
          event.terminalAddress,
        ),
        threadId: event.threadId,
        hostId,
      }
    case 'thread_launched':
      return {
        type: 'thread_launched',
        projectSlug: event.projectSlug,
        thread: rewriteRemoteProjectThread(event.thread, hostId),
        hostId,
      }
    case 'thread_adopted':
      return {
        type: 'thread_adopted',
        projectSlug: event.projectSlug,
        thread: rewriteRemoteProjectThread(event.thread, hostId),
        hostId,
      }
    case 'thread_resolved':
      return {
        type: 'thread_resolved',
        projectSlug: event.projectSlug,
        thread: rewriteRemoteProjectThread(event.thread, hostId),
        hostId,
      }
    case 'thread_reopened':
      return {
        type: 'thread_reopened',
        projectSlug: event.projectSlug,
        thread: rewriteRemoteProjectThread(event.thread, hostId),
        hostId,
      }
    case 'thread_worktree_cleaned':
      return {
        type: 'thread_worktree_cleaned',
        projectSlug: event.projectSlug,
        thread: rewriteRemoteProjectThread(event.thread, hostId),
        hostId,
      }
    case 'thread_slept':
      return {
        type: 'thread_slept',
        projectSlug: event.projectSlug,
        threadId: event.threadId,
        terminalAddress: prefixRemoteTerminalAddress(
          hostId,
          event.terminalAddress,
        ),
        mode: event.mode,
        hostId,
      }
    case 'thread_woken':
      return {
        type: 'thread_woken',
        projectSlug: event.projectSlug,
        ...(event.thread
          ? {
              threadId: event.thread.id,
              terminalAddress: prefixRemoteTerminalAddress(
                hostId,
                event.thread.terminalAddress,
              ),
            }
          : {}),
        mode: event.mode,
        hostId,
      }
    case 'thread_todo_updated':
      return {
        type: 'thread_todo_updated',
        projectSlug: event.projectSlug,
        threadId: event.threadId,
        terminalAddress: prefixRemoteTerminalAddress(
          hostId,
          event.terminalAddress,
        ),
        todo: event.todo,
        hostId,
      }
    case 'proposal_created':
      return { type: 'proposal_created', proposal: event.proposal, hostId }
    case 'proposal_updated':
      return { type: 'proposal_updated', proposal: event.proposal, hostId }
    case 'approval_resolved':
      return {
        type: 'approval_resolved',
        projectSlug: event.projectSlug,
        threadId: event.threadId,
        resolvedVersion: event.resolvedVersion,
        promptFingerprint: event.promptFingerprint,
        hostId,
      }
    case 'p2p_approval_requested':
      return {
        type: 'p2p_approval_requested',
        request: event.request,
        hostId,
      }
    case 'p2p_approval_resolved': {
      const normalizedGrant: P2PGrant | undefined =
        event.grant && event.grant.projects.length === 2
          ? {
              key: event.grant.key,
              projects: [event.grant.projects[0]!, event.grant.projects[1]!],
              grantedAt: event.grant.grantedAt,
              grantedBy: 'user',
            }
          : undefined
      return {
        type: 'p2p_approval_resolved',
        request: event.request,
        ...(normalizedGrant ? { grant: normalizedGrant } : {}),
        hostId,
      }
    }
    case 'p2p_message_delivered':
      return {
        type: 'p2p_message_delivered',
        receipt: rewriteP2PReceipt(event.receipt, hostId),
        hostId,
      }
    case 'p2p_grants_revoked':
      return {
        type: 'p2p_grants_revoked',
        projectSlug: event.projectSlug,
        removedGrants: event.removedGrants,
        hostId,
      }
    case 'routine_run':
      return {
        type: 'routine_run',
        record: rewriteRoutineRunRecord(event.record, hostId),
        hostId,
      }
    case 'project_notification':
      return {
        type: 'project_notification',
        notification: rewriteNotificationEvent(event.notification, hostId),
        hostId,
      }
    case 'project_message_appended':
      return {
        type: 'project_message_appended',
        projectSlug: event.projectSlug,
        target: event.target,
        message: event.message,
        hostId,
      }
    case 'project_messages_replaced':
      return {
        type: 'project_messages_replaced',
        projectSlug: event.projectSlug,
        target: event.target,
        messages: event.messages,
        hasMore: event.hasMore,
        hostId,
      }
    case 'project_queue_changed':
      return {
        type: 'project_queue_changed',
        projectSlug: event.projectSlug,
        target: event.target,
        queue: event.queue,
        hostId,
      }
    case 'project_subscriptions_changed':
      return {
        type: 'project_subscriptions_changed',
        projectSlug: event.projectSlug,
        subscriptions: event.subscriptions,
        hostId,
      }
    case 'project_turn_state_changed':
      return {
        type: 'project_turn_state_changed',
        projectSlug: event.projectSlug,
        target: event.target,
        status: event.status,
        hostId,
      }
    case 'project_reconciled':
      return {
        type: 'reconciled',
        projectSlugs: [event.projectSlug],
        changedProjectSlugs: [event.projectSlug],
        hostId,
      }
    default: {
      const _exhaustive: never = event
      return _exhaustive
    }
  }
}
