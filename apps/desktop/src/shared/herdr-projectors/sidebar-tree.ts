/**
 * Host-canonical Herdr sidebar tree projector (`Machine -> Space -> Agent/Process/Shell`),
 * space/doc/tab grouping, same-tab multi-pane resolution, and scalar sort keys (`activityMs`,
 * `attentionRank`) shared by Host, Desktop Renderer, and VelaMobile.
 */

import {
  findHerdrDocEntry,
  HERDR_SPACE_LABEL,
  HERDR_TAB_LABEL,
  type HerdrAppDoc,
  type HerdrSnapshot,
  type HerdrSpace,
  type HerdrTerminal,
} from '../herdr.ts'
import type {
  HerdrSidebarTabPane,
  HerdrSidebarTree,
  HerdrSidebarTreeItem,
  HerdrSidebarTreeMachineGroup,
  HerdrSidebarTreeSpace,
} from '../herdr-canonical.ts'
import { isSameOrSubpath, normalizeHerdrFolder } from '../herdr-space.ts'
import {
  ATTENTION_RANK_BY_TONE,
  classifyTerminalKind,
  computeEffectiveSpaceFolder,
  displayTitleOf,
  engineTagOf,
  isPinnedOf,
  processRuntimeTag,
  resolveSpaceName,
  type SidebarSnapshotProjection,
  statusMarkOf,
  terminalActivityMsOf,
  terminalCwdKey,
  terminalProjectionContext,
  toneOf,
} from './terminal-classify.ts'

type DocIndex = {
  spaces: HerdrSpace[]
  terminalToSpace: Map<string, HerdrSpace>
  spaceById: Map<string, HerdrSpace>
  spaceOrder: Map<string, number>
  terminalOrder: Map<string, number>
}

