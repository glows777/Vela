/**
 * Host-side remote SSH transcript discovery, atomic in-place session JSONL
 * forking, orphan cleanup, and unified local/remote fork helpers shared by
 * `rewind.ts`, `rewind-context.ts`, and `branch.ts`.
 */

import { randomUUID } from 'node:crypto'
import { rmSync } from 'node:fs'
import type { RemoteCheckpointExecFn } from './checkpoints-remote.ts'
import { allowedRootRelative, isValidSessionId } from './parsers/normalize.ts'
import type { TranscriptEngine } from './parsers/types.ts'
import { normalizeRemoteTranscriptPath } from './remote-probe/exec.ts'
import {
  buildDiscoveredTranscriptPointsFromLines,
  type DiscoveredRewindPoint,
  type DiscoveredTranscriptPoints,
  discoverFileRewindPoints,
  type ForkedSessionFile,
  forkClaudeJsonl,
  forkCodexJsonl,
  forkPiJsonl,
  formatLocalDateSegments,
} from './rewind-fork.ts'
import { REMOTE_REWIND_PYTHON_SCRIPT } from './rewind-remote-script.ts'
import { assertValidMachineName } from './worktree-exec.ts'

const REMOTE_REWIND_TIMEOUT_SEC = 30
const REMOTE_BYTE_MODE_THRESHOLD_BYTES = 64 * 1024 * 1024

type RemoteForkEngine = 'claude' | 'codex' | 'pi'

function resolveValidatedRemotePath(
  engine: TranscriptEngine,
  filePath: string,
): { rootRel: string; normalizedPath: string } {
  const rootRel = allowedRootRelative(engine)
  const normalizedPath = normalizeRemoteTranscriptPath(filePath, rootRel)
  if (!normalizedPath) {
    throw new Error(`Invalid remote transcript path for ${engine}: ${filePath}`)
  }
  return { rootRel, normalizedPath }
}

async function execRemoteRewindScript(
  machineExec: RemoteCheckpointExecFn,
  machine: string,
  spec: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const validMachine = assertValidMachineName(machine)
  if (!validMachine) {
    throw new TypeError(`Invalid remote machine name: ${machine}`)
  }
  const res = await machineExec({
    on: validMachine,
    argv: ['python3', '-c', REMOTE_REWIND_PYTHON_SCRIPT],
    input: JSON.stringify(spec),
    timeout: REMOTE_REWIND_TIMEOUT_SEC,
  })
  if (res.timed_out) {
    throw new Error(`Remote rewind command timed out on ${machine}`)
  }
  if (res.truncated) {
    throw new Error(`Remote rewind response was truncated on ${machine}`)
  }
  if (res.code !== 0) {
    const detail = res.stderr.trim() || `exit code ${res.code ?? 'unknown'}`
    throw new Error(`Remote rewind command failed on ${machine}: ${detail}`)
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(res.stdout)
  } catch {
    throw new Error(`Invalid JSON returned from remote rewind on ${machine}`)
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`Malformed response from remote rewind on ${machine}`)
  }
  const rec = parsed as Record<string, unknown>
  if (rec.ok === false) {
    const msg =
      typeof rec.message === 'string' && rec.message
        ? rec.message
        : `Remote rewind failed on ${machine}`
    throw new Error(msg)
  }
  return rec
}

/**
 * Reads a remote transcript file over 1-RTT `machineExec` and runs canonical
 * host TypeScript transcript parsing via `buildDiscoveredTranscriptPointsFromLines`.
 */
