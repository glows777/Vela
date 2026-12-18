/**
 * Pure sidebar sorting, Alma-style status grouping (`Needs input` / `Working` / `Unread` / `Idle`),
 * and next-attention agent navigation helpers for `SidebarAgents`, `⌘K`, and keyboard shortcuts.
 */

import type { HerdrSnapshot } from '../../shared/herdr.ts'
import {
  buildHerdrSidebarModel,
  type HerdrAgentTone,
  type HerdrSidebarItem,
  type HerdrSidebarModel,
  herdrTerminalTone,
} from './herdr-sidebar-model.ts'
import { classifyHerdrTerminal } from './view-helpers.ts'

export type HerdrSidebarSortMode = 'space' | 'status' | 'name'

const HERDR_SIDEBAR_SORT_KEY = 'vela:herdr-sidebar-sort'

export const HERDR_SIDEBAR_SORT_OPTIONS: ReadonlyArray<{
  value: HerdrSidebarSortMode
  label: string
}> = [
  { value: 'space', label: 'By space' },
  { value: 'status', label: 'By status' },
  { value: 'name', label: 'By name' },
]

type HerdrStatusSectionItem = {
  item: HerdrSidebarItem
  spaceName: string
  spaceKey: string
  machine: string | null
}

type HerdrStatusSection = {
  tone: HerdrAgentTone
  label: string
  items: HerdrStatusSectionItem[]
}

export type HerdrStatusSidebarView = {
  sections: HerdrStatusSection[]
  terminals: HerdrStatusSectionItem[]
}

const STATUS_ORDER: ReadonlyArray<{ tone: HerdrAgentTone; label: string }> = [
  { tone: 'waiting', label: 'Needs input' },
  { tone: 'running', label: 'Working' },
  { tone: 'unread', label: 'Unread' },
  { tone: 'idle', label: 'Idle' },
]

export function loadHerdrSidebarSortMode(): HerdrSidebarSortMode {
  if (typeof localStorage === 'undefined') return 'space'
  try {
    const raw = localStorage.getItem(HERDR_SIDEBAR_SORT_KEY)
    if (raw === 'space' || raw === 'status' || raw === 'name') return raw
    return 'space'
  } catch {
    return 'space'
  }
}

export function saveHerdrSidebarSortMode(mode: HerdrSidebarSortMode): void {
  if (typeof localStorage === 'undefined') return
  try {
    localStorage.setItem(HERDR_SIDEBAR_SORT_KEY, mode)
  } catch {
    // Ignore storage errors safely.
  }
}

function compareItemsByName(a: HerdrSidebarItem, b: HerdrSidebarItem): number {
  const pinDiff = Number(b.pinned) - Number(a.pinned)
  if (pinDiff !== 0) return pinDiff
  const titleDiff = a.title.localeCompare(b.title, undefined, {
    sensitivity: 'base',
  })
  return titleDiff !== 0
    ? titleDiff
    : a.terminal.address.localeCompare(b.terminal.address)
}

/**
 * Returns `model` with spaces and agents sorted alphabetically (pinned first) when
 * `mode === 'name'`, or the original Herdr doc-ordered `model` otherwise.
 */
export function sortHerdrSidebarModel(
  model: HerdrSidebarModel,
  mode: HerdrSidebarSortMode,
): HerdrSidebarModel {
  if (mode !== 'name') return model
  return {
    totalLive: model.totalLive,
    other: [...model.other]
      .map((item) => ({ ...item, depth: 0 as const, paneDepth: 0 as const }))
      .sort(compareItemsByName),
    machines: model.machines.map((group) => ({
      ...group,
      spaces: [...group.spaces]
        .sort((a, b) => {
          const nameDiff = a.name.localeCompare(b.name, undefined, {
            sensitivity: 'base',
          })
          return nameDiff !== 0 ? nameDiff : a.spaceId.localeCompare(b.spaceId)
        })
        .map((space) => ({
          ...space,
          items: [...space.items]
            .map((item) => ({
              ...item,
              depth: 0 as const,
              paneDepth: 0 as const,
            }))
            .sort(compareItemsByName),
          terminals: [...space.terminals].sort(compareItemsByName),
        })),
    })),
  }
}

function compareStatusItems(
  a: HerdrStatusSectionItem,
  b: HerdrStatusSectionItem,
): number {
  const pinDiff = Number(b.item.pinned) - Number(a.item.pinned)
  if (pinDiff !== 0) return pinDiff
  const aTs = a.item.terminal.status_ms ?? a.item.terminal.created_ms
  const bTs = b.item.terminal.status_ms ?? b.item.terminal.created_ms
  if (bTs !== aTs) return bTs - aTs
  return a.item.terminal.address.localeCompare(b.item.terminal.address)
}

