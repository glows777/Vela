/**
 * Shared Markdown document preview stage used in both `<ArtifactsPanel />` and
 * `<FilesRichPreview />`:
 * - Renders Markdown via `ReplyText` (with inline Mermaid diagrams)
 * - Extracts `h1`–`h4` headings into a collapsible Paper & Ink `Outline` TOC
 *   popover (shown only when `>= 2` headings exist) with active scroll tracking
 *   and smooth click-to-jump
 * - When `onSendFeedback` is provided (`ArtifactsPanel`), selecting text opens
 *   a clamped floating `Comment` pill -> warm `--vela-note-paper`
 *   `<ArtifactCommentNote />` sending structured heading-anchored feedback
 */

import { ListTree, MessageSquarePlus } from 'lucide-react'
import { useReducedMotion } from 'motion/react'
import {
  type RefObject,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react'
import { ReplyText } from '../components/streaming-markdown.tsx'
import { errorMessage } from '../errors.ts'
import { useI18n } from '../i18n.tsx'
import { IntelligentUiContext } from '../intelligent-ui/index.ts'
import { cn } from '../ui/cn.ts'
import { useAnchoredPopover } from '../ui/dialog.tsx'
import {
  type ArtifactFeedbackOutcome,
  SessionArtifactsContext,
} from './artifact-context.tsx'
import { ArtifactCommentNote } from './artifact-stage-controls.tsx'
import {
  type ArtifactPickedElement,
  formatArtifactCommentMessage,
} from './artifact-types.ts'
import { useElementSize } from './use-artifact-stage-data.ts'

const HEADING_SELECTOR = 'h1, h2, h3, h4'
const SELECTION_PILL_WIDTH = 96
const SELECTION_PILL_HEIGHT = 28
const SELECTION_PILL_PAD = 8

export type MarkdownHeadingItem = {
  id: string
  index: number
  level: 1 | 2 | 3 | 4
  text: string
}

export type MarkdownArtifactStageProps = {
  source: string
  title: string
  artifactPath?: string
  onSendFeedback?: (
    text: string,
    mode?: 'send' | 'draft',
  ) => Promise<ArtifactFeedbackOutcome> | ArtifactFeedbackOutcome
  onNotice?: (message: string) => void
  /** Optional ref bound to the rendered prose container for Markdown Pop-out DOM capture. */
  contentElementRef?: RefObject<HTMLDivElement | null>
  /** Optional padding class override for the scroll body. */
  paddingClassName?: string
  /** Optional `data-*` attributes applied to the root stage container for test hooks. */
  dataAttributes?: Readonly<Record<string, string | undefined>>
}

/** Clamps the floating text-selection `Comment` pill cleanly within container bounds. */
export function computeMarkdownSelectionPillPosition(
  rect: { x: number; y: number; width: number; height: number },
  containerSize: { width: number; height: number },
): { left: number; top: number } {
  const maxLeft = Math.max(
    SELECTION_PILL_PAD,
    containerSize.width - SELECTION_PILL_WIDTH - SELECTION_PILL_PAD,
  )
  const maxTop = Math.max(
    SELECTION_PILL_PAD,
    containerSize.height - SELECTION_PILL_HEIGHT - SELECTION_PILL_PAD,
  )
  const centerX =
    rect.x + Math.max(0, rect.width) / 2 - SELECTION_PILL_WIDTH / 2
  const left = Math.max(SELECTION_PILL_PAD, Math.min(centerX, maxLeft))
  const aboveTop = rect.y - SELECTION_PILL_HEIGHT - 8
  const belowTop = rect.y + Math.max(rect.height, 16) + 8
  const top =
    aboveTop >= SELECTION_PILL_PAD
      ? Math.min(aboveTop, maxTop)
      : Math.max(SELECTION_PILL_PAD, Math.min(belowTop, maxTop))
  return { left: Math.round(left), top: Math.round(top) }
}

function findNearestPrecedingHeading(
  container: Element,
  targetNode: Node,
): string {
  let nearest: Element | null = null
  const headings = container.querySelectorAll(HEADING_SELECTOR)
  for (const heading of headings) {
    if (heading === targetNode || heading.contains(targetNode)) {
      nearest = heading
      break
    }
    const relation = heading.compareDocumentPosition(targetNode)
    if ((relation & Node.DOCUMENT_POSITION_FOLLOWING) !== 0) {
      nearest = heading
    } else {
      break
    }
  }
  if (!nearest) return 'document'
  const text = (nearest.textContent ?? '').replace(/\s+/g, ' ').trim()
  if (!text) return 'document'
  return `${nearest.tagName.toLowerCase()}: ${text.slice(0, 80)}`
}

export function MarkdownArtifactStage({
  source,
  title,
  artifactPath,
  onSendFeedback,
  onNotice,
  contentElementRef,
  paddingClassName = 'px-7 py-6',
  dataAttributes,
}: MarkdownArtifactStageProps) {
  const { t } = useI18n()
  const reduced = useReducedMotion() ?? false
  const {
    open: tocOpen,
    setOpen: setTocOpen,
    wrapRef: tocWrapRef,
    present: tocPresent,
    contentRef: tocContentRef,
  } = useAnchoredPopover()

  const stageRef = useRef<HTMLDivElement>(null)
  const scrollRef = useRef<HTMLDivElement>(null)
  const proseRef = useRef<HTMLDivElement>(null)
  const pillRef = useRef<HTMLButtonElement>(null)

  const [headings, setHeadings] = useState<MarkdownHeadingItem[]>([])
  const [activeHeadingIndex, setActiveHeadingIndex] = useState(0)
  const stageSize = useElementSize(stageRef)
  const [selectionDraft, setSelectionDraft] =
    useState<ArtifactPickedElement | null>(null)
  const selectionDraftRef = useRef<ArtifactPickedElement | null>(null)
  selectionDraftRef.current = selectionDraft
  const [activeNote, setActiveNote] = useState<ArtifactPickedElement | null>(
    null,
  )

  const setProseElement = useCallback(
    (node: HTMLDivElement | null) => {
      proseRef.current = node
      if (contentElementRef) {
        contentElementRef.current = node
      }
    },
    [contentElementRef],
  )

  const docKey = `${title}\0${source}`
  const prevDocKeyRef = useRef(docKey)
  if (prevDocKeyRef.current !== docKey) {
    prevDocKeyRef.current = docKey
    setSelectionDraft(null)
    setActiveNote(null)
    setActiveHeadingIndex(0)
    setTocOpen(false)
  }

  // Extract h1-h4 headings and assign stable scroll anchors after Markdown renders.
  useEffect(() => {
    const root = proseRef.current
    if (!root || source.trim().length === 0) {
      setHeadings([])
      return
    }
    const found: MarkdownHeadingItem[] = []
    const elements = root.querySelectorAll<HTMLElement>(HEADING_SELECTOR)
    let idx = 0
    for (const el of elements) {
      const text = (el.textContent ?? '').replace(/\s+/g, ' ').trim()
      if (!text) continue
      const parsedLevel = Number.parseInt(el.tagName.slice(1), 10)
      const level = (parsedLevel >= 1 && parsedLevel <= 4 ? parsedLevel : 2) as
        | 1
        | 2
        | 3
        | 4
      const id = `vela-md-heading-${idx}`
      el.dataset.mdHeadingIndex = String(idx)
      el.id = id
      el.style.scrollMarginTop = '24px'
      found.push({ id, index: idx, level, text })
      idx += 1
    }
    setHeadings(found)
    setActiveHeadingIndex(0)
  }, [source])

  const minHeadingLevel = useMemo(
    () =>
      headings.reduce<number>(
        (min, item) => Math.min(min, item.level),
        headings[0]?.level ?? 1,
      ),
    [headings],
  )

  // Track active section heading as the user scrolls.
  useEffect(() => {
    const scroller = scrollRef.current
    const root = proseRef.current
    if (!scroller || !root || headings.length < 2) return

    const syncActiveHeading = () => {
      const scrollerTop = scroller.getBoundingClientRect().top
      const nodes = root.querySelectorAll<HTMLElement>(
        '[data-md-heading-index]',
      )
      let current = 0
      for (const el of nodes) {
        const idx = Number.parseInt(el.dataset.mdHeadingIndex ?? '', 10)
        if (!Number.isFinite(idx)) continue
        if (el.getBoundingClientRect().top - scrollerTop <= 48) {
          current = idx
        } else {
          break
        }
      }
      setActiveHeadingIndex((prev) => (prev === current ? prev : current))
    }

    const onScroll = () => {
      syncActiveHeading()
    }

    syncActiveHeading()
    scroller.addEventListener('scroll', onScroll, { passive: true })
    return () => scroller.removeEventListener('scroll', onScroll)
  }, [headings])

  const readSelectionRef = useRef<(() => void) | null>(null)

  // Track non-empty text selections inside the Markdown container for floating Comment pill.
  useEffect(() => {
    if (!onSendFeedback) {
      readSelectionRef.current = null
      setSelectionDraft(null)
      return
    }

    const readSelection = () => {
      const prose = proseRef.current
      const stage = stageRef.current
      if (!prose || !stage) return
      const sel = window.getSelection()
      if (!sel || sel.isCollapsed || sel.rangeCount === 0) {
        setSelectionDraft(null)
        return
      }
      const range = sel.getRangeAt(0)
      if (
        !prose.contains(range.startContainer) ||
        !prose.contains(range.endContainer)
      ) {
        setSelectionDraft(null)
        return
      }
      const excerpt = sel.toString().replace(/\s+/g, ' ').trim()
      if (!excerpt) {
        setSelectionDraft(null)
        return
      }
      const rawRect = range.getBoundingClientRect()
      const rect =
        rawRect.width > 0 || rawRect.height > 0
          ? rawRect
          : range.getClientRects()[0]
      if (!rect) {
        setSelectionDraft(null)
        return
      }
      const stageRect = stage.getBoundingClientRect()
      if (rect.bottom < stageRect.top || rect.top > stageRect.bottom) {
        setSelectionDraft(null)
        return
      }
      const selector = findNearestPrecedingHeading(prose, range.startContainer)
      setSelectionDraft({
        selector,
        textExcerpt: excerpt.slice(0, 140),
        rect: {
          x: Math.round(rect.left - stageRect.left),
          y: Math.round(rect.top - stageRect.top),
          width: Math.round(rect.width),
          height: Math.round(rect.height),
        },
      })
    }

    const repositionSelection = () => {
      if (!selectionDraftRef.current) return
      readSelection()
    }

    readSelectionRef.current = repositionSelection

    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        selectionDraftRef.current = null
        setSelectionDraft(null)
        const sel = window.getSelection()
        if (
          sel &&
          !sel.isCollapsed &&
          sel.rangeCount > 0 &&
          proseRef.current?.contains(sel.getRangeAt(0).startContainer)
        ) {
          sel.removeAllRanges()
        }
      }
    }

    const onMouseDown = (event: MouseEvent) => {
      const target = event.target
      if (!(target instanceof Node)) return
      if (pillRef.current?.contains(target)) return
      if (proseRef.current?.contains(target)) return
      selectionDraftRef.current = null
      setSelectionDraft(null)
    }

    const scroller = scrollRef.current
    document.addEventListener('selectionchange', readSelection)
    scroller?.addEventListener('scroll', repositionSelection, { passive: true })
    window.addEventListener('keydown', onKeyDown)
    window.addEventListener('mousedown', onMouseDown)
    return () => {
      readSelectionRef.current = null
      document.removeEventListener('selectionchange', readSelection)
      scroller?.removeEventListener('scroll', repositionSelection)
      window.removeEventListener('keydown', onKeyDown)
      window.removeEventListener('mousedown', onMouseDown)
    }
  }, [onSendFeedback])

  // Re-sync floating selection pill rect when container dimensions change.
  useEffect(() => {
    if (stageSize.width > 0 && stageSize.height > 0) {
      readSelectionRef.current?.()
    }
  }, [stageSize.width, stageSize.height])

  const handleJumpToHeading = useCallback(
    (headingIndex: number) => {
      const root = proseRef.current
      if (!root) return
      const target = root.querySelector<HTMLElement>(
        `[data-md-heading-index="${headingIndex}"]`,
      )
      if (!target) return
      target.scrollIntoView({
        behavior: reduced ? 'auto' : 'smooth',
        block: 'start',
      })
      setActiveHeadingIndex(headingIndex)
      setTocOpen(false)
    },
    [reduced, setTocOpen],
  )

  const handleOpenSelectionComment = useCallback(() => {
    if (!selectionDraft) return
    setActiveNote(selectionDraft)
    setSelectionDraft(null)
    window.getSelection()?.removeAllRanges()
  }, [selectionDraft])

  const handleSubmitNote = useCallback(
    (comment: string) => {
      if (!activeNote || !onSendFeedback) return
      const payload = formatArtifactCommentMessage({
        artifactTitle: title,
        artifactPath,
        selector: activeNote.selector,
        textExcerpt: activeNote.textExcerpt,
        comment,
      })
      setActiveNote(null)
      void Promise.resolve(onSendFeedback(payload, 'send')).then(
        (outcome) =>
          onNotice?.(
            outcome === 'drafted'
              ? t('artifacts.feedback.drafted')
              : t('artifacts.feedback.sent'),
          ),
        (cause) => onNotice?.(errorMessage(cause)),
      )
    },
    [activeNote, artifactPath, onNotice, onSendFeedback, t, title],
  )

  const showToc = headings.length >= 2
  const pillPos =
    selectionDraft && !activeNote
      ? computeMarkdownSelectionPillPosition(selectionDraft.rect, stageSize)
      : null

  return (
    <div
      ref={stageRef}
      className="relative flex flex-1 flex-col min-h-0 overflow-hidden bg-paper"
      {...dataAttributes}
    >
      {showToc ? (
        <div
          ref={tocWrapRef}
          data-markdown-toc-control="true"
          className="absolute right-4 top-3 z-20"
        >
          <button
            type="button"
            data-markdown-toc-trigger="true"
            aria-haspopup="true"
            aria-expanded={tocOpen}
            onMouseDown={(event) => event.preventDefault()}
            onClick={() => setTocOpen((prev) => !prev)}
            className={cn(
              'inline-flex items-center gap-1.5 h-[26px] px-2.5 rounded-control border border-paper-edge bg-paper/92 backdrop-blur-[8px] text-[11.5px] font-medium shadow-tab cursor-default transition-colors duration-micro ease-standard',
              tocOpen
                ? 'border-border-strong bg-nav-selected text-on-nav-selected'
                : 'text-muted hover:bg-menu-hover hover:text-ink',
            )}
          >
            <ListTree size={13} aria-hidden="true" />
            <span>{t('artifacts.markdown.outline')}</span>
          </button>

          {tocPresent ? (
            <nav
              ref={tocContentRef}
              data-markdown-toc-popover="true"
              data-state={tocOpen ? 'open' : 'closed'}
              aria-hidden={!tocOpen || undefined}
              inert={!tocOpen}
              aria-label={t('artifacts.markdown.outlineAria')}
              className="vela-dropdown origin-top-right absolute right-0 top-[calc(100%+6px)] z-30 w-[264px] max-h-[340px] overflow-y-auto p-1 rounded-inner border border-paper-edge bg-paper shadow-popover"
            >
              {headings.map((item) => {
                const isActive = item.index === activeHeadingIndex
                const indentPx = Math.max(0, item.level - minHeadingLevel) * 12
                return (
                  <button
                    key={item.index}
                    type="button"
                    data-markdown-toc-item={item.index}
                    data-active={isActive ? 'true' : undefined}
                    aria-current={isActive ? 'location' : undefined}
                    title={item.text}
                    style={{ paddingLeft: `${8 + indentPx}px` }}
                    onClick={() => handleJumpToHeading(item.index)}
                    className={cn(
                      'flex w-full items-center pr-2 py-1.5 border-0 rounded-[var(--vela-radius-sm)] text-left text-[12px] leading-[1.35] cursor-default transition-colors duration-micro ease-standard',
                      isActive
                        ? 'bg-nav-selected text-on-nav-selected font-medium'
                        : 'bg-transparent text-muted hover:bg-menu-hover hover:text-ink',
                    )}
                  >
                    <span className="truncate">{item.text}</span>
                  </button>
                )
              })}
            </nav>
          ) : null}
        </div>
      ) : null}

      <IntelligentUiContext.Provider value={undefined}>
        <SessionArtifactsContext.Provider value={undefined}>
          <div
            ref={scrollRef}
            data-markdown-scroll="true"
            className={cn(
              'flex-1 min-h-0 overflow-y-auto bg-paper',
              paddingClassName,
              showToc && 'pt-11',
            )}
          >
            <div
              ref={setProseElement}
              className="mx-auto max-w-[720px] select-text"
            >
              <ReplyText text={source} live={false} allowMdx={false} />
            </div>
          </div>
        </SessionArtifactsContext.Provider>
      </IntelligentUiContext.Provider>

      {pillPos ? (
        <button
          ref={pillRef}
          type="button"
          data-markdown-selection-comment="true"
          aria-label={t('artifacts.markdown.commentSelectionAria')}
          style={{ left: `${pillPos.left}px`, top: `${pillPos.top}px` }}
          onMouseDown={(event) => event.preventDefault()}
          onClick={handleOpenSelectionComment}
          className="absolute z-20 inline-flex items-center gap-1.5 h-[28px] px-2.5 rounded-[var(--vela-radius-pill)] border border-paper-edge bg-note-paper text-[11.5px] font-medium text-note-ink shadow-popover cursor-default hover:border-border-strong transition-colors duration-micro ease-standard"
        >
          <MessageSquarePlus size={12.5} aria-hidden="true" />
          <span>{t('artifacts.markdown.commentSelection')}</span>
        </button>
      ) : null}

      {activeNote ? (
        <ArtifactCommentNote
          key={`${activeNote.selector}:${activeNote.rect.x}:${activeNote.rect.y}`}
          picked={activeNote}
          containerSize={stageSize}
          onCancel={() => setActiveNote(null)}
          onSubmit={handleSubmitNote}
        />
      ) : null}
    </div>
  )
}
