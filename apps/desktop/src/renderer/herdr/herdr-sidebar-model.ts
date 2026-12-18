/**
 * Pure grouping, sorting, status-tone, and badge helpers for the Herdr `Agents` sidebar,
 * `Home` unified inbox, and `⌘K` palette.
 * Strictly follows `herdr-app/docs/labels.md` (`herdr.seen` missing !== 0, `herdr.pinned`).
 */

import {
  HERDR_PINNED_LABEL,
  HERDR_SEEN_LABEL,
  HERDR_SPACE_LABEL,
  type HerdrMachine,
  type HerdrSnapshot,
  type HerdrSpace,
  type HerdrTerminal,
  normalizeHerdrEngine,
} from '../../shared/herdr.ts'
import { resolveHerdrLiveStatus } from '../ui/status-mark.tsx'
import {
  buildTabSiblingMap,
  type HerdrTabMembership,
  herdrTabPanesForTerminal,
  indexHerdrDocSpaces,
  resolveSpaceTabMembership,
} from './herdr-tab-panes.ts'
import {
  classifyHerdrTerminal,
  type HerdrTerminalKind,
  herdrProcessRuntimeTag,
  herdrTerminalTitle,
  pathBasename,
} from './view-helpers.ts'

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

export function herdrDisplayTitle(
  terminal: HerdrTerminal,
  snapshot?: Pick<HerdrSnapshot, 'docs' | 'sessionTitles'>,
): string {
  return herdrTerminalTitle(terminal, snapshot)
}

export function isHerdrShell(terminal: HerdrTerminal): boolean {
  return classifyHerdrTerminal(terminal) === 'shell'
}

export function herdrEngineTag(terminal: HerdrTerminal): string {
  const fromStatus = normalizeHerdrEngine(terminal.status?.app)
  if (fromStatus) return fromStatus
  const fromEngine = normalizeHerdrEngine(terminal.engine)
  if (fromEngine && fromEngine !== 'shell') return fromEngine
  const fromFg = normalizeHerdrEngine(terminal.foreground?.name)
  if (fromFg) return fromFg
  const fromArgv = normalizeHerdrEngine(terminal.argv[0])
  if (fromArgv) return fromArgv
  return fromEngine ?? 'shell'
}

export function isHerdrPinned(terminal: HerdrTerminal): boolean {
  const raw = terminal.labels[HERDR_PINNED_LABEL]
  if (raw === undefined) return false
  const trimmed = raw.trim().toLowerCase()
  return trimmed !== '' && trimmed !== '0' && trimmed !== 'false'
}

/**
 * Computes visual status tone per `herdr-app/docs/labels.md`:
 * `blocked`/`error` > `working` > (`herdr.seen` present && `turn > seen` ? `unread` : `idle`).
 * A missing `herdr.seen` label is NEVER treated as `0`.
 */
export function herdrTerminalTone(terminal: HerdrTerminal): HerdrAgentTone {
  const state = terminal.status?.state
  if (state === 'blocked' || state === 'error') return 'waiting'
  if (state === 'working') return 'running'
  const rawSeen = terminal.labels[HERDR_SEEN_LABEL]
  if (rawSeen !== undefined && rawSeen.trim() !== '') {
    const seen = Number(rawSeen)
    if (Number.isFinite(seen) && terminal.turn > seen) return 'unread'
  }
  return 'idle'
}

/**
 * Derives the Pack A right-side status mark for a sidebar AI agent row,
 * staying synchronized with `HerdrLiveStatusRow` via `resolveHerdrLiveStatus`
 * and returning `null` for calm `idle` or already-seen `done` sessions.
 */
export function herdrSidebarStatusMark(
  terminal: HerdrTerminal,
): HerdrSidebarStatusMark | null {
  const status = terminal.status
  if (status?.state === 'blocked' || status?.state === 'error') return 'blocked'
  if (status?.state === 'working') {
    return resolveHerdrLiveStatus(
      status,
      Object.keys(terminal.records).length,
      '',
    ).state
  }
  return herdrTerminalTone(terminal) === 'unread' ? 'done' : null
}

