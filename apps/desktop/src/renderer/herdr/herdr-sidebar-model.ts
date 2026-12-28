/**
 * Renderer adapter for the Herdr `Agents` sidebar, `Home` unified inbox, and `⌘K` palette.
 * Consumes host-projected `snapshot.sidebarTree` (with deterministic pure fallback via
 * `shared/herdr-projectors/sidebar-tree.ts` when fixtures omit `sidebarTree`).
 */

import {
  HERDR_SEEN_LABEL,
  type HerdrMachine,
  type HerdrSnapshot,
  type HerdrTerminal,
} from '../../shared/herdr.ts'
import type {
  HerdrSidebarAgentTone,
  HerdrSidebarTree,
  HerdrSidebarTreeItem,
} from '../../shared/herdr-canonical.ts'
import { buildHerdrSidebarTree } from '../../shared/herdr-projectors/sidebar-tree.ts'
import {
  classifyTerminalKind,
  displayTitleOf,
  engineTagOf,
  isPinnedOf,
  statusMarkOf,
  toneOf,
} from '../../shared/herdr-projectors/terminal-classify.ts'
import { PROJECT_LABEL_KEY } from '../../shared/projects.ts'
import { herdrTabPanesForTerminal } from './herdr-tab-panes.ts'
import type { HerdrTerminalKind } from './view-helpers.ts'

export { herdrTabPanesForTerminal }

export type HerdrAgentTone = 'waiting' | 'running' | 'unread' | 'idle'
export type HerdrSidebarStatusMark = 'thinking' | 'working' | 'blocked' | 'done'

export type HerdrSidebarItem = {
  terminal: HerdrTerminal
  kind: HerdrTerminalKind
  title: string
  engineTag: string
  tone: HerdrAgentTone
  statusMark: HerdrSidebarStatusMark | null
  pinned: boolean
  depth: 0 | 1
  tabKey?: string
  paneDepth: 0 | 1
}

type HerdrSidebarSpaceGroup = {
  key: string
  spaceId: string
  /** Real `Herdr.app` / `herdr.space` ID when present (`undefined` for synthetic folder spaces). */
  realSpaceId?: string
  name: string
  folder: string | null
  machine: string | null
  /** AI coding agents (`kind === 'agent'`) shown directly under the project folder. */
  items: HerdrSidebarItem[]
  /** Non-AI processes (`kind === 'process'`, sorted first) and plain shells (`kind === 'shell'`). */
  terminals: HerdrSidebarItem[]
}

type HerdrSidebarMachineGroup = {
  machine: string | null
  isLocal: boolean
  state: HerdrMachine['state'] | 'connected' | 'unknown'
  host: string | null
  spaces: HerdrSidebarSpaceGroup[]
}

export type HerdrSidebarModel = {
  machines: HerdrSidebarMachineGroup[]
  /** Minimal fallback bucket for terminals with neither a space nor a cwd. */
  other: HerdrSidebarItem[]
  totalLive: number
}

function toRendererTone(tone: HerdrSidebarAgentTone): HerdrAgentTone {
  return tone === 'working' ? 'running' : tone
}

function toRendererItem(
  item: HerdrSidebarTreeItem<HerdrTerminal>,
): HerdrSidebarItem {
  return {
    terminal: item.terminal,
    kind: item.kind,
    title: item.title,
    engineTag: item.engineTag,
    tone: toRendererTone(item.tone),
    statusMark: item.statusMark,
    pinned: item.pinned,
    depth: item.depth > 0 ? 1 : 0,
    ...(item.tabKey ? { tabKey: item.tabKey } : {}),
    paneDepth: item.paneDepth > 0 ? 1 : 0,
  }
}

function isProjectOwnedTerminal(terminal: HerdrTerminal): boolean {
  return Boolean(terminal.labels[PROJECT_LABEL_KEY]?.trim())
}

