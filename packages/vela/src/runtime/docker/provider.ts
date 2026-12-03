import { dirname } from 'node:path'
import { type ExecutionEnv, envInstanceId } from '../../shared/execution.ts'
import type { SandboxProvider } from '../sandbox-provider.ts'
import { openDockerEnvironment } from './adapter.ts'
import {
  createDockerRunner,
  type DockerContainerEnv,
  dockerSkillsMount,
} from './container.ts'
import { ownerDockerCredentials, ownerDockerEnv } from './credentials.ts'
import { withDockerCwd } from './operations.ts'
import { publishDockerSkills } from './skills.ts'

export interface DockerProviderOptions {
  guestPath?: string
  dockerHost?: string
  openDocker?: typeof openDockerEnvironment
  probeAlive?: (id: string, env: ExecutionEnv) => Promise<boolean>
}

export function createDockerProvider(
  options: DockerProviderOptions,
): SandboxProvider {
  return {
    async open({ image, policy }, { name, cwd, dataDir, agentDir, hostEnv }) {
      const { network, allow, skills, mcp, prompts } = policy
      const credentials = ownerDockerCredentials(
        policy.credentials,
        network,
        name,
        hostEnv,
      )
      const env: DockerContainerEnv = await (
        options.openDocker ?? openDockerEnvironment
      )(
        {
          name,
          image,
          dataDir,
          network,
          allow,
          skills,
          ...(agentDir ? { skillAgentDir: agentDir } : {}),
          mcp,
          prompts,
          credentials,
          hostEnv,
          env: ownerDockerEnv(policy, hostEnv),
          guestPath: options.guestPath,
          dockerHost: options.dockerHost,
        },
        cwd,
      )
      const mount = env[dockerSkillsMount]
      const id = env[envInstanceId]
      const docker = createDockerRunner(options.dockerHost, hostEnv)
      return {
        // Injected adapters can have a logical ID only. Docker always supplies its immutable ID.
        instanceId: id ?? env.id,
        env,
        scopeToCwd(nextCwd) {
          if (nextCwd === env.cwd) return env
          const derive = env[withDockerCwd]
          return (
            derive?.(nextCwd) ?? {
              ...env,
              cwd: nextCwd,
              cleanup: async () => {},
            }
          )
        },
        ...(mount && skills?.length
          ? {
              materializeSkills: (bundles, signal) =>
                publishDockerSkills(dirname(mount), skills, bundles, signal),
            }
          : {}),
        async status(signal) {
          if (!id) return 'running'
          if (options.probeAlive)
            return (await options.probeAlive(id, env)) ? 'running' : 'missing'
          try {
            const state = await docker(
              [
                'inspect',
                '--type',
                'container',
                '--format',
                '{{if eq .State.Status "removing"}}missing{{else if .State.Running}}running{{else}}stopped{{end}}',
                id,
              ],
              signal,
            )
            if (
              state === 'running' ||
              state === 'stopped' ||
              state === 'missing'
            )
              return state
            throw Error(`Unexpected Docker container state: ${state}`)
          } catch (error) {
            const detail =
              error instanceof Error ? error.message : String(error)
            if (/no such (?:container|object)/i.test(detail)) return 'missing'
            throw error
          }
        },
        cleanup: () => env.cleanup(),
      }
    },
  }
}
