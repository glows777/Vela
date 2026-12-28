/**
 * Disk liveness verification and subagent transcript completion checks across
 * `claude`, `pi`, `agy`, and `codex`.
 */

import { type Dirent, lstatSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import type {
  HerdrActiveSubagentEntry,
  HerdrActiveSubagentKind,
} from '../../shared/herdr.ts'
import { resolveCodexHomeFromRollout } from './ongoing-detect.ts'
import {
  allowedRootPath,
  asRecord,
  assertUnderAllowedRoot,
  isValidSessionId,
  readLocalFileNoFollow,
} from './parsers/normalize.ts'
import type { TranscriptEngine } from './parsers/types.ts'
import { readLocalBoundedNoFollow } from './safe-fs.ts'
import {
  claudeSubagentsDirFor,
  isWithinLaunchGrace,
  isWithinStaleWindow,
} from './subagent-transcript-io.ts'

export type PendingSubagentRecord = {
  kind: HerdrActiveSubagentKind
  callId?: string
  agentId?: string
  name?: string
  description?: string
  sessionFile?: string
  launchedAtMs: number
}

const MAX_META_BYTES = 64 * 1024
const SUBAGENT_DONE_TAIL_BYTES = 128 * 1024

export function parseJsonObj(raw: string): Record<string, unknown> | null {
  try {
    return asRecord(JSON.parse(raw))
  } catch {
    return null
  }
}

export function readStr(value: unknown): string {
  return typeof value === 'string' ? value.trim() : ''
}

export function timestampMs(value: unknown, fallback: number): number {
  if (typeof value === 'string' && value) {
    const parsed = Date.parse(value)
    if (Number.isFinite(parsed) && parsed > 0) return parsed
  }
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
    return value
  }
  return fallback
}

export function createOrderedRecordMap<T>() {
  const byKey = new Map<string, T>()
  const order: string[] = []
  return {
    get: (key: string) => byKey.get(key),
    has: (key: string) => byKey.has(key),
    keys: () => [...order],
    set(key: string, value: T) {
      if (!byKey.has(key)) order.push(key)
      byKey.set(key, value)
    },
    delete(key: string) {
      if (!byKey.delete(key)) return
      const idx = order.indexOf(key)
      if (idx >= 0) order.splice(idx, 1)
    },
    clear() {
      byKey.clear()
      order.length = 0
    },
    values(): T[] {
      const out: T[] = []
      for (const k of order) {
        const v = byKey.get(k)
        if (v !== undefined) out.push(v)
      }
      return out
    },
  }
}

// ---- Subagent transcript completion checks (agy & codex) ----

export function isAgySubagentTranscriptDone(lines: readonly string[]): boolean {
  let results = 0
  let floor = Number.POSITIVE_INFINITY
  for (let i = lines.length - 1; i >= 0; i--) {
    const e = parseJsonObj(lines[i]!)
    if (!e) continue
    if (
      typeof e.step_index !== 'number' ||
      !Number.isFinite(e.step_index) ||
      e.step_index < 0 ||
      e.step_index >= floor
    ) {
      continue
    }
    floor = e.step_index
    const typ = readStr(e.type)
    if (typ === 'GENERIC') {
      results += 1
    } else if (typ === 'USER_INPUT' || typ === 'CHECKPOINT') {
      return false
    } else if (typ === 'ERROR_MESSAGE') {
      return true
    } else if (typ === 'PLANNER_RESPONSE') {
      const calls = Array.isArray(e.tool_calls) ? e.tool_calls : []
      return calls.length === 0
    }
  }
  return results < 0
}

export function isCodexSubagentTranscriptDone(
  lines: readonly string[],
): boolean {
  for (let i = lines.length - 1; i >= 0; i--) {
    const e = parseJsonObj(lines[i]!)
    if (e?.type !== 'event_msg') continue
    const typ = readStr(asRecord(e.payload)?.type)
    if (typ === 'task_complete' || typ === 'turn_aborted') return true
    if (typ === 'task_started') return false
  }
  return false
}

// ---- Disk liveness filter ----

function findLocalCodexRolloutById(
  codexHome: string,
  agentId: string,
): string | null {
  if (!isValidSessionId(agentId)) return null
  const sessionsRoot = join(codexHome, 'sessions')
  const suffix = `-${agentId}.jsonl`
  const prefixSuffix = `-${agentId}_`

  const visit = (dir: string, depth: number): string | null => {
    const st = lstatSync(dir, { throwIfNoEntry: false })
    if (!st || st.isSymbolicLink() || !st.isDirectory()) return null
    let entries: Dirent[]
    try {
      entries = readdirSync(dir, { withFileTypes: true, encoding: 'utf8' })
    } catch {
      return null
    }
    for (const ent of entries) {
      if (ent.isSymbolicLink()) continue
      const name = String(ent.name)
      const full = join(dir, name)
      if (ent.isDirectory() && depth < 4) {
        const hit = visit(full, depth + 1)
        if (hit) return hit
      } else if (
        ent.isFile() &&
        (name.endsWith(suffix) ||
          (name.includes(prefixSuffix) && name.endsWith('.jsonl')))
      ) {
        return full
      }
    }
    return null
  }
  return visit(sessionsRoot, 1)
}

