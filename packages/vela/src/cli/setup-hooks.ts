import { randomBytes } from 'node:crypto'
import {
  chmodSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, relative, resolve, sep } from 'node:path'
import { createInterface } from 'node:readline'

const VELA_HOOK_MARKER = '# vela-herdr-hook'
const FAIL_OPEN_PREFIX =
  'test -n "$HC_TERMINAL_ID" && command -v hc >/dev/null 2>&1 || exit 0;'

export type HerdrHookTargetId = 'claude' | 'codex'
type HerdrHookTargetState = 'absent' | 'installed' | 'outdated' | 'invalid_json'
export type HerdrHookAction = 'install' | 'update' | 'remove'

export interface HookTargetPlan {
  readonly id: HerdrHookTargetId
  readonly label: string
  readonly path: string
  readonly existed: boolean
  readonly changed: boolean
  readonly beforeText: string
  readonly afterText: string
  readonly diff: string
}

export interface HerdrHookTargetStatus {
  readonly id: HerdrHookTargetId
  readonly label: string
  readonly path: string
  readonly state: HerdrHookTargetState
  readonly changed: boolean
  readonly diff: string
  readonly error?: string
}

export interface HerdrHookApplyResult {
  readonly ok: boolean
  readonly status: HerdrHookTargetStatus
  readonly error?: string
}

export interface HerdrHooksPathOptions {
  readonly homeDir?: string
  readonly claudeSettingsPath?: string
  readonly codexHooksPath?: string
}

interface HooksSetupOptions extends HerdrHooksPathOptions {
  readonly yes?: boolean
  readonly dryRun?: boolean
  readonly remove?: boolean
  readonly interactive: boolean
  readonly write?: (text: string) => void
  readonly confirm?: (prompt: string) => Promise<boolean>
}

interface TargetSpec {
  readonly id: HerdrHookTargetId
  readonly label: string
  readonly path: string
  readonly rootBoundary?: string
  readonly desiredEvents: Readonly<Record<string, string>>
  readonly defaultMode: number
}

function buildSessionStartHookCommand(engine: HerdrHookTargetId): string {
  return [
    `/bin/sh -c '${FAIL_OPEN_PREFIX}`,
    'input=$(cat 2>/dev/null || true);',
    'sid=$(printf "%s" "$input" | sed -n -e "s/.*\\"session_id\\"[[:space:]]*:[[:space:]]*\\"\\([A-Za-z0-9._-]*\\)\\".*/\\1/p" -e "s/.*\\"thread_id\\"[[:space:]]*:[[:space:]]*\\"\\([A-Za-z0-9._-]*\\)\\".*/\\1/p" | head -n 1);',
    `if [ -n "$sid" ]; then hc label "$HC_TERMINAL_ID" "vela.session=${engine}:id:$sid" "vela.phase=idle" >/dev/null 2>&1 || true;`,
    'else hc label "$HC_TERMINAL_ID" "vela.phase=idle" >/dev/null 2>&1 || true; fi;',
    `${VELA_HOOK_MARKER}'`,
  ].join(' ')
}

function buildPhaseHookCommand(phase: string): string {
  return `/bin/sh -c '${FAIL_OPEN_PREFIX} hc label "$HC_TERMINAL_ID" "vela.phase=${phase}" >/dev/null 2>&1 || true; ${VELA_HOOK_MARKER}'`
}

