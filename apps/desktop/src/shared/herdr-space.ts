/**
 * Shared Herdr folder normalization and space-ID qualification helpers used across
 * main-process launch/notifications and renderer sidebar/dialog/tab models.
 */

import type { HerdrSnapshot, HerdrSpace } from './herdr.ts'

/** Normalizes a folder path for cross-platform equality checks (forward slashes, no trailing slash except `/`). */
export function normalizeHerdrFolder(
  folder: string | null | undefined,
): string {
  if (!folder) return ''
  const trimmed = folder.trim().replaceAll('\\', '/')
  if (!trimmed) return ''
  return trimmed.length > 1 ? trimmed.replace(/\/+$/, '') : trimmed
}

/** Returns true when normalized `cwd` equals or sits inside normalized `root` (never matching `/`). */
export function isSameOrSubpath(cwd: string, root: string): boolean {
  if (!cwd || !root || root === '/') return false
  return cwd === root || cwd.startsWith(`${root}/`)
}

/** Strips a leading `<machine>/` qualifier from a Herdr space ID when `machine` is non-null. */
export function stripHerdrMachinePrefix(
  id: string,
  machine: string | null,
): string {
  if (!machine) return id
  const prefix = `${machine}/`
  return id.startsWith(prefix) ? id.slice(prefix.length) : id
}

/** Qualifies a local Herdr space ID as `<machine>/<id>` for remote `Herdr.app` mirror commands. */
export function qualifyHerdrSpaceId(
  id: string,
  machine: string | null,
): string {
  if (!machine) return id
  const prefix = `${machine}/`
  return id.startsWith(prefix) ? id : `${prefix}${id}`
}

/** Returns true when an unqualified local space ID is non-empty and contains no `/`. */
export function isValidLocalHerdrSpaceId(id: string): boolean {
  return id.length > 0 && !id.includes('/')
}

/**
 * Collects `Herdr.app` layout doc spaces for `machine` (`null` for local):
 * remote spaces live in `docs[machine]` with unqualified IDs and are mirrored into
 * `Herdr.app` as `<machine>/<spaceId>`; any pre-qualified entries in `docs['']` are also tolerated.
 */
export function collectHerdrDocSpacesForMachine(
  docs: Readonly<Record<string, HerdrSnapshot['docs'][string]>>,
  machine: string | null,
  options?: { validateLocalId?: boolean },
): HerdrSpace[] {
  const validateLocalId = options?.validateLocalId ?? false
  if (machine === null) {
    return (docs['']?.spaces ?? []).filter((space) =>
      validateLocalId
        ? isValidLocalHerdrSpaceId(space.id)
        : !space.id.includes('/'),
    )
  }
  const out: HerdrSpace[] = []
  const seenLocalIds = new Set<string>()
  for (const space of docs[machine]?.spaces ?? []) {
    const localId = stripHerdrMachinePrefix(space.id, machine)
    if (
      (validateLocalId && !isValidLocalHerdrSpaceId(localId)) ||
      seenLocalIds.has(localId)
    ) {
      continue
    }
    seenLocalIds.add(localId)
    out.push(space)
  }
  const prefix = `${machine}/`
  for (const space of docs['']?.spaces ?? []) {
    if (!space.id.startsWith(prefix)) continue
    const localId = stripHerdrMachinePrefix(space.id, machine)
    if (
      (validateLocalId && !isValidLocalHerdrSpaceId(localId)) ||
      seenLocalIds.has(localId)
    ) {
      continue
    }
    seenLocalIds.add(localId)
    out.push(space)
  }
  return out
}
