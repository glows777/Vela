/**
 * Pure space-key resolution, mute matching, and localized payload formatting
 * helpers for `HerdrNotificationController`. Kept strictly free of Electron
 * and process spawning so unit tests and main services share one pure module.
 */

import {
  findHerdrDocEntry,
  HERDR_SPACE_LABEL,
  HERDR_TITLE_LABEL,
  type HerdrSettings,
  type HerdrSnapshot,
  type HerdrTerminal,
  resolveHerdrDocTitle,
} from '../../shared/herdr.ts'
import {
  isSameOrSubpath,
  normalizeHerdrFolder,
} from '../../shared/herdr-space.ts'
import {
  createTranslator,
  DEFAULT_LOCALE,
  type SupportedLocale,
} from '../../shared/i18n/index.ts'
import type { NotificationHudEngine } from '../../shared/notification-hud.ts'
import {
  defaultHudStateLabel,
  formatNotificationPreview,
  hudEngineDisplayName,
  resolveHudEngine,
  stripHudTitlePrefix,
} from '../notification-hud-model.ts'

export type HerdrNotificationState = 'blocked' | 'error' | 'done'

export type HerdrNotificationPayload = {
  address: string
  state: HerdrNotificationState
  title: string
  cardTitle: string
  body: string
  subtitle: string
  engine: NotificationHudEngine
  stateLabel: string
  silent: boolean
}

function findExplicitSpaceId(
  target: HerdrTerminal,
  snapshot?: HerdrSnapshot,
): string | null {
  const docEntry = findHerdrDocEntry(
    target.address,
    target.machine,
    snapshot?.docs,
  )
  if (docEntry?.space.id) return docEntry.space.id
  const labelSpace = target.labels[HERDR_SPACE_LABEL]?.trim()
  return labelSpace || null
}

function findDeepestDocSpaceId(
  machineKey: string,
  cwd: string,
  snapshot?: HerdrSnapshot,
): string | null {
  const doc = snapshot?.docs?.[machineKey]
  if (!doc || !cwd) return null
  const liveSet = new Set<string>()
  for (const item of snapshot?.terminals ?? []) {
    if (item.state === 'live' && (item.machine ?? '') === machineKey) {
      liveSet.add(item.address)
    }
  }
  let best: { id: string; rootLen: number; hasLive: boolean } | null = null
  for (const space of doc.spaces) {
    const root = normalizeHerdrFolder(space.folder)
    if (!root || !isSameOrSubpath(cwd, root)) continue
    const hasLive = space.tabs.some((tab) =>
      tab.terminals.some((addr) => liveSet.has(addr)),
    )
    if (
      !best ||
      root.length > best.rootLen ||
      (root.length === best.rootLen && hasLive && !best.hasLive)
    ) {
      best = { id: space.id, rootLen: root.length, hasLive }
    }
  }
  return best?.id ?? null
}

/**
 * Resolves the terminal's single enclosing `<machineKey>::<spaceId>` key using the same
 * precedence as `buildHerdrSidebarModel`:
 * 1. Explicit `Herdr.app` doc membership or `herdr.space` label on the terminal
 * 2. Nearest ancestor's explicit space on the same machine
 * 3. Deepest matching `Herdr.app` doc space folder containment (self, then ancestor)
 * 4. Synthetic `folder:<cwd>` space (root ancestor or self)
 */
export function resolveHerdrTerminalSpaceKeys(
  terminal: HerdrTerminal,
  snapshot?: HerdrSnapshot,
): string[] {
  const machineKey = terminal.machine ?? ''
  const ownExplicit = findExplicitSpaceId(terminal, snapshot)
  if (ownExplicit) return [`${machineKey}::${ownExplicit}`]

  const byAddr = new Map<string, HerdrTerminal>()
  for (const item of snapshot?.terminals ?? []) {
    byAddr.set(item.address, item)
  }

  const chain: HerdrTerminal[] = [terminal]
  let cursor = terminal.parent
  const visited = new Set<string>([terminal.address])
  while (cursor && !visited.has(cursor)) {
    visited.add(cursor)
    const parent = byAddr.get(cursor)
    if (!parent || (parent.machine ?? '') !== machineKey) break
    const parentExplicit = findExplicitSpaceId(parent, snapshot)
    if (parentExplicit) return [`${machineKey}::${parentExplicit}`]
    chain.push(parent)
    cursor = parent.parent
  }

  for (const member of chain) {
    const cwd = normalizeHerdrFolder(member.foreground?.cwd || member.cwd)
    const deepest = findDeepestDocSpaceId(machineKey, cwd, snapshot)
    if (deepest) return [`${machineKey}::${deepest}`]
  }

  for (let idx = chain.length - 1; idx >= 0; idx -= 1) {
    const cwd = normalizeHerdrFolder(
      chain[idx]!.foreground?.cwd || chain[idx]!.cwd,
    )
    if (cwd) return [`${machineKey}::folder:${cwd}`]
  }

  return []
}

