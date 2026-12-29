/**
 * Pure CLI flag, `--add-dir`, environment, label, and repository resolution
 * helpers for `ProjectLauncher`.
 *
 * Verified against local installed CLI `--help` + offline arg parsing:
 * - `claude`, `codex`, `agy`: repeatable `--add-dir <dir>` supported.
 * - `pi`, `vela`: no `--add-dir`; mutable paths travel in the initial bootstrap
 *   message so system-prompt prefixes stay invariant for Prompt Caching.
 */

import { homedir } from 'node:os'
import { isAbsolute, posix, resolve } from 'node:path'
import {
  DEFAULT_WORKTREE_SETUP_SCRIPT,
  type ProjectEngineId,
  type ProjectEngineTarget,
  type ProjectRecord,
  type ProjectRepo,
  type ProjectRole,
} from '../../shared/projects.ts'
import { validateHerdrAddress } from '../herdr/open-herdr.ts'
import { type ProjectLayout, physicalPath } from './paths.ts'
import {
  materializeRemoteProjectSessionBundle,
  type ProjectRemoteMachineExec,
} from './remote-session-bundle.ts'
import {
  attachProjectSessionBundleToArgv,
  buildProjectSessionBundleCliFlags,
  disposeProjectSessionBundle,
  type MaterializedProjectSessionBundle,
  materializeProjectSessionBundle,
  projectSessionIdFor,
  refreshProjectWakeSessionBundle,
} from './session-bundle.ts'

export { attachProjectSessionBundleToArgv }

import { assertNonEmptyString } from './store-schemas.ts'

// biome-ignore lint/suspicious/noControlCharactersInRegex: reject C0/DEL control chars in CLI flags and paths
const CONTROL_CHARS_RE = /[\x00-\x1f\x7f]/
const SAFE_EFFORT_RE = /^[a-z0-9][a-z0-9._-]{0,31}$/i

export type EngineCliCapability = {
  readonly supportsAddDir: boolean
  readonly addDirFlag: '--add-dir' | null
  readonly modelFlag: '--model' | '-m'
  readonly effortFlag: '--effort' | '--thinking' | 'codex-config'
}

export const ENGINE_CLI_CAPABILITIES: Readonly<
  Record<ProjectEngineId, EngineCliCapability>
> = {
  claude: {
    supportsAddDir: true,
    addDirFlag: '--add-dir',
    modelFlag: '--model',
    effortFlag: '--effort',
  },
  codex: {
    supportsAddDir: true,
    addDirFlag: '--add-dir',
    modelFlag: '-m',
    effortFlag: 'codex-config',
  },
  agy: {
    supportsAddDir: true,
    addDirFlag: '--add-dir',
    modelFlag: '--model',
    effortFlag: '--effort',
  },
  pi: {
    supportsAddDir: false,
    addDirFlag: null,
    modelFlag: '--model',
    effortFlag: '--thinking',
  },
  vela: {
    supportsAddDir: false,
    addDirFlag: null,
    modelFlag: '--model',
    effortFlag: '--thinking',
  },
}

export type ProjectRemoteApiCredentials = {
  apiUrl?: string
  token?: string
}

export type ProjectMcpSessionCredentials = {
  url: string
  token: string
  sessionId?: string
}

export type ProjectMcpSessionProvider = (context: {
  project: ProjectRecord
  threadId: string
  role: ProjectRole
  engine: ProjectEngineId
  machine: string | null
}) =>
  | Promise<ProjectMcpSessionCredentials | null>
  | ProjectMcpSessionCredentials
  | null

