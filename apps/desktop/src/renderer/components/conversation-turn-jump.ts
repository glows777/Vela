/**
 * Turn-to-turn keyboard navigation (`Cmd+Option+Up/Down` on macOS,
 * `Ctrl+Alt+Up/Down` on Linux/Windows) across active Herdr and Project chats.
 */

export const TURN_NAV_EVENT = 'vela:turn-nav'

export type TurnNavDirection = -1 | 1

type TurnJumpResult =
  | { kind: 'none' }
  | { kind: 'end' }
  | { kind: 'target'; top: number; index: number }

const DEFAULT_SLACK_PX = 4
const TURN_JUMP_TOP_ROOM_PX = 16

/**
 * Pure turn-jump scroll target solver:
 * - `direction < 0` (Previous Turn): jumps to the nearest preceding user turn
 *   whose aligned top (`scrollTop + relativeTop - roomPx`) is strictly above
 *   `scrollTop - slackPx`, or to `0` if already above the first turn and scrolled down.
 * - `direction > 0` (Next Turn): jumps to the nearest following user turn whose
 *   aligned top is strictly below `scrollTop + slackPx`, or `{ kind: 'end' }`
 *   past the last user turn to return cleanly to the bottom of the transcript.
 */
export function computeTurnJumpTarget(
  relativeTops: readonly number[],
  scrollTop: number,
  roomPx: number,
  direction: TurnNavDirection,
  slackPx = DEFAULT_SLACK_PX,
): TurnJumpResult {
  if (direction < 0) {
    for (let i = relativeTops.length - 1; i >= 0; i--) {
      const targetTop = scrollTop + relativeTops[i]! - roomPx
      if (targetTop < scrollTop - slackPx) {
        return { kind: 'target', top: Math.max(0, targetTop), index: i }
      }
    }
    if (scrollTop > slackPx) {
      return { kind: 'target', top: 0, index: -1 }
    }
    return { kind: 'none' }
  }

  for (let i = 0; i < relativeTops.length; i++) {
    const targetTop = scrollTop + relativeTops[i]! - roomPx
    if (targetTop > scrollTop + slackPx) {
      return { kind: 'target', top: targetTop, index: i }
    }
  }
  return { kind: 'end' }
}

/** Collects top-level user turn elements in document order, avoiding nested attachment duplicates. */
export function collectUserTurnElements(container: ParentNode): HTMLElement[] {
  const raw = container.querySelectorAll<HTMLElement>(
    '[data-user-attachments="true"], [data-role="user"]',
  )
  const out: HTMLElement[] = []
  for (const el of raw) {
    if (
      el.dataset.role === 'user' &&
      el.parentElement?.closest('[data-user-attachments="true"]')
    ) {
      continue
    }
    const rect = el.getBoundingClientRect()
    if (rect.height <= 0) continue
    out.push(el)
  }
  return out
}

function isVisibleConversationScroll(
  el: HTMLElement | null,
): el is HTMLElement {
  if (!el?.isConnected) return false
  if (el.closest('.hidden') || el.closest('[aria-hidden="true"]')) return false
  if (el.closest('[data-view-mode="terminal"]')) return false
  return true
}

function findScrollInRoot(root: ParentNode | null): HTMLElement | null {
  if (!root) return null
  const nodes = root.querySelectorAll<HTMLElement>(
    '[data-conversation-scroll="true"]',
  )
  for (const node of nodes) {
    if (isVisibleConversationScroll(node)) return node
  }
  return null
}

/** Resolves the currently active visible conversation scroll container (fullscreen, drill-down, or main stage). */
export function findActiveConversationScrollElement(): HTMLElement | null {
  const fullscreen = document.querySelector('[data-thread-fullscreen-dialog]')
  if (fullscreen) {
    return findScrollInRoot(fullscreen)
  }

  if (document.activeElement instanceof Element) {
    const activeScope =
      document.activeElement.closest('[data-project-thread-drilldown]') ??
      document.activeElement.closest('[data-session-view]')
    const scoped = findScrollInRoot(activeScope)
    if (scoped) return scoped
  }

  const preferredScopes = [
    document.querySelector('main[data-session-view="true"]'),
    document.querySelector('main [data-session-view="true"]'),
    document.querySelector('[data-session-view="true"]'),
    document.querySelector('[data-project-thread-drilldown]'),
  ]
  for (const scope of preferredScopes) {
    const found = findScrollInRoot(scope)
    if (found) return found
  }
  return findScrollInRoot(document)
}