function toSidebarModel(
  tree: HerdrSidebarTree<HerdrTerminal>,
): HerdrSidebarModel {
  let totalLive = 0
  const machines: HerdrSidebarMachineGroup[] = []
  for (const group of tree.machines) {
    const spaces: HerdrSidebarSpaceGroup[] = []
    for (const space of group.spaces) {
      const items = space.items
        .filter((item) => !isProjectOwnedTerminal(item.terminal))
        .map(toRendererItem)
      const terminals = space.terminals
        .filter((item) => !isProjectOwnedTerminal(item.terminal))
        .map(toRendererItem)
      if (items.length === 0 && terminals.length === 0) continue
      totalLive += items.length + terminals.length
      spaces.push({
        key: space.key,
        spaceId: space.spaceId,
        ...(space.realSpaceId ? { realSpaceId: space.realSpaceId } : {}),
        name: space.name,
        folder: space.folder,
        machine: space.machine,
        items,
        terminals,
      })
    }
    if (spaces.length > 0) {
      machines.push({
        machine: group.machine,
        isLocal: group.isLocal,
        state: group.state as HerdrSidebarMachineGroup['state'],
        host: group.host ?? null,
        spaces,
      })
    }
  }
  const other = tree.other
    .filter((item) => !isProjectOwnedTerminal(item.terminal))
    .map(toRendererItem)
  totalLive += other.length
  return { machines, other, totalLive }
}

export function herdrDisplayTitle(
  terminal: HerdrTerminal,
  snapshot?: Pick<HerdrSnapshot, 'docs' | 'sessionTitles'>,
): string {
  return displayTitleOf(terminal, snapshot)
}

export function isHerdrShell(terminal: HerdrTerminal): boolean {
  return classifyTerminalKind(terminal) === 'shell'
}

export function herdrEngineTag(terminal: HerdrTerminal): string {
  return engineTagOf(terminal)
}

export function isHerdrPinned(terminal: HerdrTerminal): boolean {
  return isPinnedOf(terminal)
}

export function herdrTerminalTone(terminal: HerdrTerminal): HerdrAgentTone {
  return toRendererTone(toneOf(terminal))
}

export function herdrSidebarStatusMark(
  terminal: HerdrTerminal,
): HerdrSidebarStatusMark | null {
  return statusMarkOf(terminal)
}

/** Returns true when `terminal` has an explicit `herdr.seen` watermark behind its `turn`. */
function hasHerdrUnreadTurn(terminal: HerdrTerminal): boolean {
  const rawSeen = terminal.labels[HERDR_SEEN_LABEL]?.trim()
  if (!rawSeen) return false
  const seen = Number(rawSeen)
  return Number.isFinite(seen) && terminal.turn > seen
}

/** Returns true when a sidebar agent row counts as unread for the `Bell + N` filter pill. */
function isHerdrSidebarItemUnread(item: HerdrSidebarItem): boolean {
  return (
    item.kind === 'agent' &&
    (item.tone === 'unread' || hasHerdrUnreadTurn(item.terminal))
  )
}

/** Counts live unread agents across all spaces and `other`. */
export function countHerdrUnreadAgents(model: HerdrSidebarModel): number {
  let count = 0
  for (const group of model.machines) {
    for (const space of group.spaces) {
      for (const item of space.items) {
        if (isHerdrSidebarItemUnread(item)) count += 1
      }
    }
  }
  for (const item of model.other) {
    if (isHerdrSidebarItemUnread(item)) count += 1
  }
  return count
}

/**
 * Filters a sidebar model down to unread agents (keeping the currently viewed
 * `activeAddress` visible so clicking an unread row never makes it vanish
 * immediately upon being marked seen).
 */
export function filterHerdrSidebarModelUnread(
  model: HerdrSidebarModel,
  activeAddress?: string | null,
): HerdrSidebarModel {
  const keepItem = (item: HerdrSidebarItem) =>
    isHerdrSidebarItemUnread(item) ||
    (Boolean(activeAddress) && item.terminal.address === activeAddress)
  const machines: HerdrSidebarMachineGroup[] = []
  let totalLive = 0
  for (const group of model.machines) {
    const spaces: HerdrSidebarSpaceGroup[] = []
    for (const space of group.spaces) {
      const items = space.items.filter(keepItem)
      if (items.length === 0) continue
      totalLive += items.length
      spaces.push({ ...space, items, terminals: [] })
    }
    if (spaces.length > 0) machines.push({ ...group, spaces })
  }
  const other = model.other.filter(keepItem)
  totalLive += other.length
  return { machines, other, totalLive }
}

