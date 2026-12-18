/**
 * Pure same-tab multi-pane resolution helpers for the Herdr sidebar and topbar switcher.
 * Prefers `Herdr.app` layout-tree tab membership (`snapshot.docs`, preserving pane order),
 * falling back to matching `herdr.tab` labels within the same `(machine, space)`.
 */

import {
  findHerdrDocEntry,
  HERDR_SPACE_LABEL,
  HERDR_TAB_LABEL,
  type HerdrAppDoc,
  type HerdrSnapshot,
  type HerdrSpace,
  type HerdrTerminal,
} from '../../shared/herdr.ts'
import {
  classifyHerdrTerminal,
  type HerdrTerminalKind,
  herdrTerminalTitle,
} from './view-helpers.ts'

export type HerdrTabPaneInfo = {
  address: string
  /** 1-based pane ordinal (`1..N`) in layout-tree order. */
  index: number
  title: string
  kind: HerdrTerminalKind
}

export type HerdrTabMembership = {
  tabKey: string
  paneOrder: number
}

function normalizeFolder(folder: string | null | undefined): string {
  if (!folder) return ''
  const trimmed = folder.trim().replaceAll('\\', '/')
  if (!trimmed) return ''
  return trimmed.length > 1 ? trimmed.replace(/\/+$/, '') : trimmed
}

function labelSpaceDiscriminator(terminal: HerdrTerminal): string {
  const explicit = terminal.labels[HERDR_SPACE_LABEL]?.trim()
  if (explicit) return `space:${explicit}`
  const cwd = normalizeFolder(terminal.foreground?.cwd || terminal.cwd)
  return cwd ? `cwd:${cwd}` : ''
}

function compareByCreated(a: HerdrTerminal, b: HerdrTerminal): number {
  const diff = a.created_ms - b.created_ms
  return diff !== 0 ? diff : a.address.localeCompare(b.address)
}

function resolveDocTabKey(
  docKey: string,
  spaceId: string,
  tabId: string,
): string {
  return `doc:${docKey}:${spaceId}:${tabId}`
}

/**
 * Returns the ordered live sibling panes sharing `terminal`'s `Herdr.app` tab
 * when that tab has more than one live pane (`[]` otherwise).
 * Includes all live panes (AI agents, processes, and shells) in layout-tree order.
 */
export function herdrTabPanesForTerminal(
  terminal: HerdrTerminal,
  snapshot?: HerdrSnapshot,
): HerdrTabPaneInfo[] {
  if (!snapshot || terminal.state !== 'live') return []

  const liveByAddr = new Map<string, HerdrTerminal>()
  for (const item of snapshot.terminals) {
    if (item.state === 'live') liveByAddr.set(item.address, item)
  }

  let orderedLive: HerdrTerminal[] = []
  const docEntry = findHerdrDocEntry(
    terminal.address,
    terminal.machine,
    snapshot.docs,
  )
  if (docEntry) {
    const seen = new Set<string>()
    for (const addr of docEntry.tab.terminals) {
      if (seen.has(addr)) continue
      seen.add(addr)
      const live = liveByAddr.get(addr)
      if (live) orderedLive.push(live)
    }
  } else {
    const tabLabel = terminal.labels[HERDR_TAB_LABEL]?.trim()
    if (!tabLabel) return []
    const machineKey = terminal.machine ?? ''
    const spaceDisc = labelSpaceDiscriminator(terminal)
    if (!spaceDisc) return []
    const siblings: HerdrTerminal[] = []
    for (const candidate of liveByAddr.values()) {
      if ((candidate.machine ?? '') !== machineKey) continue
      if (candidate.labels[HERDR_TAB_LABEL]?.trim() !== tabLabel) continue
      if (labelSpaceDiscriminator(candidate) !== spaceDisc) continue
      if (
        findHerdrDocEntry(candidate.address, candidate.machine, snapshot.docs)
      ) {
        continue
      }
      siblings.push(candidate)
    }
    siblings.sort(compareByCreated)
    orderedLive = siblings
  }

  if (orderedLive.length <= 1) return []
  return orderedLive.map((pane, idx) => ({
    address: pane.address,
    index: idx + 1,
    title: herdrTerminalTitle(pane, snapshot),
    kind: classifyHerdrTerminal(pane),
  }))
}

/**
 * Resolves tab membership (`tabKey` + 0-based `paneOrder`) for every terminal inside a single
 * sidebar `(machineKey, spaceId)` group.
 */
