import { ArrowDown } from 'lucide-react'
import { AnimatePresence, motion, useReducedMotion } from 'motion/react'
import {
  Component,
  createRef,
  type ReactNode,
  type SyntheticEvent,
  type WheelEvent,
} from 'react'
import { cn } from '../ui/cn.ts'
import { velaMotion } from '../ui/motion.ts'
import { styles } from './conversation-styles.ts'
import { ImageViewerScope } from './image-preview.tsx'

function JumpToBottom({
  visible,
  onClick,
}: {
  visible: boolean
  onClick: () => void
}) {
  const reduced = useReducedMotion() ?? false
  return (
    <AnimatePresence>
      {visible ? (
        <motion.button
          key="jump"
          type="button"
          className={styles.jumpBottom}
          aria-label="Jump to bottom"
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
          <span>Jump to bottom</span>
        </motion.button>
      ) : null}
    </AnimatePresence>
  )
}

type Anchor = {
  id?: string
  run?: string
  previous?: Set<string>
  offset: number
  bottomOffset: number
  block?: {
    element: WeakRef<Element>
    source?: string
    index: number
    fromEnd: number
    offset: number
  }
}
type Place = { top: number; follow: boolean; anchor?: Anchor }
const places = new Map<string, Place>()
const jumpDistance = 160
const followTolerance = 4
const DEFAULT_TOP_THRESHOLD_PX = 600
const mutationOptions: MutationObserverInit = {
  childList: true,
  subtree: true,
  attributes: true,
  attributeFilter: ['style', 'class', 'hidden', 'open', 'width', 'height'],
}

type ConversationProps = {
  label: string
  place: string
  centered?: boolean
  /** Called when the user scrolls up (`follow === false`) within `topThresholdPx` of the top. */
  onScrollNearTop?: () => void
  /** Notifies when the scroll container transitions between non-scrollable and scrollable. */
  onScrollabilityChange?: (scrollable: boolean) => void
  /** Notifies when bottom-follow state changes (e.g. user scrolls up or jumps to bottom). */
  onFollowChange?: (following: boolean) => void
  topThresholdPx?: number
  children: ReactNode
}

/** Serialize merged source message IDs for `data-reading-ids` cross-page anchor fallback. */
export function serializeReadingIds(
  ids: readonly string[] | undefined,
): string | undefined {
  return ids && ids.length > 1 ? JSON.stringify(ids) : undefined
}

function readingIdsContain(raw: string | undefined, id: string): boolean {
  if (!raw) return false
  if (raw.startsWith('[')) {
    try {
      const parsed = JSON.parse(raw) as unknown
      return Array.isArray(parsed) && parsed.includes(id)
    } catch {
      return false
    }
  }
  return raw.split(' ').includes(id)
}

function escapeAttrValue(value: string): string {
  if (typeof CSS !== 'undefined' && typeof CSS.escape === 'function') {
    return CSS.escape(value)
  }
  return value.replaceAll('\\', '\\\\').replaceAll('"', '\\"')
}

/**
 * Resolve a reading anchor row by primary `data-reading-id`, falling back to
 * `data-reading-ids` when an earlier page prepends steps into a merged assistant turn
 * (changing its primary id from `step_k` to `step_1`).
 */
export function findReadingRow(
  node: ParentNode,
  id: string,
): { row: HTMLElement; matchedByMergedId: boolean } | null {
  const direct = node.querySelector<HTMLElement>(
    `[data-reading-id="${escapeAttrValue(id)}"]`,
  )
  if (direct) return { row: direct, matchedByMergedId: false }
  const merged = node.querySelectorAll<HTMLElement>('[data-reading-ids]')
  for (const el of merged) {
    if (readingIdsContain(el.dataset.readingIds, id)) {
      return { row: el, matchedByMergedId: true }
    }
  }
  return null
}

function distanceFromBottom(node: HTMLElement) {
  return node.scrollHeight - node.clientHeight - node.scrollTop
}

// A tool can collapse or an earlier text block can grow without moving the row.
// Track the mounted node without retaining detached transcripts in `places`.
// Source offsets survive unseen changes before commit. Keep the ordinal for
// unindexed history and for repeated indices across separate steps.
const readingBlocks = '[data-reading-text] > *'

function firstVisible<T extends Element>(
  elements: NodeListOf<T>,
  top: number,
  bottom: number,
): { element: T; index: number; rect: DOMRect } | undefined {
  let low = 0
  let high = elements.length
  let rect: DOMRect | undefined
  while (low < high) {
    const mid = (low + high) >>> 1
    const candidate = elements[mid]!.getBoundingClientRect()
    if (candidate.bottom <= top) low = mid + 1
    else {
      high = mid
      rect = candidate
    }
  }
  const element = elements[low]
  if (!element || !rect || rect.top >= bottom) return
  return { element, index: low, rect }
}

