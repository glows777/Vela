/**
 * Zero-pollution per-session bundle materializer for all 5 Vela Project engines
 * (`claude`, `agy`, `codex`, `pi`, `vela`).
 *
 * Security & prompt-cache invariants:
 * - Materializes strictly inside `0700` `<agentDir>/projects-sessions/<sessionId>/`
 *   with `0600` configs/secrets and `0755` POSIX hook scripts.
 * - NEVER mutates `~/.claude.json`, `~/.codex/config.toml`, `~/.gemini/`,
 *   `~/.pi/`, `~/.vela/settings.json`, or any user git worktree.
 * - `role-prompt.md` is 100% static and cache-invariant across turns.
 * - `pi` & `vela` use exact basename `mcp.ts` (avoiding Vela `ExtensionRunner`
 *   double-prefixing) and read the Bearer token from `0600` `mcp-config.json`
 *   rather than shell env.
 */

import { lstat, readdir, rm } from 'node:fs/promises'
import type { ProjectEngineId, ProjectRole } from '../../shared/projects.ts'
import { mergeClaudeSettingsWithTelemetry } from '../herdr/adapters/claude/launch.ts'
import { VELA_DESKTOP_HOST_CONTEXT } from '../herdr/host-context.ts'
import {
  encodeTomlBasicString,
  mergeLocalUserPromptOverlay,
} from '../herdr/host-context-merge.ts'
import {
  ensurePrivateDir,
  PRIVATE_DIR_MODE,
  PRIVATE_FILE_MODE,
  readFileNoFollow,
  writeFileAtomic,
  writeJsonAtomic,
} from './atomic-fs.ts'
import {
  type ProjectSessionTurnState,
  readProjectTurnState,
  writeProjectTurnState,
} from './mcp-handlers.ts'
import { listMcpToolsForRole } from './mcp-tools.ts'
import {
  assertContainedPath,
  assertNotSymlinkOrHardlink,
  physicalPath,
  resolveContainedPath,
} from './paths.ts'
import { buildProjectRoleStaticPrompt } from './prompts.ts'
import {
  buildAgyPostInvocationScript,
  buildAgySessionStartScript,
  buildAgyStopScript,
  buildClaudePostToolUseScript,
  buildClaudeStopScript,
  buildPiOrVelaMcpExtensionSource,
  shellSingleQuote,
} from './session-bundle-templates.ts'

const SAFE_SESSION_ID_RE = /^[A-Za-z0-9._-]{1,128}$/
const SESSIONS_DIR_NAME = 'projects-sessions'
const SCRIPT_FILE_MODE = 0o755
const AGY_PROJECT_PLUGIN_NAME = 'vela-project'
const CLAUDE_TERMINATE_TOOL_MATCHER =
  'mcp__vela_project__(post_message|no_reply_needed)'
// biome-ignore lint/suspicious/noControlCharactersInRegex: reject C0/DEL control chars in URLs/tokens
const CONTROL_CHARS_RE = /[\x00-\x1f\x7f]/

export type MaterializeProjectSessionBundleInput = {
  agentDir: string
  sessionId: string
  engine: ProjectEngineId
  role: ProjectRole
  projectSlug: string
  threadId: string
  mcpUrl: string
  token: string
  injectHostContext?: boolean
  home?: string
  env?: Record<string, string | undefined>
  initialTurnState?: ProjectSessionTurnState
  preserveExistingTurnState?: boolean
  now?: () => number
}

export type MaterializedProjectSessionBundle = {
  readonly sessionId: string
  readonly engine: ProjectEngineId
  readonly role: ProjectRole
  readonly sessionsRoot: string
  readonly sessionDir: string
  readonly rolePromptFile: string
  readonly rolePromptText: string
  readonly turnStateFile: string
  readonly mcpUrl: string
  readonly mcpConfigFile?: string
  readonly claudeMcpConfigFile?: string
  readonly claudeSettingsFile?: string
  readonly agyPluginDir?: string
  readonly mcpExtensionFile?: string
}