function readTailStrings(filePath: string): string[] {
  const text = readLocalBoundedNoFollow(filePath, SUBAGENT_DONE_TAIL_BYTES, {
    fromTail: true,
  })
  return text ? text.split(/\r?\n/).filter((l) => l.trim().length > 0) : []
}

function toPublicEntry(
  p: PendingSubagentRecord,
  index: number,
): HerdrActiveSubagentEntry {
  const id = p.callId
    ? `${p.kind}:${p.callId}`
    : p.agentId
      ? `${p.kind}:${p.agentId}`
      : p.name
        ? `${p.kind}:${p.name}`
        : `${p.kind}:${index}`
  return {
    id,
    kind: p.kind,
    ...(p.callId ? { callId: p.callId } : {}),
    ...(p.agentId ? { agentId: p.agentId } : {}),
    ...(p.name ? { name: p.name } : {}),
    ...(p.description ? { description: p.description } : {}),
    launchedAtMs: Math.round(p.launchedAtMs),
  }
}

/**
 * Scans `<sessionDir>/subagents/*.meta.json` directly on disk and returns
 * unfinished recent Claude background subagents (used on cold start when a
 * huge parent transcript starts past the full-scan byte cap).
 */
export function discoverUnfinishedClaudeSidecars(
  sessionFile: string,
  nowMs: number,
): PendingSubagentRecord[] {
  const dir = claudeSubagentsDirFor(sessionFile)
  if (!dir) return []
  const st = lstatSync(dir, { throwIfNoEntry: false })
  if (!st || st.isSymbolicLink() || !st.isDirectory()) return []
  let entries: Dirent[]
  try {
    entries = readdirSync(dir, { withFileTypes: true, encoding: 'utf8' })
  } catch {
    return []
  }
  const out: PendingSubagentRecord[] = []
  for (const ent of entries) {
    if (ent.isSymbolicLink() || !ent.isFile()) continue
    const name = String(ent.name)
    if (!name.endsWith('.meta.json')) continue
    const raw = readLocalFileNoFollow(join(dir, name), MAX_META_BYTES)
    const meta = raw ? parseJsonObj(raw) : null
    if (!meta || meta.finished === true) continue
    const stem = name.slice(0, -'.meta.json'.length)
    const jsonl = join(dir, `${stem}.jsonl`)
    const jst = lstatSync(jsonl, { throwIfNoEntry: false })
    if (!jst || jst.isSymbolicLink() || !jst.isFile()) continue
    if (!isWithinStaleWindow(jst.mtimeMs, nowMs)) continue
    const callId = readStr(meta.toolUseId)
    const agentId = stem.startsWith('agent-')
      ? stem.slice('agent-'.length)
      : stem
    const description = readStr(meta.description)
    out.push({
      kind: 'claude_bg',
      ...(callId ? { callId } : {}),
      ...(agentId ? { agentId } : {}),
      ...(description ? { description } : {}),
      launchedAtMs: Math.round(jst.mtimeMs),
    })
  }
  return out
}

/**
 * Filters `pending` down to subagents/teammates that are genuinely alive on disk
 * at `nowMs`, bounding every entry by launch grace (`30s`) and stale cap (`30m`).
 */
