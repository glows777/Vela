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
  type HerdrSettings,
  type HerdrSnapshot,
  type HerdrTerminal,
} from '../../shared/herdr.ts'
import {
  DEFAULT_LOCALE,
  type SupportedLocale,
} from '../../shared/i18n/index.ts'
import {
  PROJECT_LABEL_KEY,
  PROJECT_ROLE_LABEL_KEY,
} from '../../shared/projects.ts'
import {
  HUD_PREVIEW_TIMEOUT_MS,
  resolveWithTimeout,
  shouldSuppressNotifications,
} from '../notification-hud-model.ts'
import {
  buildHerdrNotificationPayload,
  type HerdrNotificationPayload,
  type HerdrNotificationState,
  isHerdrTerminalMuted,
  resolveHerdrTerminalSpaceKeys,
} from './notifications-format.ts'
import { normalizeRelativeResetText } from './snooze-parse.ts'
import {
  type TerminalLifecycleEvent,
  updateConnectedMachines,
} from './terminal-lifecycle/index.ts'

export {
  type HerdrNotificationPayload,
  type HerdrNotificationState,
  isHerdrTerminalMuted,
  resolveHerdrTerminalSpaceKeys,
}

const execFileAsync = promisify(execFile)
const LSAPPINFO_PATH = '/usr/bin/lsappinfo'
const LSAPPINFO_TIMEOUT_MS = 500
const ASN_TOKEN_RE = /^ASN:0x[0-9a-f]+-0x[0-9a-f]+:?$/i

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
  errorKey?: string
  snoozedSuppressed?: boolean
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

const MAX_REMEMBERED_ALERTS = 512

function errorFingerprintOf(terminal: HerdrTerminal): string {
  const raw = [terminal.status?.msg, terminal.status?.title]
    .filter((part): part is string => Boolean(part?.trim()))
    .join(' — ')
  return normalizeRelativeResetText(raw) || 'error'
}

function alertKeyOf(
  alertState: HerdrNotificationState,
  terminal: HerdrTerminal,
): string {
  if (alertState === 'error') {
    return `error:${terminal.created_ms}:${terminal.turn}:${errorFingerprintOf(terminal)}`
  }
  return `${alertState}:${terminal.created_ms}:${terminal.status_ms ?? ''}:${terminal.turn}`
}

function rememberBounded<K, V>(map: Map<K, V>, key: K, value: V): void {
  map.delete(key)
  map.set(key, value)
  while (map.size > MAX_REMEMBERED_ALERTS) {
    const oldest = map.keys().next().value
    if (oldest === undefined) break
    map.delete(oldest)
  }
}

export class HerdrNotificationController {
  private readonly prevStates = new Map<string, PrevTerminalState>()
  private readonly notifiedKeys = new Map<string, string>()
  private readonly lastNotifiedErrors = new Map<
    string,
    { createdMs: number; fingerprint: string }
  >()
  private readonly connectedMachines = new Set<string>()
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

  /** Atomically clears all remembered alert state and active cards for a removed terminal. */
  forgetTerminal(address: string): void {
    this.prevStates.delete(address)
    this.notifiedKeys.delete(address)
    this.lastNotifiedErrors.delete(address)
    this.dismissTerminal(address)
  }

  /** Observes unified lifecycle bus events (`snoozed` dismiss, removal teardown, and reconciled snapshots). */
  observeLifecycleEvent(event: TerminalLifecycleEvent): void {
    if (this.disposed) return
    if (event.type === 'phase_changed' && event.phase === 'snoozed') {
      this.dismissTerminal(event.address)
      return
    }
    if (event.type === 'terminal_removed') {
      this.forgetTerminal(event.address)
      return
    }
    if (event.type === 'snapshot_reconciled') {
      this.observeSnapshot(event.snapshot)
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
      this.connectedMachines.clear()
      return
    }

    const isBaseline = !this.wasConnected
    this.wasConnected = true
    const reconnectedMachines = updateConnectedMachines(
      snapshot.machines,
      this.connectedMachines,
      isBaseline,
    )
    const settings = this.currentSettings()

    const seenAddresses = new Set<string>()
    for (const terminal of snapshot.terminals) {
      // Worker threads and archived mains are managed by ProjectRuntime;
      // live project Main Coordinators (`vela.role === 'main'`) keep physical
      // `blocked`/`error` fallback alerts while suppressing raw turn-complete
      // alerts so silent `no_reply_needed` turns never pop noisy HUD cards.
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
        ...(currentState === 'error'
          ? { errorKey: alertKeyOf('error', terminal) }
          : {}),
      })

