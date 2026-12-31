/**
 * Async, shell-free Tailscale Serve manager for private Tailnet HTTPS proxying
 * of the embedded Mobile Host Bridge (`--https=8443` -> `http://127.0.0.1:<port>`).
 * Strictly private Tailnet-only: never invokes Funnel and never touches port 443.
 */

import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { parseTailscaleServeUrl } from '../../bridge/pair-model.ts'
import { BRIDGE_DEFAULT_PORT } from '../../bridge/protocol.ts'
import type { MobileBridgeTailscaleState } from '../../shared/mobile-bridge.ts'
import { getMainTranslator } from '../i18n.ts'

export const DEFAULT_TAILSCALE_HTTPS_PORT = 8443
const INSPECT_TIMEOUT_MS = 4_000
const MUTATE_TIMEOUT_MS = 8_000
const MAX_BUFFER_BYTES = 1024 * 1024
const MAC_TAILSCALE_APP_BIN =
  '/Applications/Tailscale.app/Contents/MacOS/Tailscale'

type TailscaleExecResult = {
  stdout: string
  stderr: string
}

export type TailscaleExecFn = (
  file: string,
  args: readonly string[],
  options: { timeoutMs: number },
) => Promise<TailscaleExecResult>

export type TailscaleServeOptions = {
  httpsPort?: number
  exec?: TailscaleExecFn
}

function assertValidPort(port: number, label: string): number {
  if (!Number.isInteger(port) || port < 1 || port > 65_535) {
    throw new RangeError(`Invalid ${label}: ${String(port)}`)
  }
  return port
}

function assertPrivateHttpsPort(httpsPort: number): number {
  const valid = assertValidPort(httpsPort, 'Tailscale HTTPS port')
  if (valid === 443) {
    throw new RangeError(
      'Refusing to modify Tailscale Serve port 443; use a dedicated private port such as 8443.',
    )
  }
  return valid
}

function runExecFile(
  file: string,
  args: readonly string[],
  timeoutMs: number,
): Promise<TailscaleExecResult> {
  return new Promise((resolve, reject) => {
    execFile(
      file,
      [...args],
      {
        shell: false,
        timeout: timeoutMs,
        encoding: 'utf8',
        maxBuffer: MAX_BUFFER_BYTES,
      },
      (error, stdout, stderr) => {
        if (!error) {
          resolve({ stdout: stdout ?? '', stderr: stderr ?? '' })
          return
        }
        const attached = error as NodeJS.ErrnoException & {
          stdout?: string
          stderr?: string
        }
        attached.stdout = stdout ?? ''
        attached.stderr = stderr ?? ''
        reject(attached)
      },
    )
  })
}

const defaultTailscaleExec: TailscaleExecFn = async (file, args, options) => {
  try {
    return await runExecFile(file, args, options.timeoutMs)
  } catch (error) {
    if (
      file === 'tailscale' &&
      process.platform === 'darwin' &&
      (error as NodeJS.ErrnoException)?.code === 'ENOENT' &&
      existsSync(MAC_TAILSCALE_APP_BIN)
    ) {
      return runExecFile(MAC_TAILSCALE_APP_BIN, args, options.timeoutMs)
    }
    throw error
  }
}

function formatTailscaleError(error: unknown): {
  code?: string
  message: string
} {
  const t = getMainTranslator()
  if (error instanceof Error) {
    const err = error as NodeJS.ErrnoException & {
      stderr?: string
      killed?: boolean
    }
    if (err.code === 'ENOENT') {
      return {
        code: 'ENOENT',
        message: t('main.tailscale.notFound'),
      }
    }
    if (err.killed) {
      return {
        code: 'ETIMEDOUT',
        message: t('main.tailscale.timeout'),
      }
    }
    const stderr = typeof err.stderr === 'string' ? err.stderr.trim() : ''
    return {
      code: err.code,
      message: stderr || err.message || t('main.tailscale.commandFailed'),
    }
  }
  return { message: String(error) }
}

function extractUrlPort(url: string, fallback: number): number {
  try {
    const parsed = new URL(url)
    if (parsed.port) {
      const n = Number.parseInt(parsed.port, 10)
      if (Number.isInteger(n) && n >= 1 && n <= 65_535) return n
    }
    if (parsed.protocol === 'https:') return 443
    if (parsed.protocol === 'http:') return 80
  } catch {
    // Keep fallback port when URL parsing fails.
  }
  return fallback
}

