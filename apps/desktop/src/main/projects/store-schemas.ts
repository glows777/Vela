/**
 * Strict runtime schema validators and limit guards for Projects v2 filesystem records.
 * Fails loudly with actionable file-scoped errors on malformed or corrupted state.
 */

import {
  type P2PGrant,
  type P2PGrantTable,
  PROJECT_GOAL_MAX_CHARS,
  PROJECT_INSTRUCTIONS_MAX_CHARS,
  type ProjectEngineDefaults,
  type ProjectEngineId,
  type ProjectEngineTarget,
  type ProjectMainSessionRecord,
  type ProjectRecord,
  type ProjectRepo,
  type ProjectRoutine,
  type ProjectRoutineTarget,
  type ProjectRoutineTrigger,
  type ProjectThreadOrigin,
  type ProjectThreadRef,
  type ProjectThreadStatus,
} from '../../shared/projects.ts'
import { assertValidProjectSlug } from './paths.ts'

const VALID_ENGINES = new Set<ProjectEngineId>([
  'claude',
  'codex',
  'agy',
  'pi',
  'vela',
])
const VALID_THREAD_STATUSES = new Set<ProjectThreadStatus>([
  'waiting_human',
  'working',
  'ready_for_review',
  'done',
])
const VALID_THREAD_ORIGINS = new Set<ProjectThreadOrigin>([
  'main_spawn',
  'main_propose',
  'manual',
  'adopted',
  'routine',
])
const VALID_ROUTINE_TARGETS = new Set<ProjectRoutineTarget>(['main', 'thread'])

export function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

export function assertNonEmptyString(
  value: unknown,
  label: string,
  filePath?: string,
): string {
  if (typeof value !== 'string' || !value.trim()) {
    throw new Error(
      `Invalid ${label}${filePath ? ` in ${filePath}` : ''}: expected a non-empty string.`,
    )
  }
  if (value.includes('\0')) {
    throw new Error(
      `Invalid ${label}${filePath ? ` in ${filePath}` : ''}: NUL bytes are not allowed.`,
    )
  }
  return value.trim()
}

export function assertFiniteTimestamp(
  value: unknown,
  label: string,
  filePath: string,
): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    throw new Error(
      `Invalid ${label} in ${filePath}: expected a finite non-negative timestamp.`,
    )
  }
  return value
}

export function validateEngineTarget(
  raw: unknown,
  label: string,
  filePath?: string,
): ProjectEngineTarget {
  if (!isRecord(raw)) {
    throw new Error(
      `Invalid ${label}${filePath ? ` in ${filePath}` : ''}: expected an object.`,
    )
  }
  const engine = raw.engine
  if (
    typeof engine !== 'string' ||
    !VALID_ENGINES.has(engine as ProjectEngineId)
  ) {
    throw new Error(
      `Invalid ${label}.engine${filePath ? ` in ${filePath}` : ''}: expected one of claude, codex, agy, pi, vela.`,
    )
  }
  const model =
    raw.model === undefined
      ? undefined
      : assertNonEmptyString(raw.model, `${label}.model`, filePath)
  const effort =
    raw.effort === undefined
      ? undefined
      : assertNonEmptyString(raw.effort, `${label}.effort`, filePath)
  return {
    engine: engine as ProjectEngineId,
    ...(model !== undefined ? { model } : {}),
    ...(effort !== undefined ? { effort } : {}),
  }
}

export function validateEngineDefaults(
  raw: unknown,
  filePath?: string,
): ProjectEngineDefaults {
  if (!isRecord(raw)) {
    throw new Error(
      `Invalid engineDefaults${filePath ? ` in ${filePath}` : ''}: expected an object.`,
    )
  }
  return {
    coordinator: validateEngineTarget(
      raw.coordinator,
      'engineDefaults.coordinator',
      filePath,
    ),
    defaultThread: validateEngineTarget(
      raw.defaultThread,
      'engineDefaults.defaultThread',
      filePath,
    ),
  }
}

