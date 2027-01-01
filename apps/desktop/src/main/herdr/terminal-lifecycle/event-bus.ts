/**
 * Staged, typed event bus for `ManagedTerminalLifecycle`.
 *
 * Explicit stage ordering (`state -> notify -> broadcast -> dispatch`) replaces
 * implicit listener-registration order in `HerdrRuntime`:
 * - `state`:     domain state producers (sleep, snooze, ongoing, subagents,
 *                disconnected, agy arbitrator, transport retry, titles, checkpoints)
 * - `notify`:    notification & alert consumers (read already-settled snooze/subagent state)
 * - `broadcast`: wire `HerdrSnapshot` emitters (Desktop IPC, Mobile Bridge, Projects)
 * - `dispatch`:  post-broadcast actuators (queue auto-drain, scheduled send, archive count)
 */

import type { TerminalLifecycleEvent } from './state-machine.ts'

export type LifecycleEventStage = 'state' | 'notify' | 'broadcast' | 'dispatch'

const LIFECYCLE_EVENT_STAGES: readonly LifecycleEventStage[] = [
  'state',
  'notify',
  'broadcast',
  'dispatch',
] as const

export type TerminalLifecycleListener = (event: TerminalLifecycleEvent) => void

export class TerminalLifecycleEventBus {
  private readonly listenersByStage: Record<
    LifecycleEventStage,
    Set<TerminalLifecycleListener>
  > = {
    state: new Set(),
    notify: new Set(),
    broadcast: new Set(),
    dispatch: new Set(),
  }

  subscribe(
    listener: TerminalLifecycleListener,
    stage: LifecycleEventStage = 'state',
  ): () => void {
    const bucket = this.listenersByStage[stage]
    bucket.add(listener)
    return () => {
      bucket.delete(listener)
    }
  }

  emitStage(stage: LifecycleEventStage, event: TerminalLifecycleEvent): void {
    const bucket = this.listenersByStage[stage]
    if (bucket.size === 0) return
    for (const listener of [...bucket]) {
      listener(event)
    }
  }

  emit(event: TerminalLifecycleEvent): void {
    for (const stage of LIFECYCLE_EVENT_STAGES) {
      this.emitStage(stage, event)
    }
  }

  listenerCount(): number {
    let total = 0
    for (const stage of LIFECYCLE_EVENT_STAGES) {
      total += this.listenersByStage[stage].size
    }
    return total
  }

  clear(): void {
    for (const stage of LIFECYCLE_EVENT_STAGES) {
      this.listenersByStage[stage].clear()
    }
  }
}
