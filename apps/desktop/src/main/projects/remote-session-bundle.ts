/**
 * Remote SSH per-session v3 bundle materializer across all 5 Vela Project engines
 * (`codex`, `claude`, `pi`, `vela`, `agy`).
 *
 * Security & prompt-cache invariants:
 * - `codex` uses inline `-c` Streamable HTTP (`bearer_token_env_var="VELA_PROJECT_TOKEN"`)
 *   with zero remote disk writes and zero Bearer tokens on `argv`.
 * - `claude`, `pi`, `vela`, & `agy` stage strictly inside `0700`
 *   `${VELA_DIR:-$HOME/.vela}/projects-sessions/<sessionId>/` on the remote host
 *   over `herdr-core` `machine.exec` (`hc exec --on <machine>`) with `umask 077`,
 *   symlink checks, atomic temp-file renames, and stdin-only base64 transfer
 *   (zero Bearer tokens or prompts on remote shell argv / `ps` / `HerdrSnapshot`).
 */

import { randomBytes } from 'node:crypto'
import type { HerdrExecOptions, HerdrExecResult } from '../../shared/herdr.ts'
import type { ProjectEngineId, ProjectRole } from '../../shared/projects.ts'
import { mergeClaudeSettingsWithTelemetry } from '../herdr/adapters/claude/launch.ts'
import { listMcpToolsForRole } from './mcp-tools.ts'
import type { MaterializedProjectSessionBundle } from './session-bundle.ts'
import {
  assertSafeProjectSecretOrUrl,
  assertSafeProjectSessionId,
  buildAgyProjectHooksConfig,
  buildAgySessionStartScript,
  buildPiOrVelaMcpExtensionSource,
  buildProjectStaticRolePrompt,
  buildRemoteAgyPostInvocationScript,
  buildRemoteAgyStopScript,
  buildRemoteClaudePostToolUseScript,
  buildRemoteClaudeStopScript,
  buildRemoteHookAuthConfig,
  CLAUDE_TERMINATE_TOOL_MATCHER,
  PROJECT_CONTROL_CHARS_RE,
} from './session-bundle-templates.ts'

const REMOTE_STAGE_TIMEOUT_SEC = 10
const REMOTE_PATH_MAX_LEN = 512
const AGY_PROJECT_PLUGIN_NAME = 'vela-project'

export type ProjectRemoteMachineExec = (
  opts: HerdrExecOptions,
) => Promise<HerdrExecResult>

export type MaterializeRemoteProjectSessionBundleInput = {
  machine: string
  sessionId: string
  engine: ProjectEngineId
  role: ProjectRole
  projectSlug: string
  threadId: string
  mcpUrl: string
  token: string
  injectHostContext?: boolean
  machineExec?: ProjectRemoteMachineExec | null
  timeoutSec?: number
}

/**
 * POSIX `/bin/sh` staging script executed over `machine.exec` with stdin lines
 * `<mode> <relpath> <base64>\n`. Zero secrets travel on argv; `umask 077`
 * guarantees `0700` dirs and `0600`/`0755` atomic files with symlink rejection.
 */
