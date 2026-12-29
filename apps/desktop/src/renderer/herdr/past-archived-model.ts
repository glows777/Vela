/**
 * Pure filtering, engine-pill counting, and workspace grouping model for
 * `PastArchivedDialog` and `Cmd+K` Past & Archived entries.
 */

import {
  type HerdrArchivedChat,
  normalizeHerdrEngine,
} from '../../shared/herdr.ts'
import type { SupportedLocale } from '../../shared/i18n/index.ts'
import { agentDisplayName } from '../components/agent-icon.tsx'
import { formatHerdrCwd, pathBasename } from './view-helpers.ts'

const PAST_ARCHIVED_ENGINE_ORDER = [
  'claude',
  'codex',
  'agy',
  'pi',
  'vela',
] as const

const SHORT_ENGINE_LABELS: Readonly<Record<string, string>> = {
  claude: 'Claude',
  codex: 'Codex',
  agy: 'Agy',
  pi: 'Pi',
  vela: 'Vela',
}

export type PastArchivedEnginePill = {
  engine: string
  label: string
  count: number
}

export type PastArchivedWorkspaceGroup = {
  key: string
  label: string
  cwd: string
  machine: string | null
  latestAt: number
  items: HerdrArchivedChat[]
}

function normalizeArchivedEngine(raw: string): string {
  return normalizeHerdrEngine(raw) ?? raw.trim().toLowerCase()
}

function pastArchivedEngineShortLabel(raw: string): string {
  const normalized = normalizeArchivedEngine(raw)
  return SHORT_ENGINE_LABELS[normalized] ?? agentDisplayName(raw)
}

/** Normalizes a workspace directory path for grouping (trims trailing slashes except root). */
function normalizeArchivedWorkspaceCwd(cwd: string): string {
  const trimmed = cwd.trim()
  if (!trimmed) return ''
  if (trimmed === '/' || /^[a-zA-Z]:[\\/]?$/.test(trimmed)) return trimmed
  return trimmed.replace(/[\\/]+$/, '')
}

export function workspaceLabelForArchivedChat(chat: HerdrArchivedChat): string {
  const explicit = chat.spaceName?.trim()
  if (explicit) return explicit
  const normalized = normalizeArchivedWorkspaceCwd(chat.cwd)
  if (!normalized) return chat.machine ?? ''
  if (normalized === '/') return '/'
  const base = pathBasename(normalized)
  return base || formatHerdrCwd(normalized)
}

export function isPastSessionChat(chat: HerdrArchivedChat): boolean {
  return chat.source === 'past'
}

export function buildPastArchivedSearchText(
  chat: HerdrArchivedChat,
  locale: SupportedLocale = 'en',
): string {
  const normalizedEngine = normalizeArchivedEngine(chat.engine)
  const shortEngine = pastArchivedEngineShortLabel(chat.engine)
  const workspace = workspaceLabelForArchivedChat(chat)
  const formattedCwd = formatHerdrCwd(chat.cwd)
  const hostTokens =
    chat.machine ?? (locale === 'en' ? 'local' : 'local 本地 本机')
  const sourceTokens = isPastSessionChat(chat)
    ? locale === 'en'
      ? 'past cli external history'
      : 'past cli external history 历史 外部'
    : locale === 'en'
      ? 'archived'
      : 'archived 归档 已归档'

  return [
    chat.title,
    chat.spaceName ?? '',
    workspace,
    chat.cwd,
    formattedCwd,
    hostTokens,
    chat.engine,
    normalizedEngine,
    shortEngine,
    agentDisplayName(chat.engine),
    sourceTokens,
  ]
    .filter(Boolean)
    .join(' ')
    .toLowerCase()
}

export function matchesPastArchivedQuery(
  chat: HerdrArchivedChat,
  rawQuery: string,
  locale: SupportedLocale = 'en',
): boolean {
  const query = rawQuery.trim().toLowerCase()
  if (!query) return true
  const tokens = query.split(/\s+/).filter(Boolean)
  if (tokens.length === 0) return true
  const haystack = buildPastArchivedSearchText(chat, locale)
  return tokens.every((token) => haystack.includes(token))
}

