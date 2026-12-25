/**
 * Pure sidebar sorting, chronological (`Pinned` / `Today` / `Yesterday` / `Earlier`)
 * and status (`Needs input` / `Working` / `Unread` / `Idle`) grouping, and next-attention
 * agent navigation helpers for `SidebarAgents`, `⌘K`, and keyboard shortcuts.
 */

import type { HerdrSnapshot } from '../../shared/herdr.ts'
import { createTranslator, type TranslateFn } from '../../shared/i18n/index.ts'
import {
  getLayoutSnapshot,
  setLayoutHerdrSidebarSort,
} from '../frame/layout-store.ts'
import { getLocaleState } from '../i18n.tsx'
import {
  buildHerdrSidebarModel,
  type HerdrAgentTone,
  type HerdrSidebarItem,
  type HerdrSidebarModel,
  herdrTerminalTone,
} from './herdr-sidebar-model.ts'
import { classifyHerdrTerminal } from './view-helpers.ts'

export type HerdrSidebarSortMode = 'space' | 'time' | 'status' | 'name'

const MINUTE_MS = 60_000
const HOUR_MS = 3_600_000
const DAY_MS = 86_400_000

export const HERDR_SIDEBAR_SORT_OPTIONS: ReadonlyArray<{
  value: HerdrSidebarSortMode
  label: string
}> = [
  { value: 'space', label: 'By space' },
  { value: 'time', label: 'By recent' },
  { value: 'status', label: 'By status' },
  { value: 'name', label: 'By name' },
]

type HerdrGroupedSidebarItem = {
  item: HerdrSidebarItem
  spaceName: string
  spaceKey: string
  machine: string | null
  activityMs: number
}

type HerdrStatusSection = {
  tone: HerdrAgentTone
  label: string
  items: HerdrGroupedSidebarItem[]
}

export type HerdrStatusSidebarView = {
  sections: HerdrStatusSection[]
  terminals: HerdrGroupedSidebarItem[]
}

type HerdrTimeBucket = 'pinned' | 'today' | 'yesterday' | 'earlier'

type HerdrTimeSection = {
  bucket: HerdrTimeBucket
  label: string
  items: HerdrGroupedSidebarItem[]
}

export type HerdrTimeSidebarView = {
  sections: HerdrTimeSection[]
  terminals: HerdrGroupedSidebarItem[]
}

const STATUS_ORDER: readonly HerdrAgentTone[] = [
  'waiting',
  'running',
  'unread',
  'idle',
]

const TIME_BUCKET_ORDER: readonly HerdrTimeBucket[] = [
  'pinned',
  'today',
  'yesterday',
  'earlier',
]

function statusBucketLabel(tone: HerdrAgentTone, t: TranslateFn): string {
  switch (tone) {
    case 'waiting':
      return t('herdr.sort.status.waiting')
    case 'running':
      return t('herdr.sort.status.running')
    case 'unread':
      return t('herdr.sort.status.unread')
    case 'idle':
      return t('herdr.sort.status.idle')
  }
}

function timeBucketLabel(bucket: HerdrTimeBucket, t: TranslateFn): string {
  switch (bucket) {
    case 'pinned':
      return t('herdr.sort.bucket.pinned')
    case 'today':
      return t('herdr.sort.bucket.today')
    case 'yesterday':
      return t('herdr.sort.bucket.yesterday')
    case 'earlier':
      return t('herdr.sort.bucket.earlier')
  }
}

export function loadHerdrSidebarSortMode(): HerdrSidebarSortMode {
  return getLayoutSnapshot().herdrSidebarSort
}

