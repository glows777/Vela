/**
 * Strict fail-closed parser and shared types for 1-RTT remote `LookScript` output.
 */

import { posix } from 'node:path'
import {
  type CodexOpenFd,
  hasUnsafePathChars,
  normalizeRemoteHome,
} from './adapters/codex/fallback-select.ts'
import { MAX_FD_ENTRIES, MAX_LSOF_BYTES, scanLsofFieldOutput } from './lsof.ts'
import {
  asRecord,
  isValidPid,
  isValidSessionId,
  UUID_RE,
} from './parsers/normalize.ts'

export const REMOTE_LOOK_VERSION = 1
export const REMOTE_LOOK_MAX_STDOUT_BYTES = 1024 * 1024

const MAX_PID = 0x7fffffff
const MAX_CLAUDE_META_BYTES = 65_536
const MAX_CODEX_CHILDREN = 16

export type NormalizedRemoteLookRequest = {
  claudePids: number[]
  codexPids: number[]
  agyPids: number[]
  piSessionIds: string[]
}

export type RemoteClaudeSessionRecord = {
  pid: number
  sessionId: string
  cwd: string
}

type RemoteCodexDaemonPid =
  | { kind: 'none' }
  | { kind: 'pid'; pid: number }
  | { kind: 'unknown' }
  | { kind: 'error' }

type RemoteCodexLook = {
  mode: 'proc' | 'lsof' | 'none'
  lsofOk: boolean
  alivePids: Set<number>
  gonePids: Set<number>
  overflowPids: Set<number>
  fdsByPid: Map<number, CodexOpenFd[]>
  childrenByPid: Map<number, number[] | null>
  appServerPid: RemoteCodexDaemonPid
  lockMtimes: Map<string, number>
  lockMtimesState: 'ok' | 'error' | 'unavailable'
}

export type RemoteAgyLookEntry =
  | { kind: 'locks'; paths: string[] }
  | { kind: 'dbs'; paths: string[] }
  | { kind: 'none' }
  | { kind: 'error' }

type RemoteFileIndex = {
  paths: string[]
  complete: boolean
}

export type RemoteMachineLook = {
  os: string
  remoteHome: string
  remoteNowSec: number | null
  probedClaudePids: Set<number>
  probedCodexPids: Set<number>
  probedAgyPids: Set<number>
  probedPiSessionIds: Set<string>
  claudeByPid: Map<number, RemoteClaudeSessionRecord>
  claudeSessionsComplete: boolean
  codex: RemoteCodexLook
  agyByPid: Map<number, RemoteAgyLookEntry>
  files: {
    claude: RemoteFileIndex
    codex: RemoteFileIndex
    pi: RemoteFileIndex
  }
}

/** Shared strict validator for `.claude/sessions/<pid>.json` metadata records. */
export function parseClaudePidSessionJson(
  text: string | null | undefined,
  expectedPid: number,
  options?: { allowWindowsAbs?: boolean },
): RemoteClaudeSessionRecord | null {
  if (!text || text.length > MAX_CLAUDE_META_BYTES) return null
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    return null
  }
  const rec = asRecord(parsed)
  if (!rec || (rec.pid !== undefined && rec.pid !== expectedPid)) return null
  if (typeof rec.sessionId !== 'string' || !isValidSessionId(rec.sessionId)) {
    return null
  }
  if (typeof rec.cwd !== 'string') return null
  const isAbs = options?.allowWindowsAbs
    ? posix.isAbsolute(rec.cwd) || /^[A-Za-z]:[\\/]/.test(rec.cwd)
    : posix.isAbsolute(rec.cwd) && !hasUnsafePathChars(rec.cwd)
  if (!isAbs) return null
  return { pid: expectedPid, sessionId: rec.sessionId, cwd: rec.cwd }
}

function parseStrictOctalWritable(raw: string): boolean {
  const trimmed = raw.trim()
  if (!trimmed || !/^[0-7]{1,17}$/.test(trimmed)) return false
  const flags = Number.parseInt(trimmed, 8)
  if (!Number.isSafeInteger(flags)) return false
  const acc = flags & 3
  return acc === 1 || acc === 2
}

function parseStrictPidToken(raw: string): number | null {
  if (!/^\d+$/.test(raw)) return null
  const pid = Number(raw)
  return isValidPid(pid) && pid <= MAX_PID ? pid : null
}

