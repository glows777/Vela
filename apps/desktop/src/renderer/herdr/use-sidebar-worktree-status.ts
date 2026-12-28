/**
 * Throttled, bounded-concurrency controller fetching worktree (`Landed`/dirty)
 * and GitHub PR/CI status for live AI agent rows in `SidebarAgents`.
 * Deduplicates by `(machine, cwd)`, pauses when the window is hidden or Herdr
 * disconnects, and exposes pure URL-safety and `Fix CI` prompt helpers.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { HerdrSnapshot, HerdrTerminal } from '../../shared/herdr.ts'
import type {
  HerdrWorktreeInspection,
  HerdrWorktreePrInfo,
} from '../../shared/herdr-worktree.ts'
import type { TranslateFn } from '../../shared/i18n/index.ts'
import { getHerdrBridge } from './herdr-store.ts'
import { classifyHerdrTerminal } from './view-helpers.ts'
import { recordWorktreeKnowledge } from './worktree-history.ts'

export type SidebarWorktreeRowStatus = {
  isGitRepo: boolean
  isWorktree: boolean
  branchName: string | null
  defaultBranch: string | null
  dirty: boolean
  dirtyCount: number
  unpushedCount: number
  aheadOfDefaultCount: number
  landed: boolean
  pr: HerdrWorktreePrInfo | null
}

const MAX_CONCURRENT_PROBES = 2
const REFRESH_TTL_MS = 60_000
const DEFAULT_BRANCH_NAMES = new Set(['main', 'master', 'HEAD'])

/** Validates that an external PR link strictly uses `http:` or `https:`. */
export function isSafeHttpUrl(raw: string | null | undefined): boolean {
  if (!raw?.trim()) return false
  try {
    const parsed = new URL(raw.trim())
    return parsed.protocol === 'https:' || parsed.protocol === 'http:'
  } catch {
    return false
  }
}

/** Builds a concise localized prompt asking the agent to diagnose and fix failing PR CI. */
export function buildFixCiPrompt(
  pr: HerdrWorktreePrInfo,
  t: TranslateFn,
): string {
  const safeUrl = isSafeHttpUrl(pr.url) ? pr.url.trim() : ''
  if (safeUrl) {
    return t('herdr.sidebar.fixCiPrompt', { number: pr.number, url: safeUrl })
  }
  return t('herdr.sidebar.fixCiPromptNoUrl', { number: pr.number })
}

/**
 * Queries `gh pr` only for feature/worktree branches so main-branch checkouts
 * avoid unnecessary subprocess overhead.
 */
export function shouldQueryPrForInspection(
  inspection: HerdrWorktreeInspection,
): boolean {
  if (!inspection.isGitRepo || !inspection.branchName) return false
  if (inspection.isWorktree) return true
  if (inspection.defaultBranch) {
    return inspection.branchName !== inspection.defaultBranch
  }
  return !DEFAULT_BRANCH_NAMES.has(inspection.branchName)
}

type ProbeTarget = {
  workspaceKey: string
  machine: string | null
  cwd: string
  signature: string
  addresses: string[]
}

type CachedWorkspaceEntry = {
  signature: string
  fetchedAtMs: number
  /** `null` records a failed probe backoff so offline remotes/missing dirs are not re-probed immediately. */
  status: SidebarWorktreeRowStatus | null
}

function sameStatus(
  a: SidebarWorktreeRowStatus | undefined,
  b: SidebarWorktreeRowStatus | undefined,
): boolean {
  if (a === b) return true
  if (!a || !b) return false
  return (
    a.isGitRepo === b.isGitRepo &&
    a.isWorktree === b.isWorktree &&
    a.branchName === b.branchName &&
    a.defaultBranch === b.defaultBranch &&
    a.dirty === b.dirty &&
    a.dirtyCount === b.dirtyCount &&
    a.unpushedCount === b.unpushedCount &&
    a.aheadOfDefaultCount === b.aheadOfDefaultCount &&
    a.landed === b.landed &&
    a.pr?.number === b.pr?.number &&
    a.pr?.state === b.pr?.state &&
    a.pr?.ci === b.pr?.ci &&
    a.pr?.url === b.pr?.url &&
    a.pr?.isDraft === b.pr?.isDraft
  )
}

