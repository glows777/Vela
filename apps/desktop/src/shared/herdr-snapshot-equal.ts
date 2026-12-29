/**
 * Structural equality and reference-preserving reconciliation for `HerdrSnapshot`
 * and `HerdrSidebarTree`. Keeps unchanged terminals, machines, docs, queues,
 * spaces, and sidebar items on exact `===` object identities across updates.
 */

import type {
  HerdrAppDoc,
  HerdrArchivedChat,
  HerdrMachine,
  HerdrScheduledSend,
  HerdrSnapshot,
  HerdrSpace,
  HerdrTab,
  HerdrTemplate,
  HerdrTerminal,
  HerdrTerminalQueueState,
} from './herdr.ts'
import type {
  HerdrSidebarTabPane,
  HerdrSidebarTree,
  HerdrSidebarTreeItem,
  HerdrSidebarTreeMachineGroup,
  HerdrSidebarTreeSpace,
} from './herdr-canonical.ts'
import { sameHerdrDisconnectedInfo } from './herdr-disconnected.ts'
import type {
  HerdrPtyHeadroom,
  HerdrSleepState,
  HerdrTransportRetryState,
} from './herdr-ops-types.ts'
import {
  sameHerdrOngoingState,
  sameHerdrSnoozeState,
} from './herdr-snooze-ongoing.ts'
import { sameHerdrActiveSubagentsState } from './herdr-subagent.ts'

export {
  sameHerdrActiveSubagentsState,
  sameHerdrDisconnectedInfo,
  sameHerdrOngoingState,
  sameHerdrSnoozeState,
}

export function sameStringArray(
  a: readonly string[],
  b: readonly string[],
): boolean {
  if (a === b) return true
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false
  }
  return true
}

function sameStringRecord(
  a: Readonly<Record<string, string>>,
  b: Readonly<Record<string, string>>,
): boolean {
  if (a === b) return true
  const aKeys = Object.keys(a)
  const bKeys = Object.keys(b)
  if (aKeys.length !== bKeys.length) return false
  for (const key of aKeys) {
    if (a[key] !== b[key]) return false
  }
  return true
}

function sameStatus(
  a: HerdrTerminal['status'],
  b: HerdrTerminal['status'],
): boolean {
  if (a === b) return true
  if (!a || !b) return false
  return (
    a.state === b.state &&
    a.app === b.app &&
    a.title === b.title &&
    a.msg === b.msg &&
    a.kind === b.kind &&
    a.progress === b.progress
  )
}

function sameRecords(
  a: HerdrTerminal['records'],
  b: HerdrTerminal['records'],
): boolean {
  if (a === b) return true
  const aKeys = Object.keys(a)
  const bKeys = Object.keys(b)
  if (aKeys.length !== bKeys.length) return false
  for (const key of aKeys) {
    if (!sameStatus(a[key] ?? null, b[key] ?? null)) return false
  }
  return true
}

function sameForeground(
  a: HerdrTerminal['foreground'],
  b: HerdrTerminal['foreground'],
): boolean {
  if (a === b) return true
  if (!a || !b) return false
  return (
    a.pid === b.pid &&
    a.name === b.name &&
    a.cwd === b.cwd &&
    sameStringArray(a.argv, b.argv)
  )
}

function sameFirstMessage(
  a: HerdrTerminal['first_message'],
  b: HerdrTerminal['first_message'],
): boolean {
  if (a === b) return true
  if (!a || !b) return false
  return (
    a.sent === b.sent &&
    a.reason === b.reason &&
    a.started === b.started &&
    a.turn === b.turn
  )
}

export function sameHerdrTerminal(a: HerdrTerminal, b: HerdrTerminal): boolean {
  if (a === b) return true
  return (
    a.address === b.address &&
    a.machine === b.machine &&
    a.engine === b.engine &&
    a.name === b.name &&
    a.title === b.title &&
    a.cwd === b.cwd &&
    a.state === b.state &&
    a.created_ms === b.created_ms &&
    a.finished_ms === b.finished_ms &&
    a.pid === b.pid &&
    a.parent === b.parent &&
    a.cols === b.cols &&
    a.rows === b.rows &&
    a.keep === b.keep &&
    a.reason === b.reason &&
    a.exit_code === b.exit_code &&
    a.signal === b.signal &&
    a.turn === b.turn &&
    a.reported === b.reported &&
    a.status_ms === b.status_ms &&
    a.template === b.template &&
    a.identity === b.identity &&
    sameStatus(a.status, b.status) &&
    sameForeground(a.foreground, b.foreground) &&
    sameFirstMessage(a.first_message, b.first_message) &&
    sameStringArray(a.argv, b.argv) &&
    sameStringRecord(a.labels, b.labels) &&
    sameRecords(a.records, b.records)
  )
}