const REMOTE_SESSION_STAGE_SCRIPT = [
  'set -eu',
  'umask 077',
  'sid="$1"',
  'nonce="$2"',
  'case "$sid" in ""|.|..|*[!A-Za-z0-9._-]*) exit 1 ;; esac',
  'case "$nonce" in ""|*[!A-Za-z0-9]*) exit 1 ;; esac',
  'if printf "YQ==" | base64 -d >/dev/null 2>&1; then',
  '  decode_b64() { base64 -d; }',
  'else',
  '  decode_b64() { base64 -D; }',
  'fi',
  `base="\${VELA_DIR:-$HOME/.vela}"`,
  `base="\${base%/}"`,
  'case "$base" in /*) ;; *) exit 1 ;; esac',
  'sessions="$base/projects-sessions"',
  'target="$sessions/$sid"',
  'mkdir -p "$base" "$sessions" "$target"',
  'chmod 700 "$sessions" "$target"',
  'if [ -L "$base" ] || [ -L "$sessions" ] || [ -L "$target" ]; then exit 1; fi',
  'while IFS=" " read -r mode rel b64; do',
  '  [ -n "$mode" ] || continue',
  '  case "$mode" in 600|755) ;; *) exit 1 ;; esac',
  '  case "$rel" in ""|/*|*..*|*[!A-Za-z0-9._/-]*) exit 1 ;; esac',
  '  dest="$target/$rel"',
  '  parent=$(dirname "$dest")',
  '  mkdir -p "$parent"',
  '  cur="$parent"',
  '  while [ "$cur" != "$target" ] && [ "$cur" != "/" ]; do',
  '    if [ -L "$cur" ]; then exit 1; fi',
  '    cur=$(dirname "$cur")',
  '  done',
  '  if [ -L "$dest" ]; then exit 1; fi',
  '  tmp="$parent/.vela-stage.$$.$nonce.tmp"',
  '  trap \'rm -f "$tmp"\' EXIT INT TERM',
  '  printf "%s" "$b64" | decode_b64 > "$tmp"',
  '  chmod "$mode" "$tmp"',
  '  mv -f "$tmp" "$dest"',
  '  trap - EXIT INT TERM',
  'done',
  'printf "%s\\n" "$target"',
].join('\n')

function assertSafeSessionId(raw: string): string {
  return assertSafeProjectSessionId(raw, 'remote project sessionId')
}

function assertSafeSecretOrUrl(raw: string, label: string): string {
  return assertSafeProjectSecretOrUrl(raw, label)
}

function buildStaticRolePrompt(
  role: ProjectRole,
  injectHostContext: boolean,
): string {
  return buildProjectStaticRolePrompt(role, injectHostContext)
}

function validateRemoteSessionDir(
  raw: string,
  sessionId: string,
): string | null {
  const trimmed = raw.trim()
  if (
    !trimmed ||
    trimmed.length > REMOTE_PATH_MAX_LEN ||
    !trimmed.startsWith('/') ||
    !trimmed.endsWith(`/${sessionId}`) ||
    PROJECT_CONTROL_CHARS_RE.test(trimmed)
  ) {
    return null
  }
  const segments = trimmed.split('/')
  if (segments.some((seg) => seg === '..' || seg === '.')) return null
  return trimmed
}

type StagedFileSpec = {
  relPath: string
  mode: '600' | '755'
  content: string
}

async function stageFilesOnRemoteMachine(params: {
  machine: string
  sessionId: string
  files: readonly StagedFileSpec[]
  machineExec: ProjectRemoteMachineExec
  timeoutSec?: number
}): Promise<string> {
  const targetMachine = params.machine.trim()
  if (!targetMachine) {
    throw new Error(
      'Cannot stage remote project session bundle: empty machine.',
    )
  }
  const nonce = randomBytes(6).toString('hex')
  const stdinLines = params.files.map(
    (file) =>
      `${file.mode} ${file.relPath} ${Buffer.from(file.content, 'utf8').toString('base64')}`,
  )
  const res = await params.machineExec({
    on: targetMachine,
    argv: [
      '/bin/sh',
      '-c',
      REMOTE_SESSION_STAGE_SCRIPT,
      '_',
      params.sessionId,
      nonce,
    ],
    input: `${stdinLines.join('\n')}\n`,
    timeout: params.timeoutSec ?? REMOTE_STAGE_TIMEOUT_SEC,
  })
  if (res.timed_out || res.code !== 0) {
    const detail = res.timed_out
      ? 'timed out'
      : `exit code ${res.code}${res.stderr.trim() ? `: ${res.stderr.trim()}` : ''}`
    throw new Error(
      `Failed to stage remote Projects v3 session bundle on "${targetMachine}" (${detail}).`,
    )
  }
  const remoteDir = validateRemoteSessionDir(res.stdout, params.sessionId)
  if (!remoteDir) {
    throw new Error(
      `Remote staging on "${targetMachine}" returned an invalid session path: "${res.stdout.trim()}".`,
    )
  }
  return remoteDir
}

