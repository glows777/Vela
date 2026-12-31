/**
 * Electron-free 3-state user presence tracker and dynamic per-Wake fact header
 * formatter for Vela Projects v3 (1:1 aligned with Claude Project Harness §4.1).
 * Presence facts travel per Wake message so static system prompts stay cache-stable.
 */

import type { HerdrClientPresence } from '../herdr/client-presence.ts'
import type { ProjectChannelStore } from './channel-store.ts'

export const PROJECT_PRESENCE_ACTIVE_WINDOW_MS = 60_000
export const PROJECT_PRESENCE_AWAY_THRESHOLD_MS = 30 * 60_000
const DEFAULT_RECENT_WINDOW_MS = 15 * 60_000

export type ProjectUserPresenceState =
  | 'active_conversation'
  | 'present'
  | 'away'

export type ProjectWakeReason =
  | 'user_message'
  | 'p2p_message'
  | 'thread_message'
  | 'relay'
  | 'routine'
  | 'event'
  | 'time_limit_wake'
  | 'quiet_wake'
  | 'catch_up_wake'
  | 'turn_unclosed_nudge'

type ProjectClientPresenceLike = Pick<
  HerdrClientPresence,
  'activeTerminals' | 'hasGuiDraft'
>

export type ProjectPresenceBindings = {
  mainTerminalAddress: string | null
  threads: ReadonlyArray<{ id: string; terminalAddress: string }>
}

export type ProjectPresenceTrackerOptions = {
  channelStore?: Pick<ProjectChannelStore, 'getPresenceMetrics'> | null
  clientPresence?: ProjectClientPresenceLike | null
  isWindowFocused?: () => boolean
  resolveProjectBindings?: (
    slug: string,
  ) => Promise<ProjectPresenceBindings | null> | ProjectPresenceBindings | null
  activeWindowMs?: number
  awayThresholdMs?: number
  recentWindowMs?: number
  now?: () => number
}

export type ProjectPresenceSnapshot = {
  projectSlug: string
  nowMs: number
  state: ProjectUserPresenceState
  hasMainDraft: boolean
  lastHumanChannelMessageAt: number | null
  lastHumanChannelMessageId: string | null
  lastHumanAnyMessageAt: number | null
  lastHumanThreadId: string | null
  userActiveThreadId: string | null
  recentChannelCount: number
  recentThreadCounts: Record<string, number>
}

export type GetPresenceSnapshotOptions = {
  nowMs?: number
  recentWindowMs?: number
  hasMainDraft?: boolean
  userActiveThreadId?: string | null
  bindings?: ProjectPresenceBindings | null
}

export type FormatWakeHeaderOptions = {
  nowMs?: number
  heldSinceMs?: number | null
  heldUpdateCount?: number
}

type PresenceMessageInput = {
  target: 'channel' | string
  messageId: string
  timestamp?: number
}

type LivePresenceState = {
  lastHumanChannelMessageAt: number | null
  lastHumanChannelMessageId: string | null
  lastHumanAnyMessageAt: number | null
  lastHumanThreadId: string | null
  explicitActiveThreadId: string | null
  explicitMainDraft: boolean
  recordedMessages: Map<string, { target: string; timestamp: number }>
}

/**
 * Computes exact 3-state user presence:
 * - `active_conversation`: user spoke in Project Channel `< 60s` ago OR Main has a GUI draft.
 * - `away`: no Main draft AND last user message in Channel or any Thread is `>= 30m` ago (or never).
 * - `present`: otherwise.
 */
export function computeUserPresenceState(input: {
  nowMs: number
  lastHumanChannelMessageAt: number | null
  lastHumanAnyMessageAt: number | null
  hasMainDraft: boolean
  activeWindowMs?: number
  awayThresholdMs?: number
}): ProjectUserPresenceState {
  const activeMs = input.activeWindowMs ?? PROJECT_PRESENCE_ACTIVE_WINDOW_MS
  const awayMs = input.awayThresholdMs ?? PROJECT_PRESENCE_AWAY_THRESHOLD_MS
  if (
    input.hasMainDraft ||
    (input.lastHumanChannelMessageAt !== null &&
      input.nowMs - input.lastHumanChannelMessageAt < activeMs)
  ) {
    return 'active_conversation'
  }
  return input.lastHumanAnyMessageAt === null ||
    input.nowMs - input.lastHumanAnyMessageAt >= awayMs
    ? 'away'
    : 'present'
}

