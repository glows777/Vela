/**
 * Opt-in cross-engine managed skill engine (Decision 2A), shared by
 * `intelligent-ui` and `vela-project`.
 *
 * Uses `~/.agents/skills/<skillId>/` as the canonical shared source (`vela` and
 * `codex` discover `~/.agents/skills` natively) and symlinks `claude`, `agy`,
 * and `pi` per user selection without ever overwriting or removing unmanaged or
 * externally maintained skills unless explicitly replaced.
 */

import { rmSync, unlinkSync } from 'node:fs'
import { dirname, join } from 'node:path'
import type {
  IntelligentUiEngineId,
  IntelligentUiEngineState,
  IntelligentUiEngineStatus,
  IntelligentUiSharedState,
  IntelligentUiSharedStatus,
  IntelligentUiSkillAction,
  IntelligentUiSkillReasonCode,
  IntelligentUiSkillSnapshot,
  IntelligentUiSkillTarget,
  ManagedSkillId,
} from '../../shared/integrations.ts'
import {
  type EnginePathSpec,
  hasUnsafeParentChain,
  INTELLIGENT_UI_SKILL_META_FILE,
  INTELLIGENT_UI_SKILL_NAME,
  type IntelligentUiSkillFsOptions,
  inspectRegularSkillDir,
  isLinkToShared,
  linkOrCopyToEngine,
  lstatSafe,
  pickObservedEnginePath,
  readBundledSkill,
  realpathOrNull,
  removeManagedLinksTo,
  resolveBundledIntelligentUiSkillPath,
  resolveBundledManagedSkillPath,
  resolveEngineSpecs,
  resolveUserHome,
  writeManagedSkillDirAtomic,
} from './intelligent-ui-skill-fs.ts'

export {
  INTELLIGENT_UI_SKILL_META_FILE,
  resolveBundledIntelligentUiSkillPath,
  resolveBundledManagedSkillPath,
}

type IntelligentUiSkillManageResult = {
  ok: boolean
  target: IntelligentUiSkillTarget
  action: IntelligentUiSkillAction
  snapshot: IntelligentUiSkillSnapshot
  error?: string
}

export type IntelligentUiSkillOptions = IntelligentUiSkillFsOptions

function sharedActionsFor(
  state: IntelligentUiSharedState,
  available: boolean,
): IntelligentUiSkillAction[] {
  if (!available) {
    return state === 'installed' || state === 'outdated' ? ['remove'] : []
  }
  switch (state) {
    case 'absent':
      return ['install']
    case 'installed':
      return ['remove']
    case 'outdated':
      return ['update', 'remove']
    case 'external_outdated':
      return ['replace']
    case 'external_current':
    case 'unmanaged':
      return []
  }
}

function engineResult(
  spec: EnginePathSpec,
  path: string,
  state: IntelligentUiEngineState,
  managed: boolean,
  actions: IntelligentUiSkillAction[],
  reasonCode?: IntelligentUiSkillReasonCode,
): IntelligentUiEngineStatus {
  return {
    id: spec.id,
    title: spec.title,
    path,
    nativeShared: spec.nativeShared,
    state,
    managed,
    actions,
    ...(reasonCode ? { reasonCode } : {}),
  }
}

function inspectAbsentEngine(
  spec: EnginePathSpec,
  shared: IntelligentUiSharedStatus,
  available: boolean,
): IntelligentUiEngineStatus {
  if (!spec.nativeShared) {
    const blockedByShared =
      shared.state === 'external_outdated' || shared.state === 'unmanaged'
    return engineResult(
      spec,
      spec.primaryPath,
      'absent',
      false,
      available && !blockedByShared ? ['install'] : [],
      blockedByShared ? 'shared_blocked' : undefined,
    )
  }
  if (shared.state === 'absent') {
    return engineResult(
      spec,
      shared.path,
      'absent',
      false,
      available ? ['install'] : [],
    )
  }
  if (shared.state === 'installed' || shared.state === 'external_current') {
    return engineResult(
      spec,
      shared.path,
      'native',
      shared.managed,
      shared.managed ? ['remove'] : [],
      'native_shared',
    )
  }
  if (shared.state === 'outdated') {
    return engineResult(
      spec,
      shared.path,
      'outdated',
      true,
      available ? ['update', 'remove'] : ['remove'],
      'shared_outdated',
    )
  }
  if (shared.state === 'external_outdated') {
    return engineResult(
      spec,
      shared.path,
      'external_outdated',
      false,
      available ? ['replace'] : [],
      shared.reasonCode,
    )
  }
  return engineResult(
    spec,
    shared.path,
    'unmanaged',
    false,
    [],
    shared.reasonCode,
  )
}

