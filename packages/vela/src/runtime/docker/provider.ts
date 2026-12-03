import { type ExecutionEnv, envInstanceId } from '../../shared/execution.ts'
import type { SandboxProvider } from '../sandbox-provider.ts'
import { openDockerEnvironment } from './adapter.ts'
import { createDockerRunner, type DockerContainerEnv } from './container.ts'
import { ownerDockerCredentials, ownerDockerEnv } from './credentials.ts'
import { withDockerCwd } from './operations.ts'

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
    async open({ image, policy }, { name, cwd, dataDir, hostEnv }) {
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
        async isAlive() {
          if (!id) return true
          if (options.probeAlive) return options.probeAlive(id, env)
          try {
            const state = await docker([
              'inspect',
              '--type',
              'container',
              '--format',
              '{{.State.Running}}',
              id,
            ])
            return state.trim() === 'true'
          } catch (error) {
            const detail =
              error instanceof Error ? error.message : String(error)
            if (/no such (?:container|object)/i.test(detail)) return false
            throw error
          }
        },
        cleanup: () => env.cleanup(),
      }
    },
  }
}
