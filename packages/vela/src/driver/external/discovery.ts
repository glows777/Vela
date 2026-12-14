import { statSync } from 'node:fs'
import { basename, dirname, isAbsolute } from 'node:path'
import type { VelaSettings } from '../../config/schema.ts'
import {
  type DriverInfo,
  type ExternalDriverId,
  externalDriverIds,
} from '../../shared/external-drivers.ts'
import { agentAsset } from './assets.ts'
import { executable, fileIdentity } from './executable.ts'
import type { Launcher } from './transport.ts'

const claudeAdapter = [
  'claude',
  'CLAUDE_CODE_EXECUTABLE',
  'claude-agent-acp.mjs',
] as const
const protocols = {
  codex: 'codex-app-server',
  'claude-code': 'acp',
  pi: 'pi-rpc',
} as const
const migration =
  'Codex ACP is no longer supported. Set drivers.codex.command to the native codex executable and remove adapter arguments.'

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
    const adapter =
      id === 'claude-code' && !config?.command ? claudeAdapter : undefined
    let override =
      config?.command ??
      (id === 'codex' ? env.CODEX_PATH : adapter && env[adapter[1]])
    const args = [...(config?.args ?? [])]
    if (id === 'codex') {
      const shim = args[0]
      const legacy = (value: string) =>
        /(?:^|[\\/\s])codex-acp(?:[\\/.@\s]|$)/i.test(value)
      if ((override && legacy(override)) || args.some(legacy)) {
        // Only the stock Node shim with an explicit CLI path is unambiguous.
        const path = config?.env?.CODEX_PATH
        if (
          !config?.command ||
          !/^node(?:\.exe)?$/i.test(basename(config.command)) ||
          args.length !== 1 ||
          !shim ||
          !isAbsolute(shim) ||
          basename(shim) !== 'codex-acp' ||
          basename(dirname(shim)) !== '.bin' ||
          !path ||
          !isAbsolute(path) ||
          legacy(path)
        )
          return { reason: migration }
        override = path
        args.length = 0
        delete env.ELECTRON_RUN_AS_NODE
      }
      if (args.includes('app-server'))
        return {
          reason:
            'Remove app-server from drivers.codex.args. Vela supplies the stdio subcommand.',
        }
    }
    const name = override ?? adapter?.[0] ?? id
    const label = override ? `drivers.${id} launcher` : name
    try {
      const found = executable(name, env)
      if (!found)
        return override
          ? {
              reason: `Check the configured ${label}. Its executable was not found.`,
            }
          : {}
      let command = found.path
      const identity = found.identity
      if (adapter) {
        const asset = agentAsset(adapter[2])
        if (!statSync(asset, { throwIfNoEntry: false })?.isFile())
          return { reason: `Missing bundled ${id} adapter. Reinstall Vela.` }
        identity.push(fileIdentity(asset))
        env[adapter[1]] = command
        command = process.execPath
        args.unshift(asset)
        if (process.versions.electron) env.ELECTRON_RUN_AS_NODE = '1'
      } else if (
        args[0] &&
        isAbsolute(args[0]) &&
        statSync(args[0], { throwIfNoEntry: false })?.isFile()
      ) {
        // An explicit Node command often has a script as its first argument.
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
      const { args, env } = launch
      if (channel) {
        delete env.CLAUDE_CODE_OAUTH_TOKEN
        delete env.CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR
      }
      if (id === 'claude-code') {
        if (args.includes('--hide-claude-auth'))
          throw Error(
            'Vela manages --hide-claude-auth for each session. Remove it from drivers.claude-code.args.',
          )
        if (channel) args.push('--hide-claude-auth')
      }
      return launch
    },
  }
}
