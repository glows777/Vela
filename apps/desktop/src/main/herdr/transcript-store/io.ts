/**
 * Unified local and remote transcript I/O layer handling both `.jsonl` and
 * `.jsonl.zst` files transparently with strict symlink/containment enforcement.
 * Strictly Electron-free.
 */

import { lstatSync, readFileSync } from 'node:fs'
import { isAbsolute, posix } from 'node:path'
import type {
  HerdrExecOptions,
  HerdrExecResult,
  HerdrFileReadOptions,
  HerdrFileReadResult,
  HerdrSnapshot,
  HerdrTerminal,
} from '../../../shared/herdr.ts'
import {
  assertUnderAllowedRoot,
  readLocalFileNoFollow,
  resolvePiSessionDir,
  toHomeRelative,
} from '../parsers/normalize.ts'
import type {
  BindingTerminal,
  IndexedLine,
  TranscriptEngine,
  TranscriptIO,
} from '../parsers/types.ts'
import { readLocalBoundedNoFollow } from '../safe-fs.ts'
import { isZstdTranscriptPath } from './addressing.ts'
import { withLocalRegularFd } from './local-fd.ts'
import {
  readLocalZstdTranscriptBuffer,
  readLocalZstdTranscriptLines,
  readRemoteZstdTranscriptBuffer,
  readRemoteZstdTranscriptLines,
} from './zstd.ts'

/** Projects a `HerdrTerminal` into the minimal `BindingTerminal` shape used by transcript I/O. */
export function toBindingTerminal(terminal: HerdrTerminal): BindingTerminal {
  return {
    address: terminal.address,
    machine: terminal.machine,
    cwd: terminal.cwd,
    argv: terminal.argv,
    state: terminal.state,
    title: terminal.title,
    created_ms: terminal.created_ms,
    pid: terminal.pid,
    foreground: terminal.foreground,
    labels: terminal.labels,
    status: terminal.status,
    records: terminal.records,
    turn: terminal.turn,
  }
}

/** Minimal structural `HerdrClient` surface needed by `createClientIO` (avoids client.ts import cycles). */
type TranscriptClientLike = {
  fileRead(opts: HerdrFileReadOptions): Promise<HerdrFileReadResult>
  machineExec(opts: HerdrExecOptions): Promise<HerdrExecResult>
  getSnapshot?: () => HerdrSnapshot
  readScreen?: (terminal: string) => Promise<{ text: string }>
}

/** Adapts a `HerdrClient`-compatible transport + local symlink-safe `fs` into `TranscriptIO`. */
export function createClientIO(
  client: TranscriptClientLike,
  homeDir: string,
  agyDataDir?: string,
  codexHome?: string,
  extra?: { piSessionDir?: string; claudeConfigDir?: string },
): TranscriptIO {
  const resolvedCodexHome = codexHome ?? process.env.CODEX_HOME?.trim()
  const resolvedClaudeConfigDir =
    extra?.claudeConfigDir ?? process.env.CLAUDE_CONFIG_DIR?.trim()
  const envPiSessionDir = process.env.PI_CODING_AGENT_SESSION_DIR?.trim()
  const envPiAgentDir = process.env.PI_CODING_AGENT_DIR?.trim()
  const piEnv =
    !extra?.piSessionDir && (envPiSessionDir || envPiAgentDir)
      ? {
          ...(envPiSessionDir
            ? { PI_CODING_AGENT_SESSION_DIR: envPiSessionDir }
            : {}),
          ...(envPiAgentDir ? { PI_CODING_AGENT_DIR: envPiAgentDir } : {}),
        }
      : undefined
  const resolvedPiSessionDir =
    extra?.piSessionDir ?? resolvePiSessionDir({ homeDir, env: piEnv })
  return {
    homeDir,
    ...(agyDataDir ? { agyDataDir } : {}),
    ...(resolvedCodexHome ? { codexHome: resolvedCodexHome } : {}),
    ...(resolvedPiSessionDir ? { piSessionDir: resolvedPiSessionDir } : {}),
    ...(piEnv ? { piEnv } : {}),
    ...(resolvedClaudeConfigDir
      ? { claudeConfigDir: resolvedClaudeConfigDir }
      : {}),
    remoteLookKey: client,
    isLocal: (on) => on === null,
    ...(client.getSnapshot
      ? {
          isSleepingTerminal(address: string) {
            return Boolean(client.getSnapshot!().sleeping?.[address])
          },
          getDisconnectedInfo(address: string) {
            return client.getSnapshot!().disconnected?.[address]
          },
          listRemoteTerminals(on: string) {
            return client.getSnapshot!()
              .terminals.filter((t) => t.machine === on && t.state === 'live')
              .map(toBindingTerminal)
          },
        }
      : {}),
    ...(client.readScreen
      ? {
          async readScreen(terminal: string) {
            try {
              const res = await client.readScreen!(terminal)
              return res.text
            } catch {
              return null
            }
          },
        }
      : {}),
    async readLines({ on, path, offset, limit }) {
      return client.fileRead({
        ...(on !== null ? { on } : {}),
        path,
        offset,
        limit,
      })
    },
    async readLocalFile(filePath, maxBytes) {
      return readLocalFileNoFollow(filePath, maxBytes)
    },
    async exec({ on, argv, cwd, timeout }) {
      const res = await client.machineExec({
        ...(on !== null ? { on } : {}),
        argv,
        ...(cwd ? { cwd } : {}),
        ...(timeout !== undefined ? { timeout } : {}),
      })
      return {
        code: res.code,
        stdout: res.stdout,
        stderr: res.stderr,
        timedOut: res.timed_out,
        truncated: res.truncated,
      }
    },
  }
}

