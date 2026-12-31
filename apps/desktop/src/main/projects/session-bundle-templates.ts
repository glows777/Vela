/**
 * Pure POSIX hook scripts and zero-dependency `pi`/`vela` `mcp.ts` extension
 * templates materialized inside `0700` per-session project bundles.
 */

import type { ProjectRole } from '../../shared/projects.ts'
import { VELA_DESKTOP_HOST_CONTEXT } from '../herdr/host-context.ts'
import {
  buildProjectRoleStaticPrompt,
  UNCLOSED_TURN_REMINDER_TEXT,
} from './prompts.ts'

export const SAFE_PROJECT_SESSION_ID_RE = /^[A-Za-z0-9._-]{1,128}$/
export const CLAUDE_TERMINATE_TOOL_MATCHER =
  'mcp__vela_project__(post_message|no_reply_needed)'
// biome-ignore lint/suspicious/noControlCharactersInRegex: reject C0/DEL control chars in URLs/tokens
export const PROJECT_CONTROL_CHARS_RE = /[\x00-\x1f\x7f]/

export function assertSafeProjectSessionId(
  raw: string,
  label = 'project sessionId',
): string {
  const trimmed = raw.trim()
  if (
    !SAFE_PROJECT_SESSION_ID_RE.test(trimmed) ||
    trimmed === '.' ||
    trimmed === '..'
  ) {
    throw new Error(`Invalid ${label} "${raw}".`)
  }
  return trimmed
}

export function assertSafeProjectSecretOrUrl(
  raw: string,
  label: string,
): string {
  const trimmed = raw.trim()
  if (!trimmed || PROJECT_CONTROL_CHARS_RE.test(trimmed)) {
    throw new Error(`Invalid ${label}: expected non-empty printable value.`)
  }
  return trimmed
}

export function buildProjectStaticRolePrompt(
  role: ProjectRole,
  injectHostContext: boolean,
): string {
  const promptRole = role === 'main' ? 'coordinator' : 'thread'
  const base = buildProjectRoleStaticPrompt(promptRole)
  return injectHostContext ? `${VELA_DESKTOP_HOST_CONTEXT}\n\n${base}` : base
}

export function shellSingleQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`
}

function formatCurlConfigValue(value: string): string {
  return `"${value.replaceAll('\\', '\\\\').replaceAll('"', '\\"')}"`
}

/**
 * Generates a `0600` `curl -K` config file carrying the MCP endpoint URL and
 * scoped Bearer token so remote SSH hooks query `vela/turn_state` with zero
 * secrets on process `argv`.
 */
export function buildRemoteHookAuthConfig(
  mcpUrl: string,
  token: string,
): string {
  const safeUrl = assertSafeProjectSecretOrUrl(mcpUrl, 'mcpUrl')
  const safeToken = assertSafeProjectSecretOrUrl(token, 'token')
  return [
    `url = ${formatCurlConfigValue(safeUrl)}`,
    `header = ${formatCurlConfigValue(`Authorization: Bearer ${safeToken}`)}`,
    'header = "Content-Type: application/json"',
    '',
  ].join('\n')
}

const REMOTE_AUTH_CFG_LOOKUP = `script_dir=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
auth_cfg="$script_dir/../hook-auth.cfg"`

export function buildRemoteClaudePostToolUseScript(): string {
  const body = JSON.stringify({
    jsonrpc: '2.0',
    id: 1,
    method: 'vela/turn_state',
    params: { consumeTerminated: true },
  })
  return `#!/bin/sh
# managed-by: vela-project-session
[ -n "\${VELA_PROJECT_ROLE:-}" ] || { printf '{}\\n'; exit 0; }
${REMOTE_AUTH_CFG_LOOKUP}
if [ -f "$auth_cfg" ] && command -v curl >/dev/null 2>&1; then
  resp=$(curl -sS --max-time 2 -K "$auth_cfg" -X POST -d ${shellSingleQuote(body)} 2>/dev/null || true)
  if printf '%s' "$resp" | LC_ALL=C grep -q '"terminated"[[:space:]]*:[[:space:]]*true' 2>/dev/null; then
    if [ -n "\${HC_TERMINAL_ID:-}" ] && command -v hc >/dev/null 2>&1; then
      hc label "$HC_TERMINAL_ID" "vela.phase=done" >/dev/null 2>&1 || true
    fi
    printf '{"continue":false,"stopReason":"Turn concluded via vela-project-mcp."}\\n'
    exit 0
  fi