export async function prepareProjectSessionLaunch(input: {
  agentDir: string
  projectsSockFile: string
  project: ProjectRecord
  threadId: string
  role: ProjectRole
  target: ProjectEngineTarget
  machine: string | null
  mountDirs: readonly string[]
  initialPrompt?: string
  bypassPermissions?: boolean
  injectHostContext?: boolean
  home?: string
  env?: Record<string, string | undefined>
  explicitRemoteApi?: ProjectRemoteApiCredentials | null
  resolveRemoteApi?: () =>
    | Promise<ProjectRemoteApiCredentials | null>
    | ProjectRemoteApiCredentials
    | null
  explicitMcpSession?: ProjectMcpSessionCredentials | null
  mcpSessionProvider?: ProjectMcpSessionProvider | null
  machineExec?: ProjectRemoteMachineExec | null
  now?: () => number
}): Promise<{
  argv: string[]
  nativeMountedDirs: string[]
  env: Record<string, string>
  sessionBundle: MaterializedProjectSessionBundle | null
}> {
  let sessionBundle: MaterializedProjectSessionBundle | null = null
  let mcpToken: string | null = null
  const creds =
    input.explicitMcpSession !== undefined
      ? input.explicitMcpSession
      : input.mcpSessionProvider
        ? await input.mcpSessionProvider({
            project: input.project,
            threadId: input.threadId,
            role: input.role,
            engine: input.target.engine,
            machine: input.machine,
          })
        : null
  if (creds) {
    const sessionId =
      creds.sessionId?.trim() ||
      projectSessionIdFor(input.project.slug, input.threadId)
    sessionBundle =
      input.machine === null
        ? await materializeProjectSessionBundle({
            agentDir: input.agentDir,
            sessionId,
            engine: input.target.engine,
            role: input.role,
            projectSlug: input.project.slug,
            threadId: input.threadId,
            mcpUrl: creds.url,
            token: creds.token,
            injectHostContext: input.injectHostContext,
            home: input.home,
            env: input.env,
            now: input.now,
          })
        : await materializeRemoteProjectSessionBundle({
            machine: input.machine,
            sessionId,
            engine: input.target.engine,
            role: input.role,
            projectSlug: input.project.slug,
            threadId: input.threadId,
            mcpUrl: creds.url,
            token: creds.token,
            injectHostContext: input.injectHostContext,
            machineExec: input.machineExec,
          })
    if (sessionBundle) {
      mcpToken = creds.token
    }
  }
  try {
    const built = buildProjectEngineArgv({
      target: input.target,
      mountDirs: input.mountDirs,
      initialPrompt: input.initialPrompt,
      bypassPermissions: input.bypassPermissions,
      sessionBundle,
    })
    // When a v3 sessionBundle supplies MCP auth, never invoke remoteApiProvider
    // (avoids minting an orphaned token) and strip any explicit token from non-Codex env.
    const remoteApi = sessionBundle
      ? (input.explicitRemoteApi ?? null)
      : input.explicitRemoteApi !== undefined
        ? input.explicitRemoteApi
        : input.resolveRemoteApi
          ? await input.resolveRemoteApi()
          : null
    let effectiveRemoteApi: ProjectRemoteApiCredentials | null = remoteApi
    if (sessionBundle) {
      const baseApiUrl = remoteApi?.apiUrl
      effectiveRemoteApi =
        input.target.engine === 'codex' && mcpToken
          ? { ...(baseApiUrl ? { apiUrl: baseApiUrl } : {}), token: mcpToken }
          : baseApiUrl
            ? { apiUrl: baseApiUrl }
            : null
    }
    const env = buildProjectEnv({
      project: input.project,
      threadId: input.threadId,
      role: input.role,
      projectsSockFile: input.projectsSockFile,
      remoteApi: effectiveRemoteApi,
      isV3Session: Boolean(sessionBundle),
    })
    return {
      argv: built.argv,
      nativeMountedDirs: built.nativeMountedDirs,
      env,
      sessionBundle,
    }
  } catch (error) {
    if (sessionBundle && !sessionBundle.remote) {
      await disposeProjectSessionBundle(
        input.agentDir,
        sessionBundle.sessionId,
      ).catch(() => {})
    }
    throw error
  }
}

function assertSafeCliValue(raw: string, label: string): string {
  const trimmed = raw.trim()
  if (!trimmed) {
    throw new Error(`Invalid ${label}: expected a non-empty value.`)
  }
  if (CONTROL_CHARS_RE.test(trimmed)) {
    throw new Error(`Invalid ${label}: control characters are not allowed.`)
  }
  if (trimmed.startsWith('-')) {
    throw new Error(`Invalid ${label}: value must not start with "-".`)
  }
  return trimmed
}