function collectProbeTargets(snapshot: HerdrSnapshot): ProbeTarget[] {
  if (snapshot.connection !== 'connected') return []
  const byKey = new Map<string, ProbeTarget>()
  for (const terminal of snapshot.terminals) {
    if (terminal.state !== 'live') continue
    if (classifyHerdrTerminal(terminal) !== 'agent') continue
    const cwd = (terminal.foreground?.cwd || terminal.cwd || '').trim()
    if (!cwd) continue
    const machine = terminal.machine ?? null
    const workspaceKey = `${machine ?? ''}::${cwd}`
    const branchHint =
      terminal.labels['git.branch'] || terminal.labels.branch || ''
    const turnSig = `${terminal.turn}:${branchHint}`
    const existing = byKey.get(workspaceKey)
    if (existing) {
      existing.addresses.push(terminal.address)
      existing.signature = `${existing.signature}|${terminal.address}:${turnSig}`
    } else {
      byKey.set(workspaceKey, {
        workspaceKey,
        machine,
        cwd,
        signature: `${terminal.address}:${turnSig}`,
        addresses: [terminal.address],
      })
    }
  }
  return [...byKey.values()]
}

function buildAddressMap(
  targets: readonly ProbeTarget[],
  cache: ReadonlyMap<string, CachedWorkspaceEntry>,
): ReadonlyMap<string, SidebarWorktreeRowStatus> {
  const map = new Map<string, SidebarWorktreeRowStatus>()
  for (const target of targets) {
    const cached = cache.get(target.workspaceKey)
    if (!cached?.status) continue
    for (const addr of target.addresses) {
      map.set(addr, cached.status)
    }
  }
  return map
}

function sameAddressMap(
  a: ReadonlyMap<string, SidebarWorktreeRowStatus>,
  b: ReadonlyMap<string, SidebarWorktreeRowStatus>,
): boolean {
  if (a.size !== b.size) return false
  for (const [key, val] of a) {
    if (!sameStatus(val, b.get(key))) return false
  }
  return true
}

