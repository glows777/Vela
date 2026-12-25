/**
 * Engine-native file checkpoint extraction, live diff preview, and safe restore:
 * - Claude Code `file-history-snapshot` JSONL records + `~/.claude/file-history/<sid>/`
 * - Codex rollout `apply_patch` unified patches (`*** Update/Add/Delete File:`)
 * - `pi` and `vela` transcript `edit`/`write` tool mutations
 *
 * Every path read or written is validated via `resolveSafeWorkspacePath` so path
 * traversal and symlinks escaping the workspace root are strictly rejected.
 */

import { randomUUID } from 'node:crypto'
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { dirname, join } from 'node:path'
import type { Message } from '../../shared/bridge.ts'
import type {
  HerdrRewindCheckpointSource,
  HerdrRewindFilePreview,
  HerdrRewindFileStatus,
  HerdrRewindPreview,
} from '../../shared/herdr-rewind.ts'
import { computeLineDiff, splitDiffLines } from '../../shared/line-diff.ts'
import { asRecord } from './parsers/normalize.ts'
import {
  isBinaryBuffer,
  MAX_DIFF_ROWS_PER_FILE,
  MAX_PREVIEW_FILE_BYTES,
  MAX_PREVIEW_FILES,
  resolveSafeBackupFile,
  resolveSafeWorkspacePath,
  type SafeWorkspacePath,
  WorkspaceContainmentError,
  writeFileAtomicNoFollow,
} from './workspace-path-guard.ts'

export class PatchConflictError extends Error {
  readonly code = 'patch_conflict' as const

  constructor(message: string) {
    super(message)
    this.name = 'PatchConflictError'
  }
}

type FileRestoreTarget = {
  /** Workspace-relative POSIX path validated inside workspaceRoot. */
  relPath: string
  /** Absolute canonical path inside workspaceRoot. */
  absPath: string
  /** Target bytes to restore, or `null` when restoring deletes a newly created file. */
  targetBytes: Buffer | null
}

export type FileCheckpointPlan = {
  source: HerdrRewindCheckpointSource
  targets: FileRestoreTarget[]
}

function readRegularFileNoFollow(absPath: string): Buffer | null {
  const flags =
    constants.O_RDONLY |
    (constants.O_NOFOLLOW ?? 0) |
    (constants.O_NONBLOCK ?? 0)
  let fd: number
  try {
    fd = openSync(absPath, flags)
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code
    if (code === 'ENOENT') return null
    throw error
  }
  try {
    const st = fstatSync(fd)
    if (!st.isFile()) {
      throw new WorkspaceContainmentError(
        absPath,
        `Refusing to read non-regular file: ${absPath}`,
      )
    }
    return readFileSync(fd)
  } finally {
    closeSync(fd)
  }
}

/**
 * Extracts a Claude Code `file-history-snapshot` restore plan for rewinding to
 * before `(targetLineNumber, targetUuid)` in `transcriptPath`.
 * Returns `null` when no file-history backups exist at or after the target turn.
 */
