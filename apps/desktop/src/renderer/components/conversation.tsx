import { ArrowDown } from 'lucide-react'
import { Component, createRef, type ReactNode, type UIEvent } from 'react'
import styles from './conversation.module.css'

/** Where each conversation was left, so switching projects or sessions keeps its place. */
const places = new Map<string, number>()
const followDistance = 48
const jumpDistance = 160

type ConversationProps = {
  label: string
  place: string
  /** Centers messages in a 720px reading column while keeping the scrollbar at the pane edge. */
  centered?: boolean
  children: ReactNode
}

type ConversationState = { showJump: boolean }

function distanceFromBottom(node: HTMLElement) {
  return node.scrollHeight - node.clientHeight - node.scrollTop
}

/** The conversation opens at its saved place or newest turn and follows from near the bottom. */
export class Conversation extends Component<
  ConversationProps,
  ConversationState,
  boolean
> {
  state: ConversationState = { showJump: false }
  private box = createRef<HTMLElement>()

  componentDidMount() {
    this.restorePlace()
  }

  getSnapshotBeforeUpdate() {
    // The scroll event can still be pending, and this update can grow the transcript.
    // Measure the live position against the old content before React changes the DOM.
    const node = this.box.current
    return node !== null && distanceFromBottom(node) <= followDistance
  }

  componentDidUpdate(
    previous: ConversationProps,
    _state: ConversationState,
    follow: boolean,
  ) {
    if (previous.place !== this.props.place) this.restorePlace()
    else if (follow) {
      const node = this.box.current
      if (node) node.scrollTop = node.scrollHeight
    }
  }

  private restorePlace() {
    const node = this.box.current
    if (!node) return
    node.scrollTop = places.get(this.props.place) ?? node.scrollHeight
    const distance = distanceFromBottom(node)
    if (distance <= followDistance) node.scrollTop = node.scrollHeight
    this.setShowJump(distance > jumpDistance)
  }

  private setShowJump(showJump: boolean) {
    this.setState((state) =>
      state.showJump === showJump ? null : { showJump },
    )
  }

  private onScroll = (event: UIEvent<HTMLElement>) => {
    const node = event.currentTarget
    places.set(this.props.place, node.scrollTop)
    this.setShowJump(distanceFromBottom(node) > jumpDistance)
  }

  private jumpToBottom = () => {
    const node = this.box.current
    if (!node) return
    this.setShowJump(false)
    node.scrollTo({ top: node.scrollHeight, behavior: 'smooth' })
  }

  render() {
    const { label, centered, children } = this.props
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
          {children}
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