fi
printf '{}\\n'
`
}

export function buildRemoteClaudeStopScript(): string {
  const body = JSON.stringify({
    jsonrpc: '2.0',
    id: 1,
    method: 'vela/turn_state',
    params: { consumeTerminated: false },
  })
  const blockJson = JSON.stringify({
    decision: 'block',
    reason: UNCLOSED_TURN_REMINDER_TEXT,
  })
  return `#!/bin/sh
# managed-by: vela-project-session
input=""
if [ ! -t 0 ]; then
  input=$(cat 2>/dev/null || true)
fi
${REMOTE_AUTH_CFG_LOOKUP}
if [ -n "\${VELA_PROJECT_ROLE:-}" ] && [ -f "$auth_cfg" ] && command -v curl >/dev/null 2>&1; then
  if ! printf '%s' "$input" | LC_ALL=C grep -q '"stop_hook_active"[[:space:]]*:[[:space:]]*true' 2>/dev/null; then
    resp=$(curl -sS --max-time 2 -K "$auth_cfg" -X POST -d ${shellSingleQuote(body)} 2>/dev/null || true)
    if printf '%s' "$resp" | LC_ALL=C grep -q '"closed"[[:space:]]*:[[:space:]]*false' 2>/dev/null && printf '%s' "$resp" | LC_ALL=C grep -q '"wakeId"[[:space:]]*:[[:space:]]*"[^"]' 2>/dev/null; then
      printf '%s\\n' ${shellSingleQuote(blockJson)}
      exit 0
    fi
  fi
fi
if [ -n "\${HC_TERMINAL_ID:-}" ] && command -v hc >/dev/null 2>&1; then
  hc label "$HC_TERMINAL_ID" "vela.phase=done" >/dev/null 2>&1 || true
fi
printf '{}\\n'
`
}

export function buildAgyProjectHooksConfig(pluginName: string) {
  return {
    [pluginName]: {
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
  }
}

export function buildRemoteAgyPostInvocationScript(): string {
  const body = JSON.stringify({
    jsonrpc: '2.0',
    id: 1,
    method: 'vela/turn_state',
    params: { consumeTerminated: true },
  })
  return `#!/bin/sh
# managed-by: vela-project-session
[ -n "\${VELA_PROJECT_ROLE:-}" ] || { printf '{}\\n'; exit 0; }
${REMOTE_AUTH_CFG_LOOKUP}
if [ -f "$auth_cfg" ] && command -v curl >/dev/null 2>&1; then
  resp=$(curl -sS --max-time 2 -K "$auth_cfg" -X POST -d ${shellSingleQuote(body)} 2>/dev/null || true)
  if printf '%s' "$resp" | LC_ALL=C grep -q '"terminated"[[:space:]]*:[[:space:]]*true' 2>/dev/null; then
    if [ -n "\${HC_TERMINAL_ID:-}" ] && command -v hc >/dev/null 2>&1; then
      hc label "$HC_TERMINAL_ID" "vela.phase=done" >/dev/null 2>&1 || true
    fi
    printf '{"terminationBehavior":"terminate"}\\n'
    exit 0
  fi
fi
printf '{}\\n'
`
}

export function buildRemoteAgyStopScript(): string {
  const body = JSON.stringify({
    jsonrpc: '2.0',
    id: 1,
    method: 'vela/turn_state',
    params: { consumeTerminated: false },
  })
  const continueJson = JSON.stringify({
    decision: 'continue',
    reason: UNCLOSED_TURN_REMINDER_TEXT,
  })
  return `#!/bin/sh
# managed-by: vela-project-session
input=""
if [ ! -t 0 ]; then
  input=$(cat 2>/dev/null || true)
