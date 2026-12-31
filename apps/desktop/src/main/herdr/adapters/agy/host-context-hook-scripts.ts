/**
 * Script templates and platform bundle selection for the Antigravity (`agy`)
 * `vela-desktop-host` plugin (`SessionStart` + `PreInvocation`).
 *
 * Transport boundary (empirically verified against `herdr-core 0.1.23`):
 * - Windows (`.mjs` running in Node): writes `terminal.label` directly to
 *   `HC_TERMINAL_SOCKET` / `HC_SOCKET` via `node:net` JSON-RPC 2.0 (~1-2ms,
 *   zero `hc` subprocess spawn), falling back to `hc label` only when no
 *   socket env var is present or direct socket delivery fails.
 * - POSIX (`.sh` running under `/bin/sh`): invoked out-of-process by `agy`
 *   under bare GUI/launchd `PATH=/usr/bin:/bin` where `node`/`bun` may be
 *   absent and `/usr/bin/python3` triggers macOS CLT dialogs if uninstalled.
 *   POSIX `/bin/sh` has no native `AF_UNIX` primitive, `nc -U` flags/EOF
 *   semantics vary incompatibly across BSD/GNU/BusyBox, and spawning
 *   `perl IO::Socket::UNIX` (~16.5ms/call) is slower than native Rust
 *   `hc label` (~11.4ms/call), so POSIX hooks retain `hc label`.
 */

import {
  buildLaunchContextString,
  VELA_DESKTOP_HOST_CONTEXT,
  VELA_PROJECT_MAIN_CONTEXT,
  VELA_PROJECT_THREAD_CONTEXT,
} from '../../host-context.ts'

export const AGY_HOST_CONTEXT_PLUGIN_NAME = 'vela-desktop-host'
export const AGY_HOST_CONTEXT_PLUGIN_VERSION = '1.6.0'

export const MANAGED_SH_MARKER = '# managed-by: vela-desktop-host'
export const MANAGED_MJS_MARKER = '// managed-by: vela-desktop-host'

export const AGY_HOST_CONTEXT_PLUGIN_JSON = `${JSON.stringify(
  {
    name: AGY_HOST_CONTEXT_PLUGIN_NAME,
    description:
      'Injects Vela Desktop host and Projects v3 fallback context on SessionStart and keeps Herdr session labels synced inside Vela/Herdr sessions.',
    version: AGY_HOST_CONTEXT_PLUGIN_VERSION,
  },
  null,
  2,
)}\n`

const SESSION_START_PAYLOAD_JSON = JSON.stringify({
  injectSteps: [
    { systemMessage: { systemMessage: VELA_DESKTOP_HOST_CONTEXT } },
  ],
})

const SESSION_START_PROJECT_MAIN_ONLY_PAYLOAD_JSON = JSON.stringify({
  injectSteps: [
    { systemMessage: { systemMessage: VELA_PROJECT_MAIN_CONTEXT } },
  ],
})

const SESSION_START_PROJECT_THREAD_ONLY_PAYLOAD_JSON = JSON.stringify({
  injectSteps: [
    { systemMessage: { systemMessage: VELA_PROJECT_THREAD_CONTEXT } },
  ],
})

const SESSION_START_COMBINED_MAIN_PAYLOAD_JSON = JSON.stringify({
  injectSteps: [
    {
      systemMessage: {
        systemMessage: buildLaunchContextString({
          injectHostContext: true,
          projectContextRole: 'main',
        })!,
      },
    },
  ],
})

const SESSION_START_COMBINED_THREAD_PAYLOAD_JSON = JSON.stringify({
  injectSteps: [
    {
      systemMessage: {
        systemMessage: buildLaunchContextString({
          injectHostContext: true,
          projectContextRole: 'thread',
        })!,
      },
    },
  ],
})

function buildHooksJson(
  sessionStartCommand: string,
  sessionBindCommand: string,
): string {
  return `${JSON.stringify(
    {
      [AGY_HOST_CONTEXT_PLUGIN_NAME]: {
        SessionStart: [
          {
            type: 'command',
            command: sessionStartCommand,
            timeout: 5,
          },
        ],
        PreInvocation: [
          {
            type: 'command',
            command: sessionBindCommand,
            timeout: 3,
          },
        ],
      },
    },
    null,
    2,
  )}\n`
}