export function dedupeLocalPaths(
  paths: readonly string[],
  excludePath?: string,
  homeDir?: string,
): string[] {
  const effectiveHome = homeDir?.trim() || homedir()
  const seen = new Set<string>()
  if (excludePath) {
    try {
      seen.add(physicalPath(excludePath))
    } catch {
      seen.add(resolve(excludePath))
    }
  }
  const out: string[] = []
  for (const raw of paths) {
    const trimmed = raw.trim()
    if (!trimmed || CONTROL_CHARS_RE.test(trimmed) || trimmed.startsWith('-')) {
      continue
    }
    const expanded = trimmed.replace(/^~(?=[/\\]|$)/, () => effectiveHome)
    const resolved = isAbsolute(expanded) ? resolve(expanded) : expanded
    let canonical = resolved
    try {
      canonical = physicalPath(resolved)
    } catch {
      canonical = resolved
    }
    if (seen.has(canonical)) continue
    seen.add(canonical)
    out.push(canonical)
  }
  return out
}

/**
 * Builds verified engine CLI `argv` for a Project Main or Worker session.
 * Never mutates `--system-prompt` / `--append-system-prompt` with mutable project
 * directories so Prompt Cache prefixes stay invariant across turns.
 */
export function buildProjectEngineArgv(input: {
  target: ProjectEngineTarget
  mountDirs: readonly string[]
  initialPrompt?: string
  bypassPermissions?: boolean
  sessionBundle?: MaterializedProjectSessionBundle | null
}): {
  argv: string[]
  nativeMountedDirs: string[]
  unmountedDirs: string[]
} {
  const { target, sessionBundle } = input
  const capability = ENGINE_CLI_CAPABILITIES[target.engine]
  const argv: string[] = [target.engine]

  if (target.model?.trim()) {
    const model = assertSafeCliValue(target.model, 'engine model')
    argv.push(capability.modelFlag, model)
  }

  if (target.effort?.trim()) {
    const effort = target.effort.trim()
    if (!SAFE_EFFORT_RE.test(effort)) {
      throw new Error(`Invalid engine effort "${effort}".`)
    }
    if (capability.effortFlag === 'codex-config') {
      argv.push('-c', `model_reasoning_effort=${JSON.stringify(effort)}`)
    } else {
      argv.push(capability.effortFlag, effort)
    }
  }

  const effectiveMountDirs =
    target.engine === 'agy' && sessionBundle?.sessionDir
      ? [...input.mountDirs, sessionBundle.sessionDir]
      : [...input.mountDirs]

  const nativeMountedDirs: string[] = []
  const unmountedDirs: string[] = []
  const mountArgs: string[] = []
  const seenMounts = new Set<string>()
  for (const dir of effectiveMountDirs) {
    const safeDir = assertSafeCliValue(dir, 'mount directory')
    if (seenMounts.has(safeDir)) continue
    seenMounts.add(safeDir)
    if (capability.supportsAddDir && capability.addDirFlag) {
      mountArgs.push(capability.addDirFlag, safeDir)
      nativeMountedDirs.push(safeDir)
    } else {
      unmountedDirs.push(safeDir)
    }
  }

  // Codex rejects `--add-dir` with exit code 1 under its default read-only sandbox;
  // pass `-s workspace-write` unless `bypassPermissions` is enabled (in which case
  // `prepareCodexLaunch` supplies `--dangerously-bypass-approvals-and-sandbox`).
  if (
    target.engine === 'codex' &&
    nativeMountedDirs.length > 0 &&
    input.bypassPermissions !== true
  ) {
    argv.push('-s', 'workspace-write')
  }
  argv.push(...mountArgs)

  let needsClaudeOptionTerminator = false
  if (sessionBundle) {
    const bundleCli = buildProjectSessionBundleCliFlags(
      target.engine,
      sessionBundle,
    )
    argv.push(...bundleCli.flags)
    needsClaudeOptionTerminator = bundleCli.needsClaudeOptionTerminator
  }

  const prompt = input.initialPrompt?.trim()
  if (prompt) {
    if (target.engine === 'agy') {
      argv.push(`--prompt-interactive=${prompt}`)
    } else {
      // Terminate options with `--` so Claude's variadic `--add-dir` / `--mcp-config`
      // can never consume the prompt as a config/directory argument.
      argv.push('--', prompt)
    }
  } else if (needsClaudeOptionTerminator) {
    argv.push('--')
  }

  return { argv, nativeMountedDirs, unmountedDirs }
}

