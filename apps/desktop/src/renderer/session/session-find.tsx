import { ChevronDown, ChevronUp, X } from 'lucide-react'
import { AnimatePresence, motion, useReducedMotion } from 'motion/react'
import {
  type RefObject,
  useCallback,
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useRef,
  useState,
} from 'react'
import { velaMotion } from '../ui/motion.ts'
import { styles } from './session-view-styles.ts'

const HIGHLIGHT_ALL = 'vela-find'
const HIGHLIGHT_CURRENT = 'vela-find-current'
const MAX_MATCHES = 2000

type TextMatchSpan = { start: number; end: number }

function foldForFind(text: string): {
  folded: string
  starts: number[]
  ends: number[]
} {
  let folded = ''
  const starts: number[] = []
  const ends: number[] = []
  let sourceOffset = 0
  let prevPlainI = false
  for (const codePoint of text) {
    const nextOffset = sourceOffset + codePoint.length
    if (prevPlainI && codePoint === '\u0307') {
      ends[ends.length - 1] = nextOffset
      prevPlainI = false
      sourceOffset = nextOffset
      continue
    }
    prevPlainI = codePoint === 'i' || codePoint === 'I'
    // İ (U+0130) lowercases to i + U+0307 in JS; fold it to plain i so lowercase queries match it.
    const piece = codePoint === '\u0130' ? 'i' : codePoint.toLowerCase()
    for (let i = 0; i < piece.length; i++) {
      starts.push(sourceOffset)
      ends.push(nextOffset)
    }
    folded += piece
    sourceOffset = nextOffset
  }
  return { folded, starts, ends }
}

/**
 * Returns every non-overlapping case-insensitive match of `needle` inside `haystack`
 * as original UTF-16 spans. Case folding can change string length (for example İ
 * U+0130 and i/I + U+0307 fold to plain i), so folded match indices map back to the
 * source code point boundaries.
 */
export function findTextMatches(
  haystack: string,
  needle: string,
): TextMatchSpan[] {
  if (!needle) return []
  const { folded: lower, starts, ends } = foldForFind(haystack)
  const target = foldForFind(needle).folded
  const spans: TextMatchSpan[] = []
  let from = 0
  while (from <= lower.length - target.length) {
    const at = lower.indexOf(target, from)
    if (at < 0) break
    spans.push({
      start: starts[at]!,
      end: ends[at + target.length - 1]!,
    })
    from = at + target.length
    if (spans.length >= MAX_MATCHES) break
  }
  return spans
}

function clearHighlights(root: HTMLElement | null) {
  if (typeof CSS !== 'undefined' && CSS.highlights) {
    CSS.highlights.delete(HIGHLIGHT_ALL)
    CSS.highlights.delete(HIGHLIGHT_CURRENT)
  }
  if (!root) return
  for (const el of root.querySelectorAll(
    '[data-find-match],[data-find-current]',
  )) {
    el.removeAttribute('data-find-match')
    el.removeAttribute('data-find-current')
  }
}

function collectRanges(container: HTMLElement, query: string): Range[] {
  if (!query) return []
  const ranges: Range[] = []
  const walker = document.createTreeWalker(container, NodeFilter.SHOW_TEXT, {
    acceptNode(node) {
      const parent = node.parentElement
      if (!parent) return NodeFilter.FILTER_REJECT
      if (
        parent.closest(
          '[data-message-actions],[data-turn-header],[data-history-control],script,style,noscript',
        )
      ) {
        return NodeFilter.FILTER_REJECT
      }
      return node.nodeValue ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_SKIP
    },
  })
  let current = walker.nextNode()
  while (current && ranges.length < MAX_MATCHES) {
    const text = current.nodeValue ?? ''
    for (const { start, end } of findTextMatches(text, query)) {
      const range = document.createRange()
      range.setStart(current, start)
      range.setEnd(current, end)
      ranges.push(range)
      if (ranges.length >= MAX_MATCHES) break
    }
    current = walker.nextNode()
  }
  return ranges
}

function scrollRangeIntoView(container: HTMLElement, range: Range) {
  const boxRect = container.getBoundingClientRect()
  const rangeRect = range.getBoundingClientRect()
  if (rangeRect.height > 0 || rangeRect.width > 0) {
    if (
      rangeRect.top < boxRect.top + 48 ||
      rangeRect.bottom > boxRect.bottom - 24
    ) {
      const delta =
        rangeRect.top - boxRect.top - (boxRect.height - rangeRect.height) / 2
      container.scrollTop += delta
    }
    return
  }
  const el =
    range.startContainer instanceof Element
      ? range.startContainer
      : range.startContainer.parentElement
  el?.scrollIntoView({ block: 'center' })
}