function resolveTargetSpecs(options: HerdrHooksPathOptions = {}): TargetSpec[] {
  const home = resolve(options.homeDir ?? homedir())
  const claudePath = resolve(
    options.claudeSettingsPath ?? join(home, '.claude', 'settings.json'),
  )
  const codexPath = resolve(
    options.codexHooksPath ?? join(home, '.codex', 'hooks.json'),
  )
  return [
    {
      id: 'claude',
      label: 'Claude Code',
      path: claudePath,
      rootBoundary: options.claudeSettingsPath ? undefined : home,
      desiredEvents: {
        SessionStart: buildSessionStartHookCommand('claude'),
        UserPromptSubmit: buildPhaseHookCommand('working'),
        PermissionRequest: buildPhaseHookCommand('blocked'),
        Stop: buildPhaseHookCommand('done'),
      },
      defaultMode: 0o600,
    },
    {
      id: 'codex',
      label: 'Codex CLI',
      path: codexPath,
      rootBoundary: options.codexHooksPath ? undefined : home,
      desiredEvents: {
        SessionStart: buildSessionStartHookCommand('codex'),
        Stop: buildPhaseHookCommand('done'),
      },
      defaultMode: 0o644,
    },
  ]
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isVelaHookGroup(group: unknown): boolean {
  if (!isPlainRecord(group) || !Array.isArray(group.hooks)) return false
  return group.hooks.some(
    (entry) =>
      isPlainRecord(entry) &&
      typeof entry.command === 'string' &&
      entry.command.includes(VELA_HOOK_MARKER),
  )
}

function makeCommandHookGroup(command: string): Record<string, unknown> {
  return {
    hooks: [
      {
        type: 'command',
        command,
        timeout: 5,
      },
    ],
  }
}

function assertPathNotSymlink(filePath: string, rootBoundary?: string): void {
  const parent = dirname(filePath)
  if (rootBoundary) {
    const resolvedRoot = resolve(rootBoundary)
    const rel = relative(resolvedRoot, parent)
    if (rel && rel !== '.' && !rel.startsWith('..')) {
      let cur = resolvedRoot
      for (const segment of rel.split(sep).filter(Boolean)) {
        cur = join(cur, segment)
        const info = lstatSync(cur, { throwIfNoEntry: false })
        if (!info) break
        if (info.isSymbolicLink() || !info.isDirectory()) {
          throw new Error(
            `${filePath}: parent directory is a symlink or non-directory`,
          )
        }
      }
    }
  } else {
    const parentInfo = lstatSync(parent, { throwIfNoEntry: false })
    if (parentInfo) {
      if (parentInfo.isSymbolicLink() || !parentInfo.isDirectory()) {
        throw new Error(
          `${filePath}: parent directory is a symlink or non-directory`,
        )
      }
    }
  }
  const fileInfo = lstatSync(filePath, { throwIfNoEntry: false })
  if (fileInfo) {
    if (fileInfo.isSymbolicLink() || !fileInfo.isFile()) {
      throw new Error(`${filePath}: target path is a symlink or non-file`)
    }
  }
}

function readExistingHookDoc(
  filePath: string,
  rootBoundary?: string,
): {
  existed: boolean
  beforeText: string
  parsed: unknown
  existingMode?: number
} {
  assertPathNotSymlink(filePath, rootBoundary)
  const fileInfo = lstatSync(filePath, { throwIfNoEntry: false })
  if (!fileInfo) {
    return { existed: false, beforeText: '', parsed: undefined }
  }
  const beforeText = readFileSync(filePath, 'utf8')
  if (beforeText.trim() === '') {
    return {
      existed: true,
      beforeText,
      parsed: undefined,
      existingMode: fileInfo.mode & 0o777,
    }
  }
  try {
    return {
      existed: true,
      beforeText,
      parsed: JSON.parse(beforeText),
      existingMode: fileInfo.mode & 0o777,
    }
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error)
    throw new Error(`${filePath} is not valid JSON: ${msg}`)
  }
}

function validateHooksDocShape(
  rawDoc: unknown,
  filePath: string,
): {
  root: Record<string, unknown>
  hooks: Record<string, unknown> | undefined
} {
  if (rawDoc !== undefined && !isPlainRecord(rawDoc)) {
    throw new Error(`${filePath}: expected a JSON object at top level`)
  }
  const root: Record<string, unknown> = rawDoc ? { ...rawDoc } : {}
  const rawHooks = root.hooks
  if (rawHooks !== undefined && !isPlainRecord(rawHooks)) {
    throw new Error(`${filePath}: expected "hooks" to be a JSON object`)
  }
  return { root, hooks: rawHooks }
}

function mergeHookEvents(
  rawDoc: unknown,
  filePath: string,
  desiredEvents: Readonly<Record<string, string>>,
): Record<string, unknown> {
  const { root, hooks } = validateHooksDocShape(rawDoc, filePath)
  const nextHooks: Record<string, unknown> = hooks ? { ...hooks } : {}
  for (const [eventName, command] of Object.entries(desiredEvents)) {
    const existingList = nextHooks[eventName]
    if (existingList !== undefined && !Array.isArray(existingList)) {
      throw new Error(
        `${filePath}: expected "hooks.${eventName}" to be an array`,
      )
    }
    const preserved = (existingList ?? []).filter(
      (entry) => !isVelaHookGroup(entry),
    )
    nextHooks[eventName] = [...preserved, makeCommandHookGroup(command)]
  }
  // Remove any stale Vela hook groups left on obsolete event names.
  for (const [eventName, existingList] of Object.entries(nextHooks)) {
    if (eventName in desiredEvents) continue
    if (!Array.isArray(existingList)) continue
    const preserved = existingList.filter((entry) => !isVelaHookGroup(entry))
    if (preserved.length !== existingList.length) {
      if (preserved.length === 0) delete nextHooks[eventName]
      else nextHooks[eventName] = preserved
    }
  }
  root.hooks = nextHooks
  return root
}