/** True when notifications for `terminal` are muted directly or via its resolved space. */
export function isHerdrTerminalMuted(
  terminal: HerdrTerminal,
  snapshot: HerdrSnapshot | undefined,
  settings: Pick<HerdrSettings, 'mutedTerminals' | 'mutedSpaces'>,
): boolean {
  if (settings.mutedTerminals.includes(terminal.address)) return true
  if (settings.mutedSpaces.length === 0) return false
  const mutedSpaceSet = new Set(settings.mutedSpaces)
  const spaceKeys = resolveHerdrTerminalSpaceKeys(terminal, snapshot)
  if (spaceKeys.some((key) => mutedSpaceSet.has(key))) return true
  const resolved = spaceKeys[0]
  const folderPrefix = `${terminal.machine ?? ''}::folder:`
  if (resolved?.startsWith(folderPrefix)) {
    const resolvedFolder = resolved.slice(folderPrefix.length)
    for (const key of settings.mutedSpaces) {
      if (!key.startsWith(folderPrefix)) continue
      const root = key.slice(folderPrefix.length)
      if (isSameOrSubpath(resolvedFolder, root)) return true
    }
  }
  return false
}

function terminalLabel(
  terminal: HerdrTerminal,
  snapshot?: HerdrSnapshot,
): string {
  const custom = terminal.labels[HERDR_TITLE_LABEL]?.trim()
  if (custom) return custom
  const docTitle = resolveHerdrDocTitle(terminal, snapshot)
  if (docTitle) return docTitle
  const sessionTitle = snapshot?.sessionTitles?.[terminal.address]?.trim()
  if (sessionTitle) return sessionTitle
  const title = terminal.title.trim()
  if (title) return title
  const name = terminal.name?.trim()
  if (name) return name
  const cwd = (terminal.foreground?.cwd || terminal.cwd).replace(/\/+$/, '')
  const base = cwd.slice(cwd.lastIndexOf('/') + 1)
  return base || terminal.address
}

function basenameOfFolder(folder: string | null | undefined): string {
  const normalized = normalizeHerdrFolder(folder)
  if (!normalized || normalized === '/') return ''
  const idx = normalized.lastIndexOf('/')
  return idx >= 0 ? normalized.slice(idx + 1) : normalized
}

function resolveHerdrSpaceDisplayName(
  terminal: HerdrTerminal,
  snapshot?: HerdrSnapshot,
): string {
  const key = resolveHerdrTerminalSpaceKeys(terminal, snapshot)[0]
  if (key) {
    const sep = key.indexOf('::')
    if (sep >= 0) {
      const machineKey = key.slice(0, sep)
      const spaceId = key.slice(sep + 2)
      if (spaceId.startsWith('folder:')) {
        const base = basenameOfFolder(spaceId.slice(7))
        if (base) return base
      } else {
        const docSpace = snapshot?.docs?.[machineKey]?.spaces.find(
          (space) => space.id === spaceId,
        )
        if (docSpace?.name?.trim()) return docSpace.name.trim()
        const fromFolder = basenameOfFolder(docSpace?.folder)
        if (fromFolder) return fromFolder
      }
    }
  }
  return basenameOfFolder(terminal.foreground?.cwd || terminal.cwd)
}

function buildSubtitle(
  terminal: HerdrTerminal,
  engine: NotificationHudEngine,
  rawEngine: string | null | undefined,
  snapshot: HerdrSnapshot | undefined,
  locale: SupportedLocale,
): string {
  const engineName = hudEngineDisplayName(engine, rawEngine, locale)
  const spaceName = resolveHerdrSpaceDisplayName(terminal, snapshot)
  const machine = terminal.machine?.trim() ?? ''
  if (machine && spaceName) return `${machine} / ${spaceName} · ${engineName}`
  if (spaceName) return `${spaceName} · ${engineName}`
  if (machine) return `${machine} · ${engineName}`
  return engineName
}

export function buildHerdrNotificationPayload(
  terminal: HerdrTerminal,
  alertState: HerdrNotificationState,
  silent: boolean,
  snapshot?: HerdrSnapshot,
  preview?: string,
  locale: SupportedLocale = DEFAULT_LOCALE,
): HerdrNotificationPayload {
  const t = createTranslator(locale)
  const label = terminalLabel(terminal, snapshot)
  const cardTitle = stripHudTitlePrefix(label) || label
  const rawEngine =
    terminal.engine || terminal.status?.app || terminal.foreground?.name
  const engine = resolveHudEngine(rawEngine)
  const subtitle = buildSubtitle(terminal, engine, rawEngine, snapshot, locale)
  const stateLabel = defaultHudStateLabel(alertState, locale)
  const previewText = formatNotificationPreview(preview ?? '')
  const fallbackStatus = formatNotificationPreview(
    terminal.status?.msg?.trim() || terminal.status?.title?.trim() || '',
  )

  if (alertState === 'done') {
    return {
      address: terminal.address,
      state: 'done',
      title: t('main.herdrNotify.finishedTitle', { label }),
      cardTitle,
      body:
        previewText || fallbackStatus || t('main.herdrNotify.finishedFallback'),
      subtitle,
      engine,
      stateLabel,
      silent,
    }
  }
  if (alertState === 'error') {
    return {
      address: terminal.address,
      state: 'error',
      title: t('main.herdrNotify.errorTitle', { label }),
      cardTitle,
      body:
        previewText || fallbackStatus || t('main.herdrNotify.errorFallback'),
      subtitle,
      engine,
      stateLabel,
      silent,
    }
  }
  const title =
    terminal.status?.kind === 'auth'
      ? t('main.herdrNotify.authTitle', { label })
      : terminal.status?.kind === 'question'
        ? t('main.herdrNotify.questionTitle', { label })
        : t('main.herdrNotify.needsInputTitle', { label })
  return {
    address: terminal.address,
    state: 'blocked',
    title,
    cardTitle,
    body:
      previewText || fallbackStatus || t('main.herdrNotify.blockedFallback'),
    subtitle,
    engine,
    stateLabel,
    silent,
  }
}
