/**
 * Pure extraction of edit hunks, deduplicated file paths, and per-turn `+N -M`
 * changed-file summaries across all five engines (`vela`, `claude`, `codex`, `pi`, `agy`).
 */

import type { Message, MessageToolCall } from './bridge.ts'
import type {
  CanonicalTurnChangesSummary,
  CanonicalTurnDiffLine,
} from './herdr-canonical.ts'
import {
  collapseLineDiff,
  computeLineDiff,
  computeSequenceDiff,
  type LineDiffRow,
  splitDiffLines,
} from './line-diff.ts'

export type EditHunk = {
  key: string
  filePath?: string
  oldStr?: string
  newStr?: string
  startLine?: number
}

type TurnChangedFile = {
  path: string
  added: number
  removed: number
  hunks: EditHunk[]
}

export type TurnChangesSummary = {
  files: TurnChangedFile[]
  totalAdded: number
  totalRemoved: number
}

const EDIT_TOOL_NAMES = new Set([
  'edit',
  'multiedit',
  'multi_edit',
  'filechange',
  'edit_file',
  'replace_file_content',
  'multi_replace_file_content',
  'apply_patch',
])

const WRITE_TOOL_NAMES = new Set([
  'write',
  'write_file',
  'write_to_file',
  'create_file',
])

const FILE_PATH_KEYS = [
  'file_path',
  'path',
  'Path',
  'AbsolutePath',
  'TargetFile',
] as const

const CONTENT_KEYS = ['content', 'Content', 'CodeContent'] as const

function readFirstString(
  rec: Record<string, unknown>,
  keys: readonly string[],
): string | undefined {
  for (const key of keys) {
    const val = rec[key]
    if (typeof val === 'string' && val.trim()) return val.trim()
  }
  return undefined
}

function readFirstRawString(
  rec: Record<string, unknown>,
  keys: readonly string[],
): string | undefined {
  for (const key of keys) {
    const val = rec[key]
    if (typeof val === 'string' && val.length > 0) return val
  }
  return undefined
}

function readOptionalPositiveInt(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 1
    ? Math.floor(value)
    : undefined
}

function readSingleHunk(
  rec: Record<string, unknown>,
  key: string,
  fallbackPath?: string,
): EditHunk | undefined {
  const oldStr =
    typeof rec.old_string === 'string'
      ? rec.old_string
      : typeof rec.oldText === 'string'
        ? rec.oldText
        : typeof rec.TargetContent === 'string'
          ? rec.TargetContent
          : undefined
  const newStr =
    typeof rec.new_string === 'string'
      ? rec.new_string
      : typeof rec.newText === 'string'
        ? rec.newText
        : typeof rec.ReplacementContent === 'string'
          ? rec.ReplacementContent
          : undefined
  if (oldStr === undefined && newStr === undefined) return undefined
  const filePath = readFirstString(rec, FILE_PATH_KEYS) ?? fallbackPath
  const startLine = readOptionalPositiveInt(rec.StartLine ?? rec.startLine)
  return {
    key,
    ...(filePath ? { filePath } : {}),
    oldStr,
    newStr,
    ...(startLine !== undefined ? { startLine } : {}),
  }
}

/** Parses Codex `*** Begin Patch` payloads into file-scoped old/new hunks. */
export function parseApplyPatchHunks(patchText: string): EditHunk[] {
  const hunks: EditHunk[] = []
  let currentPath: string | undefined
  let oldBuf: string[] = []
  let newBuf: string[] = []
  let touched = false

  const flush = () => {
    if (currentPath && touched) {
      hunks.push({
        key: `patch-${hunks.length}`,
        filePath: currentPath,
        oldStr: oldBuf.join('\n'),
        newStr: newBuf.join('\n'),
      })
    }
    oldBuf = []
    newBuf = []
    touched = false
  }

  for (const rawLine of patchText.replace(/\r\n/g, '\n').split('\n')) {
    if (
      rawLine.startsWith('*** Add File: ') ||
      rawLine.startsWith('*** Update File: ') ||
      rawLine.startsWith('*** Delete File: ')
    ) {
      flush()
      const idx = rawLine.indexOf(': ')
      currentPath = idx >= 0 ? rawLine.slice(idx + 2).trim() : undefined
      continue
    }
    if (rawLine.startsWith('*** Move to: ')) {
      const moved = rawLine.slice('*** Move to: '.length).trim()
      if (moved) {
        if (currentPath) {
          for (const h of hunks) {
            if (h.filePath === currentPath) h.filePath = moved
          }
        }
        currentPath = moved
      }
      continue
    }
    if (rawLine.startsWith('***') || rawLine.startsWith('@@')) {
      flush()
      continue
    }
    if (!currentPath) continue
    if (rawLine.startsWith('+')) {
      newBuf.push(rawLine.slice(1))
      touched = true
    } else if (rawLine.startsWith('-')) {
      oldBuf.push(rawLine.slice(1))
      touched = true
    } else if (rawLine.startsWith(' ')) {
      const ctx = rawLine.slice(1)
      oldBuf.push(ctx)
      newBuf.push(ctx)
    }
  }
  flush()
  return hunks
}