export function sameHerdrMachine(a: HerdrMachine, b: HerdrMachine): boolean {
  if (a === b) return true
  return (
    a.name === b.name &&
    a.target === b.target &&
    a.id === b.id &&
    a.host === b.host &&
    a.version === b.version &&
    a.state === b.state &&
    a.session === b.session &&
    a.temporary === b.temporary &&
    a.via === b.via &&
    a.since_ms === b.since_ms &&
    a.why === b.why &&
    a.keeps_running_after_logout === b.keeps_running_after_logout &&
    a.logout_linger_user === b.logout_linger_user
  )
}

export function sameHerdrTemplate(a: HerdrTemplate, b: HerdrTemplate): boolean {
  if (a === b) return true
  return (
    a.name === b.name &&
    a.description === b.description &&
    a.command === b.command &&
    a.error === b.error
  )
}

function sameTab(a: HerdrTab, b: HerdrTab): boolean {
  if (a === b) return true
  if (
    a.id !== b.id ||
    a.name !== b.name ||
    !sameStringArray(a.terminals, b.terminals)
  ) {
    return false
  }
  const aPanes = a.panes
  const bPanes = b.panes
  if (aPanes === bPanes) return true
  if (!aPanes || !bPanes) return false
  const aKeys = Object.keys(aPanes)
  const bKeys = Object.keys(bPanes)
  if (aKeys.length !== bKeys.length) return false
  for (const key of aKeys) {
    const ap = aPanes[key]
    const bp = bPanes[key]
    if (!ap || !bp || ap.paneId !== bp.paneId || ap.title !== bp.title) {
      return false
    }
  }
  return true
}

function sameSpace(a: HerdrSpace, b: HerdrSpace): boolean {
  if (a === b) return true
  if (
    a.id !== b.id ||
    a.name !== b.name ||
    a.folder !== b.folder ||
    a.tabs.length !== b.tabs.length
  ) {
    return false
  }
  for (let i = 0; i < a.tabs.length; i++) {
    if (!sameTab(a.tabs[i]!, b.tabs[i]!)) return false
  }
  return true
}

export function sameHerdrAppDoc(a: HerdrAppDoc, b: HerdrAppDoc): boolean {
  if (a === b) return true
  if (
    a.machine !== b.machine ||
    a.version !== b.version ||
    a.spaces.length !== b.spaces.length
  ) {
    return false
  }
  for (let i = 0; i < a.spaces.length; i++) {
    if (!sameSpace(a.spaces[i]!, b.spaces[i]!)) return false
  }
  return true
}

export function sameHerdrQueueState(
  a: HerdrTerminalQueueState,
  b: HerdrTerminalQueueState,
): boolean {
  if (a === b) return true
  if (
    a.paused !== b.paused ||
    a.pausedReason !== b.pausedReason ||
    a.lastError !== b.lastError ||
    a.items.length !== b.items.length
  ) {
    return false
  }
  for (let i = 0; i < a.items.length; i++) {
    const ai = a.items[i]!
    const bi = b.items[i]!
    if (
      ai.id !== bi.id ||
      ai.text !== bi.text ||
      ai.createdAt !== bi.createdAt ||
      ai.native !== bi.native ||
      ai.editable !== bi.editable ||
      ai.canSendNow !== bi.canSendNow ||
      ai.attachments.length !== bi.attachments.length
    ) {
      return false
    }
    for (let j = 0; j < ai.attachments.length; j++) {
      const aa = ai.attachments[j]!
      const ba = bi.attachments[j]!
      if (
        aa.name !== ba.name ||
        aa.isImage !== ba.isImage ||
        aa.size !== ba.size
      ) {
        return false
      }
    }
  }
  return true
}

