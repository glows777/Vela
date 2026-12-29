/**
 * Discovery and invocation of the `herdr-app` CLI for `Open in Herdr ↗`.
 * Checks explicit install locations so packaged macOS `.app` builds do not
 * depend on login-shell `PATH`.
 */

import { execFile } from 'node:child_process'
import { accessSync, constants, statSync } from 'node:fs'
import { homedir } from 'node:os'
import path from 'node:path'
import {
  findHerdrDocEntry,
  HERDR_TITLE_LABEL,
  type HerdrSnapshot,
  type HerdrTerminal,
} from '../../shared/herdr.ts'
import { isBridgeTerminalAddress } from '../../shared/remote-hosts.ts'

const MAX_ADDRESS_LENGTH = 256
const MAX_TITLE_LENGTH = 120
const DEFAULT_OPEN_TIMEOUT_MS = 5_000
const DEFAULT_RENAME_TIMEOUT_MS = 3_000
const MACOS_APP_BINARY = '/Applications/Herdr.app/Contents/MacOS/herdr-app'
// biome-ignore lint/suspicious/noControlCharactersInRegex: reject NUL and C0 controls in terminal addresses
const CONTROL_CHARS = /[\x00-\x1f\x7f]/
// biome-ignore lint/suspicious/noControlCharactersInRegex: strip C0/DEL control chars from custom titles
const CONTROL_CHARS_GLOBAL = /[\x00-\x1f\x7f]/g

export type FindHerdrAppOptions = {
  home?: string
  env?: Record<string, string | undefined>
  /** Override macOS app bundle location (primarily for tests). */
  appBinaryPath?: string
}

type ExecFileFn = (
  file: string,
  args: readonly string[],
  options: { timeout: number },
  callback: (error: Error | null, stdout: string, stderr: string) => void,
) => void

export type OpenInHerdrOptions = FindHerdrAppOptions & {
  binaryPath?: string
  timeoutMs?: number
  execFileFn?: ExecFileFn
}

function isExecutableFile(candidate: string): boolean {
  try {
    const stats = statSync(candidate)
    if (!stats.isFile()) return false
    accessSync(candidate, constants.X_OK)
    return true
  } catch {
    return false
  }
}

/** Validates a Herdr terminal address before passing it to `herdr-app`. */
export function validateHerdrAddress(address: string): string {
  if (typeof address !== 'string') {
    throw new TypeError('Herdr terminal address must be a string')
  }
  if (
    address.length === 0 ||
    address.length > MAX_ADDRESS_LENGTH ||
    CONTROL_CHARS.test(address) ||
    address.startsWith('-')
  ) {
    throw new TypeError('Invalid Herdr terminal address')
  }
  return address
}

/**
 * Resolves the `herdr-app` executable path without relying on macOS GUI `PATH`:
 * 1. `~/.local/bin/herdr-app`
 * 2. `/Applications/Herdr.app/Contents/MacOS/herdr-app`
 * 3. `PATH` entries
 */
export function findHerdrAppBinary(
  options: FindHerdrAppOptions = {},
): string | null {
  const home = options.home ?? homedir()
  const env = options.env ?? process.env
  const candidates: string[] = [
    path.join(home, '.local', 'bin', 'herdr-app'),
    options.appBinaryPath ?? MACOS_APP_BINARY,
  ]
  const pathEnv = env.PATH ?? ''
  if (pathEnv) {
    for (const dir of pathEnv.split(path.delimiter)) {
      if (dir) candidates.push(path.join(dir, 'herdr-app'))
    }
  }
  const seen = new Set<string>()
  for (const candidate of candidates) {
    if (seen.has(candidate)) continue
    seen.add(candidate)
    if (isExecutableFile(candidate)) return candidate
  }
  return null
}

/** Returns whether `herdr-app` is installed and executable on this machine. */
export function isHerdrAppAvailable(options?: FindHerdrAppOptions): boolean {
  return findHerdrAppBinary(options) !== null
}

/** Focuses a local or remote terminal inside `Herdr.app` via strict `argv`. */
export async function openTerminalInHerdr(
  address: string,
  options: OpenInHerdrOptions = {},
): Promise<void> {
  const validAddress = validateHerdrAddress(address)
  if (isBridgeTerminalAddress(validAddress)) {
    throw new Error(
      'Cannot open a remote host bridge terminal in local Herdr.app',
    )
  }
  const binary = options.binaryPath ?? findHerdrAppBinary(options)
  if (!binary) {
    throw new Error('Herdr.app is not installed on this computer')
  }
  const timeout = options.timeoutMs ?? DEFAULT_OPEN_TIMEOUT_MS
  const runExec: ExecFileFn =
    options.execFileFn ??
    ((file, args, opts, cb) => {
      execFile(file, [...args], { timeout: opts.timeout }, cb)
    })

  await new Promise<void>((resolve, reject) => {
    runExec(
      binary,
      ['do', 'agent.focus', '--terminal', validAddress],
      { timeout },
      (error, _stdout, stderr) => {
        if (!error) {
          resolve()
          return
        }
        const detail = stderr.trim() || error.message
        reject(new Error(`Could not open terminal in Herdr: ${detail}`))
      },
    )
  })
}