export function buildClaudeFileHistoryPlan(input: {
  transcriptLines: readonly string[]
  targetLineNumber: number
  targetUuid?: string | null
  sessionId: string
  workspaceRoot: string
  claudeConfigDir: string
}): FileCheckpointPlan | null {
  const {
    transcriptLines,
    targetLineNumber,
    targetUuid,
    sessionId,
    workspaceRoot,
    claudeConfigDir,
  } = input
  const earliestBackupByPath = new Map<
    string,
    { safe: SafeWorkspacePath; backupFileName: string | null }
  >()
  let inWindow = false

  for (let i = 0; i < transcriptLines.length; i++) {
    const lineNum = i + 1
    const rawLine = transcriptLines[i]!.trim()
    if (!rawLine) continue
    if (lineNum >= targetLineNumber) inWindow = true
    if (!rawLine.includes('"file-history-snapshot"')) continue
    let parsed: unknown
    try {
      parsed = JSON.parse(rawLine)
    } catch {
      continue
    }
    const rec = asRecord(parsed)
    if (rec?.type !== 'file-history-snapshot') continue
    const snap = asRecord(rec.snapshot)
    const msgId =
      (typeof rec.messageId === 'string' && rec.messageId) ||
      (typeof snap?.messageId === 'string' && snap.messageId) ||
      ''
    if (!inWindow && targetUuid && msgId === targetUuid) {
      inWindow = true
    }
    if (!inWindow) continue
    const tracked = asRecord(snap?.trackedFileBackups)
    if (!tracked) continue

    for (const [rawPath, entryVal] of Object.entries(tracked)) {
      const entry = asRecord(entryVal)
      if (!entry) continue
      const backupFileName =
        typeof entry.backupFileName === 'string' && entry.backupFileName.trim()
          ? entry.backupFileName.trim()
          : entry.backupFileName === null
            ? null
            : undefined
      if (backupFileName === undefined) continue
      const safe = resolveSafeWorkspacePath(workspaceRoot, rawPath)
      if (earliestBackupByPath.has(safe.relPath)) continue
      earliestBackupByPath.set(safe.relPath, { safe, backupFileName })
    }
  }

  if (earliestBackupByPath.size === 0) return null

  const backupRoot = join(claudeConfigDir, 'file-history', sessionId)
  const targets: FileRestoreTarget[] = []
  for (const { safe, backupFileName } of earliestBackupByPath.values()) {
    if (backupFileName === null) {
      targets.push({
        relPath: safe.relPath,
        absPath: safe.absPath,
        targetBytes: null,
      })
      continue
    }
    const safeBackup = resolveSafeBackupFile(backupRoot, backupFileName)
    const bytes = readRegularFileNoFollow(safeBackup)
    if (bytes === null) {
      throw new Error(`Missing Claude file-history backup: ${backupFileName}`)
    }
    targets.push({
      relPath: safe.relPath,
      absPath: safe.absPath,
      targetBytes: bytes,
    })
  }

  return {
    source: 'claude-file-history',
    targets,
  }
}

type PatchHunk = {
  oldLines: string[]
  newLines: string[]
}

type ReverseMutation =
  | { kind: 'add'; rawPath: string }
  | { kind: 'delete'; rawPath: string; deletedLines: string[] }
  | { kind: 'update_hunks'; rawPath: string; hunks: PatchHunk[] }
  | { kind: 'move'; rawPath: string; targetPath: string }
  | {
      kind: 'edit'
      rawPath: string
      oldText: string
      newText: string
      replaceAll: boolean
    }
  | { kind: 'write'; rawPath: string; content: string }

/** Parses Codex `apply_patch` unified patch payloads into structured file mutations. */
export function parseApplyPatchMutations(patchText: string): ReverseMutation[] {
  const lines = patchText.replace(/\r\n/g, '\n').split('\n')
  const mutations: ReverseMutation[] = []
  let i = 0
  while (i < lines.length) {
    const line = lines[i]!
    if (line.startsWith('*** Add File: ')) {
      const rawPath = line.slice('*** Add File: '.length).trim()
      i++
      while (i < lines.length && !lines[i]!.startsWith('*** ')) {
        i++
      }
      if (rawPath) mutations.push({ kind: 'add', rawPath })
      continue
    }
    if (line.startsWith('*** Delete File: ')) {
      const rawPath = line.slice('*** Delete File: '.length).trim()
      const deletedLines: string[] = []
      i++
      while (i < lines.length && !lines[i]!.startsWith('*** ')) {
        const body = lines[i]!
        if (body.startsWith('-')) deletedLines.push(body.slice(1))
        i++
      }
      if (rawPath) mutations.push({ kind: 'delete', rawPath, deletedLines })
      continue
    }
    if (line.startsWith('*** Update File: ')) {
      const rawPath = line.slice('*** Update File: '.length).trim()
      i++
      let moveTo: string | null = null
      if (i < lines.length && lines[i]!.startsWith('*** Move to: ')) {
        moveTo = lines[i]!.slice('*** Move to: '.length).trim()
        i++
      }
      const hunks: PatchHunk[] = []
      let current: PatchHunk | null = null
      while (i < lines.length && !lines[i]!.startsWith('*** ')) {
        const body = lines[i]!
        if (body.startsWith('@@')) {
          if (current && (current.oldLines.length || current.newLines.length)) {
            hunks.push(current)
          }
          current = { oldLines: [], newLines: [] }
        } else if (body === '*** End of File') {
          break
        } else {
          if (!current) current = { oldLines: [], newLines: [] }
          if (body.startsWith('+')) {
            current.newLines.push(body.slice(1))
          } else if (body.startsWith('-')) {
            current.oldLines.push(body.slice(1))
          } else if (body.startsWith(' ')) {
            const ctx = body.slice(1)
            current.oldLines.push(ctx)
            current.newLines.push(ctx)
          }
        }
        i++
      }
      if (current && (current.oldLines.length || current.newLines.length)) {
        hunks.push(current)
      }
      if (rawPath && moveTo) {
        mutations.push({ kind: 'move', rawPath, targetPath: moveTo })
      } else if (rawPath && hunks.length > 0) {
        mutations.push({ kind: 'update_hunks', rawPath, hunks })
      }
      continue
    }
    i++
  }
  return mutations
}

