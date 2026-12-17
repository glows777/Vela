/**
 * Pure grouping, sorting, status-tone, and badge helpers for the Herdr `Agents` sidebar,
 * `Home` unified inbox, and `⌘K` palette.
 * Strictly follows `herdr-app/docs/labels.md` (`herdr.seen` missing !== 0, `herdr.pinned`).
 */

import {
  HERDR_GUI_LAUNCH_LABEL,
  HERDR_PINNED_LABEL,
  HERDR_SEEN_LABEL,
  type HerdrAppDoc,
  type HerdrMachine,
  type HerdrSnapshot,
  type HerdrSpace,
  type HerdrTerminal,
  normalizeHerdrEngine,
} from '../../shared/herdr.ts'
import {
  herdrTerminalTitle,
  isPureShellTerminal,
  pathBasename,
} from './view-helpers.ts'

export type HerdrAgentTone = 'waiting' | 'running' | 'unread' | 'idle'

export type HerdrSidebarItem = {
  terminal: HerdrTerminal
  title: string
  engineTag: string
  tone: HerdrAgentTone
  pinned: boolean
  depth: 0 | 1
}

type HerdrSidebarSpaceGroup = {
  key: string
  spaceId: string
  name: string
  folder: string | null
  machine: string | null
  items: HerdrSidebarItem[]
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
  background: HerdrSidebarItem[]
  shells: HerdrSidebarItem[]
  totalLive: number
}

const HERDR_SPACE_LABEL = 'herdr.space'

export function herdrDisplayTitle(terminal: HerdrTerminal): string {
  return herdrTerminalTitle(terminal)
}