function assertSafeSessionId(raw: string): string {
  const trimmed = raw.trim()
  if (
    !SAFE_SESSION_ID_RE.test(trimmed) ||
    trimmed === '.' ||
    trimmed === '..'
  ) {
    throw new Error(`Invalid project sessionId "${raw}".`)
  }
  return trimmed
}

function assertSafeSecretOrUrl(raw: string, label: string): string {
  const trimmed = raw.trim()
  if (!trimmed || CONTROL_CHARS_RE.test(trimmed)) {
    throw new Error(`Invalid ${label}: expected non-empty printable value.`)
  }
  return trimmed
}

function buildStaticRolePrompt(
  role: ProjectRole,
  injectHostContext: boolean,
): string {
  const promptRole = role === 'main' ? 'coordinator' : 'thread'
  const base = buildProjectRoleStaticPrompt(promptRole)
  return injectHostContext ? `${VELA_DESKTOP_HOST_CONTEXT}\n\n${base}` : base
}

function resolveProjectSessionsRoot(agentDir: string): {
  canonicalAgentDir: string
  sessionsRoot: string
} {
  assertNotSymlinkOrHardlink(agentDir)
  const canonicalAgentDir = physicalPath(agentDir)
  return {
    canonicalAgentDir,
    sessionsRoot: resolveContainedPath(canonicalAgentDir, SESSIONS_DIR_NAME),
  }
}

/** Canonical session bundle identifier shared by launcher, wake delivery, and MCP hooks. */
export function projectSessionIdFor(
  projectSlug: string,
  threadId: string,
): string {
  const raw = `${projectSlug}-${threadId}`.replace(/[^A-Za-z0-9._-]/g, '_')
  return assertSafeSessionId(raw.slice(0, 128))
}

/** Resolves the contained `turn-state.json` path & boundary for a project session bundle. */
export function projectTurnStateLocation(
  agentDir: string,
  projectSlug: string,
  threadId: string,
): { sessionId: string; filePath: string; rootBoundary: string } {
  const sessionId = projectSessionIdFor(projectSlug, threadId)
  const { sessionsRoot } = resolveProjectSessionsRoot(agentDir)
  const sessionDir = resolveContainedPath(sessionsRoot, sessionId)
  const filePath = resolveContainedPath(sessionDir, 'turn-state.json')
  return { sessionId, filePath, rootBoundary: sessionDir }
}

/** Refreshes a local per-session bundle on sleep/0-PTY wake and returns the wake env credentials. */
export async function refreshProjectWakeSessionBundle(input: {
  agentDir: string
  projectSlug: string
  threadId: string
  role: ProjectRole
  engine: ProjectEngineId
  mcpUrl: string
  token: string
  sessionId?: string
  injectHostContext?: boolean
  home?: string
  env?: Record<string, string | undefined>
  now?: () => number
}): Promise<{
  bundle: MaterializedProjectSessionBundle
  codexToken: string | null
}> {
  const sessionId =
    input.sessionId?.trim() ||
    projectSessionIdFor(input.projectSlug, input.threadId)
  const bundle = await materializeProjectSessionBundle({
    agentDir: input.agentDir,
    sessionId,
    engine: input.engine,
    role: input.role,
    projectSlug: input.projectSlug,
    threadId: input.threadId,
    mcpUrl: input.mcpUrl,
    token: input.token,
    injectHostContext: input.injectHostContext,
    home: input.home,
    env: input.env,
    preserveExistingTurnState: true,
    now: input.now,
  })
  return {
    bundle,
    codexToken: input.engine === 'codex' ? input.token : null,
  }
}

/**
 * Materializes a `0700` per-session engine bundle under
 * `<agentDir>/projects-sessions/<sessionId>/` without touching any global config
 * or user worktree.
 */
