/**
 * Minimal, surface-aware Paper & Ink find bar and state hook for the embedded
 * `@xterm/xterm` terminal. Triggered via `⌘F` (macOS) / `Ctrl+Shift+F` (non-Mac),
 * supporting Enter / Shift+Enter stepping, live match counts, and Escape returning focus.
 */

import type { ISearchResultChangeEvent, SearchAddon } from '@xterm/addon-search'
import type { Terminal } from '@xterm/xterm'
import { ChevronDown, ChevronUp, X } from 'lucide-react'
import {
  type RefObject,
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
} from 'react'
import { useI18n } from '../i18n.tsx'
import { useOverlayLayer } from '../ui/overlay-stack.ts'
import { terminalStyles as styles } from './herdr-chat-styles.ts'
import type {
  ResolvedTerminalSurface,
  TerminalSearchDecorations,
} from './terminal-theme.ts'

export const TERMINAL_FIND_HIGHLIGHT_LIMIT = 1_000

/** Formats the compact `N / M` match count indicator for `TerminalFindBar`. */
export function formatTerminalFindCounter(options: {
  query: string
  resultIndex: number
  resultCount: number
  hasSearched: boolean
  highlightLimit?: number
}): string {
  if (!options.query || !options.hasSearched) return ''
  const limit = options.highlightLimit ?? TERMINAL_FIND_HIGHLIGHT_LIMIT
  if (options.resultCount <= 0) return '0 / 0'
  if (options.resultIndex >= 0) {
    return `${options.resultIndex + 1} / ${options.resultCount}`
  }
  if (options.resultCount >= limit) return `${limit}+`
  return `${options.resultCount}`
}

/** Owns embedded terminal find-bar state, `SearchAddon` queries, and address-switch resets. */
export function useTerminalFind({
  address,
  termRef,
  searchRef,
  surfaceRef,
}: {
  address: string
  termRef: RefObject<Terminal | null>
  searchRef: RefObject<SearchAddon | null>
  surfaceRef: RefObject<ResolvedTerminalSurface>
}) {
  const [open, setOpen] = useState(false)
  const [focusSeq, setFocusSeq] = useState(0)
  const [query, setQuery] = useState('')
  const [resultIndex, setResultIndex] = useState(-1)
  const [resultCount, setResultCount] = useState(0)
  const [hasSearched, setHasSearched] = useState(false)
  const openRef = useRef(false)
  const queryRef = useRef('')

  openRef.current = open
  queryRef.current = query

  const openFind = useCallback(() => {
    setOpen(true)
    setFocusSeq((n) => n + 1)
    if (queryRef.current && searchRef.current) {
      searchRef.current.findNext(queryRef.current, {
        incremental: true,
        decorations: surfaceRef.current.searchDecorations,
      })
    }
  }, [searchRef, surfaceRef])

  const dismissFind = useCallback(() => {
    setOpen(false)
    searchRef.current?.clearDecorations()
  }, [searchRef])

  const closeFind = useCallback(() => {
    dismissFind()
    termRef.current?.focus()
  }, [dismissFind, termRef])

  const handleQueryChange = useCallback(
    (nextQuery: string) => {
      setQuery(nextQuery)
      const searchAddon = searchRef.current
      const term = termRef.current
      if (!searchAddon || !term) return
      if (!nextQuery) {
        searchAddon.clearDecorations()
        term.clearSelection()
        setResultIndex(-1)
        setResultCount(0)
        setHasSearched(false)
        return
      }
      searchAddon.findNext(nextQuery, {
        incremental: true,
        decorations: surfaceRef.current.searchDecorations,
      })
    },
    [searchRef, surfaceRef, termRef],
  )

  const findNext = useCallback(() => {
    if (!queryRef.current) return
    searchRef.current?.findNext(queryRef.current, {
      decorations: surfaceRef.current.searchDecorations,
    })
  }, [searchRef, surfaceRef])

  const findPrevious = useCallback(() => {
    if (!queryRef.current) return
    searchRef.current?.findPrevious(queryRef.current, {
      decorations: surfaceRef.current.searchDecorations,
    })
  }, [searchRef, surfaceRef])

  const handleResultsChanged = useCallback(
    (event: ISearchResultChangeEvent) => {
      setResultIndex(event.resultIndex)
      setResultCount(event.resultCount)
      setHasSearched(true)
    },
    [],
  )

  const refreshDecorations = useCallback(
    (decorations: TerminalSearchDecorations) => {
      if (!openRef.current || !queryRef.current || !searchRef.current) return
      searchRef.current.clearDecorations()
      searchRef.current.findNext(queryRef.current, {
        incremental: true,
        decorations,
      })
    },
    [searchRef],
  )

  useEffect(() => {
    void address
    setOpen(false)
    setQuery('')
    setResultIndex(-1)
    setResultCount(0)
    setHasSearched(false)
    searchRef.current?.clearDecorations()
  }, [address, searchRef])

  return {
    open,
    focusSeq,
    query,
    resultIndex,
    resultCount,
    hasSearched,
    openFind,
    dismissFind,
    closeFind,
    handleQueryChange,
    findNext,
    findPrevious,
    handleResultsChanged,
    refreshDecorations,
  }
}