function validateRepo(
  raw: unknown,
  index: number,
  filePath?: string,
): ProjectRepo {
  const prefix = `repos[${index}]`
  if (!isRecord(raw)) {
    throw new Error(
      `Invalid ${prefix}${filePath ? ` in ${filePath}` : ''}: expected an object.`,
    )
  }
  const id = assertNonEmptyString(raw.id, `${prefix}.id`, filePath)
  const repoPath = assertNonEmptyString(raw.path, `${prefix}.path`, filePath)
  const defaultBranch = assertNonEmptyString(
    raw.defaultBranch,
    `${prefix}.defaultBranch`,
    filePath,
  )
  const machine =
    raw.machine === null || raw.machine === undefined
      ? null
      : assertNonEmptyString(raw.machine, `${prefix}.machine`, filePath)
  const label =
    raw.label === undefined
      ? undefined
      : assertNonEmptyString(raw.label, `${prefix}.label`, filePath)
  return {
    id,
    path: repoPath,
    machine,
    defaultBranch,
    ...(label !== undefined ? { label } : {}),
  }
}

export function validateRepos(raw: unknown, filePath?: string): ProjectRepo[] {
  if (!Array.isArray(raw)) {
    throw new Error(
      `Invalid repos${filePath ? ` in ${filePath}` : ''}: expected an array.`,
    )
  }
  const seenIds = new Set<string>()
  const repos = raw.map((item, idx) => validateRepo(item, idx, filePath))
  for (const repo of repos) {
    if (seenIds.has(repo.id)) {
      throw new Error(
        `Duplicate repo id "${repo.id}"${filePath ? ` in ${filePath}` : ''}.`,
      )
    }
    seenIds.add(repo.id)
  }
  return repos
}

export function assertGoalWithinLimit(goal: string): string {
  if (goal.includes('\0')) {
    throw new Error('Invalid project goal: NUL bytes are not allowed.')
  }
  if (goal.length > PROJECT_GOAL_MAX_CHARS) {
    throw new Error(
      `Project goal exceeds maximum length of ${PROJECT_GOAL_MAX_CHARS} characters (got ${goal.length}).`,
    )
  }
  return goal
}

export function assertInstructionsWithinLimit(content: string): string {
  if (content.includes('\0')) {
    throw new Error('Invalid project instructions: NUL bytes are not allowed.')
  }
  if (content.length > PROJECT_INSTRUCTIONS_MAX_CHARS) {
    throw new Error(
      `Project instructions exceed maximum length of ${PROJECT_INSTRUCTIONS_MAX_CHARS} characters (got ${content.length}).`,
    )
  }
  return content
}

export function validateMainSessionRecords(
  raw: unknown,
  filePath?: string,
): ProjectMainSessionRecord[] {
  if (!Array.isArray(raw)) {
    throw new Error(
      `Invalid previousMainSessions${filePath ? ` in ${filePath}` : ''}: expected an array.`,
    )
  }
  return raw.map((item, idx) => {
    const prefix = `previousMainSessions[${idx}]`
    if (!isRecord(item)) {
      throw new Error(
        `Invalid ${prefix}${filePath ? ` in ${filePath}` : ''}: expected an object.`,
      )
    }
    const id = assertNonEmptyString(item.id, `${prefix}.id`, filePath)
    const terminalAddress = assertNonEmptyString(
      item.terminalAddress,
      `${prefix}.terminalAddress`,
      filePath,
    )
    if (
      typeof item.engine !== 'string' ||
      !VALID_ENGINES.has(item.engine as ProjectEngineId)
    ) {
      throw new Error(
        `Invalid ${prefix}.engine${filePath ? ` in ${filePath}` : ''}.`,
      )
    }
    const model =
      item.model === undefined
        ? undefined
        : assertNonEmptyString(item.model, `${prefix}.model`, filePath)
    const effort =
      item.effort === undefined
        ? undefined
        : assertNonEmptyString(item.effort, `${prefix}.effort`, filePath)
    const startedAt = assertFiniteTimestamp(
      item.startedAt,
      `${prefix}.startedAt`,
      filePath ?? 'project.json',
    )
    const handedOffAt = assertFiniteTimestamp(
      item.handedOffAt,
      `${prefix}.handedOffAt`,
      filePath ?? 'project.json',
    )
    const reason =
      item.reason === undefined
        ? undefined
        : assertNonEmptyString(item.reason, `${prefix}.reason`, filePath)
    if (item.readOnly !== true) {
      throw new Error(
        `Invalid ${prefix}.readOnly${filePath ? ` in ${filePath}` : ''}: expected true.`,
      )
    }
    return {
      id,
      terminalAddress,
      engine: item.engine as ProjectEngineId,
      ...(model !== undefined ? { model } : {}),
      ...(effort !== undefined ? { effort } : {}),
      startedAt,
      handedOffAt,
      ...(reason !== undefined ? { reason } : {}),
      readOnly: true as const,
    }
  })
}

