/**
 * Offline HTML preview generator for `.zip`, `.xlsx`, `.docx`, and `.pptx`
 * workspace artifacts rendered strictly inside Vela's isolated `vela-artifact://`
 * CSP sandbox. Built exclusively on Node's built-in `node:zlib` via
 * `zip-archive.ts` and `office-ooxml-parser.ts` (zero npm dependencies, zero network requests).
 */

import { escapeHtml, escapeInlineJson } from './jsx-transform.ts'
import {
  type ParsedDocxDocument,
  type ParsedPptxDeck,
  type ParsedXlsxWorkbook,
  parseDocxArchive,
  parsePptxArchive,
  parseXlsxArchive,
} from './office-ooxml-parser.ts'
import {
  OFFICE_ZIP_MAX_COMPRESSED_BYTES,
  OfficeZipError,
  openZipArchive,
  type ParsedZipArchive,
} from './zip-archive.ts'

export {
  OFFICE_ZIP_MAX_COMPRESSED_BYTES,
  OfficeZipError,
  openZipArchive,
  parseDocxArchive,
  parsePptxArchive,
  parseXlsxArchive,
}

const MAX_ZIP_TEXT_ENTRY_BYTES = 128 * 1024
const MAX_ZIP_EMBEDDED_PREVIEW_BYTES = 2 * 1024 * 1024

const TEXT_PREVIEW_EXTS = new Set([
  'txt',
  'md',
  'markdown',
  'json',
  'jsonl',
  'yaml',
  'yml',
  'toml',
  'xml',
  'csv',
  'tsv',
  'html',
  'htm',
  'css',
  'scss',
  'js',
  'mjs',
  'cjs',
  'ts',
  'tsx',
  'jsx',
  'py',
  'go',
  'rs',
  'java',
  'kt',
  'swift',
  'c',
  'cc',
  'cpp',
  'h',
  'hpp',
  'sh',
  'zsh',
  'bash',
  'sql',
  'log',
  'ini',
  'cfg',
  'conf',
  'env',
  'svg',
  'dockerfile',
  'makefile',
  'gitignore',
])

