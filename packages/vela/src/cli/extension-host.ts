import { registerExtensionHostModules } from '../driver/config/extensions.ts'

/**
 * Registers `@glows777/vela`, `@glows777/vela/extension-api`, and `zod` for in-process
 * single-file bundles (such as the Electron packaged `cli.mjs`) lacking sibling files.
 */
export function registerBuiltinExtensionHostModules(): void {
  registerExtensionHostModules({
    '@glows777/vela/extension-api': () => import('../extension-api.ts'),
    '@glows777/vela/testing': () => import('../testing/index.ts'),
    '@glows777/vela': async () => {
      const [localExec, lark, loadCfg, authStore, runtimeSdk, loggerMod] =
        await Promise.all([
          import('../driver/execution/local.ts'),
          import('../lark/index.ts'),
          import('../load-config.ts'),
          import('../providers/auth/store.ts'),
          import('../runtime-sdk.ts'),
          import('../shared/logger.ts'),
        ])
      return {
        // 10 converged root runtime symbols (matching packages/vela/src/index.ts)
        createRuntime: runtimeSdk.createRuntime,
        createLarkChannelAdapter: lark.createLarkChannelAdapter,
        LarkChannelAdapter: lark.LarkChannelAdapter,
        larkConfig: lark.larkConfig,
        loadConfig: loadCfg.loadConfig,
        loadModels: loadCfg.loadModels,
        fileCredentialStore: authStore.fileCredentialStore,
        memoryCredentialStore: authStore.memoryCredentialStore,
        createLocalExecutionEnv: localExec.createLocalExecutionEnv,
        silentLogger: loggerMod.silentLogger,
      }
    },
    zod: () => import('zod'),
  })
}