export async function materializeProjectSessionBundle(
  input: MaterializeProjectSessionBundleInput,
): Promise<MaterializedProjectSessionBundle> {
  const sessionId = assertSafeSessionId(input.sessionId)
  const mcpUrl = assertSafeSecretOrUrl(input.mcpUrl, 'mcpUrl')
  const token = assertSafeSecretOrUrl(input.token, 'token')
  const { canonicalAgentDir, sessionsRoot } = resolveProjectSessionsRoot(
    input.agentDir,
  )
  await ensurePrivateDir(sessionsRoot, {
    rootBoundary: canonicalAgentDir,
    mode: PRIVATE_DIR_MODE,
  })
  const sessionDir = resolveContainedPath(sessionsRoot, sessionId)
  await ensurePrivateDir(sessionDir, {
    rootBoundary: sessionsRoot,
    mode: PRIVATE_DIR_MODE,
  })

  const rolePromptText = mergeLocalUserPromptOverlay(
    input.engine,
    buildStaticRolePrompt(input.role, input.injectHostContext === true),
    { home: input.home, env: input.env, velaAgentDir: input.agentDir },
  )
  const rolePromptFile = resolveContainedPath(sessionDir, 'role-prompt.md')
  await writeFileAtomic(rolePromptFile, `${rolePromptText}\n`, {
    rootBoundary: sessionDir,
    mode: PRIVATE_FILE_MODE,
  })

  const turnStateFile = resolveContainedPath(sessionDir, 'turn-state.json')
  const now = input.now ?? Date.now
  const existingTurnState =
    input.preserveExistingTurnState === true
      ? await readProjectTurnState(turnStateFile, sessionDir)
      : null
  if (!existingTurnState) {
    await writeProjectTurnState(
      turnStateFile,
      sessionDir,
      input.initialTurnState ?? {
        wakeId: null,
        closed: true,
        terminated: false,
        reason: null,
        updatedAt: now(),
      },
    )
  }

  let mcpConfigFile: string | undefined
  let claudeMcpConfigFile: string | undefined
  let claudeSettingsFile: string | undefined
  let agyPluginDir: string | undefined
  let mcpExtensionFile: string | undefined

  if (input.engine === 'claude') {
    claudeMcpConfigFile = resolveContainedPath(sessionDir, 'claude-mcp.json')
    await writeJsonAtomic(
      claudeMcpConfigFile,
      {
        mcpServers: {
          vela_project: {
            type: 'http',
            url: mcpUrl,
            headers: {
              Authorization: `Bearer ${token}`,
            },
          },
        },
      },
      { rootBoundary: sessionDir, mode: PRIVATE_FILE_MODE },
    )

    const hooksDir = resolveContainedPath(sessionDir, 'hooks')
    await ensurePrivateDir(hooksDir, {
      rootBoundary: sessionDir,
      mode: PRIVATE_DIR_MODE,
    })
    const postToolUseScript = resolveContainedPath(
      hooksDir,
      'claude-post-tool-use.sh',
    )
    const stopScript = resolveContainedPath(hooksDir, 'claude-stop.sh')
    await writeFileAtomic(
      postToolUseScript,
      buildClaudePostToolUseScript(turnStateFile),
      { rootBoundary: sessionDir, mode: SCRIPT_FILE_MODE },
    )
    await writeFileAtomic(stopScript, buildClaudeStopScript(turnStateFile), {
      rootBoundary: sessionDir,
      mode: SCRIPT_FILE_MODE,
    })

    const mergedSettingsJson = mergeClaudeSettingsWithTelemetry(
      {
        hooks: {
          PostToolUse: [
            {
              matcher: CLAUDE_TERMINATE_TOOL_MATCHER,
              hooks: [
                {
                  type: 'command',
                  command: `/bin/sh ${shellSingleQuote(postToolUseScript)}`,
                  timeout: 5,
                },
              ],
            },
          ],
          Stop: [
            {
              hooks: [
                {
                  type: 'command',
                  command: `/bin/sh ${shellSingleQuote(stopScript)}`,
                  timeout: 5,
                },
              ],
            },
          ],
        },
      },
      { replaceStopHook: true },
    )
    claudeSettingsFile = resolveContainedPath(
      sessionDir,
      'claude-settings.json',
    )
    await writeFileAtomic(claudeSettingsFile, `${mergedSettingsJson}\n`, {
      rootBoundary: sessionDir,
      mode: PRIVATE_FILE_MODE,
    })
  } else if (input.engine === 'agy') {
    const agentsDir = resolveContainedPath(sessionDir, '.agents')
    const pluginsDir = resolveContainedPath(agentsDir, 'plugins')
    agyPluginDir = resolveContainedPath(pluginsDir, AGY_PROJECT_PLUGIN_NAME)
    const hooksDir = resolveContainedPath(agyPluginDir, 'hooks')
    await ensurePrivateDir(hooksDir, {
      rootBoundary: sessionDir,
      mode: PRIVATE_DIR_MODE,
    })

    await writeJsonAtomic(
      resolveContainedPath(agyPluginDir, 'plugin.json'),
      {
        name: AGY_PROJECT_PLUGIN_NAME,
        description:
          'Per-session zero-pollution Vela Projects v3 MCP and lifecycle hooks.',
        version: '3.0.0',
      },
      { rootBoundary: sessionDir, mode: PRIVATE_FILE_MODE },
    )

    await writeJsonAtomic(
      resolveContainedPath(agyPluginDir, 'mcp_config.json'),
      {
        mcpServers: {
          vela_project: {
            url: mcpUrl,
            headers: {
              Authorization: `Bearer ${token}`,
            },
          },
        },
      },
      { rootBoundary: sessionDir, mode: PRIVATE_FILE_MODE },
    )

    const sessionStartPayloadFile = resolveContainedPath(
      agyPluginDir,
      'session-start-payload.json',
    )
    await writeJsonAtomic(
      sessionStartPayloadFile,
      {
        injectSteps: [
          {
            systemMessage: {
              systemMessage: rolePromptText,
            },
          },
        ],
      },
      { rootBoundary: sessionDir, mode: PRIVATE_FILE_MODE },
    )

    await writeJsonAtomic(
      resolveContainedPath(agyPluginDir, 'hooks.json'),
      {
        [AGY_PROJECT_PLUGIN_NAME]: {
          SessionStart: [
            {
              type: 'command',
              command: '/bin/sh ./hooks/session-start.sh',
              timeout: 5,
            },
          ],
          PostInvocation: [
            {
              type: 'command',
              command: '/bin/sh ./hooks/post-invocation.sh',
              timeout: 3,
            },
          ],
          Stop: [
            {
              type: 'command',
              command: '/bin/sh ./hooks/stop.sh',
              timeout: 3,
            },
          ],
        },
      },
      { rootBoundary: sessionDir, mode: PRIVATE_FILE_MODE },
    )

    await writeFileAtomic(
      resolveContainedPath(hooksDir, 'session-start.sh'),
      buildAgySessionStartScript(sessionStartPayloadFile),
      { rootBoundary: sessionDir, mode: SCRIPT_FILE_MODE },
    )
    await writeFileAtomic(
      resolveContainedPath(hooksDir, 'post-invocation.sh'),
      buildAgyPostInvocationScript(turnStateFile),
      { rootBoundary: sessionDir, mode: SCRIPT_FILE_MODE },
    )
    await writeFileAtomic(
      resolveContainedPath(hooksDir, 'stop.sh'),
      buildAgyStopScript(turnStateFile),
      { rootBoundary: sessionDir, mode: SCRIPT_FILE_MODE },
    )
  } else if (input.engine === 'pi' || input.engine === 'vela') {
    mcpConfigFile = resolveContainedPath(sessionDir, 'mcp-config.json')
    await writeJsonAtomic(
      mcpConfigFile,
      {
        url: mcpUrl,
        token,
        projectSlug: input.projectSlug,
        threadId: input.threadId,
        role: input.role,
        tools: listMcpToolsForRole(input.role),
      },
      { rootBoundary: sessionDir, mode: PRIVATE_FILE_MODE },
    )
    // Exact basename MUST be `mcp.ts` so Vela's ExtensionRunner does not double-prefix `mcp__vela_project__*`
    mcpExtensionFile = resolveContainedPath(sessionDir, 'mcp.ts')
    await writeFileAtomic(
      mcpExtensionFile,
      buildPiOrVelaMcpExtensionSource(input.engine),
      { rootBoundary: sessionDir, mode: PRIVATE_FILE_MODE },
    )
  }

  return {
    sessionId,
    engine: input.engine,
    role: input.role,
    sessionsRoot,
    sessionDir,
    rolePromptFile,
    rolePromptText,
    turnStateFile,
    mcpUrl,
    ...(mcpConfigFile ? { mcpConfigFile } : {}),
    ...(claudeMcpConfigFile ? { claudeMcpConfigFile } : {}),
    ...(claudeSettingsFile ? { claudeSettingsFile } : {}),
    ...(agyPluginDir ? { agyPluginDir } : {}),
    ...(mcpExtensionFile ? { mcpExtensionFile } : {}),
  }
}