function inspectSymlinkedEngine(
  skillId: ManagedSkillId,
  spec: EnginePathSpec,
  observedPath: string,
  shared: IntelligentUiSharedStatus,
  bundledHash: string | null,
  available: boolean,
): IntelligentUiEngineStatus {
  const resolvedTarget = realpathOrNull(observedPath)
  const resolvedShared = realpathOrNull(shared.path)
  if (resolvedTarget && resolvedShared && resolvedTarget === resolvedShared) {
    if (shared.state === 'outdated') {
      return engineResult(
        spec,
        observedPath,
        'outdated',
        true,
        available ? ['update', 'remove'] : ['remove'],
        'linked_outdated',
      )
    }
    if (shared.state === 'external_outdated') {
      return engineResult(
        spec,
        observedPath,
        'external_outdated',
        false,
        available ? ['replace', 'remove'] : ['remove'],
        'linked_external_outdated',
      )
    }
    if (shared.state === 'unmanaged') {
      return engineResult(
        spec,
        observedPath,
        'unmanaged',
        false,
        ['remove'],
        shared.reasonCode,
      )
    }
    return engineResult(
      spec,
      observedPath,
      'linked',
      true,
      ['remove'],
      'linked_shared',
    )
  }
  if (resolvedTarget) {
    const ext = inspectRegularSkillDir(
      resolvedTarget,
      dirname(resolvedTarget),
      bundledHash,
      skillId,
    )
    if (ext.state === 'installed' || ext.state === 'external_current') {
      return engineResult(
        spec,
        observedPath,
        'external_current',
        false,
        [],
        'external_symlink_current',
      )
    }
    if (ext.state === 'outdated' || ext.state === 'external_outdated') {
      return engineResult(
        spec,
        observedPath,
        'external_outdated',
        false,
        [],
        'external_symlink_outdated',
      )
    }
  }
  return engineResult(
    spec,
    observedPath,
    'unmanaged',
    false,
    [],
    'external_symlink_unmanaged',
  )
}

function inspectEngineSkill(
  skillId: ManagedSkillId,
  spec: EnginePathSpec,
  shared: IntelligentUiSharedStatus,
  bundledHash: string | null,
  available: boolean,
): IntelligentUiEngineStatus {
  const observedPath = pickObservedEnginePath(spec)
  if (hasUnsafeParentChain(observedPath, spec.rootBoundary)) {
    return engineResult(
      spec,
      observedPath,
      'unmanaged',
      false,
      [],
      'unsafe_parent',
    )
  }
  const infoRes = lstatSafe(observedPath)
  if (!infoRes.ok) {
    return engineResult(
      spec,
      observedPath,
      'unmanaged',
      false,
      [],
      'inspect_failed',
    )
  }
  const info = infoRes.stat
  if (!info) return inspectAbsentEngine(spec, shared, available)
  if (info.isSymbolicLink()) {
    return inspectSymlinkedEngine(
      skillId,
      spec,
      observedPath,
      shared,
      bundledHash,
      available,
    )
  }
  const dirInspect = inspectRegularSkillDir(
    observedPath,
    spec.rootBoundary,
    bundledHash,
    skillId,
  )
  const actions: IntelligentUiSkillAction[] = []
  if (dirInspect.state === 'outdated' && dirInspect.managed) {
    if (available) actions.push('update')
    actions.push('remove')
  } else if (dirInspect.state === 'installed' && dirInspect.managed) {
    actions.push('remove')
  } else if (dirInspect.state === 'external_outdated' && available) {
    actions.push('replace')
  }
  return engineResult(
    spec,
    observedPath,
    dirInspect.state,
    dirInspect.managed,
    actions,
    dirInspect.reasonCode,
  )
}

export function resolveSharedManagedSkillDir(
  skillId: ManagedSkillId,
  options?: IntelligentUiSkillOptions,
): string {
  return join(resolveUserHome(options), '.agents', 'skills', skillId)
}

export function resolveSharedIntelligentUiSkillDir(
  options?: IntelligentUiSkillOptions,
): string {
  return resolveSharedManagedSkillDir(INTELLIGENT_UI_SKILL_NAME, options)
}

