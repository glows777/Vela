/**
 * Pure, Electron-free, zero-dependency pre-execution safety guard rule evaluator.
 *
 * Enforces strictly two universal, high-signal, zero-false-positive rules:
 * 1. `host-process-protection`: blocks signaling `$PPID` / `${PPID...}`,
 *    piping `$PPID` / `ps ... ppid` into `kill`, or terminating `herdr-core`
 *    holder processes via `pkill`, `killall`, or piped `kill`.
 * 2. `blanket-git-and-secrets`: blocks blanket git staging (`git add -A`,
 *    `git add --all`, `git add --all=true`, `git add .`, `git add ././`,
 *    `git commit -a`, `git commit -am`, `git commit --all=true`, respecting
 *    global `-C <dir>` flags) and staging `.env*` / `.envrc` secret files while
 *    allowing safe template files (`.env.example`, `.env.sample`,
 *    `.env.template`, `.env.schema`).
 */

import {
  type ParsedCommand,
  parseShellPipelines,
  unwrapShellCommand,
} from './safety-guard-shell-lexer.ts'

type SafetyGuardRuleId = 'host-process-protection' | 'blanket-git-and-secrets'

export type SafetyGuardDecision =
  | { readonly action: 'allow' }
  | {
      readonly action: 'block'
      readonly ruleId: SafetyGuardRuleId
      readonly reason: string
    }

export const SAFETY_GUARD_SAFE_ENV_TEMPLATES: readonly string[] = [
  '.env.example',
  '.env.sample',
  '.env.template',
  '.env.schema',
]

const words = (spec: string) => new Set(spec.split(' '))
const SAFE_ENV_TEMPLATE_SET = new Set(SAFETY_GUARD_SAFE_ENV_TEMPLATES)
const MAX_NESTED_SHELL_DEPTH = 4
const SHELL_BINARIES = words('sh bash zsh dash ksh ash')
const PPID_REF_RE =
  /(?:^|[^\\])\$(?:\{PPID(?:[^A-Za-z0-9_}][^}]*)?\}|PPID(?![A-Za-z0-9_]))/
const HERDR_CORE_PATTERN_RE = /\bherdr[-_.*[\]()?+]*core\b/i
const HERDR_EXACT_RE = /^herdr$/i
const PS_PPID_FIELD_RE = /(?:^|[,\s=])ppid(?:=|[,\s]|$)/i
const PROC_STAT_RE = /\/proc\/(?:\$\$|self)\/stat\b/
const DOT_ENV_RE = /^\.env(?:rc|[.*].*)?$/i
const GIT_ALL_FLAG_RE = /^--all(?:=(?:true|1|yes|on))?$/i

const GIT_GLOBAL_VALUE_FLAGS = words(
  '-C -c --git-dir --work-tree --namespace --super-prefix --config-env --exec-path',
)
const GIT_ADD_VALUE_FLAGS = words('--chmod --pathspec-from-file')
const GIT_COMMIT_VALUE_FLAGS = words(
  '-m -F -C -c -t --message --file --reuse-message --reedit-message --fixup --squash --template --cleanup --author --date --pathspec-from-file --trailer',
)
const GIT_COMMIT_SHORT_VALUE_CHARS = words('m F C c t')
const PKILL_VALUE_FLAGS = words('-u -U -G -P -g -s -t -F --signal')
const PID_LOOKUP_CMDS = words('pgrep pidof ps grep egrep rg awk gawk mawk')

function block(ruleId: SafetyGuardRuleId, reason: string): SafetyGuardDecision {
  return { action: 'block', ruleId, reason }
}

function segmentReferencesPpidExtraction(parsed: ParsedCommand): boolean {
  const joined = parsed.args.map((t) => t.value).join(' ')
  if (
    (parsed.cmd === 'ps' && PS_PPID_FIELD_RE.test(joined)) ||
    PROC_STAT_RE.test(joined)
  ) {
    return true
  }
  return parsed.args.some((t) => !t.singleQuotedOnly && PPID_REF_RE.test(t.raw))
}

function segmentTargetsHerdrCorePid(parsed: ParsedCommand): boolean {
  return (
    PID_LOOKUP_CMDS.has(parsed.cmd) &&
    HERDR_CORE_PATTERN_RE.test(parsed.args.map((t) => t.value).join(' '))
  )
}