function stripVelaHookEvents(
  rawDoc: unknown,
  filePath: string,
): { doc: Record<string, unknown>; removedAny: boolean } {
  const { root, hooks } = validateHooksDocShape(rawDoc, filePath)
  if (!hooks) return { doc: root, removedAny: false }
  const nextHooks: Record<string, unknown> = { ...hooks }
  let removedAny = false
  for (const [eventName, existingList] of Object.entries(nextHooks)) {
    if (!Array.isArray(existingList)) continue
    const preserved = existingList.filter((entry) => !isVelaHookGroup(entry))
    if (preserved.length !== existingList.length) {
      removedAny = true
      if (preserved.length === 0) delete nextHooks[eventName]
      else nextHooks[eventName] = preserved
    }
  }
  if (!removedAny) return { doc: root, removedAny: false }
  if (Object.keys(nextHooks).length === 0) {
    delete root.hooks
  } else {
    root.hooks = nextHooks
  }
  return { doc: root, removedAny: true }
}

function classifyInstalledHookState(
  rawDoc: unknown,
  filePath: string,
  desiredEvents: Readonly<Record<string, string>>,
): 'absent' | 'installed' | 'outdated' {
  const { hooks } = validateHooksDocShape(rawDoc, filePath)
  if (!hooks) return 'absent'

  let foundAnyVela = false
  let allMatch = true

  for (const [eventName, existingList] of Object.entries(hooks)) {
    if (eventName in desiredEvents) {
      if (existingList !== undefined && !Array.isArray(existingList)) {
        throw new Error(
          `${filePath}: expected "hooks.${eventName}" to be an array`,
        )
      }
      continue
    }
    if (!Array.isArray(existingList)) continue
    if (existingList.some((entry) => isVelaHookGroup(entry))) {
      foundAnyVela = true
      allMatch = false
    }
  }

  for (const [eventName, expectedCommand] of Object.entries(desiredEvents)) {
    const list = hooks[eventName]
    if (!Array.isArray(list)) {
      allMatch = false
      continue
    }
    const velaGroups = list.filter((entry) => isVelaHookGroup(entry))
    if (velaGroups.length > 0) foundAnyVela = true
    if (velaGroups.length !== 1) {
      allMatch = false
      continue
    }
    const group = velaGroups[0] as { hooks?: unknown[] }
    if (!Array.isArray(group.hooks) || group.hooks.length !== 1) {
      allMatch = false
      continue
    }
    const hook = group.hooks[0]
    if (
      !isPlainRecord(hook) ||
      hook.type !== 'command' ||
      hook.command !== expectedCommand ||
      hook.timeout !== 5
    ) {
      allMatch = false
    }
  }

  if (!foundAnyVela) return 'absent'
  return allMatch ? 'installed' : 'outdated'
}

function buildLineDiff(
  beforeText: string,
  afterText: string,
  filePath: string,
): string {
  const a = beforeText === '' ? [] : beforeText.replace(/\n$/, '').split('\n')
  const b = afterText === '' ? [] : afterText.replace(/\n$/, '').split('\n')
  const m = a.length
  const n = b.length

  // Myers/DP LCS over config lines (settings files are small JSON documents).
  const dp: number[][] = Array.from({ length: m + 1 }, () =>
    new Array<number>(n + 1).fill(0),
  )
  for (let i = m - 1; i >= 0; i--) {
    for (let j = n - 1; j >= 0; j--) {
      dp[i]![j] =
        a[i] === b[j]
          ? dp[i + 1]![j + 1]! + 1
          : Math.max(dp[i + 1]![j]!, dp[i]![j + 1]!)
    }
  }

  const lines: string[] = [`--- a/${filePath}`, `+++ b/${filePath}`]
  let i = 0
  let j = 0
  while (i < m && j < n) {
    if (a[i] === b[j]) {
      lines.push(` ${a[i]}`)
      i++
      j++
    } else if (dp[i + 1]![j]! >= dp[i]![j + 1]!) {
      lines.push(`-${a[i]}`)
      i++
    } else {
      lines.push(`+${b[j]}`)
      j++
    }
  }
  while (i < m) lines.push(`-${a[i++]}`)
  while (j < n) lines.push(`+${b[j++]}`)
  return lines.join('\n')
}