/**
 * Pure read-only `< 5ms` inspection of a shared Vela skill (`intelligent-ui`
 * or `vela-project`) and all 5 engines (`vela`, `codex`, `claude`, `agy`, `pi`).
 */
export function inspectManagedSkill(
  skillId: ManagedSkillId,
  options?: IntelligentUiSkillOptions,
): IntelligentUiSkillSnapshot {
  const homeDir = resolveUserHome(options)
  const env = options?.env ?? process.env
  const bundled = readBundledSkill(skillId, options)
  const available = bundled.content !== null && bundled.hash !== null
  const sharedPath = resolveSharedManagedSkillDir(skillId, options)
  const sharedInspected = inspectRegularSkillDir(
    sharedPath,
    homeDir,
    bundled.hash,
    skillId,
  )
  const shared: IntelligentUiSharedStatus = {
    path: sharedPath,
    state: sharedInspected.state,
    managed: sharedInspected.managed,
    installedHash: sharedInspected.installedHash,
    installedAppVersion: sharedInspected.installedAppVersion,
    actions: sharedActionsFor(sharedInspected.state, available),
    ...(sharedInspected.reasonCode
      ? { reasonCode: sharedInspected.reasonCode }
      : {}),
  }
  const engines = resolveEngineSpecs(
    homeDir,
    env,
    options?.velaAgentDir,
    skillId,
  ).map((spec) =>
    inspectEngineSkill(skillId, spec, shared, bundled.hash, available),
  )
  const hasOutdatedManaged =
    available &&
    ((shared.state === 'outdated' && shared.managed) ||
      engines.some((engine) => engine.state === 'outdated' && engine.managed))

  return {
    available,
    bundledPath: bundled.path,
    bundledHash: bundled.hash,
    bundledShortHash: bundled.hash ? bundled.hash.slice(0, 8) : null,
    shared,
    engines,
    hasOutdatedManaged,
    ...(bundled.error ? { error: bundled.error } : {}),
  }
}

export function inspectIntelligentUiSkill(
  options?: IntelligentUiSkillOptions,
): IntelligentUiSkillSnapshot {
  return inspectManagedSkill(INTELLIGENT_UI_SKILL_NAME, options)
}

type ManageContext = {
  skillId: ManagedSkillId
  homeDir: string
  platform: NodeJS.Platform
  appVersion: string | null
  bundled: { content: string | null; hash: string | null; error?: string }
  specs: readonly EnginePathSpec[]
  before: IntelligentUiSkillSnapshot
  options?: IntelligentUiSkillOptions
}

function makeResult(
  skillId: ManagedSkillId,
  target: IntelligentUiSkillTarget,
  action: IntelligentUiSkillAction,
  ok: boolean,
  options?: IntelligentUiSkillOptions,
  error?: string,
): IntelligentUiSkillManageResult {
  return {
    ok,
    target,
    action,
    snapshot: inspectManagedSkill(skillId, options),
    ...(error ? { error } : {}),
  }
}

function requireBundledSrc(
  ctx: ManageContext,
  target: IntelligentUiSkillTarget,
  action: IntelligentUiSkillAction,
):
  | { ok: true; content: string; hash: string }
  | { ok: false; result: IntelligentUiSkillManageResult } {
  if (ctx.bundled.content !== null && ctx.bundled.hash !== null) {
    return { ok: true, content: ctx.bundled.content, hash: ctx.bundled.hash }
  }
  return {
    ok: false,
    result: makeResult(
      ctx.skillId,
      target,
      action,
      false,
      ctx.options,
      ctx.bundled.error || `Bundled ${ctx.skillId} skill is unavailable.`,
    ),
  }
}

function writeSkill(
  ctx: ManageContext,
  targetDir: string,
  rootBoundary: string,
  src: { content: string; hash: string },
  allowOverwriteExisting: boolean,
): void {
  writeManagedSkillDirAtomic(
    targetDir,
    rootBoundary,
    src.content,
    src.hash,
    ctx.appVersion,
    allowOverwriteExisting,
    ctx.skillId,
  )
}

