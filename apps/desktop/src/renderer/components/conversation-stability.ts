/**
 * Scroll-stability helpers for `Conversation`:
 * 1. Streaming height floor (ported from Alma's MIT `w5_floor.go`): holds a capped
 *    `min-height` (`<= contentHeight + 0.4 * viewportHeight`) on the active streaming turn
 *    while bottom-following so mid-turn / turn-end collapses never bounce the transcript,
 *    then releases smoothly over `200ms` ease-out.
 * 2. Disclosure cursor-lock (ported from Alma's MIT `list_hold.go` / `w5_activity.go`):
 *    keeps a clicked historical step or thinking header locked to its viewport `top`
 *    across its `200ms` collapse/expand transition (cancelled immediately by user scroll).
 * 3. Unseen bottom-arrival tracker for `JumpToBottom` badge while `!following` (ignoring
 *    `loadEarlier` prepends, history hydration, and merged-turn earlier prepends).
 */

import { escapeAttrValue } from './conversation-anchor.ts'

export const FLOOR_MAX_SLACK_RATIO = 0.4
export const FLOOR_RELEASE_MS = 200
export const DISCLOSURE_LOCK_MS = 240

function roundHalfPx(value: number): number {
  return Math.round(value * 2) / 2
}

function nowMs(): number {
  return typeof performance !== 'undefined' ? performance.now() : Date.now()
}

/**
 * Computes the next streaming height floor in pixels:
 * - Tracks the high-water mark upward as content grows.
 * - On content shrink, caps retained slack at `0.4 * viewportHeight` so giant folds
 *   never leave an oversized empty void below the turn.
 */
export function computeStreamingFloor(
  currentFloor: number,
  contentHeight: number,
  viewportHeight: number,
): number {
  if (contentHeight <= 0) return Math.max(0, currentFloor)
  if (contentHeight >= currentFloor) return contentHeight
  const maxSlack = Math.max(0, viewportHeight * FLOOR_MAX_SLACK_RATIO)
  return Math.min(currentFloor, contentHeight + maxSlack)
}

/** Smooth cubic ease-out curve (`0 -> 1`) for the `200ms` height-floor release. */
export function easeOutFloor(progress: number): number {
  const t = Math.min(1, Math.max(0, progress))
  const u = 1 - t
  return 1 - u * u * u
}

/**
 * Computes the interpolated floor height at elapsed time `elapsedMs` during the
 * `200ms` ease-out release from `startFloor` down to `contentHeight`.
 */
export function interpolateFloorRelease(
  startFloor: number,
  contentHeight: number,
  elapsedMs: number,
  durationMs = FLOOR_RELEASE_MS,
): { height: number; done: boolean } {
  if (startFloor <= contentHeight + 0.5 || durationMs <= 0) {
    return { height: contentHeight, done: true }
  }
  if (elapsedMs >= durationMs) {
    return { height: contentHeight, done: true }
  }
  const k = easeOutFloor(elapsedMs / durationMs)
  const height = contentHeight + (startFloor - contentHeight) * (1 - k)
  if (height <= contentHeight + 0.5) {
    return { height: contentHeight, done: true }
  }
  return { height, done: false }
}

/**
 * Measures the natural content height of a streaming turn container independent of
 * any `min-height` floor currently applied to `el`.
 */
function measureNaturalContentHeight(el: HTMLElement): number {
  const count = el.childElementCount
  if (count === 0) return 0
  const rect = el.getBoundingClientRect()
  let maxBottom = rect.top
  for (let i = 0; i < count; i++) {
    const child = el.children[i] as HTMLElement
    const childRect = child.getBoundingClientRect()
    const marginBottom =
      typeof getComputedStyle === 'function'
        ? Math.max(0, parseFloat(getComputedStyle(child).marginBottom) || 0)
        : 0
    const bottom = childRect.bottom + marginBottom
    if (bottom > maxBottom) maxBottom = bottom
  }
  const style =
    typeof getComputedStyle === 'function' ? getComputedStyle(el) : null
  const paddingBottom = style ? parseFloat(style.paddingBottom) || 0 : 0
  const borderBottom = style ? parseFloat(style.borderBottomWidth) || 0 : 0
  return Math.max(0, maxBottom - rect.top + paddingBottom + borderBottom)
}