fi
${REMOTE_AUTH_CFG_LOOKUP}
if [ -n "\${VELA_PROJECT_ROLE:-}" ] && [ -f "$auth_cfg" ] && command -v curl >/dev/null 2>&1; then
  if printf '%s' "$input" | LC_ALL=C grep -q '"terminationReason"[[:space:]]*:[[:space:]]*"NO_TOOL_CALL"' 2>/dev/null; then
    if ! printf '%s' "$input" | LC_ALL=C grep -q '"continuationActive"[[:space:]]*:[[:space:]]*true' 2>/dev/null; then
      resp=$(curl -sS --max-time 2 -K "$auth_cfg" -X POST -d ${shellSingleQuote(body)} 2>/dev/null || true)
      if printf '%s' "$resp" | LC_ALL=C grep -q '"closed"[[:space:]]*:[[:space:]]*false' 2>/dev/null && printf '%s' "$resp" | LC_ALL=C grep -q '"wakeId"[[:space:]]*:[[:space:]]*"[^"]' 2>/dev/null; then
        printf '%s\\n' ${shellSingleQuote(continueJson)}
        exit 0
      fi
    fi
  fi
fi
printf '{}\\n'
`
}

function buildConsumeTerminatedSnippet(
  turnStateFile: string,
  qState: string,
): string {
  const qTmpPrefix = shellSingleQuote(`${turnStateFile}.tmp`)
  return [
    `tmp=${qTmpPrefix}.$$`,
    `if LC_ALL=C sed 's/"terminated"[[:space:]]*:[[:space:]]*true/"terminated": false/g' ${qState} > "$tmp" 2>/dev/null; then`,
    `  chmod 600 "$tmp" 2>/dev/null || true`,
    `  mv "$tmp" ${qState} 2>/dev/null || rm -f "$tmp"`,
    `else`,
    `  rm -f "$tmp"`,
    `fi`,
  ].join('\n  ')
}

export function buildClaudePostToolUseScript(turnStateFile: string): string {
  const qState = shellSingleQuote(turnStateFile)
  return `#!/bin/sh
# managed-by: vela-project-session
[ -n "\${VELA_PROJECT_ROLE:-}" ] || { printf '{}\\n'; exit 0; }
if [ -f ${qState} ] && LC_ALL=C grep -q '"terminated"[[:space:]]*:[[:space:]]*true' ${qState} 2>/dev/null; then
  ${buildConsumeTerminatedSnippet(turnStateFile, qState)}
  if [ -n "\${HC_TERMINAL_ID:-}" ] && command -v hc >/dev/null 2>&1; then
    hc label "$HC_TERMINAL_ID" "vela.phase=done" >/dev/null 2>&1 || true
  fi
  printf '{"continue":false,"stopReason":"Turn concluded via vela-project-mcp."}\\n'
  exit 0
fi
printf '{}\\n'
`
}

export function buildClaudeStopScript(turnStateFile: string): string {
  const qState = shellSingleQuote(turnStateFile)
  const blockJson = JSON.stringify({
    decision: 'block',
    reason: UNCLOSED_TURN_REMINDER_TEXT,
  })
  return `#!/bin/sh
# managed-by: vela-project-session
input=""
if [ ! -t 0 ]; then
  input=$(cat 2>/dev/null || true)
fi
if [ -n "\${VELA_PROJECT_ROLE:-}" ] && [ -f ${qState} ]; then
  if ! printf '%s' "$input" | LC_ALL=C grep -q '"stop_hook_active"[[:space:]]*:[[:space:]]*true' 2>/dev/null; then
    if LC_ALL=C grep -q '"closed"[[:space:]]*:[[:space:]]*false' ${qState} 2>/dev/null && LC_ALL=C grep -q '"wakeId"[[:space:]]*:[[:space:]]*"[^"]' ${qState} 2>/dev/null; then
      printf '%s\\n' ${shellSingleQuote(blockJson)}
      exit 0
    fi
  fi
fi
if [ -n "\${HC_TERMINAL_ID:-}" ] && command -v hc >/dev/null 2>&1; then
  hc label "$HC_TERMINAL_ID" "vela.phase=done" >/dev/null 2>&1 || true
fi
printf '{}\\n'
`
}

export function buildAgySessionStartScript(payloadFile?: string): string {
  const payloadLookup = payloadFile
    ? `payload=${shellSingleQuote(payloadFile)}`
    : `script_dir=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
payload="$script_dir/../session-start-payload.json"`
  return `#!/bin/sh