/**
 * Enriches `io` with a terminal-scoped `piSessionDir` when a local `pi` terminal
 * passes `--session-dir`, `--agent-dir`, or inline `PI_CODING_AGENT_*` env vars.
 */
export function withTerminalTranscriptIO(
  terminal: Pick<BindingTerminal, 'machine' | 'cwd' | 'argv' | 'foreground'>,
  io: TranscriptIO,
): TranscriptIO {
  if (!io.isLocal(terminal.machine)) return io
  const rawArgv = terminal.foreground?.argv.length
    ? terminal.foreground.argv
    : terminal.argv
  const cwd = terminal.foreground?.cwd || terminal.cwd
  const piSessionDir = resolvePiSessionDir({
    rawArgv,
    cwd,
    homeDir: io.homeDir,
    env: io.piEnv,
    piSessionDir: io.piSessionDir,
    readLocalSettings: true,
  })
  if (!piSessionDir || piSessionDir === io.piSessionDir) return io
  return { ...io, piSessionDir }
}

/**
 * Resolves a local transcript path under the engine's allowed root, optionally
 * falling back to `<path>.zst` when `supportsZstdFallback` is enabled and the
 * uncompressed `.jsonl` file is absent.
 */
export function resolveLocalTranscriptWithZstdFallback(input: {
  engine: TranscriptEngine
  candidatePath: string
  homeDir: string
  supportsZstdFallback: boolean
  agyDataDir?: string
  codexHome?: string
  piSessionDir?: string
  claudeConfigDir?: string
}): string | undefined {
  const rootOpts = {
    verifyLocal: true,
    ...(input.agyDataDir ? { agyDataDir: input.agyDataDir } : {}),
    ...(input.codexHome ? { codexHome: input.codexHome } : {}),
    ...(input.piSessionDir ? { piSessionDir: input.piSessionDir } : {}),
    ...(input.claudeConfigDir
      ? { claudeConfigDir: input.claudeConfigDir }
      : {}),
  }
  try {
    const safe = assertUnderAllowedRoot(
      input.engine,
      input.candidatePath,
      input.homeDir,
      rootOpts,
    )
    const st = lstatSync(safe, { throwIfNoEntry: false })
    if (st) {
      return !st.isSymbolicLink() && st.isFile() ? safe : undefined
    }
  } catch {
    return undefined
  }
  if (
    input.supportsZstdFallback &&
    input.candidatePath.toLowerCase().endsWith('.jsonl')
  ) {
    try {
      const safeZst = assertUnderAllowedRoot(
        input.engine,
        `${input.candidatePath}.zst`,
        input.homeDir,
        rootOpts,
      )
      const stZst = lstatSync(safeZst, { throwIfNoEntry: false })
      return stZst && !stZst.isSymbolicLink() && stZst.isFile()
        ? safeZst
        : undefined
    } catch {
      return undefined
    }
  }
  return undefined
}

