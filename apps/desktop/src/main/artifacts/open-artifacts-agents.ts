/**
 * Strictly opt-in agent plugin/skill installer wrapping Vela Desktop's bundled
 * `@openartifactsai/cli` (`scripts/open-artifacts.mjs`).
 *
 * Restraint & security invariants:
 * - Never auto-installs, updates, or removes any plugin or skill on startup or
 *   daemon start; mutations run ONLY on explicit user clicks from Settings.
 * - Strict allowlist of Vela's 5 supported engines (`vela`, `claude-code`,
 *   `codex`, `antigravity`, `pi`) and 3 actions (`install`, `update`, `uninstall`).
 * - Never invokes a shell (`execFile` only), uses `ELECTRON_RUN_AS_NODE=1` on
 *   `process.execPath`, hydrates bare GUI `PATH` on a cloned child env, and
 *   strips inherited agent-session markers so user-clicked Desktop GUI actions
 *   succeed even when Desktop is launched from an agent terminal.
 * - Keeps Vela's skill strictly inside `<VELA_DIR>/skills/open-artifacts`
 *   (default `~/.vela/skills/open-artifacts`) without touching `~/.agents/skills`,
 *   and refuses destructive removal of manually placed unmanaged skills.
 */

import { execFile } from 'node:child_process'
import { existsSync, realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'
import {
  OPEN_ARTIFACTS_HARNESS_NAME,
  OPEN_ARTIFACTS_INSTALLABLE_AGENTS,
  type OpenArtifactsAgentAction,
  type OpenArtifactsAgentBridge,
  type OpenArtifactsAgentInstallState,
  type OpenArtifactsAgentIntegration,
  type OpenArtifactsAgentIntegrationsSnapshot,
  type OpenArtifactsAgentManageResult,
  type OpenArtifactsInstallableAgentId,
} from '../../shared/open-artifacts.ts'
import { hydrateDesktopProcessPath } from '../login-shell-path.ts'
import {
  type BundledOpenArtifactsRuntime,
  errorMessageOf,
  KeyedSerialQueue,
  resolveClientHome,
} from './open-artifacts-runtime.ts'
import { isOpenArtifactsDisabled } from './open-artifacts-security.ts'

const execFileAsync = promisify(execFile)

const LIST_TIMEOUT_MS = 15_000
const MUTATE_TIMEOUT_MS = 60_000
const MAX_CLI_BUFFER_BYTES = 2 * 1024 * 1024
const VELA_SKILL_DIR_NAME = 'open-artifacts'

const AGENT_LABELS: Record<OpenArtifactsInstallableAgentId, string> = {
  vela: 'Vela',
  'claude-code': 'Claude Code',
  codex: 'Codex',
  antigravity: 'Antigravity',
  pi: 'Pi',
}

/**
 * Env vars read by `@openartifactsai/cli`'s `agentSessionOf()` guard to block
 * autonomous agents from modifying another agent's plugins. Stripped ONLY in
 * user-initiated Settings GUI subprocesses so launching Desktop from a dev
 * terminal inside an agent does not block explicit user clicks.
 */
const AGENT_SESSION_MARKER_VARS = [
  'ANTIGRAVITY_AGENT',
  'ANTIGRAVITY_CONVERSATION_ID',
  'CLAUDECODE',
  'CLAUDE_CODE_SESSION_ID',
  'CODEBUDDY_SESSION_ID',
  'CODEX_THREAD_ID',
  'DOUBAO_OFFICE_AGENT_NAME',
  'GROK_AGENT',
  'GROK_SESSION_ID',
  'HERMES_AGENT',
  'HERMES_SESSION_KEY',
  'KIMI_CODE_SESSION_ID',
  'MCP_VM_CONVERSATION_ID',
  'OMP_BASH_SESSION',
  'OPENCODE_SESSION_ID',
  'PI_CODING_AGENT',
  'PI_SESSION_ID',
  'OPEN_ARTIFACTS_HARNESS',
  'OPEN_ARTIFACTS_SESSION',
  'OPEN_ARTIFACT_HARNESS',
  'OPEN_ARTIFACT_SESSION',
] as const

type CliAppRecord = {
  id?: unknown
  title?: unknown
  app?: { found?: unknown }
  plugin?: { state?: unknown; version?: unknown; path?: unknown }
  actions?: unknown
  notes?: unknown
}

type CliSkillRecord = {
  path?: unknown
  version?: unknown
  state?: unknown
  managed?: unknown
}

type CliAgentsListPayload = {
  version?: unknown
  apps?: unknown
  skills?: unknown
}

type CliExecResult = {
  ok: boolean
  stdout: string
  stderr: string
  exitCode: number | null
  errorMessage?: string
}

export type OpenArtifactsAgentManagerOptions = {
  runtime?: BundledOpenArtifactsRuntime | null
  env?: Record<string, string | undefined>
  home?: string
  /** Override CLI runner for deterministic unit tests. */
  runCli?: (
    args: readonly string[],
    timeoutMs: number,
  ) => Promise<CliExecResult>
}

function canonicalPath(raw: string): string {
  const resolved = path.resolve(raw)
  try {
    return realpathSync(resolved)
  } catch {
    return resolved
  }
}

function resolveUserHome(env: Record<string, string | undefined>): string {
  return env.HOME?.trim() || env.USERPROFILE?.trim() || homedir()
}

function resolveVelaSkillsDir(env: Record<string, string | undefined>): string {
  const explicitVelaDir = env.VELA_DIR?.trim()
  const baseDir = explicitVelaDir
    ? path.resolve(explicitVelaDir)
    : path.join(resolveUserHome(env), '.vela')
  return path.join(baseDir, 'skills')
}

function parseJsonObject(raw: string): Record<string, unknown> | null {
  const trimmed = raw.trim()
  if (!trimmed) return null
  try {
    const parsed: unknown = JSON.parse(trimmed)
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null
  } catch {
    return null
  }
}

function extractCliFailureMessage(
  result: CliExecResult,
  parsed: Record<string, unknown> | null,
): string {
  if (parsed) {
    for (const key of ['error', 'message', 'detail'] as const) {
      const value = parsed[key]
      if (typeof value === 'string' && value.trim()) return value.trim()
    }
    if (Array.isArray(parsed.steps)) {
      for (const step of parsed.steps) {
        if (
          step &&
          typeof step === 'object' &&
          typeof (step as { code?: unknown }).code === 'number' &&
          (step as { code: number }).code !== 0 &&
          typeof (step as { tail?: unknown }).tail === 'string' &&
          (step as { tail: string }).tail.trim()
        ) {
          return (step as { tail: string }).tail.trim()
        }
      }
    }
  }
  const stderrLine = result.stderr
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find(Boolean)
  if (stderrLine) return stderrLine
  return result.errorMessage || 'Agent integration command failed.'
}

function readStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  return value.filter((item): item is string => typeof item === 'string')
}

