/**
 * macOS `kern.tty.ptmx_max` PTY headroom monitor & `ENXIO`/`ENOSPC` reclamation.
 *
 * Monitors open PTYs against the system limit (default fallback `511` on macOS),
 * reserves `max(floor(max / 5), 96)` free PTYs, intercepts `ENXIO`/`ENOSPC`
 * (`Device not configured` / `os error 6`) during launch/wake, and reclaims
 * oldest idle sleeping tabs (capped at 32 per sweep, bounded up to 5 retries)
 * while strictly protecting:
 * - currently viewed/focused/attached tabs
 * - tabs with unsent/typing drafts or queued messages
 * - active/working/blocked/error or waking/sleeping tabs
 * - remote SSH tabs
 * - the last remaining tab of any workspace/space (tracked with in-sweep decrements)
 */

import { execFile } from 'node:child_process'
import { readdir, readFile } from 'node:fs/promises'
import { promisify } from 'node:util'
import {
  findHerdrDocEntry,
  HERDR_SPACE_LABEL,
  type HerdrPtyHeadroom,
  type HerdrSnapshot,
  type HerdrTerminal,
} from '../../shared/herdr.ts'
import {
  computePtyHeadroom,
  DEFAULT_MACOS_PTMX_MAX,
  PTY_LAUNCH_MAX_RETRIES,
  PTY_RECLAIM_MAX_PER_SWEEP,
} from '../../shared/herdr-ops.ts'
import { normalizeHerdrFolder } from '../../shared/herdr-space.ts'
import type { SupportedLocale } from '../../shared/i18n/index.ts'
import { PROJECT_ROLE_LABEL_KEY } from '../../shared/projects.ts'
import { getMainTranslator } from '../i18n.ts'
import { HcReplyError } from './transport.ts'

const execFileAsync = promisify(execFile)
const SYSCTL_TIMEOUT_MS = 2_000
const MACOS_PTY_NAME_RE = /^ttys\d+$/

export type PtyUsageSample = {
  used: number
  max: number
  headroom: HerdrPtyHeadroom
}

export type ReadPtyUsageOptions = {
  platform?: NodeJS.Platform
  readMacOsMax?: () => Promise<number | null>
  readMacOsUsed?: () => Promise<number | null>
  readLinuxUsage?: () => Promise<{ used: number; max: number } | null>
}

export class PtyExhaustedError extends Error {
  readonly code = 'pty_exhausted' as const
  readonly usage: PtyUsageSample | null

  constructor(message: string, usage: PtyUsageSample | null, cause?: unknown) {
    super(message, cause !== undefined ? { cause } : undefined)
    this.name = 'PtyExhaustedError'
    this.usage = usage
  }
}

async function defaultReadMacOsMax(): Promise<number | null> {
  try {
    const { stdout } = await execFileAsync(
      'sysctl',
      ['-n', 'kern.tty.ptmx_max'],
      { timeout: SYSCTL_TIMEOUT_MS, encoding: 'utf8' },
    )
    const parsed = Number.parseInt(stdout.trim(), 10)
    return Number.isFinite(parsed) && parsed > 0
      ? parsed
      : DEFAULT_MACOS_PTMX_MAX
  } catch {
    return DEFAULT_MACOS_PTMX_MAX
  }
}

async function defaultReadMacOsUsed(): Promise<number | null> {
  try {
    const entries = await readdir('/dev')
    let count = 0
    for (const name of entries) {
      if (MACOS_PTY_NAME_RE.test(name)) count += 1
    }
    return count
  } catch {
    return null
  }
}

async function defaultReadLinuxUsage(): Promise<{
  used: number
  max: number
} | null> {
  try {
    const [nrRaw, maxRaw] = await Promise.all([
      readFile('/proc/sys/kernel/pty/nr', 'utf8'),
      readFile('/proc/sys/kernel/pty/max', 'utf8'),
    ])
    const used = Number.parseInt(nrRaw.trim(), 10)
    const max = Number.parseInt(maxRaw.trim(), 10)
    if (!Number.isFinite(used) || !Number.isFinite(max) || max <= 0) {
      return null
    }
    return { used, max }
  } catch {
    return null
  }
}

