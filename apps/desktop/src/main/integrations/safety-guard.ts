/**
 * Electron-free coexisting 5-engine pre-execution safety guard manager.
 *
 * Manages Vela's built-in minimal safety guard across `claude`, `codex`,
 * `agy`, `vela`, and `pi` while strictly preserving 100% of existing user
 * hooks, matchers, unrelated keys, and unmanaged files, and never touching
 * `~/.agents/`.
 */

import { randomUUID } from 'node:crypto'
import {
  chmodSync,
  mkdirSync,
  renameSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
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
  buildSafetyGuardExtensionSource,
  buildSafetyGuardMjsSource,
  buildSafetyGuardShSource,
  discoverCustomGuards,
  SAFETY_GUARD_MJS_FILENAME,
  SAFETY_GUARD_MJS_HEADER,
  SAFETY_GUARD_SENTINEL,
  SAFETY_GUARD_SH_FILENAME,
  SAFETY_GUARD_SH_HEADER,
  SAFETY_GUARD_TS_FILENAME,
  SAFETY_GUARD_TS_HEADER,
  SAFETY_GUARD_VERSION,
} from './safety-guard-script.ts'

const MAX_CONFIG_FILE_BYTES = 512 * 1024
const HOOK_TIMEOUT_SECONDS = 5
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

const isPlainRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v)

const errMessage = (err: unknown): string =>
  err instanceof Error ? err.message : String(err)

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

function assertSafeTargetFile(filePath: string, rootBoundary: string): void {
  if (hasUnsafeParentChain(filePath, rootBoundary)) {
    throw new Error(
      `${filePath}: parent directory contains a symlink or non-directory; refusing to access.`,
    )
  }
  const info = lstatSafe(filePath)
  if (!info.ok) {
    throw new Error(`${filePath}: cannot inspect target path safely.`)
  }
  if (info.stat && (info.stat.isSymbolicLink() || !info.stat.isFile())) {
    throw new Error(`${filePath}: target path is a symlink or non-file.`)
  }
}

