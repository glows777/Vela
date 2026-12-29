/**
 * 1-RTT SSH read-only 5-engine past CLI session discovery over `hc` `machineExec`.
 *
 * Uses argv-only invocation (`['python3', '-c', SCRIPT]` with JSON spec on `stdin`,
 * zero shell interpolation), validates returned paths on host, caches per-machine
 * 60s cooldowns with 8s timeout, and degrades partially per machine so an offline
 * remote never blocks local or other connected hosts.
 */

import { posix } from 'node:path'
import type { HerdrExecOptions, HerdrExecResult } from '../../shared/herdr.ts'
import {
  type DiscoveredPastSession,
  isDiscoverableSessionId,
  isPastEngineId,
  normalizePastSessionId,
  oneLinePastTitle,
  PAST_MAX_AGE_MS,
  PAST_PER_WORKSPACE_PER_ENGINE,
  type PastWorkspaceSeed,
} from './archive-store.ts'
import { assertUnderAllowedRoot, toHomeRelative } from './parsers/normalize.ts'
import { REMOTE_PAST_SESSIONS_PYTHON_SCRIPT } from './past-sessions-remote-script.ts'
import { isExcludedWorkspacePath } from './past-sessions-scope.ts'

const REMOTE_PAST_TIMEOUT_SEC = 8
const REMOTE_PAST_COOLDOWN_MS = 60_000
const REMOTE_PAST_MAX_RESPONSE_BYTES = 1024 * 1024

// biome-ignore lint/suspicious/noControlCharactersInRegex: reject C0/DEL control chars in remote paths
const REMOTE_PATH_CTRL_RE = /[\x00-\x1f\x7f]/

type RemoteHostCache = {
  lastAttemptMs: number
  workspaceSig: string
  sessions: DiscoveredPastSession[]
  failed: boolean
}

type RemoteHostProbeOutcome = {
  sessions: DiscoveredPastSession[]
  failed: boolean
}

type RemoteInFlightEntry = {
  promise: Promise<RemoteHostProbeOutcome>
  sig: string
  force: boolean
}

type RemotePastDiscoveryResult = {
  sessions: DiscoveredPastSession[]
  hadErrors: boolean
}

export type RemotePastExecFn = (opts: HerdrExecOptions) => Promise<
  Pick<HerdrExecResult, 'stdout' | 'stderr' | 'code'> & {
    timed_out?: boolean
    truncated?: boolean
  }
>

export type RemotePastSessionsScannerOptions = {
  machineExec: RemotePastExecFn
  homeDir: string
  cooldownMs?: number
  timeoutSec?: number
  maxResponseBytes?: number
  maxAgeMs?: number
  limitPerWorkspace?: number
  now?: () => number
}

function validateRemoteTranscriptPath(
  engine: 'claude' | 'codex' | 'agy' | 'pi',
  rawPath: unknown,
  homeDir: string,
): string | undefined {
  if (typeof rawPath !== 'string') return undefined
  const trimmed = rawPath.trim()
  if (
    !trimmed ||
    trimmed.startsWith('/') ||
    trimmed.startsWith('~') ||
    trimmed.includes('\\') ||
    REMOTE_PATH_CTRL_RE.test(trimmed)
  ) {
    return undefined
  }
  try {
    const validated = assertUnderAllowedRoot(engine, trimmed, homeDir, {
      verifyLocal: false,
    })
    return toHomeRelative(validated, homeDir)
  } catch {
    return undefined
  }
}

export class RemotePastSessionsScanner {
  private readonly machineExec: RemotePastExecFn
  private readonly homeDir: string
  private readonly cooldownMs: number
  private readonly timeoutSec: number
  private readonly maxResponseBytes: number
  private readonly maxAgeMs: number
  private readonly limitPerWorkspace: number
  private readonly now: () => number
  private readonly cache = new Map<string, RemoteHostCache>()
  private readonly inFlight = new Map<string, RemoteInFlightEntry>()