function formatByteSize(bytes: number): string {
  if (bytes <= 0) return '0 B'
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

function excelColumnLabel(index: number): string {
  let n = index + 1
  let label = ''
  while (n > 0) {
    const rem = (n - 1) % 26
    label = String.fromCharCode(65 + rem) + label
    n = Math.floor((n - 1) / 26)
  }
  return label
}

function pathExtension(filePath: string): string {
  const base = filePath.slice(filePath.lastIndexOf('/') + 1).toLowerCase()
  const dot = base.lastIndexOf('.')
  if (dot <= 0 || dot === base.length - 1) return base
  return base.slice(dot + 1)
}

const BASE_STYLES = `
:root {
  color-scheme: light dark;
  --bg: var(--vela-paper, #ffffff);
  --canvas: var(--vela-white, #f7f7f8);
  --surface: var(--vela-surface-subtle, #f1f4f2);
  --ink: var(--vela-ink, #141416);
  --muted: var(--vela-muted, #5c6366);
  --subtle: var(--vela-subtle, #767d80);
  --line: var(--vela-line, rgba(20, 20, 22, 0.12));
  --hairline: var(--vela-hairline, rgba(20, 20, 22, 0.08));
  --selected: var(--vela-nav-selected, #e5e5ea);
  --on-selected: var(--vela-on-nav-selected, #141416);
  --accent: var(--vela-teal, #0f5f5c);
  --font-sans: var(--vela-family-sans, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif);
  --font-mono: var(--vela-family-mono, ui-monospace, SFMono-Regular, Menlo, monospace);
}
* { box-sizing: border-box; }
html, body {
  margin: 0;
  padding: 0;
  height: 100%;
  background: var(--bg);
  color: var(--ink);
  font-family: var(--font-sans);
  font-size: 13.5px;
  line-height: 1.55;
  -webkit-font-smoothing: auto;
}
.shell { display: flex; flex-direction: column; height: 100%; min-height: 0; }
.topbar {
  display: flex; align-items: center; justify-content: space-between; gap: 12px;
  padding: 9px 14px; border-bottom: 1px solid var(--hairline);
  background: var(--canvas); flex: none;
}
.title { font-weight: 600; font-size: 13px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.meta { font-family: var(--font-mono); font-size: 11.5px; color: var(--muted); white-space: nowrap; font-variant-numeric: tabular-nums; }
.scroll { flex: 1; min-height: 0; overflow: auto; }
.empty { padding: 40px 20px; text-align: center; color: var(--muted); font-size: 13px; }
.banner {
  padding: 6px 14px; border-bottom: 1px solid var(--hairline);
  background: var(--surface); color: var(--muted); font-size: 11.5px;
}
`

function wrapPreviewDocument(
  title: string,
  extraCss: string,
  bodyHtml: string,
  scriptJs = '',
): string {
  return [
    '<!doctype html>',
    '<html lang="en">',
    '<head>',
    '<meta charset="utf-8">',
    `<title>${escapeHtml(title)}</title>`,
    `<style>${BASE_STYLES}${extraCss}</style>`,
    '</head>',
    '<body>',
    bodyHtml,
    scriptJs ? `<script>${scriptJs}</script>` : '',
    '</body>',
    '</html>',
  ].join('')
}

function renderXlsxHtml(title: string, wb: ParsedXlsxWorkbook): string {
  const css = `
.tabs { display: flex; gap: 4px; padding: 6px 12px; border-bottom: 1px solid var(--hairline); background: var(--canvas); overflow-x: auto; flex: none; }
.tab {
  border: 1px solid transparent; border-radius: 7px; padding: 3px 10px;
  background: transparent; color: var(--muted); font: inherit; font-size: 12px;
  font-weight: 500; white-space: nowrap; cursor: default;
}
.tab:hover { background: var(--surface); color: var(--ink); }
.tab[aria-selected="true"] { background: var(--selected); color: var(--on-selected); font-weight: 600; }
.sheet-panel { display: none; flex: 1; min-height: 0; flex-direction: column; }
.sheet-panel[data-active="true"] { display: flex; }
table { border-collapse: collapse; width: max-content; min-width: 100%; font-size: 12.5px; font-variant-numeric: tabular-nums; }
th, td {
  border: 1px solid var(--line); padding: 4px 8px; text-align: left;
  vertical-align: top; max-width: 340px; white-space: pre-wrap; word-break: break-word;
}
thead th { position: sticky; top: 0; z-index: 2; background: var(--surface); color: var(--muted); font-weight: 600; font-size: 11.5px; }
th.row-num { position: sticky; left: 0; z-index: 1; background: var(--surface); color: var(--subtle); text-align: right; min-width: 40px; font-family: var(--font-mono); font-size: 11px; user-select: none; }
thead th.row-num { z-index: 3; }
tbody tr:first-child td { font-weight: 600; background: color-mix(in oklab, var(--surface) 60%, var(--bg)); }
`

  const tabsHtml =
    wb.sheets.length > 1
      ? `<div class="tabs" role="tablist">${wb.sheets
          .map(
            (sheet, idx) =>
              `<button type="button" class="tab" role="tab" data-sheet-tab="${idx}" aria-selected="${idx === 0 ? 'true' : 'false'}">${escapeHtml(sheet.name)}</button>`,
          )
          .join('')}</div>`
      : ''

  const panelsHtml =
    wb.sheets.length === 0
      ? '<div class="empty">This workbook has no sheets.</div>'
      : wb.sheets
          .map((sheet, idx) => {
            if (sheet.rows.length === 0) {
              return `<div class="sheet-panel" data-sheet-panel="${idx}" data-active="${idx === 0 ? 'true' : 'false'}"><div class="empty">This sheet is empty.</div></div>`
            }
            const colCount = sheet.rows[0]?.length ?? 0
            const truncNote =
              sheet.truncatedRows || sheet.truncatedCols
                ? `<div class="banner">Showing ${sheet.rows.length} of ${sheet.totalRows} rows × ${colCount} of ${sheet.totalCols} columns.</div>`
                : ''
            const colHeaders = Array.from(
              { length: colCount },
              (_, c) => `<th>${excelColumnLabel(c)}</th>`,
            ).join('')
            const bodyRows = sheet.rows
              .map(
                (row, rIdx) =>
                  `<tr><th class="row-num">${rIdx + 1}</th>${row.map((cell) => `<td>${escapeHtml(cell)}</td>`).join('')}</tr>`,
              )
              .join('')
            return `<div class="sheet-panel" data-sheet-panel="${idx}" data-active="${idx === 0 ? 'true' : 'false'}">${truncNote}<div class="scroll"><table><thead><tr><th class="row-num"></th>${colHeaders}</tr></thead><tbody>${bodyRows}</tbody></table></div></div>`
          })
          .join('')

  const meta = `${wb.sheets.length} ${wb.sheets.length === 1 ? 'sheet' : 'sheets'}`
  const body = `<div class="shell"><div class="topbar"><span class="title">${escapeHtml(title)}</span><span class="meta">${escapeHtml(meta)}</span></div>${tabsHtml}${panelsHtml}</div>`
  const script =
    wb.sheets.length > 1
      ? `(function(){
  var tabs = document.querySelectorAll('[data-sheet-tab]');
  var panels = document.querySelectorAll('[data-sheet-panel]');
  tabs.forEach(function(tab){
    tab.addEventListener('click', function(){
      var idx = tab.getAttribute('data-sheet-tab');
      tabs.forEach(function(t){ t.setAttribute('aria-selected', t === tab ? 'true' : 'false'); });
      panels.forEach(function(p){ p.setAttribute('data-active', p.getAttribute('data-sheet-panel') === idx ? 'true' : 'false'); });
    });
  });
})();`
      : ''
  return wrapPreviewDocument(title, css, body, script)
}

function renderDocxHtml(title: string, doc: ParsedDocxDocument): string {
  const css = `
.doc-page { max-width: 740px; margin: 0 auto; padding: 26px 28px 44px; }
.doc-page h1 { font-size: 22px; line-height: 1.25; margin: 0 0 12px; letter-spacing: -0.02em; }
.doc-page h2 { font-size: 17px; line-height: 1.3; margin: 20px 0 8px; }
.doc-page h3, .doc-page h4, .doc-page h5, .doc-page h6 { font-size: 14.5px; line-height: 1.35; margin: 16px 0 6px; }
.doc-page p { margin: 0 0 10px; white-space: pre-wrap; }
.doc-page li { margin: 0 0 6px; white-space: pre-wrap; }
.doc-page ul { margin: 0 0 12px; padding-left: 20px; }
.doc-table-wrap { overflow-x: auto; margin: 14px 0; border: 1px solid var(--line); border-radius: 8px; }
.doc-page table { width: 100%; border-collapse: collapse; font-size: 12.5px; }
.doc-page td, .doc-page th { border-bottom: 1px solid var(--hairline); border-right: 1px solid var(--hairline); padding: 6px 10px; text-align: left; vertical-align: top; white-space: pre-wrap; }
.doc-page tr:last-child td { border-bottom: none; }
.doc-page td:last-child, .doc-page th:last-child { border-right: none; }
.doc-page tr:first-child td { background: var(--surface); font-weight: 600; }
`
  const parts: string[] = []
  let inList = false
  const closeList = () => {
    if (inList) {
      parts.push('</ul>')
      inList = false
    }
  }
  for (const block of doc.blocks) {
    if (block.kind === 'paragraph' && block.listItem) {
      if (!inList) {
        parts.push('<ul>')
        inList = true
      }
      parts.push(`<li>${escapeHtml(block.text)}</li>`)
      continue
    }
    closeList()
    if (block.kind === 'heading') {
      const level = Math.max(1, Math.min(6, block.level))
      parts.push(`<h${level}>${escapeHtml(block.text)}</h${level}>`)
    } else if (block.kind === 'paragraph') {
      parts.push(`<p>${escapeHtml(block.text)}</p>`)
    } else {
      const rowsHtml = block.rows
        .map(
          (row) =>
            `<tr>${row.map((cell) => `<td>${escapeHtml(cell)}</td>`).join('')}</tr>`,
        )
        .join('')
      parts.push(
        `<div class="doc-table-wrap"><table><tbody>${rowsHtml}</tbody></table></div>`,
      )
    }
  }
  closeList()
  const content =
    parts.length > 0
      ? `<article class="doc-page">${parts.join('')}</article>`
      : '<div class="empty">No readable text found in this document.</div>'
  const meta = `${doc.blocks.length} ${doc.blocks.length === 1 ? 'block' : 'blocks'}`
  const body = `<div class="shell"><div class="topbar"><span class="title">${escapeHtml(title)}</span><span class="meta">${escapeHtml(meta)}</span></div><div class="scroll">${content}</div></div>`
  return wrapPreviewDocument(title, css, body)
}

function renderPptxHtml(title: string, deck: ParsedPptxDeck): string {
  const css = `
.deck { display: flex; flex-direction: column; gap: 16px; max-width: 820px; margin: 0 auto; padding: 20px 22px 36px; }
.slide {
  border: 1px solid var(--line); border-radius: 12px; background: var(--bg);
  overflow: hidden; box-shadow: 0 1px 3px rgba(0, 0, 0, 0.04);
}
.slide-head {
  display: flex; align-items: center; justify-content: space-between;
  padding: 7px 14px; border-bottom: 1px solid var(--hairline); background: var(--canvas);
  font-family: var(--font-mono); font-size: 11px; color: var(--muted);
}
.slide-body { padding: 18px 22px; min-height: 150px; }
.slide-title { margin: 0 0 10px; font-size: 18px; font-weight: 600; line-height: 1.3; letter-spacing: -0.015em; }
.slide-p { margin: 0 0 7px; white-space: pre-wrap; }
.slide-bullet { margin: 0 0 6px; padding-left: 16px; position: relative; white-space: pre-wrap; }
.slide-bullet::before { content: "•"; position: absolute; left: 4px; color: var(--muted); }
.slide-table { width: 100%; border-collapse: collapse; margin-top: 10px; font-size: 12px; }
.slide-table td { border: 1px solid var(--line); padding: 5px 8px; vertical-align: top; }
.slide-table tr:first-child td { background: var(--surface); font-weight: 600; }
.slide-notes { border-top: 1px solid var(--hairline); padding: 8px 14px; background: var(--canvas); font-size: 12px; color: var(--muted); }
.slide-notes summary { cursor: default; font-weight: 500; user-select: none; }
.slide-notes p { margin: 6px 0 0; white-space: pre-wrap; color: var(--ink); }
`
  const slidesHtml = deck.slides
    .map((slide) => {
      const titleHtml = slide.title
        ? `<h2 class="slide-title">${escapeHtml(slide.title)}</h2>`
        : ''
      const parasHtml = slide.paragraphs
        .map((p) => {
          const pad =
            p.level > 0 ? ` style="margin-left:${p.level * 14}px"` : ''
          return p.bullet
            ? `<div class="slide-bullet"${pad}>${escapeHtml(p.text)}</div>`
            : `<p class="slide-p"${pad}>${escapeHtml(p.text)}</p>`
        })
        .join('')
      const tablesHtml = slide.tables
        .map(
          (tbl) =>
            `<table class="slide-table"><tbody>${tbl
              .map(
                (row) =>
                  `<tr>${row.map((cell) => `<td>${escapeHtml(cell)}</td>`).join('')}</tr>`,
              )
              .join('')}</tbody></table>`,
        )
        .join('')
      const bodyInner =
        titleHtml || parasHtml || tablesHtml
          ? `${titleHtml}${parasHtml}${tablesHtml}`
          : '<div class="empty" style="padding:18px 0">Empty slide</div>'
      const notesHtml = slide.notes
        ? `<details class="slide-notes"><summary>Speaker notes</summary><p>${escapeHtml(slide.notes)}</p></details>`
        : ''
      return `<section class="slide" data-slide="${slide.index}"><div class="slide-head"><span>Slide ${slide.index}</span><span>${slide.index} / ${deck.slides.length}</span></div><div class="slide-body">${bodyInner}</div>${notesHtml}</section>`
    })
    .join('')

  const meta = `${deck.slides.length} ${deck.slides.length === 1 ? 'slide' : 'slides'}`
  const body = `<div class="shell"><div class="topbar"><span class="title">${escapeHtml(title)}</span><span class="meta">${escapeHtml(meta)}</span></div><div class="scroll"><div class="deck">${slidesHtml}</div></div></div>`
  return wrapPreviewDocument(title, css, body)
}

type ZipTreeNode = {
  name: string
  path: string
  isDir: boolean
  size: number
  children: Map<string, ZipTreeNode>
}

function buildZipTree(archive: ParsedZipArchive): {
  root: ZipTreeNode
  fileCount: number
  dirCount: number
} {
  const root: ZipTreeNode = {
    name: '',
    path: '',
    isDir: true,
    size: 0,
    children: new Map(),
  }
  let fileCount = 0
  let dirCount = 0
  for (const entry of archive.entries) {
    const parts = entry.path.split('/')
    let cur = root
    for (let i = 0; i < parts.length; i++) {
      const part = parts[i]!
      const isLast = i === parts.length - 1
      const isDir = !isLast || entry.isDir
      let child = cur.children.get(part)
      if (!child) {
        child = {
          name: part,
          path: parts.slice(0, i + 1).join('/'),
          isDir,
          size: isLast && !entry.isDir ? entry.uncompressedSize : 0,
          children: new Map(),
        }
        cur.children.set(part, child)
        if (isDir) dirCount++
        else fileCount++
      } else if (isLast && !entry.isDir) {
        child.size = entry.uncompressedSize
      }
      cur = child
    }
  }
  return { root, fileCount, dirCount }
}

function renderZipHtml(title: string, archive: ParsedZipArchive): string {
  const { root, fileCount, dirCount } = buildZipTree(archive)
  const textPreviews: Record<string, string> = {}
  let embeddedBytes = 0

  for (const entry of archive.entries) {
    if (entry.isDir || entry.encrypted) continue
    const ext = pathExtension(entry.path)
    if (!TEXT_PREVIEW_EXTS.has(ext)) continue
    if (entry.uncompressedSize > MAX_ZIP_TEXT_ENTRY_BYTES) continue
    if (
      embeddedBytes + entry.uncompressedSize >
      MAX_ZIP_EMBEDDED_PREVIEW_BYTES
    ) {
      continue
    }
    try {
      const bytes = archive.readEntry(entry.path, MAX_ZIP_TEXT_ENTRY_BYTES)
      if (!bytes) continue
      if (embeddedBytes + bytes.byteLength > MAX_ZIP_EMBEDDED_PREVIEW_BYTES) {
        continue
      }
      const probeLen = Math.min(bytes.byteLength, 4096)
      let hasNul = false
      for (let i = 0; i < probeLen; i++) {
        if (bytes[i] === 0) {
          hasNul = true
          break
        }
      }
      if (hasNul) continue
      const text = Buffer.from(
        bytes.buffer,
        bytes.byteOffset,
        bytes.byteLength,
      ).toString('utf8')
      textPreviews[entry.path] = text
      embeddedBytes += bytes.byteLength
    } catch (error) {
      if (
        error instanceof OfficeZipError &&
        (error.code === 'zip_bomb' ||
          error.code === 'size_limit' ||
          error.code === 'path_traversal' ||
          error.code === 'entry_limit')
      ) {
        throw error
      }
      // Skip unreadable/unsupported individual text preview entries while keeping tree intact.
    }
  }

  const renderNodes = (node: ZipTreeNode, depth: number): string => {
    const sorted = [...node.children.values()].sort((a, b) => {
      if (a.isDir !== b.isDir) return a.isDir ? -1 : 1
      return a.name.localeCompare(b.name)
    })
    return sorted
      .map((child) => {
        if (child.isDir) {
          const openAttr = depth === 0 ? ' open' : ''
          return `<details class="zip-dir"${openAttr}><summary style="padding-left:${depth * 14 + 10}px"><span class="zip-name">${escapeHtml(child.name)}/</span><span class="zip-size">${child.children.size}</span></summary>${renderNodes(child, depth + 1)}</details>`
        }
        const previewable = Object.hasOwn(textPreviews, child.path)
        return `<button type="button" class="zip-file" data-zip-path="${escapeHtml(child.path)}" data-previewable="${previewable ? 'true' : 'false'}" style="padding-left:${depth * 14 + 14}px"><span class="zip-name">${escapeHtml(child.name)}</span><span class="zip-size">${escapeHtml(formatByteSize(child.size))}</span></button>`
      })
      .join('')
  }

  const css = `
.zip-layout { display: grid; grid-template-columns: minmax(200px, 38%) 1fr; flex: 1; min-height: 0; }
@media (max-width: 560px) { .zip-layout { grid-template-columns: 1fr; grid-template-rows: 45% 55%; } }
.zip-tree { border-right: 1px solid var(--hairline); overflow: auto; padding: 6px 4px; }
.zip-dir summary, .zip-file {
  display: flex; align-items: center; justify-content: space-between; gap: 8px;
  width: 100%; border: 0; border-radius: 6px; padding: 4px 10px; background: transparent;
  color: var(--ink); font-family: var(--font-mono); font-size: 12px; text-align: left; cursor: default;
}
.zip-dir summary:hover, .zip-file:hover { background: var(--surface); }
.zip-file[aria-current="true"] { background: var(--selected); color: var(--on-selected); font-weight: 600; }
.zip-name { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.zip-size { flex: none; font-size: 11px; color: var(--subtle); font-variant-numeric: tabular-nums; }
.zip-preview { display: flex; flex-direction: column; min-width: 0; min-height: 0; overflow: hidden; }
.zip-preview-head { padding: 7px 12px; border-bottom: 1px solid var(--hairline); background: var(--canvas); font-family: var(--font-mono); font-size: 11.5px; color: var(--muted); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.zip-preview-body { flex: 1; min-height: 0; overflow: auto; margin: 0; padding: 12px 14px; font-family: var(--font-mono); font-size: 12px; line-height: 1.55; white-space: pre-wrap; word-break: break-word; user-select: text; -webkit-user-select: text; }
`
  const metaParts = [
    `${fileCount} ${fileCount === 1 ? 'file' : 'files'}`,
    ...(dirCount > 0
      ? [`${dirCount} ${dirCount === 1 ? 'folder' : 'folders'}`]
      : []),
    formatByteSize(archive.totalUncompressed),
  ]
  const treeHtml =
    renderNodes(root, 0) || '<div class="empty">This archive is empty.</div>'
  const body = `<div class="shell"><div class="topbar"><span class="title">${escapeHtml(title)}</span><span class="meta">${escapeHtml(metaParts.join(' · '))}</span></div><div class="zip-layout"><div class="zip-tree" role="tree">${treeHtml}</div><div class="zip-preview"><div class="zip-preview-head" id="zip-path">Select a file to preview</div><pre class="zip-preview-body" id="zip-body">Click any text file in the archive tree to inspect its contents.</pre></div></div></div>`
  const script = `(function(){
  var PREVIEWS = ${escapeInlineJson(textPreviews)};
  var head = document.getElementById('zip-path');
  var body = document.getElementById('zip-body');
  var buttons = document.querySelectorAll('[data-zip-path]');
  function select(btn){
    var p = btn.getAttribute('data-zip-path') || '';
    buttons.forEach(function(b){ b.setAttribute('aria-current', b === btn ? 'true' : 'false'); });
    head.textContent = p;
    if (Object.prototype.hasOwnProperty.call(PREVIEWS, p)) {
      body.textContent = PREVIEWS[p];
    } else {
      body.textContent = 'Binary or oversized entry — text preview is not available inside this archive.';
    }
  }
  buttons.forEach(function(btn){ btn.addEventListener('click', function(){ select(btn); }); });
  var firstPreviewable = document.querySelector('[data-zip-path][data-previewable="true"]');
  if (firstPreviewable) select(firstPreviewable);
})();`
  return wrapPreviewDocument(title, css, body, script)
}

/**
 * Parses a `.zip`, `.xlsx`, `.docx`, or `.pptx` byte buffer offline using built-in
 * `node:zlib` and renders a self-contained HTML preview document for `vela-artifact://`.
 */
export function renderOfficeOrZipPreviewHtml(
  bytes: Uint8Array,
  relPath: string,
  title?: string,
): string {
  const displayTitle =
    title?.trim() || relPath.slice(relPath.lastIndexOf('/') + 1) || relPath
  const ext = pathExtension(relPath)
  const archive = openZipArchive(bytes)
  switch (ext) {
    case 'xlsx':
      return renderXlsxHtml(displayTitle, parseXlsxArchive(archive))
    case 'docx':
      return renderDocxHtml(displayTitle, parseDocxArchive(archive))
    case 'pptx':
      return renderPptxHtml(displayTitle, parsePptxArchive(archive))
    case 'zip':
      return renderZipHtml(displayTitle, archive)
    default:
      throw new OfficeZipError(
        415,
        'invalid_zip',
        `Unsupported Office or archive extension: .${ext}`,
      )
  }
}
