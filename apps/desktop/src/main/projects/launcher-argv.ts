/**
 * Pure CLI flag, `--add-dir`, environment, label, and repository resolution
 * helpers for `ProjectLauncher`, driven by `HerdrEngineAdapter.cli` descriptors.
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
import {
  ADAPTER_REGISTRY,
  REGISTERED_ENGINE_IDS,
  requireHerdrEngineAdapter,
} from '../herdr/adapters/registry.ts'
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
  ensureProjectTurnStateInitialized,
  type MaterializedProjectSessionBundle,
  materializeProjectSessionBundle,
  projectSessionIdFor,
  refreshProjectWakeSessionBundle,
} from './session-bundle.ts'
import { assertNonEmptyString } from './store-schemas.ts'

export { attachProjectSessionBundleToArgv }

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
> = Object.fromEntries(
  REGISTERED_ENGINE_IDS.map((id) => {
    const { supportsAddDir, addDirFlag, modelFlag, effortFlag } =
      ADAPTER_REGISTRY[id].cli
    return [id, { supportsAddDir, addDirFlag, modelFlag, effortFlag }]
  }),
) as Record<ProjectEngineId, EngineCliCapability>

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

function resolvePhysicalOrLexical(rawPath: string): string {
  try {
    return physicalPath(rawPath)
  } catch {
    return resolve(rawPath)
  }
}

async function resolveAndMaterializeBundle(input: {
  mode: 'launch' | 'wake'
  project: ProjectRecord
  threadId: string
  role: ProjectRole
  engine: ProjectEngineId
  machine: string | null
  agentDir?: string
  explicitMcpSession?: ProjectMcpSessionCredentials | null
  mcpSessionProvider?: ProjectMcpSessionProvider | null
  injectHostContext?: boolean
  home?: string
  env?: Record<string, string | undefined>
  machineExec?: ProjectRemoteMachineExec | null
  onTokenMinted?: (token: string) => void
  now?: () => number
}): Promise<{
  bundle: MaterializedProjectSessionBundle
  mcpToken: string | null
} | null> {
  if (input.mode === 'wake' && input.machine === null && !input.agentDir) {
    return null
  }
  const creds =
    input.explicitMcpSession !== undefined
      ? input.explicitMcpSession
      : await input.mcpSessionProvider?.({
          project: input.project,
          threadId: input.threadId,
          role: input.role,
          engine: input.engine,
          machine: input.machine,
        })
  if (!creds) return null
  input.onTokenMinted?.(creds.token)
  const cli = requireHerdrEngineAdapter(input.engine).cli
  const sessionId =
    creds.sessionId?.trim() ||
    projectSessionIdFor(input.project.slug, input.threadId)
  const common = {
    engine: input.engine,
    role: input.role,
    projectSlug: input.project.slug,
    threadId: input.threadId,
    mcpUrl: creds.url,
    token: creds.token,
    injectHostContext: input.injectHostContext,
  }
  if (input.machine === null) {
    if (!input.agentDir) return null
    const localArgs = {
      ...common,
      agentDir: input.agentDir,
      home: input.home,
      env: input.env,
      now: input.now,
    }
    if (input.mode === 'wake') {
      const { bundle, codexToken } = await refreshProjectWakeSessionBundle({
        ...localArgs,
        sessionId: creds.sessionId,
      })
      return { bundle, mcpToken: codexToken }
    }
    return {
      bundle: await materializeProjectSessionBundle({
        ...localArgs,
        sessionId,
      }),
      mcpToken: cli.passesMcpTokenInEnv ? creds.token : null,
    }
  }
  const bundle = await materializeRemoteProjectSessionBundle({
    ...common,
    machine: input.machine,
    sessionId,
    machineExec: input.machineExec,
  })
  if (!bundle) return null
  if (
    bundle.remote &&
    input.agentDir &&
    cli.needsLocalTurnStateForRemoteBundle
  ) {
    await ensureProjectTurnStateInitialized({
      agentDir: input.agentDir,
      sessionId,
      preserveExisting: true,
      now: input.now,
    })
  }
  return { bundle, mcpToken: cli.passesMcpTokenInEnv ? creds.token : null }
}

export async function prepareProjectSessionLaunch(input: {
  agentDir: string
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
  const cli = requireHerdrEngineAdapter(input.target.engine).cli
  const materialized = await resolveAndMaterializeBundle({
    ...input,
    mode: 'launch',
    engine: input.target.engine,
  })
  const sessionBundle = materialized?.bundle ?? null
  try {
    const built = buildProjectEngineArgv({
      target: input.target,
      mountDirs: input.mountDirs,
      initialPrompt: input.initialPrompt,
      bypassPermissions: input.bypassPermissions,
      sessionBundle,
    })
    return {
      argv: built.argv,
      nativeMountedDirs: built.nativeMountedDirs,
      env: buildProjectEnv({
        project: input.project,
        threadId: input.threadId,
        role: input.role,
        mcpToken: materialized?.mcpToken ?? null,
        hasV3Bundle: Boolean(sessionBundle),
      }),
      sessionBundle,
    }
  } catch (error) {
    if (
      sessionBundle &&
      (!sessionBundle.remote || cli.needsLocalTurnStateForRemoteBundle)
    ) {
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
  if (!trimmed) throw new Error(`Invalid ${label}: expected a non-empty value.`)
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
  const seen = new Set<string>(
    excludePath ? [resolvePhysicalOrLexical(excludePath)] : [],
  )
  const out: string[] = []
  for (const raw of paths) {
    const trimmed = raw.trim()
    if (!trimmed || CONTROL_CHARS_RE.test(trimmed) || trimmed.startsWith('-')) {
      continue
    }
    const expanded = trimmed.replace(/^~(?=[/\\]|$)/, () => effectiveHome)
    const canonical = resolvePhysicalOrLexical(
      isAbsolute(expanded) ? resolve(expanded) : expanded,
    )
    if (!seen.has(canonical)) {
      seen.add(canonical)
      out.push(canonical)
    }
  }
  return out
}

/** Builds verified engine CLI `argv` for a Project Main or Worker session. */
export function buildProjectEngineArgv(input: {
  target: ProjectEngineTarget
  mountDirs: readonly string[]
  initialPrompt?: string
  bypassPermissions?: boolean
  sessionBundle?: MaterializedProjectSessionBundle | null
}): { argv: string[]; nativeMountedDirs: string[]; unmountedDirs: string[] } {
  const { target, sessionBundle } = input
  const cli = requireHerdrEngineAdapter(target.engine).cli
  const argv: string[] = [target.engine]

  if (target.model?.trim()) {
    argv.push(cli.modelFlag, assertSafeCliValue(target.model, 'engine model'))
  }
  if (target.effort?.trim()) {
    const effort = target.effort.trim()
    if (!SAFE_EFFORT_RE.test(effort)) {
      throw new Error(`Invalid engine effort "${effort}".`)
    }
    argv.push(
      ...(cli.effortFlag === 'codex-config'
        ? ['-c', `model_reasoning_effort=${JSON.stringify(effort)}`]
        : [cli.effortFlag, effort]),
    )
  }

  const effectiveMountDirs =
    cli.mountSessionBundleDir && sessionBundle?.sessionDir
      ? [...input.mountDirs, sessionBundle.sessionDir]
      : input.mountDirs
  const nativeMountedDirs: string[] = []
  const unmountedDirs: string[] = []
  const mountArgs: string[] = []
  const seenMounts = new Set<string>()
  for (const dir of effectiveMountDirs) {
    const safeDir = assertSafeCliValue(dir, 'mount directory')
    if (seenMounts.has(safeDir)) continue
    seenMounts.add(safeDir)
    if (cli.supportsAddDir && cli.addDirFlag) {
      mountArgs.push(cli.addDirFlag, safeDir)
      nativeMountedDirs.push(safeDir)
    } else {
      unmountedDirs.push(safeDir)
    }
  }

  if (
    cli.addDirRequiresWorkspaceWriteSandbox &&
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
    argv.push(
      ...(cli.interactivePromptFlag
        ? [`${cli.interactivePromptFlag}=${prompt}`]
        : ['--', prompt]),
    )
  } else if (needsClaudeOptionTerminator) {
    argv.push('--')
  }

  return { argv, nativeMountedDirs, unmountedDirs }
}

