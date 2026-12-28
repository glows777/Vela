import { ArrowDown } from 'lucide-react'
import { AnimatePresence, motion, useReducedMotion } from 'motion/react'
import {
  Component,
  createRef,
  type MouseEvent,
  type ReactNode,
  type SyntheticEvent,
  type WheelEvent,
} from 'react'
import { useI18n } from '../i18n.tsx'
import { cn } from '../ui/cn.ts'
import { velaMotion } from '../ui/motion.ts'
import {
  captureReadingAnchor,
  escapeAttrValue,
  findReadingRow,
  isInsideScrollableDescendantUpward,
  queryAnchorableReadingBlocks,
  type ReadingAnchor,
  readingAnchorTarget,
  readingTop,
  serializeReadingIds,
} from './conversation-anchor.ts'
import {
  collectReadingRows,
  createUnseenTracker,
  DisclosureCursorLockController,
  findDisclosureHeader,
  resetUnseenTracker,
  StreamingHeightFloorController,
  syncUnseenTracker,
} from './conversation-stability.ts'
import { styles } from './conversation-styles.ts'
import {
  cancelTurnJumpScroll,
  clearTurnJumpFlash,
  executeConversationTurnJump,
  TURN_NAV_EVENT,
  type TurnJumpFlashState,
  type TurnNavDirection,
} from './conversation-turn-jump.ts'
import { ImageViewerScope } from './image-preview.tsx'

export { findReadingRow, serializeReadingIds }

function JumpToBottom({
  visible,
  unseenCount,
  working,
  onClick,
}: {
  visible: boolean
  unseenCount: number
  working: boolean
  onClick: () => void
}) {
  const { t } = useI18n()
  const reduced = useReducedMotion() ?? false
  const badge = unseenCount > 99 ? '99+' : String(unseenCount)
  const ariaLabel =
    unseenCount > 0
      ? t('chat.conversation.jumpToBottomUnseen', { count: badge })
      : working
        ? t('chat.conversation.jumpToBottomLive')
        : t('chat.conversation.jumpToBottom')
  return (
    <AnimatePresence>
      {visible ? (
        <motion.button
          key="jump"
          type="button"
          className={styles.jumpBottom}
          aria-label={ariaLabel}
          data-unseen-count={unseenCount > 0 ? unseenCount : undefined}
          data-jump-working={working ? 'true' : undefined}
          initial={reduced ? { opacity: 0 } : { opacity: 0, y: 8, scale: 0.96 }}
          animate={{ opacity: 1, y: 0, scale: 1, pointerEvents: 'unset' }}
          exit={
            reduced
              ? {
                  opacity: 0,
                  pointerEvents: 'none',
                  transition: velaMotion.instant,
                }
              : {
                  opacity: 0,
                  y: 6,
                  scale: 0.97,
                  pointerEvents: 'none',
                  transition: {
                    duration: velaMotion.duration.micro,
                    ease: [...velaMotion.ease.standard],
                  },
                }
          }
          transition={
            reduced
              ? velaMotion.instant
              : {
                  opacity: { duration: 0.14, ease: [...velaMotion.ease.calm] },
                  y: velaMotion.spring.snappy,
                  scale: velaMotion.spring.snappy,
                }
          }
          onClick={onClick}
        >
          <ArrowDown size={13} aria-hidden="true" />
          <span>{t('chat.conversation.jumpToBottom')}</span>
          {unseenCount > 0 ? (
            <span
              className="vela-jump-badge"
              data-jump-badge="true"
              aria-hidden="true"
            >
              {badge}
            </span>
          ) : working ? (
            <span
              className="vela-jump-live-dot vela-live-pulse"
              data-jump-live-dot="true"
              aria-hidden="true"
            />
          ) : null}
        </motion.button>
      ) : null}
    </AnimatePresence>
  )
}