function mapExternalAppState(
  found: boolean,
  pluginState: string | null,
): OpenArtifactsAgentInstallState {
  switch (pluginState) {
    case 'current':
    case 'newer':
    case 'dev':
      return 'installed'
    case 'outdated':
    case 'legacy':
      return 'outdated'
    case 'broken':
      return 'broken'
    default:
      return found ? 'not_installed' : 'not_found'
  }
}

function mapExternalAppActions(
  cliActions: readonly string[],
  pluginState: string | null,
): OpenArtifactsAgentAction[] {
  const actions: OpenArtifactsAgentAction[] = []
  if (cliActions.includes('install')) {
    actions.push('install')
  }
  if (
    cliActions.includes('update') ||
    cliActions.includes('migrate') ||
    (pluginState === 'broken' && cliActions.includes('repair'))
  ) {
    actions.push('update')
  }
  if (
    cliActions.includes('uninstall') ||
    cliActions.includes('remove-legacy')
  ) {
    actions.push('uninstall')
  }
  return actions
}

function extractExternalAppNote(
  found: boolean,
  pluginState: string | null,
  notes: unknown,
): string | undefined {
  if (pluginState === 'dev') return 'Linked development plugin'
  if (pluginState === 'legacy') return 'Older plugin version detected'
  if (pluginState === 'broken') return 'Plugin files need repair'
  if (!found) return undefined
  if (Array.isArray(notes)) {
    for (const note of notes) {
      if (!note || typeof note !== 'object') continue
      const code = (note as { code?: unknown }).code
      if (code === 'cli-not-found') return 'CLI command not found on PATH'
      if (code === 'runtime-incomplete') return 'Local runtime is incomplete'
    }
  }
  return undefined
}