/** Formats an elapsed duration in ms (e.g. `42s`, `12m 5s`, `1h 15m`). */
export function formatElapsedDuration(elapsedMs: number): string {
  const clamped = Math.max(0, Math.floor(elapsedMs / 1_000))
  if (clamped < 60) return `${clamped}s`
  const mins = Math.floor(clamped / 60)
  const secs = clamped % 60
  if (mins < 60) return secs > 0 ? `${mins}m ${secs}s` : `${mins}m`
  const hours = Math.floor(mins / 60)
  const remMins = mins % 60
  return remMins > 0 ? `${hours}h ${remMins}m` : `${hours}h`
}

/** Formats a deterministic ASCII local readable timestamp with UTC offset and IANA timezone. */
function formatLocalReadableTime(ms: number): string {
  const d = new Date(ms)
  const pad = (n: number) => String(n).padStart(2, '0')
  const offsetMin = -d.getTimezoneOffset()
  const sign = offsetMin >= 0 ? '+' : '-'
  const absMin = Math.abs(offsetMin)
  const tzH = pad(Math.floor(absMin / 60))
  const tzM = pad(absMin % 60)
  const tzName = Intl.DateTimeFormat().resolvedOptions().timeZone
  const localStamp = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`
  return `${localStamp} UTC${sign}${tzH}:${tzM}${tzName ? ` (${tzName})` : ''}`
}

/** Formats the dynamic per-Wake context fact header (travels per Wake, never in system prompt). */
export function formatWakeContextHeader(
  snapshot: ProjectPresenceSnapshot,
  wakeReason: ProjectWakeReason,
  nowMsOrOptions?: number | FormatWakeHeaderOptions,
): string {
  const opts =
    typeof nowMsOrOptions === 'number'
      ? { nowMs: nowMsOrOptions }
      : (nowMsOrOptions ?? {})
  const now = opts.nowMs ?? snapshot.nowMs
  const presence = snapshot.hasMainDraft
    ? `${snapshot.state} (main composer draft active)`
    : snapshot.state
  const chAt = snapshot.lastHumanChannelMessageAt
  const chId = snapshot.lastHumanChannelMessageId
  const lastCh =
    chAt !== null
      ? `${formatElapsedDuration(now - chAt)} ago${chId ? ` (message_id: ${chId})` : ''}`
      : 'none'
  const anyAt = snapshot.lastHumanAnyMessageAt
  const lastAny =
    anyAt !== null
      ? `${formatElapsedDuration(now - anyAt)} ago (${snapshot.lastHumanThreadId ? `thread: ${snapshot.lastHumanThreadId}` : 'channel'})`
      : 'none'
  const threads =
    Object.entries(snapshot.recentThreadCounts)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([id, n]) => `${id}=${n}`)
      .join(', ') || 'none'

  const lines = [
    '[Wake Context — applies to this wake turn only]',
    `current_time: ${new Date(now).toISOString()} (local: ${formatLocalReadableTime(now)})`,
    `wake_reason: ${wakeReason}`,
    `user_presence: ${presence}`,
    `last_user_message_in_channel: ${lastCh}`,
    `last_user_message_any: ${lastAny}`,
    `user_active_thread: ${snapshot.userActiveThreadId ?? 'none'}`,
    `recent_message_counts: channel=${snapshot.recentChannelCount}; threads: ${threads}`,
  ]
  if (opts.heldSinceMs != null) {
    const heldFor = formatElapsedDuration(now - opts.heldSinceMs)
    const extra =
      opts.heldUpdateCount !== undefined
        ? `, pending_held_updates=${opts.heldUpdateCount}`
        : ''
    lines.push(
      `held_updates: holding since ${new Date(opts.heldSinceMs).toISOString()} (${heldFor} ago${extra})`,
    )
  }
  return lines.join('\n')
}

function pickNewerPair(
  baseAt: number | null,
  baseVal: string | null,
  liveAt?: number | null,
  liveVal?: string | null,
): [number | null, string | null] {
  return liveAt != null && (baseAt === null || liveAt > baseAt)
    ? [liveAt, liveVal ?? null]
    : [baseAt, baseVal]
}

/** Tracks 3-state user presence per project across persisted logs and live UI state. */
export class ProjectPresenceTracker {
  private readonly opts: ProjectPresenceTrackerOptions
  readonly activeWindowMs: number
  readonly awayThresholdMs: number
  private readonly recentWindowMs: number
  private readonly now: () => number
  private readonly liveBySlug = new Map<string, LivePresenceState>()

  constructor(options: ProjectPresenceTrackerOptions = {}) {
    this.opts = options
    this.activeWindowMs =
      options.activeWindowMs ?? PROJECT_PRESENCE_ACTIVE_WINDOW_MS
    this.awayThresholdMs =
      options.awayThresholdMs ?? PROJECT_PRESENCE_AWAY_THRESHOLD_MS
    this.recentWindowMs = options.recentWindowMs ?? DEFAULT_RECENT_WINDOW_MS
    this.now = options.now ?? Date.now
  }

  private liveFor(slug: string): LivePresenceState {
    let s = this.liveBySlug.get(slug)
    if (!s) {
      s = {
        lastHumanChannelMessageAt: null,
        lastHumanChannelMessageId: null,
        lastHumanAnyMessageAt: null,
        lastHumanThreadId: null,
        explicitActiveThreadId: null,
        explicitMainDraft: false,
        recordedMessages: new Map(),
      }
      this.liveBySlug.set(slug, s)
    }
    return s
  }

  private trackMessage(
    live: LivePresenceState,
    target: string,
    id: string,
    ts: number,
  ): void {
    const cutoff = ts - Math.max(this.recentWindowMs, this.awayThresholdMs)
    for (const [k, v] of live.recordedMessages) {
      if (v.timestamp < cutoff) live.recordedMessages.delete(k)
    }
    live.recordedMessages.set(id, { target, timestamp: ts })
  }

  recordHumanMessage(slug: string, input: PresenceMessageInput): void {
    const ts = input.timestamp ?? this.now()
    const live = this.liveFor(slug)
    this.trackMessage(live, input.target, input.messageId, ts)
    if (
      input.target === 'channel' &&
      (live.lastHumanChannelMessageAt ?? -Infinity) <= ts
    ) {
      live.lastHumanChannelMessageAt = ts
      live.lastHumanChannelMessageId = input.messageId
    }
    if ((live.lastHumanAnyMessageAt ?? -Infinity) <= ts) {
      live.lastHumanAnyMessageAt = ts
      live.lastHumanThreadId = input.target === 'channel' ? null : input.target
    }
  }

  recordNonHumanMessage(slug: string, input: PresenceMessageInput): void {
    this.trackMessage(
      this.liveFor(slug),
      input.target,
      input.messageId,
      input.timestamp ?? this.now(),
    )
  }

  setUserActiveThread(slug: string, threadId: string | null): void {
    this.liveFor(slug).explicitActiveThreadId = threadId
  }

  setMainDraft(slug: string, active: boolean): void {
    this.liveFor(slug).explicitMainDraft = active
  }

  /** Resets in-memory recorded message timestamps after log truncation/rewind while preserving UI presence state. */
  resetRecordedMessages(slug: string): void {
    const live = this.liveBySlug.get(slug)
    if (!live) return
    live.lastHumanChannelMessageAt = null
    live.lastHumanChannelMessageId = null
    live.lastHumanAnyMessageAt = null
    live.lastHumanThreadId = null
    live.recordedMessages.clear()
  }

  clearProject(slug: string): void {
    this.liveBySlug.delete(slug)
  }

  clearAll(): void {
    this.liveBySlug.clear()
  }

  private resolveUiPresence(
    bindings: ProjectPresenceBindings | null,
    live?: LivePresenceState,
  ) {
    const cp = this.opts.clientPresence
    const clientDraft = Boolean(
      cp &&
        bindings?.mainTerminalAddress &&
        cp.hasGuiDraft(bindings.mainTerminalAddress),
    )
    let userActiveThreadId: string | null = null
    if ((this.opts.isWindowFocused ?? (() => true))()) {
      if (cp && bindings) {
        const byAddr = new Map(
          bindings.threads.map((t) => [t.terminalAddress, t.id]),
        )
        for (const addr of cp.activeTerminals()) {
          const hit = byAddr.get(addr)
          if (hit) {
            userActiveThreadId = hit
            break
          }
        }
      }
      userActiveThreadId ??= live?.explicitActiveThreadId ?? null
    }
    return {
      hasMainDraft: clientDraft || Boolean(live?.explicitMainDraft),
      userActiveThreadId,
    }
  }

  private computeLiveCounts(
    live: LivePresenceState | undefined,
    cutoff: number,
  ) {
    let recentChannelCount = 0
    const recentThreadCounts: Record<string, number> = {}
    for (const e of live?.recordedMessages.values() ?? []) {
      if (e.timestamp < cutoff) continue
      if (e.target === 'channel') recentChannelCount++
      else
        recentThreadCounts[e.target] = (recentThreadCounts[e.target] ?? 0) + 1
    }
    return { recentChannelCount, recentThreadCounts }
  }

  async getPresenceSnapshot(
    slug: string,
    opts: GetPresenceSnapshotOptions = {},
  ): Promise<ProjectPresenceSnapshot> {
    const nowMs = opts.nowMs ?? this.now()
    const recentWindowMs = opts.recentWindowMs ?? this.recentWindowMs
    const live = this.liveBySlug.get(slug)
    const persisted = this.opts.channelStore
      ? await this.opts.channelStore.getPresenceMetrics(slug, {
          now: nowMs,
          recentWindowMs,
        })
      : null
    const bindings =
      opts.bindings !== undefined
        ? opts.bindings
        : ((await this.opts.resolveProjectBindings?.(slug)) ?? null)

    const [lastChAt, lastChId] = pickNewerPair(
      persisted?.lastHumanChannelMessageAt ?? null,
      persisted?.lastHumanChannelMessageId ?? null,
      live?.lastHumanChannelMessageAt,
      live?.lastHumanChannelMessageId,
    )
    const [lastAnyAt, lastThreadId] = pickNewerPair(
      persisted?.lastHumanAnyMessageAt ?? null,
      persisted?.lastHumanThreadId ?? null,
      live?.lastHumanAnyMessageAt,
      live?.lastHumanThreadId,
    )
    const counts =
      persisted ?? this.computeLiveCounts(live, nowMs - recentWindowMs)
    const ui = this.resolveUiPresence(bindings, live)
    const hasMainDraft = opts.hasMainDraft ?? ui.hasMainDraft
    const state = computeUserPresenceState({
      nowMs,
      lastHumanChannelMessageAt: lastChAt,
      lastHumanAnyMessageAt: lastAnyAt,
      hasMainDraft,
      activeWindowMs: this.activeWindowMs,
      awayThresholdMs: this.awayThresholdMs,
    })

    return {
      projectSlug: slug,
      nowMs,
      state,
      hasMainDraft,
      lastHumanChannelMessageAt: lastChAt,
      lastHumanChannelMessageId: lastChId,
      lastHumanAnyMessageAt: lastAnyAt,
      lastHumanThreadId: lastThreadId,
      userActiveThreadId:
        opts.userActiveThreadId !== undefined
          ? opts.userActiveThreadId
          : ui.userActiveThreadId,
      recentChannelCount: counts.recentChannelCount,
      recentThreadCounts: counts.recentThreadCounts,
    }
  }
}
