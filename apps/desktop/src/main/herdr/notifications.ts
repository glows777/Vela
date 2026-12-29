/**
 * Deduped native desktop notifications for Herdr terminals entering `blocked`, `error`,
 * or completing a turn (`working` -> `done` / `idle`), with per-terminal and per-space mute.
 * Pure Node (no direct `electron` import) so transitions, suppression, and click navigation
 * can be verified directly under Bun. Uses `/usr/bin/lsappinfo` via `execFile` on macOS
 * (no shell, no Apple Events permission prompt) to detect when `Herdr.app` is frontmost.
 */

import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import {
  DEFAULT_HERDR_SETTINGS,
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
  PROJECT_LABEL_KEY,
  PROJECT_ROLE_LABEL_KEY,
} from '../../shared/projects.ts'
import {
  defaultHudStateLabel,
  formatNotificationPreview,
  HUD_PREVIEW_TIMEOUT_MS,
  hudEngineDisplayName,
  resolveHudEngine,
  resolveWithTimeout,
  shouldSuppressNotifications,
  stripHudTitlePrefix,
} from '../notification-hud-model.ts'

const execFileAsync = promisify(execFile)
const LSAPPINFO_PATH = '/usr/bin/lsappinfo'
const LSAPPINFO_TIMEOUT_MS = 500
const ASN_TOKEN_RE = /^ASN:0x[0-9a-f]+-0x[0-9a-f]+:?$/i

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

type HerdrNotificationPresenter = (
  payload: HerdrNotificationPayload,
  handlers: { onClick: () => void; onClose: () => void },
) => (() => void) | undefined

export type HerdrNotificationControllerOptions = {
  present: HerdrNotificationPresenter
  onNavigateTerminal: (address: string) => void
  isWindowFocused: () => boolean
  isMuted?: () => boolean
  isDisabled?: () => boolean
  isDedupEnabled?: () => boolean
  getLocale?: () => SupportedLocale
  getSettings?: () => HerdrSettings
  isHerdrFrontmost?: () => Promise<boolean>
  isTerminalSnoozed?: (address: string) => boolean
  awaitSnoozeCheck?: (address: string) => Promise<boolean>
  isTerminalActiveSubagents?: (address: string) => boolean
  awaitActiveSubagentsCheck?: (address: string) => Promise<boolean>
  classifyBlockedAlert?: (
    terminal: HerdrTerminal,
    snapshot?: HerdrSnapshot,
  ) => Promise<'blocked' | 'false-blocked-busy' | 'false-blocked-done'>
  resolvePreview?: (
    terminal: HerdrTerminal,
    alertState: HerdrNotificationState,
    snapshot?: HerdrSnapshot,
  ) => Promise<string | undefined>
  previewTimeoutMs?: number
  env?: Record<string, string | undefined>
}

type PrevTerminalState = {
  state: string
  statusMs: number | null
  turn: number
}

