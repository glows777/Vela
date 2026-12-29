/**
 * Opt-in conditional Antigravity (`agy`) `SessionStart` + `PreInvocation` hook
 * plugin manager.
 *
 * Antigravity CLI lacks an `--append-system-prompt` launch flag and injects
 * `<cli_overrides>` telling the model the user reads replies in a plain terminal.
 * When explicitly installed by the user, this plugin at
 * `~/.gemini/config/plugins/vela-desktop-host`:
 * - On `SessionStart`: binds `vela.session=agy:id:<conversationId>` via `hc label`
 *   when running inside `hc` (`HC_TERMINAL_ID`), injects
 *   `VELA_DESKTOP_HOST_CONTEXT` inside Vela/Herdr (`VELA_DESKTOP=1`,
 *   `HC_TERMINAL_ID`, `HERDR_PANE_ID`, or `HERDR_ENV`), and injects the
 *   role-specific static project pointer (`VELA_PROJECT_MAIN_CONTEXT` for
 *   `main` or `VELA_PROJECT_THREAD_CONTEXT` for `thread`, combined with host
 *   context when both apply); fails open (`{}`) everywhere else with zero
 *   tokens or side effects.
 * - On `PreInvocation`: when `HC_TERMINAL_ID` is set and `invocationNum` is `0`
 *   (or omitted in protojson), refreshes `vela.session=agy:id:<conversationId>`
 *   (covering `/resume` conversation switches) while always emitting `{}` (zero
 *   `injectSteps`, zero prompt-cache impact, skipped on tool-loop follow-ups).
 *
 * Uses `/bin/sh` on POSIX hosts so it works under bare GUI/launchd `PATH`s
 * without `node` on `PATH` (falls back to `node` on `win32`).
 */

import { randomUUID } from 'node:crypto'
import {
  lstatSync,
  mkdirSync,
  readdirSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, relative, resolve, sep } from 'node:path'
import type {
  HerdrAgyHostContextHookAction,
  HerdrAgyHostContextHookResult,
  HerdrAgyHostContextHookStatus,
} from '../../../../shared/herdr-machines.ts'
import { getMainTranslator } from '../../../i18n.ts'
import {
  buildLaunchContextString,
  VELA_DESKTOP_HOST_CONTEXT,
  VELA_PROJECT_MAIN_CONTEXT,
  VELA_PROJECT_THREAD_CONTEXT,
} from '../../host-context.ts'
import { readLocalBoundedNoFollow } from '../../safe-fs.ts'

export const AGY_HOST_CONTEXT_PLUGIN_NAME = 'vela-desktop-host'
export const AGY_HOST_CONTEXT_PLUGIN_VERSION = '1.5.1'

const MAX_PLUGIN_FILE_BYTES = 64 * 1024
const MANAGED_SH_MARKER = '# managed-by: vela-desktop-host'
const MANAGED_MJS_MARKER = '// managed-by: vela-desktop-host'
const ALLOWED_ROOT_ENTRIES = new Set([
  'plugin.json',
  'hooks.json',
  'hooks',
  '.DS_Store',
])
const VALID_ACTIONS = new Set<HerdrAgyHostContextHookAction>([
  'install',
  'update',
  'remove',
])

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

const WIN32_SESSION_START_SCRIPT = `${MANAGED_MJS_MARKER}
// version: ${AGY_HOST_CONTEXT_PLUGIN_VERSION}
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'

const PAYLOAD = ${JSON.stringify(SESSION_START_PAYLOAD_JSON)}
const PROJECT_MAIN_ONLY_PAYLOAD = ${JSON.stringify(SESSION_START_PROJECT_MAIN_ONLY_PAYLOAD_JSON)}
const PROJECT_THREAD_ONLY_PAYLOAD = ${JSON.stringify(SESSION_START_PROJECT_THREAD_ONLY_PAYLOAD_JSON)}
const COMBINED_MAIN_PAYLOAD = ${JSON.stringify(SESSION_START_COMBINED_MAIN_PAYLOAD_JSON)}
const COMBINED_THREAD_PAYLOAD = ${JSON.stringify(SESSION_START_COMBINED_THREAD_PAYLOAD_JSON)}
const VALID_ID = /^[A-Za-z0-9._-]{1,128}$/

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
    try {
      execFileSync('hc', ['label', terminalId, ...labels], {
        timeout: 2000,
        stdio: 'ignore',
        windowsHide: true,
      })
    } catch {}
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

const VALID_ID = /^[A-Za-z0-9._-]{1,128}$/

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
        try {
          execFileSync('hc', ['label', terminalId, 'vela.session=agy:id:' + cid], {
            timeout: 2000,
            stdio: 'ignore',
            windowsHide: true,
          })
        } catch {}
      }
    }
  }
} catch {}
process.stdout.write('{}\\n')
`