function buildProjectEnv(input: {
  project: ProjectRecord
  threadId: string
  role: ProjectRole
  mcpToken?: string | null
  hasV3Bundle?: boolean
}): Record<string, string> {
  const token = input.mcpToken?.trim()
  if (token && CONTROL_CHARS_RE.test(token)) {
    throw new Error('Invalid VELA_PROJECT_TOKEN: control characters rejected.')
  }
  return {
    VELA_PROJECT_ID: input.project.id,
    VELA_PROJECT_SLUG: input.project.slug,
    VELA_THREAD_ID: input.threadId,
    VELA_PROJECT_ROLE: input.role,
    ...(input.hasV3Bundle ? { VELA_PROJECT_V3: '1' } : {}),
    ...(token ? { VELA_PROJECT_TOKEN: token } : {}),
  }
}

export function mergeProjectLabels(
  extraLabels: Readonly<Record<string, string>> | undefined,
  requiredLabels: Readonly<Record<string, string>>,
): Record<string, string> {
  const out: Record<string, string> = {}
  for (const [k, v] of Object.entries(extraLabels ?? {})) {
    if (typeof v === 'string') out[k] = v
  }
  return { ...out, ...requiredLabels }
}

/** Normalizes a terminal address, stripping an optional `herdr:` URI prefix. */
export function normalizeProjectTerminalAddress(rawAddress: string): string {
  const trimmed = rawAddress.trim()
  return validateHerdrAddress(
    trimmed.startsWith('herdr:') ? trimmed.slice(6).trim() : trimmed,
  )
}