export function validateProjectRecord(
  raw: unknown,
  filePath: string,
): ProjectRecord {
  if (!isRecord(raw)) {
    throw new Error(
      `Invalid project record in ${filePath}: expected an object.`,
    )
  }
  if (raw.schemaVersion !== 1) {
    throw new Error(
      `Unsupported project schemaVersion in ${filePath}: expected 1.`,
    )
  }
  const id = assertNonEmptyString(raw.id, 'id', filePath)
  const slug = assertValidProjectSlug(
    assertNonEmptyString(raw.slug, 'slug', filePath),
  )
  const name = assertNonEmptyString(raw.name, 'name', filePath)
  if (typeof raw.goal !== 'string') {
    throw new Error(`Invalid goal in ${filePath}: expected a string.`)
  }
  const goal = assertGoalWithinLimit(raw.goal)
  const repos = validateRepos(raw.repos, filePath)
  const engineDefaults = validateEngineDefaults(raw.engineDefaults, filePath)
  for (const flag of [
    'useAccountMemory',
    'p2pEnabled',
    'autoSleepIdleThreads',
    'pinned',
    'archived',
  ] as const) {
    if (typeof raw[flag] !== 'boolean') {
      throw new Error(`Invalid ${flag} in ${filePath}: expected a boolean.`)
    }
  }
  if (
    typeof raw.worktreeSetupScript !== 'string' ||
    raw.worktreeSetupScript.includes('\0')
  ) {
    throw new Error(
      `Invalid worktreeSetupScript in ${filePath}: expected a valid string.`,
    )
  }
  if (
    raw.mainTerminalAddress !== null &&
    typeof raw.mainTerminalAddress !== 'string'
  ) {
    throw new Error(
      `Invalid mainTerminalAddress in ${filePath}: expected string or null.`,
    )
  }
  const previousMainSessions =
    raw.previousMainSessions === undefined
      ? undefined
      : validateMainSessionRecords(raw.previousMainSessions, filePath)
  const createdAt = assertFiniteTimestamp(raw.createdAt, 'createdAt', filePath)
  const updatedAt = assertFiniteTimestamp(raw.updatedAt, 'updatedAt', filePath)
  return {
    schemaVersion: 1,
    id,
    slug,
    name,
    goal,
    repos,
    engineDefaults,
    useAccountMemory: raw.useAccountMemory as boolean,
    p2pEnabled: raw.p2pEnabled as boolean,
    autoSleepIdleThreads: raw.autoSleepIdleThreads as boolean,
    worktreeSetupScript: raw.worktreeSetupScript,
    pinned: raw.pinned as boolean,
    archived: raw.archived as boolean,
    mainTerminalAddress: raw.mainTerminalAddress,
    ...(previousMainSessions !== undefined ? { previousMainSessions } : {}),
    createdAt,
    updatedAt,
  }
}

