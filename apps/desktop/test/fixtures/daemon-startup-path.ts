import { mock } from 'bun:test'

let captured:
  | {
      hostEnvPath: string | undefined
      processEnvPath: string | undefined
      hasElectronRunAsNode: boolean
    }
  | undefined

mock.module('@glows777/vela/internal/daemon/paths', () => ({
  resolveDaemonPaths: () => {},
}))

mock.module('@glows777/vela/internal/shared/environment', () => ({
  selectEnvironment: (_env: NodeJS.ProcessEnv, explicit?: string) => ({
    agentDir: explicit,
  }),
}))

mock.module('@glows777/vela', () => ({
  startDaemonServer: async (opts: {
    hostEnv?: Record<string, string | undefined>
    onClosed?: () => void
  }) => {
    captured = {
      hostEnvPath: opts.hostEnv?.PATH,
      processEnvPath: process.env.PATH,
      hasElectronRunAsNode:
        'ELECTRON_RUN_AS_NODE' in (opts.hostEnv ?? {}) ||
        'ELECTRON_RUN_AS_NODE' in process.env,
    }
    opts.onClosed?.()
  },
}))

await import('../../src/main/daemon.ts')

// Wait for daemon.ts's top-level main() promise chain to resolve and invoke startDaemonServer.
const deadline = Date.now() + 5_000
while (!captured && Date.now() < deadline) {
  await Bun.sleep(10)
}
if (!captured) {
  throw new Error('daemon.ts did not call startDaemonServer within 5s')
}
console.log(JSON.stringify(captured))
