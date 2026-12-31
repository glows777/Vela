/**
 * Debounced cross-host Herdr transcript full-text search hook (`In Agent Chats`)
 * and highlighted snippet renderer for the `⌘K` Command Palette.
 */

import { useEffect, useMemo, useRef, useState } from 'react'
import type {
  HerdrTranscriptSearchAnchor,
  HerdrTranscriptSearchHit,
} from '../../shared/herdr.ts'
import { getHerdrBridge } from '../herdr/herdr-store.ts'
import { useI18n } from '../i18n.tsx'
import type { CommandPaletteItem } from './command-palette-model.ts'

const DEBOUNCE_MS = 180
const MAX_PALETTE_AGENT_HITS = 20
const COMBINING_MARKS_RE = /[\u0300-\u036f]+/g
const CJK_CHAR_RE = /[\u3400-\u9fff\u3040-\u30ff\uac00-\ud7af]/

type PaletteAgentChatTarget = {
  terminal: string
  query: string
  anchor?: HerdrTranscriptSearchAnchor
}

export type PaletteAgentSearchProps = {
  herdrConnected: boolean
  onAgentChatHit: (target: PaletteAgentChatTarget) => void
}

function foldForMatch(text: string): string {
  return text.normalize('NFD').replace(COMBINING_MARKS_RE, '').toLowerCase()
}

export function shouldSearchAgentChats(rawQuery: string): boolean {
  const trimmed = rawQuery.trim()
  if (!trimmed) return false
  return trimmed.length >= 2 || CJK_CHAR_RE.test(trimmed)
}

export type HighlightSpan = {
  offset: number
  text: string
  match: boolean
}

function foldWithSourceMap(text: string): {
  folded: string
  starts: number[]
  ends: number[]
} {
  let folded = ''
  const starts: number[] = []
  const ends: number[] = []
  let offset = 0
  for (const ch of text) {
    const next = offset + ch.length
    const piece = ch
      .normalize('NFD')
      .replace(COMBINING_MARKS_RE, '')
      .toLowerCase()
    if (piece.length === 0) {
      if (ends.length > 0 && COMBINING_MARKS_RE.test(ch.normalize('NFD'))) {
        ends[ends.length - 1] = next
      }
      COMBINING_MARKS_RE.lastIndex = 0
    }
    for (let i = 0; i < piece.length; i++) {
      starts.push(offset)
      ends.push(next)
    }
    folded += piece
    offset = next
  }
  return { folded, starts, ends }
}

/** Splits `text` into plain and matched spans for case- and diacritic-insensitive highlighting. */
export function splitHighlightSpans(
  text: string,
  query: string,
): HighlightSpan[] {
  if (!text) return []
  const terms = foldForMatch(query).trim().split(/\s+/).filter(Boolean)
  if (terms.length === 0) return [{ offset: 0, text, match: false }]

  const { folded, starts, ends } = foldWithSourceMap(text)
  const intervals: Array<[number, number]> = []
  for (const term of terms) {
    if (!term) continue
    let from = 0
    while (from <= folded.length - term.length) {
      const idx = folded.indexOf(term, from)
      if (idx < 0) break
      const rawStart = starts[idx]
      const rawEnd = ends[idx + term.length - 1]
      if (rawStart !== undefined && rawEnd !== undefined && rawEnd > rawStart) {
        intervals.push([rawStart, rawEnd])
      }
      from = idx + term.length
    }
  }
  if (intervals.length === 0) return [{ offset: 0, text, match: false }]

  intervals.sort((a, b) => a[0] - b[0] || b[1] - a[1])
  const merged: Array<[number, number]> = []
  for (const [start, end] of intervals) {
    const prev = merged.at(-1)
    if (prev && start <= prev[1]) {
      prev[1] = Math.max(prev[1], end)
    } else {
      merged.push([start, end])
    }
  }

  const out: HighlightSpan[] = []
  let cursor = 0
  for (const [start, end] of merged) {
    if (start > cursor) {
      out.push({
        offset: cursor,
        text: text.slice(cursor, start),
        match: false,
      })
    }
    out.push({ offset: start, text: text.slice(start, end), match: true })
    cursor = end
  }
  if (cursor < text.length) {
    out.push({ offset: cursor, text: text.slice(cursor), match: false })
  }
  return out
}