/** Reads live local PTY usage and headroom (`kern.tty.ptmx_max` + `/dev/ttysNNN` on macOS). */
export async function readPtyUsage(
  options: ReadPtyUsageOptions = {},
): Promise<PtyUsageSample | null> {
  const platform = options.platform ?? process.platform
  if (platform === 'darwin') {
    const [max, used] = await Promise.all([
      (options.readMacOsMax ?? defaultReadMacOsMax)(),
      (options.readMacOsUsed ?? defaultReadMacOsUsed)(),
    ])
    const resolvedMax = max && max > 0 ? max : DEFAULT_MACOS_PTMX_MAX
    if (used === null || used < 0) return null
    return {
      used,
      max: resolvedMax,
      headroom: computePtyHeadroom(used, resolvedMax),
    }
  }
  if (platform === 'linux') {
    const sample = await (options.readLinuxUsage ?? defaultReadLinuxUsage)()
    if (!sample) return null
    return {
      used: sample.used,
      max: sample.max,
      headroom: computePtyHeadroom(sample.used, sample.max),
    }
  }
  return null
}

const PTY_EXHAUSTED_SIGNALS = [
  'device not configured',
  'os error 6',
  'enxio',
  'no space left on device',
  'os error 28',
  'enospc',
  'out of pty devices',
  'out of ptys',
  'openpty',
  'posix_openpt',
]

const PTY_SPAWN_CONTEXT_SIGNALS = [
  'spawn_failed',
  'cannot start',
  'pty',
  'terminal',
  'enxio',
  'enospc',
  'device not configured',
  'os error 6',
  'os error 28',
  'out of pty',
]

/**
 * Returns true when `error` indicates PTY exhaustion (`ENXIO` / `ENOSPC` /
 * `Device not configured` / `os error 6` / `os error 28` during terminal spawn).
 */
export function isPtyExhaustedError(error: unknown): boolean {
  if (!error) return false
  if (error instanceof PtyExhaustedError) return true
  const rawMessage =
    error instanceof HcReplyError
      ? `${error.kind}: ${error.message} ${error.hint ?? ''}`
      : error instanceof Error
        ? error.message
        : String(error)
  const lower = rawMessage.toLowerCase()
  const hasSignal = PTY_EXHAUSTED_SIGNALS.some((token) => lower.includes(token))
  if (!hasSignal) return false
  return PTY_SPAWN_CONTEXT_SIGNALS.some((token) => lower.includes(token))
}

export function formatLocalizedPtyExhaustedError(
  usage: PtyUsageSample | null,
  locale?: SupportedLocale,
): string {
  const t = getMainTranslator(locale)
  if (usage) {
    return t('herdr.pty.exhaustedWithCounts', {
      used: usage.used,
      max: usage.max,
    })
  }
  return t('herdr.pty.exhaustedGeneric')
}

type ReclaimCandidateInput = {
  address: string
  sleptAtMs: number
  lastActiveMs: number
  asleep: boolean
}

export type SelectReclaimableInput = {
  snapshot: Pick<HerdrSnapshot, 'terminals' | 'docs' | 'queues'>
  sleeping: readonly ReclaimCandidateInput[]
  need: number
  maxPerSweep?: number
  isViewed: (address: string) => boolean
  hasDraftOrTyping: (address: string) => boolean
  isBusyOp: (address: string) => boolean
}

function spaceKeyForTerminal(
  terminal: HerdrTerminal,
  docs: HerdrSnapshot['docs'],
): string {
  const docEntry = findHerdrDocEntry(terminal.address, terminal.machine, docs)
  if (docEntry) return `doc:${docEntry.space.id}`
  const explicit = terminal.labels[HERDR_SPACE_LABEL]?.trim()
  if (explicit) return `label:${explicit}`
  const cwd = normalizeHerdrFolder(terminal.foreground?.cwd || terminal.cwd)
  if (cwd) return `folder:${cwd}`
  return `terminal:${terminal.address}`
}

/**
 * Selects up to `min(need, 32)` oldest idle sleeping local tabs eligible for
 * PTY reclamation while enforcing ALL protection invariants:
 * - never viewed/focused/attached
 * - never has unsent/typing draft or queued messages
 * - never active/working/blocked/error or in a wake/sleep op
 * - never remote SSH
 * - never the last remaining live tab of its workspace/space (decremented in-sweep)
 */