function compareEngineOrder(a: string, b: string): number {
  const idxA = PAST_ARCHIVED_ENGINE_ORDER.indexOf(
    a as (typeof PAST_ARCHIVED_ENGINE_ORDER)[number],
  )
  const idxB = PAST_ARCHIVED_ENGINE_ORDER.indexOf(
    b as (typeof PAST_ARCHIVED_ENGINE_ORDER)[number],
  )
  if (idxA >= 0 && idxB >= 0) return idxA - idxB
  if (idxA >= 0) return -1
  if (idxB >= 0) return 1
  return a.localeCompare(b)
}

/**
 * Computes engine filter pills from the fetched list, counting matches for the
 * active search query while keeping all present engines (and any active filter)
 * visible so counts always stay truthful.
 */
export function buildEngineFilterCounts(
  items: readonly HerdrArchivedChat[],
  rawQuery: string,
  selectedEngine: string | null,
  locale: SupportedLocale = 'en',
): {
  total: number
  engines: PastArchivedEnginePill[]
} {
  const presentEngines = new Set<string>()
  for (const item of items) {
    presentEngines.add(normalizeArchivedEngine(item.engine))
  }
  if (selectedEngine) presentEngines.add(selectedEngine)

  const counts = new Map<string, number>()
  let total = 0
  for (const item of items) {
    if (!matchesPastArchivedQuery(item, rawQuery, locale)) continue
    total += 1
    const key = normalizeArchivedEngine(item.engine)
    counts.set(key, (counts.get(key) ?? 0) + 1)
  }

  const engines = [...presentEngines]
    .sort(compareEngineOrder)
    .map((engine) => ({
      engine,
      label: pastArchivedEngineShortLabel(engine),
      count: counts.get(engine) ?? 0,
    }))

  return { total, engines }
}

/**
 * Filters chats by search query and optional engine pill, then groups them by
 * `(machine, normalizedCwd)` with newest-first ordering inside each group and
 * across groups.
 */
export function groupPastArchivedByWorkspace(
  items: readonly HerdrArchivedChat[],
  options: {
    query: string
    engineFilter: string | null
    locale?: SupportedLocale
  },
): PastArchivedWorkspaceGroup[] {
  const locale = options.locale ?? 'en'
  const engineFilter = options.engineFilter
    ? normalizeArchivedEngine(options.engineFilter)
    : null

  const groups = new Map<string, PastArchivedWorkspaceGroup>()

  for (const chat of items) {
    if (engineFilter && normalizeArchivedEngine(chat.engine) !== engineFilter) {
      continue
    }
    if (!matchesPastArchivedQuery(chat, options.query, locale)) {
      continue
    }
    const normCwd = normalizeArchivedWorkspaceCwd(chat.cwd)
    const groupKey = `${chat.machine ?? '__local__'}\0${normCwd || chat.spaceId || chat.id}`
    const existing = groups.get(groupKey)
    if (existing) {
      existing.items.push(chat)
      if (chat.archivedAt > existing.latestAt) {
        existing.latestAt = chat.archivedAt
      }
      if (!existing.label && chat.spaceName?.trim()) {
        existing.label = chat.spaceName.trim()
      } else if (
        chat.spaceName?.trim() &&
        existing.label === pathBasename(normCwd)
      ) {
        existing.label = chat.spaceName.trim()
      }
    } else {
      groups.set(groupKey, {
        key: groupKey,
        label: workspaceLabelForArchivedChat(chat),
        cwd: normCwd || chat.cwd,
        machine: chat.machine,
        latestAt: chat.archivedAt,
        items: [chat],
      })
    }
  }

  const sorted = [...groups.values()]
  for (const group of sorted) {
    group.items.sort(
      (a, b) => b.archivedAt - a.archivedAt || a.id.localeCompare(b.id),
    )
  }

  sorted.sort((a, b) => {
    if (b.latestAt !== a.latestAt) return b.latestAt - a.latestAt
    const localDiff = Number(a.machine !== null) - Number(b.machine !== null)
    if (localDiff !== 0) return localDiff
    return a.label.localeCompare(b.label, undefined, { sensitivity: 'base' })
  })

  return sorted
}