# managed-by: vela-project-session
if [ -n "\${HC_TERMINAL_ID:-}" ] && command -v hc >/dev/null 2>&1; then
  input=""
  if [ ! -t 0 ]; then
    input=$(cat 2>/dev/null || true)
  fi
  cid=$(printf '%s' "$input" | LC_ALL=C grep -o '"conversationId"[[:space:]]*:[[:space:]]*"[A-Za-z0-9._-][A-Za-z0-9._-]*"' 2>/dev/null | head -n 1 | LC_ALL=C sed 's/.*"conversationId"[[:space:]]*:[[:space:]]*"\\([A-Za-z0-9._-]*\\)".*/\\1/' || true)
  if [ -z "$cid" ]; then
    cid="\${ANTIGRAVITY_CONVERSATION_ID:-}"
  fi
  case "$cid" in
    ""|*[!A-Za-z0-9._-]*)
      hc label "$HC_TERMINAL_ID" "vela.phase=idle" >/dev/null 2>&1 || true
      ;;
    *)
      if [ "\${#cid}" -le 128 ]; then
        hc label "$HC_TERMINAL_ID" "vela.session=agy:id:$cid" "vela.phase=idle" >/dev/null 2>&1 || true
      else
        hc label "$HC_TERMINAL_ID" "vela.phase=idle" >/dev/null 2>&1 || true
      fi
      ;;
  esac
fi
${payloadLookup}
if [ -n "\${VELA_PROJECT_ROLE:-}" ] && [ -f "$payload" ]; then
  cat "$payload"
  printf '\\n'
  exit 0
fi
printf '{}\\n'
`
}

export function buildAgyPostInvocationScript(turnStateFile: string): string {
  const qState = shellSingleQuote(turnStateFile)
  return `#!/bin/sh
# managed-by: vela-project-session
[ -n "\${VELA_PROJECT_ROLE:-}" ] || { printf '{}\\n'; exit 0; }
if [ -f ${qState} ] && LC_ALL=C grep -q '"terminated"[[:space:]]*:[[:space:]]*true' ${qState} 2>/dev/null; then
  ${buildConsumeTerminatedSnippet(turnStateFile, qState)}
  if [ -n "\${HC_TERMINAL_ID:-}" ] && command -v hc >/dev/null 2>&1; then
    hc label "$HC_TERMINAL_ID" "vela.phase=done" >/dev/null 2>&1 || true
  fi
  printf '{"terminationBehavior":"terminate"}\\n'
  exit 0
fi
printf '{}\\n'
`
}

export function buildAgyStopScript(turnStateFile: string): string {
  const qState = shellSingleQuote(turnStateFile)
  const continueJson = JSON.stringify({
    decision: 'continue',
    reason: UNCLOSED_TURN_REMINDER_TEXT,
  })
  return `#!/bin/sh
# managed-by: vela-project-session
input=""
if [ ! -t 0 ]; then
  input=$(cat 2>/dev/null || true)
fi
if [ -n "\${VELA_PROJECT_ROLE:-}" ] && [ -f ${qState} ]; then
  if printf '%s' "$input" | LC_ALL=C grep -q '"terminationReason"[[:space:]]*:[[:space:]]*"NO_TOOL_CALL"' 2>/dev/null; then
    if ! printf '%s' "$input" | LC_ALL=C grep -q '"continuationActive"[[:space:]]*:[[:space:]]*true' 2>/dev/null; then
      if LC_ALL=C grep -q '"closed"[[:space:]]*:[[:space:]]*false' ${qState} 2>/dev/null && LC_ALL=C grep -q '"wakeId"[[:space:]]*:[[:space:]]*"[^"]' ${qState} 2>/dev/null; then
        printf '%s\\n' ${shellSingleQuote(continueJson)}
        exit 0
      fi
    fi
  fi
fi
printf '{}\\n'
`
}

export function buildPiOrVelaMcpExtensionSource(engine: 'pi' | 'vela'): string {
  const sharedHeader = `// managed-by: vela-project-session
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const TERMINATE_TURN = Symbol.for('vela.internal.terminateTurn')
const CONFIG_PATH = join(dirname(fileURLToPath(import.meta.url)), 'mcp-config.json')

type ToolDef = {
  name: string
  description: string
  inputSchema: Record<string, unknown>
}

type SessionMcpConfig = {
  url: string
  token: string
  tools: ToolDef[]
}

