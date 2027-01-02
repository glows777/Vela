/**
 * Managed guard wrapper & Vela/Pi extension shim generators.
 *
 * - `<velaDir>/guards/vela-safety-guard.sh`: launchd-safe POSIX `/bin/sh`
 *   wrapper that fails closed per engine protocol when either the runtime
 *   (`bun`/`node`) or `vela-safety-guard.mjs` is missing/unreadable.
 * - `<velaDir>/extensions/vela-safety-guard.ts` and
 *   `~/.pi/agent/extensions/vela-safety-guard.ts`: zero-dependency TS shims
 *   hooking `tool_call` (zero system-prompt / prompt-cache impact).
 */

import { resolve } from 'node:path'
import { SAFETY_GUARD_SENTINEL } from './safety-guard-custom.ts'
import {
  buildSafetyGuardMjsSource,
  SAFETY_GUARD_MJS_HEADER,
  SAFETY_GUARD_VERSION,
} from './safety-guard-mjs-template.ts'

export {
  buildSafetyGuardMjsSource,
  SAFETY_GUARD_MJS_HEADER,
  SAFETY_GUARD_SENTINEL,
  SAFETY_GUARD_VERSION,
}

export const SAFETY_GUARD_MJS_FILENAME = 'vela-safety-guard.mjs'
export const SAFETY_GUARD_SH_FILENAME = 'vela-safety-guard.sh'
export const SAFETY_GUARD_TS_FILENAME = 'vela-safety-guard.ts'
export const SAFETY_GUARD_SH_HEADER = `# managed-by: ${SAFETY_GUARD_SENTINEL}`
export const SAFETY_GUARD_TS_HEADER = `// managed-by: ${SAFETY_GUARD_SENTINEL}`

/** Generates the launchd-safe POSIX `/bin/sh` wrapper (`vela-safety-guard.sh`). */
export function buildSafetyGuardShSource(): string {
  return `#!/bin/sh
${SAFETY_GUARD_SH_HEADER}
# version: ${SAFETY_GUARD_VERSION}
set -eu

SCRIPT_DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
GUARD_JS="$SCRIPT_DIR/${SAFETY_GUARD_MJS_FILENAME}"

is_agy=0
prev_arg=""
for arg in "$@"; do
  if [ "$prev_arg" = "--engine" ] && [ "$arg" = "agy" ]; then is_agy=1; fi
  if [ "$arg" = "--engine=agy" ]; then is_agy=1; fi
  prev_arg="$arg"
done

fail_closed() {
  if [ "$is_agy" = "1" ]; then
    printf '{"decision":"deny","reason":"%s"}\\n' "$1"
    exit 0
  fi
  printf '%s\\n' "$1" >&2
  exit 2
}

if [ ! -r "$GUARD_JS" ] || [ -d "$GUARD_JS" ]; then
  fail_closed '[${SAFETY_GUARD_SENTINEL}:script-missing] Safety guard runner script is missing or unreadable.'
fi

resolve_runtime() {
  if command -v bun >/dev/null 2>&1; then command -v bun; return 0; fi
  if command -v node >/dev/null 2>&1; then command -v node; return 0; fi
  home_dir="\${HOME:-}"
  for candidate in \\
    "$home_dir/.bun/bin/bun" \\
    /opt/homebrew/bin/bun /usr/local/bin/bun \\
    /opt/homebrew/bin/node /usr/local/bin/node /usr/bin/node \\
    "$home_dir/.volta/bin/node" "$home_dir/.asdf/shims/node" \\
    "$home_dir/.local/share/mise/shims/node" "$home_dir/.fnm/current/bin/node"
  do
    if [ -n "$candidate" ] && [ -x "$candidate" ] && [ ! -d "$candidate" ]; then
      printf '%s\\n' "$candidate"; return 0
    fi
  done
  if [ -n "$home_dir" ] && [ -d "$home_dir/.nvm/versions/node" ]; then
    nvm_node=""
    for candidate in "$home_dir"/.nvm/versions/node/*/bin/node; do
      if [ -x "$candidate" ] && [ ! -d "$candidate" ]; then nvm_node="$candidate"; fi
    done
    if [ -n "$nvm_node" ]; then printf '%s\\n' "$nvm_node"; return 0; fi
  fi
  return 1
}

RUNTIME=$(resolve_runtime) || fail_closed '[${SAFETY_GUARD_SENTINEL}:runtime-missing] Could not locate bun or node runtime on PATH or standard install locations.'
exec "$RUNTIME" "$GUARD_JS" "$@"
`
}

/** Generates the zero-dependency Vela / Pi TypeScript extension shim. */
export function buildSafetyGuardExtensionSource(
  engine: 'vela' | 'pi',
  guardModulePath: string,
): string {
  return `${SAFETY_GUARD_TS_HEADER}
// version: ${SAFETY_GUARD_VERSION}
import { pathToFileURL } from 'node:url'

const GUARD_MODULE_PATH = ${JSON.stringify(resolve(guardModulePath))}
const GUARD_ENGINE = ${JSON.stringify(engine)}
const SHELL_TOOLS = new Set(['bash', 'shell', 'run_command', 'commandexecution', 'command_execution', 'local_shell', 'exec_command', 'shell_command'])

let guardModulePromise: Promise<{
  evaluateSafetyGuard: (input: {
    command: string
    cwd?: string
    toolName?: string
    engine?: string
  }) => { action: 'allow' } | { action: 'block'; ruleId: string; reason: string }
}> | null = null

function loadGuardModule() {
  if (!guardModulePromise) {
    guardModulePromise = import(pathToFileURL(GUARD_MODULE_PATH).href).catch((error) => {
      guardModulePromise = null
      throw error
    })
  }
  return guardModulePromise
}

export default function velaSafetyGuard(api: {
  cwd?: string
  on: (
    event: 'tool_call',
    handler: (
      event: { toolName?: string; input?: Record<string, unknown> },
      ctx?: { cwd?: string },
    ) => Promise<{ block: true; reason: string } | undefined>,
  ) => void
}) {
  api.on('tool_call', async (event, ctx) => {
    const rawTool = typeof event?.toolName === 'string' ? event.toolName.trim() : ''
    if (!SHELL_TOOLS.has(rawTool.toLowerCase())) return undefined
    const input = event?.input && typeof event.input === 'object' ? event.input : null
    const command =
      typeof input?.command === 'string'
        ? input.command
        : typeof input?.CommandLine === 'string'
          ? input.CommandLine
          : ''
    if (!command.trim()) return undefined
    let mod: Awaited<ReturnType<typeof loadGuardModule>>
    try {
      mod = await loadGuardModule()
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error)
      return {
        block: true,
        reason: \`[${SAFETY_GUARD_SENTINEL}:runtime-error] Failed to load safety guard module at \${GUARD_MODULE_PATH}: \${detail}\`,
      }
    }
    const rawCwd = [input?.Cwd, input?.cwd, input?.workdir, ctx?.cwd, api?.cwd].find(
      (v): v is string => typeof v === 'string' && v.trim().length > 0,
    )
    const cwd = rawCwd ? rawCwd.trim() : process.cwd()
    const decision = mod.evaluateSafetyGuard({
      command,
      cwd,
      toolName: rawTool,
      engine: GUARD_ENGINE,
    })
    if (decision.action === 'block') {
      return {
        block: true,
        reason: \`[${SAFETY_GUARD_SENTINEL}:\${decision.ruleId}] \${decision.reason}\`,
      }
    }
    return undefined
  })
}
`
}