function applyFloorStyle(
  el: HTMLElement,
  mode: 'holding' | 'releasing',
  px: number,
): void {
  el.dataset.heightFloor = mode
  el.style.setProperty('--vela-floor-height', `${roundHalfPx(px)}px`)
}

function clearFloorStyle(el: HTMLElement | null): void {
  if (!el) return
  if (el.dataset.heightFloor !== undefined) {
    delete el.dataset.heightFloor
  }
  el.style.removeProperty('--vela-floor-height')
}

function resolveCommittedRunContainer(
  container: HTMLElement,
  runId: string,
): HTMLElement | null {
  const matches = container.querySelectorAll<HTMLElement>(
    `[data-run="${escapeAttrValue(runId)}"][data-reading-id]`,
  )
  if (matches.length === 0) return null
  // Pick the last visible match (skipping process parts clipped inside collapsed `TurnRollup`),
  // then promote to its enclosing assistant `<article>` so min-height matches `LiveStreamTurn` 1:1.
  let chosen: HTMLElement | null = null
  for (let i = matches.length - 1; i >= 0; i--) {
    const candidate = matches[i]!
    const collapsible = candidate.closest<HTMLElement>('.vela-collapsible')
    if (collapsible && collapsible.dataset.open === 'false') continue
    chosen = candidate
    break
  }
  const target = chosen ?? matches[matches.length - 1]!
  const article = target.closest<HTMLElement>('article[data-role="assistant"]')
  return article && container.contains(article) ? article : target
}

/**
 * Manages the active streaming turn height floor and its `200ms` ease-out release
 * when streaming settles, with guaranteed zero leaked `rAF` timers.
 */
export class StreamingHeightFloorController {
  private activeEl: HTMLElement | null = null
  private activeRunId: string | null = null
  private floorPx = 0
  private appliedPx = -1
  private releaseEl: HTMLElement | null = null
  private releaseFromPx = 0
  private releaseStartMs = 0
  private releaseRaf = 0

  private cancelRelease(): void {
    if (this.releaseRaf !== 0) {
      cancelAnimationFrame(this.releaseRaf)
      this.releaseRaf = 0
    }
    clearFloorStyle(this.releaseEl)
    this.releaseEl = null
    this.releaseFromPx = 0
    this.releaseStartMs = 0
  }

  private clearActive(): void {
    clearFloorStyle(this.activeEl)
    this.activeEl = null
    this.activeRunId = null
    this.floorPx = 0
    this.appliedPx = -1
  }

  clear(): void {
    this.cancelRelease()
    this.clearActive()
  }

