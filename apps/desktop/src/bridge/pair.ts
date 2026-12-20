/**
 * Pairing URI generator, Tailscale Serve URL auto-detection, and terminal QR
 * output CLI for `bun run --cwd apps/desktop bridge:pair`.
 */

import { loadOrCreateBridgeConfig, rotateBridgeToken } from './auth.ts'
import {
  buildPairingUri,
  detectPairingEndpoint,
  formatPairingInstructions,
  normalizeBridgeBaseUrl,
  parseTailscaleServeUrl,
} from './pair-model.ts'
import { BRIDGE_DEFAULT_HOST, BRIDGE_DEFAULT_PORT } from './protocol.ts'

export {
  buildPairingUri,
  detectPairingEndpoint,
  formatPairingInstructions,
  normalizeBridgeBaseUrl,
  parseTailscaleServeUrl,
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