function resolveVelaSkillEntry(
  skills: readonly CliSkillRecord[],
  velaSkillDir: string,
): {
  integration: OpenArtifactsAgentIntegration
  managedPath: string | null
  cliState: string | null
} {
  const expectedCanonical = canonicalPath(velaSkillDir)
  const matched = skills.find(
    (item) =>
      typeof item.path === 'string' &&
      item.path.trim().length > 0 &&
      canonicalPath(item.path) === expectedCanonical,
  )

  if (matched && typeof matched.path === 'string') {
    const rawState =
      typeof matched.state === 'string' ? matched.state : 'current'
    const version =
      typeof matched.version === 'string' && matched.version.trim()
        ? matched.version.trim()
        : null
    const managed = matched.managed !== false
    const state: OpenArtifactsAgentInstallState =
      rawState === 'outdated'
        ? 'outdated'
        : rawState === 'broken'
          ? 'broken'
          : 'installed'
    const actions: OpenArtifactsAgentAction[] = []
    if (managed && (state === 'outdated' || state === 'broken')) {
      actions.push('update')
    }
    if (managed) {
      actions.push('uninstall')
    }
    return {
      integration: {
        id: OPEN_ARTIFACTS_HARNESS_NAME,
        title: AGENT_LABELS.vela,
        found: true,
        state,
        version,
        actions,
        ...(!managed ? { note: 'Installed manually' } : {}),
      },
      managedPath: managed ? matched.path : null,
      cliState: rawState,
    }
  }

  // Respect manually placed skills on disk without offering destructive removal.
  if (existsSync(path.join(velaSkillDir, 'SKILL.md'))) {
    return {
      integration: {
        id: OPEN_ARTIFACTS_HARNESS_NAME,
        title: AGENT_LABELS.vela,
        found: true,
        state: 'installed',
        version: null,
        actions: [],
        note: 'Installed manually',
      },
      managedPath: null,
      cliState: 'manual',
    }
  }

  return {
    integration: {
      id: OPEN_ARTIFACTS_HARNESS_NAME,
      title: AGENT_LABELS.vela,
      found: true,
      state: 'not_installed',
      version: null,
      actions: ['install'],
    },
    managedPath: null,
    cliState: 'absent',
  }
}

export class OpenArtifactsAgentManager implements OpenArtifactsAgentBridge {
  private readonly env: Record<string, string | undefined>
  private readonly disabled: boolean
  private readonly resolvedHome: string | undefined
  private readonly cliScript: string | null
  private readonly runtimeVersion: string | null
  private readonly queue = new KeyedSerialQueue()
  private disposed = false

  constructor(private readonly options: OpenArtifactsAgentManagerOptions = {}) {
    this.env = options.env ?? process.env
    this.disabled = isOpenArtifactsDisabled(this.env)
    this.resolvedHome = resolveClientHome({
      home: options.home,
      env: this.env,
    })
    const runtime = options.runtime ?? null
    const candidateScript = runtime
      ? path.join(runtime.dir, 'scripts', 'open-artifacts.mjs')
      : null
    this.cliScript =
      candidateScript && existsSync(candidateScript) ? candidateScript : null
    this.runtimeVersion = this.cliScript && runtime ? runtime.version : null
  }

  dispose(): void {
    this.disposed = true
  }

  async listAgentIntegrations(): Promise<OpenArtifactsAgentIntegrationsSnapshot> {
    if (this.disabled || this.disposed) {
      return { runtimeVersion: null, available: false, agents: [] }
    }
    if (!this.cliScript && !this.options.runCli) {
      return { runtimeVersion: null, available: false, agents: [] }
    }
    const inspect = await this.inspectRawList()
    return inspect.snapshot
  }

