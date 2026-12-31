/**
 * Unified local and remote transcript I/O layer handling `.jsonl` and
 * `.jsonl.zst` files with strict symlink/containment enforcement. Electron-free.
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
import {
  isZstdTranscriptPath,
  resolveAllowedTranscriptPath,
} from './addressing.ts'
import { withLocalRegularFd } from './local-fd.ts'
import {
  readLocalZstdTranscriptBuffer,
  readLocalZstdTranscriptLines,
  readRemoteZstdTranscriptBuffer,
  readRemoteZstdTranscriptLines,
} from './zstd.ts'

export { resolveAllowedTranscriptPath }

export const toBindingTerminal = (t: HerdrTerminal): BindingTerminal => ({
  address: t.address,
  machine: t.machine,
  cwd: t.cwd,
  argv: t.argv,
  state: t.state,
  title: t.title,
  created_ms: t.created_ms,
  pid: t.pid,
  foreground: t.foreground,
  labels: t.labels,
  status: t.status,
  records: t.records,
  turn: t.turn,
})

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
          isSleepingTerminal: (a: string) =>
            Boolean(client.getSnapshot!().sleeping?.[a]),
          getDisconnectedInfo: (a: string) =>
            client.getSnapshot!().disconnected?.[a],
          listRemoteTerminals: (on: string) =>
            client.getSnapshot!()
              .terminals.filter((t) => t.machine === on && t.state === 'live')
              .map(toBindingTerminal),
        }
      : {}),
    ...(client.readScreen
      ? {
          readScreen: (t: string) =>
            client.readScreen!(t)
              .then((r) => r.text)
              .catch(() => null),
        }
      : {}),
    readLines: ({ on, path, offset, limit }) =>
      client.fileRead({ ...(on !== null ? { on } : {}), path, offset, limit }),
    readLocalFile: async (p, maxBytes) => readLocalFileNoFollow(p, maxBytes),
    async exec({ on, argv, cwd, timeout }) {
      const r = await client.machineExec({
        ...(on !== null ? { on } : {}),
        argv,
        ...(cwd ? { cwd } : {}),
        ...(timeout !== undefined ? { timeout } : {}),
      })
      return {
        code: r.code,
        stdout: r.stdout,
        stderr: r.stderr,
        timedOut: r.timed_out,
        truncated: r.truncated,
      }
    },
  }
}

export function withTerminalTranscriptIO(
  terminal: Pick<BindingTerminal, 'machine' | 'cwd' | 'argv' | 'foreground'>,
  io: TranscriptIO,
): TranscriptIO {
  if (!io.isLocal(terminal.machine)) return io
  const piSessionDir = resolvePiSessionDir({
    rawArgv: terminal.foreground?.argv.length
      ? terminal.foreground.argv
      : terminal.argv,
    cwd: terminal.foreground?.cwd || terminal.cwd,
    homeDir: io.homeDir,
    env: io.piEnv,
    piSessionDir: io.piSessionDir,
    readLocalSettings: true,
  })
  return !piSessionDir || piSessionDir === io.piSessionDir
    ? io
    : { ...io, piSessionDir }
}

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
  const list =
    input.supportsZstdFallback &&
    input.candidatePath.toLowerCase().endsWith('.jsonl')
      ? [input.candidatePath, `${input.candidatePath}.zst`]
      : [input.candidatePath]
  for (const c of list) {
    try {
      const safe = assertUnderAllowedRoot(
        input.engine,
        c,
        input.homeDir,
        rootOpts,
      )
      const st = lstatSync(safe, { throwIfNoEntry: false })
      if (st) return !st.isSymbolicLink() && st.isFile() ? safe : undefined
    } catch {
      return undefined
    }
  }
  return undefined
}

export function readLocalTranscriptFullBuffer(safePath: string): Buffer {
  const buf = isZstdTranscriptPath(safePath)
    ? (readLocalZstdTranscriptBuffer(safePath)?.buffer ?? null)
    : withLocalRegularFd(safePath, (fd) => readFileSync(fd))
  if (buf === null)
    throw new Error(`ENOENT: Transcript file not found: ${safePath}`)
  return buf
}

const toRemoteRel = (p: string, homeDir: string) =>
  isAbsolute(p) ? toHomeRelative(p, homeDir) : p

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
    safePath = resolveAllowedTranscriptPath(engine, filePath, on, io)
  } catch {
    return { head: null, tail: null }
  }

  if (isZstdTranscriptPath(filePath)) {
    try {
      const buf = isLocal
        ? (readLocalZstdTranscriptBuffer(safePath)?.buffer ?? null)
        : await readRemoteZstdTranscriptBuffer({
            on,
            path: toRemoteRel(filePath, io.homeDir),
            io,
            engine,
          })
      if (!buf?.length) return { head: null, tail: null }
      const head = buf.subarray(0, headBytes).toString('utf8')
      if (buf.length <= headBytes) return { head, tail: null }
      const tailStart = Math.max(0, buf.length - (tailBytes || headBytes))
      let tail = buf.subarray(tailStart).toString('utf8')
      const nl = tailStart > 0 ? tail.indexOf('\n') : -1
      if (nl >= 0) tail = tail.slice(nl + 1)
      return { head, tail: tail && tail !== head ? tail : null }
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
    .readLines({ on, path: filePath, offset: 1, limit: input.remoteHeadLines })
    .catch(() => null)
  const head = headRes && headRes.last >= headRes.first ? headRes.text : null
  const rTail = input.remoteTailLines ?? 0
  if (rTail <= 0 || !headRes || headRes.lines <= input.remoteHeadLines)
    return { head, tail: null }
  const tailRes = await io
    .readLines({
      on,
      path: filePath,
      offset: Math.max(input.remoteHeadLines + 1, headRes.lines - rTail + 1),
      limit: rTail,
    })
    .catch(() => null)
  return {
    head,
    tail: tailRes && tailRes.last >= tailRes.first ? tailRes.text : null,
  }
}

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
  const safePath = resolveAllowedTranscriptPath(engine, filePath, on, io)

  const sliceTail = (all: IndexedLine[], truncated = false) => {
    const start = Math.max(0, all.length - limit)
    return {
      lines: all.slice(start),
      totalLines: all.length,
      hasEarlier: start > 0 || truncated,
    }
  }

  if (isZstdTranscriptPath(filePath)) {
    const all = isLocal
      ? (readLocalZstdTranscriptLines(safePath)?.lines ?? [])
      : ((await readRemoteZstdTranscriptLines({
          on,
          path: toRemoteRel(filePath, io.homeDir),
          io,
          engine,
        })) ?? [])
    return sliceTail(all.filter((l) => l.text.trim()))
  }

  if (isLocal) {
    const raw = readLocalBoundedNoFollow(safePath, maxLocalBytes, {
      fromTail: true,
    })
    if (!raw) return { lines: [], totalLines: 0, hasEarlier: false }
    const all = raw
      .split(/\r?\n/)
      .filter((l) => l.trim())
      .map((text, i) => ({ lineNumber: i + 1, text }))
    const st = lstatSync(safePath, { throwIfNoEntry: false })
    return sliceTail(
      all,
      Boolean(
        st && !st.isSymbolicLink() && st.isFile() && st.size > maxLocalBytes,
      ),
    )
  }

  const rel = posix.normalize(
    toRemoteRel(filePath.replaceAll('\\', '/'), io.homeDir),
  )
  const probe = await io.readLines({ on, path: rel, offset: 1, limit: 1 })
  if (probe.lines <= 0) return { lines: [], totalLines: 0, hasEarlier: false }
  const page = await io.readLines({
    on,
    path: rel,
    offset: Math.max(1, probe.lines - limit + 1),
    limit,
  })
  const lines = page.text
    .split(/\r?\n/)
    .map((text, i) => ({ lineNumber: page.first + i, text }))
    .filter((l) => l.text.trim())
  return { lines, totalLines: page.lines, hasEarlier: page.first > 1 }
}
