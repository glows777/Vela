import { accessSync, constants, statSync } from 'node:fs'
import { delimiter, isAbsolute, join } from 'node:path'
import type { VelaSettings } from '../../config/schema.ts'
import {
  type DriverInfo,
  type ExternalDriverId,
  externalDriverIds,
} from '../../shared/external-drivers.ts'

const adapters = {
  'claude-code': ['claude-agent-acp', 'claude'],
  codex: ['codex-acp', 'codex'],
  pi: ['pi', 'pi'],
} as const

function executable(name: string, dirs: string[]) {
  const names =
    process.platform === 'win32' && !/\.[^\\/]+$/.test(name)
      ? [`${name}.exe`, name]
      : [name]
  const candidates = isAbsolute(name)
    ? names
    : dirs.flatMap((dir) => names.map((file) => join(dir, file)))
  for (const path of candidates) {
    try {
      if (!statSync(path).isFile()) continue
      accessSync(path, constants.X_OK)
      return path
    } catch (error) {
      if (
        !['ENOENT', 'ENOTDIR', 'EACCES'].includes(
          (error as NodeJS.ErrnoException).code ?? '',
        )
      )
        throw error
    }
  }
}

export function discoverDrivers(
  settings: VelaSettings,
  hostEnv: NodeJS.ProcessEnv,
) {
  const dirs = (hostEnv.PATH ?? '').split(delimiter).filter(isAbsolute)
  if (hostEnv.HOME)
    dirs.push(
      join(hostEnv.HOME, '.local/bin'),
      join(hostEnv.HOME, '.bun/bin'),
      join(hostEnv.HOME, '.npm-global/bin'),
    )
  if (process.platform !== 'win32')
    dirs.push('/usr/local/bin', '/opt/homebrew/bin', '/usr/bin')
  const entries = new Map(
    externalDriverIds.map((id) => {
      const [adapter, native] = adapters[id]
      const config = settings.drivers?.[id]
      const name = config?.command ?? adapter
      if (!isAbsolute(name) && /[\\/]/.test(name))
        throw Error(
          `drivers.${id}.command must be an absolute path or an executable name`,
        )
      const command = executable(name, dirs)
      const nativeOnly =
        !command && native !== adapter && executable(native, dirs)
      const reason = nativeOnly
        ? `Detected ${native}. Install @agentclientprotocol/${adapter}.`
        : `Executable ${name} is unavailable. Configure drivers.${id}.command or install ${adapter}.`
      const info: DriverInfo = {
        id,
        protocol: id === 'pi' ? 'pi-rpc' : 'acp',
        available: Boolean(command),
        registered: false,
        capabilities: {
          steer: false,
          approval: false,
          recovery: 'turn',
          executionEnv: 'self',
        },
        ...(!command && { reason }),
      }
      return [id, { command, config, info }] as const
    }),
  )
  return {
    list: () => [...entries.values()].map((entry) => ({ ...entry.info })),
    launch(id: ExternalDriverId, channel: boolean) {
      const { command, config, info } = entries.get(id)!
      if (!command) throw Error(info.reason)
      const env = { ...hostEnv, ...config?.env }
      const args = [...(config?.args ?? [])]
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
      return { command, args, env }
    },
  }
}