export function sameHerdrSleepState(
  a: HerdrSleepState,
  b: HerdrSleepState,
): boolean {
  if (a === b) return true
  return (
    a.agent === b.agent &&
    a.sessionId === b.sessionId &&
    a.sleptAtMs === b.sleptAtMs &&
    a.resting === b.resting &&
    a.cwd === b.cwd &&
    a.title === b.title
  )
}

export function sameHerdrTransportRetryState(
  a: HerdrTransportRetryState,
  b: HerdrTransportRetryState,
): boolean {
  if (a === b) return true
  return (
    a.attempt === b.attempt &&
    a.maxAttempts === b.maxAttempts &&
    a.nextRetryAtMs === b.nextRetryAtMs &&
    a.error === b.error &&
    a.exhausted === b.exhausted
  )
}

export function sameHerdrPtyHeadroom(
  a: HerdrPtyHeadroom | undefined,
  b: HerdrPtyHeadroom | undefined,
): boolean {
  if (a === b) return true
  if (!a || !b) return false
  return (
    a.used === b.used &&
    a.max === b.max &&
    a.free === b.free &&
    a.reserve === b.reserve &&
    a.low === b.low
  )
}

export function sameHerdrScheduledSend(
  a: HerdrScheduledSend,
  b: HerdrScheduledSend,
): boolean {
  if (a === b) return true
  return (
    a.terminal === b.terminal &&
    a.text === b.text &&
    a.sendAt === b.sendAt &&
    a.createdAt === b.createdAt &&
    a.lastError === b.lastError
  )
}

export function sameHerdrArchivedChat(
  a: HerdrArchivedChat,
  b: HerdrArchivedChat,
): boolean {
  if (a === b) return true
  return (
    a.id === b.id &&
    a.title === b.title &&
    a.engine === b.engine &&
    a.machine === b.machine &&
    a.cwd === b.cwd &&
    a.spaceId === b.spaceId &&
    a.spaceName === b.spaceName &&
    a.sessionId === b.sessionId &&
    a.transcriptPath === b.transcriptPath &&
    a.terminalAddress === b.terminalAddress &&
    a.archivedAt === b.archivedAt &&
    a.canReopen === b.canReopen &&
    a.source === b.source
  )
}

function reconcileKeyedArray<T>(
  prev: readonly T[],
  next: readonly T[],
  keyOf: (item: T) => string,
  isEqual: (a: T, b: T) => boolean,
): T[] {
  if (prev === next) return prev as T[]
  const prevByKey = new Map<string, T>()
  for (const item of prev) prevByKey.set(keyOf(item), item)
  let allSameRef = prev.length === next.length
  const out = new Array<T>(next.length)
  for (let i = 0; i < next.length; i++) {
    const candidate = next[i]!
    const prevItem = prevByKey.get(keyOf(candidate))
    const resolved =
      prevItem !== undefined && isEqual(prevItem, candidate)
        ? prevItem
        : candidate
    out[i] = resolved
    if (allSameRef && prev[i] !== resolved) allSameRef = false
  }
  return allSameRef ? (prev as T[]) : out
}

function reconcileRecord<T>(
  prev: Readonly<Record<string, T>> | undefined,
  next: Readonly<Record<string, T>> | undefined,
  isEqual: (a: T, b: T) => boolean,
): Record<string, T> | undefined {
  if (prev === next) return prev as Record<string, T> | undefined
  if (!next) return undefined
  const nextKeys = Object.keys(next)
  if (!prev) return next as Record<string, T>
  let changed = Object.keys(prev).length !== nextKeys.length
  const out: Record<string, T> = {}
  for (const key of nextKeys) {
    const nextVal = next[key]!
    const prevVal = prev[key]
    if (prevVal !== undefined && isEqual(prevVal, nextVal)) {
      out[key] = prevVal
    } else {
      out[key] = nextVal
      changed = true
    }
  }
  return changed ? out : (prev as Record<string, T>)
}