export function useSidebarWorktreeStatus(
  snapshot: HerdrSnapshot,
): ReadonlyMap<string, SidebarWorktreeRowStatus> {
  const targets = useMemo(() => collectProbeTargets(snapshot), [snapshot])
  const targetsRef = useRef(targets)
  targetsRef.current = targets
  const hasTargets = targets.length > 0
  const targetsKey = useMemo(
    () =>
      targets
        .map((t) => `${t.workspaceKey}=${t.signature}`)
        .sort()
        .join('\n'),
    [targets],
  )
  const cacheRef = useRef<Map<string, CachedWorkspaceEntry>>(new Map())
  const inFlightRef = useRef<Set<string>>(new Set())
  const activeWorkersRef = useRef(0)
  const mountedRef = useRef(true)
  const connectedRef = useRef(snapshot.connection === 'connected')
  connectedRef.current = snapshot.connection === 'connected'
  const [statusByAddress, setStatusByAddress] = useState<
    ReadonlyMap<string, SidebarWorktreeRowStatus>
  >(() => new Map())
  const [tick, setTick] = useState(0)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  // Prune stale workspaces that no longer have live agents.
  useEffect(() => {
    void targetsKey
    const currentTargets = targetsRef.current
    const activeKeys = new Set(currentTargets.map((t) => t.workspaceKey))
    for (const key of cacheRef.current.keys()) {
      if (!activeKeys.has(key)) cacheRef.current.delete(key)
    }
    const next = buildAddressMap(currentTargets, cacheRef.current)
    setStatusByAddress((prev) => (sameAddressMap(prev, next) ? prev : next))
  }, [targetsKey])

  // Calm periodic refresh while visible and connected with live agents.
  useEffect(() => {
    if (snapshot.connection !== 'connected' || !hasTargets) return
    const timer = window.setInterval(() => {
      if (
        typeof document !== 'undefined' &&
        document.visibilityState === 'hidden'
      ) {
        return
      }
      setTick((n) => n + 1)
    }, REFRESH_TTL_MS)
    const onVisibility = () => {
      if (document.visibilityState === 'visible') setTick((n) => n + 1)
    }
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', onVisibility)
    }
    return () => {
      window.clearInterval(timer)
      if (typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', onVisibility)
      }
    }
  }, [snapshot.connection, hasTargets])

  // Persistent bounded-concurrency queue: preserves `MAX_CONCURRENT_PROBES` and
  // per-workspace in-flight dedup across `targetsKey` / `tick` restarts, and commits
  // settled results to `cacheRef` unless the hook has unmounted.
  const pump = useCallback(() => {
    if (!mountedRef.current || !connectedRef.current) return
    const bridge = getHerdrBridge()
    const inspectWorktree = bridge?.inspectWorktree
    const getPrStatus = bridge?.getWorktreePrStatus
    if (!inspectWorktree && !getPrStatus) return

    while (
      mountedRef.current &&
      connectedRef.current &&
      activeWorkersRef.current < MAX_CONCURRENT_PROBES
    ) {
      const now = Date.now()
      const nextTarget = targetsRef.current.find((target) => {
        if (inFlightRef.current.has(target.workspaceKey)) return false
        const cached = cacheRef.current.get(target.workspaceKey)
        if (!cached) return true
        if (cached.signature !== target.signature) return true
        return now - cached.fetchedAtMs >= REFRESH_TTL_MS
      })
      if (!nextTarget) break

      inFlightRef.current.add(nextTarget.workspaceKey)
      activeWorkersRef.current += 1

      void (async (target: ProbeTarget) => {
        try {
          const inspection = inspectWorktree
            ? await inspectWorktree({
                machine: target.machine,
                worktreePath: target.cwd,
              })
            : null
          if (!mountedRef.current) return
          if (inspection) {
            recordWorktreeKnowledge(
              target.machine,
              target.cwd,
              inspection.isWorktree,
            )
          }

          let pr: HerdrWorktreePrInfo | null = null
          if (
            getPrStatus &&
            (!inspection || shouldQueryPrForInspection(inspection))
          ) {
            try {
              const prRes = await getPrStatus({
                machine: target.machine,
                repoPath: inspection?.worktreePath || target.cwd,
                ...(inspection?.branchName
                  ? { branch: inspection.branchName }
                  : {}),
              })
              if (mountedRef.current && prRes.available) pr = prRes.pr
            } catch {
              // Keep inspection result even if PR lookup fails.
            }
          }
          if (!mountedRef.current) return

          const stillActive = targetsRef.current.some(
            (item) => item.workspaceKey === target.workspaceKey,
          )
          if (!stillActive) return

          const status: SidebarWorktreeRowStatus = {
            isGitRepo: inspection?.isGitRepo ?? Boolean(pr),
            isWorktree: inspection?.isWorktree ?? false,
            branchName: inspection?.branchName ?? pr?.headRefName ?? null,
            defaultBranch:
              inspection?.landedState.baseRef ??
              inspection?.defaultBranch ??
              null,
            dirty: inspection?.dirty ?? false,
            dirtyCount: inspection?.dirtyCount ?? 0,
            unpushedCount: inspection?.unpushedCount ?? 0,
            aheadOfDefaultCount: inspection?.aheadOfDefaultCount ?? 0,
            landed: inspection?.landed ?? false,
            pr,
          }
          cacheRef.current.set(target.workspaceKey, {
            signature: target.signature,
            fetchedAtMs: Date.now(),
            status,
          })
          const next = buildAddressMap(targetsRef.current, cacheRef.current)
          setStatusByAddress((prev) =>
            sameAddressMap(prev, next) ? prev : next,
          )
        } catch {
          if (!mountedRef.current) return
          const stillActive = targetsRef.current.some(
            (item) => item.workspaceKey === target.workspaceKey,
          )
          if (!stillActive) return
          // Record TTL failure backoff so offline remotes or deleted directories
          // are not re-probed on every unrelated sidebar change.
          const existing = cacheRef.current.get(target.workspaceKey)
          cacheRef.current.set(target.workspaceKey, {
            signature: target.signature,
            fetchedAtMs: Date.now(),
            status: existing?.status ?? null,
          })
        } finally {
          inFlightRef.current.delete(target.workspaceKey)
          activeWorkersRef.current = Math.max(0, activeWorkersRef.current - 1)
          if (mountedRef.current && connectedRef.current) {
            pump()
          }
        }
      })(nextTarget)
    }
  }, [])

  useEffect(() => {
    void targetsKey
    void tick
    if (snapshot.connection !== 'connected') return
    pump()
  }, [snapshot.connection, targetsKey, tick, pump])

  return statusByAddress
}

/**
 * Resolves the effective cwd of a Herdr terminal for worktree inspection/cleanup.
 */
export function terminalWorktreeCwd(terminal: HerdrTerminal): string {
  return (terminal.foreground?.cwd || terminal.cwd || '').trim()
}
