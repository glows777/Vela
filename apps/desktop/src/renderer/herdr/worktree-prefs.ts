/**
 * Per-workspace Git Worktree launch preference persistence (`localStorage`),
 * keyed by `(machine, normalizedFolder)` so local and remote SSH workspaces
 * remember their Worktree toggle and preferred base branch across launch entries.
 */

import { normalizeHerdrFolder } from '../../shared/herdr-space.ts'
import type { HerdrListWorktreeBranchesResult } from '../../shared/herdr-worktree.ts'

export const WORKTREE_PREFS_STORAGE_KEY = 'vela:herdr-worktree-prefs'
const MAX_STORED_WORKSPACES = 128

export type WorktreeWorkspacePref = {
  enabled: boolean
  baseRef?: string
}

type StoredWorktreePref = WorktreeWorkspacePref & {
  updatedAt: number
}

function readStore(): Record<string, StoredWorktreePref> {
  if (typeof localStorage === 'undefined') return {}
  try {
    const raw = localStorage.getItem(WORKTREE_PREFS_STORAGE_KEY)
    if (!raw) return {}
    const parsed: unknown = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return {}
    }
    const out: Record<string, StoredWorktreePref> = {}
    for (const [key, value] of Object.entries(parsed)) {
      if (!value || typeof value !== 'object' || Array.isArray(value)) continue
      const rec = value as Record<string, unknown>
      if (typeof rec.enabled !== 'boolean') continue
      const baseRef =
        typeof rec.baseRef === 'string' && rec.baseRef.trim()
          ? rec.baseRef.trim()
          : undefined
      const updatedAt =
        typeof rec.updatedAt === 'number' && Number.isFinite(rec.updatedAt)
          ? rec.updatedAt
          : 0
      out[key] = {
        enabled: rec.enabled,
        ...(baseRef ? { baseRef } : {}),
        updatedAt,
      }
    }
    return out
  } catch {
    return {}
  }
}

function writeStore(store: Record<string, StoredWorktreePref>): void {
  if (typeof localStorage === 'undefined') return
  try {
    const entries = Object.entries(store)
    if (entries.length > MAX_STORED_WORKSPACES) {
      entries.sort((a, b) => b[1].updatedAt - a[1].updatedAt)
      const trimmed = Object.fromEntries(
        entries.slice(0, MAX_STORED_WORKSPACES),
      )
      localStorage.setItem(WORKTREE_PREFS_STORAGE_KEY, JSON.stringify(trimmed))
      return
    }
    localStorage.setItem(WORKTREE_PREFS_STORAGE_KEY, JSON.stringify(store))
  } catch {
    // Ignore storage quota / security restrictions.
  }
}

/** Builds a stable preference key for a local or remote SSH workspace folder. */
export function worktreeWorkspacePrefKey(
  machine: string | null | undefined,
  folder: string | null | undefined,
): string | null {
  const normalized = normalizeHerdrFolder(folder)
  if (!normalized) return null
  const machineKey = machine?.trim() ?? ''
  return `${machineKey}::${normalized}`
}

export function loadWorktreeWorkspacePref(
  machine: string | null | undefined,
  folder: string | null | undefined,
): WorktreeWorkspacePref | null {
  const key = worktreeWorkspacePrefKey(machine, folder)
  if (!key) return null
  const entry = readStore()[key]
  if (!entry) return null
  return {
    enabled: entry.enabled,
    ...(entry.baseRef ? { baseRef: entry.baseRef } : {}),
  }
}

export function saveWorktreeWorkspacePref(
  machine: string | null | undefined,
  folder: string | null | undefined,
  pref: WorktreeWorkspacePref,
): void {
  const key = worktreeWorkspacePrefKey(machine, folder)
  if (!key) return
  const store = readStore()
  const baseRef = pref.baseRef?.trim()
  store[key] = {
    enabled: pref.enabled,
    ...(baseRef ? { baseRef } : {}),
    updatedAt: Date.now(),
  }
  writeStore(store)
}

/**
 * Picks the best base branch ref given `listWorktreeBranches` output and an
 * optional saved/preferred ref, falling back cleanly to default -> current -> HEAD.
 */
export function resolveDefaultWorktreeBaseRef(
  result: HerdrListWorktreeBranchesResult | null,
  savedBaseRef?: string | null,
): string {
  const trimmedSaved = savedBaseRef?.trim()
  if (!result || result.branches.length === 0) {
    return trimmedSaved || 'HEAD'
  }
  const byName = new Set(result.branches.map((branch) => branch.name))
  if (trimmedSaved && byName.has(trimmedSaved)) {
    return trimmedSaved
  }
  if (result.defaultBranch) {
    if (byName.has(result.defaultBranch)) return result.defaultBranch
    const remoteDefault = `origin/${result.defaultBranch}`
    if (byName.has(remoteDefault)) return remoteDefault
  }
  if (result.currentBranch && byName.has(result.currentBranch)) {
    return result.currentBranch
  }
  return result.branches[0]?.name || 'HEAD'
}