function sameSidebarItem(
  a: HerdrSidebarTreeItem<HerdrTerminal>,
  b: HerdrSidebarTreeItem<HerdrTerminal>,
): boolean {
  if (a === b) return true
  return (
    sameHerdrTerminal(a.terminal, b.terminal) &&
    a.kind === b.kind &&
    a.title === b.title &&
    a.engineTag === b.engineTag &&
    a.tone === b.tone &&
    a.statusMark === b.statusMark &&
    a.pinned === b.pinned &&
    a.depth === b.depth &&
    a.tabKey === b.tabKey &&
    a.paneDepth === b.paneDepth &&
    a.activityMs === b.activityMs &&
    a.attentionRank === b.attentionRank
  )
}

function reconcileSidebarItems(
  prev: readonly HerdrSidebarTreeItem<HerdrTerminal>[],
  next: readonly HerdrSidebarTreeItem<HerdrTerminal>[],
  terminalsByAddress?: ReadonlyMap<string, HerdrTerminal>,
): HerdrSidebarTreeItem<HerdrTerminal>[] {
  const prevByKey = new Map<string, HerdrSidebarTreeItem<HerdrTerminal>>()
  for (const item of prev) prevByKey.set(item.terminal.address, item)
  let allSameRef = prev.length === next.length
  const out = new Array<HerdrSidebarTreeItem<HerdrTerminal>>(next.length)
  for (let i = 0; i < next.length; i++) {
    const candidate = next[i]!
    const prevItem = prevByKey.get(candidate.terminal.address)
    let resolved: HerdrSidebarTreeItem<HerdrTerminal>
    if (prevItem !== undefined && sameSidebarItem(prevItem, candidate)) {
      resolved = prevItem
    } else {
      const sharedTerm = terminalsByAddress?.get(candidate.terminal.address)
      resolved =
        sharedTerm && sharedTerm !== candidate.terminal
          ? { ...candidate, terminal: sharedTerm }
          : candidate
    }
    out[i] = resolved
    if (allSameRef && prev[i] !== resolved) allSameRef = false
  }
  return allSameRef ? (prev as HerdrSidebarTreeItem<HerdrTerminal>[]) : out
}

function reconcileSidebarSpace(
  prev: HerdrSidebarTreeSpace<HerdrTerminal> | undefined,
  next: HerdrSidebarTreeSpace<HerdrTerminal>,
  terminalsByAddress?: ReadonlyMap<string, HerdrTerminal>,
): HerdrSidebarTreeSpace<HerdrTerminal> {
  if (!prev) {
    if (!terminalsByAddress) return next
    return {
      ...next,
      items: reconcileSidebarItems([], next.items, terminalsByAddress),
      terminals: reconcileSidebarItems([], next.terminals, terminalsByAddress),
    }
  }
  const items = reconcileSidebarItems(
    prev.items,
    next.items,
    terminalsByAddress,
  )
  const terminals = reconcileSidebarItems(
    prev.terminals,
    next.terminals,
    terminalsByAddress,
  )
  if (
    prev.key === next.key &&
    prev.spaceId === next.spaceId &&
    prev.realSpaceId === next.realSpaceId &&
    prev.name === next.name &&
    prev.folder === next.folder &&
    prev.machine === next.machine &&
    prev.inHerdrDoc === next.inHerdrDoc &&
    items === prev.items &&
    terminals === prev.terminals
  ) {
    return prev
  }
  return { ...next, items, terminals }
}

function reconcileSidebarMachineGroup(
  prev: HerdrSidebarTreeMachineGroup<HerdrTerminal> | undefined,
  next: HerdrSidebarTreeMachineGroup<HerdrTerminal>,
  terminalsByAddress?: ReadonlyMap<string, HerdrTerminal>,
): HerdrSidebarTreeMachineGroup<HerdrTerminal> {
  if (!prev) {
    if (!terminalsByAddress) return next
    return {
      ...next,
      spaces: next.spaces.map((space) =>
        reconcileSidebarSpace(undefined, space, terminalsByAddress),
      ),
    }
  }
  const prevSpaces = new Map(prev.spaces.map((s) => [s.key, s]))
  let spacesUnchanged = prev.spaces.length === next.spaces.length
  const spaces = next.spaces.map((space, idx) => {
    const resolved = reconcileSidebarSpace(
      prevSpaces.get(space.key),
      space,
      terminalsByAddress,
    )
    if (spacesUnchanged && prev.spaces[idx] !== resolved) {
      spacesUnchanged = false
    }
    return resolved
  })
  const finalSpaces = spacesUnchanged ? prev.spaces : spaces
  if (
    prev.machine === next.machine &&
    prev.isLocal === next.isLocal &&
    prev.state === next.state &&
    prev.host === next.host &&
    finalSpaces === prev.spaces
  ) {
    return prev
  }
  return { ...next, spaces: finalSpaces }
}