function indexDocSpaces(doc: HerdrAppDoc | undefined): DocIndex {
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

type TabMembership = { tabKey: string; paneOrder: number }

function compareByCreated(a: HerdrTerminal, b: HerdrTerminal): number {
  const diff = a.created_ms - b.created_ms
  return diff !== 0 ? diff : a.address.localeCompare(b.address)
}

function resolveSpaceTabMembership(
  terminals: readonly HerdrTerminal[],
  machineKey: string,
  spaceId: string,
  docs: Readonly<Record<string, HerdrAppDoc>>,
): Map<string, TabMembership> {
  const result = new Map<string, TabMembership>()
  const fallbackByTab = new Map<string, HerdrTerminal[]>()
  for (const terminal of terminals) {
    const docEntry = findHerdrDocEntry(terminal.address, terminal.machine, docs)
    if (docEntry) {
      const idx = docEntry.tab.terminals.indexOf(terminal.address)
      result.set(terminal.address, {
        tabKey: `doc:${docEntry.docKey}:${docEntry.space.id}:${docEntry.tab.id}`,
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

function compareTerminals(
  a: HerdrTerminal,
  b: HerdrTerminal,
  docOrder?: ReadonlyMap<string, number>,
): number {
  const pinDiff = Number(isPinnedOf(b)) - Number(isPinnedOf(a))
  if (pinDiff !== 0) return pinDiff
  if (docOrder) {
    const aOrd = docOrder.get(a.address)
    const bOrd = docOrder.get(b.address)
    if (aOrd !== undefined && bOrd !== undefined && aOrd !== bOrd) {
      return aOrd - bOrd
    }
    if (aOrd !== undefined && bOrd === undefined) return -1
    if (aOrd === undefined && bOrd !== undefined) return 1
  }
  const timeDiff = (b.status_ms ?? b.created_ms) - (a.status_ms ?? a.created_ms)
  return timeDiff !== 0 ? timeDiff : a.address.localeCompare(b.address)
}

function kindOf(terminal: HerdrTerminal, snapshot: SidebarSnapshotProjection) {
  return classifyTerminalKind(
    terminal,
    snapshot.sleeping?.[terminal.address],
    snapshot.disconnected?.[terminal.address],
  )
}

function makeSidebarItem(
  terminal: HerdrTerminal,
  depth: 0 | 1,
  snapshot: SidebarSnapshotProjection,
  paneDepth: 0 | 1 = 0,
  tabKey?: string,
): HerdrSidebarTreeItem<HerdrTerminal> {
  const sleep = snapshot.sleeping?.[terminal.address]
  const disc = snapshot.disconnected?.[terminal.address]
  const kind = classifyTerminalKind(terminal, sleep, disc)
  const title = displayTitleOf(terminal, snapshot)
  const engineTag =
    kind === 'process'
      ? processRuntimeTag(terminal, title)
      : engineTagOf(terminal, sleep, disc)
  const ctx = terminalProjectionContext(terminal, snapshot)
  const tone = toneOf(terminal, ctx)
  return {
    terminal,
    kind,
    title,
    engineTag,
    tone,
    statusMark: statusMarkOf(terminal, ctx),
    pinned: isPinnedOf(terminal),
    depth,
    ...(tabKey ? { tabKey } : {}),
    paneDepth,
    activityMs: terminalActivityMsOf(terminal),
    attentionRank: ATTENTION_RANK_BY_TONE[tone],
  }
}

function orderAgentItems(
  terminals: readonly HerdrTerminal[],
  snapshot: SidebarSnapshotProjection,
  docOrder?: ReadonlyMap<string, number>,
  tabMembership?: ReadonlyMap<string, TabMembership>,
): HerdrSidebarTreeItem<HerdrTerminal>[] {
  const byAddr = new Map(terminals.map((t) => [t.address, t]))
  const childrenByParent = new Map<string, HerdrTerminal[]>()
  const roots: HerdrTerminal[] = []
  const compare = (a: HerdrTerminal, b: HerdrTerminal) =>
    compareTerminals(a, b, docOrder)

  const tabSiblingsByAnchor = new Map<string, HerdrTerminal[]>()
  const tabAnchorByAddr = new Map<string, string>()
  if (tabMembership && tabMembership.size > 0) {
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
      const grouped = isPinnedOf(group[0]!)
        ? group
        : group.filter((t) => !isPinnedOf(t))
      if (grouped.length < 2) continue
      const anchor = grouped[0]!
      const siblings = grouped.slice(1)
      tabSiblingsByAnchor.set(anchor.address, siblings)
      for (const sibling of siblings) {
        tabAnchorByAddr.set(sibling.address, anchor.address)
      }
    }
  }

  for (const terminal of terminals) {
    if (tabAnchorByAddr.has(terminal.address)) continue
    const parentAddr = terminal.parent
    if (
      parentAddr &&
      parentAddr !== terminal.address &&
      byAddr.has(parentAddr)
    ) {
      let cyclic = false
      let cursor: string | null = parentAddr
      const visited = new Set<string>([terminal.address])
      while (cursor && byAddr.has(cursor)) {
        if (visited.has(cursor)) {
          cyclic = true
          break
        }
        visited.add(cursor)
        cursor =
          tabAnchorByAddr.get(cursor) ?? byAddr.get(cursor)?.parent ?? null
      }
      if (!cyclic) {
        const list = childrenByParent.get(parentAddr) ?? []
        list.push(terminal)
        childrenByParent.set(parentAddr, list)
        continue
      }
    }
    roots.push(terminal)
  }

  roots.sort(compare)
  const out: HerdrSidebarTreeItem<HerdrTerminal>[] = []
  const emitted = new Set<string>()
  const tabKeyOf = (addr: string) => tabMembership?.get(addr)?.tabKey

  const appendNested = (anchorAddr: string) => {
    const siblings = tabSiblingsByAnchor.get(anchorAddr)
    if (siblings?.length) {
      for (const sibling of siblings) {
        if (emitted.has(sibling.address)) continue
        emitted.add(sibling.address)
        out.push(
          makeSidebarItem(sibling, 1, snapshot, 1, tabKeyOf(sibling.address)),
        )
        appendNested(sibling.address)
      }
    }
    const children = childrenByParent.get(anchorAddr)
    if (!children?.length) return
    children.sort(compare)
    for (const child of children) {
      if (emitted.has(child.address)) continue
      emitted.add(child.address)
      out.push(makeSidebarItem(child, 1, snapshot, 0, tabKeyOf(child.address)))
      appendNested(child.address)
    }
  }

  for (const root of roots) {
    if (emitted.has(root.address)) continue
    emitted.add(root.address)
    out.push(makeSidebarItem(root, 0, snapshot, 0, tabKeyOf(root.address)))
    appendNested(root.address)
  }

  return out
}

function orderNonAgentItems(
  terminals: readonly HerdrTerminal[],
  snapshot: SidebarSnapshotProjection,
  docOrder?: ReadonlyMap<string, number>,
  tabMembership?: ReadonlyMap<string, TabMembership>,
): HerdrSidebarTreeItem<HerdrTerminal>[] {
  const kindRank = (t: HerdrTerminal) =>
    classifyTerminalKind(t) === 'process' ? 0 : 1
  return [...terminals]
    .sort((a, b) => {
      const kd = kindRank(a) - kindRank(b)
      return kd !== 0 ? kd : compareTerminals(a, b, docOrder)
    })
    .map((terminal) =>
      makeSidebarItem(
        terminal,
        0,
        snapshot,
        0,
        tabMembership?.get(terminal.address)?.tabKey,
      ),
    )
}

function resolvePlacedAncestorSpace(
  terminal: HerdrTerminal,
  byAddr: ReadonlyMap<string, HerdrTerminal>,
  placedSpaceByAddr: ReadonlyMap<string, string>,
): string | undefined {
  let cursor = terminal.parent
  const seen = new Set<string>([terminal.address])
  while (cursor && !seen.has(cursor)) {
    const placed = placedSpaceByAddr.get(cursor)
    if (placed) return placed
    seen.add(cursor)
    cursor = byAddr.get(cursor)?.parent ?? null
  }
  return undefined
}

function labelSpaceDiscriminator(terminal: HerdrTerminal): string {
  const explicit = terminal.labels[HERDR_SPACE_LABEL]?.trim()
  if (explicit) return `space:${explicit}`
  const cwd = normalizeHerdrFolder(terminal.foreground?.cwd || terminal.cwd)
  return cwd ? `cwd:${cwd}` : ''
}

function computeTabPanesByAddress(
  live: readonly HerdrTerminal[],
  snapshot: SidebarSnapshotProjection,
): Record<string, HerdrSidebarTabPane[]> {
  const liveByAddr = new Map<string, HerdrTerminal>()
  for (const item of live) liveByAddr.set(item.address, item)

  const out: Record<string, HerdrSidebarTabPane[]> = {}
  const visitedTabs = new Set<string>()

  for (const terminal of live) {
    if (out[terminal.address]) continue
    const docEntry = findHerdrDocEntry(
      terminal.address,
      terminal.machine,
      snapshot.docs,
    )
    const orderedLive: HerdrTerminal[] = []
    if (docEntry) {
      const tabKey = `doc:${docEntry.docKey}:${docEntry.space.id}:${docEntry.tab.id}`
      if (visitedTabs.has(tabKey)) continue
      visitedTabs.add(tabKey)
      const seen = new Set<string>()
      for (const addr of docEntry.tab.terminals) {
        if (seen.has(addr)) continue
        seen.add(addr)
        const pane = liveByAddr.get(addr)
        if (pane) orderedLive.push(pane)
      }
    } else {
      const tabLabel = terminal.labels[HERDR_TAB_LABEL]?.trim()
      if (!tabLabel) continue
      const machineKey = terminal.machine ?? ''
      const spaceDisc = labelSpaceDiscriminator(terminal)
      if (!spaceDisc) continue
      const tabKey = `label:${machineKey}:${spaceDisc}:${tabLabel}`
      if (visitedTabs.has(tabKey)) continue
      visitedTabs.add(tabKey)
      const siblings: HerdrTerminal[] = []
      for (const candidate of live) {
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
      orderedLive.push(...siblings)
    }

    if (orderedLive.length <= 1) continue
    const panes: HerdrSidebarTabPane[] = orderedLive.map((pane, idx) => ({
      address: pane.address,
      index: idx + 1,
      title: displayTitleOf(pane, snapshot),
      kind: kindOf(pane, snapshot),
    }))
    for (const pane of orderedLive) {
      out[pane.address] = panes
    }
  }

  return out
}

export function buildHerdrSidebarTree(
  snapshot: Omit<HerdrSnapshot, 'sidebarTree'>,
): HerdrSidebarTree<HerdrTerminal> {
  if (snapshot.connection !== 'connected') {
    return {
      machines: [],
      other: [],
      totalLive: 0,
      attentionAddresses: [],
      tabPanesByAddress: {},
    }
  }

  const live = snapshot.terminals.filter(
    (t) => t.state === 'live' || Boolean(snapshot.sleeping?.[t.address]),
  )
  const byMachine = new Map<string, HerdrTerminal[]>()
  for (const terminal of live) {
    const machineKey = terminal.machine ?? ''
    const bucket = byMachine.get(machineKey) ?? []
    bucket.push(terminal)
    byMachine.set(machineKey, bucket)
  }

  const machineMeta = new Map(snapshot.machines.map((m) => [m.name, m]))
  const machineRank = new Map(snapshot.machines.map((m, idx) => [m.name, idx]))
  const machineKeys = [...byMachine.keys()].sort((a, b) => {
    if (a === '' && b !== '') return -1
    if (a !== '' && b === '') return 1
    const aRank = machineRank.get(a)
    const bRank = machineRank.get(b)
    if (aRank !== undefined && bRank !== undefined && aRank !== bRank) {
      return aRank - bRank
    }
    if (aRank !== undefined && bRank === undefined) return -1
    if (aRank === undefined && bRank !== undefined) return 1
    return a.localeCompare(b)
  })

  const otherTerminals: HerdrTerminal[] = []
  const machines: HerdrSidebarTreeMachineGroup<HerdrTerminal>[] = []

  for (const machineKey of machineKeys) {
    const groupTerminals = byMachine.get(machineKey) ?? []
    const docIndex = indexDocSpaces(snapshot.docs[machineKey])
    const byAddr = new Map(groupTerminals.map((t) => [t.address, t]))
    const bySpaceId = new Map<
      string,
      { docSpace?: HerdrSpace; terminals: HerdrTerminal[] }
    >()
    const placedSpaceByAddr = new Map<string, string>()

    const place = (
      terminal: HerdrTerminal,
      spaceId: string,
      docSpace?: HerdrSpace,
    ) => {
      const entry = bySpaceId.get(spaceId) ?? {
        docSpace: docSpace ?? docIndex.spaceById.get(spaceId),
        terminals: [],
      }
      entry.terminals.push(terminal)
      bySpaceId.set(spaceId, entry)
      placedSpaceByAddr.set(terminal.address, spaceId)
    }

    let unplaced: HerdrTerminal[] = []
    for (const terminal of groupTerminals) {
      const docSpace = docIndex.terminalToSpace.get(terminal.address)
      const labelSpace = terminal.labels[HERDR_SPACE_LABEL]?.trim()
      if (docSpace || labelSpace) {
        const resolvedDoc =
          docSpace ??
          (labelSpace ? docIndex.spaceById.get(labelSpace) : undefined)
        const spaceId = resolvedDoc?.id || labelSpace!
        place(terminal, spaceId, resolvedDoc)
      } else {
        unplaced.push(terminal)
      }
    }

    const spaceRoots: Array<{
      spaceId: string
      docSpace?: HerdrSpace
      root: string
      hasLive: boolean
    }> = []
    for (const [spaceId, entry] of bySpaceId) {
      const effective = computeEffectiveSpaceFolder(
        entry.docSpace,
        entry.terminals,
      )
      if (effective && effective !== '/') {
        spaceRoots.push({
          spaceId,
          docSpace: entry.docSpace,
          root: effective,
          hasLive: true,
        })
      }
    }
    for (const docSpace of docIndex.spaces) {
      if (bySpaceId.has(docSpace.id)) continue
      const root = normalizeHerdrFolder(docSpace.folder)
      if (root && root !== '/') {
        spaceRoots.push({
          spaceId: docSpace.id,
          docSpace,
          root,
          hasLive: false,
        })
      }
    }

    const matchDeepestSpace = (cwdKey: string) => {
      let best: (typeof spaceRoots)[number] | undefined
      for (const candidate of spaceRoots) {
        if (!isSameOrSubpath(cwdKey, candidate.root)) continue
        if (!best) {
          best = candidate
          continue
        }
        if (candidate.root.length > best.root.length) {
          best = candidate
        } else if (candidate.root.length === best.root.length) {
          if (candidate.hasLive !== best.hasLive) {
            if (candidate.hasLive) best = candidate
            continue
          }
          const aOrd = docIndex.spaceOrder.get(candidate.spaceId) ?? Infinity
          const bOrd = docIndex.spaceOrder.get(best.spaceId) ?? Infinity
          if (
            aOrd < bOrd ||
            (aOrd === bOrd && candidate.spaceId < best.spaceId)
          ) {
            best = candidate
          }
        }
      }
      return best
    }

    const placeByAncestor = (list: readonly HerdrTerminal[]) => {
      const remaining: HerdrTerminal[] = []
      for (const terminal of list) {
        const ancestorSpace = resolvePlacedAncestorSpace(
          terminal,
          byAddr,
          placedSpaceByAddr,
        )
        if (ancestorSpace) {
          place(terminal, ancestorSpace)
        } else {
          remaining.push(terminal)
        }
      }
      return remaining
    }

    unplaced = placeByAncestor(unplaced)

    const afterCwdMatch: HerdrTerminal[] = []
    for (const terminal of unplaced) {
      const cwdKey = terminalCwdKey(terminal)
      const matched = cwdKey ? matchDeepestSpace(cwdKey) : undefined
      if (matched) {
        place(terminal, matched.spaceId, matched.docSpace)
      } else {
        afterCwdMatch.push(terminal)
      }
    }

    let remaining = placeByAncestor(afterCwdMatch)

    const remainingSet = new Set(remaining.map((t) => t.address))
    const nextRemaining: HerdrTerminal[] = []
    for (const terminal of remaining) {
      const hasUnplacedParent =
        terminal.parent !== null &&
        terminal.parent !== terminal.address &&
        remainingSet.has(terminal.parent)
      const cwdKey = terminalCwdKey(terminal)
      if (!hasUnplacedParent && cwdKey) {
        place(terminal, `folder:${cwdKey}`)
      } else {
        nextRemaining.push(terminal)
      }
    }
    remaining = placeByAncestor(nextRemaining)

    for (const terminal of remaining) {
      const cwdKey = terminalCwdKey(terminal)
      if (cwdKey) {
        place(terminal, `folder:${cwdKey}`)
      } else {
        otherTerminals.push(terminal)
      }
    }

    const spaces: HerdrSidebarTreeSpace<HerdrTerminal>[] = []
    for (const [spaceId, entry] of bySpaceId) {
      const agents: HerdrTerminal[] = []
      const nonAgents: HerdrTerminal[] = []
      for (const terminal of entry.terminals) {
        ;(kindOf(terminal, snapshot) === 'agent' ? agents : nonAgents).push(
          terminal,
        )
      }
      const effectiveFolder = computeEffectiveSpaceFolder(
        entry.docSpace,
        entry.terminals,
      )
      const tabMembership = resolveSpaceTabMembership(
        entry.terminals,
        machineKey,
        spaceId,
        snapshot.docs,
      )
      spaces.push({
        key: `${machineKey}::${spaceId}`,
        spaceId,
        realSpaceId: spaceId.startsWith('folder:') ? null : spaceId,
        name: resolveSpaceName(
          entry.docSpace,
          entry.terminals,
          effectiveFolder,
          spaceId,
        ),
        folder: effectiveFolder,
        machine: machineKey || null,
        inHerdrDoc: Boolean(entry.docSpace),
        items: orderAgentItems(
          agents,
          snapshot,
          docIndex.terminalOrder,
          tabMembership,
        ),
        terminals: orderNonAgentItems(
          nonAgents,
          snapshot,
          docIndex.terminalOrder,
          tabMembership,
        ),
      })
    }

    spaces.sort((a, b) => {
      const aHasAgents = a.items.length > 0 ? 0 : 1
      const bHasAgents = b.items.length > 0 ? 0 : 1
      if (aHasAgents !== bHasAgents) return aHasAgents - bHasAgents
      const aOrd = docIndex.spaceOrder.get(a.spaceId)
      const bOrd = docIndex.spaceOrder.get(b.spaceId)
      if (aOrd !== undefined && bOrd !== undefined && aOrd !== bOrd) {
        return aOrd - bOrd
      }
      if (aOrd !== undefined && bOrd === undefined) return -1
      if (aOrd === undefined && bOrd !== undefined) return 1
      const nameDiff = a.name.localeCompare(b.name)
      return nameDiff !== 0 ? nameDiff : a.spaceId.localeCompare(b.spaceId)
    })

    if (spaces.length > 0) {
      const meta = machineKey ? machineMeta.get(machineKey) : undefined
      const host = meta?.host ?? meta?.target ?? null
      machines.push({
        machine: machineKey || null,
        isLocal: machineKey === '',
        state: machineKey === '' ? 'connected' : (meta?.state ?? 'unknown'),
        ...(host ? { host } : {}),
        spaces,
      })
    }
  }

  const otherAgents: HerdrTerminal[] = []
  const otherNonAgents: HerdrTerminal[] = []
  for (const t of otherTerminals) {
    ;(kindOf(t, snapshot) === 'agent' ? otherAgents : otherNonAgents).push(t)
  }
  const other = [
    ...orderAgentItems(otherAgents, snapshot),
    ...orderNonAgentItems(otherNonAgents, snapshot),
  ]

  const rankAttention = (t: HerdrTerminal) =>
    toneOf(t, terminalProjectionContext(t, snapshot)) === 'waiting' ? 0 : 1
  const attentionAddresses = live
    .filter((t) => {
      const tone = toneOf(t, terminalProjectionContext(t, snapshot))
      return (
        tone === 'waiting' ||
        (tone === 'unread' && kindOf(t, snapshot) === 'agent')
      )
    })
    .sort(
      (a, b) =>
        rankAttention(a) - rankAttention(b) ||
        (b.status_ms ?? b.created_ms) - (a.status_ms ?? a.created_ms) ||
        a.address.localeCompare(b.address),
    )
    .map((terminal) => terminal.address)

  return {
    machines,
    other,
    totalLive: live.length,
    attentionAddresses,
    tabPanesByAddress: computeTabPanesByAddress(live, snapshot),
  }
}