async function resolveExistingSessionDir(
  agentDir: string,
  sessionId: string,
  action: string,
): Promise<string | null> {
  const safeId = assertSafeSessionId(sessionId)
  const { sessionsRoot } = resolveProjectSessionsRoot(agentDir)
  const sessionDir = assertContainedPath(
    sessionsRoot,
    resolveContainedPath(sessionsRoot, safeId),
  )
  const info = await lstat(sessionDir).catch((error: unknown) => {
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return null
    throw error
  })
  if (!info) return null
  if (info.isSymbolicLink() || !info.isDirectory()) {
    throw new Error(
      `Refusing non-directory session bundle path during ${action}: ${sessionDir}`,
    )
  }
  return sessionDir
}

/** Securely deletes a materialized per-session bundle directory. */
export async function disposeProjectSessionBundle(
  agentDir: string,
  sessionId: string,
): Promise<boolean> {
  const sessionDir = await resolveExistingSessionDir(
    agentDir,
    sessionId,
    'dispose',
  )
  if (!sessionDir) return false
  await rm(sessionDir, { recursive: true, force: false })
  return true
}

/** Prunes stale session bundle directories not present in `keepSessionIds`. */
export async function pruneProjectSessionBundles(
  agentDir: string,
  keepSessionIds: ReadonlySet<string> = new Set(),
): Promise<number> {
  const { sessionsRoot } = resolveProjectSessionsRoot(agentDir)
  const entries = await readdir(sessionsRoot, { withFileTypes: true }).catch(
    (error: unknown) => {
      if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return []
      throw error
    },
  )
  let removed = 0
  for (const entry of entries) {
    if (entry.name.startsWith('.') || keepSessionIds.has(entry.name)) continue
    if (entry.isSymbolicLink()) {
      throw new Error(
        `Refusing symbolic link "${entry.name}" inside ${sessionsRoot}.`,
      )
    }
    if (!entry.isDirectory() || !SAFE_SESSION_ID_RE.test(entry.name)) continue
    if (await disposeProjectSessionBundle(agentDir, entry.name)) {
      removed++
    }
  }
  return removed
}