export function filterLivePendingSubagents(input: {
  engine: TranscriptEngine
  sessionFile: string
  pending: readonly PendingSubagentRecord[]
  nowMs: number
  homeDir: string
  agyDataDir?: string
  codexHome?: string
}): HerdrActiveSubagentEntry[] {
  const { pending, nowMs, homeDir, agyDataDir } = input
  if (pending.length === 0) return []

  type ClaudeMetaInfo = { finished: boolean; file: string }
  let claudeLoaded = false
  let claudeDirOk = false
  let claudeDir = ''
  const claudeByUse = new Map<string, ClaudeMetaInfo>()
  const claudeById = new Map<string, ClaudeMetaInfo>()

  const loadClaudeDir = () => {
    if (claudeLoaded) return
    claudeLoaded = true
    if (!input.sessionFile) return
    const dir = claudeSubagentsDirFor(input.sessionFile)
    if (!dir) return
    claudeDir = dir
    const st = lstatSync(dir, { throwIfNoEntry: false })
    if (!st || st.isSymbolicLink() || !st.isDirectory()) return
    let entries: Dirent[]
    try {
      entries = readdirSync(dir, { withFileTypes: true, encoding: 'utf8' })
    } catch {
      return
    }
    claudeDirOk = true
    for (const ent of entries) {
      if (ent.isSymbolicLink() || !ent.isFile()) continue
      const name = String(ent.name)
      if (!name.endsWith('.meta.json')) continue
      const raw = readLocalFileNoFollow(join(dir, name), MAX_META_BYTES)
      const meta = raw ? parseJsonObj(raw) : null
      if (!meta) continue
      const stem = name.slice(0, -'.meta.json'.length)
      const cm: ClaudeMetaInfo = {
        finished: meta.finished === true,
        file: join(dir, `${stem}.jsonl`),
      }
      const tid = readStr(meta.toolUseId)
      if (tid) claudeByUse.set(tid, cm)
      const aid = stem.startsWith('agent-') ? stem.slice('agent-'.length) : stem
      if (aid) claudeById.set(aid, cm)
    }
  }

  const statRegularMtime = (filePath: string): number | null => {
    const st = lstatSync(filePath, { throwIfNoEntry: false })
    if (!st || st.isSymbolicLink() || !st.isFile()) return null
    return st.mtimeMs
  }

  const resolvedCodexHome =
    input.codexHome ??
    resolveCodexHomeFromRollout(input.sessionFile, undefined, homeDir)

  const live: HerdrActiveSubagentEntry[] = []

  for (let i = 0; i < pending.length; i++) {
    const p = pending[i]!
    let isAlive = false

    if (p.kind === 'claude_bg') {
      loadClaudeDir()
      const byUse = p.callId ? claudeByUse.get(p.callId) : undefined
      const byId = !byUse && p.agentId ? claudeById.get(p.agentId) : undefined
      const cm = byUse ?? byId
      if (cm) {
        if (!cm.finished) {
          const mt = statRegularMtime(cm.file)
          isAlive =
            mt !== null
              ? isWithinStaleWindow(mt, nowMs)
              : isWithinLaunchGrace(p.launchedAtMs, nowMs)
        }
      } else if (p.agentId && claudeDirOk && isValidSessionId(p.agentId)) {
        const cand = join(claudeDir, `agent-${p.agentId}.jsonl`)
        const mt = statRegularMtime(cand)
        isAlive =
          mt !== null
            ? isWithinStaleWindow(mt, nowMs)
            : isWithinLaunchGrace(p.launchedAtMs, nowMs)
      } else if (claudeDirOk) {
        isAlive = isWithinLaunchGrace(p.launchedAtMs, nowMs)
      } else {
        isAlive = isWithinStaleWindow(p.launchedAtMs, nowMs)
      }
    } else if (p.kind === 'claude_teammate') {
      isAlive = isWithinStaleWindow(p.launchedAtMs, nowMs)
    } else if (p.kind === 'pi') {
      if (p.sessionFile) {
        let safePi: string | null = null
        try {
          safePi = assertUnderAllowedRoot('pi', p.sessionFile, homeDir, {
            verifyLocal: true,
          })
        } catch {
          safePi = null
        }
        const mt = safePi ? statRegularMtime(safePi) : null
        isAlive =
          mt !== null
            ? isWithinStaleWindow(mt, nowMs)
            : isWithinLaunchGrace(p.launchedAtMs, nowMs)
      } else {
        isAlive = isWithinStaleWindow(p.launchedAtMs, nowMs)
      }
    } else if (p.kind === 'agy') {
      let checkedSub = false
      if (p.agentId && isValidSessionId(p.agentId)) {
        const subFile = join(
          allowedRootPath('agy', homeDir, agyDataDir),
          p.agentId,
          '.system_generated',
          'logs',
          'transcript.jsonl',
        )
        const mt = statRegularMtime(subFile)
        if (mt !== null) {
          checkedSub = true
          if (
            isWithinStaleWindow(mt, nowMs) &&
            !isAgySubagentTranscriptDone(readTailStrings(subFile))
          ) {
            isAlive = true
          }
        }
      }
      if (!checkedSub) {
        isAlive = isWithinStaleWindow(p.launchedAtMs, nowMs)
      }
    } else if (p.kind === 'codex') {
      let checkedSub = false
      if (p.agentId && resolvedCodexHome) {
        const subFile = findLocalCodexRolloutById(resolvedCodexHome, p.agentId)
        if (subFile) {
          const mt = statRegularMtime(subFile)
          if (mt !== null) {
            checkedSub = true
            if (
              isWithinStaleWindow(mt, nowMs) &&
              !isCodexSubagentTranscriptDone(readTailStrings(subFile))
            ) {
              isAlive = true
            }
          }
        }
      }
      if (!checkedSub) {
        isAlive = isWithinStaleWindow(p.launchedAtMs, nowMs)
      }
    }

    if (isAlive) live.push(toPublicEntry(p, i))
  }

  return live
}