function visibleBlock(
  row: HTMLElement,
  top: number,
  bottom: number,
): Anchor['block'] {
  const blocks = row.querySelectorAll(readingBlocks)
  const hit = firstVisible(blocks, top, bottom)
  if (!hit) return
  return {
    element: new WeakRef(hit.element),
    source: hit.element.getAttribute('data-source') ?? undefined,
    index: hit.index,
    fromEnd: Math.max(0, blocks.length - 1 - hit.index),
    offset: hit.rect.top - top,
  }
}

/** Track the first visible message, including the individual parts of a native reply. */
function capture(node: HTMLElement): Anchor | undefined {
  const top = node.getBoundingClientRect().top
  const bottom = top + node.clientHeight
  const hit = firstVisible(
    node.querySelectorAll<HTMLElement>('[data-reading-id],[data-streaming]'),
    top,
    bottom,
  )
  if (!hit) return
  const row = hit.element
  const id = row.dataset.readingId
  const run = row.dataset.run
  const previous =
    !id && run
      ? new Set(
          Array.from(
            node.querySelectorAll<HTMLElement>(
              `[data-run="${escapeAttrValue(run)}"][data-reading-id]`,
            ),
            (el) => el.dataset.readingId!,
          ),
        )
      : undefined
  return {
    id,
    run,
    previous,
    offset: readingTop(row) - top,
    bottomOffset: row.getBoundingClientRect().bottom - top,
    block: visibleBlock(row, top, bottom),
  }
}

function readingTarget(
  row: HTMLElement,
  anchor: Anchor,
  matchedByMergedId: boolean,
) {
  const block = anchor.block
  if (block) {
    let element = block.element.deref()
    if (!element || !row.contains(element)) {
      const blocks = Array.from(row.querySelectorAll(readingBlocks))
      if (matchedByMergedId) {
        const tailIdx = blocks.length - 1 - block.fromEnd
        if (tailIdx >= 0 && tailIdx < blocks.length) {
          block.index = tailIdx
        }
      } else if (block.source) {
        const matches = blocks.filter(
          (el) => el.getAttribute('data-source') === block.source,
        )
        if (matches.length === 1) block.index = blocks.indexOf(matches[0]!)
      }
      element = blocks[block.index]
      if (element) block.element = new WeakRef(element)
    }
    if (element) return element.getBoundingClientRect().top - block.offset
  }
  if (matchedByMergedId) {
    return row.getBoundingClientRect().bottom - anchor.bottomOffset
  }
  return readingTop(row) - anchor.offset
}

// Native groups add or remove the turn header outside an individual message.
function readingTop(row: HTMLElement) {
  const body = row.querySelector(':scope > [data-turn-header] + *')
  return (body ?? row).getBoundingClientRect().top
}

export class Conversation extends Component<
  ConversationProps,
  { showJump: boolean }