/** Returns live terminals needing immediate human attention (`blocked` or `error`). */
export function herdrNeedsYou(snapshot: HerdrSnapshot): HerdrTerminal[] {
  if (snapshot.connection !== 'connected') return []
  return snapshot.terminals
    .filter(
      (terminal) =>
        terminal.state === 'live' &&
        (terminal.status?.state === 'blocked' ||
          terminal.status?.state === 'error'),
    )
    .sort((a, b) => {
      const timeDiff =
        (b.status_ms ?? b.created_ms) - (a.status_ms ?? a.created_ms)
      return timeDiff !== 0 ? timeDiff : a.address.localeCompare(b.address)
    })
}

/** Returns live AI agents suitable for Home's unified active & recent feed (excluding blocked/error, processes, and shells). */
export function herdrActiveAgents(snapshot: HerdrSnapshot): HerdrTerminal[] {
  if (snapshot.connection !== 'connected') return []
  const rank = (tone: HerdrAgentTone) =>
    tone === 'running' ? 0 : tone === 'unread' ? 1 : 2
  return snapshot.terminals
    .filter(
      (terminal) =>
        terminal.state === 'live' &&
        classifyHerdrTerminal(terminal) === 'agent' &&
        terminal.status?.state !== 'blocked' &&
        terminal.status?.state !== 'error',
    )
    .sort((a, b) => {
      const toneDiff = rank(herdrTerminalTone(a)) - rank(herdrTerminalTone(b))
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

function whereSpaceSegment(terminal: HerdrTerminal): string {
  const where = terminal.labels.where?.trim()
  if (!where) return ''
  const slash = where.indexOf('/')
  return (slash >= 0 ? where.slice(0, slash) : where).trim()
}

function normalizeFolderKey(folder: string | null | undefined): string {
  if (!folder) return ''
  const trimmed = folder.trim().replaceAll('\\', '/')
  if (!trimmed) return ''
  return trimmed.length > 1 ? trimmed.replace(/\/+$/, '') : trimmed
}

function terminalCwdKey(terminal: HerdrTerminal): string {
  return normalizeFolderKey(terminal.foreground?.cwd || terminal.cwd)
}

/**
 * Computes a space's effective root folder from the common path prefix of its terminals'
 * cwds, falling back to `docSpace.folder`. Guards against collapsing unrelated cwds to `/`.
 */
function computeEffectiveSpaceFolder(
  docSpace: HerdrSpace | undefined,
  terminals: readonly HerdrTerminal[],
): string | null {
  const docFolder = normalizeFolderKey(docSpace?.folder)
  const cwds = terminals.map(terminalCwdKey).filter((c) => c && c !== '/')
  if (cwds.length > 0) {
    // Keep docSpace.folder when at least one live terminal actually sits inside it
    // (prevents a stray shell tab in $HOME from widening a valid project space).
    if (
      docFolder &&
      docFolder !== '/' &&
      cwds.some((cwd) => isSameOrSubpath(cwd, docFolder))
    ) {
      return docFolder
    }
    const splitList = cwds.map((c) => c.split('/').filter(Boolean))
    const isAbs = cwds.every((c) => c.startsWith('/'))
    const minLen = Math.min(...splitList.map((parts) => parts.length))
    const common: string[] = []
    for (let i = 0; i < minLen; i++) {
      const seg = splitList[0]![i]!
      if (splitList.every((parts) => parts[i] === seg)) {
        common.push(seg)
      } else {
        break
      }
    }
    // Accept common prefix when it keeps >=2 segments, or matches the full depth of shallow paths (e.g. /repo).
    if (
      common.length >= 2 ||
      (common.length >= 1 && common.length === minLen)
    ) {
      return isAbs ? `/${common.join('/')}` : common.join('/')
    }
    if (docFolder && docFolder !== '/') return docFolder
    return cwds.reduce((best, cur) => (cur.length < best.length ? cur : best))
  }
  return docFolder || null
}

function isSameOrSubpath(cwd: string, root: string): boolean {
  if (!cwd || !root || root === '/') return false
  return cwd === root || cwd.startsWith(`${root}/`)
}

function resolveSpaceName(
  docSpace: HerdrSpace | undefined,
  terminals: readonly HerdrTerminal[],
  effectiveFolder: string | null,
  fallbackId: string,
): string {
  const explicit = docSpace?.name.trim()
  if (explicit) return explicit
  for (const terminal of terminals) {
    const seg = whereSpaceSegment(terminal)
    if (seg) return seg
  }
  if (effectiveFolder) {
    const base = pathBasename(effectiveFolder).trim()
    if (base) return base
  }
  for (const terminal of terminals) {
    const base = pathBasename(terminal.foreground?.cwd || terminal.cwd).trim()
    if (base) return base
  }
  if (docSpace?.folder) {
    const base = pathBasename(docSpace.folder).trim()
    if (base) return base
  }
  return fallbackId || 'Workspace'
}

function makeSidebarItem(
  terminal: HerdrTerminal,
  depth: 0 | 1,
  snapshot: HerdrSnapshot,
  paneDepth: 0 | 1 = 0,
  tabKey?: string,
): HerdrSidebarItem {
  const kind = classifyHerdrTerminal(terminal)
  const title = herdrDisplayTitle(terminal, snapshot)
  const engineTag =
    kind === 'process'
      ? herdrProcessRuntimeTag(terminal, title)
      : herdrEngineTag(terminal)
  return {
    terminal,
    kind,
    title,
    engineTag,
    tone: herdrTerminalTone(terminal),
    statusMark: herdrSidebarStatusMark(terminal),
    pinned: isHerdrPinned(terminal),
    depth,
    ...(tabKey ? { tabKey } : {}),
    paneDepth,
  }
}

function compareTerminals(
  a: HerdrTerminal,
  b: HerdrTerminal,
  docOrder?: ReadonlyMap<string, number>,
): number {
  const pinDiff = Number(isHerdrPinned(b)) - Number(isHerdrPinned(a))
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

/**
 * Orders AI agent items within a single group: pinned first, then optional doc tab order,
 * then recent activity, nesting same-tab sibling panes `2..N` (`paneDepth: 1`) directly
 * beneath Pane 1 and same-group `parent` children 1 level beneath their parent.
 */
function orderAgentItems(
  terminals: readonly HerdrTerminal[],
  snapshot: HerdrSnapshot,
  docOrder?: ReadonlyMap<string, number>,
  tabMembership?: ReadonlyMap<string, HerdrTabMembership>,
): HerdrSidebarItem[] {
  const byAddr = new Map(terminals.map((t) => [t.address, t]))
  const childrenByParent = new Map<string, HerdrTerminal[]>()
  const roots: HerdrTerminal[] = []

  const compare = (a: HerdrTerminal, b: HerdrTerminal) =>
    compareTerminals(a, b, docOrder)

  const { tabSiblingsByAnchor, tabAnchorByAddr } = buildTabSiblingMap(
    terminals,
    tabMembership,
    isHerdrPinned,
    compare,
  )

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
  const out: HerdrSidebarItem[] = []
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

/** Orders non-AI terminals within a space: running processes (`kind === 'process'`) first, then shells. */
function orderNonAgentItems(
  terminals: readonly HerdrTerminal[],
  snapshot: HerdrSnapshot,
  docOrder?: ReadonlyMap<string, number>,
  tabMembership?: ReadonlyMap<string, HerdrTabMembership>,
): HerdrSidebarItem[] {
  const kindRank = (t: HerdrTerminal) =>
    classifyHerdrTerminal(t) === 'process' ? 0 : 1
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

/**
 * Builds the project-unified Machine -> Space/Project sidebar tree from a snapshot.
 * Every live terminal (agent, process, shell) with a space, parent space, or cwd belongs
 * to its project space; only terminals with neither space nor cwd land in `other`.
 */
export function buildHerdrSidebarModel(
  snapshot: HerdrSnapshot,
): HerdrSidebarModel {
  if (snapshot.connection !== 'connected') {
    return { machines: [], other: [], totalLive: 0 }
  }

  const live = snapshot.terminals.filter((t) => t.state === 'live')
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
  const machines: HerdrSidebarMachineGroup[] = []

  for (const machineKey of machineKeys) {
    const groupTerminals = byMachine.get(machineKey) ?? []
    const docIndex = indexHerdrDocSpaces(snapshot.docs[machineKey])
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

    // Pass 1: Anchor terminals with explicit `herdr.space` label or `herdr-app` doc membership.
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

    // Compute candidate space roots for Pass 2 cwd matching (Pass-1 effective folders + unused doc spaces).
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
      const root = normalizeFolderKey(docSpace.folder)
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
        if (!best || candidate.root.length > best.root.length) {
          best = candidate
        } else if (candidate.root.length === best.root.length) {
          if (candidate.hasLive !== best.hasLive) {
            if (candidate.hasLive) best = candidate
            continue
          }
          const aOrd =
            docIndex.spaceOrder.get(candidate.spaceId) ??
            Number.MAX_SAFE_INTEGER
          const bOrd =
            docIndex.spaceOrder.get(best.spaceId) ?? Number.MAX_SAFE_INTEGER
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

    // Pass 2a: Place terminals whose ancestor is already placed in a Pass-1 space.
    const placeByAncestor = (list: HerdrTerminal[]): HerdrTerminal[] => {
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

    // Pass 2b: Match remaining terminals by strict cwd containment into deepest matching space.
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

    // Pass 2c: Re-check parent chains now that Pass 2b placed parents into spaces.
    let remaining = placeByAncestor(afterCwdMatch)

    // Pass 2d: Create folder spaces for remaining root terminals with non-empty cwd, then pull in their children.
    const remainingSet = new Set(remaining.map((t) => t.address))
    const nextRemaining: HerdrTerminal[] = []
    for (const terminal of remaining) {
      const hasUnplacedParent = Boolean(
        terminal.parent &&
          terminal.parent !== terminal.address &&
          remainingSet.has(terminal.parent),
      )
      const cwdKey = terminalCwdKey(terminal)
      if (!hasUnplacedParent && cwdKey) {
        place(terminal, `folder:${cwdKey}`)
      } else {
        nextRemaining.push(terminal)
      }
    }
    remaining = placeByAncestor(nextRemaining)

    // Pass 2e: Any remaining terminal with non-empty cwd gets its folder space; truly spaceless/cwd-less go to `other`.
    for (const terminal of remaining) {
      const cwdKey = terminalCwdKey(terminal)
      if (cwdKey) {
        place(terminal, `folder:${cwdKey}`)
      } else {
        otherTerminals.push(terminal)
      }
    }

    const machine = machineKey === '' ? null : machineKey
    const builtSpaces: HerdrSidebarSpaceGroup[] = []
    for (const [spaceId, entry] of bySpaceId) {
      const agents: HerdrTerminal[] = []
      const nonAgents: HerdrTerminal[] = []
      for (const terminal of entry.terminals) {
        if (classifyHerdrTerminal(terminal) === 'agent') {
          agents.push(terminal)
        } else {
          nonAgents.push(terminal)
        }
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
      const realSpaceId = spaceId.startsWith('folder:') ? undefined : spaceId
      builtSpaces.push({
        key: `${machineKey}::${spaceId}`,
        spaceId,
        ...(realSpaceId ? { realSpaceId } : {}),
        name: resolveSpaceName(
          entry.docSpace,
          entry.terminals,
          effectiveFolder,
          spaceId,
        ),
        folder: effectiveFolder,
        machine,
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

    builtSpaces.sort((a, b) => {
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

    if (builtSpaces.length > 0) {
      const meta = machine ? machineMeta.get(machine) : undefined
      machines.push({
        machine,
        isLocal: machine === null,
        state: machine === null ? 'connected' : (meta?.state ?? 'unknown'),
        host: meta?.host ?? meta?.target ?? null,
        spaces: builtSpaces,
      })
    }
  }

  return {
    machines,
    other: orderAgentItems(otherTerminals, snapshot),
    totalLive: live.length,
  }
}