function writeFileAtomicSafe(
  filePath: string,
  content: string,
  mode: number,
  rootBoundary: string,
): void {
  assertSafeTargetFile(filePath, rootBoundary)
  const parentDir = dirname(filePath)
  mkdirSync(parentDir, { recursive: true })
  assertSafeTargetFile(filePath, rootBoundary)
  const staged = join(parentDir, `.sg.${process.pid}.${randomUUID()}.tmp`)
  let moved = false
  try {
    writeFileSync(staged, content, { encoding: 'utf8', mode, flag: 'wx' })
    chmodSync(staged, mode)
    renameSync(staged, filePath)
    moved = true
  } finally {
    if (!moved) rmSync(staged, { force: true })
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
  const raw = readLocalBoundedNoFollow(filePath, MAX_CONFIG_FILE_BYTES, {
    rejectOversize: true,
  })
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

const isManagedFileOk = (
  info: ReturnType<typeof lstatSafe>,
): info is {
  ok: true
  stat: NonNullable<Extract<ReturnType<typeof lstatSafe>, { ok: true }>['stat']>
} =>
  Boolean(
    info.ok && info.stat && !info.stat.isSymbolicLink() && info.stat.isFile(),
  )

function removeRunnerBundleIfManaged(ctx: ResolvedContext): void {
  for (const [path, header] of [
    [ctx.scriptPath, SAFETY_GUARD_MJS_HEADER],
    [ctx.wrapperPath, SAFETY_GUARD_SH_HEADER],
  ] as const) {
    if (hasUnsafeParentChain(path, ctx.velaBoundary)) continue
    if (!isManagedFileOk(lstatSafe(path))) continue
    const raw = readLocalBoundedNoFollow(path, MAX_CONFIG_FILE_BYTES, {
      rejectOversize: true,
    })
    if (raw !== null && hasSentinelHeader(raw, header, true)) unlinkSync(path)
  }
}

const isSafetyGuardCommandEntry = (entry: unknown): boolean =>
  isPlainRecord(entry) &&
  typeof entry.command === 'string' &&
  entry.command.includes(SAFETY_GUARD_SENTINEL)

const makePreToolUseGroup = (
  matcher: string,
  command: string,
): Record<string, unknown> => ({
  matcher,
  hooks: [{ type: 'command', command, timeout: HOOK_TIMEOUT_SECONDS }],
})

function readJsonConfigFile(filePath: string, rootBoundary: string) {
  assertSafeTargetFile(filePath, rootBoundary)
  const info = lstatSafe(filePath)
  if (!info.ok || !info.stat) {
    return {
      existed: false,
      beforeText: '',
      parsed: undefined as unknown,
      existingMode: undefined as number | undefined,
    }
  }
  const beforeText = readLocalBoundedNoFollow(filePath, MAX_CONFIG_FILE_BYTES, {
    rejectOversize: true,
  })
  if (beforeText === null)
    throw new Error(`${filePath}: cannot safely read config file.`)
  const existingMode = info.stat.mode & 0o777
  if (!beforeText.trim())
    return { existed: true, beforeText, parsed: undefined, existingMode }
  try {
    return {
      existed: true,
      beforeText,
      parsed: JSON.parse(beforeText),
      existingMode,
    }
  } catch (error) {
    throw new Error(`${filePath} is not valid JSON: ${errMessage(error)}`)
  }
}

function inspectClaudeOrCodexPreToolUse(
  rawDoc: unknown,
  filePath: string,
  expectedCommand: string,
) {
  if (rawDoc !== undefined && !isPlainRecord(rawDoc)) {
    throw new Error(`${filePath}: expected a JSON object at top level.`)
  }
  const root: Record<string, unknown> = rawDoc ? { ...rawDoc } : {}
  const rawHooks = root.hooks
  if (rawHooks !== undefined && !isPlainRecord(rawHooks)) {
    throw new Error(`${filePath}: expected "hooks" to be a JSON object.`)
  }
  const rawPre = rawHooks?.PreToolUse
  if (rawPre !== undefined && !Array.isArray(rawPre)) {
    throw new Error(`${filePath}: expected "hooks.PreToolUse" to be an array.`)
  }
  let foundCount = 0
  let exactGroups = 0
  for (const group of rawPre ?? []) {
    if (!isPlainRecord(group) || !Array.isArray(group.hooks)) continue
    const managedHooks = group.hooks.filter(isSafetyGuardCommandEntry)
    if (managedHooks.length === 0) continue
    foundCount += managedHooks.length
    const h = managedHooks[0]
    if (
      group.matcher === 'Bash' &&
      group.hooks.length === 1 &&
      managedHooks.length === 1 &&
      isPlainRecord(h) &&
      h.type === 'command' &&
      h.command === expectedCommand &&
      h.timeout === HOOK_TIMEOUT_SECONDS
    ) {
      exactGroups++
    }
  }
  return {
    root,
    hooks: rawHooks,
    preToolUse: rawPre,
    foundCount,
    matchesExactly: foundCount === 1 && exactGroups === 1,
  }
}

function filterOutSafetyGuardFromPreToolUse(list: unknown[]) {
  const preserved: unknown[] = []
  let removedAny = false
  for (const group of list) {
    if (!isPlainRecord(group) || !Array.isArray(group.hooks)) {
      preserved.push(group)
      continue
    }
    const keptHooks = group.hooks.filter(
      (entry) => !isSafetyGuardCommandEntry(entry),
    )
    if (keptHooks.length === group.hooks.length) {
      preserved.push(group)
    } else {
      removedAny = true
      if (keptHooks.length > 0) preserved.push({ ...group, hooks: keptHooks })
    }
  }
  return { preserved, removedAny }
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

function isManagedAgyEntry(entry: unknown): boolean {
  return (
    isPlainRecord(entry) &&
    Array.isArray(entry.PreToolUse) &&
    entry.PreToolUse.some(
      (group) =>
        isPlainRecord(group) &&
        Array.isArray(group.hooks) &&
        group.hooks.some(isSafetyGuardCommandEntry),
    )
  )
}

function isExactAgyEntry(entry: unknown, expectedCommand: string): boolean {
  if (
    !isPlainRecord(entry) ||
    Object.keys(entry).length !== 1 ||
    !Array.isArray(entry.PreToolUse) ||
    entry.PreToolUse.length !== 1
  ) {
    return false
  }
  const group = entry.PreToolUse[0]
  if (
    !isPlainRecord(group) ||
    group.matcher !== 'run_command' ||
    !Array.isArray(group.hooks) ||
    group.hooks.length !== 1
  ) {
    return false
  }
  const h = group.hooks[0]
  return (
    isPlainRecord(h) &&
    h.type === 'command' &&
    h.command === expectedCommand &&
    h.timeout === HOOK_TIMEOUT_SECONDS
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
 * (`claude`, `codex`, `agy`, `vela`, `pi`) plus discovered custom `.vela/guards/` hooks.
 */
export function inspectSafetyGuards(
  options?: SafetyGuardOptions,
): SafetyGuardSnapshot {
  const ctx = resolveContext(options)
  const runnerState = inspectRunnerBundle(ctx).state
  const engines = ENGINE_ORDER.map((id) => inspectEngine(ctx, id, runnerState))
  const customGuardPaths = discoverCustomGuards({
    velaDir: ctx.velaDir,
    homeDir: ctx.homeDir,
    cwd: ctx.cwd,
  })
  return {
    version: SAFETY_GUARD_VERSION,
    scriptPath: ctx.scriptPath,
    wrapperPath: ctx.wrapperPath,
    customGuardsDir: ctx.guardsDir,
    customGuardCount: customGuardPaths.length,
    customGuardPaths,
    engines,
    hasOutdatedManaged: engines.some((engine) => engine.state === 'outdated'),
  }
}

function writeJsonFile(
  filePath: string,
  doc: Record<string, unknown>,
  mode: number,
  boundary: string,
  beforeText?: string,
): void {
  const text = `${JSON.stringify(doc, null, 2)}\n`
  if (beforeText === undefined || text !== beforeText) {
    writeFileAtomicSafe(filePath, text, mode, boundary)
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
      if (extState !== 'ready')
        writeFileAtomicSafe(path, expected, 0o644, boundary)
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
          writeJsonFile(path, root, mode, boundary)
        }
        return { id, ok: true }
      }
      ensureRunnerBundleWritten(ctx)
      root[SAFETY_GUARD_SENTINEL] = {
        PreToolUse: [makePreToolUseGroup('run_command', expectedCommand)],
      }
      writeJsonFile(path, root, mode, boundary, existing.beforeText)
      return { id, ok: true }
    }

    const info = inspectClaudeOrCodexPreToolUse(
      existing.parsed,
      path,
      expectedCommand,
    )
    if (action === 'remove') {
      if (!existing.existed || !info.hooks || !info.preToolUse)
        return { id, ok: true }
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
      writeJsonFile(path, nextRoot, mode, boundary)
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
    writeJsonFile(path, nextRoot, mode, boundary, existing.beforeText)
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
  if (action === 'remove') {
    const postCheck = inspectSafetyGuards(options)
    if (
      !postCheck.engines.some(
        (engine) => engine.state === 'installed' || engine.state === 'outdated',
      )
    ) {
      removeRunnerBundleIfManaged(ctx)
    }
  }
  const snapshot = inspectSafetyGuards(options)
  const firstError = results.find((item) => !item.ok)?.error
  return {
    ok: results.every((item) => item.ok),
    target,
    action,
    results,
    snapshot,
    ...(firstError ? { error: firstError } : {}),
  }
}
