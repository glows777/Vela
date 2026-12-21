import { expect, test } from 'bun:test'
import { EventEmitter } from 'node:events'
import {
  createHydratedSenderTracker,
  createTargetStreamPublisher,
  type HydratableWebContents,
  type HydratableWindow,
  type NavigationDetails,
} from '../src/main/hydrated-senders.ts'
import { createSessionStreamDispatcher } from '../src/main/runtime-stream-dispatcher.ts'
import type { Event } from '../src/shared/bridge.ts'

class FakeWebContents extends EventEmitter implements HydratableWebContents {
  destroyed = false
  sent: Array<{ channel: string; payload: unknown }> = []

  isDestroyed(): boolean {
    return this.destroyed
  }

  send(channel: string, ...args: unknown[]): void {
    this.sent.push({ channel, payload: args[0] })
  }

  triggerStartNavigation(details: NavigationDetails): void {
    this.emit('did-start-navigation', details)
  }

  triggerNavigate(): void {
    this.emit('did-navigate')
  }

  triggerRenderProcessGone(): void {
    this.emit('render-process-gone')
  }

  destroy(): void {
    this.destroyed = true
    this.emit('destroyed')
  }
}

test('hydrated sender tracker re-hydrates on main-frame reload and rejects stale pre-reload loads', () => {
  const tracker = createHydratedSenderTracker<FakeWebContents>()
  const sender = new FakeWebContents()

  // Initial load claims hydration once and blocks duplicate settings() calls in the same load.
  const firstToken = tracker.capture(sender)
  expect(firstToken).toBe(0)
  expect(tracker.claim(sender, firstToken)).toBe(true)
  expect(tracker.claim(sender, tracker.capture(sender))).toBe(false)

  // Same-document and subframe navigations must not invalidate the active load.
  sender.triggerStartNavigation({ isMainFrame: false, isSameDocument: false })
  sender.triggerStartNavigation({ isMainFrame: true, isSameDocument: true })
  expect(tracker.claim(sender, tracker.capture(sender))).toBe(false)

  // Real same-window reload: capture stale token before reload, then reload fires main-frame navigation.
  const staleBeforeReload = tracker.capture(sender)
  sender.triggerStartNavigation({ isMainFrame: true, isSameDocument: false })
  sender.triggerNavigate()

  // Stale in-flight request from before reload is rejected; fresh reloaded request succeeds.
  expect(tracker.claim(sender, staleBeforeReload)).toBe(false)
  expect(tracker.isCurrent(sender, staleBeforeReload!)).toBe(false)

  const reloadedToken = tracker.capture(sender)
  expect(reloadedToken).toBeGreaterThan(staleBeforeReload!)
  expect(tracker.claim(sender, reloadedToken)).toBe(true)
  expect(tracker.isCurrent(sender, reloadedToken!)).toBe(true)
  expect(tracker.claim(sender, tracker.capture(sender))).toBe(false)

  // A second reload works cleanly with no duplicate listeners.
  sender.triggerStartNavigation({ isMainFrame: true, isSameDocument: false })
  sender.triggerNavigate()
  expect(sender.listenerCount('did-navigate')).toBe(1)
  expect(tracker.claim(sender, tracker.capture(sender))).toBe(true)

  // Crash recovery and daemon-reconnect reset() also allow re-hydration without extra listeners,
  // while rejecting any stale token captured before the reset.
  sender.triggerRenderProcessGone()
  expect(tracker.claim(sender, tracker.capture(sender))).toBe(true)
  const beforeReset = tracker.capture(sender)
  tracker.reset()
  expect(tracker.claim(sender, beforeReset)).toBe(false)
  expect(tracker.claim(sender, tracker.capture(sender))).toBe(true)
  expect(sender.listenerCount('did-start-navigation')).toBe(1)

  tracker.dispose()
  expect(sender.listenerCount('did-navigate')).toBe(0)
  expect(sender.listenerCount('destroyed')).toBe(0)
})

test('hydrated sender tracker detaches listeners on sender destroyed', () => {
  const tracker = createHydratedSenderTracker<FakeWebContents>()
  const sender = new FakeWebContents()

  const token = tracker.capture(sender)
  expect(sender.listenerCount('did-navigate')).toBe(1)
  sender.destroy()
  expect(sender.listenerCount('did-navigate')).toBe(0)
  expect(tracker.capture(sender)).toBeUndefined()
  expect(tracker.claim(sender, token)).toBe(false)
})