function pushSafeRelativeFile(
  target: string[],
  seen: Set<string>,
  rawPath: string,
  expectedPrefix: string,
): void {
  if (
    !rawPath ||
    hasUnsafePathChars(rawPath) ||
    !rawPath.startsWith(expectedPrefix) ||
    seen.has(rawPath)
  ) {
    return
  }
  seen.add(rawPath)
  target.push(rawPath)
}

function parseCodexLsofIntoMap(
  lines: readonly string[],
  alivePids: Set<number>,
  fdsByPid: Map<number, CodexOpenFd[]>,
  overflowPids: Set<number>,
): boolean {
  if (lines.length === 0) return true
  const stdout = `${lines.join('\n')}\n`
  if (stdout.length > MAX_LSOF_BYTES) return false
  const perPidCount = new Map<number, number>()
  const ok = scanLsofFieldOutput(stdout, {
    rejectOrphanTags: new Set(['a', 'n']),
    onDescriptor: (rec) => {
      alivePids.add(rec.pid)
      if (
        !/^\d+$/.test(rec.fd) ||
        rec.name === undefined ||
        rec.name.endsWith(' (deleted)')
      ) {
        return true
      }
      const nextCount = (perPidCount.get(rec.pid) ?? 0) + 1
      perPidCount.set(rec.pid, nextCount)
      if (nextCount > MAX_FD_ENTRIES) {
        overflowPids.add(rec.pid)
        return true
      }
      if (!rec.name.includes('/.codex/')) return true
      let list = fdsByPid.get(rec.pid)
      if (!list) {
        list = []
        fdsByPid.set(rec.pid, list)
      }
      list.push({
        path: rec.name,
        writable: rec.access === 'w' || rec.access === 'u',
      })
      return true
    },
  })
  if (!ok) return false
  for (const line of lines) {
    if (line.startsWith('p')) {
      const pid = parseStrictPidToken(line.slice(1))
      if (pid) alivePids.add(pid)
    }
  }
  return true
}

/**
 * Parses 1-RTT `LookScript` stdout strictly.
 * Returns `null` on size overflow, missing start/end sentinels, invalid HOME/OS, or
 * malformed framing so callers fall back cleanly to per-probe paths or `unbound`.
 */
