/**
 * Runtime event fan-out (snapshot/delta, transcript, live preview, and
 * secret-free project delta events), stale client subscription pruning, and
 * WebSocket heartbeat loop for the Host Bridge.
 */

import type { HerdrRuntime } from '../main/herdr/runtime.ts'
import { redactProjectRpcSecrets } from '../main/projects/router-domain.ts'
import type {
  ProjectRuntime,
  ProjectRuntimeEvent,
} from '../main/projects/runtime.ts'
import type { HerdrSnapshot } from '../shared/herdr.ts'
import { diffHerdrSnapshot } from '../shared/herdr-snapshot-delta.ts'
import type { ProjectBridgeEvent } from '../shared/protocol/projects-wire-results.ts'
import type { BridgeWebhookNotifier } from './notify-webhook.ts'
import { type ConnectedBridgeClient, sendTextSafe } from './server-ws.ts'

/**
 * Projects internal `ProjectRuntimeEvent` notifications into secret-free
 * wire `ProjectBridgeEvent` deltas for Mobile Bridge WS clients.
 * Strips raw process `env` maps (preventing `VELA_PROJECT_TOKEN` leaks) and
 * skips internal controller lifecycle / no-op reconcile ticks.
 */
function toProjectBridgeEvents(
  event: ProjectRuntimeEvent,
): ProjectBridgeEvent[] {
  switch (event.type) {
    case 'project_created':
      return [{ type: 'project_created', project: event.project }]
    case 'project_updated':
      return [{ type: 'project_updated', project: event.project }]
    case 'project_deleted':
      return [{ type: 'project_deleted', slug: event.slug }]
    case 'main_launched':
      return [
        {
          type: 'main_launched',
          projectSlug: event.result.project.slug,
          project: event.result.project,
          threadId: event.result.threadId,
          terminalAddress: event.result.terminal.address,
          engine: event.result.engine,
        },
      ]
    case 'main_handed_off':
      return [
        {
          type: 'main_handed_off',
          projectSlug: event.result.project.slug,
          project: event.result.project,
          threadId: event.result.launched.threadId,
          terminalAddress: event.result.launched.terminal.address,
          engine: event.result.launched.engine,
          previousMain: event.result.previousMain,
        },
      ]
    case 'thread_launched':
      return [
        {
          type: 'thread_launched',
          projectSlug: event.result.project.slug,
          thread: event.result.thread,
        },
      ]
    case 'thread_adopted':
      return [
        {
          type: 'thread_adopted',
          projectSlug: event.result.project.slug,
          thread: event.result.thread,
        },
      ]
    case 'thread_resolved':
      return [
        {
          type: 'thread_resolved',
          projectSlug: event.projectSlug,
          thread: event.thread,
        },
      ]
    case 'thread_reopened':
      return [
        {
          type: 'thread_reopened',
          projectSlug: event.projectSlug,
          thread: event.thread,
        },
      ]
    case 'thread_worktree_cleaned':
      return [
        {
          type: 'thread_worktree_cleaned',
          projectSlug: event.projectSlug,
          thread: event.thread,
        },
      ]
    case 'thread_slept':
      return [
        {
          type: 'thread_slept',
          projectSlug: event.result.projectSlug,
          threadId: event.result.threadId,
          terminalAddress: event.result.terminalAddress,
          sessionLabel: event.result.sessionLabel,
          mode: event.result.mode,
        },
      ]
    case 'thread_woken':
      return [
        {
          type: 'thread_woken',
          projectSlug: event.projectSlug,
          mode: event.result.mode,
          thread: event.result.thread,
        },
      ]
    case 'thread_todo_updated':
      return [
        {
          type: 'thread_todo_updated',
          projectSlug: event.projectSlug,
          threadId: event.threadId,
          terminalAddress: event.terminalAddress,
          todo: event.todo,
        },
      ]
    case 'proposal_created':
      return [{ type: 'proposal_created', proposal: event.proposal }]
    case 'proposal_updated':
      return [{ type: 'proposal_updated', proposal: event.proposal }]
    case 'approval_resolved':
      return [
        {
          type: 'approval_resolved',
          projectSlug: event.projectSlug,
          threadId: event.threadId,
          resolvedVersion: event.resolvedVersion,
          promptFingerprint: event.promptFingerprint,
        },
      ]
    case 'p2p_approval_requested':
      return [{ type: 'p2p_approval_requested', request: event.request }]
    case 'p2p_approval_resolved':
      return [
        {
          type: 'p2p_approval_resolved',
          request: event.request,
          ...(event.grant
            ? {
                grant: {
                  ...event.grant,
                  projects: [...event.grant.projects],
                },
              }
            : {}),
        },
      ]
    case 'p2p_message_delivered':
      return [{ type: 'p2p_message_delivered', receipt: event.receipt }]
    case 'p2p_grants_revoked':
      return [
        {
          type: 'p2p_grants_revoked',
          projectSlug: event.projectSlug,
          removedGrants: event.removedGrants,
        },
      ]
    case 'routine_run':
      return [{ type: 'routine_run', record: event.record }]
    case 'project_notification':
      return [
        { type: 'project_notification', notification: event.notification },
      ]
    case 'project_message_appended':
      return [
        {
          type: 'project_message_appended',
          projectSlug: event.projectSlug,
          target: event.target,
          message: event.message,
        },
      ]
    case 'project_messages_replaced':
      return [
        {
          type: 'project_messages_replaced',
          projectSlug: event.projectSlug,
          target: event.target,
          messages: event.messages,
          hasMore: event.hasMore,
        },
      ]
    case 'project_queue_changed':
      return [
        {
          type: 'project_queue_changed',
          projectSlug: event.projectSlug,
          target: event.target,
          queue: event.queue,
        },
      ]
    case 'project_subscriptions_changed':
      return [
        {
          type: 'project_subscriptions_changed',
          projectSlug: event.projectSlug,
          subscriptions: event.subscriptions,
        },
      ]
    case 'project_turn_state_changed':
      return [
        {
          type: 'project_turn_state_changed',
          projectSlug: event.projectSlug,
          target: event.target,
          status: event.status,
        },
      ]
    case 'reconciled': {
      const deltas: ProjectBridgeEvent[] = []
      for (const diff of event.result.projects) {
        const hasChange =
          diff.addedThreads.length > 0 ||
          diff.updatedThreads.length > 0 ||
          diff.disappearedThreads.length > 0 ||
          diff.mainStatus === 'reattached' ||
          diff.mainStatus === 'finished' ||
          diff.mainStatus === 'missing'
        if (!hasChange) continue
        deltas.push({
          type: 'project_reconciled',
          projectSlug: diff.projectSlug,
          mainStatus: diff.mainStatus,
          mainTerminalAddress: diff.mainTerminalAddress,
          addedThreads: diff.addedThreads,
          updatedThreads: diff.updatedThreads.map((entry) => entry.next),
          disappearedThreadIds: diff.disappearedThreads.map(
            (thread) => thread.id,
          ),
        })
      }
      return deltas
    }
    case 'started':
    case 'disposed':
    case 'reconcile_error':
    case 'wake_events':
      return []
  }
}

