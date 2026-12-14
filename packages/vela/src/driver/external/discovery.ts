import { realpathSync, statSync } from 'node:fs'
import { basename, dirname, isAbsolute } from 'node:path'
import type { VelaSettings } from '../../config/schema.ts'
import {
  type DriverInfo,
  type ExternalDriverId,
  externalDriverIds,
} from '../../shared/external-drivers.ts'
import { executable, fileIdentity } from './executable.ts'
import type { Launcher } from './transport.ts'

const protocols = {
  'claude-code': 'claude-stream-json',
  codex: 'codex-app-server',
  pi: 'pi-rpc',
} as const
const adapter = /(?:^|[\\/\s])(?:claude-agent-acp|codex-acp)(?:[\\/.@\s]|$)/i
const launchers = {
  'claude-code': {
    cli: 'claude',
    key: 'CLAUDE_CODE_EXECUTABLE',
    shim: 'claude-agent-acp',
  },
  codex: { cli: 'codex', key: 'CODEX_PATH', shim: 'codex-acp' },
} as const

export function discoverDrivers(
  settings: VelaSettings,
  hostEnv: NodeJS.ProcessEnv,
) {
  function resolve(id: ExternalDriverId): {
    launch?: Launcher
    reason?: string
  } {
    const config = settings.drivers?.[id]
    const env = { ...hostEnv, ...config?.env }
    if (!config?.command || config.env?.ELECTRON_RUN_AS_NODE === undefined)
      delete env.ELECTRON_RUN_AS_NODE
    const args = [...(config?.args ?? [])]
    const launcher = id === 'pi' ? undefined : launchers[id]
    const override = config?.command ?? (launcher && env[launcher.key])
    let name = override ?? launcher?.cli ?? id
    const invalid = {
      reason: `Set drivers.${id}.command to the native ${launcher?.cli ?? id} executable and remove adapter arguments.`,
    }
    // Only the stock Node shim with an explicit owner-configured CLI path is unambiguous.
    if (launcher && [name, ...args].some((value) => adapter.test(value))) {
      const shim = args[0]
      const target = config?.env?.[launcher.key]
      if (
        !config?.command ||
        !/^node(?:\.exe)?$/i.test(basename(config.command)) ||
        args.length !== 1 ||
        !shim ||
        !isAbsolute(shim) ||
        basename(shim) !== launcher.shim ||
        basename(dirname(shim)) !== '.bin' ||
        (id === 'claude-code' &&
          basename(dirname(dirname(shim))) !== 'node_modules') ||
        !target ||
        !isAbsolute(target) ||
        adapter.test(target)
      )
        return invalid
      name = target
      args.length = 0
      delete env.ELECTRON_RUN_AS_NODE
    }
    if (
      id === 'claude-code' &&
      args.some((v) => v.startsWith('--hide-claude-auth'))
    )
      return invalid
    if (id === 'codex' && args.includes('app-server'))
      return {
        reason:
          'Remove app-server from drivers.codex.args. Vela supplies the stdio subcommand.',
      }
    const label = override ? `drivers.${id} launcher` : name
    try {
      const found = executable(name, env)
      if (!found)
        return override
          ? {
              reason: `Check the configured ${label}. Its executable was not found.`,
            }
          : {}
      const command = found.path
      const identity = found.identity
      if (id !== 'pi' && adapter.test(realpathSync(command))) return invalid
      if (
        args[0] &&
        isAbsolute(args[0]) &&
        statSync(args[0], { throwIfNoEntry: false })?.isFile()
      ) {
        // An explicit Node command often has a script as its first argument.
        if (id !== 'pi' && adapter.test(realpathSync(args[0]))) return invalid
        identity.push(fileIdentity(args[0]))
      }
      return {
        launch: { command, args, env, identity: JSON.stringify(identity) },
      }
    } catch (error) {
      const advice =
        error instanceof Error && !('code' in error)
          ? error.message
          : 'Check the executable and its permissions.'
      return { reason: `Cannot launch ${label}. ${advice}` }
    }
  }
  return {
    list(): DriverInfo[] {
      return externalDriverIds.map((id) => {
        const { launch, reason } = resolve(id)
        return {
          id,
          protocol: protocols[id],
          available: Boolean(launch),
          registered: false,
          capabilities: {
            steer: false,
            approval: false,
            recovery: 'turn',
            executionEnv: 'self',
          },
          ...(reason && { reason }),
        }
      })
    },
    launch(id: ExternalDriverId, channel: boolean) {
      const { launch, reason } = resolve(id)
      if (!launch)
        throw Error(
          reason ??
            `Install ${id === 'claude-code' ? 'claude' : id} on the daemon host and retry.`,
        )
      const { env } = launch
      if (channel) {
        delete env.CLAUDE_CODE_OAUTH_TOKEN
        delete env.CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR
      }
      return launch
    },
  }
}
