/**
 * Pure leaf state for Codex `/new` and `/clear` session resets.
 *
 * Kept free of IO/transcript imports so binding, Codex fallback selection, and the
 * Codex adapter can consult left-behind sessions without creating import cycles.
 */

import type { CodexLeftSessionState } from './parsers/types.ts'

/** Grace window after `/new` or `/clear` before a newly touched lock mtime counts as `/resume` back. */
const CODEX_RESUME_BACK_MTIME_GRACE_MS = 5_000

/**
 * True when `sessionId` was left behind by `/new` or `/clear` and has NOT been
 * explicitly reactivated later (detected via a writer lock `mtimeMs` strictly
 * newer than `resetAtMs + 5s`).
 */
export function isExcludedCodexLeftSession(
  left: CodexLeftSessionState | undefined,
  sessionId: string | null | undefined,
  lockMtimeMs?: number,
): boolean {
  if (!left || !sessionId) return false
  if (!left.leftSessionIds.has(sessionId.toLowerCase())) return false
  if (
    typeof lockMtimeMs === 'number' &&
    Number.isFinite(lockMtimeMs) &&
    lockMtimeMs > left.resetAtMs + CODEX_RESUME_BACK_MTIME_GRACE_MS
  ) {
    return false
  }
  return true
}

/** Per-terminal record of Codex session IDs left behind by `/new` or `/clear`. */
export class CodexSessionResetTracker {
  private readonly entries = new Map<
    string,
    { ids: Set<string>; resetAtMs: number }
  >()

  noteReset(
    address: string,
    leftSessionIds: Iterable<string>,
    nowMs = Date.now(),
  ): CodexLeftSessionState {
    const existing = this.entries.get(address)
    const ids = existing ? existing.ids : new Set<string>()
    for (const id of leftSessionIds) {
      const norm = id.trim().toLowerCase()
      if (norm) ids.add(norm)
    }
    const next = { ids, resetAtMs: nowMs }
    this.entries.set(address, next)
    return { leftSessionIds: next.ids, resetAtMs: next.resetAtMs }
  }

  get(address: string): CodexLeftSessionState | undefined {
    const found = this.entries.get(address)
    return found
      ? { leftSessionIds: found.ids, resetAtMs: found.resetAtMs }
      : undefined
  }

  allowSession(address: string, sessionId: string): void {
    const found = this.entries.get(address)
    if (!found) return
    found.ids.delete(sessionId.trim().toLowerCase())
  }

  clear(address: string): void {
    this.entries.delete(address)
  }

  clearAll(): void {
    this.entries.clear()
  }
}
