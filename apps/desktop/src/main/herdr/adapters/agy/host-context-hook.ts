/**
 * Opt-in conditional Antigravity (`agy`) `SessionStart` hook plugin manager.
 *
 * Antigravity CLI lacks an `--append-system-prompt` launch flag and injects
 * `<cli_overrides>` telling the model the user reads replies in a plain terminal.
 * When explicitly installed by the user from `Settings › Herdr`, this plugin
 * at `~/.gemini/config/plugins/vela-desktop-host` injects `VELA_DESKTOP_HOST_CONTEXT`
 * once on `SessionStart` ONLY when running inside a Vela/Herdr environment
 * (`VELA_DESKTOP=1`, `HC_TERMINAL_ID`, `HERDR_PANE_ID`, or `HERDR_ENV`), and
 * fails open (`{}`) everywhere else with zero tokens or side effects.
 */

import { randomUUID } from 'node:crypto'
import {
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import type {
  HerdrAgyHostContextHookAction,
  HerdrAgyHostContextHookResult,
  HerdrAgyHostContextHookStatus,
} from '../../../../shared/herdr-machines.ts'
import { VELA_DESKTOP_HOST_CONTEXT } from '../../host-context.ts'

export const AGY_HOST_CONTEXT_PLUGIN_NAME = 'vela-desktop-host'
export const AGY_HOST_CONTEXT_PLUGIN_VERSION = '1.0.0'

const MANAGED_SCRIPT_MARKER = '// managed-by: vela-desktop-host'
const ALLOWED_ROOT_ENTRIES = new Set([
  'plugin.json',
  'hooks.json',
  'hooks',
  '.DS_Store',
])
const ALLOWED_HOOKS_ENTRIES = new Set(['session-start.mjs', '.DS_Store'])

export const AGY_HOST_CONTEXT_PLUGIN_JSON = `${JSON.stringify(
  {
    name: AGY_HOST_CONTEXT_PLUGIN_NAME,
    description:
      'Injects Vela Desktop host rendering context on SessionStart inside Vela/Herdr sessions.',
    version: AGY_HOST_CONTEXT_PLUGIN_VERSION,
  },
  null,
  2,
)}\n`

export const AGY_HOST_CONTEXT_HOOKS_JSON = `${JSON.stringify(
  {
    [AGY_HOST_CONTEXT_PLUGIN_NAME]: {
      SessionStart: [
        {
          type: 'command',
          command: 'node ./hooks/session-start.mjs',
          timeout: 5,
        },
      ],
    },
  },
  null,
  2,
)}\n`

const AGY_HOST_CONTEXT_SESSION_START_SCRIPT = `${MANAGED_SCRIPT_MARKER}
// version: ${AGY_HOST_CONTEXT_PLUGIN_VERSION}
const HOST_CONTEXT = ${JSON.stringify(VELA_DESKTOP_HOST_CONTEXT)}

try {
  const inVelaOrHerdr =
    process.env.VELA_DESKTOP === '1' ||
    Boolean(
      process.env.HC_TERMINAL_ID?.trim() ||
        process.env.HERDR_PANE_ID?.trim() ||
        process.env.HERDR_ENV?.trim(),
    )
  if (!inVelaOrHerdr) {
    process.stdout.write('{}\\n')
  } else {
    process.stdout.write(
      JSON.stringify({
        injectSteps: [{ systemMessage: { systemMessage: HOST_CONTEXT } }],
      }) + '\\n',
    )
  }
} catch {
  process.stdout.write('{}\\n')
}
`

export type AgyHostContextHookOptions = {
  home?: string
  env?: Record<string, string | undefined>
}

export function resolveAgyHostContextPluginDir(
  options?: AgyHostContextHookOptions,
): string {
  const home =
    options?.home?.trim() ||
    options?.env?.HOME?.trim() ||
    process.env.HOME?.trim() ||
    homedir()
  return join(
    resolve(home),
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

function readRegularFileOrNull(filePath: string): string | null {
  const info = lstatOrNull(filePath)
  if (!info || info.isSymbolicLink() || !info.isFile()) return null
  return readFileSync(filePath, 'utf8')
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
  const match = /^\/\/ version:\s*(\S+)$/m.exec(scriptRaw)
  return match?.[1] ?? null
}

function hasOnlyAllowedEntries(
  dirPath: string,
  allowed: ReadonlySet<string>,
): boolean {
  const entries = readdirSync(dirPath)
  return entries.every((entry) => allowed.has(entry))
}

function inspectPluginDir(pluginDir: string): HerdrAgyHostContextHookStatus {
  const base: Pick<HerdrAgyHostContextHookStatus, 'path' | 'pluginVersion'> = {
    path: pluginDir,
    pluginVersion: AGY_HOST_CONTEXT_PLUGIN_VERSION,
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
      detail:
        'A custom file or symlink already exists at this plugin path; Vela will not modify it.',
    }
  }

  const hooksDir = join(pluginDir, 'hooks')
  const hooksDirInfo = lstatOrNull(hooksDir)
  const pluginJsonRaw = readRegularFileOrNull(join(pluginDir, 'plugin.json'))
  const hooksJsonRaw = readRegularFileOrNull(join(pluginDir, 'hooks.json'))
  const scriptRaw = readRegularFileOrNull(join(hooksDir, 'session-start.mjs'))

  const isManaged =
    Boolean(
      hooksDirInfo &&
        !hooksDirInfo.isSymbolicLink() &&
        hooksDirInfo.isDirectory(),
    ) &&
    pluginJsonRaw !== null &&
    hooksJsonRaw !== null &&
    scriptRaw?.startsWith(`${MANAGED_SCRIPT_MARKER}\n`) === true &&
    hasOnlyAllowedEntries(pluginDir, ALLOWED_ROOT_ENTRIES) &&
    hasOnlyAllowedEntries(hooksDir, ALLOWED_HOOKS_ENTRIES)

  if (
    !isManaged ||
    pluginJsonRaw === null ||
    hooksJsonRaw === null ||
    scriptRaw === null
  ) {
    return {
      ...base,
      state: 'unmanaged',
      installedVersion: null,
      detail:
        'A manually managed plugin already exists at this path; Vela will not overwrite or remove it.',
    }
  }

  const installedVersion = extractInstalledVersion(pluginJsonRaw, scriptRaw)
  const upToDate =
    pluginJsonRaw === AGY_HOST_CONTEXT_PLUGIN_JSON &&
    hooksJsonRaw === AGY_HOST_CONTEXT_HOOKS_JSON &&
    scriptRaw === AGY_HOST_CONTEXT_SESSION_START_SCRIPT

  return {
    ...base,
    state: upToDate ? 'installed' : 'outdated',
    installedVersion,
  }
}

export function getAgyHostContextHookStatus(
  options?: AgyHostContextHookOptions,
): HerdrAgyHostContextHookStatus {
  const pluginDir = resolveAgyHostContextPluginDir(options)
  try {
    return inspectPluginDir(pluginDir)
  } catch (error) {
    return {
      path: pluginDir,
      pluginVersion: AGY_HOST_CONTEXT_PLUGIN_VERSION,
      state: 'unmanaged',
      installedVersion: null,
      detail:
        error instanceof Error
          ? error.message
          : 'Could not inspect Antigravity plugin directory.',
    }
  }
}

function writePluginBundleTo(stageDir: string): void {
  const hooksDir = join(stageDir, 'hooks')
  mkdirSync(hooksDir, { recursive: true })
  writeFileSync(join(stageDir, 'plugin.json'), AGY_HOST_CONTEXT_PLUGIN_JSON, {
    encoding: 'utf8',
    mode: 0o644,
  })
  writeFileSync(join(stageDir, 'hooks.json'), AGY_HOST_CONTEXT_HOOKS_JSON, {
    encoding: 'utf8',
    mode: 0o644,
  })
  writeFileSync(
    join(hooksDir, 'session-start.mjs'),
    AGY_HOST_CONTEXT_SESSION_START_SCRIPT,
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
  const pluginDir = resolveAgyHostContextPluginDir(options)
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
    } catch (error) {
      return {
        ok: false,
        status: getAgyHostContextHookStatus(options),
        error:
          error instanceof Error
            ? error.message
            : 'Could not remove Antigravity host-context hook plugin.',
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

  try {
    mkdirSync(pluginsParent, { recursive: true })
    writePluginBundleTo(stageDir)

    const existingInfo = lstatOrNull(pluginDir)
    if (!existingInfo) {
      renameSync(stageDir, pluginDir)
    } else {
      // Re-verify ownership right before swapping to eliminate TOCTOU drift.
      const verified = inspectPluginDir(pluginDir)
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
  } catch (error) {
    cleanupDirQuietly(stageDir)
    return {
      ok: false,
      status: getAgyHostContextHookStatus(options),
      error:
        error instanceof Error
          ? error.message
          : 'Could not install Antigravity host-context hook plugin.',
    }
  }
}