export function buildProjectEnv(input: {
  project: ProjectRecord
  threadId: string
  role: ProjectRole
  projectsSockFile: string
  remoteApi?: ProjectRemoteApiCredentials | null
  isV3Session?: boolean
}): Record<string, string> {
  const env: Record<string, string> = {
    VELA_PROJECT_ID: input.project.id,
    VELA_PROJECT_SLUG: input.project.slug,
    VELA_THREAD_ID: input.threadId,
    VELA_PROJECT_ROLE: input.role,
    VELA_PROJECT_SOCK: input.projectsSockFile,
    ...(input.isV3Session ? { VELA_PROJECT_V3: '1' } : {}),
  }
  const apiUrl = input.remoteApi?.apiUrl?.trim()
  if (apiUrl) {
    if (CONTROL_CHARS_RE.test(apiUrl)) {
      throw new Error(
        'Invalid VELA_PROJECT_API URL: control characters rejected.',
      )
    }
    env.VELA_PROJECT_API = apiUrl
  }
  const token = input.remoteApi?.token?.trim()
  if (token) {
    if (CONTROL_CHARS_RE.test(token)) {
      throw new Error(
        'Invalid VELA_PROJECT_TOKEN: control characters rejected.',
      )
    }
    env.VELA_PROJECT_TOKEN = token
  }
  return env
}

export function mergeProjectLabels(
  extraLabels: Readonly<Record<string, string>> | undefined,
  requiredLabels: Readonly<Record<string, string>>,
): Record<string, string> {
  const out: Record<string, string> = {}
  if (extraLabels) {
    for (const [k, v] of Object.entries(extraLabels)) {
      if (typeof v === 'string') out[k] = v
    }
  }
  return { ...out, ...requiredLabels }
}

/** Normalizes a terminal address, stripping an optional `herdr:` URI prefix. */
export function normalizeProjectTerminalAddress(rawAddress: string): string {
  const trimmed = rawAddress.trim()
  const withoutScheme = trimmed.startsWith('herdr:')
    ? trimmed.slice('herdr:'.length).trim()
    : trimmed
  return validateHerdrAddress(withoutScheme)
}

function normalizePathForRepoMatch(
  rawPath: string,
  machine: string | null,
): string {
  const trimmed = rawPath.trim().replace(/\/+$/, '') || '/'
  if (machine === null) {
    try {
      return physicalPath(trimmed)
    } catch {
      return resolve(trimmed)
    }
  }
  return posix.normalize(trimmed).replace(/\/+$/, '') || '/'
}

export function matchProjectRepoId(
  project: ProjectRecord,
  repoRoot: string | null,
  machine: string | null,
): string | undefined {
  if (!repoRoot) return undefined
  const normalizedRoot = normalizePathForRepoMatch(repoRoot, machine)
  for (const repo of project.repos) {
    if (repo.machine !== machine) continue
    if (normalizePathForRepoMatch(repo.path, machine) === normalizedRoot) {
      return repo.id
    }
  }
  return undefined
}