export function isHerdrShell(terminal: HerdrTerminal): boolean {
  const engine = normalizeHerdrEngine(terminal.engine)
  if (engine === 'shell') return true
  return isPureShellTerminal(terminal)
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

/** Returns non-shell live agents suitable for Home's unified active & recent feed (excluding blocked/error already shown in Needs you). */
export function herdrActiveAgents(snapshot: HerdrSnapshot): HerdrTerminal[] {
  if (snapshot.connection !== 'connected') return []
  const rank = (tone: HerdrAgentTone) =>
    tone === 'running' ? 0 : tone === 'unread' ? 1 : 2
  return snapshot.terminals
    .filter(
      (terminal) =>
        terminal.state === 'live' &&
        !isHerdrShell(terminal) &&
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

function resolveSpaceName(
  docSpace: HerdrSpace | undefined,
  terminals: readonly HerdrTerminal[],
  fallbackId: string,
): string {
  const explicit = docSpace?.name.trim()
  if (explicit) return explicit
  for (const terminal of terminals) {
    const seg = whereSpaceSegment(terminal)
    if (seg) return seg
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

function resolveSpaceFolder(
  docSpace: HerdrSpace | undefined,
  terminals: readonly HerdrTerminal[],
): string | null {
  for (const terminal of terminals) {
    const cwd = (terminal.foreground?.cwd || terminal.cwd).trim()
    if (cwd) return cwd
  }
  return docSpace?.folder ?? null
}

function makeSidebarItem(
  terminal: HerdrTerminal,
  depth: 0 | 1,
): HerdrSidebarItem {
  return {
    terminal,
    title: herdrDisplayTitle(terminal),
    engineTag: herdrEngineTag(terminal),
    tone: herdrTerminalTone(terminal),
    pinned: isHerdrPinned(terminal),
    depth,
  }
}

/**
 * Orders items within a single group: pinned first, then optional doc tab order,
 * then recent activity, with same-group `parent` children nested 1 level beneath their parent.
 */
function orderGroupItems(
  terminals: readonly HerdrTerminal[],
  docOrder?: ReadonlyMap<string, number>,
): HerdrSidebarItem[] {
  const byAddr = new Map(terminals.map((t) => [t.address, t]))
  const childrenByParent = new Map<string, HerdrTerminal[]>()
  const roots: HerdrTerminal[] = []

  const compare = (a: HerdrTerminal, b: HerdrTerminal): number => {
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
    const timeDiff =
      (b.status_ms ?? b.created_ms) - (a.status_ms ?? a.created_ms)
    return timeDiff !== 0 ? timeDiff : a.address.localeCompare(b.address)
  }

  for (const terminal of terminals) {
    const parentAddr = terminal.parent
    if (
      parentAddr &&
      parentAddr !== terminal.address &&
      byAddr.has(parentAddr)
    ) {
      // Guard against cyclic parent pointers before treating as child.
      let cyclic = false
      let cursor: string | null = parentAddr
      const visited = new Set<string>([terminal.address])
      while (cursor && byAddr.has(cursor)) {
        if (visited.has(cursor)) {
          cyclic = true
          break
        }
        visited.add(cursor)
        cursor = byAddr.get(cursor)?.parent ?? null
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

  const appendChildren = (parentAddr: string) => {
    const children = childrenByParent.get(parentAddr)
    if (!children?.length) return
    children.sort(compare)
    for (const child of children) {
      if (emitted.has(child.address)) continue
      emitted.add(child.address)
      out.push(makeSidebarItem(child, 1))
      appendChildren(child.address)
    }
  }

  for (const root of roots) {
    if (emitted.has(root.address)) continue
    emitted.add(root.address)
    out.push(makeSidebarItem(root, 0))
    appendChildren(root.address)
  }
  return out
}

function normalizeFolderKey(folder: string | null | undefined): string {
  if (!folder) return ''
  const trimmed = folder.trim()
  if (!trimmed) return ''
  return trimmed.length > 1 ? trimmed.replace(/[\\/]+$/, '') : trimmed
}

function indexDocSpaces(doc: HerdrAppDoc | undefined): {
  terminalToSpace: Map<string, HerdrSpace>
  spaceById: Map<string, HerdrSpace>
  spaceByFolder: Map<string, HerdrSpace>
  spaceOrder: Map<string, number>
  terminalOrder: Map<string, number>
} {
  const terminalToSpace = new Map<string, HerdrSpace>()
  const spaceById = new Map<string, HerdrSpace>()
  const spaceByFolder = new Map<string, HerdrSpace>()
  const spaceOrder = new Map<string, number>()
  const terminalOrder = new Map<string, number>()
  if (!doc) {
    return {
      terminalToSpace,
      spaceById,
      spaceByFolder,
      spaceOrder,
      terminalOrder,
    }
  }
  let termIdx = 0
  doc.spaces.forEach((space, spaceIdx) => {
    spaceById.set(space.id, space)
    spaceOrder.set(space.id, spaceIdx)
    const folderKey = normalizeFolderKey(space.folder)
    if (folderKey && !spaceByFolder.has(folderKey)) {
      spaceByFolder.set(folderKey, space)
    }
    for (const tab of space.tabs) {
      for (const addr of tab.terminals) {
        if (!terminalToSpace.has(addr)) terminalToSpace.set(addr, space)
        if (!terminalOrder.has(addr)) terminalOrder.set(addr, termIdx++)
      }
    }
  })
  return {
    terminalToSpace,
    spaceById,
    spaceByFolder,
    spaceOrder,
    terminalOrder,
  }
}

/** Builds the complete Machine → Space + Background + Shells sidebar tree from a snapshot. */
export function buildHerdrSidebarModel(
  snapshot: HerdrSnapshot,
): HerdrSidebarModel {
  if (snapshot.connection !== 'connected') {
    return { machines: [], background: [], shells: [], totalLive: 0 }
  }

  const live = snapshot.terminals.filter((t) => t.state === 'live')
  const shellTerminals: HerdrTerminal[] = []
  const backgroundTerminals: HerdrTerminal[] = []
  const foregroundByMachine = new Map<string, HerdrTerminal[]>()

  const docIndexByMachine = new Map<string, ReturnType<typeof indexDocSpaces>>()
  const getDocIndex = (machineKey: string) => {
    let cached = docIndexByMachine.get(machineKey)
    if (!cached) {
      cached = indexDocSpaces(snapshot.docs[machineKey])
      docIndexByMachine.set(machineKey, cached)
    }
    return cached
  }

  for (const terminal of live) {
    if (isHerdrShell(terminal)) {
      shellTerminals.push(terminal)
      continue
    }
    const machineKey = terminal.machine ?? ''
    const docIndex = getDocIndex(machineKey)
    const spaceLabel = terminal.labels[HERDR_SPACE_LABEL]?.trim()
    const inDoc = docIndex.terminalToSpace.has(terminal.address)
    const isVelaGuiRoot =
      terminal.labels[HERDR_GUI_LAUNCH_LABEL] === '1' && !terminal.parent
    if (spaceLabel || inDoc || isVelaGuiRoot) {
      const bucket = foregroundByMachine.get(machineKey) ?? []
      bucket.push(terminal)
      foregroundByMachine.set(machineKey, bucket)
    } else {
      backgroundTerminals.push(terminal)
    }
  }

  const machineMeta = new Map(snapshot.machines.map((m) => [m.name, m]))
  const machineRank = new Map(snapshot.machines.map((m, idx) => [m.name, idx]))
  const machineKeys = [...foregroundByMachine.keys()].sort((a, b) => {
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

  const machines: HerdrSidebarMachineGroup[] = machineKeys.map((machineKey) => {
    const groupTerminals = foregroundByMachine.get(machineKey) ?? []
    const docIndex = getDocIndex(machineKey)
    const bySpaceId = new Map<
      string,
      { docSpace?: HerdrSpace; terminals: HerdrTerminal[] }
    >()

    for (const terminal of groupTerminals) {
      const labelSpace = terminal.labels[HERDR_SPACE_LABEL]?.trim()
      const cwdKey = normalizeFolderKey(
        terminal.foreground?.cwd || terminal.cwd,
      )
      const docSpace =
        docIndex.terminalToSpace.get(terminal.address) ??
        (labelSpace ? docIndex.spaceById.get(labelSpace) : undefined) ??
        (!labelSpace && cwdKey ? docIndex.spaceByFolder.get(cwdKey) : undefined)
      const spaceId =
        docSpace?.id || labelSpace || (cwdKey ? `folder:${cwdKey}` : 'vela')
      const entry = bySpaceId.get(spaceId) ?? { docSpace, terminals: [] }
      entry.terminals.push(terminal)
      bySpaceId.set(spaceId, entry)
    }

    const sortedSpaceIds = [...bySpaceId.keys()].sort((a, b) => {
      const aOrd = docIndex.spaceOrder.get(a)
      const bOrd = docIndex.spaceOrder.get(b)
      if (aOrd !== undefined && bOrd !== undefined && aOrd !== bOrd) {
        return aOrd - bOrd
      }
      if (aOrd !== undefined && bOrd === undefined) return -1
      if (aOrd === undefined && bOrd !== undefined) return 1
      return a.localeCompare(b)
    })

    const machine = machineKey === '' ? null : machineKey
    const spaces: HerdrSidebarSpaceGroup[] = sortedSpaceIds.map((spaceId) => {
      const entry = bySpaceId.get(spaceId)!
      return {
        key: `${machineKey}::${spaceId}`,
        spaceId,
        name: resolveSpaceName(entry.docSpace, entry.terminals, spaceId),
        folder: resolveSpaceFolder(entry.docSpace, entry.terminals),
        machine,
        items: orderGroupItems(entry.terminals, docIndex.terminalOrder),
      }
    })

    const meta = machine ? machineMeta.get(machine) : undefined
    return {
      machine,
      isLocal: machine === null,
      state: machine === null ? 'connected' : (meta?.state ?? 'unknown'),
      host: meta?.host ?? meta?.target ?? null,
      spaces,
    }
  })

  return {
    machines,
    background: orderGroupItems(backgroundTerminals),
    shells: orderGroupItems(shellTerminals),
    totalLive: live.length,
  }
}