export function validateThreadRef(
  raw: unknown,
  index: number,
  filePath: string,
): ProjectThreadRef {
  const prefix = `threads[${index}]`
  if (!isRecord(raw)) {
    throw new Error(`Invalid ${prefix} in ${filePath}: expected an object.`)
  }
  const id = assertNonEmptyString(raw.id, `${prefix}.id`, filePath)
  const title = assertNonEmptyString(raw.title, `${prefix}.title`, filePath)
  const terminalAddress = assertNonEmptyString(
    raw.terminalAddress,
    `${prefix}.terminalAddress`,
    filePath,
  )
  const machine =
    raw.machine === null || raw.machine === undefined
      ? null
      : assertNonEmptyString(raw.machine, `${prefix}.machine`, filePath)
  if (
    typeof raw.engine !== 'string' ||
    !VALID_ENGINES.has(raw.engine as ProjectEngineId)
  ) {
    throw new Error(`Invalid ${prefix}.engine in ${filePath}.`)
  }
  if (
    typeof raw.status !== 'string' ||
    !VALID_THREAD_STATUSES.has(raw.status as ProjectThreadStatus)
  ) {
    throw new Error(`Invalid ${prefix}.status in ${filePath}.`)
  }
  if (typeof raw.pinned !== 'boolean') {
    throw new Error(
      `Invalid ${prefix}.pinned in ${filePath}: expected boolean.`,
    )
  }
  const createdAt = assertFiniteTimestamp(
    raw.createdAt,
    `${prefix}.createdAt`,
    filePath,
  )
  const updatedAt = assertFiniteTimestamp(
    raw.updatedAt,
    `${prefix}.updatedAt`,
    filePath,
  )
  const opt = (key: string): string | undefined =>
    raw[key] === undefined
      ? undefined
      : assertNonEmptyString(raw[key], `${prefix}.${key}`, filePath)
  const rootMessageId = opt('rootMessageId')
  const sessionLabel = opt('sessionLabel')
  const repoId = opt('repoId')
  const worktreePath = opt('worktreePath')
  const cwd = opt('cwd')
  const branch = opt('branch')
  const baseRef = opt('baseRef')
  const proposalId = opt('proposalId')
  let origin: ProjectThreadOrigin | undefined
  if (raw.origin !== undefined) {
    if (
      typeof raw.origin !== 'string' ||
      !VALID_THREAD_ORIGINS.has(raw.origin as ProjectThreadOrigin)
    ) {
      throw new Error(`Invalid ${prefix}.origin in ${filePath}.`)
    }
    origin = raw.origin as ProjectThreadOrigin
  }
  if (
    raw.notifyMainOnComplete !== undefined &&
    typeof raw.notifyMainOnComplete !== 'boolean'
  ) {
    throw new Error(
      `Invalid ${prefix}.notifyMainOnComplete in ${filePath}: expected boolean.`,
    )
  }
  const archivedAt =
    raw.archivedAt === undefined
      ? undefined
      : assertFiniteTimestamp(raw.archivedAt, `${prefix}.archivedAt`, filePath)
  const worktreeCleanedAt =
    raw.worktreeCleanedAt === undefined
      ? undefined
      : assertFiniteTimestamp(
          raw.worktreeCleanedAt,
          `${prefix}.worktreeCleanedAt`,
          filePath,
        )
  return {
    id,
    title,
    ...(rootMessageId !== undefined ? { rootMessageId } : {}),
    terminalAddress,
    machine,
    engine: raw.engine as ProjectEngineId,
    ...(sessionLabel !== undefined ? { sessionLabel } : {}),
    ...(repoId !== undefined ? { repoId } : {}),
    ...(worktreePath !== undefined ? { worktreePath } : {}),
    ...(cwd !== undefined ? { cwd } : {}),
    ...(branch !== undefined ? { branch } : {}),
    ...(baseRef !== undefined ? { baseRef } : {}),
    ...(origin !== undefined ? { origin } : {}),
    ...(proposalId !== undefined ? { proposalId } : {}),
    ...(raw.notifyMainOnComplete !== undefined
      ? { notifyMainOnComplete: raw.notifyMainOnComplete }
      : {}),
    status: raw.status as ProjectThreadStatus,
    pinned: raw.pinned,
    createdAt,
    updatedAt,
    ...(archivedAt !== undefined ? { archivedAt } : {}),
    ...(worktreeCleanedAt !== undefined ? { worktreeCleanedAt } : {}),
  }
}