function findPatchString(input: unknown): string | undefined {
  if (typeof input === 'string') {
    return input.includes('*** Begin Patch') ? input : undefined
  }
  if (typeof input !== 'object' || input === null) return undefined
  for (const val of Object.values(input as Record<string, unknown>)) {
    if (typeof val === 'string' && val.includes('*** Begin Patch')) {
      return val
    }
  }
  return undefined
}

/** Extracts displayable old/new edit hunks from any supported edit or patch tool input. */
export function extractEditHunks(input: unknown): EditHunk[] {
  const patch = findPatchString(input)
  if (patch) return parseApplyPatchHunks(patch)

  if (typeof input !== 'object' || input === null) return []
  const rec = input as Record<string, unknown>
  const parentPath = readFirstString(rec, FILE_PATH_KEYS)

  const list = Array.isArray(rec.edits)
    ? rec.edits
    : Array.isArray(rec.ReplacementChunks)
      ? rec.ReplacementChunks
      : null
  if (list) {
    const hunks: EditHunk[] = []
    for (const item of list) {
      if (typeof item !== 'object' || item === null) continue
      const hunk = readSingleHunk(
        item as Record<string, unknown>,
        `e-${hunks.length}`,
        parentPath,
      )
      if (hunk) hunks.push(hunk)
    }
    if (hunks.length > 0) return hunks
  }

  const single = readSingleHunk(rec, 'single', parentPath)
  return single ? [single] : []
}

/** Returns true when a tool name corresponds to an inline diffable edit or patch tool. */
export function isEditDiffToolName(name: string): boolean {
  return EDIT_TOOL_NAMES.has(name.toLowerCase())
}

/** Extracts distinct file paths touched by an edit/write/patch tool call. */
export function extractEditFilePaths(
  tool: Pick<MessageToolCall, 'name' | 'input'>,
): string[] {
  const paths: string[] = []
  const seen = new Set<string>()
  const push = (raw: string | undefined) => {
    const trimmed = raw?.trim()
    if (!trimmed || seen.has(trimmed)) return
    seen.add(trimmed)
    paths.push(trimmed)
  }

  for (const hunk of extractEditHunks(tool.input)) {
    push(hunk.filePath)
  }
  if (typeof tool.input === 'object' && tool.input !== null) {
    push(readFirstString(tool.input as Record<string, unknown>, FILE_PATH_KEYS))
  }
  return paths
}

/** Computes per-turn changed files (`+added -removed`) across all successful edit/write tools. */
export function collectTurnChanges(
  tools: readonly MessageToolCall[] | undefined,
  parts?: readonly Message[],
): TurnChangesSummary {
  const allTools: MessageToolCall[] = []
  const seenToolIds = new Set<string>()
  const addTools = (list: readonly MessageToolCall[] | undefined) => {
    if (!list) return
    for (const tool of list) {
      if (seenToolIds.has(tool.id)) continue
      seenToolIds.add(tool.id)
      allTools.push(tool)
    }
  }
  if (parts?.length) {
    for (const part of parts) addTools(part.tools)
  }
  addTools(tools)

  const byPath = new Map<string, TurnChangedFile>()
  const ordered: TurnChangedFile[] = []

  const getFile = (filePath: string): TurnChangedFile => {
    let entry = byPath.get(filePath)
    if (!entry) {
      entry = { path: filePath, added: 0, removed: 0, hunks: [] }
      byPath.set(filePath, entry)
      ordered.push(entry)
    }
    return entry
  }

  for (const tool of allTools) {
    if (tool.isError || tool.status === 'error') continue
    const lower = tool.name.toLowerCase()
    if (EDIT_TOOL_NAMES.has(lower)) {
      const hunks = extractEditHunks(tool.input)
      for (const hunk of hunks) {
        if (!hunk.filePath) continue
        const stats = computeLineDiff(hunk.oldStr, hunk.newStr, {
          oldStart: hunk.startLine,
          maxRows: 0,
        })
        if (stats.added === 0 && stats.removed === 0) continue
        const file = getFile(hunk.filePath)
        file.added += stats.added
        file.removed += stats.removed
        file.hunks.push({ ...hunk, key: `${tool.id}:${hunk.key}` })
      }
      continue
    }
    if (
      WRITE_TOOL_NAMES.has(lower) &&
      typeof tool.input === 'object' &&
      tool.input !== null
    ) {
      const rec = tool.input as Record<string, unknown>
      const filePath = readFirstString(rec, FILE_PATH_KEYS)
      if (!filePath) continue
      const content = readFirstRawString(rec, CONTENT_KEYS) ?? ''
      const lineCount = splitDiffLines(content).length
      if (lineCount === 0) continue
      const file = getFile(filePath)
      file.added += lineCount
      file.hunks.push({
        key: `${tool.id}:write`,
        filePath,
        oldStr: '',
        newStr: content,
        startLine: 1,
      })
    }
  }

  const files = ordered.filter((f) => f.added > 0 || f.removed > 0)
  let totalAdded = 0
  let totalRemoved = 0
  for (const file of files) {
    totalAdded += file.added
    totalRemoved += file.removed
  }
  return { files, totalAdded, totalRemoved }
}

