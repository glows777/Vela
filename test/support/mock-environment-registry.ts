import type {
  ExecutionEnv,
  ExecutionLocation,
} from '../../packages/vela/src/driver/index.ts'
import { EnvironmentRegistry } from '../../packages/vela/src/runtime/index.ts'

export class MockEnvironmentRegistry extends EnvironmentRegistry {
  private readonly adapters = new Set<ExecutionEnv>()

  constructor(
    dataDir: string,
    private readonly resolver: (target: {
      sessionId: string
      location: ExecutionLocation
    }) => ExecutionEnv | undefined | Promise<ExecutionEnv | undefined>,
  ) {
    super({ dataDir, environments: { sandbox: { image: 'mock' } } })
  }

  override async resolve(target: {
    sessionId: string
    location: ExecutionLocation
  }): Promise<ExecutionEnv | undefined> {
    const adapter = await this.resolver(target)
    if (adapter) this.adapters.add(adapter)
    return adapter
  }

  override async dispose() {
    await super.dispose()
    await Promise.all([...this.adapters].map((adapter) => adapter.cleanup()))
    this.adapters.clear()
  }
}
