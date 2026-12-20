/**
 * Generates and optionally installs a macOS `LaunchAgent` plist
 * (`si.velab.vela-bridge`) to keep the Vela Host Bridge running headlessly
 * in the background without requiring `Vela.app` to stay open.
 */

import { execFileSync } from 'node:child_process'
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { assertValidBindHostOption } from '../src/bridge/auth.ts'

export const BRIDGE_LAUNCHD_LABEL = 'si.velab.vela-bridge'
const DEFAULT_HOST = '127.0.0.1'
const DEFAULT_PORT = 4747

export type BridgeLaunchdOptions = {
  label?: string
  bunPath?: string
  desktopDir?: string
  host?: string
  port?: number
  home?: string
  pathEnv?: string
  velaDir?: string
}

function escapeXml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&apos;')
}

export function resolveLaunchAgentPlistPath(
  home = homedir(),
  label = BRIDGE_LAUNCHD_LABEL,
): string {
  return join(home, 'Library', 'LaunchAgents', `${label}.plist`)
}

export function buildBridgeLaunchdPlist(
  options: BridgeLaunchdOptions = {},
): string {
  const label = options.label?.trim() || BRIDGE_LAUNCHD_LABEL
  const bunPath = options.bunPath?.trim() || process.execPath
  const desktopDir = resolve(
    options.desktopDir ?? resolve(import.meta.dir, '..'),
  )
  const host = assertValidBindHostOption(options.host)
  const port = options.port ?? DEFAULT_PORT
  if (!Number.isInteger(port) || port < 1 || port > 65_535) {
    throw new RangeError(`Invalid bridge port: ${port}`)
  }
  const home = options.home ?? homedir()
  const logDir = join(home, 'Library', 'Logs', 'Vela')
  const entryScript = join(desktopDir, 'src', 'bridge', 'cli.ts')
  const programArgs = [
    bunPath,
    'run',
    entryScript,
    '--host',
    host,
    '--port',
    String(port),
  ]

  const envEntries: Array<[string, string]> = [
    [
      'PATH',
      options.pathEnv ??
        process.env.PATH ??
        '/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin',
    ],
  ]
  if (options.velaDir?.trim()) {
    envEntries.push(['VELA_DIR', options.velaDir.trim()])
  }

  const argsXml = programArgs
    .map((arg) => `      <string>${escapeXml(arg)}</string>`)
    .join('\n')
  const envXml = envEntries
    .map(
      ([key, value]) =>
        `      <key>${escapeXml(key)}</key>\n      <string>${escapeXml(value)}</string>`,
    )
    .join('\n')

  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">',
    '  <dict>',
    '    <key>Label</key>',
    `    <string>${escapeXml(label)}</string>`,
    '    <key>ProgramArguments</key>',
    '    <array>',
    argsXml,
    '    </array>',
    '    <key>WorkingDirectory</key>',
    `    <string>${escapeXml(desktopDir)}</string>`,
    '    <key>EnvironmentVariables</key>',
    '    <dict>',
    envXml,
    '    </dict>',
    '    <key>RunAtLoad</key>',
    '    <true/>',
    '    <key>KeepAlive</key>',
    '    <dict>',
    '      <key>SuccessfulExit</key>',
    '      <false/>',
    '    </dict>',
    '    <key>StandardOutPath</key>',
    `    <string>${escapeXml(join(logDir, 'bridge.out.log'))}</string>`,
    '    <key>StandardErrorPath</key>',
    `    <string>${escapeXml(join(logDir, 'bridge.err.log'))}</string>`,
    '  </dict>',
    '</plist>',
    '',
  ].join('\n')
}

function parseLaunchdArgs(argv: readonly string[]): {
  action: 'print' | 'install' | 'uninstall'
  load: boolean
  host: string
  port: number
} {
  let action: 'print' | 'install' | 'uninstall' = 'print'
  let load = false
  let host = DEFAULT_HOST
  let port = DEFAULT_PORT

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!
    if (arg === '--install') action = 'install'
    else if (arg === '--uninstall') action = 'uninstall'
    else if (arg === '--print') action = 'print'
    else if (arg === '--load') load = true
    else if (arg === '--host' && argv[i + 1]) host = argv[++i]!
    else if (arg === '--port' && argv[i + 1]) {
      port = Number.parseInt(argv[++i]!, 10)
    } else if (arg === '--help' || arg === '-h') {
      console.log(
        [
          'Usage: bun run --cwd apps/desktop bridge:launchd [options]',
          '  --print          Print LaunchAgent plist to stdout (default)',
          '  --install        Write ~/Library/LaunchAgents/si.velab.vela-bridge.plist',
          '  --load           Also bootstrap the LaunchAgent via launchctl (with --install)',
          '  --uninstall      Bootout and remove the LaunchAgent plist',
          `  --host <host>    Bind host (default ${DEFAULT_HOST}, refuses 0.0.0.0)`,
          `  --port <port>    Listen port (default ${DEFAULT_PORT})`,
        ].join('\n'),
      )
      process.exit(0)
    } else {
      throw new TypeError(`Unknown option: ${arg}`)
    }
  }
  return { action, load, host, port }
}

if (import.meta.main) {
  const args = parseLaunchdArgs(process.argv.slice(2))
  const plistPath = resolveLaunchAgentPlistPath()
  const uid = typeof process.getuid === 'function' ? process.getuid() : 0
  const domain = `gui/${uid}`

  if (args.action === 'print') {
    process.stdout.write(
      buildBridgeLaunchdPlist({ host: args.host, port: args.port }),
    )
    process.exit(0)
  }

  if (process.platform !== 'darwin') {
    throw new Error(
      'bridge:launchd install/uninstall is only supported on macOS',
    )
  }

  if (args.action === 'uninstall') {
    try {
      execFileSync('launchctl', ['bootout', domain, plistPath], {
        stdio: 'ignore',
      })
    } catch {
      // Ignore if service was not loaded.
    }
    rmSync(plistPath, { force: true })
    console.log(`Removed LaunchAgent: ${plistPath}`)
    process.exit(0)
  }

  // Ensure `@glows777/vela` workspace exports are built before launchd runs `cli.ts`.
  execFileSync(
    process.execPath,
    [resolve(import.meta.dir, '../../../scripts/build.ts'), '--if-needed'],
    { stdio: 'inherit' },
  )

  const plist = buildBridgeLaunchdPlist({ host: args.host, port: args.port })
  const logDir = join(homedir(), 'Library', 'Logs', 'Vela')
  mkdirSync(dirname(plistPath), { recursive: true })
  mkdirSync(logDir, { recursive: true })
  writeFileSync(plistPath, plist, 'utf8')
  console.log(`Wrote LaunchAgent: ${plistPath}`)

  if (args.load) {
    try {
      execFileSync('launchctl', ['bootout', domain, plistPath], {
        stdio: 'ignore',
      })
    } catch {
      // Service was not loaded yet.
    }
    execFileSync('launchctl', ['bootstrap', domain, plistPath], {
      stdio: 'inherit',
    })
    console.log(`Bootstrapped ${BRIDGE_LAUNCHD_LABEL} in ${domain}`)
  } else {
    console.log(`Load with: launchctl bootstrap ${domain} "${plistPath}"`)
  }
}