export function validateThreadsList(
  raw: unknown,
  filePath: string,
): ProjectThreadRef[] {
  if (!Array.isArray(raw)) {
    throw new Error(`Invalid threads list in ${filePath}: expected an array.`)
  }
  return raw.map((item, idx) => validateThreadRef(item, idx, filePath))
}

function validateRoutineTrigger(
  raw: unknown,
  label: string,
  filePath: string,
): ProjectRoutineTrigger {
  if (!isRecord(raw) || typeof raw.kind !== 'string') {
    throw new Error(`Invalid ${label} in ${filePath}: expected trigger object.`)
  }
  if (raw.kind === 'cron') {
    const expression = assertNonEmptyString(
      raw.expression,
      `${label}.expression`,
      filePath,
    )
    const timezone =
      raw.timezone === undefined
        ? undefined
        : assertNonEmptyString(raw.timezone, `${label}.timezone`, filePath)
    return {
      kind: 'cron',
      expression,
      ...(timezone !== undefined ? { timezone } : {}),
    }
  }
  if (raw.kind === 'webhook') {
    const event = assertNonEmptyString(raw.event, `${label}.event`, filePath)
    const repo =
      raw.repo === undefined
        ? undefined
        : assertNonEmptyString(raw.repo, `${label}.repo`, filePath)
    const filter =
      raw.filter === undefined
        ? undefined
        : assertNonEmptyString(raw.filter, `${label}.filter`, filePath)
    return {
      kind: 'webhook',
      event,
      ...(repo !== undefined ? { repo } : {}),
      ...(filter !== undefined ? { filter } : {}),
    }
  }
  throw new Error(
    `Invalid ${label}.kind in ${filePath}: expected "cron" or "webhook".`,
  )
}

export function validateRoutine(
  raw: unknown,
  index: number,
  filePath: string,
): ProjectRoutine {
  const prefix = `routines[${index}]`
  if (!isRecord(raw)) {
    throw new Error(`Invalid ${prefix} in ${filePath}: expected an object.`)
  }
  const id = assertNonEmptyString(raw.id, `${prefix}.id`, filePath)
  const name = assertNonEmptyString(raw.name, `${prefix}.name`, filePath)
  const prompt = assertNonEmptyString(raw.prompt, `${prefix}.prompt`, filePath)
  if (typeof raw.enabled !== 'boolean') {
    throw new Error(
      `Invalid ${prefix}.enabled in ${filePath}: expected boolean.`,
    )
  }
  const trigger = validateRoutineTrigger(
    raw.trigger,
    `${prefix}.trigger`,
    filePath,
  )
  const engine =
    raw.engine === undefined
      ? undefined
      : validateEngineTarget(raw.engine, `${prefix}.engine`, filePath)
  let target: ProjectRoutineTarget | undefined
  if (raw.target !== undefined) {
    if (
      typeof raw.target !== 'string' ||
      !VALID_ROUTINE_TARGETS.has(raw.target as ProjectRoutineTarget)
    ) {
      throw new Error(`Invalid ${prefix}.target in ${filePath}.`)
    }
    target = raw.target as ProjectRoutineTarget
  }
  if (raw.notifyMain !== undefined && typeof raw.notifyMain !== 'boolean') {
    throw new Error(
      `Invalid ${prefix}.notifyMain in ${filePath}: expected boolean.`,
    )
  }
  const lastRunAt =
    raw.lastRunAt === undefined
      ? undefined
      : assertFiniteTimestamp(raw.lastRunAt, `${prefix}.lastRunAt`, filePath)
  let lastRunStatus: ProjectRoutine['lastRunStatus']
  if (raw.lastRunStatus !== undefined) {
    if (
      raw.lastRunStatus !== 'ok' &&
      raw.lastRunStatus !== 'no_output' &&
      raw.lastRunStatus !== 'error'
    ) {
      throw new Error(`Invalid ${prefix}.lastRunStatus in ${filePath}.`)
    }
    lastRunStatus = raw.lastRunStatus
  }
  if (
    raw.lastRunSummary !== undefined &&
    typeof raw.lastRunSummary !== 'string'
  ) {
    throw new Error(
      `Invalid ${prefix}.lastRunSummary in ${filePath}: expected string.`,
    )
  }
  const createdAt = assertFiniteTimestamp(
    raw.createdAt,
    `${prefix}.createdAt`,
    filePath,
  )
  const updatedAt = assertFiniteTimestamp(
    raw.updatedAt,
    `${prefix}.updatedAt`,
    filePath,
  )
  return {
    id,
    name,
    prompt,
    enabled: raw.enabled,
    trigger,
    ...(engine !== undefined ? { engine } : {}),
    ...(target !== undefined ? { target } : {}),
    ...(raw.notifyMain !== undefined ? { notifyMain: raw.notifyMain } : {}),
    ...(lastRunAt !== undefined ? { lastRunAt } : {}),
    ...(lastRunStatus !== undefined ? { lastRunStatus } : {}),
    ...(raw.lastRunSummary !== undefined
      ? { lastRunSummary: raw.lastRunSummary }
      : {}),
    createdAt,
    updatedAt,
  }
}