function extractToolMutations(
  toolName: string,
  input: unknown,
): ReverseMutation[] {
  const lower = toolName.trim().toLowerCase()
  if (lower === 'apply_patch') {
    const raw =
      typeof input === 'string'
        ? input
        : typeof asRecord(input)?.patch === 'string'
          ? (asRecord(input)!.patch as string)
          : typeof asRecord(input)?.input === 'string'
            ? (asRecord(input)!.input as string)
            : ''
    return raw ? parseApplyPatchMutations(raw) : []
  }

  const rec = asRecord(input)
  if (!rec) return []
  const rawPath =
    (typeof rec.file_path === 'string' && rec.file_path.trim()) ||
    (typeof rec.path === 'string' && rec.path.trim()) ||
    ''
  if (!rawPath) return []

  if (lower === 'edit' || lower === 'str_replace' || lower === 'edit_file') {
    const oldText =
      typeof rec.old_string === 'string'
        ? rec.old_string
        : typeof rec.oldText === 'string'
          ? rec.oldText
          : null
    const newText =
      typeof rec.new_string === 'string'
        ? rec.new_string
        : typeof rec.newText === 'string'
          ? rec.newText
          : null
    if (oldText !== null && newText !== null && oldText !== newText) {
      return [
        {
          kind: 'edit',
          rawPath,
          oldText,
          newText,
          replaceAll: rec.replace_all === true,
        },
      ]
    }
  }

  if (lower === 'write' || lower === 'write_file' || lower === 'create_file') {
    if (typeof rec.content === 'string') {
      return [{ kind: 'write', rawPath, content: rec.content }]
    }
  }

  return []
}

function findSequenceIndices(
  haystack: readonly string[],
  needle: readonly string[],
): number[] {
  if (needle.length === 0 || needle.length > haystack.length) return []
  const hits: number[] = []
  for (let i = 0; i <= haystack.length - needle.length; i++) {
    let ok = true
    for (let j = 0; j < needle.length; j++) {
      if (haystack[i + j] !== needle[j]) {
        ok = false
        break
      }
    }
    if (ok) hits.push(i)
  }
  return hits
}

function reverseHunksOnText(text: string, hunks: readonly PatchHunk[]): string {
  const trailingNewline = text.endsWith('\n')
  const lines = splitDiffLines(text)
  for (let h = hunks.length - 1; h >= 0; h--) {
    const hunk = hunks[h]!
    if (hunk.newLines.length === 0) {
      throw new PatchConflictError(
        'Cannot reverse deletion-only patch hunk without surrounding context.',
      )
    }
    const hits = findSequenceIndices(lines, hunk.newLines)
    if (hits.length !== 1) {
      throw new PatchConflictError(
        'Workspace file diverged from transcript patch; cannot safely auto-revert.',
      )
    }
    lines.splice(hits[0]!, hunk.newLines.length, ...hunk.oldLines)
  }
  if (lines.length === 0) return ''
  return `${lines.join('\n')}${trailingNewline ? '\n' : ''}`
}

function reverseEditOnText(
  text: string,
  oldText: string,
  newText: string,
  replaceAll: boolean,
): string {
  if (!newText) {
    throw new PatchConflictError(
      'Cannot reverse empty replacement without a workspace snapshot.',
    )
  }
  if (replaceAll) {
    if (!text.includes(newText)) {
      throw new PatchConflictError(
        'Workspace file diverged from recorded edit; cannot safely auto-revert.',
      )
    }
    return text.replaceAll(newText, oldText)
  }
  const first = text.indexOf(newText)
  if (first < 0) {
    throw new PatchConflictError(
      'Workspace file diverged from recorded edit; cannot safely auto-revert.',
    )
  }
  if (text.indexOf(newText, first + newText.length) >= 0) {
    throw new PatchConflictError(
      'Recorded edit matches multiple locations in workspace file; cannot safely auto-revert.',
    )
  }
  return `${text.slice(0, first)}${oldText}${text.slice(first + newText.length)}`
}