/**
 * Floating in-session find bar backed by the CSS Custom Highlight API so matches never
 * mutate the transcript DOM or interfere with Conversation scroll anchoring.
 */
export function SessionFindBar({
  open = true,
  containerRef,
  contentVersion,
  focusSeq,
  hasEarlier = false,
  onClose,
}: {
  open?: boolean
  containerRef: RefObject<HTMLElement | null>
  contentVersion: string | number
  focusSeq: number
  hasEarlier?: boolean
  onClose: () => void
}) {
  const reduced = useReducedMotion() ?? false
  const [query, setQuery] = useState('')
  const [matchCount, setMatchCount] = useState(0)
  const [activeIndex, setActiveIndex] = useState(0)
  const inputRef = useRef<HTMLInputElement>(null)
  const rangesRef = useRef<Range[]>([])
  const activeIndexRef = useRef(0)
  const lastTermRef = useRef('')
  const openRef = useRef(open)
  const term = query.trim()

  useLayoutEffect(() => {
    openRef.current = open
  }, [open])

  const applyActive = useCallback(
    (ranges: Range[], index: number, scroll: boolean) => {
      const root = containerRef.current
      const box = root?.querySelector<HTMLElement>(
        'section[aria-label="Session messages"]',
      )
      if (!box) return
      for (const el of box.querySelectorAll('[data-find-current]')) {
        el.removeAttribute('data-find-current')
      }
      const active = ranges[index]
      if (
        typeof CSS !== 'undefined' &&
        CSS.highlights &&
        typeof Highlight !== 'undefined'
      ) {
        if (active) CSS.highlights.set(HIGHLIGHT_CURRENT, new Highlight(active))
        else CSS.highlights.delete(HIGHLIGHT_CURRENT)
      }
      if (active) {
        const host =
          (active.startContainer instanceof Element
            ? active.startContainer
            : active.startContainer.parentElement
          )?.closest('[data-reading-id]') ?? null
        host?.setAttribute('data-find-current', 'true')
        if (scroll) scrollRangeIntoView(box, active)
      }
    },
    [containerRef],
  )

  useEffect(() => {
    void focusSeq
    if (!open) return
    const input = inputRef.current
    if (!input) return
    input.focus({ preventScroll: true })
    input.select()
  }, [open, focusSeq])

  useEffect(() => {
    void contentVersion
    const root = containerRef.current
    const box =
      root?.querySelector<HTMLElement>(
        'section[aria-label="Session messages"]',
      ) ?? null
    clearHighlights(box)
    if (!open || !box || !term) {
      rangesRef.current = []
      lastTermRef.current = ''
      activeIndexRef.current = 0
      setMatchCount(0)
      setActiveIndex(0)
      if (!open) setQuery('')
      return
    }
    const ranges = collectRanges(box, term)
    rangesRef.current = ranges
    for (const range of ranges) {
      const host =
        (range.startContainer instanceof Element
          ? range.startContainer
          : range.startContainer.parentElement
        )?.closest('[data-reading-id]') ?? null
      host?.setAttribute('data-find-match', 'true')
    }
    if (
      typeof CSS !== 'undefined' &&
      CSS.highlights &&
      typeof Highlight !== 'undefined' &&
      ranges.length > 0
    ) {
      CSS.highlights.set(HIGHLIGHT_ALL, new Highlight(...ranges))
    }
    setMatchCount(ranges.length)
    const termChanged = lastTermRef.current !== term
    lastTermRef.current = term
    const next =
      ranges.length === 0
        ? 0
        : termChanged
          ? 0
          : Math.min(activeIndexRef.current, ranges.length - 1)
    activeIndexRef.current = next
    setActiveIndex(next)
    applyActive(ranges, next, ranges.length > 0 && termChanged)
  }, [applyActive, containerRef, contentVersion, open, term])

  const handleDocumentEscape = useEffectEvent((event: KeyboardEvent) => {
    if (event.key !== 'Escape' || event.defaultPrevented || event.isComposing) {
      return
    }
    if (document.querySelector('[popover]:popover-open')) return
    const root = containerRef.current
    const hostDialog = root?.closest('[role="dialog"]')
    const openDialogs = document.querySelectorAll(
      '[role="dialog"][data-state="open"]',
    )
    const topDialog = openDialogs.item(openDialogs.length - 1)
    if (topDialog && topDialog !== hostDialog) return
    const target = event.target instanceof Element ? event.target : null
    const activeSession = target?.closest('[data-session-view]')
    if (
      activeSession &&
      activeSession !== root &&
      activeSession.querySelector('search[aria-label="Find in session"]')
    ) {
      return
    }
    event.preventDefault()
    onClose()
  })

  useEffect(() => {
    if (!open) return
    const onKeyDown = (event: KeyboardEvent) => handleDocumentEscape(event)
    document.addEventListener('keydown', onKeyDown)
    return () => document.removeEventListener('keydown', onKeyDown)
  }, [open])

  useEffect(() => {
    const root = containerRef.current
    return () => {
      const box =
        root?.querySelector<HTMLElement>(
          'section[aria-label="Session messages"]',
        ) ?? null
      clearHighlights(box)
    }
  }, [containerRef])

  const step = (delta: -1 | 1) => {
    const ranges = rangesRef.current
    if (ranges.length === 0) return
    const next =
      (activeIndexRef.current + delta + ranges.length) % ranges.length
    activeIndexRef.current = next
    setActiveIndex(next)
    applyActive(ranges, next, true)
  }

  const counter = term
    ? matchCount > 0
      ? `${activeIndex + 1} of ${matchCount}`
      : '0 of 0'
    : ''

  return (
    <AnimatePresence>
      {open ? (
        <motion.search
          key="session-find"
          className={styles.findBar}
          aria-label="Find in session"
          onKeyDown={(event) => {
            if (
              !openRef.current ||
              event.defaultPrevented ||
              event.nativeEvent.isComposing ||
              event.key === 'Process'
            ) {
              return
            }
            if (event.key === 'Escape') {
              event.preventDefault()
              event.stopPropagation()
              onClose()
            }
          }}
          initial={reduced ? { opacity: 0 } : { opacity: 0, y: -8 }}
          animate={{ opacity: 1, y: 0, pointerEvents: 'unset' }}
          exit={
            reduced
              ? {
                  opacity: 0,
                  pointerEvents: 'none',
                  transition: velaMotion.instant,
                }
              : {
                  opacity: 0,
                  y: -4,
                  pointerEvents: 'none',
                  transition: {
                    duration: 0.115,
                    ease: [...velaMotion.ease.standard],
                  },
                }
          }
          transition={
            reduced
              ? velaMotion.instant
              : {
                  duration: velaMotion.duration.fast,
                  ease: [...velaMotion.ease.standard],
                }
          }
          style={
            hasEarlier
              ? { flexWrap: 'wrap', rowGap: 2, paddingBottom: 6 }
              : undefined
          }
        >
          <input
            ref={inputRef}
            type="text"
            className={styles.findInput}
            aria-label="Find in session"
            placeholder="Find in session…"
            value={query}
            onChange={(event) => {
              setActiveIndex(0)
              setQuery(event.target.value)
            }}
            onKeyDown={(event) => {
              if (event.nativeEvent.isComposing || event.key === 'Process')
                return
              if (event.key === 'Enter') {
                event.preventDefault()
                step(event.shiftKey ? -1 : 1)
              }
            }}
          />
          {counter ? (
            <span className={styles.findCount} role="status" aria-live="polite">
              {counter}
            </span>
          ) : null}
          <button
            type="button"
            className={styles.findBtn}
            aria-label="Previous match"
            title="Previous match (Shift+Enter)"
            disabled={matchCount === 0}
            onClick={() => step(-1)}
          >
            <ChevronUp size={14} aria-hidden="true" />
          </button>
          <button
            type="button"
            className={styles.findBtn}
            aria-label="Next match"
            title="Next match (Enter)"
            disabled={matchCount === 0}
            onClick={() => step(1)}
          >
            <ChevronDown size={14} aria-hidden="true" />
          </button>
          <button
            type="button"
            className={styles.findBtn}
            aria-label="Close find"
            title="Close (Esc)"
            onClick={onClose}
          >
            <X size={14} aria-hidden="true" />
          </button>
          {hasEarlier ? (
            <span
              className={styles.findCount}
              style={{ flexBasis: '100%', paddingInline: 0 }}
            >
              Loaded only · ⌘K for all
            </span>
          ) : null}
        </motion.search>
      ) : null}
    </AnimatePresence>
  )
}