  manageAgentIntegration(
    id: OpenArtifactsInstallableAgentId,
    action: OpenArtifactsAgentAction,
  ): Promise<OpenArtifactsAgentManageResult> {
    return this.queue.run(id, async () => {
      if (this.disabled || this.disposed) {
        return {
          ok: false,
          id,
          action,
          snapshot: { runtimeVersion: null, available: false, agents: [] },
          error: 'Shared artifact service is disabled in this environment.',
        }
      }
      if (!this.cliScript && !this.options.runCli) {
        return {
          ok: false,
          id,
          action,
          snapshot: { runtimeVersion: null, available: false, agents: [] },
          error: 'No local artifact service runtime is available.',
        }
      }

      const before = await this.inspectRawList()
      if (!before.snapshot.available) {
        return {
          ok: false,
          id,
          action,
          snapshot: before.snapshot,
          error:
            before.snapshot.error ||
            'Could not inspect current agent integrations.',
        }
      }

      const args = this.resolveMutationArgs(id, action, before)
      if (!args.ok) {
        return {
          ok: false,
          id,
          action,
          snapshot: before.snapshot,
          error: args.error,
        }
      }

      const execRes = await this.execCli(args.argv, MUTATE_TIMEOUT_MS)
      const parsed = parseJsonObject(execRes.stdout)
      const cliOk = execRes.ok && (parsed === null || parsed.ok !== false)
      const error = cliOk
        ? undefined
        : extractCliFailureMessage(execRes, parsed)
      const after = await this.inspectRawList()

      return {
        ok: cliOk,
        id,
        action,
        snapshot: after.snapshot,
        ...(error ? { error } : {}),
      }
    })
  }

  private resolveMutationArgs(
    id: OpenArtifactsInstallableAgentId,
    action: OpenArtifactsAgentAction,
    inspected: {
      velaSkillsDir: string
      velaManagedPath: string | null
      velaCliState: string | null
      rawAppsById: Map<
        string,
        { cliActions: string[]; pluginState: string | null }
      >
    },
  ): { ok: true; argv: string[] } | { ok: false; error: string } {
    if (id === OPEN_ARTIFACTS_HARNESS_NAME) {
      if (action === 'install') {
        if (inspected.velaCliState === 'manual') {
          return {
            ok: false,
            error:
              'A manually installed Vela skill already exists and will not be overwritten automatically.',
          }
        }
        return {
          ok: true,
          argv: [
            'agents',
            'skill',
            'install',
            '--global',
            '--dir',
            inspected.velaSkillsDir,
            '--json',
          ],
        }
      }
      if (!inspected.velaManagedPath) {
        return {
          ok: false,
          error:
            action === 'uninstall'
              ? 'No managed Vela skill is installed to remove.'
              : 'No managed Vela skill is installed to update.',
        }
      }
      return {
        ok: true,
        argv: [
          'agents',
          'skill',
          action === 'update' ? 'update' : 'remove',
          inspected.velaManagedPath,
          '--json',
        ],
      }
    }

    const appInfo = inspected.rawAppsById.get(id)
    if (!appInfo) {
      return {
        ok: false,
        error: `${AGENT_LABELS[id]} integration status could not be verified.`,
      }
    }
    let subcommand: string | null = null
    if (action === 'install') {
      subcommand = appInfo.cliActions.includes('install') ? 'install' : null
    } else if (action === 'update') {
      if (appInfo.cliActions.includes('update')) subcommand = 'update'
      else if (appInfo.cliActions.includes('migrate')) subcommand = 'migrate'
      else if (appInfo.cliActions.includes('repair')) subcommand = 'repair'
    } else if (action === 'uninstall') {
      if (appInfo.cliActions.includes('uninstall')) subcommand = 'uninstall'
      else if (appInfo.cliActions.includes('remove-legacy')) {
        subcommand = 'remove-legacy'
      }
    }
    if (!subcommand) {
      return {
        ok: false,
        error: `Action "${action}" is not currently available for ${AGENT_LABELS[id]}.`,
      }
    }
    return {
      ok: true,
      argv: ['agents', subcommand, id, '--json'],
    }
  }