const POSIX_SESSION_START_SCRIPT = `#!/bin/sh
${MANAGED_SH_MARKER}
# version: ${AGY_HOST_CONTEXT_PLUGIN_VERSION}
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
if [ "\${VELA_PROJECT_V3:-}" = "1" ]; then
  printf '{}\\n'
  exit 0
fi
if [ "\${VELA_DESKTOP:-}" = "1" ] || [ -n "\${HC_TERMINAL_ID:-}" ] || [ -n "\${HERDR_PANE_ID:-}" ] || [ -n "\${HERDR_ENV:-}" ]; then
  case "\${VELA_PROJECT_ROLE:-}" in
    main)
      printf '%s\\n' '${SESSION_START_COMBINED_MAIN_PAYLOAD_JSON}'
      ;;
    thread)
      printf '%s\\n' '${SESSION_START_COMBINED_THREAD_PAYLOAD_JSON}'
      ;;
    *)
      printf '%s\\n' '${SESSION_START_PAYLOAD_JSON}'
      ;;
  esac
else
  case "\${VELA_PROJECT_ROLE:-}" in
    main)
      printf '%s\\n' '${SESSION_START_PROJECT_MAIN_ONLY_PAYLOAD_JSON}'
      ;;
    thread)
      printf '%s\\n' '${SESSION_START_PROJECT_THREAD_ONLY_PAYLOAD_JSON}'
      ;;
    *)
      printf '{}\\n'
      ;;
  esac
fi
`

const POSIX_SESSION_BIND_SCRIPT = `#!/bin/sh
${MANAGED_SH_MARKER}
# version: ${AGY_HOST_CONTEXT_PLUGIN_VERSION}
if [ -n "\${HC_TERMINAL_ID:-}" ] && command -v hc >/dev/null 2>&1; then
  input=""
  if [ ! -t 0 ]; then
    input=$(cat 2>/dev/null || true)
  fi
  inv=$(printf '%s' "$input" | LC_ALL=C grep -o '"invocationNum"[[:space:]]*:[[:space:]]*[0-9][0-9]*' 2>/dev/null | head -n 1 | LC_ALL=C sed 's/.*:[[:space:]]*//' || true)
  if [ -z "$inv" ] || [ "$inv" = "0" ]; then
    cid=$(printf '%s' "$input" | LC_ALL=C grep -o '"conversationId"[[:space:]]*:[[:space:]]*"[A-Za-z0-9._-][A-Za-z0-9._-]*"' 2>/dev/null | head -n 1 | LC_ALL=C sed 's/.*"conversationId"[[:space:]]*:[[:space:]]*"\\([A-Za-z0-9._-]*\\)".*/\\1/' || true)
    if [ -z "$cid" ]; then
      cid="\${ANTIGRAVITY_CONVERSATION_ID:-}"
    fi
    case "$cid" in
      ""|*[!A-Za-z0-9._-]*) ;;
      *)
        if [ "\${#cid}" -le 128 ]; then
          hc label "$HC_TERMINAL_ID" "vela.session=agy:id:$cid" >/dev/null 2>&1 || true
        fi
        ;;
    esac
  fi
fi
printf '{}\\n'
`