  constructor(options: RemotePastSessionsScannerOptions) {
    this.machineExec = options.machineExec
    this.homeDir = options.homeDir
    this.cooldownMs = Math.max(0, options.cooldownMs ?? REMOTE_PAST_COOLDOWN_MS)
    this.timeoutSec = Math.max(1, options.timeoutSec ?? REMOTE_PAST_TIMEOUT_SEC)
    this.maxResponseBytes = Math.max(
      65_536,
      options.maxResponseBytes ?? REMOTE_PAST_MAX_RESPONSE_BYTES,
    )
    this.maxAgeMs = options.maxAgeMs ?? PAST_MAX_AGE_MS
    this.limitPerWorkspace = Math.max(
      1,
      options.limitPerWorkspace ?? PAST_PER_WORKSPACE_PER_ENGINE,
    )
    this.now = options.now ?? (() => Date.now())
  }

  async discoverAll(
    remoteByMachine: ReadonlyMap<string, readonly PastWorkspaceSeed[]>,
    connectedMachines: ReadonlySet<string>,
    options?: { force?: boolean; isDisposed?: () => boolean },
  ): Promise<RemotePastDiscoveryResult> {
    if (options?.isDisposed?.()) return { sessions: [], hadErrors: false }
    const targets: Array<[string, readonly PastWorkspaceSeed[]]> = []
    for (const [machine, workspaces] of remoteByMachine.entries()) {
      if (connectedMachines.has(machine) && workspaces.length > 0) {
        targets.push([machine, workspaces])
      }
    }
    if (targets.length === 0) return { sessions: [], hadErrors: false }

    const settled = await Promise.allSettled(
      targets.map(([machine, workspaces]) =>
        this.discoverHost(machine, workspaces, options),
      ),
    )
    if (options?.isDisposed?.()) return { sessions: [], hadErrors: false }

    const merged: DiscoveredPastSession[] = []
    let hadErrors = false
    for (const outcome of settled) {
      if (outcome.status === 'fulfilled') {
        merged.push(...outcome.value.sessions)
        if (outcome.value.failed) hadErrors = true
      } else {
        hadErrors = true
      }
    }
    merged.sort((a, b) => b.updatedAtMs - a.updatedAtMs)
    return { sessions: merged, hadErrors }
  }

  private async discoverHost(
    machine: string,
    workspaces: readonly PastWorkspaceSeed[],
    options?: { force?: boolean; isDisposed?: () => boolean },
  ): Promise<RemoteHostProbeOutcome> {
    const workspaceSig = workspaces
      .map((w) => `${w.cwd}:${w.spaceId ?? ''}`)
      .sort()
      .join('|')
    const force = options?.force === true

    while (true) {
      if (options?.isDisposed?.()) return { sessions: [], failed: false }
      const ts = this.now()
      const cached = this.cache.get(machine)
      if (
        !force &&
        cached &&
        ts - cached.lastAttemptMs < this.cooldownMs &&
        (cached.workspaceSig === workspaceSig || cached.failed)
      ) {
        return { sessions: cached.sessions, failed: cached.failed }
      }

      const existing = this.inFlight.get(machine)
      if (existing) {
        if (existing.sig === workspaceSig && (!force || existing.force)) {
          return existing.promise
        }
        await existing.promise.catch(() => {})
        continue
      }

      const entry: RemoteInFlightEntry = {
        promise: this.runHostProbe(
          machine,
          workspaces,
          workspaceSig,
          ts,
          options,
        ).finally(() => {
          if (this.inFlight.get(machine) === entry) {
            this.inFlight.delete(machine)
          }
        }),
        sig: workspaceSig,
        force,
      }
      this.inFlight.set(machine, entry)
      return await entry.promise
    }
  }