export async function discoverRemoteFileRewindPoints(input: {
  machineExec: RemoteCheckpointExecFn
  machine: string
  engine: TranscriptEngine
  sessionId: string
  filePath: string
  idMode?: 'byte' | 'line'
  maxLineBytes?: number
  maxResponseBytes?: number
}): Promise<DiscoveredTranscriptPoints> {
  const { rootRel, normalizedPath } = resolveValidatedRemotePath(
    input.engine,
    input.filePath,
  )
  const payload = await execRemoteRewindScript(
    input.machineExec,
    input.machine,
    {
      action: 'discover',
      engine: input.engine,
      rootRel,
      path: normalizedPath,
      ...(input.maxLineBytes !== undefined
        ? { maxLineBytes: input.maxLineBytes }
        : {}),
      ...(input.maxResponseBytes !== undefined
        ? { maxResponseBytes: input.maxResponseBytes }
        : {}),
    },
  )
  const fileSizeBytes =
    typeof payload.fileSizeBytes === 'number' &&
    Number.isFinite(payload.fileSizeBytes) &&
    payload.fileSizeBytes >= 0
      ? payload.fileSizeBytes
      : -1
  const rawLines = Array.isArray(payload.lines) ? payload.lines : null
  const offsets = Array.isArray(payload.offsets) ? payload.offsets : null
  if (
    fileSizeBytes < 0 ||
    !rawLines ||
    !offsets ||
    rawLines.length !== offsets.length ||
    rawLines.some((item) => typeof item !== 'string') ||
    offsets.some(
      (item) => typeof item !== 'number' || !Number.isSafeInteger(item),
    )
  ) {
    throw new Error(
      `Malformed discovery payload from remote host ${input.machine}`,
    )
  }
  const compactedLineNumbers = Array.isArray(payload.compactedLines)
    ? new Set(
        payload.compactedLines.filter(
          (item): item is number =>
            typeof item === 'number' && Number.isSafeInteger(item) && item > 0,
        ),
      )
    : undefined
  const effectiveIdMode =
    fileSizeBytes > REMOTE_BYTE_MODE_THRESHOLD_BYTES
      ? 'byte'
      : (input.idMode ?? 'line')
  return buildDiscoveredTranscriptPointsFromLines({
    engine: input.engine,
    sessionId: input.sessionId,
    rawLines: rawLines as string[],
    lineByteOffsets: offsets as number[],
    fileSizeBytes,
    idMode: effectiveIdMode,
    ...(compactedLineNumbers?.size ? { compactedLineNumbers } : {}),
  })
}

/**
 * Recovers full uncompacted prompt text for a remote rewind point whose line was
 * truncated during `discover` (0 SSH calls when `point.textTruncated` is falsy).
 */
export async function recoverRemotePointText(input: {
  machine: string | null
  machineExec?: RemoteCheckpointExecFn
  engine: TranscriptEngine
  sessionId: string
  filePath: string
  point: Pick<
    DiscoveredRewindPoint,
    'text' | 'byteOffset' | 'lineNumber' | 'textTruncated'
  >
}): Promise<string> {
  if (
    !input.point.textTruncated ||
    input.machine === null ||
    !input.machineExec ||
    input.point.byteOffset < 0
  ) {
    return input.point.text
  }
  const { rootRel, normalizedPath } = resolveValidatedRemotePath(
    input.engine,
    input.filePath,
  )
  const payload = await execRemoteRewindScript(
    input.machineExec,
    input.machine,
    {
      action: 'read_line',
      rootRel,
      path: normalizedPath,
      byteOffset: input.point.byteOffset,
    },
  )
  if (typeof payload.line !== 'string' || !payload.line) {
    return input.point.text
  }
  const parsed = buildDiscoveredTranscriptPointsFromLines({
    engine: input.engine,
    sessionId: input.sessionId,
    rawLines: [payload.line],
    lineByteOffsets: [input.point.byteOffset],
    fileSizeBytes: Buffer.byteLength(payload.line, 'utf8'),
    idMode: 'line',
  })
  return parsed.points[0]?.text || input.point.text
}

/**
 * Atomically forks a remote `claude`, `codex`, or `pi` JSONL transcript file
 * in place on the remote host against its full untouched bytes.
 */
export async function forkRemoteJsonl(input: {
  machineExec: RemoteCheckpointExecFn
  machine: string
  engine: RemoteForkEngine
  sourcePath: string
  cutByteOffset?: number
  targetEntryId?: string
  includeTarget?: boolean
  newSessionId?: string
  now?: Date
}): Promise<ForkedSessionFile> {
  const { rootRel, normalizedPath } = resolveValidatedRemotePath(
    input.engine,
    input.sourcePath,
  )
  const newSessionId = input.newSessionId ?? randomUUID()
  if (!isValidSessionId(newSessionId)) {
    throw new Error(`Invalid new ${input.engine} session ID: ${newSessionId}`)
  }
  const now = input.now ?? new Date()
  const payload = await execRemoteRewindScript(
    input.machineExec,
    input.machine,
    {
      action: 'fork',
      engine: input.engine,
      rootRel,
      sourcePath: normalizedPath,
      newSessionId,
      ...(input.cutByteOffset !== undefined
        ? { cutByteOffset: input.cutByteOffset }
        : {}),
      ...(input.targetEntryId !== undefined
        ? { targetEntryId: input.targetEntryId }
        : {}),
      ...(input.includeTarget !== undefined
        ? { includeTarget: input.includeTarget }
        : {}),
      ...(input.engine === 'codex'
        ? { dateSegments: formatLocalDateSegments(now) }
        : {}),
      ...(input.engine === 'pi' ? { nowIso: now.toISOString() } : {}),
    },
  )
  const sessionId = payload.sessionId
  const sessionArg = payload.sessionArg
  const file = payload.file
  if (
    typeof sessionId !== 'string' ||
    !isValidSessionId(sessionId) ||
    typeof sessionArg !== 'string' ||
    !sessionArg ||
    typeof file !== 'string' ||
    !file
  ) {
    throw new Error(`Malformed fork payload from remote host ${input.machine}`)
  }
  return { sessionId, sessionArg, file }
}