function handleSharedAction(
  action: IntelligentUiSkillAction,
  ctx: ManageContext,
): IntelligentUiSkillManageResult {
  const { shared } = ctx.before
  const reply = (ok: boolean, error?: string) =>
    makeResult(ctx.skillId, 'shared', action, ok, ctx.options, error)

  if (action === 'remove') {
    if (shared.state === 'absent') return reply(true)
    if (!shared.managed) {
      return reply(
        false,
        `Refusing to remove an unmanaged or externally installed ${ctx.skillId} skill.`,
      )
    }
    removeManagedLinksTo(ctx.specs, shared.path)
    rmSync(shared.path, { recursive: true, force: true })
    return reply(true)
  }

  const src = requireBundledSrc(ctx, 'shared', action)
  if (!src.ok) return src.result

  if (action === 'install') {
    if (shared.state === 'installed') return reply(true)
    if (shared.state !== 'absent') {
      return reply(
        false,
        `Shared ${ctx.skillId} skill already exists and will not be overwritten automatically.`,
      )
    }
    writeSkill(ctx, shared.path, ctx.homeDir, src, false)
    return reply(true)
  }

  if (action === 'update') {
    if (shared.state === 'installed') return reply(true)
    if (!shared.managed || shared.state !== 'outdated') {
      return reply(
        false,
        'Only Vela-managed outdated skills can be updated automatically.',
      )
    }
    writeSkill(ctx, shared.path, ctx.homeDir, src, true)
    return reply(true)
  }

  if (action === 'replace') {
    if (shared.state !== 'external_outdated') {
      return reply(
        false,
        'Only an externally installed skill that differs from the bundled version can be replaced.',
      )
    }
    const infoRes = lstatSafe(shared.path)
    if (
      !infoRes.ok ||
      !infoRes.stat ||
      infoRes.stat.isSymbolicLink() ||
      !infoRes.stat.isDirectory()
    ) {
      return reply(
        false,
        `Refusing to replace a symlink or non-directory at ~/.agents/skills/${ctx.skillId}.`,
      )
    }
    writeSkill(ctx, shared.path, ctx.homeDir, src, true)
    return reply(true)
  }

  throw new TypeError(`Unknown skill action: ${String(action)}`)
}

