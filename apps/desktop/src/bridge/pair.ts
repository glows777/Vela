/**
 * Pairing URI generator, Tailscale Serve URL auto-detection, and terminal QR
 * output for `bun run --cwd apps/desktop bridge:pair`.
 */

import { execFileSync } from 'node:child_process'
import { isRecord } from '../main/herdr/model.ts'
import {
  assertValidBindHostOption,
  detectTailscaleIpv4,
  isTailscaleIpv4,
  loadOrCreateBridgeConfig,
  rotateBridgeToken,
} from './auth.ts'
import { BRIDGE_DEFAULT_HOST, BRIDGE_DEFAULT_PORT } from './protocol.ts'
import { renderTerminalQr } from './qr.ts'

const TAILSCALE_TIMEOUT_MS = 2_500

type RunExecSync = (
  file: string,
  args: readonly string[],
  options: { timeout: number; encoding: 'utf8' },
) => string

export type DetectedBridgeEndpoint = {
  baseUrl: string
  via: 'explicit' | 'tailscale-serve' | 'tailscale-ip'
}

/** Normalizes a Bridge HTTP(S) base URL (strips trailing slashes, rejects credentials). */
export function normalizeBridgeBaseUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim()
  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch {
    throw new TypeError(`Invalid bridge base URL: "${rawUrl}"`)
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new TypeError(
      `Bridge URL must use https:// or http://, got "${parsed.protocol}"`,
    )
  }
  if (!parsed.hostname) {
    throw new TypeError(`Bridge URL is missing a host: "${rawUrl}"`)
  }
  if (parsed.username || parsed.password) {
    throw new TypeError('Bridge URL must not include embedded credentials')
  }
  let path = parsed.pathname.replace(/\/+$/, '')
  for (const suffix of ['/v1/ws', '/v1/health']) {
    if (path.endsWith(suffix)) {
      path = path.slice(0, -suffix.length).replace(/\/+$/, '')
      break
    }
  }
  parsed.pathname = path || '/'
  parsed.search = ''
  parsed.hash = ''
  const result = parsed.toString()
  return result.endsWith('/') && path === '' ? result.slice(0, -1) : result
}

/** Builds the locked `vela://pair?url=<encoded>&token=<token>&name=<encoded>` URI. */
export function buildPairingUri(input: {
  baseUrl: string
  token: string
  name: string
}): string {
  const baseUrl = normalizeBridgeBaseUrl(input.baseUrl)
  const token = input.token.trim()
  if (!token) throw new TypeError('Bridge token must not be empty')
  const name = input.name.trim() || new URL(baseUrl).hostname
  return `vela://pair?url=${encodeURIComponent(baseUrl)}&token=${encodeURIComponent(token)}&name=${encodeURIComponent(name)}`
}

function matchesLoopbackProxyTarget(proxy: string, port: number): boolean {
  const normalized = proxy.trim().replace(/\/+$/, '').toLowerCase()
  return (
    normalized === `http://127.0.0.1:${port}` ||
    normalized === `http://localhost:${port}` ||
    normalized === `http://[::1]:${port}`
  )
}

/**
 * Inspects `tailscale serve status --json` to find an active Tailnet-private
 * HTTPS proxy targeting `127.0.0.1:<port>` (ignores public Funnel endpoints).
 */
export function parseTailscaleServeUrl(
  statusJson: string,
  port: number,
): string | null {
  let parsed: unknown
  try {
    parsed = JSON.parse(statusJson)
  } catch {
    return null
  }
  if (!isRecord(parsed) || !isRecord(parsed.Web)) return null
  const allowFunnel = isRecord(parsed.AllowFunnel) ? parsed.AllowFunnel : {}

  for (const [hostPort, webConfig] of Object.entries(parsed.Web)) {
    if (allowFunnel[hostPort] === true) continue
    if (!isRecord(webConfig) || !isRecord(webConfig.Handlers)) continue
    for (const [mountPath, handler] of Object.entries(webConfig.Handlers)) {
      if (!isRecord(handler) || typeof handler.Proxy !== 'string') continue
      if (!matchesLoopbackProxyTarget(handler.Proxy, port)) continue
      const suffix = mountPath === '/' ? '' : mountPath.replace(/\/+$/, '')
      return normalizeBridgeBaseUrl(`https://${hostPort}${suffix}`)
    }
  }
  return null
}