export function resolveSpaceTabMembership(
  terminals: readonly HerdrTerminal[],
  machineKey: string,
  spaceId: string,
  docs: Readonly<Record<string, HerdrAppDoc>>,
): Map<string, HerdrTabMembership> {
  const result = new Map<string, HerdrTabMembership>()
  const fallbackByTab = new Map<string, HerdrTerminal[]>()

  for (const terminal of terminals) {
    const docEntry = findHerdrDocEntry(terminal.address, terminal.machine, docs)
    if (docEntry) {
      const idx = docEntry.tab.terminals.indexOf(terminal.address)
      result.set(terminal.address, {
        tabKey: resolveDocTabKey(
          docEntry.docKey,
          docEntry.space.id,
          docEntry.tab.id,
        ),
        paneOrder: idx >= 0 ? idx : Number.MAX_SAFE_INTEGER,
      })
      continue
    }
    const tabLabel = terminal.labels[HERDR_TAB_LABEL]?.trim()
    if (!tabLabel) continue
    const list = fallbackByTab.get(tabLabel) ?? []
    list.push(terminal)
    fallbackByTab.set(tabLabel, list)
  }

  for (const [tabLabel, list] of fallbackByTab) {
    list.sort(compareByCreated)
    const tabKey = `label:${machineKey}:${spaceId}:${tabLabel}`
    list.forEach((terminal, idx) => {
      result.set(terminal.address, { tabKey, paneOrder: idx })
    })
  }

  return result
}

/** Indexes a single machine's `herdr-app` layout doc for space placement and tab order. */
export function indexHerdrDocSpaces(doc: HerdrAppDoc | undefined): {
  spaces: HerdrSpace[]
  terminalToSpace: Map<string, HerdrSpace>
  spaceById: Map<string, HerdrSpace>
  spaceOrder: Map<string, number>
  terminalOrder: Map<string, number>
} {
  const terminalToSpace = new Map<string, HerdrSpace>()
  const spaceById = new Map<string, HerdrSpace>()
  const spaceOrder = new Map<string, number>()
  const terminalOrder = new Map<string, number>()
  if (!doc) {
    return {
      spaces: [],
      terminalToSpace,
      spaceById,
      spaceOrder,
      terminalOrder,
    }
  }
  let termIdx = 0
  doc.spaces.forEach((space, spaceIdx) => {
    spaceById.set(space.id, space)
    spaceOrder.set(space.id, spaceIdx)
    for (const tab of space.tabs) {
      for (const addr of tab.terminals) {
        if (!terminalToSpace.has(addr)) terminalToSpace.set(addr, space)
        if (!terminalOrder.has(addr)) terminalOrder.set(addr, termIdx++)
      }
    }
  })
  return {
    spaces: doc.spaces,
    terminalToSpace,
    spaceById,
    spaceOrder,
    terminalOrder,
  }
}

/**
 * Groups same-tab AI agent panes inside a space into `(anchor -> siblings[2..N])`
 * while preserving top-level pin ordering for pinned non-first panes.
 */
export function buildTabSiblingMap(
  terminals: readonly HerdrTerminal[],
  tabMembership: ReadonlyMap<string, HerdrTabMembership> | undefined,
  isPinned: (terminal: HerdrTerminal) => boolean,
  compare: (a: HerdrTerminal, b: HerdrTerminal) => number,
): {
  tabSiblingsByAnchor: Map<string, HerdrTerminal[]>
  tabAnchorByAddr: Map<string, string>
} {
  const tabSiblingsByAnchor = new Map<string, HerdrTerminal[]>()
  const tabAnchorByAddr = new Map<string, string>()
  if (!tabMembership || tabMembership.size === 0) {
    return { tabSiblingsByAnchor, tabAnchorByAddr }
  }
  const byTabKey = new Map<string, HerdrTerminal[]>()
  for (const terminal of terminals) {
    const info = tabMembership.get(terminal.address)
    if (!info) continue
    const list = byTabKey.get(info.tabKey) ?? []
    list.push(terminal)
    byTabKey.set(info.tabKey, list)
  }
  for (const group of byTabKey.values()) {
    if (group.length < 2) continue
    group.sort((a, b) => {
      const aOrd = tabMembership.get(a.address)?.paneOrder ?? 0
      const bOrd = tabMembership.get(b.address)?.paneOrder ?? 0
      return aOrd !== bOrd ? aOrd - bOrd : compare(a, b)
    })
    const grouped = isPinned(group[0]!)
      ? group
      : group.filter((t) => !isPinned(t))
    if (grouped.length < 2) continue
    const anchor = grouped[0]!
    const siblings = grouped.slice(1)
    tabSiblingsByAnchor.set(anchor.address, siblings)
    for (const sibling of siblings) {
      tabAnchorByAddr.set(sibling.address, anchor.address)
    }
  }
  return { tabSiblingsByAnchor, tabAnchorByAddr }
}