type HookBundleSpec = {
  readonly sessionStartName: 'session-start.sh' | 'session-start.mjs'
  readonly sessionBindName: 'session-bind.sh' | 'session-bind.mjs'
  readonly hooksJson: string
  readonly sessionStartSource: string
  readonly sessionBindSource: string
  readonly allowedHooksEntries: ReadonlySet<string>
}

function bundleForPlatform(platform: NodeJS.Platform): HookBundleSpec {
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

export type AgyHostContextHookOptions = {
  home?: string
  env?: Record<string, string | undefined>
  platform?: NodeJS.Platform
}

function resolveHomeDir(options?: AgyHostContextHookOptions): string {
  return resolve(
    options?.home?.trim() ||
      options?.env?.HOME?.trim() ||
      options?.env?.USERPROFILE?.trim() ||
      process.env.HOME?.trim() ||
      homedir(),
  )
}

export function resolveAgyHostContextPluginDir(
  options?: AgyHostContextHookOptions,
): string {
  return join(
    resolveHomeDir(options),
    '.gemini',
    'config',
    'plugins',
    AGY_HOST_CONTEXT_PLUGIN_NAME,
  )
}

function lstatOrNull(targetPath: string) {
  try {
    return lstatSync(targetPath)
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return null
    throw error
  }
}

function hasUnsafeParentChain(pluginDir: string, homeDir: string): boolean {
  const parent = dirname(resolve(pluginDir))
  const rel = relative(resolve(homeDir), parent)
  if (!rel || rel === '.' || rel.startsWith('..')) return false
  let cur = resolve(homeDir)
  for (const segment of rel.split(sep).filter(Boolean)) {
    cur = join(cur, segment)
    try {
      const info = lstatSync(cur)
      if (info.isSymbolicLink() || !info.isDirectory()) return true
    } catch (error) {
      const code = (error as NodeJS.ErrnoException)?.code
      if (code === 'ENOENT') return false
      if (code === 'ENOTDIR' || code === 'ELOOP' || code === 'EACCES') {
        return true
      }
      throw error
    }
  }
  return false
}

function readRegularFileOrNull(filePath: string): string | null {
  return readLocalBoundedNoFollow(filePath, MAX_PLUGIN_FILE_BYTES, {
    rejectOversize: true,
  })
}

function extractInstalledVersion(
  pluginJsonRaw: string,
  scriptRaw: string,
): string | null {
  try {
    const parsed = JSON.parse(pluginJsonRaw) as { version?: unknown }
    if (typeof parsed?.version === 'string' && parsed.version.trim()) {
      return parsed.version.trim()
    }
  } catch {
    // Fall back to script header comment.
  }
  const match = /^(?:#|\/\/)\s*version:\s*(\S+)$/m.exec(scriptRaw)
  return match?.[1] ?? null
}

function hasOnlyAllowedEntries(
  dirPath: string,
  allowed: ReadonlySet<string>,
): boolean {
  const entries = readdirSync(dirPath)
  return entries.every((entry) => allowed.has(entry))
}

function hasManagedScriptMarker(scriptRaw: string): boolean {
  return (
    scriptRaw.startsWith(`${MANAGED_MJS_MARKER}\n`) ||
    scriptRaw.startsWith(`#!/bin/sh\n${MANAGED_SH_MARKER}\n`)
  )
}

function inspectPluginDir(
  pluginDir: string,
  homeDir: string,
  platform: NodeJS.Platform,
): HerdrAgyHostContextHookStatus {
  const t = getMainTranslator()
  const base: Pick<HerdrAgyHostContextHookStatus, 'path' | 'pluginVersion'> = {
    path: pluginDir,
    pluginVersion: AGY_HOST_CONTEXT_PLUGIN_VERSION,
  }
  if (hasUnsafeParentChain(pluginDir, homeDir)) {
    return {
      ...base,
      state: 'unmanaged',
      installedVersion: null,
      detail: t('main.herdr.agyPlugin.parentInvalid'),
    }
  }

  const dirInfo = lstatOrNull(pluginDir)
  if (!dirInfo) {
    return { ...base, state: 'absent', installedVersion: null }
  }
  if (dirInfo.isSymbolicLink() || !dirInfo.isDirectory()) {
    return {
      ...base,
      state: 'unmanaged',
      installedVersion: null,
      detail: t('main.herdr.agyPlugin.customExists'),
    }
  }

  const hooksDir = join(pluginDir, 'hooks')
  const hooksDirInfo = lstatOrNull(hooksDir)
  if (
    !hooksDirInfo ||
    hooksDirInfo.isSymbolicLink() ||
    !hooksDirInfo.isDirectory()
  ) {
    return {
      ...base,
      state: 'unmanaged',
      installedVersion: null,
      detail: t('main.herdr.agyPlugin.manualExists'),
    }
  }

  const bundle = bundleForPlatform(platform)
  const pluginJsonRaw = readRegularFileOrNull(join(pluginDir, 'plugin.json'))
  const hooksJsonRaw = readRegularFileOrNull(join(pluginDir, 'hooks.json'))
  const currentStartPath = join(hooksDir, bundle.sessionStartName)
  const currentBindPath = join(hooksDir, bundle.sessionBindName)
  const currentStartRaw = readRegularFileOrNull(currentStartPath)
  const currentBindRaw = readRegularFileOrNull(currentBindPath)
  // Recognize earlier Vela-managed `.mjs` or `.sh` single- or dual-script bundles
  // (v1.0.0 / v1.1.0 had only `session-start.{sh,mjs}`) so upgrades & removals work cleanly.
  const altStartName =
    bundle.sessionStartName === 'session-start.sh'
      ? 'session-start.mjs'
      : 'session-start.sh'
  const altBindName =
    bundle.sessionBindName === 'session-bind.sh'
      ? 'session-bind.mjs'
      : 'session-bind.sh'
  const altStartRaw =
    currentStartRaw === null
      ? readRegularFileOrNull(join(hooksDir, altStartName))
      : null
  const altBindPath = join(hooksDir, altBindName)
  const altBindRaw =
    currentStartRaw === null ? readRegularFileOrNull(altBindPath) : null

  const startRaw = currentStartRaw ?? altStartRaw
  const bindPath = currentStartRaw !== null ? currentBindPath : altBindPath
  const bindRaw = currentStartRaw !== null ? currentBindRaw : altBindRaw
  const bindStat = lstatOrNull(bindPath)
  const allowedHooksEntries =
    currentStartRaw !== null
      ? bundle.allowedHooksEntries
      : new Set([altStartName, altBindName, '.DS_Store'])

  // Permit `bindRaw === null` ONLY when the file is genuinely absent (legacy v1.0.0/v1.1.0);
  // a symlink, subdirectory, FIFO, or oversized file at `session-bind.*` is unmanaged.
  const bindValid =
    bindRaw !== null ? hasManagedScriptMarker(bindRaw) : bindStat === null

  const isManaged =
    pluginJsonRaw !== null &&
    hooksJsonRaw !== null &&
    startRaw !== null &&
    hasManagedScriptMarker(startRaw) &&
    bindValid &&
    hasOnlyAllowedEntries(pluginDir, ALLOWED_ROOT_ENTRIES) &&
    hasOnlyAllowedEntries(hooksDir, allowedHooksEntries)

  if (!isManaged) {
    return {
      ...base,
      state: 'unmanaged',
      installedVersion: null,
      detail: t('main.herdr.agyPlugin.manualExists'),
    }
  }

  const installedVersion = extractInstalledVersion(pluginJsonRaw, startRaw)
  const upToDate =
    currentStartRaw !== null &&
    currentBindRaw !== null &&
    pluginJsonRaw === AGY_HOST_CONTEXT_PLUGIN_JSON &&
    hooksJsonRaw === bundle.hooksJson &&
    currentStartRaw === bundle.sessionStartSource &&
    currentBindRaw === bundle.sessionBindSource

  return {
    ...base,
    state: upToDate ? 'installed' : 'outdated',
    installedVersion,
  }
}

export function getAgyHostContextHookStatus(
  options?: AgyHostContextHookOptions,
): HerdrAgyHostContextHookStatus {
  const homeDir = resolveHomeDir(options)
  const pluginDir = resolveAgyHostContextPluginDir(options)
  const platform = options?.platform ?? process.platform
  try {
    return inspectPluginDir(pluginDir, homeDir, platform)
  } catch {
    return {
      path: pluginDir,
      pluginVersion: AGY_HOST_CONTEXT_PLUGIN_VERSION,
      state: 'unmanaged',
      installedVersion: null,
      detail: getMainTranslator()('main.herdr.agyPlugin.inspectFailed'),
    }
  }
}

function writePluginBundleTo(stageDir: string, bundle: HookBundleSpec): void {
  const hooksDir = join(stageDir, 'hooks')
  mkdirSync(hooksDir, { recursive: true })
  writeFileSync(join(stageDir, 'plugin.json'), AGY_HOST_CONTEXT_PLUGIN_JSON, {
    encoding: 'utf8',
    mode: 0o644,
  })
  writeFileSync(join(stageDir, 'hooks.json'), bundle.hooksJson, {
    encoding: 'utf8',
    mode: 0o644,
  })
  writeFileSync(
    join(hooksDir, bundle.sessionStartName),
    bundle.sessionStartSource,
    { encoding: 'utf8', mode: 0o755 },
  )
  writeFileSync(
    join(hooksDir, bundle.sessionBindName),
    bundle.sessionBindSource,
    { encoding: 'utf8', mode: 0o755 },
  )
}

function cleanupDirQuietly(dirPath: string): void {
  try {
    rmSync(dirPath, { recursive: true, force: true })
  } catch {
    // Ignore cleanup failure.
  }
}

export function manageAgyHostContextHook(
  action: HerdrAgyHostContextHookAction,
  options?: AgyHostContextHookOptions,
): HerdrAgyHostContextHookResult {
  if (!VALID_ACTIONS.has(action)) {
    throw new TypeError(
      `Unknown Antigravity host-context hook action: ${String(action)}`,
    )
  }
  const homeDir = resolveHomeDir(options)
  const pluginDir = resolveAgyHostContextPluginDir(options)
  const platform = options?.platform ?? process.platform
  const bundle = bundleForPlatform(platform)
  const current = getAgyHostContextHookStatus(options)

  if (current.state === 'unmanaged') {
    return {
      ok: false,
      status: current,
      error:
        current.detail || 'Refusing to modify an unmanaged plugin directory.',
    }
  }

  if (action === 'remove') {
    if (current.state === 'absent') {
      return { ok: true, status: current }
    }
    try {
      rmSync(pluginDir, { recursive: true, force: true })
      return { ok: true, status: getAgyHostContextHookStatus(options) }
    } catch {
      return {
        ok: false,
        status: getAgyHostContextHookStatus(options),
        error: 'Could not remove Antigravity host-context hook plugin.',
      }
    }
  }

  // `install` or `update`: stage atomically next to pluginDir, then swap cleanly.
  const pluginsParent = dirname(pluginDir)
  const stageDir = join(
    pluginsParent,
    `.${AGY_HOST_CONTEXT_PLUGIN_NAME}.tmp.${process.pid}.${randomUUID()}`,
  )
  const backupDir = join(
    pluginsParent,
    `.${AGY_HOST_CONTEXT_PLUGIN_NAME}.bak.${process.pid}.${randomUUID()}`,
  )

  const rejectUnsafeParent = (): HerdrAgyHostContextHookResult => ({
    ok: false,
    status: getAgyHostContextHookStatus(options),
    error:
      'The Antigravity plugins parent path is a symlink or non-directory; Vela will not modify it.',
  })

  try {
    if (hasUnsafeParentChain(pluginDir, homeDir)) return rejectUnsafeParent()
    mkdirSync(pluginsParent, { recursive: true })
    if (hasUnsafeParentChain(pluginDir, homeDir)) return rejectUnsafeParent()
    writePluginBundleTo(stageDir, bundle)

    const existingInfo = lstatOrNull(pluginDir)
    if (!existingInfo) {
      renameSync(stageDir, pluginDir)
    } else {
      const verified = inspectPluginDir(pluginDir, homeDir, platform)
      if (verified.state === 'unmanaged') {
        cleanupDirQuietly(stageDir)
        return {
          ok: false,
          status: verified,
          error:
            verified.detail ||
            'Refusing to overwrite an unmanaged plugin directory.',
        }
      }
      renameSync(pluginDir, backupDir)
      try {
        renameSync(stageDir, pluginDir)
      } catch (swapError) {
        try {
          renameSync(backupDir, pluginDir)
        } catch {
          // Best-effort rollback.
        }
        throw swapError
      }
      cleanupDirQuietly(backupDir)
    }
    return { ok: true, status: getAgyHostContextHookStatus(options) }
  } catch {
    cleanupDirQuietly(stageDir)
    return {
      ok: false,
      status: getAgyHostContextHookStatus(options),
      error: 'Could not install Antigravity host-context hook plugin.',
    }
  }
}

/**
 * Pure validator/dispatcher for Electron-main-frame-only `HERDR_HOST_CONTEXT_HOOK`
 * IPC calls (never exposed over the remote Mobile Bridge).
 */
export function dispatchHerdrHostContextHookRequest(
  payload: unknown,
  options?: AgyHostContextHookOptions,
): HerdrAgyHostContextHookStatus | HerdrAgyHostContextHookResult {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    throw new TypeError('Invalid host-context hook request payload')
  }
  const rec = payload as { method?: unknown; action?: unknown }
  if (rec.method === 'getStatus') {
    return getAgyHostContextHookStatus(options)
  }
  if (
    rec.method === 'manage' &&
    typeof rec.action === 'string' &&
    VALID_ACTIONS.has(rec.action as HerdrAgyHostContextHookAction)
  ) {
    return manageAgyHostContextHook(
      rec.action as HerdrAgyHostContextHookAction,
      options,
    )
  }
  throw new TypeError('Invalid host-context hook request method or action')
}
