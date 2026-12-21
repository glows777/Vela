import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { createInterface } from 'node:readline'

const VELA_HOOK_MARKER = '# vela-herdr-hook'
const FAIL_OPEN_PREFIX =
  'test -n "$HC_TERMINAL_ID" && command -v hc >/dev/null 2>&1 || exit 0;'

interface HookTargetPlan {
  readonly label: string
  readonly path: string
  readonly existed: boolean
  readonly changed: boolean
  readonly beforeText: string
  readonly afterText: string
  readonly diff: string
}

interface HooksSetupOptions {
  readonly homeDir?: string
  readonly claudeSettingsPath?: string
  readonly codexHooksPath?: string
  readonly yes?: boolean
  readonly dryRun?: boolean
  readonly interactive: boolean
  readonly write?: (text: string) => void
  readonly confirm?: (prompt: string) => Promise<boolean>
}

function buildSessionStartHookCommand(engine: 'claude' | 'codex'): string {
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

function mergeHookEvents(
  rawDoc: unknown,
  filePath: string,
  desiredEvents: Readonly<Record<string, string>>,
): Record<string, unknown> {
  if (rawDoc !== undefined && !isPlainRecord(rawDoc)) {
    throw new Error(`${filePath}: expected a JSON object at top level`)
  }
  const root: Record<string, unknown> = rawDoc ? { ...rawDoc } : {}
  const rawHooks = root.hooks
  if (rawHooks !== undefined && !isPlainRecord(rawHooks)) {
    throw new Error(`${filePath}: expected "hooks" to be a JSON object`)
  }
  const nextHooks: Record<string, unknown> = rawHooks ? { ...rawHooks } : {}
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
  root.hooks = nextHooks
  return root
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

function planHookTarget(
  label: string,
  filePath: string,
  desiredEvents: Readonly<Record<string, string>>,
): HookTargetPlan {
  const absPath = resolve(filePath)
  const existed = existsSync(absPath)
  const beforeText = existed ? readFileSync(absPath, 'utf8') : ''
  let parsed: unknown
  if (existed && beforeText.trim() !== '') {
    try {
      parsed = JSON.parse(beforeText)
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error)
      throw new Error(`${absPath} is not valid JSON: ${msg}`)
    }
  }
  const merged = mergeHookEvents(parsed, absPath, desiredEvents)
  const afterText = `${JSON.stringify(merged, null, 2)}\n`
  const changed = beforeText !== afterText
  return {
    label,
    path: absPath,
    existed,
    changed,
    beforeText,
    afterText,
    diff: changed ? buildLineDiff(beforeText, afterText, absPath) : '',
  }
}

export function planHerdrHooksSetup(options: {
  homeDir?: string
  claudeSettingsPath?: string
  codexHooksPath?: string
}): HookTargetPlan[] {
  const home = resolve(options.homeDir ?? homedir())
  const claudePath =
    options.claudeSettingsPath ?? join(home, '.claude', 'settings.json')
  const codexPath = options.codexHooksPath ?? join(home, '.codex', 'hooks.json')
  return [
    planHookTarget('Claude Code', claudePath, {
      SessionStart: buildSessionStartHookCommand('claude'),
      UserPromptSubmit: buildPhaseHookCommand('working'),
      PermissionRequest: buildPhaseHookCommand('blocked'),
      Stop: buildPhaseHookCommand('done'),
    }),
    planHookTarget('Codex CLI', codexPath, {
      SessionStart: buildSessionStartHookCommand('codex'),
      Stop: buildPhaseHookCommand('done'),
    }),
  ]
}

function writeAtomic(filePath: string, content: string): void {
  const dir = dirname(filePath)
  mkdirSync(dir, { recursive: true })
  const tmpPath = join(dir, `.hooks.${process.pid}.${Date.now()}.tmp`)
  writeFileSync(tmpPath, content, { encoding: 'utf8', mode: 0o644 })
  try {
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
 * Opt-in `vela setup hooks` installer (Decision 3A): computes exact JSON diffs,
 * prints them before asking confirmation, and installs fail-open `hc label`
 * telemetry hooks for externally started Claude Code and Codex CLI terminals.
 */
export async function hooksSetup(
  options: HooksSetupOptions,
): Promise<0 | 1 | 2> {
  const write = options.write ?? ((text: string) => process.stdout.write(text))
  let plans: HookTargetPlan[]
  try {
    plans = planHerdrHooksSetup(options)
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error)
    write(`[setup hooks] ${msg}\n`)
    return 1
  }

  const pending = plans.filter((plan) => plan.changed)
  if (pending.length === 0) {
    write('Herdr telemetry hooks are already up to date.\n')
    return 0
  }

  write(
    'Proposed Herdr telemetry hook changes (fail-open outside hc terminals):\n\n',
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
        'Confirmation required: rerun `vela setup hooks` in an interactive terminal or pass `--yes` to apply these changes.\n',
      )
      return 2
    }
    const confirmFn = options.confirm ?? promptConfirm
    const confirmed = await confirmFn(
      'Install these Herdr telemetry hooks? [y/N] ',
    )
    if (!confirmed) {
      write('Cancelled: no files modified.\n')
      return 0
    }
  }

  try {
    for (const plan of pending) {
      writeAtomic(plan.path, plan.afterText)
      write(`Updated ${plan.path}\n`)
    }
    return 0
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error)
    write(`[setup hooks] Failed to write hooks: ${msg}\n`)
    return 1
  }
}