/**
 * Flattens all live agents into status buckets (`Needs input` -> `Working` -> `Unread` -> `Idle`)
 * while collecting non-AI processes and shells into a collapsed `Terminals` bucket.
 */
export function buildHerdrStatusSidebarView(
  model: HerdrSidebarModel,
): HerdrStatusSidebarView {
  const buckets = new Map<HerdrAgentTone, HerdrStatusSectionItem[]>(
    STATUS_ORDER.map(({ tone }) => [tone, []]),
  )
  const terminals: HerdrStatusSectionItem[] = []

  for (const group of model.machines) {
    for (const space of group.spaces) {
      for (const item of space.items) {
        const entry: HerdrStatusSectionItem = {
          item: { ...item, depth: 0, paneDepth: 0 },
          spaceName: space.name,
          spaceKey: space.key,
          machine: group.machine,
        }
        buckets.get(item.tone)?.push(entry)
      }
      for (const term of space.terminals) {
        terminals.push({
          item: { ...term, depth: 0, paneDepth: 0 },
          spaceName: space.name,
          spaceKey: space.key,
          machine: group.machine,
        })
      }
    }
  }

  for (const item of model.other) {
    const entry: HerdrStatusSectionItem = {
      item: { ...item, depth: 0, paneDepth: 0 },
      spaceName: 'Other',
      spaceKey: '__other__',
      machine: item.terminal.machine,
    }
    if (item.kind === 'agent') {
      buckets.get(item.tone)?.push(entry)
    } else {
      terminals.push(entry)
    }
  }

  const sections: HerdrStatusSection[] = []
  for (const { tone, label } of STATUS_ORDER) {
    const list = buckets.get(tone) ?? []
    if (list.length === 0) continue
    list.sort(compareStatusItems)
    sections.push({ tone, label, items: list })
  }
  terminals.sort(compareStatusItems)

  return { sections, terminals }
}

/**
 * Returns the next live AI agent needing human attention (`blocked`/`error` first,
 * then `unread`), cycling cleanly past `currentAddress` on repeated invocations.
 */
export function findNextAttentionAgent(
  snapshot: HerdrSnapshot,
  currentAddress?: string | null,
): string | null {
  if (snapshot.connection !== 'connected') return null
  const candidates = snapshot.terminals
    .filter((terminal) => {
      if (terminal.state !== 'live') return false
      const tone = herdrTerminalTone(terminal)
      if (tone === 'waiting') return true
      return tone === 'unread' && classifyHerdrTerminal(terminal) === 'agent'
    })
    .sort((a, b) => {
      const aRank = herdrTerminalTone(a) === 'waiting' ? 0 : 1
      const bRank = herdrTerminalTone(b) === 'waiting' ? 0 : 1
      if (aRank !== bRank) return aRank - bRank
      const timeDiff =
        (b.status_ms ?? b.created_ms) - (a.status_ms ?? a.created_ms)
      return timeDiff !== 0 ? timeDiff : a.address.localeCompare(b.address)
    })

  if (candidates.length === 0) return null
  if (!currentAddress) return candidates[0]!.address
  const idx = candidates.findIndex((t) => t.address === currentAddress)
  if (idx < 0) return candidates[0]!.address
  return candidates[(idx + 1) % candidates.length]!.address
}

/**
 * Cycles to the next (`delta = 1`) or previous (`delta = -1`) live AI agent in
 * sidebar order (`Machine -> Space -> Agent`).
 */
export function findAdjacentLiveAgent(
  snapshot: HerdrSnapshot,
  currentAddress: string | null | undefined,
  delta: 1 | -1,
): string | null {
  if (snapshot.connection !== 'connected') return null
  const model = buildHerdrSidebarModel(snapshot)
  const ordered: string[] = []
  for (const group of model.machines) {
    for (const space of group.spaces) {
      for (const item of space.items) ordered.push(item.terminal.address)
    }
  }
  for (const item of model.other) {
    if (item.kind === 'agent') ordered.push(item.terminal.address)
  }
  if (ordered.length === 0) return null
  if (!currentAddress) {
    return delta > 0 ? ordered[0]! : ordered[ordered.length - 1]!
  }
  const idx = ordered.indexOf(currentAddress)
  if (idx < 0) {
    return delta > 0 ? ordered[0]! : ordered[ordered.length - 1]!
  }
  return ordered[(idx + delta + ordered.length) % ordered.length]!
}