/** Returns live terminals needing immediate human attention (`blocked`, `error`, or disconnected). */
export function herdrNeedsYou(snapshot: HerdrSnapshot): HerdrTerminal[] {
  if (snapshot.connection !== 'connected') return []
  return snapshot.terminals
    .filter(
      (terminal) =>
        terminal.state === 'live' &&
        !isProjectOwnedTerminal(terminal) &&
        !snapshot.snoozed?.[terminal.address] &&
        (terminal.status?.state === 'blocked' ||
          terminal.status?.state === 'error' ||
          Boolean(snapshot.disconnected?.[terminal.address])),
    )
    .sort((a, b) => {
      const timeDiff =
        (b.status_ms ?? b.created_ms) - (a.status_ms ?? a.created_ms)
      return timeDiff !== 0 ? timeDiff : a.address.localeCompare(b.address)
    })
}

/** Returns live AI agents suitable for Home's unified active & recent feed (excluding blocked/error/disconnected, processes, and shells). */
export function herdrActiveAgents(
  snapshot: HerdrSnapshot,
  pinnedRunningAddress?: string | null,
): HerdrTerminal[] {
  if (snapshot.connection !== 'connected') return []
  const rank = (terminal: HerdrTerminal) => {
    const tone = toRendererTone(
      toneOf(terminal, {
        activeSubagents: snapshot.activeSubagents?.[terminal.address],
        sleeping: snapshot.sleeping?.[terminal.address],
        snoozed: snapshot.snoozed?.[terminal.address],
        disconnected: snapshot.disconnected?.[terminal.address],
      }),
    )
    if (tone === 'running') return 0
    if (pinnedRunningAddress && terminal.address === pinnedRunningAddress) {
      return 0
    }
    return tone === 'unread' ? 1 : 2
  }
  return snapshot.terminals
    .filter(
      (terminal) =>
        terminal.state === 'live' &&
        !isProjectOwnedTerminal(terminal) &&
        !snapshot.disconnected?.[terminal.address] &&
        classifyTerminalKind(
          terminal,
          snapshot.sleeping?.[terminal.address],
          snapshot.disconnected?.[terminal.address],
        ) === 'agent' &&
        terminal.status?.state !== 'blocked' &&
        terminal.status?.state !== 'error',
    )
    .sort((a, b) => {
      const toneDiff = rank(a) - rank(b)
      if (toneDiff !== 0) return toneDiff
      const pinDiff = Number(isHerdrPinned(b)) - Number(isHerdrPinned(a))
      if (pinDiff !== 0) return pinDiff
      const timeDiff =
        (b.status_ms ?? b.created_ms) - (a.status_ms ?? a.created_ms)
      return timeDiff !== 0 ? timeDiff : a.address.localeCompare(b.address)
    })
}

/** Counts live terminals that depend on `address` via the `parent` chain. */
export function herdrDependentChildCount(
  snapshot: HerdrSnapshot,
  address: string,
): number {
  const liveByAddr = new Map<string, HerdrTerminal>()
  for (const terminal of snapshot.terminals) {
    if (terminal.state === 'live') liveByAddr.set(terminal.address, terminal)
  }
  let count = 0
  for (const terminal of liveByAddr.values()) {
    if (terminal.address === address) continue
    let cur = terminal.parent
    const seen = new Set<string>([terminal.address])
    while (cur && !seen.has(cur)) {
      if (cur === address) {
        count += 1
        break
      }
      seen.add(cur)
      cur = liveByAddr.get(cur)?.parent ?? null
    }
  }
  return count
}

export function herdrFooterSummary(snapshot: HerdrSnapshot): {
  liveCount: number
  hostCount: number
} {
  const liveCount = snapshot.terminals.filter((t) => t.state === 'live').length
  if (snapshot.connection !== 'connected') {
    return { liveCount: 0, hostCount: 0 }
  }
  const remoteOnline = snapshot.machines.filter(
    (m) => m.state === 'connected',
  ).length
  return { liveCount, hostCount: 1 + remoteOnline }
}

/**
 * Builds the project-unified Machine -> Space/Project sidebar tree from a snapshot.
 * Consumes `snapshot.sidebarTree` when projected by the host, falling back to the
 * shared pure `buildHerdrSidebarTree` projector for synthetic test fixtures.
 */
export function buildHerdrSidebarModel(
  snapshot: HerdrSnapshot,
): HerdrSidebarModel {
  if (snapshot.connection !== 'connected') {
    return { machines: [], other: [], totalLive: 0 }
  }
  return toSidebarModel(snapshot.sidebarTree ?? buildHerdrSidebarTree(snapshot))
}
