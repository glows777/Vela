/**
 * Pure space-option collection and initial selection helpers for `NewAgentDialog`.
 * Merges live sidebar spaces (preserving sidebar order, including synthetic folder groups)
 * with empty/idle `Herdr.app` doc spaces across this computer and connected remote machines.
 */

import type { HerdrSnapshot, HerdrSpace } from '../../shared/herdr.ts'
import { buildHerdrSidebarModel } from './herdr-sidebar-model.ts'
import { pathBasename } from './view-helpers.ts'

export const LOCAL_MACHINE_VALUE = '__local__'
export const CUSTOM_SPACE_VALUE = '__custom__'

type NewAgentSpacePrefill = {
  machine?: string | null
  cwd?: string
  spaceId?: string
}

type NewAgentSpaceOption = {
  /** Stable unique key across machines: `<machineKey>::<spaceId>` (`''` for local). */
  key: string
  /** `null` for this computer, machine name for connected remote machines. */
  machine: string | null
  /** Friendly group label (`'This computer'` or machine name). */
  machineLabel: string
  /** Unqualified real `Herdr.app` / `herdr.space` ID when present (`undefined` for synthetic folders). */
  realSpaceId?: string
  /** Space display name. */
  name: string
  /** Effective root folder path when known. */
  folder: string | null
  /** True when backed by a `Herdr.app` layout doc space (eligible for `tab.new`). */
  inHerdrDoc: boolean
  /** True when present in `Herdr.app` docs with zero live terminals. */
  empty: boolean
}

function normalizeFolderCompare(value: string | undefined): string {
  if (!value) return ''
  const trimmed = value.trim().replaceAll('\\', '/')
  if (!trimmed) return ''
  return trimmed.length > 1 ? trimmed.replace(/\/+$/, '') : trimmed
}

function stripMachinePrefix(id: string, machine: string | null): string {
  if (!machine) return id
  const prefix = `${machine}/`
  return id.startsWith(prefix) ? id.slice(prefix.length) : id
}

function isValidLocalSpaceId(id: string): boolean {
  return id.length > 0 && !id.includes('/')
}

/**
 * Mirrors `main/herdr/launch.ts` `collectCandidateDocSpaces` so the dialog offers the exact
 * local and remote `Herdr.app` doc spaces that `launchHerdrTerminal` resolves for `tab.new`.
 */
function collectDocSpacesForMachine(
  docs: HerdrSnapshot['docs'],
  machine: string | null,
): HerdrSpace[] {
  if (machine === null) {
    return (docs['']?.spaces ?? []).filter((space) =>
      isValidLocalSpaceId(space.id),
    )
  }
  const out: HerdrSpace[] = []
  const seenLocalIds = new Set<string>()
  for (const space of docs[machine]?.spaces ?? []) {
    const localId = stripMachinePrefix(space.id, machine)
    if (!isValidLocalSpaceId(localId) || seenLocalIds.has(localId)) continue
    seenLocalIds.add(localId)
    out.push(space)
  }
  const prefix = `${machine}/`
  for (const space of docs['']?.spaces ?? []) {
    if (!space.id.startsWith(prefix)) continue
    const localId = stripMachinePrefix(space.id, machine)
    if (!isValidLocalSpaceId(localId) || seenLocalIds.has(localId)) continue
    seenLocalIds.add(localId)
    out.push(space)
  }
  return out
}

/**
 * Collects selectable existing spaces across this computer and connected remote machines:
 * 1. Live sidebar spaces first (exact sidebar order, real spaces + synthetic folder spaces).
 * 2. Remaining empty/idle `Herdr.app` doc spaces (zero live terminals) in doc order.
 */
export function collectNewAgentSpaces(
  snapshot: HerdrSnapshot,
): NewAgentSpaceOption[] {
  if (snapshot.connection !== 'connected') return []

  const sidebar = buildHerdrSidebarModel(snapshot)
  const sidebarByMachine = new Map(
    sidebar.machines.map((group) => [group.machine ?? '', group]),
  )

  const connectedMachines: Array<{
    machine: string | null
    label: string
  }> = [{ machine: null, label: 'This computer' }]

  for (const item of snapshot.machines) {
    if (item.state !== 'connected') continue
    connectedMachines.push({ machine: item.name, label: item.name })
  }

  const out: NewAgentSpaceOption[] = []

  for (const target of connectedMachines) {
    const machineKey = target.machine ?? ''
    const docSpaces = collectDocSpacesForMachine(snapshot.docs, target.machine)
    const docByLocalId = new Map<string, HerdrSpace>()
    for (const docSpace of docSpaces) {
      docByLocalId.set(
        stripMachinePrefix(docSpace.id, target.machine),
        docSpace,
      )
    }

    const seenLocalIds = new Set<string>()
    const seenFolders = new Set<string>()

    const sidebarGroup = sidebarByMachine.get(machineKey)
    for (const space of sidebarGroup?.spaces ?? []) {
      if (space.realSpaceId) {
        const localId = stripMachinePrefix(space.realSpaceId, target.machine)
        if (!isValidLocalSpaceId(localId) || seenLocalIds.has(localId)) {
          continue
        }
        seenLocalIds.add(localId)
        const normFolder = normalizeFolderCompare(space.folder ?? undefined)
        if (normFolder) seenFolders.add(normFolder)
        out.push({
          key: `${machineKey}::${localId}`,
          machine: target.machine,
          machineLabel: target.label,
          realSpaceId: localId,
          name: space.name,
          folder: space.folder,
          inHerdrDoc: docByLocalId.has(localId),
          empty: false,
        })
      } else {
        const normFolder = normalizeFolderCompare(space.folder ?? undefined)
        if (!normFolder || seenFolders.has(normFolder)) continue
        seenFolders.add(normFolder)
        out.push({
          key: `${machineKey}::folder:${normFolder}`,
          machine: target.machine,
          machineLabel: target.label,
          name: space.name,
          folder: space.folder,
          inHerdrDoc: false,
          empty: false,
        })
      }
    }

    for (const docSpace of docSpaces) {
      const localId = stripMachinePrefix(docSpace.id, target.machine)
      if (!isValidLocalSpaceId(localId) || seenLocalIds.has(localId)) continue
      seenLocalIds.add(localId)
      const folder =
        normalizeFolderCompare(docSpace.folder ?? undefined) || null
      const name =
        docSpace.name.trim() ||
        (folder ? pathBasename(folder).trim() : '') ||
        localId
      out.push({
        key: `${machineKey}::${localId}`,
        machine: target.machine,
        machineLabel: target.label,
        realSpaceId: localId,
        name,
        folder,
        inHerdrDoc: true,
        empty: true,
      })
    }
  }

  return out
}