function buildTargetPlan(
  spec: TargetSpec,
  existed: boolean,
  beforeText: string,
  afterText: string,
): HookTargetPlan {
  const changed = beforeText !== afterText
  return {
    id: spec.id,
    label: spec.label,
    path: spec.path,
    existed,
    changed,
    beforeText,
    afterText,
    diff: changed ? buildLineDiff(beforeText, afterText, spec.path) : '',
  }
}

function planHookTargetInstall(spec: TargetSpec): HookTargetPlan {
  const { existed, beforeText, parsed } = readExistingHookDoc(
    spec.path,
    spec.rootBoundary,
  )
  const merged = mergeHookEvents(parsed, spec.path, spec.desiredEvents)
  return buildTargetPlan(
    spec,
    existed,
    beforeText,
    `${JSON.stringify(merged, null, 2)}\n`,
  )
}

function planHookTargetRemove(spec: TargetSpec): HookTargetPlan {
  const { existed, beforeText, parsed } = readExistingHookDoc(
    spec.path,
    spec.rootBoundary,
  )
  if (!existed || parsed === undefined) {
    return buildTargetPlan(spec, existed, beforeText, beforeText)
  }
  const { doc, removedAny } = stripVelaHookEvents(parsed, spec.path)
  return buildTargetPlan(
    spec,
    existed,
    beforeText,
    removedAny ? `${JSON.stringify(doc, null, 2)}\n` : beforeText,
  )
}

export function planHerdrHooksSetup(
  options: HerdrHooksPathOptions = {},
): HookTargetPlan[] {
  return resolveTargetSpecs(options).map(planHookTargetInstall)
}

export function planHerdrHooksRemoval(
  options: HerdrHooksPathOptions = {},
): HookTargetPlan[] {
  return resolveTargetSpecs(options).map(planHookTargetRemove)
}

function inspectTargetSpec(spec: TargetSpec): HerdrHookTargetStatus {
  try {
    const { beforeText, parsed } = readExistingHookDoc(
      spec.path,
      spec.rootBoundary,
    )
    const state = classifyInstalledHookState(
      parsed,
      spec.path,
      spec.desiredEvents,
    )
    if (state === 'installed') {
      return {
        id: spec.id,
        label: spec.label,
        path: spec.path,
        state: 'installed',
        changed: false,
        diff: '',
      }
    }
    const merged = mergeHookEvents(parsed, spec.path, spec.desiredEvents)
    const afterText = `${JSON.stringify(merged, null, 2)}\n`
    const changed = beforeText !== afterText
    return {
      id: spec.id,
      label: spec.label,
      path: spec.path,
      state,
      changed,
      diff: changed ? buildLineDiff(beforeText, afterText, spec.path) : '',
    }
  } catch (error) {
    return {
      id: spec.id,
      label: spec.label,
      path: spec.path,
      state: 'invalid_json',
      changed: false,
      diff: '',
      error: error instanceof Error ? error.message : String(error),
    }
  }
}

/**
 * Pure read-only status inspection of external Claude Code and Codex CLI
 * Herdr telemetry hooks (`# vela-herdr-hook`). Never throws on invalid JSON.
 */
export function inspectHerdrHooks(
  options: HerdrHooksPathOptions = {},
): HerdrHookTargetStatus[] {
  return resolveTargetSpecs(options).map(inspectTargetSpec)
}

function writeAtomic(
  filePath: string,
  content: string,
  mode: number,
  rootBoundary?: string,
): void {
  assertPathNotSymlink(filePath, rootBoundary)
  const dir = dirname(filePath)
  mkdirSync(dir, { recursive: true })
  assertPathNotSymlink(filePath, rootBoundary)
  const tmpPath = join(
    dir,
    `.hooks.${process.pid}.${randomBytes(6).toString('hex')}.tmp`,
  )
  writeFileSync(tmpPath, content, { encoding: 'utf8', mode, flag: 'wx' })
  try {
    chmodSync(tmpPath, mode)
    renameSync(tmpPath, filePath)
  } catch (error) {
    try {
      unlinkSync(tmpPath)
    } catch {
      // Ignore temp cleanup failure.
    }
    throw error
  }
}

const VALID_HOOK_ACTIONS = new Set<HerdrHookAction>([
  'install',
  'update',
  'remove',
])

/**
 * Applies `install`, `update`, or `remove` to a single external hook target
 * (`claude` or `codex`) atomically while preserving all non-Vela entries and
 * existing file permissions.
 */
