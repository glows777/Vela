/**
 * Opt-in conditional Antigravity (`agy`) `SessionStart` + `PreInvocation` hook
 * plugin manager (`~/.gemini/config/plugins/vela-desktop-host`).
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
import { readLocalBoundedNoFollow } from '../../safe-fs.ts'
import {
  AGY_HOST_CONTEXT_PLUGIN_JSON,
  AGY_HOST_CONTEXT_PLUGIN_NAME,
  AGY_HOST_CONTEXT_PLUGIN_VERSION,
  bundleForPlatform,
  type HookBundleSpec,
  MANAGED_MJS_MARKER,
  MANAGED_SH_MARKER,
} from './host-context-hook-scripts.ts'

export {
  AGY_HOST_CONTEXT_PLUGIN_JSON,
  AGY_HOST_CONTEXT_PLUGIN_NAME,
  AGY_HOST_CONTEXT_PLUGIN_VERSION,
}

const MAX_PLUGIN_FILE_BYTES = 64 * 1024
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

export type AgyHostContextHookOptions = {
  home?: string
  env?: Record<string, string | undefined>
  platform?: NodeJS.Platform
}

function resolveHomeDir(options?: AgyHostContextHookOptions): string {
  for (const raw of [
    options?.home,
    options?.env?.HOME,
    options?.env?.USERPROFILE,
    process.env.HOME,
  ]) {
    const trimmed = raw?.trim()
    if (trimmed) return resolve(trimmed)
  }
  return resolve(homedir())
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
  const rel = relative(resolve(homeDir), dirname(resolve(pluginDir)))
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

const readRegularFileOrNull = (filePath: string) =>
  readLocalBoundedNoFollow(filePath, MAX_PLUGIN_FILE_BYTES, {
    rejectOversize: true,
  })

function extractInstalledVersion(
  pluginJsonRaw: string,
  scriptRaw: string,
): string | null {
  try {
    const v = (JSON.parse(pluginJsonRaw) as { version?: unknown })?.version
    if (typeof v === 'string' && v.trim()) return v.trim()
  } catch {
    // Fall back to script header comment.
  }
  return /^(?:#|\/\/)\s*version:\s*(\S+)$/m.exec(scriptRaw)?.[1] ?? null
}

const hasOnlyAllowedEntries = (dirPath: string, allowed: ReadonlySet<string>) =>
  readdirSync(dirPath).every((entry) => allowed.has(entry))

const hasManagedScriptMarker = (scriptRaw: string) =>
  scriptRaw.startsWith(`${MANAGED_MJS_MARKER}\n`) ||
  scriptRaw.startsWith(`#!/bin/sh\n${MANAGED_SH_MARKER}\n`)

function inspectPluginDir(
  pluginDir: string,
  homeDir: string,
  platform: NodeJS.Platform,
): HerdrAgyHostContextHookStatus {
  const t = getMainTranslator()
  const base = {
    path: pluginDir,
    pluginVersion: AGY_HOST_CONTEXT_PLUGIN_VERSION,
  }
  const unmanaged = (
    key:
      | 'main.herdr.agyPlugin.parentInvalid'
      | 'main.herdr.agyPlugin.customExists'
      | 'main.herdr.agyPlugin.manualExists',
  ): HerdrAgyHostContextHookStatus => ({
    ...base,
    state: 'unmanaged',
    installedVersion: null,
    detail: t(key),
  })

  if (hasUnsafeParentChain(pluginDir, homeDir)) {
    return unmanaged('main.herdr.agyPlugin.parentInvalid')
  }
  const dirInfo = lstatOrNull(pluginDir)
  if (!dirInfo) return { ...base, state: 'absent', installedVersion: null }
  if (dirInfo.isSymbolicLink() || !dirInfo.isDirectory()) {
    return unmanaged('main.herdr.agyPlugin.customExists')
  }
  const hooksDir = join(pluginDir, 'hooks')
  const hooksDirInfo = lstatOrNull(hooksDir)
  if (
    !hooksDirInfo ||
    hooksDirInfo.isSymbolicLink() ||
    !hooksDirInfo.isDirectory()
  ) {
    return unmanaged('main.herdr.agyPlugin.manualExists')
  }

  const bundle = bundleForPlatform(platform)
  const altBundle = bundleForPlatform(platform === 'win32' ? 'darwin' : 'win32')
  const pluginJsonRaw = readRegularFileOrNull(join(pluginDir, 'plugin.json'))
  const hooksJsonRaw = readRegularFileOrNull(join(pluginDir, 'hooks.json'))
  const currentStartRaw = readRegularFileOrNull(
    join(hooksDir, bundle.sessionStartName),
  )
  const currentBindRaw = readRegularFileOrNull(
    join(hooksDir, bundle.sessionBindName),
  )
  const activeBundle = currentStartRaw !== null ? bundle : altBundle
  const startRaw =
    currentStartRaw ??
    readRegularFileOrNull(join(hooksDir, altBundle.sessionStartName))
  const bindPath = join(hooksDir, activeBundle.sessionBindName)
  const bindRaw =
    currentStartRaw !== null ? currentBindRaw : readRegularFileOrNull(bindPath)
  const bindValid =
    bindRaw !== null
      ? hasManagedScriptMarker(bindRaw)
      : lstatOrNull(bindPath) === null

  const isManaged =
    pluginJsonRaw !== null &&
    hooksJsonRaw !== null &&
    startRaw !== null &&
    hasManagedScriptMarker(startRaw) &&
    bindValid &&
    hasOnlyAllowedEntries(pluginDir, ALLOWED_ROOT_ENTRIES) &&
    hasOnlyAllowedEntries(hooksDir, activeBundle.allowedHooksEntries)

  if (!isManaged) return unmanaged('main.herdr.agyPlugin.manualExists')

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
    installedVersion: extractInstalledVersion(pluginJsonRaw, startRaw),
  }
}

export function getAgyHostContextHookStatus(
  options?: AgyHostContextHookOptions,
): HerdrAgyHostContextHookStatus {
  const pluginDir = resolveAgyHostContextPluginDir(options)
  try {
    return inspectPluginDir(
      pluginDir,
      resolveHomeDir(options),
      options?.platform ?? process.platform,
    )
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
  const files: Array<[string, string, number]> = [
    [join(stageDir, 'plugin.json'), AGY_HOST_CONTEXT_PLUGIN_JSON, 0o644],
    [join(stageDir, 'hooks.json'), bundle.hooksJson, 0o644],
    [join(hooksDir, bundle.sessionStartName), bundle.sessionStartSource, 0o755],
    [join(hooksDir, bundle.sessionBindName), bundle.sessionBindSource, 0o755],
  ]
  for (const [filePath, content, mode] of files) {
    writeFileSync(filePath, content, { encoding: 'utf8', mode })
  }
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

  const failWith = (
    error: string,
    status = getAgyHostContextHookStatus(options),
  ): HerdrAgyHostContextHookResult => ({ ok: false, status, error })

  if (current.state === 'unmanaged') {
    return failWith(
      current.detail || 'Refusing to modify an unmanaged plugin directory.',
      current,
    )
  }
  if (action === 'remove') {
    if (current.state === 'absent') return { ok: true, status: current }
    try {
      rmSync(pluginDir, { recursive: true, force: true })
      return { ok: true, status: getAgyHostContextHookStatus(options) }
    } catch {
      return failWith('Could not remove Antigravity host-context hook plugin.')
    }
  }

  const pluginsParent = dirname(pluginDir)
  const suffix = `${process.pid}.${randomUUID()}`
  const stageDir = join(
    pluginsParent,
    `.${AGY_HOST_CONTEXT_PLUGIN_NAME}.tmp.${suffix}`,
  )
  const backupDir = join(
    pluginsParent,
    `.${AGY_HOST_CONTEXT_PLUGIN_NAME}.bak.${suffix}`,
  )
  const unsafeParentMsg =
    'The Antigravity plugins parent path is a symlink or non-directory; Vela will not modify it.'

  try {
    if (hasUnsafeParentChain(pluginDir, homeDir)) {
      return failWith(unsafeParentMsg)
    }
    mkdirSync(pluginsParent, { recursive: true })
    if (hasUnsafeParentChain(pluginDir, homeDir)) {
      return failWith(unsafeParentMsg)
    }
    writePluginBundleTo(stageDir, bundle)

    if (!lstatOrNull(pluginDir)) {
      renameSync(stageDir, pluginDir)
    } else {
      const verified = inspectPluginDir(pluginDir, homeDir, platform)
      if (verified.state === 'unmanaged') {
        cleanupDirQuietly(stageDir)
        return failWith(
          verified.detail ||
            'Refusing to overwrite an unmanaged plugin directory.',
          verified,
        )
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
    return failWith('Could not install Antigravity host-context hook plugin.')
  }
}