function spaceMatchRank(space: NewAgentSpaceOption): number {
  return (space.inHerdrDoc ? 2 : 0) + (space.empty ? 0 : 1)
}

function matchSpaceOption(
  spaces: readonly NewAgentSpaceOption[],
  machine: string | null,
  spaceId: string | undefined,
  cwd: string | undefined,
): NewAgentSpaceOption | undefined {
  const trimmedSpaceId = spaceId?.trim()
  if (trimmedSpaceId && !trimmedSpaceId.startsWith('folder:')) {
    const localId = stripMachinePrefix(trimmedSpaceId, machine)
    const byId = spaces.find(
      (item) => item.machine === machine && item.realSpaceId === localId,
    )
    if (byId) return byId
  }
  const normFolder = normalizeFolderCompare(cwd)
  if (!normFolder) return undefined
  let best: NewAgentSpaceOption | undefined
  for (const item of spaces) {
    if (item.machine !== machine) continue
    if (normalizeFolderCompare(item.folder ?? undefined) !== normFolder) {
      continue
    }
    if (!best || spaceMatchRank(item) > spaceMatchRank(best)) {
      best = item
    }
  }
  return best
}

/** Finds the selectable space option currently containing `terminalAddress`, if any. */
export function findSpaceForTerminal(
  snapshot: HerdrSnapshot,
  spaces: readonly NewAgentSpaceOption[],
  terminalAddress: string | undefined,
): NewAgentSpaceOption | undefined {
  if (!terminalAddress || spaces.length === 0) return undefined
  const sidebar = buildHerdrSidebarModel(snapshot)
  for (const group of sidebar.machines) {
    for (const space of group.spaces) {
      const contains =
        space.items.some((i) => i.terminal.address === terminalAddress) ||
        space.terminals.some((i) => i.terminal.address === terminalAddress)
      if (!contains) continue
      return matchSpaceOption(
        spaces,
        group.machine,
        space.realSpaceId,
        space.folder ?? undefined,
      )
    }
  }
  return undefined
}

/**
 * Computes the initial `(spaceKey, machine, folder)` state when `NewAgentDialog` opens:
 * 1. Explicit prefill (`machine`/`cwd`/`spaceId`) matches an existing space or opens custom mode.
 * 2. Unprefilled opens (`⌘N` / `Agents +` / `⌘K` / `Home`) default to the active agent's space,
 *    then the first available space, falling back to `New space (custom folder)` when none exist.
 */
export function resolveInitialSpaceSelection({
  snapshot,
  spaces,
  prefill,
  activeAgentAddress,
}: {
  snapshot: HerdrSnapshot
  spaces: readonly NewAgentSpaceOption[]
  prefill?: NewAgentSpacePrefill
  activeAgentAddress?: string
}): {
  spaceKey: string
  machine: string
  folder: string
} {
  const hasExplicitTarget =
    prefill?.spaceId !== undefined ||
    prefill?.cwd !== undefined ||
    prefill?.machine !== undefined

  if (hasExplicitTarget) {
    const targetMachine = prefill?.machine ?? null
    const matched = matchSpaceOption(
      spaces,
      targetMachine,
      prefill?.spaceId,
      prefill?.cwd,
    )
    if (matched) {
      return {
        spaceKey: matched.key,
        machine: matched.machine ?? LOCAL_MACHINE_VALUE,
        folder: matched.folder ?? '',
      }
    }
    return {
      spaceKey: CUSTOM_SPACE_VALUE,
      machine: targetMachine ?? LOCAL_MACHINE_VALUE,
      folder: prefill?.cwd ?? '',
    }
  }

  const activeSpace = findSpaceForTerminal(snapshot, spaces, activeAgentAddress)
  const fallbackSpace = activeSpace ?? spaces[0]
  if (fallbackSpace) {
    return {
      spaceKey: fallbackSpace.key,
      machine: fallbackSpace.machine ?? LOCAL_MACHINE_VALUE,
      folder: fallbackSpace.folder ?? '',
    }
  }

  return {
    spaceKey: CUSTOM_SPACE_VALUE,
    machine: LOCAL_MACHINE_VALUE,
    folder: '',
  }
}
