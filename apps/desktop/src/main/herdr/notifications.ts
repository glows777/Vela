/**
 * Deduped native desktop notifications for Herdr terminals entering `blocked` or `error`.
 * Pure Node (no direct `electron` import) so transitions, suppression, and click navigation
 * can be verified directly under Bun. Uses `/usr/bin/lsappinfo` via `execFile` on macOS
 * (no shell, no Apple Events permission prompt) to detect when `Herdr.app` is frontmost.
 */

import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import {
  HERDR_TITLE_LABEL,
  type HerdrSnapshot,
  type HerdrTerminal,
  resolveHerdrDocTitle,
} from '../../shared/herdr.ts'
import { shouldSuppressNotifications } from '../notifications-model.ts'

const execFileAsync = promisify(execFile)
const LSAPPINFO_PATH = '/usr/bin/lsappinfo'
const LSAPPINFO_TIMEOUT_MS = 500
const ASN_TOKEN_RE = /^ASN:0x[0-9a-f]+-0x[0-9a-f]+:?$/i

export type HerdrNotificationPayload = {
  address: string
  state: 'blocked' | 'error'
  title: string
  body: string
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
  isDedupEnabled?: () => boolean
  isHerdrFrontmost?: () => Promise<boolean>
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

function buildPayload(
  terminal: HerdrTerminal,
  alertState: 'blocked' | 'error',
  silent: boolean,
  snapshot?: HerdrSnapshot,
): HerdrNotificationPayload {
  const label = terminalLabel(terminal, snapshot)
  if (alertState === 'error') {
    return {
      address: terminal.address,
      state: 'error',
      title: `Agent error · ${label}`,
      body:
        terminal.status?.msg?.trim() ||
        terminal.status?.title?.trim() ||
        'Stopped with an error.',
      silent,
    }
  }
  const kindPrefix =
    terminal.status?.kind === 'auth'
      ? 'Sign-in required'
      : terminal.status?.kind === 'question'
        ? 'Question'
        : 'Needs your input'
  return {
    address: terminal.address,
    state: 'blocked',
    title: `${kindPrefix} · ${label}`,
    body:
      terminal.status?.msg?.trim() ||
      terminal.status?.title?.trim() ||
      'Waiting for your confirmation.',
    silent,
  }
}

function alertKeyOf(
  alertState: 'blocked' | 'error',
  terminal: HerdrTerminal,
): string {
  return `${alertState}:${terminal.status_ms ?? ''}:${terminal.turn}`
}

export class HerdrNotificationController {
  private readonly prevStates = new Map<string, PrevTerminalState>()
  private readonly notifiedKeys = new Map<string, string>()
  private readonly activeCleanups = new Set<() => void>()
  private readonly isHerdrFrontmostFn: () => Promise<boolean>
  private wasConnected = false
  private activeTerminal: string | null = null
  private disposed = false

  constructor(private readonly options: HerdrNotificationControllerOptions) {
    this.isHerdrFrontmostFn =
      options.isHerdrFrontmost ?? (() => isHerdrAppFrontmost())
  }

  setActiveTerminal(address: string | null): void {
    this.activeTerminal = address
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

    const seenAddresses = new Set<string>()
    for (const terminal of snapshot.terminals) {
      seenAddresses.add(terminal.address)
      const currentState =
        terminal.state === 'live' ? (terminal.status?.state ?? '') : 'finished'
      const prev = this.prevStates.get(terminal.address)
      this.prevStates.set(terminal.address, {
        state: currentState,
        statusMs: terminal.status_ms,
        turn: terminal.turn,
      })

      if (currentState !== 'blocked' && currentState !== 'error') {
        this.notifiedKeys.delete(terminal.address)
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
      void this.maybeNotify(terminal, currentState, snapshot)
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
    for (const close of this.activeCleanups) {
      try {
        close()
      } catch {
        // Best-effort cleanup on app exit.
      }
    }
    this.activeCleanups.clear()
  }

  private isFocusingTerminal(address: string): boolean {
    return this.options.isWindowFocused() && this.activeTerminal === address
  }

  private async maybeNotify(
    terminal: HerdrTerminal,
    alertState: 'blocked' | 'error',
    snapshot?: HerdrSnapshot,
  ): Promise<void> {
    if (this.disposed) return
    if (shouldSuppressNotifications(this.options.env)) return
    if (this.isFocusingTerminal(terminal.address)) return

    if (this.options.isDedupEnabled?.() !== false) {
      const herdrFront = await this.isHerdrFrontmostFn().catch(() => false)
      if (this.disposed || herdrFront) return
      if (this.isFocusingTerminal(terminal.address)) return
    }

    const payload = buildPayload(
      terminal,
      alertState,
      this.options.isMuted?.() === true,
      snapshot,
    )
    let cleanup: (() => void) | undefined
    const removeCleanup = () => {
      if (cleanup) {
        this.activeCleanups.delete(cleanup)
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
    }
  }
}