export type ProjectSessionBundleConfigSnapshot = {
  sessionDir: string
  entries: Array<{ path: string; content: string }>
}

const RESTORABLE_BUNDLE_REL_PATHS = [
  'claude-mcp.json',
  'mcp-config.json',
  '.agents/plugins/vela-project/mcp_config.json',
  'role-prompt.md',
  '.agents/plugins/vela-project/session-start-payload.json',
] as const

/**
 * Symlink-safe (`O_NOFOLLOW`, contained within `sessionDir`) snapshot of a
 * session bundle's mutable auth/prompt config files so a failed replacement
 * spawn can roll back without touching a surviving process's live bundle.
 */
export async function snapshotProjectSessionBundleConfig(
  agentDir: string,
  sessionId: string,
): Promise<ProjectSessionBundleConfigSnapshot | null> {
  const sessionDir = await resolveExistingSessionDir(
    agentDir,
    sessionId,
    'snapshot',
  )
  if (!sessionDir) return null
  const entries: Array<{ path: string; content: string }> = []
  for (const rel of RESTORABLE_BUNDLE_REL_PATHS) {
    const filePath = resolveContainedPath(sessionDir, rel)
    const content = await readFileNoFollow(filePath, {
      rootBoundary: sessionDir,
    }).catch((error: unknown) => {
      if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return null
      throw error
    })
    if (content !== null) {
      entries.push({ path: filePath, content })
    }
  }
  return { sessionDir, entries }
}

