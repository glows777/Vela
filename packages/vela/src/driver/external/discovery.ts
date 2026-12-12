import { statSync } from 'node:fs'
import { isAbsolute } from 'node:path'
import type { VelaSettings } from '../../config/schema.ts'
import {
  type DriverInfo,
  type ExternalDriverId,
  externalDriverIds,
} from '../../shared/external-drivers.ts'
import { agentAsset } from './assets.ts'
import { executable, fileIdentity } from './executable.ts'
import type { Launcher } from './transport.ts'

const adapters = {
  'claude-code': ['claude', 'CLAUDE_CODE_EXECUTABLE', 'claude-agent-acp.mjs'],
  codex: ['codex', 'CODEX_PATH', 'codex-acp.mjs'],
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
    const adapter = id === 'pi' || config?.command ? undefined : adapters[id]
    const override = config?.command ?? (adapter && env[adapter[1]])
    const name = override ?? adapter?.[0] ?? 'pi'
    const args = [...(config?.args ?? [])]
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
          protocol: id === 'pi' ? 'pi-rpc' : 'acp',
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
            `Install ${id === 'pi' ? 'pi' : adapters[id][0]} on the daemon host and retry.`,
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