test('createTargetStreamPublisher drops target events after reload generation advances', () => {
  const tracker = createHydratedSenderTracker<FakeWebContents>()
  const target = new FakeWebContents()
  const other = new FakeWebContents()
  const windows: HydratableWindow<FakeWebContents>[] = [
    { isDestroyed: () => false, webContents: target },
    { isDestroyed: () => false, webContents: other },
  ]

  const token = tracker.capture(target)!
  const publishTo = createTargetStreamPublisher<Event, FakeWebContents>({
    channel: 'vela:event',
    targetSender: target,
    targetToken: token,
    isDisposed: () => false,
    isCurrent: tracker.isCurrent,
    getAllWindows: () => windows,
  })

  publishTo.target({
    type: 'stream',
    channel: 'local',
    value: { type: 'replay_end', sessionId: 's-1', runId: 'r-1' },
  })
  expect(target.sent).toHaveLength(1)

  // Navigating away stops stale hydration from emitting into the reloaded document.
  target.triggerStartNavigation({ isMainFrame: true, isSameDocument: false })
  publishTo.target({
    type: 'stream',
    channel: 'local',
    value: { type: 'text_delta', sessionId: 's-1', runId: 'r-1', delta: 'old' },
  })
  publishTo.others({
    type: 'stream',
    channel: 'local',
    value: {
      type: 'text_delta',
      sessionId: 's-1',
      runId: 'r-1',
      delta: 'for-other',
    },
  })
  expect(target.sent).toHaveLength(1)
  expect(other.sent).toHaveLength(1)
})

test('same-window reload re-hydrates active Local stream text via dispatcher', async () => {
  const tracker = createHydratedSenderTracker<FakeWebContents>()
  const sender = new FakeWebContents()
  const windows: HydratableWindow<FakeWebContents>[] = [
    { isDestroyed: () => false, webContents: sender },
  ]

  const dispatcher = createSessionStreamDispatcher({
    isActive: () => true,
    resolveChannel: async () => 'local',
    isLarkAuthorized: async () => true,
    publish: () => {},
  })

  const runHydrationForLoad = async () => {
    const token = tracker.capture(sender)
    if (!tracker.claim(sender, token)) return false
    await dispatcher.hydrateFromLiveState(
      'local-reload',
      {
        durableThroughSeq: 1,
        revision: 1,
        liveTurn: {
          sessionId: 'local-reload',
          runId: 'run-1',
          revision: 1,
          durableThroughSeq: 1,
          status: 'streaming',
          text: 'Active in-flight text',
          thinking: '',
          thinkingActive: false,
          blocks: [{ type: 'text', text: 'Active in-flight text', index: 0 }],
          tools: [],
        },
      },
      createTargetStreamPublisher<Event, FakeWebContents>({
        channel: 'vela:event',
        targetSender: sender,
        targetToken: token,
        isDisposed: () => false,
        isCurrent: tracker.isCurrent,
        getAllWindows: () => windows,
      }),
    )
    return true
  }

  const expectedSnapshot = [
    {
      type: 'live_turn_snapshot',
      sessionId: 'local-reload',
      revision: 1,
      durableThroughSeq: 1,
      liveTurn: {
        sessionId: 'local-reload',
        runId: 'run-1',
        revision: 1,
        durableThroughSeq: 1,
        status: 'streaming',
        text: 'Active in-flight text',
        thinking: '',
        thinkingActive: false,
        blocks: [{ type: 'text', text: 'Active in-flight text', index: 0 }],
        tools: [],
      },
    },
  ]

  expect(await runHydrationForLoad()).toBe(true)
  expect(
    sender.sent.map(
      (m) => (m.payload as Extract<Event, { type: 'stream' }>).value,
    ),
  ).toEqual(expectedSnapshot)

  // Simulate same-window reload on the exact same WebContents instance.
  sender.sent.length = 0
  sender.triggerStartNavigation({ isMainFrame: true, isSameDocument: false })
  sender.triggerNavigate()

  expect(await runHydrationForLoad()).toBe(true)
  expect(
    sender.sent.map(
      (m) => (m.payload as Extract<Event, { type: 'stream' }>).value,
    ),
  ).toEqual(expectedSnapshot)

  dispatcher.dispose()
  tracker.dispose()
})