export function detectPairingEndpoint(
  options: {
    explicitUrl?: string
    bindHost?: string
    port?: number
    runExec?: RunExecSync
  } = {},
): DetectedBridgeEndpoint {
  const port = options.port ?? BRIDGE_DEFAULT_PORT
  if (options.explicitUrl?.trim()) {
    return {
      baseUrl: normalizeBridgeBaseUrl(options.explicitUrl),
      via: 'explicit',
    }
  }
  const runExec: RunExecSync =
    options.runExec ??
    ((file, args, execOpts) => execFileSync(file, args, execOpts))
  const validatedHost = assertValidBindHostOption(options.bindHost)

  if (validatedHost === 'tailscale') {
    const ip = detectTailscaleIpv4(runExec)
    return { baseUrl: `http://${ip}:${port}`, via: 'tailscale-ip' }
  }
  if (isTailscaleIpv4(validatedHost)) {
    return { baseUrl: `http://${validatedHost}:${port}`, via: 'tailscale-ip' }
  }

  // Loopback bind: only reachable from mobile via a Tailscale Serve HTTPS proxy.
  try {
    const serveOut = runExec('tailscale', ['serve', 'status', '--json'], {
      timeout: TAILSCALE_TIMEOUT_MS,
      encoding: 'utf8',
    })
    const serveUrl = parseTailscaleServeUrl(serveOut, port)
    if (serveUrl) {
      return { baseUrl: serveUrl, via: 'tailscale-serve' }
    }
  } catch {
    // Fall through to actionable setup error below.
  }

  throw new Error(
    [
      `No active Tailscale Serve HTTPS proxy found for loopback bridge on ${validatedHost}:${port}.`,
      'Configure private HTTPS over Tailscale (recommended, no public Funnel):',
      `  tailscale serve --bg --https=8443 http://127.0.0.1:${port}`,
      'Or bind directly to your Tailscale IPv4 address:',
      `  bun run --cwd apps/desktop bridge --host tailscale --port ${port}`,
      `  bun run --cwd apps/desktop bridge:pair --host tailscale --port ${port}`,
      'Or pass an explicit reachable URL with --url <https://...>.',
    ].join('\n'),
  )
}

export function formatPairingInstructions(input: {
  uri: string
  endpoint: DetectedBridgeEndpoint
  serverName: string
  port: number
  includeQr?: boolean
}): string {
  const lines: string[] = [
    `Vela Host Bridge Pairing (${input.serverName})`,
    `Endpoint: ${input.endpoint.baseUrl} (${input.endpoint.via})`,
    '',
  ]
  if (input.includeQr !== false) {
    lines.push(renderTerminalQr(input.uri), '')
  }
  lines.push(`Pairing URI: ${input.uri}`)
  if (input.endpoint.via !== 'tailscale-serve') {
    lines.push(
      '',
      'Recommended private HTTPS over Tailscale (no public Funnel):',
      `  tailscale serve --bg --https=8443 http://127.0.0.1:${input.port}`,
    )
  }
  return lines.join('\n')
}

function parsePairCliArgs(argv: readonly string[]): {
  url?: string
  host: string
  port: number
  name?: string
  rotate: boolean
  includeQr: boolean
  configPath?: string
} {
  let url: string | undefined
  let host = process.env.VELA_BRIDGE_HOST?.trim() || BRIDGE_DEFAULT_HOST
  let port = BRIDGE_DEFAULT_PORT
  let name: string | undefined
  let rotate = false
  let includeQr = true
  let configPath: string | undefined

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!
    if (arg === '--rotate') {
      rotate = true
    } else if (arg === '--no-qr') {
      includeQr = false
    } else if (arg === '--url' && argv[i + 1]) {
      url = argv[++i]
    } else if (arg === '--host' && argv[i + 1]) {
      host = argv[++i]!
    } else if (arg === '--port' && argv[i + 1]) {
      port = Number.parseInt(argv[++i]!, 10)
      if (!Number.isInteger(port) || port < 1 || port > 65_535) {
        throw new RangeError(`Invalid --port value: ${argv[i]}`)
      }
    } else if (arg === '--name' && argv[i + 1]) {
      name = argv[++i]
    } else if (arg === '--config' && argv[i + 1]) {
      configPath = argv[++i]
    } else if (arg === '--help' || arg === '-h') {
      console.log(
        [
          'Usage: bun run --cwd apps/desktop bridge:pair [options]',
          '  --url <https://...>   Override Bridge base URL encoded in QR',
          `  --host <host>         Bridge bind host (default ${BRIDGE_DEFAULT_HOST}; pass "tailscale" for direct IPv4)`,
          `  --port <port>         Local Bridge port (default ${BRIDGE_DEFAULT_PORT})`,
          '  --name <hostName>     Display name shown in Vela iOS',
          '  --config <path>       Custom mobile-bridge.json path',
          '  --rotate              Rotate the 256-bit Bearer token before printing',
          '  --no-qr               Print pairing URI without ASCII QR code',
        ].join('\n'),
      )
      process.exit(0)
    } else {
      throw new TypeError(`Unknown option: ${arg}`)
    }
  }
  return { url, host, port, name, rotate, includeQr, configPath }
}

if (import.meta.main) {
  const args = parsePairCliArgs(process.argv.slice(2))
  const loaded = args.rotate
    ? rotateBridgeToken({ configPath: args.configPath, serverName: args.name })
    : loadOrCreateBridgeConfig({
        configPath: args.configPath,
        serverName: args.name,
      })
  const endpoint = detectPairingEndpoint({
    explicitUrl: args.url,
    bindHost: args.host,
    port: args.port,
  })
  const serverName = args.name?.trim() || loaded.config.serverName
  const uri = buildPairingUri({
    baseUrl: endpoint.baseUrl,
    token: loaded.config.token,
    name: serverName,
  })
  console.log(
    formatPairingInstructions({
      uri,
      endpoint,
      serverName,
      port: args.port,
      includeQr: args.includeQr,
    }),
  )
}