  update(
    streamingEl: HTMLElement | undefined,
    container: HTMLElement,
    options: {
      following: boolean
      reducedMotion: boolean
      suppress?: boolean
      onReleaseFrame?: () => void
    },
  ): void {
    const {
      following,
      reducedMotion,
      suppress = false,
      onReleaseFrame,
    } = options
    if (!following || suppress) {
      this.clear()
      return
    }

    if (streamingEl) {
      this.cancelRelease()
      let carriedFloor = 0
      if (streamingEl !== this.activeEl) {
        if (
          this.activeEl &&
          !this.activeEl.isConnected &&
          this.activeEl.dataset.livePreview === 'true' &&
          streamingEl.dataset.revealing === 'true'
        ) {
          carriedFloor = this.floorPx
        }
        this.clearActive()
        this.activeEl = streamingEl
        this.activeRunId = streamingEl.dataset.run ?? null
        this.floorPx = carriedFloor
      }
      const contentH = measureNaturalContentHeight(streamingEl)
      const nextFloor = computeStreamingFloor(
        this.floorPx,
        contentH,
        container.clientHeight,
      )
      this.floorPx = nextFloor
      if (nextFloor > 0 && Math.abs(nextFloor - this.appliedPx) >= 0.5) {
        this.appliedPx = nextFloor
        applyFloorStyle(streamingEl, 'holding', nextFloor)
      }
      return
    }

    // Streaming settled: hand off floor to either the same still-connected element
    // (e.g. Herdr `data-revealing` finished) or the committed assistant container sharing `data-run`.
    if (!this.activeEl) return
    const prevEl = this.activeEl
    const prevRunId = this.activeRunId
    const prevFloor = this.floorPx
    this.activeEl = null
    this.activeRunId = null
    this.floorPx = 0
    this.appliedPx = -1

    const targetEl = prevEl.isConnected
      ? prevEl
      : prevRunId
        ? resolveCommittedRunContainer(container, prevRunId)
        : null

    if (prevEl !== targetEl) clearFloorStyle(prevEl)
    if (
      !targetEl ||
      reducedMotion ||
      prevFloor <= 0 ||
      typeof requestAnimationFrame !== 'function'
    ) {
      clearFloorStyle(targetEl)
      return
    }

    const currentH = measureNaturalContentHeight(targetEl)
    const startFloor = computeStreamingFloor(
      prevFloor,
      currentH,
      container.clientHeight,
    )
    if (startFloor <= currentH + 0.5) {
      clearFloorStyle(targetEl)
      return
    }

    this.cancelRelease()
    this.releaseEl = targetEl
    this.releaseFromPx = startFloor
    this.releaseStartMs = nowMs()
    applyFloorStyle(targetEl, 'releasing', startFloor)

    const tick = (ts: number) => {
      this.releaseRaf = 0
      const el = this.releaseEl
      if (!el?.isConnected) {
        this.cancelRelease()
        return
      }
      const liveH = measureNaturalContentHeight(el)
      const step = interpolateFloorRelease(
        this.releaseFromPx,
        liveH,
        ts - this.releaseStartMs,
        FLOOR_RELEASE_MS,
      )
      if (step.done) {
        this.cancelRelease()
        onReleaseFrame?.()
        return
      }
      applyFloorStyle(el, 'releasing', step.height)
      onReleaseFrame?.()
      this.releaseRaf = requestAnimationFrame(tick)
    }
    this.releaseRaf = requestAnimationFrame(tick)
  }
}

/**
 * Matches clickable disclosure header triggers on historical `ActivityStepBlock` /
 * `TurnRollup` (`data-step-block="true" data-step-live="false"`) and historical
 * `ThinkingBlock` (`data-thinking-active="false"`).
 */
export function findDisclosureHeader(
  target: EventTarget | null,
  boundary: HTMLElement,
): HTMLButtonElement | null {
  const el = target instanceof Element ? target : null
  const button = el?.closest<HTMLButtonElement>('button[aria-expanded]')
  if (!button || !boundary.contains(button)) return null
  const parent = button.parentElement
  if (!parent || !boundary.contains(parent)) return null
  const isHistoricalStep =
    parent.dataset.stepBlock === 'true' && parent.dataset.stepLive === 'false'
  const isHistoricalThinking = parent.dataset.thinkingActive === 'false'
  if (!isHistoricalStep && !isHistoricalThinking) return null
  // Only cursor-lock headers actually visible inside the viewport (skip off-screen programmatic toggles).
  const boxRect = boundary.getBoundingClientRect()
  const btnRect = button.getBoundingClientRect()
  if (
    boxRect.height > 0 &&
    (btnRect.bottom <= boxRect.top || btnRect.top >= boxRect.bottom)
  ) {
    return null
  }
  return button
}

/**
 * Keeps a clicked historical disclosure header pinned at its pre-toggle viewport `top`
 * across its `200ms` CSS collapse/expand transition. Cancelled immediately on user scroll.
 */
export class DisclosureCursorLockController {
  private container: HTMLElement | null = null
  private header: HTMLButtonElement | null = null
  private collapsible: Element | null = null
  private targetOffset = 0
  private startMs = 0
  private durationMs = DISCLOSURE_LOCK_MS
  private rafId = 0
  private onScrollAdjusted?: (scrollTop: number) => void
  private onSettled?: () => void

  get active(): boolean {
    return this.header !== null
  }

  private onTransitionEnd = (event: Event): void => {
    const te = event as TransitionEvent
    if (
      te.target !== this.collapsible ||
      (te.propertyName && te.propertyName !== 'grid-template-rows')
    ) {
      return
    }
    this.finish(true)
  }