/** Restores previously snapshotted bundle files atomically (`0600`, contained). */
export async function restoreProjectSessionBundleConfig(
  snapshot: ProjectSessionBundleConfigSnapshot | null,
): Promise<void> {
  if (!snapshot) return
  for (const entry of snapshot.entries) {
    await writeFileAtomic(entry.path, entry.content, {
      rootBoundary: snapshot.sessionDir,
      mode: PRIVATE_FILE_MODE,
    }).catch(() => {})
  }
}

function assertSafeBundleCliArg(value: string, label: string): string {
  const trimmed = value.trim()
  if (!trimmed || CONTROL_CHARS_RE.test(trimmed)) {
    throw new Error(`Invalid ${label}: control characters or empty value.`)
  }
  return trimmed
}

/** Builds per-engine CLI flags pointing to a materialized v3 session bundle. */
export function buildProjectSessionBundleCliFlags(
  engine: ProjectEngineId,
  sessionBundle: MaterializedProjectSessionBundle,
): { flags: string[]; needsClaudeOptionTerminator: boolean } {
  const flags: string[] = []
  let needsClaudeOptionTerminator = false
  if (engine === 'claude') {
    flags.push(
      '--append-system-prompt-file',
      assertSafeBundleCliArg(sessionBundle.rolePromptFile, 'rolePromptFile'),
    )
    if (sessionBundle.claudeSettingsFile) {
      flags.push(
        '--settings',
        assertSafeBundleCliArg(
          sessionBundle.claudeSettingsFile,
          'claudeSettingsFile',
        ),
      )
    }
    if (sessionBundle.claudeMcpConfigFile) {
      flags.push(
        '--mcp-config',
        assertSafeBundleCliArg(
          sessionBundle.claudeMcpConfigFile,
          'claudeMcpConfigFile',
        ),
      )
      needsClaudeOptionTerminator = true
    }
  } else if (engine === 'codex') {
    if (sessionBundle.rolePromptText.includes('\0')) {
      throw new Error(
        'Invalid Codex developer_instructions: NUL byte rejected.',
      )
    }
    const safeUrl = assertSafeBundleCliArg(sessionBundle.mcpUrl, 'mcpUrl')
    flags.push(
      '-c',
      `developer_instructions=${encodeTomlBasicString(sessionBundle.rolePromptText)}`,
      '-c',
      `mcp_servers.vela_project={url=${JSON.stringify(safeUrl)},bearer_token_env_var="VELA_PROJECT_TOKEN"}`,
    )
  } else if (engine === 'pi' || engine === 'vela') {
    flags.push(
      '--append-system-prompt',
      assertSafeBundleCliArg(sessionBundle.rolePromptFile, 'rolePromptFile'),
    )
    if (sessionBundle.mcpExtensionFile) {
      flags.push(
        '-e',
        assertSafeBundleCliArg(
          sessionBundle.mcpExtensionFile,
          'mcpExtensionFile',
        ),
      )
    }
  }
  return { flags, needsClaudeOptionTerminator }
}