const WIN32_HC_LABEL_HELPER = `const PIPE_RE = /^[\\\\/]{2}[.?][\\\\/]pipe[\\\\/]/i
const HC_SOCKET_TIMEOUT_MS = 1500
const MAX_HC_REPLY_BYTES = 1024 * 1024

function hcSocketEndpoint() {
  const raw =
    process.env.HC_TERMINAL_SOCKET?.trim() ||
    process.env.HC_SOCKET?.trim() ||
    ''
  if (!raw) return ''
  return process.platform === 'win32' && !PIPE_RE.test(raw)
    ? '\\\\\\\\.\\\\pipe\\\\' + raw
    : raw
}

function hcLabelSocket(terminalId, pairs) {
  const endpoint = hcSocketEndpoint()
  if (!endpoint || !pairs.length) return Promise.resolve(false)
  const labels = {}
  for (const pair of pairs) {
    const eq = pair.indexOf('=')
    if (eq > 0) labels[pair.slice(0, eq)] = pair.slice(eq + 1)
  }
  if (Object.keys(labels).length === 0) return Promise.resolve(false)
  return new Promise((resolve) => {
    let settled = false
    let buf = ''
    let timer
    let sock
    const finish = (ok) => {
      if (settled) return
      settled = true
      if (timer) clearTimeout(timer)
      try {
        sock?.destroy()
      } catch {}
      resolve(ok)
    }
    try {
      sock = createConnection(endpoint)
      sock.on('error', () => finish(false))
      sock.on('end', () => finish(false))
      sock.on('close', () => finish(false))
      sock.on('data', (chunk) => {
        buf += chunk.toString('utf8')
        if (buf.length > MAX_HC_REPLY_BYTES) {
          finish(false)
          return
        }
        const nl = buf.indexOf('\\n')
        if (nl < 0) return
        try {
          const msg = JSON.parse(buf.slice(0, nl))
          finish(
            Boolean(
              msg && typeof msg === 'object' && ('result' in msg || 'error' in msg),
            ),
          )
        } catch {
          finish(false)
        }
      })
      sock.on('connect', () => {
        try {
          sock.write(
            JSON.stringify({
              id: 'vela-agy:' + process.pid,
              jsonrpc: '2.0',
              method: 'terminal.label',
              params: { terminal: terminalId, labels },
            }) + '\\n',
          )
        } catch {
          finish(false)
        }
      })
      timer = setTimeout(() => finish(false), HC_SOCKET_TIMEOUT_MS)
      timer.unref?.()
    } catch {
      finish(false)
    }
  })
}

async function hcLabel(terminalId, pairs) {
  if (!pairs.length) return
  if (await hcLabelSocket(terminalId, pairs)) return
  try {
    execFileSync('hc', ['label', terminalId, ...pairs], {
      timeout: 2000,
      stdio: 'ignore',
      windowsHide: true,
    })
  } catch {}
}`

const WIN32_SESSION_START_SCRIPT = `${MANAGED_MJS_MARKER}
// version: ${AGY_HOST_CONTEXT_PLUGIN_VERSION}
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { createConnection } from 'node:net'

const PAYLOAD = ${JSON.stringify(SESSION_START_PAYLOAD_JSON)}
const PROJECT_MAIN_ONLY_PAYLOAD = ${JSON.stringify(SESSION_START_PROJECT_MAIN_ONLY_PAYLOAD_JSON)}
const PROJECT_THREAD_ONLY_PAYLOAD = ${JSON.stringify(SESSION_START_PROJECT_THREAD_ONLY_PAYLOAD_JSON)}
const COMBINED_MAIN_PAYLOAD = ${JSON.stringify(SESSION_START_COMBINED_MAIN_PAYLOAD_JSON)}
const COMBINED_THREAD_PAYLOAD = ${JSON.stringify(SESSION_START_COMBINED_THREAD_PAYLOAD_JSON)}
const VALID_ID = /^[A-Za-z0-9._-]{1,128}$/
${WIN32_HC_LABEL_HELPER}

try {
  const terminalId = process.env.HC_TERMINAL_ID?.trim() || ''
  if (terminalId) {
    let cid = ''
    try {
      if (!process.stdin.isTTY) {
        const raw = readFileSync(0, 'utf8')
        const parsed = raw.trim() ? JSON.parse(raw) : null
        if (parsed && typeof parsed.conversationId === 'string') {
          cid = parsed.conversationId.trim()
        }
      }
    } catch {}
    if (!cid) cid = process.env.ANTIGRAVITY_CONVERSATION_ID?.trim() || ''
    const labels = VALID_ID.test(cid)
      ? ['vela.session=agy:id:' + cid, 'vela.phase=idle']
      : ['vela.phase=idle']
    await hcLabel(terminalId, labels)
  }
  if (process.env.VELA_PROJECT_V3 === '1') {
    process.stdout.write('{}\\n')
    process.exit(0)
  }
  const inVelaOrHerdr =
    process.env.VELA_DESKTOP === '1' ||
    Boolean(
      process.env.HC_TERMINAL_ID?.trim() ||
        process.env.HERDR_PANE_ID?.trim() ||
        process.env.HERDR_ENV?.trim(),
    )
  const role = process.env.VELA_PROJECT_ROLE ?? ''
  const out = inVelaOrHerdr
    ? role === 'main'
      ? COMBINED_MAIN_PAYLOAD
      : role === 'thread'
        ? COMBINED_THREAD_PAYLOAD
        : PAYLOAD
    : role === 'main'
      ? PROJECT_MAIN_ONLY_PAYLOAD
      : role === 'thread'
        ? PROJECT_THREAD_ONLY_PAYLOAD
        : '{}'
  process.stdout.write(out + '\\n')
} catch {
  process.stdout.write('{}\\n')
}
`