async function stageRemoteRoleBundle(params: {
  input: MaterializeRemoteProjectSessionBundleInput
  sessionId: string
  mcpUrl: string
  rolePromptText: string
  extraFiles: readonly StagedFileSpec[]
}): Promise<MaterializedProjectSessionBundle | null> {
  if (!params.input.machineExec) return null
  const remoteDir = await stageFilesOnRemoteMachine({
    machine: params.input.machine,
    sessionId: params.sessionId,
    machineExec: params.input.machineExec,
    timeoutSec: params.input.timeoutSec,
    files: [
      {
        relPath: 'role-prompt.md',
        mode: '600',
        content: `${params.rolePromptText}\n`,
      },
      ...params.extraFiles,
    ],
  })
  return {
    sessionId: params.sessionId,
    engine: params.input.engine,
    role: params.input.role,
    remote: true,
    sessionsRoot: remoteDir.slice(0, remoteDir.lastIndexOf('/')),
    sessionDir: remoteDir,
    rolePromptFile: `${remoteDir}/role-prompt.md`,
    rolePromptText: params.rolePromptText,
    turnStateFile: '',
    mcpUrl: params.mcpUrl,
  }
}

/**
 * Builds a remote-safe Projects v3 session bundle for SSH workers (`machine !== null`).
 * - `codex` uses `-c` Streamable HTTP with `bearer_token_env_var="VELA_PROJECT_TOKEN"`
 *   (zero remote disk writes, zero Bearer token on `argv`).
 * - `claude`, `pi`, `vela`, & `agy` stage a `0700` remote session bundle (`0600`
 *   auth/prompt files) over `machineExec` (`hc exec --on <machine>`) so Bearer
 *   tokens never appear on process `argv`, `/proc/<pid>/cmdline`, or `HerdrSnapshot`;
 *   returns `null` when `machineExec` is unavailable.
 */