function handleEngineAction(
  target: IntelligentUiEngineId,
  action: IntelligentUiSkillAction,
  ctx: ManageContext,
): IntelligentUiSkillManageResult {
  const spec = ctx.specs.find((item) => item.id === target)
  const engineBefore = ctx.before.engines.find((item) => item.id === target)
  if (!spec || !engineBefore) {
    throw new TypeError(`Unknown skill engine target: ${String(target)}`)
  }
  const reply = (ok: boolean, error?: string) =>
    makeResult(ctx.skillId, target, action, ok, ctx.options, error)
  const sharedPath = ctx.before.shared.path
  const observedPath = engineBefore.path
  const observedRes =
    observedPath === sharedPath
      ? { ok: true as const, stat: null }
      : hasUnsafeParentChain(observedPath, spec.rootBoundary)
        ? { ok: false as const }
        : lstatSafe(observedPath)
  const observedInfo = observedRes.ok ? observedRes.stat : null

  if (action === 'remove') {
    if (engineBefore.state === 'absent') return reply(true)
    if (observedPath === sharedPath) {
      const otherLinked = ctx.before.engines.filter((item) => {
        if (item.id === target || item.path === sharedPath) return false
        const otherSpec = ctx.specs.find((s) => s.id === item.id)
        return (
          item.state === 'linked' ||
          (otherSpec !== undefined &&
            isLinkToShared(item.path, otherSpec.rootBoundary, sharedPath))
        )
      })
      if (otherLinked.length > 0) {
        return reply(
          false,
          `Shared ~/.agents/skills/${ctx.skillId} is still linked by ${otherLinked.map((e) => e.title).join(', ')}. Remove the shared skill directly to uninstall across all engines.`,
        )
      }
      return { ...handleSharedAction('remove', ctx), target }
    }
    if (!observedRes.ok) {
      return reply(
        false,
        `Refusing to modify ${observedPath} because its parent chain is unsafe.`,
      )
    }
    if (!observedInfo) return reply(true)
    if (observedInfo.isSymbolicLink()) {
      if (isLinkToShared(observedPath, spec.rootBoundary, sharedPath)) {
        unlinkSync(observedPath)
        return reply(true)
      }
      return reply(
        false,
        `Refusing to remove external symlink at ${observedPath}.`,
      )
    }
    if (!engineBefore.managed) {
      return reply(
        false,
        `Refusing to remove an unmanaged ${engineBefore.title} skill at ${observedPath}.`,
      )
    }
    rmSync(observedPath, { recursive: true, force: true })
    return reply(true)
  }

  const src = requireBundledSrc(ctx, target, action)
  if (!src.ok) return src.result

  if (action === 'install') {
    if (
      engineBefore.state === 'native' ||
      engineBefore.state === 'linked' ||
      engineBefore.state === 'installed' ||
      engineBefore.state === 'external_current'
    ) {
      return reply(true)
    }
    if (engineBefore.state !== 'absent') {
      return reply(
        false,
        `An existing ${engineBefore.title} skill occupies ${observedPath}.`,
      )
    }
    if (ctx.before.shared.state === 'absent') {
      writeSkill(ctx, sharedPath, ctx.homeDir, src, false)
    } else if (
      ctx.before.shared.state === 'outdated' &&
      ctx.before.shared.managed
    ) {
      // Refresh an outdated Vela-managed shared source before linking so
      // newly installed engines never land immediately in an outdated state.
      writeSkill(ctx, sharedPath, ctx.homeDir, src, true)
    } else if (
      ctx.before.shared.state === 'external_outdated' ||
      ctx.before.shared.state === 'unmanaged'
    ) {
      return reply(
        false,
        `Shared ~/.agents/skills/${ctx.skillId} is unmanaged or differs from bundled; replace or resolve it first.`,
      )
    }
    if (!spec.nativeShared) {
      linkOrCopyToEngine(
        spec.primaryPath,
        sharedPath,
        spec.rootBoundary,
        ctx.platform,
        src,
        ctx.appVersion,
        ctx.skillId,
      )
    }
    return reply(true)
  }

  if (action === 'update') {
    if (!engineBefore.managed || engineBefore.state !== 'outdated') {
      return reply(
        false,
        `No Vela-managed outdated skill for ${engineBefore.title}.`,
      )
    }
    if (
      observedPath === sharedPath ||
      isLinkToShared(observedPath, spec.rootBoundary, sharedPath)
    ) {
      return { ...handleSharedAction('update', ctx), target }
    }
    writeSkill(ctx, observedPath, spec.rootBoundary, src, true)
    return reply(true)
  }

  if (action === 'replace') {
    if (engineBefore.state !== 'external_outdated') {
      return reply(
        false,
        `Only an externally installed differing ${engineBefore.title} skill can be replaced.`,
      )
    }
    if (observedPath === sharedPath) {
      return { ...handleSharedAction('replace', ctx), target }
    }
    if (observedInfo?.isSymbolicLink()) {
      if (
        isLinkToShared(observedPath, spec.rootBoundary, sharedPath) &&
        ctx.before.shared.state === 'external_outdated'
      ) {
        return { ...handleSharedAction('replace', ctx), target }
      }
      return reply(
        false,
        `Refusing to replace external symlink at ${observedPath}.`,
      )
    }
    if (!observedRes.ok || !observedInfo?.isDirectory()) {
      return reply(
        false,
        `Refusing to replace non-directory at ${observedPath}.`,
      )
    }
    writeSkill(ctx, observedPath, spec.rootBoundary, src, true)
    return reply(true)
  }

  throw new TypeError(`Unknown skill action: ${String(action)}`)
}

/**
 * Installs, updates, explicitly replaces, or removes a Vela-managed skill
 * (`intelligent-ui` or `vela-project`) for either the shared
 * `~/.agents/skills/<skillId>` source or a specific engine.
 */
export function manageManagedSkill(
  skillId: ManagedSkillId,
  target: IntelligentUiSkillTarget,
  action: IntelligentUiSkillAction,
  options?: IntelligentUiSkillOptions,
): IntelligentUiSkillManageResult {
  const homeDir = resolveUserHome(options)
  const ctx: ManageContext = {
    skillId,
    homeDir,
    platform: options?.platform ?? process.platform,
    appVersion: options?.appVersion?.trim() || null,
    bundled: readBundledSkill(skillId, options),
    specs: resolveEngineSpecs(
      homeDir,
      options?.env ?? process.env,
      options?.velaAgentDir,
      skillId,
    ),
    before: inspectManagedSkill(skillId, options),
    options,
  }
  try {
    return target === 'shared'
      ? handleSharedAction(action, ctx)
      : handleEngineAction(target, action, ctx)
  } catch (error) {
    return makeResult(
      skillId,
      target,
      action,
      false,
      options,
      error instanceof Error ? error.message : String(error),
    )
  }
}

export function manageIntelligentUiSkill(
  target: IntelligentUiSkillTarget,
  action: IntelligentUiSkillAction,
  options?: IntelligentUiSkillOptions,
): IntelligentUiSkillManageResult {
  return manageManagedSkill(INTELLIGENT_UI_SKILL_NAME, target, action, options)
}