export function selectReclaimableSleepingTabs(
  input: SelectReclaimableInput,
): string[] {
  const cap = Math.min(
    Math.max(0, Math.floor(input.need)),
    Math.max(1, input.maxPerSweep ?? PTY_RECLAIM_MAX_PER_SWEEP),
  )
  if (cap === 0) return []

  const liveLocalByAddr = new Map<string, HerdrTerminal>()
  const spaceLiveCounts = new Map<string, number>()

  for (const terminal of input.snapshot.terminals) {
    if (terminal.state !== 'live' || terminal.machine !== null) continue
    liveLocalByAddr.set(terminal.address, terminal)
    const spaceKey = spaceKeyForTerminal(terminal, input.snapshot.docs)
    spaceLiveCounts.set(spaceKey, (spaceLiveCounts.get(spaceKey) ?? 0) + 1)
  }

  const eligible: Array<{
    address: string
    spaceKey: string
    sortTime: number
    createdMs: number
  }> = []

  for (const entry of input.sleeping) {
    if (!entry.asleep) continue
    const terminal = liveLocalByAddr.get(entry.address)
    if (!terminal) continue
    if (terminal.machine !== null) continue
    if (terminal.labels[PROJECT_ROLE_LABEL_KEY]?.trim() === 'main') continue
    const statusState = terminal.status?.state
    if (
      statusState === 'working' ||
      statusState === 'blocked' ||
      statusState === 'error'
    ) {
      continue
    }
    if (input.isViewed(entry.address)) continue
    if (input.hasDraftOrTyping(entry.address)) continue
    if (input.isBusyOp(entry.address)) continue
    const queued = input.snapshot.queues?.[entry.address]
    if (queued && queued.items.length > 0) continue

    const spaceKey = spaceKeyForTerminal(terminal, input.snapshot.docs)
    if ((spaceLiveCounts.get(spaceKey) ?? 0) <= 1) continue

    eligible.push({
      address: entry.address,
      spaceKey,
      sortTime: Math.max(entry.sleptAtMs, entry.lastActiveMs),
      createdMs: terminal.created_ms,
    })
  }

  eligible.sort((a, b) => {
    if (a.sortTime !== b.sortTime) return a.sortTime - b.sortTime
    if (a.createdMs !== b.createdMs) return a.createdMs - b.createdMs
    return a.address.localeCompare(b.address)
  })

  const selected: string[] = []
  for (const item of eligible) {
    if (selected.length >= cap) break
    const remaining = spaceLiveCounts.get(item.spaceKey) ?? 0
    if (remaining <= 1) continue
    spaceLiveCounts.set(item.spaceKey, remaining - 1)
    selected.push(item.address)
  }
  return selected
}

export type PtyReclamationLaunchDeps = {
  reclaimForLaunch: (need: number, reason: string) => Promise<number>
  readUsage?: () => Promise<PtyUsageSample | null>
  maxRetries?: number
  reclaimPerRetry?: number
  locale?: () => SupportedLocale | undefined
}

/**
 * Wraps `terminal.run` / launch / wake operations: on `ENXIO`/`ENOSPC`, reclaims
 * oldest eligible idle sleeping tabs and retries up to `5` bounded attempts before
 * surfacing an actionable localized `PtyExhaustedError`.
 */
export async function runWithPtyReclamation<T>(
  action: () => Promise<T>,
  deps: PtyReclamationLaunchDeps,
): Promise<T> {
  const maxRetries = Math.max(0, deps.maxRetries ?? PTY_LAUNCH_MAX_RETRIES)
  const reclaimBatch = Math.max(1, deps.reclaimPerRetry ?? 4)
  let lastError: unknown

  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    try {
      return await action()
    } catch (error) {
      if (!isPtyExhaustedError(error)) throw error
      lastError = error
      if (attempt >= maxRetries) break
      const freed = await deps.reclaimForLaunch(
        reclaimBatch,
        `PTY exhausted during launch (attempt ${attempt + 1}/${maxRetries})`,
      )
      if (freed <= 0) break
    }
  }

  const usage = await (deps.readUsage ?? readPtyUsage)().catch(() => null)
  const message = formatLocalizedPtyExhaustedError(usage, deps.locale?.())
  throw new PtyExhaustedError(message, usage, lastError)
}