  private attachCollapsible(): void {
    if (this.collapsible || !this.header) return
    const next = this.header.nextElementSibling
    if (next?.classList.contains('vela-collapsible')) {
      this.collapsible = next
      next.addEventListener('transitionend', this.onTransitionEnd)
    }
  }

  private detachCollapsible(): void {
    if (!this.collapsible) return
    this.collapsible.removeEventListener('transitionend', this.onTransitionEnd)
    this.collapsible = null
  }

  private finish(notifySettled: boolean): void {
    if (notifySettled) this.applyNow()
    if (this.rafId !== 0) {
      cancelAnimationFrame(this.rafId)
      this.rafId = 0
    }
    this.detachCollapsible()
    const settledCb = notifySettled ? this.onSettled : undefined
    this.container = null
    this.header = null
    this.onScrollAdjusted = undefined
    this.onSettled = undefined
    settledCb?.()
  }

  cancel(): void {
    if (!this.header && this.rafId === 0) return
    this.finish(false)
  }

  applyNow(): boolean {
    const box = this.container
    const header = this.header
    if (!box || !header?.isConnected) return false
    const currentOffset =
      header.getBoundingClientRect().top - box.getBoundingClientRect().top
    const drift = currentOffset - this.targetOffset
    if (Math.abs(drift) > 0.5) {
      box.scrollTop += drift
      this.onScrollAdjusted?.(box.scrollTop)
      return true
    }
    return false
  }

  start(
    container: HTMLElement,
    header: HTMLButtonElement,
    options: {
      reducedMotion: boolean
      onScrollAdjusted: (scrollTop: number) => void
      onSettled: () => void
    },
  ): void {
    this.cancel()
    this.container = container
    this.header = header
    this.targetOffset =
      header.getBoundingClientRect().top - container.getBoundingClientRect().top
    this.startMs = nowMs()
    this.durationMs = options.reducedMotion ? 0 : DISCLOSURE_LOCK_MS
    this.onScrollAdjusted = options.onScrollAdjusted
    this.onSettled = options.onSettled
    this.attachCollapsible()

    if (typeof requestAnimationFrame !== 'function') {
      this.finish(true)
      return
    }

    const tick = (ts: number) => {
      this.rafId = 0
      if (!this.header?.isConnected) {
        this.cancel()
        return
      }
      this.attachCollapsible()
      this.applyNow()
      if (this.durationMs === 0 || ts - this.startMs >= this.durationMs) {
        this.finish(true)
        return
      }
      this.rafId = requestAnimationFrame(tick)
    }
    this.rafId = requestAnimationFrame(tick)
  }
}

export type ReadingRowDescriptor = {
  id: string
  allIds: readonly string[]
  optimistic: boolean
}

export type UnseenTrackerState = {
  knownIds: Set<string>
  lastBottomId: string | null
  unseenCount: number
  seeded: boolean
}

export function createUnseenTracker(): UnseenTrackerState {
  return {
    knownIds: new Set(),
    lastBottomId: null,
    unseenCount: 0,
    seeded: false,
  }
}

export function resetUnseenTracker(state: UnseenTrackerState): void {
  state.knownIds.clear()
  state.lastBottomId = null
  state.unseenCount = 0
  state.seeded = false
}

function parseReadingIds(
  primaryId: string,
  rawMerged: string | undefined,
): string[] {
  if (!rawMerged) return [primaryId]
  if (rawMerged.startsWith('[')) {
    try {
      const parsed = JSON.parse(rawMerged) as unknown
      if (Array.isArray(parsed) && parsed.length > 0) {
        return parsed.filter((item): item is string => typeof item === 'string')
      }
    } catch {
      return [primaryId]
    }
  }
  const split = rawMerged.split(' ').filter(Boolean)
  return split.length > 0 ? split : [primaryId]
}

/** Collects ordered `[data-reading-id]` rows inside `container` for unseen arrival tracking. */
export function collectReadingRows(
  container: ParentNode,
): ReadingRowDescriptor[] {
  const nodes = container.querySelectorAll<HTMLElement>('[data-reading-id]')
  const rows: ReadingRowDescriptor[] = []
  for (const el of nodes) {
    const id = el.dataset.readingId
    if (!id) continue
    const optimistic =
      id.startsWith('pending:') ||
      el.dataset.optimistic === 'true' ||
      el.closest('[data-optimistic="true"]') !== null
    rows.push({
      id,
      allIds: parseReadingIds(id, el.dataset.readingIds),
      optimistic,
    })
  }
  return rows
}