function stripExistingBundleFlags(
  prefix: readonly string[],
  engine: ProjectEngineId,
  sessionBundle: MaterializedProjectSessionBundle,
): string[] {
  const out: string[] = []
  for (let i = 0; i < prefix.length; i++) {
    const tok = prefix[i]!
    const next = prefix[i + 1]
    if (engine === 'claude') {
      if (
        (tok === '--append-system-prompt-file' ||
          tok === '--settings' ||
          tok === '--mcp-config') &&
        next !== undefined
      ) {
        i++
        continue
      }
      if (
        tok.startsWith('--append-system-prompt-file=') ||
        tok.startsWith('--settings=') ||
        tok.startsWith('--mcp-config=')
      ) {
        continue
      }
    } else if (engine === 'codex') {
      if (
        (tok === '-c' || tok === '--config') &&
        next !== undefined &&
        (next.startsWith('developer_instructions=') ||
          next.startsWith('mcp_servers.vela_project='))
      ) {
        i++
        continue
      }
      if (
        tok.startsWith('--config=developer_instructions=') ||
        tok.startsWith('--config=mcp_servers.vela_project=') ||
        tok.startsWith('-c=developer_instructions=') ||
        tok.startsWith('-c=mcp_servers.vela_project=')
      ) {
        continue
      }
    } else if (engine === 'pi' || engine === 'vela') {
      if (
        tok === '--append-system-prompt' &&
        next === sessionBundle.rolePromptFile
      ) {
        i++
        continue
      }
      if (tok === '-e' && next === sessionBundle.mcpExtensionFile) {
        i++
        continue
      }
    }
    out.push(tok)
  }
  return out
}

/**
 * Attaches a materialized v3 session bundle's CLI flags onto an already-built
 * fresh or resumed engine `argv`, deduplicating prior bundle flags and inserting
 * strictly BEFORE `--`, Codex `resume`, or trailing `--resume`/`--session`.
 */
export function attachProjectSessionBundleToArgv(
  argv: readonly string[],
  engine: ProjectEngineId,
  sessionBundle: MaterializedProjectSessionBundle | null | undefined,
): string[] {
  if (!sessionBundle || argv.length === 0) return [...argv]
  const ddOrigIdx = argv.indexOf('--', 1)
  const rawPrefix = ddOrigIdx >= 1 ? argv.slice(0, ddOrigIdx) : [...argv]
  const tail = ddOrigIdx >= 1 ? argv.slice(ddOrigIdx) : []

  const prefix = stripExistingBundleFlags(rawPrefix, engine, sessionBundle)
  const extra: string[] = []
  if (engine === 'agy') {
    const safeDir = assertSafeBundleCliArg(
      sessionBundle.sessionDir,
      'sessionDir',
    )
    if (!prefix.includes(safeDir)) {
      extra.push('--add-dir', safeDir)
    }
  }
  const { flags, needsClaudeOptionTerminator } =
    buildProjectSessionBundleCliFlags(engine, sessionBundle)
  extra.push(...flags)
  if (extra.length === 0) return [...prefix, ...tail]

  // Codex global `-c` options must precede `resume` subcommand even when `--` follows.
  if (engine === 'codex') {
    const resumeIdx = prefix.indexOf('resume', 1)
    if (resumeIdx >= 1) {
      prefix.splice(resumeIdx, 0, ...extra)
      return [...prefix, ...tail]
    }
  }

  if (tail.length > 0) {
    return [...prefix, ...extra, ...tail]
  }

  const hasTrailingResume =
    prefix.length >= 3 &&
    (prefix[prefix.length - 2] === '--resume' ||
      prefix[prefix.length - 2] === 'resume' ||
      prefix[prefix.length - 2] === '--session')
  if (hasTrailingResume) {
    prefix.splice(prefix.length - 2, 0, ...extra)
    return prefix
  }

  prefix.push(...extra)
  if (needsClaudeOptionTerminator) {
    prefix.push('--')
  }
  return prefix
}