/** Sanitizes a custom terminal title: collapses newlines/tabs, strips control chars, caps at 120 chars. */
export function sanitizeHerdrTitle(raw: string): string {
  if (typeof raw !== 'string') {
    throw new TypeError('Herdr terminal title must be a string')
  }
  return raw
    .replace(/[\r\n\t]+/g, ' ')
    .replace(CONTROL_CHARS_GLOBAL, '')
    .trim()
    .slice(0, MAX_TITLE_LENGTH)
}

function isSafePaneId(paneId: string): boolean {
  return (
    paneId.length > 0 &&
    paneId.length <= MAX_ADDRESS_LENGTH &&
    !CONTROL_CHARS.test(paneId) &&
    !paneId.startsWith('-')
  )
}

/**
 * Best-effort sync of a pane title to a running `Herdr.app` instance via strict `argv`.
 * Never uses a shell, never mutates `doc.set`, and swallows errors when `Herdr.app` is absent or closed.
 */
async function syncPaneRenameToHerdrApp(
  paneId: string,
  title: string,
  options: OpenInHerdrOptions = {},
): Promise<void> {
  if (!isSafePaneId(paneId)) return
  const binary = options.binaryPath ?? findHerdrAppBinary(options)
  if (!binary) return
  const timeout = options.timeoutMs ?? DEFAULT_RENAME_TIMEOUT_MS
  const runExec: ExecFileFn =
    options.execFileFn ??
    ((file, args, opts, cb) => {
      execFile(file, [...args], { timeout: opts.timeout }, cb)
    })

  await new Promise<void>((resolve) => {
    try {
      runExec(
        binary,
        ['do', 'pane.rename', JSON.stringify({ pane: paneId, name: title })],
        { timeout },
        () => resolve(),
      )
    } catch {
      resolve()
    }
  })
}

export type HerdrRenameClient = {
  getSnapshot(): Pick<HerdrSnapshot, 'docs' | 'herdrAppAvailable'>
  label(
    terminal: string,
    labels: Record<string, string>,
  ): Promise<HerdrTerminal>
}

/**
 * Persists a custom terminal title in `vela.title` (`""` clears it) and, when `Herdr.app`
 * is available with a known `paneId`, fires a best-effort `herdr-app do pane.rename`.
 */
export async function renameHerdrTerminal(
  client: HerdrRenameClient,
  address: string,
  rawTitle: string,
  options: OpenInHerdrOptions = {},
): Promise<HerdrTerminal> {
  const validAddress = validateHerdrAddress(address)
  const trimmed = sanitizeHerdrTitle(rawTitle)
  const updated = await client.label(validAddress, {
    [HERDR_TITLE_LABEL]: trimmed,
  })
  const snapshot = client.getSnapshot()
  if (snapshot.herdrAppAvailable || options.binaryPath) {
    // Only look up paneId in the local Herdr.app doc (`docs['']`) so remote pane IDs
    // from `docs[machine]` never collide with and rename an unrelated local pane.
    const entry = findHerdrDocEntry(validAddress, null, snapshot.docs, true)
    const paneId = entry?.pane?.paneId?.trim() ?? ''
    if (paneId) {
      await syncPaneRenameToHerdrApp(paneId, trimmed, options)
    }
  }
  return updated
}

/** Validates a `Herdr.app` space ID (`<spaceId>` local or `<machine>/<spaceId>` remote). */
export function validateHerdrSpaceId(spaceId: string): string {
  if (typeof spaceId !== 'string') {
    throw new TypeError('Herdr space ID must be a string')
  }
  const trimmed = spaceId.trim()
  if (
    trimmed.length === 0 ||
    trimmed.length > MAX_ADDRESS_LENGTH ||
    CONTROL_CHARS.test(trimmed) ||
    trimmed.startsWith('-') ||
    trimmed.startsWith('folder:')
  ) {
    throw new TypeError('Invalid Herdr space ID')
  }
  return trimmed
}

/**
 * Renames a real `Herdr.app` space via strict argv (`herdr-app do space.rename`).
 * Never uses a shell and never mutates `doc.set`. Passing an empty name restores
 * automatic folder-based naming in `Herdr.app`.
 */
export async function renameHerdrSpace(
  spaceId: string,
  rawName: string,
  options: OpenInHerdrOptions = {},
): Promise<void> {
  const validId = validateHerdrSpaceId(spaceId)
  const name = sanitizeHerdrTitle(rawName)
  const binary = options.binaryPath ?? findHerdrAppBinary(options)
  if (!binary) {
    throw new Error('Herdr.app is not installed on this computer')
  }
  const timeout = options.timeoutMs ?? DEFAULT_OPEN_TIMEOUT_MS
  const runExec: ExecFileFn =
    options.execFileFn ??
    ((file, args, opts, cb) => {
      execFile(file, [...args], { timeout: opts.timeout }, cb)
    })

  await new Promise<void>((resolve, reject) => {
    runExec(
      binary,
      ['do', 'space.rename', JSON.stringify({ id: validId, name })],
      { timeout },
      (error, _stdout, stderr) => {
        if (!error) {
          resolve()
          return
        }
        const detail = stderr.trim() || error.message
        reject(new Error(`Could not rename space in Herdr: ${detail}`))
      },
    )
  })
}