export function resolveWorkerRepoTarget(
  project: ProjectRecord,
  input: {
    repoId?: string
    repoPath?: string
    machine?: string | null
    baseRef?: string
  },
): {
  repoId?: string
  repoPath: string
  machine: string | null
  defaultBranch: string
} {
  if (input.repoId !== undefined) {
    const found = project.repos.find((r) => r.id === input.repoId)
    if (!found) {
      throw new Error(
        `Repository "${input.repoId}" is not configured in project "${project.slug}".`,
      )
    }
    return {
      repoId: found.id,
      repoPath: found.path,
      machine: found.machine,
      defaultBranch: found.defaultBranch,
    }
  }
  if (input.repoPath !== undefined) {
    const repoPath = assertNonEmptyString(input.repoPath, 'repoPath')
    const machine = input.machine?.trim() || null
    const matched = project.repos.find(
      (r) =>
        r.machine === machine &&
        normalizePathForRepoMatch(r.path, machine) ===
          normalizePathForRepoMatch(repoPath, machine),
    )
    return {
      ...(matched ? { repoId: matched.id } : {}),
      repoPath,
      machine,
      defaultBranch: input.baseRef?.trim() || matched?.defaultBranch || 'HEAD',
    }
  }
  if (project.repos.length === 1) {
    const only = project.repos[0]!
    return {
      repoId: only.id,
      repoPath: only.path,
      machine: only.machine,
      defaultBranch: only.defaultBranch,
    }
  }
  if (project.repos.length === 0) {
    throw new Error(
      `Project "${project.slug}" has no connected repositories. Add a repository or pass repoPath before launching a worker thread.`,
    )
  }
  throw new Error(
    `Project "${project.slug}" has ${project.repos.length} repositories; specify repoId to choose which repository the worker thread should use.`,
  )
}

export type ProjectLaunchBootstrapContext = {
  role: ProjectRole
  projectId: string
  projectSlug: string
  projectName: string
  projectDir: string
  workspaceDir: string
  instructionsFile: string
  activeWorkFile: string
  memoryDir: string
  libraryDir: string
  /** Directories mounted natively via CLI `--add-dir` flags. */
  nativeMountedDirs: string[]
  /**
   * Mutable context directories carried in the initial bootstrap message
   * (for `pi`/`vela` without `--add-dir`, or cross-machine remote SSH repos).
   */
  bootstrapContextDirs: {
    repos: ProjectRepo[]
    linkedFolders: Array<{ id: string; name: string; hostPath: string }>
    libraryDir?: string
    projectDir?: string
  }
}

export function buildBootstrapContext(input: {
  role: ProjectRole
  project: ProjectRecord
  layout: ProjectLayout
  nativeMountedDirs: string[]
  bootstrapContextDirs: ProjectLaunchBootstrapContext['bootstrapContextDirs']
}): ProjectLaunchBootstrapContext {
  const { role, project, layout, nativeMountedDirs, bootstrapContextDirs } =
    input
  return {
    role,
    projectId: project.id,
    projectSlug: project.slug,
    projectName: project.name,
    projectDir: layout.projectDir,
    workspaceDir: layout.workspaceDir,
    instructionsFile: layout.instructionsFile,
    activeWorkFile: layout.activeWorkFile,
    memoryDir: layout.memoryDir,
    libraryDir: layout.libraryDir,
    nativeMountedDirs,
    bootstrapContextDirs,
  }
}

export function resolveWorktreeRunSetupScript(
  configuredScript: string,
  explicitOverride: boolean | undefined,
): boolean {
  if (explicitOverride === false) return false
  const normalized = configuredScript.trim().replace(/^\.\//, '')
  if (!normalized) {
    return explicitOverride === true
  }
  if (normalized === DEFAULT_WORKTREE_SETUP_SCRIPT) {
    return true
  }
  throw new Error(
    `Custom worktreeSetupScript "${configuredScript}" is not supported by GitWorktreeService (only "${DEFAULT_WORKTREE_SETUP_SCRIPT}" or empty to disable is supported). Update project worktreeSetupScript or pass runSetupScript: false.`,
  )
}

export function mergeProjectEngineTarget(
  base: ProjectEngineTarget,
  override?: Partial<ProjectEngineTarget>,
): ProjectEngineTarget {
  if (!override) return { ...base }
  const nextEngine = override.engine ?? base.engine
  const sameEngine = nextEngine === base.engine
  const model =
    override.model !== undefined
      ? override.model
      : sameEngine
        ? base.model
        : undefined
  const effort =
    override.effort !== undefined
      ? override.effort
      : sameEngine
        ? base.effort
        : undefined
  return {
    engine: nextEngine,
    ...(model !== undefined ? { model } : {}),
    ...(effort !== undefined ? { effort } : {}),
  }
}

export function buildWorktreeBranchSuggestion(
  projectSlug: string,
  title: string,
  suffix: string,
): string {
  const titleSlug = title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 28)
    .replace(/-+$/g, '')
  const seg = titleSlug || 'thread'
  return `vela/${projectSlug}/${seg}-${suffix}`
}

