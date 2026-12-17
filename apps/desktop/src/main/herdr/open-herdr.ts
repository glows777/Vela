/**
 * Discovery and invocation of the `herdr-app` CLI for `Open in Herdr ↗`.
 * Checks explicit install locations so packaged macOS `.app` builds do not
 * depend on login-shell `PATH`.
 */

import { execFile } from 'node:child_process'
import { accessSync, constants, statSync } from 'node:fs'
import { homedir } from 'node:os'
import path from 'node:path'

const MAX_ADDRESS_LENGTH = 256
const DEFAULT_OPEN_TIMEOUT_MS = 5_000
const MACOS_APP_BINARY = '/Applications/Herdr.app/Contents/MacOS/herdr-app'
// biome-ignore lint/suspicious/noControlCharactersInRegex: reject NUL and C0 controls in terminal addresses
const CONTROL_CHARS = /[\x00-\x1f\x7f]/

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