  private async runHostProbe(
    machine: string,
    workspaces: readonly PastWorkspaceSeed[],
    workspaceSig: string,
    ts: number,
    options?: { isDisposed?: () => boolean },
  ): Promise<RemoteHostProbeOutcome> {
    const prevSessions = this.cache.get(machine)?.sessions ?? []
    const fallback = (): RemoteHostProbeOutcome => {
      if (!options?.isDisposed?.()) {
        this.cache.set(machine, {
          lastAttemptMs: this.now(),
          workspaceSig,
          sessions: prevSessions,
          failed: true,
        })
      }
      return { sessions: prevSessions, failed: true }
    }

    const wsByCwd = new Map<string, PastWorkspaceSeed>()
    const requestCwds: string[] = []
    for (const ws of workspaces) {
      const norm = posix.normalize(ws.cwd.trim()).replace(/\/+$/, '')
      if (!norm || norm === '/' || wsByCwd.has(norm)) continue
      if (
        isExcludedWorkspacePath(norm, {
          isLocal: false,
          homeDir: this.homeDir,
        })
      ) {
        continue
      }
      wsByCwd.set(norm, ws)
      requestCwds.push(norm)
    }
    if (requestCwds.length === 0) return { sessions: [], failed: false }

    const cutoffMs = ts - this.maxAgeMs
    const specJson = JSON.stringify({
      workspaces: requestCwds,
      cutoffMs,
      limitPerWorkspace: this.limitPerWorkspace,
      maxResponseBytes: this.maxResponseBytes,
    })

    let res: Awaited<ReturnType<RemotePastExecFn>>
    try {
      res = await this.machineExec({
        on: machine,
        argv: ['python3', '-c', REMOTE_PAST_SESSIONS_PYTHON_SCRIPT],
        input: specJson,
        timeout: this.timeoutSec,
      })
    } catch {
      return fallback()
    }

    if (options?.isDisposed?.()) return { sessions: [], failed: false }
    if (res.timed_out || res.truncated || res.code !== 0) {
      return fallback()
    }
    if (Buffer.byteLength(res.stdout, 'utf8') > this.maxResponseBytes + 4096) {
      return fallback()
    }

    let parsed: { sessions?: unknown }
    try {
      parsed = JSON.parse(res.stdout) as { sessions?: unknown }
    } catch {
      return fallback()
    }
    if (!Array.isArray(parsed?.sessions)) return fallback()

    const out: DiscoveredPastSession[] = []
    const seen = new Set<string>()
    const countByBucketEngine = new Map<string, number>()

    for (const raw of parsed.sessions) {
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue
      const rec = raw as Record<string, unknown>
      const engine = typeof rec.engine === 'string' ? rec.engine : ''
      if (!isPastEngineId(engine)) continue
      const sessionId = typeof rec.sessionId === 'string' ? rec.sessionId : ''
      if (!isDiscoverableSessionId(engine, sessionId)) continue

      const rawCwd = typeof rec.cwd === 'string' ? rec.cwd.trim() : ''
      const normCwd = posix.normalize(rawCwd).replace(/\/+$/, '')
      const seed = wsByCwd.get(normCwd)
      if (!seed) continue

      const updatedAtMs =
        typeof rec.updatedAtMs === 'number' && Number.isFinite(rec.updatedAtMs)
          ? Math.round(rec.updatedAtMs)
          : 0
      if (updatedAtMs < cutoffMs) continue

      const title =
        typeof rec.title === 'string' ? oneLinePastTitle(rec.title) : ''
      if (!title) continue

      const dedupKey = `${engine}\0${normalizePastSessionId(engine, sessionId)}`
      if (seen.has(dedupKey)) continue

      const bucketKey = `${normCwd}\0${engine}`
      const used = countByBucketEngine.get(bucketKey) ?? 0
      if (used >= this.limitPerWorkspace) continue

      const transcriptPath =
        engine === 'vela'
          ? undefined
          : validateRemoteTranscriptPath(
              engine,
              rec.transcriptPath,
              this.homeDir,
            )

      seen.add(dedupKey)
      countByBucketEngine.set(bucketKey, used + 1)
      out.push({
        engine,
        machine,
        sessionId,
        title,
        cwd: seed.cwd,
        spaceId: seed.spaceId,
        spaceName: seed.spaceName,
        ...(transcriptPath ? { transcriptPath } : {}),
        updatedAtMs,
      })
    }

    out.sort((a, b) => b.updatedAtMs - a.updatedAtMs)
    this.cache.set(machine, {
      lastAttemptMs: this.now(),
      workspaceSig,
      sessions: out,
      failed: false,
    })
    return { sessions: out, failed: false }
  }

  clear(): void {
    this.cache.clear()
    this.inFlight.clear()
  }
}