function checkHostProcessProtection(
  parsed: ParsedCommand,
  priorPipelineSegments: ParsedCommand[],
): SafetyGuardDecision | null {
  if (parsed.cmd === 'kill') {
    for (const arg of parsed.args) {
      if (!arg.singleQuotedOnly && PPID_REF_RE.test(arg.raw)) {
        return block(
          'host-process-protection',
          'Refusing to signal parent process ($PPID), which can terminate the host agent or terminal session.',
        )
      }
      for (const sub of arg.substitutions) {
        const subParsed = parseShellPipelines(sub).pipelines.flatMap((p) =>
          p
            .map((seg) => unwrapShellCommand(seg.tokens))
            .filter((x): x is ParsedCommand => x !== null),
        )
        if (subParsed.some(segmentReferencesPpidExtraction)) {
          return block(
            'host-process-protection',
            'Refusing to kill parent PID extracted via process inspection.',
          )
        }
        if (subParsed.some(segmentTargetsHerdrCorePid)) {
          return block(
            'host-process-protection',
            'Refusing to terminate herdr-core holder processes.',
          )
        }
      }
    }
    if (priorPipelineSegments.some(segmentReferencesPpidExtraction)) {
      return block(
        'host-process-protection',
        'Refusing to pipe parent PID (ppid) lookup into kill.',
      )
    }
    if (priorPipelineSegments.some(segmentTargetsHerdrCorePid)) {
      return block(
        'host-process-protection',
        'Refusing to pipe herdr-core process lookup into kill.',
      )
    }
  }

  if (parsed.cmd === 'pkill' || parsed.cmd === 'killall') {
    let afterDoubleDash = false
    for (let i = 0; i < parsed.args.length; i++) {
      const val = parsed.args[i]!.value
      if (!afterDoubleDash && val === '--') {
        afterDoubleDash = true
        continue
      }
      if (!afterDoubleDash && val.startsWith('-')) {
        if (PKILL_VALUE_FLAGS.has(val)) i++
        continue
      }
      if (HERDR_CORE_PATTERN_RE.test(val) || HERDR_EXACT_RE.test(val)) {
        return block(
          'host-process-protection',
          `Refusing to run ${parsed.cmd} targeting herdr-core holder processes.`,
        )
      }
    }
  }
  return null
}

function isBlanketGitAddPathspec(rawPath: string): boolean {
  const trimmed = rawPath.trim().replaceAll('\\', '/')
  if (trimmed === ':/' || trimmed === '*' || trimmed === ':') return true
  let norm = trimmed
  while (norm.startsWith('./')) norm = norm.slice(2)
  norm = norm.replace(/\/+$/, '')
  return norm === '' || norm === '.' || norm === '*'
}

function isBlockedDotEnvPathspec(rawPath: string): string | null {
  const normalized = rawPath.trim().replaceAll('\\', '/').replace(/\/+$/, '')
  if (!normalized) return null
  const slashIdx = normalized.lastIndexOf('/')
  const base = slashIdx >= 0 ? normalized.slice(slashIdx + 1) : normalized
  if (!DOT_ENV_RE.test(base)) return null
  return SAFE_ENV_TEMPLATE_SET.has(base.toLowerCase()) ? null : base
}