export async function materializeRemoteProjectSessionBundle(
  input: MaterializeRemoteProjectSessionBundleInput,
): Promise<MaterializedProjectSessionBundle | null> {
  const sessionId = assertSafeSessionId(input.sessionId)
  const mcpUrl = assertSafeSecretOrUrl(input.mcpUrl, 'mcpUrl')
  const token = assertSafeSecretOrUrl(input.token, 'token')
  const rolePromptText = buildStaticRolePrompt(
    input.role,
    input.injectHostContext === true,
  )

  if (input.engine === 'codex') {
    return {
      sessionId,
      engine: 'codex',
      role: input.role,
      remote: true,
      sessionsRoot: '',
      sessionDir: '',
      rolePromptFile: '',
      rolePromptText,
      turnStateFile: '',
      mcpUrl,
    }
  }

  if (input.engine === 'claude') {
    const claudeMcpJson = `${JSON.stringify(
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
      null,
      2,
    )}\n`
    const remoteHookRoot = `\${VELA_DIR:-$HOME/.vela}/projects-sessions/${sessionId}/hooks`
    const claudeSettingsJson = `${mergeClaudeSettingsWithTelemetry(
      {
        hooks: {
          PostToolUse: [
            {
              matcher: CLAUDE_TERMINATE_TOOL_MATCHER,
              hooks: [
                {
                  type: 'command',
                  command: `/bin/sh "${remoteHookRoot}/claude-post-tool-use.sh"`,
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
                  command: `/bin/sh "${remoteHookRoot}/claude-stop.sh"`,
                  timeout: 5,
                },
              ],
            },
          ],
        },
      },
      { replaceStopHook: true },
    )}\n`
    const base = await stageRemoteRoleBundle({
      input,
      sessionId,
      mcpUrl,
      rolePromptText,
      extraFiles: [
        { relPath: 'claude-mcp.json', mode: '600', content: claudeMcpJson },
        {
          relPath: 'hook-auth.cfg',
          mode: '600',
          content: buildRemoteHookAuthConfig(mcpUrl, token),
        },
        {
          relPath: 'hooks/claude-post-tool-use.sh',
          mode: '755',
          content: buildRemoteClaudePostToolUseScript(),
        },
        {
          relPath: 'hooks/claude-stop.sh',
          mode: '755',
          content: buildRemoteClaudeStopScript(),
        },
        {
          relPath: 'claude-settings.json',
          mode: '600',
          content: claudeSettingsJson,
        },
      ],
    })
    return base
      ? {
          ...base,
          claudeMcpConfigFile: `${base.sessionDir}/claude-mcp.json`,
          claudeSettingsFile: `${base.sessionDir}/claude-settings.json`,
        }
      : null
  }

  if (input.engine === 'pi' || input.engine === 'vela') {
    const mcpConfigJson = `${JSON.stringify(
      {
        url: mcpUrl,
        token,
        projectSlug: input.projectSlug,
        threadId: input.threadId,
        role: input.role,
        tools: listMcpToolsForRole(input.role),
      },
      null,
      2,
    )}\n`
    const base = await stageRemoteRoleBundle({
      input,
      sessionId,
      mcpUrl,
      rolePromptText,
      extraFiles: [
        { relPath: 'mcp-config.json', mode: '600', content: mcpConfigJson },
        {
          relPath: 'mcp.ts',
          mode: '600',
          content: buildPiOrVelaMcpExtensionSource(input.engine),
        },
      ],
    })
    return base
      ? {
          ...base,
          mcpConfigFile: `${base.sessionDir}/mcp-config.json`,
          mcpExtensionFile: `${base.sessionDir}/mcp.ts`,
        }
      : null
  }

  // `agy`: stage remote 0700 `--add-dir` plugin with self-locating SessionStart hook + Streamable HTTP MCP
  if (!input.machineExec) {
    return null
  }
  const pluginRel = `.agents/plugins/${AGY_PROJECT_PLUGIN_NAME}`
  const remoteDir = await stageFilesOnRemoteMachine({
    machine: input.machine,
    sessionId,
    machineExec: input.machineExec,
    timeoutSec: input.timeoutSec,
    files: [
      {
        relPath: `${pluginRel}/plugin.json`,
        mode: '600',
        content: `${JSON.stringify(
          {
            name: AGY_PROJECT_PLUGIN_NAME,
            description:
              'Per-session zero-pollution Vela Projects v3 remote MCP and lifecycle hooks.',
            version: '3.0.0',
          },
          null,
          2,
        )}\n`,
      },
      {
        relPath: `${pluginRel}/mcp_config.json`,
        mode: '600',
        content: `${JSON.stringify(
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
          null,
          2,
        )}\n`,
      },
      {
        relPath: `${pluginRel}/session-start-payload.json`,
        mode: '600',
        content: `${JSON.stringify(
          {
            injectSteps: [
              {
                systemMessage: {
                  systemMessage: rolePromptText,
                },
              },
            ],
          },
          null,
          2,
        )}\n`,
      },
      {
        relPath: `${pluginRel}/hook-auth.cfg`,
        mode: '600',
        content: buildRemoteHookAuthConfig(mcpUrl, token),
      },
      {
        relPath: `${pluginRel}/hooks.json`,
        mode: '600',
        content: `${JSON.stringify(
          buildAgyProjectHooksConfig(AGY_PROJECT_PLUGIN_NAME),
          null,
          2,
        )}\n`,
      },
      {
        relPath: `${pluginRel}/hooks/session-start.sh`,
        mode: '755',
        content: buildAgySessionStartScript(),
      },
      {
        relPath: `${pluginRel}/hooks/post-invocation.sh`,
        mode: '755',
        content: buildRemoteAgyPostInvocationScript(),
      },
      {
        relPath: `${pluginRel}/hooks/stop.sh`,
        mode: '755',
        content: buildRemoteAgyStopScript(),
      },
    ],
  })
  const sessionsRoot = remoteDir.slice(0, remoteDir.lastIndexOf('/'))
  return {
    sessionId,
    engine: 'agy',
    role: input.role,
    remote: true,
    sessionsRoot,
    sessionDir: remoteDir,
    rolePromptFile: '',
    rolePromptText,
    turnStateFile: '',
    mcpUrl,
    agyPluginDir: `${remoteDir}/${pluginRel}`,
  }
}