      if (currentState === 'blocked' || currentState === 'error') {
        if (
          snapshot.snoozed?.[terminal.address] ||
          this.options.isTerminalSnoozed?.(terminal.address)
        ) {
          this.prevStates.set(terminal.address, {
            state: currentState,
            statusMs: terminal.status_ms,
            turn: terminal.turn,
            ...(currentState === 'error'
              ? { errorKey: alertKeyOf('error', terminal) }
              : {}),
            snoozedSuppressed: true,
          })
          this.dismissTerminal(terminal.address)
          continue
        }
        const key = alertKeyOf(currentState, terminal)
        const terminalBaseline =
          isBaseline ||
          Boolean(terminal.machine && reconnectedMachines.has(terminal.machine))
        if (terminalBaseline) {
          // Seed baseline on initial connect or remote-machine reconnect so existing prompts never spam.
          rememberBounded(this.notifiedKeys, terminal.address, key)
          if (currentState === 'error') {
            rememberBounded(this.lastNotifiedErrors, terminal.address, {
              createdMs: terminal.created_ms,
              fingerprint: errorFingerprintOf(terminal),
            })
          }
          continue
        }

        if (currentState === 'error') {
          const prevErr = this.lastNotifiedErrors.get(terminal.address)
          if (
            prevErr &&
            prevErr.createdMs === terminal.created_ms &&
            prevErr.fingerprint === errorFingerprintOf(terminal)
          ) {
            rememberBounded(this.notifiedKeys, terminal.address, key)
            continue
          }
        }

        if (this.notifiedKeys.get(terminal.address) === key) continue
        const transitioned =
          !prev ||
          prev.snoozedSuppressed === true ||
          prev.state !== currentState ||
          prev.statusMs !== terminal.status_ms ||
          prev.turn !== terminal.turn ||
          (currentState === 'error' && prev.errorKey !== key)
        if (!transitioned) continue

        rememberBounded(this.notifiedKeys, terminal.address, key)
        void this.maybeNotify(terminal, currentState, snapshot, prev?.state)
        continue
      }

      if (
        currentState === 'done' ||
        currentState === 'idle' ||
        currentState === 'finished'
      ) {
        this.lastNotifiedErrors.delete(terminal.address)
        if (this.notifiedKeys.get(terminal.address)?.startsWith('error:')) {
          this.notifiedKeys.delete(terminal.address)
        }
      }

      const completedTurn =
        !isBaseline &&
        !projectSlug &&
        settings.notifyOnTurnComplete &&
        terminal.state === 'live' &&
        prev?.state === 'working' &&
        (currentState === 'done' || currentState === 'idle')
      if (completedTurn) {
        const key = alertKeyOf('done', terminal)
        if (this.notifiedKeys.get(terminal.address) !== key) {
          rememberBounded(this.notifiedKeys, terminal.address, key)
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
      }
    }
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.prevStates.clear()
    this.notifiedKeys.clear()
    this.lastNotifiedErrors.clear()
    this.connectedMachines.clear()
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

    if (alertState === 'error') {
      const errorKey = alertKeyOf('error', terminal)
      if (
        this.options.isTerminalSnoozed?.(terminal.address) ||
        this.prevStates.get(terminal.address)?.errorKey !== errorKey
      ) {
        return
      }
      const fp = errorFingerprintOf(terminal)
      const prevErr = this.lastNotifiedErrors.get(terminal.address)
      if (
        prevErr &&
        prevErr.createdMs === terminal.created_ms &&
        prevErr.fingerprint === fp
      ) {
        return
      }
      rememberBounded(this.lastNotifiedErrors, terminal.address, {
        createdMs: terminal.created_ms,
        fingerprint: fp,
      })
    }
    this.dismissTerminal(terminal.address)
    const payload = buildHerdrNotificationPayload(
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
