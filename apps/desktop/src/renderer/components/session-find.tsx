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
import type { HerdrTranscriptSearchAnchor } from '../../shared/herdr.ts'
import { useI18n } from '../i18n.tsx'
import { velaMotion } from '../ui/motion.ts'
import { useOverlayLayer } from '../ui/overlay-stack.ts'
import {
  evaluateFindAutoPage,
  FIND_AUTO_PAGE_MAX_PAGES,
  FIND_AUTO_PAGE_MAX_STALLS,
  FIND_AUTO_PAGE_TIMEOUT_MS,
  FIND_MAX_MATCHES,
  type FindMatchAnchor,
  findTextMatches,
  hasUsableFindAnchor,
  isNearBottomForFind,
  parseMergedReadingIds,
  resolveAnchoredFindMatchIndex,
  resolveInitialFindIndex,
  resolvePreservedFindIndex,
} from './session-find-anchor.ts'

export {
  type FindMatchAnchor,
  findTextMatches,
  isNearBottomForFind,
  resolveInitialFindIndex,
  resolvePreservedFindIndex,
}

const styles = {
  findBar:
    'vela-session-find-bar z-[6] flex items-center gap-1 max-w-[min(320px,calc(100%-32px))] py-1 pr-[6px] pl-[10px] border-0 rounded-inner bg-popover backdrop-blur-[28px] backdrop-saturate-[1.8] shadow-popover',
  findInput:
    'flex-[1_1_140px] min-w-[80px] h-6 p-0 border-0 bg-transparent text-ink text-[length:var(--vela-text-xs)] outline-none placeholder:text-subtle',
  findCount:
    'flex-none px-1 text-subtle text-[11px] tabular-nums whitespace-nowrap',
  findBtn:
    'grid flex-none place-items-center size-6 p-0 border-0 rounded-[var(--vela-radius-sm)] bg-transparent text-muted cursor-default [&:hover:not(:disabled)]:bg-fill-quiet [&:hover:not(:disabled)]:text-ink disabled:opacity-40',
} as const

const HIGHLIGHT_ALL = 'vela-find'
const HIGHLIGHT_CURRENT = 'vela-find-current'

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