function sameTabPanes(
  a: readonly HerdrSidebarTabPane[],
  b: readonly HerdrSidebarTabPane[],
): boolean {
  if (a === b) return true
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) {
    const ap = a[i]!
    const bp = b[i]!
    if (
      ap.address !== bp.address ||
      ap.index !== bp.index ||
      ap.title !== bp.title ||
      ap.kind !== bp.kind
    ) {
      return false
    }
  }
  return true
}

/** Preserves exact object references on all unchanged sidebar groups, spaces, and items. */
export function reconcileHerdrSidebarTree(
  prev: HerdrSidebarTree<HerdrTerminal> | undefined,
  next: HerdrSidebarTree<HerdrTerminal> | undefined,
  terminalsByAddress?: ReadonlyMap<string, HerdrTerminal>,
): HerdrSidebarTree<HerdrTerminal> | undefined {
  if (!next) return undefined
  if (!prev) return next
  const prevMachines = new Map(prev.machines.map((g) => [g.machine ?? '', g]))
  let machinesUnchanged = prev.machines.length === next.machines.length
  const machines = next.machines.map((group, idx) => {
    const resolved = reconcileSidebarMachineGroup(
      prevMachines.get(group.machine ?? ''),
      group,
      terminalsByAddress,
    )
    if (machinesUnchanged && prev.machines[idx] !== resolved) {
      machinesUnchanged = false
    }
    return resolved
  })
  const finalMachines = machinesUnchanged ? prev.machines : machines
  const other = reconcileSidebarItems(
    prev.other,
    next.other,
    terminalsByAddress,
  )
  const attentionAddresses = sameStringArray(
    prev.attentionAddresses,
    next.attentionAddresses,
  )
    ? prev.attentionAddresses
    : next.attentionAddresses
  const tabPanesByAddress =
    reconcileRecord<HerdrSidebarTabPane[]>(
      prev.tabPanesByAddress,
      next.tabPanesByAddress,
      sameTabPanes,
    ) ?? {}
  if (
    finalMachines === prev.machines &&
    other === prev.other &&
    prev.totalLive === next.totalLive &&
    attentionAddresses === prev.attentionAddresses &&
    tabPanesByAddress === prev.tabPanesByAddress
  ) {
    return prev
  }
  return {
    machines: finalMachines,
    other,
    totalLive: next.totalLive,
    attentionAddresses,
    tabPanesByAddress,
  }
}