/**
 * Reconstructs a reverse file checkpoint plan from transcript tool calls
 * (`apply_patch`, `edit`, `write`) occurring at or after `fromMessageIndex`.
 */
export function buildTranscriptPatchPlan(input: {
  messages: readonly Message[]
  fromMessageIndex: number
  workspaceRoot: string
}): FileCheckpointPlan | null {
  const { messages, fromMessageIndex, workspaceRoot } = input
  const mutations: ReverseMutation[] = []
  for (let i = fromMessageIndex; i < messages.length; i++) {
    const msg = messages[i]!
    if (msg.role !== 'assistant' || !msg.tools?.length) continue
    for (const tool of msg.tools) {
      if (tool.status === 'error' || tool.isError) continue
      mutations.push(...extractToolMutations(tool.name, tool.input))
    }
  }
  if (mutations.length === 0) return null

  const stateByRelPath = new Map<
    string,
    { absPath: string; content: string | null }
  >()
  const touchedOrder: string[] = []

  const ensureLoaded = (rawPath: string) => {
    const safe = resolveSafeWorkspacePath(workspaceRoot, rawPath)
    let entry = stateByRelPath.get(safe.relPath)
    if (!entry) {
      const disk = readRegularFileNoFollow(safe.absPath)
      if (disk && isBinaryBuffer(disk)) {
        throw new PatchConflictError(
          `Cannot reverse text patch on binary file: ${safe.relPath}`,
        )
      }
      entry = {
        absPath: safe.absPath,
        content: disk === null ? null : disk.toString('utf8'),
      }
      stateByRelPath.set(safe.relPath, entry)
      touchedOrder.push(safe.relPath)
    }
    return { relPath: safe.relPath, entry }
  }

  for (let i = mutations.length - 1; i >= 0; i--) {
    const mut = mutations[i]!
    const { relPath, entry } = ensureLoaded(mut.rawPath)
    switch (mut.kind) {
      case 'add':
        entry.content = null
        break
      case 'delete':
        if (mut.deletedLines.length === 0) {
          throw new PatchConflictError(
            `Cannot restore deleted file without original lines: ${relPath}`,
          )
        }
        entry.content = `${mut.deletedLines.join('\n')}\n`
        break
      case 'update_hunks':
        if (entry.content === null) {
          throw new PatchConflictError(
            `File missing on disk while reversing patch: ${relPath}`,
          )
        }
        entry.content = reverseHunksOnText(entry.content, mut.hunks)
        break
      case 'edit':
        if (entry.content === null) {
          throw new PatchConflictError(
            `File missing on disk while reversing edit: ${relPath}`,
          )
        }
        entry.content = reverseEditOnText(
          entry.content,
          mut.oldText,
          mut.newText,
          mut.replaceAll,
        )
        break
      case 'move': {
        const safeTarget = resolveSafeWorkspacePath(
          workspaceRoot,
          mut.targetPath,
        )
        throw new PatchConflictError(
          `File ${relPath} was moved to ${safeTarget.relPath} without a prior git snapshot; cannot safely auto-revert.`,
        )
      }
      case 'write':
        throw new PatchConflictError(
          `File ${relPath} was overwritten by a full Write tool call without a prior git snapshot.`,
        )
    }
  }

  const targets: FileRestoreTarget[] = touchedOrder.map((relPath) => {
    const entry = stateByRelPath.get(relPath)!
    return {
      relPath,
      absPath: entry.absPath,
      targetBytes:
        entry.content === null ? null : Buffer.from(entry.content, 'utf8'),
    }
  })

  return {
    source: 'transcript-patch',
    targets,
  }
}