/**
 * Reads an entire local transcript file (`.jsonl` or `.jsonl.zst`) into a UTF-8
 * buffer with `O_NOFOLLOW` and regular-file validation.
 */
export function readLocalTranscriptFullBuffer(safePath: string): Buffer {
  if (isZstdTranscriptPath(safePath)) {
    const loaded = readLocalZstdTranscriptBuffer(safePath)
    if (!loaded) {
      throw new Error(`ENOENT: Transcript file not found: ${safePath}`)
    }
    return loaded.buffer
  }
  const buf = withLocalRegularFd(safePath, (fd) => readFileSync(fd))
  if (buf === null) {
    throw new Error(`ENOENT: Transcript file not found: ${safePath}`)
  }
  return buf
}

function sliceHeadAndTailFromBuffer(
  buf: Buffer,
  headBytes: number,
  tailBytes: number,
): { head: string | null; tail: string | null } {
  if (buf.length === 0) return { head: null, tail: null }
  const head = buf.subarray(0, Math.min(buf.length, headBytes)).toString('utf8')
  if (buf.length <= headBytes) return { head, tail: null }
  const tailStart = Math.max(0, buf.length - tailBytes)
  let tail = buf.subarray(tailStart).toString('utf8')
  if (tailStart > 0) {
    const nl = tail.indexOf('\n')
    if (nl >= 0) tail = tail.slice(nl + 1)
  }
  return { head, tail: tail && tail !== head ? tail : null }
}

/**
 * Reads bounded head and optional tail text slices from a local or remote
 * `.jsonl` or `.jsonl.zst` transcript under the engine's allowed root.
 */
export async function readTranscriptHeadAndTail(input: {
  engine: TranscriptEngine
  filePath: string
  on: string | null
  io: TranscriptIO
  headBytes: number
  tailBytes?: number
  remoteHeadLines: number
  remoteTailLines?: number
}): Promise<{ head: string | null; tail: string | null }> {
  const { engine, filePath, on, io, headBytes } = input
  const tailBytes = input.tailBytes ?? 0
  const isLocal = io.isLocal(on)
  let safePath: string
  try {
    safePath = assertUnderAllowedRoot(engine, filePath, io.homeDir, {
      agyDataDir: isLocal ? io.agyDataDir : undefined,
      codexHome: isLocal ? io.codexHome : undefined,
      piSessionDir: isLocal ? io.piSessionDir : undefined,
      claudeConfigDir: isLocal ? io.claudeConfigDir : undefined,
      verifyLocal: isLocal,
    })
  } catch {
    return { head: null, tail: null }
  }

  if (isZstdTranscriptPath(filePath)) {
    try {
      const buf = isLocal
        ? (readLocalZstdTranscriptBuffer(safePath)?.buffer ?? null)
        : await readRemoteZstdTranscriptBuffer({
            on,
            path: isAbsolute(filePath)
              ? toHomeRelative(filePath, io.homeDir)
              : filePath,
            io,
            engine,
          })
      if (!buf) return { head: null, tail: null }
      return sliceHeadAndTailFromBuffer(buf, headBytes, tailBytes || headBytes)
    } catch {
      return { head: null, tail: null }
    }
  }

  if (isLocal) {
    const head = readLocalBoundedNoFollow(safePath, headBytes, {
      fromTail: false,
      emptyAsNull: true,
    })
    if (tailBytes <= 0) return { head, tail: null }
    const tail = readLocalBoundedNoFollow(safePath, tailBytes, {
      fromTail: true,
      emptyAsNull: true,
    })
    return { head, tail: tail === head ? null : tail }
  }

  const headRes = await io
    .readLines({
      on,
      path: filePath,
      offset: 1,
      limit: input.remoteHeadLines,
    })
    .catch(() => null)
  const head = headRes && headRes.last >= headRes.first ? headRes.text : null
  const remoteTailLines = input.remoteTailLines ?? 0
  if (
    remoteTailLines <= 0 ||
    !headRes ||
    headRes.lines <= input.remoteHeadLines
  ) {
    return { head, tail: null }
  }
  const tailOffset = Math.max(
    input.remoteHeadLines + 1,
    headRes.lines - remoteTailLines + 1,
  )
  const tailRes = await io
    .readLines({
      on,
      path: filePath,
      offset: tailOffset,
      limit: remoteTailLines,
    })
    .catch(() => null)
  const tail = tailRes && tailRes.last >= tailRes.first ? tailRes.text : null
  return { head, tail }
}