function rememberRow(known: Set<string>, row: ReadingRowDescriptor): void {
  known.add(row.id)
  for (const id of row.allIds) known.add(id)
}

function rowContainsId(row: ReadingRowDescriptor, id: string): boolean {
  return row.id === id || row.allIds.includes(id)
}

function rowHasAnyKnown(
  row: ReadingRowDescriptor,
  known: ReadonlySet<string>,
): boolean {
  if (known.has(row.id)) return true
  for (const id of row.allIds) {
    if (known.has(id)) return true
  }
  return false
}

/**
 * Updates `state` with the current ordered transcript rows and returns the unseen arrival count.
 * - While `following`, `suppress`, `seed` (re-opening a session), or before baseline seeding
 *   (e.g. async history hydrating after `open()` while `!following`): records all rows as known
 *   without incrementing unseen count (and clears unseen count when `following`).
 * - While `!following && !suppress && seeded`: counts only newly appended bottom rows (or newly
 *   merged trailing IDs on the last turn), ignoring prepended older history (`loadEarlier`).
 */
export function syncUnseenTracker(
  state: UnseenTrackerState,
  rows: readonly ReadingRowDescriptor[],
  options: { following: boolean; suppress?: boolean; seed?: boolean },
): number {
  const { following, suppress = false, seed = false } = options
  if (following || suppress || seed || !state.seeded) {
    for (const row of rows) rememberRow(state.knownIds, row)
    let bottomId: string | null = null
    for (let i = rows.length - 1; i >= 0; i--) {
      if (!rows[i]!.optimistic) {
        bottomId = rows[i]!.id
        break
      }
    }
    state.lastBottomId =
      bottomId ?? (rows.length > 0 ? rows[rows.length - 1]!.id : null)
    if (rows.length > 0 || following) {
      state.seeded = true
    }
    if (following) state.unseenCount = 0
    return state.unseenCount
  }

  let anchorIdx = -1
  if (state.lastBottomId !== null) {
    for (let i = rows.length - 1; i >= 0; i--) {
      if (rowContainsId(rows[i]!, state.lastBottomId)) {
        anchorIdx = i
        break
      }
    }
  }
  if (anchorIdx < 0) {
    for (let i = rows.length - 1; i >= 0; i--) {
      if (rowHasAnyKnown(rows[i]!, state.knownIds)) {
        anchorIdx = i
        break
      }
    }
  }

  // Count merged trailing IDs appended to the bottom-most existing row (e.g. Herdr final answer
  // merging into an active tool turn), ignoring older IDs prepended before the last known ID.
  if (anchorIdx >= 0 && anchorIdx === rows.length - 1) {
    const tail = rows[anchorIdx]!
    if (!tail.optimistic && tail.allIds.length > 1) {
      let lastKnownPos = -1
      for (let j = tail.allIds.length - 1; j >= 0; j--) {
        if (state.knownIds.has(tail.allIds[j]!)) {
          lastKnownPos = j
          break
        }
      }
      if (lastKnownPos >= 0) {
        for (let j = lastKnownPos + 1; j < tail.allIds.length; j++) {
          if (!state.knownIds.has(tail.allIds[j]!)) {
            state.unseenCount += 1
          }
        }
      }
    }
  }

  // Count genuinely new rows appended strictly after the previous bottom anchor.
  for (let i = anchorIdx + 1; i < rows.length; i++) {
    const row = rows[i]!
    if (row.optimistic) continue
    if (!rowHasAnyKnown(row, state.knownIds)) {
      state.unseenCount += 1
    }
  }

  for (const row of rows) rememberRow(state.knownIds, row)
  for (let i = rows.length - 1; i >= 0; i--) {
    if (!rows[i]!.optimistic) {
      state.lastBottomId = rows[i]!.id
      break
    }
  }
  return state.unseenCount
}