  private async inspectRawList(): Promise<{
    snapshot: OpenArtifactsAgentIntegrationsSnapshot
    velaSkillsDir: string
    velaManagedPath: string | null
    velaCliState: string | null
    rawAppsById: Map<
      string,
      { cliActions: string[]; pluginState: string | null }
    >
  }> {
    const velaSkillsDir = resolveVelaSkillsDir(this.env)
    const velaSkillDir = path.join(velaSkillsDir, VELA_SKILL_DIR_NAME)
    const rawAppsById = new Map<
      string,
      { cliActions: string[]; pluginState: string | null }
    >()

    const execRes = await this.execCli(
      ['agents', 'list', '--json'],
      LIST_TIMEOUT_MS,
    )
    const parsed = parseJsonObject(
      execRes.stdout,
    ) as CliAgentsListPayload | null
    if (!execRes.ok || !parsed || !Array.isArray(parsed.apps)) {
      return {
        snapshot: {
          runtimeVersion: this.runtimeVersion,
          available: false,
          agents: [],
          error: extractCliFailureMessage(
            execRes,
            parsed as Record<string, unknown> | null,
          ),
        },
        velaSkillsDir,
        velaManagedPath: null,
        velaCliState: null,
        rawAppsById,
      }
    }

    const version =
      typeof parsed.version === 'string' && parsed.version.trim()
        ? parsed.version.trim()
        : this.runtimeVersion
    const skills = Array.isArray(parsed.skills)
      ? (parsed.skills as CliSkillRecord[])
      : []
    const velaResolved = resolveVelaSkillEntry(skills, velaSkillDir)

    const appsById = new Map<string, CliAppRecord>()
    for (const item of parsed.apps as CliAppRecord[]) {
      if (item && typeof item.id === 'string') {
        appsById.set(item.id, item)
      }
    }

    const agents: OpenArtifactsAgentIntegration[] = []
    for (const id of OPEN_ARTIFACTS_INSTALLABLE_AGENTS) {
      if (id === OPEN_ARTIFACTS_HARNESS_NAME) {
        agents.push(velaResolved.integration)
        continue
      }
      const raw = appsById.get(id)
      const found = raw?.app?.found === true
      const pluginState =
        typeof raw?.plugin?.state === 'string' ? raw.plugin.state : null
      const pluginVersion =
        typeof raw?.plugin?.version === 'string' && raw.plugin.version.trim()
          ? raw.plugin.version.trim()
          : null
      const cliActions = readStringArray(raw?.actions)
      rawAppsById.set(id, { cliActions, pluginState })
      const note = extractExternalAppNote(found, pluginState, raw?.notes)
      agents.push({
        id,
        title: AGENT_LABELS[id],
        found,
        state: mapExternalAppState(found, pluginState),
        version: pluginVersion,
        actions: mapExternalAppActions(cliActions, pluginState),
        ...(note ? { note } : {}),
      })
    }

    return {
      snapshot: {
        runtimeVersion: version,
        available: true,
        agents,
      },
      velaSkillsDir,
      velaManagedPath: velaResolved.managedPath,
      velaCliState: velaResolved.cliState,
      rawAppsById,
    }
  }

  private async execCli(
    args: readonly string[],
    timeoutMs: number,
  ): Promise<CliExecResult> {
    if (this.options.runCli) {
      return this.options.runCli(args, timeoutMs)
    }
    if (!this.cliScript) {
      return {
        ok: false,
        stdout: '',
        stderr: '',
        exitCode: null,
        errorMessage: 'No local artifact service runtime is available.',
      }
    }
    const childEnv: Record<string, string | undefined> = { ...this.env }
    await hydrateDesktopProcessPath({
      env: childEnv,
      homeDir: resolveUserHome(childEnv),
    })
    for (const marker of AGENT_SESSION_MARKER_VARS) {
      delete childEnv[marker]
    }
    childEnv.ELECTRON_RUN_AS_NODE = '1'
    if (this.resolvedHome) {
      childEnv.OPEN_ARTIFACTS_HOME = this.resolvedHome
    }

    try {
      const { stdout, stderr } = await execFileAsync(
        process.execPath,
        [this.cliScript, ...args],
        {
          env: childEnv as NodeJS.ProcessEnv,
          timeout: timeoutMs,
          maxBuffer: MAX_CLI_BUFFER_BYTES,
          encoding: 'utf8',
          windowsHide: true,
        },
      )
      return { ok: true, stdout, stderr, exitCode: 0 }
    } catch (cause) {
      const err = cause as {
        stdout?: unknown
        stderr?: unknown
        code?: unknown
        killed?: unknown
      }
      return {
        ok: false,
        stdout: typeof err.stdout === 'string' ? err.stdout : '',
        stderr: typeof err.stderr === 'string' ? err.stderr : '',
        exitCode: typeof err.code === 'number' ? err.code : null,
        errorMessage: err.killed
          ? 'Agent integration command timed out.'
          : errorMessageOf(cause),
      }
    }
  }
}