/**
 * Reads the trailing `limit` non-empty lines of a local or remote `.jsonl` or
 * `.jsonl.zst` transcript file (used by sidechain subagent drill-down).
 */
export async function readTranscriptTailLines(input: {
  engine: TranscriptEngine
  filePath: string
  on: string | null
  io: TranscriptIO
  limit: number
  maxLocalBytes: number
}): Promise<{ lines: IndexedLine[]; totalLines: number; hasEarlier: boolean }> {
  const { engine, filePath, on, io, maxLocalBytes } = input
  const limit = Math.max(1, Math.min(1000, Math.floor(input.limit)))
  const isLocal = io.isLocal(on)

  if (isZstdTranscriptPath(filePath)) {
    const safePath = assertUnderAllowedRoot(engine, filePath, io.homeDir, {
      agyDataDir: isLocal ? io.agyDataDir : undefined,
      codexHome: isLocal ? io.codexHome : undefined,
      piSessionDir: isLocal ? io.piSessionDir : undefined,
      claudeConfigDir: isLocal ? io.claudeConfigDir : undefined,
      verifyLocal: isLocal,
    })
    const allLines = isLocal
      ? (readLocalZstdTranscriptLines(safePath)?.lines ?? [])
      : ((await readRemoteZstdTranscriptLines({
          on,
          path: isAbsolute(filePath)
            ? toHomeRelative(filePath, io.homeDir)
            : filePath,
          io,
          engine,
        })) ?? [])
    const nonEmpty = allLines.filter((l) => l.text.trim().length > 0)
    const startIdx = Math.max(0, nonEmpty.length - limit)
    return {
      lines: nonEmpty.slice(startIdx),
      totalLines: nonEmpty.length,
      hasEarlier: startIdx > 0,
    }
  }

  if (isLocal) {
    const safePath = assertUnderAllowedRoot(engine, filePath, io.homeDir, {
      agyDataDir: io.agyDataDir,
      codexHome: io.codexHome,
      piSessionDir: io.piSessionDir,
      claudeConfigDir: io.claudeConfigDir,
      verifyLocal: true,
    })
    const raw = readLocalBoundedNoFollow(safePath, maxLocalBytes, {
      fromTail: true,
    })
    if (!raw) return { lines: [], totalLines: 0, hasEarlier: false }
    const allLines = raw.split(/\r?\n/).filter((l) => l.trim().length > 0)
    const total = allLines.length
    const startIdx = Math.max(0, total - limit)
    const slice = allLines.slice(startIdx)
    const lines: IndexedLine[] = slice.map((text, idx) => ({
      lineNumber: startIdx + idx + 1,
      text,
    }))
    let truncatedByBytes = false
    try {
      const st = lstatSync(safePath)
      if (!st.isSymbolicLink() && st.isFile()) {
        truncatedByBytes = st.size > maxLocalBytes
      }
    } catch {
      truncatedByBytes = false
    }
    return {
      lines,
      totalLines: total,
      hasEarlier: startIdx > 0 || truncatedByBytes,
    }
  }

  assertUnderAllowedRoot(engine, filePath, io.homeDir, { verifyLocal: false })
  const normalized = filePath.replaceAll('\\', '/')
  const rel = posix.normalize(
    isAbsolute(normalized)
      ? toHomeRelative(normalized, io.homeDir)
      : normalized,
  )
  const probe = await io.readLines({ on, path: rel, offset: 1, limit: 1 })
  const totalLines = probe.lines
  if (totalLines <= 0) return { lines: [], totalLines: 0, hasEarlier: false }
  const offset = Math.max(1, totalLines - limit + 1)
  const page = await io.readLines({ on, path: rel, offset, limit })
  const rawLines = page.text.split(/\r?\n/)
  const lines: IndexedLine[] = []
  for (let i = 0; i < rawLines.length; i++) {
    const text = rawLines[i]!
    if (text.trim()) {
      lines.push({ lineNumber: page.first + i, text })
    }
  }
  return {
    lines,
    totalLines: page.lines,
    hasEarlier: page.first > 1,
  }
}
