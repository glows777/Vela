/**
 * Standalone headless CLI entry point for the Vela Host Bridge:
 * `bun run --cwd apps/desktop bridge [--host 127.0.0.1|tailscale] [--port 4747]`
 */

import {
  buildPairingUri,
  detectPairingEndpoint,
  formatPairingInstructions,
} from './pair-model.ts'
import { BRIDGE_DEFAULT_HOST, BRIDGE_DEFAULT_PORT } from './protocol.ts'
import { createBridgeServer } from './server.ts'

function parseBridgeCliArgs(argv: readonly string[]): {
  host: string
  port: number
  name?: string
  configPath?: string
  velaAgentDir?: string
  enableProjects: boolean
  enableVelaDaemon: boolean
  printPair: boolean
} {
  let host = process.env.VELA_BRIDGE_HOST?.trim() || BRIDGE_DEFAULT_HOST
  let port = process.env.VELA_BRIDGE_PORT
    ? Number.parseInt(process.env.VELA_BRIDGE_PORT, 10)
    : BRIDGE_DEFAULT_PORT
  let name: string | undefined
  let configPath: string | undefined
  let velaAgentDir = process.env.VELA_AGENT_DIR?.trim() || undefined
  let enableProjects = true
  let enableVelaDaemon = true
  let printPair = false

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!
    if (arg === '--host' && argv[i + 1]) {
      host = argv[++i]!
    } else if (arg === '--port' && argv[i + 1]) {
      port = Number.parseInt(argv[++i]!, 10)
    } else if (arg === '--name' && argv[i + 1]) {
      name = argv[++i]
    } else if (arg === '--config' && argv[i + 1]) {
      configPath = argv[++i]
    } else if (arg === '--vela-agent-dir' && argv[i + 1]) {
      velaAgentDir = argv[++i]
    } else if (arg === '--no-projects') {
      enableProjects = false
    } else if (arg === '--no-vela-daemon') {
      enableVelaDaemon = false
    } else if (arg === '--print-pair') {
      printPair = true
    } else if (arg === '--help' || arg === '-h') {
      console.log(
        [
          'Usage: bun run --cwd apps/desktop bridge [options]',
          `  --host <host>            Bind host: 127.0.0.1 (default) or "tailscale" (refuses 0.0.0.0)`,
          `  --port <port>            Listen port (default ${BRIDGE_DEFAULT_PORT})`,
          '  --name <hostName>        Display name shown in Vela iOS',
          '  --config <path>          Custom mobile-bridge.json path',
          '  --vela-agent-dir <path>  Custom Vela data dir (default ~/.vela)',
          '  --no-projects            Skip headless ProjectRuntime startup',
          '  --no-vela-daemon         Skip optional local vela-ipc.sock attachment',
          '  --print-pair             Print QR code and pairing URI on startup',
        ].join('\n'),
      )
      process.exit(0)
    } else {
      throw new TypeError(`Unknown option: ${arg}`)
    }
  }

  if (!Number.isInteger(port) || port < 0 || port > 65_535) {
    throw new RangeError(`Invalid bridge port: ${port}`)
  }
  return {
    host,
    port,
    name,
    configPath,
    velaAgentDir,
    enableProjects,
    enableVelaDaemon,
    printPair,
  }
}

if (import.meta.main) {
  const args = parseBridgeCliArgs(process.argv.slice(2))
  const bridge = await createBridgeServer({
    host: args.host,
    port: args.port,
    serverName: args.name,
    configOptions: args.configPath
      ? { configPath: args.configPath }
      : undefined,
    velaAgentDir: args.velaAgentDir,
    enableProjects: args.enableProjects,
    enableVelaDaemon: args.enableVelaDaemon,
    onError: (context, error) => {
      const detail = error instanceof Error ? error.message : String(error)
      console.error(`[vela-bridge:${context}] ${detail}`)
    },
  })

  console.log(
    `Vela Host Bridge listening on ${bridge.baseUrl} (server="${bridge.config.serverName}", id=${bridge.config.serverId}, projects=${bridge.isProjectsEnabled() ? 'active' : 'inactive'}, velaDaemon=${bridge.isVelaDaemonConnected() ? 'connected' : 'absent'})`,
  )
  console.log(
    `Config: ${bridge.configPath} (run "bun run --cwd apps/desktop bridge:pair" to print QR pairing URI)`,
  )

  if (args.printPair) {
    try {
      const endpoint = detectPairingEndpoint({
        bindHost: bridge.host,
        port: bridge.port,
      })
      const uri = buildPairingUri({
        baseUrl: endpoint.baseUrl,
        token: bridge.config.token,
        name: bridge.config.serverName,
      })
      console.log('')
      console.log(
        formatPairingInstructions({
          uri,
          endpoint,
          serverName: bridge.config.serverName,
          port: bridge.port,
        }),
      )
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error)
      console.error(`\n[vela-bridge:pair]\n${detail}`)
    }
  }

  let shuttingDown = false
  const shutdown = async (signal: string) => {
    if (shuttingDown) return
    shuttingDown = true
    console.log(`Received ${signal}; shutting down Vela Host Bridge...`)
    await bridge.dispose()
    process.exit(0)
  }
  process.on('SIGINT', () => {
    void shutdown('SIGINT')
  })
  process.on('SIGTERM', () => {
    void shutdown('SIGTERM')
  })
}