export function saveHerdrSidebarSortMode(mode: HerdrSidebarSortMode): void {
  setLayoutHerdrSidebarSort(mode)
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

function compareActivityDesc(
  a: HerdrGroupedSidebarItem,
  b: HerdrGroupedSidebarItem,
): number {
  if (b.activityMs !== a.activityMs) return b.activityMs - a.activityMs
  return a.item.terminal.address.localeCompare(b.item.terminal.address)
}

function compareStatusItems(
  a: HerdrGroupedSidebarItem,
  b: HerdrGroupedSidebarItem,
): number {
  const pinDiff = Number(b.item.pinned) - Number(a.item.pinned)
  if (pinDiff !== 0) return pinDiff
  return compareActivityDesc(a, b)
}

function collectGroupedSidebarEntries(
  model: HerdrSidebarModel,
  t: TranslateFn,
): {
  agents: HerdrGroupedSidebarItem[]
  terminals: HerdrGroupedSidebarItem[]
} {
  const agents: HerdrGroupedSidebarItem[] = []
  const terminals: HerdrGroupedSidebarItem[] = []

  const toEntry = (
    item: HerdrSidebarItem,
    spaceName: string,
    spaceKey: string,
    machine: string | null,
  ): HerdrGroupedSidebarItem => ({
    item: { ...item, depth: 0, paneDepth: 0 },
    spaceName,
    spaceKey,
    machine,
    activityMs: item.terminal.status_ms ?? item.terminal.created_ms,
  })

  for (const group of model.machines) {
    for (const space of group.spaces) {
      for (const item of space.items) {
        agents.push(toEntry(item, space.name, space.key, group.machine))
      }
      for (const term of space.terminals) {
        terminals.push(toEntry(term, space.name, space.key, group.machine))
      }
    }
  }

  const otherLabel = t('herdr.sidebar.other')
  for (const item of model.other) {
    const entry = toEntry(item, otherLabel, '__other__', item.terminal.machine)
    if (item.kind === 'agent') agents.push(entry)
    else terminals.push(entry)
  }

  return { agents, terminals }
}

/**
 * Formats a compact relative activity label (`now`, `Xm`, `Xh`, `Xd`) for `Recent` view rows.
 */
export function formatHerdrRelativeTime(
  tsMs: number,
  now = Date.now(),
  t: TranslateFn = createTranslator(getLocaleState().locale),
): string {
  const diffMs = Math.max(0, now - tsMs)
  if (diffMs < MINUTE_MS) return t('herdr.sort.time.now')
  if (diffMs < HOUR_MS)
    return t('herdr.sort.time.minutes', {
      count: Math.floor(diffMs / MINUTE_MS),
    })
  if (diffMs < DAY_MS)
    return t('herdr.sort.time.hours', { count: Math.floor(diffMs / HOUR_MS) })
  return t('herdr.sort.time.days', { count: Math.floor(diffMs / DAY_MS) })
}

/**
 * Flattens all live agents into chronological buckets (`Pinned` -> `Today` -> `Yesterday` ->
 * `Earlier` by local calendar day) while collecting non-AI processes and shells into `Terminals`.
 */
export function buildHerdrTimeSidebarView(
  model: HerdrSidebarModel,
  now = Date.now(),
  t: TranslateFn = createTranslator(getLocaleState().locale),
): HerdrTimeSidebarView {
  const { agents, terminals } = collectGroupedSidebarEntries(model, t)
  const buckets = new Map<HerdrTimeBucket, HerdrGroupedSidebarItem[]>(
    TIME_BUCKET_ORDER.map((bucket) => [bucket, []]),
  )
  const nowDate = new Date(now)
  const startOfToday = new Date(
    nowDate.getFullYear(),
    nowDate.getMonth(),
    nowDate.getDate(),
  ).getTime()
  const startOfYesterday = new Date(
    nowDate.getFullYear(),
    nowDate.getMonth(),
    nowDate.getDate() - 1,
  ).getTime()

  for (const entry of agents) {
    if (entry.item.pinned) {
      buckets.get('pinned')?.push(entry)
    } else if (entry.activityMs >= startOfToday) {
      buckets.get('today')?.push(entry)
    } else if (entry.activityMs >= startOfYesterday) {
      buckets.get('yesterday')?.push(entry)
    } else {
      buckets.get('earlier')?.push(entry)
    }
  }

  const sections: HerdrTimeSection[] = []
  for (const bucket of TIME_BUCKET_ORDER) {
    const list = buckets.get(bucket) ?? []
    if (list.length === 0) continue
    list.sort(compareActivityDesc)
    sections.push({ bucket, label: timeBucketLabel(bucket, t), items: list })
  }
  terminals.sort(compareStatusItems)

  return { sections, terminals }
}

export type HerdrWorkingPinState = {
  address: string
  pinnedWorking: boolean
}

/**
 * Anti-jump `Working` pinning state transition:
 * - Switching to a new active agent starts pinned only if it is already `running`.
 * - Starting work on the active agent promotes it to `Working` immediately.
 * - Finishing work (`running` -> `unread` | `idle`) keeps the active agent pinned
 *   in `Working` until the user navigates to another agent or view.
 * - Entering `waiting` (`blocked` / `error`) releases the pin so urgent items
 *   surface in `Needs input`.
 */
export function reconcileWorkingPinState(
  prev: HerdrWorkingPinState,
  activeAddress: string | null,
  activeTone: HerdrAgentTone | null,
): HerdrWorkingPinState {
  if (!activeAddress) {
    return prev.address === '' && !prev.pinnedWorking
      ? prev
      : { address: '', pinnedWorking: false }
  }
  if (prev.address !== activeAddress) {
    return {
      address: activeAddress,
      pinnedWorking: activeTone === 'running',
    }
  }
  if (activeTone === 'waiting') {
    return prev.pinnedWorking
      ? { address: activeAddress, pinnedWorking: false }
      : prev
  }
  if (activeTone === 'running') {
    return prev.pinnedWorking
      ? prev
      : { address: activeAddress, pinnedWorking: true }
  }
  return prev
}

/**
 * Flattens all live agents into status buckets (`Needs input` -> `Working` -> `Unread` -> `Idle`)
 * while collecting non-AI processes and shells into a collapsed `Terminals` bucket.
 */
export function buildHerdrStatusSidebarView(
  model: HerdrSidebarModel,
  t: TranslateFn = createTranslator(getLocaleState().locale),
  options?: { pinnedRunningAddress?: string | null },
): HerdrStatusSidebarView {
  const { agents, terminals } = collectGroupedSidebarEntries(model, t)
  const buckets = new Map<HerdrAgentTone, HerdrGroupedSidebarItem[]>(
    STATUS_ORDER.map((tone) => [tone, []]),
  )
  const pinnedAddr = options?.pinnedRunningAddress ?? null

  for (const entry of agents) {
    const effectiveTone: HerdrAgentTone =
      pinnedAddr &&
      entry.item.terminal.address === pinnedAddr &&
      entry.item.tone !== 'waiting'
        ? 'running'
        : entry.item.tone
    buckets.get(effectiveTone)?.push(entry)
  }

  const sections: HerdrStatusSection[] = []
  for (const tone of STATUS_ORDER) {
    const list = buckets.get(tone) ?? []
    if (list.length === 0) continue
    list.sort(compareStatusItems)
    sections.push({ tone, label: statusBucketLabel(tone, t), items: list })
  }
  terminals.sort(compareStatusItems)

  return { sections, terminals }
}

export const HERDR_OTHER_COLLAPSE_KEY = '__other__'
export const HERDR_STATUS_TERMS_COLLAPSE_KEY = '__status_terminals__'
export const HERDR_TIME_TERMS_COLLAPSE_KEY = '__time_terminals__'

export function herdrTimeCollapseKey(bucket: HerdrTimeBucket): string {
  return `__time__:${bucket}`
}

export function herdrStatusCollapseKey(tone: HerdrAgentTone): string {
  return `__status__:${tone}`
}

/**
 * Clears an explicit collapse (`true`) when auto-expanding the bucket containing
 * the active agent, while leaving explicit `false` expansions (e.g. `Terminals`
 * or `Other`) intact so clicking away never slams an explicitly opened bucket shut.
 */
export function autoExpandHerdrCollapsed(
  prev: Readonly<Record<string, boolean>>,
  key: string,
): Record<string, boolean> {
  if (prev[key] !== true) return prev as Record<string, boolean>
  const next = { ...prev }
  delete next[key]
  return next
}

/**
 * Resolves the collapse key of the Space, `Other`, `Recent` bucket, `Status` bucket,
 * or mode-specific `Terminals` bucket containing the selected `agent:<addr>` so
 * `SidebarAgents` can auto-expand it when selection or sort mode changes.
 */
export function findHerdrSelectedCollapseKey(args: {
  current: string
  model: HerdrSidebarModel
  statusView: HerdrStatusSidebarView | null
  timeView: HerdrTimeSidebarView | null
}): string {
  const { current, model, statusView, timeView } = args
  if (!current.startsWith('agent:')) return ''
  const addr = current.slice(6)
  if (!addr) return ''

  if (timeView) {
    const section = timeView.sections.find((s) =>
      s.items.some((e) => e.item.terminal.address === addr),
    )
    if (section) return herdrTimeCollapseKey(section.bucket)
    return timeView.terminals.some((e) => e.item.terminal.address === addr)
      ? HERDR_TIME_TERMS_COLLAPSE_KEY
      : ''
  }

  if (statusView) {
    const section = statusView.sections.find((s) =>
      s.items.some((e) => e.item.terminal.address === addr),
    )
    if (section) return herdrStatusCollapseKey(section.tone)
    return statusView.terminals.some((e) => e.item.terminal.address === addr)
      ? HERDR_STATUS_TERMS_COLLAPSE_KEY
      : ''
  }

  for (const group of model.machines) {
    for (const space of group.spaces) {
      if (space.items.some((i) => i.terminal.address === addr)) {
        return space.key
      }
    }
  }
  return model.other.some((i) => i.terminal.address === addr)
    ? HERDR_OTHER_COLLAPSE_KEY
    : ''
}

function orderedAttentionAddresses(snapshot: HerdrSnapshot): string[] {
  if (snapshot.sidebarTree) return snapshot.sidebarTree.attentionAddresses
  return snapshot.terminals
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
    .map((terminal) => terminal.address)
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
  const ordered = orderedAttentionAddresses(snapshot)
  if (ordered.length === 0) return null
  if (!currentAddress) return ordered[0]!
  const idx = ordered.indexOf(currentAddress)
  return idx < 0 ? ordered[0]! : ordered[(idx + 1) % ordered.length]!
}

/**
 * Returns the next live AI agent needing attention OTHER than `excludeAddress`
 * (used by `Cmd+Shift+S` Mark Done & Jump Next so marking the last unread chat
 * never jumps back to itself).
 */
export function findNextAttentionAfterDone(
  snapshot: HerdrSnapshot,
  excludeAddress?: string | null,
): string | null {
  if (snapshot.connection !== 'connected') return null
  const ordered = orderedAttentionAddresses(snapshot)
  if (ordered.length === 0) return null
  if (!excludeAddress) return ordered[0]!
  const idx = ordered.indexOf(excludeAddress)
  if (idx >= 0) {
    for (let step = 1; step < ordered.length; step += 1) {
      const candidate = ordered[(idx + step) % ordered.length]!
      if (candidate !== excludeAddress) return candidate
    }
    return null
  }
  return ordered.find((addr) => addr !== excludeAddress) ?? null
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