/** Builds per-wake environment variables (refreshing local or remote v3 session bundle when wired). */
export async function buildProjectWakeEnv(input: {
  project: ProjectRecord
  threadId: string
  role: 'main' | 'thread'
  engine?: ProjectEngineId
  machine?: string | null
  agentDir?: string
  projectsSockFile: string
  mcpSessionProvider?: ProjectMcpSessionProvider | null
  machineExec?: ProjectRemoteMachineExec | null
  injectHostContext?: boolean
  home?: string
  env?: Record<string, string | undefined>
  remoteApiProvider?:
    | ((ctx: {
        project: ProjectRecord
        threadId: string
        role: 'main' | 'thread'
        machine: string | null
      }) =>
        | Promise<Parameters<typeof buildProjectEnv>[0]['remoteApi']>
        | Parameters<typeof buildProjectEnv>[0]['remoteApi'])
    | null
  onTokenMinted?: (token: string) => void
  onBundleReady?: (bundle: MaterializedProjectSessionBundle) => void
  now?: () => number
}): Promise<Record<string, string>> {
  const { project, threadId, role, projectsSockFile } = input
  const machine = input.machine ?? null
  const engine =
    input.engine ??
    (role === 'main'
      ? project.engineDefaults.coordinator.engine
      : project.engineDefaults.defaultThread.engine)
  if (input.mcpSessionProvider && (machine !== null || input.agentDir)) {
    const creds = await input.mcpSessionProvider({
      project,
      threadId,
      role,
      engine,
      machine,
    })
    if (creds) {
      input.onTokenMinted?.(creds.token)
      if (machine === null && input.agentDir) {
        const { bundle, codexToken } = await refreshProjectWakeSessionBundle({
          agentDir: input.agentDir,
          projectSlug: project.slug,
          threadId,
          role,
          engine,
          mcpUrl: creds.url,
          token: creds.token,
          sessionId: creds.sessionId,
          injectHostContext: input.injectHostContext,
          home: input.home,
          env: input.env,
          now: input.now,
        })
        input.onBundleReady?.(bundle)
        return buildProjectEnv({
          project,
          threadId,
          role,
          projectsSockFile,
          remoteApi: codexToken ? { token: codexToken } : null,
          isV3Session: true,
        })
      }
      if (machine !== null) {
        const sessionId =
          creds.sessionId?.trim() || projectSessionIdFor(project.slug, threadId)
        const bundle = await materializeRemoteProjectSessionBundle({
          machine,
          sessionId,
          engine,
          role,
          projectSlug: project.slug,
          threadId,
          mcpUrl: creds.url,
          token: creds.token,
          injectHostContext: input.injectHostContext,
          machineExec: input.machineExec,
        })
        if (bundle) {
          input.onBundleReady?.(bundle)
          return buildProjectEnv({
            project,
            threadId,
            role,
            projectsSockFile,
            remoteApi: engine === 'codex' ? { token: creds.token } : null,
            isV3Session: true,
          })
        }
      }
    }
  }
  const remoteApi = input.remoteApiProvider
    ? await input.remoteApiProvider({
        project,
        threadId,
        role,
        machine,
      })
    : null
  if (remoteApi?.token) input.onTokenMinted?.(remoteApi.token)
  return buildProjectEnv({
    project,
    threadId,
    role,
    projectsSockFile,
    remoteApi,
  })
}