type Place = { top: number; follow: boolean; anchor?: ReadingAnchor }
const places = new Map<string, Place>()
const jumpDistance = 160
const followTolerance = 4
const DEFAULT_TOP_THRESHOLD_PX = 600
const SMOOTH_FOLLOW_SNAP_PX = 4
const SMOOTH_FOLLOW_MAX_DELTA_PX = 76
const SMOOTH_FOLLOW_GAIN = 0.62
const SMOOTH_FOLLOW_MIN_STEP_PX = 6
const SMOOTH_FOLLOW_INITIAL_RATIO = 0.45
const mutationOptions: MutationObserverInit = {
  childList: true,
  subtree: true,
  attributes: true,
  attributeFilter: [
    'style',
    'class',
    'hidden',
    'open',
    'width',
    'height',
    'data-revealing',
    'data-streaming',
  ],
}

function prefersReducedMotion(): boolean {
  return (
    typeof window !== 'undefined' &&
    Boolean(window.matchMedia?.('(prefers-reduced-motion: reduce)').matches)
  )
}

function distanceFromBottom(node: HTMLElement) {
  return node.scrollHeight - node.clientHeight - node.scrollTop
}

type ConversationProps = {
  label: string
  place: string
  centered?: boolean
  compact?: boolean
  /** True while the conversation has an active streaming or working turn. */
  working?: boolean
  /** Suppresses unseen-count increments during history load, revalidation, or `loadEarlier`. */
  suppressUnseen?: boolean
  /** Called when the user scrolls up (`follow === false`) within `topThresholdPx` of the top. */
  onScrollNearTop?: () => void
  /** Notifies when the scroll container transitions between non-scrollable and scrollable. */
  onScrollabilityChange?: (scrollable: boolean) => void
  /** Notifies when bottom-follow state changes (e.g. user scrolls up or jumps to bottom). */
  onFollowChange?: (following: boolean) => void
  topThresholdPx?: number
  children: ReactNode
}

export class Conversation extends Component<
  ConversationProps,
  { showJump: boolean; unseenCount: number; liveStreaming: boolean }