export function validateRoutinesList(
  raw: unknown,
  filePath: string,
): ProjectRoutine[] {
  if (!Array.isArray(raw)) {
    throw new Error(`Invalid routines list in ${filePath}: expected an array.`)
  }
  return raw.map((item, idx) => validateRoutine(item, idx, filePath))
}

/**
 * Returns the canonical undirected P2P grant key `min(A,B):max(A,B)` and ordered slug pair.
 * Rejects invalid slugs and self-pairs loudly.
 */
export function canonicalP2PKey(
  slugA: string,
  slugB: string,
): { key: string; projects: readonly [string, string] } {
  const a = assertValidProjectSlug(slugA)
  const b = assertValidProjectSlug(slugB)
  if (a === b) {
    throw new Error(
      `Cannot create a project-to-project grant from "${a}" to itself.`,
    )
  }
  const projects: readonly [string, string] = a < b ? [a, b] : [b, a]
  return {
    key: `${projects[0]}:${projects[1]}`,
    projects,
  }
}

export function validateP2PGrantTable(
  raw: unknown,
  filePath: string,
): P2PGrantTable {
  if (!isRecord(raw)) {
    throw new Error(
      `Invalid P2P grant table in ${filePath}: expected an object.`,
    )
  }
  if (raw.schemaVersion !== 1) {
    throw new Error(
      `Unsupported P2P grant schemaVersion in ${filePath}: expected 1.`,
    )
  }
  const updatedAt = assertFiniteTimestamp(raw.updatedAt, 'updatedAt', filePath)
  if (!isRecord(raw.grants)) {
    throw new Error(`Invalid grants map in ${filePath}: expected an object.`)
  }
  const grants: Record<string, P2PGrant> = {}
  for (const [entryKey, value] of Object.entries(raw.grants)) {
    if (!isRecord(value)) {
      throw new Error(
        `Invalid P2P grant entry "${entryKey}" in ${filePath}: expected an object.`,
      )
    }
    if (
      !Array.isArray(value.projects) ||
      value.projects.length !== 2 ||
      typeof value.projects[0] !== 'string' ||
      typeof value.projects[1] !== 'string'
    ) {
      throw new Error(
        `Invalid projects tuple for P2P grant "${entryKey}" in ${filePath}.`,
      )
    }
    const canonical = canonicalP2PKey(value.projects[0], value.projects[1])
    if (entryKey !== canonical.key || value.key !== canonical.key) {
      throw new Error(
        `Non-canonical P2P grant key "${entryKey}" in ${filePath}; expected "${canonical.key}".`,
      )
    }
    if (value.grantedBy !== 'user') {
      throw new Error(
        `Invalid grantedBy for P2P grant "${entryKey}" in ${filePath}: expected "user".`,
      )
    }
    const grantedAt = assertFiniteTimestamp(
      value.grantedAt,
      `grants.${entryKey}.grantedAt`,
      filePath,
    )
    grants[canonical.key] = {
      key: canonical.key,
      projects: canonical.projects,
      grantedAt,
      grantedBy: 'user',
    }
  }
  return {
    schemaVersion: 1,
    updatedAt,
    grants,
  }
}
