/**
 * Tracks recently visited worktree Herdr agent sessions and known worktree paths
 * for `Cmd+Shift+L` / `Ctrl+Shift+L` quick-switching back to the previous worktree.
 */

import type { HerdrSnapshot, HerdrTerminal } from '../../shared/herdr.ts'

const MAX_RECENT_ADDRESSES = 40
const MAX_KNOWN_WORKTREES = 200

const HERDR_WORKTREE_PATH_RE = /(?:^|\/)\.vela\/herdr-worktrees\/[^/]+(?:\/|$)/
const PROJECT_WORKTREE_PATH_RE =
  /(?:^|\/)\.vela\/projects\/[^/]+\/worktrees\/[^/]+(?:\/|$)/

const knownWorktrees = new Map<string, boolean>()
let recentWorktreeAddresses: string[] = []

function normalizeCwd(raw: string): string {
  const trimmed = raw.trim().replace(/\\/g, '/')
  if (!trimmed) return ''
  if (trimmed === '/') return '/'
  return trimmed.replace(/\/+$/, '')
}

function workspaceKey(machine: string | null | undefined, cwd: string): string {
  return `${machine ?? ''}::${normalizeCwd(cwd)}`
}

/** Heuristic check for Vela-managed Herdr and Project worktree directories. */
export function isLikelyWorktreePath(cwd: string | null | undefined): boolean {
  if (!cwd) return false
  const norm = normalizeCwd(cwd)
  if (!norm) return false
  return (
    HERDR_WORKTREE_PATH_RE.test(norm) || PROJECT_WORKTREE_PATH_RE.test(norm)
  )
}

/** Records a verified `inspectWorktree` or PR checkout result for `(machine, cwd)`. */
export function recordWorktreeKnowledge(
  machine: string | null | undefined,
  cwd: string | null | undefined,
  isWorktree: boolean,
): void {
  if (!cwd) return
  const norm = normalizeCwd(cwd)
  if (!norm) return
  const key = workspaceKey(machine, norm)
  if (knownWorktrees.has(key)) knownWorktrees.delete(key)
  else if (knownWorktrees.size >= MAX_KNOWN_WORKTREES) {
    const oldest = knownWorktrees.keys().next().value
    if (oldest !== undefined) knownWorktrees.delete(oldest)
  }
  knownWorktrees.set(key, isWorktree)
}

/** Returns true when `terminal` is known or inferred to be running in a linked Git worktree. */
export function isTerminalWorktree(terminal: HerdrTerminal): boolean {
  const fgCwd = terminal.foreground?.cwd?.trim() || ''
  const baseCwd = terminal.cwd?.trim() || ''
  for (const candidate of [fgCwd, baseCwd]) {
    if (!candidate) continue
    const known = knownWorktrees.get(workspaceKey(terminal.machine, candidate))
    if (known !== undefined) return known
  }
  return isLikelyWorktreePath(fgCwd) || isLikelyWorktreePath(baseCwd)
}

/** Records a live worktree terminal visit at the front of the MRU list. */
export function recordVisitedWorktreeTerminal(
  terminal: HerdrTerminal | undefined,
): void {
  if (terminal?.state !== 'live') return
  if (!isTerminalWorktree(terminal)) return
  const addr = terminal.address
  if (recentWorktreeAddresses[0] === addr) return
  recentWorktreeAddresses = [
    addr,
    ...recentWorktreeAddresses.filter((item) => item !== addr),
  ].slice(0, MAX_RECENT_ADDRESSES)
}

/**
 * Selects the previous live worktree agent address to toggle to on `Cmd+Shift+L`.
 * Prefers MRU visited worktrees (skipping `currentAddress`), falling back to the
 * most recently active live worktree in `snapshot.terminals`.
 */
export function findPreviousWorktreeAgent(
  snapshot: HerdrSnapshot | undefined,
  currentAddress: string | undefined,
): string | null {
  if (snapshot?.connection !== 'connected') return null

  const liveByAddress = new Map<string, HerdrTerminal>()
  for (const terminal of snapshot.terminals) {
    if (terminal.state === 'live') {
      liveByAddress.set(terminal.address, terminal)
    }
  }

  for (const addr of recentWorktreeAddresses) {
    if (addr === currentAddress) continue
    const term = liveByAddress.get(addr)
    if (term && isTerminalWorktree(term)) {
      return addr
    }
  }

  const fallback = snapshot.terminals
    .filter(
      (term) =>
        term.state === 'live' &&
        term.address !== currentAddress &&
        isTerminalWorktree(term),
    )
    .sort(
      (a, b) => (b.status_ms ?? b.created_ms) - (a.status_ms ?? a.created_ms),
    )

  return fallback[0]?.address ?? null
}

/** Clears module-level state for deterministic unit tests. */
export function resetWorktreeHistoryForTest(): void {
  knownWorktrees.clear()
  recentWorktreeAddresses = []
}