export function parseRemoteLookOutput(
  stdout: string,
  requested: NormalizedRemoteLookRequest,
): RemoteMachineLook | null {
  if (
    !stdout ||
    stdout.length > REMOTE_LOOK_MAX_STDOUT_BYTES ||
    !stdout.endsWith('\n')
  ) {
    return null
  }
  const lines = stdout.slice(0, -1).split('\n')
  if (
    lines.length < 3 ||
    lines[0] !== `V\t${REMOTE_LOOK_VERSION}` ||
    lines.at(-1) !== `END\t${REMOTE_LOOK_VERSION}`
  ) {
    return null
  }

  let osName = ''
  let remoteHome: string | null = null
  let remoteNowSec: number | null = null
  let claudeSessionsComplete = false
  const claudeByPid = new Map<number, RemoteClaudeSessionRecord>()

  let codexMode: RemoteCodexLook['mode'] = 'none'
  let lsofOk = false
  const lsofLines: string[] = []
  const alivePids = new Set<number>()
  const gonePids = new Set<number>()
  const overflowPids = new Set<number>()
  const fdsByPid = new Map<number, CodexOpenFd[]>()
  const childrenByPid = new Map<number, number[] | null>()
  let appServerPid: RemoteCodexDaemonPid = { kind: 'unknown' }
  const lockMtimes = new Map<string, number>()
  let lockMtimesState: RemoteCodexLook['lockMtimesState'] = 'unavailable'

  const agyByPid = new Map<number, RemoteAgyLookEntry>()
  const piFiles: string[] = []
  const piSeen = new Set<string>()
  let piComplete = false
  const claudeFiles: string[] = []
  const claudeSeen = new Set<string>()
  let claudeFilesComplete = false
  const codexFiles: string[] = []
  const codexSeen = new Set<string>()
  let codexFilesComplete = false

  for (let i = 1; i < lines.length - 1; i++) {
    const line = lines[i]!
    if (!line) continue
    const t1 = line.indexOf('\t')
    if (t1 <= 0) continue
    const tag = line.slice(0, t1)
    const rest = line.slice(t1 + 1)

    switch (tag) {
      case 'OS':
        osName = rest.trim()
        break
      case 'HOME':
        remoteHome = normalizeRemoteHome(rest)
        break
      case 'NOW': {
        if (/^\d+$/.test(rest.trim())) {
          const n = Number(rest.trim())
          if (Number.isSafeInteger(n) && n > 0) remoteNowSec = n
        }
        break
      }
      case 'CL_SESS_COMPLETE':
        claudeSessionsComplete = rest.trim() === '1'
        break
      case 'C': {
        const t2 = rest.indexOf('\t')
        if (t2 <= 0) break
        const pid = parseStrictPidToken(rest.slice(0, t2))
        if (!pid) break
        const rec = parseClaudePidSessionJson(rest.slice(t2 + 1), pid)
        if (rec) claudeByPid.set(rec.pid, rec)
        break
      }
      case 'CX_DAEMON': {
        if (rest === 'none') appServerPid = { kind: 'none' }
        else if (rest === 'unknown') appServerPid = { kind: 'unknown' }
        else if (rest === 'error') appServerPid = { kind: 'error' }
        else if (rest.startsWith('pid\t')) {
          const pid = parseStrictPidToken(rest.slice(4))
          appServerPid = pid ? { kind: 'pid', pid } : { kind: 'error' }
        } else {
          appServerPid = { kind: 'error' }
        }
        break
      }
      case 'CX_MODE':
        if (rest === 'proc' || rest === 'lsof') codexMode = rest
        break
      case 'CX_ALIVE': {
        const pid = parseStrictPidToken(rest)
        if (pid) alivePids.add(pid)
        break
      }
      case 'CX_GONE': {
        const pid = parseStrictPidToken(rest)
        if (pid) gonePids.add(pid)
        break
      }
      case 'CX_CH_OVERFLOW': {
        const pid = parseStrictPidToken(rest)
        if (pid) childrenByPid.set(pid, null)
        break
      }
      case 'CX_CH': {
        const t2 = rest.indexOf('\t')
        const pidStr = t2 >= 0 ? rest.slice(0, t2) : rest
        const pid = parseStrictPidToken(pidStr)
        if (!pid) break
        const rawChildren = t2 >= 0 ? rest.slice(t2 + 1).trim() : ''
        const children = rawChildren
          ? rawChildren
              .split(/\s+/)
              .map(parseStrictPidToken)
              .filter((c): c is number => c !== null && c !== pid)
              .slice(0, MAX_CODEX_CHILDREN)
          : []
        if (childrenByPid.get(pid) !== null) {
          childrenByPid.set(pid, [...new Set(children)])
        }
        break
      }
      case 'CX_FD_OVERFLOW': {
        const pid = parseStrictPidToken(rest)
        if (pid) overflowPids.add(pid)
        break
      }
      case 'CX_FD': {
        const t2 = rest.indexOf('\t')
        if (t2 <= 0) break
        const pid = parseStrictPidToken(rest.slice(0, t2))
        if (!pid) break
        const afterPid = rest.slice(t2 + 1)
        const t3 = afterPid.indexOf('\t')
        if (t3 < 0) break
        const rawFlags = afterPid.slice(0, t3)
        const filePath = afterPid.slice(t3 + 1)
        if (hasUnsafePathChars(filePath)) break
        let list = fdsByPid.get(pid)
        if (!list) {
          list = []
          fdsByPid.set(pid, list)
        }
        if (list.length >= MAX_FD_ENTRIES) {
          overflowPids.add(pid)
          break
        }
        list.push({
          path: filePath,
          writable: parseStrictOctalWritable(rawFlags),
        })
        break
      }
      case 'CX_LSOF_OK':
        lsofOk = rest.trim() === '1'
        break
      case 'CX_LSOF':
        lsofLines.push(rest)
        break
      case 'CX_LM': {
        const t2 = rest.indexOf('\t')
        if (t2 <= 0) break
        const ms = Number(rest.slice(0, t2))
        const lockPath = rest.slice(t2 + 1)
        if (
          Number.isFinite(ms) &&
          ms >= 0 &&
          lockPath &&
          !hasUnsafePathChars(lockPath)
        ) {
          lockMtimes.set(posix.normalize(lockPath), ms)
        }
        break
      }
      case 'CX_LM_OK':
        if (rest.trim() === '1' && lockMtimesState !== 'error') {
          lockMtimesState = 'ok'
        }
        break
      case 'CX_LM_ERR':
        lockMtimesState = 'error'
        break
      case 'CX_LM_UNAVAILABLE':
        if (lockMtimesState !== 'error') lockMtimesState = 'unavailable'
        break
      case 'AGY_ERR': {
        const pid = parseStrictPidToken(rest)
        if (pid) agyByPid.set(pid, { kind: 'error' })
        break
      }
      case 'AGY_NONE': {
        const pid = parseStrictPidToken(rest)
        if (pid && !agyByPid.has(pid)) agyByPid.set(pid, { kind: 'none' })
        break
      }
      case 'AGY_LOCK': {
        const t2 = rest.indexOf('\t')
        if (t2 <= 0) break
        const pid = parseStrictPidToken(rest.slice(0, t2))
        const rel = rest.slice(t2 + 1).trim()
        if (!pid || !rel || hasUnsafePathChars(rel)) break
        const prev = agyByPid.get(pid)
        if (prev?.kind === 'error') break
        if (prev?.kind === 'locks') prev.paths.push(rel)
        else agyByPid.set(pid, { kind: 'locks', paths: [rel] })
        break
      }
      case 'AGY_DB': {
        const t2 = rest.indexOf('\t')
        if (t2 <= 0) break
        const pid = parseStrictPidToken(rest.slice(0, t2))
        const rel = rest.slice(t2 + 1).trim()
        if (!pid || !rel || hasUnsafePathChars(rel)) break
        const prev = agyByPid.get(pid)
        if (prev?.kind === 'error' || prev?.kind === 'locks') break
        if (prev?.kind === 'dbs') prev.paths.push(rel)
        else agyByPid.set(pid, { kind: 'dbs', paths: [rel] })
        break
      }
      case 'PI_FILE':
        pushSafeRelativeFile(piFiles, piSeen, rest, '.pi/agent/sessions/')
        break
      case 'PI_COMPLETE':
        piComplete = rest.trim() === '1'
        break
      case 'CL_FILE':
        pushSafeRelativeFile(claudeFiles, claudeSeen, rest, '.claude/projects/')
        break
      case 'CL_COMPLETE':
        claudeFilesComplete = rest.trim() === '1'
        break
      case 'CX_FILE':
        pushSafeRelativeFile(codexFiles, codexSeen, rest, '.codex/sessions/')
        break
      case 'CX_COMPLETE':
        codexFilesComplete = rest.trim() === '1'
        break
      default:
        break
    }
  }

  if (!osName || !remoteHome) return null

  if (codexMode === 'lsof' && lsofOk) {
    if (!parseCodexLsofIntoMap(lsofLines, alivePids, fdsByPid, overflowPids)) {
      lsofOk = false
    }
  }

  for (const [pid, entry] of agyByPid) {
    if (entry.kind === 'locks') {
      const valid = entry.paths.every((p) => {
        if (!p.startsWith('.gemini/antigravity-cli/presence/')) return false
        const base = posix.basename(p)
        return base.endsWith('.lock') && UUID_RE.test(base.slice(0, -5))
      })
      if (!valid) agyByPid.set(pid, { kind: 'error' })
    } else if (entry.kind === 'dbs') {
      const valid = entry.paths.every((p) =>
        /^\.gemini\/antigravity-cli\/conversations\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.db(?:-wal|-shm)?$/i.test(
          p,
        ),
      )
      if (!valid) agyByPid.set(pid, { kind: 'error' })
    }
  }

  return {
    os: osName,
    remoteHome,
    remoteNowSec,
    probedClaudePids: new Set(requested.claudePids),
    probedCodexPids: new Set(requested.codexPids),
    probedAgyPids: new Set(requested.agyPids),
    probedPiSessionIds: new Set(requested.piSessionIds),
    claudeByPid,
    claudeSessionsComplete,
    codex: {
      mode: codexMode,
      lsofOk,
      alivePids,
      gonePids,
      overflowPids,
      fdsByPid,
      childrenByPid,
      appServerPid,
      lockMtimes,
      lockMtimesState,
    },
    agyByPid,
    files: {
      claude: { paths: claudeFiles, complete: claudeFilesComplete },
      codex: { paths: codexFiles, complete: codexFilesComplete },
      pi: { paths: piFiles, complete: piComplete },
    },
  }
}