/**
 * Unlinks an orphaned forked transcript file strictly inside remote `$HOME/<root_rel>`.
 * Refuses any path outside the allowed root, symlinked paths, or hardlinks.
 */
export async function cleanupRemoteForkedFile(input: {
  machineExec: RemoteCheckpointExecFn
  machine: string
  engine: RemoteForkEngine
  filePath: string
}): Promise<{ removed: boolean }> {
  const { rootRel, normalizedPath } = resolveValidatedRemotePath(
    input.engine,
    input.filePath,
  )
  const payload = await execRemoteRewindScript(
    input.machineExec,
    input.machine,
    {
      action: 'cleanup',
      rootRel,
      filePath: normalizedPath,
    },
  )
  return { removed: payload.removed === true }
}

/** Unified local/remote file transcript point discovery shared by `rewind-context.ts` and `branch.ts`. */
export async function discoverTranscriptPointsForSession(input: {
  machine: string | null
  machineExec?: RemoteCheckpointExecFn
  engine: TranscriptEngine
  sessionId: string
  filePath: string
  homeDir: string
  agyDataDir?: string
  idMode?: 'byte' | 'line'
}): Promise<DiscoveredTranscriptPoints> {
  if (input.machine !== null) {
    if (!input.machineExec) {
      throw new Error(
        `Remote execution is unavailable for machine ${input.machine}`,
      )
    }
    return discoverRemoteFileRewindPoints({
      machineExec: input.machineExec,
      machine: input.machine,
      engine: input.engine,
      sessionId: input.sessionId,
      filePath: input.filePath,
      idMode: input.idMode,
    })
  }
  return discoverFileRewindPoints({
    engine: input.engine,
    sessionId: input.sessionId,
    filePath: input.filePath,
    homeDir: input.homeDir,
    ...(input.agyDataDir ? { agyDataDir: input.agyDataDir } : {}),
    idMode: input.idMode ?? 'byte',
  })
}

/** Unified local/remote file-transcript fork helper shared by `rewind.ts` and `branch.ts`. */
export async function forkTranscriptForSession(input: {
  machine: string | null
  machineExec?: RemoteCheckpointExecFn
  engine: RemoteForkEngine
  sourcePath: string
  homeDir: string
  now: Date
  cutByteOffset?: number
  targetEntryId?: string
  includeTarget?: boolean
}): Promise<ForkedSessionFile> {
  if (input.machine !== null) {
    if (!input.machineExec) {
      throw new Error(
        `Remote execution is unavailable for machine ${input.machine}`,
      )
    }
    return forkRemoteJsonl({
      machineExec: input.machineExec,
      machine: input.machine,
      engine: input.engine,
      sourcePath: input.sourcePath,
      cutByteOffset: input.cutByteOffset,
      targetEntryId: input.targetEntryId,
      includeTarget: input.includeTarget,
      now: input.now,
    })
  }
  if (input.engine === 'pi') {
    return forkPiJsonl({
      sourcePath: input.sourcePath,
      targetEntryId: input.targetEntryId,
      includeTarget: Boolean(input.includeTarget),
      homeDir: input.homeDir,
      now: input.now,
    })
  }
  if (input.engine === 'codex') {
    return forkCodexJsonl({
      sourcePath: input.sourcePath,
      cutByteOffset: input.cutByteOffset ?? 0,
      homeDir: input.homeDir,
      now: input.now,
    })
  }
  return forkClaudeJsonl({
    sourcePath: input.sourcePath,
    cutByteOffset: input.cutByteOffset ?? 0,
    homeDir: input.homeDir,
  })
}

/** Best-effort orphan cleanup for either a local or remote forked JSONL file. */
export async function cleanupForkedSessionFile(input: {
  forkedFile: ForkedSessionFile | null
  engine: string
  machine: string | null
  machineExec?: RemoteCheckpointExecFn
}): Promise<void> {
  if (!input.forkedFile) return
  if (input.machine === null) {
    rmSync(input.forkedFile.file, { force: true })
    return
  }
  if (
    !input.machineExec ||
    (input.engine !== 'claude' &&
      input.engine !== 'codex' &&
      input.engine !== 'pi')
  ) {
    return
  }
  await cleanupRemoteForkedFile({
    machineExec: input.machineExec,
    machine: input.machine,
    engine: input.engine,
    filePath: input.forkedFile.file,
  }).catch(() => {})
}
