import {
  type RefObject,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from 'react'
import { cn } from './cn.ts'

const DEFAULT_FALLBACK_COLUMNS_PER_LINE = 96

const useIsomorphicLayoutEffect =
  typeof window === 'undefined' ? useEffect : useLayoutEffect

const CLAMP_CLASS: Record<1 | 2 | 3 | 4, string> = {
  1: 'line-clamp-1',
  2: 'line-clamp-2',
  3: 'line-clamp-3',
  4: 'line-clamp-4',
}

function isWideCodePoint(codePoint: number): boolean {
  return (
    codePoint >= 0x1100 &&
    (codePoint <= 0x115f ||
      codePoint === 0x2329 ||
      codePoint === 0x232a ||
      (codePoint >= 0x2e80 && codePoint <= 0xa4cf && codePoint !== 0x303f) ||
      (codePoint >= 0xac00 && codePoint <= 0xd7a3) ||
      (codePoint >= 0xf900 && codePoint <= 0xfaff) ||
      (codePoint >= 0xfe10 && codePoint <= 0xfe19) ||
      (codePoint >= 0xfe30 && codePoint <= 0xfe6f) ||
      (codePoint >= 0xff00 && codePoint <= 0xff60) ||
      (codePoint >= 0xffe0 && codePoint <= 0xffe6) ||
      (codePoint >= 0x1f300 && codePoint <= 0x1f9ff) ||
      (codePoint >= 0x20000 && codePoint <= 0x3fffd))
  )
}

/**
 * Estimates horizontal column width for CJK/emoji-aware fallback overflow checks when
 * real DOM layout is unavailable (e.g. SSR or unmounted measurement passes).
 */
export function estimateDisplayWidth(text: string): number {
  let width = 0
  for (const ch of text) {
    width += isWideCodePoint(ch.codePointAt(0) ?? 0) ? 2 : 1
  }
  return width
}

/**
 * Fallback overflow estimate used strictly when real DOM dimensions are unavailable
 * (`clientHeight === 0 && clientWidth === 0`). Real mounted views always rely on
 * `ResizeObserver` + `document.fonts` layout measurement.
 */
export function estimateTextOverflow(
  text: string,
  {
    maxLines = 1,
    columnsPerLine = DEFAULT_FALLBACK_COLUMNS_PER_LINE,
  }: {
    maxLines?: number
    columnsPerLine?: number
  } = {},
): boolean {
  if (!text) return false
  const clampedLines = Math.max(1, maxLines)
  const cols = Math.max(1, columnsPerLine)
  const paragraphs = text.split('\n')
  if (paragraphs.length > clampedLines) return true
  let totalLines = 0
  for (const paragraph of paragraphs) {
    totalLines += Math.max(1, Math.ceil(estimateDisplayWidth(paragraph) / cols))
    if (totalLines > clampedLines) return true
  }
  return false
}

interface UseMeasuredOverflowOptions {
  text: string
  /** Pause measurement while the text is expanded (preserves button visibility). */
  disabled?: boolean
  maxLines?: number
  fallbackColumnsPerLine?: number
  /** Extra cache key (e.g. active locale or sibling count) to re-measure on change. */
  measureKey?: string | number
}

/**
 * Measures real rendered DOM text overflow (`scrollHeight > clientHeight || scrollWidth > clientWidth`)
 * using `ResizeObserver` and `document.fonts` readiness, falling back to CJK-aware display-width
 * estimation only when layout dimensions are unavailable (SSR / detached node).
 */
function useMeasuredOverflow(
  ref: RefObject<HTMLElement | null>,
  {
    text,
    disabled = false,
    maxLines = 1,
    fallbackColumnsPerLine = DEFAULT_FALLBACK_COLUMNS_PER_LINE,
    measureKey,
  }: UseMeasuredOverflowOptions,
): boolean {
  const [overflows, setOverflows] = useState(() =>
    estimateTextOverflow(text, {
      maxLines,
      columnsPerLine: fallbackColumnsPerLine,
    }),
  )

  useIsomorphicLayoutEffect(() => {
    if (!text) {
      setOverflows(false)
      return
    }
    if (disabled) return
    const el = ref.current
    if (!el) return

    let cancelled = false
    const measure = () => {
      if (cancelled) return
      if (el.clientHeight > 0 || el.clientWidth > 0) {
        setOverflows(
          el.scrollHeight > el.clientHeight + 1 ||
            el.scrollWidth > el.clientWidth + 1,
        )
      } else {
        setOverflows(
          estimateTextOverflow(text, {
            maxLines,
            columnsPerLine: fallbackColumnsPerLine,
          }),
        )
      }
    }

    measure()
    const observer =
      typeof ResizeObserver === 'function' ? new ResizeObserver(measure) : null
    observer?.observe(el)

    const fonts = typeof document !== 'undefined' ? document.fonts : undefined
    const onFonts = () => {
      if (!cancelled) measure()
    }
    fonts?.ready?.then(onFonts, () => {})
    fonts?.addEventListener?.('loadingdone', onFonts)

    return () => {
      cancelled = true
      observer?.disconnect()
      fonts?.removeEventListener?.('loadingdone', onFonts)
    }
  }, [ref, text, disabled, maxLines, fallbackColumnsPerLine, measureKey])

  return overflows
}

export interface MeasuredOverflowTextProps {
  text: string
  /** Clamped line count when collapsed (default: `1`). */
  lines?: 1 | 2 | 3 | 4
  /** Optional controlled expanded state. */
  expanded?: boolean
  defaultExpanded?: boolean
  onExpandedChange?: (expanded: boolean) => void
  /** Localized labels for the inline expand / collapse button. */
  expandLabel: string
  collapseLabel: string
  className?: string
  textClassName?: string
  toggleClassName?: string
  /** Show native full-text title tooltip while collapsed (default: `true`). */
  titleWhenCollapsed?: boolean
  fallbackColumnsPerLine?: number
  measureKey?: string | number
  textDataAttributes?: Record<`data-${string}`, string | undefined>
  toggleDataAttributes?: Record<`data-${string}`, string | undefined>
}

/**
 * Reusable clamped text + inline disclosure toggle backed by real DOM overflow
 * detection (`ResizeObserver` + `document.fonts`) instead of fragile char-count thresholds.
 */
export function MeasuredOverflowText({
  text,
  lines = 1,
  expanded: controlledExpanded,
  defaultExpanded = false,
  onExpandedChange,
  expandLabel,
  collapseLabel,
  className,
  textClassName,
  toggleClassName,
  titleWhenCollapsed = true,
  fallbackColumnsPerLine = DEFAULT_FALLBACK_COLUMNS_PER_LINE,
  measureKey,
  textDataAttributes,
  toggleDataAttributes,
}: MeasuredOverflowTextProps) {
  const [uncontrolledExpanded, setUncontrolledExpanded] =
    useState(defaultExpanded)
  const isExpanded = controlledExpanded ?? uncontrolledExpanded
  const textRef = useRef<HTMLParagraphElement | null>(null)

  const overflows = useMeasuredOverflow(textRef, {
    text,
    disabled: isExpanded,
    maxLines: lines,
    fallbackColumnsPerLine,
    measureKey,
  })

  if (!text) return null

  const showToggle = isExpanded || overflows
  const handleToggle = () => {
    const next = !isExpanded
    if (controlledExpanded === undefined) setUncontrolledExpanded(next)
    onExpandedChange?.(next)
  }

  return (
    <div className={cn('flex items-baseline gap-1.5 min-w-0', className)}>
      <p
        ref={textRef}
        className={cn(
          'm-0 flex-1 min-w-0 break-words',
          !isExpanded && CLAMP_CLASS[lines],
          textClassName,
        )}
        title={titleWhenCollapsed && !isExpanded ? text : undefined}
        data-overflow-text="true"
        data-overflowing={overflows ? 'true' : 'false'}
        {...textDataAttributes}
      >
        {text}
      </p>
      {showToggle ? (
        <button
          type="button"
          className={cn(
            'vela-tactile flex-none border-0 rounded-[4px] px-1 py-0 bg-transparent text-[11px] font-medium text-subtle cursor-default hover:bg-fill-quiet hover:text-ink',
            toggleClassName,
          )}
          aria-expanded={isExpanded}
          onClick={handleToggle}
          {...toggleDataAttributes}
        >
          {isExpanded ? collapseLabel : expandLabel}
        </button>
      ) : null}
    </div>
  )
}
