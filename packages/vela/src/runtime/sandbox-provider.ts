import type { ExecutionEnv } from '../shared/execution.ts'
import type { EnvironmentSpec } from './environment-types.ts'

export interface SandboxProvider {
  open(
    spec: EnvironmentSpec,
    ctx: {
      name: string
      cwd: string
      dataDir: string
      hostEnv: Record<string, string | undefined>
    },
  ): Promise<SandboxHandle>
}

export interface SandboxHandle {
  readonly instanceId: string
  readonly env: ExecutionEnv
  scopeToCwd(cwd: string): ExecutionEnv
  materializeSkills?(
    bundles: readonly { name: string; baseDir: string; digest: string }[],
  ): Promise<readonly { name: string; baseDir: string; filePath: string }[]>
  isAlive(): Promise<boolean>
  cleanup(): Promise<void>
}