const WIN32_SESSION_BIND_SCRIPT = `${MANAGED_MJS_MARKER}
// version: ${AGY_HOST_CONTEXT_PLUGIN_VERSION}
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { createConnection } from 'node:net'

const VALID_ID = /^[A-Za-z0-9._-]{1,128}$/
${WIN32_HC_LABEL_HELPER}

try {
  const terminalId = process.env.HC_TERMINAL_ID?.trim() || ''
  if (terminalId) {
    let cid = ''
    let inv = 0
    try {
      if (!process.stdin.isTTY) {
        const raw = readFileSync(0, 'utf8')
        if (raw.trim()) {
          const parsed = JSON.parse(raw)
          if (parsed && typeof parsed === 'object') {
            if (typeof parsed.invocationNum === 'number') {
              inv = parsed.invocationNum
            }
            if (typeof parsed.conversationId === 'string') {
              cid = parsed.conversationId.trim()
            }
          } else {
            inv = -1
          }
        }
      }
    } catch {
      inv = -1
    }
    if (inv === 0) {
      if (!cid) cid = process.env.ANTIGRAVITY_CONVERSATION_ID?.trim() || ''
      if (VALID_ID.test(cid)) {
        await hcLabel(terminalId, ['vela.session=agy:id:' + cid])
      }
    }
  }
} catch {}
process.stdout.write('{}\\n')
`

export type HookBundleSpec = {
  readonly sessionStartName: 'session-start.sh' | 'session-start.mjs'
  readonly sessionBindName: 'session-bind.sh' | 'session-bind.mjs'
  readonly hooksJson: string
  readonly sessionStartSource: string
  readonly sessionBindSource: string
  readonly allowedHooksEntries: ReadonlySet<string>
}

export function bundleForPlatform(platform: NodeJS.Platform): HookBundleSpec {
  if (platform === 'win32') {
    return {
      sessionStartName: 'session-start.mjs',
      sessionBindName: 'session-bind.mjs',
      hooksJson: buildHooksJson(
        'node ./hooks/session-start.mjs',
        'node ./hooks/session-bind.mjs',
      ),
      sessionStartSource: WIN32_SESSION_START_SCRIPT,
      sessionBindSource: WIN32_SESSION_BIND_SCRIPT,
      allowedHooksEntries: new Set([
        'session-start.mjs',
        'session-bind.mjs',
        '.DS_Store',
      ]),
    }
  }
  return {
    sessionStartName: 'session-start.sh',
    sessionBindName: 'session-bind.sh',
    hooksJson: buildHooksJson(
      '/bin/sh ./hooks/session-start.sh',
      '/bin/sh ./hooks/session-bind.sh',
    ),
    sessionStartSource: POSIX_SESSION_START_SCRIPT,
    sessionBindSource: POSIX_SESSION_BIND_SCRIPT,
    allowedHooksEntries: new Set([
      'session-start.sh',
      'session-bind.sh',
      '.DS_Store',
    ]),
  }
}
