import { ArrowDown } from 'lucide-react'
import { Component, createRef, type ReactNode } from 'react'
import styles from './conversation.module.css'
import { ImageViewerScope } from './image-preview.tsx'

type Anchor = {
  id?: string
  run?: string
  previous?: Set<string>
  offset: number
  block?: {
    element: WeakRef<Element>
    source?: string
    index: number
    offset: number
  }
}
type Place = { top: number; follow: boolean; anchor?: Anchor }
const places = new Map<string, Place>()
const jumpDistance = 160

type ConversationProps = {
  label: string
  place: string
  centered?: boolean
  children: ReactNode
}

function distanceFromBottom(node: HTMLElement) {
  return node.scrollHeight - node.clientHeight - node.scrollTop
}

// A tool can collapse or an earlier text block can grow without moving the row.
// Track the mounted node without retaining detached transcripts in `places`.
// Source offsets survive unseen changes before commit. Keep the ordinal for
// unindexed history and for repeated indices across separate steps.
const readingBlocks = '[data-reading-text] > *'

function visibleBlock(
  row: HTMLElement,
  top: number,
  bottom: number,
): Anchor['block'] {
  const blocks = row.querySelectorAll(readingBlocks)
  for (const [index, element] of blocks.entries()) {
    const rect = element.getBoundingClientRect()
    if (rect.bottom <= top) continue
    if (rect.top >= bottom) break
    return {
      element: new WeakRef(element),
      source: element.getAttribute('data-source') ?? undefined,
      index,
      offset: rect.top - top,
    }
  }
}

/** Track the first visible message, including the individual parts of a native reply. */
function capture(node: HTMLElement): Anchor | undefined {
  const top = node.getBoundingClientRect().top
  for (const row of node.querySelectorAll<HTMLElement>(
    '[data-reading-id],[data-streaming]',
  )) {
    const rect = row.getBoundingClientRect()
    if (rect.bottom <= top) continue
    if (rect.top >= top + node.clientHeight) break
    const id = row.dataset.readingId
    const run = row.dataset.run
    const previous =
      !id && run
        ? new Set(
            Array.from(
              node.querySelectorAll<HTMLElement>(
                `[data-run="${CSS.escape(run)}"][data-reading-id]`,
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
      block: visibleBlock(row, top, top + node.clientHeight),
    }
  }
}

function readingTarget(row: HTMLElement, anchor: Anchor) {
  const block = anchor.block
  if (block) {
    let element = block.element.deref()
    if (!element || !row.contains(element)) {
      const blocks = Array.from(row.querySelectorAll(readingBlocks))
      if (block.source) {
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
  private box = createRef<HTMLElement>()
  private place: Place = { top: 0, follow: true }
  private observer?: ResizeObserver
  private children?: MutationObserver

  componentDidMount() {
    const node = this.box.current!
    const observer = new ResizeObserver(() => this.restore())
    this.observer = observer
    observer.observe(node)
    for (const child of node.children) observer.observe(child)
    this.children = new MutationObserver((records) => {
      for (const record of records) {
        for (const child of record.removedNodes)
          if (child instanceof Element) observer.unobserve(child)
        for (const child of record.addedNodes)
          if (child instanceof Element) observer.observe(child)
      }
    })
    this.children.observe(node, { childList: true })
    this.open()
  }

  componentWillUnmount() {
    this.children?.disconnect()
    this.observer?.disconnect()
  }

  getSnapshotBeforeUpdate() {
    // A scroll event may still be queued when a delta arrives.
    this.readScroll()
    return null
  }

  componentDidUpdate(previous: ConversationProps) {
    if (previous.place !== this.props.place) this.open()
    else this.restore()
  }

  private open() {
    this.place = places.get(this.props.place) ?? { top: 0, follow: true }
    places.set(this.props.place, this.place)
    this.box.current!.scrollTop = this.place.top
    this.restore()
  }

  private restore() {
    const node = this.box.current
    if (!node) return
    const { follow, anchor } = this.place
    if (follow) node.scrollTop = node.scrollHeight
    else if (anchor) {
      const row = anchor.id
        ? node.querySelector<HTMLElement>(
            `[data-reading-id="${CSS.escape(anchor.id)}"]`,
          )
        : anchor.run
          ? Array.from(
              node.querySelectorAll<HTMLElement>(
                `[data-run="${CSS.escape(anchor.run)}"]`,
              ),
            ).find(
              (r) =>
                !r.dataset.readingId ||
                !anchor.previous?.has(r.dataset.readingId),
            )
          : null
      if (row) {
        const drift =
          readingTarget(row, anchor) - node.getBoundingClientRect().top
        if (Math.abs(drift) > 0.5) {
          node.scrollTop += drift
          // Earlier indexed text may have added paragraphs before this one.
          // Save its new ordinal for the next live-to-history handoff.
          const block = anchor.block
          const element = block?.element.deref()
          if (block && element && row.contains(element)) {
            block.index = Array.from(
              row.querySelectorAll(readingBlocks),
            ).indexOf(element)
          }
        }
        if (row.dataset.readingId) anchor.id = row.dataset.readingId
      }
    }
    this.place.top = node.scrollTop
    this.updateJump()
  }

  private updateJump() {
    const showJump = distanceFromBottom(this.box.current!) > jumpDistance
    if (this.state.showJump !== showJump) this.setState({ showJump })
  }

  private readScroll() {
    const node = this.box.current!
    if (node.scrollTop === this.place.top) return
    const follow = distanceFromBottom(node) <= 1
    this.place.top = node.scrollTop
    this.place.follow = follow
    this.place.anchor = follow ? undefined : capture(node)
  }

  private onScroll = () => {
    this.readScroll()
    this.updateJump()
  }

  jumpToBottom = () => {
    this.place.follow = true
    this.place.anchor = undefined
    this.restore()
  }

  render() {
    const { label, centered, children, place } = this.props
    return (
      <div className={styles.wrap}>
        <section
          ref={this.box}
          className={[styles.conversation, centered ? styles.centered : '']
            .filter(Boolean)
            .join(' ')}
          aria-label={label}
          onScroll={this.onScroll}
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
        {this.state.showJump ? (
          <button
            type="button"
            className={styles.jumpBottom}
            aria-label="Jump to bottom"
            onClick={this.jumpToBottom}
          >
            <ArrowDown size={13} aria-hidden="true" />
            <span>Jump to bottom</span>
          </button>
        ) : null}
      </div>
    )
  }
}
