/**
 * Electron-free coexisting 5-engine pre-execution safety guard manager.
 *
 * Manages Vela's built-in minimal safety guard across `claude`, `codex`,
 * `agy`, `vela`, and `pi` while strictly preserving 100% of existing user
 * hooks, matchers, unrelated keys, Antigravity `"enabled": false` overrides,
 * and unmanaged files, and never touching `~/.agents/`.
 */

import { unlinkSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import type {
  SafetyGuardAction,
  SafetyGuardEngineId,
  SafetyGuardEngineState,
  SafetyGuardEngineStatus,
  SafetyGuardSnapshot,
  SafetyGuardTarget,
} from '../../shared/integrations.ts'
import { isStrictlyInside, readLocalBoundedNoFollow } from '../herdr/safe-fs.ts'
import {
  ENGINE_TITLES,
  hasUnsafeParentChain,
  lstatSafe,
  resolveUserHome,
  resolveVelaAgentDir,
} from './intelligent-ui-skill-fs.ts'
import {
  assertSafeTargetFile,
  discoverCustomGuards,
  type TrustedRepoMutationResult,
  updateTrustedGuardRepo,
  writeFileAtomicSafe,
} from './safety-guard-custom.ts'
import {
  errMessage,
  filterOutSafetyGuardFromPreToolUse,
  inspectClaudeOrCodexPreToolUse,
  isExactAgyEntry,
  isManagedAgyEntry,
  isPlainRecord,
  MAX_SAFETY_GUARD_CONFIG_BYTES,
  makePreToolUseGroup,
  readJsonConfigFile,
  writeJsonFileAtomic,
} from './safety-guard-json.ts'
import {
  buildSafetyGuardExtensionSource,
  buildSafetyGuardMjsSource,
  buildSafetyGuardShSource,
  SAFETY_GUARD_MJS_FILENAME,
  SAFETY_GUARD_MJS_HEADER,
  SAFETY_GUARD_SENTINEL,
  SAFETY_GUARD_SH_FILENAME,
  SAFETY_GUARD_SH_HEADER,
  SAFETY_GUARD_TS_FILENAME,
  SAFETY_GUARD_TS_HEADER,
  SAFETY_GUARD_VERSION,
} from './safety-guard-script.ts'

const ENGINE_ORDER: readonly SafetyGuardEngineId[] = [
  'claude',
  'codex',
  'agy',
  'vela',
  'pi',
]
const VALID_ACTIONS = new Set<SafetyGuardAction>([
  'install',
  'update',
  'remove',
])
const VALID_TARGETS = new Set<SafetyGuardTarget>(['all', ...ENGINE_ORDER])
const SAFE_UNQUOTED_PATH_RE = /^[A-Za-z0-9_./:@+-]+$/

export type SafetyGuardOptions = {
  home?: string
  env?: Record<string, string | undefined>
  platform?: NodeJS.Platform
  velaAgentDir?: string
  claudeSettingsPath?: string
  codexHooksPath?: string
  agyHooksPath?: string
  piExtensionPath?: string
  cwd?: string
}

type SafetyGuardManageItemResult = {
  id: SafetyGuardEngineId
  ok: boolean
  error?: string
}

export type SafetyGuardManageResult = {
  ok: boolean
  target: SafetyGuardTarget
  action: SafetyGuardAction
  results: SafetyGuardManageItemResult[]
  snapshot: SafetyGuardSnapshot
  error?: string
}

type PathWithBoundary = { path: string; boundary: string }
type ResolvedContext = {
  homeDir: string
  velaDir: string
  velaBoundary: string
  platform: NodeJS.Platform
  guardsDir: string
  scriptPath: string
  wrapperPath: string
  targets: Record<SafetyGuardEngineId, PathWithBoundary>
  cwd?: string
}
type ManagedScriptState = 'ready' | 'missing' | 'outdated' | 'unmanaged'

function buildHookCommand(
  ctx: ResolvedContext,
  engine: 'claude' | 'codex' | 'agy',
): string {
  if (ctx.platform === 'win32') {
    return `node "${ctx.scriptPath.replaceAll('"', '\\"')}" --engine ${engine}`
  }
  const quoted = SAFE_UNQUOTED_PATH_RE.test(ctx.wrapperPath)
    ? ctx.wrapperPath
    : `'${ctx.wrapperPath.replaceAll("'", "'\\''")}'`
  return `${quoted} --engine ${engine}`
}

function targetSpec(
  explicit: string | undefined,
  fallback: string,
  homeDir: string,
): PathWithBoundary {
  const path = explicit ? resolve(explicit) : fallback
  return { path, boundary: explicit ? dirname(path) : homeDir }
}

function resolveContext(options?: SafetyGuardOptions): ResolvedContext {
  const env = options?.env ?? process.env
  const homeDir = resolveUserHome({ home: options?.home, env })
  const velaDir = resolveVelaAgentDir(homeDir, env, options?.velaAgentDir)
  const velaBoundary = isStrictlyInside(homeDir, velaDir)
    ? homeDir
    : dirname(velaDir)
  const guardsDir = join(velaDir, 'guards')
  const t = (explicit: string | undefined, ...segs: string[]) =>
    targetSpec(explicit, join(homeDir, ...segs), homeDir)
  return {
    homeDir,
    velaDir,
    velaBoundary,
    platform: options?.platform ?? process.platform,
    guardsDir,
    scriptPath: join(guardsDir, SAFETY_GUARD_MJS_FILENAME),
    wrapperPath: join(guardsDir, SAFETY_GUARD_SH_FILENAME),
    targets: {
      claude: t(options?.claudeSettingsPath, '.claude', 'settings.json'),
      codex: t(options?.codexHooksPath, '.codex', 'hooks.json'),
      agy: t(options?.agyHooksPath, '.gemini', 'config', 'hooks.json'),
      vela: {
        path: join(velaDir, 'extensions', SAFETY_GUARD_TS_FILENAME),
        boundary: velaBoundary,
      },
      pi: t(
        options?.piExtensionPath,
        '.pi',
        'agent',
        'extensions',
        SAFETY_GUARD_TS_FILENAME,
      ),
    },
    cwd: options?.cwd,
  }
}

function hasSentinelHeader(
  raw: string,
  expectedHeader: string,
  allowShebang: boolean,
): boolean {
  if (raw.startsWith(`${expectedHeader}\n`)) return true
  if (allowShebang && raw.startsWith('#!')) {
    const nl = raw.indexOf('\n')
    if (nl >= 0 && raw.slice(nl + 1).startsWith(`${expectedHeader}\n`)) {
      return true
    }
  }
  return false
}

function inspectManagedFile(
  filePath: string,
  rootBoundary: string,
  expectedHeader: string,
  expectedContent: string,
  allowShebang: boolean,
): ManagedScriptState {
  if (hasUnsafeParentChain(filePath, rootBoundary)) return 'unmanaged'
  const info = lstatSafe(filePath)
  if (!info.ok) return 'unmanaged'
  if (!info.stat) return 'missing'
  if (info.stat.isSymbolicLink() || !info.stat.isFile()) return 'unmanaged'
  const raw = readLocalBoundedNoFollow(
    filePath,
    MAX_SAFETY_GUARD_CONFIG_BYTES,
    {
      rejectOversize: true,
    },
  )
  if (raw === null || !hasSentinelHeader(raw, expectedHeader, allowShebang)) {
    return 'unmanaged'
  }
  return raw === expectedContent ? 'ready' : 'outdated'
}

function inspectRunnerBundle(ctx: ResolvedContext) {
  const mjsSource = buildSafetyGuardMjsSource()
  const shSource = buildSafetyGuardShSource()
  const mjsState = inspectManagedFile(
    ctx.scriptPath,
    ctx.velaBoundary,
    SAFETY_GUARD_MJS_HEADER,
    mjsSource,
    true,
  )
  if (ctx.platform === 'win32') return { state: mjsState, mjsSource, shSource }
  const shState = inspectManagedFile(
    ctx.wrapperPath,
    ctx.velaBoundary,
    SAFETY_GUARD_SH_HEADER,
    shSource,
    true,
  )
  const state: ManagedScriptState =
    mjsState === 'unmanaged' || shState === 'unmanaged'
      ? 'unmanaged'
      : mjsState === 'ready' && shState === 'ready'
        ? 'ready'
        : mjsState === 'missing' && shState === 'missing'
          ? 'missing'
          : 'outdated'
  return { state, mjsSource, shSource }
}

function ensureRunnerBundleWritten(ctx: ResolvedContext): void {
  const bundle = inspectRunnerBundle(ctx)
  if (bundle.state === 'unmanaged') {
    throw new Error(
      `Refusing to overwrite unmanaged safety guard script under ${ctx.guardsDir}.`,
    )
  }
  if (bundle.state === 'ready') return
  writeFileAtomicSafe(ctx.scriptPath, bundle.mjsSource, 0o755, ctx.velaBoundary)
  if (ctx.platform !== 'win32') {
    writeFileAtomicSafe(
      ctx.wrapperPath,
      bundle.shSource,
      0o755,
      ctx.velaBoundary,
    )
  }
}

function removeRunnerBundleIfManaged(ctx: ResolvedContext): void {
  for (const [path, header] of [
    [ctx.scriptPath, SAFETY_GUARD_MJS_HEADER],
    [ctx.wrapperPath, SAFETY_GUARD_SH_HEADER],
  ] as const) {
    if (hasUnsafeParentChain(path, ctx.velaBoundary)) continue
    const info = lstatSafe(path)
    if (
      !info.ok ||
      !info.stat ||
      info.stat.isSymbolicLink() ||
      !info.stat.isFile()
    ) {
      continue
    }
    const raw = readLocalBoundedNoFollow(path, MAX_SAFETY_GUARD_CONFIG_BYTES, {
      rejectOversize: true,
    })
    if (raw !== null && hasSentinelHeader(raw, header, true)) unlinkSync(path)
  }
}

function actionsForState(state: SafetyGuardEngineState): SafetyGuardAction[] {
  if (state === 'absent') return ['install']
  if (state === 'installed') return ['remove']
  if (state === 'outdated') return ['update', 'remove']
  return []
}

function engineStatus(
  id: SafetyGuardEngineId,
  path: string,
  state: SafetyGuardEngineState,
  error?: string,
): SafetyGuardEngineStatus {
  return {
    id,
    title: ENGINE_TITLES[id],
    path,
    state,
    actions: actionsForState(state),
    ...(error ? { error } : {}),
  }
}

function finalizeManagedStatus(
  ctx: ResolvedContext,
  id: SafetyGuardEngineId,
  path: string,
  matchesExactly: boolean,
  runnerState: ManagedScriptState,
): SafetyGuardEngineStatus {
  if (runnerState === 'unmanaged') {
    return engineStatus(
      id,
      path,
      'unmanaged',
      `Managed guard runner under ${ctx.guardsDir} is unmanaged.`,
    )
  }
  return engineStatus(
    id,
    path,
    matchesExactly && runnerState === 'ready' ? 'installed' : 'outdated',
  )
}

function inspectEngine(
  ctx: ResolvedContext,
  id: SafetyGuardEngineId,
  runnerState: ManagedScriptState,
): SafetyGuardEngineStatus {
  const { path, boundary } = ctx.targets[id]
  if (id === 'vela' || id === 'pi') {
    const extState = inspectManagedFile(
      path,
      boundary,
      SAFETY_GUARD_TS_HEADER,
      buildSafetyGuardExtensionSource(id, ctx.scriptPath),
      false,
    )
    if (extState === 'missing') return engineStatus(id, path, 'absent')
    if (extState === 'unmanaged') {
      return engineStatus(
        id,
        path,
        'unmanaged',
        `${path} is an unmanaged file or symlink; refusing to modify.`,
      )
    }
    return finalizeManagedStatus(
      ctx,
      id,
      path,
      extState === 'ready',
      runnerState,
    )
  }

  const expectedCommand = buildHookCommand(ctx, id)
  try {
    const { parsed } = readJsonConfigFile(path, boundary)
    if (id === 'agy') {
      if (parsed !== undefined && !isPlainRecord(parsed)) {
        throw new Error(`${path}: expected a JSON object at top level.`)
      }
      const existing = parsed?.[SAFETY_GUARD_SENTINEL]
      if (existing === undefined) return engineStatus(id, path, 'absent')
      if (!isManagedAgyEntry(existing)) {
        return engineStatus(
          id,
          path,
          'unmanaged',
          `${path} contains an unmanaged "${SAFETY_GUARD_SENTINEL}" entry.`,
        )
      }
      return finalizeManagedStatus(
        ctx,
        id,
        path,
        isExactAgyEntry(existing, expectedCommand),
        runnerState,
      )
    }
    const info = inspectClaudeOrCodexPreToolUse(parsed, path, expectedCommand)
    if (info.foundCount === 0) return engineStatus(id, path, 'absent')
    return finalizeManagedStatus(
      ctx,
      id,
      path,
      info.matchesExactly,
      runnerState,
    )
  } catch (error) {
    return engineStatus(id, path, 'invalid_json', errMessage(error))
  }
}

/**
 * Pure read-only `< 10ms` inspection snapshot across all 5 engines
 * (`claude`, `codex`, `agy`, `vela`, `pi`) plus trusted/skipped custom `.vela/guards/`.
 */
export function inspectSafetyGuards(
  options?: SafetyGuardOptions,
): SafetyGuardSnapshot {
  const ctx = resolveContext(options)
  const runnerState = inspectRunnerBundle(ctx).state
  const engines = ENGINE_ORDER.map((id) => inspectEngine(ctx, id, runnerState))
  const discovery = discoverCustomGuards({
    velaDir: ctx.velaDir,
    homeDir: ctx.homeDir,
    cwd: ctx.cwd,
  })
  return {
    version: SAFETY_GUARD_VERSION,
    scriptPath: ctx.scriptPath,
    wrapperPath: ctx.wrapperPath,
    customGuardsDir: ctx.guardsDir,
    customGuardCount: discovery.executablePaths.length,
    customGuardPaths: discovery.executablePaths,
    trustedGuardRepos: discovery.trustedRepos,
    skippedUntrustedGuardPaths: discovery.skippedUntrustedPaths,
    engines,
    hasOutdatedManaged: engines.some((engine) => engine.state === 'outdated'),
  }
}

function applySingleEngine(
  ctx: ResolvedContext,
  id: SafetyGuardEngineId,
  action: SafetyGuardAction,
): SafetyGuardManageItemResult {
  const { path, boundary } = ctx.targets[id]
  try {
    if (id === 'vela' || id === 'pi') {
      const expected = buildSafetyGuardExtensionSource(id, ctx.scriptPath)
      const extState = inspectManagedFile(
        path,
        boundary,
        SAFETY_GUARD_TS_HEADER,
        expected,
        false,
      )
      if (extState === 'unmanaged') {
        return {
          id,
          ok: false,
          error: `${path} is an unmanaged file or symlink; refusing to modify.`,
        }
      }
      if (action === 'remove') {
        if (extState !== 'missing') {
          assertSafeTargetFile(path, boundary)
          unlinkSync(path)
        }
        return { id, ok: true }
      }
      ensureRunnerBundleWritten(ctx)
      if (extState !== 'ready') {
        writeFileAtomicSafe(path, expected, 0o644, boundary)
      }
      return { id, ok: true }
    }

    const existing = readJsonConfigFile(path, boundary)
    const expectedCommand = buildHookCommand(ctx, id)
    const mode = existing.existingMode ?? (id === 'claude' ? 0o600 : 0o644)

    if (id === 'agy') {
      if (existing.parsed !== undefined && !isPlainRecord(existing.parsed)) {
        throw new Error(`${path}: expected a JSON object at top level.`)
      }
      const root: Record<string, unknown> = existing.parsed
        ? { ...existing.parsed }
        : {}
      const currentEntry = root[SAFETY_GUARD_SENTINEL]
      if (currentEntry !== undefined && !isManagedAgyEntry(currentEntry)) {
        return {
          id,
          ok: false,
          error: `${path} contains an unmanaged "${SAFETY_GUARD_SENTINEL}" entry; refusing to modify.`,
        }
      }
      if (action === 'remove') {
        if (currentEntry !== undefined) {
          delete root[SAFETY_GUARD_SENTINEL]
          writeJsonFileAtomic(path, root, mode, boundary)
        }
        return { id, ok: true }
      }
      ensureRunnerBundleWritten(ctx)
      const preservedEnabled =
        isPlainRecord(currentEntry) && typeof currentEntry.enabled === 'boolean'
          ? { enabled: currentEntry.enabled }
          : {}
      root[SAFETY_GUARD_SENTINEL] = {
        ...preservedEnabled,
        PreToolUse: [makePreToolUseGroup('run_command', expectedCommand)],
      }
      writeJsonFileAtomic(path, root, mode, boundary, existing.beforeText)
      return { id, ok: true }
    }

    const info = inspectClaudeOrCodexPreToolUse(
      existing.parsed,
      path,
      expectedCommand,
    )
    if (action === 'remove') {
      if (!existing.existed || !info.hooks || !info.preToolUse) {
        return { id, ok: true }
      }
      const { preserved, removedAny } = filterOutSafetyGuardFromPreToolUse(
        info.preToolUse,
      )
      if (!removedAny) return { id, ok: true }
      const nextHooks: Record<string, unknown> = { ...info.hooks }
      if (preserved.length === 0) delete nextHooks.PreToolUse
      else nextHooks.PreToolUse = preserved
      const nextRoot: Record<string, unknown> = { ...info.root }
      if (Object.keys(nextHooks).length === 0) delete nextRoot.hooks
      else nextRoot.hooks = nextHooks
      writeJsonFileAtomic(path, nextRoot, mode, boundary)
      return { id, ok: true }
    }

    ensureRunnerBundleWritten(ctx)
    const { preserved } = filterOutSafetyGuardFromPreToolUse(
      info.preToolUse ?? [],
    )
    const nextRoot: Record<string, unknown> = {
      ...info.root,
      hooks: {
        ...(info.hooks ?? {}),
        PreToolUse: [
          ...preserved,
          makePreToolUseGroup('Bash', expectedCommand),
        ],
      },
    }
    writeJsonFileAtomic(path, nextRoot, mode, boundary, existing.beforeText)
    return { id, ok: true }
  } catch (error) {
    return { id, ok: false, error: errMessage(error) }
  }
}

/**
 * Installs, updates, or removes Vela's coexisting safety guard hook for a
 * single engine (`claude`, `codex`, `agy`, `vela`, `pi`) or `'all'`.
 */
export function manageSafetyGuard(
  target: SafetyGuardTarget,
  action: SafetyGuardAction,
  options?: SafetyGuardOptions,
): SafetyGuardManageResult {
  if (!VALID_TARGETS.has(target)) {
    throw new TypeError(`Unknown safety guard target: ${String(target)}`)
  }
  if (!VALID_ACTIONS.has(action)) {
    throw new TypeError(`Unknown safety guard action: ${String(action)}`)
  }

  const ctx = resolveContext(options)
  const before = inspectSafetyGuards(options)
  const targetEngines: SafetyGuardEngineId[] =
    target === 'all'
      ? action === 'update'
        ? before.engines
            .filter(
              (engine) =>
                engine.state === 'outdated' || engine.state === 'installed',
            )
            .map((engine) => engine.id)
        : [...ENGINE_ORDER]
      : [target]

  const results = targetEngines.map((engineId) =>
    applySingleEngine(ctx, engineId, action),
  )
  const allSucceeded = results.every((item) => item.ok)
  if (action === 'remove' && allSucceeded) {
    const postCheck = inspectSafetyGuards(options)
    if (postCheck.engines.every((engine) => engine.state === 'absent')) {
      removeRunnerBundleIfManaged(ctx)
    }
  }
  const snapshot = inspectSafetyGuards(options)
  const firstError = results.find((item) => !item.ok)?.error
  return {
    ok: allSucceeded,
    target,
    action,
    results,
    snapshot,
    ...(firstError ? { error: firstError } : {}),
  }
}

/** Registers a canonical repository root in `<velaDir>/guards/trusted-repos.json` (`0600`). */
export function trustSafetyGuardRepo(
  repoPath: string,
  options?: SafetyGuardOptions,
): TrustedRepoMutationResult {
  const ctx = resolveContext(options)
  return updateTrustedGuardRepo(repoPath, 'trust', {
    velaDir: ctx.velaDir,
    homeDir: ctx.homeDir,
  })
}

/** Removes a canonical repository root from `<velaDir>/guards/trusted-repos.json`. */
export function untrustSafetyGuardRepo(
  repoPath: string,
  options?: SafetyGuardOptions,
): TrustedRepoMutationResult {
  const ctx = resolveContext(options)
  return updateTrustedGuardRepo(repoPath, 'untrust', {
    velaDir: ctx.velaDir,
    homeDir: ctx.homeDir,
  })
}