function collectRanges(
  container: HTMLElement,
  query: string,
): { ranges: Range[]; anchors: FindMatchAnchor[] } {
  if (!query) return { ranges: [], anchors: [] }
  const ranges: Range[] = []
  const anchors: FindMatchAnchor[] = []
  const readingCounts = new Map<string, number>()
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
  const hostTextCache = new WeakMap<HTMLElement, string>()
  const hostMergedCache = new WeakMap<
    HTMLElement,
    readonly string[] | undefined
  >()
  let current = walker.nextNode()
  while (current && ranges.length < FIND_MAX_MATCHES) {
    const text = current.nodeValue ?? ''
    const parentEl =
      current instanceof Element ? current : current.parentElement
    const host =
      parentEl?.closest<HTMLElement>('[data-reading-id],[data-reading-ids]') ??
      null
    const readingId = host?.getAttribute('data-reading-id') ?? null
    let mergedReadingIds: readonly string[] | undefined
    let hostText: string | null = null
    if (host) {
      if (hostMergedCache.has(host)) {
        mergedReadingIds = hostMergedCache.get(host)
      } else {
        mergedReadingIds = parseMergedReadingIds(
          host.getAttribute('data-reading-ids') ??
            host
              .closest<HTMLElement>('[data-reading-ids]')
              ?.getAttribute('data-reading-ids'),
        )
        hostMergedCache.set(host, mergedReadingIds)
      }
      if (hostTextCache.has(host)) {
        hostText = hostTextCache.get(host) ?? null
      } else {
        hostText = host.textContent ?? ''
        hostTextCache.set(host, hostText)
      }
    } else if (parentEl) {
      hostText = parentEl.textContent ?? null
    }
    for (const { start, end } of findTextMatches(text, query)) {
      const range = document.createRange()
      range.setStart(current, start)
      range.setEnd(current, end)
      ranges.push(range)
      const count = readingId !== null ? (readingCounts.get(readingId) ?? 0) : 0
      if (readingId !== null) readingCounts.set(readingId, count + 1)
      anchors.push({
        readingId,
        occurrenceInReading: count,
        ...(mergedReadingIds ? { mergedReadingIds } : {}),
        ...(hostText !== null ? { hostText } : {}),
      })
      if (ranges.length >= FIND_MAX_MATCHES) break
    }
    current = walker.nextNode()
  }
  return { ranges, anchors }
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
  initialAnchor,
  initialQuerySeq = 0,
  preferLatest = false,
  loadingInitial = false,
  hasEarlier = false,
  loadingEarlier = false,
  onLoadEarlier,
  autoPageTimeoutMs = FIND_AUTO_PAGE_TIMEOUT_MS,
  autoPageMaxPages = FIND_AUTO_PAGE_MAX_PAGES,
  onClose,
}: {
  open?: boolean
  containerRef: RefObject<HTMLElement | null>
  contentVersion: string | number
  focusSeq: number
  initialQuery?: string
  initialAnchor?: HerdrTranscriptSearchAnchor
  initialQuerySeq?: number
  preferLatest?: boolean
  loadingInitial?: boolean
  hasEarlier?: boolean
  loadingEarlier?: boolean
  onLoadEarlier?: () => Promise<void> | void
  autoPageTimeoutMs?: number
  autoPageMaxPages?: number
  onClose: () => void
}) {
  const { t } = useI18n()
  const reduced = useReducedMotion() ?? false
  const findId = useId()
  const [query, setQuery] = useState(initialQuery ?? '')
  const [matchCount, setMatchCount] = useState(0)
  const [activeIndex, setActiveIndex] = useState(0)
  const [searchingEarlier, setSearchingEarlier] = useState(false)
  const [autoPageTick, setAutoPageTick] = useState(0)
  const inputRef = useRef<HTMLInputElement>(null)
  const rangesRef = useRef<Range[]>([])
  const anchorsRef = useRef<FindMatchAnchor[]>([])
  const activeAnchorRef = useRef<FindMatchAnchor | null>(null)
  const targetAnchorRef = useRef<HerdrTranscriptSearchAnchor | undefined>(
    initialQuery?.trim() ? initialAnchor : undefined,
  )
  const activeIndexRef = useRef(0)
  const lastTermRef = useRef('')
  const pendingScrollRef = useRef(Boolean(initialQuery?.trim()))
  const lastInitSeqRef = useRef(initialQuerySeq)
  const startedNearBottomRef = useRef(false)
  const wasOpenRef = useRef(false)
  const openRef = useRef(open)
  const autoPageRef = useRef({
    active: Boolean(initialQuery?.trim() && (onLoadEarlier || loadingInitial)),
    startedAt: Date.now(),
    pagesLoaded: 0,
    stalls: 0,
    inFlight: false,
    pendingCompletion: false,
    versionAtRequest: contentVersion,
  })
  const autoPageTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const term = query.trim()

  const cancelAutoPaging = useCallback(() => {
    autoPageRef.current.active = false
    autoPageRef.current.inFlight = false
    autoPageRef.current.pendingCompletion = false
    if (autoPageTimerRef.current !== null) {
      clearTimeout(autoPageTimerRef.current)
      autoPageTimerRef.current = null
    }
    setSearchingEarlier(false)
  }, [])

  useLayoutEffect(() => {
    openRef.current = open
  }, [open])

  useEffect(() => {
    if (initialQuerySeq === lastInitSeqRef.current) return
    lastInitSeqRef.current = initialQuerySeq
    if (initialQuery !== undefined) {
      setQuery(initialQuery)
      setActiveIndex(0)
      const trimmed = initialQuery.trim()
      pendingScrollRef.current = Boolean(trimmed)
      targetAnchorRef.current = trimmed ? initialAnchor : undefined
      if (trimmed && (onLoadEarlier || loadingInitial)) {
        autoPageRef.current = {
          active: true,
          startedAt: Date.now(),
          pagesLoaded: 0,
          stalls: 0,
          inFlight: false,
          pendingCompletion: false,
          versionAtRequest: contentVersion,
        }
        setAutoPageTick((n) => n + 1)
      } else {
        cancelAutoPaging()
      }
    }
  }, [
    initialQuery,
    initialAnchor,
    initialQuerySeq,
    loadingInitial,
    onLoadEarlier,
    contentVersion,
    cancelAutoPaging,
  ])

  const applyActive = useCallback(
    (ranges: Range[], index: number, scroll: boolean) => {
      const box = findScrollBox(containerRef.current)
      if (!box) return
      for (const el of box.querySelectorAll('[data-find-current]')) {
        el.removeAttribute('data-find-current')
      }
      const active = ranges[index]
      activeAnchorRef.current = anchorsRef.current[index] ?? null
      if (
        typeof CSS !== 'undefined' &&
        CSS.highlights &&
        typeof Highlight !== 'undefined'
      ) {
        if (active) CSS.highlights.set(HIGHLIGHT_CURRENT, new Highlight(active))
        else CSS.highlights.delete(HIGHLIGHT_CURRENT)
      }
      if (active) {
        const startEl =
          active.startContainer instanceof Element
            ? active.startContainer
            : active.startContainer.parentElement
        const revealable = startEl?.closest<HTMLElement>(
          '[data-find-revealable="true"][hidden], [data-find-revealable="true"][data-open="false"]',
        )
        if (revealable) {
          revealable.dispatchEvent(new Event('vela:find-reveal'))
        }
        const host = startEl?.closest('[data-reading-id]') ?? null
        host?.setAttribute('data-find-current', 'true')
        if (scroll) {
          if (revealable && typeof requestAnimationFrame === 'function') {
            requestAnimationFrame(() => scrollRangeIntoView(box, active))
          } else {
            scrollRangeIntoView(box, active)
          }
        }
      }
    },
    [containerRef],
  )

  const syncMatches = useCallback(
    (currentTerm: string, allowScrollOnTermChange: boolean) => {
      const box = findScrollBox(containerRef.current)
      clearHighlights(box)
      if (!openRef.current || !box || !currentTerm) {
        rangesRef.current = []
        anchorsRef.current = []
        activeAnchorRef.current = null
        lastTermRef.current = ''
        activeIndexRef.current = 0
        setMatchCount(0)
        setActiveIndex(0)
        return
      }
      const { ranges, anchors } = collectRanges(box, currentTerm)
      rangesRef.current = ranges
      anchorsRef.current = anchors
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
      const termChanged = lastTermRef.current !== currentTerm
      if (termChanged && lastTermRef.current === '') {
        startedNearBottomRef.current = isNearBottomForFind(
          box.scrollTop,
          box.clientHeight,
          box.scrollHeight,
        )
      }
      lastTermRef.current = currentTerm
      if (termChanged) pendingScrollRef.current = true
      const shouldInitialScroll = termChanged || pendingScrollRef.current
      const targetAnchor = targetAnchorRef.current
      const hasAnchor = hasUsableFindAnchor(targetAnchor)
      const anchoredIndex =
        shouldInitialScroll && hasAnchor
          ? resolveAnchoredFindMatchIndex(anchors, targetAnchor)
          : -1
      const autoPagePending =
        autoPageRef.current.active &&
        (loadingInitial || (hasEarlier && Boolean(onLoadEarlier))) &&
        (hasAnchor ? anchoredIndex < 0 : ranges.length === 0)
      if (shouldInitialScroll && anchoredIndex >= 0) {
        targetAnchorRef.current = undefined
        cancelAutoPaging()
      } else if (shouldInitialScroll && !hasAnchor && ranges.length > 0) {
        cancelAutoPaging()
      }
      const shouldScroll =
        !autoPagePending &&
        ranges.length > 0 &&
        allowScrollOnTermChange &&
        shouldInitialScroll
      const next = shouldInitialScroll
        ? anchoredIndex >= 0
          ? anchoredIndex
          : resolveInitialFindIndex(
              ranges.length,
              preferLatest || startedNearBottomRef.current,
            )
        : resolvePreservedFindIndex(
            anchors,
            activeAnchorRef.current,
            activeIndexRef.current,
          )
      if (shouldScroll) pendingScrollRef.current = false
      activeIndexRef.current = next
      setActiveIndex(next)
      applyActive(ranges, next, shouldScroll)
      return { matchCount: ranges.length, anchoredIndex, hasAnchor }
    },
    [
      applyActive,
      cancelAutoPaging,
      containerRef,
      hasEarlier,
      loadingInitial,
      onLoadEarlier,
      preferLatest,
    ],
  )

  useEffect(() => {
    void focusSeq
    if (!open) {
      wasOpenRef.current = false
      return
    }
    if (!wasOpenRef.current) {
      const box = findScrollBox(containerRef.current)
      startedNearBottomRef.current = box
        ? isNearBottomForFind(box.scrollTop, box.clientHeight, box.scrollHeight)
        : false
    }
    wasOpenRef.current = true
    const input = inputRef.current
    if (!input) return
    input.focus({ preventScroll: true })
    input.select()
  }, [open, focusSeq, containerRef])

  useEffect(() => {
    void contentVersion
    void autoPageTick
    if (!open) {
      cancelAutoPaging()
      targetAnchorRef.current = undefined
      clearHighlights(findScrollBox(containerRef.current))
      rangesRef.current = []
      anchorsRef.current = []
      activeAnchorRef.current = null
      lastTermRef.current = ''
      activeIndexRef.current = 0
      setMatchCount(0)
      setActiveIndex(0)
      pendingScrollRef.current = false
      setQuery('')
      return
    }
    const synced = syncMatches(term, true)
    const pager = autoPageRef.current
    if (!pager.active || !term) return
    if (pager.pendingCompletion && !pager.inFlight && !loadingEarlier) {
      pager.pendingCompletion = false
      if (contentVersion === pager.versionAtRequest) {
        pager.stalls += 1
      } else {
        pager.stalls = 0
      }
    }
    const elapsedMs = Date.now() - pager.startedAt
    const decision = evaluateFindAutoPage({
      active: pager.active,
      open,
      loadingInitial,
      hasEarlier,
      loadingEarlier: loadingEarlier || pager.inFlight,
      hasLoadEarlier: Boolean(onLoadEarlier),
      matchCount: synced?.matchCount ?? 0,
      anchoredIndex: synced?.anchoredIndex ?? -1,
      hasAnchor:
        synced?.hasAnchor ?? hasUsableFindAnchor(targetAnchorRef.current),
      pagesLoaded: pager.pagesLoaded,
      stalls: pager.stalls,
      elapsedMs,
      maxPages: autoPageMaxPages,
      maxStalls: FIND_AUTO_PAGE_MAX_STALLS,
      timeoutMs: autoPageTimeoutMs,
    })
    if (decision === 'found') {
      cancelAutoPaging()
      return
    }
    if (decision === 'stop') {
      cancelAutoPaging()
      targetAnchorRef.current = undefined
      if ((synced?.matchCount ?? 0) > 0 && pendingScrollRef.current) {
        syncMatches(term, true)
      }
      return
    }
    setSearchingEarlier(true)
    if (autoPageTimerRef.current === null) {
      const remainingMs = Math.max(1, autoPageTimeoutMs - elapsedMs)
      autoPageTimerRef.current = setTimeout(() => {
        autoPageTimerRef.current = null
        if (!autoPageRef.current.active) return
        cancelAutoPaging()
        targetAnchorRef.current = undefined
        if (openRef.current && lastTermRef.current) {
          syncMatches(lastTermRef.current, true)
        }
      }, remainingMs)
    }
    if (decision !== 'load' || !onLoadEarlier) return
    pager.inFlight = true
    pager.pendingCompletion = true
    pager.pagesLoaded += 1
    pager.versionAtRequest = contentVersion
    void Promise.resolve(onLoadEarlier())
      .catch(() => {})
      .finally(() => {
        if (!autoPageRef.current.active) return
        autoPageRef.current.inFlight = false
        setAutoPageTick((n) => n + 1)
      })
  }, [
    autoPageMaxPages,
    autoPageTick,
    autoPageTimeoutMs,
    cancelAutoPaging,
    containerRef,
    contentVersion,
    hasEarlier,
    loadingEarlier,
    loadingInitial,
    onLoadEarlier,
    open,
    syncMatches,
    term,
  ])

  // Preserve CSS Custom Highlight API ranges and active match anchor across live streaming DOM updates.
  useEffect(() => {
    if (!open || !term || typeof MutationObserver === 'undefined') return
    const box = findScrollBox(containerRef.current)
    if (!box) return
    let rafId = 0
    const observer = new MutationObserver(() => {
      if (rafId !== 0) return
      rafId = requestAnimationFrame(() => {
        rafId = 0
        if (!openRef.current) return
        syncMatches(term, false)
      })
    })
    observer.observe(box, {
      childList: true,
      subtree: true,
      characterData: true,
    })
    return () => {
      observer.disconnect()
      if (rafId !== 0) cancelAnimationFrame(rafId)
    }
  }, [containerRef, open, syncMatches, term])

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
      cancelAutoPaging()
      clearHighlights(findScrollBox(root))
    }
  }, [cancelAutoPaging, containerRef])

  const step = (delta: -1 | 1) => {
    cancelAutoPaging()
    targetAnchorRef.current = undefined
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
            hasEarlier || searchingEarlier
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
              cancelAutoPaging()
              targetAnchorRef.current = undefined
              setActiveIndex(0)
              setQuery(event.target.value)
            }}
            onKeyDown={(event) => {
              if (
                event.nativeEvent.isComposing ||
                event.key === 'Process' ||
                event.keyCode === 229
              )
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
          {hasEarlier || searchingEarlier ? (
            <span
              className={styles.findCount}
              style={{ flexBasis: '100%', paddingInline: 0 }}
              data-find-searching-earlier={
                searchingEarlier ? 'true' : undefined
              }
            >
              {searchingEarlier
                ? t('chat.find.searchingEarlier')
                : t('chat.find.loadedOnly')}
            </span>
          ) : null}
        </motion.search>
      ) : null}
    </AnimatePresence>
  )
}