function loadConfig(): SessionMcpConfig {
  return JSON.parse(readFileSync(CONFIG_PATH, 'utf8')) as SessionMcpConfig
}

let rpcSeq = 0

async function callProjectMcp(
  cfg: SessionMcpConfig,
  toolName: string,
  args: unknown,
  signal?: AbortSignal,
): Promise<{ text: string; isError: boolean; terminateTurn: boolean }> {
  const res = await fetch(cfg.url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: 'Bearer ' + cfg.token,
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: ++rpcSeq,
      method: 'tools/call',
      params: {
        name: toolName,
        arguments: args && typeof args === 'object' ? args : {},
      },
    }),
    signal,
  })
  const raw = await res.text()
  if (!res.ok) {
    throw new Error('vela-project-mcp HTTP ' + res.status + ': ' + raw)
  }
  const parsed = JSON.parse(raw) as {
    error?: { code?: number; message?: string }
    result?: {
      content?: Array<{ type?: string; text?: string }>
      isError?: boolean
      _meta?: { terminateTurn?: boolean }
    }
  }
  if (parsed.error) {
    return {
      text: JSON.stringify({
        ok: false,
        code: parsed.error.code,
        message: parsed.error.message ?? 'MCP error',
      }),
      isError: true,
      terminateTurn: false,
    }
  }
  const result = parsed.result ?? {}
  const text = (result.content ?? [])
    .filter((item) => item?.type === 'text' && typeof item.text === 'string')
    .map((item) => item.text)
    .join('\\n')
  const isError = result.isError === true
  const terminateTurn = !isError && result._meta?.terminateTurn === true
  return { text: text || '{}', isError, terminateTurn }
}
`

  if (engine === 'pi') {
    return `${sharedHeader}
export default function (pi: {
  registerTool: (tool: {
    name: string
    label: string
    description: string
    parameters: Record<string, unknown>
    execute: (
      toolCallId: string,
      params: unknown,
      signal?: AbortSignal,
    ) => Promise<{
      content: Array<{ type: 'text'; text: string }>
      details: Record<string, unknown>
      isError: boolean
      terminate?: boolean
      [TERMINATE_TURN]?: boolean
    }>
  }) => void
}) {
  const cfg = loadConfig()
  for (const tool of cfg.tools) {
    const exposedName = 'mcp__vela_project__' + tool.name
    pi.registerTool({
      name: exposedName,
      label: tool.name,
      description: tool.description,
      parameters: tool.inputSchema,
      async execute(_toolCallId, params, signal) {
        const out = await callProjectMcp(cfg, tool.name, params, signal)
        return {
          content: [{ type: 'text', text: out.text }],
          details: {},
          isError: out.isError,
          ...(out.terminateTurn
            ? { terminate: true, [TERMINATE_TURN]: true }
            : {}),
        }
      },
    })
  }
}
`
  }

  return `${sharedHeader}
export default function (vela: {
  registerTool: (tool: {
    name: string
    description: string
    inputSchema: { __velaJsonSchema: true; jsonSchema: Record<string, unknown> }
    execute: (
      args: unknown,
      ctx?: { signal?: AbortSignal },
    ) => Promise<Record<string, unknown>>
  }) => void
}) {
  const cfg = loadConfig()
  for (const tool of cfg.tools) {
    const exposedName = 'mcp__vela_project__' + tool.name
    vela.registerTool({
      name: exposedName,
      description: tool.description,
      inputSchema: {
        __velaJsonSchema: true,
        jsonSchema: tool.inputSchema,
      },
      async execute(args, ctx) {
        const out = await callProjectMcp(cfg, tool.name, args, ctx?.signal)
        if (out.isError) {
          throw new Error(out.text)
        }
        let body: Record<string, unknown>
        try {
          const decoded = JSON.parse(out.text) as unknown
          body =
            decoded && typeof decoded === 'object' && !Array.isArray(decoded)
              ? { ...(decoded as Record<string, unknown>) }
              : { result: decoded }
        } catch {
          body = { text: out.text }
        }
        if (out.terminateTurn) {
          ;(body as Record<symbol, unknown>)[TERMINATE_TURN] = true
          body.terminate = true
        }
        return body
      },
    })
  }
}
`
}