/** Computes a live `HerdrRewindPreview` for a file-based restore plan using `shared/line-diff.ts`. */
export function buildFileCheckpointPreview(
  plan: FileCheckpointPlan,
  workspaceRoot: string,
): HerdrRewindPreview {
  const changed: Array<{
    target: FileRestoreTarget
    currentBytes: Buffer | null
    status: HerdrRewindFileStatus
  }> = []

  for (const target of plan.targets) {
    const safe = resolveSafeWorkspacePath(workspaceRoot, target.relPath)
    const currentBytes = readRegularFileNoFollow(safe.absPath)
    const equal =
      (currentBytes === null && target.targetBytes === null) ||
      (currentBytes !== null &&
        target.targetBytes !== null &&
        currentBytes.equals(target.targetBytes))
    if (equal) continue
    const status: HerdrRewindFileStatus =
      currentBytes === null
        ? 'added'
        : target.targetBytes === null
          ? 'deleted'
          : 'modified'
    changed.push({ target, currentBytes, status })
  }

  let insertions = 0
  let deletions = 0
  const files: HerdrRewindFilePreview[] = []

  for (let i = 0; i < changed.length; i++) {
    const item = changed[i]!
    const targetBytes = item.target.targetBytes
    const isBinary =
      (item.currentBytes && isBinaryBuffer(item.currentBytes)) ||
      (targetBytes && isBinaryBuffer(targetBytes))
    const tooLarge =
      (item.currentBytes?.byteLength ?? 0) > MAX_PREVIEW_FILE_BYTES ||
      (targetBytes?.byteLength ?? 0) > MAX_PREVIEW_FILE_BYTES

    if (isBinary) {
      if (files.length < MAX_PREVIEW_FILES) {
        files.push({
          path: item.target.relPath,
          status: item.status,
          added: 0,
          removed: 0,
          binary: true,
          rows: [],
        })
      }
      continue
    }

    const oldText = item.currentBytes
      ? item.currentBytes.subarray(0, MAX_PREVIEW_FILE_BYTES).toString('utf8')
      : undefined
    const newText = targetBytes
      ? targetBytes.subarray(0, MAX_PREVIEW_FILE_BYTES).toString('utf8')
      : undefined
    const diff = computeLineDiff(oldText, newText, {
      maxRows: MAX_DIFF_ROWS_PER_FILE,
    })
    insertions += diff.added
    deletions += diff.removed
    if (files.length < MAX_PREVIEW_FILES) {
      files.push({
        path: item.target.relPath,
        status: item.status,
        added: diff.added,
        removed: diff.removed,
        ...(tooLarge || diff.truncated ? { truncated: true } : {}),
        rows: diff.rows,
      })
    }
  }

  return {
    available: true,
    source: plan.source,
    filesChanged: changed.length,
    insertions,
    deletions,
    files,
    ...(changed.length > MAX_PREVIEW_FILES ? { truncatedFiles: true } : {}),
  }
}

/**
 * Safely applies a `FileCheckpointPlan` inside `workspaceRoot`:
 * 1. Re-validates every target path against traversal & symlinks BEFORE any write.
 * 2. Saves a backup copy of current disk files into `backupDir` when provided.
 * 3. Writes restored contents atomically and deletes newly added files cleanly.
 */
export function applyFileCheckpointPlan(
  plan: FileCheckpointPlan,
  workspaceRoot: string,
  backupDir?: string,
): { filesChanged: number } {
  const verified = plan.targets.map((target) => {
    const safe = resolveSafeWorkspacePath(workspaceRoot, target.relPath)
    const currentBytes = readRegularFileNoFollow(safe.absPath)
    return { safe, target, currentBytes }
  })

  const dirty = verified.filter(({ currentBytes, target }) => {
    if (currentBytes === null && target.targetBytes === null) return false
    if (
      currentBytes !== null &&
      target.targetBytes !== null &&
      currentBytes.equals(target.targetBytes)
    ) {
      return false
    }
    return true
  })

  if (dirty.length === 0) return { filesChanged: 0 }

  if (backupDir) {
    const snapDir = join(backupDir, `${Date.now()}-${randomUUID().slice(0, 8)}`)
    for (const { safe, currentBytes } of dirty) {
      if (currentBytes === null) continue
      const dest = join(snapDir, safe.relPath)
      mkdirSync(dirname(dest), { recursive: true })
      writeFileSync(dest, currentBytes)
    }
  }

  for (const { safe, target } of dirty) {
    if (target.targetBytes === null) {
      const st = lstatSync(safe.absPath, { throwIfNoEntry: false })
      if (st) {
        if (st.isSymbolicLink() || !st.isFile()) {
          throw new WorkspaceContainmentError(
            safe.relPath,
            `Refusing to unlink symlink or non-regular file: ${safe.relPath}`,
          )
        }
        unlinkSync(safe.absPath)
      }
    } else {
      writeFileAtomicNoFollow(safe.absPath, target.targetBytes, {
        rejectSymlinkTarget: true,
      })
    }
  }

  return { filesChanged: dirty.length }
}