/** Parse `"LSDisplayName"="Herdr"` (or similar `lsappinfo info -only name` output). */
export function parseLsAppInfoName(stdout: string): string | null {
  const display = /"LSDisplayName"\s*=\s*"([^"]+)"/.exec(stdout)
  if (display?.[1]) return display[1].trim()
  const any = /"[^"]+"\s*=\s*"([^"]+)"/.exec(stdout)
  return any?.[1]?.trim() || null
}

/** Check whether `Herdr.app` is frontmost on macOS via `lsappinfo` (argv only, 500ms timeout). */
export async function isHerdrAppFrontmost(
  platform: NodeJS.Platform = process.platform,
  runExecFile: typeof execFileAsync = execFileAsync,
): Promise<boolean> {
  if (platform !== 'darwin') return false
  try {
    const front = await runExecFile(LSAPPINFO_PATH, ['front'], {
      timeout: LSAPPINFO_TIMEOUT_MS,
      encoding: 'utf8',
    })
    const asn = front.stdout.trim()
    if (!asn || !ASN_TOKEN_RE.test(asn)) return false
    const info = await runExecFile(
      LSAPPINFO_PATH,
      ['info', '-only', 'name', asn],
      { timeout: LSAPPINFO_TIMEOUT_MS, encoding: 'utf8' },
    )
    const name = parseLsAppInfoName(info.stdout)
    if (!name) return false
    const lower = name.toLowerCase()
    return lower === 'herdr' || lower === 'herdr.app'
  } catch {
    return false
  }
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

function buildPayload(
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

function alertKeyOf(
  alertState: HerdrNotificationState,
  terminal: HerdrTerminal,
): string {
  return `${alertState}:${terminal.status_ms ?? ''}:${terminal.turn}`
}

export class HerdrNotificationController {
  private readonly prevStates = new Map<string, PrevTerminalState>()
  private readonly notifiedKeys = new Map<string, string>()
  private readonly activeCleanups = new Set<() => void>()
  private readonly cleanupsByAddress = new Map<string, Set<() => void>>()
  private readonly isHerdrFrontmostFn: () => Promise<boolean>
  private readonly activeTerminals = new Set<string>()
  private wasConnected = false
  private disposed = false

  constructor(private readonly options: HerdrNotificationControllerOptions) {
    this.isHerdrFrontmostFn =
      options.isHerdrFrontmost ?? (() => isHerdrAppFrontmost())
  }

  setActiveTerminal(address: string | null): void {
    this.activeTerminals.clear()
    if (address !== null) this.activeTerminals.add(address)
    this.dismissActiveTerminals()
  }

  setActiveTerminals(addresses: Iterable<string>): void {
    this.activeTerminals.clear()
    for (const address of addresses) {
      this.activeTerminals.add(address)
    }
    this.dismissActiveTerminals()
  }

  /** Dismisses lingering notifications for active terminals when the main window regains focus. */
  notifyWindowFocused(): void {
    this.dismissActiveTerminals()
  }

  /** Immediately dismisses any lingering notification cards for a specific terminal route. */
  dismissTerminal(address: string): void {
    const cleanups = this.cleanupsByAddress.get(address)
    if (!cleanups) return
    this.cleanupsByAddress.delete(address)
    for (const close of [...cleanups]) {
      this.activeCleanups.delete(close)
      try {
        close()
      } catch {
        // Best-effort cleanup during route auto-dismiss.
      }
    }
  }

  private dismissActiveTerminals(): void {
    if (this.disposed || this.activeTerminals.size === 0) return
    if (!this.options.isWindowFocused()) return
    for (const address of this.activeTerminals) {
      this.dismissTerminal(address)
    }
  }

  observeSnapshot(snapshot: HerdrSnapshot): void {
    if (this.disposed) return
    if (snapshot.connection !== 'connected') {
      this.wasConnected = false
      this.prevStates.clear()
      return
    }

    const isBaseline = !this.wasConnected
    this.wasConnected = true
    const settings = this.currentSettings()

    const seenAddresses = new Set<string>()
    for (const terminal of snapshot.terminals) {
      // Worker threads and archived mains are coalesced per-project by ProjectNotificationCoalescer;
      // live project Main Coordinators (`vela.role === 'main'`) keep direct HUD alerts.
      const projectSlug = terminal.labels[PROJECT_LABEL_KEY]?.trim()
      const projectRole = terminal.labels[PROJECT_ROLE_LABEL_KEY]?.trim()
      if (projectSlug && projectRole !== 'main') continue
      seenAddresses.add(terminal.address)
      const rawState =
        terminal.state === 'live' ? (terminal.status?.state ?? '') : 'finished'
      const hasActiveSubs =
        terminal.state === 'live' &&
        rawState !== 'blocked' &&
        rawState !== 'error' &&
        !snapshot.sleeping?.[terminal.address] &&
        !snapshot.snoozed?.[terminal.address] &&
        ((snapshot.activeSubagents?.[terminal.address]?.count ?? 0) > 0 ||
          this.options.isTerminalActiveSubagents?.(terminal.address) === true)
      const currentState = hasActiveSubs ? 'working' : rawState
      const prev = this.prevStates.get(terminal.address)
      this.prevStates.set(terminal.address, {
        state: currentState,
        statusMs: terminal.status_ms,
        turn: terminal.turn,
      })

      if (currentState === 'blocked' || currentState === 'error') {
        if (
          snapshot.snoozed?.[terminal.address] ||
          this.options.isTerminalSnoozed?.(terminal.address)
        ) {
          this.dismissTerminal(terminal.address)
          continue
        }
        const key = alertKeyOf(currentState, terminal)
        if (isBaseline) {
          // Seed baseline on initial connect/reconnect so existing prompts never spam.
          this.notifiedKeys.set(terminal.address, key)
          continue
        }

        if (this.notifiedKeys.get(terminal.address) === key) continue
        const transitioned =
          !prev ||
          prev.state !== currentState ||
          prev.statusMs !== terminal.status_ms ||
          prev.turn !== terminal.turn
        if (!transitioned) continue

        this.notifiedKeys.set(terminal.address, key)
        void this.maybeNotify(terminal, currentState, snapshot, prev?.state)
        continue
      }

      const completedTurn =
        !isBaseline &&
        settings.notifyOnTurnComplete &&
        terminal.state === 'live' &&
        prev?.state === 'working' &&
        (currentState === 'done' || currentState === 'idle')
      if (completedTurn) {
        const key = alertKeyOf('done', terminal)
        if (this.notifiedKeys.get(terminal.address) !== key) {
          this.notifiedKeys.set(terminal.address, key)
          void this.maybeNotify(terminal, 'done', snapshot)
        }
        continue
      }

      if (currentState === 'working' || currentState === 'finished') {
        this.notifiedKeys.delete(terminal.address)
      }
    }

    for (const address of [...this.prevStates.keys()]) {
      if (!seenAddresses.has(address)) {
        this.prevStates.delete(address)
        this.notifiedKeys.delete(address)
      }
    }
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.prevStates.clear()
    this.notifiedKeys.clear()
    this.activeTerminals.clear()
    for (const close of this.activeCleanups) {
      try {
        close()
      } catch {
        // Best-effort cleanup on app exit.
      }
    }
    this.activeCleanups.clear()
    this.cleanupsByAddress.clear()
  }

  private currentSettings(): HerdrSettings {
    return this.options.getSettings?.() ?? DEFAULT_HERDR_SETTINGS
  }

  private isDedupEnabled(): boolean {
    if (this.options.isDedupEnabled) return this.options.isDedupEnabled()
    return this.currentSettings().suppressWhenHerdrFrontmost
  }

  private isFocusingTerminal(address: string): boolean {
    return this.options.isWindowFocused() && this.activeTerminals.has(address)
  }

  private async maybeNotify(
    terminal: HerdrTerminal,
    initialAlertState: HerdrNotificationState,
    snapshot?: HerdrSnapshot,
    prevState?: string,
  ): Promise<void> {
    if (this.disposed) return
    if (this.options.isDisabled?.()) return
    if (shouldSuppressNotifications(this.options.env)) return
    if (this.isFocusingTerminal(terminal.address)) return
    let alertState = initialAlertState
    if (alertState === 'blocked' && this.options.classifyBlockedAlert) {
      const classified = await this.options
        .classifyBlockedAlert(terminal, snapshot)
        .catch(() => 'blocked' as const)
      if (this.disposed || this.isFocusingTerminal(terminal.address)) return
      if (classified === 'false-blocked-busy') {
        this.prevStates.set(terminal.address, {
          state: 'working',
          statusMs: terminal.status_ms,
          turn: terminal.turn,
        })
        this.notifiedKeys.delete(terminal.address)
        return
      }
      if (classified === 'false-blocked-done') {
        this.prevStates.set(terminal.address, {
          state: 'done',
          statusMs: terminal.status_ms,
          turn: terminal.turn,
        })
        if (
          prevState !== 'working' ||
          !this.currentSettings().notifyOnTurnComplete
        ) {
          return
        }
        const doneKey = alertKeyOf('done', terminal)
        if (this.notifiedKeys.get(terminal.address) === doneKey) return
        this.notifiedKeys.set(terminal.address, doneKey)
        alertState = 'done'
      }
    }
    if (alertState === 'blocked' || alertState === 'error') {
      if (
        snapshot?.snoozed?.[terminal.address] ||
        this.options.isTerminalSnoozed?.(terminal.address)
      ) {
        return
      }
      if (this.options.awaitSnoozeCheck) {
        const snoozedNow = await this.options
          .awaitSnoozeCheck(terminal.address)
          .catch(() => false)
        if (this.disposed || snoozedNow) return
      }
    }
    if (alertState === 'done') {
      if (
        (snapshot?.activeSubagents?.[terminal.address]?.count ?? 0) > 0 ||
        this.options.isTerminalActiveSubagents?.(terminal.address)
      ) {
        this.prevStates.set(terminal.address, {
          state: 'working',
          statusMs: terminal.status_ms,
          turn: terminal.turn,
        })
        this.notifiedKeys.delete(terminal.address)
        return
      }
      if (this.options.awaitActiveSubagentsCheck) {
        const subagentsActive = await this.options
          .awaitActiveSubagentsCheck(terminal.address)
          .catch(() => false)
        if (this.disposed) return
        if (subagentsActive) {
          this.prevStates.set(terminal.address, {
            state: 'working',
            statusMs: terminal.status_ms,
            turn: terminal.turn,
          })
          this.notifiedKeys.delete(terminal.address)
          return
        }
      }
    }
    const settings = this.currentSettings()
    if (isHerdrTerminalMuted(terminal, snapshot, settings)) return

    if (this.isDedupEnabled()) {
      const herdrFront = await this.isHerdrFrontmostFn().catch(() => false)
      if (this.disposed || herdrFront) return
      if (this.isFocusingTerminal(terminal.address)) return
    }

    let preview: string | undefined
    if (
      this.options.resolvePreview &&
      (alertState === 'done' || alertState === 'blocked')
    ) {
      preview = await resolveWithTimeout(
        () => this.options.resolvePreview!(terminal, alertState, snapshot),
        this.options.previewTimeoutMs ?? HUD_PREVIEW_TIMEOUT_MS,
      )
      if (this.disposed || this.isFocusingTerminal(terminal.address)) return
    }

    const payload = buildPayload(
      terminal,
      alertState,
      this.options.isMuted?.() === true,
      snapshot,
      preview,
      this.options.getLocale?.() ?? DEFAULT_LOCALE,
    )
    let cleanup: (() => void) | undefined
    const removeCleanup = () => {
      if (cleanup) {
        this.activeCleanups.delete(cleanup)
        const bucket = this.cleanupsByAddress.get(terminal.address)
        if (bucket) {
          bucket.delete(cleanup)
          if (bucket.size === 0) {
            this.cleanupsByAddress.delete(terminal.address)
          }
        }
        cleanup = undefined
      }
    }
    cleanup = this.options.present(payload, {
      onClick: () => {
        removeCleanup()
        if (!this.disposed) {
          this.options.onNavigateTerminal(terminal.address)
        }
      },
      onClose: removeCleanup,
    })
    if (cleanup) {
      this.activeCleanups.add(cleanup)
      let bucket = this.cleanupsByAddress.get(terminal.address)
      if (!bucket) {
        bucket = new Set()
        this.cleanupsByAddress.set(terminal.address, bucket)
      }
      bucket.add(cleanup)
    }
  }
}