> {
  state = { showJump: false, unseenCount: 0, liveStreaming: false }
  private wrap = createRef<HTMLDivElement>()
  private box = createRef<HTMLElement>()
  private place: Place = { top: 0, follow: true }
  private observer?: ResizeObserver
  private children?: MutationObserver
  private streaming?: HTMLElement
  private readonly heightFloor = new StreamingHeightFloorController()
  private readonly disclosureLock = new DisclosureCursorLockController()
  private readonly unseen = createUnseenTracker()
  private lastHeight = -1
  private lastClient = -1
  private lastFade = -1
  private lastScrollable?: boolean
  private lastFollow?: boolean
  private smoothRaf = 0
  private smoothLastTs = 0
  private readonly jumpFlash: TurnJumpFlashState = {}

  componentDidMount() {
    const node = this.box.current!
    node.addEventListener('keydown', this.onKeyDown)
    node.addEventListener(TURN_NAV_EVENT, this.onTurnNav as EventListener)
    const observer = new ResizeObserver(() => this.restore(true))
    this.observer = observer
    observer.observe(node)
    this.reconcileStreamingObserver()
    this.children = new MutationObserver((records) => {
      this.syncStreaming(records)
      this.readScroll()
      this.restore()
    })
    this.children.observe(node, mutationOptions)
    this.open()
  }

  componentWillUnmount() {
    this.cancelSmoothFollow()
    clearTurnJumpFlash(this.jumpFlash)
    this.disclosureLock.cancel()
    this.heightFloor.clear()
    this.box.current?.removeEventListener('keydown', this.onKeyDown)
    this.box.current?.removeEventListener(
      TURN_NAV_EVENT,
      this.onTurnNav as EventListener,
    )
    this.children?.disconnect()
    this.observer?.disconnect()
    this.streaming = undefined
  }

  private onTurnNav = (
    event: CustomEvent<{ direction?: TurnNavDirection }>,
  ) => {
    const dir = event.detail?.direction
    if (dir === -1 || dir === 1) this.jumpToTurn(dir)
  }

  jumpToTurn = (direction: TurnNavDirection): boolean => {
    const node = this.box.current
    if (!node) return false
    return executeConversationTurnJump({
      node,
      direction,
      reducedMotion: prefersReducedMotion(),
      flashState: this.jumpFlash,
      onJumpToBottom: this.jumpToBottom,
      onStartDetachedScroll: () => {
        this.cancelSmoothFollow()
        this.disclosureLock.cancel()
        this.heightFloor.clear()
        this.place.follow = false
        this.place.anchor = undefined
        this.emitFollow()
      },
      onScrollFrame: (top) => {
        this.place.top = top
        this.updateJump()
      },
      onSyncInstantPosition: () => {
        this.place.top = node.scrollTop
        this.place.anchor = captureReadingAnchor(node)
        this.updateJump()
      },
    })
  }

  private cancelSmoothFollow() {
    if (this.smoothRaf !== 0) {
      cancelAnimationFrame(this.smoothRaf)
      this.smoothRaf = 0
    }
  }

  private reconcileStreamingObserver() {
    const node = this.box.current
    const observer = this.observer
    if (!node || !observer) return
    const live =
      node.querySelector<HTMLElement>('[data-streaming]') ??
      node.querySelector<HTMLElement>('[data-revealing="true"]') ??
      undefined
    const liveStreaming = Boolean(live)
    if (this.state.liveStreaming !== liveStreaming) {
      this.setState({ liveStreaming })
    }
    if (live === this.streaming) return
    if (this.streaming) observer.unobserve(this.streaming)
    this.streaming = live
    if (live) observer.observe(live)
  }

  private syncStreaming(records: readonly MutationRecord[]) {
    let shouldReconcile = false
    for (const record of records) {
      if (
        record.type === 'childList' ||
        record.attributeName === 'data-revealing' ||
        record.attributeName === 'data-streaming'
      ) {
        shouldReconcile = true
        break
      }
    }
    if (shouldReconcile || (this.streaming && !this.streaming.isConnected)) {
      this.reconcileStreamingObserver()
    }
  }

  private syncHeightFloor() {
    const node = this.box.current
    if (!node) return
    this.heightFloor.update(this.streaming, node, {
      following: this.place.follow,
      reducedMotion: prefersReducedMotion(),
      suppress: this.disclosureLock.active,
      onReleaseFrame: () => {
        const cur = this.box.current
        if (!cur || !this.place.follow) return
        this.place.top = cur.scrollTop
        this.lastHeight = cur.scrollHeight
        this.updateJump()
      },
    })
  }

  private syncUnseen(reset = false) {
    const node = this.box.current
    if (!node) return
    if (reset) resetUnseenTracker(this.unseen)
    const count = syncUnseenTracker(this.unseen, collectReadingRows(node), {
      following: this.place.follow,
      suppress: Boolean(this.props.suppressUnseen),
      seed: reset,
    })
    if (this.state.unseenCount !== count) {
      this.setState({ unseenCount: count })
    }
  }

  private startSmoothFollow() {
    const startNode = this.box.current
    if (!startNode || !this.place.follow) return
    if (this.smoothRaf === 0) {
      const initialTarget = Math.max(
        0,
        startNode.scrollHeight - startNode.clientHeight,
      )
      const initialDiff = initialTarget - startNode.scrollTop
      if (initialDiff > 1) {
        const initialStep = Math.max(
          SMOOTH_FOLLOW_MIN_STEP_PX,
          initialDiff * SMOOTH_FOLLOW_INITIAL_RATIO,
        )
        startNode.scrollTop = Math.min(
          initialTarget,
          startNode.scrollTop + initialStep,
        )
        this.place.top = startNode.scrollTop
      }
    }
    if (this.smoothRaf !== 0 || typeof requestAnimationFrame !== 'function') {
      return
    }
    this.smoothLastTs =
      typeof performance !== 'undefined' ? performance.now() : Date.now()
    const tick = (now: number) => {
      this.smoothRaf = 0
      const node = this.box.current
      if (!node || !this.place.follow) return
      const targetTop = Math.max(0, node.scrollHeight - node.clientHeight)
      const diff = targetTop - node.scrollTop
      if (diff <= 1 || prefersReducedMotion()) {
        node.scrollTop = targetTop
        this.place.top = node.scrollTop
        this.updateJump()
        return
      }
      const dt = Math.min(48, Math.max(4, now - this.smoothLastTs))
      this.smoothLastTs = now
      const factor = 1 - (1 - SMOOTH_FOLLOW_GAIN) ** (dt / 16.67)
      const step = Math.max(SMOOTH_FOLLOW_MIN_STEP_PX, diff * factor)
      node.scrollTop = Math.min(targetTop, node.scrollTop + step)
      this.place.top = node.scrollTop
      this.updateJump()
      if (targetTop - node.scrollTop > 1) {
        this.smoothRaf = requestAnimationFrame(tick)
      }
    }
    this.smoothRaf = requestAnimationFrame(tick)
  }

  getSnapshotBeforeUpdate(previous: ConversationProps) {
    if (
      previous.place !== this.props.place ||
      previous.children !== this.props.children ||
      previous.centered !== this.props.centered ||
      previous.compact !== this.props.compact
    ) {
      this.readScroll()
    }
    return null
  }

  componentDidUpdate(previous: ConversationProps) {
    const records = this.children?.takeRecords() ?? []
    if (records.length > 0) this.syncStreaming(records)
    if (previous.place !== this.props.place) {
      this.open()
      return
    }
    if (
      records.length === 0 &&
      previous.children === this.props.children &&
      previous.centered === this.props.centered &&
      previous.compact === this.props.compact
    ) {
      return
    }
    this.reconcileStreamingObserver()
    this.restore(records.length > 0)
  }

  private open() {
    this.cancelSmoothFollow()
    this.disclosureLock.cancel()
    this.heightFloor.clear()
    this.place = places.get(this.props.place) ?? { top: 0, follow: true }
    places.set(this.props.place, this.place)
    this.lastScrollable = undefined
    this.lastFollow = undefined
    this.emitFollow()
    this.box.current!.scrollTop = this.place.top
    this.syncUnseen(true)
    this.restore(true, true)
  }

  private emitFollow() {
    if (this.lastFollow === this.place.follow) return
    this.lastFollow = this.place.follow
    this.wrap.current?.setAttribute(
      'data-following',
      this.place.follow ? 'true' : 'false',
    )
    if (!this.place.follow) this.heightFloor.clear()
    this.props.onFollowChange?.(this.place.follow)
  }

  private restore(force = false, instant = false) {
    const node = this.box.current
    if (!node) return
    this.syncHeightFloor()
    this.syncUnseen()

    if (this.disclosureLock.active) {
      this.disclosureLock.applyNow()
      this.lastHeight = node.scrollHeight
      this.lastClient = node.clientHeight
      this.place.top = node.scrollTop
      this.updateJump()
      return
    }

    const { scrollHeight, clientHeight, scrollTop } = node
    const { follow, anchor } = this.place
    const targetTop = Math.max(0, scrollHeight - clientHeight)
    const prevHeight = this.lastHeight
    const sizeChanged =
      scrollHeight !== prevHeight || clientHeight !== this.lastClient
    if (
      !force &&
      !sizeChanged &&
      scrollTop === this.place.top &&
      (!follow || targetTop - scrollTop <= 0.5)
    ) {
      return
    }
    const heightGrew = prevHeight >= 0 && scrollHeight > prevHeight
    this.lastHeight = scrollHeight
    this.lastClient = clientHeight
    if (follow) {
      const delta = targetTop - scrollTop
      if (delta > 0.5) {
        const sustainedGrowth = this.smoothRaf !== 0 && heightGrew
        const shouldSmooth =
          !instant &&
          !sustainedGrowth &&
          Boolean(this.streaming) &&
          delta > SMOOTH_FOLLOW_SNAP_PX &&
          delta <= Math.min(SMOOTH_FOLLOW_MAX_DELTA_PX, clientHeight * 0.5) &&
          !prefersReducedMotion() &&
          typeof requestAnimationFrame === 'function'
        if (shouldSmooth) {
          this.startSmoothFollow()
        } else {
          this.cancelSmoothFollow()
          node.scrollTop = scrollHeight
        }
      }
    } else if (anchor) {
      const found = anchor.id ? findReadingRow(node, anchor.id) : null
      const matchedByMergedId = found?.matchedByMergedId ?? false
      const row =
        found?.row ??
        (!anchor.id && anchor.run
          ? Array.from(
              node.querySelectorAll<HTMLElement>(
                `[data-run="${escapeAttrValue(anchor.run)}"]`,
              ),
            ).find(
              (r) =>
                !r.dataset.readingId ||
                !anchor.previous?.has(r.dataset.readingId),
            )
          : null)
      if (row) {
        const nodeTop = node.getBoundingClientRect().top
        const drift =
          readingAnchorTarget(row, anchor, matchedByMergedId) - nodeTop
        if (Math.abs(drift) > 0.5) {
          node.scrollTop += drift
          const block = anchor.block
          const element = block?.element.deref()
          if (block && element && row.contains(element)) {
            const blocks = queryAnchorableReadingBlocks(row)
            const nextIdx = blocks.indexOf(element)
            if (nextIdx >= 0) {
              block.index = nextIdx
              block.fromEnd = Math.max(0, blocks.length - 1 - block.index)
            }
          }
        }
        if (row.dataset.readingId) anchor.id = row.dataset.readingId
        if (matchedByMergedId) {
          const nextTop = node.getBoundingClientRect().top
          anchor.offset = readingTop(row) - nextTop
          anchor.bottomOffset = row.getBoundingClientRect().bottom - nextTop
        }
      }
    }
    this.place.top = node.scrollTop
    this.updateJump()
  }

  private updateJump() {
    const node = this.box.current!
    const fade = Math.min(1, Math.max(0, node.scrollTop / 24))
    if (fade !== this.lastFade) {
      this.lastFade = fade
      this.wrap.current?.style.setProperty('--vela-fade-top', String(fade))
    }
    const showJump = distanceFromBottom(node) > jumpDistance
    if (this.state.showJump !== showJump) this.setState({ showJump })
    const scrollable = node.scrollHeight > node.clientHeight + followTolerance
    if (this.lastScrollable !== scrollable) {
      this.lastScrollable = scrollable
      this.props.onScrollabilityChange?.(scrollable)
    }
  }

  private readScroll() {
    const node = this.box.current!
    if (node.scrollTop === this.place.top) return
    if (this.disclosureLock.active) this.disclosureLock.cancel()
    if (this.smoothRaf !== 0) {
      if (node.scrollTop < this.place.top - 2) {
        this.cancelSmoothFollow()
        this.place.top = node.scrollTop
        this.place.follow = false
        this.place.anchor = captureReadingAnchor(node)
        this.emitFollow()
        return
      }
      this.place.top = node.scrollTop
      return
    }
    const follow = distanceFromBottom(node) <= followTolerance
    if (!follow) this.cancelSmoothFollow()
    this.place.top = node.scrollTop
    this.place.follow = follow
    this.place.anchor = follow ? undefined : captureReadingAnchor(node)
    this.emitFollow()
    if (follow) this.syncUnseen()
  }

  private onLoad = (event: SyntheticEvent<HTMLElement>) => {
    if (event.target instanceof HTMLImageElement) this.restore(true)
  }

  private onClickCapture = (event: MouseEvent<HTMLElement>) => {
    const node = this.box.current
    if (!node) return
    const header = findDisclosureHeader(event.target, node)
    if (!header) return
    this.cancelSmoothFollow()
    this.heightFloor.clear()
    if (this.place.follow) {
      this.place.follow = false
      this.place.anchor = captureReadingAnchor(node)
      this.emitFollow()
    }
    this.disclosureLock.start(node, header, {
      reducedMotion: prefersReducedMotion(),
      onScrollAdjusted: (top) => {
        this.place.top = top
      },
      onSettled: () => {
        const cur = this.box.current
        if (!cur) return
        const atBottom = distanceFromBottom(cur) <= followTolerance
        this.place.top = cur.scrollTop
        this.place.follow = atBottom
        this.place.anchor = atBottom ? undefined : captureReadingAnchor(cur)
        this.emitFollow()
        if (atBottom) this.syncUnseen()
        this.updateJump()
      },
    })
  }

  private onScroll = () => {
    this.readScroll()
    this.updateJump()
    const node = this.box.current
    if (
      node &&
      !this.place.follow &&
      this.props.onScrollNearTop &&
      node.scrollTop <= (this.props.topThresholdPx ?? DEFAULT_TOP_THRESHOLD_PX)
    ) {
      this.props.onScrollNearTop()
    }
  }

  private triggerNonScrollableEarlier = () => {
    const node = this.box.current
    if (!node || !this.props.onScrollNearTop) return
    const nonScrollable =
      node.scrollHeight <= node.clientHeight + followTolerance
    if (nonScrollable && node.scrollTop <= followTolerance) {
      this.breakFollowForEarlier()
      this.props.onScrollNearTop()
    }
  }

  private releaseFollowUpward = () => {
    const node = this.box.current
    if (!node) return
    this.cancelSmoothFollow()
    if (
      this.place.follow &&
      node.scrollHeight > node.clientHeight + followTolerance
    ) {
      this.place.follow = false
      this.place.anchor = captureReadingAnchor(node)
      this.emitFollow()
    }
  }

  private onWheel = (event: WheelEvent<HTMLElement>) => {
    if (event.deltaY !== 0) {
      this.disclosureLock.cancel()
      cancelTurnJumpScroll(this.jumpFlash)
    }
    if (event.deltaY < 0) {
      const node = this.box.current
      if (node && !isInsideScrollableDescendantUpward(event.target, node)) {
        this.releaseFollowUpward()
      }
      this.triggerNonScrollableEarlier()
    }
  }

  private onKeyDown = (event: KeyboardEvent) => {
    if (
      event.key === 'PageUp' ||
      event.key === 'PageDown' ||
      event.key === 'Home' ||
      event.key === 'End' ||
      event.key === 'ArrowUp' ||
      event.key === 'ArrowDown'
    ) {
      this.disclosureLock.cancel()
    }
    if (
      event.key === 'PageUp' ||
      event.key === 'Home' ||
      event.key === 'ArrowUp'
    ) {
      this.releaseFollowUpward()
      if (event.key === 'PageUp' || event.key === 'Home') {
        this.triggerNonScrollableEarlier()
      }
    }
  }

  breakFollowForEarlier = () => {
    const node = this.box.current
    if (!node) return
    this.cancelSmoothFollow()
    this.disclosureLock.cancel()
    this.place.follow = false
    this.place.anchor = captureReadingAnchor(node)
    this.emitFollow()
  }

  isFollowing = (): boolean => this.place.follow

  isNearTop = (thresholdPx = DEFAULT_TOP_THRESHOLD_PX): boolean => {
    const node = this.box.current
    if (!node || this.place.follow) return false
    return node.scrollTop <= thresholdPx
  }

  jumpToBottom = () => {
    this.cancelSmoothFollow()
    cancelTurnJumpScroll(this.jumpFlash)
    this.disclosureLock.cancel()
    this.heightFloor.clear()
    this.place.follow = true
    this.place.anchor = undefined
    this.emitFollow()
    this.syncUnseen()
    this.restore(true, true)
  }

  render() {
    const { label, centered, compact, children, place, working } = this.props
    const showWorking = Boolean(working || this.state.liveStreaming)
    return (
      <div
        ref={this.wrap}
        className={styles.wrap}
        data-following={this.place.follow ? 'true' : 'false'}
      >
        <section
          ref={this.box}
          className={cn(
            styles.conversation,
            centered && !compact && styles.centered,
            compact && styles.compact,
          )}
          aria-label={label}
          data-conversation-scroll="true"
          onClickCapture={this.onClickCapture}
          onScroll={this.onScroll}
          onWheel={this.onWheel}
          onLoadCapture={this.onLoad}
        >
          <ImageViewerScope
            key={place}
            focusTranscript={() => {
              const box = this.box.current
              if (!box || this.props.place !== place) return
              box.tabIndex = -1
              box.addEventListener(
                'blur',
                () => box.removeAttribute('tabindex'),
                { once: true },
              )
              box.focus({ preventScroll: true })
            }}
          >
            {children}
          </ImageViewerScope>
        </section>
        <JumpToBottom
          key={place}
          visible={this.state.showJump}
          unseenCount={this.state.unseenCount}
          working={showWorking}
          onClick={this.jumpToBottom}
        />
      </div>
    )
  }
}