> {
  state = { showJump: false }
  private wrap = createRef<HTMLDivElement>()
  private box = createRef<HTMLElement>()
  private place: Place = { top: 0, follow: true }
  private observer?: ResizeObserver
  private children?: MutationObserver
  private streaming?: Element
  private lastHeight = -1
  private lastClient = -1
  private lastFade = -1
  private lastScrollable?: boolean
  private lastFollow?: boolean

  componentDidMount() {
    const node = this.box.current!
    node.addEventListener('keydown', this.onKeyDown)
    const observer = new ResizeObserver(() => this.restore(true))
    this.observer = observer
    observer.observe(node)
    // Keep messages as direct children of `<section>` (CSS/selectors expect it), and avoid
    // O(N) ResizeObserver registrations by observing only the viewport, the active live turn,
    // DOM mutations, and capturing image loads.
    const live = node.querySelector(':scope > [data-streaming]')
    if (live) {
      this.streaming = live
      observer.observe(live)
    }
    this.children = new MutationObserver((records) => {
      this.syncStreaming(records)
      // A scroll event may still be queued when a descendant mutates.
      this.readScroll()
      this.restore()
    })
    this.children.observe(node, mutationOptions)
    this.open()
  }

  componentWillUnmount() {
    this.box.current?.removeEventListener('keydown', this.onKeyDown)
    this.children?.disconnect()
    this.observer?.disconnect()
    this.streaming = undefined
  }

  private syncStreaming(records: readonly MutationRecord[]) {
    const node = this.box.current
    const observer = this.observer
    if (!node || !observer) return
    for (const record of records) {
      if (record.target !== node || record.type !== 'childList') continue
      for (const removed of record.removedNodes) {
        if (this.streaming && removed === this.streaming) {
          observer.unobserve(this.streaming)
          this.streaming = undefined
        }
      }
      for (const added of record.addedNodes) {
        if (added instanceof Element && added.hasAttribute('data-streaming')) {
          if (this.streaming && this.streaming !== added)
            observer.unobserve(this.streaming)
          this.streaming = added
          observer.observe(added)
        }
      }
    }
  }

  getSnapshotBeforeUpdate(previous: ConversationProps) {
    if (
      previous.place !== this.props.place ||
      previous.children !== this.props.children ||
      previous.centered !== this.props.centered
    ) {
      // A scroll event may still be queued when a delta arrives.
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
      previous.centered === this.props.centered
    ) {
      return
    }
    this.restore(records.length > 0)
  }

  private open() {
    this.place = places.get(this.props.place) ?? { top: 0, follow: true }
    places.set(this.props.place, this.place)
    this.lastScrollable = undefined
    this.lastFollow = undefined
    this.emitFollow()
    this.box.current!.scrollTop = this.place.top
    this.restore(true)
  }

  private emitFollow() {
    if (this.lastFollow === this.place.follow) return
    this.lastFollow = this.place.follow
    this.props.onFollowChange?.(this.place.follow)
  }

  private restore(force = false) {
    const node = this.box.current
    if (!node) return
    const { scrollHeight, clientHeight, scrollTop } = node
    const { follow, anchor } = this.place
    const targetTop = Math.max(0, scrollHeight - clientHeight)
    const sizeChanged =
      scrollHeight !== this.lastHeight || clientHeight !== this.lastClient
    if (
      !force &&
      !sizeChanged &&
      scrollTop === this.place.top &&
      (!follow || targetTop - scrollTop <= 0.5)
    ) {
      return
    }
    this.lastHeight = scrollHeight
    this.lastClient = clientHeight
    if (follow) {
      if (targetTop - scrollTop > 0.5) node.scrollTop = scrollHeight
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
        const drift = readingTarget(row, anchor, matchedByMergedId) - nodeTop
        if (Math.abs(drift) > 0.5) {
          node.scrollTop += drift
          // Earlier indexed text may have added paragraphs before this one.
          // Save its new ordinal for the next live-to-history handoff.
          const block = anchor.block
          const element = block?.element.deref()
          if (block && element && row.contains(element)) {
            const blocks = Array.from(row.querySelectorAll(readingBlocks))
            block.index = blocks.indexOf(element)
            block.fromEnd = Math.max(0, blocks.length - 1 - block.index)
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
    const follow = distanceFromBottom(node) <= followTolerance
    this.place.top = node.scrollTop
    this.place.follow = follow
    this.place.anchor = follow ? undefined : capture(node)
    this.emitFollow()
  }

  private onLoad = (event: SyntheticEvent<HTMLElement>) => {
    if (event.target instanceof HTMLImageElement) this.restore(true)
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

  private onWheel = (event: WheelEvent<HTMLElement>) => {
    if (event.deltaY < 0) this.triggerNonScrollableEarlier()
  }

  private onKeyDown = (event: KeyboardEvent) => {
    if (event.key === 'PageUp' || event.key === 'Home') {
      this.triggerNonScrollableEarlier()
    }
  }

  breakFollowForEarlier = () => {
    const node = this.box.current
    if (!node) return
    this.place.follow = false
    this.place.anchor = capture(node)
    this.emitFollow()
  }

  isFollowing = (): boolean => this.place.follow

  isNearTop = (thresholdPx = DEFAULT_TOP_THRESHOLD_PX): boolean => {
    const node = this.box.current
    if (!node || this.place.follow) return false
    return node.scrollTop <= thresholdPx
  }

  jumpToBottom = () => {
    this.place.follow = true
    this.place.anchor = undefined
    this.emitFollow()
    this.restore(true)
  }

  render() {
    const { label, centered, children, place } = this.props
    return (
      <div ref={this.wrap} className={styles.wrap}>
        <section
          ref={this.box}
          className={cn(styles.conversation, centered && styles.centered)}
          aria-label={label}
          onScroll={this.onScroll}
          onWheel={this.onWheel}
          onLoadCapture={this.onLoad}
        >
          <ImageViewerScope
            key={place}
            focusTranscript={() => {
              const box = this.box.current
              if (!box || this.props.place !== place) return
              // Only a dismissed viewer whose trigger disappeared needs a focus target.
              box.tabIndex = -1
              box.addEventListener(
                'blur',
                () => box.removeAttribute('tabindex'),
                {
                  once: true,
                },
              )
              box.focus({ preventScroll: true })
            }}
          >
            {children}
          </ImageViewerScope>
        </section>
        <JumpToBottom
          visible={this.state.showJump}
          onClick={this.jumpToBottom}
        />
      </div>
    )
  }
}