function normalizePathForRepoMatch(
  rawPath: string,
  machine: string | null,
): string {
  const trimmed = rawPath.trim().replace(/\/+$/, '') || '/'
  return machine === null
    ? resolvePhysicalOrLexical(trimmed)
    : posix.normalize(trimmed).replace(/\/+$/, '') || '/'
}

export function matchProjectRepoId(
  project: ProjectRecord,
  repoRoot: string | null,
  machine: string | null,
): string | undefined {
  if (!repoRoot) return undefined
  const normalizedRoot = normalizePathForRepoMatch(repoRoot, machine)
  return project.repos.find(
    (repo) =>
      repo.machine === machine &&
      normalizePathForRepoMatch(repo.path, machine) === normalizedRoot,
  )?.id
}

const toRepoTarget = (repo: ProjectRepo) => ({
  repoId: repo.id,
  repoPath: repo.path,
  machine: repo.machine,
  defaultBranch: repo.defaultBranch,
})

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
    return toRepoTarget(found)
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
  if (project.repos.length === 1) return toRepoTarget(project.repos[0]!)
  throw new Error(
    project.repos.length === 0
      ? `Project "${project.slug}" has no connected repositories. Add a repository or pass repoPath before launching a worker thread.`
      : `Project "${project.slug}" has ${project.repos.length} repositories; specify repoId to choose which repository the worker thread should use.`,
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
  memoryDir: string
  libraryDir: string
  nativeMountedDirs: string[]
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
  const { project, layout, ...rest } = input
  return {
    ...rest,
    projectId: project.id,
    projectSlug: project.slug,
    projectName: project.name,
    projectDir: layout.projectDir,
    workspaceDir: layout.workspaceDir,
    instructionsFile: layout.instructionsFile,
    memoryDir: layout.memoryDir,
    libraryDir: layout.libraryDir,
  }
}

export function resolveWorktreeRunSetupScript(
  configuredScript: string,
  explicitOverride: boolean | undefined,
): boolean {
  if (explicitOverride === false) return false
  const normalized = configuredScript.trim().replace(/^\.\//, '')
  if (!normalized) return explicitOverride === true
  if (normalized === DEFAULT_WORKTREE_SETUP_SCRIPT) return true
  throw new Error(
    `Custom worktreeSetupScript "${configuredScript}" is not supported by GitWorktreeService (only "${DEFAULT_WORKTREE_SETUP_SCRIPT}" or empty to disable is supported). Update project worktreeSetupScript or pass runSetupScript: false.`,
  )
}

export function mergeProjectEngineTarget(
  base: ProjectEngineTarget,
  override?: Partial<ProjectEngineTarget>,
): ProjectEngineTarget {
  if (!override) return { ...base }
  const engine = override.engine ?? base.engine
  const same = engine === base.engine
  const model = override.model ?? (same ? base.model : undefined)
  const effort = override.effort ?? (same ? base.effort : undefined)
  return {
    engine,
    ...(model !== undefined ? { model } : {}),
    ...(effort !== undefined ? { effort } : {}),
  }
}

export function buildWorktreeBranchSuggestion(
  projectSlug: string,
  title: string,
  suffix: string,
): string {
  const seg =
    title
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 28)
      .replace(/-+$/g, '') || 'thread'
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
  mcpSessionProvider?: ProjectMcpSessionProvider | null
  machineExec?: ProjectRemoteMachineExec | null
  injectHostContext?: boolean
  home?: string
  env?: Record<string, string | undefined>
  onTokenMinted?: (token: string) => void
  onBundleReady?: (bundle: MaterializedProjectSessionBundle) => void
  now?: () => number
}): Promise<Record<string, string>> {
  const { project, threadId, role } = input
  const outcome = await resolveAndMaterializeBundle({
    ...input,
    mode: 'wake',
    machine: input.machine ?? null,
    engine:
      input.engine ??
      (role === 'main'
        ? project.engineDefaults.coordinator.engine
        : project.engineDefaults.defaultThread.engine),
  })
  if (outcome) input.onBundleReady?.(outcome.bundle)
  return buildProjectEnv({
    project,
    threadId,
    role,
    ...(outcome ? { mcpToken: outcome.mcpToken } : {}),
    hasV3Bundle: Boolean(outcome),
  })
}