export function attachBridgeRuntimeEvents(params: {
  runtime: HerdrRuntime
  projectRuntime?: ProjectRuntime
  clients: Map<number, ConnectedBridgeClient>
  notifier: BridgeWebhookNotifier
  isDisposed: () => boolean
  syncActiveTerminals: () => void
  onError?: (context: string, error: unknown) => void
}): { dispose(): void } {
  const {
    runtime,
    projectRuntime,
    clients,
    notifier,
    isDisposed,
    syncActiveTerminals,
    onError,
  } = params
  let lastFullBroadcastSnapshot: HerdrSnapshot | null = null

  const unsubscribeSnapshot = runtime.subscribeSnapshot(
    (snapshot: HerdrSnapshot) => {
      if (isDisposed()) return
      if (snapshot.connection === 'connected') {
        const liveAddresses = new Set(
          snapshot.terminals.map((terminal) => terminal.address),
        )
        let activeChanged = false
        for (const client of clients.values()) {
          for (const addr of [...client.watchedTerminals.keys()]) {
            if (
              !liveAddresses.has(addr) &&
              !runtime.transcriptService.hasPendingMissGrace(addr)
            ) {
              client.watchedTerminals.delete(addr)
            }
          }
          for (const addr of [...client.watchedInteractions.keys()]) {
            if (
              !liveAddresses.has(addr) &&
              !runtime.transcriptService.hasPendingMissGrace(addr)
            ) {
              client.watchedInteractions.delete(addr)
            }
          }
          for (const addr of [...client.watchedSubagents.keys()]) {
            if (
              !liveAddresses.has(addr) &&
              !runtime.transcriptService.hasPendingMissGrace(addr)
            ) {
              client.watchedSubagents.delete(addr)
            }
          }
          if (
            client.activeTerminal !== null &&
            !liveAddresses.has(client.activeTerminal) &&
            !runtime.transcriptService.hasPendingMissGrace(
              client.activeTerminal,
            )
          ) {
            client.activeTerminal = null
            activeChanged = true
          }
        }
        if (activeChanged) syncActiveTerminals()
      }
      notifier.observeSnapshot(snapshot)

      if (clients.size === 0) {
        lastFullBroadcastSnapshot = snapshot
        return
      }
      const changedFromLastFull =
        lastFullBroadcastSnapshot === null ||
        diffHerdrSnapshot(lastFullBroadcastSnapshot, snapshot) !== null
      let fullWire: string | undefined
      for (const client of clients.values()) {
        if (client.wantsDelta) {
          client.snapshotSender.push(snapshot)
          continue
        }
        if (!changedFromLastFull) continue
        fullWire ??= JSON.stringify({
          type: 'event',
          event: 'snapshot',
          data: snapshot,
        })
        sendTextSafe(client, fullWire, onError)
      }
      lastFullBroadcastSnapshot = snapshot
    },
  )

  const broadcastWatched = (
    terminal: string,
    event:
      | 'transcript'
      | 'livePreview'
      | 'replySuggestions'
      | 'stepSummary'
      | 'skillSuggestion',
    data: unknown,
  ) => {
    if (isDisposed() || clients.size === 0) return
    let wire: string | undefined
    for (const client of clients.values()) {
      if (!client.watchedTerminals.has(terminal)) continue
      wire ??= JSON.stringify({ type: 'event', event, data })
      sendTextSafe(client, wire, onError)
    }
  }

  const unsubscribeTranscript = runtime.subscribeTranscript((state) =>
    broadcastWatched(state.terminal, 'transcript', state),
  )

  const unsubscribeLivePreview = runtime.subscribeLivePreview((preview) =>
    broadcastWatched(preview.terminal, 'livePreview', preview),
  )

  const unsubscribeReplySuggestions = runtime.subscribeReplySuggestions(
    (state) => broadcastWatched(state.terminal, 'replySuggestions', state),
  )

  const unsubscribeStepSummary = runtime.subscribeStepSummary((update) =>
    broadcastWatched(update.terminal, 'stepSummary', update),
  )

  const unsubscribeSkillSuggestion = runtime.subscribeSkillSuggestion(
    (update) => broadcastWatched(update.terminal, 'skillSuggestion', update),
  )

  const unsubscribeInteraction = runtime.subscribeInteraction((state) => {
    if (isDisposed() || clients.size === 0) return
    let wire: string | undefined
    for (const client of clients.values()) {
      if (
        !client.watchedInteractions.has(state.terminal) &&
        !client.watchedSubagents.has(state.terminal) &&
        !client.watchedTerminals.has(state.terminal)
      ) {
        continue
      }
      wire ??= JSON.stringify({
        type: 'event',
        event: 'interaction',
        data: state,
      })
      sendTextSafe(client, wire, onError)
    }
  })

  const unsubscribeProjects = projectRuntime
    ? projectRuntime.subscribe((event) => {
        if (isDisposed() || clients.size === 0) return
        const projected = toProjectBridgeEvents(event)
        if (projected.length === 0) return
        for (const bridgeEvent of projected) {
          const wire = JSON.stringify({
            type: 'event',
            event: 'project',
            data: redactProjectRpcSecrets(bridgeEvent),
          })
          for (const client of clients.values()) {
            sendTextSafe(client, wire, onError)
          }
        }
      })
    : null

  // Seed baseline with initial snapshot so existing blocked prompts never spam on start.
  notifier.observeSnapshot(runtime.client.getSnapshot())

  return {
    dispose() {
      unsubscribeSnapshot()
      unsubscribeTranscript()
      unsubscribeLivePreview()
      unsubscribeReplySuggestions()
      unsubscribeStepSummary()
      unsubscribeSkillSuggestion()
      unsubscribeInteraction()
      unsubscribeProjects?.()
    },
  }
}

export function startBridgeHeartbeat(params: {
  intervalMs: number
  timeoutMs: number
  clients: Map<number, ConnectedBridgeClient>
  isDisposed: () => boolean
  syncConfigFromDisk: () => void
  cleanupClient: (clientId: number) => void
  onError?: (context: string, error: unknown) => void
}): { dispose(): void } {
  const {
    intervalMs,
    timeoutMs,
    clients,
    isDisposed,
    syncConfigFromDisk,
    cleanupClient,
    onError,
  } = params
  let timer: ReturnType<typeof setInterval> | undefined
  if (intervalMs > 0) {
    timer = setInterval(() => {
      if (isDisposed()) return
      syncConfigFromDisk()
      const now = Date.now()
      for (const client of [...clients.values()]) {
        if (now - client.lastSeenMs > timeoutMs) {
          try {
            client.ws.terminate()
          } catch {
            // Ignore terminate errors on already-broken sockets.
          }
          cleanupClient(client.id)
          continue
        }
        sendTextSafe(client, '{"type":"ping"}', onError)
      }
    }, intervalMs)
    timer.unref?.()
  }
  return {
    dispose() {
      if (timer !== undefined) {
        clearInterval(timer)
        timer = undefined
      }
    },
  }
}
