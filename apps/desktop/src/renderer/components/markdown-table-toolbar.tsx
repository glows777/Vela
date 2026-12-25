/**
 * GFM table wrapper with a calm hover/focus top-right mini-toolbar for copying
 * the raw GFM Markdown table and downloading an RFC 4180 CSV export.
 */

import { Check, Download } from 'lucide-react'
import {
  type ComponentPropsWithoutRef,
  createContext,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react'
import type { ExtraProps } from 'react-markdown'
import { rowsToRfc4180Csv } from '../../shared/streaming-markdown-heal.ts'
import { useI18n } from '../i18n.tsx'
import { CopyIcon } from '../ui/copy-icon.tsx'
import { vela } from '../vela.ts'
import type { MarkdownChild } from './markdown-media-blocks.tsx'
import { styles } from './message-styles.ts'

export type MarkdownBlockSourceContextValue = {
  readonly sourceText: string
  readonly isLiveTail: boolean
}

const DEFAULT_BLOCK_SOURCE: MarkdownBlockSourceContextValue = {
  sourceText: '',
  isLiveTail: false,
}

export const MarkdownBlockSourceContext =
  createContext<MarkdownBlockSourceContextValue>(DEFAULT_BLOCK_SOURCE)

type HastElement = Extract<MarkdownChild, { type: 'element' }>

function findKatexTexAnnotation(
  children: readonly MarkdownChild[] | undefined,
): string | null {
  if (!children) return null
  for (const child of children) {
    if (child.type !== 'element') continue
    if (child.tagName === 'annotation') {
      const encoding = child.properties?.encoding
      if (encoding === 'application/x-tex') {
        return extractPlainHastText(child.children)
      }
    }
    const nested = findKatexTexAnnotation(child.children)
    if (nested !== null) return nested
  }
  return null
}

function hasClassName(el: HastElement, token: string): boolean {
  const cls: unknown = el.properties?.className
  if (Array.isArray(cls)) return cls.includes(token)
  if (typeof cls === 'string') return cls.split(/\s+/).includes(token)
  return false
}

function extractPlainHastText(
  children: readonly MarkdownChild[] | undefined,
): string {
  if (!children) return ''
  let out = ''
  for (const child of children) {
    if (child.type === 'text') {
      out += child.value
      continue
    }
    if (child.type !== 'element') continue
    if (child.tagName === 'br') {
      out += '\n'
      continue
    }
    if (hasClassName(child, 'katex')) {
      const tex = findKatexTexAnnotation(child.children)
      if (tex !== null) {
        out += tex
        continue
      }
    }
    out += extractPlainHastText(child.children)
  }
  return out
}

/** Extracts header + body rows of trimmed cell strings from a HAST `<table>`. */
export function extractTableRowsFromHast(
  tableNode: HastElement | undefined,
): string[][] {
  if (!tableNode?.children) return []
  const rows: string[][] = []
  const collectTr = (nodes: readonly MarkdownChild[]) => {
    for (const child of nodes) {
      if (child.type !== 'element') continue
      if (child.tagName === 'tr') {
        const cells: string[] = []
        for (const cell of child.children) {
          if (
            cell.type === 'element' &&
            (cell.tagName === 'th' || cell.tagName === 'td')
          ) {
            cells.push(extractPlainHastText(cell.children).trim())
          }
        }
        if (cells.length > 0) rows.push(cells)
      } else if (
        child.tagName === 'thead' ||
        child.tagName === 'tbody' ||
        child.tagName === 'tfoot'
      ) {
        collectTr(child.children)
      }
    }
  }
  collectTr(tableNode.children)
  return rows
}

function serializeRowsToMarkdown(rows: readonly (readonly string[])[]): string {
  if (rows.length === 0) return ''
  const colCount = rows.reduce((max, row) => Math.max(max, row.length), 0)
  const formatRow = (row: readonly string[]) => {
    const padded: string[] = []
    for (let i = 0; i < colCount; i++) {
      const raw = (row[i] ?? '')
        .replaceAll('|', '\\|')
        .replace(/\r?\n/g, '<br>')
      padded.push(raw)
    }
    return `| ${padded.join(' | ')} |`
  }
  const header = formatRow(rows[0]!)
  const delimiter = `| ${Array.from({ length: colCount }, () => '---').join(' | ')} |`
  const body = rows.slice(1).map(formatRow)
  return [header, delimiter, ...body].join('\n')
}

/** Extracts raw GFM Markdown for a rendered table, falling back to HAST serialization. */
export function extractTableMarkdown(
  tableNode: HastElement | undefined,
  blockSource: string,
  rows: readonly (readonly string[])[],
): string {
  const start = tableNode?.position?.start?.offset
  const end = tableNode?.position?.end?.offset
  if (
    blockSource &&
    start !== undefined &&
    end !== undefined &&
    end > start &&
    end <= blockSource.length
  ) {
    const sliced = blockSource.slice(start, end).trim()
    if (sliced.includes('|')) return sliced
  }
  return serializeRowsToMarkdown(rows)
}

function downloadCsvViaBlob(csv: string, filename: string): boolean {
  if (typeof document === 'undefined' || typeof URL === 'undefined') {
    return false
  }
  const blob = new Blob([csv], { type: 'text/csv;charset=utf-8' })
  const href = URL.createObjectURL(blob)
  try {
    const anchor = document.createElement('a')
    anchor.href = href
    anchor.download = filename
    anchor.rel = 'noopener'
    document.body.appendChild(anchor)
    anchor.click()
    anchor.remove()
    return true
  } finally {
    setTimeout(() => URL.revokeObjectURL(href), 1000)
  }
}

function MarkdownTableToolbar({
  markdown,
  csv,
}: {
  markdown: string
  csv: string
}) {
  const { t } = useI18n()
  const [copied, setCopied] = useState(false)
  const [saved, setSaved] = useState(false)
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const saveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  useEffect(() => {
    return () => {
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current)
      if (saveTimerRef.current) clearTimeout(saveTimerRef.current)
    }
  }, [])

  const handleCopyMarkdown = () => {
    const copyPromise =
      typeof vela?.copyMessageCode === 'function'
        ? vela.copyMessageCode(markdown)
        : typeof navigator !== 'undefined' && navigator.clipboard?.writeText
          ? navigator.clipboard.writeText(markdown)
          : Promise.reject(new Error('Clipboard unavailable'))
    void copyPromise
      .then(() => {
        setCopied(true)
        if (copyTimerRef.current) clearTimeout(copyTimerRef.current)
        copyTimerRef.current = setTimeout(() => setCopied(false), 1800)
      })
      .catch(() => {})
  }

  const handleDownloadCsv = () => {
    if (!csv) return
    const savePromise =
      typeof vela?.saveMessageTableCsv === 'function'
        ? vela.saveMessageTableCsv({ csv, suggestedName: 'table.csv' })
        : Promise.resolve({ saved: downloadCsvViaBlob(csv, 'table.csv') })
    void savePromise
      .then((res) => {
        if (!res.saved) return
        setSaved(true)
        if (saveTimerRef.current) clearTimeout(saveTimerRef.current)
        saveTimerRef.current = setTimeout(() => setSaved(false), 1800)
      })
      .catch(() => {})
  }

  const copyLabel = copied
    ? t('chat.markdown.copiedTableMarkdown')
    : t('chat.markdown.copyTableMarkdown')
  const downloadLabel = saved
    ? t('chat.markdown.downloadedTableCsv')
    : t('chat.markdown.downloadTableCsv')

  return (
    <div
      className="vela-table-toolbar"
      role="toolbar"
      aria-label={t('chat.markdown.tableActionsAria')}
      data-table-toolbar="true"
      data-active={copied || saved ? 'true' : undefined}
    >
      <button
        type="button"
        className="vela-table-toolbar-btn"
        aria-label={copyLabel}
        title={copyLabel}
        data-table-action="copy-markdown"
        data-copied={copied ? 'true' : undefined}
        onClick={handleCopyMarkdown}
      >
        <CopyIcon copied={copied} size={12} />
      </button>
      <button
        type="button"
        className="vela-table-toolbar-btn"
        aria-label={downloadLabel}
        title={downloadLabel}
        data-table-action="download-csv"
        data-copied={saved ? 'true' : undefined}
        onClick={handleDownloadCsv}
      >
        {saved ? (
          <Check size={12} aria-hidden="true" />
        ) : (
          <Download size={12} aria-hidden="true" />
        )}
      </button>
    </div>
  )
}

export function MarkdownTable({
  children,
  node,
}: ComponentPropsWithoutRef<'table'> & ExtraProps) {
  const { sourceText, isLiveTail } = useContext(MarkdownBlockSourceContext)
  const hastTable = node as HastElement | undefined
  const { markdown, csv } = useMemo(() => {
    const rows = extractTableRowsFromHast(hastTable)
    return {
      markdown: extractTableMarkdown(hastTable, sourceText, rows),
      csv: rowsToRfc4180Csv(rows),
    }
  }, [hastTable, sourceText])

  return (
    <div
      className="vela-table-wrap"
      data-source={node?.properties?.['data-source']}
    >
      <div className={styles.table}>
        <table>{children}</table>
      </div>
      {!isLiveTail && markdown ? (
        <MarkdownTableToolbar markdown={markdown} csv={csv} />
      ) : null}
    </div>
  )
}