export function PaletteHighlightedSnippet({
  text,
  query,
  className,
}: {
  text: string
  query: string
  className?: string
}) {
  const spans = useMemo(() => splitHighlightSpans(text, query), [text, query])
  return (
    <span className={className}>
      {spans.map((span) =>
        span.match ? (
          <mark
            key={span.offset}
            className="rounded-[3px] bg-selected/80 px-0.5 font-semibold text-ink group-[.vela-palette-active]/palette:bg-paper/25 group-[.vela-palette-active]/palette:text-inherit"
          >
            {span.text}
          </mark>
        ) : (
          <span key={span.offset}>{span.text}</span>
        ),
      )}
    </span>
  )
}

function retainMatchingHits(
  hits: readonly HerdrTranscriptSearchHit[],
  query: string,
): HerdrTranscriptSearchHit[] {
  const terms = foldForMatch(query).trim().split(/\s+/).filter(Boolean)
  if (terms.length === 0) return []
  return hits.filter((hit) => {
    const hay = foldForMatch(hit.snippet)
    return terms.every((term) => hay.includes(term))
  })
}

export function usePaletteAgentChats(
  open: boolean,
  query: string,
  props?: PaletteAgentSearchProps,
) {
  const { t } = useI18n()
  const herdrConnected = props?.herdrConnected ?? false
  const onAgentChatHit = props?.onAgentChatHit
  const [response, setResponse] = useState<{
    query: string
    hits: HerdrTranscriptSearchHit[]
  }>()
  const reqSeqRef = useRef(0)

  const term = open && herdrConnected ? query.trim() : ''
  const searchable = shouldSearchAgentChats(term)

  useEffect(() => {
    if (!open || !herdrConnected) {
      reqSeqRef.current += 1
      setResponse(undefined)
      return
    }
    if (!searchable) {
      reqSeqRef.current += 1
      setResponse(undefined)
      return
    }
    const bridge = getHerdrBridge()
    if (!bridge?.searchTranscripts) return
    const seq = ++reqSeqRef.current
    const timer = window.setTimeout(() => {
      void bridge.searchTranscripts!({
        query: term,
        limit: MAX_PALETTE_AGENT_HITS,
      }).then(
        (res) => {
          if (reqSeqRef.current === seq) {
            setResponse({ query: term, hits: res.hits })
          }
        },
        () => {
          if (reqSeqRef.current === seq) {
            setResponse({ query: term, hits: [] })
          }
        },
      )
    }, DEBOUNCE_MS)
    return () => {
      clearTimeout(timer)
    }
  }, [open, herdrConnected, searchable, term])

  const activeHits = useMemo(() => {
    if (!searchable || !response) return []
    if (response.query === term) return response.hits
    return retainMatchingHits(response.hits, term)
  }, [searchable, response, term])

  const items = useMemo<CommandPaletteItem[]>(() => {
    if (!onAgentChatHit || activeHits.length === 0) return []
    return activeHits.map((hit) => {
      const hostLabel = hit.machine ?? t('herdr.empty.localMachine')
      const badge = [hit.workspace, hostLabel].filter(Boolean).join(' · ')
      return {
        id: `agent-chat:${hit.terminal}`,
        group: 'AgentChats',
        iconKind: 'agent',
        agentEngine: hit.engine,
        label: hit.title,
        badge,
        snippet: hit.snippet,
        highlightQuery: term,
        tone: hit.live ? 'running' : 'idle',
        onSelect: () =>
          onAgentChatHit({
            terminal: hit.terminal,
            query: term,
            ...(hit.anchor ? { anchor: hit.anchor } : {}),
          }),
      }
    })
  }, [activeHits, onAgentChatHit, t, term])

  const pending = searchable && response?.query !== term
  return { items, pending }
}
