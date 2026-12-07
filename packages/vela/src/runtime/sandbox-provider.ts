import type { ExecutionEnv } from '../shared/execution.ts'
import type { EnvironmentSpec } from './environment-types.ts'

import type {
  MaterializedSkillLocation,
  SkillBundleSource,
} from './skill-materializer.ts'

export interface SandboxOwner {
  name: string
  dataDir: string
  hostEnv: Record<string, string | undefined>
}

export interface SandboxProvider {
  findExisting?(ctx: SandboxOwner): Promise<string | undefined>
  remove?(ctx: SandboxOwner, expectedId?: string): Promise<void>
  open(
    spec: EnvironmentSpec,
    ctx: {
      name: string
      cwd: string
      dataDir: string
      agentDir?: string
      hostEnv: Record<string, string | undefined>
    },
  ): Promise<SandboxHandle>
}

export interface SandboxHandle {
  readonly instanceId: string
  readonly env: ExecutionEnv
  scopeToCwd(cwd: string): ExecutionEnv
  materializeSkills?(
    bundles: readonly SkillBundleSource[],
    signal?: AbortSignal,
  ): Promise<readonly MaterializedSkillLocation[]>
  status(signal?: AbortSignal): Promise<'running' | 'stopped' | 'missing'>
  cleanup(): Promise<void>
}