/** Formats a changed file path relative to `cwd` when contained inside it. */
export function relativeDisplayPath(
  filePath: string,
  cwd?: string,
): { rel: string; dir: string; base: string } {
  const normFile = filePath.replaceAll('\\', '/').trim()
  const normCwd = cwd?.replaceAll('\\', '/').replace(/\/+$/, '').trim() ?? ''
  const rel =
    normCwd && normFile.startsWith(`${normCwd}/`)
      ? normFile.slice(normCwd.length + 1)
      : normFile
  const slash = rel.lastIndexOf('/')
  if (slash < 0) return { rel, dir: '', base: rel }
  return {
    rel,
    dir: rel.slice(0, slash),
    base: rel.slice(slash + 1),
  }
}

const MAX_CANONICAL_HUNK_PREVIEW_LINES = 80
const MAX_CANONICAL_HUNK_LINE_CHARS = 4_096
const CANONICAL_HUNK_CONTEXT_LINES = 2

function buildHunkPreviewLines(
  oldStr: string | undefined,
  newStr: string | undefined,
): CanonicalTurnDiffLine[] {
  const oldLines = splitDiffLines(oldStr)
  const newLines = splitDiffLines(newStr)
  const { prefix, suffix, midSteps } = computeSequenceDiff(oldLines, newLines)
  const leadStart = Math.max(0, prefix - CANONICAL_HUNK_CONTEXT_LINES)
  const tailCount = Math.min(suffix, CANONICAL_HUNK_CONTEXT_LINES)
  const oldMid = oldLines.slice(prefix, oldLines.length - suffix)
  const newMid = newLines.slice(prefix, newLines.length - suffix)

  const rows: LineDiffRow[] = []
  for (let i = leadStart; i < prefix; i++) {
    rows.push({
      op: 'context',
      oldLine: null,
      newLine: null,
      text: oldLines[i]!,
    })
  }
  if (midSteps) {
    let oi = 0
    let ni = 0
    for (const step of midSteps) {
      if (step === 'context') {
        rows.push({
          op: 'context',
          oldLine: null,
          newLine: null,
          text: oldMid[oi++]!,
        })
        ni++
      } else if (step === 'remove') {
        rows.push({
          op: 'remove',
          oldLine: null,
          newLine: null,
          text: oldMid[oi++]!,
        })
      } else {
        rows.push({
          op: 'add',
          oldLine: null,
          newLine: null,
          text: newMid[ni++]!,
        })
      }
    }
  } else {
    for (const line of oldMid) {
      if (rows.length >= MAX_CANONICAL_HUNK_PREVIEW_LINES) break
      rows.push({ op: 'remove', oldLine: null, newLine: null, text: line })
    }
    for (const line of newMid) {
      if (rows.length >= MAX_CANONICAL_HUNK_PREVIEW_LINES) break
      rows.push({ op: 'add', oldLine: null, newLine: null, text: line })
    }
  }
  const suffixStart = oldLines.length - suffix
  for (let i = suffixStart; i < suffixStart + tailCount; i++) {
    rows.push({
      op: 'context',
      oldLine: null,
      newLine: null,
      text: oldLines[i]!,
    })
  }

  const collapsed = collapseLineDiff(rows, CANONICAL_HUNK_CONTEXT_LINES)
  const out: CanonicalTurnDiffLine[] = []
  for (const entry of collapsed) {
    if (entry.kind !== 'line') continue
    if (out.length >= MAX_CANONICAL_HUNK_PREVIEW_LINES) break
    const text =
      entry.text.length > MAX_CANONICAL_HUNK_LINE_CHARS
        ? `${entry.text.slice(0, MAX_CANONICAL_HUNK_LINE_CHARS)}…`
        : entry.text
    out.push({ kind: entry.op, text })
  }
  return out
}

/**
 * Projects bounded, cross-client `CanonicalTurnChangesSummary` with relative
 * display paths and compact inline hunk preview lines for wire transport.
 */
export function projectCanonicalTurnChanges(
  tools: readonly MessageToolCall[] | undefined,
  workspaceCwd?: string,
): CanonicalTurnChangesSummary | undefined {
  const summary = collectTurnChanges(tools)
  if (summary.files.length === 0) return undefined
  return {
    files: summary.files.map((file) => {
      const display = relativeDisplayPath(file.path, workspaceCwd)
      return {
        path: file.path,
        displayRel: display.rel,
        ...(display.dir ? { displayDir: display.dir } : {}),
        displayBase: display.base,
        added: file.added,
        removed: file.removed,
        hunks: file.hunks.map((hunk) => ({
          id: hunk.key,
          ...(hunk.filePath ? { filePath: hunk.filePath } : {}),
          ...(hunk.startLine !== undefined
            ? { startLine: hunk.startLine }
            : {}),
          previewLines: buildHunkPreviewLines(hunk.oldStr, hunk.newStr),
        })),
      }
    }),
    totalAdded: summary.totalAdded,
    totalRemoved: summary.totalRemoved,
  }
}