/**
 * Inspects `tailscale serve status --json` for an active Tailnet-private HTTPS
 * proxy targeting `127.0.0.1:<port>` (ignoring public Funnel entries).
 */
export async function inspectTailscaleServe(
  port: number,
  options: TailscaleServeOptions = {},
): Promise<MobileBridgeTailscaleState> {
  const validPort = assertValidPort(port, 'bridge port')
  const httpsPort = assertPrivateHttpsPort(
    options.httpsPort ?? DEFAULT_TAILSCALE_HTTPS_PORT,
  )
  const exec = options.exec ?? defaultTailscaleExec

  try {
    const { stdout } = await exec('tailscale', ['serve', 'status', '--json'], {
      timeoutMs: INSPECT_TIMEOUT_MS,
    })
    const httpsUrl = parseTailscaleServeUrl(stdout, validPort)
    if (httpsUrl) {
      const detectedPort = extractUrlPort(httpsUrl, httpsPort)
      return {
        status: 'connected',
        httpsUrl,
        httpsPort: detectedPort,
        canDisable: detectedPort === httpsPort && detectedPort !== 443,
      }
    }
    return {
      status: 'not_configured',
      httpsUrl: null,
      httpsPort,
      canDisable: false,
    }
  } catch (error) {
    const formatted = formatTailscaleError(error)
    return {
      status: 'unavailable',
      httpsUrl: null,
      httpsPort,
      canDisable: false,
      error: formatted.message,
    }
  }
}

async function runTailscaleServeCommand(
  port: number,
  httpsPort: number,
  options: Omit<TailscaleServeOptions, 'httpsPort'>,
  buildArgs: (validPort: number, validHttpsPort: number) => readonly string[],
  errorLabel: string,
): Promise<MobileBridgeTailscaleState> {
  const validPort = assertValidPort(port, 'bridge port')
  const validHttpsPort = assertPrivateHttpsPort(httpsPort)
  const exec = options.exec ?? defaultTailscaleExec

  try {
    await exec('tailscale', buildArgs(validPort, validHttpsPort), {
      timeoutMs: MUTATE_TIMEOUT_MS,
    })
  } catch (error) {
    const formatted = formatTailscaleError(error)
    throw new Error(
      `Failed to ${errorLabel} on :${validHttpsPort}: ${formatted.message}`,
      { cause: error },
    )
  }

  return inspectTailscaleServe(validPort, { httpsPort: validHttpsPort, exec })
}

/**
 * Configures a strictly private Tailscale Serve HTTPS proxy on `httpsPort`
 * (default `8443`) forwarding to `http://127.0.0.1:<port>`, then re-inspects
 * `tailscale serve status --json` to verify the active URL.
 */
export async function enableTailscaleServe(
  port: number,
  httpsPort = DEFAULT_TAILSCALE_HTTPS_PORT,
  options: Omit<TailscaleServeOptions, 'httpsPort'> = {},
): Promise<MobileBridgeTailscaleState> {
  const verified = await runTailscaleServeCommand(
    port,
    httpsPort,
    options,
    (validPort, validHttpsPort) => [
      'serve',
      '--bg',
      `--https=${validHttpsPort}`,
      `http://127.0.0.1:${validPort}`,
    ],
    'enable private Tailscale HTTPS',
  )
  if (verified.status !== 'connected' || !verified.httpsUrl) {
    throw new Error(
      verified.error ||
        `Tailscale Serve finished, but no private HTTPS proxy targeting 127.0.0.1:${port} was detected.`,
    )
  }
  return verified
}

/**
 * Disables the private Tailscale Serve HTTPS proxy on `httpsPort` (default `8443`)
 * without touching port 443 or other proxies, then re-inspects status.
 */
export async function disableTailscaleServe(
  port: number = BRIDGE_DEFAULT_PORT,
  httpsPort = DEFAULT_TAILSCALE_HTTPS_PORT,
  options: Omit<TailscaleServeOptions, 'httpsPort'> = {},
): Promise<MobileBridgeTailscaleState> {
  return runTailscaleServeCommand(
    port,
    httpsPort,
    options,
    (_validPort, validHttpsPort) => [
      'serve',
      `--https=${validHttpsPort}`,
      'off',
    ],
    'disable Tailscale Serve',
  )
}