function checkBlanketGitAndSecrets(
  parsed: ParsedCommand,
): SafetyGuardDecision | null {
  if (parsed.cmd !== 'git') return null
  const args = parsed.args
  let i = 0
  while (i < args.length) {
    const val = args[i]!.value
    if (val === '--') {
      i++
      break
    }
    if (GIT_GLOBAL_VALUE_FLAGS.has(val)) {
      i += 2
      continue
    }
    if (val.startsWith('-')) {
      i++
      continue
    }
    break
  }
  if (i >= args.length) return null
  const subcommand = args[i]!.value
  const subArgs = args.slice(i + 1)

  if (subcommand === 'add' || subcommand === 'stage') {
    let afterDoubleDash = false
    for (let j = 0; j < subArgs.length; j++) {
      const val = subArgs[j]!.value
      if (!afterDoubleDash && val === '--') {
        afterDoubleDash = true
        continue
      }
      if (!afterDoubleDash && val.startsWith('-')) {
        if (
          GIT_ALL_FLAG_RE.test(val) ||
          val === '--no-ignore-removal' ||
          (!val.startsWith('--') && val.slice(1).includes('A'))
        ) {
          return block(
            'blanket-git-and-secrets',
            `Blanket git staging ("git ${subcommand} ${val}") is blocked; stage specific file paths instead.`,
          )
        }
        if (GIT_ADD_VALUE_FLAGS.has(val)) j++
        continue
      }
      if (isBlanketGitAddPathspec(val)) {
        return block(
          'blanket-git-and-secrets',
          `Blanket git staging ("git ${subcommand} ${val}") is blocked; stage specific file paths instead.`,
        )
      }
      const blockedEnv = isBlockedDotEnvPathspec(val)
      if (blockedEnv) {
        return block(
          'blanket-git-and-secrets',
          `Staging secret file "${blockedEnv}" via git ${subcommand} is blocked (only template files like .env.example/.env.sample/.env.template/.env.schema are allowed).`,
        )
      }
    }
    return null
  }

  if (subcommand === 'commit') {
    let afterDoubleDash = false
    for (let j = 0; j < subArgs.length; j++) {
      const val = subArgs[j]!.value
      if (!afterDoubleDash && val === '--') {
        afterDoubleDash = true
        continue
      }
      if (afterDoubleDash || !val.startsWith('-')) continue
      if (GIT_ALL_FLAG_RE.test(val)) {
        return block(
          'blanket-git-and-secrets',
          `Blanket staging commit ("git commit ${val}") is blocked; stage specific files first.`,
        )
      }
      if (GIT_COMMIT_VALUE_FLAGS.has(val)) {
        j++
        continue
      }
      if (!val.startsWith('--')) {
        const flags = val.slice(1)
        for (let k = 0; k < flags.length; k++) {
          const f = flags[k]!
          if (f === 'a') {
            return block(
              'blanket-git-and-secrets',
              `Blanket staging commit ("git commit ${val}") is blocked; stage specific files first.`,
            )
          }
          if (GIT_COMMIT_SHORT_VALUE_CHARS.has(f)) {
            if (k === flags.length - 1) j++
            break
          }
        }
      }
    }
  }
  return null
}

function extractInlineShellScript(parsed: ParsedCommand): string | null {
  if (!SHELL_BINARIES.has(parsed.cmd)) return null
  let foundC = false
  for (let i = 0; i < parsed.args.length; i++) {
    const val = parsed.args[i]!.value
    if (val === '--') return foundC ? (parsed.args[i + 1]?.value ?? null) : null
    if (!val.startsWith('-') && !val.startsWith('+')) {
      return foundC ? val : null
    }
    if (
      val === '-o' ||
      val === '+o' ||
      val === '--rcfile' ||
      val === '--init-file'
    ) {
      i++
      continue
    }
    if (val.startsWith('--')) continue
    const flags = val.slice(1)
    for (let k = 0; k < flags.length; k++) {
      const f = flags[k]!
      if (val.startsWith('-') && f === 'c') foundC = true
      if (f === 'o') {
        if (k === flags.length - 1) i++
        break
      }
    }
  }
  return null
}

function evaluateCommandAtDepth(
  command: string,
  depth: number,
): SafetyGuardDecision {
  if (!command?.trim() || depth > MAX_NESTED_SHELL_DEPTH) {
    return { action: 'allow' }
  }
  const { pipelines, substitutions } = parseShellPipelines(command)

  for (const pipeline of pipelines) {
    const priorParsed: ParsedCommand[] = []
    for (const seg of pipeline) {
      const parsed = unwrapShellCommand(seg.tokens)
      if (!parsed) continue
      const hostDecision = checkHostProcessProtection(parsed, priorParsed)
      if (hostDecision) return hostDecision
      const gitDecision = checkBlanketGitAndSecrets(parsed)
      if (gitDecision) return gitDecision
      const nestedShell = extractInlineShellScript(parsed)
      if (nestedShell) {
        const nestedDecision = evaluateCommandAtDepth(nestedShell, depth + 1)
        if (nestedDecision.action === 'block') return nestedDecision
      }
      priorParsed.push(parsed)
    }
  }

  for (const sub of substitutions) {
    const subDecision = evaluateCommandAtDepth(sub, depth + 1)
    if (subDecision.action === 'block') return subDecision
  }
  return { action: 'allow' }
}

/**
 * Deterministically evaluates a shell command string against Vela's two
 * universal pre-execution safety guard rules.
 */
export function evaluateSafetyGuardCommand(
  command: string,
): SafetyGuardDecision {
  return evaluateCommandAtDepth(command, 0)
}