/** Returns `prev` itself if unchanged, or a structurally shared `HerdrSnapshot`. */
export function reconcileHerdrSnapshot(
  prev: HerdrSnapshot | null,
  next: HerdrSnapshot,
): HerdrSnapshot {
  if (!prev) return next
  const features = sameStringArray(prev.features, next.features)
    ? prev.features
    : next.features
  const terminals = reconcileKeyedArray(
    prev.terminals,
    next.terminals,
    (t) => t.address,
    sameHerdrTerminal,
  )
  const machines = reconcileKeyedArray(
    prev.machines,
    next.machines,
    (m) => m.name,
    sameHerdrMachine,
  )
  const templates = reconcileKeyedArray(
    prev.templates,
    next.templates,
    (t) => t.name,
    sameHerdrTemplate,
  )
  const docs = reconcileRecord(prev.docs, next.docs, sameHerdrAppDoc) ?? {}
  const sessionTitles =
    reconcileRecord(
      prev.sessionTitles,
      next.sessionTitles,
      (a, b) => a === b,
    ) ?? {}
  const queues = reconcileRecord(prev.queues, next.queues, sameHerdrQueueState)
  const sleeping = reconcileRecord(
    prev.sleeping,
    next.sleeping,
    sameHerdrSleepState,
  )
  const transportRetries = reconcileRecord(
    prev.transportRetries,
    next.transportRetries,
    sameHerdrTransportRetryState,
  )
  const ptyHeadroom = sameHerdrPtyHeadroom(prev.ptyHeadroom, next.ptyHeadroom)
    ? prev.ptyHeadroom
    : next.ptyHeadroom
  const scheduledSends = reconcileRecord(
    prev.scheduledSends,
    next.scheduledSends,
    sameHerdrScheduledSend,
  )
  const snoozed = reconcileRecord(
    prev.snoozed,
    next.snoozed,
    sameHerdrSnoozeState,
  )
  const ongoing = reconcileRecord(
    prev.ongoing,
    next.ongoing,
    sameHerdrOngoingState,
  )
  const activeSubagents = reconcileRecord(
    prev.activeSubagents,
    next.activeSubagents,
    sameHerdrActiveSubagentsState,
  )
  const disconnected = reconcileRecord(
    prev.disconnected,
    next.disconnected,
    sameHerdrDisconnectedInfo,
  )
  const archivedChats =
    next.archivedChats && prev.archivedChats
      ? reconcileKeyedArray(
          prev.archivedChats,
          next.archivedChats,
          (c) => c.id,
          sameHerdrArchivedChat,
        )
      : next.archivedChats
  const terminalsByAddress = new Map(terminals.map((t) => [t.address, t]))
  const sidebarTree =
    next.sidebarTree && prev.sidebarTree
      ? reconcileHerdrSidebarTree(
          prev.sidebarTree,
          next.sidebarTree,
          terminalsByAddress,
        )
      : next.sidebarTree

  if (
    prev.connection === next.connection &&
    prev.socketPath === next.socketPath &&
    prev.version === next.version &&
    prev.coreName === next.coreName &&
    features === prev.features &&
    terminals === prev.terminals &&
    machines === prev.machines &&
    docs === prev.docs &&
    templates === prev.templates &&
    prev.herdrAppAvailable === next.herdrAppAvailable &&
    sessionTitles === prev.sessionTitles &&
    sidebarTree === prev.sidebarTree &&
    queues === prev.queues &&
    sleeping === prev.sleeping &&
    transportRetries === prev.transportRetries &&
    ptyHeadroom === prev.ptyHeadroom &&
    scheduledSends === prev.scheduledSends &&
    snoozed === prev.snoozed &&
    ongoing === prev.ongoing &&
    activeSubagents === prev.activeSubagents &&
    disconnected === prev.disconnected &&
    archivedChats === prev.archivedChats &&
    prev.pastChatsCount === next.pastChatsCount &&
    prev.error === next.error
  ) {
    return prev
  }

  return {
    connection: next.connection,
    socketPath: next.socketPath,
    version: next.version,
    coreName: next.coreName,
    features,
    terminals,
    machines,
    docs,
    templates,
    herdrAppAvailable: next.herdrAppAvailable,
    sessionTitles,
    ...(sidebarTree ? { sidebarTree } : {}),
    ...(queues && Object.keys(queues).length > 0 ? { queues } : {}),
    ...(sleeping && Object.keys(sleeping).length > 0 ? { sleeping } : {}),
    ...(transportRetries && Object.keys(transportRetries).length > 0
      ? { transportRetries }
      : {}),
    ...(ptyHeadroom ? { ptyHeadroom } : {}),
    ...(scheduledSends && Object.keys(scheduledSends).length > 0
      ? { scheduledSends }
      : {}),
    ...(snoozed && Object.keys(snoozed).length > 0 ? { snoozed } : {}),
    ...(ongoing && Object.keys(ongoing).length > 0 ? { ongoing } : {}),
    ...(activeSubagents && Object.keys(activeSubagents).length > 0
      ? { activeSubagents }
      : {}),
    ...(disconnected && Object.keys(disconnected).length > 0
      ? { disconnected }
      : {}),
    ...(archivedChats && archivedChats.length > 0 ? { archivedChats } : {}),
    ...(next.pastChatsCount !== undefined
      ? { pastChatsCount: next.pastChatsCount }
      : {}),
    ...(next.error ? { error: next.error } : {}),
  }
}