export function applyHerdrHookTarget(
  targetId: HerdrHookTargetId,
  action: HerdrHookAction,
  options: HerdrHooksPathOptions = {},
): HerdrHookApplyResult {
  const spec = resolveTargetSpecs(options).find((item) => item.id === targetId)
  if (!spec) {
    throw new TypeError(`Unknown Herdr hook target: ${String(targetId)}`)
  }
  if (!VALID_HOOK_ACTIONS.has(action)) {
    throw new TypeError(`Unknown Herdr hook action: ${String(action)}`)
  }
  try {
    const existing = readExistingHookDoc(spec.path, spec.rootBoundary)
    const mode = existing.existingMode ?? spec.defaultMode
    let afterText = existing.beforeText
    if (action === 'remove') {
      if (existing.existed && existing.parsed !== undefined) {
        const { doc, removedAny } = stripVelaHookEvents(
          existing.parsed,
          spec.path,
        )
        if (removedAny) afterText = `${JSON.stringify(doc, null, 2)}\n`
      }
    } else {
      const merged = mergeHookEvents(
        existing.parsed,
        spec.path,
        spec.desiredEvents,
      )
      afterText = `${JSON.stringify(merged, null, 2)}\n`
    }
    if (afterText !== existing.beforeText) {
      writeAtomic(spec.path, afterText, mode, spec.rootBoundary)
    }
    return { ok: true, status: inspectTargetSpec(spec) }
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error)
    return {
      ok: false,
      status: inspectTargetSpec(spec),
      error: msg,
    }
  }
}

async function promptConfirm(prompt: string): Promise<boolean> {
  const rl = createInterface({ input: process.stdin, output: process.stdout })
  try {
    const answer = await new Promise<string>((resolvePromise) => {
      rl.question(prompt, (value) => resolvePromise(value.trim().toLowerCase()))
    })
    return answer === 'y' || answer === 'yes'
  } finally {
    rl.close()
  }
}

/**
 * Opt-in `vela setup hooks` installer/remover (Decision 3A): computes exact
 * JSON diffs, prints them before asking confirmation, and installs or removes
 * fail-open `hc label` telemetry hooks for externally started Claude Code and
 * Codex CLI terminals.
 */
export async function hooksSetup(
  options: HooksSetupOptions,
): Promise<0 | 1 | 2> {
  const write = options.write ?? ((text: string) => process.stdout.write(text))
  const specs = resolveTargetSpecs(options)
  const isRemove = options.remove === true
  let plans: HookTargetPlan[]
  try {
    plans = isRemove
      ? planHerdrHooksRemoval(options)
      : planHerdrHooksSetup(options)
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error)
    write(`[setup hooks] ${msg}\n`)
    return 1
  }

  const pending = plans.filter((plan) => plan.changed)
  if (pending.length === 0) {
    write(
      isRemove
        ? 'No Vela Herdr telemetry hooks are installed.\n'
        : 'Herdr telemetry hooks are already up to date.\n',
    )
    return 0
  }

  write(
    isRemove
      ? 'Proposed Herdr telemetry hook removals (preserves all non-Vela hooks):\n\n'
      : 'Proposed Herdr telemetry hook changes (fail-open outside hc terminals):\n\n',
  )
  for (const plan of pending) {
    write(`[${plan.label}] ${plan.path}\n${plan.diff}\n\n`)
  }

  if (options.dryRun) {
    write('Dry run: no files modified.\n')
    return 0
  }

  if (!options.yes) {
    if (!options.interactive) {
      write(
        isRemove
          ? 'Confirmation required: rerun `vela setup hooks --remove` in an interactive terminal or pass `--yes` to apply these changes.\n'
          : 'Confirmation required: rerun `vela setup hooks` in an interactive terminal or pass `--yes` to apply these changes.\n',
      )
      return 2
    }
    const confirmFn = options.confirm ?? promptConfirm
    const confirmed = await confirmFn(
      isRemove
        ? 'Remove these Herdr telemetry hooks? [y/N] '
        : 'Install these Herdr telemetry hooks? [y/N] ',
    )
    if (!confirmed) {
      write('Cancelled: no files modified.\n')
      return 0
    }
  }

  try {
    for (const plan of pending) {
      const spec = specs.find((item) => item.id === plan.id)!
      const existingInfo = lstatSync(plan.path, { throwIfNoEntry: false })
      const existingMode = existingInfo
        ? existingInfo.mode & 0o777
        : spec.defaultMode
      writeAtomic(plan.path, plan.afterText, existingMode, spec.rootBoundary)
      write(`Updated ${plan.path}\n`)
    }
    return 0
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error)
    write(`[setup hooks] Failed to write hooks: ${msg}\n`)
    return 1
  }
}