/** Dispatches a turn-navigation event to the active conversation scroll container. */
export function dispatchTurnNavigation(direction: TurnNavDirection): boolean {
  const target = findActiveConversationScrollElement()
  if (!target) return false
  target.dispatchEvent(
    new CustomEvent<{ direction: TurnNavDirection }>(TURN_NAV_EVENT, {
      detail: { direction },
      cancelable: true,
    }),
  )
  return true
}

export type TurnJumpFlashState = {
  timer?: ReturnType<typeof setTimeout>
  node?: HTMLElement
  scrollRaf?: number
  targetTop?: number
}

const TURN_JUMP_ANIM_MS = 220

function easeInOutCubic(t: number): number {
  return t < 0.5 ? 4 * t * t * t : 1 - (-2 * t + 2) ** 3 / 2
}

export function cancelTurnJumpScroll(state: TurnJumpFlashState): void {
  if (state.scrollRaf !== undefined) {
    cancelAnimationFrame(state.scrollRaf)
    state.scrollRaf = undefined
  }
  state.targetTop = undefined
}

export function clearTurnJumpFlash(state: TurnJumpFlashState): void {
  cancelTurnJumpScroll(state)
  if (state.timer !== undefined) {
    clearTimeout(state.timer)
    state.timer = undefined
  }
  if (state.node) {
    state.node.removeAttribute('data-turn-jump-flash')
    state.node = undefined
  }
}

/**
 * Executes a turn-to-turn jump inside `node`, coordinating follow-mode release,
 * calm eased vs reduced-motion scrolling, rapid consecutive steps, and the brief
 * landed-turn highlight.
 */
export function executeConversationTurnJump(options: {
  node: HTMLElement
  direction: TurnNavDirection
  reducedMotion: boolean
  flashState: TurnJumpFlashState
  onJumpToBottom: () => void
  onStartDetachedScroll: () => void
  onScrollFrame: (top: number) => void
  onSyncInstantPosition: () => void
}): boolean {
  const { node, direction, reducedMotion, flashState } = options
  const turns = collectUserTurnElements(node)
  if (turns.length === 0) return false
  const boxTop = node.getBoundingClientRect().top
  const referenceScrollTop = flashState.targetTop ?? node.scrollTop
  const relativeTops = turns.map(
    (el) =>
      node.scrollTop +
      (el.getBoundingClientRect().top - boxTop) -
      referenceScrollTop,
  )
  const target = computeTurnJumpTarget(
    relativeTops,
    referenceScrollTop,
    TURN_JUMP_TOP_ROOM_PX,
    direction,
  )
  if (target.kind === 'none') return false
  if (target.kind === 'end') {
    clearTurnJumpFlash(flashState)
    options.onJumpToBottom()
    return true
  }
  options.onStartDetachedScroll()
  cancelTurnJumpScroll(flashState)
  const maxTop = Math.max(0, node.scrollHeight - node.clientHeight)
  const nextTop = Math.min(Math.max(0, target.top), maxTop)
  const startTop = node.scrollTop
  const delta = nextTop - startTop
  const instant =
    reducedMotion ||
    document.hidden ||
    typeof requestAnimationFrame !== 'function' ||
    Math.abs(delta) < 1
  if (instant) {
    node.scrollTop = nextTop
    options.onSyncInstantPosition()
  } else {
    flashState.targetTop = nextTop
    const startedAt = performance.now()
    const tick = (now: number) => {
      if (!node.isConnected) {
        cancelTurnJumpScroll(flashState)
        return
      }
      const progress = Math.min(1, (now - startedAt) / TURN_JUMP_ANIM_MS)
      const currentTop = startTop + delta * easeInOutCubic(progress)
      node.scrollTop = currentTop
      options.onScrollFrame(node.scrollTop)
      if (progress < 1) {
        flashState.scrollRaf = requestAnimationFrame(tick)
      } else {
        flashState.scrollRaf = undefined
        flashState.targetTop = undefined
        node.scrollTop = nextTop
        options.onSyncInstantPosition()
      }
    }
    flashState.scrollRaf = requestAnimationFrame(tick)
  }
  if (flashState.timer !== undefined) {
    clearTimeout(flashState.timer)
    flashState.timer = undefined
  }
  if (flashState.node) {
    flashState.node.removeAttribute('data-turn-jump-flash')
    flashState.node = undefined
  }
  const landed = target.index >= 0 ? turns[target.index] : undefined
  if (landed) {
    landed.setAttribute('data-turn-jump-flash', 'true')
    flashState.node = landed
    flashState.timer = setTimeout(() => {
      if (flashState.node === landed) {
        landed.removeAttribute('data-turn-jump-flash')
        flashState.node = undefined
      }
      flashState.timer = undefined
    }, 650)
  }
  return true
}
