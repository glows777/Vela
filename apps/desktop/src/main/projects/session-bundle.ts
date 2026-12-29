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
  ensurePrivateDir,
  PRIVATE_DIR_MODE,
  PRIVATE_FILE_MODE,
  writeFileAtomic,
  writeJsonAtomic,
} from './atomic-fs.ts'
import {
  type ProjectSessionTurnState,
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
  initialTurnState?: ProjectSessionTurnState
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

  const rolePromptText = buildStaticRolePrompt(
    input.role,
    input.injectHostContext === true,
  )
  const rolePromptFile = resolveContainedPath(sessionDir, 'role-prompt.md')
  await writeFileAtomic(rolePromptFile, `${rolePromptText}\n`, {
    rootBoundary: sessionDir,
    mode: PRIVATE_FILE_MODE,
  })

  const turnStateFile = resolveContainedPath(sessionDir, 'turn-state.json')
  const now = input.now ?? Date.now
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

/** Securely deletes a materialized per-session bundle directory. */
export async function disposeProjectSessionBundle(
  agentDir: string,
  sessionId: string,
): Promise<boolean> {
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
  if (!info) return false
  if (info.isSymbolicLink() || !info.isDirectory()) {
    throw new Error(
      `Refusing to remove non-directory session bundle path: ${sessionDir}`,
    )
  }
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