export type TerminalFindBarProps = {
  open: boolean
  focusSeq: number
  query: string
  resultIndex: number
  resultCount: number
  hasSearched: boolean
  surface: Pick<
    ResolvedTerminalSurface,
    | 'raisedBackground'
    | 'borderColor'
    | 'foreground'
    | 'mutedForeground'
    | 'isLight'
  >
  isMac?: boolean
  onQueryChange: (next: string) => void
  onFindNext: () => void
  onFindPrevious: () => void
  onClose: () => void
}

export function TerminalFindBar({
  open,
  focusSeq,
  query,
  resultIndex,
  resultCount,
  hasSearched,
  surface,
  isMac = false,
  onQueryChange,
  onFindNext,
  onFindPrevious,
  onClose,
}: TerminalFindBarProps) {
  const { t } = useI18n()
  const findId = useId()
  const inputRef = useRef<HTMLInputElement>(null)

  useOverlayLayer({
    id: `terminal-find-${findId}`,
    kind: 'find',
    active: open,
    blocksAppShortcuts: false,
    onDismiss: onClose,
  })

  useEffect(() => {
    void focusSeq
    if (!open) return
    const input = inputRef.current
    if (!input) return
    input.focus({ preventScroll: true })
    input.select()
  }, [open, focusSeq])

  if (!open) return null

  const counter = formatTerminalFindCounter({
    query,
    resultIndex,
    resultCount,
    hasSearched,
  })
  const hasMatches = query.length > 0 && resultCount > 0

  return (
    <search
      className={styles.findBar}
      aria-label={t('herdr.terminalFind.ariaLabel')}
      data-terminal-find-bar="true"
      data-terminal-light={surface.isLight ? 'true' : 'false'}
      style={{
        backgroundColor: surface.raisedBackground,
        borderColor: surface.borderColor,
        color: surface.foreground,
      }}
      onPointerDown={(event) => {
        event.stopPropagation()
      }}
      onKeyDown={(event) => {
        if (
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
          return
        }
        const key = event.key.toLowerCase()
        const isReopenFind = isMac
          ? event.metaKey &&
            !event.ctrlKey &&
            !event.altKey &&
            !event.shiftKey &&
            key === 'f'
          : event.ctrlKey &&
            event.shiftKey &&
            !event.metaKey &&
            !event.altKey &&
            key === 'f'
        if (isReopenFind) {
          event.preventDefault()
          event.stopPropagation()
          inputRef.current?.focus({ preventScroll: true })
          inputRef.current?.select()
          return
        }
        if (
          isMac &&
          event.metaKey &&
          !event.ctrlKey &&
          !event.altKey &&
          key === 'g'
        ) {
          event.preventDefault()
          event.stopPropagation()
          if (event.shiftKey) onFindPrevious()
          else onFindNext()
        }
      }}
    >
      <input
        ref={inputRef}
        type="text"
        className={styles.findInput}
        style={{ color: surface.foreground }}
        aria-label={t('herdr.terminalFind.ariaLabel')}
        placeholder={t('herdr.terminalFind.placeholder')}
        value={query}
        onChange={(event) => onQueryChange(event.target.value)}
        onKeyDown={(event) => {
          if (event.nativeEvent.isComposing || event.key === 'Process') return
          if (event.key === 'Enter') {
            event.preventDefault()
            event.stopPropagation()
            if (event.shiftKey) onFindPrevious()
            else onFindNext()
          }
        }}
      />
      {counter ? (
        <span
          className={styles.findCount}
          style={{ color: surface.mutedForeground }}
          role="status"
          aria-live="polite"
          data-terminal-find-count="true"
        >
          {counter}
        </span>
      ) : null}
      <button
        type="button"
        className={styles.findBtn}
        style={{ color: surface.mutedForeground }}
        aria-label={t('herdr.terminalFind.previousAria')}
        title={t('herdr.terminalFind.previousTitle')}
        disabled={!hasMatches}
        onClick={onFindPrevious}
      >
        <ChevronUp size={14} aria-hidden="true" />
      </button>
      <button
        type="button"
        className={styles.findBtn}
        style={{ color: surface.mutedForeground }}
        aria-label={t('herdr.terminalFind.nextAria')}
        title={t('herdr.terminalFind.nextTitle')}
        disabled={!hasMatches}
        onClick={onFindNext}
      >
        <ChevronDown size={14} aria-hidden="true" />
      </button>
      <button
        type="button"
        className={styles.findBtn}
        style={{ color: surface.mutedForeground }}
        aria-label={t('herdr.terminalFind.closeAria')}
        title={t('herdr.terminalFind.closeTitle')}
        onClick={onClose}
      >
        <X size={14} aria-hidden="true" />
      </button>
    </search>
  )
}
