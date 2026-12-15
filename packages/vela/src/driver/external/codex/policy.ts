import { readFileSync, realpathSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { z } from 'zod'
import type { NativeOpen, NativeProbe } from '../transport.ts'
import { checkRequirements } from './models.ts'
import { type Settings, settings } from './settings.ts'
import { connect, type Wire } from './wire.ts'

const config = z.object({
  config: z.object({
    mcp_servers: z.record(z.string(), z.unknown()).nullish(),
  }),
})
export async function readConfig(wire: Wire, cwd: string) {
  const result = await wire.request('config/read', { cwd }, config)
  if (result.config.mcp_servers?.vela_runtime != null)
    throw Error(
      'Rename the reserved vela_runtime MCP server in Codex configuration before continuing',
    )
  return result.config
}

export function checkDirectory(
  result: { cwd: string; thread: { cwd: string } },
  cwd: string,
) {
  try {
    const root = realpathSync(cwd)
    if (
      realpathSync(result.cwd) === root &&
      realpathSync(result.thread.cwd) === root
    )
      return
  } catch {
    throw Error(
      'Unable to verify the Codex working directory. Check the project checkout.',
    )
  }
  throw Error(
    'Codex returned a different working directory. Check the project checkout.',
  )
}

// App Server connects configured executors before initialize. Only launch the
// disposable process when its native home and environment are local-only.
function checkLocal(home: string | undefined, env: NodeJS.ProcessEnv) {
  const blocked = Error(
    'Cannot isolate the Codex permission lookup. Check the native home, environments.toml and CODEX_EXEC_SERVER settings. A local-only setup is required.',
  )
  if (
    !home ||
    !isAbsolute(home) ||
    Object.entries(env).some(
      ([key, value]) =>
        value?.trim() && /^CODEX_EXEC_SERVER_(URL$|NOISE_)/i.test(key),
    )
  )
    throw blocked
  let file: string
  try {
    file = readFileSync(join(home, 'environments.toml'), 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return
    throw blocked
  }
  // Recognize only unambiguous local declarations. Unknown TOML must not
  // cause an extra process to start a URL or stdio executor.
  if (
    !file
      .split('\n')
      .every((line) =>
        /^\s*(?:default\s*=\s*(?:"local"|'local')|include_local\s*=\s*true|environments\s*=\s*\[\s*\])?\s*(?:#.*)?\s*$/.test(
          line,
        ),
      )
  )
    throw blocked
}

const localEnvironment = z.tuple([
  z.object({
    environmentId: z.literal('local'),
    cwd: z.string(),
    runtimeWorkspaceRoots: z.array(z.string()).min(1),
  }),
])
function checkLocalSelection(
  result: Settings & { thread: { environments?: unknown } },
) {
  const local = localEnvironment.safeParse(result.thread.environments).data?.[0]
  if (
    !local ||
    local.cwd !== result.cwd ||
    !isDeepStrictEqual(
      local.runtimeWorkspaceRoots,
      result.runtimeWorkspaceRoots,
    )
  )
    throw mismatch('local execution environment and workspace roots')
}

// Resuming with null overrides inherits the last turn's policy. Let Codex
// resolve local roots itself. An empty environment can turn workspace access
// into read-only when both temporary directories are excluded.
export async function nativePolicy(options: NativeProbe, main: Wire) {
  const { cwd, launch } = options
  options.signal.throwIfAborted()
  checkLocal(main.codexHome, launch.env)
  const helper = options.spawn(
    ['app-server', '--listen', 'stdio://'],
    launch,
    cwd,
    'helper',
  )
  try {
    const wire = await connect(options, undefined, helper)
    if (wire.codexHome !== main.codexHome) throw mismatch('native home')
    await checkRequirements(wire, true)
    const cfg = await readConfig(wire, cwd)
    const provider = `vela_policy_${crypto.randomUUID()}`
    const response = await wire.request(
      'thread/start',
      {
        ephemeral: true,
        modelProvider: provider,
        config: {
          model_providers: {
            [provider]: {
              name: provider,
              base_url: 'http://127.0.0.1:1/v1',
              wire_api: 'responses',
              supports_websockets: false,
            },
          },
          features: {
            apps: false,
            plugins: false,
            hooks: false,
            shell_snapshot: false,
            code_mode_prewarm: false,
          },
          mcp_servers: Object.fromEntries(
            Object.keys(cfg.mcp_servers ?? {}).map((name) => [
              name,
              { enabled: false },
            ]),
          ),
        },
      },
      settings.extend({
        modelProvider: z.literal(provider),
        thread: z.object({
          id: z.string().min(1),
          cwd: z.string(),
          ephemeral: z.literal(true),
          forkedFromId: z.null(),
          path: z.null(),
          environments: z.unknown(),
          turns: z.array(z.unknown()).length(0),
        }),
      }),
    )
    checkDirectory(response, cwd)
    checkLocalSelection(response)
    return {
      sandbox: response.sandbox,
      approvalPolicy: response.approvalPolicy,
      approvalsReviewer: response.approvalsReviewer,
      activePermissionProfile: response.activePermissionProfile,
      runtimeWorkspaceRoots: response.runtimeWorkspaceRoots,
    }
  } finally {
    await helper.close()
  }
}

function mismatch(mode: string) {
  return Error(
    `Codex did not confirm ${mode}. Check managed policy, checkout permissions and CLI version, or choose another mode with sessions.setMode.`,
  )
}
export const fullAccess = {
  params: { permissions: ':danger-full-access', approvalPolicy: 'never' },
  check(actual: Settings) {
    if (
      actual.sandbox.type !== 'dangerFullAccess' ||
      actual.approvalPolicy !== 'never' ||
      (actual.activePermissionProfile &&
        actual.activePermissionProfile.id !== ':danger-full-access')
    )
      throw mismatch('full access with never approval')
  },
}

export async function openPolicy(options: NativeOpen, main: Wire) {
  const { mode, previous } = options
  if (mode === null) return fullAccess
  if (mode === 'default' && !previous) return undefined
  const expected = await nativePolicy(options, main)
  const { sandbox, activePermissionProfile: profile } = expected
  if (mode === 'workspace-write' && sandbox.type !== 'workspaceWrite')
    throw Error(
      'Workspace write exceeds the native Codex sandbox. Check project trust or choose default with sessions.setMode.',
    )
  if (
    mode === 'read-only' &&
    (sandbox.type !== 'readOnly' || sandbox.networkAccess)
  ) {
    if (
      (profile && ![':workspace', ':read-only'].includes(profile.id)) ||
      !['readOnly', 'workspaceWrite'].includes(sandbox.type)
    )
      throw Error(
        'Cannot override this Codex permission profile. Use Codex default.',
      )
    expected.sandbox = { type: 'readOnly', networkAccess: false }
    expected.activePermissionProfile = { id: ':read-only', extends: null }
  }
  const {
    approvalPolicy,
    approvalsReviewer,
    runtimeWorkspaceRoots,
    activePermissionProfile,
  } = expected
  const legacy = {
    workspaceWrite: 'workspace-write',
    readOnly: 'read-only',
    dangerFullAccess: 'danger-full-access',
    externalSandbox: undefined,
  }[expected.sandbox.type]
  if (!activePermissionProfile && !legacy) throw mismatch(mode)
  const selection = activePermissionProfile
    ? { permissions: activePermissionProfile.id }
    : { sandbox: legacy }
  return {
    params: {
      ...selection,
      approvalPolicy,
      approvalsReviewer,
      runtimeWorkspaceRoots,
    },
    check(actual: Settings & { thread: { environments?: unknown } }) {
      checkLocalSelection(actual)
      if (
        !isDeepStrictEqual(actual.sandbox, expected.sandbox) ||
        !isDeepStrictEqual(actual.approvalPolicy, approvalPolicy) ||
        actual.approvalsReviewer !== approvalsReviewer ||
        !isDeepStrictEqual(
          actual.activePermissionProfile,
          activePermissionProfile,
        ) ||
        !isDeepStrictEqual(actual.runtimeWorkspaceRoots, runtimeWorkspaceRoots)
      )
        throw mismatch(mode)
    },
  }
}
