/**
 * Static, zero-Zod, zero-Electron preload argument specifications derived
 * directly from `HOST_PROTOCOL_CONTRACTS` via `bun run protocol:generate`.
 *
 * Shared by `preload/*.ts` and contract tests without pulling `zod` into the
 * preload or renderer bundles.
 */

export {
  ARTIFACTS_PRELOAD_METHOD_SPECS,
  type ContractMethodSpec,
  HERDR_PRELOAD_METHOD_SPECS,
  INTEGRATIONS_PRELOAD_METHOD_SPECS,
  MODELS_CONFIG_PRELOAD_METHOD_SPECS,
  OPEN_ARTIFACTS_PRELOAD_METHOD_SPECS,
  PROJECTS_PRELOAD_METHOD_SPECS,
  UI_PRELOAD_METHOD_SPECS,
  USAGE_PRELOAD_METHOD_SPECS,
  WORKSPACE_PRELOAD_METHOD_SPECS,
} from './preload-specs.generated.ts'
