import { ChevronDown, ChevronUp, X } from 'lucide-react'
import { AnimatePresence, motion, useReducedMotion } from 'motion/react'
import {
  type RefObject,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
} from 'react'
import { useI18n } from '../i18n.tsx'
import { velaMotion } from '../ui/motion.ts'
import { useOverlayLayer } from '../ui/overlay-stack.ts'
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

const SCROLL_BOX_SELECTOR =
  'section[aria-label="Session messages"], [data-conversation-scroll="true"]'

function findScrollBox(root: HTMLElement | null): HTMLElement | null {
  return root?.querySelector<HTMLElement>(SCROLL_BOX_SELECTOR) ?? null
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
  initialQuery,
  initialQuerySeq = 0,
  preferLatest = false,
  hasEarlier = false,
  onClose,
}: {
  open?: boolean
  containerRef: RefObject<HTMLElement | null>
  contentVersion: string | number
  focusSeq: number
  initialQuery?: string
  initialQuerySeq?: number
  preferLatest?: boolean
  hasEarlier?: boolean
  onClose: () => void
}) {
  const { t } = useI18n()
  const reduced = useReducedMotion() ?? false
  const findId = useId()
  const [query, setQuery] = useState(initialQuery ?? '')
  const [matchCount, setMatchCount] = useState(0)
  const [activeIndex, setActiveIndex] = useState(0)
  const inputRef = useRef<HTMLInputElement>(null)
  const rangesRef = useRef<Range[]>([])
  const activeIndexRef = useRef(0)
  const lastTermRef = useRef('')
  const pendingScrollRef = useRef(Boolean(initialQuery?.trim()))
  const lastInitSeqRef = useRef(initialQuerySeq)
  const openRef = useRef(open)
  const term = query.trim()

  useLayoutEffect(() => {
    openRef.current = open
  }, [open])

  useEffect(() => {
    if (initialQuerySeq === lastInitSeqRef.current) return
    lastInitSeqRef.current = initialQuerySeq
    if (initialQuery !== undefined) {
      setQuery(initialQuery)
      setActiveIndex(0)
      pendingScrollRef.current = Boolean(initialQuery.trim())
    }
  }, [initialQuery, initialQuerySeq])

  const applyActive = useCallback(
    (ranges: Range[], index: number, scroll: boolean) => {
      const box = findScrollBox(containerRef.current)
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
    const box = findScrollBox(containerRef.current)
    clearHighlights(box)
    if (!open || !box || !term) {
      rangesRef.current = []
      lastTermRef.current = ''
      activeIndexRef.current = 0
      setMatchCount(0)
      setActiveIndex(0)
      if (!open) {
        pendingScrollRef.current = false
        setQuery('')
      }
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
    if (termChanged) pendingScrollRef.current = true
    const shouldScroll = ranges.length > 0 && pendingScrollRef.current
    const next =
      ranges.length === 0
        ? 0
        : shouldScroll
          ? preferLatest
            ? ranges.length - 1
            : 0
          : Math.min(activeIndexRef.current, ranges.length - 1)
    if (shouldScroll) pendingScrollRef.current = false
    activeIndexRef.current = next
    setActiveIndex(next)
    applyActive(ranges, next, shouldScroll)
  }, [applyActive, containerRef, contentVersion, open, preferLatest, term])

  useOverlayLayer({
    id: `session-find-${findId}`,
    kind: 'find',
    active: open,
    blocksAppShortcuts: false,
    canDismiss: (event) => {
      if (!openRef.current) return false
      const root = containerRef.current
      const hostDialog = root?.closest('[role="dialog"]')
      const openDialogs = document.querySelectorAll(
        '[role="dialog"][data-state="open"]:not([data-overlay-layer])',
      )
      const topDialog = openDialogs.item(openDialogs.length - 1)
      if (topDialog && topDialog !== hostDialog) return false
      const target = event.target instanceof Element ? event.target : null
      const activeSession = target?.closest('[data-session-view]')
      if (
        activeSession &&
        activeSession !== root &&
        activeSession.querySelector(
          '[data-session-find="true"], search[aria-label="Find in session"]',
        )
      ) {
        return false
      }
      return true
    },
    onDismiss: onClose,
  })

  useEffect(() => {
    const root = containerRef.current
    return () => {
      clearHighlights(findScrollBox(root))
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
      ? t('chat.find.counter', { current: activeIndex + 1, total: matchCount })
      : t('chat.find.counter', { current: 0, total: 0 })
    : ''

  return (
    <AnimatePresence>
      {open ? (
        <motion.search
          key="session-find"
          data-session-find="true"
          className={styles.findBar}
          aria-label={t('chat.find.aria')}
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
            aria-label={t('chat.find.aria')}
            placeholder={t('chat.find.placeholder')}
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
            aria-label={t('chat.find.prevAria')}
            title={t('chat.find.prevTitle')}
            disabled={matchCount === 0}
            onClick={() => step(-1)}
          >
            <ChevronUp size={14} aria-hidden="true" />
          </button>
          <button
            type="button"
            className={styles.findBtn}
            aria-label={t('chat.find.nextAria')}
            title={t('chat.find.nextTitle')}
            disabled={matchCount === 0}
            onClick={() => step(1)}
          >
            <ChevronDown size={14} aria-hidden="true" />
          </button>
          <button
            type="button"
            className={styles.findBtn}
            aria-label={t('chat.find.closeAria')}
            title={t('chat.find.closeTitle')}
            onClick={onClose}
          >
            <X size={14} aria-hidden="true" />
          </button>
          {hasEarlier ? (
            <span
              className={styles.findCount}
              style={{ flexBasis: '100%', paddingInline: 0 }}
            >
              {t('chat.find.loadedOnly')}
            </span>
          ) : null}
        </motion.search>
      ) : null}
    </AnimatePresence>
  )
}
