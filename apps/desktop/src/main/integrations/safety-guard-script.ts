/**
 * Self-contained, zero-dependency managed guard script generators and custom
 * `.vela/guards/` discovery for Vela Desktop's 5-engine safety guard system.
 */

import { readdirSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { isStrictlyInside } from '../herdr/safe-fs.ts'
import {
  hasUnsafeParentChain,
  lstatSafe,
  realpathOrNull,
} from './intelligent-ui-skill-fs.ts'
import { SAFETY_GUARD_SAFE_ENV_TEMPLATES } from './safety-guard-rules.ts'

export const SAFETY_GUARD_VERSION = '1.0.0'
export const SAFETY_GUARD_SENTINEL = 'vela-safety-guard'
export const SAFETY_GUARD_MJS_FILENAME = 'vela-safety-guard.mjs'
export const SAFETY_GUARD_SH_FILENAME = 'vela-safety-guard.sh'
export const SAFETY_GUARD_TS_FILENAME = 'vela-safety-guard.ts'
export const SAFETY_GUARD_MJS_HEADER = `// managed-by: ${SAFETY_GUARD_SENTINEL}`
export const SAFETY_GUARD_SH_HEADER = `# managed-by: ${SAFETY_GUARD_SENTINEL}`
export const SAFETY_GUARD_TS_HEADER = `// managed-by: ${SAFETY_GUARD_SENTINEL}`
const SAFETY_GUARD_CUSTOM_TIMEOUT_MS = 3_000

const CUSTOM_GUARD_EXT_RE = /\.(?:mjs|js|sh)$/i
const MANAGED_GUARD_PREFIX = `${SAFETY_GUARD_SENTINEL}.`

function collectCustomGuardsInDir(
  guardsDir: string,
  rootBoundary: string,
  seenDirs: Set<string>,
): string[] {
  if (hasUnsafeParentChain(guardsDir, rootBoundary)) return []
  const dirStat = lstatSafe(guardsDir)
  if (
    !dirStat.ok ||
    !dirStat.stat ||
    dirStat.stat.isSymbolicLink() ||
    !dirStat.stat.isDirectory()
  ) {
    return []
  }
  const realDir = realpathOrNull(guardsDir)
  if (!realDir || seenDirs.has(realDir)) return []
  seenDirs.add(realDir)

  let entries: string[]
  try {
    entries = readdirSync(guardsDir).sort((a, b) => a.localeCompare(b))
  } catch {
    return []
  }

  const found: string[] = []
  for (const name of entries) {
    if (
      name.startsWith('.') ||
      name.startsWith(MANAGED_GUARD_PREFIX) ||
      !CUSTOM_GUARD_EXT_RE.test(name)
    ) {
      continue
    }
    const candidate = join(guardsDir, name)
    const fileStat = lstatSafe(candidate)
    if (
      !fileStat.ok ||
      !fileStat.stat ||
      fileStat.stat.isSymbolicLink() ||
      !fileStat.stat.isFile()
    ) {
      continue
    }
    const realFile = realpathOrNull(candidate)
    if (!realFile || !isStrictlyInside(realDir, realFile)) continue
    found.push(candidate)
  }
  return found
}

function findGitBoundaryRoot(startDir: string): string | null {
  let cur = resolve(startDir)
  for (let depth = 0; depth < 64; depth++) {
    const gitMarker = lstatSafe(join(cur, '.git'))
    if (gitMarker.ok && gitMarker.stat) return cur
    const parent = dirname(cur)
    if (parent === cur) break
    cur = parent
  }
  return null
}

/**
 * Pure read-only discovery of user custom guard hooks in `<velaDir>/guards/`
 * and `<cwd>/.vela/guards/` (walking up to the nearest `.git` boundary).
 * Strictly symlink-safe and never accesses `~/.agents/`.
 */
export function discoverCustomGuards(options: {
  velaDir: string
  homeDir: string
  cwd?: string
}): string[] {
  const seenDirs = new Set<string>()
  const resolvedVela = resolve(options.velaDir)
  const resolvedHome = resolve(options.homeDir)
  const globalBoundary = isStrictlyInside(resolvedHome, resolvedVela)
    ? resolvedHome
    : dirname(resolvedVela)

  const discovered = [
    ...collectCustomGuardsInDir(
      join(resolvedVela, 'guards'),
      globalBoundary,
      seenDirs,
    ),
  ]

  if (options.cwd?.trim()) {
    const resolvedCwd = resolve(options.cwd.trim())
    const cwdStat = lstatSafe(resolvedCwd)
    if (cwdStat.ok && cwdStat.stat?.isDirectory()) {
      const repoRoot = findGitBoundaryRoot(resolvedCwd)
      const dirsToCheck: Array<{ dir: string; boundary: string }> = []
      if (repoRoot) {
        let cur = resolvedCwd
        for (let depth = 0; depth < 64; depth++) {
          dirsToCheck.push({ dir: join(cur, '.vela', 'guards'), boundary: cur })
          if (cur === repoRoot) break
          const parent = dirname(cur)
          if (parent === cur) break
          cur = parent
        }
        dirsToCheck.reverse()
      } else {
        dirsToCheck.push({
          dir: join(resolvedCwd, '.vela', 'guards'),
          boundary: resolvedCwd,
        })
      }
      for (const item of dirsToCheck) {
        discovered.push(
          ...collectCustomGuardsInDir(item.dir, item.boundary, seenDirs),
        )
      }
    }
  }
  return discovered
}

/** Generates the launchd-safe POSIX `/bin/sh` wrapper (`vela-safety-guard.sh`). */
export function buildSafetyGuardShSource(): string {
  return `#!/bin/sh
${SAFETY_GUARD_SH_HEADER}
# version: ${SAFETY_GUARD_VERSION}
set -eu

SCRIPT_DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
GUARD_JS="$SCRIPT_DIR/${SAFETY_GUARD_MJS_FILENAME}"

resolve_runtime() {
  if command -v bun >/dev/null 2>&1; then command -v bun; return 0; fi
  if command -v node >/dev/null 2>&1; then command -v node; return 0; fi
  home_dir="\${HOME:-}"
  for candidate in \\
    "$home_dir/.bun/bin/bun" \\
    /opt/homebrew/bin/bun /usr/local/bin/bun \\
    /opt/homebrew/bin/node /usr/local/bin/node /usr/bin/node \\
    "$home_dir/.volta/bin/node" "$home_dir/.asdf/shims/node" \\
    "$home_dir/.local/share/mise/shims/node" "$home_dir/.fnm/current/bin/node"
  do
    if [ -n "$candidate" ] && [ -x "$candidate" ] && [ ! -d "$candidate" ]; then
      printf '%s\\n' "$candidate"; return 0
    fi
  done
  if [ -n "$home_dir" ] && [ -d "$home_dir/.nvm/versions/node" ]; then
    nvm_node=""
    for candidate in "$home_dir"/.nvm/versions/node/*/bin/node; do
      if [ -x "$candidate" ] && [ ! -d "$candidate" ]; then nvm_node="$candidate"; fi
    done
    if [ -n "$nvm_node" ]; then printf '%s\\n' "$nvm_node"; return 0; fi
  fi
  return 1
}

is_agy=0
prev_arg=""
for arg in "$@"; do
  if [ "$prev_arg" = "--engine" ] && [ "$arg" = "agy" ]; then is_agy=1; fi
  if [ "$arg" = "--engine=agy" ]; then is_agy=1; fi
  prev_arg="$arg"
done

RUNTIME=$(resolve_runtime) || {
  msg='[${SAFETY_GUARD_SENTINEL}:runtime-missing] Could not locate bun or node runtime on PATH or standard install locations.'
  if [ "$is_agy" = "1" ]; then
    printf '{"decision":"deny","reason":"%s"}\\n' "$msg"
    exit 0
  fi
  printf '%s\\n' "$msg" >&2
  exit 2
}
exec "$RUNTIME" "$GUARD_JS" "$@"
`
}

/** Generates the zero-dependency Vela / Pi TypeScript extension shim. */
export function buildSafetyGuardExtensionSource(
  engine: 'vela' | 'pi',
  guardModulePath: string,
): string {
  return `${SAFETY_GUARD_TS_HEADER}
// version: ${SAFETY_GUARD_VERSION}
import { pathToFileURL } from 'node:url'

const GUARD_MODULE_PATH = ${JSON.stringify(resolve(guardModulePath))}
const GUARD_ENGINE = ${JSON.stringify(engine)}
const SHELL_TOOLS = new Set(['bash', 'shell', 'run_command', 'commandexecution', 'command_execution', 'local_shell'])

let guardModulePromise: Promise<{
  evaluateSafetyGuard: (input: {
    command: string
    cwd?: string
    toolName?: string
    engine?: string
  }) => { action: 'allow' } | { action: 'block'; ruleId: string; reason: string }
}> | null = null

function loadGuardModule() {
  if (!guardModulePromise) {
    guardModulePromise = import(pathToFileURL(GUARD_MODULE_PATH).href).catch((error) => {
      guardModulePromise = null
      throw error
    })
  }
  return guardModulePromise
}

export default function velaSafetyGuard(api: {
  cwd?: string
  on: (
    event: 'tool_call',
    handler: (
      event: { toolName?: string; input?: Record<string, unknown> },
      ctx?: { cwd?: string },
    ) => Promise<{ block: true; reason: string } | undefined>,
  ) => void
}) {
  api.on('tool_call', async (event, ctx) => {
    const rawTool = typeof event?.toolName === 'string' ? event.toolName.trim() : ''
    if (!SHELL_TOOLS.has(rawTool.toLowerCase())) return undefined
    const input = event?.input && typeof event.input === 'object' ? event.input : null
    const command =
      typeof input?.command === 'string'
        ? input.command
        : typeof input?.CommandLine === 'string'
          ? input.CommandLine
          : ''
    if (!command.trim()) return undefined
    let mod: Awaited<ReturnType<typeof loadGuardModule>>
    try {
      mod = await loadGuardModule()
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error)
      return {
        block: true,
        reason: \`[${SAFETY_GUARD_SENTINEL}:runtime-error] Failed to load safety guard module at \${GUARD_MODULE_PATH}: \${detail}\`,
      }
    }
    const cwd =
      (typeof ctx?.cwd === 'string' && ctx.cwd.trim()) ||
      (typeof api?.cwd === 'string' && api.cwd.trim()) ||
      process.cwd()
    const decision = mod.evaluateSafetyGuard({
      command,
      cwd,
      toolName: rawTool,
      engine: GUARD_ENGINE,
    })
    if (decision.action === 'block') {
      return {
        block: true,
        reason: \`[${SAFETY_GUARD_SENTINEL}:\${decision.ruleId}] \${decision.reason}\`,
      }
    }
    return undefined
  })
}
`
}

/** Generates the standalone zero-dependency Node/Bun ESM guard runner. */
export function buildSafetyGuardMjsSource(): string {
  const safeTemplatesJson = JSON.stringify(SAFETY_GUARD_SAFE_ENV_TEMPLATES)
  return `#!/usr/bin/env node
${SAFETY_GUARD_MJS_HEADER}
// version: ${SAFETY_GUARD_VERSION}
import { execFileSync } from 'node:child_process'
import { lstatSync, readdirSync, readFileSync, realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

const SAFE_ENV_TEMPLATES = new Set(${safeTemplatesJson})
const MAX_NESTED_DEPTH = 4
const CUSTOM_TIMEOUT_MS = ${SAFETY_GUARD_CUSTOM_TIMEOUT_MS}
const CUSTOM_MAX_BUFFER = 256 * 1024
const CUSTOM_EXT_RE = /\\.(?:mjs|js|sh)$/i
const MANAGED_PREFIX = '${MANAGED_GUARD_PREFIX}'
const ENV_ASSIGN_RE = /^[A-Za-z_][A-Za-z0-9_]*=/
const SHELL_BINS = new Set(['sh', 'bash', 'zsh', 'dash', 'ksh', 'ash'])
const SHELL_TOOLS = new Set(['bash', 'shell', 'run_command', 'commandexecution', 'command_execution', 'local_shell'])
const PPID_REF_RE = /(?:^|[^\\\\])\\$(?:\\{PPID\\}|PPID(?![A-Za-z0-9_]))/
const HERDR_CORE_RE = /\\bherdr[-_.*[\\]()?+]*core\\b/i
const HERDR_EXACT_RE = /^herdr$/i
const PS_PPID_RE = /(?:^|[,\\s=])ppid(?:=|[,\\s]|$)/i
const PROC_STAT_RE = /\\/proc\\/(?:\\$\\$|self)\\/stat\\b/
const DOT_ENV_RE = /^\\.env(?:[.*].*)?$/i
const GIT_GLOBAL_VAL = new Set(['-C', '-c', '--git-dir', '--work-tree', '--namespace', '--super-prefix', '--config-env', '--exec-path'])
const GIT_ADD_VAL = new Set(['--chmod', '--pathspec-from-file'])
const GIT_COMMIT_VAL = new Set(['-m', '-F', '-C', '-c', '-t', '--message', '--file', '--reuse-message', '--reedit-message', '--fixup', '--squash', '--template', '--cleanup', '--author', '--date', '--pathspec-from-file', '--trailer'])
const GIT_COMMIT_SHORT_VAL = new Set(['m', 'F', 'C', 'c', 't'])
const WRAPPER_VAL = {
  sudo: new Set(['-u', '-g', '-C', '-h', '-p', '-r', '-t', '-T', '-U']),
  env: new Set(['-u', '-C', '-S', '--unset', '--chdir']),
  timeout: new Set(['-s', '-k', '--signal', '--kill-after']),
  xargs: new Set(['-n', '-I', '-J', '-L', '-P', '-s', '-d', '-E', '-a', '--max-args', '--replace', '--max-lines', '--max-procs', '--max-chars', '--delimiter', '--eof', '--arg-file']),
}
const PKILL_VAL = new Set(['-u', '-U', '-G', '-P', '-g', '-s', '-t', '-F', '--signal'])
const SHELL_KW = new Set(['if', 'then', 'do', 'else', 'elif', 'while', '!'])
const PID_LOOKUP_CMDS = new Set(['pgrep', 'pidof', 'ps', 'grep', 'egrep', 'rg', 'awk', 'gawk', 'mawk'])

const blk = (ruleId, reason) => ({ action: 'block', ruleId, reason })
const cmdBase = (raw) => { const n = raw.replaceAll('\\\\', '/'); const idx = n.lastIndexOf('/'); return idx >= 0 ? n.slice(idx + 1) : n }

function readDollarParen(input, startIdx) {
  let depth = 0, quote = '', i = startIdx + 2
  const bodyStart = i
  while (i < input.length) {
    const ch = input[i]
    if (quote === "'") { if (ch === "'") quote = ''; i++; continue }
    if (ch === '\\\\' && i + 1 < input.length) { i += 2; continue }
    if (quote === '"') {
      if (ch === '"') quote = ''
      else if (ch === '$' && input[i + 1] === '(') { const n = readDollarParen(input, i); if (n) { i = n.endIdx + 1; continue } }
      i++; continue
    }
    if (ch === "'" || ch === '"') quote = ch
    else if (ch === '(') depth++
    else if (ch === ')') { if (depth === 0) return { body: input.slice(bodyStart, i), endIdx: i }; depth-- }
    i++
  }
  return null
}

function readHeredocSpec(input, startIdx) {
  let i = startIdx + 2, stripTabs = false
  if (input[i] === '-') { stripTabs = true; i++ }
  while (i < input.length && (input[i] === ' ' || input[i] === '\\t')) i++
  let delim = '', quoted = false, q = ''
  while (i < input.length) {
    const ch = input[i]
    if (q) {
      if (ch === q) { q = ''; i++; continue }
      if (q === '"' && ch === '\\\\' && i + 1 < input.length) { delim += input[i + 1]; i += 2; continue }
      delim += ch; i++; continue
    }
    if (' \\t\\r\\n;&|()<>'.includes(ch)) break
    if (ch === "'" || ch === '"') { quoted = true; q = ch; i++; continue }
    if (ch === '\\\\' && i + 1 < input.length) { quoted = true; delim += input[i + 1]; i += 2; continue }
    delim += ch; i++
  }
  return { spec: delim ? { delim, stripTabs, quoted } : null, nextIdx: i }
}

function consumeHeredocs(input, startIdx, queue, subs) {
  let i = startIdx
  while (queue.length > 0 && i < input.length) {
    const hd = queue.shift(), bodyStart = i
    let bodyEnd = input.length
    while (i < input.length) {
      const lineStart = i, nl = input.indexOf('\\n', i), lineEnd = nl >= 0 ? nl : input.length
      let line = input.slice(lineStart, lineEnd)
      if (line.endsWith('\\r')) line = line.slice(0, -1)
      if (hd.stripTabs) line = line.replace(/^\\t+/, '')
      i = nl >= 0 ? nl + 1 : input.length
      if (line === hd.delim) { bodyEnd = lineStart; break }
    }
    if (!hd.quoted) {
      const body = input.slice(bodyStart, bodyEnd)
      for (let j = 0; j < body.length; ) {
        const ch = body[j]
        if (ch === '\\\\' && j + 1 < body.length) { j += 2; continue }
        if (ch === '$' && body[j + 1] === '(') { const n = readDollarParen(body, j); if (n) { subs.push(n.body); j = n.endIdx + 1; continue } }
        if (ch === '\`') { const end = body.indexOf('\`', j + 1); if (end > j) { subs.push(body.slice(j + 1, end)); j = end + 1; continue } }
        j++
      }
    }
  }
  return i
}

function parsePipelines(input) {
  const pipelines = [], subs = [], pendingHeredocs = []
  let pipe = [], toks = [], raw = '', value = '', hasTok = false, nonSingle = false, tokSubs = [], quote = ''
  const flushTok = () => {
    if (!hasTok) return
    toks.push({ raw, value, singleQuotedOnly: !nonSingle, substitutions: tokSubs })
    raw = ''; value = ''; hasTok = false; nonSingle = false; tokSubs = []
  }
  const flushSeg = () => { flushTok(); if (toks.length) { pipe.push({ tokens: toks }); toks = [] } }
  const flushPipe = () => { flushSeg(); if (pipe.length) { pipelines.push(pipe); pipe = [] } }
  for (let i = 0; i < input.length; ) {
    const ch = input[i]
    if (quote === "'") { if (ch === "'") quote = ''; else value += ch; raw += ch; i++; continue }
    if (quote === '"') {
      if (ch === '"') { quote = ''; raw += ch; i++; continue }
      if (ch === '\\\\' && i + 1 < input.length) {
        const nx = input[i + 1]; raw += ch + nx
        value += (nx === '"' || nx === '\\\\' || nx === '$' || nx === '\`') ? nx : (ch + nx)
        i += 2; continue
      }
      if (ch === '$' && input[i + 1] === '(') {
        const n = readDollarParen(input, i)
        if (n) { const sl = input.slice(i, n.endIdx + 1); raw += sl; value += sl; tokSubs.push(n.body); subs.push(n.body); i = n.endIdx + 1; continue }
      }
      if (ch === '\`') {
        const end = input.indexOf('\`', i + 1)
        if (end > i) { const inner = input.slice(i + 1, end); const sl = input.slice(i, end + 1); raw += sl; value += sl; tokSubs.push(inner); subs.push(inner); i = end + 1; continue }
      }
      raw += ch; value += ch; i++; continue
    }
    if (ch === '#' && !hasTok) { while (i < input.length && input[i] !== '\\n') i++; continue }
    if (ch === ' ' || ch === '\\t' || ch === '\\r') { flushTok(); i++; continue }
    if (ch === '\\n') { flushPipe(); i = consumeHeredocs(input, i + 1, pendingHeredocs, subs); continue }
    if (ch === ';' || ch === '(' || ch === ')') { flushPipe(); i++; continue }
    if (ch === '<' && input[i + 1] === '<' && input[i + 2] !== '<') { flushTok(); const hd = readHeredocSpec(input, i); if (hd.spec) pendingHeredocs.push(hd.spec); i = hd.nextIdx; continue }
    if (ch === '&') { flushPipe(); i += input[i + 1] === '&' ? 2 : 1; continue }
    if (ch === '|') { if (input[i + 1] === '|') { flushPipe(); i += 2 } else { flushSeg(); i += input[i + 1] === '&' ? 2 : 1 }; continue }
    if (ch === "'") { hasTok = true; quote = "'"; raw += ch; i++; continue }
    if (ch === '"') { hasTok = true; nonSingle = true; quote = '"'; raw += ch; i++; continue }
    if (ch === '\\\\' && i + 1 < input.length) { hasTok = true; nonSingle = true; const nx = input[i + 1]; raw += ch + nx; if (nx !== '\\n') value += nx; i += 2; continue }
    if (ch === '$' && input[i + 1] === '(') {
      const n = readDollarParen(input, i)
      if (n) { hasTok = true; nonSingle = true; const sl = input.slice(i, n.endIdx + 1); raw += sl; value += sl; tokSubs.push(n.body); subs.push(n.body); i = n.endIdx + 1; continue }
    }
    if (ch === '\`') {
      const end = input.indexOf('\`', i + 1)
      if (end > i) { hasTok = true; nonSingle = true; const inner = input.slice(i + 1, end); const sl = input.slice(i, end + 1); raw += sl; value += sl; tokSubs.push(inner); subs.push(inner); i = end + 1; continue }
    }
    hasTok = true; nonSingle = true; raw += ch; value += ch; i++
  }
  flushPipe()
  return { pipelines, substitutions: subs }
}

function unwrapCommand(tokens) {
  let idx = 0
  while (idx < tokens.length && SHELL_KW.has(tokens[idx].value)) idx++
  for (let g = 0; g < 12 && idx < tokens.length; g++) {
    while (idx < tokens.length && ENV_ASSIGN_RE.test(tokens[idx].value)) idx++
    if (idx >= tokens.length) return null
    const base = cmdBase(tokens[idx].value)
    if (base === 'builtin' || base === 'exec' || base === 'nohup' || base === 'time') {
      idx++; if (base === 'exec' && tokens[idx]?.value === '-a') idx += 2; if (tokens[idx]?.value === '--') idx++; continue
    }
    if (base === 'command') {
      idx++; let isQuery = false
      while (idx < tokens.length && tokens[idx].value.startsWith('-')) {
        const fl = tokens[idx].value; idx++; if (fl === '--') break; if (fl.includes('v') || fl.includes('V')) isQuery = true
      }
      if (isQuery) return { cmd: 'command', args: tokens.slice(idx) }
      continue
    }
    const valSet = WRAPPER_VAL[base]
    if (valSet) {
      idx++
      while (idx < tokens.length) {
        const t = tokens[idx].value
        if (t === '--') { idx++; break }
        if (valSet.has(t)) { idx += 2; continue }
        if (t.startsWith('-') || (base === 'env' && ENV_ASSIGN_RE.test(t))) { idx++; continue }
        break
      }
      if (base === 'timeout' && idx < tokens.length) idx++; continue
    }
    if (base === 'nice') { idx++; if (tokens[idx]?.value === '-n') idx += 2; else if (tokens[idx]?.value.startsWith('-')) idx++; continue }
    return { cmd: base, args: tokens.slice(idx + 1) }
  }
  return null
}

const refsPpid = (p) => { const j = p.args.map((t) => t.value).join(' '); return (p.cmd === 'ps' && PS_PPID_RE.test(j)) || PROC_STAT_RE.test(j) }
const targetsHerdrPid = (p) => PID_LOOKUP_CMDS.has(p.cmd) && HERDR_CORE_RE.test(p.args.map((t) => t.value).join(' '))

function checkHostProtection(parsed, prior) {
  if (parsed.cmd === 'kill') {
    for (const arg of parsed.args) {
      if (!arg.singleQuotedOnly && PPID_REF_RE.test(arg.raw)) {
        return blk('host-process-protection', 'Refusing to signal parent process ($PPID), which can terminate the host agent or terminal session.')
      }
      for (const sub of arg.substitutions) {
        const subParsed = parsePipelines(sub).pipelines.flatMap((p) => p.map((s) => unwrapCommand(s.tokens)).filter(Boolean))
        if (subParsed.some(refsPpid)) return blk('host-process-protection', 'Refusing to kill parent PID extracted via process inspection.')
        if (subParsed.some(targetsHerdrPid)) return blk('host-process-protection', 'Refusing to terminate herdr-core holder processes.')
      }
    }
    if (prior.some(refsPpid)) return blk('host-process-protection', 'Refusing to pipe parent PID (ppid) lookup into kill.')
    if (prior.some(targetsHerdrPid)) return blk('host-process-protection', 'Refusing to pipe herdr-core process lookup into kill.')
  }
  if (parsed.cmd === 'pkill' || parsed.cmd === 'killall') {
    let afterDD = false
    for (let i = 0; i < parsed.args.length; i++) {
      const val = parsed.args[i].value
      if (!afterDD && val === '--') { afterDD = true; continue }
      if (!afterDD && val.startsWith('-')) { if (PKILL_VAL.has(val)) i++; continue }
      if (HERDR_CORE_RE.test(val) || HERDR_EXACT_RE.test(val)) {
        return blk('host-process-protection', 'Refusing to run ' + parsed.cmd + ' targeting herdr-core holder processes.')
      }
    }
  }
  return null
}

function checkBlanketGit(parsed) {
  if (parsed.cmd !== 'git') return null
  const args = parsed.args
  let i = 0
  while (i < args.length) {
    const val = args[i].value
    if (val === '--') { i++; break }
    if (GIT_GLOBAL_VAL.has(val)) { i += 2; continue }
    if (val.startsWith('-')) { i++; continue }
    break
  }
  if (i >= args.length) return null
  const sub = args[i].value, subArgs = args.slice(i + 1)
  if (sub === 'add' || sub === 'stage') {
    let afterDD = false
    for (let j = 0; j < subArgs.length; j++) {
      const val = subArgs[j].value
      if (!afterDD && val === '--') { afterDD = true; continue }
      if (!afterDD && val.startsWith('-')) {
        if (val === '--all' || val === '--no-ignore-removal' || (!val.startsWith('--') && val.slice(1).includes('A'))) {
          return blk('blanket-git-and-secrets', 'Blanket git staging ("git ' + sub + ' ' + val + '") is blocked; stage specific file paths instead.')
        }
        if (GIT_ADD_VAL.has(val)) j++; continue
      }
      const tr = val.trim()
      if (tr === '.' || tr === './' || tr === ':/' || tr === '*' || tr === './*') {
        return blk('blanket-git-and-secrets', 'Blanket git staging ("git ' + sub + ' ' + val + '") is blocked; stage specific file paths instead.')
      }
      const norm = tr.replaceAll('\\\\', '/').replace(/\\/+$/, '')
      const sl = norm.lastIndexOf('/'), base = sl >= 0 ? norm.slice(sl + 1) : norm
      if (DOT_ENV_RE.test(base) && !SAFE_ENV_TEMPLATES.has(base.toLowerCase())) {
        return blk('blanket-git-and-secrets', 'Staging secret file "' + base + '" via git ' + sub + ' is blocked (only template files like .env.example/.env.sample/.env.template/.env.schema are allowed).')
      }
    }
    return null
  }
  if (sub === 'commit') {
    let afterDD = false
    for (let j = 0; j < subArgs.length; j++) {
      const val = subArgs[j].value
      if (!afterDD && val === '--') { afterDD = true; continue }
      if (afterDD || !val.startsWith('-')) continue
      if (val === '--all') return blk('blanket-git-and-secrets', 'Blanket staging commit ("git commit --all") is blocked; stage specific files first.')
      if (GIT_COMMIT_VAL.has(val)) { j++; continue }
      if (!val.startsWith('--')) {
        const flags = val.slice(1)
        for (let k = 0; k < flags.length; k++) {
          const f = flags[k]
          if (f === 'a') return blk('blanket-git-and-secrets', 'Blanket staging commit ("git commit ' + val + '") is blocked; stage specific files first.')
          if (GIT_COMMIT_SHORT_VAL.has(f)) { if (k === flags.length - 1) j++; break }
        }
      }
    }
  }
  return null
}

function evalDepth(command, depth) {
  if (!command || !command.trim() || depth > MAX_NESTED_DEPTH) return { action: 'allow' }
  const { pipelines, substitutions } = parsePipelines(command)
  for (const pipeline of pipelines) {
    const prior = []
    for (const seg of pipeline) {
      const parsed = unwrapCommand(seg.tokens)
      if (!parsed) continue
      const h = checkHostProtection(parsed, prior); if (h) return h
      const g = checkBlanketGit(parsed); if (g) return g
      if (SHELL_BINS.has(parsed.cmd)) {
        for (let i = 0; i < parsed.args.length; i++) {
          const v = parsed.args[i].value
          if (v === '--' || !v.startsWith('-')) break
          if (v === '-c' || (!v.startsWith('--') && v.slice(1).includes('c'))) {
            const inner = parsed.args[i + 1]?.value
            if (inner) { const r = evalDepth(inner, depth + 1); if (r.action === 'block') return r }
            break
          }
        }
      }
      prior.push(parsed)
    }
  }
  for (const sub of substitutions) { const r = evalDepth(sub, depth + 1); if (r.action === 'block') return r }
  return { action: 'allow' }
}

export function evaluateSafetyGuardCommand(command) { return evalDepth(command, 0) }

function lstatOrNull(p) { try { return { ok: true, stat: lstatSync(p) } } catch (e) { return e?.code === 'ENOENT' ? { ok: true, stat: null } : { ok: false, stat: null } } }
function realOrNull(p) { try { return realpathSync(p) } catch { return null } }
function strictlyInside(root, cand) { const rel = relative(root, cand); return Boolean(rel) && rel !== '.' && rel !== '..' && !rel.startsWith('..' + sep) && !isAbsolute(rel) }
function unsafeParents(target, boundary) {
  const rRoot = resolve(boundary), rel = relative(rRoot, dirname(resolve(target)))
  if (!rel || rel === '.' || rel.startsWith('..')) return false
  const realRoot = realOrNull(rRoot) ?? rRoot
  let cur = rRoot
  for (const seg of rel.split(sep).filter(Boolean)) {
    cur = join(cur, seg); const res = lstatOrNull(cur)
    if (!res.ok) return true; if (!res.stat) return false
    if (res.stat.isSymbolicLink() || !res.stat.isDirectory()) return true
    const rc = realOrNull(cur); if (!rc || !strictlyInside(realRoot, rc)) return true
  }
  return false
}
function scanGuardsDir(dir, boundary, seen) {
  if (unsafeParents(dir, boundary)) return []
  const st = lstatOrNull(dir)
  if (!st.ok || !st.stat || st.stat.isSymbolicLink() || !st.stat.isDirectory()) return []
  const realDir = realOrNull(dir); if (!realDir || seen.has(realDir)) return []
  seen.add(realDir)
  let names = []; try { names = readdirSync(dir).sort((a, b) => a.localeCompare(b)) } catch { return [] }
  const out = []
  for (const name of names) {
    if (name.startsWith('.') || name.startsWith(MANAGED_PREFIX) || !CUSTOM_EXT_RE.test(name)) continue
    const full = join(dir, name), fsRes = lstatOrNull(full)
    if (!fsRes.ok || !fsRes.stat || fsRes.stat.isSymbolicLink() || !fsRes.stat.isFile()) continue
    const rf = realOrNull(full); if (!rf || !strictlyInside(realDir, rf)) continue
    out.push(full)
  }
  return out
}
function findGitRoot(startDir) {
  let cur = resolve(startDir)
  for (let d = 0; d < 64; d++) {
    const m = lstatOrNull(join(cur, '.git')); if (m.ok && m.stat) return cur
    const parent = dirname(cur); if (parent === cur) break; cur = parent
  }
  return null
}

export function discoverCustomGuardScripts(opts = {}) {
  const homeDir = resolve(opts.homeDir || process.env.HOME || homedir())
  const selfDir = dirname(fileURLToPath(import.meta.url))
  const inferredVela = basename(selfDir) === 'guards' ? dirname(selfDir) : ''
  const explicitVela = opts.velaDir || process.env.VELA_DIR || inferredVela
  const velaDir = explicitVela ? resolve(explicitVela) : join(homeDir, '.vela')
  const seen = new Set()
  const gBoundary = strictlyInside(homeDir, velaDir) ? homeDir : dirname(velaDir)
  const found = [...scanGuardsDir(join(velaDir, 'guards'), gBoundary, seen)]
  if (typeof opts.cwd === 'string' && opts.cwd.trim()) {
    const rCwd = resolve(opts.cwd.trim()), st = lstatOrNull(rCwd)
    if (st.ok && st.stat?.isDirectory()) {
      const repoRoot = findGitRoot(rCwd), list = []
      if (repoRoot) {
        let cur = rCwd
        for (let d = 0; d < 64; d++) {
          list.push({ dir: join(cur, '.vela', 'guards'), boundary: cur })
          if (cur === repoRoot) break; const p = dirname(cur); if (p === cur) break; cur = p
        }
        list.reverse()
      } else {
        list.push({ dir: join(rCwd, '.vela', 'guards'), boundary: rCwd })
      }
      for (const item of list) found.push(...scanGuardsDir(item.dir, item.boundary, seen))
    }
  }
  return found
}

function parseCustomJsonVerdict(raw, scriptName) {
  const trimmed = (raw || '').trim(); if (!trimmed) return null
  let doc; try { doc = JSON.parse(trimmed) } catch { return null }
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) return null
  const ruleId = typeof doc.ruleId === 'string' && doc.ruleId.trim() ? doc.ruleId.trim() : 'custom-guard:' + scriptName
  if (doc.action === 'block' || doc.block === true || doc.decision === 'deny' || doc.decision === 'block') {
    return blk(ruleId, (typeof doc.reason === 'string' && doc.reason.trim()) || 'Blocked by custom guard "' + scriptName + '".')
  }
  const hso = doc.hookSpecificOutput
  if (hso && typeof hso === 'object' && hso.permissionDecision === 'deny') {
    return blk(ruleId, (typeof hso.permissionDecisionReason === 'string' && hso.permissionDecisionReason.trim()) || 'Blocked by custom guard "' + scriptName + '".')
  }
  return null
}

function runCustomGuard(scriptPath, ctx, timeoutMs) {
  const scriptName = basename(scriptPath)
  const bin = scriptPath.toLowerCase().endsWith('.sh') ? '/bin/sh' : process.execPath
  const payload = JSON.stringify({ version: 1, engine: ctx.engine || 'unknown', toolName: ctx.toolName || 'bash', command: ctx.command, cwd: ctx.cwd || process.cwd() })
  try {
    const stdout = execFileSync(bin, [scriptPath], {
      input: payload, encoding: 'utf8', timeout: timeoutMs, killSignal: 'SIGKILL', maxBuffer: CUSTOM_MAX_BUFFER,
      env: { ...process.env, VELA_GUARD_ENGINE: String(ctx.engine || ''), VELA_GUARD_TOOL: String(ctx.toolName || ''), VELA_GUARD_CWD: String(ctx.cwd || process.cwd()) },
      stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true,
    })
    return parseCustomJsonVerdict(stdout, scriptName)
  } catch (err) {
    if (err?.code === 'ETIMEDOUT' || err?.signal === 'SIGKILL') {
      return blk('custom-guard-timeout', 'Custom guard "' + scriptName + '" timed out after ' + timeoutMs + 'ms (' + scriptPath + '). Fix or remove the slow hook.')
    }
    const stderrText = typeof err?.stderr === 'string' ? err.stderr.trim() : Buffer.isBuffer(err?.stderr) ? err.stderr.toString('utf8').trim() : ''
    const stdoutText = typeof err?.stdout === 'string' ? err.stdout.trim() : Buffer.isBuffer(err?.stdout) ? err.stdout.toString('utf8').trim() : ''
    const parsedOut = parseCustomJsonVerdict(stdoutText, scriptName); if (parsedOut) return parsedOut
    const detail = stderrText || stdoutText || (typeof err?.status === 'number' ? 'Custom guard "' + scriptName + '" exited with code ' + err.status + '.' : (err instanceof Error ? err.message : String(err)))
    return blk('custom-guard:' + scriptName, detail)
  }
}

export function evaluateSafetyGuard(input) {
  const command = typeof input?.command === 'string' ? input.command : ''
  const builtIn = evaluateSafetyGuardCommand(command); if (builtIn.action === 'block') return builtIn
  const timeoutMs = typeof input?.timeoutMs === 'number' && input.timeoutMs > 0 ? input.timeoutMs : CUSTOM_TIMEOUT_MS
  const scripts = discoverCustomGuardScripts({ cwd: input?.cwd, velaDir: input?.velaDir, homeDir: input?.homeDir })
  for (const scriptPath of scripts) {
    const decision = runCustomGuard(scriptPath, { command, cwd: input?.cwd, toolName: input?.toolName, engine: input?.engine }, timeoutMs)
    if (decision) return decision
  }
  return { action: 'allow' }
}

function parseEngineFlag(argv) {
  for (let i = 2; i < argv.length; i++) {
    if (argv[i] === '--engine' && argv[i + 1]) return argv[i + 1].trim().toLowerCase()
    if (argv[i].startsWith('--engine=')) return argv[i].slice('--engine='.length).trim().toLowerCase()
  }
  return ''
}

function isMainEntry() {
  if (!process.argv[1]) return false
  const selfPath = realOrNull(fileURLToPath(import.meta.url)) ?? resolve(fileURLToPath(import.meta.url))
  const argPath = realOrNull(process.argv[1]) ?? resolve(process.argv[1])
  return selfPath === argPath
}

if (isMainEntry()) {
  const cliEngine = parseEngineFlag(process.argv)
  let raw = ''
  if (!process.stdin.isTTY) { try { raw = readFileSync(0, 'utf8') } catch { raw = '' } }
  let doc = null
  if (raw.trim()) { try { doc = JSON.parse(raw) } catch { doc = null } }
  const isAgy = cliEngine === 'agy' || Boolean(doc && typeof doc === 'object' && doc.toolCall && typeof doc.toolCall === 'object')
  const engine = cliEngine || (isAgy ? 'agy' : 'claude')
  const toolName = isAgy
    ? (typeof doc?.toolCall?.name === 'string' ? doc.toolCall.name : '')
    : (typeof doc?.tool_name === 'string' ? doc.tool_name : typeof doc?.toolName === 'string' ? doc.toolName : '')
  const args = isAgy
    ? (doc?.toolCall?.args && typeof doc.toolCall.args === 'object' ? doc.toolCall.args : {})
    : (doc?.tool_input && typeof doc.tool_input === 'object' ? doc.tool_input : doc?.input && typeof doc.input === 'object' ? doc.input : {})
  const command = typeof args.CommandLine === 'string' ? args.CommandLine : typeof args.command === 'string' ? args.command : ''
  const cwd = typeof doc?.cwd === 'string' && doc.cwd.trim() ? doc.cwd.trim() : process.cwd()
  if (!command.trim() || (toolName && !SHELL_TOOLS.has(toolName.toLowerCase()))) {
    if (isAgy) process.stdout.write('{"decision":"allow"}\\n')
    process.exit(0)
  }
  const decision = evaluateSafetyGuard({ command, cwd, toolName, engine })
  if (decision.action === 'block') {
    const msg = '[${SAFETY_GUARD_SENTINEL}:' + decision.ruleId + '] ' + decision.reason
    if (isAgy) { process.stdout.write(JSON.stringify({ decision: 'deny', reason: msg }) + '\\n'); process.exit(0) }
    process.stderr.write(msg + '\\n'); process.exit(2)
  }
  if (isAgy) process.stdout.write('{"decision":"allow"}\\n')
  process.exit(0)
}
`
}
